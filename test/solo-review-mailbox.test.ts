import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { formatWarning } from "../src/format.js";
import { formatRejectionKey, formatRejections } from "../src/format-rejections.js";
import { ensureProjectDirs, parseRaw, reviewerReplySourceKey, routeOutboxes } from "../src/mailbox.js";
import { deterministicId, RouteJournal, setFaultHook, sourceIdFrom, sourceIdOf } from "../src/message-store.js";
import { inboxDir, outboxDir } from "../src/policy.js";
import { bindRunProject } from "../src/run-store.js";
import { reviewReplyFileName, reviewReplyToken } from "../src/solo-review.js";
import { makeEnv, REPLY_BODY, write, type TestEnv } from "./helpers.js";

const REVIEWER = "qa-member";
const IMPLEMENTER = "fe-member";
const ATTEMPT = "claim-1-a1";
const INPUT = "task-id";
const THREAD = "thread-root";
const RUN_ID_REASON = (id: string) => `it is addressed to run "${id}", but this is run "run-a"; mail never crosses runs.`;

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  env?.cleanup();
});

function project() {
  env = makeEnv();
  const base = env.project();
  const bound = bindRunProject(base, path.join(base.paths.runs, "run-a"), "run");
  ensureProjectDirs(bound);
  return bound;
}

function routing(over: { attemptId?: string; inputId?: string } = {}) {
  return {
    reviewer: REVIEWER,
    implementer: IMPLEMENTER,
    attemptId: "attemptId" in over ? over.attemptId : ATTEMPT,
    inputId: "inputId" in over ? over.inputId : INPUT,
    thread: THREAD,
  };
}

function front(raw: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] ?? "";
}

function mail(fm: string, body = REPLY_BODY): string {
  return `---\n${fm}\n---\n\n${body}\n`;
}

function goodFm(attempt = ATTEMPT, input = INPUT, extra = ""): string {
  return `to: ${IMPLEMENTER}\ntype: reply\nsubject: review\nverdict: pass\nreply_to: ${reviewReplyToken(input, attempt)}${extra}`;
}

function put(p: ReturnType<typeof project>, from: string, name: string, text: string): string {
  const file = path.join(outboxDir(p, from), name);
  write(file, text);
  return file;
}

function pathReads(file: string, fn: () => void): number {
  const orig = fs.readFileSync;
  let n = 0;
  fs.readFileSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
    if (typeof target === "string" && target === file) n += 1;
    return Reflect.apply(orig, this, [target, ...args]);
  } as typeof fs.readFileSync;
  try {
    fn();
  } finally {
    fs.readFileSync = orig;
  }
  return n;
}

function parserCalls(fn: () => void): number {
  const parse = YAML.parse;
  const parseDocument = YAML.parseDocument;
  let n = 0;
  YAML.parse = ((...args: Parameters<typeof YAML.parse>) => {
    n += 1;
    return parse(...args);
  }) as typeof YAML.parse;
  YAML.parseDocument = ((...args: Parameters<typeof YAML.parseDocument>) => {
    n += 1;
    return parseDocument(...args);
  }) as typeof YAML.parseDocument;
  try {
    fn();
  } finally {
    YAML.parse = parse;
    YAML.parseDocument = parseDocument;
  }
  return n;
}

function openCounts(files: readonly string[], fn: () => void, guard?: (file: string, flags: number) => void): Map<string, number> {
  const orig = fs.openSync;
  const counts = new Map(files.map((file) => [file, 0]));
  fs.openSync = function (this: unknown, target: fs.PathOrFileDescriptor, flags?: fs.OpenMode, ...rest: unknown[]) {
    if (typeof target === "string") {
      if (counts.has(target)) counts.set(target, (counts.get(target) ?? 0) + 1);
      if (guard && typeof flags === "number") guard(target, flags);
    }
    return Reflect.apply(orig, this, [target, flags, ...rest]) as ReturnType<typeof fs.openSync>;
  } as typeof fs.openSync;
  try {
    fn();
  } finally {
    fs.openSync = orig;
  }
  return counts;
}

function rejectedNames(p: ReturnType<typeof project>, agent: string): string[] {
  const dir = path.join(outboxDir(p, agent), "rejected");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir);
}

function inboxTexts(p: ReturnType<typeof project>, agent: string): string[] {
  return fs
    .readdirSync(inboxDir(p, agent))
    .filter((name) => name.endsWith(".md"))
    .map((name) => fs.readFileSync(path.join(inboxDir(p, agent), name), "utf8"));
}

function reviewerFailures(p: ReturnType<typeof project>): string[] {
  const dir = inboxDir(p, REVIEWER);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => parseRaw(fs.readFileSync(path.join(dir, name), "utf8")).data.type)
    .filter((type) => type === "failure")
    .map(String);
}

describe("reviewer reply routing", () => {
  it("verdict is written to the inbox file only for the reviewer route (F1)", () => {
    const p = project();
    const reply = path.join(outboxDir(p, REVIEWER), reviewReplyFileName(ATTEMPT));
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    put(p, "fe-member", "ordinary.md", mail("to: lead\ntype: reply\nsubject: note\nverdict: pass", REPLY_BODY));
    const reads = pathReads(reply, () => {
      const r = routeOutboxes(p, undefined, routing());
      expect(r.rejected).toEqual([]);
    });
    expect(reads).toBe(0);
    const delivered = fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((name) => name.endsWith(".md"));
    expect(delivered).toHaveLength(1);
    const reviewRaw = fs.readFileSync(path.join(inboxDir(p, IMPLEMENTER), delivered[0] ?? ""), "utf8");
    const reviewData = parseRaw(reviewRaw).data;
    expect(reviewData.verdict).toBe("pass");
    expect(reviewData.reply_to).toBe(INPUT);
    expect(front(reviewRaw)).not.toContain("@");
    expect(reviewData.thread).toBe(THREAD);
    const ordinary = fs.readdirSync(inboxDir(p, "lead")).filter((name) => name.endsWith(".md"));
    expect(ordinary).toHaveLength(1);
    const ordinaryRaw = fs.readFileSync(path.join(inboxDir(p, "lead"), ordinary[0] ?? ""), "utf8");
    expect(front(ordinaryRaw)).not.toMatch(/^verdict:/m);
    expect(parseRaw(ordinaryRaw).data.verdict).toBeUndefined();
  });

  it("replayed reviewer reply rewrites the same bytes incl. verdict", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    setFaultHook((step) => {
      if (step === "route:written") throw new Error("crash at route:written");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash at route:written/);
    setFaultHook(undefined);
    const first = fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((name) => name.endsWith(".md"));
    expect(first).toHaveLength(1);
    const file = path.join(inboxDir(p, IMPLEMENTER), first[0] ?? "");
    const before = fs.readFileSync(file);
    expect(before.toString("utf8")).toContain("verdict: pass");
    const againRoute = routeOutboxes(p, undefined, routing());
    expect(againRoute.rejected).toEqual([]);
    expect(fs.existsSync(path.join(outboxDir(p, REVIEWER), "sent", reviewReplyFileName(ATTEMPT)))).toBe(true);
    const again = fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((name) => name.endsWith(".md"));
    expect(again).toEqual(first);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("reviewer rejects: no failure mail, one exit each (F5)", () => {
    const p = project();
    const attempt = ATTEMPT;
    const token = reviewReplyToken(INPUT, attempt);
    const name = reviewReplyFileName(attempt);
    const rejectOne = (bound: ReturnType<typeof routing>, fileName: string, text: string, reason: string) => {
      put(p, REVIEWER, fileName, text);
      const r = routeOutboxes(p, undefined, bound);
      expect(r.rejected.map((item) => item.reason)).toEqual([reason]);
      expect(fs.existsSync(r.rejected[0]?.file ?? "")).toBe(true);
      expect(path.basename(r.rejected[0]?.file ?? "")).toBe(fileName);
      expect(reviewerFailures(p)).toEqual([]);
      const left = path.join(outboxDir(p, REVIEWER), fileName);
      if (fs.existsSync(left)) fs.rmSync(left);
    };

    rejectOne(routing({ attemptId: undefined, inputId: undefined }), "outside.md", mail(goodFm()), "written outside a reviewer wake");
    rejectOne(routing(), "notes.md", mail(goodFm()), `not the reply file of attempt ${attempt}`);
    rejectOne(routing(), name, "not frontmatter\n", "unparseable (missing frontmatter (--- ... ---))");
    const duplicate = `to: ${IMPLEMENTER}\ntype: reply\nsubject: review\nverdict: pass\nreply_to: ${token}\nreply_to: stale`;
    let duplicateMessage = "";
    try {
      parseRaw(mail(duplicate));
    } catch (e) {
      duplicateMessage = (e as Error).message;
    }
    rejectOne(routing(), name, mail(duplicate), `unparseable (${duplicateMessage})`);
    rejectOne(routing(), name, mail(`${goodFm()}\nrun_id: wrong-run`), RUN_ID_REASON("wrong-run"));
    rejectOne(routing(), name, mail(goodFm().replace(`\nreply_to: ${token}`, "")), "missing or stale reviewer reply_to");
    rejectOne(routing(), name, mail(goodFm().replace(token, reviewReplyToken(INPUT, "claim-1-a9"))), "missing or stale reviewer reply_to");
    rejectOne(routing(), name, mail(goodFm().replace(`to: ${IMPLEMENTER}`, "to: lead")), "reviewer mail must go to `fe-member` (got `lead`)");
    rejectOne(routing(), name, mail(goodFm().replace("type: reply", "type: task")), "reviewer mail must be a `reply` (got `task`)");

    put(p, REVIEWER, name, mail(goodFm()));
    expect(routeOutboxes(p, undefined, routing()).rejected).toEqual([]);
    put(p, REVIEWER, name, mail(goodFm(), "## Changes\nsecond\n## Verification\nNone\n## Open items\nNone\n## Risks\nNone"));
    const second = routeOutboxes(p, undefined, routing());
    expect(second.rejected.map((item) => item.reason)).toEqual([`second reply in attempt ${attempt}`]);
    expect(fs.existsSync(second.rejected[0]?.file ?? "")).toBe(true);
    expect(reviewerFailures(p)).toEqual([]);
    expect(fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((item) => item.endsWith(".md"))).toHaveLength(1);
  });

  it("missing headings → warning only, delivered, no format count", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm(), "no headings"));
    const r = routeOutboxes(p, undefined, routing());
    expect(r.rejected).toEqual([]);
    expect(r.delivered).toHaveLength(1);
    expect(r.warnings.map((item) => item.missing)).toEqual([["Changes", "Verification", "Open items", "Risks"]]);
    expect(formatRejections(p.run?.dir ?? "", formatRejectionKey(REVIEWER, "reply", "review"))).toBe(0);
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "format-rejections.json"))).toBe(false);
    const [file] = fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((item) => item.endsWith(".md"));
    const raw = fs.readFileSync(path.join(inboxDir(p, IMPLEMENTER), file ?? ""), "utf8");
    expect(raw).toContain(formatWarning("reply", ["Changes", "Verification", "Open items", "Risks"]));
    expect(parseRaw(raw).data.verdict).toBe("pass");
    expect(reviewerFailures(p)).toEqual([]);
  });

  it("second reply in the same attempt rejected, also after a crash at route:moved (F5)", () => {
    const p = project();
    const name = reviewReplyFileName(ATTEMPT);
    put(p, REVIEWER, name, mail(goodFm()));
    setFaultHook((step) => {
      if (step === "route:moved") throw new Error("crash at route:moved");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash at route:moved/);
    setFaultHook(undefined);
    expect(fs.existsSync(path.join(outboxDir(p, REVIEWER), "sent", name))).toBe(true);
    put(p, REVIEWER, name, mail(goodFm(), "## Changes\nlate\n## Verification\nNone\n## Open items\nNone\n## Risks\nNone"));
    const r = routeOutboxes(p, undefined, routing());
    expect(r.rejected.map((item) => item.reason)).toEqual([`second reply in attempt ${ATTEMPT}`]);
    expect(reviewerFailures(p)).toEqual([]);
    expect(fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((item) => item.endsWith(".md"))).toHaveLength(1);
  });

  it("late a1 file is rejected before any journal intent; a2 fail is delivered (F2)", () => {
    const p = project();
    const a1 = "claim-1-a1";
    const a2 = "claim-1-a2";
    const input2 = "input-a2";
    const file1 = put(p, REVIEWER, reviewReplyFileName(a1), mail(goodFm(a1, "input-a1").replace("verdict: pass", "verdict: pass")));
    const file2 = put(p, REVIEWER, reviewReplyFileName(a2), mail(goodFm(a2, input2).replace("verdict: pass", "verdict: fail")));
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-01-01T00:00:02Z");
    fs.utimesSync(file1, older, older);
    fs.utimesSync(file2, newer, newer);
    const st = fs.statSync(file1);
    const a1Key = reviewerReplySourceKey(sourceIdFrom(REVIEWER, path.basename(file1), st.mtimeMs, fs.readFileSync(file1)), a1);
    const r = routeOutboxes(p, undefined, routing({ attemptId: a2, inputId: input2 }));
    expect(r.rejected.map((item) => item.reason)).toEqual([`not the reply file of attempt ${a2}`]);
    expect(r.delivered.map((item) => item.verdict)).toEqual(["fail"]);
    const journal = fs.readFileSync(path.join(p.run?.dir ?? "", "mail", "journal.jsonl"), "utf8");
    const intents = journal.split("\n").filter((line) => line.includes('"t":"intent"'));
    expect(intents).toHaveLength(1);
    expect(journal).not.toContain(a1Key);
    const [inbox] = fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((item) => item.endsWith(".md"));
    expect(parseRaw(fs.readFileSync(path.join(inboxDir(p, IMPLEMENTER), inbox ?? ""), "utf8")).data).toMatchObject({
      verdict: "fail",
      reply_to: input2,
    });
    expect(reviewerFailures(p)).toEqual([]);
  });

  it("same bytes, name and mtime under two attempt salts → two source keys and two ids", () => {
    const bytes = Buffer.from("same reply bytes\n");
    const name = "reply-claim-1-a1.md";
    const mtimeMs = 1_700_000_000_123.6;
    const base = sourceIdFrom(REVIEWER, name, mtimeMs, bytes);
    const expected = crypto
      .createHash("sha256")
      .update(`${REVIEWER}\0${name}\0${Math.round(mtimeMs)}\0`)
      .update(bytes)
      .digest("hex")
      .slice(0, 16);
    expect(base).toBe(expected);
    const first = reviewerReplySourceKey(base, "claim-1-a1");
    const second = reviewerReplySourceKey(base, "claim-1-a2");
    expect(first).toBe(`${base}@claim-1-a1`);
    expect(second).toBe(`${base}@claim-1-a2`);
    expect(first).not.toBe(second);
    expect(deterministicId(first, IMPLEMENTER)).not.toBe(deterministicId(second, IMPLEMENTER));
    const p = project();
    const file = path.join(env.root, name);
    fs.writeFileSync(file, bytes);
    expect(sourceIdOf(REVIEWER, file)).toBe(sourceIdFrom(REVIEWER, name, fs.statSync(file).mtimeMs, bytes));
  });

  it("symlinked reviewer reply is rejected unread", () => {
    const p = project();
    const outside = path.join(env.root, "outside-reply.md");
    const marker = "SYMLINK-TARGET-NOT-READ";
    write(outside, mail(goodFm(), `## Changes\n${marker}\n## Verification\nNone\n## Open items\nNone\n## Risks\nNone`));
    const link = path.join(outboxDir(p, REVIEWER), reviewReplyFileName(ATTEMPT));
    fs.symlinkSync(outside, link);
    const reads = pathReads(link, () => {
      const also = pathReads(outside, () => {
        const r = routeOutboxes(p, undefined, routing());
        expect(r.rejected.map((item) => item.reason)).toEqual(["symlink"]);
        expect(fs.lstatSync(r.rejected[0]?.file ?? "").isSymbolicLink()).toBe(true);
      });
      expect(also).toBe(0);
    });
    expect(reads).toBe(0);
    expect(fs.readFileSync(outside, "utf8")).toContain(marker);
    expect(fs.existsSync(inboxDir(p, IMPLEMENTER))).toBe(true);
    expect(fs.readdirSync(inboxDir(p, IMPLEMENTER)).filter((item) => item.endsWith(".md"))).toEqual([]);
    expect(reviewerFailures(p)).toEqual([]);
  });

  it("no review argument → reviewer-named sender routes exactly as before", () => {
    const p = project();
    const sourceFile = put(p, REVIEWER, "note.md", mail("to: lead\ntype: reply\nsubject: note\nverdict: pass", REPLY_BODY));
    const before = fs.readFileSync(sourceFile);
    const r = routeOutboxes(p);
    expect(r.rejected).toEqual([]);
    expect(r.delivered).toHaveLength(1);
    const sent = path.join(outboxDir(p, REVIEWER), "sent", "note.md");
    expect(fs.readFileSync(sent).equals(before)).toBe(true);
    const [inbox] = fs.readdirSync(inboxDir(p, "lead")).filter((item) => item.endsWith(".md"));
    const raw = fs.readFileSync(path.join(inboxDir(p, "lead"), inbox ?? ""), "utf8");
    expect(front(raw)).not.toMatch(/^verdict:/m);
    expect(parseRaw(raw).data.id).toBe(deterministicId(sourceIdOf(REVIEWER, sent), "lead"));
    expect(parseRaw(raw).data.id).not.toBe(deterministicId(reviewerReplySourceKey(sourceIdOf(REVIEWER, sent), ATTEMPT), "lead"));
  });

  it("reply_to wire is one bare task-id line", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const r = routeOutboxes(p, undefined, routing());
    expect(r.delivered).toHaveLength(1);
    const [raw] = inboxTexts(p, IMPLEMENTER);
    const lines = (raw ?? "").split("\n").filter((line) => /^reply_to:/.test(line));
    expect(lines).toEqual([`reply_to: ${INPUT}`]);
    expect(raw ?? "").not.toContain("@");
    expect(raw ?? "").toContain("verdict: pass");
    expect(raw ?? "").toContain(`thread: ${THREAD}`);
  });

  it("wrong basename is not opened", () => {
    const p = project();
    const dir = outboxDir(p, REVIEWER);
    const bad = path.join(dir, "bad.md");
    const fifo = path.join(dir, "pipe.md");
    const expected = path.join(dir, reviewReplyFileName(ATTEMPT));
    write(bad, ":\n  - [");
    execFileSync("mkfifo", [fifo]);
    const reason = `not the reply file of attempt ${ATTEMPT}`;
    const first = openCounts([bad, fifo], () => {
      const r = routeOutboxes(p, undefined, routing());
      expect(r.rejected.map((item) => item.reason).sort()).toEqual([reason, reason]);
    });
    expect(first.get(bad)).toBe(0);
    expect(first.get(fifo)).toBe(0);

    const parked = path.join(env.root, "pipe.md");
    fs.renameSync(fifo, parked);
    fs.renameSync(bad, expected);
    const parsed = openCounts([expected], () => {
      const r = routeOutboxes(p, undefined, routing());
      expect(r.rejected.map((item) => item.reason).join("\n")).toMatch(/^unparseable \(/);
    });
    expect(parsed.get(expected)).toBeGreaterThan(0);

    if (fs.existsSync(expected)) fs.rmSync(expected);
    fs.renameSync(parked, expected);
    const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const opened = openCounts([expected], () => {
      const started = Date.now();
      const r = routeOutboxes(p, undefined, routing());
      expect(Date.now() - started).toBeLessThan(2000);
      expect(r.rejected.map((item) => item.reason)).toContain("not_regular");
      expect(r.delivered).toEqual([]);
    }, (file, mode) => {
      if (file === expected && (mode & flags) !== flags) throw new Error(`FIFO opened without O_NOFOLLOW|O_NONBLOCK (${mode})`);
    });
    expect(opened.get(expected)).toBeGreaterThan(0);
  });

  it("other recipient does not consume the attempt", () => {
    const p = project();
    const journal = new RouteJournal(p.run?.dir ?? "");
    journal.intent({
      source: `other-recipient@${ATTEMPT}`,
      to: "lead",
      msg_id: "ab12cd34",
      file: "seeded.md",
      created: "2026-01-01T00:00:00.000Z",
    });
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const r = routeOutboxes(p, undefined, routing());
    expect(r.rejected).toEqual([]);
    expect(r.delivered.map((item) => item.to)).toEqual([IMPLEMENTER]);
  });

  it("container to does not abort the batch", () => {
    const p = project();
    const token = reviewReplyToken(INPUT, ATTEMPT);
    put(
      p,
      REVIEWER,
      reviewReplyFileName(ATTEMPT),
      mail(`to:\n  toString: boom\ntype: reply\nsubject: bad\nverdict: pass\nreply_to: ${token}`),
    );
    put(p, REVIEWER, "legal.md", mail(goodFm()));
    const r = routeOutboxes(p, undefined, routing());
    expect(r.rejected.map((item) => item.reason)).toContain("rejected field to");
    expect(r.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
  });

  it("scalar priority and null fallback", () => {
    const p = project();
    const send = (attempt: string, fm: string) => {
      put(p, REVIEWER, reviewReplyFileName(attempt), mail(fm));
      return routeOutboxes(p, undefined, routing({ attemptId: attempt }));
    };
    const token = (attempt: string) => reviewReplyToken(INPUT, attempt);
    const priority = send("claim-1-b1", "to:\n  toString: boom\ntype: reply\nsubject: review\nverdict: pass\nreply_to: stale-token");
    expect(priority.rejected.map((item) => item.reason)).toEqual(["missing or stale reviewer reply_to"]);
    expect(priority.delivered).toEqual([]);

    const emptyTo = send("claim-1-b2", `to: null\ntype: reply\nsubject: review\nverdict: pass\nreply_to: ${token("claim-1-b2")}`);
    expect(emptyTo.rejected.map((item) => item.reason)).toEqual(["reviewer mail must go to `fe-member` (got ``)"]);

    const nullSubject = send("claim-1-b3", `to: ${IMPLEMENTER}\ntype: reply\nsubject: null\nverdict: pass\nreply_to: ${token("claim-1-b3")}`);
    expect(nullSubject.delivered.map((item) => item.subject)).toEqual(["(no subject)"]);
    expect(inboxTexts(p, IMPLEMENTER).some((raw) => raw.includes("subject: (no subject)"))).toBe(true);

    const trueSubject = send("claim-1-b4", `to: ${IMPLEMENTER}\ntype: reply\nsubject: true\nverdict: pass\nreply_to: ${token("claim-1-b4")}`);
    expect(trueSubject.delivered.map((item) => item.subject)).toEqual(["true"]);
    expect(inboxTexts(p, IMPLEMENTER).some((raw) => raw.includes('subject: "true"'))).toBe(true);

    const nullRun = send("claim-1-b5", `to: ${IMPLEMENTER}\ntype: reply\nsubject: review\nverdict: pass\nreply_to: ${token("claim-1-b5")}\nrun_id: null`);
    expect(nullRun.delivered).toEqual([]);
    expect(nullRun.rejected.map((item) => item.reason)).toEqual(['it is addressed to run "", but this is run "run-a"; mail never crosses runs.']);
    expect(nullRun.rejected[0]?.reason).not.toContain('"null"');
  });

  it("size boundary and frontmatter budget", () => {
    const p = project();
    const putBytes = (attempt: string, body: Buffer) => {
      fs.writeFileSync(path.join(outboxDir(p, REVIEWER), reviewReplyFileName(attempt)), body);
      return routeOutboxes(p, undefined, routing({ attemptId: attempt }));
    };
    const prefix = Buffer.from(mail(goodFm()));
    const exact = Buffer.concat([prefix, Buffer.alloc(65536 - prefix.length, 0x78)]);
    expect(exact.length).toBe(65536);
    const delivered = putBytes(ATTEMPT, exact);
    expect(delivered.rejected).toEqual([]);
    expect(delivered.delivered).toHaveLength(1);

    const overAttempt = "claim-1-over";
    const overPrefix = Buffer.from(mail(goodFm(overAttempt)));
    const over = Buffer.concat([overPrefix, Buffer.alloc(65537 - overPrefix.length, 0x78)]);
    expect(over.length).toBe(65537);
    const overParses = parserCalls(() => {
      const r = putBytes(overAttempt, over);
      expect(r.delivered).toEqual([]);
      expect(r.rejected.map((item) => item.reason)).toEqual(["oversize"]);
    });
    expect(overParses).toBe(0);

    const budgetAttempt = "claim-1-budget";
    const huge = mail(`${goodFm(budgetAttempt)}\npad: ${"a".repeat(9000)}`);
    expect(Buffer.byteLength(huge)).toBeLessThanOrEqual(65536);
    expect(Buffer.byteLength(huge)).toBeGreaterThan(8192);
    const budgetParses = parserCalls(() => {
      const r = putBytes(budgetAttempt, Buffer.from(huge));
      expect(r.delivered).toEqual([]);
      expect(r.rejected.map((item) => item.reason)).toEqual(["frontmatter over 8192 bytes"]);
    });
    expect(budgetParses).toBe(0);
  });

  it("expected name survives a crowd of wrong names", () => {
    const p = project();
    const dir = outboxDir(p, REVIEWER);
    const expected = reviewReplyFileName(ATTEMPT);
    const wrong: string[] = [];
    for (let i = 0; i < 70; i++) {
      const name = `wrong-${String(i).padStart(2, "0")}.md`;
      wrong.push(name);
      put(p, REVIEWER, name, "not yaml\n");
    }
    put(p, REVIEWER, expected, mail(goodFm()));
    const origOpen = fs.openSync;
    const origStat = fs.statSync;
    const origLstat = fs.lstatSync;
    let wrongOpens = 0;
    let wrongStats = 0;
    const watch = (target: fs.PathOrFileDescriptor) => {
      if (typeof target === "string" && wrong.includes(path.basename(target))) return true;
      return false;
    };
    fs.openSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
      if (watch(target)) wrongOpens += 1;
      return Reflect.apply(origOpen, this, [target, ...args]) as ReturnType<typeof fs.openSync>;
    } as typeof fs.openSync;
    fs.statSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
      if (watch(target)) wrongStats += 1;
      return Reflect.apply(origStat, this, [target, ...args]) as ReturnType<typeof fs.statSync>;
    } as typeof fs.statSync;
    fs.lstatSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
      if (watch(target)) wrongStats += 1;
      return Reflect.apply(origLstat, this, [target, ...args]) as ReturnType<typeof fs.lstatSync>;
    } as typeof fs.lstatSync;
    let r: ReturnType<typeof routeOutboxes>;
    try {
      r = routeOutboxes(p, undefined, routing());
    } finally {
      fs.openSync = origOpen;
      fs.statSync = origStat;
      fs.lstatSync = origLstat;
    }
    expect(wrongOpens).toBe(0);
    expect(wrongStats).toBe(0);
    expect(r.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(fs.existsSync(path.join(dir, "sent", expected))).toBe(true);
    expect(r.rejected.filter((item) => item.reason === "entry_cap")).toEqual([{ from: REVIEWER, file: dir, reason: "entry_cap" }]);
    for (const name of wrong) {
      expect(fs.existsSync(path.join(dir, name))).toBe(true);
      expect(fs.existsSync(path.join(dir, "rejected", name))).toBe(false);
      expect(fs.existsSync(path.join(dir, "sent", name))).toBe(false);
    }
  });

  it("symlink and fifo at the expected name", () => {
    const p = project();
    const dir = outboxDir(p, REVIEWER);
    const expected = path.join(dir, reviewReplyFileName(ATTEMPT));
    const outside = path.join(env.root, "symlink-target.md");
    const marker = "SYMLINK-TARGET-NOT-READ";
    write(outside, mail(goodFm(), `## Changes\n${marker}\n## Verification\nNone\n## Open items\nNone\n## Risks\nNone`));
    fs.symlinkSync(outside, expected);
    put(p, REVIEWER, "sibling.md", mail(goodFm()));
    const linked = routeOutboxes(p, undefined, routing());
    expect(linked.delivered).toEqual([]);
    expect(linked.rejected.map((item) => item.reason)).toContain("symlink");
    expect(linked.rejected.map((item) => item.reason)).toContain(`not the reply file of attempt ${ATTEMPT}`);
    expect(fs.readFileSync(outside, "utf8")).toContain(marker);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);

    if (fs.existsSync(expected)) fs.rmSync(expected);
    execFileSync("mkfifo", [expected]);
    const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const started = Date.now();
    let piped: ReturnType<typeof routeOutboxes> | undefined;
    openCounts([expected], () => {
      piped = routeOutboxes(p, undefined, routing());
    }, (file, mode) => {
      if (file === expected && (mode & flags) !== flags) throw new Error(`FIFO opened without O_NOFOLLOW|O_NONBLOCK (${mode})`);
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(piped?.delivered).toEqual([]);
    expect(piped?.rejected.map((item) => item.reason)).toContain("not_regular");
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
  });

  it("disappearance is one item", () => {
    const p = project();
    const expectedName = reviewReplyFileName(ATTEMPT);
    const expected = path.join(outboxDir(p, REVIEWER), expectedName);
    put(p, REVIEWER, expectedName, mail(goodFm()));
    put(p, REVIEWER, "other.md", mail(goodFm()));
    setFaultHook((step) => {
      if (step === "review:before-open") fs.rmSync(expected, { force: true });
    });
    const r = routeOutboxes(p, undefined, routing());
    expect(r.delivered).toEqual([]);
    expect(r.rejected.map((item) => item.reason)).toContain(`not the reply file of attempt ${ATTEMPT}`);
    const extras = r.rejected.filter((item) => item.reason !== `not the reply file of attempt ${ATTEMPT}`);
    expect(extras.length).toBeLessThanOrEqual(1);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
  });

  it("ENOSPC is not a reject", async () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const before = rejectedNames(p, REVIEWER);
    setFaultHook((step) => {
      if (step === "review:read") {
        const err = new Error("disk full") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      }
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/disk full/);
    expect(rejectedNames(p, REVIEWER)).toEqual(before);
    const solo = await import("../src/solo-review.js");
    expect(solo.reviewerIoDisposition("open_error:ENOSPC")).toBe("throw");
    expect(solo.reviewerIoDisposition("open_error:EIO")).toBe("throw");
    expect(solo.reviewerIoDisposition("open_error:EACCES")).toBe("item");
    expect(solo.reviewerIoDisposition("open_error:ENOENT")).toBe("absent");
  });
});
