import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

it.each([
  { args: ["--shared"], runs: "ss", status: 1 },
  { args: ["--linux-only"], runs: "l", status: 0 },
  { args: [], runs: "slsl", status: 1 },
])("selects the same cases on every attempt with $args", ({ args, runs, status }) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ci-platform-"));
  try {
    fs.symlinkSync(path.join(root, "node_modules"), path.join(cwd, "node_modules"));
    fs.writeFileSync(path.join(cwd, "mixed.test.mjs"), `
      import fs from "node:fs";
      import { describe, it } from "vitest";
      it("shared linux-only without brackets", () => {
        fs.appendFileSync("runs", "s");
        throw new Error("persistent shared failure");
      });
      describe("nested [linux-only]", () => {
        it("native", () => fs.appendFileSync("runs", "l"));
      });
    `);
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("VITEST")) delete env[key];
    const result = spawnSync(process.execPath, [path.join(root, "scripts/test-with-retry.mjs"), ...args, "mixed.test.mjs"], {
      cwd, env, encoding: "utf8",
    });
    expect(result.status, result.stdout + result.stderr).toBe(status);
    expect(fs.readFileSync(path.join(cwd, "runs"), "utf8")).toBe(runs);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
