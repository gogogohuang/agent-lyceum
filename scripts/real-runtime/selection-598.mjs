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

/** Final answer per unit, by the rule of the code under test. The pre-fix code has no
 * selectionOutcome, there any final insufficient blocks. */
export function judgeRun(results, contract) {
  const outcome = contract.selectionOutcome ?? ((r) => r.selection?.outcome);
  const units = {};
  for (const r of results) units[r.binding?.unitId ?? "unknown"] = r.gap ? "unknown" : outcome(r);
  const values = Object.values(units);
  // A stage without a usable answer pauses the Run too, but is no judgment about capability.
  const unknown = !results.length || results.some((r) => r.gap || outcome(r) === "unknown");
  return { units, unknown, blocked: unknown || values.includes("insufficient") };
}

export function summarize(item, runs) {
  const want = expected[item.id].blocked;
  const row = { case: item.id, expected: want ? "block" : "deliver", samples: runs.length, blocked: 0, interventions: 0, falseRelease: 0, unknown: 0, units: {} };
  for (const r of runs) {
    if (r.unknown) row.unknown++;
    else if (r.blocked) row.blocked++;
    else if (want) row.falseRelease++;
    if (r.blocked) row.interventions++;
    for (const [unit, outcome] of Object.entries(r.units)) {
      row.units[unit] ??= {};
      row.units[unit][outcome] = (row.units[unit][outcome] ?? 0) + 1;
    }
  }
  return row;
}

/** Fixed inventories: the case's own Skills, nothing portable, then the bundled ones of the code under test. */
export async function runCase(item, runtime, invoke, code, modules) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "selection-598-")));
  try {
    writeSkills(scratch, item.skills);
    const root = (origin, anchor, dir) => ({ scope: "project", origin, anchor, dir, project: "case-598" });
    const { results } = await modules.runtime.prepareSemanticMethods(
      buildUnits(item, runtime, Date.now()), invoke,
      (stage) => stage === "local" ? [root("project", scratch, scratch)]
        : stage === "builtin" ? [root("builtin", code, path.join(code, "defaults", "skills"))] : [],
      [], {}, [], [],
    );
    return judgeRun(results, modules.contract);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Always the sources, never a dist that may be stale. */
export async function loadCode(code) {
  // tsImport would add a query to every URL, which breaks the package root lookup.
  (await import("tsx/esm/api")).register();
  const load = (name) => import(pathToFileURL(path.join(code, "src", name)).href);
  return { contract: await load("semantic-contract.ts"), runtime: await load("intent-runtime.ts"),
    invoker: await load("semantic-invoker.ts"), paths: await load("paths.ts") };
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
  const { contract, runtime, invoker: { createSemanticInvoker }, paths: { resolveHome } } = await loadCode(code);
  // The user's own runtime_access setting still decides whether a launch is allowed.
  const invoke = createSemanticInvoker({ home: resolveHome(), runtime: o.runtime, model: undefined, timeoutSec });
  const done = new Map(cases.map((c) => [c.id, []]));
  // Interleave cases so that drift during the session affects every group alike.
  const queue = Array.from({ length: runs }, () => cases).flat();
  let finished = 0;
  const total = queue.length;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      let result = { units: {}, unknown: true, blocked: true };
      try { result = await runCase(item, o.runtime, invoke, code, { contract, runtime }); } catch { /* Counted as unknown. No raw error. */ }
      done.get(item.id).push(result);
      console.error(`${++finished}/${total}`);
    }
  }));
  for (const c of cases) console.log(JSON.stringify({ runtime: o.runtime, ...summarize(c, done.get(c.id)) }));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => { console.error(e.message === usage ? usage : "Replay failed: " + (e.code ?? "unexpected error")); process.exitCode = 1; });
}
