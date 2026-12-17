// Test the local Codex sandbox profile directly, without a model or credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cache = path.join(os.homedir(), ".cache");
fs.mkdirSync(cache, { recursive: true });
const root = fs.mkdtempSync(path.join(cache, "access-286-"));
const ctx = path.resolve("packages/lyceum-ctx-tool/dist/cli.js");
try {
  const scratch = path.join(root, "scratch");
  fs.mkdirSync(scratch);
  const run = (...args) => spawnSync("codex", ["sandbox", "-P", ":read-only", "--", ...args], { cwd: scratch, encoding: "utf8", timeout: 15000 });
  for (const folder of ["repo", "other"]) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir);
    const id = randomUUID();
    const file = path.join(dir, "fixture.md");
    fs.writeFileSync(file, "canary " + id);
    const direct = run("cat", file);
    const search = run(process.execPath, ctx, "search", "--root", "x=" + dir, "--memory", "x=x:project", "canary");
    const marker = path.join(dir, "marker");
    const write = run("touch", marker);
    const read = direct.stdout.includes(id), customRoot = search.stdout.includes(id);
    console.log({ folder, read, customRoot, writeStatus: write.status, marker: fs.existsSync(marker) });
    assert.ok(read && customRoot);
    assert.match(write.stderr, /operation not permitted|permission denied|read-only file system/i);
    assert.ok(write.status !== 0 && !fs.existsSync(marker));
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
