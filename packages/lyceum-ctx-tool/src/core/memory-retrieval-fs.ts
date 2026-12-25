/**
 * Authorized memory snapshot for #212 (Spec 34 §2.1).
 * Linux: /proc/self/fd per-component O_NOFOLLOW opens.
 * Darwin: O_NOFOLLOW_ANY + O_RESOLVE_BENEATH relative opens (helper / explicit backend only).
 * Other platforms: unsupported unless a test-only nofollow walker is enabled.
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { describeVerificationEnvironment, MAX_LOCK_BYTES } from "./verification-environment.js";
import {
  ENTRY_READ_LIMIT,
  type MemoryRead,
  type MemoryReadSkip,
  type MemoryRoot,
  type MemorySkips,
  type MemorySnapshot,
} from "./memory-retrieval.js";

export const MAX_SCAN_FILES = 1000;
export const MAX_SCAN_DIRENTS = 4096;
export const MAX_SCAN_DEPTH = 16;
export const MEMORY_INDEX_READ_LIMIT = 4 * 1024;

export type { MemoryRoot };

export type PinnedMemoryRoot = { dir: string; fd: number; dev: bigint; ino: bigint };

export type MemoryRetrievalFsHooks = {
  anchoringAvailable?: boolean;
  /** Test-only: path walker with per-component lstat + O_NOFOLLOW leaf (Darwin CI). */
  useTestNofollowBackend?: boolean;
  /** Explicit Darwin backend (helper / Darwin tests). Never the default for snapshotMemoryRoots. */
  useDarwinBackend?: boolean;
  beforeOpen?: (kind: "dir" | "file", components: string[]) => void;
  afterLeafOpen?: (components: string[]) => void;
  onRead?: (absPath: string, buf: Buffer) => void;
  /** Test-only: lower the scan caps (production defaults are the MAX_SCAN_* constants). */
  caps?: { files?: number; dirents?: number; depth?: number };
};

let hooks: MemoryRetrievalFsHooks = {};

export function setMemoryRetrievalFsForTest(next: MemoryRetrievalFsHooks | undefined): void {
  hooks = next ?? {};
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const O_RDONLY = fs.constants.O_RDONLY;
/** macOS SDK sys/fcntl.h — do not combine with O_NOFOLLOW (EINVAL). */
const O_NOFOLLOW_ANY = 0x20000000;
const O_RESOLVE_BENEATH = 0x1000;
const DARWIN_ENOTCAPABLE_ERRNO = -107;

let forceBackend: "darwin" | undefined;
/** Set when a Darwin chdir restore fails; stop that root. */
let darwinCwdBroken = false;
let darwinCapability: boolean | undefined;

function bump(skips: MemorySkips, reason: MemoryReadSkip): void {
  skips[reason] = (skips[reason] ?? 0) + 1;
}

export function procFdAnchoringAvailable(): boolean {
  if (hooks.anchoringAvailable !== undefined) return hooks.anchoringAvailable;
  if (process.platform !== "linux") return false;
  try {
    fs.accessSync("/proc/self/fd", fs.constants.R_OK);
    return O_NOFOLLOW !== 0 && O_DIRECTORY !== 0;
  } catch {
    return false;
  }
}

/**
 * Probe Darwin open flags before any pathname walk (Spec 34 §2.1 step 3).
 * Failure → unsupported; never fall back to plain-path reads.
 */
export function darwinNoFollowAvailable(): boolean {
  if (darwinCapability !== undefined) return darwinCapability;
  if (process.platform !== "darwin") {
    darwinCapability = false;
    return false;
  }
  const saved = process.cwd();
  let ok = false;
  try {
    const varStat = fs.lstatSync("/var");
    if (!varStat.isSymbolicLink()) {
      darwinCapability = false;
      return false;
    }
    try {
      const fd = fs.openSync("/var/.", O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_NONBLOCK);
      fs.closeSync(fd);
      darwinCapability = false;
      return false;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "ELOOP") {
        darwinCapability = false;
        return false;
      }
    }
    const rootFd = fs.openSync("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_NONBLOCK);
    fs.closeSync(rootFd);

    // Use a fixed system tool directory accessible inside the Solo sandbox.
    process.chdir("/bin");
    const beneath = O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_NONBLOCK;
    const dot = fs.openSync(".", beneath);
    fs.closeSync(dot);
    try {
      const escaped = fs.openSync("../bin", beneath);
      fs.closeSync(escaped);
      darwinCapability = false;
      return false;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "ENOTCAPABLE" && err.errno !== DARWIN_ENOTCAPABLE_ERRNO) {
        darwinCapability = false;
        return false;
      }
    }
    ok = true;
  } catch {
    ok = false;
  } finally {
    try {
      process.chdir(saved);
    } catch {
      /* ignore */
    }
  }
  darwinCapability = ok;
  return ok;
}

function backendKind(): "linux" | "test" | "darwin" | "none" {
  if (hooks.useTestNofollowBackend) return "test";
  if (forceBackend === "darwin" || hooks.useDarwinBackend) return "darwin";
  if (procFdAnchoringAvailable()) return "linux";
  return "none";
}

function childProcPath(parentFd: number, name: string): string {
  return `/proc/self/fd/${parentFd}/${name}`;
}

function classifyOpenError(e: unknown): MemoryReadSkip {
  const err = e as NodeJS.ErrnoException;
  const code = err.code;
  if (
    code === "ELOOP" ||
    code === "ENOTDIR" ||
    code === "ENOTCAPABLE" ||
    err.errno === DARWIN_ENOTCAPABLE_ERRNO
  ) {
    return "unsafe_path";
  }
  if (code === "ENOENT") return "identity_changed";
  return "io";
}

function isEnoent(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

/** `missing` only when opening the file said so; a failed identity check (`stat`) does not prove absence. */
function openFailure(e: unknown): { ok: false; reason: MemoryReadSkip; missing?: true } {
  const missing = isEnoent(e) && (e as NodeJS.ErrnoException).syscall !== "stat";
  return { ok: false, reason: classifyOpenError(e), ...(missing ? { missing } : {}) };
}

function validComponent(c: string): boolean {
  if (!c || c === "." || c === "..") return false;
  if (c.includes("\0") || c.includes("/") || (path.sep !== "/" && c.includes(path.sep))) return false;
  return true;
}

function validateComponents(components: readonly string[]): MemoryReadSkip | undefined {
  for (const c of components) {
    if (!validComponent(c)) return "unsafe_path";
  }
  return undefined;
}

function closeQuiet(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {
    /* ignore */
  }
}

function readFdLink(fd: number): string | undefined {
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return undefined;
  }
}

function fdLinkOk(link: string | undefined, expectedAbs: string): boolean {
  if (!link?.startsWith("/") || link.includes(" (deleted)")) return false;
  return path.resolve(link) === path.resolve(expectedAbs);
}

function underRoot(canonicalRoot: string, candidate: string): boolean {
  const rel = path.relative(canonicalRoot, candidate);
  return rel !== "" && !path.isAbsolute(rel) && !rel.split(path.sep).includes("..");
}

function pinLinux(dir: string): PinnedMemoryRoot | { reason: MemoryReadSkip; missing?: boolean } {
  const resolved = path.resolve(dir);
  if (!path.isAbsolute(resolved)) return { reason: "unsafe_path" };
  const parts = resolved.split(path.sep).filter(Boolean);
  const opened: number[] = [];
  try {
    let parentFd = fs.openSync("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
    opened.push(parentFd);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      hooks.beforeOpen?.("dir", parts.slice(0, i + 1));
      const childFd = fs.openSync(childProcPath(parentFd, part), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
      opened.push(childFd);
      parentFd = childFd;
    }
    const st = fs.fstatSync(parentFd, { bigint: true });
    if (!fdLinkOk(readFdLink(parentFd), resolved)) {
      for (const fd of opened) closeQuiet(fd);
      return { reason: "identity_changed" };
    }
    // Keep only the final fd; close intermediates.
    for (let i = 0; i < opened.length - 1; i++) closeQuiet(opened[i]);
    return { dir: resolved, fd: parentFd, dev: st.dev, ino: st.ino };
  } catch (e) {
    for (const fd of opened) closeQuiet(fd);
    if (isEnoent(e)) return { reason: "identity_changed", missing: true };
    return { reason: classifyOpenError(e) };
  }
}

/** Test walker: reject symlink components via lstat (after hooks), hold a directory fd. */
function pinTest(dir: string): PinnedMemoryRoot | { reason: MemoryReadSkip; missing?: boolean } {
  const resolved = path.resolve(dir);
  if (!path.isAbsolute(resolved)) return { reason: "unsafe_path" };
  const parts = resolved.split(path.sep).filter(Boolean);
  let cur = "/";
  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      hooks.beforeOpen?.("dir", parts.slice(0, i + 1));
      cur = `${cur === "/" ? "" : cur}/${part}`;
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(cur);
      } catch (e) {
        if (isEnoent(e)) return { reason: "identity_changed", missing: true };
        return { reason: classifyOpenError(e) };
      }
      if (lst.isSymbolicLink()) return { reason: "unsafe_path" };
      if (!lst.isDirectory()) return { reason: "unsafe_path" };
    }
    const fd = fs.openSync(resolved, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    return { dir: resolved, fd, dev: st.dev, ino: st.ino };
  } catch (e) {
    if (isEnoent(e)) return { reason: "identity_changed", missing: true };
    return { reason: classifyOpenError(e) };
  }
}

function restoreDarwinRoot(root: PinnedMemoryRoot): boolean {
  try {
    process.chdir(root.dir);
    const st = fs.statSync(".", { bigint: true });
    const pinned = fs.fstatSync(root.fd, { bigint: true });
    if (st.dev !== pinned.dev || st.ino !== pinned.ino) {
      darwinCwdBroken = true;
      return false;
    }
    return true;
  } catch {
    darwinCwdBroken = true;
    return false;
  }
}

function pinDarwin(dir: string): PinnedMemoryRoot | { reason: MemoryReadSkip; missing?: boolean } {
  if (!darwinNoFollowAvailable()) return { reason: "unsupported" };
  const resolved = path.resolve(dir);
  if (!path.isAbsolute(resolved)) return { reason: "unsafe_path" };
  let fd: number | undefined;
  try {
    hooks.beforeOpen?.("dir", resolved.split(path.sep).filter(Boolean));
    fd = fs.openSync(resolved, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    process.chdir(resolved);
    const cur = fs.statSync(".", { bigint: true });
    if (cur.dev !== st.dev || cur.ino !== st.ino) {
      closeQuiet(fd);
      return { reason: "identity_changed" };
    }
    return { dir: resolved, fd, dev: st.dev, ino: st.ino };
  } catch (e) {
    closeQuiet(fd);
    if (isEnoent(e)) return { reason: "identity_changed", missing: true };
    return { reason: classifyOpenError(e) };
  }
}

export function pinMemoryRoot(dir: string): PinnedMemoryRoot | { reason: MemoryReadSkip; missing?: boolean } {
  const kind = backendKind();
  if (kind === "none") return { reason: "unsupported" };
  if (kind === "linux") return pinLinux(dir);
  if (kind === "darwin") return pinDarwin(dir);
  return pinTest(dir);
}

type DirEntKind = "dir" | "file" | "symlink" | "other";

type ListedEntry = { name: string; kind: DirEntKind };

/**
 * Open each directory component under a pinned root. On success, intermediates stay in
 * `opened` (caller closes them); `parentFd` is the deepest directory (may be root.fd).
 */
function openDirChainFromPinned(
  root: PinnedMemoryRoot,
  components: readonly string[],
): { ok: true; parentFd: number; opened: number[] } | { ok: false; reason: MemoryReadSkip } {
  const bad = validateComponents(components);
  if (bad) return { ok: false, reason: bad };

  const opened: number[] = [];
  try {
    if (backendKind() === "linux") {
      let parentFd = root.fd;
      for (let i = 0; i < components.length; i++) {
        const name = components[i]!;
        hooks.beforeOpen?.("dir", components.slice(0, i + 1) as string[]);
        const child = fs.openSync(childProcPath(parentFd, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
        opened.push(child);
        parentFd = child;
      }
      return { ok: true, parentFd, opened };
    }

    let cur = root.dir;
    for (let i = 0; i < components.length; i++) {
      const name = components[i]!;
      hooks.beforeOpen?.("dir", components.slice(0, i + 1) as string[]);
      cur = path.join(cur, name);
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) return { ok: false, reason: "unsafe_path" };
      if (!lst.isDirectory()) return { ok: false, reason: "unsafe_path" };
    }
    if (components.length === 0) return { ok: true, parentFd: root.fd, opened };
    const fd = fs.openSync(cur, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
    opened.push(fd);
    return { ok: true, parentFd: fd, opened };
  } catch (e) {
    for (const fd of opened) closeQuiet(fd);
    return { ok: false, reason: classifyOpenError(e) };
  }
}

function direntKind(ent: fs.Dirent): DirEntKind {
  if (ent.isSymbolicLink()) return "symlink";
  if (ent.isDirectory()) return "dir";
  if (ent.isFile()) return "file";
  return "other";
}

/**
 * Bound directory listing: pull at most `remaining + 1` dirents via opendir/readSync.
 * Overflow → `{ overflow: true }` (directory unused; caller stops the walk).
 */
function listPinnedDirectoryDarwin(
  root: PinnedMemoryRoot,
  components: readonly string[],
  remaining: number,
): { ok: true; entries: ListedEntry[] } | { ok: false; reason: MemoryReadSkip } | { overflow: true } {
  if (darwinCwdBroken) return { ok: false, reason: "identity_changed" };
  const bad = validateComponents(components);
  if (bad) return { ok: false, reason: bad };

  const rel = components.length === 0 ? "." : components.join("/");
  let dirFd: number | undefined;
  let dir: fs.Dir | undefined;
  try {
    const rootSt = fs.fstatSync(root.fd, { bigint: true });
    const cwdSt = fs.statSync(".", { bigint: true });
    if (cwdSt.dev !== rootSt.dev || cwdSt.ino !== rootSt.ino) {
      darwinCwdBroken = true;
      return { ok: false, reason: "identity_changed" };
    }

    hooks.beforeOpen?.("dir", components as string[]);
    dirFd = fs.openSync(rel, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_NONBLOCK);
    process.chdir(rel);
    const dot = fs.statSync(".", { bigint: true });
    const opened = fs.fstatSync(dirFd, { bigint: true });
    if (dot.dev !== opened.dev || dot.ino !== opened.ino) {
      return { ok: false, reason: "identity_changed" };
    }

    dir = fs.opendirSync(".");
    const collected: ListedEntry[] = [];
    const limit = remaining + 1;
    while (collected.length < limit) {
      const ent = dir.readSync();
      if (ent === null) break;
      collected.push({ name: ent.name, kind: direntKind(ent) });
    }
    if (collected.length > remaining) {
      return { overflow: true };
    }
    collected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { ok: true, entries: collected };
  } catch (e) {
    return { ok: false, reason: classifyOpenError(e) };
  } finally {
    if (dir) {
      try {
        dir.closeSync();
      } catch {
        /* ignore */
      }
    }
    closeQuiet(dirFd);
    if (!restoreDarwinRoot(root)) {
      /* stop further ops on this root */
    }
  }
}

function listPinnedDirectory(
  root: PinnedMemoryRoot,
  components: readonly string[],
  remaining: number,
): { ok: true; entries: ListedEntry[] } | { ok: false; reason: MemoryReadSkip } | { overflow: true } {
  if (backendKind() === "darwin") return listPinnedDirectoryDarwin(root, components, remaining);

  const opened = openDirChainFromPinned(root, components);
  if (!opened.ok) return { ok: false, reason: opened.reason };
  const dirFd = opened.parentFd;
  const closeExtras = () => {
    for (const fd of opened.opened) closeQuiet(fd);
  };

  let dir: fs.Dir | undefined;
  try {
    const dirPath = backendKind() === "linux" ? `/proc/self/fd/${dirFd}` : path.join(root.dir, ...components);
    dir = fs.opendirSync(dirPath);
    const collected: ListedEntry[] = [];
    const limit = remaining + 1;
    while (collected.length < limit) {
      const ent = dir.readSync();
      if (ent === null) break;
      collected.push({ name: ent.name, kind: direntKind(ent) });
    }
    if (collected.length > remaining) {
      return { overflow: true };
    }
    collected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { ok: true, entries: collected };
  } catch (e) {
    return { ok: false, reason: classifyOpenError(e) };
  } finally {
    if (dir) {
      try {
        dir.closeSync();
      } catch {
        /* ignore */
      }
    }
    closeExtras();
  }
}

function readPinnedMemoryFileDarwin(root: PinnedMemoryRoot, components: string[], limit: number): MemoryRead {
  if (darwinCwdBroken) return { ok: false, reason: "identity_changed" };
  const bad = validateComponents(components);
  if (bad) return { ok: false, reason: bad };
  if (components.length === 0) return { ok: false, reason: "unsafe_path" };

  let leafFd: number | undefined;
  try {
    const rootSt = fs.fstatSync(root.fd, { bigint: true });
    const cwdSt = fs.statSync(".", { bigint: true });
    if (cwdSt.dev !== rootSt.dev || cwdSt.ino !== rootSt.ino) {
      darwinCwdBroken = true;
      return { ok: false, reason: "identity_changed" };
    }

    hooks.beforeOpen?.("file", components);
    const rel = components.join("/");
    leafFd = fs.openSync(rel, O_RDONLY | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH | O_NONBLOCK);
    hooks.afterLeafOpen?.(components);

    const st = fs.fstatSync(leafFd, { bigint: true });
    if (!st.isFile()) return { ok: false, reason: "not_regular" };
    if (st.nlink !== 1n && Number(st.nlink) !== 1) return { ok: false, reason: "unsafe_path" };

    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync.native(root.dir);
      const rootReal = fs.statSync(canonicalRoot, { bigint: true });
      const pinned = fs.fstatSync(root.fd, { bigint: true });
      if (rootReal.dev !== pinned.dev || rootReal.ino !== pinned.ino) return { ok: false, reason: "identity_changed" };
    } catch {
      return { ok: false, reason: "identity_changed" };
    }

    let candidatePath: string;
    try {
      candidatePath = fs.realpathSync.native(path.join(root.dir, ...components));
    } catch {
      return { ok: false, reason: "identity_changed" };
    }
    if (!underRoot(canonicalRoot, candidatePath)) return { ok: false, reason: "unsafe_path" };

    const candSt = fs.statSync(candidatePath, { bigint: true });
    if (candSt.dev !== st.dev || candSt.ino !== st.ino) return { ok: false, reason: "identity_changed" };

    const buf = Buffer.alloc(limit);
    let n = 0;
    while (n < limit) {
      const r = fs.readSync(leafFd, buf, n, limit - n, n);
      if (r === 0) break;
      n += r;
    }
    const truncated = n === limit;
    const out = Buffer.from(buf.subarray(0, n));
    const abs = path.join(root.dir, ...components);
    hooks.onRead?.(abs, out);
    const mtimeMs = Number(st.mtimeMs);
    return { ok: true, buf: out, mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0, mtimeNs: st.mtimeNs, truncated };
  } catch (e) {
    return openFailure(e);
  } finally {
    closeQuiet(leafFd);
  }
}

export function readPinnedMemoryFile(root: PinnedMemoryRoot, components: string[], limit: number): MemoryRead {
  if (backendKind() === "darwin") return readPinnedMemoryFileDarwin(root, components, limit);

  const bad = validateComponents(components);
  if (bad) return { ok: false, reason: bad };
  if (components.length === 0) return { ok: false, reason: "unsafe_path" };

  const dirs = components.slice(0, -1);
  const leaf = components[components.length - 1]!;
  const opened: number[] = [];
  let leafFd: number | undefined;
  try {
    hooks.beforeOpen?.("file", components);

    if (backendKind() === "linux") {
      let parentFd = root.fd;
      for (const name of dirs) {
        const child = fs.openSync(childProcPath(parentFd, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
        opened.push(child);
        parentFd = child;
      }
      leafFd = fs.openSync(childProcPath(parentFd, leaf), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } else {
      // Re-validate after beforeOpen (TOCTOU hook may have swapped ancestors).
      let cur = root.dir;
      for (const name of dirs) {
        cur = path.join(cur, name);
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink() || !lst.isDirectory()) return { ok: false, reason: "unsafe_path" };
      }
      const leafPath = path.join(cur, leaf);
      const leafLst = fs.lstatSync(leafPath);
      if (leafLst.isSymbolicLink()) return { ok: false, reason: "unsafe_path" };
      leafFd = fs.openSync(leafPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    }

    hooks.afterLeafOpen?.(components);

    const st = fs.fstatSync(leafFd, { bigint: true });
    if (!st.isFile()) return { ok: false, reason: "not_regular" };
    if (st.nlink !== 1n && Number(st.nlink) !== 1) return { ok: false, reason: "unsafe_path" };

    if (backendKind() === "linux") {
      const expectedLeaf = path.join(root.dir, ...components);
      if (!fdLinkOk(readFdLink(root.fd), root.dir) || !fdLinkOk(readFdLink(leafFd), expectedLeaf)) {
        return { ok: false, reason: "identity_changed" };
      }
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync.native(root.dir);
      const rootSt = fs.statSync(canonicalRoot, { bigint: true });
      const pinned = fs.fstatSync(root.fd, { bigint: true });
      if (rootSt.dev !== pinned.dev || rootSt.ino !== pinned.ino) return { ok: false, reason: "identity_changed" };
    } catch {
      return { ok: false, reason: "identity_changed" };
    }

    let candidatePath: string;
    try {
      candidatePath = fs.realpathSync.native(path.join(root.dir, ...components));
    } catch {
      return { ok: false, reason: "identity_changed" };
    }
    if (!underRoot(canonicalRoot, candidatePath)) return { ok: false, reason: "unsafe_path" };

    const candSt = fs.statSync(candidatePath, { bigint: true });
    if (candSt.dev !== st.dev || candSt.ino !== st.ino) return { ok: false, reason: "identity_changed" };

    const buf = Buffer.alloc(limit);
    let n = 0;
    while (n < limit) {
      const r = fs.readSync(leafFd, buf, n, limit - n, n);
      if (r === 0) break;
      n += r;
    }
    // Conservative truncation: filled the limit buffer.
    const truncated = n === limit;
    // Copy the n bytes so callers do not retain the full limit-sized backing store.
    const out = Buffer.from(buf.subarray(0, n));
    const abs = path.join(root.dir, ...components);
    hooks.onRead?.(abs, out);
    const mtimeMs = Number(st.mtimeMs);
    return { ok: true, buf: out, mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0, mtimeNs: st.mtimeNs, truncated };
  } catch (e) {
    return openFailure(e);
  } finally {
    closeQuiet(leafFd);
    for (const fd of opened) closeQuiet(fd);
  }
}

type ScanState = {
  indexes: MemorySnapshot["indexes"];
  files: MemorySnapshot["files"];
  skips: MemorySkips;
  /** Something that should have been scanned was not. */
  truncated: boolean;
  /** No further work is possible or useful (file cap exceeded). */
  stop: boolean;
  /** Dirent cap hit: open no new directory listings; collected entries still finish. */
  noList: boolean;
  fileCount: number;
  direntCount: number;
};

function scanMiss(state: ScanState): void {
  state.truncated = true;
  state.stop = true;
}

function scanDir(root: PinnedMemoryRoot, source: Pick<MemoryRoot, "scope" | "domain">, components: string[], depth: number, state: ScanState): void {
  // Depth only skips deeper directories. The file cap only means "keep looking for one more
  // candidate"; the dirent cap only limits listing more directories (Spec 34 §2.1).
  if (state.stop || state.noList || darwinCwdBroken) return;
  const maxFiles = hooks.caps?.files ?? MAX_SCAN_FILES;
  const maxDirents = hooks.caps?.dirents ?? MAX_SCAN_DIRENTS;
  const maxDepth = hooks.caps?.depth ?? MAX_SCAN_DEPTH;

  // remaining === 0 reports overflow only for a non-empty directory: an empty one is no miss.
  const listed = listPinnedDirectory(root, components, Math.max(0, maxDirents - state.direntCount));
  if ("overflow" in listed) {
    state.truncated = true;
    state.noList = true;
    return;
  }
  if (!listed.ok) {
    bump(state.skips, listed.reason);
    return;
  }

  state.direntCount += listed.entries.length;

  // The listed batch is always processed in full.
  for (const ent of listed.entries) {
    if (state.stop) return;

    const name = ent.name;
    if (name.startsWith(".")) continue;
    if (name === "MEMORY.md") continue;

    const child = [...components, name];
    const abs = path.join(root.dir, ...child);

    if (ent.kind === "symlink") {
      bump(state.skips, "unsafe_path");
      continue;
    }
    if (ent.kind === "dir") {
      if (depth + 1 > maxDepth) {
        state.truncated = true;
        continue;
      }
      scanDir(root, source, child, depth + 1, state);
      continue;
    }
    const regular = ent.kind === "file";
    if (!name.endsWith(".md")) continue;

    // A further candidate past the file cap is a real miss.
    if (state.fileCount >= maxFiles) {
      scanMiss(state);
      return;
    }
    state.fileCount++;

    if (!regular) {
      // FIFO / socket / device encountered as a candidate name.
      bump(state.skips, "not_regular");
      continue;
    }

    const read = readPinnedMemoryFile(root, child, ENTRY_READ_LIMIT);
    if (!read.ok) {
      bump(state.skips, read.reason);
      continue;
    }
    state.files.push({ ...source, rel: child.join("/"), path: abs, read });
  }
}

export function snapshotMemoryRoots(roots: readonly MemoryRoot[]): MemorySnapshot {
  const state: ScanState = {
    indexes: [],
    files: [],
    skips: {},
    truncated: false,
    stop: false,
    noList: false,
    fileCount: 0,
    direntCount: 0,
  };

  const seen = new Set<string>();

  for (const root of roots) {
    if (backendKind() === "none") {
      bump(state.skips, "unsupported");
      continue;
    }

    darwinCwdBroken = false;
    const source = root.domain === undefined ? { scope: root.scope } : { scope: root.scope, domain: root.domain };
    const pinned = pinMemoryRoot(root.dir);
    if ("reason" in pinned) {
      // ENOENT on the root itself: memory dir was never created — not a skip (lead call).
      if (pinned.missing) continue;
      bump(state.skips, pinned.reason);
      continue;
    }

    const key = `${pinned.dev}:${pinned.ino}`;
    if (seen.has(key)) {
      closeQuiet(pinned.fd);
      continue;
    }
    seen.add(key);

    try {
      const indexRead = readPinnedMemoryFile(pinned, ["MEMORY.md"], MEMORY_INDEX_READ_LIMIT);
      if (indexRead.ok) {
        state.indexes.push({ ...source, buf: indexRead.buf });
      }
      // Missing index is fine; do not count as skip noise for normal absence.
      else if (indexRead.reason !== "identity_changed" && indexRead.reason !== "io") {
        // symlink/not_regular MEMORY.md at root: count; ENOENT-like identity_changed from missing file: ignore
        if (indexRead.reason === "unsafe_path" || indexRead.reason === "not_regular" || indexRead.reason === "unsupported") {
          bump(state.skips, indexRead.reason);
        }
      }

      if (!darwinCwdBroken) scanDir(pinned, source, [], 0, state);
    } finally {
      closeQuiet(pinned.fd);
    }

    if (state.stop) break;
  }

  return {
    indexes: state.indexes,
    files: state.files,
    scanTruncated: state.truncated,
    skips: state.skips,
  };
}

/**
 * Darwin FS snapshot for the out-of-process helper and Darwin unit tests.
 * Temporarily enables the Darwin backend; restores the caller's cwd afterwards.
 * Never used as the default for in-process `snapshotMemoryRoots` on macOS.
 */
export function snapshotMemoryRootsDarwin(roots: readonly MemoryRoot[]): MemorySnapshot {
  const saved = process.cwd();
  forceBackend = "darwin";
  darwinCwdBroken = false;
  try {
    return snapshotMemoryRoots(roots);
  } finally {
    forceBackend = undefined;
    darwinCwdBroken = false;
    try {
      process.chdir(saved);
    } catch {
      /* ignore */
    }
  }
}

/** Absolute paths that must stay out of a result although an admitted root contains them. */
export interface Exclusion {
  files: string[];
  trees: string[];
}

/** Compared like the file system compares them on macOS, so an excluded file is not read under another spelling. */
function foldedPath(file: string): string {
  return process.platform === "darwin" ? file.normalize("NFC").toLowerCase() : file;
}

function identity(file: string, stat: typeof fs.lstatSync = fs.lstatSync): string | undefined {
  try {
    const { dev, ino } = stat(file, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/** One key per file, whatever path leads to it. */
export function fileKey(file: string): string {
  return identity(file) ?? foldedPath(file);
}

/** Matches by path and by file identity: one directory can have several paths, such as macOS firmlinks and bind mounts. */
export function exclusionMatcher({ files, trees }: Exclusion): (file: string) => boolean {
  if (!files.length && !trees.length) return () => false;
  const keys = new Set(files.flatMap((file) => [foldedPath(file), fileKey(file)]));
  const roots = new Set(trees.flatMap((dir) => [foldedPath(dir), identity(dir, fs.statSync as typeof fs.lstatSync) ?? foldedPath(dir)]));
  const known = new Map<string, boolean>();
  const inTree = (dir: string): boolean => {
    let found = known.get(dir);
    if (found === undefined) {
      const parent = path.dirname(dir);
      const id = identity(dir);
      found = roots.has(foldedPath(dir)) || (id !== undefined && roots.has(id)) || (parent !== dir && inTree(parent));
      known.set(dir, found);
    }
    return found;
  };
  return (file) => keys.has(foldedPath(file)) || keys.has(fileKey(file)) || inTree(path.dirname(file));
}

export type AuthorizedRequest =
  | { root: string; kind: "probe" | "environment" }
  | { root: string; kind: "read"; components: string[]; limit: number };

export type AuthorizedResult =
  | { ok: false; reason: MemoryReadSkip | "missing"; /** The file is known not to exist. */ missing?: true }
  | { ok: true; kind: "probe" }
  | { ok: true; kind: "read"; base64: string; truncated: boolean }
  | { ok: true; kind: "environment"; value?: string; truncated: boolean; unsafePaths: boolean };

function inspectPinnedEnvironment(root: PinnedMemoryRoot): AuthorizedResult {
  const listings = new Map<string, ListedEntry[]>();
  let truncated = false;
  let unsafePaths = false;
  const components = (file: string) => path.relative(root.dir, file).split(path.sep).filter(Boolean);
  const entries = (dir: string): ListedEntry[] => {
    const cached = listings.get(dir);
    if (cached) return cached;
    const listed = listPinnedDirectory(root, components(dir), MAX_SCAN_DIRENTS);
    truncated ||= "overflow" in listed;
    unsafePaths ||= "reason" in listed && listed.reason === "unsafe_path";
    const result = "ok" in listed && listed.ok ? listed.entries : [];
    listings.set(dir, result);
    return result;
  };
  const has = (file: string, kind: DirEntKind) => {
    const entry = entries(path.dirname(file)).find((entry) => entry.name === path.basename(file));
    unsafePaths ||= entry?.kind === "symlink";
    return entry?.kind === kind;
  };
  const observation = describeVerificationEnvironment(root.dir, {
    directories: (dir) => {
      const children = entries(dir).filter((entry) => entry.name !== "node_modules" && !entry.name.startsWith("."));
      unsafePaths ||= children.some((entry) => entry.kind === "symlink");
      const directories = children.filter((entry) => entry.kind === "dir");
      truncated ||= directories.length > 128;
      return directories.slice(0, 128).map((entry) => path.join(dir, entry.name));
    },
    hasFile: (file) => has(file, "file"),
    modules: (dir) => has(dir, "dir") ? dir : undefined,
    lockBytes: (file) => {
      const read = readPinnedMemoryFile(root, components(file), MAX_LOCK_BYTES + 1);
      unsafePaths ||= !read.ok && read.reason === "unsafe_path";
      return read.ok && read.buf.length <= MAX_LOCK_BYTES ? read.buf : undefined;
    },
  });
  return { ok: true, kind: "environment", value: observation.value, truncated: truncated || observation.truncated, unsafePaths };
}

/** The Darwin mode is only called in the short-lived helper process. */
export function runPinnedOperation(request: AuthorizedRequest, darwin = false): AuthorizedResult {
  if (darwin) forceBackend = "darwin";
  try {
    const root = pinMemoryRoot(request.root);
    if ("reason" in root) return { ok: false, reason: root.missing ? "missing" : root.reason };
    try {
      if (request.kind === "probe") return { ok: true, kind: "probe" };
      if (request.kind === "environment") return inspectPinnedEnvironment(root);
      if (request.kind === "read") {
        const read = readPinnedMemoryFile(root, request.components, request.limit + 1);
        if (!read.ok) return { ok: false, reason: read.reason, ...(read.missing ? { missing: true } : {}) };
        return {
          ok: true, kind: "read",
          base64: read.buf.subarray(0, request.limit).toString("base64"),
          truncated: read.buf.length > request.limit,
        };
      }
      return { ok: false, reason: "io" };
    } finally {
      closeQuiet(root.fd);
    }
  } finally {
    if (darwin) forceBackend = undefined;
  }
}
