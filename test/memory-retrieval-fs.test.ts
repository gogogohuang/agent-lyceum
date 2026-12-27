import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SCAN_DEPTH,
  MAX_SCAN_DIRENTS,
  MAX_SCAN_FILES,
  pinMemoryRoot,
  procFdAnchoringAvailable,
  readPinnedMemoryFile,
  setMemoryRetrievalFsForTest,
  snapshotMemoryRoots,
  type MemoryRoot,
} from "../src/memory-retrieval-fs.js";
import { MEMORY_RETRIEVAL_DEFAULTS, rankMemorySnapshot, type MemoryScope } from "../src/memory-retrieval.js";

const hasMkfifo = spawnSync("mkfifo", ["--help"]).error === undefined;
const onLinux = process.platform === "linux";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

function tmp(): string {
  // Use the real tmp path so the root has no symlink ancestors (/var → /private/var on macOS).
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mem-retr-fs-"));
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

function rootOf(scope: MemoryScope, dir: string): MemoryRoot {
  return { scope, dir };
}

function enableTestWalker(): void {
  setMemoryRetrievalFsForTest({ useTestNofollowBackend: true });
}

function countOpenFds(): number {
  const dir = fs.existsSync("/proc/self/fd") ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(dir).length;
}

/** Map /proc/self/fd/<n>[/name] onto the real path behind fd n (Linux branch on macOS). */
function withLinuxFdEmulation(run: () => void): void {
  const fdPaths = new Map<number, string>();
  const procRe = /^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/;

  const origOpen = fs.openSync.bind(fs);
  const origClose = fs.closeSync.bind(fs);
  const origReadlink = fs.readlinkSync.bind(fs);
  const origOpendir = fs.opendirSync.bind(fs);
  const origReaddir = fs.readdirSync.bind(fs);
  const origAccess = fs.accessSync.bind(fs);

  function resolveProc(p: string): string | undefined {
    const m = procRe.exec(p);
    if (!m) return undefined;
    const parent = fdPaths.get(Number(m[1]));
    if (!parent) return undefined;
    return m[2] !== undefined && m[2] !== "" ? path.join(parent, m[2]) : parent;
  }

  function track(fd: number, abs: string): number {
    fdPaths.set(fd, path.resolve(abs));
    return fd;
  }

  // @ts-expect-error test patch
  fs.openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const raw = String(filePath);
    const mapped = resolveProc(raw);
    const target = mapped ?? raw;
    const fd = origOpen(target, flags, mode);
    return track(fd, target.startsWith("/") ? target : path.resolve(target));
  }) as typeof fs.openSync;

  // @ts-expect-error test patch
  fs.closeSync = ((fd: number) => {
    fdPaths.delete(fd);
    return origClose(fd);
  }) as typeof fs.closeSync;

  // @ts-expect-error test patch
  fs.readlinkSync = ((p: fs.PathLike, opts?: fs.EncodingOption) => {
    const raw = String(p);
    const m = /^\/proc\/self\/fd\/(\d+)$/.exec(raw);
    if (m) {
      const abs = fdPaths.get(Number(m[1]));
      if (abs) return abs;
    }
    return origReadlink(p, opts as never);
  }) as typeof fs.readlinkSync;

  // @ts-expect-error test patch
  fs.opendirSync = ((p: fs.PathLike, opts?: fs.OpenDirOptions) => {
    const raw = String(p);
    const mapped = resolveProc(raw) ?? raw;
    return origOpendir(mapped, opts);
  }) as typeof fs.opendirSync;

  // @ts-expect-error test patch
  fs.readdirSync = ((p: fs.PathLike, opts?: fs.EncodingOption) => {
    const raw = String(p);
    const mapped = resolveProc(raw) ?? raw;
    return origReaddir(mapped, opts as never);
  }) as typeof fs.readdirSync;

  // @ts-expect-error test patch
  fs.accessSync = ((p: fs.PathLike, mode?: number) => {
    if (String(p) === "/proc/self/fd") return;
    return origAccess(p, mode);
  }) as typeof fs.accessSync;

  setMemoryRetrievalFsForTest({ anchoringAvailable: true });
  try {
    run();
  } finally {
    fs.openSync = origOpen;
    fs.closeSync = origClose;
    fs.readlinkSync = origReadlink;
    fs.opendirSync = origOpendir;
    fs.readdirSync = origReaddir;
    fs.accessSync = origAccess;
    setMemoryRetrievalFsForTest(undefined);
  }
}

afterEach(() => {
  setMemoryRetrievalFsForTest(undefined);
});

describe("procFdAnchoringAvailable / fail-closed", () => {
  it("fails closed when descriptor anchoring is unavailable", () => {
    setMemoryRetrievalFsForTest({ anchoringAvailable: false });
    const dir = tmp();
    try {
      writeTree(dir, { "ok.md": "hello quartzsync topic\n", "MEMORY.md": "- [ok](ok.md)\n" });
      const reads: string[] = [];
      setMemoryRetrievalFsForTest({
        anchoringAvailable: false,
        onRead: (p) => reads.push(p),
      });
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(snap.files).toEqual([]);
      expect(snap.indexes).toEqual([]);
      expect(snap.skips.unsupported).toBe(1);
      expect(reads).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const hasLinuxProcFd = onLinux && fs.existsSync("/proc/self/fd");
  it.skipIf(!hasLinuxProcFd)("[linux-only] detects native /proc/self/fd anchoring", () => {
    expect(procFdAnchoringAvailable()).toBe(true);
  });

  it.skipIf(hasLinuxProcFd)("does not claim support when /proc/self/fd is missing (darwin twin)", () => {
    expect(procFdAnchoringAvailable()).toBe(false);
    const dir = tmp();
    try {
      writeTree(dir, { "ok.md": "x\n" });
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(snap.skips.unsupported).toBeGreaterThanOrEqual(1);
      expect(snap.files).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retrieval-never-reads-outside-roots", () => {
  function runOutsideRootsCase(label: string): void {
    const dir = tmp();
    const outside = tmp();
    try {
      fs.writeFileSync(path.join(outside, "secret.md"), "SECRET_OUTSIDE_BYTES_SHOULD_NOT_APPEAR");
      writeTree(dir, {
        "MEMORY.md": "- [safe](safe.md)\n",
        "safe.md": "safe quartzsync content\n",
      });
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(dir, "link-file.md"));
      fs.mkdirSync(path.join(dir, "sub"));
      fs.symlinkSync(outside, path.join(dir, "link-dir"));
      fs.writeFileSync(path.join(dir, "hard-a.md"), "hard quartzsync\n");
      fs.linkSync(path.join(dir, "hard-a.md"), path.join(dir, "hard-b.md"));

      const reads: { path: string; text: string }[] = [];
      setMemoryRetrievalFsForTest({
        useTestNofollowBackend: true,
        onRead: (p, buf) => reads.push({ path: p, text: buf.toString("utf8") }),
      });

      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      // Both hard-link names share nlink>1, so only the regular safe.md is admitted.
      expect(snap.files.map((f) => f.rel).sort()).toEqual(["safe.md"]);
      expect(snap.skips.unsafe_path).toBe(4);
      expect(reads.every((r) => !r.text.includes("SECRET_OUTSIDE"))).toBe(true);
      expect(reads.every((r) => path.resolve(r.path).startsWith(path.resolve(dir) + path.sep) || path.resolve(r.path) === path.resolve(dir))).toBe(
        true,
      );
      // Explicit .. components are rejected without reading.
      const pinned = pinMemoryRoot(dir);
      expect("fd" in pinned).toBe(true);
      if ("fd" in pinned) {
        const bad = readPinnedMemoryFile(pinned, ["..", "secret.md"], 100);
        expect(bad).toEqual({ ok: false, reason: "unsafe_path" });
        fs.closeSync(pinned.fd);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
    void label;
  }

  it("retrieval-never-reads-outside-roots (hook / test walker)", () => {
    runOutsideRootsCase("hook");
  });

  it.skipIf(!onLinux)("[linux-only] retrieval-never-reads-outside-roots (linux real-fd)", () => {
    setMemoryRetrievalFsForTest(undefined);
    const dir = tmp();
    const outside = tmp();
    try {
      fs.writeFileSync(path.join(outside, "secret.md"), "SECRET_OUTSIDE_BYTES_SHOULD_NOT_APPEAR");
      writeTree(dir, {
        "MEMORY.md": "- [safe](safe.md)\n",
        "safe.md": "safe quartzsync content\n",
      });
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(dir, "link-file.md"));
      fs.symlinkSync(outside, path.join(dir, "link-dir"));
      fs.writeFileSync(path.join(dir, "hard-a.md"), "hard quartzsync\n");
      fs.linkSync(path.join(dir, "hard-a.md"), path.join(dir, "hard-b.md"));
      const reads: string[] = [];
      setMemoryRetrievalFsForTest({
        onRead: (p, buf) => {
          if (buf.toString("utf8").includes("SECRET_OUTSIDE")) reads.push(p);
        },
      });
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(snap.files.some((f) => f.rel === "safe.md")).toBe(true);
      expect(snap.skips.unsafe_path).toBe(4);
      expect(reads).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("FIFO", () => {
  it.skipIf(!hasMkfifo)("does not hang on a FIFO", () => {
    const dir = tmp();
    try {
      writeTree(dir, { "MEMORY.md": "- [x](x.md)\n", "ok.md": "ok quartzsync\n" });
      expect(spawnSync("mkfifo", [path.join(dir, "x.md")]).status).toBe(0);
      const script = path.join(dir, "fifo-probe.mjs");
      const root = path.resolve(import.meta.dirname, "..");
      fs.writeFileSync(
        script,
        `import { setMemoryRetrievalFsForTest, snapshotMemoryRoots } from ${JSON.stringify(
          pathToFileURL(path.join(root, "src/memory-retrieval-fs.ts")).href,
        )};
setMemoryRetrievalFsForTest({ useTestNofollowBackend: true });
const snap = snapshotMemoryRoots([{ scope: "task", dir: ${JSON.stringify(dir)} }]);
console.log(JSON.stringify({ skips: snap.skips, files: snap.files.map((f) => f.rel) }));
`,
      );
      const r = spawnSync(process.execPath, ["--import", "tsx", script], {
        encoding: "utf8",
        timeout: 15_000, // only a read that blocks gets here; a slow macOS runner needs more than 4 s
        killSignal: "SIGKILL",
      });
      expect(r.signal).toBeNull();
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout.trim()) as { skips: Record<string, number>; files: string[] };
      expect(out.skips.not_regular).toBeGreaterThanOrEqual(1);
      expect(out.files).not.toContain("x.md");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ancestor swap TOCTOU", () => {
  it("skips an ancestor swapped between validation and open, including swap back", () => {
    const dir = tmp();
    try {
      writeTree(dir, {
        "MEMORY.md": "- [leaf](sub/leaf.md)\n",
        "sub/leaf.md": "leaf quartzsync body\n",
      });
      const sub = path.join(dir, "sub");
      const subBackup = path.join(dir, "sub-real");
      const outside = path.join(dir, "outside-target");
      fs.mkdirSync(outside);

      enableTestWalker();
      const baseline = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(baseline.files.some((f) => f.rel === "sub/leaf.md")).toBe(true);

      // 1) Ancestor left as symlink during open → unsafe_path, no bytes.
      {
        const reads: string[] = [];
        setMemoryRetrievalFsForTest({
          useTestNofollowBackend: true,
          onRead: (p) => reads.push(p),
          beforeOpen: (kind, components) => {
            if (kind !== "file" || components.join("/") !== "sub/leaf.md") return;
            if (fs.existsSync(sub) && !fs.lstatSync(sub).isSymbolicLink()) {
              fs.renameSync(sub, subBackup);
              fs.symlinkSync(outside, sub);
            }
          },
        });
        const snap = snapshotMemoryRoots([rootOf("task", dir)]);
        expect(snap.files.some((f) => f.rel === "sub/leaf.md")).toBe(false);
        expect(reads.some((p) => p.endsWith("leaf.md"))).toBe(false);
        expect(snap.skips.unsafe_path ?? 0).toBeGreaterThanOrEqual(1);
        for (const key of new Set([...Object.keys(baseline.skips), ...Object.keys(snap.skips)])) {
          if (key === "unsafe_path") continue;
          expect(snap.skips[key as keyof typeof snap.skips] ?? 0).toBe(baseline.skips[key as keyof typeof baseline.skips] ?? 0);
        }
        if (fs.existsSync(sub) && fs.lstatSync(sub).isSymbolicLink()) {
          fs.unlinkSync(sub);
          fs.renameSync(subBackup, sub);
        }
      }

      // 2) Open succeeds, then ancestor swapped → identity/path check rejects (no forceLeaf hook).
      {
        const reads: string[] = [];
        setMemoryRetrievalFsForTest({
          useTestNofollowBackend: true,
          onRead: (p) => reads.push(p),
          afterLeafOpen: (components) => {
            if (components.join("/") !== "sub/leaf.md") return;
            if (fs.existsSync(sub) && !fs.lstatSync(sub).isSymbolicLink()) {
              fs.renameSync(sub, subBackup);
              fs.symlinkSync(outside, sub);
            }
          },
        });
        const snap = snapshotMemoryRoots([rootOf("task", dir)]);
        expect(snap.files.some((f) => f.rel === "sub/leaf.md")).toBe(false);
        expect(reads.some((p) => p.endsWith("leaf.md"))).toBe(false);
        expect((snap.skips.identity_changed ?? 0) + (snap.skips.unsafe_path ?? 0)).toBeGreaterThanOrEqual(1);
        if (fs.existsSync(sub) && fs.lstatSync(sub).isSymbolicLink()) {
          fs.unlinkSync(sub);
          fs.renameSync(subBackup, sub);
        }
      }

      // 3) Swap then restore before open → may read.
      {
        const reads: string[] = [];
        setMemoryRetrievalFsForTest({
          useTestNofollowBackend: true,
          onRead: (p) => reads.push(p),
          beforeOpen: (kind, components) => {
            if (kind !== "file" || components.join("/") !== "sub/leaf.md") return;
            fs.renameSync(sub, subBackup);
            fs.symlinkSync(outside, sub);
            fs.unlinkSync(sub);
            fs.renameSync(subBackup, sub);
          },
        });
        const snap = snapshotMemoryRoots([rootOf("task", dir)]);
        expect(snap.files.some((f) => f.rel === "sub/leaf.md")).toBe(true);
        expect(reads.some((p) => p.endsWith("leaf.md"))).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scan limits and exclusions", () => {
  it("stops at MAX_SCAN_FILES and marks truncated", () => {
    enableTestWalker();
    const dir = tmp();
    try {
      const files: Record<string, string> = { "MEMORY.md": "" };
      for (let i = 0; i < MAX_SCAN_FILES + 5; i++) {
        const name = `n${String(i).padStart(4, "0")}.md`;
        files[name] = `body ${i} quartzsync\n`;
      }
      writeTree(dir, files);
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(snap.scanTruncated).toBe(true);
      expect(snap.files.length + (snap.skips.io ?? 0) + (snap.skips.unsafe_path ?? 0) + (snap.skips.not_regular ?? 0)).toBeLessThanOrEqual(
        MAX_SCAN_FILES,
      );
      expect(snap.files.length).toBeLessThanOrEqual(MAX_SCAN_FILES);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exactly MAX_SCAN_FILES markdown files plus non-md siblings is not truncated", () => {
    enableTestWalker();
    const dir = tmp();
    try {
      const files: Record<string, string> = { "MEMORY.md": "" };
      for (let i = 0; i < MAX_SCAN_FILES; i++) {
        files[`n${String(i).padStart(4, "0")}.md`] = `body ${i}\n`;
      }
      for (let i = 0; i < 20; i++) {
        files[`extra${i}.txt`] = "t\n";
      }
      writeTree(dir, files);
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(snap.files).toHaveLength(MAX_SCAN_FILES);
      expect(snap.scanTruncated).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("missing root yields no files and no skips", () => {
    enableTestWalker();
    const missing = path.join(fs.realpathSync(os.tmpdir()), `mem-retr-missing-${process.pid}-${Date.now()}`);
    const snap = snapshotMemoryRoots([rootOf("task", missing)]);
    expect(snap.files).toEqual([]);
    expect(snap.indexes).toEqual([]);
    expect(snap.skips).toEqual({});
    expect(snap.scanTruncated).toBe(false);
  });

  it("bounds directory entries and depth even without markdown files", () => {
    enableTestWalker();
    const deep = tmp();
    try {
      for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(deep, `x${i}.txt`), "t");
      let cur = deep;
      for (let d = 0; d < MAX_SCAN_DEPTH + 3; d++) {
        cur = path.join(cur, `d${d}`);
        fs.mkdirSync(cur);
        fs.writeFileSync(path.join(cur, "skip.txt"), "t");
      }
      const snap = snapshotMemoryRoots([rootOf("task", deep)]);
      expect(snap.files).toEqual([]);
      expect(snap.scanTruncated).toBe(true);
    } finally {
      fs.rmSync(deep, { recursive: true, force: true });
    }

    // Dotfiles / non-md / nested MEMORY.md are excluded without error counts.
    const clean = tmp();
    try {
      enableTestWalker();
      writeTree(clean, {
        ".hidden.md": "nope\n",
        ".archive/old.md": "nope\n",
        "nested/MEMORY.md": "# nested index\n",
        "ok.md": "ok\n",
      });
      const snap2 = snapshotMemoryRoots([rootOf("task", clean)]);
      expect(snap2.files.map((f) => f.rel)).toEqual(["ok.md"]);
      expect(snap2.skips.unsafe_path ?? 0).toBe(0);
      expect(snap2.skips.io ?? 0).toBe(0);
    } finally {
      fs.rmSync(clean, { recursive: true, force: true });
    }
  });

  it("does not read past the dirent budget in one directory", () => {
    enableTestWalker();
    const flood = tmp();
    const origOpendir = fs.opendirSync.bind(fs);
    let pulled = 0;
    try {
      for (let i = 0; i < MAX_SCAN_DIRENTS + 500; i++) {
        fs.writeFileSync(path.join(flood, `f${String(i).padStart(5, "0")}.txt`), "t");
      }
      // @ts-expect-error test spy
      fs.opendirSync = ((p: fs.PathLike, opts?: fs.OpenDirOptions) => {
        const dir = origOpendir(p, opts);
        const origRead = dir.readSync.bind(dir);
        dir.readSync = () => {
          pulled++;
          return origRead();
        };
        return dir;
      }) as typeof fs.opendirSync;

      const snap = snapshotMemoryRoots([rootOf("task", flood)]);
      expect(snap.scanTruncated).toBe(true);
      expect(pulled).toBeGreaterThan(0);
      expect(pulled).toBeLessThanOrEqual(MAX_SCAN_DIRENTS + 1);
    } finally {
      fs.opendirSync = origOpendir;
      fs.rmSync(flood, { recursive: true, force: true });
    }
  });

  it("stops the walk at the dirent cap so later siblings are not scanned", () => {
    enableTestWalker();
    const dir = tmp();
    try {
      fs.mkdirSync(path.join(dir, "a"));
      for (let i = 0; i < MAX_SCAN_DIRENTS + 10; i++) {
        fs.writeFileSync(path.join(dir, "a", `f${String(i).padStart(5, "0")}.txt`), "t");
      }
      fs.mkdirSync(path.join(dir, "b"));
      fs.writeFileSync(path.join(dir, "b", "late.md"), "late quartzsync\n");
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      expect(snap.scanTruncated).toBe(true);
      expect(snap.files.map((f) => f.rel)).not.toContain("b/late.md");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns a copy of file bytes, not the full read buffer", () => {
    enableTestWalker();
    const dir = tmp();
    try {
      writeTree(dir, { "MEMORY.md": "", "tiny.md": "0123456789" });
      // Capture every Buffer.alloc result; the limit-sized read buffer is among them.
      const allocated: Buffer[] = [];
      const realAlloc = Buffer.alloc.bind(Buffer);
      const spy = vi.spyOn(Buffer, "alloc").mockImplementation((...args: Parameters<typeof Buffer.alloc>) => {
        const b = realAlloc(...args);
        allocated.push(b);
        return b;
      });
      let snap: ReturnType<typeof snapshotMemoryRoots>;
      try {
        snap = snapshotMemoryRoots([rootOf("task", dir)]);
      } finally {
        spy.mockRestore();
      }
      expect(snap.files).toHaveLength(1);
      const buf = snap.files[0]!.read.buf;
      expect(buf.toString("utf8")).toBe("0123456789");
      expect(buf.length).toBe(10);
      const readBuffers = allocated.filter((b) => b.length > 1024);
      expect(readBuffers.length).toBeGreaterThan(0);
      for (const rb of readBuffers) expect(buf.buffer).not.toBe(rb.buffer);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("positive control: a normal root returns entries", () => {
    enableTestWalker();
    const dir = tmp();
    try {
      writeTree(dir, {
        "MEMORY.md": "- [note](note.md)\n",
        "note.md": "quartzsync retrieval note\n",
      });
      const snap = snapshotMemoryRoots([rootOf("project", dir)]);
      expect(snap.files).toHaveLength(1);
      expect(snap.files[0]?.rel).toBe("note.md");
      expect(snap.indexes).toHaveLength(1);
      expect(snap.indexes[0]?.scope).toBe("project");
      // Must not falsely report proc-fd support on this host when unavailable.
      if (!onLinux || !fs.existsSync("/proc/self/fd")) {
        expect(procFdAnchoringAvailable()).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fd cleanup", () => {
  const runLeakCase = (label: string): void => {
    const dir = tmp();
    try {
      const deep = path.join(dir, "a", "b", "c", "d");
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(path.join(dir, "MEMORY.md"), "");
      for (let i = 1; i <= 20; i++) {
        const f = path.join(deep, `x${i}.md`);
        fs.writeFileSync(f, `body ${i}\n`);
        fs.chmodSync(f, 0o000);
      }
      const before = countOpenFds();
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      const after = countOpenFds();
      expect(after).toBe(before);
      expect(snap.skips.io).toBe(20);
      expect(snap.files).toEqual([]);
    } finally {
      // Restore mode so rmSync can delete.
      const deep = path.join(dir, "a", "b", "c", "d");
      for (let i = 1; i <= 20; i++) {
        try {
          fs.chmodSync(path.join(deep, `x${i}.md`), 0o644);
        } catch {
          /* ignore */
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
    void label;
  };

  it.skipIf(isRoot)("does not leak descriptors when a deep leaf or directory open fails", () => {
    // test backend branch
    enableTestWalker();
    runLeakCase("test-backend");
  });

  it.skipIf(isRoot)("[linux-only] closes proc-fd descriptors after failed opens", () => {
    // linux branch (real on Linux; emulated /proc/self/fd on Darwin)
    if (onLinux) {
      setMemoryRetrievalFsForTest(undefined);
      runLeakCase("linux-native");
    } else {
      withLinuxFdEmulation(() => runLeakCase("linux-emulated"));
    }
  });
});

describe("scan caps: truncation vs stop (defect A)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    setMemoryRetrievalFsForTest(undefined);
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function root(files: Record<string, string> = {}): string {
    const d = tmp();
    dirs.push(d);
    writeTree(d, files);
    return d;
  }
  function run(roots: string[], caps?: { files?: number; dirents?: number; depth?: number }) {
    setMemoryRetrievalFsForTest({ useTestNofollowBackend: true, caps });
    const snap = snapshotMemoryRoots(roots.map((d) => rootOf("project", d)));
    return { rels: snap.files.map((f) => f.rel).sort(), truncated: snap.scanTruncated };
  }
  /** n dirents in one dir: `hit.md` plus n-1 non-candidate `.txt` files. */
  function flat(n: number): string {
    const d = root({ "hit.md": "x" });
    for (let i = 0; i < n - 1; i++) fs.writeFileSync(path.join(d, `f${String(i).padStart(5, "0")}.txt`), "");
    return d;
  }

  it("dirent cap, real default: exactly MAX_SCAN_DIRENTS keeps the hit, not truncated", () => {
    const r = run([flat(MAX_SCAN_DIRENTS)]);
    expect(r.rels).toEqual(["hit.md"]);
    expect(r.truncated).toBe(false);
  });

  it("dirent cap, real default: MAX_SCAN_DIRENTS+1 is truncated", () => {
    expect(run([flat(MAX_SCAN_DIRENTS + 1)]).truncated).toBe(true);
  });

  it("dirent overflow in an earlier child keeps the already-listed parent sibling (real default)", () => {
    const d = root({ "a-child/extra.md": "x", "z-hit.md": "x" });
    for (let i = 0; i < MAX_SCAN_DIRENTS - 2; i++) fs.writeFileSync(path.join(d, `f${String(i).padStart(5, "0")}.txt`), "");
    const r = run([d]);
    expect(r.rels).toEqual(["z-hit.md"]);
    expect(r.truncated).toBe(true);
  });

  it("dirent overflow in an earlier child keeps the parent sibling (small cap), later roots contribute no listed files", () => {
    const r = run([root({ "a/extra.md": "x", "z-hit.md": "x" }), root({ "other.md": "x" })], { dirents: 2 });
    expect(r.rels).toEqual(["z-hit.md"]);
    expect(r.truncated).toBe(true);
  });

  it("dirent cap exact fit and -1 (small cap)", () => {
    for (const n of [5, 4]) {
      const r = run([flat(n)], { dirents: 5 });
      expect(r.rels).toEqual(["hit.md"]);
      expect(r.truncated).toBe(false);
    }
    expect(run([flat(6)], { dirents: 5 }).truncated).toBe(true);
  });

  it("dirent budget used up by root 1: root 2 with a .md is a miss, empty or missing is not", () => {
    const first = flat(5);
    expect(run([first, root({ "b.md": "x" })], { dirents: 5 }).truncated).toBe(true);
    expect(run([first, root()], { dirents: 5 }).truncated).toBe(false);
    expect(run([first, path.join(first, "absent")], { dirents: 5 }).truncated).toBe(false);
  });

  it("dirent budget used up inside a root: a non-empty sibling subdir is a miss, an empty one is not", () => {
    const miss = root({ "a.md": "x", "sub/c.md": "x" }); // listing: a.md, sub = 2 dirents
    expect(run([miss], { dirents: 2 }).truncated).toBe(true);
    const ok = root({ "a.md": "x" });
    fs.mkdirSync(path.join(ok, "sub"));
    const r = run([ok], { dirents: 2 });
    expect(r.rels).toEqual(["a.md"]);
    expect(r.truncated).toBe(false);
  });

  it("depth cap skips only deeper dirs: later siblings and roots are still scanned", () => {
    const deep = ["a", "b", "c"].join("/"); // depth 3 with cap 2
    const r1 = root({ [`d/${deep}/x.md`]: "x", "z.md": "x" });
    const r2 = root({ "second.md": "x" });
    const r = run([r1, r2], { depth: 2 });
    expect(r.rels).toEqual(["second.md", "z.md"]);
    expect(r.truncated).toBe(true);
  });

  it("depth cap, real default: a MAX_SCAN_DEPTH+1 deep dir before z.md", () => {
    const deep = Array.from({ length: MAX_SCAN_DEPTH + 1 }, (_, i) => `d${i}`).join("/");
    const r1 = root({ [`a/${deep}/x.md`]: "x", "z.md": "x" });
    const r2 = root({ "second.md": "x" });
    const r = run([r1, r2]);
    expect(r.rels).toEqual(["second.md", "z.md"]);
    expect(r.truncated).toBe(true);
  });

  it("file cap: exactly N candidates then only non-.md siblings and a second root is not truncated", () => {
    for (const n of [3, 2]) {
      const files: Record<string, string> = {};
      for (let i = 0; i < n; i++) files[`f${i}.md`] = "x";
      files["sub/note.txt"] = "x";
      const r = run([root(files), root({ "other.txt": "x" })], { files: 3 });
      expect(r.rels).toHaveLength(n);
      expect(r.truncated).toBe(false);
    }
  });

  it("file cap: one more .md in a later subdir or root is truncated and the first N are kept", () => {
    const base = { "a.md": "x", "b.md": "x", "c.md": "x" };
    const inSub = run([root({ ...base, "sub/note.txt": "x", "sub/d.md": "x" })], { files: 3 });
    expect(inSub.rels).toEqual(["a.md", "b.md", "c.md"]);
    expect(inSub.truncated).toBe(true);
    const inRoot2 = run([root(base), root({ "d.md": "x" })], { files: 3 });
    expect(inRoot2.rels).toEqual(["a.md", "b.md", "c.md"]);
    expect(inRoot2.truncated).toBe(true);
  });

  it("file cap, real default: exactly MAX_SCAN_FILES is not truncated, one more is", () => {
    const d = root();
    for (let i = 0; i < MAX_SCAN_FILES; i++) fs.writeFileSync(path.join(d, `f${String(i).padStart(4, "0")}.md`), "x");
    const other = root({ "o.txt": "x" });
    const exact = run([d, other]);
    expect(exact.rels).toHaveLength(MAX_SCAN_FILES);
    expect(exact.truncated).toBe(false);
    const more = run([d, root({ "z.md": "x" })]);
    expect(more.rels).toHaveLength(MAX_SCAN_FILES);
    expect(more.truncated).toBe(true);
  });
});

describe("mtime precision on real files", () => {
  it("Top-K=1 returns the file newer by less than 1 ms, not the id-first older one", (ctx) => {
    const dir = tmp();
    try {
      // Ids ordered so id-asc would pick the older file (a.md).
      writeTree(dir, { "a.md": "sharedterm", "z.md": "sharedterm" });
      // Same whole millisecond; both within one millisecond: 1000.0002 s vs 1000.0007 s.
      fs.utimesSync(path.join(dir, "a.md"), 1000.0002, 1000.0002);
      fs.utimesSync(path.join(dir, "z.md"), 1000.0007, 1000.0007);
      const a = fs.statSync(path.join(dir, "a.md"), { bigint: true });
      const z = fs.statSync(path.join(dir, "z.md"), { bigint: true });
      if (a.mtimeNs === z.mtimeNs || Math.floor(Number(a.mtimeNs) / 1e6) !== Math.floor(Number(z.mtimeNs) / 1e6)) {
        ctx.skip("filesystem cannot store distinct sub-millisecond mtimes");
        return;
      }
      enableTestWalker();
      const snap = snapshotMemoryRoots([rootOf("task", dir)]);
      const out = rankMemorySnapshot(["sharedterm"], snap, { ...MEMORY_RETRIEVAL_DEFAULTS, topK: 1 });
      expect(out.entries.map((e) => e.id)).toEqual(["task:z.md"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
