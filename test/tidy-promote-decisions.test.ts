import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listPromotable, promoteDecisions, setDecisionLogFault, undoPromoted } from "../src/decision-log.js";
import { restoreMemory, tidyMemory } from "../src/memory-tidy.js";
import { decisionLogDir, recordsDir } from "../src/policy.js";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { makeMemoryEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const RUN_A = "20261108T064809631Z-aaaa";
const RUN_B = "20261109T064809631Z-bbbb";
const STAMP = "20261125T000000Z";
const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

function seedRun(runId: string, outcome: string, decisions = "- Chose A over B because C.") {
  const dir = path.join(env.project().paths.runs, runId);
  write(path.join(dir, "result.md"), `# Task ${runId}\n\n**Outcome:** ${outcome}\n\n## Result\nx\n\n## Decisions\n${decisions}\n\n## Not done\n- follow up\n`);
  write(path.join(dir, "state.json"), JSON.stringify({ task_summary: `summary ${runId}`, started_at: "2026-11-08T06:48:11.057Z", outcome }));
}

describe("listPromotable / promoteDecisions", () => {
  it("takes the decisions of completed runs only", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed");
    seedRun(RUN_B, "partial");
    expect(listPromotable(env.project()).map((e) => e.id)).toEqual(["run-20261108t064809631z-aaaa"]);
  });

  it("skips runs without a decision", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed", "None");
    expect(listPromotable(env.project())).toEqual([]);
  });

  it("writes records/decisions once, keeps the run, and never brings back an entry a tidy archived", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed");
    const project = env.project();
    const ids = promoteDecisions(project, STAMP);
    expect(ids).toEqual(["run-20261108t064809631z-aaaa"]);
    const file = path.join(recordsDir(project), "decisions", `${ids[0]}.md`);
    expect(fs.readFileSync(file, "utf8")).toContain("## Decision\n- Chose A over B");
    expect(fs.existsSync(path.join(project.paths.runs, RUN_A, "result.md"))).toBe(true);
    expect(promoteDecisions(project, STAMP)).toEqual([]);
    // a later tidy merged it away: it sits in .archive, and must stay there
    const archived = path.join(recordsDir(project), ".archive", "20261126T000000Z", "decisions", `${ids[0]}.md`);
    fs.mkdirSync(path.dirname(archived), { recursive: true });
    fs.renameSync(file, archived);
    expect(listPromotable(project)).toEqual([]);
  });

  it("migrates completed entries of the decision log, and leaves the rest", () => {
    env = makeMemoryEnv();
    const dir = decisionLogDir(env.project());
    const entry = (outcome: string) => `---\nstatus: active\ndate: 2026-11-01\ntitle: "t"\nrun: "r"\n${outcome ? `outcome: ${outcome}\n` : ""}---\n## Decision\nx\n`;
    write(path.join(dir, "run-done.md"), entry("completed"));
    write(path.join(dir, "run-part.md"), entry("partial"));
    write(path.join(dir, "run-old.md"), entry(""));
    expect(promoteDecisions(env.project(), STAMP)).toEqual(["run-done"]);
    expect(fs.existsSync(path.join(dir, "run-done.md"))).toBe(true);
  });
});

const STRUCTURED = [
  "### Use cookies",
  "**Context:** the app already has a session store",
  "**Decision:** session cookies",
  "**Alternatives:** JWT, rejected because it is large",
  "**Consequences:** rotate the signing key",
  "",
  "### Skip robots",
  "**Decision:** anchor the pattern",
  "**Alternatives:** a bare prefix matches too much",
].join("\n");

describe("multi-entry promotion", () => {
  it("promotes each decision of a completed run once, skips a known id, and undo removes every file", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed", STRUCTURED);
    seedRun(RUN_B, "partial", STRUCTURED);
    const project = env.project();
    const base = "run-20261108t064809631z-aaaa";
    const ids = promoteDecisions(project, STAMP);
    expect(ids).toEqual([base, `${base}-2`]);
    const first = path.join(recordsDir(project), "decisions", `${base}.md`);
    const second = path.join(recordsDir(project), "decisions", `${base}-2.md`);
    const firstText = fs.readFileSync(first, "utf8");
    expect(firstText).toContain('title: "Use cookies"');
    expect(firstText).toContain("## Context\nthe app already has a session store");
    expect(firstText).toContain("## Decision\nsession cookies");
    expect(firstText).toContain("## Alternatives\nJWT, rejected because it is large");
    expect(firstText).toContain("## Consequences\nrotate the signing key");
    expect(firstText).toContain("## Follow-ups\n- follow up");
    const secondText = fs.readFileSync(second, "utf8");
    expect(secondText).toContain('title: "Skip robots"');
    expect(secondText).toContain(`## Context\nsummary ${RUN_A}`);
    expect(secondText).not.toContain("## Follow-ups");
    expect(secondText).not.toContain("## Consequences");
    expect(promoteDecisions(project, "20261126T000000Z")).toEqual([]);
    const undone = undoPromoted(project, STAMP);
    expect(undone.removed).toEqual([`decisions/${base}.md`, `decisions/${base}-2.md`]);
    expect(undone.kept).toEqual([]);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(false);

    fs.mkdirSync(path.dirname(first), { recursive: true });
    fs.writeFileSync(first, `---\nstatus: active\ndate: 2026-11-08\ntitle: "kept"\nrun: ${JSON.stringify(RUN_A)}\n---\n## Decision\nkept\n`);
    expect(promoteDecisions(project, "20261126T000000Z")).toEqual([`${base}-2`]);
    expect(fs.readFileSync(first, "utf8")).toContain("kept");
  });
});

describe("promotion collisions and partial writes", () => {
  it("gives two runs that share a prefix different ids, and does not skip another run's record", () => {
    env = makeMemoryEnv();
    const runA = "20261108T064809631Z-aaaaaaaa1111";
    const runB = "20261108T064809631Z-aaaaaaaa2222";
    seedRun(runA, "completed", "- keep A");
    seedRun(runB, "completed", "- keep B");
    expect(listPromotable(env.project()).map((e) => e.id)).toEqual(["run-20261108t064809631z-aaaaaaaa", "run-20261108t064809631z-aaaaaaaa-000c2a"]);
  });

  it("writes this run under a hash id when the plain id belongs to another run", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed", STRUCTURED);
    const project = env.project();
    const base = "run-20261108t064809631z-aaaa";
    const blocker = path.join(recordsDir(project), "decisions", `${base}.md`);
    fs.mkdirSync(path.dirname(blocker), { recursive: true });
    fs.writeFileSync(blocker, `---\nstatus: active\ndate: 2026-11-08\ntitle: "other"\nrun: "someone-else"\n---\n## Decision\nother\n`);
    expect(promoteDecisions(project, STAMP)).toEqual([`${base}-6b1455`, `${base}-2`]);
    expect(fs.readFileSync(blocker, "utf8")).toContain("## Decision\nother");
    expect(fs.readFileSync(path.join(recordsDir(project), "decisions", `${base}-6b1455.md`), "utf8")).toContain('run: "20261108T064809631Z-aaaa"');
    expect(fs.readFileSync(path.join(recordsDir(project), "decisions", `${base}-2.md`), "utf8")).toContain("## Decision\nanchor the pattern");
  });

  it("removes files this batch created when a later publish fails, then a new stamp can undo both", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed", STRUCTURED);
    const project = env.project();
    const base = "run-20261108t064809631z-aaaa";
    const dir = path.join(recordsDir(project), "decisions");
    let n = 0;
    setDecisionLogFault(() => {
      n += 1;
      if (n === 2) throw new Error("disk full");
    });
    try {
      expect(() => promoteDecisions(project, STAMP)).toThrow(/disk full/);
    } finally {
      setDecisionLogFault(undefined);
    }
    expect(fs.existsSync(path.join(dir, `${base}.md`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${base}-2.md`))).toBe(false);
    expect(fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")) : []).toEqual([]);
    expect(fs.existsSync(path.join(project.paths.root, "tidy-promoted", `${STAMP}.json`))).toBe(false);
    const stamp2 = "20261126T000000Z";
    expect(promoteDecisions(project, stamp2)).toEqual([base, `${base}-2`]);
    expect(undoPromoted(project, STAMP)).toEqual({ removed: [], kept: [] });
    expect(fs.existsSync(path.join(dir, `${base}.md`))).toBe(true);
    const undone = undoPromoted(project, stamp2);
    expect(undone.removed).toEqual([`decisions/${base}.md`, `decisions/${base}-2.md`]);
    expect(fs.existsSync(path.join(dir, `${base}.md`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${base}-2.md`))).toBe(false);
  });
});

describe("undoPromoted", () => {
  it("removes what the tidy promoted, but not a file changed since", () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed");
    seedRun(RUN_B, "completed");
    const project = env.project();
    promoteDecisions(project, STAMP);
    const keep = path.join(recordsDir(project), "decisions", "run-20261109t064809631z-bbbb.md");
    fs.appendFileSync(keep, "edited by the lead\n");
    const r = undoPromoted(project, STAMP);
    expect(r.removed).toEqual(["decisions/run-20261108t064809631z-aaaa.md"]);
    expect(r.kept.map((k) => k.rel)).toEqual(["decisions/run-20261109t064809631z-bbbb.md"]);
    expect(fs.existsSync(keep)).toBe(true);
  });
});

describe("tidy promotes decisions before it tidies", () => {
  it("--dry-run lists them and writes nothing", async () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed");
    const lines: string[] = [];
    await tidyMemory({ project: env.project(), layer: "project", dryRun: true, say: (l) => lines.push(l) });
    expect(lines.join("\n")).toContain("decisions to promote into the project records: run-20261108t064809631z-aaaa");
    expect(fs.existsSync(path.join(recordsDir(env.project()), "decisions"))).toBe(false);
  });

  it("the lead's wake-up sees the promoted decision as a record, and `tidy --undo` takes it back out", async () => {
    env = makeMemoryEnv();
    seedRun(RUN_A, "completed");
    write(path.join(env.project().agents["lead"]!.memory.project!, "MEMORY.md"), "- [a](a.md)\n");
    write(path.join(env.project().agents["lead"]!.memory.project!, "a.md"), "a");
    let leadPrompt = "";
    const invoker: Invoker = async (input) => {
      if (input.agent.name === "lead") leadPrompt = input.userPrompt;
      return OK;
    };
    const lines: string[] = [];
    await tidyMemory({ project: env.project(), layer: "project", agent: "lead", invoker, now: () => new Date("2026-11-25T00:00:00Z"), say: (l) => lines.push(l) });
    expect(lines.join("\n")).toContain("promoted 1 decision(s)");
    expect(leadPrompt).toContain("run-20261108t064809631z-aaaa");
    const file = path.join(recordsDir(env.project()), "decisions", "run-20261108t064809631z-aaaa.md");
    expect(fs.existsSync(file)).toBe(true);
    const r = restoreMemory({ project: env.project(), agent: "lead", layer: "project", stamp: "20261125T000000Z" });
    expect(r.promoted?.removed).toEqual(["decisions/run-20261108t064809631z-aaaa.md"]);
    expect(fs.existsSync(file)).toBe(false);
  });
});
