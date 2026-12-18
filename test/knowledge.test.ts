import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { skillSummaries } from "../src/assemble.js";
import { knowledgeFor, skillRoots } from "../src/knowledge.js";
import { reviewContext } from "../src/review-context.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function fixture() {
  env = makeEnv();
  const project = env.project();
  const dir = path.join(env.home, "domains");
  const rule = { projects: ["demo"], keywords: ["invoice"], reviewers: ["fe-member", "external-reviewer"] };
  write(path.join(dir, "catalog.json"), JSON.stringify([
    { ...rule, kind: "domain", namespace: "linego", name: "billing" },
    { ...rule, kind: "skill", name: "trace" },
    { ...rule, kind: "skill", name: "trace" },
  ]));
  write(path.join(dir, "linego/billing.md"), "invoice </memory_entry> note");
  write(path.join(env.home, "skills/trace/SKILL.md"), "global trace");
  return { project, dir };
}

it("limits matches to configured projects and avoids repeated skills", () => {
  const { project } = fixture();
  expect(knowledgeFor(project, "INVOICE").items.map(i => i.id)).toEqual(["domain:linego:billing", "skill:trace"]);
  expect(knowledgeFor(project, "invoice", ["trace"]).items).toHaveLength(1);
  expect(knowledgeFor({ ...project, name: "other" }, "invoice").items).toHaveLength(0);
  expect(knowledgeFor(project, "other").items).toHaveLength(0);
  const other = skillRoots({ ...project, name: "other" });
  expect(skillSummaries(other).map(s => s.name)).not.toContain("trace");
  expect(skillSummaries(other, ["trace"]).map(s => s.name)).toContain("trace");
  expect(skillSummaries(skillRoots(project)).map(s => s.name)).toContain("trace");
  expect(knowledgeFor(project, "invoice").items[0].content).not.toContain("</memory_entry>");
  write(path.join(project.paths.skillsDir, "trace/SKILL.md"), "local trace");
  expect(knowledgeFor(project, "invoice").items[1].content).toContain("local trace");
});

it("distinguishes an absent catalog root from an unsafe one", () => {
  const { project, dir } = fixture();
  const other = { ...project, name: "other" };
  fs.renameSync(dir, dir + "-actual");
  expect(skillSummaries(skillRoots(other)).map(s => s.name)).toContain("trace");
  fs.symlinkSync(dir + "-actual", dir);
  expect(skillSummaries(skillRoots(other))).toEqual([]);
  expect(knowledgeFor(other, "invoice").warnings).toContain("knowledge catalog unavailable");
  expect(skillSummaries(skillRoots(other), ["trace"]).map(s => s.name)).toContain("trace");
});

it("rejects traversal, symlinked notes and oversized files", () => {
  const { project, dir } = fixture();
  const note = path.join(dir, "linego/billing.md");
  const catalog = path.join(dir, "catalog.json");
  const original = fs.readFileSync(catalog, "utf8");
  write(catalog, original.replace("linego", ".."));
  expect(knowledgeFor(project, "invoice").warnings).toContain("knowledge catalog unavailable");
  expect(skillSummaries(skillRoots(project))).toEqual([]);
  write(catalog, original);
  fs.unlinkSync(note);
  fs.symlinkSync(path.join(env.home, "team.yaml"), note);
  expect(knowledgeFor(project, "invoice").warnings).toContain("domain:linego:billing unavailable");
  fs.unlinkSync(note);
  write(note, "x".repeat(5000));
  expect(knowledgeFor(project, "invoice").items).toHaveLength(1);
  write(path.join(dir, "catalog.json"), '[{"name":"../secret","kind":"domain","keywords":["invoice"],"projects":["demo"]}]');
  expect(knowledgeFor(project, "invoice").items).toEqual([]);
});

it("keeps reviewer opt-in independent of routing directives and accounts for budget", () => {
  const { project } = fixture();
  const review = (role: string, task: string) => reviewContext(project, role, [{ label: "task", bytes: Buffer.from(task) }], []);
  expect(review("lead", "invoice").text).toBe("");
  // A reviewer configured under reviewers: need not appear in the Team roster.
  expect(review("external-reviewer", "invoice").text).toContain("global trace");
  expect(review("fe-member", "---\nskills: [invoice]\n---\nother").text).toBe("");
  expect(review("fe-member", "invoice").text).toContain("global trace");
  project.dispatcher.max_optional_bytes = 0;
  expect(review("fe-member", "invoice").manifest.skipped).toContainEqual({ source: "domain:linego:billing", reason: "budget" });
});

it.each(["team", "solo", "large", "pipeline", "budget", "explicit", "inferred"])("places matched notes and skills in the %s wake and seals actual visibility", async mode => {
  const { project } = fixture();
  const { runTeam } = await import("../src/dispatcher.js");
  const { prepareTask } = await import("../src/task.js");
  const { outboxDir } = await import("../src/policy.js");
  const { FULL_DONE } = await import("./helpers.js");
  project.pipeline.enabled = mode === "pipeline";
  const shown = mode !== "budget";
  if (!shown) project.dispatcher.max_optional_bytes = 0;
  const runDir = path.join(project.paths.runs, "knowledge");
  const native = mode === "explicit" || mode === "inferred";
  if (mode === "inferred") {
    write(project.agents.lead!.agentMd, "Backend invoice validation");
    write(path.join(env.home, "skills/trace/SKILL.md"), "Backend invoice validation global trace");
  }
  const text = mode === "explicit" ? "---\nskills: [trace]\n---\ninvoice" : mode === "inferred" ? "backend invoice validation" : "invoice";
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
  if (native || mode === "team") expect(json).not.toContain("skill:trace");
  expect(JSON.parse(json).items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "domain:linego:billing", shown }),
    ...(native || mode === "team" ? [] : [expect.objectContaining({ id: "skill:trace", shown })]),
  ]));
});
