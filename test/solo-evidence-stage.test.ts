import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { evidenceSetup } from "../src/solo-evidence-stage.js";
import { runTeam } from "../src/dispatcher.js";
import { setFaultHook } from "../src/message-store.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState } from "../src/run-store.js";
import { workflowStage } from "../src/solo-workflow.js";
import { assertDoneMail, ensureProjectDirs, parseRaw, routeOutboxes } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import { advanceJournal, readJournal } from "../src/solo-evidence-journal.js";
import { criteriaFor, resolveRows } from "../src/solo-evidence-criteria.js";
import { runVerify } from "../src/verify.js";
import { FULL_DONE, git, initGitRepo, makeEnv, write } from "./helpers.js";

it.each([
  "remote",
  "downgrade",
  "rename",
  "missingCheckpoint",
  "rollback",
  "tamper",
  "capital",
  "intent",
  "command",
  "stale",
  "badnonce",
  "malformed",
  "replay",
  "missing",
  "forged",
  "changed",
  "cancelled",
])("gates final investigation evidence: %s", async (mode) => {
  const env = makeEnv();
  const base = env.project();
  const interrupted = ["missingCheckpoint", "rollback", "rename"].includes(mode);
  const replay = interrupted || ["remote", "intent", "replay", "command", "tamper", "capital"].includes(mode);
  const configured = interrupted || ["intent", "command", "changed"].includes(mode);
  const project = {
    ...base,
    verify: configured
      ? {
          max_rejections: 1,
          bind_task: false,
          cross_runtime: false,
          commands: [{ name: "unit", run: "exit 0", timeout_sec: 5 }],
        }
      : undefined,
    pipeline: { enabled: true, maxReviewRounds: 2 },
  };
  const runDir = path.join(project.paths.runs, "gate");
  const evidenceLease = acquireProjectLock(project.paths.root, "gate");
  try {
    initGitRepo(env.repo, { "src/a": "one\nabc\n" });
    const baseSha = git(env.repo, "rev-parse", "HEAD");
    if (mode === "remote") {
      write(path.join(env.repo, "local"), "checkout only");
      git(env.repo, "add", "local");
      git(env.repo, "commit", "-m", "local");
    }
    const content =
      "---\nworkflow: investigate\nverify_done: {version: 1, kind: investigation, scope: [src], checks: [], risks: [], fixtures: []}\n---\nFind cause\n" +
      (configured ? task + "\n" + follow.split("\n")[1] : follow) +
      "\n";
    const copyPath = path.join(runDir, "task.md");
    write(copyPath, content);
    const controller = new AbortController();
    const invoker: NonNullable<Parameters<typeof runTeam>[0]["invoker"]> = async (input) => {
      const state = loadRunState(runDir);
      const stage = workflowStage(state.workflow!);
      const row = {
        nonce: mode === "badnonce" ? "wrong" : state.verify_done?.nonce,
        id: "AC-02",
        method: "observation",
        expected: "abc",
        actual: mode === "forged" ? "bad" : "abc",
        ref: "obs.AC-02",
        status: "PASS",
      };
      const check = {
        nonce: row.nonce,
        method: "command",
        expected: "exit 0",
        actual: "exit 0",
        status: "PASS",
        ref: "check.1",
        checkId: "unit",
      };
      const file = path.join(outboxDir(input.project, input.agent.name), stage + ".md");
      write(
        file,
        `---\ntype: done\nsubject: Stage\noutcome: ${mode === "capital" ? "Completed" : "completed"}\n---\n` +
          FULL_DONE +
          "\n## Workflow evidence\nStage: " +
          stage +
          "\nStatus: pass\nFINDINGS {\"facts\":[\"obs.AC-02\"],\"hypotheses\":[]}\n## Verify done\n" +
          (mode === "malformed"
            ? "["
            : JSON.stringify(
                mode === "missing"
                  ? []
                  : configured
                    ? [row, { ...check, id: "AC-01" }, { ...check, id: "unit" }]
                    : [row],
              )) +
          "\n",
      );
      if (stage === "cause-report")
        setFaultHook((step) => {
          if (step === "evidence:routed" && mode === "changed")
            write(file, fs.readFileSync(file, "utf8").replace("type:", "# changed\ntype:"));
          if (step === "evidence:routed" && mode === "stale") fs.appendFileSync(copyPath, "\n\n");
          if (step === "evidence:routed" && ["cancelled", "downgrade"].includes(mode)) controller.abort();
          if (interrupted) return;
          if (step === (mode === "intent" ? "evidence:intent" : "workflow:final-accepted") && replay)
            throw Error("interrupted");
        });
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    };
    const plan = mode === "remote" ? { mode: "worktree" as const, leadWorktree: true, baseSha } : undefined;
    const opts = { project, runDir, evidenceLease, invoker, log: () => {}, signal: controller.signal, plan };
    const rename = fs.renameSync;
    if (interrupted)
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        rename(from, to);
        if (to === path.join(runDir, "state.json") && loadRunState(runDir).verify?.length) {
          vi.restoreAllMocks();
          throw Error("interrupted");
        }
      });
    const first = runTeam({
      ...opts,
      task: { source: "file", content, copyPath, bytes: Buffer.byteLength(content), inline: true },
      soloAgent: "lead",
    });
    if (mode === "cancelled" || mode === "downgrade") await first;
    else await expect(first).rejects.toThrow(replay ? /interrupted/ : /evidence|Changed/);
    const resume = loadRunState(runDir);
    if (mode === "downgrade") {
      setFaultHook(undefined);
      delete resume.verify_done;
      resume.schema_version = 5;
      write(path.join(runDir, "state.json"), JSON.stringify(resume));
      await expect(runTeam({ ...opts, signal: undefined, evidenceLease: undefined, resume })).rejects.toThrow(/verify_done/);
    } else if (mode === "missingCheckpoint" || mode === "rollback") {
      setFaultHook(undefined);
      if (mode === "missingCheckpoint") delete resume.verify_done!.verification;
      else resume.verify = [];
      write(path.join(runDir, "state.json"), JSON.stringify(resume));
      await expect(runTeam({ ...opts, resume: loadRunState(runDir) })).rejects.toThrow(/verification checkpoint/);
      const events = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").trim().split("\n");
      expect(events.filter((line) => JSON.parse(line).event === "verify-start")).toHaveLength(1);
      expect(fs.existsSync(path.join(runDir, "evidence-journal-1.json"))).toBe(false);
    } else if (mode === "tamper") {
      setFaultHook(undefined);
      resume.workflow!.accepted.at(-1)!.evidence = "changed";
      await expect(runTeam({ ...opts, resume })).rejects.toThrow(/receipt/);
    } else if (replay) {
      setFaultHook(undefined);
      expect((await runTeam({ ...opts, resume })).resultBranch).toBeUndefined();
      expect(loadRunState(runDir).verify ?? []).toHaveLength(configured ? 1 : 0);
      const ended = loadRunState(runDir);
      expect(ended.workflow?.accepted).toHaveLength(2);
      const events = fs.readFileSync(path.join(runDir, "log.jsonl"), "utf8").trim().split("\n");
      expect(events.filter((line) => JSON.parse(line).event === "verify-start")).toHaveLength(configured ? 1 : 0);
      const stateFile = path.join(runDir, "state.json");
      const before = fs.readFileSync(stateFile);
      await expect(runTeam({ ...opts, resume: ended, followup: { text: "missing" } })).rejects.toThrow(
        /Acceptance criteria/,
      );
      expect(fs.readFileSync(stateFile)).toEqual(before);
      if (mode === "rename") {
        const next = follow.replace("AC-02", "AC-03");
        const setup = evidenceSetup(project, runDir, evidenceLease, baseSha, ended.verify_done, next,
          undefined, false, ended.base_sha, ended.verify);
        write(path.join(runDir, "followups/1.md"), next);
        const passed = ended.verify![0]!;
        const retry = (history: typeof ended.verify) =>
          evidenceSetup(project, runDir, evidenceLease, baseSha, setup.marker, undefined,
            undefined, false, ended.base_sha, history);
        expect(retry([passed, { ...passed, passed: false }]).marker.verifyBase).toBe(1);
        expect(() => retry([])).toThrow(/verification checkpoint/);
        expect(() => retry([passed, passed])).toThrow(/verification checkpoint/);
      }
      expect(fs.readFileSync(path.join(runDir, "done-1.md"), "utf8")).toContain("obs.AC-02");
    } else {
      expect(resume.verify ?? []).toHaveLength(0);
      expect(resume.workflow?.accepted).toHaveLength(1);
      expect(fs.existsSync(path.join(runDir, "evidence-journal-1.json"))).toBe(false);
    }
  } finally {
    setFaultHook(undefined);
    vi.restoreAllMocks();
    evidenceLease.release();
    env.cleanup();
  }
});


const task = '## Acceptance criteria\n- AC-01 Unit | {"check":"unit"}';
const follow = '## Acceptance criteria\n- AC-02 Read | {"path":"src/a","start":2,"end":2,"expected":"abc"}';
it("resolves real mapped commands and pinned blobs independently of claims", async () => {
  const env = makeEnv();
  try {
    initGitRepo(env.repo, { "src/a": "one\nabc\n" });
    const tree = git(env.repo, "rev-parse", "HEAD^{tree}").trim();
    write(path.join(env.repo, "src/a"), "changed");
    const commands = [{ name: "unit", run: "exit 0", timeout_sec: 5 }];
    const result = await runVerify(
      { commands, max_rejections: 1, bind_task: false, cross_runtime: false },
      env.root,
      undefined,
      { cwd: env.repo },
    );
    const criteria = criteriaFor([task, follow], ["unit"]);
    const args = { criteria, names: ["unit"], nonce: "n", repo: env.repo, tree, scope: ["src"] };
    expect(resolveRows(args, result.commands)).toMatchObject([
      { id: "AC-01", checkId: "unit", ref: "check.1", status: "PASS" },
      { id: "AC-02", actual: "abc", ref: "obs.AC-02", status: "PASS" },
      { id: "unit", checkId: "unit", ref: "check.1", status: "PASS" },
    ]);
    expect(resolveRows(args, [])[0]?.status).toBe("NOT RUN");
    expect(() => resolveRows({ ...args, scope: ["other"] }, [])).toThrow();
  } finally {
    env.cleanup();
  }
});

it("rejects missing, ambiguous or untrusted followup requirements", () => {
  for (const bad of [
    "",
    task,
    follow + "\nextra",
    follow + "\n" + follow,
    follow.replace("src/a", "../a"),
    follow.replace('"start"', '"start":1,"start"'),
    task.replace("01", "03").replace("unit", "unknown"),
  ]) {
    expect(() => criteriaFor([task, bad], ["unit"])).toThrow();
  }
  expect(() => criteriaFor([task], ["unit", "AC-01"])).toThrow();
});

it("binds done to the original bytes even after equivalent YAML replacement", () => {
  const env = makeEnv();
  try {
    const project = env.project();
    ensureProjectDirs(project);
    const file = path.join(outboxDir(project, "lead"), "final.md");
    const raw = "---\ntype: done\nsubject: shipped\n---\n\nsummary\n";
    write(file, raw);
    const done = routeOutboxes(project).done!;
    assertDoneMail(done);
    expect(() => assertDoneMail(done, "0".repeat(64))).toThrow(/Changed/);
    const replacement = raw.replace("type:", "# replaced\ntype:");
    write(file, replacement);
    expect(() => assertDoneMail(done)).toThrow(/Changed/);
    expect(parseRaw(raw)).toEqual(parseRaw(replacement));
    expect(done.mailDigest).toBe(createHash("sha256").update(raw).digest("hex"));
  } finally {
    env.cleanup();
  }
});

it("reserves space for later receipts before persisting an intent", () => {
  const env = makeEnv();
  try {
    const digest = "a".repeat(64);
    const dir = fs.realpathSync(env.root);
    const key = { epoch: 1, nonce: "n", stageDigest: digest, mailDigest: digest };
    const report = "x".repeat(16 * 1024 * 1024 - 1024);
    expect(() =>
      advanceJournal(dir, 1, key, { phase: "intent", report, verify: null, inputsDigest: digest, tree: digest }),
    ).toThrow(/reserve/);
    expect(readJournal(dir, 1, key)).toBeUndefined();
  } finally {
    env.cleanup();
  }
});
