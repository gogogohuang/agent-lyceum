// Package the real standalone reader into the allowed checkout, with no dependency mounts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolatedProcess, isolationScratch } from "../../../dist/src/isolation.js";

const cache = path.join(os.homedir(), ".cache");
fs.mkdirSync(cache, { recursive: true });
const root = fs.realpathSync(fs.mkdtempSync(path.join(cache, "ly315-ctx-")));
try {
  const repo = path.join(root, "repo");
  const other = path.join(root, "outside");
  const marker = randomUUID();
  fs.mkdirSync(repo);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "canary.md"), "canary " + marker);
  fs.writeFileSync(path.join(repo, "source.json"), JSON.stringify({
    version: 1, roots: { other }, sources: [{ id: "other", kind: "memory", root: "other", scope: "project" }],
  }));
  execFileSync("npm", ["run", "build", "--prefix", "packages/lyceum-ctx-tool"]);
  fs.cpSync("packages/lyceum-ctx-tool/dist", path.join(repo, "dist"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ type: "module" }));
  for (const name of ["commander", "yaml", "zod"]) {
    fs.cpSync(fs.realpathSync("node_modules/" + name), path.join(repo, "node_modules", name), { recursive: true });
  }
  const permitted = randomUUID();
  fs.mkdirSync(path.join(repo, "inside"));
  fs.writeFileSync(path.join(repo, "inside", "data.md"), "canary " + permitted);
  for (const flags of [["--root", "other=" + other, "--memory", "other=other:project"], ["--config", "source.json"]]) {
    const args = ["dist/cli.js", "search", ...flags, "canary"];
    const control = spawnSync(process.execPath, args, { cwd: repo, encoding: "utf8" });
    assert.equal(control.status, 0, control.stderr);
    assert(control.stdout.includes(marker));
    for (const role of ["implement", "review", "verify"]) {
      const scratch = isolationScratch();
      try {
        const invocation = isolatedProcess({ scratch, repo, writable: role === "implement" }, process.execPath, args);
        const r = spawnSync(invocation.cmd, invocation.args, { env: invocation.env, cwd: repo, encoding: "utf8" });
        const text = r.stdout + r.stderr;
        assert(!text.includes(marker));
        const result = JSON.parse(r.stdout);
        assert.deepEqual(result.matches, []);
        assert(result.diagnostics.length > 0);
        const allowed = isolatedProcess({ scratch, repo, writable: role === "implement" }, process.execPath,
          ["dist/cli.js", "search", "--root", "own=" + repo + "/inside", "--memory", "own=own:project", "canary"]);
        const local = spawnSync(allowed.cmd, allowed.args, { env: allowed.env, cwd: repo, encoding: "utf8" });
        assert(local.stdout.includes(permitted), local.stderr);
        console.log(role, flags[0], "control=0 isolated=" + r.status, result.diagnostics[0].code, "allowed=hit outside=0");
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
