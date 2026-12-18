// Run after npm run build. Only writes to a private fixture, never invokes a model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveProject } from "../dist/src/config.js";
import { runTeam } from "../dist/src/dispatcher.js";
import { outboxDir } from "../dist/src/policy.js";
import { addProject, initHome } from "../dist/src/scaffold.js";
import { prepareTask } from "../dist/src/task.js";

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "knowledge-"));
const home = path.join(root, "home");
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

let round = 0;
async function wake(name, mode, explicit = false) {
  const project = resolveProject(home, name);
  project.dispatcher.max_rounds = 3;
  const runDir = path.join(project.paths.runs, "probe-" + ++round);
  const text = (explicit ? "---\nskills: [audit]\n---\n" : "") + "Inspect invoices";
  const task = prepareTask({ text, cwd: root, runDir });
  const signal = new AbortController();
  let prompt;
  await runTeam({
    project, runDir, task, signal: signal.signal, log: () => {},
    ...(mode === "team" ? {} : { soloAgent: "fe-member" }),
    invoker: async input => {
      if (input.agent.name === "lead") {
        write(path.join(outboxDir(input.project, "lead"), "probe.md"),
          "---\nto: fe-member\ntype: task\nsubject: Inspect invoices\n---\n## Goal\nInspect invoices\n## Acceptance criteria\n- `npm test`\n## Scope\nfixture\n## Upstream\nNone\n");
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      }
      prompt = input.userPrompt;
      signal.abort();
      return { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true };
    },
  });
  assert.ok(prompt, name + "/" + mode);
  const stage = mode === "pipeline" ? "assemble-r1" : "knowledge-r" + (mode === "team" ? 2 : 1) + "/fe-member";
  const file = path.join(runDir, "stages", stage, "context-manifest.json");
  const items = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).items : [];
  return { prompt, ids: items.map(i => i.id) };
}

try {
  initHome(home);
  const team = path.join(home, "team.yaml");
  write(team, "runtime_access: i-trust-this-host-and-providers-without-read-isolation\n" + fs.readFileSync(team, "utf8"));
  for (const name of ["one", "two", "three"]) {
    const { config } = addProject(home, name, root);
    if (name !== "three") fs.appendFileSync(config, "\ndomains: [{name: accounts}]\n");
    if (name === "two") fs.appendFileSync(config, "solo: {pipeline: {enabled: true}}\n");
  }
  const skill = path.join(home, "skills/audit/SKILL.md");
  const note = path.join(home, "domains/accounts/terms.md");
  const renamed = path.join(home, "domains/accounts/window.md");
  assert.deepEqual((await wake("one", "solo")).ids, []);
  write(skill, "---\ndescription: Audit\nlyceum: {keywords: [invoices], projects: [one, two]}\n---\nSKILL_V1");
  write(note, "invoices NOTE_V1");
  for (const [name, mode] of [["one", "solo"], ["two", "pipeline"], ["one", "team"]]) {
    for (const explicit of [false, true]) {
      const { prompt, ids } = await wake(name, mode, explicit);
      assert.equal(prompt.split("SKILL_V1").length, 2);
      assert.ok(prompt.includes("NOTE_V1") && ids.includes("domain:accounts:terms"));
      assert.equal(ids.filter(id => id === "skill:audit").length, 1);
    }
  }
  const denied = await wake("three", "solo", true);
  assert.doesNotMatch(denied.prompt, /NOTE_V1|SKILL_V1/);
  assert.deepEqual(denied.ids, []);
  fs.renameSync(note, renamed);
  write(renamed, "invoices NOTE_V2");
  write(skill, fs.readFileSync(skill, "utf8").replace("V1", "V2"));
  fs.renameSync(path.dirname(skill), path.join(home, "skills/reconcile"));
  const edited = await wake("one", "solo");
  assert.ok(edited.prompt.includes("NOTE_V2") && edited.prompt.includes("SKILL_V2"));
  assert.doesNotMatch(edited.prompt, /NOTE_V1|SKILL_V1/);
  assert.deepEqual(edited.ids.sort(), ["domain:accounts:window", "skill:reconcile"]);
  fs.unlinkSync(renamed);
  fs.rmSync(path.join(home, "skills/reconcile"), { recursive: true });
  const removed = await wake("one", "solo");
  assert.doesNotMatch(removed.prompt, /NOTE_V2|SKILL_V2/);
  assert.deepEqual(removed.ids, []);
  console.log(round + " fixed-build prompt and manifest probes passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
