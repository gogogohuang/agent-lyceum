import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedAgent } from "../src/config.js";
import {
  MEMORY_RETRIEVAL_DEFAULTS,
  type MemoryRoot,
  type MemoryRetrievalSettings,
  retrieveMemory,
} from "../src/memory-retrieval.js";
import {
  darwinNoFollowAvailable,
  MAX_SCAN_DEPTH,
  MAX_SCAN_DIRENTS,
  MAX_SCAN_FILES,
  pinMemoryRoot,
  readPinnedMemoryFile,
  setMemoryRetrievalFsForTest,
  snapshotMemoryRootsDarwin,
} from "../src/memory-retrieval-fs.js";
import {
  runDarwinMemoryRetrieval,
  setDarwinMemoryRetrievalSpawnForTest,
} from "../src/memory-retrieval-darwin.js";

const onDarwin = process.platform === "darwin";
const hasMkfifo = spawnSync("mkfifo", ["--help"]).error === undefined;

function tmp(): string {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mem-retr-darwin-"));
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

function rootOf(dir: string): MemoryRoot {
  return { scope: "task", dir };
}

function agentOf(dir: string): ResolvedAgent {
  return {
    name: "node-engineer",
    role: "node-engineer",
    runtime: "cursor",
    model: "x",
    memory: { task: dir },
  } as ResolvedAgent;
}

afterEach(() => {
  setDarwinMemoryRetrievalSpawnForTest(undefined);
  setMemoryRetrievalFsForTest(undefined);
});

function ioSkipResult(
  roots: readonly MemoryRoot[],
  keywords: readonly string[],
  settings: MemoryRetrievalSettings,
  spawnResult: Partial<SpawnSyncReturns<string>> & { stdout?: string },
) {
  setDarwinMemoryRetrievalSpawnForTest(() => ({
    status: 0,
    signal: null,
    output: [null, spawnResult.stdout ?? "", ""],
    pid: 1,
    stdout: spawnResult.stdout ?? "",
    stderr: "",
    error: undefined,
    ...spawnResult,
  }));
  return runDarwinMemoryRetrieval(roots, keywords, settings);
}

describe("parent validation / spawn failures", () => {
  const roots: MemoryRoot[] = [{ scope: "task", dir: "/tmp/authorized-root" }];
  const keywords = ["quartzsync"];
  const settings = MEMORY_RETRIEVAL_DEFAULTS;

  const cases: { name: string; result: Partial<SpawnSyncReturns<string>> & { stdout?: string } }[] = [
    { name: "timeout", result: { error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), status: null, stdout: "" } },
    { name: "non-zero exit", result: { status: 2, stdout: '{"entries":[]}' } },
    { name: "partial stdout", result: { status: 0, stdout: '{"entries":[' } },
    {
      name: "oversized excerpt",
      result: {
        status: 0,
        stdout: JSON.stringify({
          entries: [
            {
              scope: "task",
              rel: "ok.md",
              score: 1,
              mtimeMs: 1,
              excerpt: "x".repeat(3000),
              excerptTruncated: true,
              reasons: [{ field: "content", keywordIndex: 0 }],
            },
          ],
          candidates: 1,
          scanTruncated: false,
          skips: {},
        }),
      },
    },
    {
      name: "rel with ..",
      result: {
        status: 0,
        stdout: JSON.stringify({
          entries: [
            {
              scope: "task",
              rel: "../secret.md",
              score: 1,
              mtimeMs: 1,
              excerpt: "bad",
              excerptTruncated: false,
              reasons: [{ field: "path", keywordIndex: 0 }],
            },
          ],
          candidates: 1,
          scanTruncated: false,
          skips: {},
        }),
      },
    },
    {
      name: "keyword index out of range",
      result: {
        status: 0,
        stdout: JSON.stringify({
          entries: [
            {
              scope: "task",
              rel: "ok.md",
              score: 1,
              mtimeMs: 1,
              excerpt: "ok",
              excerptTruncated: false,
              reasons: [{ field: "content", keywordIndex: 99 }],
            },
          ],
          candidates: 1,
          scanTruncated: false,
          skips: {},
        }),
      },
    },
    {
      name: "more entries than Top-K",
      result: {
        status: 0,
        stdout: JSON.stringify({
          entries: Array.from({ length: settings.topK + 1 }, (_, i) => ({
            scope: "task",
            rel: `n${i}.md`,
            score: 1,
            mtimeMs: 1,
            excerpt: "ok",
            excerptTruncated: false,
            reasons: [{ field: "content", keywordIndex: 0 }],
          })),
          candidates: settings.topK + 1,
          scanTruncated: false,
          skips: {},
        }),
      },
    },
    {
      name: "unknown scope",
      result: {
        status: 0,
        stdout: JSON.stringify({
          entries: [
            {
              scope: "evil",
              rel: "ok.md",
              score: 1,
              mtimeMs: 1,
              excerpt: "SECRET_BAD_PATH_OR_TEXT",
              excerptTruncated: false,
              reasons: [{ field: "content", keywordIndex: 0 }],
            },
          ],
          candidates: 1,
          scanTruncated: false,
          skips: {},
        }),
      },
    },
  ];

  for (const c of cases) {
    it(`${c.name} → empty entries and skips.io === 1`, () => {
      const out = ioSkipResult(roots, keywords, settings, c.result);
      expect(out.entries).toEqual([]);
      expect(out.candidates).toBe(0);
      expect(out.skips).toEqual({ io: 1 });
      const blob = JSON.stringify(out);
      expect(blob).not.toContain("SECRET_BAD");
      expect(blob).not.toContain("../secret");
      expect(blob).not.toContain("x".repeat(64));
      if (c.name === "oversized excerpt") expect(blob).not.toMatch(/x{100,}/);
    });
  }
});

describe("spawn contract", () => {
  it("uses shell:false, empty env, 2s SIGKILL, 4MiB maxBuffer, fixed argv", () => {
    const seen: { command: string; args: readonly string[]; options: SpawnSyncOptions }[] = [];
    setDarwinMemoryRetrievalSpawnForTest((command, args, options) => {
      seen.push({ command: String(command), args: args as string[], options: options ?? {} });
      return {
        status: 0,
        signal: null,
        output: [null, JSON.stringify({ entries: [], candidates: 0, scanTruncated: false, skips: {} }), ""],
        pid: 1,
        stdout: JSON.stringify({ entries: [], candidates: 0, scanTruncated: false, skips: {} }),
        stderr: "",
        error: undefined,
      };
    });
    const out = runDarwinMemoryRetrieval([{ scope: "task", dir: "/tmp/r" }], ["quartzsync"], MEMORY_RETRIEVAL_DEFAULTS);
    expect(out.skips.io ?? 0).toBe(0);
    expect(seen).toHaveLength(1);
    const call = seen[0]!;
    expect(call.command).toBe(process.execPath);
    expect(call.options.shell).toBe(false);
    expect(call.options.env).toEqual({});
    expect(call.options.timeout).toBe(2000);
    expect(call.options.killSignal).toBe("SIGKILL");
    expect(call.options.maxBuffer).toBe(4 * 1024 * 1024);
    expect(call.options.input).toContain('"keywords"');
    for (const a of call.args) {
      expect(a).not.toContain("quartzsync");
      expect(a).not.toContain("/tmp/r");
      expect(a).not.toMatch(/NODE_OPTIONS/);
    }
    expect(call.args).not.toEqual(expect.arrayContaining(process.execArgv));
    expect(call.options.env).not.toHaveProperty("NODE_OPTIONS");
  });
});

describe.runIf(onDarwin)("Darwin FS core", () => {
  it("positive control: capability probe and a normal root return entries", () => {
    expect(darwinNoFollowAvailable()).toBe(true);
    const dir = tmp();
    try {
      writeTree(dir, {
        "MEMORY.md": "- [note](note.md)\n",
        "note.md": "quartzsync retrieval note\n",
      });
      const snap = snapshotMemoryRootsDarwin([rootOf(dir)]);
      expect(snap.files.length).toBeGreaterThan(0);
      expect(snap.files.some((f) => f.rel === "note.md")).toBe(true);
      expect(snap.skips.unsupported ?? 0).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retrieval-never-reads-outside-roots", () => {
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
        onRead: (p, buf) => reads.push({ path: p, text: buf.toString("utf8") }),
      });
      const snap = snapshotMemoryRootsDarwin([rootOf(dir)]);
      expect(snap.files.map((f) => f.rel).sort()).toEqual(["safe.md"]);
      expect(snap.skips.unsafe_path).toBe(4);
      expect(reads.every((r) => !r.text.includes("SECRET_OUTSIDE"))).toBe(true);

      const saved = process.cwd();
      try {
        setMemoryRetrievalFsForTest({ useDarwinBackend: true });
        const pinned = pinMemoryRoot(dir);
        expect("fd" in pinned).toBe(true);
        if ("fd" in pinned) {
          const bad = readPinnedMemoryFile(pinned, ["..", "secret.md"], 100);
          expect(bad).toEqual({ ok: false, reason: "unsafe_path" });
          fs.closeSync(pinned.fd);
        }
      } finally {
        try {
          process.chdir(saved);
        } catch {
          /* ignore */
        }
        setMemoryRetrievalFsForTest(undefined);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasMkfifo)("does not hang on a FIFO", () => {
    const dir = tmp();
    try {
      writeTree(dir, { "MEMORY.md": "- [x](x.md)\n", "ok.md": "ok quartzsync\n" });
      expect(spawnSync("mkfifo", [path.join(dir, "x.md")]).status).toBe(0);
      const script = path.join(dir, "fifo-probe.mjs");
      const root = path.resolve(import.meta.dirname, "..");
      fs.writeFileSync(
        script,
        `import { snapshotMemoryRootsDarwin } from ${JSON.stringify(
          pathToFileURL(path.join(root, "src/memory-retrieval-fs.ts")).href,
        )};
const snap = snapshotMemoryRootsDarwin([{ scope: "task", dir: ${JSON.stringify(dir)} }]);
console.log(JSON.stringify({ skips: snap.skips, files: snap.files.map((f) => f.rel) }));
`,
      );
      const r = spawnSync(process.execPath, ["--import", "tsx", script], {
        encoding: "utf8",
        timeout: 15_000, // only a read that blocks gets here; a slow macOS runner needs more than 4 s
        killSignal: "SIGKILL",
        env: {},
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

  it("ancestor-swap trio: symlink open, post-open identity_changed, restore may read", () => {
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

      const baseline = snapshotMemoryRootsDarwin([rootOf(dir)]);
      expect(baseline.files.some((f) => f.rel === "sub/leaf.md")).toBe(true);

      {
        const reads: string[] = [];
        setMemoryRetrievalFsForTest({
          onRead: (p) => reads.push(p),
          beforeOpen: (kind, components) => {
            if (kind !== "file" || components.join("/") !== "sub/leaf.md") return;
            if (fs.existsSync(sub) && !fs.lstatSync(sub).isSymbolicLink()) {
              fs.renameSync(sub, subBackup);
              fs.symlinkSync(outside, sub);
            }
          },
        });
        const snap = snapshotMemoryRootsDarwin([rootOf(dir)]);
        expect(snap.files.some((f) => f.rel === "sub/leaf.md")).toBe(false);
        expect(reads.some((p) => p.endsWith("leaf.md"))).toBe(false);
        expect(snap.skips.unsafe_path ?? 0).toBeGreaterThanOrEqual(1);
        if (fs.existsSync(sub) && fs.lstatSync(sub).isSymbolicLink()) {
          fs.unlinkSync(sub);
          fs.renameSync(subBackup, sub);
        }
      }

      {
        const reads: string[] = [];
        setMemoryRetrievalFsForTest({
          onRead: (p) => reads.push(p),
          afterLeafOpen: (components) => {
            if (components.join("/") !== "sub/leaf.md") return;
            if (fs.existsSync(sub) && !fs.lstatSync(sub).isSymbolicLink()) {
              fs.renameSync(sub, subBackup);
              fs.symlinkSync(outside, sub);
            }
          },
        });
        const snap = snapshotMemoryRootsDarwin([rootOf(dir)]);
        expect(snap.files.some((f) => f.rel === "sub/leaf.md")).toBe(false);
        expect(reads.some((p) => p.endsWith("leaf.md"))).toBe(false);
        expect((snap.skips.identity_changed ?? 0) + (snap.skips.unsafe_path ?? 0)).toBeGreaterThanOrEqual(1);
        if (fs.existsSync(sub) && fs.lstatSync(sub).isSymbolicLink()) {
          fs.unlinkSync(sub);
          fs.renameSync(subBackup, sub);
        }
      }

      {
        const reads: string[] = [];
        setMemoryRetrievalFsForTest({
          onRead: (p) => reads.push(p),
          beforeOpen: (kind, components) => {
            if (kind !== "file" || components.join("/") !== "sub/leaf.md") return;
            fs.renameSync(sub, subBackup);
            fs.symlinkSync(outside, sub);
            fs.unlinkSync(sub);
            fs.renameSync(subBackup, sub);
          },
        });
        const snap = snapshotMemoryRootsDarwin([rootOf(dir)]);
        expect(snap.files.some((f) => f.rel === "sub/leaf.md")).toBe(true);
        expect(reads.some((p) => p.endsWith("leaf.md"))).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scan limits: file cap truncates; depth/dirent caps set scanTruncated", () => {
    const dir = tmp();
    try {
      const files: Record<string, string> = { "MEMORY.md": "" };
      for (let i = 0; i < MAX_SCAN_FILES + 5; i++) {
        files[`n${String(i).padStart(4, "0")}.md`] = `body ${i} quartzsync\n`;
      }
      writeTree(dir, files);
      const snap = snapshotMemoryRootsDarwin([rootOf(dir)]);
      expect(snap.scanTruncated).toBe(true);
      expect(snap.files.length).toBeLessThanOrEqual(MAX_SCAN_FILES);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const deep = tmp();
    try {
      let cur = deep;
      for (let d = 0; d < MAX_SCAN_DEPTH + 3; d++) {
        cur = path.join(cur, `d${d}`);
        fs.mkdirSync(cur);
        fs.writeFileSync(path.join(cur, "skip.txt"), "t");
      }
      const snap = snapshotMemoryRootsDarwin([rootOf(deep)]);
      expect(snap.scanTruncated).toBe(true);
    } finally {
      fs.rmSync(deep, { recursive: true, force: true });
    }

    const flood = tmp();
    try {
      for (let i = 0; i < MAX_SCAN_DIRENTS + 10; i++) {
        fs.writeFileSync(path.join(flood, `f${String(i).padStart(5, "0")}.txt`), "t");
      }
      const snap = snapshotMemoryRootsDarwin([rootOf(flood)]);
      expect(snap.scanTruncated).toBe(true);
    } finally {
      fs.rmSync(flood, { recursive: true, force: true });
    }
  });

  it("retrieveMemory leaves process.cwd unchanged", () => {
    const dir = tmp();
    const before = process.cwd();
    try {
      writeTree(dir, {
        "MEMORY.md": "- [note](note.md)\n",
        "note.md": "quartzsync retrieval note\n",
      });
      // Force helper path (no injected snapshot).
      const out = retrieveMemory("quartzsync retrieval", agentOf(dir), MEMORY_RETRIEVAL_DEFAULTS);
      expect(process.cwd()).toBe(before);
      expect(out.entries.some((e) => e.rel === "note.md")).toBe(true);
      expect(out.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      expect(process.cwd()).toBe(before);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(onDarwin)("end-to-end helper (dev mode)", () => {
  it("spawns the real helper from source and returns the expected task entry", () => {
    const dir = tmp();
    try {
      writeTree(dir, {
        "MEMORY.md": "- [note](note.md)\n",
        "note.md": "quartzsync retrieval note\n",
      });
      setDarwinMemoryRetrievalSpawnForTest(undefined);
      const started = Date.now();
      const out = runDarwinMemoryRetrieval([rootOf(dir)], ["quartzsync"], MEMORY_RETRIEVAL_DEFAULTS);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(out.skips.io ?? 0).toBe(0);
      expect(out.entries.some((e) => e.id === "task:note.md")).toBe(true);
      expect(out.entries[0]?.path).toBe(path.join(dir, "note.md"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
