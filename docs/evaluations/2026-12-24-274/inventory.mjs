// Read-only. Runs `eval tasks` and `eval solo` for every project under several CLI versions and reconciles them with an
// earlier export. Usage: node --import tsx inventory.mjs --home H --baseline DIR --out FILE [--private DIR] --arm name=<source dir>[#<commit>]|pin:<pin file>[@<other home>] ...
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { resolveProject } from "../../../src/config.ts";
import { loadEvalRuns } from "../../../src/eval-metrics.ts";
import { taskKind } from "../../../src/eval-tasks.ts";
import { loadRunState } from "../../../src/run-store.ts";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import * as provenance from "./provenance.mjs";
import { knownKey } from "./vocabulary.mjs";
import { assertPublic, digest, digestChanges, digestOf, jsonDiff, label, projectNames, sha } from "./lib.mjs";

const run = promisify(execFile);
const sum = (rows, key) => rows.reduce((n, row) => n + (row[key] ?? 0), 0);
const tally = (rows, key) => Object.fromEntries([...rows.reduce((m, row) => m.set(String(row[key]), (m.get(String(row[key])) ?? 0) + 1), new Map())].sort());

async function pool(jobs, size) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]();
    }
  }));
  return results;
}

/** `<source dir>[#<commit>]` or `pin:<file>` from provenance.mjs, both with an optional `@<other home>`. */
function parseArm(target) {
  const [spec, home] = target.split("@");
  const [dir, commit] = spec.split("#");
  return { dir, commit, home };
}
const pinned = (dir) => (dir.startsWith("pin:") ? provenance.readPin(dir.slice(4)) : null);
const origin = async ({ dir, commit }) => (await pinned(dir))?.facts ?? provenance.source(dir, commit);

async function evaluate(target, cli, kind, project, live) {
  const { dir: spec, home = live } = parseArm(target);
  const env = { ...process.env, AGENT_LYCEUM_DATA_HOME: home };
  const args = ["eval", kind, "-p", project, "--json"];
  const opts = { env, maxBuffer: 1 << 28 };
  const { stdout } = cli
    ? await run(process.execPath, [cli, ...args], { ...opts, cwd: os.tmpdir() })
    : await run("node", ["--import", "tsx", "cli.ts", ...args], { ...opts, cwd: spec });
  return JSON.parse(stdout);
}

/** Only counters and enumerated states leave the machine. */
export function publicTask(id, task, solo, state) {
  const d = task.delivery;
  return {
    id, mode: task.mode, outcome: task.outcome, endReason: task.endReason, attempts: task.attempts, interrupted: task.interrupted,
    reopens: task.reopens, reworkRounds: d.rework, rounds: state.rounds ?? null, maxRounds: state.max_rounds ?? null,
    sentBack: task.sentBack, fallbacks: task.fallbacks, verification: task.verification, review: task.review,
    reviewAttempts: d.attempts.length, first: d.first, fixed: d.fixed, gate: task.gate, gateReason: task.gateReason ?? null,
    requiredAC: d.checks ? { required: d.checks.required, passed: d.checks.passed, failed: d.checks.failed } : null,
    modelCoverageComplete: task.modelCoverageComplete, runtimes: task.runtimes, elapsedMs: task.elapsedMs,
    outputTokens: Object.fromEntries(Object.entries(task.tokens).map(([k, v]) => [k, v.outputTokens.total ?? null])),
    ...(task.mode === "solo" ? solo : {}),
  };
}

export function summarize(rows) {
  return {
    tasks: rows.length, solo: rows.filter((r) => r.mode === "solo").length, team: rows.filter((r) => r.mode === "team").length,
    attempts: sum(rows, "attempts"), interrupted: sum(rows, "interrupted"), reopens: sum(rows, "reopens"),
    reworkRounds: sum(rows, "reworkRounds"), sentBack: sum(rows, "sentBack"),
    outcome: tally(rows, "outcome"), gate: tally(rows, "gate"), review: tally(rows, "review"), verification: tally(rows, "verification"),
    modelCoverage: rows.filter((r) => r.modelCoverageComplete).length + "/" + rows.length,
  };
}

/**
 * What `eval tasks` counts each run directory as, decided with its own loader and rules: a finished date alone does not make a
 * run a tidy, and a tidy that crashed without one is still a tidy.
 */
export function classifyRuns(home, name) {
  const project = resolveProject(home, name);
  const loaded = loadEvalRuns(project.paths.runs, project.lead, project);
  const byDir = new Map(loaded.runs.map((r) => [path.basename(r.runDir), r]));
  const dirs = fs.existsSync(project.paths.runs) ? fs.readdirSync(project.paths.runs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : [];
  return dirs.map((dir) => {
    if (!fs.existsSync(path.join(project.paths.runs, dir, "state.json"))) return { dir, id: dir, kind: "withoutState" };
    let state;
    try {
      state = loadRunState(path.join(project.paths.runs, dir));
    } catch {
      return { dir, id: dir, kind: "unreadableState" };
    }
    return { dir, id: byDir.get(dir)?.id ?? dir, kind: byDir.has(dir) ? taskKind(state) : "inFlight" };
  });
}

/**
 * The earlier export names its tasks and review runs but only counts the rest. The rest gets a kind when that one counter
 * explains all of it, and stays unclassified otherwise.
 */
export function earlierKinds(ids, withoutState, report) {
  const named = new Map([...report.tasks.map((t) => [t.id, "task"]), ...(report.reviewRuns ?? []).map((t) => [t.id, "review"])]);
  const rest = ids.filter((id) => !named.has(id)).length;
  const counters = Object.entries({ tidy: report.tidyRuns ?? 0, inFlight: report.inFlight ?? 0, unreadableState: Math.max(0, (report.skipped ?? 0) - withoutState) }).filter(([, n]) => n);
  const only = counters.length === 1 && counters[0][1] === rest ? counters[0][0] : "unclassified";
  return new Map(ids.map((id) => [id, named.get(id) ?? only]));
}
const KINDS = ["task", "review", "tidy", "inFlight", "unreadableState", "withoutState", "unclassified"];
const byKind = (kinds) => Object.fromEntries(KINDS.map((k) => [k, kinds.filter((x) => x === k).length]));

function baselineRuns(dir, home, names) {
  const files = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "before.json"), "utf8")));
  // P-labels are positions, so they only mean the same project while the set of projects is the same.
  const then = files.filter((f) => /^[^/]+\/project\.yaml$/.test(f)).map((f) => f.split("/")[0]).sort();
  if (then.join("\0") !== names.join("\0")) throw new Error("The projects differ from the earlier export, so P-labels cannot be compared");
  const rows = [];
  names.forEach((name, i) => {
    const p = label("P", i + 1);
    const ids = files.filter((f) => f.startsWith(name + "/runs/") && f.endsWith("/state.json") && f.split("/").length === 4).map((f) => f.split("/")[2]).sort();
    const directories = new Set(files.filter((f) => f.startsWith(name + "/runs/") && f.split("/").length > 3).map((f) => f.split("/")[2]));
    const report = JSON.parse(fs.readFileSync(path.join(dir, p + "-tasks.json"), "utf8"));
    const { groups } = JSON.parse(fs.readFileSync(path.join(dir, p + "-solo.json"), "utf8"));
    const { tasks } = report;
    const kinds = earlierKinds(ids, directories.size - ids.length, report);
    const reports = path.join(home, "projects", name, "shared/common/decision-log/reports");
    ids.forEach((run, j) => {
      const task = tasks.find((t) => t.id === run);
      rows.push({
        run, name, task, id: p + "-" + label("R", j + 1), kind: kinds.get(run), present: fs.existsSync(path.join(home, "projects", name, "runs", run)),
        report: fs.existsSync(path.join(reports, run + ".result.md")), gateSnapshot: fs.existsSync(path.join(reports, run + ".result.md.delivery.json")),
        ...(task ? { mode: task.mode, attempts: task.attempts, interrupted: task.interrupted, reopens: task.reopens, reworkRounds: task.delivery.rework,
          sentBack: task.sentBack, outcome: task.outcome, gate: task.gate, review: task.review, verification: task.verification, modelCoverageComplete: task.modelCoverageComplete } : {}),
      });
    });
    rows.push({ groups });
  });
  const runs = rows.filter((r) => r.id);
  const groups = rows.flatMap((r) => r.groups ?? []);
  return { runs, manifests: [sum(groups, "manifestCount"), groups.reduce((n, g) => n + g.manifestCoverage.expected, 0)] };
}

export async function inventory({ home, baseline, arms, privateDir }) {
  const names = projectNames(home);
  const before = digest(home);
  const clis = {};
  for (const [arm, spec] of Object.entries(arms)) clis[arm] = (await pinned(parseArm(spec).dir))?.cli;
  const jobs = Object.entries(arms).flatMap(([arm, spec]) => names.flatMap((name, i) => ["tasks", "solo"].map((kind) => async () => {
    const data = await evaluate(spec, clis[arm], kind, name, home);
    if (privateDir) fs.writeFileSync(path.join(privateDir, [arm, label("P", i + 1), kind].join("-") + ".json"), JSON.stringify(data));
    return { arm, i, kind, data };
  })));
  const [primary] = Object.keys(arms);
  const old = baselineRuns(baseline, home, names);
  const origins = async () => {
    const found = [];
    for (const spec of Object.values(arms)) found.push(await origin(parseArm(spec)));
    return found;
  };
  const used = await origins();
  const reports = await pool(jobs, Math.min(6, os.availableParallelism()));
  const get = (arm, i, kind) => reports.find((r) => r.arm === arm && r.i === i && r.kind === kind).data;
  const usedAfter = await origins();
  const key = (name, run) => name + "/" + run;
  const earlier = new Map(old.runs.map((r) => [key(r.name, r.run), r]));
  const compared = [];
  const kinds = [];
  const addedKinds = [];
  const rows = [];
  const manifests = [0, 0];
  const projects = names.map((name, i) => {
    const { tasks, reviewRuns, tidyRuns, skipped, inFlight, learning } = get(primary, i, "tasks");
    const solo = get(primary, i, "solo");
    const root = path.join(home, "projects", name, "runs");
    const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
    const states = dirs.filter((r) => fs.existsSync(path.join(root, r, "state.json")));
    const found = classifyRuns(home, name);
    const count = byKind(found.map((r) => r.kind));
    // The CLI only counts these, so its counters have to agree with the kind given to each directory.
    if (found.length !== dirs.length || [[count.task, tasks.length], [count.review, reviewRuns.length], [count.tidy, tidyRuns], [count.inFlight, inFlight], [count.unreadableState + count.withoutState, skipped]].some(([a, b]) => a !== b))
      throw new Error(label("P", i + 1) + ": runs are not fully accounted for");
    kinds.push(...found.map((r) => r.kind));
    const dirOf = new Map(found.map((r) => [r.id, r.dir]));
    if (solo.runs.length !== tasks.filter((t) => t.mode === "solo").length) throw new Error(label("P", i + 1) + ": Solo runs do not match");
    for (const r of found) {
      const same = earlier.get(key(name, r.dir));
      if (!same) addedKinds.push(r.kind);
      else if (same.kind !== "task" || r.kind !== "task") compared.push({ id: same.id, changed: same.kind === r.kind ? [] : ["kind"] });
    }
    const seen = solo.groups.reduce((n, g) => [n[0] + g.manifestCount, n[1] + g.manifestCoverage.expected], [0, 0]);
    manifests[0] += seen[0];
    manifests[1] += seen[1];
    for (const t of [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const same = earlier.get(key(name, dirOf.get(t.id)));
      const id = same?.id ?? label("P", i + 1) + "-" + label("N", rows.filter((r) => r.id.startsWith(label("P", i + 1) + "-N")).length + 1);
      if (same?.kind === "task") compared.push({ id, changed: [...new Set(jsonDiff(same.task, t).map((at) => at.split(".")[0]))].map((k) => (knownKey(k) ? k : "other-1")) });
      const dir = path.join(root, dirOf.get(t.id));
      const rounds = t.stages.filter((s) => s.stage === "implement" || s.stage === "fix").map((s) => s.round);
      const kept = rounds.filter((r) => fs.existsSync(path.join(dir, "stages", "assemble-r" + r, "context-manifest.json"))).length;
      const optional = rounds.filter((r) => !fs.existsSync(path.join(dir, "stages", "assemble-r" + r, "context-manifest.json")) && fs.existsSync(path.join(dir, "stages", "knowledge-r" + r))).length;
      rows.push(publicTask(id, t, { manifests: kept + "/" + rounds.length, optionalKnowledgeOnly: optional }, JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"))));
    }
    return { id: label("P", i + 1), directories: dirs.length, states: states.length, kinds: count, manifests: seen.join("/"),
      learning: Object.fromEntries(["proposals", "updates", "loads", "recurrence"].map((k) => [k, learning[k].length])), unreadable: learning.unreadable };
  });
  // Same runs, different code: any difference here comes from the version and not from new data.
  const versions = Object.keys(arms).slice(1).map((arm) => {
    const changed = {};
    let equal = 0;
    names.forEach((_, i) => ["tasks", "solo"].forEach((kind) => {
      const paths = jsonDiff(get(arm, i, kind), get(primary, i, kind));
      if (!paths.length) equal++;
      for (const p of paths) {
        const field = kind + ":" + p.replace(/\.\d+(?=\.|$)/g, "[]").replace(/\b(claude-code|codex|cursor)\b/g, "<runtime>").split(".").map((k) => (knownKey(k.replace(/(\[\])+$/, "")) || k === "<runtime>" ? k : "unknown")).join(".");
        (changed[field] ??= new Set()).add(label("P", i + 1));
      }
    }));
    return { from: arm, to: primary, reports: names.length * 2, equal, changed: Object.fromEntries(Object.entries(changed).sort().map(([k, v]) => [k, [...v]])) };
  });
  const after = digest(home);
  const changedFiles = digestChanges(before, after);
  const present = old.runs.filter((r) => r.present);
  return {
    arms: Object.keys(arms).map((name, i) => ({ name, ...used[i], unchangedDuringRun: !jsonDiff(used[i], usedAfter[i]).length })), succeeded: reports.length, expected: names.length * 2 * Object.keys(arms).length,
    integrity: { files: before.size, before: digestOf(before), after: digestOf(after), changed: changedFiles.length,
      changedAreas: [...new Set(changedFiles.map((f) => { const [, name, area] = f.split("/"); return name ? label("P", names.indexOf(name) + 1) + "/" + (["runs", "shared", "project.yaml", "tidy-promoted", "proposals"].includes(area) ? area : "other") : "team"; }))] },
    current: { ...summarize(rows), manifests: manifests.join("/"), kinds: byKind(kinds) },
    baseline: { ...summarize(old.runs.filter((r) => r.kind === "task")), manifests: old.manifests.join("/"), kinds: byKind(old.runs.map((r) => r.kind)) },
    overlap: { stillPresent: present.length, gone: old.runs.length - present.length, added: { directories: addedKinds.length, kinds: byKind(addedKinds) }, compared,
      goneWithReport: old.runs.filter((r) => !r.present && r.report).length, goneWithGateSnapshot: old.runs.filter((r) => !r.present && r.gateSnapshot).length },
    gone: old.runs.filter((r) => !r.present).map(({ id, kind, report, gateSnapshot }) => ({ id, kind, report, gateSnapshot })),
    versions, projects, tasks: rows,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: v } = parseArgs({ options: { home: { type: "string" }, baseline: { type: "string" }, out: { type: "string" }, private: { type: "string" }, arm: { type: "string", multiple: true } } });
  if (v.private) fs.mkdirSync(v.private, { recursive: true, mode: 0o700 });
  const arms = Object.fromEntries(v.arm.map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]));
  const result = await inventory({ home: path.resolve(v.home), baseline: path.resolve(v.baseline), arms, privateDir: v.private });
  const text = JSON.stringify(result, null, 2) + "\n";
  assertPublic(text, path.resolve(v.home));
  fs.writeFileSync(v.out, text);
  console.log(JSON.stringify({ succeeded: result.succeeded, integrity: result.integrity, overlap: result.overlap, versions: result.versions, out: sha(text) }, null, 2));
}
