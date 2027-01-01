import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain evaluation script
import * as decisions from "../docs/evaluations/2026-12-24-274/decisions.mjs";
// @ts-expect-error plain evaluation script
import { classifyRuns, earlierKinds, inventory } from "../docs/evaluations/2026-12-24-274/inventory.mjs";
// @ts-expect-error plain evaluation script
import * as provenance from "../docs/evaluations/2026-12-24-274/provenance.mjs";
// @ts-expect-error plain evaluation script
import * as lib from "../docs/evaluations/2026-12-24-274/lib.mjs";
import { git, makeEnv, type TestEnv, write } from "./helpers.js";

const dir = path.resolve("docs/evaluations/2026-12-24-274");
const RUN = "20261101T010203004Z-aaaabbbbccccddddeeeeffff00001111";
const ENTRY = "run-20261101t010203004z-aaaabbbb";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function env(): TestEnv {
  const e = makeEnv();
  cleanups.push(e.cleanup);
  return e;
}
function temp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-274-")));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A committed source directory that runs this checkout, so uncommitted work here cannot fail the test. */
function arm(): string {
  const d = temp();
  write(path.join(d, "cli.ts"), "import " + JSON.stringify(path.resolve("src/cli.ts")) + ";\n");
  write(path.join(d, "package.json"), '{"version":"1.2.3","type":"module"}');
  write(path.join(d, ".gitignore"), "node_modules\n");
  fs.symlinkSync(path.resolve("node_modules"), path.join(d, "node_modules"));
  git(d, "init", "-q", "-b", "main");
  git(d, "add", ".");
  git(d, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "arm");
  return d;
}

/** A pinned package made of small shims that run this checkout. */
function pin() {
  const root = temp();
  const pkg = path.join(root, "node_modules/agent-lyceum");
  write(path.join(pkg, "package.json"), JSON.stringify({ name: "agent-lyceum", version: "1.2.3", type: "module", bin: { "agent-lyceum": "dist/cli.js" } }));
  write(path.join(pkg, "dist/cli.js"), "console.log(JSON.stringify({}));\n");
  write(path.join(pkg, "dist/src/eval-observations.js"), "export * from " + JSON.stringify(path.resolve("src/eval-observations.ts")) + ";\n");
  write(path.join(root, "node_modules/dep/index.js"), "1");
  write(path.join(root, "node_modules/.package-lock.json"), JSON.stringify({ packages: { "node_modules/agent-lyceum": { integrity: "sha512-x" } } }));
  const file = path.join(root, "pin.json");
  write(file, JSON.stringify({ dir: pkg, facts: provenance.packageFacts(pkg) }));
  return { file, pkg, root };
}

const REVIEWED = `---
status: active
date: 2026-11-01
title: "Keep it"
run: "${RUN}"
outcome: completed
---
## Context
why

## Decision
keep

## Follow-ups
later
<!-- adr-end run=${RUN} n=1/1 -->
`;
const KEPT = REVIEWED.replace("## Follow-ups", "## Alternatives\nnone considered\n\n## Consequences");

describe("decision audit", () => {
  function home(kept = KEPT) {
    const e = env();
    const common = path.join(e.home, "projects/demo/shared/common");
    const record = path.join(common, "records/decisions", ENTRY + ".md");
    write(path.join(common, "decision-log", ENTRY + ".md"), REVIEWED);
    write(record, REVIEWED);
    git(e.home, "init", "-q", "-b", "main");
    const commit = (m: string) => { git(e.home, "add", "."); git(e.home, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", m); };
    commit("reviewed");
    write(record, kept);
    if (kept !== REVIEWED) commit("tidied");
    return e;
  }

  it("names the byte difference as the cause and proves it on a copy only", async () => {
    const e = home();
    const result = await decisions.audit(e.home, temp(), await decisions.load());
    expect(result.integrity.changed).toBe(0);
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0]).toMatchObject({
      id: "D01", project: "P01", cause: "version-changed", legacyFormat: [], recoverability: "both versions recoverable",
      evidenceGaps: ["run state", "report backup", "independent review"],
      changes: { renamed: ["Follow-ups -> Consequences"], added: ["Alternatives"], removed: [], rewritten: [] },
      probe: { eligibleAsKept: false, eligibleAsReviewed: true },
    });
    expect(result.decisions[0].history.versions.map((v: { matchesApproved: boolean }) => v.matchesApproved)).toEqual([true, false]);
    expect(JSON.stringify(result)).not.toContain(ENTRY);
  });

  it("replaces headings outside the allowlist with codes", async () => {
    const e = home(KEPT.replace("## Alternatives", "## Acme Corp pricing\nx\n\n## Alternatives"));
    const result = await decisions.audit(e.home, temp(), await decisions.load());
    expect(result.decisions[0].changes.added).toEqual(["other-1", "Alternatives"]);
    expect(JSON.stringify(result)).not.toContain("Acme");
    expect(() => lib.assertPublic(JSON.stringify({ added: ["Acme Corp pricing"] }), e.home)).toThrow("Refusing export");
    expect(() => lib.assertPublic(JSON.stringify({ "Acme Corp": 1 }), e.home)).toThrow("Refusing export");
  });

  it("calls an edit confirmed only when a tidy recorded the resulting text", () => {
    const at = Date.parse("2026-11-02T00:00:00Z");
    const history = [{ at, text: REVIEWED }, { at: at + 1000, text: KEPT }, { at: at + 2000, text: KEPT.replace("keep\n", "keep (note)\n") }];
    const tidy = (offset: number, hashes: string[] = [], namesRecord = false) => ({ at: at + offset, hashes, namesRecord });
    const origins = (tidies: object[]) => decisions.edits(REVIEWED, history, tidies).map((s: { origin: string }) => s.origin);
    expect(origins([])).toEqual(["none", "unknown", "unknown"]);
    expect(origins([tidy(500, [lib.sha(REVIEWED)], true)])).toEqual(["none", "inferred", "unknown"]);
    expect(origins([tidy(500, [lib.sha(KEPT)])])).toEqual(["none", "confirmed", "unknown"]);
    // A batch after the commit cannot have made it, and each edit is compared with the version before it.
    expect(origins([tidy(3000, [lib.sha(KEPT)])])).toEqual(["none", "unknown", "unknown"]);
    expect(decisions.edits(REVIEWED, history, [])[2].changes).toMatchObject({ added: [], amended: ["Decision"] });
    // A first kept copy that already differs is an edit of its own.
    expect(decisions.edits(REVIEWED, history.slice(1), [])[0]).toMatchObject({ origin: "unknown", changes: { added: ["Alternatives"] } });
  });

  it("does not list a record that still equals the reviewed decision", async () => {
    const result = await decisions.audit(home(REVIEWED).home, temp(), await decisions.load());
    expect(result.decisions).toEqual([]);
    expect(result.totals.eligibleSources).toBe(1);
  });

  it("separates amended text from rewritten text and keeps lost evidence apart", () => {
    expect(decisions.changes(REVIEWED, REVIEWED.replace("keep\n", "keep (note)\n"))).toMatchObject({ amended: ["Decision"], rewritten: [] });
    expect(decisions.changes(REVIEWED, REVIEWED.replace("why\n", "other\n"))).toMatchObject({ amended: [], rewritten: ["Context"] });
    const row = { approved: { recoverable: false, endMarker: true, runPresent: false, report: false, independentReview: false }, kept: { committed: true }, history: { markerless: false }, changes: { identical: false } };
    expect(decisions.classify(row)).toMatchObject({ cause: "evidence-lost", recoverability: "not recoverable" });
  });
});

describe("isolated copies", () => {
  it("never writes through a linked record while probing", async () => {
    const e = env();
    const common = path.join(e.home, "projects/demo/shared/common");
    const outside = path.join(temp(), "original.md");
    write(outside, KEPT);
    write(path.join(common, "decision-log", ENTRY + ".md"), REVIEWED);
    fs.mkdirSync(path.join(common, "records/decisions"), { recursive: true });
    fs.symlinkSync(outside, path.join(common, "records/decisions", ENTRY + ".md"));
    await expect(decisions.audit(e.home, temp(), await decisions.load())).rejects.toThrow("symbolic link");
    expect(fs.readFileSync(outside, "utf8")).toBe(KEPT);
  });

  it("never writes through a linked shared directory while probing", async () => {
    const e = env();
    const common = path.join(e.home, "projects/demo/shared/common");
    const outside = path.join(temp(), "common");
    const record = path.join(outside, "records/decisions", ENTRY + ".md");
    write(path.join(outside, "decision-log", ENTRY + ".md"), REVIEWED);
    write(record, KEPT);
    fs.rmSync(common, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(common), { recursive: true });
    fs.symlinkSync(outside, common);
    const failure = await decisions.audit(e.home, temp(), await decisions.load()).catch((x: Error) => x.message);
    expect(fs.readFileSync(record, "utf8")).toBe(KEPT);
    // agent-lyceum refuses this directory itself, before the probe copies anything.
    expect(failure).toMatch(/symlink|symbolic link/);
  });

  it("copies no link and writes only to plain files inside the copy", () => {
    const root = temp();
    const original = path.join(root, "original");
    write(original, "keep");
    fs.mkdirSync(path.join(root, "from"));
    fs.symlinkSync(original, path.join(root, "from/file"));
    expect(() => lib.copyTree(path.join(root, "from"), path.join(root, "to"))).toThrow("symbolic link");
    expect(() => lib.copyTree(path.join(root, "from/file"), path.join(root, "single"))).toThrow("symbolic link");
    fs.mkdirSync(path.join(root, "copy"));
    fs.symlinkSync(original, path.join(root, "copy/linked"));
    fs.linkSync(original, path.join(root, "copy/hard"));
    fs.symlinkSync(root, path.join(root, "copy/dir"));
    for (const name of ["linked", "hard", "dir/original", "../original"]) expect(() => lib.writeInside(path.join(root, "copy"), path.join(root, "copy", name), "lost"), name).toThrow("outside the isolated copy");
    expect(fs.readFileSync(original, "utf8")).toBe("keep");
    write(path.join(root, "copy/plain"), "old");
    lib.writeInside(path.join(root, "copy"), path.join(root, "copy/plain"), "new");
    expect(fs.readFileSync(path.join(root, "copy/plain"), "utf8")).toBe("new");
  });

  it("refuses a linked config and leaves its original alone", () => {
    const root = temp();
    const outside = path.join(root, "original.yaml");
    const text = "extra: 1\nkeep: 2\n";
    write(outside, text);
    write(path.join(root, "home/team.yaml"), "agents: {}\n");
    fs.mkdirSync(path.join(root, "home/projects/demo"), { recursive: true });
    write(path.join(root, "home/projects/demo/registration.json"), "{}");
    const config = path.join(root, "home/projects/demo/project.yaml");
    // Stands in for an older version that rejects one key.
    write(path.join(root, "old/src/config.ts"), `import fs from "node:fs";
export function resolveProject(home: string, name: string) {
  if (fs.readFileSync(home + "/projects/" + name + "/project.yaml", "utf8").includes("extra")) throw new Error('project.yaml:\\n  - (root): Unrecognized key: "extra"');
}`);
    const isolate = (to: string) => spawnSync("node", ["--import", "tsx", path.join(dir, "isolate.mjs"), path.join(root, "home"), path.join(root, to), path.join(root, "old")], { encoding: "utf8" });
    fs.symlinkSync(outside, config);
    const linked = isolate("copy1");
    expect(fs.readFileSync(outside, "utf8")).toBe(text);
    expect(linked.status).not.toBe(0);
    expect(linked.stderr).toContain("symbolic link");
    fs.rmSync(config);
    write(config, text);
    // A link inside a run snapshot is dropped, not followed.
    fs.mkdirSync(path.join(root, "home/projects/demo/runs/r"), { recursive: true });
    fs.symlinkSync(root, path.join(root, "home/projects/demo/runs/r/deps"));
    expect(isolate("copy2").status).toBe(0);
    expect(fs.readFileSync(config, "utf8")).toBe(text);
    expect(fs.readFileSync(path.join(root, "copy2/projects/demo/project.yaml"), "utf8")).toBe("keep: 2\n");
    expect(fs.existsSync(path.join(root, "copy2/projects/demo/runs/r/deps"))).toBe(false);
  });
});

describe("pair truth", () => {
  const names = ["a.test.tsx > one", "a.test.tsx > two"];
  const HEAD = "c".repeat(40);
  const logText = (marks: string) => names.map((n, i) => ` ${marks[i]} ${n} ${i + 3}ms`).join("\n") + "\n";
  function kit() {
    const root = temp();
    write(path.join(root, "kit/cases.json"), JSON.stringify({ cases: [{ id: "P19R01", base: "b".repeat(40) }] }));
    write(path.join(root, "kit/protocol.json"), JSON.stringify({ expected_counts: { P19R01: 2 }, model_protocol_only: { writer: { runtime: "claude-code", model: "m" } } }));
    write(path.join(root, "kit/checks.csv"), ["case,ref,commit,probe,result,log_sha256", ...["base", "reference"].flatMap((ref) => names.map((n, i) => ["P19R01", ref, "x", n, ref === "base" && i ? "FAIL" : "PASS", "x"].join(",")))].join("\n"));
    return root;
  }
  function run(root: string, arm: string, marks: string, exit: number, edit: Record<string, unknown> = {}) {
    const d = path.join(root, "runs", "P19R01-" + arm);
    const text = logText(marks);
    write(path.join(d, "frozen.log"), text);
    write(path.join(d, "tasks.json"), JSON.stringify({ tasks: [{ id: arm, gate: "passed", modelCoverageComplete: true, runtimes: ["claude-code/m"], elapsedMs: 1, tokens: {}, reviewTokens: {}, delivery: { base: "b".repeat(40), head: HEAD, rework: 0 } }] }));
    write(path.join(d, "result.json"), JSON.stringify({ frozen: { exit, asExpected: true, total: 2, passed: marks.split("✓").length - 1, logSha256: lib.sha(text), headDigest: lib.sha(HEAD), ...edit } }));
  }
  const judge = (root: string, file: string) => spawnSync("node", ["--import", "tsx", path.join(dir, "pairs.mjs"), file, path.join(root, "kit"), path.join(root, "runs")], { encoding: "utf8" });
  const pairs = (root: string) => {
    const r = judge(root, pin().file);
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout).published;
  };

  it("pairs only with the pinned package and names it", () => {
    const root = kit();
    run(root, "baseline", "✓×", 1);
    run(root, "candidate", "✓✓", 0);
    const p = pin();
    expect(JSON.parse(judge(root, p.file).stdout).package).toMatchObject({ version: "1.2.3", integrity: "sha512-x" });
    fs.appendFileSync(path.join(p.pkg, "dist/cli.js"), "// another release\n");
    const changed = judge(root, p.file);
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("differs from the pinned package");
  });

  it("judges a delivery from its complete frozen result", () => {
    const root = kit();
    run(root, "baseline", "✓×", 1);
    run(root, "candidate", "✓✓", 0);
    expect(pairs(root)).toMatchObject({ scriptedPairs: 1, truth: { pass: 1, fail: 1, unknown: 0 }, falseAccept: { passed: 1, total: 1 }, falseReject: { passed: 0, total: 1 } });
  });

  it.each([
    ["an unexpected result", { asExpected: false }],
    ["an exit that disagrees", { exit: 1 }],
    ["a log that changed", { logSha256: "0".repeat(64) }],
    ["another head", { headDigest: "0".repeat(64) }],
  ])("keeps the truth unknown for %s", (_, edit) => {
    const root = kit();
    run(root, "baseline", "✓×", 1);
    run(root, "candidate", "✓✓", 0, edit);
    expect(pairs(root)).toMatchObject({ truth: { pass: 0, fail: 1, unknown: 1 }, falseReject: { total: 0 } });
  });

  it("keeps the truth unknown when a frozen test is missing", () => {
    const root = kit();
    run(root, "baseline", "✓", 1);
    fs.rmSync(path.join(root, "runs/P19R01-baseline/frozen.log"));
    run(root, "candidate", "✓✓", 0);
    expect(pairs(root)).toMatchObject({ truth: { pass: 1, fail: 0, unknown: 1 }, falseAccept: { total: 0 } });
  });
});

describe("inventory", () => {
  it("reconciles an earlier export with the runs that are left and changes nothing", async () => {
    const e = env();
    const base = temp();
    const source = arm();
    write(path.join(base, "before.json"), JSON.stringify({ "demo/project.yaml": "x", ["demo/runs/" + RUN + "/state.json"]: "x", ["demo/runs/" + RUN + "/mail/state.json"]: "x" }));
    write(path.join(base, "P01-tasks.json"), JSON.stringify({ tasks: [{ id: RUN, mode: "solo", attempts: 2, interrupted: 1, reopens: 0, sentBack: 0, outcome: "partial", gate: "n/a", review: "unknown", verification: "fail", modelCoverageComplete: false, delivery: { rework: 0 } }] }));
    write(path.join(base, "P01-solo.json"), JSON.stringify({ groups: [{ manifestCount: 0, manifestCoverage: { expected: 2 } }] }));
    write(path.join(e.home, "projects/demo/shared/common/decision-log/reports", RUN + ".result.md"), "kept");
    const r = await inventory({ home: e.home, baseline: base, arms: { main: source, same: source } });
    expect(r).toMatchObject({
      succeeded: 4, expected: 4, integrity: { changed: 0 }, current: { tasks: 0 }, baseline: { tasks: 1, interrupted: 1, manifests: "0/2" },
      overlap: { stillPresent: 0, gone: 1, added: { directories: 0 }, goneWithReport: 1, goneWithGateSnapshot: 0 }, versions: [{ from: "same", to: "main", reports: 2, equal: 2, changed: {} }],
    });
    // A run directory without state must stay visible as skipped.
    fs.mkdirSync(path.join(e.home, "projects/demo/runs", RUN), { recursive: true });
    const again = await inventory({ home: e.home, baseline: base, arms: { main: source } });
    expect(again.projects[0]).toMatchObject({ directories: 1, states: 0, kinds: { withoutState: 1, task: 0 } });
  });

  it("counts new runs by project and run id and compares the ones that are still there", async () => {
    const e = env();
    const base = temp();
    const source = arm();
    const NEW = RUN.replace("20261101", "20261102");
    const state = (id: string) => write(path.join(e.home, "projects/demo/runs", id, "state.json"), JSON.stringify({
      run_id: id, project: "demo", started_at: "2026-11-01T00:00:00Z", ended_at: "2026-11-01T00:01:00Z", outcome: "completed", end_reason: "done", rounds: 1, max_rounds: 20, solo_agent: "lead", wakes: [],
    }));
    state(RUN);
    state(NEW);
    const files = { "demo/project.yaml": "x", ["demo/runs/" + RUN + "/state.json"]: "x" };
    write(path.join(base, "before.json"), JSON.stringify(files));
    const current = await inventory({ home: e.home, baseline: (() => { write(path.join(base, "P01-tasks.json"), '{"tasks":[]}'); write(path.join(base, "P01-solo.json"), '{"groups":[]}'); return base; })(), arms: { main: source }, privateDir: base });
    expect(current.current.tasks).toBe(2);
    const task = JSON.parse(fs.readFileSync(path.join(base, "main-P01-tasks.json"), "utf8")).tasks.find((t: { id: string }) => t.id === RUN);
    write(path.join(base, "P01-tasks.json"), JSON.stringify({ tasks: [{ ...task, reopens: 3 }] }));
    const r = await inventory({ home: e.home, baseline: base, arms: { main: source } });
    expect(r.overlap).toMatchObject({ stillPresent: 1, gone: 0, added: { directories: 1, kinds: { task: 1, tidy: 0, withoutState: 0 } }, compared: [{ id: "P01-R01", changed: ["reopens"] }] });
    expect(r.tasks.map((t: { id: string }) => t.id)).toEqual(["P01-R01", "P01-N01"]);
  });

  it("gives every run the kind that eval tasks counts it as", async () => {
    const e = env();
    const runs = path.join(e.home, "projects/demo/runs");
    const id = (n: number) => RUN.replace("20261101", "202611" + String(n).padStart(2, "0"));
    const state = (n: number, extra: object) => write(path.join(runs, id(n), "state.json"), JSON.stringify({
      run_id: id(n), project: "demo", started_at: "2026-11-01T00:00:00Z", ended_at: "2026-11-01T00:01:00Z", outcome: "completed", end_reason: "done", rounds: 1, max_rounds: 20, wakes: [], ...extra }));
    const open = { ended_at: undefined, outcome: undefined, end_reason: undefined };
    state(1, { solo_agent: "lead" });
    const wake = { round: 1, at: "2026-11-01T00:00:00Z", agent: "lead", ok: true, read_only: true };
    const review = {
      solo_agent: "lead", review_target: { base: "a".repeat(40), head: "b".repeat(40) },
      readonly_epochs: 1, wakes: [{ ...wake, workspace_check: "clean" }],
    };
    state(2, review);
    state(3, { tidy: true });
    state(4, { tidy: true, ...open });
    state(5, { tidy: true, ...open, pid: process.pid });
    write(path.join(runs, id(6), "state.json"), "{ broken");
    fs.mkdirSync(path.join(runs, id(7)), { recursive: true });
    expect(classifyRuns(e.home, "demo").map((r: { kind: string }) => r.kind)).toEqual(["task", "review", "tidy", "tidy", "inFlight", "unreadableState", "withoutState"]);
    const base = temp();
    // The review run was already there before.
    write(path.join(base, "before.json"), JSON.stringify({ "demo/project.yaml": "x", ["demo/runs/" + id(2) + "/state.json"]: "x" }));
    write(path.join(base, "P01-tasks.json"), JSON.stringify({ tasks: [], reviewRuns: [{ id: id(2) }], tidyRuns: 0, skipped: 0, inFlight: 0 }));
    write(path.join(base, "P01-solo.json"), '{"groups":[]}');
    const r = await inventory({ home: e.home, baseline: base, arms: { main: arm() } });
    expect(r.current.kinds).toEqual({ task: 1, review: 1, tidy: 2, inFlight: 1, unreadableState: 1, withoutState: 1, unclassified: 0 });
    expect(r.overlap.added).toEqual({ directories: 6, kinds: { task: 1, review: 0, tidy: 2, inFlight: 1, unreadableState: 1, withoutState: 1, unclassified: 0 } });
    expect(r.overlap.compared).toEqual([{ id: "P01-R01", changed: [] }]);
    expect(r.baseline.kinds).toMatchObject({ review: 1, tidy: 0 });

    state(8, { ...review, readonly_epochs: undefined });
    state(9, { ...review, wakes: [wake] });
    expect(classifyRuns(e.home, "demo").slice(-2)).toMatchObject([
      { id: id(8), kind: "task" }, { id: id(9), kind: "task" },
    ]);
  });

  it("names the kind of an earlier run only when the earlier counters settle it", () => {
    const report = { tasks: [{ id: "a" }], reviewRuns: [{ id: "b" }], tidyRuns: 1, skipped: 0, inFlight: 0 };
    expect([...earlierKinds(["a", "b", "c"], 0, report).values()]).toEqual(["task", "review", "tidy"]);
    expect([...earlierKinds(["a", "b", "c"], 1, { ...report, tidyRuns: 0, skipped: 2 }).values()]).toEqual(["task", "review", "unreadableState"]);
    expect([...earlierKinds(["a", "b", "c", "d"], 0, { ...report, inFlight: 1 }).values()]).toEqual(["task", "review", "unclassified", "unclassified"]);
  });

  it("runs the npm arm from the pinned file and refuses another one", async () => {
    const p = pin();
    expect(provenance.readPin(p.file).cli).toBe(path.join(p.pkg, "dist/cli.js"));
    write(path.join(p.root, "node_modules/dep/index.js"), "2");
    const e = env();
    const base = temp();
    write(path.join(base, "before.json"), JSON.stringify({ "demo/project.yaml": "x" }));
    await expect(inventory({ home: e.home, baseline: base, arms: { npm: "pin:" + p.file } })).rejects.toThrow("differs from the pinned package");
  });

  it("publishes one npm package across all reports", () => {
    const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    const { name: _name, ...npm } = read("inventory.json").arms.find((a: { name: string }) => a.name === "npm");
    expect(read("cases.json").npm).toEqual(npm);
  });

  it("refuses labels when the projects are not the same as before", async () => {
    const e = env();
    const base = temp();
    write(path.join(base, "before.json"), JSON.stringify({ "other/project.yaml": "x" }));
    await expect(inventory({ home: e.home, baseline: base, arms: { main: arm() } })).rejects.toThrow("P-labels cannot be compared");
  });

  it("records the commit, content and version behind every arm", async () => {
    const e = env();
    const base = temp();
    const source = arm();
    write(path.join(base, "before.json"), JSON.stringify({ "demo/project.yaml": "x" }));
    write(path.join(base, "P01-tasks.json"), '{"tasks":[]}');
    write(path.join(base, "P01-solo.json"), '{"groups":[]}');
    const r = await inventory({ home: e.home, baseline: base, arms: { main: source } });
    expect(r.arms).toEqual([expect.objectContaining({ name: "main", kind: "source", commit: git(source, "rev-parse", "HEAD"), version: "1.2.3", contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/), unchangedDuringRun: true })]);
    // A checkout that differs from the commit it claims must not be reported under that commit.
    write(path.join(source, "cli.ts"), "changed");
    await expect(inventory({ home: e.home, baseline: base, arms: { main: source } })).rejects.toThrow("does not match commit");
  });

  it("reports every differing leaf and refuses private values", () => {
    const e = env();
    expect(lib.jsonDiff({ a: [1, { b: 2 }], c: null }, { a: [1, { b: 3 }] })).toEqual(["a.1.b", "c"]);
    for (const text of ["/Users/someone/x", RUN, ENTRY, "a@b.dev", "LT-12345"]) expect(() => lib.assertPublic(text, e.home), text).toThrow("Refusing export");
    expect(() => lib.assertPublic("P01-N01 partial reports", e.home)).not.toThrow();
  });
});

describe("Skill evidence chain", () => {
  const evidence = JSON.parse(fs.readFileSync(path.resolve(dir, "../2026-12-18-235/evidence.json"), "utf8"));
  const skill = fs.readFileSync(path.resolve(dir, "../2026-12-16-282-s2-followup/fixture/skills/verify/SKILL.md"), "utf8");
  const chain = (sessions?: string) => {
    const r = spawnSync("python3", ["-B", path.join(dir, "skill_chain.py"), ...(sessions ? [sessions] : [])], { encoding: "utf8" });
    return { status: r.status, report: JSON.parse(r.stdout) };
  };
  function traces(edit: (item: { exit_code: number }, sample: string) => void = () => {}, skip?: string) {
    const root = temp();
    for (const s of evidence) {
      if (s.sample === skip) continue;
      const { logTail: _tail, error: _error, ...printed } = s.agent.result;
      const run = { type: "CommandExecution", command: [s.agent.command], exit_code: s.agent.exit, aggregated_output: s.agent.marker + "\n" + JSON.stringify({ ...printed, evidence: ".evidence/" + s.agent.artifact }) };
      edit(run, s.sample);
      const read = { type: "CommandExecution", command: ["cat .agents/skills/verify/SKILL.md"], exit_code: 0, aggregated_output: skill };
      const event = (item: object) => ({ type: "event_msg", payload: { type: "item_completed", item } });
      const rows = [{ type: "session_meta", payload: { cwd: "/x/worktrees/" + s.run + "/engineer", git: { commit_hash: s.head } } }, { type: "turn_context", payload: { model: "gpt-6.2-sol" } }, event(read), event(run)];
      write(path.join(root, s.sample + ".jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    }
    return root;
  }

  it("keeps links unknown without the original traces", () => {
    const { status, report } = chain();
    expect(status).toBe(0);
    expect(report.links.mismatch).toBeUndefined();
    expect(report.exposure.executed).toEqual({ unknown: 4 });
    expect(report.samples[0].links).toMatchObject({ skillVersion: "confirmed", gateCommand: "confirmed", agentExit: "unknown", contextManifest: "unknown", artifactFile: "recorded" });
  });

  it("confirms matching traces, keeps a missing one unknown and rejects a changed exit", () => {
    const partial = chain(traces(undefined, "timeout"));
    expect(partial.status).toBe(0);
    expect(partial.report.exposure).toMatchObject({ provided: { yes: 3, unknown: 1 }, executed: { yes: 3, unknown: 1 } });
    const wrong = chain(traces((item, sample) => { if (sample === "fail") item.exit_code = 0; }));
    expect(wrong.status).toBe(1);
    expect(wrong.report.samples.find((s: { sample: string }) => s.sample === "fail").links.agentExit).toBe("mismatch");
  });
});

describe("five-case harness", () => {
  const python = (code: string, ...args: string[]) => spawnSync("python3", ["-B", "-c", "import sys; sys.path.insert(0, " + JSON.stringify(dir) + ")\n" + code, ...args], { encoding: "utf8" });

  it("only tolerates a denied group signal once the leader and all children are gone", () => {
    const r = python(`
import signal
from unittest.mock import Mock, patch, call
from cases import stop_group
job = Mock(pid=123)
job.poll.return_value = 0
child = {124: (1, 123, "start")}
with patch("cases.os.killpg") as send, patch("cases.processes") as table:
    table.return_value = {}
    stop_group(job)
    send.assert_called_once_with(123, signal.SIGTERM)

    send.reset_mock()
    send.side_effect = [None, PermissionError()]
    table.side_effect = [child, {}]
    stop_group(job)
    assert send.call_args_list == [call(123, signal.SIGTERM), call(123, signal.SIGKILL)]

    send.side_effect = PermissionError()
    table.side_effect = None
    for status, members in [(0, child), (None, {})]:
        job.poll.return_value = status
        table.return_value = members
        try:
            stop_group(job)
        except PermissionError:
            continue
        raise AssertionError("ignored a live process")
`);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("stops the whole process group at one wall-clock limit", () => {
    const root = temp();
    const r = python(`
import os, time
from pathlib import Path
from cases import timed
root = Path(sys.argv[1])
code, seconds, _ = timed(["sh", "-c", "(sleep 4; touch leak) & sleep 30"], root, dict(os.environ), root / "log", 1)
print(code, seconds < 4)
print(timed(["sh", "-c", "exit 7"], root, dict(os.environ), root / "log2", 5)[0])
time.sleep(4)
print((root / "leak").exists())`, root);
    expect(r.stderr).toBe("");
    expect(r.stdout.trim().split("\n")).toEqual(["None True", "7", "False"]);
  });

  it("finds and stops a child that left the process group", () => {
    const root = temp();
    const r = python(`
import json, os
from pathlib import Path
from cases import timed
root = Path(sys.argv[1])
child = "import subprocess, sys, time; p = subprocess.Popen(['sleep', '20'], start_new_session=True); open('pid', 'w').write(str(p.pid)); time.sleep(20)"
code, seconds, *rest = timed([sys.executable, "-c", child], root, dict(os.environ), root / "log", 2)
pid = int((root / "pid").read_text())
try:
    os.kill(pid, 0)
    alive = True
    os.kill(pid, 9)
except ProcessLookupError:
    alive = False
print(json.dumps([code, alive, rest]))`, root);
    expect(r.stderr).toBe("");
    const [code, alive, rest] = JSON.parse(r.stdout);
    expect(code).toBeNull();
    expect(alive).toBe(false);
    expect(rest[0]).toMatchObject({ outsideGroup: 1, leftAfterExit: 1, stoppedByHarness: 1, alive: 0 });
  }, 30_000);

  it("refuses a changed private kit", () => {
    const root = temp();
    write(path.join(root, "SHA256SUMS"), "changed");
    const r = spawnSync("python3", ["-B", path.join(dir, "cases.py"), "report", root, root, root], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("kit lock");
  });
});
