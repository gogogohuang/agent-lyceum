import { fault } from "./message-store.js";
import { agentGit, type AgentWorkspace } from "./worktree.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { atomicWrite, readRegularFileNoFollow } from "./fs-util.js";
import { scanVerificationEnvironment } from "./verification-environment.js";

const registry = "https://registry.npmjs.org/";
const directory = z.string().regex(/^(?:\.|[\w-]+(?:\/[\w-]+)*)$/);
const Policy = z.strictObject({
  manager: z.enum(["npm", "pnpm"]),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  pin: z.string().optional(),
  registry: z.literal(registry),
  directories: z.array(directory).nonempty(),
});
type Policy = z.infer<typeof Policy>;
type Tree = { cwd: string; workspace?: AgentWorkspace };
type Context = Tree & { home: string; policy: Policy };
const locks = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml" };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const digest = (v: unknown) => hash(JSON.stringify(v));
class Stop extends Error {}
function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Stop(reason);
}
function read(file: string) {
  return readRegularFileNoFollow(file)?.toString("utf8");
}
function git({ cwd, workspace }: Tree, ...args: string[]) {
  if (workspace) {
    const sub = path.relative(workspace.root, cwd);
    requireSafe(
      !sub.startsWith("..") && fs.realpathSync(cwd) === path.join(fs.realpathSync(workspace.root), sub),
      "Invalid worktree",
    );
    return agentGit(workspace, sub ? ["-C", sub, ...args] : args);
  }
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 << 20 });
}
function temporary<T>(fn: (tmp: string) => T) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-deps-"));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
function environment(tmp: string) {
  return {
    PATH: process.env.PATH?.split(path.delimiter)
      .filter((p) => path.isAbsolute(p))
      .join(path.delimiter),
    HOME: tmp,
    CI: "true",
    npm_config_registry: registry,
    npm_config_userconfig: "/dev/null",
    npm_config_globalconfig: path.join(tmp, "empty-config"),
    npm_config_ignore_scripts: "true",
    npm_config_fetch_retries: "0",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_manage_package_manager_versions: "false",
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_DEFAULT_TO_LATEST: "0",
    COREPACK_ENABLE_AUTO_PIN: "0",
    COREPACK_HOME:
      process.env.COREPACK_HOME ??
      path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "node/corepack"),
  };
}
function parsePin(manager: Policy["manager"], pin: string) {
  const match =
    /^(npm|pnpm)@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\+sha(224|256|384|512)\.([a-f0-9]+))?$/.exec(pin);
  requireSafe(
    match && match[1] === manager && (!match[3] || match[4]?.length === Number(match[3]) / 4),
    "Invalid package manager pin",
  );
  return match[2]!;
}
function invocation(manager: Policy["manager"], pin: string | undefined, args: string[]) {
  return pin?.includes("+") ? ["corepack", manager, ...args] : [manager, ...args];
}
function version(manager: Policy["manager"], pin?: string, installing = false) {
  const expected = pin === undefined ? undefined : parsePin(manager, pin);
  let commandPin = pin;
  if (pin?.includes("+")) {
    // Corepack can reuse a cached version without comparing its hash. Check
    // the host cache record before even invoking that version for a probe.
    const metadata = read(path.join(environment("").COREPACK_HOME, "v1", manager, expected!, ".corepack"));
    if (!metadata && manager === "npm" && !installing) commandPin = undefined;
    else
      requireSafe(
        metadata && JSON.parse(metadata).hash === pin.split("+")[1],
        "Corepack cache hash mismatch or missing",
      );
  }
  const result = temporary((tmp) => {
    if (commandPin) fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ packageManager: commandPin }));
    const [cmd, ...args] = invocation(manager, commandPin, ["--version"]);
    return spawnSync(cmd!, args, { cwd: tmp, env: environment(tmp), encoding: "utf8", timeout: 5000 });
  });
  requireSafe(
    result.status === 0 && /^\d+\.\d+\.\d+$/.test(result.stdout.trim()),
    "Package manager version unavailable",
  );
  const actual = result.stdout.trim();
  requireSafe(!expected || expected === actual, "Package manager version mismatch");
  return actual;
}
function execute(ctx: Context, tmp: string, preview: boolean, pin?: string) {
  const { manager } = ctx.policy;
  const args = preview
    ? ["install", manager === "npm" ? "--package-lock-only" : "--lockfile-only", "--ignore-scripts"]
    : manager === "npm"
      ? ["ci", "--ignore-scripts"]
      : ["install", "--frozen-lockfile", "--ignore-scripts"];
  const start = Date.now();
  const command = invocation(manager, pin, args);
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd: tmp,
    env: environment(tmp),
    shell: false,
    encoding: "utf8",
    timeout: 120000,
    killSignal: "SIGKILL",
    maxBuffer: 4 << 20,
  });
  fs.appendFileSync(
    path.join(ctx.home, "install.jsonl"),
    JSON.stringify({ command, exit: result.status, elapsedMs: Date.now() - start }) + "\n",
    { mode: 0o600 },
  );
  const output = result.stderr + " " + result.stdout;
  requireSafe(
    result.status === 0,
    /ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|OFFLINE|ENETUNREACH/i.test(output)
      ? "Offline or registry unavailable"
      : result.signal
        ? "Installation interrupted"
        : "Install failed: check lockfile mismatch or registry availability",
  );
}

const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const packageName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/;
function registrySpec(spec: string) {
  const range = /^[\w.*~^<>=+ |*-]+$/;
  if (!spec.startsWith("npm:")) return range.test(spec);
  const target = spec.slice(4);
  const at = target.lastIndexOf("@");
  return at <= 0 ? packageName.test(target) : packageName.test(target.slice(0, at)) && range.test(target.slice(at + 1));
}
function validateSpecs(data: Record<string, unknown>) {
  for (const section of sections) {
    const specs = data[section];
    if (specs === undefined) continue;
    for (const [name, spec] of Object.entries(z.record(z.string(), z.string()).parse(specs)))
      requireSafe(packageName.test(name) && registrySpec(spec), "Unsupported package or non-registry dependency");
  }
}
type LockedPackage = { version: string; name?: string; resolved?: string; integrity?: string };
const sourceError = "Registry or package source outside installation approval";

// pnpm 9 stores importer ranges and resolved versions separately. Snapshot
// references can include scoped aliases and nested peer suffixes.
function validatePnpmReferences(lock: Record<string, unknown>) {
  const record = z.record(z.string(), z.unknown());
  const reference = (v: unknown) =>
    requireSafe(
      typeof v === "string" &&
        /^[\w.@+()/-]+$/.test(v) &&
        !v.includes("..") &&
        !v.replace(/@[\w.-]+\//g, "").includes("/"),
      sourceError,
    );
  for (const group of ["importers", "packages", "snapshots"]) {
    for (const [key, entry] of Object.entries(record.parse(lock[group] ?? {}))) {
      if (group === "snapshots") reference(key);
      const item = record.parse(entry);
      if (item.version !== undefined) reference(item.version);
      for (const section of sections) {
        for (const [name, value] of Object.entries(record.parse(item[section] ?? {}))) {
          requireSafe(packageName.test(name), sourceError);
          if (typeof value === "string") {
            if (section === "peerDependencies") requireSafe(registrySpec(value), sourceError);
            else reference(value);
          } else {
            const dep = record.parse(value);
            requireSafe(typeof dep.specifier === "string" && registrySpec(dep.specifier), sourceError);
            reference(dep.version);
          }
        }
      }
    }
  }
}
function lockInfo(raw: string, policy: Policy) {
  const npm = policy.manager === "npm";
  const lock = npm ? JSON.parse(raw) : parse(raw, { maxAliasCount: 0 });
  requireSafe(
    npm
      ? [2, 3].includes(lock.lockfileVersion) && lock.packages?.[""]
      : String(lock.lockfileVersion) === "9.0" && lock.importers?.["."],
    "Missing or unsupported lockfile",
  );
  const packages: Record<string, LockedPackage> = Object.create(null);
  if (npm) validateSpecs(lock.packages[""]);
  else validatePnpmReferences(lock);
  for (const [key, value] of Object.entries(lock.packages ?? {})) {
    if (key === "") continue;
    const item = z.record(z.string(), z.unknown()).parse(value);
    const resolution = npm ? item : z.record(z.string(), z.unknown()).parse(item.resolution);
    const url = npm ? item.resolved : resolution.tarball;
    const integrity = resolution.integrity;
    const bundled = npm && item.inBundle === true && url === undefined && integrity === undefined;
    if (bundled) {
      // Only accept an embedded child under an actual locked parent.
      const parent = key.slice(0, key.lastIndexOf("/node_modules/"));
      requireSafe(key.includes("/node_modules/") && Object.hasOwn(lock.packages, parent), sourceError);
    }
    requireSafe(
      (bundled ||
        (((!npm && url === undefined) ||
          (typeof url === "string" && url.startsWith(policy.registry) && !/[?#\\\s]/.test(url))) &&
          typeof integrity === "string" &&
          /^sha(?:1|256|384|512)-[A-Za-z0-9+/=]+$/.test(integrity))) &&
        !resolution.directory &&
        !resolution.repo &&
        !resolution.type &&
        !item.link &&
        (npm || Object.keys(resolution).every((k) => k === "tarball" || k === "integrity")),
      sourceError,
    );
    const name = item.name;
    requireSafe(name === undefined || (typeof name === "string" && packageName.test(name)), "Invalid package name");
    const id = npm ? key : key.slice(0, key.lastIndexOf("@"));
    const v = npm ? String(item.version) : key.slice(key.lastIndexOf("@") + 1);
    requireSafe(
      npm
        ? id.startsWith("node_modules/") &&
            id
              .slice(13)
              .split("/node_modules/")
              .every((name) => packageName.test(name))
        : packageName.test(id),
      "Invalid lock package",
    );
    requireSafe(/^[\w.+-]+$/.test(v), "Invalid lock version");
    packages[key] = {
      version: v,
      ...(name !== undefined && { name }),
      ...(typeof url === "string" && { resolved: url }),
      ...(typeof integrity === "string" && { integrity }),
    };
    if (npm) validateSpecs(item);
  }
  if (!npm)
    requireSafe(
      !lock.patchedDependencies && !lock.overrides && Object.keys(lock.importers).length === 1,
      "Unsupported workspace lockfile",
    );
  return packages;
}
function ignored(ctx: Context, rel: string) {
  try {
    return !!git(ctx, "check-ignore", "--", rel + "/");
  } catch {
    return false;
  }
}
function inspect(ctx: Context, dir: string) {
  const { cwd, policy } = ctx;
  requireSafe(policy.directories.includes(directory.parse(dir)), "Directory outside installation approval");
  const root = path.join(cwd, dir);
  requireSafe(fs.realpathSync(root) === path.join(fs.realpathSync(cwd), dir), "Linked install directory");
  const modules = path.join(root, "node_modules");
  requireSafe(!dir.split("/").includes("node_modules"), "Invalid install directory");
  const stat = fs.lstatSync(modules, { throwIfNoEntry: false });
  requireSafe(!stat || stat.isDirectory(), "Linked or unsafe node_modules");
  const rel = path.relative(cwd, modules);
  requireSafe(!git(ctx, "ls-files", "--", rel) && ignored(ctx, rel), "node_modules must be ignored and untracked");
  for (const name of [
    ".npmrc",
    ".pnpmfile.cjs",
    "pnpm-workspace.yaml",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
  ]) {
    requireSafe(
      !fs.lstatSync(path.join(root, name), { throwIfNoEntry: false }),
      "Unsupported registry configuration or lockfile",
    );
  }
  const manifest = read(path.join(root, "package.json"));
  requireSafe(manifest, "Missing package.json");
  const data = JSON.parse(manifest);
  requireSafe(
    data.packageManager === undefined ||
      (typeof data.packageManager === "string" &&
        parsePin(policy.manager, data.packageManager) === policy.version &&
        data.packageManager === (policy.pin ?? policy.manager + "@" + policy.version)),
    "Package manager version mismatch",
  );
  requireSafe(
    !data.workspaces &&
      !data.overrides &&
      (!data.pnpm || Object.keys(data.pnpm).every((k) => k === "onlyBuiltDependencies")),
    "Unsupported dependency configuration",
  );
  validateSpecs(data);
  const lock = locks[policy.manager];
  const raw = read(path.join(root, lock));
  requireSafe(raw, "Missing " + lock);
  lockInfo(raw, policy);
  return { root, modules, lock, manifest, raw };
}

function stage<T>(
  ctx: Context,
  dir: string,
  candidate: string | undefined,
  preview: boolean,
  finish: (tmp: string, raw: string) => T,
) {
  const info = inspect(ctx, dir);
  requireSafe(
    version(ctx.policy.manager, ctx.policy.pin ?? ctx.policy.manager + "@" + ctx.policy.version, true) ===
      ctx.policy.version,
    "Package manager version changed",
  );
  const { manager, pin } = ctx.policy;
  return temporary((tmp) => {
    const raw = candidate ?? info.raw;
    lockInfo(raw, ctx.policy);
    if (!preview && ctx.policy.manager === "npm") {
      const data = JSON.parse(info.manifest);
      const locked = JSON.parse(raw).packages[""];
      for (const section of sections)
        requireSafe(isDeepStrictEqual(data[section] ?? {}, locked[section] ?? {}), "Manifest and lockfile mismatch");
    }
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      manager === "pnpm" || pin
        ? JSON.stringify({ ...JSON.parse(info.manifest), packageManager: pin ?? "pnpm@" + ctx.policy.version })
        : info.manifest,
    );
    fs.writeFileSync(path.join(tmp, info.lock), raw);
    execute(ctx, tmp, preview, pin);
    const result = read(path.join(tmp, info.lock));
    requireSafe(
      result &&
        (preview ||
          result === raw ||
          (ctx.policy.manager === "pnpm" &&
            isDeepStrictEqual(parse(raw, { maxAliasCount: 0 }), parse(result, { maxAliasCount: 0 })))),
      "Lockfile mismatch",
    );
    lockInfo(result, ctx.policy);
    requireSafe(isDeepStrictEqual(info, inspect(ctx, dir)), "Dependency inputs changed during install");
    return finish(tmp, preview ? result : raw);
  });
}

// The private install and backup may be on a different device from the
// worktree. Keep relative bin and pnpm links intact across the copy.
function moveModules(from: string, to: string) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    fs.mkdirSync(to);
    try {
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    } catch {
      fs.rmSync(to, { recursive: true, force: true });
      throw new Stop("Cross-device dependency copy failed");
    }
    fs.rmSync(from, { recursive: true, force: true });
  }
}

export function prepareDependencies(
  ctx: Context,
  dirs: string[],
  candidates: Record<string, string> = {},
  recheck?: () => void,
  guard?: () => void,
) {
  Policy.parse(ctx.policy);
  const marker = path.join(ctx.home, "install-incomplete.json");
  const pending = guard ? dirs : [...new Set([...z.array(directory).parse(JSON.parse(read(marker) ?? "[]")), ...dirs])];
  for (const dir of pending) inspect(ctx, dir);
  const authorizedLocks = new Set(
    Object.keys(candidates).map((dir) =>
      path.relative(ctx.workspace?.root ?? ctx.cwd, path.join(ctx.cwd, dir, locks[ctx.policy.manager])),
    ),
  );
  const status = () =>
    git(ctx, "status", "--porcelain", "-z", "--untracked-files=all")
      .split("\0")
      .filter((entry) => !authorizedLocks.has(entry.slice(3)))
      .join("\0");
  const before = status();
  for (const dir of pending) {
    if (!guard) atomicWrite(marker, JSON.stringify(pending));
    const { modules, root, lock } = inspect(ctx, dir);
    stage(ctx, dir, Object.hasOwn(candidates, dir) ? candidates[dir] : undefined, false, (tmp, raw) => {
      fault("dependencies:before-modules");
      guard?.();
      const installed = path.join(tmp, "node_modules");
      fs.mkdirSync(installed, { recursive: true });
      const backup = path.join(tmp, "previous-modules");
      const prior = fs.existsSync(modules);
      if (prior) moveModules(modules, backup);
      try {
        moveModules(installed, modules);
      } catch (e) {
        if (prior) moveModules(backup, modules);
        throw e;
      }
      if (prior) fs.rmSync(backup, { recursive: true, force: true });
      fault("dependencies:after-modules");
      if (Object.hasOwn(candidates, dir)) {
        fault("dependencies:before-lock");
        guard?.();
        // A killed write must not leave a deliverable temp file.
        const next = path.join(modules, ".lyceum-lock-" + randomUUID());
        fs.writeFileSync(next, raw, { flag: "wx" });
        try {
          fs.renameSync(next, path.join(root, lock));
          fault("dependencies:after-lock");
        } finally {
          fs.rmSync(next, { force: true });
        }
      }
    });
  }
  requireSafe(before === status(), "Installation changed git status");
  recheck?.();
  if (!guard) fs.rmSync(marker, { force: true });
}

// The snapshot and proposed lock live outside worker-writable paths. An approval
// covers the exact inputs and candidate bytes, including transitive resolutions.
interface SnapshotEntry {
  manifest?: string;
  pin?: string;
  direct: Record<string, string>;
  lock?: string;
  packages: Record<string, LockedPackage>;
  listingWarning?: string;
  ambiguous?: boolean;
  manager?: Policy["manager"];
}
type Snapshot = Record<string, SnapshotEntry>;
// Display only. Never pass these entries to the installer as validated sources.
// A workspace link or unsupported source must not hide other locked packages.
function reviewInventory(raw: string, manager: Policy["manager"]) {
  const packages: Record<string, LockedPackage> = Object.create(null);
  const listingWarning = "Full transitive listing unavailable. Inspect the lock diff manually before approval.";
  try {
    const npm = manager === "npm";
    const lock = npm ? JSON.parse(raw) : parse(raw, { maxAliasCount: 0 });
    const entries = z.record(z.string(), z.unknown()).parse(lock.packages);
    for (const [key, value] of Object.entries(entries)) {
      if (!key || !value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      const split = key.lastIndexOf("@");
      const version = npm ? item.version : key.slice(split + 1);
      const validKey = npm
        ? key.startsWith("node_modules/") &&
          key
            .slice(13)
            .split("/node_modules/")
            .every((n) => packageName.test(n))
        : split > 0 && packageName.test(key.slice(0, split));
      if (!validKey || typeof version !== "string" || !/^[\w.+-]+$/.test(version)) continue;
      const resolution = npm ? item : z.record(z.string(), z.unknown()).safeParse(item.resolution).data;
      const url = npm ? item.resolved : resolution?.tarball;
      const integrity = resolution?.integrity;
      packages[key] = {
        version,
        ...(typeof item.name === "string" && packageName.test(item.name) && { name: item.name }),
        ...(typeof url === "string" && { resolved: "sha256:" + hash(url) }),
        ...(typeof integrity === "string" && { integrity: "sha256:" + hash(integrity) }),
      };
    }
  } catch {
    // Unreadable inputs are explicitly marked on the corresponding side of the diff.
  }
  return { packages, listingWarning };
}
function snapshot(tree: Tree) {
  const { cwd } = tree;
  const result: Snapshot = Object.create(null);
  const files = git(
    tree,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "package.json",
    "*/package.json",
    "*lock.yaml",
    "*package-lock.json",
  );
  for (const dir of new Set(
    files
      .split("\0")
      .filter(Boolean)
      .map((f) => path.dirname(f)),
  )) {
    const root = path.join(cwd, dir);
    if (dir.split("/").includes("node_modules") || !fs.existsSync(root)) continue;
    requireSafe(fs.realpathSync(root) === path.join(fs.realpathSync(cwd), dir), "Linked dependency directory");
    const manifest = read(path.join(root, "package.json"));
    const direct: Record<string, string> = {};
    let pin: string | undefined;
    if (manifest) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(manifest);
      } catch {
        data = {};
      }
      if (data?.packageManager !== undefined)
        pin =
          typeof data.packageManager === "string" && /^[a-z]+@[\w.+-]+$/.test(data.packageManager)
            ? data.packageManager
            : "invalid";
      for (const section of sections)
        for (const [name, value] of Object.entries(data?.[section] ?? {})) {
          const safe =
            typeof value === "string" && (registrySpec(value) || /^workspace:[\d.*~^<>=+ |_-]+$/.test(value));
          direct[section + "." + (packageName.test(name) ? name : hash(name))] = safe
            ? value
            : "unsupported:" + digest(value);
        }
    }
    for (const manager of ["npm", "pnpm"] as const) {
      const raw = read(path.join(root, locks[manager]));
      if (raw === undefined) continue;
      const first = result[dir];
      if (first) {
        result[dir] = {
          direct,
          ambiguous: true,
          listingWarning: "Transitive listing unavailable for multiple lockfiles. Inspect both manually.",
          lock: digest([first.lock, hash(raw)]),
          packages: {},
        };
        continue;
      }
      try {
        const packages = lockInfo(raw, { manager, registry, version: "0.0.0", directories: [dir] });
        result[dir] = { direct, manager, packages, lock: hash(raw) };
      } catch {
        result[dir] = { direct, manager, ...reviewInventory(raw, manager), lock: hash(raw) };
      }
    }
    if (!result[dir] && manifest) result[dir] = { direct, packages: {} };
    if (result[dir] && manifest) {
      result[dir].manifest = hash(manifest);
      if (pin) result[dir].pin = pin;
    }
  }
  return result;
}
function diff<T>(a: Record<string, T> = {}, b: Record<string, T> = {}) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .sort()
    .filter((k) => !isDeepStrictEqual(a[k], b[k]))
    .map((name) => ({ name, from: a[name] ?? null, to: b[name] ?? null }));
}
interface Gate extends Tree {
  cwd: string;
  home: string;
  projectRoot: string;
  repo: string;
  commands: string[];
  output?: string[];
  repairing?: boolean;
}
interface Request {
  kind: "project" | "change";
  policy: Policy | null;
  inputs: string;
  changes: unknown[];
  nonce: string;
}
const requestPath = (home: string) => path.join(home, "dependency-request.json");
const approvalPath = (home: string) => path.join(home, "dependency-consent");
const policyPath = (root: string) => path.join(root, "dependency-install.json");
export function dependencyConsent(home: string, projectRoot: string, repo: string, approve?: string) {
  const raw = read(requestPath(home));
  requireSafe(raw, "No pending dependency approval");
  const request: Request = JSON.parse(raw);
  const policy = request.kind === "change" && request.policy === null ? null : Policy.parse(request.policy);
  const token = digest([fs.realpathSync(repo), home, request]);
  if (approve !== undefined) {
    requireSafe(approve === token, "Dependency approval changed");
    if (request.kind === "project") {
      atomicWrite(policyPath(projectRoot), JSON.stringify({ repo: fs.realpathSync(repo), policy }));
      fs.rmSync(requestPath(home));
    } else atomicWrite(approvalPath(home), token);
  }
  return { kind: request.kind, policy, changes: request.changes, token, approved: approve !== undefined };
}
function request(g: Gate, kind: Request["kind"], policy: Policy | null, inputs: string, changes: unknown[]) {
  const req: Request = { kind, policy, inputs, changes, nonce: randomUUID() };
  atomicWrite(requestPath(g.home), JSON.stringify(req));
  return (
    "Dependency " +
    kind +
    " approval required: " +
    JSON.stringify({ policy, changes }) +
    ". Inspect with status --dependencies before resume."
  );
}
// Inspect physical packages only. Never import an entry point or follow a
// workspace link to look for a build product.
function sameVerificationNode() {
  for (const dir of process.env.PATH?.split(path.delimiter) ?? []) {
    if (!path.isAbsolute(dir)) return false;
    const file = path.join(dir, "node");
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.realpathSync(file) === fs.realpathSync(process.execPath);
    } catch {
      // Keep looking as the shell does for non-executable PATH entries.
    }
  }
  return false;
}
type Target = { verified: boolean; platform: string; arch: string; abi: string; napi: number; libc: string };
function nodeTarget(): Target {
  const header =
    process.platform === "linux"
      ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      : null;
  return {
    verified: sameVerificationNode(),
    platform: process.platform,
    arch: process.arch,
    abi: process.versions.modules,
    napi: Number(process.versions.napi),
    libc: header ? (header.glibcVersionRuntime ? "glibc" : "musl") : "",
  };
}

// Only physical files inside this package can satisfy its declarations.
function safeRelative(file: string) {
  return /^(?:\.\/)?[\w@+-][\w@+./-]{0,199}$/.test(file) && !file.split("/").includes("..");
}
function localFile(root: string, relative: string) {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) return;
  const file = path.resolve(root, relative);
  try {
    if (
      file.startsWith(root + path.sep) &&
      fs.realpathSync(file) === path.join(fs.realpathSync(root), relative) &&
      fs.statSync(file).isFile()
    )
      return file;
  } catch {
    return;
  }
}
function source(root: string, relative: string) {
  const file = localFile(root, relative);
  return file && fs.statSync(file).size <= 1024 * 1024 ? (read(file) ?? "") : "";
}

// Bounded static evidence, never dlopen. Unknown formats remain unverified.
function compatible(file: string, target: Target, tagged: boolean) {
  if (!target.verified) return false;
  const { arch, platform, abi, libc } = target;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const size = fs.fstatSync(fd).size;
    const overlap = 64;
    const buf = Buffer.alloc(Math.min(size, 256 * 1024 + overlap));
    let length = fs.readSync(fd, buf);
    if (length < 32) return false;
    if (platform === "darwin") {
      const cpu = arch === "arm64" ? 0x100000c : arch === "x64" ? 0x1000007 : -1;
      if (buf.readUInt32BE() === 0xcafebabe) {
        const count = buf.readUInt32BE(4);
        if (
          count > 32 ||
          8 + count * 20 > length ||
          !Array.from({ length: count }, (_, i) => buf.readUInt32BE(8 + 20 * i)).includes(cpu)
        )
          return false;
      } else if (buf.readUInt32LE() !== 0xfeedfacf || buf.readUInt32LE(4) !== cpu) return false;
    } else if (platform === "linux") {
      const machine = arch === "arm64" ? 183 : arch === "x64" ? 62 : -1;
      if (buf.readUInt32BE() !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1 || buf.readUInt16LE(18) !== machine)
        return false;
    } else return false;
    // Keep enough overlap for a split registration symbol (including ABI digits).
    // A later ABI or libc mismatch must still veto earlier positive evidence.
    let supported = tagged;
    let consumed = length;
    while (true) {
      const chunk = buf.subarray(0, length);
      if (platform === "linux" && chunk.includes(libc === "glibc" ? "ld-musl-" : "GLIBC_")) return false;
      if (chunk.includes("napi_register_module_v1")) supported = true;
      if (chunk.includes("node_register_module_v")) {
        for (const match of chunk.toString("latin1").matchAll(/node_register_module_v(\d+)/g)) {
          if (match.index + match[0].length === length && consumed < size && match[1]!.length <= abi.length) continue;
          if (match[1] !== abi) return false;
          supported = true;
        }
      }
      if (consumed === size) return supported;
      const carry = Math.min(overlap, length);
      buf.copy(buf, 0, length - carry, length);
      const read = fs.readSync(fd, buf, carry, Math.min(buf.length - carry, size - consumed), null);
      if (!read) return false;
      consumed += read;
      length = carry + read;
    }
  } finally {
    fs.closeSync(fd);
  }
}

type Addon = {
  napi?: { binaryName?: string; packageName?: string };
  binary?: { module_path?: string; module_name?: string; napi_versions?: number[] };
  optionalDependencies?: Record<string, string>;
};
function nativeEvidence(
  root: string,
  modules: string,
  name: string,
  data: Addon,
  target: Target,
  builder: string,
  loader: string | undefined,
  required: boolean,
  bins: string[],
) {
  const { platform, arch, abi, napi, libc } = target;
  const stem = path.basename(name);
  if (!target.verified) return "unknown verification Node target";
  let uncertain = false;
  function check(dir: string, relative: string, tagged = false) {
    const file = localFile(dir, relative);
    if (file && compatible(file, target, tagged)) return true;
    if (file || path.isAbsolute(relative) || relative.split("/").includes("..")) uncertain = true;
    return false;
  }
  const executable = (dir: string, relative: string) => {
    const file = localFile(dir, relative);
    return file && fs.statSync(file).mode & 0o111 && compatible(file, target, true);
  };
  const failure = (file: string) =>
    (uncertain || !required ? "unknown native target, architecture or ABI" : "missing native build") +
    " at " +
    (safeRelative(file) ? file : "invalid package path");
  const gyp = source(root, "binding.gyp");
  const names = [...gyp.matchAll(/["']target_name["']\s*:\s*["']([\w.-]+)["']/g)].map((m) => m[1]!);
  if (!names.length) names.push(stem);

  // Only a declared napi-rs binding establishes this layout. Never parse a loader.
  if (loader) {
    const tag = platform + "-" + arch;
    const suffix = platform === "linux" ? tag + "-" + (libc === "glibc" ? "gnu" : libc) : tag;
    const local = loader + "." + suffix + ".node";
    if (check(root, local) || (platform === "darwin" && check(root, loader + ".darwin-universal.node"))) return;
    return optionalBinding() ? undefined : failure(local);
  }
  const binary = data.binary;
  if (binary?.module_path || binary?.module_name) {
    if (
      typeof binary.module_path !== "string" ||
      typeof binary.module_name !== "string" ||
      !/^[\w.-]+$/.test(binary.module_name)
    )
      return "unknown binary declaration";
    const version = Array.isArray(binary.napi_versions)
      ? Math.max(...binary.napi_versions.filter((n) => Number.isInteger(n) && n > 0 && n <= napi))
      : 0;
    if (version < 0) return "unknown compatible N-API version";
    const tags: Record<string, string> = {
      platform,
      arch,
      libc,
      node_abi: "node-v" + abi,
      ...(version && { napi_build_version: String(version) }),
      napi_version: String(napi),
    };
    const dir = binary.module_path.replace(/\{(\w+)\}/g, (key, tag) => (Object.hasOwn(tags, tag) ? tags[tag]! : key));
    if (/[{}]/.test(dir)) return "unknown binary path template";
    return check(
      root,
      dir + "/" + binary.module_name + ".node",
      /\{(?:node_abi|napi_build_version)\}/.test(binary.module_path),
    )
      ? undefined
      : failure(dir + "/" + binary.module_name + ".node");
  }
  if (bins.length && bins.every((bin) => executable(root, bin))) return;
  const config = source(root, "build/config.gypi");
  const builtAbi = config.match(/["']node_module_version["']\s*:\s*["']?(\d+)/)?.[1];
  const builtArch = config.match(/["']target_arch["']\s*:\s*["'](\w+)/)?.[1];
  if (
    (!builtArch || builtArch === arch) &&
    (!builtAbi || builtAbi === abi) &&
    names.every((n) => check(root, "build/Release/" + n + ".node", builtAbi === abi))
  )
    return;
  const base = path.join(root, "prebuilds");
  if (fs.lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) {
    for (const dir of fs.readdirSync(base, { withFileTypes: true })) {
      if (
        !dir.isDirectory() ||
        !dir.name.startsWith(platform + "-") ||
        !dir.name
          .slice(platform.length + 1)
          .split("+")
          .includes(arch)
      )
        continue;
      for (const file of fs.readdirSync(path.join(base, dir.name))) {
        const tags = file.split(".");
        if (tags.pop() !== "node") continue;
        const first = tags.shift();
        if (!first || !(names.includes(first) || (first === "node" && /node-gyp-build/.test(builder)))) continue;
        if (!tags.every((t) => t === "napi" || t === "abi" + abi || (libc && t === libc))) continue;
        if (check(root, "prebuilds/" + dir.name + "/" + file, tags.includes("napi") || tags.includes("abi" + abi)))
          return;
      }
    }
  }
  return optionalBinding() ? undefined : failure(bins.length ? "bin/" + stem : "build/Release/" + names[0] + ".node");
  function optionalBinding() {
    for (const dep of Object.keys(data.optionalDependencies ?? {})) {
      if (loader && !dep.startsWith((data.napi?.packageName ?? name) + "-")) continue;
      if (bins.length && !dep.startsWith("@esbuild/")) continue;
      const tokens = dep.split(/[-/]/);
      if (
        !packageName.test(dep) ||
        !tokens.includes(platform) ||
        !tokens.includes(arch) ||
        tokens.some((t) => (t === "musl" && libc !== "musl") || (["gnu", "glibc"].includes(t) && libc !== "glibc"))
      )
        continue;
      for (
        let parent = root;
        parent === modules || parent.startsWith(modules + path.sep);
        parent = path.dirname(parent)
      ) {
        const candidate = path.join(parent === modules ? modules : path.join(parent, "node_modules"), dep);
        if (!fs.existsSync(candidate)) continue;
        const dir = fs.realpathSync(candidate);
        if (!dir.startsWith(fs.realpathSync(modules) + path.sep)) continue;
        const raw = source(dir, "package.json");
        const meta = raw ? JSON.parse(raw) : {};
        const version = data.optionalDependencies?.[dep] ?? "";
        if (
          (meta.name && meta.name !== dep) ||
          (meta.version && /^\d+\.\d+\.\d+$/.test(version) && version !== meta.version) ||
          (meta.os && !meta.os.includes(platform)) ||
          (meta.cpu && !meta.cpu.includes(arch)) ||
          (meta.libc && !meta.libc.includes(libc))
        )
          continue;
        if (packageEntries(dir, meta, "static").roots.some((file) => file.endsWith(".node") && check(dir, file))) return true;
        for (const product of loader ? [loader] : names) {
          const targets = exportTargets(meta.exports, "./" + product + ".node", "static");
          if (targets.some((file) => file.endsWith(".node") && check(dir, file))) return true;
        }
        // A napi-rs alternative must identify its own native entry.
        if (loader) continue;
        if (names.some((n) => check(dir, n + ".node") || check(dir, "bin/" + n + ".node"))) return true;
        if (bins.length && executable(dir, "bin/" + stem)) return true;
      }
    }
    return false;
  }
}
type PackageIdentity = { file: string; identity: string; name: string; customBehavior?: "unknown" };
type Evidence = PackageIdentity & { reason: string };
type LoadMode = "import" | "require";

// Resolve declarations before touching disk. A missing file never selects a
// later condition or array element. Undefined means no applicable condition,
// null blocks fallback in an object (arrays can still try another target).
function rootTarget(value: unknown, mode: LoadMode): string | null | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    let result: null | undefined = value.length ? undefined : null;
    for (const item of value) {
      const candidate = rootTarget(item, mode);
      if (typeof candidate === "string" && candidate.startsWith("./") &&
          !candidate.split("/").slice(1).some((part) => /^(?:\.{1,2}|node_modules)$/i.test(part))) return candidate;
      if (candidate !== undefined) result = null;
    }
    return result;
  }
  if (Object.keys(value).some((key) => key.startsWith(".") || /^\d+$/.test(key))) return null;
  for (const [key, item] of Object.entries(value)) {
    if (key === mode || key === "node" || key === "default" || key === "node-addons" ||
        (key === "module-sync" && process.features.require_module)) {
      const selected = rootTarget(item, mode);
      if (selected !== undefined) return selected;
    }
  }
}

// Without exports, Node tries main as a file, then a directory, then
// the package index. Keep the actual selected filename for ABI and L3 checks.
function legacyMain(root: string, main: string) {
  if (path.isAbsolute(main) || main.split(/[\\/]/).includes("..") || main.includes("*")) return main;
  const extensions = [".js", ".json", ".node"];
  const candidates = [
    ...(!main.endsWith("/") && main !== "." ? [main, ...extensions.map((ext) => main + ext)] : []),
    ...extensions.map((ext) => path.join(main, "index" + ext)),
    ...extensions.map((ext) => "index" + ext),
  ];
  for (const file of candidates) {
    if (localFile(root, file)) return path.normalize(file);
    // An existing unsafe entry cannot be replaced by an unrelated fallback.
    if (fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isSymbolicLink()) return file;
  }
  return main === "." || main === "./" ? "index.js" : main;
}

function exportTargets(exports: unknown, key: string, mode: LoadMode | "static" | "either") {
  let value = exports;
  if (exports && typeof exports === "object" && !Array.isArray(exports) &&
      Object.keys(exports).some((k) => k.startsWith("."))) {
    if (!Object.keys(exports).every((k) => k.startsWith("."))) return [];
    value = Reflect.get(exports, key);
  } else if (key !== ".") return [];
  const roots = new Set<string>();
  for (const kind of ["import", "require"] as const) {
    if ((mode === "import" || mode === "require") && kind !== mode) continue;
    const target = rootTarget(value, kind);
    if (target?.startsWith("./") && safeRelative(target) && !/\.d\.[cm]?ts$/.test(target) &&
        !target.split("/").slice(1).some((part) => !part || /^(?:\.|node_modules)$/i.test(part))) roots.add(target);
  }
  return [...roots];
}

function packageEntries(root: string, meta: Record<string, unknown>, mode: LoadMode | "static" | "either") {
  const bins = (typeof meta.bin === "string" ? [meta.bin] : Object.values(meta.bin ?? {}))
    .filter((v): v is string => typeof v === "string");
  if (meta.exports != null) return { bins, roots: exportTargets(meta.exports, ".", mode) };
  const main = meta.main ?? (mode === "static" ? undefined : "index.js");
  return { bins, roots: typeof main === "string" && main ? [legacyMain(root, main)] : [] };
}

function scriptEvidence(modules: string, previous: PackageIdentity[] = []) {
  const identities = new Map(previous.map((p) => [p.file, p]));
  const target = nodeTarget();
  if (fs.existsSync(path.join(modules, ".bin/node"))) target.verified = false;
  const issues: Evidence[] = [];
  const seen = new Map<string, string>();
  const real = fs.realpathSync(modules) + path.sep;
  function present(file: string) {
    try {
      return fs.realpathSync(file).startsWith(real) && fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }
  function directories(root: string) {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(root, e.name));
  }
  function inspectPackage(root: string) {
    const pkg = path.join(root, "package.json");
    if (!present(pkg)) return;
    const raw = read(pkg);
    if (!raw) return;
    const data = JSON.parse(raw);
    const file = path.relative(modules, pkg);
    const name = typeof data.name === "string" && packageName.test(data.name) ? data.name : "unknown";
    const identity = hash(raw);
    seen.set(file, identity);
    const report = (reason: string) => issues.push({ file, name, identity, reason });
    const scripts = data.scripts ?? {};
    const native = present(path.join(root, "binding.gyp"));
    const lifecycle = scripts.preinstall || scripts.install || scripts.postinstall;
    const loader = data.napi?.binaryName;
    const esbuild = name === "esbuild" && data.bin?.esbuild === "bin/esbuild" && data.optionalDependencies;
    const { roots, bins } = packageEntries(root, data, "static");
    const available = roots.filter((file) => localFile(root, file));
    const nativeEntry = available.length > 0 && available.every((file) => file.endsWith(".node"));
    const product = data.binary?.module_path || data.binary?.module_name;
    const monitored = native || lifecycle || product || loader || nativeEntry || name === "fsevents" || esbuild;
    if (monitored && !identities.has(file))
      identities.set(file, { file, name, identity, ...(lifecycle && { customBehavior: "unknown" as const }) });
    const absent = bins.find((bin) => !localFile(root, bin)) ?? (!available.length && roots[0]);
    if (absent) {
      report("missing main, exports or bin at " + (safeRelative(absent) ? absent : "invalid package path"));
      return;
    }
    if (!monitored) return;
    const implicit = native && !scripts.preinstall && !scripts.install && data.gypfile !== false;
    const builder = [scripts.preinstall, scripts.install, scripts.postinstall].join(" ");
    const known = [scripts.preinstall, scripts.install, scripts.postinstall].some(
      (command) =>
        typeof command === "string" &&
        /^(?:node-gyp(?:-build)?|node-pre-gyp|prebuild-install)(?:\s|$)/.test(command.trim()),
    );
    const declared = nativeEntry ? available :
      name === "fsevents" && data.files?.includes("fsevents.node") ? ["fsevents.node"] : [];
    if (declared.length) {
      for (const file of declared) {
        const addon = localFile(root, file);
        if (addon && compatible(addon, target, false)) return;
      }
      const file = declared[0]!;
      report(
        (localFile(root, file) ? "unknown native entry ABI or architecture" : "missing native entry") +
          " at " + (safeRelative(file) ? file : "invalid package path"),
      );
      return;
    }
    const binding = typeof loader === "string" && /^[\w-]+$/.test(loader) ? loader : undefined;
    const explicitTarget =
      native && data.gypfile === true && /["']target_name["']\s*:/.test(source(root, "binding.gyp"));
    if (implicit || known || product || binding || esbuild || explicitTarget) {
      const reason = nativeEvidence(
        root,
        modules,
        name,
        data,
        target,
        builder,
        binding,
        Boolean(implicit || known || product || binding || esbuild),
        esbuild ? bins : [],
      );
      if (reason) report(reason);
    }
  }
  function walk(dir: string) {
    for (const child of directories(dir)) {
      if (path.basename(child).startsWith(".")) continue;
      for (const root of path.basename(child).startsWith("@") ? directories(child) : [child]) {
        inspectPackage(root);
        walk(path.join(root, "node_modules"));
      }
    }
  }
  walk(modules);
  for (const store of directories(path.join(modules, ".pnpm"))) walk(path.join(store, "node_modules"));
  for (const prior of previous) {
    if (seen.get(prior.file) !== prior.identity) {
      const index = issues.findIndex((i) => i.file === prior.file);
      if (index !== -1) issues.splice(index, 1);
      issues.push({ ...prior, reason: "unknown package identity after repair" });
    }
  }
  return { issues, packages: [...identities.values()] };
}

type Phase = "pending" | "installing" | "checking" | "manual" | "ready";
interface Progress {
  phase: Phase;
  input: string;
  target: string;
  packages?: PackageIdentity[];
}
interface Plan {
  base: string;
  grant: string;
  original: Snapshot;
  candidates: Record<string, string>;
  dirs: string[];
  changes: unknown[];
}
type Journal = {
  plan?: Plan;
  progress: Record<string, Progress>;
  previous?: Snapshot;
  checked?: { snapshot: string; output: string[]; plan: string };
};
function difference(old: Snapshot, current: Snapshot) {
  return [...new Set([...Object.keys(old), ...Object.keys(current)])].sort().filter((d) => {
    const a = old[d],
      b = current[d];
    return (
      a?.lock !== b?.lock ||
      a?.manager !== b?.manager ||
      a?.pin !== b?.pin ||
      !isDeepStrictEqual(a?.direct ?? {}, b?.direct ?? {})
    );
  });
}
function describeChange(dir: string, a: SnapshotEntry | undefined, b: SnapshotEntry | undefined, install: boolean) {
  const locked = diff(a?.packages, b?.packages);
  const incomplete = a?.listingWarning || b?.listingWarning;
  return {
    dir,
    action: !b ? "remove" : !a ? "add" : "change",
    install,
    direct: diff(a?.direct, b?.direct),
    locked: incomplete && !locked.length ? null : locked,
    ...(incomplete && { listingWarning: { before: a?.listingWarning, after: b?.listingWarning } }),
    before: a?.lock,
    after: b?.lock,
    previousPin: a?.pin,
    pin: b?.pin,
  };
}
function outputEntry(plan: Plan, dir: string, policy: Policy | null) {
  const entry = plan.original[dir];
  if (!Object.hasOwn(plan.candidates, dir)) return entry;
  requireSafe(entry && policy, "Missing approved installation inputs");
  const raw = plan.candidates[dir]!;
  return { ...entry, lock: hash(raw), packages: lockInfo(raw, policy) };
}
// Only an interrupted publication can leave either approved lock on disk.
// Reading the journal changes object prototypes, so compare serialized bytes.
function matches(plan: Plan, progress: Journal["progress"], current: Snapshot) {
  if (Object.keys(plan.original).length !== Object.keys(current).length) return false;
  return Object.keys(plan.original).every((dir) => {
    if (!current[dir]) return false;
    const actual = digest(current[dir]);
    const state = progress[dir];
    if (!state) return actual === digest(plan.original[dir]);
    switch (state.phase) {
      case "pending":
        return actual === state.input;
      case "installing":
        return actual === state.input || actual === state.target;
      default:
        return actual === state.target;
    }
  });
}
function preflight(g: Gate) {
  return scanVerificationEnvironment(g.cwd, g.commands).filter((f) => f.status === "missing");
}
function proposedPolicy(g: Gate, current: Snapshot, needed: string[], prior: Policy | null) {
  if (!needed.length) return prior;
  for (const dir of needed) {
    requireSafe(!current[dir]?.ambiguous, "Ambiguous package manager: " + dir);
    requireSafe(current[dir]?.manager, "Missing package lockfile: " + dir);
  }
  const manager = current[needed[0]!]!.manager!;
  requireSafe(
    needed.every((d) => current[d]?.manager === manager),
    "Mixed package managers need separate approval",
  );
  const directories = [...new Set([...(prior?.manager === manager ? prior.directories : []), ...needed])].sort();
  const pins = new Set([".", ...directories].map((d) => current[d]?.pin).filter((p): p is string => p !== undefined));
  requireSafe(pins.size <= 1, "Conflicting package manager pins");
  const pin = [...pins][0];
  const installed = version(manager, pin);
  const proposed = Policy.parse({ manager, version: installed, registry, directories, ...(pin && { pin }) });
  for (const dir of needed) inspect({ ...g, policy: proposed }, dir);
  return proposed;
}

function buildPlan(
  g: Gate,
  policy: Policy | null,
  old: Snapshot,
  current: Snapshot,
  changed: string[],
  needed: string[],
  grant: string,
  progress: Journal["progress"],
) {
  const plan: Plan = {
    base: digest(old),
    grant,
    original: current,
    dirs: needed,
    candidates: Object.create(null),
    changes: [],
  };
  for (const dir of changed) {
    const install = needed.includes(dir);
    if (
      install &&
      current[dir]!.lock === old[dir]?.lock &&
      !isDeepStrictEqual(current[dir]!.direct, old[dir]?.direct)
    ) {
      requireSafe(policy, "Missing installation authorization");
      plan.candidates[dir] = stage({ ...g, policy }, dir, undefined, true, (_, raw) => raw);
    }
    plan.changes.push(describeChange(dir, old[dir], outputEntry(plan, dir, policy), install));
  }
  const next: Journal["progress"] = Object.create(null);
  for (const dir of needed) {
    const input = digest(current[dir]);
    const target = digest(outputEntry(plan, dir, policy));
    const prev = progress[dir];
    next[dir] =
      prev && prev.target === target && input === target && prev.phase !== "pending"
        ? prev
        : { phase: "pending", input, target };
  }
  return { plan, next };
}

function prepareDirectory(
  g: Gate,
  policy: Policy,
  dir: string,
  active: Plan,
  state: Progress,
  assertCurrent: () => void,
  save: () => void,
) {
  const ctx = { ...g, policy };
  const { modules } = inspect(ctx, dir);
  if (!fs.existsSync(modules) || state.phase === "pending" || state.phase === "installing") {
    assertCurrent();
    state.phase = "installing";
    delete state.packages;
    save();
    const candidate = Object.hasOwn(active.candidates, dir) ? { [dir]: active.candidates[dir]! } : {};
    prepareDependencies(ctx, [dir], candidate, undefined, assertCurrent);
    fault("dependencies:before-progress");
    state.phase = "checking";
    save();
    fault("dependencies:after-progress");
  }
  assertCurrent();
  const { issues, packages } = scriptEvidence(modules, state.packages);
  state.packages = packages;
  const absent = preflight(g).filter((f) => f.installDir === dir);
  if (issues.length || absent.length) {
    state.phase = "manual";
    save();
    const names = issues.map((i) => i.name + " (" + i.reason + ")").join(", ");
    throw new Stop(
      (names
        ? "Install scripts may be required (disabled): " + names
        : "Dependency preflight still missing: " + absent.map((f) => f.reason).join(", ")) +
        " in " +
        dir +
        ". Repair the same locked version and resume, or revert the change.",
    );
  }
  state.phase = "ready";
  save();
}

function reconcile(g: Gate) {
  const { home } = g;
  const baseline = path.join(home, "dependency-baseline.json");
  const journalFile = path.join(home, "dependency-progress.json");
  const marker = path.join(home, "install-incomplete.json");
  const journal: Journal = JSON.parse(read(journalFile) ?? '{"progress":{}}');
  journal.progress = Object.assign(Object.create(null), journal.progress);
  const save = () => atomicWrite(journalFile, JSON.stringify(journal));
  const clear = () => {
    for (const file of [requestPath(home), approvalPath(home)]) fs.rmSync(file, { force: true });
  };
  const current = snapshot(g);
  const saved = read(baseline);
  if (!saved) atomicWrite(baseline, JSON.stringify(current));
  // Publishing the baseline and consuming the ready claim are separate commits.
  // Until consumption, compare against the pre-publication inputs, even when
  // policy drift requires replacing the plan or a manual repair needs rechecking.
  const published: Snapshot = saved ? JSON.parse(saved) : current;
  const output = g.output ?? [];
  if (journal.checked?.output.length && !isDeepStrictEqual(journal.checked.output, output)) {
    requireSafe(!output.some((id) => journal.checked!.output.includes(id)), "Pending dependency delivery changed");
    clear();
    delete journal.previous;
    delete journal.plan;
    delete journal.checked;
    journal.progress = Object.create(null);
    save();
  }
  const old: Snapshot = Object.assign(Object.create(null), journal.previous ?? published);
  const changed = difference(old, current);
  const missing = () => preflight(g).map((f) => directory.parse(f.installDir));
  const gaps = missing();
  if (g.repairing && !changed.length && gaps.length)
    throw new Stop("Missing dependency during repair. Restore the locked installation before resume.");
  const legacy = z.array(directory).parse(JSON.parse(read(marker) ?? "[]"));
  const grantFile = policyPath(g.projectRoot);
  const grantRaw = read(grantFile);
  const stored = JSON.parse(grantRaw ?? "null");
  const parsed = Policy.safeParse(stored?.policy);
  const prior = stored?.repo === fs.realpathSync(g.repo) && parsed.success ? parsed.data : null;
  const grant = digest([nodeTarget(), grantRaw, g.commands, fs.realpathSync(g.repo), home]);
  const base = digest(old);
  const progress = journal.progress;
  // A repaired package can disappear or become incompatible after publication.
  // Recheck without scheduling a fresh install for an intact directory.
  const inventory = path.join(home, "dependency-inventory.json");
  const monitored: Record<string, Pick<Progress, "target" | "packages">> = Object.assign(
    Object.create(null),
    JSON.parse(read(inventory) ?? "{}"),
  );
  for (const [dir, state] of Object.entries(monitored)) {
    if (state.target !== digest(current[dir] ?? null) || !prior?.directories.includes(dir)) {
      delete monitored[dir];
    } else if (!journal.plan && !progress[dir]) {
      const { modules } = inspect({ ...g, policy: prior }, dir);
      if (fs.existsSync(modules)) {
        const evidence = scriptEvidence(modules, state.packages);
        if (evidence.issues.length) progress[dir] = { phase: "checking", input: state.target, ...state };
        else state.packages = evidence.packages;
      }
    }
  }
  let plan = journal.plan;
  if (
    plan &&
    (plan.grant !== grant ||
      plan.base !== base ||
      !matches(plan, progress, current) ||
      gaps.some((d) => !plan!.dirs.includes(d)))
  ) {
    clear();
    delete journal.plan;
    delete journal.checked;
    plan = undefined;
    save();
  }
  const retry = Object.keys(progress).filter((d) => current[d] && progress[d]!.phase !== "pending");
  const needed =
    plan?.dirs ??
    [
      ...new Set([
        ...gaps,
        ...legacy.filter((d) => current[d]),
        ...retry,
        ...changed.filter((d) => current[d] && prior?.directories.includes(d)),
      ]),
    ].sort();
  if (!needed.length && !changed.length && !plan) {
    if (!g.repairing) clear();
    if (Object.keys(monitored).length) atomicWrite(inventory, JSON.stringify(monitored));
    fs.rmSync(marker, { force: true });
    if (journal.previous || Object.keys(progress).length) {
      if (journal.previous) atomicWrite(baseline, JSON.stringify(current));
      delete journal.previous;
      delete journal.checked;
      journal.progress = {};
      save();
    }
    return;
  }
  const policy = proposedPolicy(g, current, needed, prior);
  if (policy && !isDeepStrictEqual(prior, policy)) {
    clear();
    delete journal.plan;
    delete journal.checked;
    save();
    return request(g, "project", policy, digest(current), []);
  }
  if (!plan) {
    clear();
    const proposal = buildPlan(g, policy, old, current, changed, needed, grant, progress);
    plan = proposal.plan;
    journal.progress = proposal.next;
    journal.plan = plan;
    delete journal.checked;
    save();
  }
  const active = plan;
  const assertCurrent = () => {
    requireSafe(
      read(grantFile) === grantRaw && matches(active, journal.progress, snapshot(g)),
      "Dependency inputs changed; preview again",
    );
  };
  assertCurrent();
  const alreadyChecked =
    journal.checked?.plan === digest(active) &&
    journal.checked.snapshot === digest(current) &&
    isDeepStrictEqual(journal.checked.output, output);
  if (active.changes.length && !alreadyChecked) {
    const raw = read(requestPath(home));
    const req: Request | undefined = raw ? JSON.parse(raw) : undefined;
    const inputs = digest(active);
    if (
      req?.kind !== "change" ||
      req.inputs !== inputs ||
      digest(req.changes) !== digest(active.changes) ||
      !isDeepStrictEqual(req.policy, policy)
    )
      return request(g, "change", policy, inputs, active.changes);
    if (read(approvalPath(home)) !== dependencyConsent(home, g.projectRoot, g.repo).token)
      return "Dependency change approval required: " + JSON.stringify(active.changes);
  }
  for (const dir of active.dirs) {
    requireSafe(policy, "Missing installation authorization");
    prepareDirectory(g, policy, dir, active, journal.progress[dir]!, assertCurrent, save);
  }
  assertCurrent();
  requireSafe(!missing().length, "Dependency preflight still reports missing packages after installation");
  const final = snapshot(g);
  requireSafe(matches(active, journal.progress, final), "Dependency inputs changed");
  for (const dir of active.dirs) {
    const { target, packages } = journal.progress[dir]!;
    monitored[dir] = { target, packages };
  }
  atomicWrite(inventory, JSON.stringify(monitored));
  journal.previous = old;
  journal.checked = { snapshot: digest(final), output, plan: digest(active) };
  save();
  fault("dependencies:checked");
  assertCurrent();
  atomicWrite(baseline, JSON.stringify(final));
  clear();
  fs.rmSync(marker, { force: true });
  if (output.length) return;
  delete journal.previous;
  delete journal.checked;
  delete journal.plan;
  journal.progress = {};
  save();
}

export function dependencyGate(g: Gate, _initial: boolean): string | undefined {
  try {
    return reconcile(g);
  } catch (e) {
    return e instanceof Stop ? e.message : "Cannot safely validate dependency files or installation";
  }
}

// The failed process supplies a hint, never a command or an authority. Only
// corroborate a concrete use in the package's own installed entry point.
type VerificationTree = Tree & { home: string; projectRoot: string; repo: string };
export interface MissingProduct {
  dir: string;
  pkg: string;
  name: string;
  version: string;
  entry: string;
  product: string;
  identity: string;
  lock: string;
  grant: string;
}

function physical(root: string, relative: string) {
  let current = root;
  for (const part of relative.split("/")) {
    if (!part || part === "." || part === "..") return "unsafe";
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "unsafe";
    if (stat.isFile()) return current === path.join(root, relative) ? "file" : "unsafe";
    if (!stat.isDirectory()) return "unsafe";
  }
  return "unsafe";
}

// pnpm 10 virtual store names derive from the entire snapshot, including
// nested peers. Compare the whole path, never a package/version prefix.
function matchesStore(raw: string, id: string, pkg: string, name: string) {
  const snapshots = parse(raw, { maxAliasCount: 0 }).snapshots ?? {};
  let matches = 0;
  for (const key of Object.keys(snapshots)) {
    if (key !== id && !(key.startsWith(id + "(") && key.endsWith(")"))) continue;
    const encoded = key.replaceAll("/", "+").replace(/\)$/, "").replace(/\)\(|\(|\)/g, "_");
    const folder = encoded.length > 120 || encoded !== encoded.toLowerCase()
      ? encoded.slice(0, 87) + "_" + hash(encoded).slice(0, 32)
      : encoded;
    if (pkg === "node_modules/.pnpm/" + folder + "/node_modules/" + name) matches++;
  }
  return matches === 1;
}

function installedPackage(g: VerificationTree, file: string, mode?: LoadMode) {
  const grant = read(policyPath(g.projectRoot));
  if (!grant) return;
  const stored = JSON.parse(grant);
  if (stored.repo !== fs.realpathSync(g.repo)) return;
  const policy = Policy.parse(stored.policy);
  const cwd = fs.realpathSync(g.cwd);
  if (!file.startsWith(cwd + "/") || path.normalize(file) !== file) return;
  const relative = file.slice(cwd.length + 1);
  const match = /^((?:[\w-]+\/)*?)node_modules\/(.+)$/.exec(relative);
  if (!match) return;
  const dir = match[1]!.slice(0, -1) || ".";
  const { root, raw } = inspect({ ...g, cwd, policy }, dir);
  const prefix = match[2]!;
  const start = prefix.lastIndexOf("/node_modules/") + 1;
  const nested = start ? start + "node_modules/".length : 0;
  const parts = prefix.slice(nested).split("/");
  const name = parts.slice(0, parts[0]?.startsWith("@") ? 2 : 1).join("/");
  if (!packageName.test(name)) return;
  const pkg = "node_modules/" + prefix.slice(0, nested) + name;
  const base = path.join(root, pkg);
  if (physical(cwd, path.join(dir, pkg, "package.json")) !== "file") return;
  const manifest = source(base, "package.json");
  const meta = JSON.parse(manifest);
  const version = meta.version;
  if (meta.name !== name || typeof version !== "string" || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return;
  const { bins, roots } = packageEntries(base, meta, mode ?? "either");
  const entries = new Set<string>();
  for (const value of [...roots, ...bins]) {
    if (safeRelative(value) && !/\.d\.[cm]?ts$/.test(value)) entries.add(value.replace(/^\.\//, ""));
  }
  const packages = lockInfo(raw, policy);
  const locked = packages[policy.manager === "npm" ? pkg : name + "@" + version];
  if (locked?.version !== version || (locked.name && locked.name !== name)) return;
  if (policy.manager === "pnpm" && !matchesStore(raw, name + "@" + version, pkg, name)) return;
  return { base, entries, manifest, dir, pkg, name, version, raw, grant };
}

function entryEvidence(
  installed: NonNullable<ReturnType<typeof installedPackage>>,
  entry: string,
  product: string,
) {
  const { base, entries, manifest, dir, pkg, name, version, raw, grant } = installed;
  if (!entries.has(entry) || physical(base, entry) !== "file") return;
  const body = source(base, entry);
  if (
    !body ||
    !safeRelative(product) ||
    product !== path.normalize(product) ||
    /(?:cache|config|optional|probe|\.json$)/i.test(product)
  )
    return;
  const info: MissingProduct = {
    dir,
    pkg,
    name,
    version,
    entry,
    product,
    identity: digest([manifest, body]),
    lock: hash(raw),
    grant: digest([grant, nodeTarget()]),
  };
  return { info, body, status: physical(base, product) };
}

function installedEntry(g: VerificationTree, file: string, product: string) {
  const installed = installedPackage(g, file);
  if (installed) return entryEvidence(installed, path.relative(installed.base, file), product);
}

// An unhandled async spawn has only internal frames. Use the target to locate
// the package, then require a unique declared entry referencing that same file.
function executableReference(body: string, relative: string, asyncSpawn: boolean) {
  const call = asyncSpawn ? /\bspawn\s*\(/ : /\b(?:spawnSync|execFileSync)\s*\(/;
  if (!call.test(body)) return false;
  const reference = /\b(?:path|require\(\s*["'](?:node:)?path["']\s*\))\s*\.\s*(?:join|resolve)\s*\(\s*__dirname((?:\s*,\s*["'][\w./+-]+["'])+)\s*\)/g;
  for (const [, args] of body.matchAll(reference)) {
    const parts = Array.from(args!.matchAll(/["']([\w./+-]+)["']/g), (m) => m[1]!);
    if (parts.every(safeRelative) && parts.join("/") === relative) return true;
  }
  return false;
}

export function verificationGap(g: VerificationTree, tail: string): MissingProduct | undefined {
  try {
    const cjs = /^Error: Cannot find module '(\.\/[\w./-]+)'\nRequire stack:\n- (\/[^\n]+)$/m.exec(tail);
    const esm = /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module '(\/[^'\n]+)' imported from (\/[^\n]+)$/m.exec(tail);
    const spawn = /^(?:<ref \*\d+> )?Error: (spawnSync|spawn) (\/[^\n]+) ENOENT$/m.exec(tail);
    if ([cjs, esm, spawn].filter(Boolean).length !== 1) return;
    const frame = tail
      .split("\n")
      .map((l) => /^\s+at (?:.*?\()?(?:file:\/\/)?(\/[^\n]+?):\d+:\d+\)?/.exec(l)?.[1])
      .find(Boolean);
    const file = esm?.[2] ?? frame;
    const target = spawn?.[2] ?? esm?.[1];
    if (cjs && (frame !== cjs[2] || !tail.includes("code: 'MODULE_NOT_FOUND'") || cjs[1]!.includes(".."))) return;
    if (esm && !tail.includes("code: 'ERR_MODULE_NOT_FOUND'")) return;
    if (spawn && (!tail.includes("code: 'ENOENT'") || !tail.includes("path: '" + target + "'"))) return;
    if (!file && (spawn?.[1] !== "spawn" || !tail.includes("Emitted 'error' event on ChildProcess instance at:"))) return;
    const installed = installedPackage(g, file ?? target!, esm ? "import" : cjs ? "require" : undefined);
    if (!installed) return;
    const { base, entries } = installed;
    const absolute = target ?? path.join(path.dirname(file!), cjs![1]!);
    if (!absolute.startsWith(base + "/") || path.normalize(absolute) !== absolute) return;
    const product = path.relative(base, absolute);
    let info: MissingProduct | undefined;
    for (const entry of file ? [path.relative(base, file)] : entries) {
      const relative = path.relative(path.dirname(path.join(base, entry)), absolute);
      if (!safeRelative(relative)) continue;
      const hit = entryEvidence(installed, entry, product);
      if (hit?.status !== "missing" || /\b(?:try|catch)\b/.test(hit.body)) continue;
      if (spawn) {
        if (!/^(bin|dist|vendor|build)\//.test(relative) || !executableReference(hit.body, relative, spawn[1] === "spawn"))
          continue;
      } else {
        if (!/\.(node|cjs|mjs|js)$/.test(relative)) continue;
        const imports = esm
          ? /\b(?:import\s*(?:\(\s*)?|from\s*)["']\.\/([\w./-]+)["']/g
          : /\brequire\s*\(\s*["']\.\/([\w./-]+)["']\s*\)/g;
        if (!Array.from(hit.body.matchAll(imports)).some((m) => m[1] === relative)) continue;
      }
      if (info) return;
      info = hit.info;
    }
    if (!info) return;
    const baseline: Snapshot = JSON.parse(read(path.join(g.home, "dependency-baseline.json")) ?? "{}");
    if (baseline[info.dir]?.lock !== info.lock) return;
    if (baseline[info.dir]?.manifest !== hash(read(path.join(g.cwd, info.dir, "package.json")) ?? "")) return;
    return info;
  } catch {
    return;
  }
}

export function repairNote(gap: MissingProduct) {
  return (
    "Verification needs " +
    gap.name +
    "@" +
    gap.version +
    " in " +
    gap.dir +
    " (missing " +
    gap.product +
    "). Repair the same locked package and resume to rerun approved checks. Install scripts remain disabled."
  );
}
export function recheckProduct(g: VerificationTree, gap: MissingProduct) {
  try {
    // Only a new baseline published by the ordinary approval gate can retire
    // the original locked package. A replaced file alone cannot do this.
    const baseline: Snapshot = JSON.parse(read(path.join(g.home, "dependency-baseline.json")) ?? "{}");
    if (baseline[gap.dir]?.lock !== gap.lock) return "replanned";
    const current = installedEntry(g, path.join(fs.realpathSync(g.cwd), gap.dir, gap.pkg, gap.entry), gap.product);
    if (!current || !isDeepStrictEqual(current.info, gap) || current.status === "unsafe") return "changed";
    return current.status;
  } catch {
    return "changed";
  }
}

// A changed candidate needs explicit review. This token can only confirm the
// dependency change. runVerify still requires its own current approval.
export function reviewRepairInputs(
  g: VerificationTree,
  gap: MissingProduct,
  before: string,
  after: string,
  missing: boolean,
) {
  if (before === after) {
    for (const file of [requestPath(g.home), approvalPath(g.home)]) fs.rmSync(file, { force: true });
    return;
  }
  const changes = [{ dir: gap.dir, action: "recheck", install: false, name: gap.name, before, after }];
  const inputs = digest([changes, snapshot(g), read(policyPath(g.projectRoot))]);
  const req: Request | undefined = JSON.parse(read(requestPath(g.home)) ?? "null");
  if (req?.kind !== "change" || req.inputs !== inputs || !isDeepStrictEqual(req.changes, changes))
    return request({ ...g, commands: [] }, "change", null, inputs, changes);
  if (read(approvalPath(g.home)) !== dependencyConsent(g.home, g.projectRoot, g.repo).token)
    return "Dependency change approval required. Inspect with status --dependencies before resume.";
  if (!missing) for (const file of [requestPath(g.home), approvalPath(g.home)]) fs.rmSync(file, { force: true });
}
