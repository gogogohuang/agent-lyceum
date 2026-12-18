// Run after npm run build. Only reads the supplied config and local instructions.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { validateProject } from "../dist/src/validate.js";
import { roleSkills, skillSummaries } from "../dist/src/assemble.js";
import { resolveSkills } from "../dist/src/skills.js";
import { loadProjectRaw, resolveProject } from "../dist/src/config.js";
import { defaultSoloAgent, soloProject } from "../dist/src/solo.js";
import { assembleWake, implementationRoleFilter, skillRoots, PIPELINE_MEMORY_DEFAULTS } from "../dist/src/assemble-wake.js";
import { memoryRetrievalItems } from "../dist/src/memory-retrieval-context.js";
import { readPersona, buildUserPromptWithSelection } from "../dist/src/prompt.js";
import { knowledgeFor } from "../dist/src/knowledge.js";
import { commonFile, writePolicy } from "../dist/src/policy.js";
import { reviewContext } from "../dist/src/review-context.js";

const home = path.resolve(process.argv[2]);
const rules = JSON.parse(fs.readFileSync(path.join(home, "domains/catalog.json"), "utf8"));
const projects = fs.readdirSync(path.join(home, "projects")).filter(n => fs.existsSync(path.join(home,"projects",n,"project.yaml")));
const counts = { projects: projects.length, roles: 0, defaultSolo: 0, pipeline: 0, soloMatches: 0, exclusions: 0, reviewerMatches: 0, skillCandidates: 0, excludedSkills: 0, teamSamples: 0, nativeSoloSkills: 0 };
for (const rule of rules) for (const name of rule.projects) assert(projects.includes(name), name);
function render(project, agent, text, items, assembly, skills = assembly?.skills) {
  const persona = assembly?.persona;
  const result = buildUserPromptWithSelection(project, agent, [], 0, false, { text }, {
    maxOptionalBytes: project.dispatcher.max_optional_bytes,
    retrievedMemories: [...(assembly ? memoryRetrievalItems(assembly.retrieved) : []), ...items],
    skipMemoryIndex: !!assembly, skills,
    persona: persona && { name: persona.name, source: persona.agentMd, text: persona.text },
  });
  return result.parts.map(p => p.text).join("");
}
for (const name of projects) {
  const project = resolveProject(home, name);
  const reviewers = loadProjectRaw(home, name).reviewers ?? {};
  const validation = validateProject(project);
  assert.deepEqual(validation.issues.filter(i => i.level === "error"), [], name);
  const roots = skillRoots(project);
  const candidates = skillSummaries(roots).map(s => s.name);
  const eligible = implementationRoleFilter(project);
  const member = Object.values(project.agents).find(a => a.name !== project.lead && eligible(a.name));
  function inferred(a, query) {
    const names = roleSkills({ name: a.name, dir: path.dirname(a.agentMd), text: readPersona(a) }, query, roots, false);
    return resolveSkills(names, roots).found;
  }
  const common = fs.readFileSync(commonFile(project), "utf8").trim();
  assert(common && Buffer.byteLength(common) <= 8192, name);
  for (const agent of Object.values(project.agents)) {
    assert(writePolicy(project, agent).deny.includes(path.join(home, "domains")));
    assert(render(project, agent, "probe", []).includes(common), name);
    counts.roles++;
  }
  const role = defaultSoloAgent(project);
  if (role) counts.defaultSolo++;
  const solo = soloProject(project, role ?? project.lead);
  const agent = solo.agents[solo.lead];
  if (solo.pipeline.enabled) counts.pipeline++;
  for (const rule of rules) {
    const id = rule.kind === "skill" ? "skill:" + rule.name : "domain:" + rule.namespace + ":" + rule.name;
    const query = rule.keywords[0];
    const allowed = rule.projects.includes(name);
    if (rule.kind === "skill") {
      assert.equal(candidates.includes(rule.name), allowed, name + " classifier " + id);
      if (allowed) counts.skillCandidates++;
      else counts.excludedSkills++;
    }
    const match = knowledgeFor(solo, query);
    assert.deepEqual(match.warnings, [], name + " " + id);
    const item = match.items.find(i => i.id === id);
    if (!rule.projects.includes(name)) {
      assert(!item, name + " " + id);
      counts.exclusions++;
      continue;
    }
    assert(item, name + " " + id);
    const assembly = solo.pipeline.enabled ? assembleWake({ project: solo, agent, runDir: home, repoDir: solo.dir,
      taskText: query, query, round: 1, settings: PIPELINE_MEMORY_DEFAULTS }) : undefined;
    const skills = assembly?.skills ?? inferred(agent, query);
    const extra = knowledgeFor(solo, query, skills.map(s => s.name));
    const prompt = render(solo, agent, query, extra.items, assembly, skills);
    assert(prompt.includes(common), name);
    if (rule.kind === "skill") {
      const tag = '<skill name="' + rule.name + '"';
      if (skills.some(s => s.name === rule.name)) counts.nativeSoloSkills++;
      assert.equal(prompt.split(tag).length - 1, 1, name + " Solo " + id);
      if (member) {
        const teamSkills = inferred(member, query);
        const notes = knowledgeFor(project, query, teamSkills.map(s => s.name));
        const team = render(project, member, query, notes.items, undefined, teamSkills);
        assert.equal(team.split(tag).length - 1, 1, name + " Team " + id);
        counts.teamSamples++;
      }
    } else assert(prompt.includes(item.content), name + " " + id);
    counts.soloMatches++;
    for (const reviewer of rule.reviewers ?? []) {
      if (!Object.hasOwn(project.agents, reviewer) && !Object.hasOwn(reviewers, reviewer) && reviewer !== project.pipeline.reviewer) continue;
      const result = reviewContext(project, reviewer, [{ label: "task", bytes: Buffer.from(query) }], []);
      // A reviewer persona may have already supplied the same skill before catalog matching.
      const sources = rule.kind === "skill" ? [id, "project:" + id, "global:" + id] : [id];
      assert(result.manifest.included.some(i => sources.includes(i.source)), [name, reviewer, id].join(" "));
      counts.reviewerMatches++;
    }
  }
}
console.log(counts);
