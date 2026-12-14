/**
 * Deterministic memory keyword ranking and authorized retrieveMemory (#212 / Spec 34).
 *
 * Pure snapshot ranking has no filesystem I/O. retrieveMemory pins agent memory roots
 * (via memory-retrieval-fs) before scoring.
 */
import path from "node:path";
import YAML from "yaml";
import type { ResolvedAgent } from "./config.js";
import { compareContextItemIds } from "./context-select.js";
import { REQUIRED_SECTIONS } from "./format.js";
import { cutUtf8 } from "./fs-util.js";
import { runDarwinMemoryRetrieval } from "./memory-retrieval-darwin.js";
import { snapshotMemoryRoots } from "./memory-retrieval-fs.js";

export type MemoryScope = "global" | "project" | "task" | "shared-global" | "shared-project";

/** Root directory admitted for retrieval (dispatcher-internal). */
export type MemoryRoot = { scope: MemoryScope; dir: string };

export interface MemoryRetrievalWeights {
  title: number;
  tag: number;
  path: number;
  content: number;
}

export interface MemoryRetrievalSettings {
  topK: number;
  weights: MemoryRetrievalWeights;
}

export const MEMORY_RETRIEVAL_DEFAULTS: MemoryRetrievalSettings = {
  topK: 5,
  weights: { title: 3, tag: 3, path: 3, content: 1 },
};

export const MAX_KEYWORDS = 128;
export const ENTRY_READ_LIMIT = 64 * 1024;
export const RETRIEVED_ENTRY_LIMIT = 2048;

export type MemoryReadSkip = "unsupported" | "unsafe_path" | "identity_changed" | "not_regular" | "io";
export type MemorySkip = MemoryReadSkip | "invalid_frontmatter";
export type MemorySkips = Partial<Record<MemorySkip, number>>;

export type MemoryRead =
  | { ok: true; buf: Buffer; mtimeMs: number; /** Full stat precision; sort key only, never serialized. Absent in fake reads: derived from mtimeMs. */ mtimeNs?: bigint; truncated: boolean }
  | { ok: false; reason: MemoryReadSkip };

export interface MemorySnapshot {
  indexes: { scope: MemoryScope; buf: Buffer }[];
  files: { scope: MemoryScope; rel: string; path: string; read: Extract<MemoryRead, { ok: true }> }[];
  scanTruncated: boolean;
  skips: MemorySkips;
}

export interface RetrievedMemory {
  id: string;
  scope: MemoryScope;
  rel: string;
  path: string;
  score: number;
  reasons: string[];
  mtimeMs: number;
  excerpt: string;
  excerptTruncated: boolean;
}

export type MemoryRetrievalRankResult = Omit<
  {
    entries: RetrievedMemory[];
    candidates: number;
    scanTruncated: boolean;
    skips: MemorySkips;
    durationMs: number;
  },
  "durationMs"
>;

export interface MemoryRetrievalResult extends MemoryRetrievalRankResult {
  durationMs: number;
}

export interface MemoryRetrievalDeps {
  /** Injected only by trusted callers / tests. */
  snapshot?: (roots: readonly MemoryRoot[]) => MemorySnapshot;
  now?: () => number;
}

const STOPWORDS = new Set([
  "about",
  "after",
  "all",
  "also",
  "and",
  "any",
  "are",
  "been",
  "before",
  "being",
  "but",
  "can",
  "could",
  "for",
  "from",
  "had",
  "has",
  "have",
  "into",
  "its",
  "may",
  "more",
  "must",
  "only",
  "other",
  "should",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "use",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

const SECTION_STOPWORDS = new Set(
  Object.values(REQUIRED_SECTIONS)
    .flat()
    .flatMap((heading) =>
      heading
        .normalize("NFKC")
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => [...t].length >= 3),
    ),
);

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;

type FieldName = keyof MemoryRetrievalWeights;
const FIELD_ORDER: FieldName[] = ["title", "tag", "path", "content"];

function isDroppedToken(tok: string): boolean {
  return STOPWORDS.has(tok) || SECTION_STOPWORDS.has(tok);
}

/** Emit normalized tokens in first-seen scan order (no dedupe / cap). */
function emitTokens(text: string): string[] {
  const norm = text.normalize("NFKC").toLowerCase();
  const chars = [...norm];
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (CJK_CHAR.test(ch)) {
      const start = i;
      i++;
      while (i < chars.length && CJK_CHAR.test(chars[i]!)) i++;
      const run = chars.slice(start, i);
      if (run.length >= 2) {
        for (let j = 0; j < run.length - 1; j++) out.push(run[j]! + run[j + 1]!);
      }
      continue;
    }
    if (WORD_CHAR.test(ch)) {
      const start = i;
      i++;
      while (i < chars.length && WORD_CHAR.test(chars[i]!) && !CJK_CHAR.test(chars[i]!)) i++;
      const tok = chars.slice(start, i).join("");
      if ([...tok].length >= 3 && !isDroppedToken(tok)) out.push(tok);
      continue;
    }
    i++;
  }
  return out;
}

export function extractKeywords(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of emitTokens(text)) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

function fieldTokenSet(text: string): Set<string> {
  return new Set(emitTokens(text));
}

function copySkips(skips: MemorySkips): MemorySkips {
  return { ...skips };
}

function bumpSkip(skips: MemorySkips, key: MemorySkip): void {
  skips[key] = (skips[key] ?? 0) + 1;
}

type FrontmatterParse =
  | { kind: "plain" | "valid"; body: string; data: Record<string, unknown> }
  | { kind: "invalid" };

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const FENCE_LF = Buffer.from("---\n");
const FENCE_CRLF = Buffer.from("---\r\n");
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function openingFenceLength(buf: Buffer, offset: number): number {
  if (offset + 4 <= buf.length && buf.subarray(offset, offset + 4).equals(FENCE_LF)) return 4;
  if (offset + 5 <= buf.length && buf.subarray(offset, offset + 5).equals(FENCE_CRLF)) return 5;
  return -1;
}

/** Index of the first complete LF/CRLF (or EOF) line that is exactly `---`. */
function findClosingFence(buf: Buffer, start: number, truncated: boolean): number {
  let i = start;
  while (i <= buf.length) {
    let j = i;
    while (j < buf.length && buf[j] !== 0x0a) j++;
    const hasNl = j < buf.length;
    let contentEnd = j;
    if (hasNl && contentEnd > i && buf[contentEnd - 1] === 0x0d) contentEnd--;
    const isFence =
      contentEnd - i === 3 && buf[i] === 0x2d && buf[i + 1] === 0x2d && buf[i + 2] === 0x2d;
    if (isFence) {
      if (!hasNl && truncated) return -1;
      return i;
    }
    if (!hasNl) return -1;
    i = j + 1;
  }
  return -1;
}

function bodyStartAfterFence(buf: Buffer, fenceAt: number): number {
  const after = fenceAt + 3;
  if (after < buf.length && buf[after] === 0x0d && after + 1 < buf.length && buf[after + 1] === 0x0a) {
    return after + 2;
  }
  if (after < buf.length && buf[after] === 0x0a) return after + 1;
  return after; // EOF fence with no trailing newline
}

/**
 * Parse optional YAML frontmatter from an already-read memory buffer.
 * `truncated` is true when the read hit ENTRY_READ_LIMIT (closing fence may lie past the cap).
 * Fences are located against the input bytes; only the header is decoded strictly.
 */
export function parseMemoryFrontmatter(buf: Buffer, truncated: boolean): FrontmatterParse {
  let offset = 0;
  if (buf.length >= 3 && buf.subarray(0, 3).equals(BOM)) offset = 3;

  const openLen = openingFenceLength(buf, offset);
  if (openLen < 0) {
    // No opening fence: plain document. Opening BOM is stripped for body text.
    return { kind: "plain", body: buf.subarray(offset).toString("utf8"), data: {} };
  }

  const headerStart = offset + openLen;
  const closeAt = findClosingFence(buf, headerStart, truncated);
  if (closeAt < 0) return { kind: "invalid" };

  const headerBuf = buf.subarray(headerStart, closeAt);
  let header: string;
  try {
    header = strictUtf8.decode(headerBuf);
  } catch {
    return { kind: "invalid" };
  }

  const body = buf.subarray(bodyStartAfterFence(buf, closeAt)).toString("utf8");

  let doc: ReturnType<typeof YAML.parseDocument>;
  try {
    doc = YAML.parseDocument(header, { uniqueKeys: true });
  } catch {
    return { kind: "invalid" };
  }
  if (doc.errors.length > 0 || doc.warnings.length > 0) return { kind: "invalid" };

  // Empty / comment-only header → empty mapping. Explicit null (or any non-mapping) is invalid.
  if (doc.contents == null) {
    return { kind: "valid", body, data: {} };
  }

  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return { kind: "invalid" };
  }
  if (data === null || data === undefined || typeof data !== "object" || Array.isArray(data)) {
    return { kind: "invalid" };
  }

  return { kind: "valid", body, data: data as Record<string, unknown> };
}

function metaRecord(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const m = data.metadata;
  if (m && typeof m === "object" && !Array.isArray(m)) return m as Record<string, unknown>;
  return undefined;
}

function statusExcluded(status: unknown): boolean {
  return status === "superseded" || status === "invalidated";
}

/** Either top-level or nested status/boolean independently excludes the row. */
function isInvalidatedOrSuperseded(data: Record<string, unknown>): boolean {
  const meta = metaRecord(data);
  if (statusExcluded(data.status) || statusExcluded(meta?.status)) return true;
  if (data.invalidated === true || meta?.invalidated === true) return true;
  return false;
}

function dedupeKeywords(keywords: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of keywords) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

function stringField(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function basenameStem(rel: string): string {
  const base = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
  return base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
}

function entryAliases(rel: string, data: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  out.add(basenameStem(rel));
  const id = stringField(data.id);
  const name = stringField(data.name);
  if (id) out.add(id);
  if (name) out.add(name);
  return out;
}

function indexTitlesByRel(indexes: MemorySnapshot["indexes"], scope: MemoryScope): Map<string, string> {
  const out = new Map<string, string>();
  for (const idx of indexes) {
    if (idx.scope !== scope) continue;
    let text: string;
    try {
      text = idx.buf.toString("utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /\[([^\]]*)\]\(([^)]+)\)(.*)$/.exec(line);
      if (!m) continue;
      const rel = m[2]!.trim();
      if (!rel || out.has(rel)) continue;
      const title = `${m[1] ?? ""}${m[3] ?? ""}`;
      out.set(rel, title);
    }
  }
  return out;
}

function indexTitlesByScope(
  indexes: MemorySnapshot["indexes"],
): Map<MemoryScope, Map<string, string>> {
  const out = new Map<MemoryScope, Map<string, string>>();
  const scopes = new Set<MemoryScope>();
  for (const idx of indexes) scopes.add(idx.scope);
  for (const scope of scopes) out.set(scope, indexTitlesByRel(indexes, scope));
  return out;
}

type RankCandidate = {
  scope: MemoryScope;
  rel: string;
  path: string;
  mtimeMs: number;
  mtimeNs: bigint;
  body: string;
  data: Record<string, unknown>;
  aliases: Set<string>;
  id: string;
  readTruncated: boolean;
};

function tarjanScc(n: number, adj: number[][]): number[] {
  let time = 0;
  const disc = Array.from({ length: n }, () => -1);
  const low = Array.from({ length: n }, () => 0);
  const stack: number[] = [];
  const onStack = Array.from({ length: n }, () => false);
  const comp = Array.from({ length: n }, () => -1);
  let compId = 0;

  function strongconnect(v: number): void {
    disc[v] = low[v] = time++;
    stack.push(v);
    onStack[v] = true;
    for (const w of adj[v]!) {
      if (disc[w] === -1) {
        strongconnect(w);
        low[v] = Math.min(low[v]!, low[w]!);
      } else if (onStack[w]) {
        low[v] = Math.min(low[v]!, disc[w]!);
      }
    }
    if (low[v] === disc[v]) {
      for (;;) {
        const w = stack.pop()!;
        onStack[w] = false;
        comp[w] = compId;
        if (w === v) break;
      }
      compId++;
    }
  }

  for (let v = 0; v < n; v++) if (disc[v] === -1) strongconnect(v);
  return comp;
}

/** Drop superseded targets within one scope using Spec 34's effective graph. */
function filterSuperseded(entries: RankCandidate[]): RankCandidate[] {
  if (entries.length === 0) return entries;
  const n = entries.length;

  // Index aliases once per scope; resolve unique targets by lookup.
  const aliasIndex = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    for (const name of entries[i]!.aliases) {
      const list = aliasIndex.get(name);
      if (list) list.push(i);
      else aliasIndex.set(name, [i]);
    }
  }

  const adj: number[][] = Array.from({ length: n }, () => []);
  const edgeSeen = Array.from({ length: n }, () => new Set<number>());

  for (let i = 0; i < n; i++) {
    const raw = stringList(entries[i]!.data.supersedes);
    for (const name of raw) {
      const hits = aliasIndex.get(name);
      if (!hits || hits.length !== 1) continue;
      const j = hits[0]!;
      if (j === i) continue;
      if (edgeSeen[i]!.has(j)) continue;
      edgeSeen[i]!.add(j);
      adj[i]!.push(j);
    }
  }

  const comp = tarjanScc(n, adj);
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    for (const j of adj[i]!) {
      if (comp[i] !== comp[j]) edges.push([i, j]);
    }
  }

  const outAdj: number[][] = Array.from({ length: n }, () => []);
  const indeg = Array.from({ length: n }, () => 0);
  for (const [a, b] of edges) {
    outAdj[a]!.push(b);
    indeg[b]!++;
  }

  const excluded = new Set<number>();
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) queue.push(i);
  queue.sort((a, b) => compareContextItemIds(entries[a]!.id, entries[b]!.id));

  while (queue.length) {
    const i = queue.shift()!;
    if (!excluded.has(i)) {
      for (const j of outAdj[i]!) excluded.add(j);
    }
    for (const j of outAdj[i]!) {
      indeg[j]!--;
      if (indeg[j] === 0) {
        queue.push(j);
        queue.sort((a, b) => compareContextItemIds(entries[a]!.id, entries[b]!.id));
      }
    }
  }

  return entries.filter((_, i) => !excluded.has(i));
}

function tagText(data: Record<string, unknown>): string {
  const meta = metaRecord(data);
  const parts: string[] = [];
  for (const v of stringList(data.tags)) parts.push(v);
  if (meta) for (const v of stringList(meta.tags)) parts.push(v);
  const type = stringField(data.type);
  const metaType = meta ? stringField(meta.type) : undefined;
  if (type) parts.push(type);
  if (metaType) parts.push(metaType);
  return parts.join("\n");
}

function titleText(indexTitle: string | undefined, data: Record<string, unknown>): string {
  const parts: string[] = [];
  if (indexTitle) parts.push(indexTitle);
  for (const key of ["name", "description", "title"] as const) {
    const v = stringField(data[key]);
    if (v) parts.push(v);
  }
  return parts.join("\n");
}

function scoreEntry(
  keywords: readonly string[],
  fields: Record<FieldName, Set<string>>,
  weights: MemoryRetrievalWeights,
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];
  for (const field of FIELD_ORDER) {
    const w = weights[field];
    const tokens = fields[field];
    for (const k of keywords) {
      if (!tokens.has(k)) continue;
      if (w > 0) {
        score += w;
        reasons.push(`${field}:${k}`);
      }
    }
  }
  return { score, reasons };
}

function excerptOf(
  body: string,
  readTruncated: boolean,
): { excerpt: string; excerptTruncated: boolean } {
  const buf = Buffer.from(body, "utf8");
  if (buf.length <= RETRIEVED_ENTRY_LIMIT) {
    return { excerpt: body, excerptTruncated: readTruncated };
  }
  const cut = cutUtf8(buf, RETRIEVED_ENTRY_LIMIT);
  return { excerpt: cut.toString("utf8"), excerptTruncated: true };
}

/**
 * Rank an admitted memory snapshot. Does not open files or mutate `snapshot`.
 * Empty `keywords` yields no entries and copies scan/skip metadata.
 */
export function rankMemorySnapshot(
  keywords: readonly string[],
  snapshot: MemorySnapshot,
  settings: MemoryRetrievalSettings,
): MemoryRetrievalRankResult {
  const skips = copySkips(snapshot.skips);
  const scanTruncated = snapshot.scanTruncated;
  const uniqueKeywords = dedupeKeywords(keywords);

  if (uniqueKeywords.length === 0) {
    return { entries: [], candidates: 0, scanTruncated, skips };
  }

  const byScope = new Map<MemoryScope, RankCandidate[]>();

  for (const file of snapshot.files) {
    const parsed = parseMemoryFrontmatter(file.read.buf, file.read.truncated);
    if (parsed.kind === "invalid") {
      bumpSkip(skips, "invalid_frontmatter");
      continue;
    }
    const data = parsed.data;
    const body = parsed.body;
    if (parsed.kind === "valid" && isInvalidatedOrSuperseded(data)) continue;

    const id = `${file.scope}:${file.rel}`;
    const cand: RankCandidate = {
      scope: file.scope,
      rel: file.rel,
      path: file.path,
      mtimeMs: file.read.mtimeMs,
      mtimeNs: file.read.mtimeNs ?? BigInt(Math.round(file.read.mtimeMs * 1e6)),
      body,
      data,
      aliases: entryAliases(file.rel, data),
      id,
      readTruncated: file.read.truncated,
    };
    const list = byScope.get(file.scope) ?? [];
    list.push(cand);
    byScope.set(file.scope, list);
  }

  const active: RankCandidate[] = [];
  for (const [, list] of byScope) {
    active.push(...filterSuperseded(list));
  }

  const titlesByScope = indexTitlesByScope(snapshot.indexes);
  const scored: { entry: RetrievedMemory; ns: bigint }[] = [];
  for (const cand of active) {
    const titles = titlesByScope.get(cand.scope) ?? new Map();
    const fields: Record<FieldName, Set<string>> = {
      title: fieldTokenSet(titleText(titles.get(cand.rel), cand.data)),
      tag: fieldTokenSet(tagText(cand.data)),
      path: fieldTokenSet(cand.rel),
      content: fieldTokenSet(cand.body),
    };
    const { score, reasons } = scoreEntry(uniqueKeywords, fields, settings.weights);
    if (score <= 0) continue;
    const { excerpt, excerptTruncated } = excerptOf(cand.body, cand.readTruncated);
    scored.push({ ns: cand.mtimeNs, entry: {
      id: cand.id,
      scope: cand.scope,
      rel: cand.rel,
      path: cand.path,
      score,
      reasons,
      mtimeMs: cand.mtimeMs,
      excerpt,
      excerptTruncated,
    } });
  }

  scored.sort((a, b) => {
    if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score;
    if (b.ns !== a.ns) return b.ns > a.ns ? 1 : -1;
    return compareContextItemIds(a.entry.id, b.entry.id);
  });

  return {
    entries: scored.slice(0, settings.topK).map((x) => x.entry),
    // Admitted + not invalidated/superseded; includes zero-score rows that never enter `entries`.
    candidates: active.length,
    scanTruncated,
    skips,
  };
}

/**
 * Authorized memory roots for an agent: shared global, shared project, then
 * memoryDirs (global → project → task). Dedupe by resolved path (first wins);
 * inode dedupe of live pins happens again inside snapshotMemoryRoots.
 */
export function memoryRetrievalRoots(agent: ResolvedAgent): MemoryRoot[] {
  const ordered: MemoryRoot[] = [];
  if (agent.sharedMemory?.global) ordered.push({ scope: "shared-global", dir: agent.sharedMemory.global });
  if (agent.sharedMemory?.project) ordered.push({ scope: "shared-project", dir: agent.sharedMemory.project });
  if (agent.memory.global) ordered.push({ scope: "global", dir: agent.memory.global });
  if (agent.memory.project) ordered.push({ scope: "project", dir: agent.memory.project });
  if (agent.memory.task) ordered.push({ scope: "task", dir: agent.memory.task });

  const seen = new Set<string>();
  const out: MemoryRoot[] = [];
  for (const root of ordered) {
    const key = path.resolve(root.dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ scope: root.scope, dir: key });
  }
  return out;
}

function durationMsOf(start: number, end: number): number {
  const d = end - start;
  return Number.isFinite(d) && d >= 0 ? d : 0;
}

function defaultSnapshot(roots: readonly MemoryRoot[]): MemorySnapshot {
  // Static import: ENTRY_READ_LIMIT / types are only needed from the FS module at call time.
  return snapshotMemoryRoots(roots);
}

/**
 * Retrieve task-relevant memories for a resolved agent. Empty keywords → no I/O.
 */
export function retrieveMemoryDefault(
  query: string,
  agent: ResolvedAgent,
  settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps,
): MemoryRetrievalResult {
  const now = deps?.now ?? (() => performance.now());
  const start = now();
  const keywords = extractKeywords(query);
  if (keywords.length === 0) {
    return {
      entries: [],
      candidates: 0,
      scanTruncated: false,
      skips: {},
      durationMs: durationMsOf(start, now()),
    };
  }

  const roots = memoryRetrievalRoots(agent);
  let ranked: MemoryRetrievalRankResult;
  if (deps?.snapshot) {
    ranked = rankMemorySnapshot(keywords, deps.snapshot(roots), settings);
  } else if (process.platform === "darwin") {
    // Out-of-process helper: never chdir in the dispatcher (Spec 34 §2.1 step 3).
    ranked = runDarwinMemoryRetrieval(roots, keywords, settings);
  } else {
    ranked = rankMemorySnapshot(keywords, defaultSnapshot(roots), settings);
  }
  return {
    ...ranked,
    durationMs: durationMsOf(start, now()),
  };
}

type RetrieveMemoryFn = typeof retrieveMemoryDefault;
let retrieveMemoryImpl: RetrieveMemoryFn = retrieveMemoryDefault;

/** Test-only seam: replace `retrieveMemory`. Pass `undefined` to restore. */
export function setRetrieveMemoryForTest(fn: RetrieveMemoryFn | undefined): void {
  retrieveMemoryImpl = fn ?? retrieveMemoryDefault;
}

/** Retrieve task-relevant memories (overridable in tests via {@link setRetrieveMemoryForTest}). */
export function retrieveMemory(
  query: string,
  agent: ResolvedAgent,
  settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps,
): MemoryRetrievalResult {
  return retrieveMemoryImpl(query, agent, settings, deps);
}
