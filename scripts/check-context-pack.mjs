import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../packages/lyceum-ctx-tool/", import.meta.url));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ctx-pack-")));
try {
  // npm <=11 prints an array of packs; npm 12 prints an object keyed by package name.
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", scratch], {
    cwd: project, encoding: "utf8",
  }));
  const pack = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  const files = pack.files.map(({ path }) => path);
  assert(files.every((file) => /^(?:dist\/.+\.(?:js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(file)));
  for (const file of ["dist/cli.js", "dist/index.js", "dist/index.d.ts", "dist/core.js", "dist/core.d.ts", "dist/core/memory-retrieval-darwin.js", "LICENSE"]) {
    assert(files.includes(file), `Missing package file ${file}`);
  }
  const install = ["install", "--no-audit", "--no-fund", "--ignore-scripts"];
  if (process.env.LYCEUM_CTX_PACK_OFFLINE === "1") install.push("--offline");
  fs.writeFileSync(path.join(scratch, "package.json"), JSON.stringify({ private: true, type: "module" }));
  execFileSync("npm", [...install, path.join(scratch, pack.filename)], { cwd: scratch, stdio: "inherit" });

  const workspace = path.join(scratch, "project");
  const example = fileURLToPath(new URL("../examples/native-context/project/", import.meta.url));
  fs.cpSync(example, workspace, { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL("../examples/native-context/AGENTS.md", import.meta.url)), path.join(workspace, "AGENTS.md"));
  execFileSync("npm", ["test"], { cwd: workspace, stdio: "inherit" });
  const sdkExample = fileURLToPath(new URL("../examples/native-context/sdk.mts", import.meta.url));
  fs.copyFileSync(sdkExample, path.join(scratch, "sdk.mts"));
  const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
  execFileSync(process.execPath, [tsc, "--ignoreConfig", "--strict", "--noEmit",
    "--target", "ES2022", "--module", "NodeNext", "sdk.mts"], { cwd: scratch, stdio: "inherit" });
  const bin = path.join(scratch, "node_modules/.bin/lyceum-ctx");
  const run = (...args) => JSON.parse(execFileSync(bin, args, { cwd: workspace, encoding: "utf8" }));
  const query = "Harbor retry jitter seed";
  const brief = run("brief", "--query", query);
  const search = run("search", query);
  const hit = search.matches[0];
  assert.equal(hit.file, "retry-current.md");
  assert.equal(brief.items.find((item) => item.reference)?.reference.handle, hit.handle);
  const retrieved = run("get", hit.handle);
  assert.equal(retrieved.found, true);
  assert.match(retrieved.content, /workspaceId/);
  const sdk = JSON.parse(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--experimental-strip-types",
    path.join(scratch, "sdk.mts")], { cwd: workspace, encoding: "utf8" }));
  assert.deepEqual(sdk, { brief: brief.items, matches: search.matches, content: retrieved.content });
  assert(!fs.existsSync(path.join(scratch, "node_modules/agent-lyceum")));
  assert(!Object.keys(JSON.parse(fs.readFileSync(path.join(scratch, "package-lock.json"), "utf8")).packages)
    .some((file) => file.endsWith("/agent-lyceum")));
  console.log(`lyceum-ctx-tool pack ok: ${files.length} files; isolated npm install, ESM types, CLI/SDK parity`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
