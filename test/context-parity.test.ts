import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { contextCandidates, type Grant } from "../packages/lyceum-ctx-tool/src/core.js";
import { type ContextConfig, search } from "../packages/lyceum-ctx-tool/src/index.js";
import { runTeam } from "../src/dispatcher.js";
import {
  memoryRetrievalRoots,
  type MemoryRetrievalResult,
  type MemoryRetrievalSettings,
  type MemoryRoot,
  retrieveMemoryDefault,
  setRetrieveMemoryForTest,
} from "../src/memory-retrieval.js";
import { outboxDir } from "../src/policy.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeMemoryEnv, type TestEnv, write } from "./helpers.js";

const cli = fileURLToPath(new URL("../packages/lyceum-ctx-tool/src/cli.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
const taskText = "quartzsync\nretry";
const query = "quartzsync\nquartzsync\nretry";
const defaults = { topK: 5, weights: { title: 3, tag: 3, path: 3, content: 1 } };
const deniedMarker = "DENIED_SENTINEL";
const staleMarker = "STALE_SENTINEL";
let env: TestEnv | undefined;

// The pinned Darwin reader rejects symlinked ancestors, including /var -> /private/var.
function canonicalEnv(): TestEnv {
  vi.stubEnv("TMPDIR", fs.realpathSync(os.tmpdir()));
  try {
    return makeMemoryEnv();
  } finally {
    vi.unstubAllEnvs();
  }
}

afterEach(() => {
  setRetrieveMemoryForTest(undefined);
  env?.cleanup();
  env = undefined;
});

function note(dir: string, file: string, content: string, seconds: number) {
  const location = path.join(dir, file);
  write(location, content);
  fs.utimesSync(location, seconds, seconds);
}

function grant({ scope, dir }: MemoryRoot): Grant {
  return { id: `${scope}-notes`, root: `${scope}-root`, scope, dir };
}

function configFor(grants: readonly Grant[]): ContextConfig {
  return {
    version: 1,
    roots: Object.fromEntries(grants.map((g) => [g.root, g.dir])),
    sources: grants.map(({ id, root, scope }) => ({ id, root, scope, kind: "memory" })),
  };
}

function cliSearch(cwd: string, grants: readonly Grant[], scopes: readonly MemoryRoot["scope"][]) {
  const args = grants.flatMap(({ id, root, dir, scope }) => ["--root", `${root}=${dir}`, "--memory", `${id}=${root}:${scope}`]);
  const output = spawnSync(process.execPath, ["--import", tsx, cli, "search", query, ...args, ...scopes.flatMap((scope) => ["--scope", scope])], {
    cwd, encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024,
  });
  expect(output.error).toBeUndefined();
  expect(output.signal).toBeNull();
  expect(output.status, output.stderr).toBe(0);
  return { result: JSON.parse(output.stdout) as ReturnType<typeof search>, stdout: output.stdout, stderr: output.stderr };
}

function normalizeSearch(result: ReturnType<typeof search>) {
  return result.matches.map(({ source: { id, root, scope }, file, score, reasons }) => ({ id, root, scope, file, score, reasons }));
}

function expectNoLeak(text: string, ...secrets: string[]) {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

const expectedDiagnostics = [{ code: "invalid_frontmatter", severity: "warning", message: "Memory search skipped 1 (invalid_frontmatter)" }];

it("compares actual CLI, SDK, core candidates and nonpipeline wake before prompt wrapping", async () => {
  env = canonicalEnv();
  initGitRepo(env.repo);
  env.editProjectYaml((text) => text.replace("wake_timeout_sec: 600", "wake_timeout_sec: 600\n  memory_retrieval:\n    enabled: true"));
  const project = env.project();
  const globalDir = project.agents.lead!.memory.global!;
  const projectDir = project.agents.lead!.memory.project!;
  const outside = path.join(env.root, "unadmitted");
  note(projectDir, "a.md", "---\nsupersedes: [old]\n---\nquartzsync retry PROJECT_MARKER\n", 1_700_000_002);
  note(globalDir, "b.md", "quartzsync retry GLOBAL_MARKER\n", 1_700_000_001);
  note(projectDir, "old.md", `quartzsync retry ${staleMarker}\n`, 1_700_000_003);
  note(projectDir, "broken.md", "---\ntitle: [\n---\nquartzsync retry\n", 1_700_000_004);
  note(outside, "secret.md", `quartzsync retry ${deniedMarker}\n`, 1_700_000_005);

  const calls: { query: string; roots: MemoryRoot[]; settings: MemoryRetrievalSettings; result: MemoryRetrievalResult; injected: boolean; scopes: readonly MemoryRoot["scope"][] | undefined }[] = [];
  setRetrieveMemoryForTest((q, agent, settings, deps, extra, scopes) => {
    const roots = memoryRetrievalRoots(agent, extra).filter((root) => !scopes?.length || scopes.includes(root.scope));
    const result = retrieveMemoryDefault(q, agent, settings, deps, extra, scopes);
    calls.push({ query: q, roots, settings, result, injected: deps !== undefined, scopes });
    return result;
  });
  const prompts: string[] = [];
  const runDir = path.join(project.paths.runs, "context-parity");
  try {
    const summary = await runTeam({
      project,
      task: prepareTask({ text: taskText, cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        prompts.push(i.userPrompt);
        write(path.join(outboxDir(i.project, "lead"), "done.md"), `---\nto: lead\ntype: done\nsubject: "Parity complete"\noutcome: completed\n---\n\n${FULL_DONE}\n`);
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      },
    });
    expect(summary.outcome).toBe("completed");
  } finally {
    setRetrieveMemoryForTest(undefined);
  }
  expect(calls).toHaveLength(1);
  expect(prompts).toHaveLength(1);
  const wake = calls[0]!;
  expect(wake.query).toBe(query);
  // The wake looks 10 further down the ranking, only to record what was not selected (#290). It still delivers `defaults.topK`.
  expect(wake.settings).toEqual({ ...defaults, topK: defaults.topK + 10 });
  expect(wake.injected).toBe(false);
  expect(wake.scopes).toBeUndefined();
  expect(wake.roots).toEqual([
    { scope: "global", dir: globalDir },
    { scope: "project", dir: projectDir },
    { scope: "task", dir: path.join(project.paths.taskMemory, "context-parity", "lead") },
  ]);
  for (const root of wake.roots) expect(root.dir).toBe(fs.realpathSync(root.dir));
  const grants = wake.roots.map(grant);
  const scopes = wake.roots.map(({ scope }) => scope);
  const expected = [
    { id: "project-notes", root: "project-root", scope: "project", file: "a.md", score: 2, reasons: ["content:quartzsync", "content:retry"] },
    { id: "global-notes", root: "global-root", scope: "global", file: "b.md", score: 2, reasons: ["content:quartzsync", "content:retry"] },
  ];
  const fromWake = wake.result.entries.map(({ scope, path: absolute, rel: file, score, reasons }) => {
    const source = grants.find((g) => g.scope === scope && path.join(g.dir, file) === absolute);
    return { id: source?.id, root: source?.root, scope, file, score, reasons };
  });
  expect(wake.result.skips).toEqual({ invalid_frontmatter: 1 });
  expect(wake.result.scanTruncated).toBe(false);
  expect(wake.result.candidates).toBe(2);
  expect(fromWake).toEqual(expected);
  expectNoLeak(JSON.stringify(wake.result.entries), deniedMarker, staleMarker);
  const actual = cliSearch(env.root, grants, scopes);
  const sdk = search({ cwd: env.root, config: configFor(grants), scopes, query: wake.query });
  const batch = contextCandidates({ sources: grants, scopes, query: wake.query, settings: wake.settings, delivery: "excerpt" });
  for (const result of [actual.result, sdk]) {
    expect(normalizeSearch(result)).toEqual(expected);
    expect(result.diagnostics).toEqual(expectedDiagnostics);
    expect(result.candidates).toBe(2);
  }
  expect(actual.stderr).toBe("[warning] invalid_frontmatter — Memory search skipped 1 (invalid_frontmatter)\n");
  expect(batch.items.map(({ origin, score, reasons }) => ({ ...origin, score, reasons }))).toEqual(expected);
  expect(batch.skips).toEqual({ invalid_frontmatter: 1 });
  expect(batch.scanTruncated).toBe(false);
  expect(batch.candidates).toBe(2);
  const excerpts = wake.result.entries.map(({ excerpt }) => excerpt);
  expect(actual.result.matches.map(({ excerpt }) => excerpt)).toEqual(excerpts);
  expect(sdk.matches.map(({ excerpt }) => excerpt)).toEqual(excerpts);
  expect(batch.items.map(({ content }) => content)).toEqual(excerpts);
  const prompt = prompts[0]!;
  expect(prompt).toContain('scope="project" file="a.md"');
  expect(prompt).toContain('scope="global" file="b.md"');
  expect(prompt).toContain("PROJECT_MARKER");
  expect(prompt).toContain("GLOBAL_MARKER");
  expect(prompt.indexOf("PROJECT_MARKER")).toBeLessThan(prompt.indexOf("GLOBAL_MARKER"));
  expectNoLeak(prompt, deniedMarker, staleMarker);
  for (const text of [actual.stdout, actual.stderr, JSON.stringify(sdk), JSON.stringify(batch)]) {
    expectNoLeak(text, env.root, deniedMarker, staleMarker);
  }

  // Scope filtering is explicit only on the SDK/CLI side; the wake admits all its roots.
  const narrowed = search({ cwd: env.root, config: configFor(grants), scopes: ["global"], query });
  const narrowedBatch = contextCandidates({ sources: grants, scopes: ["global"], query, delivery: "excerpt" });
  const narrowedCli = cliSearch(env.root, grants, ["global"]);
  expect(normalizeSearch(narrowed)).toEqual([expected[1]]);
  expect(normalizeSearch(narrowedCli.result)).toEqual([expected[1]]);
  expect(narrowedCli.stderr).toBe("");
  expect(narrowed.diagnostics).toEqual([]);
  expect(narrowedBatch.items.map(({ origin, score, reasons }) => ({ ...origin, score, reasons }))).toEqual([expected[1]]);
  expect(narrowedBatch.excluded).toEqual([{ id: "project-notes", reason: "scope" }, { id: "task-notes", reason: "scope" }]);
  expect(narrowedBatch.skips).toEqual({});
  expect(narrowedBatch.scanTruncated).toBe(false);
  for (const text of [narrowedCli.stdout, narrowedCli.stderr, JSON.stringify(narrowed), JSON.stringify(narrowedBatch)]) {
    expectNoLeak(text, env.root, deniedMarker, staleMarker, "PROJECT_MARKER");
  }
}, 60_000);

it("reports symlink and unavailable-root skips without leaking denied data or physical paths", () => {
  env = canonicalEnv();
  const admitted = path.join(env.root, "admitted");
  const outside = path.join(env.root, "outside");
  const missing = path.join(env.root, "missing");
  note(admitted, "good.md", "quartzsync retry SAFE_MARKER\n", 1_700_000_001);
  note(outside, "secret.md", `quartzsync retry ${deniedMarker}\n`, 1_700_000_002);
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(admitted, "linked.md"));
  const allowed = grant({ scope: "project", dir: admitted });
  const unavailable = grant({ scope: "global", dir: missing });
  const grants = [allowed, unavailable];
  const scopes = ["project", "global"] as const;
  const sdk = search({ cwd: env.root, config: configFor(grants), scopes, query });
  const actual = cliSearch(env.root, grants, scopes);
  const expected = [{ id: "project-notes", root: "project-root", scope: "project", file: "good.md", score: 2, reasons: ["content:quartzsync", "content:retry"] }];
  const diagnostics = [
    { code: "missing", source: "global-notes", severity: "warning", message: "global-notes: missing" },
    { code: "unsafe_path", severity: "warning", message: "Memory search skipped 1 (unsafe_path)" },
  ];
  for (const result of [sdk, actual.result]) {
    expect(normalizeSearch(result)).toEqual(expected);
    expect(result.diagnostics).toEqual(diagnostics);
    expect(result.candidates).toBe(1);
    expect(result.matches[0]?.excerpt).toContain("SAFE_MARKER");
  }
  expect(actual.stderr).toBe("[warning] missing — global-notes: missing\n[warning] unsafe_path — Memory search skipped 1 (unsafe_path)\n");
  const batch = contextCandidates({ sources: [allowed], query, delivery: "excerpt" });
  expect(batch.items.map(({ origin, score, reasons }) => ({ ...origin, score, reasons }))).toEqual(expected);
  expect(batch.skips).toEqual({ unsafe_path: 1 });
  expect(batch.scanTruncated).toBe(false);
  // Legacy search reports an unavailable source and continues; S0 rejects an unavailable grant.
  expect(() => contextCandidates({ sources: grants, query, delivery: "excerpt" })).toThrow(/^root_unavailable\[1\]$/);
  for (const text of [actual.stdout, actual.stderr, JSON.stringify(sdk), JSON.stringify(batch)]) {
    expectNoLeak(text, env.root, deniedMarker);
  }
}, 60_000);
