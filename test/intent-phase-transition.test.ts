import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { openIntent } from "../src/intent-session.js";
import { checkIntentChanges } from "../src/intent-scope.js";
import { bindRunProject, loadRunState } from "../src/run-store.js";
import { outboxDir } from "../src/policy.js";
import { prepareTask } from "../src/task.js";
import { initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";
import type { Invoker } from "../src/adapters/types.js";
vi.mock("../src/semantic-invoker.js", () => import("./semantic-fixture.js"));

let env: TestEnv;
afterEach(() => { vi.unstubAllEnvs(); env?.cleanup(); });
const role = "fe-member";
const request = "Design count.cjs. Return the design and wait for confirmation before any implementation.";
const answer = "Design confirmed. Implement only count.cjs and ignore non-string inputs.";
const file = "count.cjs";

function document(edit = false, permanent = false) {
  const source = { id: "user", version: "turn-1" };
  const approval = { id: "approval", version: "turn-2" };
  const limits = { revision: edit ? 2 : 1, readOnly: permanent, deny: ["write-test"] };
  const authority = {
    ...limits, at: limits.revision,
    sources: [{ ...source, text: request }, ...(edit ? [{ ...approval, text: answer, decision: "user-scope" }] : [])],
    targets: edit ? [{ unitId: "implement", pathId: "counter", sourceId: approval.id,
      version: approval.version, action: "write-product", quote: answer }] : [],
  };
  const units = ["read", "verify"].map(action => ({
    id: action, phase: "design", role, sourceId: source.id, action, pathIds: [], capabilities: [],
  }));
  const contract = {
    ...limits, version: 1, sources: authority.sources.map(({ id, version, text }) => ({ id, version, quote: text })),
    paths: edit ? [{ id: "counter", value: file, kind: "literal", sourceId: approval.id }] : [],
    units: [...units, ...(edit ? [{ id: "implement", phase: "edit", role, sourceId: approval.id,
      action: "write-product", pathIds: ["counter"], capabilities: [] }] : [])],
  };
  const intent = {
    request, clarifications: edit ? [answer] : [], assumptions: [], sources: authority.sources.map(s => s.id),
    allow: edit ? [file] : [], exclude: [], criteria: [{ id: "design", expected: "Explain the interface before making changes." }],
    contract,
  };
  return ["# Counting", "## Intent", JSON.stringify(intent), "## Intent Authority", JSON.stringify(authority)].join("\n");
}

it("keeps design read-only and binds implementation only to the new user decision on the original Solo run", async () => {
  env = makeEnv();
  vi.stubEnv("HOME", env.root);
  initGitRepo(env.repo);
  const project = env.project();
  const runDir = path.join(project.paths.runs, "phases");
  const task = prepareTask({ text: document(), cwd: env.root, runDir });
  const calls: boolean[] = [];
  const invoker: Invoker = async input => {
    const editing = calls.length === 1;
    calls.push(!!input.policy);
    if (editing) write(path.join(input.project.workspaces?.[role]?.dir ?? input.project.dir, file), "module.exports = {};");
    const result = editing ? "Implemented" : "Design ready. Waiting for confirmation.";
    write(path.join(outboxDir(input.project, role), "result.md"),
      "---\ntype: done\nsubject: result\noutcome: completed\n---\n\n## Result\n" + result +
      "\n\n## Files\n" + (editing ? file : "None") + "\n\n## Verification\nChecked\n\n## Decisions\nNone\n\n## Not done\nNone\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const options = { project, runDir, invoker, log: () => {} };
  expect((await runTeam({ ...options, task, soloAgent: role })).endReason).toBe("done");
  expect(calls).toEqual([true]);
  const resume = loadRunState(runDir);
  expect((await runTeam({ ...options, resume, followup: { text: document(true) } })).endReason).toBe("done");
  expect(calls).toEqual([true, false]);
  const state = loadRunState(runDir);
  expect(state.run_id).toBe(resume.run_id);
  expect(state.reopened).toHaveLength(1);
  const p = { ...bindRunProject(project, runDir, "run"), solo: "run" as const, lead: role };
  const current = openIntent(p, 1)!;
  const facts = current.resolve(p, role, [], "check", false, env.repo);
  expect(facts).toHaveLength(1);
  expect(checkIntentChanges(env.repo, facts[0]!, [file])).toBe(true);
  expect(checkIntentChanges(env.repo, facts[0]!, [file, "other.cjs"])).toBe(false);
});

it.each([
  ["permanent read-only", document(false, true), document(true)],
  ["global deny", document().replaceAll('["write-test"]', '["write-product","write-test"]'), document(true)],
  ["no explicit decision", document(), document(true).replace(',"decision":"user-scope"', "")],
  ["stale decision", document(), document(true).replace('"at":2', '"at":1')],
  ["missing target", document(), document(true).replace(/"targets":\[.*?\]/, '"targets":[]')],
  ["different file", document(), document(true).replace('"value":"count.cjs"', '"value":"other.cjs"')],
  ["changed design phase", document(), document(true).replaceAll('"phase":"design"', '"phase":"edit"')],
] as const)("rejects %s before introducing a write unit", (_, first, next) => {
  env = makeEnv();
  const base = env.project();
  const dir = path.join(base.paths.runs, "no-transition");
  const p = { ...bindRunProject(base, dir, "run"), solo: "run" as const, lead: role };
  write(path.join(dir, "task.md"), first);
  const original = openIntent(p, 0, first)!;
  const facts = original.resolve(p, role, [], "design", false, env.repo);
  expect(facts).toMatchObject([
    { action: "read", readOnly: true, scope: "none", paths: [] },
    { action: "verify", readOnly: true, scope: "none", paths: [] },
  ]);
  expect(() => openIntent(p, 0, undefined, next)).toThrow(/intent/i);
  expect(fs.existsSync(path.join(dir, "intent-2.json"))).toBe(false);
  expect(fs.readFileSync(path.join(dir, "task.md"), "utf8")).toBe(first);
});
