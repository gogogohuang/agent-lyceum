/**
 * Fixtures for the Lyceum skill's status and review scripts. Nothing here is typed in by hand: each scenario writes a real run
 * state and asks the real report builders and the real gate what the CLI would print, so a changed field changes the fixture.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addBatch, parseAskBody, writeAskReply } from "../../../../src/ask-reply.js";
import { resolveProjectWithSources, flattenResolved } from "../../../../src/config.js";
import { collectFacts, gateWithFacts } from "../../../../src/review-facts.js";
import { submitReview } from "../../../../src/review-submit.js";
import { SOLO_REVIEW_PENDING } from "../../../../src/review-gate.js";
import type { RunState } from "../../../../src/run-store.js";
import { buildStatusReport, buildTaskListReport } from "../../../../src/status.js";
import { reply, evidenceReply, type FixtureOptions, makeReviewFixture, RUN_ID, wake } from "../../../review-fixture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..", "..", "..");
export const FAKE_CLI = path.join(here, "fake-cli.mjs");
export const script = (name: string) => path.join(root, "skills", "lyceum", "scripts", name);

// These tests may themselves run inside a Lyceum worker or a git hook.
export const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|AGENT_LYCEUM_|LYCEUM_)/.test(k))),
  ...extra,
});
for (const k of Object.keys(process.env)) if (/^(GIT_|AGENT_LYCEUM_|LYCEUM_)/.test(k)) delete process.env[k];

export interface Answer { stdout?: unknown; stderr?: string; code?: number; signal?: string; afterSubmit?: Record<string, Answer> }
export type Answers = Record<string, Answer>;
export type Envelope = {
  schema: string; ok: boolean; op: string; home: string | null; project: string | null; run_id: string | null; name: string | null;
  cli: { command: string[]; version: string | null } | null; data?: any; error?: { code: string; message: string; next: string[]; candidates: { run_id?: string }[]; [k: string]: unknown };
};

const HELP: Answers = {
  version: { stdout: "0.84.0\n" },
  "help:doctor": { stdout: "--project --json --resolved" },
  "help:status": { stdout: "--project --task-list --task-id --json --web --no-open --port" },
  "help:review gate": { stdout: "--project --json" },
  "help:review submit": { stdout: "--project --reviewer" },
};

/** A solo run that finished its work; only the cross-runtime review is open. */
const finished = (s: RunState) => {
  s.name = "add-feature";
  s.task_summary = "Add the feature line";
  s.outcome = "partial";
  s.outcome_note = SOLO_REVIEW_PENDING;
  s.rounds = 1;
};

export function scenario(change: (s: RunState, fx: ReturnType<typeof makeReviewFixture>) => void = () => {}, opts: FixtureOptions = {}) {
  const fx = makeReviewFixture({ members: ["lead", "fe-member"], ...opts });
  const input = { home: fx.env.home, project: "demo", implRunId: fx.runId };
  const setState = (fn: (s: RunState) => void) => fx.setState(fn);
  setState((s) => {
    finished(s);
    change(s, fx);
  });
  const file = path.join(fx.env.root, "answers.json");
  let extra: Answers = {};
  // Exercise the 0.84 report even when the current Core adds delivery.
  const preview = <T,>(report: T): T => JSON.parse(JSON.stringify(report, (key, value) => key === "delivery" ? undefined : value));
  const real = (): Answers => {
    const project = fx.env.project();
    const gate = gateWithFacts(collectFacts(input));
    const resolved = resolveProjectWithSources(fx.env.home, "demo");
    return {
      ...HELP,
      project: { stdout: `demo  ->  ${fx.env.repo}\n` },
      list: { stdout: preview(buildTaskListReport(project)) },
      show: { stdout: preview(buildStatusReport(project, fx.runId)) },
      gate: { stdout: gate, code: gate.ok ? 0 : 1 },
      resolved: { stdout: { schema_version: 1, project: "demo", values: flattenResolved(resolved.project), sources: resolved.sources } },
      doctor: { stdout: doctor() },
    };
  };
  /** Ask the real builders again (the run changed) and keep the overrides. */
  const refresh = () => fs.writeFileSync(file, JSON.stringify({ ...real(), ...extra }));
  refresh();
  return {
    fx, setState, refresh,
    override(more: Answers) {
      extra = { ...extra, ...more };
      refresh();
    },
    /** Edit the run in the `show` answer, for fields a newer CLI adds. */
    editRun(fn: (run: Record<string, unknown>) => void) {
      const show = preview(buildStatusReport(fx.env.project(), fx.runId));
      fn(show.run as unknown as Record<string, unknown>);
      this.override({ show: { stdout: show } });
    },
    review: (verdict = "pass") =>
      submitReview({ ...input, reviewer: "fe-member", say: () => {}, invoker: async (i) => opts.teamRun ? reply("REVIEW_VERDICT: " + verdict) : evidenceReply(i.userPrompt, verdict) }).then((r) => {
        if (!r.ok) throw new Error(`${r.reason}: ${r.detail}`);
        refresh();
        return r.entry;
      }),
    run(name: string, args: string[], env: Record<string, string> = {}, cwd = fx.env.repo) {
      const r = spawnSync(process.execPath, [script(name), ...args], {
        cwd, encoding: "utf8",
        env: cleanEnv({ HOME: fx.env.root, PWD: cwd, AGENT_LYCEUM_DATA_HOME: fx.env.home, LYCEUM_CLI_JSON: JSON.stringify([process.execPath, FAKE_CLI, file]), ...env }),
      });
      return { code: r.status, out: parseOne(r.stdout, r.stderr), err: r.stderr };
    },
    calls: (): string[][] => (fs.existsSync(`${file}.log`) ? fs.readFileSync(`${file}.log`, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []),
  };
}
export type Scenario = ReturnType<typeof scenario>;

/** Exactly one JSON object on stdout with the shared envelope. */
export function parseOne(stdout: string, stderr = ""): Envelope {
  let v: Envelope;
  try {
    v = JSON.parse(stdout) as Envelope;
  } catch {
    throw new Error(`stdout is not one JSON object: ${JSON.stringify(stdout)}\n${stderr}`);
  }
  for (const k of ["schema", "ok", "op", "home", "project", "run_id", "name", "cli"]) if (!(k in v)) throw new Error(`the envelope has no "${k}"`);
  return v;
}

export function doctor(o: { active?: string; pipeline?: string; missing?: string } = {}) {
  return {
    schema_version: 1, project: "demo", ok: true,
    checks: [
      ...(o.active ? [{ level: "warn", subject: "lock", message: `A run is active: ${o.active} (pid 123).` }] : []),
      ...(o.pipeline ? [{ level: "info", subject: "team", message: `The solo pipeline reviews each delivery with ${o.pipeline} after the run, up to 2 review round(s); the run itself does not wait for it.` }] : []),
    ],
    runtimes: ["claude-code", "codex"].map((runtime) => ({ runtime, binary: o.missing === runtime ? "missing" : "found", notes: [] })),
  };
}

const DEAD_PID = 2 ** 30;
const reopen = (s: RunState) => {
  s.end_reason = undefined;
  s.outcome = undefined;
  s.outcome_note = undefined;
  s.ended_at = undefined;
};
const active = { lead: { round: 2, since: "2026-12-16T01:11:00.000Z", handling: [{ from: "user", type: "task", subject: "Add the feature line" }] } };

export const states = {
  running: (s: RunState) => {
    reopen(s);
    s.pid = process.pid;
    s.active = active;
    s.steps = [{ text: "Write the test", done: true }, { text: "Change the code", done: false }, { text: "Report", done: false }];
    s.output_tokens = 1234;
  },
  interrupted: (s: RunState) => {
    reopen(s);
    s.pid = DEAD_PID;
    s.active = active;
  },
  waiting: (s: RunState, fx: ReturnType<typeof makeReviewFixture>) => {
    s.end_reason = "waiting";
    s.outcome = "waiting";
    const asked = parseAskBody('<ask><question id="q1"><text>Session or JWT?</text></question></ask>');
    if (!asked.ok) throw new Error(asked.error);
    const batch = addBatch(undefined, "lead", 1, asked.questions);
    if (!batch.ok) throw new Error(batch.error);
    fs.mkdirSync(path.join(fx.runDir, "mail"), { recursive: true });
    writeAskReply(fx.runDir, batch.reply);
  },
  quota: (s: RunState) => {
    s.end_reason = "agent_failed";
    s.outcome = "failed";
    s.failure = { agent: "lead", error: "5-hour limit reached", attempts: 1 };
    s.quota_resume = { runId: RUN_ID, dueAt: "2099-01-01T00:00:00.000Z", limit: 1, status: "pending" };
  },
  failed: (s: RunState) => {
    s.end_reason = "agent_failed";
    s.outcome = "failed";
    s.outcome_note = undefined;
    s.failure = { agent: "lead", error: "Invalid API key", attempts: 3 };
  },
  completed: (s: RunState) => {
    s.outcome = "completed";
    s.outcome_note = undefined;
  },
};
export { RUN_ID, wake };
