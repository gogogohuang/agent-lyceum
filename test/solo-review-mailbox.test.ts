import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatWarning } from "../src/format.js";
import { formatRejectionKey, formatRejections } from "../src/format-rejections.js";
import { ensureProjectDirs, parseRaw, reviewerReplySourceKey, routeOutboxes, serialize } from "../src/mailbox.js";
import { deterministicId, parseReviewerSnapshotName, reviewerSnapshotName, RouteJournal, setFaultHook, sourceIdFrom, sourceIdOf } from "../src/message-store.js";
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

function settlementDir(p: ReturnType<typeof project>, attempt = ATTEMPT): string {
  return path.join(p.run?.dir ?? "", "mail", "attempts", attempt, "settlement");
}

function readSide(p: ReturnType<typeof project>, agent: string): { inbox: string[]; read: string[] } {
  const dir = inboxDir(p, agent);
  const inbox = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".md")).sort() : [];
  const readDir = path.join(dir, "read");
  const read = fs.existsSync(readDir) ? fs.readdirSync(readDir).filter((name) => name.endsWith(".md")).sort() : [];
  return { inbox, read };
}

/** How many times `dir` itself is listed while `fn` runs. Children are not counted. */
function outboxLists(dir: string, fn: () => void): number {
  const orig = fs.readdirSync;
  let n = 0;
  fs.readdirSync = function (this: unknown, target: fs.PathLike, ...args: unknown[]) {
    if (String(target) === dir) n += 1;
    return Reflect.apply(orig, this, [target, ...args]) as ReturnType<typeof fs.readdirSync>;
  } as typeof fs.readdirSync;
  try {
    fn();
  } finally {
    fs.readdirSync = orig;
  }
  return n;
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
    expect(fs.readdirSync(path.join(settlementDir(p), "sent")).some((item) => item.endsWith(`~${reviewReplyFileName(ATTEMPT)}`))).toBe(true);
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
      expect(path.basename(r.rejected[0]?.file ?? "")).toContain(path.basename(fileName, ".md"));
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
    expect(fs.readdirSync(path.join(settlementDir(p), "sent")).some((item) => item.endsWith(`~${name}`))).toBe(true);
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
    project();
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
    const slot = path.join(settlementDir(p), "incoming");
    const parsed = openCounts([slot], () => {
      const r = routeOutboxes(p, undefined, routing());
      expect(r.rejected.map((item) => item.reason).join("\n")).toMatch(/^unparseable \(/);
    });
    expect(parsed.get(slot)).toBeGreaterThan(0);

    if (fs.existsSync(expected)) fs.rmSync(expected);
    fs.renameSync(parked, expected);
    const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const opened = openCounts([slot], () => {
      const started = Date.now();
      const r = routeOutboxes(p, undefined, routing());
      expect(Date.now() - started).toBeLessThan(2000);
      expect(r.rejected.map((item) => item.reason)).toContain("not_regular");
      expect(r.delivered).toEqual([]);
    }, (file, mode) => {
      if (file === slot && (mode & flags) !== flags) throw new Error(`FIFO opened without O_NOFOLLOW|O_NONBLOCK (${mode})`);
    });
    expect(opened.get(slot)).toBeGreaterThan(0);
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
    expect(fs.readdirSync(path.join(settlementDir(p), "sent")).some((item) => item.endsWith(`~${expected}`))).toBe(true);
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
    const slot = path.join(settlementDir(p), "incoming");
    const opened = openCounts([slot], () => {
      piped = routeOutboxes(p, undefined, routing());
    }, (file, mode) => {
      if (file === slot && (mode & flags) !== flags) throw new Error(`FIFO opened without O_NOFOLLOW|O_NONBLOCK (${mode})`);
    });
    expect(opened.get(slot)).toBeGreaterThan(0);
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

  it("hard link is rejected and the captured bytes stay in settlement/rejected", () => {
    const p = project();
    const name = reviewReplyFileName(ATTEMPT);
    const text = mail(goodFm());
    const file = put(p, REVIEWER, name, text);
    const alias = path.join(env.root, "alias");
    fs.linkSync(file, alias);
    const r = routeOutboxes(p, undefined, routing());
    expect(r.delivered).toEqual([]);
    expect(r.rejected.map((item) => item.reason)).toEqual(["hard_link"]);
    expect(reviewerFailures(p)).toEqual([]);
    const rejectedDir = path.join(p.run?.dir ?? "", "mail", "attempts", ATTEMPT, "settlement", "rejected");
    const archived = fs.readdirSync(rejectedDir).filter((item) => item.startsWith("hard_link~"));
    expect(archived).toHaveLength(1);
    const archive = path.join(rejectedDir, archived[0] ?? "");
    expect(fs.readFileSync(archive).equals(Buffer.from(text))).toBe(true);
    expect(fs.statSync(archive).ino).not.toBe(fs.statSync(alias).ino);
    fs.writeFileSync(alias, "MUTATED-LINK");
    expect(fs.readFileSync(archive).equals(Buffer.from(text))).toBe(true);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
  });

  it("freezes the delivered verdict in a new inode", () => {
    const p = project();
    const name = reviewReplyFileName(ATTEMPT);
    const text = mail(goodFm());
    const file = put(p, REVIEWER, name, text);
    const fd = fs.openSync(file, "r+");
    try {
      const srcIno = fs.fstatSync(fd).ino;
      const r = routeOutboxes(p, undefined, routing());
      expect(r.rejected).toEqual([]);
      expect(r.delivered).toHaveLength(1);
      const sentDir = path.join(p.run?.dir ?? "", "mail", "attempts", ATTEMPT, "settlement", "sent");
      const snaps = fs.readdirSync(sentDir).filter((item) => !item.startsWith("."));
      expect(snaps).toHaveLength(1);
      const snapPath = path.join(sentDir, snaps[0] ?? "");
      expect(fs.statSync(snapPath).ino).not.toBe(srcIno);
      fs.writeSync(fd, Buffer.from("MUTATED-BY-FD"));
      fs.fsyncSync(fd);
      expect(fs.readFileSync(snapPath).equals(Buffer.from(text))).toBe(true);
      const [inbox] = inboxTexts(p, IMPLEMENTER);
      expect(inbox).toContain("verdict: pass");
      expect(inbox).not.toContain("MUTATED-BY-FD");
    } finally {
      fs.closeSync(fd);
    }
  });

  it("unbound reviewer mail stays at its path", () => {
    const p = project();
    const text = mail(goodFm());
    const file = put(p, REVIEWER, "outside.md", text);
    const before = fs.readFileSync(file);
    const mtimeNs = fs.lstatSync(file, { bigint: true }).mtimeNs;
    const rejectedDir = path.join(outboxDir(p, REVIEWER), "rejected");
    const beforeNames = fs.readdirSync(rejectedDir);
    const r = routeOutboxes(p, undefined, routing({ attemptId: undefined, inputId: undefined }));
    expect(r.rejected).toEqual([{ from: REVIEWER, file, reason: "written outside a reviewer wake" }]);
    expect(r.delivered).toEqual([]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.lstatSync(file, { bigint: true }).mtimeNs).toBe(mtimeNs);
    expect(fs.readdirSync(rejectedDir)).toEqual(beforeNames);
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "mail", "attempts"))).toBe(false);
    expect(reviewerFailures(p)).toEqual([]);
  });

  it.each([
    "review:source-claimed",
    "review:source-staged",
    "review:source-slot-cleared",
    "route:intent",
    "route:written",
    "route:delivered",
    "route:source-done",
    "route:moved",
  ])("replay after %s keeps the first verdict and ignores a second draft", (step) => {
    const p = project();
    const name = reviewReplyFileName(ATTEMPT);
    const first = mail(goodFm());
    const second = mail(
      goodFm().replace("verdict: pass", "verdict: fail"),
      "## Changes\nsecond draft\n## Verification\nNone\n## Open items\nNone\n## Risks\nNone",
    );
    put(p, REVIEWER, name, first);
    setFaultHook((hit) => {
      if (hit === step) throw new Error(`crash at ${step}`);
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(`crash at ${step}`);
    setFaultHook(undefined);
    put(p, REVIEWER, name, second);
    const r = routeOutboxes(p, undefined, routing());
    expect(r.rejected.map((item) => item.reason)).toEqual([`second reply in attempt ${ATTEMPT}`]);
    expect(reviewerFailures(p)).toEqual([]);
    const sentDir = path.join(p.run?.dir ?? "", "mail", "attempts", ATTEMPT, "settlement", "sent");
    const snaps = fs.readdirSync(sentDir).filter((item) => !item.startsWith("."));
    expect(snaps).toHaveLength(1);
    expect(fs.readFileSync(path.join(sentDir, snaps[0] ?? "")).equals(Buffer.from(first))).toBe(true);
    const journal = fs.readFileSync(path.join(p.run?.dir ?? "", "mail", "journal.jsonl"), "utf8");
    expect(journal.split("\n").filter((line) => line.includes('"t":"intent"'))).toHaveLength(1);
    const texts = inboxTexts(p, IMPLEMENTER);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("verdict: pass");
    expect(texts[0]).not.toContain("verdict: fail");
    expect(texts[0]).not.toContain("second draft");
    expect(fs.existsSync(path.join(outboxDir(p, REVIEWER), "sent", name))).toBe(false);
    const parsed = parseReviewerSnapshotName(snaps[0] ?? "");
    expect(parsed?.basename).toBe(name);
    const source = reviewerReplySourceKey(sourceIdFrom(REVIEWER, name, parsed?.mtimeMs ?? 0, Buffer.from(first)), ATTEMPT);
    const id = deterministicId(source, IMPLEMENTER);
    expect(r.delivered.map((item) => item.id).every((item) => item === id)).toBe(true);
    const loaded = new RouteJournal(p.run?.dir ?? "");
    const entry = loaded.get(source, IMPLEMENTER);
    expect(entry?.msg_id).toBe(id);
    expect(entry?.delivered).toBe(true);
    const want = serialize(
      {
        id,
        from: REVIEWER,
        to: IMPLEMENTER,
        thread: THREAD,
        reply_to: INPUT,
        type: "reply",
        subject: "review",
        created: entry?.created ?? "",
        run_id: "run-a",
        verdict: "pass",
      },
      REPLY_BODY,
    );
    const inboxRaw = fs.readFileSync(path.join(inboxDir(p, IMPLEMENTER), entry?.file ?? ""), "utf8");
    expect(inboxRaw).toBe(want);
    expect(parseRaw(inboxRaw).data.id).toBe(id);
    expect(readSide(p, IMPLEMENTER)).toEqual({ inbox: [entry?.file ?? ""], read: [] });
  });

  it("planted outbox sent and rejected symlinks do not receive the verdict", () => {
    const p = project();
    const outside = path.join(env.root, "outside-sent");
    fs.mkdirSync(outside);
    const marker = path.join(outside, "marker");
    fs.writeFileSync(marker, "MARKER");
    const markerNs = fs.lstatSync(marker, { bigint: true }).mtimeNs;
    const rejectedMarker = path.join(env.root, "rejected-marker");
    fs.writeFileSync(rejectedMarker, "REJECT-MARKER");
    const rejectedNs = fs.lstatSync(rejectedMarker, { bigint: true }).mtimeNs;
    const out = outboxDir(p, REVIEWER);
    fs.rmSync(path.join(out, "rejected"), { recursive: true });
    fs.symlinkSync(outside, path.join(out, "sent"));
    fs.symlinkSync(rejectedMarker, path.join(out, "rejected"));
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const r = routeOutboxes(p, undefined, routing());
    expect(r.delivered).toHaveLength(1);
    expect(r.rejected).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(["marker"]);
    expect(fs.readFileSync(marker, "utf8")).toBe("MARKER");
    expect(fs.lstatSync(marker, { bigint: true }).mtimeNs).toBe(markerNs);
    expect(fs.readFileSync(rejectedMarker, "utf8")).toBe("REJECT-MARKER");
    expect(fs.lstatSync(rejectedMarker, { bigint: true }).mtimeNs).toBe(rejectedNs);
  });

  it("ENOSPC on the snapshot link is thrown", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const orig = fs.linkSync;
    fs.linkSync = () => {
      const err = new Error("no space") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    };
    try {
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(expect.objectContaining({ code: "ENOSPC" }));
    } finally {
      fs.linkSync = orig;
    }
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "mail", "attempts", ATTEMPT, "settlement", "rejected"))).toBe(false);
  });

  it("EIO on the exclusive snapshot write is thrown", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const origOpen = fs.openSync;
    const origClose = fs.closeSync;
    const origWrite = fs.writeSync;
    // fd -> path while the fd is open. A closed fd is forgotten, so a reused number never points at the old path.
    const open = new Map<number, string>();
    let snapshotWrites = 0;
    let journalWrites = 0;
    fs.openSync = ((target: fs.PathOrFileDescriptor, flags?: fs.OpenMode, ...rest: unknown[]) => {
      const fd = Reflect.apply(origOpen, fs, [target, flags, ...rest]) as number;
      if (typeof target === "string") open.set(fd, target);
      return fd;
    }) as typeof fs.openSync;
    fs.closeSync = ((fd: number) => {
      open.delete(fd);
      return origClose.call(fs, fd);
    }) as typeof fs.closeSync;
    fs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number) => {
      const target = open.get(fd) ?? "";
      if (target.includes(`${path.sep}pending${path.sep}.tmp-`)) {
        snapshotWrites += 1;
        const err = new Error("io") as NodeJS.ErrnoException;
        err.code = "EIO";
        throw err;
      }
      if (target.endsWith(`${path.sep}journal.jsonl`)) journalWrites += 1;
      return origWrite.call(fs, fd, buffer, offset, length, position) as number;
    }) as typeof fs.writeSync;
    try {
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(expect.objectContaining({ code: "EIO" }));
    } finally {
      fs.openSync = origOpen;
      fs.closeSync = origClose;
      fs.writeSync = origWrite;
    }
    expect(snapshotWrites).toBe(1);
    expect(journalWrites).toBe(0);
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "mail", "journal.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "mail", "attempts", ATTEMPT, "settlement", "rejected"))).toBe(false);
  });

  it("EXDEV on the claim rename is thrown", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const orig = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith(`${path.sep}incoming`)) {
        const err = new Error("cross device") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      }
      return orig(from, to);
    }) as typeof fs.renameSync;
    try {
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(expect.objectContaining({ code: "EXDEV" }));
    } finally {
      fs.renameSync = orig;
    }
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "mail", "attempts", ATTEMPT, "settlement", "rejected"))).toBe(false);
    expect(fs.existsSync(path.join(outboxDir(p, REVIEWER), reviewReplyFileName(ATTEMPT)))).toBe(true);
  });

  it("replay after the pending link drops the temp alias and delivers the first verdict once", () => {
    const text = mail(goodFm());
    const name = reviewReplyFileName(ATTEMPT);
    const clean = project();
    const cleanEnv = env;
    const cleanFile = put(clean, REVIEWER, name, text);
    fs.utimesSync(cleanFile, new Date("2026-06-01T00:00:00.000Z"), new Date("2026-06-01T00:00:00.000Z"));
    let cleanId = "";
    let cleanInbox = Buffer.alloc(0);
    let cleanSnap = Buffer.alloc(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    try {
      const once = routeOutboxes(clean, undefined, routing());
      cleanId = once.delivered[0]?.id ?? "";
      cleanInbox = fs.readFileSync(once.delivered[0]?.file ?? "");
      const sentName = fs.readdirSync(path.join(settlementDir(clean), "sent")).find((item) => !item.startsWith(".")) ?? "";
      cleanSnap = fs.readFileSync(path.join(settlementDir(clean), "sent", sentName));
    } finally {
      vi.useRealTimers();
    }
    cleanEnv.cleanup();

    const p = project();
    const file = put(p, REVIEWER, name, text);
    fs.utimesSync(file, new Date("2026-06-01T00:00:00.000Z"), new Date("2026-06-01T00:00:00.000Z"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    try {
      setFaultHook((step) => {
        if (step === "review:pending-linked") throw new Error("crash at review:pending-linked");
      });
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash at review:pending-linked/);
      setFaultHook(undefined);
      const pending = path.join(settlementDir(p), "pending");
      const visible = fs.readdirSync(pending).filter((item) => !item.startsWith("."));
      expect(visible).toHaveLength(1);
      expect(fs.statSync(path.join(pending, visible[0] ?? "")).nlink).toBe(2);
      expect(fs.readdirSync(pending).some((item) => item.startsWith(".tmp-"))).toBe(true);
      const again = routeOutboxes(p, undefined, routing());
      expect(again.delivered.map((item) => item.id)).toEqual([cleanId]);
      expect(fs.readFileSync(again.delivered[0]?.file ?? "").equals(cleanInbox)).toBe(true);
      const sentDir = path.join(settlementDir(p), "sent");
      const sent = fs.readdirSync(sentDir).filter((item) => !item.startsWith("."));
      expect(sent).toHaveLength(1);
      expect(fs.readFileSync(path.join(sentDir, sent[0] ?? "")).equals(cleanSnap)).toBe(true);
      expect(fs.statSync(path.join(sentDir, sent[0] ?? "")).nlink).toBe(1);
      expect(fs.readdirSync(sentDir).filter((item) => item.startsWith(".tmp-"))).toEqual([]);
      expect(fs.readdirSync(pending).filter((item) => item.startsWith(".tmp-"))).toEqual([]);
      expect(routeOutboxes(p, undefined, routing()).delivered).toEqual([]);
      expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("intent with no snapshot and no inbox or read copy is corruption", () => {
    const p = project();
    const journal = new RouteJournal(p.run?.dir ?? "");
    journal.intent({
      source: `0123456789abcdef@${ATTEMPT}`,
      to: IMPLEMENTER,
      msg_id: "aa11bb22",
      file: "planned.md",
      created: "2026-01-01T00:00:00.000Z",
    });
    const live = mail(goodFm().replace("verdict: pass", "verdict: fail"));
    const draft = put(p, REVIEWER, reviewReplyFileName(ATTEMPT), live);
    const listed = outboxLists(outboxDir(p, REVIEWER), () => {
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/reviewer settlement corrupt for attempt claim-1-a1: intent 0123456789abcdef@claim-1-a1 has no snapshot and no inbox or read copy/);
    });
    expect(listed).toBe(0);
    expect(fs.readFileSync(draft, "utf8")).toBe(live);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    expect(reviewerFailures(p)).toEqual([]);
    expect(fs.existsSync(path.join(settlementDir(p), "incoming"))).toBe(false);
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/no snapshot and no inbox or read copy/);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    expect(fs.readFileSync(draft, "utf8")).toBe(live);
  });

  it.each(["inbox", "read"] as const)("a pass→fail change to the %s copy with only a pending snapshot is corruption", (location) => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    setFaultHook((step) => {
      if (step === "route:source-done") throw new Error("stop before sent rename");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow("stop before sent rename");
    setFaultHook(undefined);

    const root = settlementDir(p);
    const snapshots = fs.readdirSync(path.join(root, "pending"));
    expect(snapshots).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "sent"))).toBe(false);
    const journalFile = path.join(p.run?.dir ?? "", "mail", "journal.jsonl");
    const journalBytes = fs.readFileSync(journalFile);
    const [intent] = new RouteJournal(p.run?.dir ?? "").intentsEnding(`@${ATTEMPT}`, IMPLEMENTER);
    expect(intent?.delivered).toBe(true);
    const inbox = inboxDir(p, IMPLEMENTER);
    const inboxCopy = path.join(inbox, intent?.file ?? "");
    const readCopy = path.join(inbox, "read", intent?.file ?? "");
    const copy = location === "inbox" ? inboxCopy : readCopy;
    const other = location === "inbox" ? readCopy : inboxCopy;
    if (location === "read") {
      fs.mkdirSync(path.dirname(readCopy), { recursive: true });
      fs.renameSync(inboxCopy, readCopy);
    }
    const damaged = fs.readFileSync(copy, "utf8").replace("verdict: pass", "verdict: fail");
    expect(damaged).toContain("verdict: fail");
    fs.writeFileSync(copy, damaged);
    const draftBytes = mail(goodFm());
    const draft = put(p, REVIEWER, reviewReplyFileName(ATTEMPT), draftBytes);

    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/reviewer settlement corrupt.*planned copy/);
    expect(fs.readFileSync(draft, "utf8")).toBe(draftBytes);
    expect(fs.existsSync(path.join(root, "rejected"))).toBe(false);
    expect(fs.existsSync(path.join(root, "sent"))).toBe(false);
    expect(fs.readdirSync(path.join(root, "pending"))).toEqual(snapshots);
    expect(fs.readFileSync(journalFile)).toEqual(journalBytes);
    expect(fs.readFileSync(copy, "utf8")).toBe(damaged);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("pending replay accepts a dispatcher copy that grew past the reviewer cap after decoding", () => {
    const p = project();
    // 0xF0 repeated is invalid UTF-8: each byte decodes to U+FFFD (3 bytes), so 40,000 bytes become 120,000.
    const raw = Buffer.concat([Buffer.from(`---\n${goodFm()}\n---\n\n`), Buffer.alloc(40_000, 0xf0), Buffer.from("\n")]);
    expect(raw.length).toBeLessThanOrEqual(64 * 1024);
    const draft = path.join(outboxDir(p, REVIEWER), reviewReplyFileName(ATTEMPT));
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(draft, raw);
    setFaultHook((step) => {
      if (step === "route:source-done") throw new Error("stop before sent rename");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow("stop before sent rename");
    setFaultHook(undefined);

    const root = settlementDir(p);
    const [intent] = new RouteJournal(p.run?.dir ?? "").intentsEnding(`@${ATTEMPT}`, IMPLEMENTER);
    const copy = path.join(inboxDir(p, IMPLEMENTER), intent?.file ?? "");
    const before = fs.readFileSync(copy);
    expect(before.length).toBeGreaterThan(81_920);
    expect(fs.readdirSync(path.join(root, "pending"))).toHaveLength(1);

    expect(() => routeOutboxes(p, undefined, routing())).not.toThrow();
    expect(fs.readdirSync(path.join(root, "sent"))).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "pending")) ? fs.readdirSync(path.join(root, "pending")) : []).toEqual([]);
    expect(fs.readFileSync(copy).equals(before)).toBe(true);
  });

  it("a delivered copy one byte longer than expected is corruption", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    setFaultHook((step) => {
      if (step === "route:source-done") throw new Error("stop before sent rename");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow("stop before sent rename");
    setFaultHook(undefined);
    const [intent] = new RouteJournal(p.run?.dir ?? "").intentsEnding(`@${ATTEMPT}`, IMPLEMENTER);
    const copy = path.join(inboxDir(p, IMPLEMENTER), intent?.file ?? "");
    fs.appendFileSync(copy, "x");
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/reviewer settlement corrupt.*planned copy/);
  });

  it("a sent snapshot with no journal intent is corruption", () => {
    const p = project();
    const text = mail(goodFm());
    const snap = reviewerSnapshotName(reviewReplyFileName(ATTEMPT), 1_700_000_000_000);
    const sentDir = path.join(settlementDir(p), "sent");
    fs.mkdirSync(sentDir, { recursive: true });
    fs.writeFileSync(path.join(sentDir, snap), text);
    const live = mail(goodFm().replace("verdict: pass", "verdict: fail"));
    const draft = put(p, REVIEWER, reviewReplyFileName(ATTEMPT), live);
    const listed = outboxLists(outboxDir(p, REVIEWER), () => {
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(new RegExp(`sent snapshot ${snap} has no journal intent for attempt ${ATTEMPT}`));
    });
    expect(listed).toBe(0);
    expect(fs.existsSync(path.join(p.run?.dir ?? "", "mail", "journal.jsonl"))).toBe(false);
    expect(fs.readFileSync(draft, "utf8")).toBe(live);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    expect(reviewerFailures(p)).toEqual([]);
    env.cleanup();

    const other = project();
    new RouteJournal(other.run?.dir ?? "").intent({
      source: `abcdef0123456789@other-attempt`,
      to: IMPLEMENTER,
      msg_id: "abcd1234",
      file: "other.md",
      created: "2026-01-01T00:00:00.000Z",
    });
    const otherSent = path.join(settlementDir(other), "sent");
    fs.mkdirSync(otherSent, { recursive: true });
    fs.writeFileSync(path.join(otherSent, snap), text);
    const otherDraft = put(other, REVIEWER, reviewReplyFileName(ATTEMPT), live);
    expect(() => routeOutboxes(other, undefined, routing())).toThrow(/has no journal intent/);
    expect(fs.readFileSync(otherDraft, "utf8")).toBe(live);
    expect(inboxTexts(other, IMPLEMENTER)).toEqual([]);
    expect(reviewerFailures(other)).toEqual([]);
  });

  it("a delivered intent with neither inbox nor read copy is corruption", () => {
    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const first = routeOutboxes(p, undefined, routing());
    expect(first.delivered).toHaveLength(1);
    fs.rmSync(first.delivered[0]?.file ?? "");
    const live = mail(goodFm().replace("verdict: pass", "verdict: fail"));
    const draft = put(p, REVIEWER, reviewReplyFileName(ATTEMPT), live);
    const listed = outboxLists(outboxDir(p, REVIEWER), () => {
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/delivered intent for attempt claim-1-a1 has no inbox or read copy/);
    });
    expect(listed).toBe(0);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    expect(reviewerFailures(p)).toEqual([]);
    expect(fs.readFileSync(draft, "utf8")).toBe(live);
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/no inbox or read copy/);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
  });

  it("replay after the expected file's rejection still delivers the sibling once", () => {
    const p = project();
    const token = reviewReplyToken(INPUT, ATTEMPT);
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(`to:\n  toString: boom\ntype: reply\nsubject: bad\nverdict: pass\nreply_to: ${token}`));
    const good = mail(goodFm());
    put(p, REVIEWER, "legal.md", good);
    setFaultHook((step) => {
      if (step === "route:moved") throw new Error("crash after rejection moved");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash after rejection moved/);
    setFaultHook(undefined);
    const again = routeOutboxes(p, undefined, routing());
    expect(again.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([expect.stringContaining("verdict: pass")]);
    expect(inboxTexts(p, IMPLEMENTER)[0]).not.toContain("toString");
    expect(routeOutboxes(p, undefined, routing()).delivered).toEqual([]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
  });

  it("replay after the sibling claim keeps that basename's message id", () => {
    const token = reviewReplyToken(INPUT, ATTEMPT);
    const bad = mail(`to:\n  toString: boom\ntype: reply\nsubject: bad\nverdict: pass\nreply_to: ${token}`);
    const good = mail(goodFm());
    const when = new Date("2026-06-01T00:00:00.000Z");
    const clean = project();
    const cleanEnv = env;
    put(clean, REVIEWER, reviewReplyFileName(ATTEMPT), bad);
    const cleanSibling = put(clean, REVIEWER, "legal.md", good);
    fs.utimesSync(cleanSibling, when, when);
    const mtime = fs.statSync(cleanSibling).mtimeMs;
    const expectedId = deterministicId(reviewerReplySourceKey(sourceIdFrom(REVIEWER, "legal.md", mtime, Buffer.from(good)), ATTEMPT), IMPLEMENTER);
    const once = routeOutboxes(clean, undefined, routing());
    expect(once.delivered.map((item) => item.id)).toEqual([expectedId]);
    cleanEnv.cleanup();

    const p = project();
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), bad);
    const sibling = put(p, REVIEWER, "legal.md", good);
    fs.utimesSync(sibling, when, when);
    expect(fs.statSync(sibling).mtimeMs).toBe(mtime);
    let claims = 0;
    setFaultHook((step) => {
      if (step === "review:source-claimed" && ++claims === 2) throw new Error("crash after sibling claim");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash after sibling claim/);
    setFaultHook(undefined);
    const again = routeOutboxes(p, undefined, routing());
    expect(again.delivered.map((item) => item.id)).toEqual([expectedId]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
    expect(routeOutboxes(p, undefined, routing()).delivered).toEqual([]);
  });

  it("a directory at the expected name is one not_regular reject", () => {
    const p = project();
    const name = reviewReplyFileName(ATTEMPT);
    const dir = path.join(outboxDir(p, REVIEWER), name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "x"), "SECRET-CHILD");
    let walked = false;
    const origRead = fs.readdirSync;
    const origOpen = fs.openSync;
    const hit = (target: unknown) => {
      if (typeof target !== "string") return;
      if (target.includes(`${path.sep}incoming${path.sep}`) || target.includes(`${path.sep}${name}${path.sep}`) || target.includes(`${path.sep}not_regular~${name}${path.sep}`)) walked = true;
    };
    fs.readdirSync = function (this: unknown, target: fs.PathLike, ...args: unknown[]) {
      hit(target);
      return Reflect.apply(origRead, this, [target, ...args]) as ReturnType<typeof fs.readdirSync>;
    } as typeof fs.readdirSync;
    fs.openSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
      hit(target);
      return Reflect.apply(origOpen, this, [target, ...args]) as ReturnType<typeof fs.openSync>;
    } as typeof fs.openSync;
    let r: ReturnType<typeof routeOutboxes>;
    try {
      r = routeOutboxes(p, undefined, routing());
    } finally {
      fs.readdirSync = origRead;
      fs.openSync = origOpen;
    }
    expect(walked).toBe(false);
    expect(r.rejected.map((item) => item.reason)).toEqual(["not_regular"]);
    expect(r.delivered).toEqual([]);
    const rejectedDir = path.join(settlementDir(p), "rejected");
    const archived = fs.readdirSync(rejectedDir);
    expect(archived).toEqual([`not_regular~${name}`]);
    expect(fs.lstatSync(path.join(rejectedDir, archived[0] ?? "")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(rejectedDir, archived[0] ?? "", "x"), "utf8")).toBe("SECRET-CHILD");
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    put(p, REVIEWER, name, mail(goodFm()));
    const next = routeOutboxes(p, undefined, routing());
    expect(next.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
  });

  it("a directory at a sibling name is one not_regular reject", () => {
    const p = project();
    const token = reviewReplyToken(INPUT, ATTEMPT);
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(`to:\n  toString: boom\ntype: reply\nsubject: bad\nverdict: pass\nreply_to: ${token}`));
    const sibling = path.join(outboxDir(p, REVIEWER), "side.md");
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "x"), "SECRET-CHILD");
    let walked = false;
    const origRead = fs.readdirSync;
    const origOpen = fs.openSync;
    const hit = (target: unknown) => {
      if (typeof target === "string" && (target.includes(`${path.sep}incoming${path.sep}`) || target.includes(`${path.sep}side.md${path.sep}`) || target.includes(`${path.sep}not_regular~side.md${path.sep}`))) walked = true;
    };
    fs.readdirSync = function (this: unknown, target: fs.PathLike, ...args: unknown[]) {
      hit(target);
      return Reflect.apply(origRead, this, [target, ...args]) as ReturnType<typeof fs.readdirSync>;
    } as typeof fs.readdirSync;
    fs.openSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
      hit(target);
      return Reflect.apply(origOpen, this, [target, ...args]) as ReturnType<typeof fs.openSync>;
    } as typeof fs.openSync;
    let r: ReturnType<typeof routeOutboxes>;
    try {
      r = routeOutboxes(p, undefined, routing());
    } finally {
      fs.readdirSync = origRead;
      fs.openSync = origOpen;
    }
    expect(walked).toBe(false);
    expect(r.rejected.filter((item) => item.reason === "not_regular")).toHaveLength(1);
    expect(r.delivered).toEqual([]);
    const rejectedDir = path.join(settlementDir(p), "rejected");
    expect(fs.lstatSync(path.join(rejectedDir, "not_regular~side.md")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(rejectedDir, "not_regular~side.md", "x"), "utf8")).toBe("SECRET-CHILD");
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
    const next = routeOutboxes(p, undefined, routing());
    expect(next.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
  });

  it("a file swapped for a directory at the claim seam is one not_regular reject", () => {
    const p = project();
    const name = reviewReplyFileName(ATTEMPT);
    put(p, REVIEWER, name, mail(goodFm()));
    const incoming = path.join(settlementDir(p), "incoming");
    let planting = false;
    setFaultHook((step) => {
      if (step !== "review:source-claimed") return;
      planting = true;
      try {
        fs.rmSync(incoming, { force: true });
        fs.mkdirSync(incoming);
        fs.writeFileSync(path.join(incoming, "x"), "SECRET-CHILD");
      } finally {
        planting = false;
      }
    });
    let walked = false;
    const origRead = fs.readdirSync;
    const origOpen = fs.openSync;
    const hit = (target: unknown) => {
      if (planting) return;
      if (typeof target === "string" && (target.includes(`${path.sep}incoming${path.sep}`) || target.includes(`${path.sep}not_regular~${name}${path.sep}`))) walked = true;
    };
    fs.readdirSync = function (this: unknown, target: fs.PathLike, ...args: unknown[]) {
      hit(target);
      return Reflect.apply(origRead, this, [target, ...args]) as ReturnType<typeof fs.readdirSync>;
    } as typeof fs.readdirSync;
    fs.openSync = function (this: unknown, target: fs.PathOrFileDescriptor, ...args: unknown[]) {
      hit(target);
      return Reflect.apply(origOpen, this, [target, ...args]) as ReturnType<typeof fs.openSync>;
    } as typeof fs.openSync;
    let r: ReturnType<typeof routeOutboxes>;
    try {
      r = routeOutboxes(p, undefined, routing());
    } finally {
      fs.readdirSync = origRead;
      fs.openSync = origOpen;
      setFaultHook(undefined);
    }
    expect(walked).toBe(false);
    expect(r.rejected.map((item) => item.reason)).toEqual(["not_regular"]);
    expect(r.delivered).toEqual([]);
    const archived = path.join(settlementDir(p), "rejected", `not_regular~${name}`);
    expect(fs.lstatSync(archived).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(archived, "x"), "utf8")).toBe("SECRET-CHILD");
    expect(inboxTexts(p, IMPLEMENTER)).toEqual([]);
    put(p, REVIEWER, name, mail(goodFm()));
    const next = routeOutboxes(p, undefined, routing());
    expect(next.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
  });

  it("a replayed non-regular sibling is one item reject; a later pass sibling is still delivered", () => {
    const p = project();
    const token = reviewReplyToken(INPUT, ATTEMPT);
    put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(`to:\n  toString: boom\ntype: reply\nsubject: bad\nverdict: pass\nreply_to: ${token}`));
    fs.mkdirSync(path.join(outboxDir(p, REVIEWER), "side.md"));
    let claims = 0;
    setFaultHook((step) => {
      if (step === "review:source-claimed" && ++claims === 2) throw new Error("crash after sibling claim");
    });
    expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash after sibling claim/);
    setFaultHook(undefined);
    put(p, REVIEWER, "legal.md", mail(goodFm()));
    const again = routeOutboxes(p, undefined, routing());
    expect(again.delivered.map((item) => item.verdict)).toEqual(["pass"]);
    expect(again.rejected.filter((item) => item.reason.startsWith("not the reply file"))).toEqual([]);
    expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
    expect(routeOutboxes(p, undefined, routing()).delivered).toEqual([]);
  });

  describe("claimable reviewer names", () => {
    const longest = `${"a".repeat(226)}.md`;
    const tooLong = `${"a".repeat(227)}.md`;
    const wideLongest = `${"é".repeat(113)}.md`;
    const wideTooLong = `${"é".repeat(114)}.md`;

    function withBadExpected(p: ReturnType<typeof project>): void {
      const token = reviewReplyToken(INPUT, ATTEMPT);
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(`to:\n  toString: boom\ntype: reply\nsubject: bad\nverdict: pass\nreply_to: ${token}`));
    }

    it.each([
      ["a backslash", "a\\b.md"],
      ["a name over the byte budget", tooLong],
      ["a multibyte name over the byte budget", wideTooLong],
    ])("%s is one reject and does not stop a later legal sibling", (_label, bad) => {
      const p = project();
      withBadExpected(p);
      const badFile = put(p, REVIEWER, bad, mail(goodFm()));
      put(p, REVIEWER, "legal.md", mail(goodFm()));
      const first = routeOutboxes(p, undefined, routing());
      expect(first.delivered.map((item) => item.verdict)).toEqual(["pass"]);
      expect(fs.existsSync(badFile)).toBe(true);
      for (let i = 0; i < 2; i++) expect(() => routeOutboxes(p, undefined, routing())).not.toThrow();
      expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
    });

    it("an unclaimable sibling alone is rejected, never claimed or throwing", () => {
      const p = project();
      withBadExpected(p);
      const badFile = put(p, REVIEWER, tooLong, mail(goodFm()));
      const r = routeOutboxes(p, undefined, routing());
      expect(r.delivered).toEqual([]);
      expect(r.rejected.some((item) => item.file === badFile)).toBe(true);
      // Only the expected file was claimed; the refused name never reached the sidecar or the slot.
      expect(fs.readFileSync(path.join(settlementDir(p), "incoming.leaf"), "utf8")).toBe(reviewReplyFileName(ATTEMPT));
      expect(fs.existsSync(path.join(settlementDir(p), "incoming"))).toBe(false);
      expect(() => routeOutboxes(p, undefined, routing())).not.toThrow();
    });

    it.each([
      ["ASCII", longest],
      ["multibyte", wideLongest],
    ])("the longest accepted %s name is delivered, and a crash at the claim replays", (_label, name) => {
      const p = project();
      withBadExpected(p);
      put(p, REVIEWER, name, mail(goodFm()));
      let claims = 0;
      setFaultHook((step) => {
        if (step === "review:source-claimed" && ++claims === 2) throw new Error("crash after sibling claim");
      });
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/crash after sibling claim/);
      setFaultHook(undefined);
      const again = routeOutboxes(p, undefined, routing());
      expect(again.delivered.map((item) => item.verdict)).toEqual(["pass"]);
      expect(inboxTexts(p, IMPLEMENTER)).toHaveLength(1);
      expect(() => routeOutboxes(p, undefined, routing())).not.toThrow();
    });
  });

  it.each([
    ["a backslash", "a\\b.md"],
    ["230 UTF-8 bytes", `${"é".repeat(113)}a.md`],
  ])("rejects an incoming.leaf with %s before publishing evidence", (_label, leaf) => {
    const p = project();
    const root = settlementDir(p);
    const incoming = path.join(root, "incoming");
    const sidecar = path.join(root, "incoming.leaf");
    const draft = mail(goodFm());
    write(incoming, draft);
    write(sidecar, leaf);

    expect(() => routeOutboxes(p, undefined, routing())).toThrow(
      `reviewer settlement corrupt: ${sidecar} does not hold an outbox file name`,
    );
    expect(fs.readFileSync(incoming, "utf8")).toBe(draft);
    for (const stage of ["pending", "sent"]) {
      const dir = path.join(root, stage);
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    }
    expect(new RouteJournal(p.run?.dir ?? "").intentsEnding(`@${ATTEMPT}`, IMPLEMENTER)).toEqual([]);
    expect(readSide(p, IMPLEMENTER)).toEqual({ inbox: [], read: [] });
    expect(reviewerFailures(p)).toEqual([]);
  });

  describe("planned copy evidence with a sent snapshot", () => {
    function deliverPass(p: ReturnType<typeof project>, location: "inbox" | "read"): string {
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
      const [delivered] = routeOutboxes(p, undefined, routing()).delivered;
      if (!delivered) throw new Error("expected a delivered verdict");
      expect(delivered.verdict).toBe("pass");
      expect(fs.readdirSync(path.join(settlementDir(p), "sent"))).toHaveLength(1);
      if (location === "inbox") return delivered.file;
      const readDir = path.join(inboxDir(p, IMPLEMENTER), "read");
      fs.mkdirSync(readDir, { recursive: true });
      const copy = path.join(readDir, path.basename(delivered.file));
      fs.renameSync(delivered.file, copy);
      return copy;
    }

    it.each([
      ["read", `thread: ${THREAD}`, "thread: other-thread"],
      ["read", "verdict: pass", "verdict: fail"],
      ["inbox", "verdict: pass", "verdict: fail"],
    ] as const)("rejects the %s copy when %s differs from the snapshot", (location, before, after) => {
      const p = project();
      const copy = deliverPass(p, location);
      const original = fs.readFileSync(copy, "utf8");
      expect(original).toContain(before);
      const damaged = original.replace(before, after);
      fs.writeFileSync(copy, damaged);
      const live = mail(goodFm().replace("verdict: pass", "verdict: fail"));
      const draft = put(p, REVIEWER, reviewReplyFileName(ATTEMPT), live);
      const sent = path.join(settlementDir(p), "sent");
      const snapshots = fs.readdirSync(sent);

      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/reviewer settlement corrupt.*planned copy/);
      expect(fs.readFileSync(copy, "utf8")).toBe(damaged);
      expect(fs.readFileSync(draft, "utf8")).toBe(live);
      expect(fs.readdirSync(sent)).toEqual(snapshots);
      expect(readSide(p, IMPLEMENTER)[location]).toEqual([path.basename(copy)]);
      expect(readSide(p, IMPLEMENTER)[location === "read" ? "inbox" : "read"]).toEqual([]);
      expect(reviewerFailures(p)).toEqual([]);
    });

    it("keeps an intact read copy and rejects a later draft as second_reply", () => {
      const p = project();
      const copy = deliverPass(p, "read");
      const original = fs.readFileSync(copy, "utf8");
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm().replace("verdict: pass", "verdict: fail")));

      const result = routeOutboxes(p, undefined, routing());
      expect(result.delivered).toEqual([]);
      expect(result.rejected.map((item) => path.basename(item.file))).toEqual([`second_reply~${reviewReplyFileName(ATTEMPT)}`]);
      expect(fs.readFileSync(copy, "utf8")).toBe(original);
      expect(readSide(p, IMPLEMENTER)).toEqual({ inbox: [], read: [path.basename(copy)] });
      expect(reviewerFailures(p)).toEqual([]);
    });
  });

  describe("planned copy evidence after the snapshot is gone", () => {
    function deliveredThenMoved(p: ReturnType<typeof project>, mutate?: (text: string) => string): { read: string; copy: string } {
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm()));
      expect(routeOutboxes(p, undefined, routing()).delivered).toHaveLength(1);
      const inbox = inboxDir(p, IMPLEMENTER);
      const name = fs.readdirSync(inbox).filter((n) => n.endsWith(".md"))[0] ?? "";
      fs.mkdirSync(path.join(inbox, "read"), { recursive: true });
      fs.renameSync(path.join(inbox, name), path.join(inbox, "read", name));
      fs.rmSync(path.join(settlementDir(p), "sent"), { recursive: true, force: true });
      const copy = path.join(inbox, "read", name);
      const text = fs.readFileSync(copy, "utf8");
      const next = mutate ? mutate(text) : text;
      if (next !== text) fs.writeFileSync(copy, next);
      return { read: inbox, copy };
    }

    it("a replaced read copy is corruption, whatever the later draft says", () => {
      const p = project();
      deliveredThenMoved(p, () => "not the planned reply");
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm().replace("verdict: pass", "verdict: fail")));
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/corrupt.*planned copy/);
      expect(readSide(p, IMPLEMENTER).inbox).toEqual([]);
      expect(reviewerFailures(p)).toEqual([]);
    });

    it.each([
      ["id", /^id: .*$/m, "id: 00000000"],
      ["to", /^to: .*$/m, "to: someone-else"],
      ["from", /^from: .*$/m, "from: someone-else"],
      ["type", /^type: .*$/m, "type: task"],
      ["thread", /^thread: .*$/m, "thread: other-thread"],
      ["reply_to", /^reply_to: .*$/m, "reply_to: other"],
      ["verdict", /^verdict: .*$/m, "verdict: maybe"],
    ])("a read copy with a different %s is corruption", (key, pattern, replacement) => {
      const p = project();
      const { copy } = deliveredThenMoved(p, (text) => {
        expect(pattern.test(text)).toBe(true);
        return text.replace(pattern, replacement);
      });
      expect(fs.readFileSync(copy, "utf8")).toContain(replacement);
      expect(key.length).toBeGreaterThan(0);
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm().replace("verdict: pass", "verdict: fail")));
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/corrupt.*planned copy/);
      expect(reviewerFailures(p)).toEqual([]);
    });

    it("a copy missing a compared field is corruption", () => {
      const p = project();
      deliveredThenMoved(p, (text) => text.replace(/^verdict: .*\n/m, ""));
      expect(() => routeOutboxes(p, undefined, routing())).toThrow(/corrupt.*planned copy/);
    });

    it("a valid copy keeps the first verdict and rejects the later draft", () => {
      const p = project();
      deliveredThenMoved(p);
      put(p, REVIEWER, reviewReplyFileName(ATTEMPT), mail(goodFm().replace("verdict: pass", "verdict: fail")));
      const r = routeOutboxes(p, undefined, routing());
      expect(r.delivered).toEqual([]);
      expect(r.rejected.map((item) => item.reason)).toEqual([`second reply in attempt ${ATTEMPT}`]);
      const sides = readSide(p, IMPLEMENTER);
      expect(sides.inbox.length + sides.read.length).toBe(1);
    });
  });
});
