import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeAskReply, type AskQuestion } from "../src/ask-reply.js";
import { deliver, ensureProjectDirs, listUnread, markRead, routeOutboxes, teamRevisions } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import { buildUserPrompt } from "../src/prompt.js";
import { revisionProblem } from "../src/revision-workflow.js";
import { bindRunProject } from "../src/run-store.js";
import { makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env.cleanup());

const summary = "QA rejected missing CSV. Export orders only via streaming. Check CSV headers. Any corrections?";
const source = "spec-abc001-1";
const confirmation = { id: source, text: summary, asker: "lead", delivered: true,
  answer: { by: "user", value: "Confirm this specification" } } satisfies AskQuestion;
const record = `## Decisions\nUser ${source} — ${summary}`;
const ruling = "\nChange: abc123\nEvidence: AC1\nGap: header order\nJudgment: out of scope\nRuling: defer\nResidual risks: manual review";

function setup() {
  env = makeEnv();
  const base = env.project();
  const dir = path.join(base.paths.runs, "revision");
  const project = bindRunProject(base, dir, "run");
  ensureProjectDirs(project);
  function reply(verdict?: "changes_requested" | "fail" | "pass", text = "", id?: string) {
    deliver(project, { id, type: "reply", from: verdict ? "qa-member" : "fe-member", to: "lead",
      verdict, subject: "report", body: withSections("reply", "Change: abc123\n" + text) });
    markRead(listUnread(project, "lead").map(m => m.file));
  }
  function answers(...questions: AskQuestion[]) {
    writeAskReply(dir, { status: "answered", askedBy: "lead", round: 4, questions });
  }
  function task(decisions = "", change = "abc123") {
    write(path.join(outboxDir(project,"lead"), "fix.md"),
      `---\nto: fe-member\ntype: task\nsubject: fix\nreply_to: ${change}\n---\n${withSections("task", "Change: " + change)}\n${decisions}\n`);
    return routeOutboxes(project);
  }
  function twoRounds() {
    reply("changes_requested", "", "abc001");
    answers(confirmation);
    reply(undefined, "Revision complete: 1");
    reply("fail");
    reply(undefined, "Revision complete: 2");
  }
  return { reply, task, answers, twoRounds,
    followup: () => deliver(project, { from: "user", type: "task", to: "lead", subject: "new task", body: "follow-up" }),
    prompt: () => buildUserPrompt(project, project.agents.lead!, []),
    done: (body: string) => revisionProblem(teamRevisions(project), body, "done") };
}

it("does not ask at kickoff or when QA passes", () => {
  const s = setup();
  expect(s.prompt()).not.toContain("spec-abc001");
  s.reply("pass", "", "abc001");
  expect(s.prompt()).not.toContain("Review and QA returns");
  expect(s.task().delivered).toHaveLength(1);
});

it("allows the first fix only with the confirmed summary and source", () => {
  const s = setup();
  s.reply("changes_requested", "", "abc001");
  expect(s.prompt()).toContain("spec-abc001-");
  s.answers(confirmation);
  expect(s.task(source).rejected).toHaveLength(1);
  expect(s.task(record).delivered).toHaveLength(1);
});

it("requires a fresh explicit answer to the corrected summary", () => {
  const s = setup();
  s.reply("fail", "", "abc001");
  const correction = { ...confirmation, answer: { by: "user" as const, value: "Add refunds" } };
  s.answers(correction);
  expect(s.task(record).rejected).toHaveLength(1);
  s.answers(correction, { ...confirmation, id: "spec-abc001-2" });
  expect(s.task(record.replace(source, "spec-abc001-2")).rejected).toHaveLength(1);
  const updated = { ...confirmation, id: "spec-abc001-2", text: summary + " Include refunds." };
  s.answers(correction, updated);
  expect(s.task(record).rejected).toHaveLength(1);
  expect(s.task(`## Decisions\n${updated.id} ${updated.text}`).delivered).toHaveLength(1);
});

it("holds the returned change on silence, defaults and answers for another change", () => {
  const s = setup();
  s.reply("fail", "", "abc001");
  expect(s.task().rejected).toHaveLength(1);
  s.answers({ ...confirmation, id: "spec-abc002-1" });
  expect(s.task(record).rejected).toHaveLength(1);
  s.answers({ ...confirmation, answer: { ...confirmation.answer, by: "default" } });
  expect(s.task(record).rejected).toHaveLength(1);
  expect(s.task("", "fff123").delivered).toHaveLength(1);
});

it.each(["request_change", "severity: major", "QA: failed"])("requires an evidence-based ruling after two fixes for %s", issue => {
  const s = setup();
  s.twoRounds();
  s.reply(undefined, issue);
  expect(s.prompt()).toContain("Recheck and adjudicate");
  expect(s.task(record).rejected[0]?.reason).toContain("No third round");
  expect(s.done(record)).toContain("Residual risks");
  expect(s.done(record + ruling)).toBeUndefined();
});

it("holds a disputed ruling until the delivered user answer is recorded", () => {
  const s = setup();
  s.twoRounds();
  s.reply("fail");
  const dispute = { id: "dispute-abc001-1", text: "Header order? Keep or change? Recommend keep.", asker: "lead" };
  s.answers(confirmation, dispute);
  expect(s.done(record + ruling)).toContain("Hold ruling");
  s.answers(confirmation, { ...dispute, delivered: true, answer: { by: "user", value: "Keep" } });
  expect(s.done(record + ruling)).toContain(dispute.id);
  expect(s.done(record + ruling + "\n" + dispute.id + " Keep")).toBeUndefined();
});

it("excludes initial and duplicate reviews and skips adjudication when fixed within two rounds", () => {
  const s = setup();
  s.reply("fail", "", "abc001");
  s.answers(confirmation);
  s.reply("changes_requested");
  expect(s.prompt()).toContain("0 revisions completed");
  s.reply(undefined, "Revision complete: 1");
  s.reply("fail");
  s.reply(undefined, "Revision complete: 1");
  expect(s.prompt()).toContain("Revision 2 may proceed");
  s.reply(undefined, "Revision complete: 2");
  s.reply("pass");
  expect(s.prompt()).not.toContain("Recheck and adjudicate");
  expect(s.done(record)).toBeUndefined();
});

it("keeps the two-round limit for the same change across an unrelated follow-up", () => {
  const s = setup();
  s.twoRounds();
  s.reply("fail");
  s.followup();
  expect(s.done("## Decisions\nNone")).toBeUndefined();
  expect(s.prompt()).not.toContain("Review and QA returns");
  expect(s.task(record).rejected[0]?.reason).toContain("No third round");
});
