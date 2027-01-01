import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { decisionLogId, listPromotable, promoteDecisions, saveRunDecisions } from "../src/decision-log.js";
import { runTeam } from "../src/dispatcher.js";
import { restoreMemory, tidyMemory, tidyStamp } from "../src/memory-tidy.js";
import { decisionLogDir, outboxDir, recordsDir, recordsKindDir } from "../src/policy.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { submitReview } from "../src/review-submit.js";
import { executeRunCleanup, planRunCleanup } from "../src/run-cleanup.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, git, initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";
import { makeReviewFixture, evidenceReply, reply } from "./review-fixture.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const decisions = "### First choice\n**Decision:** Use A.\n\n### Second choice\n**Decision:** Use B.\n\n### Third choice\n**Decision:** Use C.";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const clear = (runId: string) => spawnSync(process.execPath, ["--import", "tsx", cli, "--home", env.home, "clear", runId, "-p", "demo"], { encoding: "utf8" });
async function dryRunSkips(): Promise<string> {
  const lines: string[] = [];
  await tidyMemory({ project: env.project(), layer: "project", dryRun: true, say: (line) => lines.push(line) });
  return lines.join("\n");
}
const submit = (runId: string, verdict = "pass") => submitReview({
  home: env.home, project: "demo", implRunId: runId, reviewer: "fe-member",
  invoker: async i => evidenceReply(i.userPrompt, verdict), say: () => {},
});

const gateCli = (runId: string, ...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", cli, "--home", env.home, "review", "gate", runId, "-p", "demo", ...args], { encoding: "utf8" });

it("tidies a reviewed partial Solo delivery before and after clear, with deduplication and undo", async () => {
  env = makeEnv();
  initGitRepo(env.repo);
  env.editProjectYaml(() => `dir: ${env.repo}\nteam:\n  lead: lead\nagents:\n  lead: {}\nverify:\n  cross_runtime: true\n  commands:\n    - { name: test, run: 'true' }\n`);
  const teamFile = path.join(env.config, "preferences.yaml");
  fs.writeFileSync(teamFile, fs.readFileSync(teamFile, "utf8").replace("  fe-member:\n    runtime: claude-code", "  fe-member:\n    runtime: codex"));
  const project = env.project();
  const runId = "solo-287";
  const runDir = path.join(project.paths.runs, runId);
  const summary = await runTeam({
    project, runDir, task: prepareTask({ text: "Implement the change\n## Review policy\ncross_runtime: inherit\nsource: task", cwd: env.repo, runDir }), log: () => {},
    invoker: async (i) => {
      write(path.join(i.workspace!.dir, "changed.txt"), "changed\n");
      write(path.join(outboxDir(i.project, i.agent.name), "done.md"),
        `---\nto: lead\ntype: done\nsubject: Finished\noutcome: completed\n---\n\n${FULL_DONE.replace("## Decisions\nNone", `## Decisions\n${decisions}`)}`);
      return reply("");
    },
  });
  const state = loadRunState(runDir);
  expect(summary.outcome).toBe("partial");
  expect(state).toMatchObject({ outcome: "partial", solo_agent: "lead", verify: [expect.objectContaining({ passed: true })] });
  expect(listPromotable(project)).toEqual([]);
  expect(await submit(runId)).toMatchObject({ ok: true, entry: { verdict: "pass", reviewer_runtime: "codex" } });
  expect(gateWithFacts(collectFacts({ home: env.home, project: "demo", implRunId: runId })).ok).toBe(true);

  expect(gateCli(runId).status).toBe(0);
  expect(await dryRunSkips()).toContain("decisions to promote");

  const base = decisionLogId(runId);
  const files = [base, `${base}-2`, `${base}-3`].map((id) => `${id}.md`);
  expect(listPromotable(project).map((entry) => entry.id)).toEqual([base, `${base}-2`, `${base}-3`]);
  const tidy = (second: number) => {
    const now = new Date(`2026-12-16T00:00:0${second}Z`);
    return tidyMemory({
      project, layer: "project", agent: "lead", say: () => {}, now: () => now,
      invoker: async () => {
        write(path.join(recordsDir(project), ".archive", tidyStamp(now), "tidy-report.md"), "## Archived\nNone\n");
        return reply("");
      },
    });
  };
  expect(await tidy(1)).toEqual([expect.objectContaining({ status: "tidied" })]);
  const records = recordsKindDir(project, "decisions");
  expect(fs.readdirSync(records).sort()).toEqual([...files].sort());
  expect(loadRunState(runDir)).toEqual(state);

  git(env.repo, "merge", "--ff-only", state.result_branch!.branch);
  const cleared = clear(runId);
  expect(cleared, cleared.stderr || cleared.stdout).toMatchObject({ status: 0 });
  expect(fs.existsSync(runDir)).toBe(false);
  expect(git(env.repo, "branch", "--list", state.result_branch!.branch)).toBe("");
  expect(listPromotable(project)).toEqual([]);

  restoreMemory({ project, stamp: "20261216T000001Z", agent: "lead", layer: "project" });
  expect(listPromotable(project).map((e) => e.id).sort()).toEqual([base, `${base}-2`, `${base}-3`].sort());
  const first = path.join(decisionLogDir(project), files[0]!);
  const original = fs.readFileSync(first, "utf8");
  for (const [edited, reason] of [
    [original.replace("Use A.", "Use something else."), "decision hash does not match saved delivery evidence"],
    [original.replace("outcome: partial", "outcome: completed"), "kept outcome does not match saved delivery outcome partial"],
    [original.replace("outcome: partial", "outcome: failed"), "kept outcome does not match saved delivery outcome partial"],
  ] as const) {
    fs.writeFileSync(first, edited);
    expect(listPromotable(project).map((e) => e.id).sort()).toEqual([`${base}-2`, `${base}-3`]);
    expect(await dryRunSkips()).toContain(`skipped ${first}: ${reason}`);
  }
  fs.writeFileSync(first, original);
  expect(await tidy(2)).toEqual([expect.objectContaining({ status: "tidied" })]);
  for (const file of files) {
    const kept = fs.readFileSync(path.join(decisionLogDir(project), file));
    expect(kept.toString()).toContain("outcome: partial");
    expect(fs.readFileSync(path.join(records, file))).toEqual(kept);
  }
  const archived = path.join(recordsDir(project), ".archive", "20261216T000002Z", "decisions");
  fs.mkdirSync(archived);
  fs.renameSync(path.join(records, files[0]!), path.join(archived, files[0]!));
  expect(listPromotable(project)).toEqual([]);
});

it.each(["unreviewed", "branch deleted"])("warns before clear deletes a %s Solo run", async (scenario) => {
  const fx = makeReviewFixture({ crossRuntime: true });
  env = fx.env;
  const result = path.join(fx.runDir, "result.md");
  write(result, `# Delivery\n\n**Outcome:** partial\n\n## Decisions\n${decisions}\n`);
  const reason = scenario === "unreviewed" ? "no-entry" : "head-moved";
  if (scenario === "branch deleted") {
    expect(await submit(fx.runId)).toMatchObject({ ok: true });
    expect(listPromotable(env.project())).toHaveLength(3);
    const branch = loadRunState(fx.runDir).result_branch!.branch;
    git(env.repo, "merge", "--ff-only", branch);
    git(env.repo, "branch", "-D", branch);
  }
  expect(await dryRunSkips()).toContain(`skipped ${result}: delivery gate ${reason}:`);
  const cleared = clear(fx.runId);
  expect(cleared.status, cleared.stderr).toBe(0);
  expect(cleared.stdout).toContain(`warning       delivery gate ${reason}:`);
  expect(cleared.stdout).toMatch(/tidy cannot automatically promote[^\n]+\nDeleted run/);
  expect(await dryRunSkips()).toContain(`delivery gate ${reason}:`);
});

it("reports unreadable review facts and a kept outcome mismatch in tidy dry-run", async () => {
  const fx = makeReviewFixture({ crossRuntime: true });
  env = fx.env;
  const result = path.join(fx.runDir, "result.md");
  write(result, `# Delivery\n\n**Outcome:** partial\n\n## Decisions\n${decisions}\n`);
  fs.mkdirSync(fx.ledger);
  expect(await dryRunSkips()).toContain(`skipped ${result}: delivery gate facts-unavailable:`);
  fs.rmdirSync(fx.ledger);
  expect(await submit(fx.runId)).toMatchObject({ ok: true });
  const kept = saveRunDecisions(env.project(), fx.runId).file!;
  fs.writeFileSync(kept, fs.readFileSync(kept, "utf8").replace("outcome: partial", "outcome: completed"));
  expect(await dryRunSkips()).toContain(`skipped ${kept}: kept outcome does not match live outcome partial`);
});

it.each(["unreviewed", "rejected", "new head", "moved branch", "changed task", "failed verify", "stale verify", "failed", "blocked"])("skips %s Solo decisions before and after clear", async (reason) => {
  const fx = makeReviewFixture({ crossRuntime: true });
  env = fx.env;
  const project = env.project();
  write(path.join(fx.runDir, "result.md"), `# Delivery\n\n**Outcome:** partial\n\n## Decisions\n${decisions}\n`);
  if (reason !== "unreviewed") expect(await submit(fx.runId)).toMatchObject({ ok: true });
  if (reason === "rejected") {
    // The older pass must not promote decisions after the next verified revision is rejected.
    const head = fx.fix("later.txt", "follow-up\n");
    expect(await submit(fx.runId, "changes_requested")).toMatchObject({ ok: true, entry: { head, verdict: "changes_requested" } });
  }
  if (reason === "new head") fx.fix("later.txt", "follow-up\n");
  if (reason === "moved branch") fx.commitOnBranch("later.txt", "branch moved\n");
  if (reason === "changed task") fs.appendFileSync(path.join(fx.runDir, "task.md"), "Another requirement.\n");
  if (reason === "failed verify") fx.setState((s) => { s.verify!.at(-1)!.passed = false; });
  if (reason === "stale verify") fx.setState((s) => { s.verify!.at(-1)!.diff_hash = fx.treeOf(fx.base); });
  if (reason === "failed" || reason === "blocked") {
    const ledger = fs.readFileSync(fx.ledger);
    expect(listPromotable(project)).toHaveLength(3);
    fx.setState((s) => { s.outcome = reason; });
    write(path.join(fx.runDir, "result.md"), `# Delivery\n\n**Outcome:** completed\n\n## Decisions\n${decisions}\n`);
    const plain = gateCli(fx.runId);
    expect(plain.status).toBe(1);
    expect(plain.stdout).toContain(`reject run-${reason}:`);
    const json = gateCli(fx.runId, "--json");
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, reason: `run-${reason}` });
    expect(await dryRunSkips()).toContain(`delivery gate run-${reason}:`);
    expect(promoteDecisions(project, tidyStamp(new Date()))).toEqual([]);
    expect(fs.readFileSync(fx.ledger)).toEqual(ledger);
  }
  expect(listPromotable(project)).toEqual([]);
  const kept = saveRunDecisions(project, fx.runId);
  expect(kept.status).toBe("saved");
  fs.rmSync(fx.runDir, { recursive: true });
  expect(listPromotable(project)).toEqual([]);
  if (reason === "failed" || reason === "blocked") {
    expect(kept.promotionWarning).toContain(`delivery gate run-${reason}:`);
    expect(await dryRunSkips()).toContain(`delivery gate run-${reason}:`);
  }
  const file = kept.file!;
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(`outcome: ${reason === "failed" || reason === "blocked" ? reason : "partial"}`, "outcome: completed"));
  expect(listPromotable(project)).toEqual([]);
});

it.each(["unchanged", "changed requirements", "removed report"])("retries interrupted clear after removing the result branch (%s)", async (scenario) => {
  const fx = makeReviewFixture({ crossRuntime: true });
  env = fx.env;
  const project = env.project();
  const branch = loadRunState(fx.runDir).result_branch!.branch;
  fx.setState((s) => {
    s.workspace_mode = "checkout";
    s.task_branch = branch;
  });
  write(path.join(fx.runDir, "result.md"), `# Delivery\n\n**Outcome:** partial\n\n## Decisions\n${decisions}\n`);
  expect(await submit(fx.runId)).toMatchObject({ ok: true });
  git(env.repo, "merge", "--ff-only", branch);
  const plan = planRunCleanup(project, fx.runId);
  expect(saveRunDecisions(project, fx.runId).status).toBe("saved");
  expect(() => executeRunCleanup(plan, { afterItem: (item) => {
    if (item.kind === "task-branch") throw new Error("interrupted");
  } })).toThrow("interrupted");
  expect(fs.existsSync(fx.runDir)).toBe(true);
  expect(listPromotable(project)).toEqual([]);
  if (scenario === "changed requirements") fs.appendFileSync(path.join(fx.runDir, "task.md"), "Another requirement.\n");
  if (scenario === "removed report") {
    fs.unlinkSync(path.join(fx.runDir, "result.md"));
    expect(fs.existsSync(path.join(fx.runDir, "state.json"))).toBe(true);
  }
  const cleared = clear(fx.runId);
  expect(cleared, cleared.stderr || cleared.stdout).toMatchObject({ status: 0 });
  expect(fs.existsSync(fx.runDir)).toBe(false);
  if (scenario === "removed report") expect(cleared.stdout).toContain("kept          the previous clear's decision promotion evidence");
  expect(listPromotable(project)).toHaveLength(scenario === "changed requirements" ? 0 : 3);
});

it("promotes a completed pipeline run's decisions only when its review passed", () => {
  env = makeEnv();
  const project = env.project();
  const seed = (runId: string, review?: string) => {
    const dir = path.join(project.paths.runs, runId);
    write(path.join(dir, "result.md"), "# Title\n\n**Outcome:** completed\n\n## Decisions\n### Pick A\n**Decision:** Use A.\n");
    write(path.join(dir, "state.json"), JSON.stringify({ run_id: runId, outcome: "completed", end_reason: "done", ...(review ? { review } : {}) }));
  };
  seed("run-exhausted", "exhausted");
  seed("run-pass", "pass");
  seed("run-plain");
  const ids = listPromotable(project).map((entry) => entry.id);
  expect(ids).toContain(decisionLogId("run-pass"));
  expect(ids).toContain(decisionLogId("run-plain"));
  expect(ids).not.toContain(decisionLogId("run-exhausted"));
});

it("requires fresh review before promoting an insertion among reordered and archived decisions", async () => {
  const fx = makeReviewFixture({ crossRuntime: true });
  env = fx.env;
  const project = env.project();
  const report = (order: string) => write(path.join(fx.runDir, "result.md"),
    `# Delivery\n\n**Outcome:** partial\n\n## Decisions\n${[...order].map((v) => `### Choice\n**Decision:** Use ${v}.`).join("\n\n")}\n`);
  report("ABC");
  expect(await submit(fx.runId)).toMatchObject({ ok: true });
  const ids = promoteDecisions(project, "20261218T010000Z");
  expect(ids).toHaveLength(3);
  const live = recordsKindDir(project, "decisions");
  const archived = path.join(recordsDir(project), ".archive", "20261218T010001Z", "decisions");
  fs.mkdirSync(archived, { recursive: true });
  const second = `${ids[1]}.md`;
  fs.renameSync(path.join(live, second), path.join(archived, second));

  fx.fix("later.txt", "follow-up\n");
  report("BDCA");
  expect(gateWithFacts(collectFacts({ home: env.home, project: "demo", implRunId: fx.runId }))).toMatchObject({ ok: false, reason: "wrong-version" });
  expect(listPromotable(project)).toEqual([]);
  expect(await submit(fx.runId)).toMatchObject({ ok: true });
  const fourth = `${ids[0]}-4`;
  expect(listPromotable(project)).toEqual([expect.objectContaining({ id: fourth, text: expect.stringContaining("Use D.") })]);
  expect(saveRunDecisions(project, fx.runId).ids).toEqual([ids[1], fourth, ids[2], ids[0]]);
  fs.rmSync(fx.runDir, { recursive: true });
  expect(promoteDecisions(project, "20261218T010002Z")).toEqual([fourth]);
  expect(fs.readFileSync(path.join(live, `${fourth}.md`), "utf8")).toContain("Use D.");
  expect(fs.existsSync(path.join(live, second))).toBe(false);
  expect(listPromotable(project)).toEqual([]);
});
