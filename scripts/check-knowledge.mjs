// Run after npm run build. Only reads the supplied config and local instructions.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resolveProject } from "../dist/src/config.js";
import { defaultSoloAgent, soloProject } from "../dist/src/solo.js";
import { assembleWake, PIPELINE_MEMORY_DEFAULTS } from "../dist/src/assemble-wake.js";
import { memoryRetrievalItems } from "../dist/src/memory-retrieval-context.js";
import { buildUserPromptWithSelection } from "../dist/src/prompt.js";
import { knowledgeFor } from "../dist/src/knowledge.js";
import { commonFile, writePolicy } from "../dist/src/policy.js";
import { reviewContext } from "../dist/src/review-context.js";

const home = path.resolve(process.argv[2]);
const rules = JSON.parse(fs.readFileSync(path.join(home, "domains/catalog.json"), "utf8"));
const projects = fs.readdirSync(path.join(home, "projects")).filter(n => fs.existsSync(path.join(home,"projects",n,"project.yaml")));
const counts = { projects: projects.length, roles: 0, defaultSolo: 0, pipeline: 0, soloMatches: 0, exclusions: 0, reviewerMatches: 0 };
for (const rule of rules) for (const name of rule.projects) assert(projects.includes(name), name);
function render(project, agent, text, items, assembly) {
  const persona = assembly?.persona;
  const result = buildUserPromptWithSelection(project, agent, [], 0, false, { text }, {
    maxOptionalBytes: project.dispatcher.max_optional_bytes,
    retrievedMemories: [...(assembly ? memoryRetrievalItems(assembly.retrieved) : []), ...items],
    skipMemoryIndex: !!assembly, skills: assembly?.skills,
    persona: persona && { name: persona.name, source: persona.agentMd, text: persona.text },
  });
  return result.parts.map(p => p.text).join("");
}
for (const name of projects) {
  const project = resolveProject(home, name);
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
    const prompt = render(solo, agent, query, match.items, assembly);
    assert(prompt.includes(common) && prompt.includes(item.content), name + " " + id);
    counts.soloMatches++;
    for (const reviewer of rule.reviewers ?? []) {
      if (!Object.hasOwn(project.agents, reviewer) && reviewer !== project.pipeline.reviewer) continue;
      const result = reviewContext(project, reviewer, [{ label: "task", bytes: Buffer.from(query) }], []);
      assert(result.manifest.included.some(i => i.source === id), [name, reviewer, id].join(" "));
      counts.reviewerMatches++;
    }
  }
}
console.log(counts);
