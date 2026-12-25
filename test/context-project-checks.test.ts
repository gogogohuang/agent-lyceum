import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { CONTEXT_PROVIDERS } from "../src/context-resolve.js";
import { makeEnv, write } from "./helpers.js";

const root = fileURLToPath(new URL("../", import.meta.url));

it.each(["configuration.md", "configuration.zh-TW.md"])("loads the provider names documented in %s", (file) => {
  const docs = fs.readFileSync(path.join(root, "docs", file), "utf8");
  const setting = docs.split("\n").find((line) => line.startsWith("- `context_providers`"));
  expect(setting).toBeDefined();
  const names = [...setting!.matchAll(/`"([a-z_]+)"`/g)].map((match) => match[1]);
  expect(names.toSorted()).toEqual([...CONTEXT_PROVIDERS].sort());

  const env = makeEnv();
  try {
    env.editProjectYaml((yaml) => yaml.replace(/^dispatcher:.*$/m, `dispatcher:\n  context_providers: ${JSON.stringify(names)}`));
    expect(env.project().dispatcher.context_providers).toEqual(names);
  } finally {
    env.cleanup();
  }
});

it("runs both standalone package checks in CI after dependency installation", () => {
  const workflow = parse(fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
  const action = "./.github/actions/check-node";
  expect(workflow.jobs.test.strategy.matrix.node).toEqual([22, 24]);
  expect(workflow.jobs.test.steps).toContainEqual(expect.objectContaining({ uses: action, with: { node: expect.stringContaining("matrix.node") } }));
  expect(workflow.jobs.macos).toBeUndefined();
  const manual = parse(fs.readFileSync(path.join(root, ".github/workflows/manual-macos.yml"), "utf8"));
  expect(Object.keys(manual.on)).toEqual(["workflow_dispatch"]);
  expect(manual.on.workflow_dispatch.inputs.full).toMatchObject({ type: "boolean", default: false });
  const mac = manual.jobs.macos;
  expect(mac["runs-on"]).toBe("macos-latest");
  expect(mac.steps.filter((s: { uses?: string }) => s.uses === action).map((s: { with: { node: number } }) => s.with.node)).toEqual([22, 24]);
  expect(mac.steps).toContainEqual(expect.objectContaining({ id: "node22", "continue-on-error": true }));
  expect(mac.steps.at(-1)).toMatchObject({ if: "steps.node22.outcome == 'failure'", run: "exit 1" });
  expect(mac.steps.filter((s: { uses?: string }) => s.uses === action).map((s: { with: Record<string, unknown> }) => s.with["platform-only"])).toEqual([expect.stringContaining("!inputs.full"), expect.stringContaining("!inputs.full")]);
  const checks = parse(fs.readFileSync(path.join(root, action, "action.yml"), "utf8"));
  const commands = checks.runs.steps.flatMap((step: { run?: string }) => step.run ? [step.run] : []);
  const install = commands.findIndex((command: string) => command.startsWith("pnpm install --frozen-lockfile"));
  expect(install).toBeGreaterThanOrEqual(0);
  expect(commands.slice(install + 1)).toEqual(expect.arrayContaining([
    "npm --prefix packages/lyceum-ctx-tool run typecheck",
    "npm --prefix packages/lyceum-ctx-tool run check:pack",
  ]));
});

it("requires both full macOS checks before either npm publish", () => {
  const workflow = (name: string) => parse(fs.readFileSync(path.join(root, ".github/workflows", name), "utf8"));
  for (const name of ["npm-publish.yml", "npm-publish-ctx.yml"]) {
    const { jobs } = workflow(name);
    expect([jobs.publish.needs].flat()).toContain("macos");
    expect(jobs.macos.uses).toBe("./.github/workflows/release-macos.yml");
  }
  // `!cancelled()` drops the implicit "every needed job succeeded", so the condition has to name each one.
  const { on, jobs } = workflow("npm-publish.yml");
  expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
  expect(jobs.publish.needs).toEqual(["plan", "linux", "macos", "package"]);
  for (const job of ["plan", "macos", "package"]) expect(jobs.publish.if).toContain(`needs.${job}.result == 'success'`);
  expect(jobs.publish.if).toContain("(needs.linux.result == 'success' || (needs.linux.result == 'skipped' && needs.plan.outputs.linux == 'reuse'))");
  const { steps } = workflow("release-macos.yml").jobs.macos;
  expect(steps.filter((s: { uses?: string }) => s.uses === "./.github/actions/check-node")
    .map((s: { with: unknown }) => s.with)).toEqual([{ node: 22 }, { node: 24 }]);
  expect(steps.at(-1)).toMatchObject({ if: "steps.node22.outcome == 'failure'", run: "exit 1" });
});

it("keeps host platform branches in the macOS suites", () => {
  const script = fs.readFileSync(path.join(root, "scripts/test-macos.sh"), "utf8");
  const suites = script.split("suites=(")[1].split(")")[0].replace(/#.*/g, "").split(/\s+/);
  for (const file of fs.readdirSync(path.join(root, "test"))) {
    if (!file.endsWith(".test.ts")) continue;
    const source = fs.readFileSync(path.join(root, "test", file), "utf8");
    if (/process\.platform/.test(source)) {
      expect(suites, file).toContain(file.replace(".test.ts", ""));
    }
  }
});

it("applies Biome lint to the published entry point and the standalone source", () => {
  const env = makeEnv();
  try {
    fs.copyFileSync(path.join(root, "biome.json"), path.join(env.repo, "biome.json"));
    for (const file of ["cli.ts", "packages/lyceum-ctx-tool/src/cli.ts"]) {
      write(path.join(env.repo, file), 'import fs from "node:fs";\n');
    }
    const result = spawnSync(path.join(root, "node_modules/.bin/biome"), ["lint", "."], { cwd: env.repo, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("cli.ts:1:");
    expect(result.stderr).toContain("packages/lyceum-ctx-tool/src/cli.ts:1:");
    expect(result.stderr.match(/lint\/correctness\/noUnusedImports/g)).toHaveLength(2);
  } finally {
    env.cleanup();
  }
});

it("leaves the fixture's node:test suite to its own package runner", () => {
  const result = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", "native-context", "retry.test.mts"], {
    cwd: root, encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("test/native-context-evaluation.test.ts");
  expect(result.stdout).not.toContain("examples/native-context/project/src/retry.test.mts");
});
