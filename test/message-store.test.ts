import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { finishDone, listUnread, routeOutboxes } from "../src/mailbox.js";
import { beginAttempt, claimMessages, commitClaim, isClaimableReviewerBasename, loadClaim, parkOutbox, parseReviewerSnapshotName, publishExclusiveFile, recoverRunMail, reviewerSnapshotName, setFaultHook } from "../src/message-store.js";
import { inboxDir, outboxDir } from "../src/policy.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, withSections, makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  env?.cleanup();
});

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
type P = ReturnType<typeof bindRunProject>;

function bound(): P {
  env = makeEnv();
  const base = env.project();
  return bindRunProject(base, path.join(base.paths.runs, "run-a"), "run");
}
const sendFile = (p: P, from: string, to: string | string[], subject: string, type = "task") =>
  write(
    path.join(outboxDir(p, from), `${subject.replace(/\W+/g, "-")}.md`),
    `---\nto: ${JSON.stringify(to)}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, `body of ${subject}`)}\n`,
  );
/** Every copy of a subject that reached `agent`, whether still unread or already read. */
const copies = (p: P, agent: string, subject: string): string[] => {
  const dir = inboxDir(p, agent);
  const files = [...(fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((f) => path.join(dir, f)), ...(fs.existsSync(path.join(dir, "read")) ? fs.readdirSync(path.join(dir, "read")).map((f) => path.join(dir, "read", f)) : [])];
  return files.filter((f) => fs.statSync(f).isFile() && fs.readFileSync(f, "utf8").includes(`subject: ${subject}`));
};

/** Run `body` once per possible crash point: throw at the nth journal/rename/delivery step, then "restart" with `after`. */
function crashEverywhere(body: () => void, after: () => void, fresh: () => void): number {
  let points = 0;
  for (let n = 1; n < 60; n++) {
    fresh();
    let step = 0;
    let crashed = false;
    setFaultHook((name) => {
      if (++step === n) {
        crashed = true;
        throw new Error(`crash at ${name}`);
      }
    });
    try {
      body();
    } catch {
      /* the process "died" here */
    }
    setFaultHook(undefined);
    after();
    if (!crashed) return points;
    points++;
  }
  throw new Error("crash points never ran out");
}

describe("route journal: every crash point", () => {
  it("never loses or duplicates mail to either recipient of a two-recipient message", () => {
    let p!: P;
    const points = crashEverywhere(
      () => routeOutboxes(p),
      () => {
        routeOutboxes(p); // the restarted dispatcher routes again
        expect(copies(p, "fe-member", "split job")).toHaveLength(1);
        expect(copies(p, "qa-member", "split job")).toHaveLength(1);
        expect(fs.readdirSync(outboxDir(p, "lead")).filter((f) => f.endsWith(".md"))).toEqual([]);
        expect(fs.existsSync(path.join(outboxDir(p, "lead"), "sent", "split-job.md"))).toBe(true);
      },
      () => {
        env?.cleanup();
        p = bound();
        sendFile(p, "lead", ["fe-member", "qa-member"], "split job");
      },
    );
    expect(points).toBeGreaterThanOrEqual(6);
  });

  it("answers a rejected message once, however often it is interrupted", () => {
    let p!: P;
    crashEverywhere(
      () => routeOutboxes(p),
      () => {
        routeOutboxes(p);
        expect(copies(p, "fe-member", "Message bad.md was rejected")).toHaveLength(1);
      },
      () => {
        env?.cleanup();
        p = bound();
        write(path.join(outboxDir(p, "fe-member"), "bad.md"), "no frontmatter at all");
      },
    );
  });

  it("re-delivers with the same id and timestamp instead of inventing new ones", () => {
    const p = bound();
    sendFile(p, "lead", ["fe-member"], "stable");
    let step = 0;
    setFaultHook(() => {
      if (++step === 3) throw new Error("crash");
    });
    expect(() => routeOutboxes(p)).toThrow(/crash/);
    setFaultHook(undefined);
    routeOutboxes(p);
    const [file] = copies(p, "fe-member", "stable");
    const first = fs.readFileSync(file, "utf8");
    // YAML quotes an id that reads like a number (e.g. "9e207750"), so the quotes are optional
    expect(first).toMatch(/id: "?[0-9a-f]{8}"?/);
    // a second full pass over the same journal changes nothing
    routeOutboxes(p);
    expect(copies(p, "fe-member", "stable")).toEqual([file]);
    expect(fs.readFileSync(file, "utf8")).toBe(first);
  });

  it("delivers two identical messages the agent really sent twice", () => {
    const p = bound();
    sendFile(p, "lead", "fe-member", "again");
    routeOutboxes(p);
    const mtimeGap = new Date(Date.now() + 5000);
    // a body with the required headings is long enough to count as a repeat, so the second send answers another mail (reply_to)
    sendFile(p, "lead", "fe-member", "again");
    const again = path.join(outboxDir(p, "lead"), "again.md");
    fs.writeFileSync(again, fs.readFileSync(again, "utf8").replace("type: task\n", "type: task\nreply_to: other\n"));
    fs.utimesSync(again, mtimeGap, mtimeGap);
    routeOutboxes(p);
    expect(copies(p, "fe-member", "again")).toHaveLength(2);
  });
});

describe("done message", () => {
  it("stays in the outbox until the run has stored its result", () => {
    const p = bound();
    sendFile(p, "lead", "lead", "all done", "done");
    const r1 = routeOutboxes(p);
    expect(r1.done?.subject).toBe("all done");
    expect(fs.existsSync(path.join(outboxDir(p, "lead"), "all-done.md"))).toBe(true);
    // a restart before finishing finds it again
    expect(routeOutboxes(p).done?.subject).toBe("all done");
    finishDone(r1.done!.file);
    expect(fs.existsSync(path.join(outboxDir(p, "lead"), "all-done.md"))).toBe(false);
    expect(routeOutboxes(p).done).toBeUndefined();
  });
});

describe("input claims", () => {
  const seed = (p: P) => {
    fs.mkdirSync(inboxDir(p, "fe-member"), { recursive: true });
    sendFile(p, "lead", "fe-member", "job one");
    routeOutboxes(p);
    return listUnread(p, "fe-member");
  };

  it("marks input read only when the claim is committed, and finishes a half-done commit after a crash", () => {
    const p = bound();
    const msgs = seed(p);
    const claim = claimMessages(p.run!.dir, "fe-member", msgs);
    expect(listUnread(p, "fe-member")).toHaveLength(1); // claiming does not consume
    let step = 0;
    setFaultHook(() => {
      if (++step === 1) throw new Error("crash after the commit mark, before the move");
    });
    expect(() => commitClaim(p.run!.dir, claim.id)).toThrow(/crash/);
    setFaultHook(undefined);
    expect(loadClaim(p.run!.dir, claim.id).status).toBe("committed");
    expect(listUnread(p, "fe-member")).toHaveLength(1);
    const report = recoverRunMail(p.run!.dir);
    expect(report.finalized).toEqual([claim.id]);
    expect(listUnread(p, "fe-member")).toHaveLength(0); // committed mail is not woken again
  });

  it("leaves uncommitted input unread so it is handled again", () => {
    const p = bound();
    const claim = claimMessages(p.run!.dir, "fe-member", seed(p));
    const report = recoverRunMail(p.run!.dir);
    expect(report.abandoned.map((c) => c.id)).toEqual([claim.id]);
    expect(listUnread(p, "fe-member")).toHaveLength(1);
    expect(loadClaim(p.run!.dir, claim.id).status).toBe("abandoned");
  });
});

describe("dispatcher restart", () => {
  it("does not duplicate mail when the process dies while routing a lead's two-recipient task", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-a");
    const task = prepareTask({ text: "go", cwd: env.root, runDir });
    const mk =
      (log: string[]): Invoker =>
      async (i) => {
        log.push(i.agent.name);
        if (i.agent.name === "lead" && !i.userPrompt.includes("finished")) sendFile(i.project, "lead", ["fe-member", "qa-member"], "split job");
        else if (i.agent.name === "lead") sendFile(i.project, "lead", "lead", "all good", "done");
        else sendFile(i.project, i.agent.name, "lead", `${i.agent.name} finished`, "reply");
        return OK;
      };

    let step = 0;
    setFaultHook(() => {
      if (++step === 4) throw new Error("killed while routing");
    });
    await expect(runTeam({ project, task, runDir, invoker: mk([]), log: () => {} })).rejects.toThrow(/killed/);
    setFaultHook(undefined);

    const woken: string[] = [];
    const s = await runTeam({ project: env.project(), resume: loadRunState(runDir), runDir, invoker: mk(woken), log: () => {} });
    const p = bindRunProject(env.project(), runDir, "run");
    expect(copies(p, "fe-member", "split job")).toHaveLength(1);
    expect(copies(p, "qa-member", "split job")).toHaveLength(1);
    expect(woken.filter((a) => a === "fe-member")).toHaveLength(1);
    // the lead goes first once a reply is in, so qa-member may never be woken before it ends; it must never be woken twice
    expect(woken.filter((a) => a === "qa-member").length).toBeLessThanOrEqual(1);
    expect(s.endReason).toBe("done");
  });
});

describe("beginAttempt numbering", () => {
  let runDir: string;
  afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const start = () => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-attempt-"));
    const claim = claimMessages(runDir, "fe-member", [{ file: "x.md", meta: { id: "m1" } }]);
    const dir = path.join(runDir, "mail", "attempts");
    fs.mkdirSync(dir, { recursive: true });
    return { claim, dir };
  };
  /** Every entry under attempts/ with its content hash (files) or listing (directories). */
  const snapshot = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) {
          out[`${path.relative(dir, f)}/`] = "dir";
          walk(f);
        } else out[path.relative(dir, f)] = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      }
    };
    walk(dir);
    return out;
  };
  const good = (claimId: string, n: number) => JSON.stringify({ id: `${claimId}-a${n}`, claim_id: claimId, agent: "fe-member", n, status: "failed", started_at: "t" });

  it.each([
    ["a damaged a1 beside a valid a2 and an a1 outbox", (c: string, d: string) => {
      fs.writeFileSync(path.join(d, `${c}-a1.json`), "{ not json");
      fs.mkdirSync(path.join(d, `${c}-a1`, "outbox"), { recursive: true });
      fs.writeFileSync(path.join(d, `${c}-a1`, "outbox", "x.md"), "draft");
      fs.writeFileSync(path.join(d, `${c}-a2.json`), good(c, 2));
    }, 3],
    ["a damaged a1 and an a2 whose claim_id differs", (c: string, d: string) => {
      fs.writeFileSync(path.join(d, `${c}-a1.json`), "{ not json");
      fs.writeFileSync(path.join(d, `${c}-a2.json`), JSON.stringify({ id: `${c}-a2`, claim_id: "other", agent: "x", n: 2, status: "failed", started_at: "t" }));
    }, 3],
    ["only directories a1 and a4 and no JSON", (c: string, d: string) => {
      fs.mkdirSync(path.join(d, `${c}-a1`, "outbox"), { recursive: true });
      fs.writeFileSync(path.join(d, `${c}-a1`, "outbox", "x.md"), "draft");
      fs.mkdirSync(path.join(d, `${c}-a4`), { recursive: true });
    }, 5],
    ["a damaged highest a3", (c: string, d: string) => {
      fs.writeFileSync(path.join(d, `${c}-a1.json`), good(c, 1));
      fs.writeFileSync(path.join(d, `${c}-a2.json`), good(c, 2));
      fs.writeFileSync(path.join(d, `${c}-a3.json`), "");
    }, 4],
    ["another claim's a9 and a non-numeric suffix", (c: string, d: string) => {
      fs.writeFileSync(path.join(d, "zz-other-abc123-a9.json"), good("zz-other-abc123", 9));
      fs.mkdirSync(path.join(d, `${c}-a1x`), { recursive: true });
    }, 1],
  ])("%s", (_name, seedFn, expected) => {
    const { claim, dir } = start();
    seedFn(claim.id, dir);
    const before = snapshot(dir);
    const rec = beginAttempt(runDir, claim.id);
    expect(rec.n).toBe(expected);
    expect(rec.id).toBe(`${claim.id}-a${expected}`);
    expect(Object.keys(before)).not.toContain(`${rec.id}.json`);
    const after = snapshot(dir);
    for (const [k, v] of Object.entries(before)) expect(after[k]).toBe(v); // nothing existing was touched
  });

  it("refuses to number past the largest safe integer, before writing anything", () => {
    const { claim, dir } = start();
    fs.writeFileSync(path.join(dir, `${claim.id}-a${Number.MAX_SAFE_INTEGER}.json`), "{}");
    fs.writeFileSync(path.join(dir, `${claim.id}-a${Number.MAX_SAFE_INTEGER + 1}.json`), "{}");
    const before = snapshot(dir);
    const names = fs.readdirSync(dir).sort();
    expect(() => beginAttempt(runDir, claim.id)).toThrow(/attempt numbers exhausted/);
    expect(snapshot(dir)).toEqual(before);
    expect(fs.readdirSync(dir).sort()).toEqual(names);
  });
});

describe("parkOutbox overwrite", () => {
  it("default park replaces a same-named earlier file", () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-park-"));
    const outbox = path.join(runDir, "outbox");
    fs.mkdirSync(outbox);
    fs.writeFileSync(path.join(outbox, "a.md"), "first");
    parkOutbox(runDir, outbox, "c-a1");
    fs.writeFileSync(path.join(outbox, "a.md"), "second");
    parkOutbox(runDir, outbox, "c-a1");
    const parked = path.join(runDir, "mail", "attempts", "c-a1", "outbox", "a.md");
    expect(fs.readFileSync(parked, "utf8")).toBe("second");
    expect(fs.readdirSync(path.dirname(parked))).toEqual(["a.md"]);
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it("noOverwrite keeps the earlier bytes and stores the new file beside them", () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-park-"));
    const outbox = path.join(runDir, "outbox");
    fs.mkdirSync(outbox);
    fs.writeFileSync(path.join(outbox, "a.md"), "first");
    parkOutbox(runDir, outbox, "c-a1");
    fs.writeFileSync(path.join(outbox, "a.md"), "second");
    parkOutbox(runDir, outbox, "c-a1", { noOverwrite: true });
    const dest = path.join(runDir, "mail", "attempts", "c-a1", "outbox");
    expect(fs.readFileSync(path.join(dest, "a.md"), "utf8")).toBe("first");
    const extra = fs.readdirSync(dest).filter((name) => name !== "a.md");
    expect(extra).toHaveLength(1);
    expect(fs.readFileSync(path.join(dest, extra[0] ?? ""), "utf8")).toBe("second");
    fs.rmSync(runDir, { recursive: true, force: true });
  });
});

describe("publishExclusiveFile", () => {
  it("rejects an exclusive publish whose existing bytes differ", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-pub-"));
    try {
      publishExclusiveFile(dir, "snap.md", Buffer.from("same"));
      expect(() => publishExclusiveFile(dir, "snap.md", Buffer.from("same"))).not.toThrow();
      expect(() => publishExclusiveFile(dir, "snap.md", Buffer.from("other"))).toThrow(expect.objectContaining({ code: "EEXIST", message: expect.stringMatching(/different bytes/) }));
      expect(fs.readFileSync(path.join(dir, "snap.md")).equals(Buffer.from("same"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the write errno when temp cleanup fails", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-pub-"));
    const origWrite = fs.writeSync;
    const origRm = fs.rmSync;
    fs.writeSync = (() => {
      const err = new Error("disk") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    }) as typeof fs.writeSync;
    fs.rmSync = (() => {
      const err = new Error("cleanup") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }) as typeof fs.rmSync;
    try {
      expect(() => publishExclusiveFile(dir, "snap.md", Buffer.from("bytes"))).toThrow(expect.objectContaining({ code: "ENOSPC", cause: expect.objectContaining({ code: "EIO" }) }));
    } finally {
      fs.writeSync = origWrite;
      fs.rmSync = origRm;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isClaimableReviewerBasename draws one line at the derived-name budget", () => {
    const ok = [`${"a".repeat(226)}.md`, `${"é".repeat(113)}.md`, "x.md", "a b.md"];
    const no = [`${"a".repeat(227)}.md`, `${"é".repeat(114)}.md`, `${"é".repeat(113)}a.md`, "", ".md.md", ".hidden.md", "a.txt", "a\\b.md", "a/b.md", "a\0b.md"];
    for (const name of ok) expect(isClaimableReviewerBasename(name), name).toBe(true);
    for (const name of no) expect(isClaimableReviewerBasename(name), name).toBe(false);
    // The budget is real: the longest accepted name, with the longest prefix and collision suffix, is a legal file name.
    const longest = `${"a".repeat(226)}.md`;
    const worst = `${"open_ABCDEFGHIJKLMNOP"}~${longest.slice(0, -3)}~999.md`;
    expect(Buffer.byteLength(worst)).toBeLessThanOrEqual(255);
    expect(Buffer.byteLength(`${"é".repeat(113)}.md`) + 22 + 4).toBeLessThanOrEqual(255);
  });

  it("parseReviewerSnapshotName refuses a basename the claim would refuse", () => {
    expect(parseReviewerSnapshotName(reviewerSnapshotName("ok.md", 5))).toEqual({ basename: "ok.md", mtimeMs: 5 });
    expect(parseReviewerSnapshotName(`5~${"a".repeat(227)}.md`)).toBeUndefined();
    expect(parseReviewerSnapshotName("5~a\\b.md")).toBeUndefined();
    expect(parseReviewerSnapshotName("5~noext")).toBeUndefined();
  });
});
