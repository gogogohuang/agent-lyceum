import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decisionLogId } from "../src/decision-log.js";
import { recordsDir } from "../src/policy.js";
import { reviewedTidy } from "../src/reviewed-tidy.js";
import { current, undoReuse } from "../src/tidy-change.js";
import { makeMemoryEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeEach(() => { env = makeMemoryEnv(); });
afterEach(() => { vi.restoreAllMocks(); env.cleanup(); });
const project = () => env.project();
const mem = () => project().agents.lead!.memory.project!;
const index = () => path.join(mem(), "MEMORY.md");
const entry = () => path.join(mem(), "reviewed.md");
function seed(body = "Use a stable cache key", suffix = "abc12345", title = "Cache") {
  const run = "20261217T010000000Z-" + suffix;
  const dir = path.join(project().paths.runs, run);
  write(path.join(dir, "state.json"), JSON.stringify({ started_at: "2026-12-17", outcome: "completed" }));
  write(path.join(dir, "result.md"), `# ${title}\n\n## Decisions\n${body}\n`);
  return "decisions/" + decisionLogId(run);
}
const procedure = "**Skill:** cache\n**Trigger:** Miss\n**Steps:** Rebuild cache\n**Verification:** Second read hits";
function preview(reuse: string, replace?: string) {
  const rows = reviewedTidy(project(), { reuse, agent: "lead", replace });
  if (!Array.isArray(rows) || !rows[0] || !("approval" in rows[0])) throw new Error(JSON.stringify(rows));
  return rows[0];
}
function apply(reuse: string, replace?: string, approve = preview(reuse, replace).approval) {
  const result = reviewedTidy(project(), { reuse, agent: "lead", approve, replace });
  if (Array.isArray(result)) throw new Error("not applied");
  return result.id;
}
it("previews without writing, keeps the source, merges once and restores both memory files", () => {
  const id = seed();
  const record = path.join(recordsDir(project()), id + ".md");
  expect(preview(id)).toMatchObject({ action: "add", target: { agent: "lead" } });
  expect(current(record)).toBeNull();
  expect(current(index())).toBeNull();
  const first = apply(id);
  expect(current(entry())).toContain("stable cache key");
  expect(current(index())).toContain("(reviewed.md)");
  expect(reviewedTidy(project(), { reuse: id, agent: "lead" })).toMatchObject([{ action: "skip" }]);
  const second = seed("Scope by tenant", "bbb12345", "Tenants");
  expect(preview(second).action).toBe("merge");
  const next = apply(second);
  expect(() => undoReuse(project(), first)).toThrow(/Conflict/);
  undoReuse(project(), next);
  undoReuse(project(), first);
  expect(current(index())).toBeNull();
  expect(current(entry())).toBeNull();
  expect(current(record)).toContain("stable cache key");
});
it("binds approval to target bytes and evidence, refuses conflicting replacements", () => {
  const id = seed();
  const digest = preview(id).approval;
  write(index(), "manual\n");
  expect(() => apply(id, undefined, digest)).toThrow(/Preview/);
  apply(id);
  const second = seed("Use a new cache key", "ccc12345");
  expect(reviewedTidy(project(), { reuse: second, agent: "lead" })).toMatchObject([{ action: "pending" }]);
  expect(preview(second, id).action).toBe("replace");
  const report = apply(second, id);
  expect(current(entry())).not.toContain("stable cache key");
  undoReuse(project(), report);
  expect(current(entry())).toContain("stable cache key");
});
it("routes a reviewed procedure to an existing Skill and never executes the steps", () => {
  const id = seed(procedure);
  const file = path.join(project().paths.skillsDir, "cache", "SKILL.md");
  write(file, "# Existing\n");
  const plan = preview(id);
  expect(plan.action).toBe("merge");
  expect(plan.changes[0]?.diff).toContain("+### Verification");
  expect(current(file)).toBe("# Existing\n");
  const report = apply(id);
  expect(current(file)).toContain("Rebuild cache");
  expect(current(index())).toBeNull();
  undoReuse(project(), report);
  expect(current(file)).toBe("# Existing\n");
});
it("refuses a symlink, a linked file, a repo memory root and a changed snapshot", () => {
  const id = seed();
  fs.mkdirSync(mem(), { recursive: true });
  fs.symlinkSync(env.repo, entry());
  expect(() => preview(id)).toThrow(/Unsafe/);
  fs.unlinkSync(entry());
  write(index(), "original");
  fs.linkSync(index(), entry());
  expect(() => preview(id)).toThrow(/Unsafe/);
  fs.unlinkSync(entry());
  const p = project();
  p.agents.lead!.memory.project = env.repo;
  expect(() => reviewedTidy(p, { reuse: id, agent: "lead" })).toThrow(/outside the config home/);
  const report = apply(id);
  write(path.join(p.paths.root, "tidy-history", report + ".json"), "{}");
  expect(() => undoReuse(p, report)).toThrow(/changed/);
});
it("rolls back the first file when index publication fails", () => {
  const id = seed();
  const original = fs.linkSync;
  vi.spyOn(fs, "linkSync").mockImplementation((src, dst) => {
    if (dst === index()) throw new Error("disk full");
    original(src, dst);
  });
  expect(() => apply(id)).toThrow(/rolled back/);
  expect(current(entry())).toBeNull();
});

it("holds incomplete procedures, unsafe names and decisions over the active record budget", () => {
  for (const body of ["**Steps:** rebuild", procedure.replace("cache", "../escape"), "x".repeat(13000)]) {
    const reuse = seed(body);
    expect(reviewedTidy(project(), { reuse, agent: "lead" })).toMatchObject([{ action: "pending" }]);
  }
  expect(current(entry())).toBeNull();
});

it("refuses stale approvals after a source change and will not promote failed runs", () => {
  const id = seed();
  const digest = preview(id).approval;
  seed("Different decision");
  expect(() => apply(id, undefined, digest)).toThrow(/Preview/);
  write(path.join(project().paths.runs, "20261217T010000000Z-abc12345", "state.json"), JSON.stringify({ outcome: "failed" }));
  expect(reviewedTidy(project(), { reuse: id, agent: "lead" })).toMatchObject([{ action: "pending" }]);
  expect(current(entry())).toBeNull();
});
