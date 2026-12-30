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

it("runs the quick checks before the full suite without replacing it", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  expect(scripts.pretest).toBe("npm run test:quick");
  expect(scripts.test).toBe("vitest run");
  const [command, action, ...files] = scripts["test:quick"].split(" ");
  expect([command, action]).toEqual(["vitest", "run"]);
  expect(files).toEqual(expect.arrayContaining([
    "test/review-cli.test.ts",
    "test/web-console-coverage.test.ts",
    "test/context-project-checks.test.ts",
  ]));
  for (const file of files) expect(fs.existsSync(path.join(root, file)), file).toBe(true);
});

it("runs Linux and macOS independently on pull requests and pushes to main", () => {
  const workflow = parse(fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
  expect(workflow.on).toHaveProperty("pull_request", null);
  expect(workflow.on.push).toStrictEqual({ branches: ["main"] });
  expect(workflow.jobs.macos.uses).toBe("./.github/workflows/macos.yml");
  const mac = parse(fs.readFileSync(path.join(root, ".github/workflows/macos.yml"), "utf8"));
  expect(mac.on).toHaveProperty("workflow_call");
  for (const job of [workflow.jobs.test, workflow.jobs.macos, mac.jobs.macos]) {
    expect(job).toBeDefined();
    for (const key of ["if", "needs", "concurrency"]) {
      expect(job).not.toHaveProperty(key);
    }
  }
});

it("runs both standalone package checks in CI after dependency installation", () => {
  const workflow = parse(fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
  const action = "./.github/actions/check-node";
  expect(workflow.jobs.test.strategy.matrix.node).toEqual([22, 24, 26]);
  expect(workflow.jobs.test["runs-on"]).toBe("ubuntu-latest");
  expect(workflow.jobs.test.steps).toContainEqual(expect.objectContaining({
    uses: action, with: { node: expect.stringContaining("matrix.node"), "shared-only": true },
  }));
  const manual = parse(fs.readFileSync(path.join(root, ".github/workflows/manual-macos.yml"), "utf8"));
  expect(Object.keys(manual.on)).toEqual(["workflow_dispatch"]);
  expect(manual.on.workflow_dispatch.inputs.full).toMatchObject({ type: "boolean", default: false });
  const mac = manual.jobs.macos;
  expect(mac["runs-on"]).toBe("macos-latest");
  expect(mac.steps.filter((s: { uses?: string }) => s.uses === action).map((s: { with: unknown }) => s.with))
    .toEqual([{ node: 22, "platform-only": expect.stringContaining("!inputs.full") }]);
  const checks = parse(fs.readFileSync(path.join(root, action, "action.yml"), "utf8"));
  expect(checks.inputs["shared-only"].default).toBe("false");
  expect(checks.runs.steps.find((step: { run?: string }) => step.run?.startsWith("pnpm run test:ci"))).toEqual({
    if: "inputs.platform-only != 'true'",
    shell: "bash",
    run: `pnpm run test:ci \${{ inputs.shared-only == 'true' && '--shared' || '' }}`,
  });
  const commands = checks.runs.steps.flatMap((step: { run?: string }) => step.run ? [step.run] : []);
  const install = commands.findIndex((command: string) => command.startsWith("pnpm install --frozen-lockfile"));
  expect(install).toBeGreaterThanOrEqual(0);
  expect(commands.slice(install + 1)).toEqual(expect.arrayContaining([
    "npm --prefix packages/lyceum-ctx-tool run typecheck",
    "npm --prefix packages/lyceum-ctx-tool run check:pack",
  ]));
});

it("requires the macOS checks before either npm publish", () => {
  const workflow = (name: string) => parse(fs.readFileSync(path.join(root, ".github/workflows", name), "utf8"));
  for (const name of ["npm-publish.yml", "npm-publish-ctx.yml"]) {
    const { on, jobs } = workflow(name);
    expect(jobs.macos.uses).toBe("./.github/workflows/macos.yml");
    expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
    expect(jobs.linux.strategy.matrix.node).toEqual([22, 24, 26]);
    // `!cancelled()` drops the implicit "every needed job succeeded", so the condition has to name each one.
    expect(jobs.publish.needs).toEqual(["plan", "linux", "macos", "package"]);
    for (const job of ["plan", "package"]) expect(jobs.publish.if).toContain(`needs.${job}.result == 'success'`);
    for (const os of ["linux", "macos"]) {
      expect(jobs.publish.if).toContain(`(needs.${os}.result == 'success' || (needs.${os}.result == 'skipped' && needs.plan.outputs.${os} == 'reuse'))`);
    }
  }
  const { steps } = workflow("macos.yml").jobs.macos;
  expect(steps.filter((s: { uses?: string }) => s.uses === "./.github/actions/check-node")
    .map((s: { with: unknown }) => s.with)).toEqual([{ node: 22, "platform-only": true }]);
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
