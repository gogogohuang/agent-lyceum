import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { formatRunDetail } from "../src/status.js";
import { existingAgentWorkspace } from "../src/worktree.js";
import { runTeam } from "../src/dispatcher.js";
import { prepareTask } from "../src/task.js";
import { initGitRepo, makeEnv, write, type TestEnv } from "./helpers.js";

vi.mock("../src/semantic-invoker.js", () => import("./semantic-fixture.js"));

let env: TestEnv;
afterEach(() => env?.cleanup());

const manifest = JSON.stringify({ devDependencies: { typescript: "*" }, scripts: { check: "tsc -p x" } });

function fixture(files: Record<string, string> = {}, text = "change x") {
  env = makeEnv();
  initGitRepo(env.repo, { "package.json": manifest, ...files });
  const project = env.project();
  project.verify = { max_rejections: 1, cross_runtime: true, bind_task: false, commands: [{ name: "check", run: "npm run check", timeout_sec: 5 }] };
  const runDir = path.join(project.paths.runs, "run-solo");
  const task = prepareTask({ text, cwd: env.root, runDir });
  const controller = new AbortController();
  const invoker = vi.fn(async () => {
    controller.abort();
    return { ok: false, text: "", exitCode: null, timedOut: false, cancelled: true };
  });
  return { signal: controller.signal, project, runDir, task, invoker, soloAgent: "fe-member", log: () => {} };
}

it("blocks missing node_modules before the first wake", async () => {
  const opts = fixture();
  const result = await runTeam(opts);
  expect(opts.invoker.mock.calls.length).toBe(0);
  expect(result.outcome).toBe("blocked");
});

it.each([
  { reason: ".bin/tsc", files: { "node_modules/typescript/package.json": "{}" } },
  { reason: "lockfile mismatch", files: {
    "package.json": "{}", "pnpm-lock.yaml": "current", "node_modules/.pnpm/lock.yaml": "old",
  } },
  { reason: 'install in "web"', files: { "package.json": "{}", "web/package.json": manifest } },
] as { reason: string; files: Record<string, string> }[])("blocks $reason alone with zero wakes", async ({ reason, files }) => {
  const opts = fixture(files);
  const result = await runTeam(opts);
  expect(result).toMatchObject({ outcome: "blocked", rounds: 0 });
  expect(result.outcomeNote).toContain(reason);
  expect(opts.invoker).not.toHaveBeenCalled();
});

function installBin(dir: string) {
  write(path.join(dir, "node_modules/typescript/package.json"), "{}");
  const bin = path.join(dir, "node_modules/.bin/tsc");
  write(bin, "#!/bin/sh\nexit 1\n");
  fs.chmodSync(bin, 0o755);
}

it("rechecks the retained worktree for tsc, lock mismatch and web before resuming the same run", async () => {
  const opts = fixture({ "pnpm-lock.yaml": "current", "web/package.json": manifest, "web/pnpm-lock.yaml": "web" });
  installBin(env.repo);
  const first = await runTeam(opts);
  expect(first.outcomeNote).toContain("node_modules missing");
  expect(first.outcomeNote).toContain('install in "web"');
  const dir = existingAgentWorkspace(opts.project, first.runId, opts.soloAgent)!.dir;
  expect(dir).not.toBe(env.repo);
  write(path.join(dir, "node_modules/.pnpm/lock.yaml"), "old");
  const resume = () => runTeam({ ...opts, task: undefined, resume: loadRunState(opts.runDir) });
  const second = await resume();
  expect(second).toMatchObject({ outcome: "blocked", rounds: 0, endReason: "paused" });
  const state = loadRunState(opts.runDir);
  const status = formatRunDetail({ state, dir: opts.runDir });
  expect(status).toContain("受阻");
  expect(status).toContain("lockfile mismatch");
  expect(status).toContain(".bin/tsc");
  expect(status).toContain('install in "web"');
  expect(second.outcomeNote).not.toContain(env.root);
  expect(state.wakes).toEqual([]);
  expect(opts.invoker).not.toHaveBeenCalled();
  installBin(dir);
  installBin(path.join(dir, "web"));
  write(path.join(dir, "node_modules/.pnpm/lock.yaml"), "current");
  write(path.join(dir, "web/node_modules/.pnpm/lock.yaml"), "web");
  expect((await resume()).runId).toBe(first.runId);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
});

it("warns and wakes on an unknown script and lock", async () => {
  const opts = fixture({ "package.json": JSON.stringify({ scripts: { check: "tsc && eslint ." } }) });
  await runTeam(opts);
  expect(loadRunState(opts.runDir).notes?.join(" ")).toContain("Dependency preflight warning");
  expect(opts.invoker).toHaveBeenCalledTimes(1);
});

it("skips preflight without commands", async () => {
  const opts = fixture();
  opts.project.verify!.commands = [];
  await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
  expect(loadRunState(opts.runDir).notes?.join(" ") ?? "").not.toContain("preflight");
});

const reviewHeader = `---\nreview_base: ${"a".repeat(40)}\nreview_head: ${"b".repeat(40)}\n---\n`;

it.each(["", reviewHeader])("skips missing dependencies for a read-only Host Intent (case %#)", async header => {
  const request = "Review only";
  const limits = { revision: 1, readOnly: true, deny: ["write-product", "write-test"] };
  const source = { id: "user", version: "turn-1" };
  const authority = { ...limits, at: 1, targets: [], sources: [{ ...source, text: request }] };
  const contract = { ...limits, version: 1, paths: [], sources: [{ ...source, quote: request }],
    units: [{ id: "inspect", sourceId: "user", role: "fe-member", phase: "design", action: "read", pathIds: [], capabilities: [] }] };
  const intent = { request, contract, clarifications: [], assumptions: [], sources: ["user"],
    allow: [], exclude: [], criteria: [{ id: "inspect", expected: request }] };
  const opts = fixture({}, header + ["# Review", "## Intent", JSON.stringify(intent), "## Intent Authority", JSON.stringify(authority)].join("\n"));
  await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
  expect(loadRunState(opts.runDir).notes?.join(" ") ?? "").not.toContain("preflight");
});

it("SAFE2 blocks missing dependencies with PR frontmatter alone and no Host contract", async () => {
  const opts = fixture({}, reviewHeader + "Review only");
  const result = await runTeam(opts);
  expect(result).toMatchObject({ outcome: "blocked", rounds: 0 });
  expect(result.outcomeNote).toContain("node_modules missing");
  const state = loadRunState(opts.runDir);
  expect(state.review_target).toMatchObject({ base: "a".repeat(40), head: "b".repeat(40) });
  expect(state.wakes).toEqual([]);
  expect(opts.invoker).not.toHaveBeenCalled();
});

it("blocks missing web react with zero wakes and resumes after repair", async () => {
  const opts = fixture({
    "package.json": "{}",
    "web/package.json": JSON.stringify({ dependencies: { react: "*" } }),
    "web/pnpm-lock.yaml": "same",
    "web/node_modules/.pnpm/lock.yaml": "same",
  });
  opts.project.verify!.commands[0]!.run = "npm test";
  const first = await runTeam(opts);
  expect(opts.invoker).not.toHaveBeenCalled();
  expect(first).toMatchObject({ outcome: "blocked", rounds: 0 });
  expect(first.outcomeNote).toContain("react");
  expect(first.outcomeNote).toContain('install in "web"');
  const dir = existingAgentWorkspace(opts.project, first.runId, opts.soloAgent)!.dir;
  write(path.join(dir, "web/node_modules/react/package.json"), "{}");
  const resumed = await runTeam({ ...opts, task: undefined, resume: loadRunState(opts.runDir) });
  expect(resumed.runId).toBe(first.runId);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
});

it.each(["PATH", "Plug'n'Play"])("warns and wakes for %s resolution", async layout => {
  const opts = fixture(layout === "PATH"
    ? { "package.json": JSON.stringify({ scripts: { check: "pytest" } }) }
    : { ".pnp.cjs": "throw new Error('must not load')" });
  await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
  expect(loadRunState(opts.runDir).notes?.join(" ")).toContain(layout);
});

it.each(["npm ci && npm run check", "npm run check"])("allows the first wake for setup or PATH in %s", async run => {
  const opts = fixture(run.includes("ci") ? {} : { "package.json": JSON.stringify({ scripts: { check: "tsc -p x" } }) });
  opts.project.verify!.commands[0]!.run = run;
  await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
});

it("allows the first wake when verification cleans and installs before testing", async () => {
  const opts = fixture({});
  opts.project.verify!.commands[0]!.run = "rm -rf node_modules && npm ci && npm test";
  await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(1);
});

it.each([
  ["test -d node_modules || npm ci; npm test", 1],
  ["npm ci --prefix web && npm test", 0],
])("respects setup scope before the first wake for %s", async (run, wakes) => {
  const opts = fixture({ "web/package.json": manifest });
  opts.project.verify!.commands[0]!.run = run;
  await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(wakes);
});

it.each(["make deps && npm test", "npm exec -- pnpm install && npm test",
  "sudo npm ci && npm test", "ln -sfn -t . ../shared/node_modules && npm test",
  "pnpm run check", "npm run check", "ln -s ../shared/node_modules . && npm test", "env -u FOO npm ci && npm test"])(
  "allows one wake when verification may prepare dependencies via %s", async run => {
    const opts = fixture(run.endsWith("run check") ? {
      "package.json": JSON.stringify({ devDependencies: { typescript: "*" }, scripts: { precheck: "npm ci", check: "tsc" } }),
    } : {});
    opts.project.verify!.commands[0]!.run = run;
    await runTeam(opts);
    expect(opts.invoker).toHaveBeenCalledTimes(1);
  },
);

const lintCommands = ["eslint . --ext .ts,.tsx", 'eslint "src/**/*.ts"', 'eslint --rule "no-console: warn"', "eslint src/**/*.ts"];
const tools = { eslint: "*", typescript: "*", vitest: "*" };

async function checkOrder(scripts: Record<string, string>, commands: string[], wakes: number, deps: Record<string, string> = tools) {
  const opts = fixture({
    "package.json": JSON.stringify({ devDependencies: deps, scripts: { check: "tsc -p x", test: "vitest run", ...scripts } }),
  });
  opts.project.verify!.commands = commands.map((run, i) => ({ name: `step${i}`, run, timeout_sec: 5 }));
  const result = await runTeam(opts);
  expect(opts.invoker).toHaveBeenCalledTimes(wakes);
  const state = loadRunState(opts.runDir);
  if (wakes === 0) {
    expect(result).toMatchObject({ outcome: "blocked", rounds: 0 });
    expect(result.outcomeNote).toContain("node_modules missing");
    expect(state.wakes).toEqual([]);
  } else {
    expect(state.notes?.join(" ")).toContain("Dependency preflight warning");
  }
}

it.each(lintCommands)("blocks before waking with lint first: %s", lint =>
  checkOrder({ lint }, ["npm run lint", "npm run check", "npm test"], 0));

it.each(lintCommands)("keeps earlier missing tools with lint last: %s", lint =>
  checkOrder({ lint }, ["npm test", "npm run check", "npm run lint"], 0));

it.each(["cat npm ci", "echo npm ci", "npm --version", "node -v", "npm ci --prefix web"])(
  "keeps root test missing after %s", command => checkOrder({}, [command, "npm test"], 0),
);

it.each(["lint", "build"])("allows post%s setup after output only", script =>
  checkOrder({ [script]: "echo ok", [`post${script}`]: "npm ci" }, [`npm run ${script}`, "npm test"], 1));

it.each([["lint", "eslint ."], ["build", "tsc"]])("keeps missing %s tools before post setup", (script, body) =>
  checkOrder({ [script]: body, [`post${script}`]: "npm ci" }, [`npm run ${script}`, "npm test"], 0));

it.each(["./setup.sh", "npm exec -- pnpm install", "npm ci"])("warns on prelint setup via %s", prelint =>
  checkOrder({ prelint, lint: "eslint ." }, ["npm run lint", "npm test"], 1));

it("warns on substitution before the tool runs", () =>
  checkOrder({ lint: 'eslint "$(./setup.sh)"' }, ["npm run lint", "npm test"], 1));

it("blocks missing declared Biome package before lint", () =>
  checkOrder({ lint: "biome lint" }, ["npm run lint"], 0, { "@biomejs/biome": "*" }));
