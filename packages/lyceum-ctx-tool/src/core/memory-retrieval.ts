/**
 * Deterministic memory keyword ranking and authorized retrieveMemory (#212 / Spec 34).
 *
 * Pure snapshot ranking has no filesystem I/O. retrieveMemory pins agent memory roots
 * (via memory-retrieval-fs) before scoring.
 */
import { Buffer } from "node:buffer";
import YAML from "yaml";
import { compareContextItemIds } from "./context-select.js";
import { stripMailHeadings } from "./message-sections.js";
import { cutUtf8 } from "./utf8.js";
import { runDarwinMemoryRetrieval } from "./memory-retrieval-darwin.js";
import { snapshotMemoryRoots } from "./memory-retrieval-fs.js";

export type MemoryScope = "global" | "project" | "task" | "shared-global" | "shared-project";

/** Root directory admitted for retrieval (dispatcher-internal). */
export type MemoryRoot = { scope: MemoryScope; dir: string; domain?: string };

type MemorySource = Pick<MemoryRoot, "scope" | "domain">;

// Domain notes share scan and ranking limits, but resolve references locally.
function resolutionKey(source: MemorySource): string {
  return source.domain === undefined ? source.scope : `${source.scope}:${source.domain}`;
}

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

/** Built-in rules. Not part of {@link MemoryRetrievalSettings}: callers cannot change them. */
export interface MemoryRetrievalRules {
  /** Match the built-in synonyms in ALIAS_GROUPS. */
  aliases: boolean;
  /** Drop entries whose only evidence is a few body words. */
  minRelevance: boolean;
  /** Let one rare proper name in the body meet `minRelevance`. No effect without it. */
  distinctNames: boolean;
  /** UTF-8 byte limit of each excerpt, 1 through RETRIEVED_ENTRY_LIMIT. */
  excerptBytes: number;
}

export const MEMORY_RETRIEVAL_DEFAULTS: MemoryRetrievalSettings = {
  topK: 5,
  weights: { title: 3, tag: 3, path: 3, content: 1 },
};

export const MAX_KEYWORDS = 128;
export const ENTRY_READ_LIMIT = 64 * 1024;
export const RETRIEVED_ENTRY_LIMIT = 2048;

/** What every caller gets. The per-case evidence is in docs/evaluations/ctx-tool-352-relevance.md. */
export const MEMORY_RETRIEVAL_RULES: MemoryRetrievalRules = {
  aliases: true,
  minRelevance: true,
  distinctNames: true,
  excerptBytes: RETRIEVED_ENTRY_LIMIT,
};

let evalRules: Partial<MemoryRetrievalRules> | undefined;

/**
 * Offline-eval and test seam (#352): varies the built-in rules for this process. Pass `undefined` to restore them.
 * The package entry points do not export it.
 */
export function setMemoryRetrievalRulesForEval(next: Partial<MemoryRetrievalRules> | undefined): void {
  const bytes = next?.excerptBytes;
  if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > RETRIEVED_ENTRY_LIMIT)) {
    throw new RangeError(`excerptBytes must be an integer from 1 through ${RETRIEVED_ENTRY_LIMIT}`);
  }
  evalRules = next && { ...next };
}

/** What {@link setMemoryRetrievalRulesForEval} set, if anything. The macOS helper needs it passed along. */
export function memoryRetrievalRulesForEval(): Partial<MemoryRetrievalRules> | undefined {
  return evalRules;
}

function activeRules(): MemoryRetrievalRules {
  return { ...MEMORY_RETRIEVAL_RULES, ...evalRules };
}

export type MemoryReadSkip = "unsupported" | "unsafe_path" | "identity_changed" | "not_regular" | "io";
export type MemorySkip = MemoryReadSkip | "invalid_frontmatter";
export type MemorySkips = Partial<Record<MemorySkip, number>>;

export type MemoryRead =
  | { ok: true; buf: Buffer; mtimeMs: number; /** Full stat precision; sort key only, never serialized. Absent in fake reads: derived from mtimeMs. */ mtimeNs?: bigint; truncated: boolean }
  | { ok: false; reason: MemoryReadSkip; /** Opening the file showed that it does not exist. */ missing?: true };

export interface MemorySnapshot {
  indexes: (MemorySource & { buf: Buffer })[];
  files: (MemorySource & { rel: string; path: string; read: Extract<MemoryRead, { ok: true }> })[];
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

/**
 * Words that turn up in almost any Chinese task, so they say nothing about its topic. Built in and kept to the words
 * the offline eval (#359) shows causing misretrieval; not user-configurable. `api` counts only alongside another generic word.
 */
const GENERIC_CJK = new Set(["前端", "後端", "實作", "確認", "契約", "狀態", "評估"]);
const GENERIC_LATIN = new Set(["api"]);
/** Generic for the minimum relevance (#352), in any language: the English twins seen in the same real runs. */
const GENERIC_LATIN_RELEVANCE = new Set(["backend", "status"]);
const CJK_PARTICLES = "的與和及或在是了只也都再先請將把被由";

/**
 * Words for the same thing. Built in, not user-configurable, and limited to what the offline eval covers. Ambiguous
 * words stay out: "auth" is also authorization, "sign" is also signatures, 認證 is also certification.
 */
const ALIAS_GROUPS: readonly (readonly string[])[] = [["login", "signin", "authentication", "authenticate", "登入"]];
/** Hyphenated spellings that tokenizing would cut to "sign" or "log". Unhyphenated "log in" is too often "the log in …". */
const ALIAS_PHRASE = /(?<![\p{L}\p{N}])(sign|log)[-\u2010]ins?(?![\p{L}\p{N}])/gu;

/**
 * Distinct words a body-only match needs. A task of one or two specific words needs just one. Higher values drop notes
 * that existing tests expect. Set from the offline cases, not calibrated on real runs.
 */
const MIN_BODY_TERMS = 2;
/**
 * A short note is about the few words it has, so fewer matches do if they cover this share of its non-generic body words
 * ("rsuite lint rule" for a task on rsuite).
 */
const SHORT_NOTE_COVERAGE = 1 / 3;
/** Words for doing a task, not its topic; they earn no short-note credit. Persona description scoring drops the same ones. */
const TASK_VERBS = new Set(["fix", "update", "run", "修復", "修正", "執行", "修改"]);

/** Capitalized in English wherever they appear, so the capital says nothing about the topic. */
const CALENDAR_WORDS = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
]);
/** A task that names more products than this is not about any one of them. */
const MAX_DISTINCT_NAMES = 3;
/** A name is rare when at most one note in this many mentions it (always allowing one note) … */
const NAME_NOTES_PER_MENTION = 20;
/** … and never more notes than this, however large the source is. */
const NAME_MAX_NOTES = 3;

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
/** The non-CJK words emitTokens finds, with their case. */
const CASED_WORD = /(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+/gu;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;
/** Text before a word that continues a sentence: a word and a space, a comma, or CJK text, then optional Markdown marks. */
const MID_SENTENCE = /(?:[\p{L},][ \t]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul},、][ \t]*)[`*_]*$/u;

type FieldName = keyof MemoryRetrievalWeights;
const FIELD_ORDER: FieldName[] = ["title", "tag", "path", "content"];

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
      if ([...tok].length >= 3 && !STOPWORDS.has(tok)) out.push(tok);
      continue;
    }
    i++;
  }
  return out;
}

/** Query keywords. The section headings of a complete Lyceum mail are structure, not keywords. */
export function extractKeywords(text: string): string[] {
  return cappedKeywords(stripMailHeadings(text));
}

function cappedKeywords(text: string): string[] {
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

/** "sign-in" → "signin", "log-in" → "login". Runs before tokenizing, so a phrase never also counts as "sign" or "log". */
function joinAliasPhrases(text: string): { text: string; phrases: string[] } {
  const phrases = new Set<string>();
  const joined = text.normalize("NFKC").toLowerCase().replace(ALIAS_PHRASE, (_, verb: string) => {
    phrases.add(`${verb}in`);
    return `${verb}in`;
  });
  return { text: joined, phrases: [...phrases] };
}

/** extractKeywords with alias phrases joined. Phrases come first, so a query that fills the keyword limit keeps them. */
export function retrievalKeywords(text: string): string[] {
  if (!activeRules().aliases) return extractKeywords(text);
  const joined = joinAliasPhrases(stripMailHeadings(text));
  return dedupeKeywords([...joined.phrases, ...cappedKeywords(joined.text)]).slice(0, MAX_KEYWORDS);
}

/** Every term a match reason can name: the keywords, then their aliases. The macOS helper refers to terms by position. */
export function matchableTerms(keywords: readonly string[]): string[] {
  const known = new Set(keywords);
  return [...keywords, ...ALIAS_GROUPS.filter((g) => g.some((t) => known.has(t))).flatMap((g) => g.filter((t) => !known.has(t)))];
}

function fieldTokenSet(text: string, aliases: boolean): Set<string> {
  return new Set(emitTokens(aliases ? joinAliasPhrases(text).text : text));
}

/**
 * The keywords that can make an entry match on their own. Generic words cannot, nor can bigrams that only straddle
 * generic words and particles (確認後端 → 認後, 前端只 → 端只). A query of nothing but generic words is about them, so all count.
 * "api" is generic only alongside another generic word, so "api pagination" can still match on it. Without
 * `minRelevance` this is the #346 rule, where only the Chinese words are generic by themselves.
 */
function specificKeywords(keywords: readonly string[], minRelevance: boolean): Set<string> {
  const generic = keywords.filter((k) => GENERIC_CJK.has(k));
  const genericLatin = minRelevance ? keywords.filter((k) => GENERIC_LATIN_RELEVANCE.has(k)) : [];
  if (!generic.length && !genericLatin.length) return new Set(keywords);
  const ends = new Set([...CJK_PARTICLES, ...generic.map((k) => k[1]!)]);
  const starts = new Set([...CJK_PARTICLES, ...generic.map((k) => k[0]!)]);
  const specific = keywords.filter((k) => {
    if (GENERIC_CJK.has(k) || GENERIC_LATIN.has(k) || genericLatin.includes(k)) return false;
    if (!generic.length) return true;
    const [first, second, ...rest] = [...k];
    return rest.length > 0 || !ends.has(first!) || !starts.has(second!);
  });
  return new Set(specific.length ? specific : keywords);
}

/** Whether the matched topic words make up enough of a note's body for the note to be about them. */
function coversShortNote(evidence: readonly string[], body: ReadonlySet<string>): boolean {
  const topical = evidence.filter((t) => !TASK_VERBS.has(t)).length;
  const words = [...body].filter((t) => !GENERIC_CJK.has(t) && !GENERIC_LATIN.has(t) && !GENERIC_LATIN_RELEVANCE.has(t)).length;
  return topical > 0 && topical >= words * SHORT_NOTE_COVERAGE;
}

/** "Falcon" and "GitHub", not "API" or "falcon". */
function isMixedCase(word: string): boolean {
  return /\p{Lu}/u.test(word) && /\p{Ll}/u.test(word);
}

/** Every spelling in `text` of a lowercase token. */
function spellingsOf(text: string, token: string): Set<string> {
  return new Set((text.normalize("NFKC").match(CASED_WORD) ?? []).filter((w) => w.toLowerCase() === token));
}

/**
 * Proper names in a task, spelled as written. The capital must be deliberate: at the start of a sentence, list item or
 * title-case line any word has one. A word the task also spells another way is not a name, nor are the built-in generic
 * words, task verbs, aliases and calendar words. Returns nothing when the task lists many names.
 */
export function distinctNames(text: string): string[] {
  const found = new Map<string, string>();
  // Every word's one spelling, or null once the task spells it a second way. Lines that cannot hold a name count too.
  const spellings = new Map<string, string | null>();
  for (const line of stripMailHeadings(text).normalize("NFKC").split(/\r?\n/)) {
    const words = [...line.matchAll(CASED_WORD)].map((m) => ({ word: m[0]!, index: m.index! }));
    for (const { word } of words) {
      const token = word.toLowerCase();
      const known = spellings.get(token);
      if (known === undefined) spellings.set(token, word);
      else if (known !== word) spellings.set(token, null);
    }
    const capitalized = words.filter(({ word }) => isMixedCase(word)).length;
    if (!capitalized) continue;
    const plain = words.filter(({ word }) => word.length >= 4 && word === word.toLowerCase()).length + (line.match(CJK_RUN) ?? []).length;
    if (capitalized > plain) continue; // a title-case line
    for (const { word, index } of words) {
      if (isMixedCase(word) && MID_SENTENCE.test(line.slice(Math.max(0, index - 16), index))) found.set(word.toLowerCase(), word);
    }
  }
  const names = [...found].filter(([token]) =>
    !TASK_VERBS.has(token) && !CALENDAR_WORDS.has(token) && !GENERIC_LATIN.has(token) && !GENERIC_LATIN_RELEVANCE.has(token) &&
    !ALIAS_GROUPS.some((g) => g.includes(token)) && spellings.get(token) !== null);
  return names.length > MAX_DISTINCT_NAMES ? [] : names.map(([, word]) => word);
}

/** Whether two bigrams overlap by one character somewhere in `text`: 狀態 and 態機 do in 狀態機, not in 狀態。態機. */
function overlapIn(text: string, a: string, b: string): boolean {
  const [x, y] = [[...a], [...b]];
  if (x.length !== 2 || y.length !== 2) return false;
  return (x[1] === y[0] && text.includes(a + y[1]!)) || (y[1] === x[0] && text.includes(b + x[1]!));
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
    // The parser prints warnings with the text they are about, also for notes the caller may not read.
    doc = YAML.parseDocument(header, { uniqueKeys: true, logLevel: "error" });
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

function indexTitlesBySource(indexes: MemorySnapshot["indexes"]) {
  const titles = new Map<string, Map<string, string>>();
  for (const idx of indexes) {
    const key = resolutionKey(idx);
    const out = titles.get(key) ?? new Map<string, string>();
    titles.set(key, out);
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
  return titles;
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
  indexTitle?: string;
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
      if (hits?.length !== 1) continue;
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
  aliasGroups: readonly (readonly string[])[],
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
    // An alias stands in for the task's own word: it counts once per field, and only where that word is missing.
    for (const group of aliasGroups) {
      if (w <= 0 || group.some((t) => tokens.has(t) && keywords.includes(t))) continue;
      const alias = group.find((t) => tokens.has(t));
      if (alias === undefined) continue;
      score += w;
      reasons.push(`${field}:${alias}`);
    }
  }
  return { score, reasons };
}

function excerptOf(
  body: string,
  readTruncated: boolean,
  limit: number,
): { excerpt: string; excerptTruncated: boolean } {
  const buf = Buffer.from(body, "utf8");
  if (buf.length <= limit) {
    return { excerpt: body, excerptTruncated: readTruncated };
  }
  const cut = cutUtf8(buf, limit);
  return { excerpt: cut.toString("utf8"), excerptTruncated: true };
}

/** Readable notes that are neither invalidated nor invalid, grouped the way supersession resolves them. */
function candidatesBySource(snapshot: MemorySnapshot, skips: MemorySkips): Map<string, RankCandidate[]> {
  const bySource = new Map<string, RankCandidate[]>();
  const titlesBySource = indexTitlesBySource(snapshot.indexes);

  for (const file of snapshot.files) {
    const parsed = parseMemoryFrontmatter(file.read.buf, file.read.truncated);
    if (parsed.kind === "invalid") {
      bumpSkip(skips, "invalid_frontmatter");
      continue;
    }
    const data = parsed.data;
    const body = parsed.body;
    if (parsed.kind === "valid" && isInvalidatedOrSuperseded(data)) continue;

    const key = resolutionKey(file);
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
      indexTitle: titlesBySource.get(key)?.get(file.rel),
      id,
      readTruncated: file.read.truncated,
    };
    const list = bySource.get(key) ?? [];
    list.push(cand);
    bySource.set(key, list);
  }
  return bySource;
}

/** The body of an admitted note: its text without frontmatter. */
export function noteBody(buf: Buffer, truncated: boolean): string {
  const parsed = parseMemoryFrontmatter(buf, truncated);
  return parsed.kind === "invalid" ? "" : parsed.body;
}

/** Every note that ranking may return, whatever the query: valid, current and not superseded. */
export function admittedNotes(snapshot: MemorySnapshot) {
  const skips = copySkips(snapshot.skips);
  const notes = [...candidatesBySource(snapshot, skips).values()].flatMap(filterSuperseded)
    .map(({ scope, rel, path, body, readTruncated }) => ({ scope, rel, path, body, truncated: readTruncated }));
  return { notes, skips };
}

/**
 * Rank an admitted memory snapshot. Does not open files or mutate `snapshot`.
 * Empty `keywords` yields no entries and copies scan/skip metadata.
 * `names` are the query's proper names from {@link distinctNames}; keywords have lost their case. They only decide which
 * entries qualify, never a score.
 */
export function rankMemorySnapshot(
  keywords: readonly string[],
  snapshot: MemorySnapshot,
  settings: MemoryRetrievalSettings,
  names: readonly string[] = [],
): MemoryRetrievalRankResult {
  const skips = copySkips(snapshot.skips);
  const scanTruncated = snapshot.scanTruncated;
  const uniqueKeywords = dedupeKeywords(keywords);

  if (uniqueKeywords.length === 0) {
    return { entries: [], candidates: 0, scanTruncated, skips };
  }

  const bySource = candidatesBySource(snapshot, skips);

  const rules = activeRules();
  const aliasGroups = rules.aliases ? ALIAS_GROUPS.filter((g) => g.some((t) => uniqueKeywords.includes(t))) : [];
  const aliasTerms = new Set(aliasGroups.flat());
  const specific = specificKeywords(uniqueKeywords, rules.minRelevance);
  const minBodyTerms = rules.minRelevance ? Math.min(MIN_BODY_TERMS, Math.ceil(specific.size / 2)) : 1;
  type Hit = { entry: RetrievedMemory; ns: bigint; order: number };
  const scored: Hit[] = [];
  let candidates = 0;

  // Notes are tokenized and scored one at a time: the token sets of a full scan would take hundreds of MiB.
  for (const list of bySource.values()) {
    const notes = filterSuperseded(list);
    // The names this source uses rarely, and only ever in the task's spelling. Counted per source, so that what one scope
    // holds never shows in another scope's results. A cut-short scan cannot tell what is rare. A hit that needs a name
    // waits in `pending`, at most one per mention, until the whole source is counted.
    const limit = Math.min(NAME_MAX_NOTES, Math.max(1, Math.floor(notes.length / NAME_NOTES_PER_MENTION)));
    const tracked = !rules.distinctNames || scanTruncated ? []
      : names.map((name) => ({ name, token: name.toLowerCase(), mentions: 0, rare: true, pending: [] as Hit[] }));

    for (const cand of notes) {
      const order = candidates++;
      const content = stripMailHeadings(cand.body);
      const fields: Record<FieldName, Set<string>> = {
        title: fieldTokenSet(titleText(cand.indexTitle, cand.data), rules.aliases),
        tag: fieldTokenSet(tagText(cand.data), rules.aliases),
        path: fieldTokenSet(cand.rel, rules.aliases),
        content: fieldTokenSet(content, rules.aliases),
      };
      for (const t of tracked) {
        if (!t.rare || !FIELD_ORDER.some((f) => fields[f].has(t.token))) continue;
        t.rare = ++t.mentions <= limit && [...spellingsOf(content, t.token)].every((s) => s === t.name);
        if (!t.rare) t.pending = [];
      }
      const { score, reasons } = scoreEntry(uniqueKeywords, fields, settings.weights, aliasGroups);
      const matched = [...new Set(reasons.map((r) => r.slice(r.indexOf(":") + 1)))];
      const evidence = matched.filter((t) => specific.has(t) || aliasTerms.has(t));
      if (!evidence.length) continue; // also drops score 0
      let queues = [scored];
      if (reasons.every((r) => r.startsWith("content:"))) {
        // A generic word joined to a specific one in the body is part of a longer match: 狀態 + 態機 is 狀態機.
        const text = content.normalize("NFKC").toLowerCase();
        const joined = matched.filter((t) => GENERIC_CJK.has(t) && evidence.some((e) => overlapIn(text, t, e)));
        if (evidence.length + joined.length < minBodyTerms && !coversShortNote(evidence, fields.content)) {
          queues = tracked.filter((t) => t.rare && evidence.includes(t.token)).map((t) => t.pending);
          if (!queues.length) continue;
        }
      }
      const { excerpt, excerptTruncated } = excerptOf(cand.body, cand.readTruncated, rules.excerptBytes);
      const hit: Hit = { ns: cand.mtimeNs, order, entry: {
        id: cand.id,
        scope: cand.scope,
        rel: cand.rel,
        path: cand.path,
        score,
        reasons,
        mtimeMs: cand.mtimeMs,
        excerpt,
        excerptTruncated,
      } };
      for (const queue of queues) queue.push(hit);
    }
    scored.push(...new Set(tracked.flatMap((t) => t.pending)));
  }

  scored.sort((a, b) => {
    if (b.entry.score !== a.entry.score) return b.entry.score - a.entry.score;
    if (b.ns !== a.ns) return b.ns > a.ns ? 1 : -1;
    // Two roots of one scope can hold the same id; those keep scan order.
    return compareContextItemIds(a.entry.id, b.entry.id) || a.order - b.order;
  });

  return {
    entries: scored.slice(0, settings.topK).map((x) => x.entry),
    // Admitted + not invalidated/superseded; includes zero-score rows that never enter `entries`.
    candidates,
    scanTruncated,
    skips,
  };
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
 * Retrieve task-relevant memories from authorized roots. Empty keywords → no I/O.
 */
export function retrieveMemoryFromRoots(
  query: string,
  sourceRoots: readonly MemoryRoot[] | (() => readonly MemoryRoot[]),
  settings: MemoryRetrievalSettings,
  deps?: MemoryRetrievalDeps,
): MemoryRetrievalResult {
  const now = deps?.now ?? (() => performance.now());
  const start = now();
  const keywords = retrievalKeywords(query);
  if (keywords.length === 0) {
    return {
      entries: [],
      candidates: 0,
      scanTruncated: false,
      skips: {},
      durationMs: durationMsOf(start, now()),
    };
  }

  const names = distinctNames(query);
  const roots = typeof sourceRoots === "function" ? sourceRoots() : sourceRoots;
  let ranked: MemoryRetrievalRankResult;
  if (deps?.snapshot) {
    ranked = rankMemorySnapshot(keywords, deps.snapshot(roots), settings, names);
  } else if (process.platform === "darwin") {
    // Out-of-process helper: never chdir in the dispatcher (Spec 34 §2.1 step 3).
    ranked = runDarwinMemoryRetrieval(roots, keywords, settings, names);
  } else {
    ranked = rankMemorySnapshot(keywords, defaultSnapshot(roots), settings, names);
  }
  return {
    ...ranked,
    durationMs: durationMsOf(start, now()),
  };
}
