// Pairing check with the published package's own comparison code. Scripted runs only: this never counts as a model pair.
// Usage: node pairs.mjs <pin file> <kit> <runs directory> [<older runs directory> <scratch parent>]
// Older runs are read again by the published CLI from a copy, to see whether missing model evidence stays unmatched.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { copyTree, sha } from "./lib.mjs";
import { readPin } from "./provenance.mjs";

const [pinFile, kit, runs, older, scratch] = process.argv.slice(2).map((p) => path.resolve(p));
const { dir: pkg, cli, facts } = await readPin(pinFile);
const { comparisons } = await import(pathToFileURL(path.join(pkg, "dist/src/eval-observations.js")).href);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const { cases } = read(path.join(kit, "cases.json"));
const protocol = read(path.join(kit, "protocol.json"));
const { writer } = protocol.model_protocol_only;
// case,ref,commit,probe,result,log_sha256: the probe may contain commas.
const checks = fs.readFileSync(path.join(kit, "checks.csv"), "utf8").split(/\r?\n/).map((row) => /^([^,]+),base,[^,]*,(.+),(?:PASS|FAIL),[^,]*$/.exec(row)).filter(Boolean)
  .map(([, id, probe]) => ({ id, probe: probe.startsWith('"') ? probe.slice(1, -1).replaceAll('""', '"') : probe }));

/**
 * What the frozen tests say about one delivery. Only a complete result decides: the kept log belongs to the recorded result and
 * the judged head, names every frozen test once, and agrees with the exit. Anything less stays unknown, whatever the arm is.
 */
function truth(id, task, evidence) {
  const { result, log } = evidence;
  if (!result || !fs.existsSync(log) || result.asExpected === false) return undefined;
  const text = fs.readFileSync(log, "utf8");
  if (sha(text) !== result.logSha256 || !task.delivery?.head || sha(task.delivery.head) !== result.headDigest) return undefined;
  const rows = [...text.replace(/\x1b\[[0-9;]*m/g, "").matchAll(/^ ([✓×]) (.+?) [0-9]+ms$/gm)];
  const want = checks.filter((c) => c.id === id).map((c) => c.probe).sort();
  const got = rows.map((r) => r[2]).sort();
  const passed = rows.filter((r) => r[1] === "✓").length;
  if (!want.length || want.length !== protocol.expected_counts[id] || JSON.stringify(got) !== JSON.stringify(want)) return undefined;
  if (result.total !== got.length || result.passed !== passed) return undefined;
  if (passed === got.length) return result.exit === 0 ? "pass" : undefined;
  return result.exit === 1 ? "fail" : undefined;
}

function pair(load, evidence) {
  const rows = [];
  const labels = [];
  const seen = { pass: 0, fail: 0, unknown: 0 };
  for (const c of cases) for (const arm of ["baseline", "candidate"]) {
    const task = load(c.id + "-" + arm);
    rows.push(task);
    const verdict = truth(c.id, task, evidence(c.id + "-" + arm));
    seen[verdict ?? "unknown"]++;
    labels.push({ case: c.id, run: task.id, start: c.base, model: writer.runtime + "/" + writer.model, budget: "20-1800", arm, source: "test", ...(verdict ? { truth: verdict } : {}), evidence: "scripted" });
  }
  const r = comparisons(rows, labels);
  return { scriptedPairs: r.n, unmatched: r.unmatched.length, modelCoverage: rows.filter((t) => t.modelCoverageComplete).length + "/" + rows.length, truth: seen, falseAccept: r.falseAccept, falseReject: r.falseReject };
}
const out = { package: facts, published: pair((name) => read(path.join(runs, name, "tasks.json")).tasks[0], (name) => {
  const { frozen } = read(path.join(runs, name, "result.json"));
  // A new result has to say that it matched the calibration of its own arm.
  return { result: frozen?.asExpected === true ? frozen : null, log: path.join(runs, name, "frozen.log") };
}) };
if (older) {
  const copy = fs.mkdtempSync(path.join(scratch, "older-"));
  try {
    out.older = pair((name) => {
      const home = path.join(copy, name);
      copyTree(path.join(older, name, "config"), home, { skip: new Set(["worktrees", "locks"]) });
      const [run] = fs.readdirSync(path.join(home, "projects/probe/runs"));
      const env = { ...process.env, AGENT_LYCEUM_HOME: home };
      return JSON.parse(execFileSync(process.execPath, [cli, "eval", "tasks", "-p", "probe", "--run", run, "--json"], { env, encoding: "utf8", maxBuffer: 1 << 26 })).tasks[0];
    }, (name) => {
      const r = read(path.join(older, name, "result.json"));
      return { result: { exit: r.exit, passed: r.passed, total: r.total, logSha256: r.checks, headDigest: r.headDigest }, log: path.join(older, name, "probe.log") };
    });
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}
await readPin(pinFile);
console.log(JSON.stringify(out, null, 2));
