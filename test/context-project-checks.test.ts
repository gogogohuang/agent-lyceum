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
  const commands = workflow.jobs.test.steps.flatMap((step: { run?: string }) => step.run ? [step.run] : []);
  const install = commands.findIndex((command: string) => command.startsWith("pnpm install --frozen-lockfile"));
  expect(install).toBeGreaterThanOrEqual(0);
  expect(commands.slice(install + 1)).toEqual(expect.arrayContaining([
    "npm --prefix packages/lyceum-ctx-tool run typecheck",
    "npm --prefix packages/lyceum-ctx-tool run check:pack",
  ]));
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
