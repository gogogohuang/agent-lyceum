import { digestOf } from "../src/review-evidence.js";
import { collectRequirements, inputDigest, taskParts } from "../src/review-input.js";
import { policyFile } from "../src/solo-runtime-policy.js";
import { taskSections } from "../src/task-version.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WakeResult } from "../src/adapters/index.js";
import { newRunState, type RunState, saveRunState, loadRunState, type WakeRecord } from "../src/run-store.js";
import { git, initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

export const RUN_ID = "20261216T010203456Z-impl";
export const BRANCH = `agent-lyceum/${RUN_ID}/lead`;

export interface ReviewFixture {
  env: TestEnv;
  runId: string;
  runDir: string;
  base: string;
  head: string;
  ledger: string;
  /** Rewrite the implementation run's state.json. */
  setState: (fn: (s: RunState) => void) => void;
  /** Add a commit on the result branch (a fix), and record it as the run's head with a passing verify of its tree. */
  fix: (file: string, content: string) => string;
  /** Add a commit on the result branch without telling the run. */
  commitOnBranch: (file: string, content: string) => string;
  treeOf: (rev: string) => string;
}

export interface FixtureOptions {
  teamRun?: boolean;
  /** Project verify commands (default: one). */
  verify?: boolean;
  verifyCommand?: string;
  crossRuntime?: boolean;
  task?: string;
  rawPolicy?: boolean;
  /** Global runtime of the reviewer agent fe-member (default codex). */
  reviewerRuntime?: string;
  /** Extra YAML lines under fe-member in team.yaml. */
  reviewerExtra?: string;
  /** Project members (default: lead only). */
  members?: string[];
  /** The run's wakes (default: a successful lead wake, runtime recorded for Solo). */
  wakes?: WakeRecord[];
}

/** A real git repo, a single-member project (lead only) and a finished implementation run whose result branch is committed. */
export function makeReviewFixture(o: FixtureOptions = {}): ReviewFixture {
  const env = makeEnv();
  initGitRepo(env.repo);
  const base = git(env.repo, "rev-parse", "HEAD");
  const verifyYaml = [
    "verify:",
    o.verify === false ? "  commands: []" : `  commands:\n    - { name: test, run: ${JSON.stringify(o.verifyCommand ?? "true")} }`,
    ...(o.crossRuntime === undefined ? [] : ["  cross_runtime: " + o.crossRuntime]),
  ].join("\n");
  fs.writeFileSync(
    path.join(env.config, "projects", "demo", "project.yaml"),
    `dir: ${env.repo}\nteam:\n  lead: lead\nagents:\n${(o.members ?? ["lead"]).map((m) => `  ${m}: {}\n`).join("")}${verifyYaml}\n`,
  );
  const team = path.join(env.config, "preferences.yaml");
  fs.writeFileSync(
    team,
    fs
      .readFileSync(team, "utf8")
      .replace("  fe-member:\n    runtime: claude-code\n", `  fe-member:\n    runtime: ${o.reviewerRuntime ?? "codex"}\n${o.reviewerExtra ?? ""}`),
  );

  const commitOnBranch = (file: string, content: string): string => {
    git(env.repo, "checkout", "-q", BRANCH);
    write(path.join(env.repo, file), content);
    git(env.repo, "add", "-A");
    git(env.repo, "commit", "-q", "-m", `change ${file}`);
    const h = git(env.repo, "rev-parse", "HEAD");
    git(env.repo, "checkout", "-q", "main");
    return h;
  };
  git(env.repo, "branch", BRANCH, "main");
  const head = commitOnBranch("src/web/a.txt", "a\nfeature\n");
  const treeOf = (rev: string) => git(env.repo, "rev-parse", `${rev}^{tree}`);

  const runDir = path.join(env.home, "projects", "demo", "runs", RUN_ID);
  fs.mkdirSync(runDir, { recursive: true });
  const task = o.task ?? "Add the feature line to a.txt.\n";
  const sections = o.teamRun || o.rawPolicy ? undefined : taskSections(task);
  const defaultPolicy = sections && !sections.has("review policy");
  const structured = sections?.has("intent");
  const policy = defaultPolicy && !structured ? "\n## Review policy\ncross_runtime: inherit\nsource: task\n" : "";
  fs.writeFileSync(path.join(runDir, "task.md"), task + policy);
  if (defaultPolicy && structured) {
    // openIntent checks the original document. Bind the fixture decision separately.
    const source = inputDigest(taskParts(runDir));
    fs.writeFileSync(policyFile(runDir, source), JSON.stringify({ source, decision: "inherit" }), { flag: "wx" });
  }
  const snapshot = (rev: string) => o.teamRun ? {} : {
    head: rev, input_digest: inputDigest(collectRequirements(runDir, env.repo, rev).parts),
    commands_digest: digestOf(env.project().verify?.commands ?? []),
    commands: [{ name: "test", exit: 0, timed_out: false, ms: 1, log: "verify/1-test.log", command_digest: digestOf(env.project().verify?.commands[0] ?? null) }],
  };
  const state = newRunState({
    run_id: RUN_ID,
    project: "demo",
    started_at: "2026-12-16T01:02:03.456Z",
    ended_at: "2026-12-16T01:12:03.456Z",
    end_reason: "done",
    outcome: "partial",
    solo_agent: o.teamRun ? undefined : "lead",
    result_branch: { branch: BRANCH, head, base, files: 1 },
    verify: [{ at: "2026-12-16T01:10:00.000Z", passed: true, source: "done-1", diff_hash: treeOf(head), commands: [], ...snapshot(head) }],
    wakes: o.wakes ?? [wake("lead", o.teamRun ? {} : {runtime:"claude-code"})],
  });
  saveRunState(runDir, state);
  const setState = (fn: (s: RunState) => void) => {
    const s = loadRunState(runDir);
    fn(s);
    saveRunState(runDir, s);
  };
  const fix = (file: string, content: string): string => {
    const h = commitOnBranch(file, content);
    setState((s) => {
      s.result_branch = { ...s.result_branch!, head: h };
      s.verify = [...(s.verify ?? []), { at: new Date().toISOString(), passed: true, source: "done-2", diff_hash: treeOf(h), commands: [], ...snapshot(h) }];
    });
    return h;
  };
  return { env, runId: RUN_ID, runDir, base, head, ledger: path.join(env.home, "projects", "demo", "review-ledger.jsonl"), setState, fix, commitOnBranch, treeOf };
}

/** A finished wake of `agent`; `runtime` is recorded only when given (as with a fallback chain). */
export function wake(agent: string, over: Partial<WakeRecord> = {}): WakeRecord {
  return { round: 1, agent, at: "2026-12-16T01:05:00.000Z", duration_ms: 1, ok: true, handling: [], ...over };
}

export const reply = (text: string, extra: Partial<WakeResult> = {}): WakeResult => ({ ok: true, text, exitCode: 0, timedOut: false, ...extra });
export const FAIL = (error: string, extra: Partial<WakeResult> = {}): WakeResult => ({ ok: false, text: "", exitCode: 1, timedOut: false, error, kind: "quota", ...extra });

/** The checkout path the reviewer is told about. */
export function checkoutIn(prompt: string): string {
  const m = /checked out at `([^`]+)`/.exec(prompt);
  if (!m) throw new Error("no checkout path in the prompt");
  return m[1]!;
}

export function worktrees(repo: string): string[] {
  return execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.startsWith("worktree "));
}

export function evidenceReply(prompt: string, verdict = "pass", subject = "test") {
  const target = JSON.parse(/^Review target JSON: (.+)$/m.exec(prompt)![1]!);
  const findings = verdict === "pass" ? [] : [`FINDING: blocking in-scope | finding for ${subject}`, "FINDING: nit in-scope | only a nit"];
  const checks = target.required.map((id:string) => ({id, result: verdict === "pass" ? "pass" : "fail", ref:"verify:1"}));
  return reply([...findings, `REVIEW_EVIDENCE: ${JSON.stringify({...target,checks,findings:findings.map(()=>"verify:1")})}`, `REVIEW_VERDICT: ${verdict}`].join("\n"));
}
