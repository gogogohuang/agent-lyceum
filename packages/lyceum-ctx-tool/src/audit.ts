/**
 * Read-only audit of the context a repository gives an agent (#348).
 * Selection is `resolve`'s; this module only reads the admitted sources again and looks for problems in them.
 */
import path from "node:path";
import {
  allowed,
  ContextInputError,
  type ContextRequest,
  issue,
  loadContextConfig,
  MAX_FILE_BYTES,
  readText,
  relativeComponents,
  type Source,
  sources,
  validMemoryFile,
} from "./config.js";
import { compareContextItemIds } from "./core/context-select.js";
import { MAX_SNAPSHOT_BYTES, runAuthorizedOperations, snapshotAuthorizedNotes } from "./core/memory-retrieval-darwin.js";
import { noteBody } from "./core/memory-retrieval.js";
import { type Exclusion, exclusionMatcher, fileKey } from "./core/memory-retrieval-fs.js";
import { cutUtf8 } from "./core/utf8.js";
import type { ContextDiagnostic } from "./core.js";
import { resolve } from "./index.js";

/** Shorter blocks repeat by accident ("See the docs."), so they are not reported as duplicates. */
const MIN_DUPLICATE_CHARS = 40;
const MAX_FINDINGS = 100;
const MAX_EVIDENCE = 20;
const MAX_SNIPPET_BYTES = 200;
const MAX_PATH_CHECKS = 1000;

export interface AuditRequest extends ContextRequest {
  /** Representative tasks, at least one. Each is used as the `brief` query. */
  tasks: readonly string[];
  /** Optional-context byte budget, as in `resolve`. */
  maxBytes?: number;
}

export interface AuditTask {
  task: string;
  direct: { source: string; kind: "rules" | "environment"; location: string; bytes: number }[];
  onDemand: { source: string; file: string; handle: string; bytes: number }[];
  excluded: { source: string; reason: string; bytes: number; file?: string; handle?: string }[];
  budget: { optionalLimit: number; requiredBytes: number; optionalBytes: number; totalBytes: number };
}

export interface AuditEvidence {
  source: string;
  /** Relative to the source's root. */
  file: string;
  startLine: number;
  endLine: number;
  snippet?: string;
}

/** In report order. */
const CODES = [
  "required_rule_missing", "required_rules_unknown", "required_over_budget", "optional_over_budget",
  "duplicate_block", "stale_path", "path_unknown", "suspected_conflict",
] as const;

export interface AuditFinding {
  code: (typeof CODES)[number];
  certainty: "confirmed" | "needs_review";
  sources: string[];
  evidence: AuditEvidence[];
  reason: string;
  /** Index into `tasks`, for findings that depend on a task. */
  taskIndex?: number;
  /** The missing or unchecked path. */
  path?: string;
  bytes?: { limit: number; required?: number; excluded?: number };
}

export interface AuditReport {
  schemaVersion: 1;
  /** What was selected is what this tool selects. It says nothing about what a native agent loaded. */
  selectedBy: "lyceum-ctx-tool";
  tasks: AuditTask[];
  findings: AuditFinding[];
  diagnostics: ContextDiagnostic[];
  durationMs: number;
}

interface Document {
  source: Source;
  file: string;
  /** Lines of the body; frontmatter is left out. */
  lines: string[];
  /** File lines before the first body line. */
  offset: number;
}

interface Block {
  kind: "heading" | "list" | "paragraph";
  start: number;
  lines: string[];
}

const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
/** Quote markers, also behind list markers. */
const QUOTE = /^(?:\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*>)*/;
/** The info string of a backtick fence has no backticks; otherwise it is inline code. */
const FENCE = /^(\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*)(`{3,}(?=[^`]*$)|~{3,})/;

/** Columns before the first other character. */
function columns(text: string): number {
  let width = 0;
  for (const char of text) {
    if (char === "\t") width += 4 - (width % 4);
    else if (char === " ") width += 1;
    else break;
  }
  return width;
}

/** Paragraphs, list blocks and headings with 1-based file lines. Code blocks are left out. */
function blocks({ lines, offset }: Document): Block[] {
  const found: Block[] = [];
  let current: Block | undefined;
  let fence: { marker: string; column: number; container: number } | undefined;
  let depth = 0;
  /** Content columns of the open list items, inside the current quote. */
  let items: number[] = [];
  for (const [index, line] of lines.entries()) {
    const quote = QUOTE.exec(line)![0];
    const text = quote ? line.slice(quote.length).replace(/^ /, "") : line;
    const quotes = quote.split(">").length - 1;
    const indent = columns(text);
    const blank = !text.trim();
    // A fence ends at its closing marker, or with the quote or list item that holds it. Deeper quotes are its content.
    if (fence && (quotes > depth || (quotes === depth && (blank || indent >= fence.container)))) {
      const marker = text.trim();
      if (quotes === depth && indent < fence.column + 4 && marker.startsWith(fence.marker) && /^(?:`+|~+)$/.test(marker)) {
        fence = undefined;
      }
      continue;
    }
    fence = undefined;
    if (quotes !== depth) {
      if (quotes > depth || blank) current = undefined;
      if (quotes > depth || !current) items = [];
      depth = quotes;
    }
    if (blank) {
      current = undefined;
      continue;
    }
    const item = LIST_ITEM.exec(text)?.[0];
    if (!current || item) while (items.length && indent < items.at(-1)!) items.pop();
    // Four columns past its container is code, unless a paragraph is open.
    if (!current && indent >= (items.at(-1) ?? 0) + 4) continue;
    const opening = FENCE.exec(text);
    if (opening) {
      if (item) items.push(columns(opening[1]!.replace(/\S/g, " ")));
      fence = { marker: opening[2]!, column: columns(opening[1]!.replace(/\S/g, " ")), container: items.at(-1) ?? 0 };
      current = undefined;
      continue;
    }
    if (item) items.push(columns(item.replace(/\S/g, " ")));
    const start = offset + index + 1;
    if (/^\s*#{1,6}\s/.test(text)) {
      found.push({ kind: "heading", start, lines: [line] });
      current = undefined;
    } else if (current && (current.kind === "list" || !item)) {
      current.lines.push(line);
    } else {
      current = { kind: item ? "list" : "paragraph", start, lines: [line] };
      found.push(current);
    }
  }
  return found;
}

function normalize(lines: readonly string[]): string {
  return lines.map((line) => line.trim().replace(/^[*+]\s+/, "- ")).join(" ").replace(/\s+/g, " ").trim();
}

function evidence(document: Document, startLine: number, lines: readonly string[]): AuditEvidence {
  // Cut first: one long line can hold thousands of references, each with its own snippet.
  const text = lines.slice(0, MAX_SNIPPET_BYTES).map((line) => line.slice(0, MAX_SNIPPET_BYTES + 1)).join("\n");
  return {
    source: document.source.id, file: document.file, startLine, endLine: startLine + lines.length - 1,
    snippet: cutUtf8(Buffer.from(text.slice(0, MAX_SNIPPET_BYTES + 1)), MAX_SNIPPET_BYTES).toString("utf8"),
  };
}

type Located = { text: string; at: AuditEvidence };
/** One side of a possible conflict, with the blocks its text comes from. */
type Side = Located & { document: Document; parts: Pick<Block, "start" | "lines">[]; /** Columns before the compared text. */ skip?: number; heading?: string };

/** Groups by key and returns the groups `keep` accepts. */
function groups<T extends Located>(entries: readonly (T & { key: string })[], keep: (group: T[]) => boolean): [string, T[]][] {
  const byKey = new Map<string, T[]>();
  for (const entry of entries) {
    const { key } = entry;
    const group = byKey.get(key);
    if (group) group.push(entry);
    else byKey.set(key, [entry]);
  }
  return [...byKey].filter(([, group]) => keep(group));
}

const sourceIds = (items: readonly AuditEvidence[]) => [...new Set(items.map((item) => item.source))].sort(compareContextItemIds);

function duplicates(documents: readonly Document[]): AuditFinding[] {
  const entries = documents.flatMap((document) => blocks(document).flatMap((block) => {
    const text = normalize(block.lines);
    if (block.kind === "heading" || text.length < MIN_DUPLICATE_CHARS) return [];
    return [{ key: text, text, at: evidence(document, block.start, block.lines) }];
  }));
  return groups(entries, (group) => group.length > 1).map(([, group]) => ({
    code: "duplicate_block", certainty: "confirmed", sources: sourceIds(group.map((entry) => entry.at)),
    evidence: group.map((entry) => entry.at), reason: `The same block appears ${group.length} times`,
  }));
}

function headingTitle(line: string): string {
  const text = line.trim();
  let end = text.length;
  while (text[end - 1] === "#") end -= 1;
  return text.slice(0, end).replace(/^[>\s]*#+/, "").trim().toLowerCase();
}

const LABEL = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(?:\*\*)?([\p{L}\p{N}][\p{L}\p{N} _/-]{0,39}?)(?:\*\*)?\s*(?::|：)(?:\*\*)?\s+(\S.*)$/u;

/** The words of a side, compared like `normalize` compares them, so line and paragraph breaks do not matter. */
function words({ parts, skip = 0 }: Side) {
  return parts.flatMap((part, block) => part.lines.flatMap((line, row) =>
    [...line.slice(skip).matchAll(/\S+/g)].map((match, index) => ({
      block, row, column: skip + match.index, text: !index && /^[*+]$/.test(match[0]) ? "-" : match[0],
    }))));
}

/** Points each side at the first word that is not the same everywhere, unless its evidence already starts close to it. */
function showDifference(group: Side[]): void {
  const sides = group.map((side) => ({ side, words: words(side) }));
  const first = sides[0]!.words;
  let common = first.length;
  for (const { words } of sides) {
    let same = 0;
    while (same < common && words[same]?.text === first[same]!.text) same += 1;
    if (same < common) common = same;
  }
  // Long words, such as URLs, can differ far from their start.
  const next = sides.map(({ words }) => words[common]?.text ?? "");
  let prefix = 0;
  while (prefix < next[0]!.length && next.every((text) => text[prefix] === next[0]![prefix])) prefix += 1;
  const places = sides.map(({ side, words }) => {
    const word = words[common];
    return { side, word: word ? { ...word, column: word.column + prefix } : words.at(-1)! };
  });
  // Bytes, like the snippet limit. The rest leaves room for the difference itself.
  const fits = (...before: string[]) => Buffer.byteLength(before.join("\n")) <= MAX_SNIPPET_BYTES * 0.7;
  if (places.every(({ side, word }) => {
    const { lines } = side.parts[0]!;
    return !word.block && fits(...(side.heading === undefined ? [] : [side.heading]), ...lines.slice(0, word.row),
      lines[word.row]!.slice(0, word.column));
  })) return;
  for (const { side, word } of places) {
    const { start, lines } = side.parts[word.block]!;
    let from = fits(lines[word.row]!.slice(0, word.column)) ? 0 : word.column - 20;
    if (/[\uDC00-\uDFFF]/.test(lines[word.row]![from] ?? "")) from += 1;
    side.at = evidence(side.document, start + word.row, [lines[word.row]!.slice(from), ...lines.slice(word.row + 1)]);
  }
}

/** At most `MAX_EVIDENCE` entries that still show two files with different text, then as many other texts as fit. */
function conflictEvidence(group: Located[], cut: (limit: string) => void): AuditEvidence[] {
  if (group.length <= MAX_EVIDENCE) return group.map((entry) => entry.at);
  cut(`${MAX_EVIDENCE} locations per finding`);
  const file = ({ at }: Located) => JSON.stringify([at.source, at.file]);
  const sorted = [...group].sort((a, b) => compareEvidence(a.at, b.at));
  // Two texts and two files are given, so one of these is a differing pair.
  const first = sorted[0]!;
  const otherFile = sorted.find((entry) => file(entry) !== file(first))!;
  const otherText = sorted.find((entry) => entry.text !== first.text)!;
  const pair = otherFile.text !== first.text ? [first, otherFile]
    : file(otherText) !== file(first) ? [first, otherText] : [otherText, otherFile];
  const texts = new Map<string, Located>();
  for (const entry of sorted) if (!texts.has(entry.text)) texts.set(entry.text, entry);
  return [...new Set([...pair, ...texts.values(), ...sorted])].slice(0, MAX_EVIDENCE).map((entry) => entry.at);
}

function conflicts(documents: readonly Document[], cut: (limit: string) => void): AuditFinding[] {
  const headings: (Side & { key: string })[] = [];
  const labels: (Side & { key: string })[] = [];
  for (const document of documents) {
    const found = blocks(document);
    for (const [index, block] of found.entries()) {
      if (block.kind === "heading") {
        let end = index + 1;
        while (end < found.length && found[end]!.kind !== "heading") end += 1;
        const section = found.slice(index + 1, end);
        if (!section.length) continue;
        const title = headingTitle(block.lines[0]!);
        const body = section[0]!;
        // Blank lines and code may sit between a heading and its text, so the end comes from the text itself.
        const at = { ...evidence(document, block.start, [...block.lines, ...body.lines]), endLine: body.start + body.lines.length - 1 };
        headings.push({ key: title, text: normalize(section.flatMap((part) => part.lines)), at, document, parts: section, heading: block.lines[0]! });
        continue;
      }
      for (const [at, line] of block.lines.entries()) {
        const match = LABEL.exec(line);
        if (match) labels.push({
          key: match[1]!.trim().toLowerCase(), text: normalize([match[2]!]), at: evidence(document, block.start + at, [line]),
          document, parts: [{ start: block.start + at, lines: [line] }], skip: line.length - match[2]!.length,
        });
      }
    }
  }
  const differs = (group: Located[]) => new Set(group.map((entry) => entry.text)).size > 1 &&
    new Set(group.map((entry) => JSON.stringify([entry.at.source, entry.at.file]))).size > 1;
  return [["heading", headings] as const, ["label", labels] as const].flatMap(([signal, entries]) =>
    groups(entries, differs).map(([key, group]): AuditFinding => {
      showDifference(group);
      return {
        code: "suspected_conflict", certainty: "needs_review", sources: sourceIds(group.map((entry) => entry.at)),
        evidence: conflictEvidence(group, cut),
        reason: `Same ${signal} "${cutUtf8(Buffer.from(key), 80).toString("utf8")}" with different content; neither side is assumed right`,
      };
    }));
}

/** A target that clearly names a repo-relative file, without its line or anchor suffix. */
function filePath(raw: string, link: boolean): string | undefined {
  const target = (link ? raw.replace(/[#?].*$/, "") : raw).replace(/:\d+(?:[-:]\d+)?$/, "");
  if (!/[^/]\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(target) || (!link && !target.includes("/"))) return undefined;
  // Whitespace (commands), globs, placeholders, URLs, absolute and home paths.
  if (/[\s*?{}[\]<>$|\\:…"'`()=,;%#]/.test(target) || /^[/~@!+^&-]|\.\.\.|(^|\/)path\/to\/|XXX|NNN|YYYY/.test(target)) return undefined;
  if (/^[^./][^/]*\.(?:com|org|net|io|dev|ai)\//.test(target) || /(^|\/)(node_modules|dist)\//.test(target)) return undefined;
  return target;
}

/** Inline code of one line and the text around it, with `\\0<index>\\0` in place of each code, in linear time: a run of backticks closes at the next run of its length. */
function splitCode(line: string): { code: string[]; prose: string } {
  const runs = [...line.matchAll(/`+/g)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
  const closing: (number | undefined)[] = [];
  const nextOfLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const length = runs[i]!.end - runs[i]!.start;
    closing[i] = nextOfLength.get(length);
    nextOfLength.set(length, i);
  }
  const code: string[] = [];
  let prose = "";
  let from = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const close = closing[i];
    if (close === undefined) continue;
    prose += `${line.slice(from, runs[i]!.start)}\0${code.length}\0`;
    code.push(line.slice(runs[i]!.end, runs[close]!.start).trim());
    from = runs[close]!.end;
    i = close;
  }
  return { code, prose: prose + line.slice(from) };
}

/** `a/../b`: the reader never sees `a`, so a symlink there would go unnoticed. */
function goesBack(target: string): boolean {
  const parts = target.split("/");
  return parts.lastIndexOf("..") > parts.findIndex((part) => part !== "." && part !== "..");
}

function references(document: Document) {
  return blocks(document).flatMap((block) => block.lines.flatMap((line, at) => {
    const found: { target: string; link: boolean }[] = [];
    const add = (raw: string, link: boolean) => {
      const target = filePath(raw, link);
      if (target) found.push({ target, link });
    };
    const { code, prose } = splitCode(line);
    // The label of a link is display text, often a shortened path. Its target says which file is meant.
    const labels = new Set([...prose.matchAll(/\[([^[\]]*)\](?=[([])/g)]
      .flatMap((match) => [...match[1]!.matchAll(/\0(\d+)\0/g)].map((label) => Number(label[1]))));
    for (const [index, item] of code.entries()) if (!labels.has(index)) add(item, false);
    for (const match of prose.matchAll(/\]\(\s*<?([^)\s>]{1,4096})>?(?:\s+"[^"]*")?\s*\)/g)) add(match[1]!, true);
    return found.map((reference) => ({ ...reference, document, at: evidence(document, block.start + at, [line]) }));
  }));
}

function inside(root: string, file: string): string[] | undefined {
  const relative = path.relative(root, file);
  return path.isAbsolute(relative) ? undefined : relativeComponents(relative.split(path.sep).join("/"));
}

/** `repoRoots` are the roots of admitted rules and environment sources: they stand for the repository. */
function stalePaths(documents: readonly Document[], repoRoots: readonly string[], cut: (limit: string) => void): AuditFinding[] {
  const requests: { root: string; kind: "read"; components: string[]; limit: number }[] = [];
  const indexes = new Map<string, number>();
  const planned = documents.flatMap(references).map((reference) => {
    const { source, file } = reference.document;
    const roots = [...new Set([...repoRoots, source.directory])];
    const bases = [path.dirname(path.join(source.directory, file)), ...repoRoots];
    let unchecked = false;
    const checks = [...new Set(bases.map((base) => path.resolve(base, reference.target)))].flatMap((absolute) => {
      const root = roots.find((root) => inside(root, absolute));
      if (!root) return [];
      const key = JSON.stringify([root, absolute]);
      let index = indexes.get(key);
      if (index === undefined) {
        if (requests.length >= MAX_PATH_CHECKS) {
          unchecked = true;
          return [];
        }
        index = requests.push({ root, kind: "read", components: inside(root, absolute)!, limit: 0 }) - 1;
        indexes.set(key, index);
      }
      return [index];
    });
    if (unchecked) cut(`${MAX_PATH_CHECKS} path checks`);
    // Only a Markdown link says it is relative to its own file, so that place must be readable. Other paths need a repository root.
    const reachable = reference.link ? roots.some((root) => inside(root, path.resolve(bases[0]!, reference.target))) : repoRoots.length > 0;
    const judged = !unchecked && checks.length > 0 && !goesBack(reference.target) && reachable;
    return { ...reference, checks, judged, own: reachable && !unchecked };
  });
  const results = runAuthorizedOperations(requests);
  /** `elsewhere`: a broken link whose path exists under another root, so its author may have meant that file. */
  const missing: (Located & { key: string; link: boolean; elsewhere: boolean })[] = [];
  const unknown: typeof missing = [];
  for (const { target, link, checks, judged, own, at } of planned) {
    const states = checks.map((index) => {
      const result = results[index]!;
      if (result.ok || result.reason === "not_regular") return "exists";
      // A file whose identity could not be verified is not known to be gone.
      return result.reason === "missing" || result.missing ? "missing" : "unknown";
    });
    // A link means the place next to its file, which is its first check. The other roots only tell how sure the finding is.
    const deciding = link ? states.slice(0, own ? 1 : 0) : states;
    if (deciding.includes("exists")) continue;
    (judged && !deciding.includes("unknown") ? missing : unknown)
      .push({ key: target, text: target, link, elsewhere: link && states.includes("exists"), at });
  }
  const findings = (entries: typeof missing, code: "stale_path" | "path_unknown", certainty: AuditFinding["certainty"], reason: string) =>
    groups(entries, () => true).map(([target, group]): AuditFinding => ({
      code, certainty, sources: sourceIds(group.map((entry) => entry.at)), evidence: group.map((entry) => entry.at), path: target, reason,
    }));
  // A link says which file it means. Inline code is often an example, a later output or relative to another directory.
  return [
    ...findings(missing.filter((entry) => entry.link && !entry.elsewhere), "stale_path", "confirmed", "The linked file does not exist"),
    ...findings(missing.filter((entry) => entry.elsewhere), "stale_path", "needs_review",
      "The link is broken from its own file, but this path exists under another root"),
    ...findings(missing.filter((entry) => !entry.link), "stale_path", "needs_review",
      "No file has this path; it may be outdated, an example, generated or relative to another directory"),
    ...findings(unknown, "path_unknown", "needs_review", "Whether the referenced file exists cannot be checked inside the authorized roots"),
  ];
}

/** Rules files and memory roots outside the admitted scopes. They stay unread even inside an admitted root. */
function exclusion(all: readonly Source[], request: ContextRequest): Exclusion {
  const denied = all.filter((source) => !allowed(request, source));
  return {
    files: denied.flatMap((source) => source.kind === "rules" ? [path.join(source.directory, source.file)] : []),
    trees: denied.flatMap((source) => source.kind === "memory" ? [source.directory] : []),
  };
}

/** Failures of the file itself. For any other one, such as a symlink, the source is not admitted and its file stays unnamed. */
const NAMED_FAILURES = new Set(["missing_or_changed", "file_truncated"]);

function missingRule(source: Source, reason: string, file?: string): AuditFinding {
  return {
    code: "required_rule_missing", certainty: "confirmed", sources: [source.id], evidence: [],
    reason: `Required source ${source.id} ${reason}`, ...(file ? { path: file } : {}),
  };
}

function readDocuments(all: readonly Source[], request: ContextRequest, excluded: Exclusion, denied: (file: string) => boolean,
  diagnostics: ContextDiagnostic[], cut: (limit: string) => void) {
  const documents: Document[] = [];
  const findings: AuditFinding[] = [];
  const seen = new Set<string>();
  const add = (source: Source, file: string, text: string, body: string) => {
    const key = fileKey(path.join(source.directory, file));
    if (seen.has(key)) return; // Overlapping roots must not turn one file into its own duplicate.
    seen.add(key);
    const lines = body.split(/\r?\n/);
    documents.push({ source, file, lines, offset: text.split("\n").length - body.split("\n").length });
  };
  for (const source of all) {
    if (source.kind !== "rules") continue;
    if (!allowed(request, source)) {
      if (source.required) findings.push(missingRule(source, "is excluded by the scope filter"));
      continue;
    }
    const read = readText(source, relativeComponents(source.file)!, MAX_FILE_BYTES);
    const overlap = denied(path.join(source.directory, source.file));
    const code = read.diagnostics[0]?.code;
    if (source.required && code) {
      const named = !overlap && NAMED_FAILURES.has(code);
      findings.push(missingRule(source, `cannot be read completely (${code})`, named ? source.file : undefined));
    }
    if (overlap) {
      diagnostics.push({
        code: "scope_overlap", source: source.id, severity: "warning",
        message: `${source.id}: also belongs to a source the scope filter excludes, so it is counted in the budget but not audited`,
      });
      continue;
    }
    diagnostics.push(...read.diagnostics);
    if (read.content !== undefined) {
      // Rules may open with frontmatter too; its keys are metadata, not instructions.
      const header = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(read.content)?.[0] ?? "";
      add(source, source.file, read.content, read.content.slice(header.length));
    }
  }

  const memory: Source[] = [];
  for (const source of all) {
    if (source.kind !== "memory" || !allowed(request, source)) continue;
    const check = runAuthorizedOperations([{ root: source.directory, kind: "probe" }])[0]!;
    if (check.ok) memory.push(source);
    else diagnostics.push(issue(source, check.reason));
  }
  if (memory.length) {
    const snapshot = snapshotAuthorizedNotes(memory.map((source) => ({ dir: source.directory, scope: source.scope })), excluded);
    for (const [reason, count] of Object.entries(snapshot.skips)) {
      diagnostics.push({ code: reason, severity: "warning", message: `Memory search skipped ${count} (${reason})` });
    }
    if (snapshot.scanTruncated) cut(`the memory scan limits (${MAX_SNAPSHOT_BYTES} bytes of notes at most)`);
    for (const note of snapshot.files.sort((a, b) => compareContextItemIds(a.path, b.path))) {
      const source = memory.find((source) => source.scope === note.scope && path.join(source.directory, note.rel) === note.path);
      if (!source || !validMemoryFile(note.rel) ) continue;
      const { buf, truncated } = note.read;
      if (truncated) cut("the per-note read limit");
      add(source, note.rel, buf.toString("utf8"), noteBody(buf, truncated));
    }
  }
  return { documents, findings };
}

/** One task's selection, as `brief --explain` reports it, without bodies or absolute paths. */
function selection(request: AuditRequest, task: string, all: readonly Source[], denied: (file: string) => boolean) {
  const { tasks: _, ...context } = request;
  const result = resolve({ ...context, query: task, explain: true });
  const byId = new Map(all.map((source) => [source.id, source]));
  const hidden = (source: string, file: string) => denied(path.join(byId.get(source)!.directory, file));
  const report: AuditTask = { task, direct: [], onDemand: [], excluded: [], budget: result.budget };
  for (const item of result.items) {
    const source = item.origin!;
    if (item.reference) {
      const { file, handle } = item.reference;
      if (!hidden(source.id, file)) report.onDemand.push({ source: source.id, file, handle, bytes: item.bytes });
    } else if (source.kind !== "rules" || !hidden(source.id, source.file!)) {
      report.direct.push({
        source: source.id, kind: source.kind as "rules" | "environment", location: source.file ?? ".", bytes: item.bytes,
      });
    }
  }
  for (const item of result.excluded!) {
    const source = item.origin!.id;
    const entry = { source, reason: item.reason, bytes: item.bytes };
    if (item.id !== source) { // A memory reference: its id is the handle.
      const file = Buffer.from(item.id.split(":")[3]!, "base64url").toString("utf8");
      if (!hidden(source, file)) report.excluded.push({ ...entry, file, handle: item.id });
    } else {
      const config = byId.get(source)!;
      // A source that is not admitted is named by id and reason only, as `brief --explain` does.
      if (item.reason !== "scope" && config.kind === "rules" && hidden(source, config.file)) {
        report.excluded.push({ source, reason: "scope_overlap", bytes: 0 });
        continue;
      }
      const named = config.kind === "rules" && (item.reason === "budget" || NAMED_FAILURES.has(item.reason));
      report.excluded.push({ ...entry, ...(named ? { file: config.file } : {}) });
    }
  }
  const required = result.items.flatMap((item) => !item.reference && byId.get(item.origin!.id)!.required ? [item.origin!.id] : []);
  return { report, required, diagnostics: result.diagnostics };
}

function budgetFindings(task: AuditTask, taskIndex: number, required: string[]): AuditFinding[] {
  const found: AuditFinding[] = [];
  const { optionalLimit: limit, requiredBytes } = task.budget;
  if (requiredBytes > limit) found.push({
    code: "required_over_budget", certainty: "confirmed", evidence: [], taskIndex,
    sources: required,
    bytes: { limit, required: requiredBytes },
    reason: "Required content is larger than the byte budget; it is still delivered in full",
  });
  const excluded = task.excluded.filter((item) => item.reason === "budget");
  if (excluded.length) found.push({
    code: "optional_over_budget", certainty: "confirmed", evidence: [], taskIndex,
    sources: [...new Set(excluded.map((item) => item.source))].sort(compareContextItemIds),
    bytes: { limit, excluded: excluded.reduce((sum, item) => sum + item.bytes, 0) },
    reason: `${excluded.length} optional items are left out by the byte budget; see the task's exclusions`,
  });
  return found;
}

function compareEvidence(a: AuditEvidence | undefined, b: AuditEvidence | undefined): number {
  if (!a || !b) return Number(!!a) - Number(!!b);
  return compareContextItemIds(a.source, b.source) || compareContextItemIds(a.file, b.file) || a.startLine - b.startLine;
}

function compareFindings(a: AuditFinding, b: AuditFinding): number {
  return CODES.indexOf(a.code) - CODES.indexOf(b.code) || (a.taskIndex ?? 0) - (b.taskIndex ?? 0) ||
    compareContextItemIds(a.path ?? "", b.path ?? "") || compareEvidence(a.evidence[0], b.evidence[0]) ||
    compareContextItemIds(a.sources.join(), b.sources.join()) || compareContextItemIds(a.reason, b.reason);
}

export function audit(request: AuditRequest): AuditReport {
  const start = performance.now();
  if (!Array.isArray(request.tasks) || !request.tasks.length ||
      !request.tasks.every((task) => typeof task === "string" && task.trim())) {
    throw new ContextInputError("audit needs at least one task, and no task may be empty");
  }
  const state = loadContextConfig(request);
  const all = sources(state);
  const excluded = exclusion(all, request);
  const denied = exclusionMatcher(excluded);
  const diagnostics: ContextDiagnostic[] = [];
  const limits = new Set<string>();
  const cut = (limit: string) => limits.add(limit);

  const selected = request.tasks.map((task) => selection(request, task, all, denied));
  // One task at a time: tasks times sources can exceed the arguments of one call.
  for (const task of selected) diagnostics.push(...task.diagnostics);
  const { documents, findings } = readDocuments(all, request, excluded, denied, diagnostics, cut);

  for (const source of all) {
    if (source.required && source.kind === "environment") {
      const failed = diagnostics.find((entry) => entry.source === source.id && entry.severity === "error");
      if (!allowed(request, source)) findings.push(missingRule(source, "is excluded by the scope filter"));
      else if (failed) findings.push(missingRule(source, `cannot be read completely (${failed.code})`));
    }
  }
  if (!all.some((source) => source.kind === "rules" && source.required)) findings.push({
    code: "required_rules_unknown", certainty: "needs_review", sources: [], evidence: [],
    reason: "No required rules source is configured or discovered, so whether a rule is missing is unknown",
  });
  for (const [index, task] of selected.entries()) findings.push(...budgetFindings(task.report, index, task.required));
  const repoRoots = [...new Set(all.filter((source) => source.kind !== "memory" && allowed(request, source))
    .map((source) => source.directory))];
  // Joined, not spread into push(): the number of findings is only bounded below.
  const sorted = findings.concat(duplicates(documents), conflicts(documents, cut), stalePaths(documents, repoRoots, cut)).sort(compareFindings);
  if (sorted.length > MAX_FINDINGS) cut(`${MAX_FINDINGS} findings`);
  const kept = sorted.slice(0, MAX_FINDINGS);
  for (const finding of kept) {
    finding.evidence.sort(compareEvidence);
    if (finding.evidence.length > MAX_EVIDENCE) {
      cut(`${MAX_EVIDENCE} locations per finding`);
      finding.evidence.length = MAX_EVIDENCE;
    }
  }
  for (const limit of [...limits].sort(compareContextItemIds)) {
    diagnostics.push({ code: "audit_truncated", severity: "warning", message: `The audit is partial: it reached ${limit}` });
  }
  return {
    schemaVersion: 1,
    selectedBy: "lyceum-ctx-tool",
    tasks: selected.map((task) => task.report),
    findings: kept,
    diagnostics: [...new Map(diagnostics.map((entry) => [JSON.stringify(entry), entry])).values()],
    durationMs: performance.now() - start,
  };
}
