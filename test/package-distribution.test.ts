import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { addProject } from "../src/scaffold.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { write } from "./helpers.js";

const root = fileURLToPath(new URL("../", import.meta.url));
function packageEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-test-"));
  const repo = path.join(root, "repo");
  const home = path.join(root, "data");
  fs.mkdirSync(repo);
  addProject(home, "demo", repo);
  return { root, home, repo, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const standalone = path.join(root, "packages/lyceum-ctx-tool");

function run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return spawnSync(command, args, { cwd, encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env } });
}

function output(result: ReturnType<typeof run>): string {
  expect(result.status, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`).toBe(0);
  return result.stdout;
}

it("builds the published CLI and loads its web assets and version from the package root", () => {
  const env = packageEnv();
  try {
    const pkg = path.join(env.root, "package with spaces");
    fs.mkdirSync(pkg);
    for (const file of ["package.json", "tsconfig.json", "cli.ts", "src", "defaults", "skills/lyceum", "scripts/resolve-skill.mjs"]) {
      fs.cpSync(path.join(root, file), path.join(pkg, file), { recursive: true });
    }
    const shared = "packages/lyceum-ctx-tool/src/core";
    fs.cpSync(path.join(root, shared), path.join(pkg, shared), { recursive: true });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(pkg, "node_modules"), "dir");
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
    output(run("npm", ["run", "build"], pkg));
    const bin = path.join(pkg, manifest.bin["agent-lyceum"]);
    expect(run(process.execPath, [bin, "--home", env.home, "status", "--web"], env.repo)).toMatchObject({
      status: 2, stderr: expect.stringContaining("Lyceum Skill"),
    });
    const cli = path.join(pkg, "dist/src/cli.js");

    // Exercise the real CLI's web bootstrap without relying on permission to bind a socket.
    write(path.join(pkg, "web/dist/public/index.html"), "<!doctype html>");
    write(path.join(pkg, "web/dist/start.js"), `
export async function startWebServer({ staticDir, identity, open }) {
  console.log(JSON.stringify({ staticDir, identity, open }));
  return { url: "http://127.0.0.1:12345/", close: async () => {} };
}
`);
    const web = output(run(process.execPath, [cli, "--home", env.home, "status", "--web", "--no-open"], env.repo));
    const [options, url] = web.trim().split("\n");
    expect(JSON.parse(options!)).toEqual({
      staticDir: fs.realpathSync(path.join(pkg, "web/dist/public")), identity: { version: manifest.version, home: env.home }, open: false,
    });
    expect(url).toBe("http://127.0.0.1:12345/");

    const snapshot = output(run(process.execPath, ["--input-type=module", "--eval", `
import { buildEvalSnapshot } from './dist/src/eval-snapshot.js';
import { resolveProject } from './dist/src/config.js';
console.log(buildEvalSnapshot(resolveProject(process.argv[1], 'demo')).lyceum_version);
`, env.home], pkg));
    expect(snapshot.trim()).toBe(manifest.version);

    const check = path.join(root, "scripts/check-pack.mjs");
    const npmEnv = { npm_config_cache: path.join(env.root, "npm-cache") };
    expect(output(run(process.execPath, [check], pkg, npmEnv))).toMatch(/pack ok:/);
    manifest.files = manifest.files.filter((file: string) => file !== `dist/${shared}`);
    write(path.join(pkg, "package.json"), JSON.stringify(manifest));
    expect(run(process.execPath, [check], pkg, npmEnv)).toMatchObject({
      status: 1, stderr: expect.stringContaining("pack is missing dist/packages/lyceum-ctx-tool/src/core/memory-retrieval-darwin.js"),
    });
  } finally {
    env.cleanup();
  }
}, 60_000);

it("ships standalone JavaScript, declarations, documentation and license without the runtime app", () => {
  const env = packageEnv();
  try {
    const pkg = path.join(env.repo, "packages/lyceum-ctx-tool");
    fs.mkdirSync(pkg, { recursive: true });
    for (const file of ["package.json", "README.md", "LICENSE", "tsconfig.json", "src"]) {
      fs.cpSync(path.join(standalone, file), path.join(pkg, file), { recursive: true });
    }
    fs.copyFileSync(path.join(root, "tsconfig.json"), path.join(env.repo, "tsconfig.json"));
    fs.symlinkSync(path.join(root, "node_modules"), path.join(env.repo, "node_modules"), "dir");
    output(run("npm", ["run", "build"], pkg));
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
    const npmEnv = { npm_config_cache: path.join(env.root, "npm-cache") };
    // npm <=11 prints an array of packs; npm 12 prints an object keyed by package name.
    const packed = JSON.parse(output(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], pkg, npmEnv)));
    const pack = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
    const files = pack.files.map((file: { path: string }) => file.path);
    const entries = [manifest.exports["."], manifest.exports["./core"]];
    expect(files).toEqual(expect.arrayContaining([
      manifest.bin["lyceum-ctx"].slice(2),
      "dist/run.js", "dist/run.d.ts",
      ...entries.flatMap((entry) => [entry.types.slice(2), entry.import.slice(2)]),
      "README.md", "LICENSE",
    ]));
    expect(files.every((file: string) => /^(?:dist\/(?:audit|cli|run|index|config|core(?:\/.+)?)\.(?:js|d\.ts)|package\.json|README\.md|LICENSE)$/.test(file))).toBe(true);
    expect(manifest.dependencies).not.toHaveProperty("agent-lyceum");
    expect(fs.readFileSync(path.join(pkg, "LICENSE"), "utf8")).toMatch(/^MIT License\b/);

    const check = "scripts/check-context-pack.mjs";
    write(path.join(env.repo, check), fs.readFileSync(path.join(root, check), "utf8"));
    fs.unlinkSync(path.join(pkg, "LICENSE"));
    expect(run("npm", ["run", "check:pack"], pkg, npmEnv)).toMatchObject({
      status: 1, stderr: expect.stringContaining("Missing package file LICENSE"),
    });
  } finally {
    env.cleanup();
  }
}, 60_000);

it.each(["dist/src/adopt-data.js", "dist/src/adopt-data.d.ts", "skills/lyceum/references/storage.md", "skills/lyceum/scripts/migrate-home.mjs"])("rejects retired artifact %s before npm install", file => {
  const env = packageEnv();
  try {
    write(path.join(env.root, "package", file), "stale");
    const tgz = path.join(env.root, "injected.tgz");
    output(run("tar", ["-czf", tgz, "package/" + file], env.root, { COPYFILE_DISABLE: "1" }));
    const check = run(process.execPath, ["scripts/check-pack.mjs", "--installed", "--tarball", tgz], root);
    expect(check.status).not.toBe(0);
    expect(check.stderr).toContain("Retired migration artifact: " + file);
  } finally {
    env.cleanup();
  }
});
