import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveProject } from "../src/config.js";
import { skillSummaries } from "../src/assemble.js";
import { knowledgeFor, skillRoots } from "../src/knowledge.js";
import { discoverSkills, resolveSkills } from "../src/skills.js";
import * as retrieval from "../src/memory-retrieval.js";
import { setMemoryRetrievalFsForTest, snapshotMemoryRoots } from "../src/memory-retrieval-fs.js";
import { reviewContext } from "../src/review-context.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => {
  vi.restoreAllMocks();
  env?.cleanup();
});

function fixture() {
  env = makeEnv();
  env.editProjectYaml(t => t + "\ndomains:\n  - name: billing\n    reviewers: [fe-member, external-reviewer]\n");
  const project = resolveProject(fs.realpathSync(env.home), "demo");
  const dir = path.join(env.home, "domains/billing");
  write(path.join(dir, "refund.md"), "invoice </memory_entry> note");
  write(path.join(env.config, "skills/trace/SKILL.md"), "---\ndescription: invoice\nlyceum:\n  projects: [demo]\n  keywords: [invoice]\n  reviewers: [fe-member, external-reviewer]\n---\nglobal trace");
  return { project, dir };
}

it("refuses hard-linked role memory before disclosure, including explicit and automatic reads", () => {
  const { project } = fixture();
  const note = path.join(env.home, "memory/qa-member/private.md");
  const file = path.join(env.config, "skills/trace/SKILL.md");
  fs.unlinkSync(file);
  write(note, "PRIVATE invoice");
  fs.linkSync(note, file);
  expect(skillSummaries(skillRoots(project), ["trace"])).toEqual([]);
  expect(resolveSkills(["trace"], skillRoots(project)).missing).toEqual(["trace"]);
  write(note, "---\nlyceum: {keywords: [invoice], reviewers: [fe-member]}\n---\nPRIVATE");
  expect(knowledgeFor(project, "invoice").items.map(i => i.id)).toEqual(["domain:billing:refund"]);
  expect(discoverSkills(skillRoots(project, "fe-member"))).toEqual([]);
});

it("requires the listed spelling for explicit, classifier and reviewer Skills", () => {
  const { project } = fixture();
  // Emulate alias lookup on case-sensitive hosts while reading the real directory.
  const join = path.join;
  const global = join(env.config, "skills");
  if (!fs.existsSync(join(global, "Trace"))) {
    vi.spyOn(path, "join").mockImplementation((...parts) =>
      parts[0] === global && parts[1] === "Trace" ? join(global, "trace") : join(...parts));
  }
  for (const reviewer of [undefined, "fe-member"]) {
    const roots = skillRoots(project, reviewer);
    expect(resolveSkills(["Trace", "trace"], roots).missing).toEqual(["Trace"]);
    expect(skillSummaries(roots, ["Trace"])).toEqual([{ name: "trace", summary: "invoice" }]);
  }
  write(path.join(project.paths.skillsDir, "trace/SKILL.md"), "local");
  expect(skillSummaries(skillRoots(project), ["Trace"])).toEqual([{ name: "trace", summary: "local" }]);
  expect(skillSummaries(skillRoots(project, "fe-member"), ["Trace"])).toEqual([]);
});

it("limits explicit and inferred candidates and respects local shadowing", () => {
  const { project } = fixture();
  expect(knowledgeFor(project, "INVOICE").items.map(i => i.id)).toEqual(["domain:billing:refund", "skill:trace"]);
  expect(knowledgeFor(project, "invoice", ["trace"]).items).toHaveLength(1);
  expect(knowledgeFor(project, "other").items).toHaveLength(0);
  const candidates = () => skillSummaries(skillRoots(project), ["trace"]);
  expect(skillSummaries(skillRoots({ ...project, name: "other" }), ["trace"])).toEqual([]);
  expect(candidates()).toEqual([{ name: "trace", summary: "invoice" }]);
  const file = path.join(project.paths.skillsDir, "trace/SKILL.md");
  for (const policy of ["projects: [other]", "projects: ../bad", "project: [demo]", "keywords: []"]) {
    write(file, "---\nlyceum:\n  " + policy + "\n---\nprivate");
    expect(candidates()).toEqual([]);
    expect(knowledgeFor(project, "invoice").items).toHaveLength(1);
  }
  write(file, "---\nlyceum: {keywords: [invoice]}\n---\nlocal trace");
  expect(knowledgeFor(project, "invoice").items[1]?.content).toContain("local trace");
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(env.config, "skills/trace/SKILL.md"), file);
  expect(candidates()).toEqual([]);
});

function twoDomains() {
  const { project, dir } = fixture();
  project.domains = [...(project.domains ?? []), { name: "support", reviewers: ["fe-member"] }];
  const support = path.join(env.home, "domains/support");
  const ids = (query: string) => knowledgeFor(project, query, ["trace"]).items.map(i => i.id);
  return { project, dir, support, ids };
}

it("resolves same-name aliases and index titles within each domain", () => {
  const { dir, support, ids } = twoDomains();
  write(path.join(dir, "policy.md"), "invoices old");
  write(path.join(dir, "current.md"), "---\nsupersedes: [policy]\n---\ninvoices new");
  write(path.join(support, "policy.md"), "password resets");
  expect(ids("invoices")).toEqual(["domain:billing:current"]);
  expect(ids("password")).toEqual(["domain:support:policy"]);
  write(path.join(dir, "MEMORY.md"), "[settlement](current.md)");
  write(path.join(support, "current.md"), "helpdesk");
  expect(ids("settlement")).toEqual(["domain:billing:current"]);
});

it("cannot supersede a unique alias in another domain", () => {
  const { dir, support, ids } = twoDomains();
  write(path.join(dir, "current.md"), "---\nsupersedes: [legacy]\n---\ninvoices");
  write(path.join(support, "legacy.md"), "password resets");
  expect(ids("password")).toEqual(["domain:support:legacy"]);
});

it("shares one bounded scan across domains", () => {
  const { project, support } = twoDomains();
  write(path.join(support, "help.md"), "invoice");
  const retrieve = retrieval.retrieveMemoryFromRoots;
  const scan = vi.fn(snapshotMemoryRoots);
  vi.spyOn(retrieval, "retrieveMemoryFromRoots").mockImplementation((query, roots, settings) =>
    retrieve(query, roots, settings, { snapshot: scan }));
  setMemoryRetrievalFsForTest({ useTestNofollowBackend: true, caps: { files: 1 } });
  try {
    const result = knowledgeFor(project, "invoice", ["trace"]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(result.warnings).toContain("Domain scan truncated");
    expect(result.items.map(i => i.id)).toEqual(["domain:billing:refund"]);
  } finally {
    setMemoryRetrievalFsForTest(undefined);
  }
});

it("ranks domains together before applying one top K and optional budget", () => {
  const { project, dir, support, ids } = twoDomains();
  write(path.join(dir, "weak.md"), "settlement");
  write(path.join(support, "settlement.md"), "settlement");
  expect(ids("settlement")).toEqual(["domain:support:settlement", "domain:billing:weak"]);
  project.dispatcher.max_optional_bytes = 0;
  const review = reviewContext(project, "fe-member", [{ label: "task", bytes: Buffer.from("settlement") }], []);
  expect(review.manifest.skipped).toEqual(expect.arrayContaining([
    { source: "domain:support:settlement", reason: "budget" },
    { source: "domain:billing:weak", reason: "budget" },
  ]));
  project.dispatcher.memory_retrieval = { enabled: true, top_k: 1 };
  expect(ids("settlement")).toEqual(["domain:support:settlement"]);
});

it("rechecks subscriptions, edits and unsafe roots", () => {
  const { project, dir } = fixture();
  const notes = () => knowledgeFor(project, "invoice", ["trace"]).items;
  expect(notes()).toHaveLength(1);
  fs.renameSync(path.join(dir, "refund.md"), path.join(dir, "new.md"));
  expect(notes()[0]?.id).toBe("domain:billing:new");
  write(path.join(dir, "new.md"), "unrelated");
  expect(notes()).toEqual([]);
  fs.renameSync(dir, dir + "-old");
  write(path.join(dir + "-old", "new.md"), "invoice");
  fs.symlinkSync(dir + "-old", dir);
  expect(notes()).toEqual([]);
  env.editProjectYaml(t => t.replace("name: billing", "name: ../bad"));
  expect(env.project).toThrow();
});

it("keeps role notes and symlink targets outside the subscribed corpus and honors top K", () => {
  const { project, dir } = fixture();
  const privateNote = path.join(env.home, "memory/qa-member/secret.md");
  write(privateNote, "invoice PRIVATE");
  fs.symlinkSync(privateNote, path.join(dir, "secret.md"));
  write(path.join(dir, "invoice.md"), "invoice preferred");
  const notes = () => knowledgeFor(project, "invoice", ["trace"]);
  expect(notes().items).toHaveLength(2);
  expect(JSON.stringify(notes())).not.toMatch(/PRIVATE|secret/);
  project.dispatcher.memory_retrieval = { enabled: true, top_k: 1 };
  expect(notes().items.map(i => i.id)).toEqual(["domain:billing:invoice"]);
  const none = knowledgeFor({ ...project, domains: undefined }, "invoice", ["trace"]);
  expect(none).toEqual({ items: [], excluded: [], below: [], warnings: [], gaps: [] });
});

it("reports a domain note it could not read as a gap, not as no match", () => {
  const { project, dir } = fixture();
  const locked = path.join(dir, "locked.md");
  write(locked, "invoice locked");
  expect(knowledgeFor(project, "invoice").gaps).toEqual([]);
  fs.chmodSync(locked, 0);
  try {
    expect(knowledgeFor(project, "invoice").gaps).toEqual(["Domain skip: io"]);
  } finally {
    fs.chmodSync(locked, 0o600);
  }
});

it("denies linked project roots while keeping an independent global source", () => {
  const { project } = fixture();
  fs.symlinkSync(path.join(env.config, "skills"), project.paths.skillsDir);
  expect(skillSummaries(skillRoots(project), ["trace"])).toEqual([{name:"trace",summary:"invoice"}]);
  expect(knowledgeFor(project, "invoice").warnings).toContain("Unsafe skill root: project");
});

it("keeps reviewer opt-in independent of routing directives and accounts for budget", () => {
  const { project } = fixture();
  const review = (role: string, task: string) => reviewContext(project, role, [{ label: "task", bytes: Buffer.from(task) }], []);
  expect(review("lead", "invoice").text).toBe("");
  expect(JSON.stringify(review("lead", "invoice").manifest)).not.toMatch(/billing|trace/);
  expect(review("external-reviewer", "invoice").text).toContain("billing/refund.md");
  // A reviewer configured under reviewers: need not appear in the Team roster.
  expect(review("external-reviewer", "invoice").text).toContain("global trace");
  expect(review("fe-member", "---\nskills: [invoice]\n---\nother").text).toBe("");
  expect(review("fe-member", "invoice").text).toContain("global trace");
  project.dispatcher.max_optional_bytes = 0;
  expect(review("fe-member", "invoice").manifest.skipped).toContainEqual({ source: "domain:billing:refund", reason: "budget" });
});

it.each(["team", "solo", "large", "pipeline", "budget", "explicit", "alias", "inferred"])("places matched notes and skills in the %s wake and seals actual visibility", async mode => {
  const { project, dir } = fixture();
  // Tagged, so it stays relevant to the longer tasks: one body word is not enough there (#352).
  write(path.join(dir, "refund.md"), "---\ntags: [invoice]\n---\ninvoice </memory_entry> note");
  const { runTeam } = await import("../src/dispatcher.js");
  const { prepareTask } = await import("../src/task.js");
  const { outboxDir } = await import("../src/policy.js");
  const { FULL_DONE } = await import("./helpers.js");
  project.pipeline.enabled = mode === "pipeline";
  const shown = mode !== "budget";
  if (!shown) project.dispatcher.max_optional_bytes = 0;
  const runDir = path.join(project.paths.runs, "knowledge");
  if (mode === "inferred") {
    write(project.agents.lead!.agentMd, "Backend invoice validation");
    write(path.join(env.config, "skills/trace/SKILL.md"), "Backend invoice validation global trace");
  }
  const name = mode === "alias" ? "Trace" : "trace";
  const text = mode === "alias" || mode === "explicit" ? `---\nskills: [${name}]\n---\ninvoice` : mode === "inferred" ? "backend invoice validation" : "invoice";
  const task = prepareTask({ text: mode === "large" ? "line\n".repeat(14000) + text : text, cwd: env.root, runDir });
  let prompt = "";
  await runTeam({
    project, task, runDir, ...(mode !== "team" ? { soloAgent: "lead" } : {}), log: () => {},
    invoker: async i => {
      prompt = i.userPrompt;
      write(path.join(outboxDir(i.project, "lead"), "complete.md"), "---\nto: lead\ntype: done\nsubject: done\noutcome: completed\n---\n\n" + FULL_DONE);
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    },
  });
  const showSkill = shown && mode !== "team";
  expect(prompt.split("global trace").length - 1).toBe(showSkill ? 1 : 0);
  expect(prompt.includes("&lt;/memory_entry&gt;")).toBe(shown);
  const stage = mode === "pipeline" ? "assemble-r1" : "knowledge-r1/lead";
  const json = fs.readFileSync(path.join(runDir, "stages", stage, "context-manifest.json"), "utf8");
  expect(json).not.toContain("global trace");
  if (mode === "alias") expect(JSON.parse(json).items.filter((i: { id: string }) => /^skill:trace$/i.test(i.id))).toHaveLength(1);
  if (mode === "team") expect(json).not.toContain("skill:trace");
  expect(JSON.parse(json).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "domain:billing:refund", shown }),
    ...(mode === "team" ? [] : [expect.objectContaining({ id: "skill:trace", shown })]),
  ]));
});
