import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertReportBackup, decisionLogId, promoteDecisions, saveRunDecisions, setDecisionLogFault, undoPromoted } from "../src/decision-log.js";
import { executeRunCleanup, planRunCleanup } from "../src/run-cleanup.js";
import { decisionLogDir, recordsDir } from "../src/policy.js";
import { buildRecordsView, listDecisionLog } from "../src/records.js";
import { makeMemoryEnv, write, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");

let env: TestEnv;
afterEach(() => {
  setDecisionLogFault(undefined);
  env?.cleanup();
});

const sha256 = (buf: Buffer) => crypto.createHash("sha256").update(buf).digest("hex");

function run(args: string[]) {
  const r = spawnSync(tsx, [cli, "--home", env.home, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function seedRun(runId: string, result: string, outcome = "completed") {
  const dir = path.join(env.project().paths.runs, runId);
  write(path.join(dir, "result.md"), result);
  write(
    path.join(dir, "state.json"),
    JSON.stringify({ run_id: runId, rounds: 1, max_rounds: 10, last_wake: {}, wakes: [], end_reason: "done", outcome, task_summary: `summary ${runId}`, started_at: "2026-11-08T06:48:11.057Z" }),
  );
}

function backupOf(runId: string) {
  return path.join(decisionLogDir(env.project()), "reports", `${runId}.result.md`);
}

function report(decisions: string) {
  return `# Task\n\n**Outcome:** completed\n\n## Decisions\n${decisions}\n`;
}

describe("clear keeps a verbatim report backup", () => {
  it("item 1: tidy promote, clear, then tidy --undo leaves the report backup and the decision-log ADR", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-aaaa";
    const body = report("### Use cookies\n**Decision:** session cookies\n**Alternatives:** JWT, rejected because it is large\n");
    seedRun(runId, body);
    const project = env.project();
    const stamp = "20261125T000000Z";
    expect(promoteDecisions(project, stamp)).toEqual([decisionLogId(runId)]);
    const original = fs.readFileSync(path.join(project.paths.runs, runId, "result.md"));
    const cleared = run(["clear", runId, "-p", "demo"]);
    expect(cleared.code, cleared.err).toBe(0);
    expect(cleared.out).toContain(backupOf(runId));
    expect(fs.existsSync(path.join(project.paths.runs, runId))).toBe(false);
    const undone = run(["tidy", "--undo", stamp, "-p", "demo", "--agent", "lead"]);
    expect(undone.code, undone.err).toBe(0);
    expect(fs.readFileSync(backupOf(runId))).toEqual(original);
    const adr = path.join(decisionLogDir(project), `${decisionLogId(runId)}.md`);
    expect(fs.existsSync(adr)).toBe(true);
    expect(fs.existsSync(path.join(recordsDir(project), "decisions", `${decisionLogId(runId)}.md`))).toBe(false);
    expect(listDecisionLog(project).some((d) => d.file.includes(`${path.sep}reports${path.sep}`))).toBe(false);
    expect(buildRecordsView(project, "decisions") ?? "").not.toContain("reports/");
    expect(promoteDecisions(project, "20261126T000000Z")).toEqual([decisionLogId(runId)]);
    expect(fs.readFileSync(backupOf(runId))).toEqual(original);
  });

  it("item 2: a fake footer truncated before Alternatives is not complete, clear warns, and a written ADR escapes it", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-fake";
    const decisions = [`### Keep`, `**Decision:** keep this`, `<!-- adr-end run=${runId} n=1/1 -->`, `**Alternatives:** x`].join("\n");
    const body = report(decisions);
    seedRun(runId, body);
    const original = fs.readFileSync(path.join(env.project().paths.runs, runId, "result.md"));
    const target = path.join(decisionLogDir(env.project()), `${decisionLogId(runId)}.md`);
    const truncated = [`**Decision:** keep this`, `<!-- adr-end run=${runId} n=1/1 -->`, ""].join("\n");
    write(target, truncated);
    const cleared = run(["clear", runId, "-p", "demo"]);
    expect(cleared.code, cleared.err).toBe(0);
    expect(cleared.out).toContain(target);
    expect(cleared.out).toMatch(/warning/i);
    expect(fs.readFileSync(target, "utf8")).toBe(truncated);
    expect(fs.readFileSync(backupOf(runId))).toEqual(original);
    expect(fs.existsSync(path.join(env.project().paths.runs, runId))).toBe(false);

    const other = "20261109T064809631Z-fake";
    seedRun(other, report(decisions.replaceAll(runId, other)));
    const wrote = run(["clear", other, "-p", "demo"]);
    expect(wrote.code, wrote.err).toBe(0);
    const adr = fs.readFileSync(path.join(decisionLogDir(env.project()), `${decisionLogId(other)}.md`), "utf8");
    const lines = adr.split("\n").filter((line) => line.trim() !== "");
    expect(lines.at(-1)).toBe(`<!-- adr-end run=${other} n=1/1 -->`);
    expect(adr).toContain(`\\<!-- adr-end run=${other} n=1/1 -->`);
    expect(lines.filter((line) => /^<!--\s*adr-end\b/.test(line))).toEqual([`<!-- adr-end run=${other} n=1/1 -->`]);
  });

  it("item 3: a footer without run: or a misplaced footer is a warning, and the backup holds the report", () => {
    env = makeMemoryEnv();
    const project = env.project();
    const cases = [
      {
        runId: "20261108T064809631Z-norun",
        occupant: (runId: string) =>
          ["---", "status: active", "date: 2026-11-08", 'title: "x"', "outcome: completed", "---", "## Decision", "text", "", `<!-- adr-end run=${runId} n=1/1 -->`, ""].join("\n"),
      },
      {
        runId: "20261108T064809631Z-mis",
        occupant: (runId: string) =>
          ["---", "status: active", "date: 2026-11-08", 'title: "x"', `run: ${JSON.stringify(runId)}`, "---", "## Decision", "text", `<!-- adr-end run=${runId} n=1/1 -->`, "**Alternatives:** x", ""].join("\n"),
      },
    ];
    for (const c of cases) {
      const body = report("- keep the journal");
      seedRun(c.runId, body);
      const original = fs.readFileSync(path.join(project.paths.runs, c.runId, "result.md"));
      const target = path.join(decisionLogDir(project), `${decisionLogId(c.runId)}.md`);
      const occupant = c.occupant(c.runId);
      write(target, occupant);
      const cleared = run(["clear", c.runId, "-p", "demo"]);
      expect(cleared.code, cleared.err).toBe(0);
      expect(cleared.out).toContain(target);
      expect(cleared.out).toMatch(/warning/i);
      expect(fs.readFileSync(target, "utf8")).toBe(occupant);
      expect(fs.readFileSync(backupOf(c.runId))).toEqual(original);
      expect(fs.existsSync(path.join(project.paths.runs, c.runId))).toBe(false);
    }
  });

  it("item 4: replacing the ADR or the report leaves the backup equal to the original; replacing the backup aborts the delete", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-swap";
    const body = report("### First\n**Decision:** one\n\n### Second\n**Decision:** two\n");
    seedRun(runId, body);
    const project = env.project();
    const resultPath = path.join(project.paths.runs, runId, "result.md");
    const original = fs.readFileSync(resultPath);
    const firstAdr = path.join(decisionLogDir(project), `${decisionLogId(runId)}.md`);
    let n = 0;
    setDecisionLogFault(() => {
      n += 1;
      if (n !== 2) return;
      fs.writeFileSync(resultPath, "tampered report");
      fs.writeFileSync(firstAdr, "tampered adr");
    });
    const kept = saveRunDecisions(project, runId);
    expect(fs.readFileSync(kept.backup!)).toEqual(original);
    assertReportBackup(kept.backup!, kept.sourceSha!);
    const plan = planRunCleanup(project, runId);
    expect(plan.refusals).toEqual([]);
    executeRunCleanup(plan);
    expect(fs.existsSync(resultPath)).toBe(false);
    expect(fs.readFileSync(kept.backup!)).toEqual(original);

    const blocked = "20261108T064809631Z-block";
    seedRun(blocked, report("- keep the journal"));
    const blockedResult = path.join(project.paths.runs, blocked, "result.md");
    const blockedOriginal = fs.readFileSync(blockedResult);
    setDecisionLogFault(() => {
      fs.writeFileSync(backupOf(blocked), "not the report");
    });
    expect(() => saveRunDecisions(project, blocked)).toThrow(backupOf(blocked));
    expect(fs.readFileSync(blockedResult)).toEqual(blockedOriginal);
    expect(fs.existsSync(path.join(project.paths.runs, blocked))).toBe(true);
  });

  it("item 5: undo and rollback keep a file whose bytes differ but decode to the same string", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-aaaa";
    seedRun(runId, report(`- note \uFFFD end`));
    const project = env.project();
    const stamp = "20261125T000000Z";
    const id = decisionLogId(runId);
    expect(promoteDecisions(project, stamp)).toEqual([id]);
    const file = path.join(recordsDir(project), "decisions", `${id}.md`);
    const buf = fs.readFileSync(file);
    const at = buf.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
    expect(at).toBeGreaterThanOrEqual(0);
    const mutated = Buffer.concat([buf.subarray(0, at), Buffer.from([0xff]), buf.subarray(at + 3)]);
    expect(mutated.toString("utf8")).toBe(buf.toString("utf8"));
    expect(sha256(mutated)).not.toBe(sha256(buf));
    fs.writeFileSync(file, mutated);
    const undone = undoPromoted(project, stamp);
    expect(undone.removed).not.toContain(`decisions/${id}.md`);
    expect(fs.readFileSync(file)).toEqual(mutated);

    const structured = "20261109T064809631Z-bbbb";
    seedRun(structured, report(`### First\n**Decision:** one \uFFFD\n\n### Second\n**Decision:** two\n`));
    const base = decisionLogId(structured);
    const dir = path.join(recordsDir(project), "decisions");
    let step = 0;
    setDecisionLogFault(() => {
      step += 1;
      if (step !== 2) return;
      const first = path.join(dir, `${base}.md`);
      const raw = fs.readFileSync(first);
      const i = raw.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
      fs.writeFileSync(first, Buffer.concat([raw.subarray(0, i), Buffer.from([0xff]), raw.subarray(i + 3)]));
      throw new Error("disk full");
    });
    expect(() => promoteDecisions(project, "20261126T000000Z")).toThrow(/disk full/);
    expect(fs.existsSync(path.join(dir, `${base}.md`))).toBe(true);
    expect(fs.existsSync(path.join(dir, `${base}-2.md`))).toBe(false);
  });

  it("item 6: a symlinked project directory makes clear and tidy --undo create nothing outside", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-link";
    seedRun(runId, report("- keep the journal"));
    const project = env.project();
    const root = project.paths.root;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "clear-outside-"));
    try {
      fs.cpSync(root, outside, { recursive: true });
      fs.rmSync(root, { recursive: true });
      fs.symlinkSync(outside, root);
      const cleared = run(["clear", runId, "-p", "demo"]);
      expect(cleared.code).not.toBe(0);
      expect(fs.existsSync(path.join(outside, "locks"))).toBe(false);
      expect(fs.existsSync(path.join(outside, "runs", runId, "result.md"))).toBe(true);
      const undone = run(["tidy", "--undo", "20261125T000000Z", "-p", "demo", "--agent", "lead"]);
      expect(undone.code).not.toBe(0);
      expect(fs.existsSync(path.join(outside, "locks"))).toBe(false);
      expect(fs.existsSync(path.join(outside, "runs", runId, "result.md"))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("item 7: two runs that share the 28-character id prefix both keep a report backup", () => {
    env = makeMemoryEnv();
    const runA = "20261108T064809631Z-aaaaaaaa1111";
    const runB = "20261108T064809631Z-aaaaaaaa2222";
    const bodyA = report("- keep A");
    const bodyB = report("- keep B");
    seedRun(runA, bodyA);
    seedRun(runB, bodyB);
    const project = env.project();
    const originalA = fs.readFileSync(path.join(project.paths.runs, runA, "result.md"));
    const originalB = fs.readFileSync(path.join(project.paths.runs, runB, "result.md"));
    const first = run(["clear", runA, "-p", "demo"]);
    const second = run(["clear", runB, "-p", "demo"]);
    expect(first.code, first.err).toBe(0);
    expect(second.code, second.err).toBe(0);
    expect(second.out).toMatch(/warning/i);
    expect(fs.readFileSync(backupOf(runA))).toEqual(originalA);
    expect(fs.readFileSync(backupOf(runB))).toEqual(originalB);
    expect(fs.existsSync(path.join(project.paths.runs, runA))).toBe(false);
    expect(fs.existsSync(path.join(project.paths.runs, runB))).toBe(false);
    const adr = fs.readFileSync(path.join(decisionLogDir(project), `${decisionLogId(runA)}.md`), "utf8");
    expect(adr).toContain('run: "20261108T064809631Z-aaaaaaaa1111"');
    expect(adr).not.toContain("keep B");
  });

  it("item 8: an existing backup with different bytes makes clear throw and delete nothing", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-diff";
    seedRun(runId, report("- keep the journal"));
    const project = env.project();
    const original = fs.readFileSync(path.join(project.paths.runs, runId, "result.md"));
    write(backupOf(runId), "different bytes");
    const cleared = run(["clear", runId, "-p", "demo"]);
    expect(cleared.code).not.toBe(0);
    expect(cleared.err).toContain(backupOf(runId));
    expect(fs.readFileSync(path.join(project.paths.runs, runId, "result.md"))).toEqual(original);
    expect(fs.readFileSync(backupOf(runId), "utf8")).toBe("different bytes");
    expect(fs.existsSync(path.join(decisionLogDir(project), `${decisionLogId(runId)}.md`))).toBe(false);
  });

  it("item 9: a report with no decisions writes no backup and clear still deletes the run", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-none";
    seedRun(runId, "# Task\n\n**Outcome:** completed\n\n## Decisions\nNone\n");
    const cleared = run(["clear", runId, "-p", "demo"]);
    expect(cleared.code, cleared.err).toBe(0);
    expect(cleared.out).toContain("no decisions to keep");
    expect(fs.existsSync(backupOf(runId))).toBe(false);
    expect(fs.existsSync(path.join(env.project().paths.runs, runId))).toBe(false);
  });

  it("follow-up 5: rewriting result.md from the decision-log fault before cleanup makes clear fail and keeps the run", () => {
    env = makeMemoryEnv();
    const runId = "20261108T064809631Z-live";
    seedRun(runId, report("- keep the journal"));
    const project = env.project();
    const resultPath = path.join(project.paths.runs, runId, "result.md");
    const original = fs.readFileSync(resultPath);
    const root = path.resolve(here, "..");
    const script = path.join(env.root, "clear-rewrite-report.mts");
    fs.writeFileSync(
      script,
      [
        `import fs from "node:fs";`,
        `import { setDecisionLogFault } from ${JSON.stringify(path.join(root, "src/decision-log.ts"))};`,
        `setDecisionLogFault(() => { fs.writeFileSync(${JSON.stringify(resultPath)}, "tampered report\\n"); });`,
        `process.argv = [process.argv[0]!, "agent-lyceum", "--home", ${JSON.stringify(env.home)}, "clear", ${JSON.stringify(runId)}, "-p", "demo"];`,
        `await import(${JSON.stringify(path.join(root, "src/cli.ts"))});`,
        "",
      ].join("\n"),
    );
    const cleared = spawnSync(tsx, [script], { encoding: "utf8", cwd: root });
    expect(cleared.status, cleared.stderr).not.toBe(0);
    expect(cleared.stderr).toContain(resultPath);
    expect(fs.existsSync(path.join(project.paths.runs, runId))).toBe(true);
    expect(fs.readFileSync(resultPath, "utf8")).toBe("tampered report\n");
    expect(fs.readFileSync(backupOf(runId))).toEqual(original);
  });

  it("follow-up 5: Decisions None clears when decision-log is a symlink; real decisions still refuse", () => {
    env = makeMemoryEnv();
    const project = env.project();
    const dir = decisionLogDir(project);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "clear-decision-log-"));
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(outside, dir);
    try {
      const noneId = "20261108T064809631Z-symnone";
      seedRun(noneId, "# Task\n\n**Outcome:** completed\n\n## Decisions\nNone\n");
      const cleared = run(["clear", noneId, "-p", "demo"]);
      expect(cleared.code, cleared.err).toBe(0);
      expect(fs.existsSync(path.join(project.paths.runs, noneId))).toBe(false);
      expect(fs.readdirSync(outside).filter((name) => name.endsWith(".md") || name.endsWith(".tmp"))).toEqual([]);

      const keptId = "20261108T064809631Z-symkeep";
      seedRun(keptId, report("- keep the journal"));
      const refused = run(["clear", keptId, "-p", "demo"]);
      expect(refused.code, refused.err).toBe(1);
      expect(refused.err).toContain(dir);
      expect(fs.existsSync(path.join(project.paths.runs, keptId))).toBe(true);
      expect(fs.readdirSync(outside).filter((name) => name.endsWith(".md") || name.endsWith(".tmp"))).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
