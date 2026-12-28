import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { deliver, listUnread } from "../src/mailbox.js";
import { abandonClaim, attemptOutboxDir, beginAttempt, claimMessages, finishAttempt, loadAttempt, mailDir } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { runInvocation } from "../src/process-runner.js";
import { bindRunProject, loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { recordScope } from "../src/wake-effects.js";
import { FULL_DONE, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

// Leave the default realInvoker and adapter construction intact. No child CLI is started.
vi.mock("../src/process-runner.js", () => ({ runInvocation: vi.fn() }));
let env: TestEnv;
afterEach(() => { vi.mocked(runInvocation).mockReset(); env?.cleanup(); });

type Scope = Parameters<typeof recordScope>[2] | undefined;

function eventsOf(runDir: string) {
  return fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function fixture(abandoned: boolean, goodScope: Scope, badScope: Scope) {
  env = makeEnv();
  const base = env.project();
  const runDir = path.join(base.paths.runs, "draft-run");
  const project = bindRunProject(base, runDir, "run");
  fs.mkdirSync(runDir, { recursive: true });
  saveRunState(runDir, newRunState({ run_id: "draft-run", project: base.name, max_rounds: 10, rounds: 1, pid: 1, task_summary: "job" }));
  const member = "fe-member";
  deliver(project, { from: "lead", to: member, type: "task", subject: "job", body: "x" });
  const msgs = listUnread(project, member);
  const good = beginAttempt(runDir, claimMessages(runDir, member, msgs).id);
  const bad = beginAttempt(runDir, claimMessages(runDir, member, msgs).id);
  write(path.join(attemptOutboxDir(runDir, good.id), "draft.md"),
    `---\nto: lead\ntype: reply\nsubject: draft\n---\n\n${withSections("reply", "VALID-LEGACY-DRAFT")}\n`);
  for (const attempt of [good, bad]) {
    const scope = attempt === good ? goodScope : badScope;
    if (scope) recordScope(runDir, attempt, scope);
    const failed = finishAttempt(runDir, attempt.id, "failed", { error: "failed", parked: attempt === good ? ["draft.md"] : [] });
    if (scope) expect(failed).toMatchObject({ effect_scope: scope });
    else expect(failed).not.toHaveProperty("effect_scope");
    if (abandoned) abandonClaim(runDir, attempt.claim_id);
  }
  const broken = path.join(mailDir(runDir), "claims", bad.claim_id + ".json");
  fs.writeFileSync(broken, "{ broken");
  vi.mocked(runInvocation).mockImplementation(async inv => {
    const agent = inv.env!.AGENT_LYCEUM_AGENT!;
    const header = agent === member ? "type: reply" : "type: done\noutcome: completed";
    const body = agent === member ? withSections("reply", "work finished") : FULL_DONE;
    write(path.join(outboxDir(project, agent), "result.md"), `---\nto: lead\n${header}\nsubject: result\n---\n\n${body}\n`);
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  });
  const resume = () => runTeam({ project: base, runDir, resume: loadRunState(runDir), log: () => {} });
  return { base, runDir, project, member, good, bad, broken, resume };
}

it.each([
  [false, "local", "no-external-effects"],
  [true, "local", "no-external-effects"],
  [false, "not-started", "local"],
] as const)("T12 through default realInvoker: skip one damaged local failed claim and use the other draft (abandoned=%s, intact=%s, damaged=%s)", async (abandoned, intact, damaged) => {
  const { runDir, member, good, bad, broken, resume } = fixture(abandoned, intact, damaged);
  expect((await resume()).endReason).toBe("done");
  const events = eventsOf(runDir);
  expect(events.filter(e => e.event === "draft_skip")).toMatchObject([
    { path: "mail/claims/" + bad.claim_id + ".json", reason: "metadata_unreadable" },
  ]);
  expect(events.filter(e => e.event === "redo" && e.agent === member)).toMatchObject([{ prior: [good.id] }]);
  const calls = vi.mocked(runInvocation).mock.calls.map(([inv]) => inv);
  expect(calls.map(inv => inv.env?.AGENT_LYCEUM_AGENT)).toEqual([member, "lead"]);
  expect(calls[0]!.stdin).toContain("VALID-LEGACY-DRAFT");
  expect(fs.readFileSync(broken, "utf8")).toBe("{ broken");
  expect(loadAttempt(runDir, bad.id).status).toBe("failed");
});

it.each([
  [undefined, undefined, false],
  [undefined, undefined, true],
  ["local", undefined, false],
  [undefined, "no-external-effects", false],
  ["local", "unconfirmed", false],
  ["unconfirmed", "no-external-effects", false],
  ["unconfirmed", "local", false],
  ["unconfirmed", "not-started", false],
  ["no-external-effects", "unconfirmed", false],
] as const)("default realInvoker holds unverified failed attempts (intact=%s, damaged=%s, abandoned=%s)", async (intact, damaged, abandoned) => {
  const { runDir, project, member, good, bad, resume } = fixture(abandoned, intact, damaged);
  const paths = [
    ...[good, bad].flatMap(a => [
      path.join(mailDir(runDir), "claims", a.claim_id + ".json"),
      path.join(mailDir(runDir), "attempts", a.id + ".json"),
    ]),
    path.join(attemptOutboxDir(runDir, good.id), "draft.md"),
    listUnread(project, member)[0]!.file,
  ];
  const snapshot = () => paths.map(file => fs.readFileSync(file));
  const before = snapshot();
  await expect(resume()).rejects.toThrow(/Cannot safely replay/);
  expect(runInvocation).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);
  const events = eventsOf(runDir);
  expect(events.filter(e => e.event === "draft_skip")).toMatchObject([
    { path: "mail/claims/" + bad.claim_id + ".json", reason: "metadata_unreadable" },
  ]);
  expect(events.filter(e => e.event === "recovery_blocked")).toMatchObject([
    { agent: member, reason: "external_unconfirmed" },
  ]);
});

it.each([false, true])("local preview keeps uncertain T12 attempts blocked, abandoned=%s", async abandoned => {
  const { previewDrafts } = await import("../src/draft-preview.js");
  const { runDir, member, good, bad, broken, resume } = fixture(abandoned, undefined, "unconfirmed");
  write(path.join(attemptOutboxDir(runDir, bad.id), "draft.md"), "UNATTRIBUTABLE");
  const snapshot = () => fs.readdirSync(runDir, { recursive: true, encoding: "utf8" }).sort()
    .map(name => [name, fs.statSync(path.join(runDir, name)).isFile() ? fs.readFileSync(path.join(runDir, name)) : null]);
  const before = snapshot();
  const base = env.project();
  for (let n = 0; n < 2; n++) {
    const result = previewDrafts(base, "draft-run", member);
    expect(result).toMatchObject({ status: "external_unconfirmed", replay_allowed: false, verified: false,
      delivered: false, skipped_claims: [path.basename(broken)] });
    expect(result.preview).toContain("VALID-LEGACY-DRAFT");
    expect(result.preview).not.toContain("UNATTRIBUTABLE");
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]!.path).toContain(good.id);
    expect(Buffer.byteLength(result.preview)).toBeLessThanOrEqual(4096);
  }
  const { spawnSync } = await import("node:child_process");
  const cli = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--home", env.home, "status",
    "-p", base.name, "--task-id", "draft-run", "--draft-preview", member, "--json"], { encoding: "utf8" });
  expect(cli.status, cli.stderr).toBe(0);
  expect(JSON.parse(cli.stdout)).toEqual(previewDrafts(base, "draft-run", member));
  expect(() => previewDrafts(base, "draft-run", "lead")).toThrow();
  expect(() => previewDrafts(base, "draft", member)).toThrow();
  expect(snapshot()).toEqual(before);
  await expect(resume()).rejects.toThrow(/Cannot safely replay/);
  expect(runInvocation).not.toHaveBeenCalled();
});

it("preview rejects changed mail ownership and linked draft files", async () => {
  const { previewDrafts } = await import("../src/draft-preview.js");
  const { runDir, member, good, project } = fixture(false, undefined, undefined);
  const draft = path.join(attemptOutboxDir(runDir, good.id), "draft.md");
  const other = path.join(runDir, "second");
  fs.linkSync(draft, other);
  expect(() => previewDrafts(env.project(), "draft-run", member)).toThrow();
  fs.unlinkSync(other);
  const mail = listUnread(project, member)[0]!.file;
  fs.writeFileSync(mail, fs.readFileSync(mail, "utf8").replace(member, "lead"));
  expect(() => previewDrafts(env.project(), "draft-run", member)).toThrow();
  expect(runInvocation).not.toHaveBeenCalled();
});

it.each([false, true])("current local custom invoker cannot establish historical effects (abandoned=%s)", async abandoned => {
  const { base, runDir, good, project, member } = fixture(abandoned, undefined, undefined);
  const invoker = vi.fn(async () => { throw new Error("unexpected replay"); });
  const before = listUnread(project, member);
  const draft = path.join(attemptOutboxDir(runDir, good.id), "draft.md");
  const bytes = fs.readFileSync(draft);
  await expect(runTeam({ project: base, runDir, resume: loadRunState(runDir), invoker, log: () => {} }))
    .rejects.toThrow(/Cannot safely replay/);
  expect(invoker).not.toHaveBeenCalled();
  expect(listUnread(project, member)).toEqual(before);
  expect(fs.readFileSync(draft)).toEqual(bytes);
});
