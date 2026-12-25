/**
 * Out-of-process Darwin memory retrieval helper (#212 / Spec 34 §2.1 step 3).
 *
 * Parent: runDarwinMemoryRetrieval — spawnSync with empty env, fixed timeout, validated stdout.
 * Child: stdin JSON → Darwin snapshot + rankMemorySnapshot → stdout JSON (no absolute paths).
 * chdir only ever happens in the helper process.
 */
import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type MemoryRetrievalRankResult,
  type MemoryRetrievalSettings,
  type MemoryRoot,
  type MemoryScope,
  type MemorySkips,
  type RetrievedMemory,
  type MemoryRetrievalRules,
  type MemorySnapshot,
  admittedNotes,
  matchableTerms,
  memoryRetrievalRulesForEval,
  rankMemorySnapshot,
  setMemoryRetrievalRulesForEval,
} from "./memory-retrieval.js";
import {
  type AuthorizedRequest,
  type AuthorizedResult,
  type Exclusion,
  exclusionMatcher,
  runPinnedOperation,
  snapshotMemoryRoots,
  snapshotMemoryRootsDarwin,
} from "./memory-retrieval-fs.js";

const HELPER_TIMEOUT_MS = 2000;
const HELPER_MAX_BUFFER = 4 * 1024 * 1024;
const REL_MAX_BYTES = 4096;
const EXCERPT_MAX_BYTES = 2048;
const REASONS_MAX = 512;

const SCOPES = new Set<MemoryScope>(["global", "project", "task", "shared-global", "shared-project"]);
const FIELDS = new Set(["title", "tag", "path", "content"]);

type WireReason = { field: string; keywordIndex: number };
type WireEntry = {
  scope: string;
  rootIndex: number;
  rel: string;
  score: number;
  mtimeMs: number;
  excerpt: string;
  excerptTruncated: boolean;
  reasons: WireReason[];
};
type WireResult = {
  entries: WireEntry[];
  candidates: number;
  scanTruncated: boolean;
  skips: MemorySkips;
};

type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => SpawnSyncReturns<string | Buffer>;

let spawnImpl: SpawnFn = spawnSync as SpawnFn;

/** Test-only: replace spawnSync for parent validation / contract checks. */
export function setDarwinMemoryRetrievalSpawnForTest(next: SpawnFn | undefined): void {
  spawnImpl = next ?? (spawnSync as SpawnFn);
}

function ioFailure(): MemoryRetrievalRankResult {
  return { entries: [], candidates: 0, scanTruncated: false, skips: { io: 1 } };
}

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function validRel(rel: string): boolean {
  if (!rel || utf8Bytes(rel) > REL_MAX_BYTES) return false;
  const parts = rel.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === ".." || p.includes("\0")) return false;
  }
  return true;
}

function isSafeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n);
}

function parseWire(raw: string, roots: readonly MemoryRoot[], keywords: readonly string[], settings: MemoryRetrievalSettings): MemoryRetrievalRankResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  if (!Array.isArray(o.entries)) return undefined;
  if (o.entries.length > settings.topK) return undefined;
  if (typeof o.scanTruncated !== "boolean") return undefined;
  if (!isSafeInt(o.candidates) || o.candidates < 0) return undefined;
  if (!o.skips || typeof o.skips !== "object" || Array.isArray(o.skips)) return undefined;

  const skips: MemorySkips = {};
  for (const [k, v] of Object.entries(o.skips as Record<string, unknown>)) {
    if (!isSafeInt(v) || v < 0) return undefined;
    skips[k as keyof MemorySkips] = v;
  }

  const terms = matchableTerms(keywords);
  const entries: RetrievedMemory[] = [];
  for (const item of o.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const e = item as Record<string, unknown>;
    if (typeof e.scope !== "string" || !SCOPES.has(e.scope as MemoryScope)) return undefined;
    const scope = e.scope as MemoryScope;
    const root = isSafeInt(e.rootIndex) ? roots[e.rootIndex] : undefined;
    if (!root || root.scope !== scope) return undefined;
    if (typeof e.rel !== "string" || !validRel(e.rel)) return undefined;
    if (!isSafeInt(e.score) || e.score <= 0) return undefined;
    if (typeof e.mtimeMs !== "number" || !Number.isFinite(e.mtimeMs)) return undefined;
    if (typeof e.excerpt !== "string" || utf8Bytes(e.excerpt) > EXCERPT_MAX_BYTES) return undefined;
    if (typeof e.excerptTruncated !== "boolean") return undefined;
    if (!Array.isArray(e.reasons) || e.reasons.length > REASONS_MAX) return undefined;

    const reasons: string[] = [];
    for (const r of e.reasons) {
      if (!r || typeof r !== "object" || Array.isArray(r)) return undefined;
      const wr = r as Record<string, unknown>;
      if (typeof wr.field !== "string" || !FIELDS.has(wr.field)) return undefined;
      if (!isSafeInt(wr.keywordIndex) || wr.keywordIndex < 0 || wr.keywordIndex >= terms.length) return undefined;
      reasons.push(`${wr.field}:${terms[wr.keywordIndex]}`);
    }

    const abs = path.join(root.dir, e.rel);
    entries.push({
      id: `${scope}:${e.rel}`,
      scope,
      rel: e.rel,
      path: abs,
      score: e.score,
      reasons,
      mtimeMs: e.mtimeMs,
      excerpt: e.excerpt,
      excerptTruncated: e.excerptTruncated,
    });
  }

  return {
    entries,
    candidates: o.candidates,
    scanTruncated: o.scanTruncated,
    skips,
  };
}

function resolveHelperArgv(): string[] | undefined {
  const self = fileURLToPath(import.meta.url);
  const here = path.dirname(self);
  const distJs = path.join(here, "memory-retrieval-darwin.js");
  const srcTs = path.join(here, "memory-retrieval-darwin.ts");
  // Release: adjacent compiled emit (tsc already emits under dist/).
  if (self.endsWith(".js") && fs.existsSync(distJs)) return [distJs];
  if (fs.existsSync(distJs) && !self.endsWith(".ts")) return [distJs];
  // Known source / Vitest: adjacent .ts + package-local tsx via --import URL (never process.execArgv).
  if (!fs.existsSync(srcTs)) return undefined;
  try {
    const require = createRequire(import.meta.url);
    return ["--import", pathToFileURL(require.resolve("tsx")).href, srcTs];
  } catch {
    return undefined;
  }
}

function callHelper(input: unknown): string | undefined {
  const helperArgs = resolveHelperArgv();
  if (!helperArgs) return undefined;
  const stdin = JSON.stringify(input);
  let result: SpawnSyncReturns<string | Buffer>;
  try {
    result = spawnImpl(process.execPath, helperArgs, {
      input: stdin,
      encoding: "utf8",
      shell: false,
      env: {},
      timeout: HELPER_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: HELPER_MAX_BUFFER,
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
  if (result.error || result.status !== 0 || result.signal) return undefined;
  const stdout = typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8");
  return stdout.trim() || undefined;
}

export function runDarwinMemoryRetrieval(
  roots: readonly MemoryRoot[],
  keywords: readonly string[],
  settings: MemoryRetrievalSettings,
  names: readonly string[] = [],
): MemoryRetrievalRankResult {
  const raw = callHelper({ roots, keywords, names, settings, evalRules: memoryRetrievalRulesForEval() });
  return (raw && parseWire(raw, roots, keywords, settings)) || ioFailure();
}

export function runDarwinAuthorizedOperation(request: AuthorizedRequest): AuthorizedResult {
  const raw = callHelper({ operation: request });
  if (raw) {
    try {
      return JSON.parse(raw) as AuthorizedResult;
    } catch {
      // A partial response is an I/O error.
    }
  }
  return { ok: false, reason: "io" };
}

/** Note bytes one snapshot keeps; base64 of this stays inside the helper's output buffer. */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

type WireNote = { rootIndex: number; rel: string; base64: string; truncated: boolean };

/**
 * Excluded files go first, so they neither supersede a note nor use up the size limit.
 * Admission comes before that limit: a note cut by it must still supersede the ones that stay.
 */
function snapshotToWire(scanned: MemorySnapshot, roots: readonly MemoryRoot[], exclusion: Exclusion) {
  const excluded = exclusionMatcher(exclusion);
  const snapshot = { ...scanned, files: scanned.files.filter((file) => !excluded(file.path)) };
  const { notes, skips } = admittedNotes(snapshot);
  const admitted = new Set(notes.map((note) => note.path));
  let bytes = 0;
  let scanTruncated = snapshot.scanTruncated;
  const files: WireNote[] = [];
  for (const file of snapshot.files) {
    if (!admitted.has(file.path)) continue;
    bytes += file.read.buf.length;
    if (bytes > MAX_SNAPSHOT_BYTES) {
      scanTruncated = true;
      break;
    }
    const rootIndex = roots.findIndex((root) => root.scope === file.scope && path.join(root.dir, file.rel) === file.path);
    files.push({ rootIndex, rel: file.rel, base64: file.read.buf.toString("base64"), truncated: file.read.truncated });
  }
  return { files, scanTruncated, skips };
}

/** The admitted notes of the bounded memory scanner, without indexes, through the helper on macOS. */
export function snapshotAuthorizedNotes(roots: readonly MemoryRoot[], exclusion: Exclusion): MemorySnapshot {
  let wire: ReturnType<typeof snapshotToWire> | undefined;
  if (process.platform === "darwin") {
    const raw = callHelper({ snapshot: roots, exclusion });
    try {
      wire = raw ? JSON.parse(raw) as typeof wire : undefined;
    } catch {
      // A partial response is an I/O error.
    }
  } else {
    wire = snapshotToWire(snapshotMemoryRoots(roots), roots, exclusion);
  }
  if (!wire) return { indexes: [], files: [], scanTruncated: true, skips: { io: 1 } };
  const files = wire.files.flatMap(({ rootIndex, rel, base64, truncated }) => {
    const root = roots[rootIndex];
    if (!root || !validRel(rel)) return [];
    const read = { ok: true as const, buf: Buffer.from(base64, "base64"), mtimeMs: 0, truncated };
    return [{ scope: root.scope, rel, path: path.join(root.dir, rel), read }];
  });
  return { indexes: [], files, scanTruncated: wire.scanTruncated, skips: wire.skips };
}

/** Several authorized operations in one helper process. */
export function runAuthorizedOperations(requests: readonly AuthorizedRequest[]): AuthorizedResult[] {
  if (process.platform !== "darwin") return requests.map((request) => runPinnedOperation(request));
  const raw = requests.length ? callHelper({ operations: requests }) : undefined;
  try {
    const parsed = raw ? JSON.parse(raw) as AuthorizedResult[] : [];
    if (parsed.length === requests.length) return parsed;
  } catch {
    // A partial response is an I/O error.
  }
  return requests.map(() => ({ ok: false, reason: "io" }));
}

function toWire(ranked: MemoryRetrievalRankResult, keywords: readonly string[], roots: readonly MemoryRoot[]): WireResult {
  const indexOf = new Map(matchableTerms(keywords).map((k, i) => [k, i]));
  return {
    entries: ranked.entries.map((e) => ({
      scope: e.scope,
      rootIndex: roots.findIndex((root) => root.scope === e.scope && path.join(path.resolve(root.dir), e.rel) === e.path),
      rel: e.rel,
      score: e.score,
      mtimeMs: e.mtimeMs,
      excerpt: e.excerpt,
      excerptTruncated: e.excerptTruncated,
      reasons: e.reasons.map((r) => {
        const colon = r.indexOf(":");
        const field = colon === -1 ? r : r.slice(0, colon);
        const keyword = colon === -1 ? "" : r.slice(colon + 1);
        return { field, keywordIndex: indexOf.get(keyword) ?? -1 };
      }),
    })),
    candidates: ranked.candidates,
    scanTruncated: ranked.scanTruncated,
    skips: ranked.skips,
  };
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

function helperMain(): void {
  let raw: string;
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    process.exit(2);
  }
  let input: { snapshot?: MemoryRoot[]; exclusion?: Exclusion; operations?: AuthorizedRequest[]; operation?: AuthorizedRequest; roots?: MemoryRoot[]; keywords?: string[]; names?: string[]; settings?: MemoryRetrievalSettings; evalRules?: Partial<MemoryRetrievalRules> };
  try {
    input = JSON.parse(raw) as typeof input;
  } catch {
    process.exit(2);
  }
  if (input.snapshot) {
    if (!input.exclusion) process.exit(2);
    const snapshot = snapshotMemoryRootsDarwin(input.snapshot);
    process.stdout.write(JSON.stringify(snapshotToWire(snapshot, input.snapshot, input.exclusion)));
    return;
  }
  if (input.operations) {
    process.stdout.write(JSON.stringify(input.operations.map((operation) => runPinnedOperation(operation, true))));
    return;
  }
  if (input.operation) {
    process.stdout.write(JSON.stringify(runPinnedOperation(input.operation, true)));
    return;
  }
  if (!Array.isArray(input.roots) || !Array.isArray(input.keywords) || !input.settings) {
    process.exit(2);
  }
  setMemoryRetrievalRulesForEval(input.evalRules);
  const snap = snapshotMemoryRootsDarwin(input.roots);
  const ranked = rankMemorySnapshot(input.keywords, snap, input.settings, input.names);
  const wire = toWire(ranked, input.keywords, input.roots);
  if (wire.entries.some((e) => e.reasons.some((r) => r.keywordIndex < 0))) {
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(wire)}\n`);
}

if (isDirectRun()) {
  helperMain();
}
