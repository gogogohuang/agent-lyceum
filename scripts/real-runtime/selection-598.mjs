// Replays the #598 cases against real models. Without --allow-model-calls it only lists them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildUnits, data, expected, writeSkills } from "../../test/fixtures/selection-598/cases.mjs";

const usage = `node scripts/real-runtime/selection-598.mjs [--runtime codex|claude-code] [--runs N] [--case ID]...
  [--code DIR] [--concurrency N] [--timeout SEC] [--allow-model-calls]
--code is a checkout with installed dependencies, default this one. Use one at 9c36dd14 for the pre-fix side.`;
const count = (value, max) => {
  if (!/^[1-9]\d{0,3}$/.test(value) || Number(value) > max) throw Error(usage);
  return Number(value);
};

const stages = "local|portable|builtin", outcomes = "selected|deferred|no_match|insufficient|unknown|snapshot|evaluate|select";
const answered = new RegExp(`^(\\S+) / (?:${stages}) / (${outcomes})$`);
const notLoaded = /^(?:unavailable|unverified dependency|version mismatch|already injected|budget): (.+)$/;

/** Reads the verdict of semanticSkills, the entry that the product uses before a Solo call. Blocking is
 * decided there, by the rules of the code under test, never here. Only closed labels and unit IDs are kept. */
export function judgeRun(out, skillDelivery) {
  const units = {};
  for (const note of out.notes) {
    const [, unit, outcome] = answered.exec(note) ?? [];
    if (unit) units[unit] = outcome;
  }
  const trace = out.trace ?? [];
  for (const row of trace) if (row.stage === "delivery") units[row.unit] = "undelivered";
  const blocked = !!out.failure;
  // A stage without a usable answer pauses the Run too, but is no judgment about capability.
  const unknown = blocked && (!trace.length || trace.some((row) => ["unknown", "snapshot", "evaluate", "select"].includes(row.outcome)));
  // The product's own check after the call. A chosen method that did not load was not left out by the reply.
  const chosen = [...out.sources.map((s) => s.id), ...out.notes.flatMap((n) => notLoaded.exec(n)?.[1] ?? []).map((name) => "skill:" + name)];
  const omitted = !blocked && !!skillDelivery({ sources: chosen.map((id) => ({ kind: "skill", sent: "full", id })) }, out.plans, [], out.waived).issue;
  return { units, unknown, blocked, omitted };
}

export function summarize(item, runs) {
  const want = expected[item.id].blocked;
  const row = { case: item.id, expected: want ? "block" : "deliver", samples: runs.length, blocked: 0, interventions: 0, falseRelease: 0, unknown: 0, omittedRequired: 0, units: {} };
  for (const r of runs) {
    if (r.unknown) row.unknown++;
    else if (r.blocked) row.blocked++;
    else if (want) row.falseRelease++;
    if (r.blocked) row.interventions++;
    // Released although the evaluation requires a method that the reply left out. Not an error count.
    if (r.omitted) row.omittedRequired++;
    for (const [unit, outcome] of Object.entries(r.units)) {
      row.units[unit] ??= {};
      row.units[unit][outcome] = (row.units[unit][outcome] ?? 0) + 1;
    }
  }
  return row;
}

/** Hides the user's own Skills from discovery, so that candidates stay fixed: the case's project Skills
 * and the bundled ones. The runtime sign-in and the config root keep pointing at the real ones. */
export function isolateHost(configRoot) {
  const { homedir } = os, configured = process.env.AGENT_LYCEUM_CONFIG_HOME;
  const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "selection-598-home-")));
  process.env.AGENT_LYCEUM_CONFIG_HOME = configRoot;
  os.homedir = () => empty;
  return () => {
    os.homedir = homedir;
    if (configured === undefined) delete process.env.AGENT_LYCEUM_CONFIG_HOME;
    else process.env.AGENT_LYCEUM_CONFIG_HOME = configured;
    fs.rmSync(empty, { recursive: true, force: true });
  };
}

/** One Solo selection through the product entry. explicit, budget and deny default to a task without directives. */
export async function runCase(item, runtime, launch, { semanticSkills, skillDelivery }) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "selection-598-")));
  try {
    const skills = path.join(scratch, "skills");
    fs.mkdirSync(skills);
    writeSkills(skills, item.skills);
    const session = { assertCurrent() {}, priorEvaluations: () => [], root: { intent: { contract: { deny: item.deny ?? [] } } } };
    const out = await semanticSkills(session, {
      runtime, project: "case-598", home: path.join(scratch, "data"), role: "developer", loaded: new Set(),
      budget: item.budget ?? 16384, explicit: item.explicit ?? [],
      roots: [{ scope: "project", origin: "project", anchor: scratch, dir: skills, project: "case-598" }],
    }, buildUnits(item, runtime, Date.now()), { ...launch, runtime, model: undefined }, { round: 1 });
    // Without the bundled methods the verdict would describe this checkout's location, not the case.
    if (out.notes.includes("unsafe builtin source")) throw Error("bundled Skills unavailable");
    return judgeRun(out, skillDelivery);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Always the sources, never a dist that may be stale. */
export async function loadCode(code) {
  // tsImport would add a query to every URL, which breaks the package root lookup.
  (await import("tsx/esm/api")).register();
  const load = (name) => import(pathToFileURL(path.join(code, "src", name)).href);
  return { session: await load("semantic-session.ts"), paths: await load("paths.ts") };
}

async function main() {
  const { values: o } = parseArgs({ options: {
    runtime: { type: "string", default: "codex" }, runs: { type: "string", default: "3" }, case: { type: "string", multiple: true },
    code: { type: "string", default: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..") },
    concurrency: { type: "string", default: "4" }, timeout: { type: "string", default: "300" }, "allow-model-calls": { type: "boolean", default: false },
  } });
  const runs = count(o.runs, 100), concurrency = count(o.concurrency, 8), timeoutSec = count(o.timeout, 3600);
  if (!["codex", "claude-code"].includes(o.runtime) || o.case?.some((id) => !Object.hasOwn(expected, id))) throw Error(usage);
  const cases = data.cases.filter((c) => !o.case || o.case.includes(c.id));
  if (!o["allow-model-calls"]) {
    for (const c of cases) console.log(JSON.stringify({ case: c.id, expected: expected[c.id].blocked ? "block" : "deliver", runtime: o.runtime, runs }));
    console.error("Listed only. Add --allow-model-calls to call the model.");
    return;
  }
  const code = fs.realpathSync(o.code);
  const { session, paths } = await loadCode(code);
  // The user's own runtime_access setting still decides whether a launch is allowed.
  const launch = { home: paths.resolveHome(), timeoutSec };
  const restore = isolateHost(paths.configRoot());
  const done = new Map(cases.map((c) => [c.id, []]));
  // Interleave cases so that drift during the session affects every group alike.
  const queue = Array.from({ length: runs }, () => cases).flat();
  let finished = 0;
  const total = queue.length;
  try { await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      let result = { units: {}, unknown: true, blocked: true, omitted: false };
      try { result = await runCase(item, o.runtime, launch, session); } catch { /* Counted as unknown. No raw error. */ }
      done.get(item.id).push(result);
      console.error(`${++finished}/${total}`);
    }
  })); } finally { restore(); }
  for (const c of cases) console.log(JSON.stringify({ runtime: o.runtime, ...summarize(c, done.get(c.id)) }));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => { console.error(e.message === usage ? usage : "Replay failed: " + (e.code ?? "unexpected error")); process.exitCode = 1; });
}
