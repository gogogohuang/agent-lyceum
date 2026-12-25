import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { write } from "./helpers.js";

const root = fileURLToPath(new URL("../", import.meta.url));
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "retry-test-")));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
  write(path.join(dir, "ok.test.mjs"), suite("count('ok')"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const suite = (body: string) => `import fs from "node:fs";
import { expect, it } from "vitest";
const count = (name) => { fs.appendFileSync(name + ".runs", "x"); return fs.readFileSync(name + ".runs", "utf8").length; };
it("case", () => { ${body} });
`;
const runs = (name: string) => fs.readFileSync(path.join(dir, `${name}.runs`), "utf8").length;
const flaky = () => (fs.existsSync(path.join(dir, "flaky-tests.txt")) ? fs.readFileSync(path.join(dir, "flaky-tests.txt"), "utf8") : undefined);
function run() {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_STEP_SUMMARY: path.join(dir, "summary.md") };
  for (const key of Object.keys(env)) if (key.startsWith("VITEST")) delete env[key];
  return spawnSync(process.execPath, [path.join(root, "scripts/test-with-retry.mjs")], { cwd: dir, env, encoding: "utf8" });
}

it("passes a file that fails once, and reports it as flaky", () => {
  write(path.join(dir, "once.test.mjs"), suite("expect(count('once')).toBe(2)"));
  const result = run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(flaky()).toBe("once.test.mjs\n");
  expect(result.stdout).toContain("::warning file=once.test.mjs::");
  expect(fs.readFileSync(path.join(dir, "summary.md"), "utf8")).toContain("- `once.test.mjs`");
  expect(runs("ok")).toBe(1); // only the failed file runs again
});

it("fails when the file fails twice, and does not call it flaky", () => {
  write(path.join(dir, "broken.test.mjs"), suite("count('broken'); expect(1).toBe(2)"));
  expect(run().status).toBe(1);
  expect(runs("broken")).toBe(2);
  expect(flaky()).toBeUndefined();
});

it("does not retry when more than three files fail", () => {
  for (const name of ["a", "b", "c", "d"]) write(path.join(dir, `${name}.test.mjs`), suite(`expect(count('${name}')).toBe(2)`));
  expect(run().status).toBe(1);
  expect(runs("a")).toBe(1);
  expect(flaky()).toBeUndefined();
});

it("does not retry an error outside a test", () => {
  write(path.join(dir, "once.test.mjs"), suite("expect(count('once')).toBe(2)"));
  write(path.join(dir, "stray.test.mjs"), suite("Promise.reject(new Error('stray'))"));
  expect(run().status).toBe(1);
  expect(runs("once")).toBe(1);
  expect(flaky()).toBeUndefined();
});
