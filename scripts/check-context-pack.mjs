import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../packages/lyceum-ctx-tool/", import.meta.url));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ctx-pack-")));
const env = { ...process.env };
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
const execute = (file, args, options) => execFileSync(file, args, { env, timeout: 120_000, ...options });
try {
  const repo = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  assert(!scratch.startsWith(repo + path.sep), "Pack scratch must be outside the checkout");
  // npm <=11 prints an array of packs; npm 12 prints an object keyed by package name.
  const packed = JSON.parse(execute("npm", ["pack", "--json", "--pack-destination", scratch], {
    cwd: project, encoding: "utf8",
  }));
  const pack = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  const files = pack.files.map(({ path }) => path);
  console.log(`Packed ${pack.filename}: ${files.length} files`);
  assert(files.every((file) => /^(?:dist\/.+\.(?:js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(file)));
  for (const file of ["dist/cli.js", "dist/run.js", "dist/index.js", "dist/index.d.ts", "dist/core.js", "dist/core.d.ts", "dist/core/memory-retrieval-darwin.js", "LICENSE"]) {
    assert(files.includes(file), `Missing package file ${file}`);
  }
  const install = ["install", "--no-audit", "--no-fund", "--ignore-scripts"];
  if (process.env.LYCEUM_CTX_PACK_OFFLINE === "1") install.push("--offline");
  fs.writeFileSync(path.join(scratch, "package.json"), JSON.stringify({ private: true, type: "module" }));
  execute("npm", [...install, path.join(scratch, pack.filename)], { cwd: scratch, stdio: "inherit" });
  const modules = path.join(scratch, "node_modules");
  const installed = fs.realpathSync(path.join(modules, "lyceum-ctx-tool"));
  assert(installed.startsWith(scratch + path.sep));
  const packages = JSON.parse(fs.readFileSync(path.join(scratch, "package-lock.json"), "utf8")).packages;
  assert(!Object.entries(packages).some(([file, pkg]) => file.endsWith("/agent-lyceum") || pkg.name === "agent-lyceum"));
  for (const entry of fs.readdirSync(modules, { recursive: true })) {
    assert(!/(^|\/)node_modules\/agent-lyceum(?:\/|$)/.test(entry) && entry !== "agent-lyceum");
  }
  assert(!fs.existsSync(path.join(modules, "agent-lyceum")));

  const workspace = path.join(scratch, "project");
  const example = fileURLToPath(new URL("../examples/native-context/project/", import.meta.url));
  fs.cpSync(example, workspace, { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL("../examples/native-context/AGENTS.md", import.meta.url)), path.join(workspace, "AGENTS.md"));
  execute("npm", ["test"], { cwd: workspace, stdio: "inherit" });
  const sdkExample = fileURLToPath(new URL("../examples/native-context/sdk.mts", import.meta.url));
  fs.copyFileSync(sdkExample, path.join(scratch, "sdk.mts"));
  const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
  const compile = (file) => {
    execute(process.execPath, [tsc, "--ignoreConfig", "--strict", "--target", "ES2022",
      "--module", "NodeNext", file], { cwd: scratch, stdio: "inherit" });
    console.log(`Compiled ${file}`);
  };
  compile("sdk.mts");
  const bin = path.join(scratch, "node_modules/.bin/lyceum-ctx");
  assert(fs.realpathSync(bin).startsWith(installed + path.sep));
  const run = (...args) => JSON.parse(execute(bin, args, { cwd: workspace, encoding: "utf8" }));
  const query = "Harbor retry jitter seed";
  const brief = run("brief", "--query", query);
  const search = run("search", query);
  const hit = search.matches[0];
  assert.equal(hit.file, "retry-current.md");
  assert.equal(brief.items.find((item) => item.reference)?.reference.handle, hit.handle);
  const retrieved = run("get", hit.handle);
  assert.equal(retrieved.found, true);
  assert.match(retrieved.content, /workspaceId/);
  const sdk = JSON.parse(execute(process.execPath, [path.join(scratch, "sdk.mjs")], { cwd: workspace, encoding: "utf8" }));
  assert.deepEqual(sdk, { brief: brief.items, matches: search.matches, content: retrieved.content });
  console.log(`Executed SDK example; CLI brief/search/get parity (${search.matches.length} matches, first ${hit.file})`);

  fs.writeFileSync(path.join(scratch, "audit.mts"), `
import { audit, type AuditReport } from "lyceum-ctx-tool";
const report: AuditReport = audit({ tasks: [${JSON.stringify(query)}] });
process.stdout.write(JSON.stringify(report));
`);
  compile("audit.mts");
  const withoutTimings = ({ durationMs: _, ...report }) => report;
  const audited = JSON.parse(execute(process.execPath, [path.join(scratch, "audit.mjs")], { cwd: workspace, encoding: "utf8" }));
  assert.deepEqual(withoutTimings(run("audit", "--task", query)), withoutTimings(audited));
  assert(audited.tasks[0].onDemand.some((reference) => reference.handle === hit.handle));
  console.log(`CLI/SDK audit parity (${audited.findings.length} findings)`);

  fs.writeFileSync(path.join(scratch, "contract.mts"), `
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contextCandidates, selectDelivery, type ContextItem, type Authority } from "lyceum-ctx-tool";
import * as core from "lyceum-ctx-tool/core";

const scratch = path.dirname(fileURLToPath(import.meta.url));
for (const specifier of ["lyceum-ctx-tool", "lyceum-ctx-tool/core"]) {
  const resolved = fs.realpathSync(fileURLToPath(import.meta.resolve(specifier)));
  assert(resolved.startsWith(path.join(scratch, "node_modules/lyceum-ctx-tool") + path.sep));
}
assert.throws(() => import.meta.resolve("agent-lyceum"), { code: "ERR_MODULE_NOT_FOUND" });
assert.equal(contextCandidates, core.contextCandidates);
assert.equal(selectDelivery, core.selectDelivery);

const denied = path.join(scratch, "denied");
fs.mkdirSync(denied);
const forbidden = "FORBIDDEN_CONTRACT_PAYLOAD";
fs.writeFileSync(path.join(denied, "retry-current.md"), "# Harbor retry jitter seed\\n" + forbidden);
const authority: Authority = {
  sources: [
    { id: "project", root: "example", dir: path.join(process.cwd(), "memory/project"), scope: "project" },
    { id: "denied", root: "other", dir: denied, scope: "global" },
  ],
  scopes: ["project"],
};
const required: ContextItem = {
  id: "task", source: "project", required: true, priority: 0, content: "必要任務",
};
for (const delivery of ["reference", "excerpt"] as const) {
  const batch = contextCandidates({ ...authority, query: "Harbor retry jitter seed", delivery });
  assert(batch.items.length > 0);
  assert(batch.items.every(item => item.origin.id === "project" && item.origin.file !== "retry-obsolete.md"));
  assert.deepEqual(batch.excluded, [{ id: "denied", reason: "scope" }]);
  assert(!JSON.stringify(batch).includes(forbidden));
  const candidate = batch.items.find(item => item.origin.file === "retry-current.md");
  assert(candidate);
  assert.equal(candidate.delivery, delivery);
  assert.equal(candidate.bytes, Buffer.byteLength(candidate.content));
  if (delivery === "reference") {
    assert(!candidate.content.includes("workspaceId"));
    const lookup = batch.resolveReference(candidate.content, authority);
    assert(lookup.found);
    assert.equal(lookup.item.origin.file, candidate.origin.file);
    assert.match(lookup.item.content, /workspaceId/);
    assert.deepEqual(batch.resolveReference(candidate.content, { sources: [] }), { found: false, code: "unauthorized" });
  } else {
    assert.match(candidate.content, /workspaceId/);
  }
  const frame = "記憶: ";
  const optional: ContextItem = { ...candidate, framingBytes: Buffer.byteLength(frame) };
  const cost = Buffer.byteLength(frame + candidate.content);
  const fixed = Buffer.byteLength(required.content);
  const exact = selectDelivery([required, optional], cost);
  assert.deepEqual(exact.included.map(item => item.id), [required.id, candidate.id]);
  assert.equal(exact.optionalBytes, cost);
  assert.equal(exact.requiredBytes, fixed);
  assert.equal(exact.totalBytes, fixed + cost);
  for (const cap of [cost - 1, 0]) {
    const result = selectDelivery([required, optional], cap);
    assert.deepEqual(result.included, [required]);
    assert.equal(result.optionalBytes, 0);
    assert.equal(result.totalBytes, fixed);
    assert.deepEqual(result.excluded, [{ id: candidate.id, bytes: cost, reason: "budget" }]);
    assert(!JSON.stringify(result.excluded).includes(candidate.content));
  }
  console.log(delivery + " contract: exact " + cost + " bytes, one short and zero preserve required " + fixed + " bytes");
}
`);
  compile("contract.mts");
  execute(process.execPath, [path.join(scratch, "contract.mjs")], { cwd: workspace, stdio: "inherit" });
  console.log(`lyceum-ctx-tool pack ok: ${files.length} files; isolated npm install, ESM types, CLI/SDK parity`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
