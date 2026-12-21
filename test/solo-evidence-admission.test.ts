import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { loadRunState, newRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { makeEnv, write } from "./helpers.js";

const policy = "{version: 1, kind: implementation, scope: [src], checks: [build], fixtures: [], risks: []}";
const taskText = (value = policy) => `---\nworkflow: feature\nverify_done: ${value}\n---\nBuild`;

const aliasTask = "---\nworkflow: feature\nkey: &k verify_done\n*k : null\n---\nBuild";

it("admits a validated public investigation without rewriting task bytes", () => {
  const env = makeEnv();
  try {
    const runDir = path.join(env.root, "public");
    const text = "---\nworkflow: investigate\nverify_done: {version: 1, kind: investigation, scope: [src], checks: [], fixtures: [], risks: []}\n---\n## Acceptance criteria\n- AC-01 Confirm | {\"path\":\"src/a\",\"start\":1,\"end\":1,\"expected\":\"abc\"}";
    const input = { cwd: env.root, runDir, evidenceChecks: [] };
    expect(() => prepareTask({ ...input, text: text.split("##")[0] })).toThrow();
    expect(fs.existsSync(runDir)).toBe(false);
    const task = prepareTask({ ...input, text });
    expect(fs.readFileSync(task.copyPath, "utf8")).toBe(text);
  } finally {
    env.cleanup();
  }
});

it.each([
  ["alias", aliasTask],
  ["escaped alias", aliasTask.replace("verify_done", '"verify\\u005fdone"')],
  ["duplicate", aliasTask.replace("*k :", "verify_done: null\n*k :")],
  ["malformed", aliasTask.replace("null", "[")],
  ["bounded", aliasTask.replace("null", `[${Array(101).fill("*k").join(",")}]`)],
])("rejects %s before mkdir", (_name, text) => {
  const env = makeEnv();
  try {
    const runDir = path.join(env.root, "new");
    expect(() => prepareTask({ text, cwd: env.root, runDir })).toThrow(/verify_done/);
    expect(fs.existsSync(runDir)).toBe(false);
  } finally {
    env.cleanup();
  }
});

it("allows legacy merge with a title mentioning verify_done", async () => {
  const { parseEvidencePolicy } = await import("../src/solo-evidence-admission.js");
  expect(parseEvidencePolicy("---\n<<: {owner: me}\ntitle: document verify_done\n---\nBuild", [])).toBeUndefined();
});

it("rejects file and inline opt-ins before creating the directory", () => {
  const env = makeEnv();
  try {
    const runDir = path.join(env.root, "new");
    const file = path.join(env.root, "input.md");
    write(file, taskText());
    for (const input of [{ file }, { text: taskText("null") }, { text: taskText("null\nverify_done: null") },
      { text: "---\n<<: {verify_done: null}\n---\nBuild" },
      { text: '---\n"verify_done": null\n---\nBuild' }]) {
      expect(() => prepareTask({ ...input, cwd: env.root, runDir })).toThrow(/verify_done/);
      expect(fs.existsSync(runDir)).toBe(false);
    }
  } finally {
    env.cleanup();
  }
});

it("guards direct creation, resume and followup before writes", async () => {
  const env = makeEnv();
  try {
    const project = env.project();
    const runDir = path.join(project.paths.runs, "new");
    const task = prepareTask({ text: "old", cwd: env.root, runDir: path.join(env.root, "caller") });
    const resume = newRunState({ run_id: "new", end_reason: "done" });
    for (const input of [
      { task: { ...task, content: taskText() } },
      { task: { ...task, content: aliasTask } },
      { resume, followup: { text: taskText() } },
      { resume: { ...resume, verify_done: null } },
    ]) {
      await expect(runTeam({ project, runDir, ...input, invoker: async () => { throw new Error("unexpected"); } })).rejects.toThrow(/verify_done/);
      expect(fs.existsSync(runDir)).toBe(false);
      expect(fs.readFileSync(task.copyPath, "utf8")).toBe("old\n");
    }
  } finally {
    env.cleanup();
  }
});

it("keeps legacy versions readable only without the reserved marker", () => {
  const env = makeEnv();
  try {
    const file = path.join(env.root, "state.json");
    for (const schema_version of [1, 2, 3, 4, 5, 6]) {
      const state = { run_id: "old", schema_version, workflow: schema_version >= 5 ? { name: "feature", accepted: [] } : undefined };
      write(file, JSON.stringify(state));
      if (schema_version === 6) expect(() => loadRunState(env.root)).toThrow(/newer/);
      else expect(loadRunState(env.root).schema_version).toBe(schema_version);
      write(file, JSON.stringify({ ...state, verify_done: null }));
      expect(() => loadRunState(env.root)).toThrow(/verify_done|newer/);
    }
  } finally {
    env.cleanup();
  }
});

it("parses only compatible, unambiguous policies with configured checks", async () => {
  const { parseEvidencePolicy } = await import("../src/solo-evidence-admission.js");
  const parse = (text: string) => parseEvidencePolicy(text, ["build"]);
  expect(parse("ordinary")).toBeUndefined();
  expect(parse(taskText())?.checks).toEqual(["build"]);
  for (const text of [
    taskText("null"), taskText("null\nverify_done: null"), taskText().replace("workflow: feature\n", ""),
    taskText().replace("feature", "investigate"), taskText().replace("[build]", "[unknown]"),
    taskText().replace("[build]", "[build, build]"),
  ]) expect(() => parse(text)).toThrow();
});
