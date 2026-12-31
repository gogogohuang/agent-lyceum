import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProbeOptions } from "./doctor.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import type { VerifySettings } from "./schema.js";

export function gitReader(dir: string, probes: ProbeOptions = {}) {
  const env = Object.fromEntries(Object.entries(probes.env ?? process.env).filter(([k]) => !k.startsWith("GIT_")));
  const read = (...args: string[]) => {
    const r = spawnSync("git", ["-C", path.resolve(dir), ...args], {
      cwd: os.tmpdir(), env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }, timeout: probes.timeoutMs ?? 5000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    });
    return r.status === 0 ? r.stdout : null;
  };
  return { read, text: (...args: string[]) => read(...args)?.toString("utf8").replace(/\n$/, "") ?? null };
}

export const mismatch = "package.json does not match a readable committed manifest. Restore or commit it, detect again and reconfirm scripts and hooks.";

function committedManifest(commit: string, git: ReturnType<typeof gitReader>) {
  const entry = git.text("ls-tree", commit, "--", "package.json");
  if (entry === "") return { blob: null, scripts: {} as Record<string, unknown> };
  if (!entry?.startsWith("100")) return null;
  const blob = git.read("cat-file", "blob", commit + ":package.json");
  if (!blob) return null;
  return parseManifest(blob);
}

function parseManifest(blob: Buffer) {
  try {
    const pkg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob));
    const scripts = pkg?.scripts ?? {};
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg) || typeof scripts !== "object" || Array.isArray(scripts)) return null;
    return { blob, scripts: scripts as Record<string, unknown> };
  } catch {
    return null;
  }
}

export function readManifest(repo: string, commit: string, git: ReturnType<typeof gitReader>) {
  const manifest = committedManifest(commit, git);
  if (!manifest) return null;
  const { blob, scripts } = manifest;
  const file = path.join(repo, "package.json");
  if (!blob) return { matches: !fs.lstatSync(file, { throwIfNoEntry: false }), scripts };
  const current = readRegularFileCappedNoFollow(file, blob.length, { singleLink: true });
  return { matches: current.ok && !current.truncated && blob.equals(current.buf), scripts };
}

// The one list of scripts that setup registers and doctor suggests. A project
// with both spellings runs only typecheck. Receipts from releases before
// type-check was recognized are rebuilt with typeCheck off.
export function verificationScripts(scripts: Record<string, unknown>, typeCheck = true) {
  const usable = (name: string) => {
    const script = scripts[name];
    return typeof script === "string" && !!script.trim() && !script.includes("no test specified");
  };
  const type = usable("typecheck") || !typeCheck ? "typecheck" : "type-check";
  return [type, "lint", "test"].filter(usable).map(name => ({ name, run: name === "test" ? "npm test" : "npm run " + name }));
}

export function discoverCommands(repo: string, scripts: Record<string, unknown>, typeCheck = true) {
  return verificationScripts(scripts, typeCheck).map(({ name, run }) => {
    const lifecycle = Object.fromEntries(["pre" + name, name, "post" + name]
      .filter(key => typeof scripts[key] === "string").map(key => [key, scripts[key]]));
    return { name, run, scope: repo, source: "package.json#scripts." + name, lifecycle };
  });
}

export interface LocalApproval {
  project: string;
  dir: string;
  commit: string;
  tree: string;
  commonDir: string;
  digest: string;
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const invalid = "Local verification approval changed. Inspect the local commit and reconfirm scripts and hooks.";

function approvalFor(identity: Omit<LocalApproval, "digest">, commands: ReturnType<typeof discoverCommands>) {
  const digest = createHash("sha256").update(JSON.stringify({ ...identity, commands })).digest("hex");
  return { ...identity, digest };
}

// Reproduce the receipt, including the discovery rules used by older releases.
export function rebuildApproval(project: string, dir: string, commit: string, digest: string) {
  const source = rebuildSource(project, dir, commit, digest);
  return source && { approval: source.approval, commands: source.commands };
}

function rebuildSource(project: string, dir: string, commit: string, digest: string) {
  if (!oid.test(commit)) return null;
  const git = checkedRepo(dir);
  const common = git.text("rev-parse", "--path-format=absolute", "--git-common-dir");
  const tree = git.text("rev-parse", "--verify", commit + "^{tree}");
  if (!common || !tree || !oid.test(tree) || git.text("rev-parse", "--verify", commit + "^{commit}") !== commit) return null;
  const manifest = committedManifest(commit, git);
  if (!manifest) return null;
  const identity = { project, dir, commit, tree, commonDir: fs.realpathSync(common) };
  for (const typeCheck of [true, false]) {
    const commands = discoverCommands(dir, manifest.scripts, typeCheck);
    const approval = approvalFor(identity, commands);
    if (commands.length && approval.digest === digest) return { approval, commands, scripts: manifest.scripts };
  }
  return null;
}

export function priorCommands(previous: LocalApproval, project: string, dir: string) {
  const rebuilt = rebuildApproval(project, dir, previous.commit, previous.digest);
  return rebuilt && isDeepStrictEqual(previous, rebuilt.approval) ? rebuilt.commands : null;
}

// Read objects only through the registered repository, never through an agent's .git file.
function checkedRepo(dir: string) {
  // Workspace creation inherits the host environment. Refuse Git redirection
  // that would make it see a different repository than the clean reader.
  if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_INDEX_FILE", "GIT_REPLACE_REF_BASE"]
    .some(key => process.env[key] !== undefined)) throw new Error(invalid);
  const git = gitReader(dir);
  if (git.text("rev-parse", "--show-toplevel") !== dir ||
      git.text("for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/") !== "") throw new Error(invalid);
  return git;
}

// Absence is distinct from an empty file and from an unreadable object.
function committedNpmrc(git: ReturnType<typeof gitReader>, commit: string) {
  const entry = git.text("ls-tree", commit, "--", ".npmrc");
  if (entry === "") return undefined;
  return entry?.startsWith("100") ? git.read("cat-file", "blob", commit + ":.npmrc") : null;
}

function checkNpmrc(git: ReturnType<typeof gitReader>, commit: string, cwd: string) {
  // A new project npmrc can redirect the script shell even with identical scripts.
  const config = path.join(cwd, ".npmrc");
  const blob = committedNpmrc(git, commit);
  if (blob === undefined) {
    if (fs.lstatSync(config, { throwIfNoEntry: false })) throw new Error(invalid);
  } else {
    const file = readRegularFileCappedNoFollow(config, 1024 * 1024, { singleLink: true });
    if (!blob || !file.ok || file.truncated || !blob.equals(file.buf)) throw new Error(invalid);
  }
  return blob;
}

function inspect(project: string, dir: string, commit: string) {
  const git = checkedRepo(dir);
  if (!oid.test(commit) || git.text("rev-parse", "--verify", "HEAD^{commit}") !== commit) throw new Error(invalid);
  const tree = git.text("rev-parse", "--verify", commit + "^{tree}");
  const commonDir = git.text("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!tree || !oid.test(tree) || !commonDir) throw new Error(invalid);
  const npmrc = checkNpmrc(git, commit, dir);
  const manifest = readManifest(dir, commit, git);
  if (!manifest?.matches) throw new Error(mismatch);
  const commands = discoverCommands(dir, manifest.scripts);
  if (!commands.length) throw new Error(invalid);
  const identity = { project, dir, commit, tree, commonDir: fs.realpathSync(commonDir) };
  return { approval: approvalFor(identity, commands), commands, npmrc, scripts: manifest.scripts };
}

export function localApproval(project: string, dir: string, commit: string, expected: ReturnType<typeof discoverCommands>) {
  const { approval, commands } = inspect(project, dir, commit);
  if (!isDeepStrictEqual(commands, expected)) throw new Error(invalid);
  return approval;
}

export function checkLocalApproval(verify: VerifySettings, project: string, dir: string, cwd = dir) {
  const pin = verify.approval;
  if (!pin) throw new Error(invalid);
  const commands = cwd === dir ? currentCommands(pin, project, dir) : priorCommands(pin, project, dir);
  if (!commands || !isDeepStrictEqual(
    verify.commands.map(({ name, run, approvalDigest }) => ({ name, run, approvalDigest })),
    commands.map(({ name, run }) => ({ name, run, approvalDigest: pin.digest })),
  )) throw new Error(invalid);
  if (cwd === dir) return;
  checkNpmrc(gitReader(dir), pin.commit, cwd);
  const file = readRegularFileCappedNoFollow(path.join(cwd, "package.json"), 1024 * 1024, { singleLink: true });
  const manifest = file.ok && !file.truncated && parseManifest(file.buf);
  if (!manifest) throw new Error(mismatch);
  for (const { name, lifecycle } of commands) {
    for (const key of ["pre" + name, name, "post" + name]) {
      if (manifest.scripts[key] !== lifecycle[key]) throw new Error(mismatch);
    }
  }
}

function currentCommands(pin: LocalApproval, project: string, dir: string) {
  const { approval, commands } = inspect(project, dir, pin.commit);
  return isDeepStrictEqual(pin, approval) ? commands : null;
}

export function reuseCandidate(pin: LocalApproval, project: string, dir: string, head: string) {
  const source = rebuildSource(project, dir, pin.commit, pin.digest);
  if (!source || !isDeepStrictEqual(source.approval, pin)) throw new Error("Cannot reconstruct source approval");
  const { commands: previous } = source;
  const { approval, commands, npmrc, scripts } = inspect(project, dir, head);
  if (pin.commonDir !== approval.commonDir) throw new Error(invalid);
  const oldNpmrc = committedNpmrc(checkedRepo(dir), pin.commit);
  // Discovery prefers typecheck, but adding type-check still requires consent.
  const addedAlias = !Object.hasOwn(source.scripts, "type-check") && Object.hasOwn(scripts, "type-check");
  const malformedHook = commands.some(({ name }) => ["pre" + name, "post" + name].some(key =>
    [scripts, source.scripts].some(set => Object.hasOwn(set, key) && typeof set[key] !== "string")));
  if (addedAlias || malformedHook || !isDeepStrictEqual(previous, commands) ||
      oldNpmrc === null || !isDeepStrictEqual(oldNpmrc, npmrc)) {
    throw new Error("Local approval required. Compare commands, hooks and .npmrc with managed setup detect. Previous: " +
      JSON.stringify(previous.map(c => c.run)) + " New: " + JSON.stringify(commands.map(c => c.run)));
  }
  return { approval, commands };
}
