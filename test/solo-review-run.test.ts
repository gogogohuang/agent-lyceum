import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { RunSession } from "../src/run-session.js";
import type { WorkspacePlan } from "../src/worktree.js";
import { setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { loadRunState, newRunState, saveRunState, type RunState } from "../src/run-store.js";
import type { ReviewStage } from "../src/solo-review.js";
import { soloProject, soloReviewProject } from "../src/solo.js";
import { exitCodeForOutcome } from "../src/schema.js";
import { buildStatusReport } from "../src/status.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, git, initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";
import { doneMail, inboxOf, OK, reviewerOutbox, reviewSetup, scripted as scriptedBy, verdictMail, type Script } from "./solo-review-helpers.js";

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  env?.cleanup();
});

const FIXTURE = path.join(__dirname, "fixtures", "solo-review", "no-reviewer.json");

function setup(opts: { feResume?: boolean; verify?: string; maxRounds?: number } = {}) {
  const r = reviewSetup(opts);
  env = r.env;
  return r;
}

const scripted = (s: Script) => scriptedBy(env, s);

const reviewOf = (s: RunState) => s.solo_review!;

describe("solo run with a reviewer", () => {
  it("pass: one run, two wakes, completed, the review recorded and in the commit", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({ review: () => "pass" });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
    expect(s.endReason).toBe("done");
    expect(s.outcome).toBe("completed");
    expect(exitCodeForOutcome(s.outcome)).toBe(0);
    const state = loadRunState(runDir);
    expect(state.schema_version).toBe(5);
    expect(state.reviews?.map((r) => [r.reviewer, r.verdict])).toEqual([["qa-member", "pass"]]);
    expect(reviewOf(state).stage).toMatchObject({ kind: "closed", verdict: "pass" });
    const tasks = inboxOf(runDir, "qa-member");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.meta).toMatchObject({ from: "dispatcher", type: "task", read_only: true });
    expect(tasks[0]!.body).toContain("Shipped.");
    const branch = s.resultBranch?.branch;
    expect(branch).toBeTruthy();
    const msg = execFileSync("git", ["-C", env.repo, "log", "-1", "--format=%B", branch!], { encoding: "utf8" });
    expect(msg).toContain("Reviewed-by: qa-member");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("**Outcome:** completed");
  });

  it("changes_requested once, then pass: same implementer session, a new review mail for the same done bytes", async () => {
    const { project, runDir, task } = setup({ feResume: true });
    const sc = scripted({ review: (n) => (n === 1 ? "changes_requested" : "pass") });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member", "fe-member", "qa-member"]);
    expect(s.outcome).toBe("completed");
    expect(sc.implInputs[1]!.sessionId).toBe("impl-session");
    expect(sc.implInputs[1]!.userPrompt).toContain("Finding 1: changes_requested");
    const tasks = inboxOf(runDir, "qa-member");
    expect(tasks).toHaveLength(2);
    expect(tasks[0]!.meta.id).not.toBe(tasks[1]!.meta.id);
    const state = loadRunState(runDir);
    expect(reviewOf(state).send_backs).toBe(1);
    expect(reviewOf(state).keep_session).toBeUndefined();
    expect(state.reviews?.at(-1)?.verdict).toBe("pass");
  });

  it("a third changes_requested ends partial with the last reply in result.md", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({ review: () => "changes_requested" });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken.filter((w) => w === "fe-member")).toHaveLength(3);
    expect(sc.woken.filter((w) => w === "qa-member")).toHaveLength(3);
    expect(s.endReason).toBe("done");
    expect(s.outcome).toBe("partial");
    expect(exitCodeForOutcome(s.outcome)).toBe(2);
    const result = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    expect(result).toContain("Finding 3: changes_requested");
    expect(result).toContain("Shipped.");
    expect(s.outcomeNote).toContain("send-back limit");
  });

  it("fail ends partial without waking the implementer again", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({ review: () => "fail" });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
    expect(s.outcome).toBe("partial");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("Finding 1: fail");
    expect(reviewOf(loadRunState(runDir)).stage).toMatchObject({ kind: "closed", verdict: "fail" });
  });

  it("no verdict: two read-only nudges, then partial, and no failure mail to the reviewer", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({ review: () => undefined });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member", "qa-member", "qa-member"]);
    expect(s.outcome).toBe("partial");
    const mail = inboxOf(runDir, "qa-member");
    expect(mail).toHaveLength(3);
    for (const m of mail) expect(m.meta).toMatchObject({ type: "task", read_only: true });
    expect(mail.some((m) => m.meta.type === "failure")).toBe(false);
    const state = loadRunState(runDir);
    expect(reviewOf(state).nudges).toBe(2);
    expect(reviewOf(state).stage).toMatchObject({ kind: "closed", verdict: "no-verdict" });
  });

  it("a partial done is not reviewed", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({
      impl: (i) => write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: half\noutcome: partial\n---\n\n## Result\nHalf.\n\n## Not done\nThe rest.\n`),
      review: () => "pass",
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member"]);
    expect(s.outcome).toBe("partial");
    expect(inboxOf(runDir, "qa-member")).toHaveLength(0);
  });

  it("a done that verify sends back is not reviewed; the next one is", async () => {
    const { project, runDir, task } = setup({ verify: "test -f ok.txt" });
    const sc = scripted({
      impl: (i, n) => {
        if (n === 2) write(path.join(i.workspace!.dir, "ok.txt"), "ok\n");
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), doneMail());
      },
      review: () => "pass",
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "fe-member", "qa-member"]);
    expect(s.outcome).toBe("completed");
    expect(inboxOf(runDir, "qa-member")).toHaveLength(1);
  });

  it("a reply file changed after the verdict was stored does not change the result (Review Focus 2)", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({ review: () => "fail" });
    setFaultHook((step) => {
      if (step !== "review:judged") return;
      const out = reviewerOutbox(sc.reviewInputs.at(-1)!);
      write(path.join(out, "verdict.md"), verdictMail("pass", 99));
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(s.outcome).toBe("partial");
    const state = loadRunState(runDir);
    expect(state.reviews?.some((r) => r.verdict === "pass")).toBe(false);
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("Finding 1: fail");
  });

  it("a reopen starts a new segment: counters reset and the earlier pass does not skip the review", async () => {
    const { project, runDir, task } = setup();
    const first = scripted({ review: (n) => (n === 1 ? "changes_requested" : "pass") });
    const s1 = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: first.invoker, log: () => {} });
    expect(s1.outcome).toBe("completed");
    expect(reviewOf(loadRunState(runDir)).send_backs).toBe(1);

    let seen: RunState["solo_review"];
    const second = scripted({
      impl: (i, n) => {
        if (n === 1) seen = loadRunState(runDir).solo_review;
        write(path.join(i.workspace?.dir ?? env.repo, "src", "logout.ts"), `export const w = ${n};\n`);
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), doneMail());
      },
      review: () => "pass",
    });
    const s2 = await runTeam({ project: env.project(), resume: loadRunState(runDir), runDir, followup: { text: "also add logout" }, invoker: second.invoker, log: () => {} });
    expect(seen).toMatchObject({ send_backs: 0, nudges: 0, stage: { kind: "implementing" } });
    expect(second.woken).toEqual(["fe-member", "qa-member"]);
    expect(s2.outcome).toBe("completed");
    const state = loadRunState(runDir);
    expect(reviewOf(state)).toMatchObject({ send_backs: 0, nudges: 0, reviewer: "qa-member" });
    expect(reviewOf(state).segment_start).toBe(state.reopened?.at(-1)?.at);
    // The second segment's commit names only its own review, not the first segment's changes_requested and pass.
    const msg = execFileSync("git", ["-C", env.repo, "log", "-1", "--format=%B", s2.resultBranch!.branch], { encoding: "utf8" });
    expect(msg.match(/^Reviewed-by: .*$/gm)).toEqual(["Reviewed-by: qa-member [pass]"]);
    expect(msg).not.toContain("[changes_requested]");
  });

  it("the reviewer's shared outbox is never routed: a pass written there after the wake is not delivered", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({ review: () => "fail" });
    const shared = path.join(runDir, "mail", "outbox", "qa-member");
    setFaultHook((step) => {
      // After the reviewer's wake and its folder check, before anything is routed.
      if (step === "wake:ready" && sc.reviewInputs.length === 1 && !fs.existsSync(path.join(shared, "late-pass.md"))) write(path.join(shared, "late-pass.md"), verdictMail("pass", 7));
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(s.outcome).toBe("partial");
    expect(inboxOf(runDir, "fe-member").some((m) => m.meta.verdict === "pass" || m.body.includes("Finding 7"))).toBe(false);
    expect(loadRunState(runDir).reviews?.map((r) => r.verdict)).toEqual(["fail"]);
  });

  it("a checkout run: the review mail's range and the review record use the checkout's head", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const sha = git(env.repo, "rev-parse", "HEAD");
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "build the login page", cwd: env.root, runDir });
    const plan: WorkspacePlan = { mode: "worktree", leadWorktree: false, taskBranch: "agent-lyceum/run-1/fe-member", baseRef: "origin/main", baseSha: sha, checkoutFrom: "main" };
    let head = "";
    const sc = scripted({
      impl: (i) => {
        write(path.join(env.repo, "src", "login.ts"), "export const v = 1;\n");
        git(env.repo, "add", "-A");
        git(env.repo, "commit", "-qm", "login");
        head = git(env.repo, "rev-parse", "HEAD");
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), doneMail());
      },
      review: () => "pass",
    });
    const s = await new RunSession({ project, plan, task, runDir, startCheckout: true, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} }).run();
    expect(s.outcome).toBe("completed");
    expect(head).not.toBe(sha);
    const mail = inboxOf(runDir, "qa-member");
    expect(mail).toHaveLength(1);
    expect(mail[0]!.body).toContain(`${sha}..${head}`);
    expect(loadRunState(runDir).reviews?.at(-1)?.head).toBe(head);
  });
});

describe("a reviewer that edits the repository, and identical replies", () => {
  it("a tracked file the reviewer edits is put back in the worktree, noted in the log, and its verdict still counts (spec 31.6 #5)", async () => {
    const { project, runDir, task } = setup();
    const lines: string[] = [];
    let editedIn: string | undefined;
    const sc = scripted({
      review: (n, i) => {
        editedIn = i.workspace?.dir;
        expect(editedIn).toBeTruthy();
        fs.writeFileSync(path.join(editedIn!, "src", "web", "a.txt"), "edited by the reviewer\n");
        write(path.join(reviewerOutbox(i), "verdict.md"), verdictMail("pass", n));
        return undefined;
      },
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: (l: string) => lines.push(l) });
    expect(s.outcome).toBe("completed");
    expect(loadRunState(runDir).reviews?.map((r) => r.verdict)).toEqual(["pass"]);
    expect(fs.readFileSync(path.join(editedIn!, "src", "web", "a.txt"), "utf8")).toBe("a\n");
    const events = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8");
    expect(events + lines.join("\n")).toContain("read-only-restored");
  });

  it("two replies with the same name, bytes and mtime get different message ids in the implementer's inbox (spec 31.9 #4)", async () => {
    const { project, runDir, task } = setup({ feResume: true });
    const FIXED = new Date("2026-01-01T00:00:00Z");
    const sc = scripted({
      review: (_n, i) => {
        const f = path.join(reviewerOutbox(i), "verdict.md");
        write(f, verdictMail("changes_requested", 1));
        fs.utimesSync(f, FIXED, FIXED);
        return undefined;
      },
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(s.outcome).toBe("partial");
    const replies = inboxOf(runDir, "fe-member").filter((m) => m.meta.type === "reply");
    expect(replies.length).toBeGreaterThanOrEqual(2);
    expect(new Set(replies.map((m) => m.meta.id)).size).toBe(replies.length);
    // Only the dispatcher's send-back counter differs; the reviewer's own text is the same.
    expect(new Set(replies.map((m) => m.body.replace(/send-back \d of \d/, "send-back"))).size).toBe(1);
  });
});

describe("the work under review stays the work that is committed (final review IMPORTANT 2)", () => {
  const committed = (branch: string, file: string) => execFileSync("git", ["-C", env.repo, "show", `${branch}:${file}`], { encoding: "utf8" });

  it("a reviewer write past the sandbox, then no verdict: the implementer is not woken, and the commit holds the reviewed content", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({
      review: (n, i) => {
        if (n === 1) {
          fs.writeFileSync(path.join(i.workspace!.dir, "src", "web", "a.txt"), "edited by the reviewer\n");
          return undefined;
        }
        return "pass";
      },
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member", "qa-member"]);
    expect(s.outcome).toBe("completed");
    expect(inboxOf(runDir, "fe-member").filter((m) => m.meta.from === "dispatcher")).toEqual([]);
    const state = loadRunState(runDir);
    expect(state.notes?.some((n) => n.includes("qa-member") && n.includes("put back"))).toBe(true);
    expect(state.notes?.some((n) => n.includes("The mail it sent was still delivered"))).toBe(false);
    expect(committed(s.resultBranch!.branch, "src/login.ts")).toBe("export const v = 1;\n");
    expect(execFileSync("git", ["-C", env.repo, "log", "-1", "--format=%B", s.resultBranch!.branch], { encoding: "utf8" })).toContain("Reviewed-by: qa-member");
  });

  it("the work changed after the review started: the pass does not finish the run, it ends partial (exit 2) without Reviewed-by", async () => {
    const { project, runDir, task } = setup();
    const sc = scripted({
      review: () => {
        // Something changes the implementer's worktree while the reviewer works.
        fs.writeFileSync(path.join(sc.implInputs[0]!.workspace!.dir, "src", "login.ts"), "export const v = 99;\n");
        return "pass";
      },
    });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
    expect(s.endReason).toBe("done");
    expect(s.outcome).toBe("partial");
    expect(exitCodeForOutcome(s.outcome)).toBe(2);
    expect(s.outcomeNote).toContain("changed after");
    expect(fs.readFileSync(path.join(runDir, "result.md"), "utf8")).toContain("**Outcome:** partial");
    const msg = execFileSync("git", ["-C", env.repo, "log", "-1", "--format=%B", s.resultBranch!.branch], { encoding: "utf8" });
    expect(msg).not.toContain("[pass]");
  });

  it("a checkout run: the reviewer has its own worktree and its edit is put back there (spec 31.6 #5)", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const sha = git(env.repo, "rev-parse", "HEAD");
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-1");
    const task = prepareTask({ text: "build the login page", cwd: env.root, runDir });
    const plan: WorkspacePlan = { mode: "worktree", leadWorktree: false, taskBranch: "agent-lyceum/run-1/fe-member", baseRef: "origin/main", baseSha: sha, checkoutFrom: "main" };
    let editedIn: string | undefined;
    const sc = scripted({
      impl: (i) => {
        write(path.join(env.repo, "src", "login.ts"), "export const v = 1;\n");
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), doneMail());
      },
      review: (n, i) => {
        editedIn = i.workspace?.dir;
        fs.writeFileSync(path.join(editedIn!, "src", "web", "a.txt"), "edited by the reviewer\n");
        write(path.join(reviewerOutbox(i), "verdict.md"), verdictMail("pass", n));
        return undefined;
      },
    });
    const s = await new RunSession({ project, plan, task, runDir, startCheckout: true, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} }).run();
    expect(s.outcome).toBe("completed");
    expect(editedIn).toBeTruthy();
    expect(path.resolve(editedIn!)).not.toBe(path.resolve(env.repo));
    expect(fs.readFileSync(path.join(editedIn!, "src", "web", "a.txt"), "utf8")).toBe("a\n");
    expect(fs.readFileSync(path.join(env.repo, "src", "web", "a.txt"), "utf8")).toBe("a\n");
    expect(fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8")).toContain("read-only-restored");
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
  });
});

describe("naming the reviewer", () => {
  it("a reviewer already on the project is not used: only soloReviewer starts a review", async () => {
    const { runDir, task } = setup();
    const sc = scripted({ review: () => "pass" });
    const s = await runTeam({ project: soloReviewProject(env.project(), "fe-member", "qa-member"), task, runDir, soloAgent: "fe-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member"]);
    expect(s.outcome).toBe("completed");
    const state = loadRunState(runDir);
    expect(state.solo_review).toBeUndefined();
    expect(state.schema_version).toBe(2);
  });
});

describe("the review record and the implementer's prompt", () => {
  it("stores and loads every stage kind", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "state-rt");
    fs.mkdirSync(runDir, { recursive: true });
    const report = { subject: "s", body: "b", from: "fe-member", head: "abc", open_pr: true as const, dispatcher_verification: { passed: true, text: "passed (t)" }, verification_section: "## Dispatcher verification" };
    const stages: ReviewStage[] = [
      { kind: "implementing" },
      { kind: "review", source: "src1", n: 0, report },
      { kind: "review", source: "src1", n: 1, report, nudged: true },
      { kind: "judged", source: "src1", n: 0, attempt: "c1-a1", verdict: "changes_requested", reply: { subject: "r", body: "x" }, report },
      { kind: "silent", source: "src1", n: 1, attempt: "c1-a2", report },
      { kind: "closed", source: "src1", n: 2, verdict: "no-verdict" },
      { kind: "closed", source: "src1", n: 2, verdict: "pass", report: { ...report, tree: "4b825dc6" }, end: { outcome: "completed" } },
      { kind: "closed", source: "src1", n: 2, verdict: "fail", report, end: { outcome: "partial", note: "The reviewer failed the work.", unresolved: { verdict: "fail", subject: "r", body: "x" } } },
    ];
    for (const stage of stages) {
      const state = newRunState({ run_id: "state-rt", project: "demo" });
      state.schema_version = 5;
      state.solo_review = { v: 1, reviewer: "qa-member", send_backs: 1, nudges: 1, segment_start: "2026-12-16T00:00:00.000Z", keep_session: true, stage };
      saveRunState(runDir, state);
      expect(loadRunState(runDir).solo_review).toEqual(state.solo_review);
    }
  });

  it("tells the implementer that the run ends only once the reviewer passes its done", () => {
    env = makeEnv();
    const reviewed = soloReviewProject(env.project(), "fe-member", "qa-member");
    const alone = soloProject(env.project(), "fe-member");
    const withReviewer = buildSystemPrompt(reviewed, reviewed.agents["fe-member"]!);
    expect(withReviewer).toContain("Once the reviewer passes it, that ends the run.");
    expect(withReviewer).not.toContain("That ends the run.");
    expect(buildSystemPrompt(alone, alone.agents["fe-member"]!)).toContain("That ends the run.");
  });

  it("a run that stops while the done is under review keeps the report in result.md", async () => {
    const { project, runDir, task } = setup({ maxRounds: 2 });
    const sc = scripted({ review: () => undefined });
    const s = await runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: () => {} });
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
    expect(s.endReason).toBe("max_rounds");
    const result = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
    expect(result).toContain("review did not finish (max_rounds)");
    expect(result).toContain("Shipped.");
    const state = loadRunState(runDir);
    expect(reviewOf(state).stage.kind).toBe("review");
    expect(state.notes?.some((n) => n.includes("review did not finish"))).toBe(true);
  });
});

/** Run ids, message ids, times, durations and the temp root differ per run; everything else must not. */
function normalize(text: string, root: string): string {
  return text
    .split(root)
    .join("<ROOT>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TIME>")
    .replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>")
    .replace(/\b[0-9a-f]{8,}\b/g, "<HEX>")
    .replace(/"(id|thread)": "[^"]*"/g, '"$1": "<ID>"')
    .replace(/"(pid|duration_ms|elapsed_ms|age_ms|ms)": \d+/g, '"$1": 0');
}

describe("a solo run without a reviewer", () => {
  it("writes the same inbox files and status --json as before", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-solo");
    const task = prepareTask({ text: "clarify the login story", cwd: env.root, runDir });
    const invoker: Invoker = async (i) => {
      write(path.join(outboxDir(i.project, "fe-member"), "all-done.md"), `---\ntype: done\nsubject: all done\noutcome: completed\n---\n\n${FULL_DONE}\n`);
      return OK;
    };
    await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
    expect(loadRunState(runDir).schema_version).toBe(2);
    expect(loadRunState(runDir).solo_review).toBeUndefined();
    const inbox = inboxOf(runDir, "fe-member").map((m) => ({ meta: m.meta, body: m.body }));
    const status = buildStatusReport(env.project(), "run-solo", Date.parse(loadRunState(runDir).ended_at!));
    const got = normalize(JSON.stringify({ inbox, status }, null, 2), env.root);
    if (process.env.UPDATE_SOLO_FIXTURE) write(FIXTURE, got);
    expect(got).toBe(fs.readFileSync(FIXTURE, "utf8"));
  });
});
