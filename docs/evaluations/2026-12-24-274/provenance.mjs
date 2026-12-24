// Which code a report was made with. Usage: node provenance.mjs pin|check <private pin file>
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { sha } from "./lib.mjs";

const run = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "../../..");
const out = async (cmd, args, opts = {}) => (await run(cmd, args, { maxBuffer: 1 << 28, ...opts })).stdout;
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** Hash of every file by relative path. */
function treeOf(dir, keep = () => true) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).filter(keep).sort();
  return sha(files.map((f) => f + "\0" + sha(fs.readFileSync(path.join(dir, f)))).join("\n"));
}
/** The same without nested dependencies, to compare with a tarball. */
export const contentOf = (dir) => treeOf(dir, (f) => !f.split(path.sep).includes("node_modules"));

/** A source directory counts as a commit only when every tracked file still has the bytes of that commit. */
export async function source(dir, commit) {
  // An exported tree has no .git of its own, so its commit is looked up in this checkout.
  const own = fs.existsSync(path.join(dir, ".git"));
  if (!own && !commit) throw new Error("A source directory without .git does not match commit: none was given");
  const git = (...args) => out("git", ["-C", own ? dir : repo, ...args]);
  const full = (await git("rev-parse", "--verify", (commit ?? "HEAD") + "^{commit}")).trim();
  const tracked = (await git("ls-tree", "-rz", full)).split("\0").filter(Boolean).map((row) => /^(\d+) (\w+) (\w+)\t([\s\S]+)$/.exec(row).slice(1)).filter(([, type]) => type === "blob");
  const blob = (file, mode) => {
    const data = mode === "120000" ? Buffer.from(fs.readlinkSync(file)) : fs.readFileSync(file);
    return crypto.createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
  };
  const wrong = tracked.filter(([mode, , id, name]) => {
    const file = path.join(dir, name);
    return !fs.lstatSync(file, { throwIfNoEntry: false }) || blob(file, mode) !== id;
  });
  const names = new Set(tracked.map(([, , , name]) => name));
  const extra = fs.existsSync(path.join(dir, "src")) ? fs.readdirSync(path.join(dir, "src"), { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory() && !names.has(path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))) : [];
  if (wrong.length || extra.length) throw new Error("Source does not match commit " + full.slice(0, 7) + ": " + (wrong.length + extra.length) + " file(s)");
  const lock = path.join(dir, "pnpm-lock.yaml");
  const installed = path.join(dir, "node_modules/.pnpm/lock.yaml");
  const lockSha256 = fs.existsSync(lock) ? sha(fs.readFileSync(lock)) : null;
  return {
    kind: "source", commit: full, version: json(path.join(dir, "package.json")).version, files: tracked.length,
    contentSha256: sha(tracked.map(([mode, , id, name]) => [mode, id, name].join(" ")).join("\n")), lockSha256,
    installedLockMatches: fs.existsSync(installed) ? sha(fs.readFileSync(installed)) === lockSha256 : null, node: process.version,
  };
}

/** Identity of an installed package from the files on disk: its own files and everything installed next to it. */
export function packageFacts(dir) {
  const { name, version } = json(path.join(dir, "package.json"));
  if (name !== "agent-lyceum") throw new Error("Not the agent-lyceum package");
  const modules = path.dirname(dir);
  const { integrity } = json(path.join(modules, ".package-lock.json")).packages["node_modules/agent-lyceum"];
  return { kind: "npm", version, integrity, contentSha256: contentOf(dir), dependenciesSha256: treeOf(modules), node: process.version };
}

/**
 * Resolve `npx agent-lyceum@latest` once, compare it with the registry tarball, and return the exact directory. Every later
 * run, eval and pairing starts the CLI of this directory, so a new release cannot slip in between two steps.
 */
export async function pin() {
  const bin = (await out("npx", ["--yes", "-p", "agent-lyceum@latest", "-c", "command -v agent-lyceum"], { cwd: os.tmpdir() })).trim();
  let dir = path.dirname(fs.realpathSync(bin));
  while (!fs.existsSync(path.join(dir, "package.json"))) dir = path.dirname(dir);
  const facts = packageFacts(dir);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "audit274-pack-"));
  try {
    const spec = "agent-lyceum@" + facts.version;
    const registry = JSON.parse(await out("npm", ["view", spec, "gitHead", "dist.integrity", "--json"], { cwd: temp }));
    const [{ filename }] = JSON.parse(await out("npm", ["pack", spec, "--json", "--pack-destination", temp], { cwd: temp }));
    const tarball = path.join(temp, filename);
    const actual = "sha512-" + crypto.createHash("sha512").update(fs.readFileSync(tarball)).digest("base64");
    if (actual !== facts.integrity || registry["dist.integrity"] !== facts.integrity) throw new Error("Installed package, tarball and registry disagree");
    await run("tar", ["xzf", tarball, "-C", temp]);
    if (contentOf(path.join(temp, "package")) !== facts.contentSha256) throw new Error("Installed files differ from the published tarball");
    const pinned = { dir, facts: { ...facts, gitHead: registry.gitHead, matchesTarball: true } };
    check(pinned);
    return pinned;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** The pinned directory still holds the pinned bytes. Returns the CLI file inside it, which callers start directly. */
export function check(pinned) {
  const now = packageFacts(pinned.dir);
  if (Object.keys(now).some((key) => now[key] !== pinned.facts[key])) throw new Error("The CLI on disk differs from the pinned package");
  const cli = path.join(pinned.dir, json(path.join(pinned.dir, "package.json")).bin["agent-lyceum"]);
  return { cli, dir: pinned.dir, facts: pinned.facts };
}
export const readPin = (file) => check(json(file));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [stage, file] = process.argv.slice(2);
  if (stage === "pin") fs.writeFileSync(file, JSON.stringify(await pin(), null, 2) + "\n", { mode: 0o600 });
  else if (stage !== "check") throw new Error("Usage: node provenance.mjs pin|check <private pin file>");
  console.log(JSON.stringify(await readPin(file)));
}
