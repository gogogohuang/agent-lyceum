import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deliver, listUnread } from "../src/mailbox.js";
import { attemptOutboxDir, beginAttempt, claimMessages, finishAttempt } from "../src/message-store.js";
import { bindRunProject } from "../src/run-store.js";
import { classifyReviewerMail } from "../src/solo-review.js";
import { readVerdict, reviewKey } from "../src/solo-review-io.js";
import { soloReviewProject } from "../src/solo.js";
import { makeEnv, withSections, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const good = { type: "reply", to: "fe-member", verdict: "pass", body: withSections("reply", "ok"), implementer: "fe-member" };

describe("classifyReviewerMail", () => {
  it("accepts a reply to the implementer with a verdict and every section", () => {
    for (const v of ["pass", "changes_requested", "fail"] as const) {
      expect(classifyReviewerMail({ ...good, verdict: v })).toEqual({ kind: "verdict", verdict: v });
    }
  });

  it("rejects no verdict, a done, another recipient and an unknown verdict", () => {
    expect(classifyReviewerMail({ ...good, verdict: undefined })).toEqual({ kind: "no-verdict" });
    expect(classifyReviewerMail({ ...good, type: "done" })).toEqual({ kind: "no-verdict" });
    expect(classifyReviewerMail({ ...good, to: "lead" })).toEqual({ kind: "no-verdict" });
    expect(classifyReviewerMail({ ...good, verdict: "ship" })).toEqual({ kind: "no-verdict" });
  });

  it("rejects a reply without ## Open items", () => {
    const body = good.body.replace(/^#+\s*Open items.*$/im, "");
    expect(classifyReviewerMail({ ...good, body })).toEqual({ kind: "no-verdict" });
  });
});

function bound() {
  env = makeEnv();
  const base = soloReviewProject(env.project(), "fe-member", "qa-member");
  const runDir = path.join(base.paths.runs, "run-r");
  fs.mkdirSync(runDir, { recursive: true });
  const p = bindRunProject(base, runDir, "run");
  deliver(p, { from: "dispatcher", to: "qa-member", type: "task", subject: "review", body: withSections("task", "review"), read_only: true });
  const claim = claimMessages(runDir, "qa-member", listUnread(p, "qa-member"));
  return { runDir, claim };
}
const mail = (v: string, subject = "review") => `---\nto: fe-member\ntype: reply\nsubject: ${subject}\nverdict: ${v}\n---\n\n${withSections("reply", v)}\n`;
function put(runDir: string, attempt: string, name: string, text: string) {
  const dir = attemptOutboxDir(runDir, attempt);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
}

describe("readVerdict", () => {
  it("takes the first qualifying reply by file name", () => {
    const { runDir, claim } = bound();
    const a = beginAttempt(runDir, claim.id);
    finishAttempt(runDir, a.id, "output_ready");
    put(runDir, a.id, "b.md", mail("fail", "second"));
    put(runDir, a.id, "a.md", mail("pass", "first"));
    put(runDir, a.id, "0.md", "not a mail at all");
    const r = readVerdict(runDir, claim.id, "fe-member");
    expect(r).toMatchObject({ kind: "verdict", verdict: "pass", reply: { subject: "first" } });
  });

  it("does not read another attempt's directory", () => {
    const { runDir, claim } = bound();
    const a1 = beginAttempt(runDir, claim.id);
    put(runDir, a1.id, "a.md", mail("pass"));
    finishAttempt(runDir, a1.id, "failed", { error: "x" });
    const a2 = beginAttempt(runDir, claim.id);
    finishAttempt(runDir, a2.id, "output_ready");
    expect(readVerdict(runDir, claim.id, "fe-member")).toEqual({ kind: "none" });
  });

  it("is none with no winning attempt", () => {
    const { runDir, claim } = bound();
    expect(readVerdict(runDir, claim.id, "fe-member")).toEqual({ kind: "none" });
  });
});

describe("reviewKey", () => {
  it("is deterministic and distinguishes stage, purpose and attempt", () => {
    expect(reviewKey({ source: "s", n: 1 }, "reply", "c1-a2")).toBe("review:s:1:reply:c1-a2");
    expect(reviewKey({ source: "s", n: 1 }, "task")).toBe("review:s:1:task");
    expect(reviewKey({ source: "s", n: 2 }, "reply", "c1-a2")).not.toBe(reviewKey({ source: "s", n: 1 }, "reply", "c1-a2"));
    expect(reviewKey({ source: "s", n: 1 }, "reply", "c1-a3")).not.toBe(reviewKey({ source: "s", n: 1 }, "reply", "c1-a2"));
  });
});
