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
import { admittedNotes } from "./core/memory-retrieval.js";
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

/** Paragraphs, list blocks and headings with 1-based file lines. Code blocks are left out. */
function blocks({ lines, offset }: Document): Block[] {
  const found: Block[] = [];
  let current: Block | undefined;
  let fence: string | undefined;
  for (const [index, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      current = undefined;
      continue;
    }
    if (!line.trim()) {
      current = undefined;
      continue;
    }
    const start = offset + index + 1;
    if (/^ {0,3}#{1,6}\s/.test(line)) {
      found.push({ kind: "heading", start, lines: [line] });
      current = undefined;
    } else if (current && (current.kind === "list" || !LIST_ITEM.test(line))) {
      current.lines.push(line);
    } else if (LIST_ITEM.test(line) || !/^(?: {4}|\t)/.test(line)) { // An indented block is code.
      current = { kind: LIST_ITEM.test(line) ? "list" : "paragraph", start, lines: [line] };
      found.push(current);
    }
  }
  return found;
}

function normalize(lines: readonly string[]): string {
  return lines.map((line) => line.trim().replace(/^[*+]\s+/, "- ")).join(" ").replace(/\s+/g, " ").trim();
}

function evidence(document: Document, startLine: number, lines: readonly string[]): AuditEvidence {
  return {
    source: document.source.id, file: document.file, startLine, endLine: startLine + lines.length - 1,
    snippet: cutUtf8(Buffer.from(lines.join("\n")), MAX_SNIPPET_BYTES).toString("utf8"),
  };
}

type Located = { text: string; at: AuditEvidence };

/** Groups by key and returns the groups `keep` accepts. */
function groups(entries: readonly (Located & { key: string })[], keep: (group: Located[]) => boolean): [string, Located[]][] {
  const byKey = new Map<string, Located[]>();
  for (const { key, ...entry } of entries) byKey.set(key, [...(byKey.get(key) ?? []), entry]);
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

const LABEL = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(?:\*\*)?([\p{L}\p{N}][\p{L}\p{N} _/-]{0,39}?)(?:\*\*)?\s*(?::|：)(?:\*\*)?\s+(\S.*)$/u;

function conflicts(documents: readonly Document[]): AuditFinding[] {
  const headings: (Located & { key: string })[] = [];
  const labels: (Located & { key: string })[] = [];
  for (const document of documents) {
    const found = blocks(document);
    for (const [index, block] of found.entries()) {
      if (block.kind === "heading") {
        const next = found.findIndex((other, at) => at > index && other.kind === "heading");
        const section = found.slice(index + 1, next < 0 ? found.length : next);
        if (!section.length) continue;
        const title = block.lines[0]!.replace(/^\s*#+|#+\s*$/g, "").trim().toLowerCase();
        const body = section[0]!;
        // Blank lines and code may sit between a heading and its text, so the end comes from the text itself.
        const at = { ...evidence(document, block.start, [...block.lines, ...body.lines]), endLine: body.start + body.lines.length - 1 };
        headings.push({ key: title, text: normalize(section.flatMap((part) => part.lines)), at });
        continue;
      }
      for (const [at, line] of block.lines.entries()) {
        const match = LABEL.exec(line);
        if (match) labels.push({
          key: match[1]!.trim().toLowerCase(), text: normalize([match[2]!]), at: evidence(document, block.start + at, [line]),
        });
      }
    }
  }
  const differs = (group: Located[]) => new Set(group.map((entry) => entry.text)).size > 1 &&
    new Set(group.map((entry) => JSON.stringify([entry.at.source, entry.at.file]))).size > 1;
  return [["heading", headings] as const, ["label", labels] as const].flatMap(([signal, entries]) =>
    groups(entries, differs).map(([key, group]): AuditFinding => ({
      code: "suspected_conflict", certainty: "needs_review", sources: sourceIds(group.map((entry) => entry.at)),
      evidence: group.map((entry) => entry.at),
      reason: `Same ${signal} "${cutUtf8(Buffer.from(key), 80).toString("utf8")}" with different content; neither side is assumed right`,
    })));
}

/** A target that clearly names a repo-relative file, without its line or anchor suffix. */
function filePath(raw: string, link: boolean): string | undefined {
  const target = (link ? raw.replace(/[#?].*$/, "") : raw).replace(/:\d+(?:[-:]\d+)?$/, "");
  if (!/[^/]\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(target) || (!link && !target.includes("/"))) return undefined;
  // Whitespace (commands), globs, placeholders, URLs, absolute and home paths.
  if (/[\s*?{}[\]<>$|\\:…"'`()=,;%#]/.test(target) || /^[/~@-]|\.\.\.|(^|\/)path\/to\/|XXX|NNN|YYYY/.test(target)) return undefined;
  if (/^[^./][^/]*\.(?:com|org|net|io|dev|ai)\//.test(target) || /(^|\/)(node_modules|dist)\//.test(target)) return undefined;
  return target;
}

function references(document: Document) {
  return blocks(document).flatMap((block) => block.lines.flatMap((line, at) => {
    const found: { target: string; link: boolean }[] = [];
    const add = (raw: string, link: boolean) => {
      const target = filePath(raw, link);
      if (target) found.push({ target, link });
    };
    const prose = line.replace(/(`+)(.*?)\1/g, (_, _ticks: string, code: string) => {
      add(code.trim(), false);
      return " ";
    });
    for (const match of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) add(match[1]!, true);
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
    // Only a Markdown link says it is relative to its own file. Other paths need a repository root to be judged.
    const judged = !unchecked && checks.length > 0 && (reference.link || repoRoots.length > 0);
    return { ...reference, checks, judged };
  });
  const results = runAuthorizedOperations(requests);
  const missing: (Located & { key: string })[] = [];
  const unknown: (Located & { key: string })[] = [];
  for (const { target, checks, judged, at } of planned) {
    const states = checks.map((index) => {
      const result = results[index]!;
      if (result.ok || result.reason === "not_regular") return "exists";
      return result.reason === "missing" || result.reason === "identity_changed" ? "missing" : "unknown";
    });
    if (states.includes("exists")) continue;
    (judged && !states.includes("unknown") ? missing : unknown).push({ key: target, text: target, at });
  }
  const findings = (entries: typeof missing, code: "stale_path" | "path_unknown") => groups(entries, () => true)
    .map(([target, group]): AuditFinding => ({
      code, certainty: code === "stale_path" ? "confirmed" : "needs_review",
      sources: sourceIds(group.map((entry) => entry.at)), evidence: group.map((entry) => entry.at), path: target,
      reason: code === "stale_path" ? "The referenced file does not exist"
        : "Whether the referenced file exists cannot be checked inside the authorized roots",
    }));
  return [...findings(missing, "stale_path"), ...findings(unknown, "path_unknown")];
}

/** Compared like the file system compares them on macOS, so an excluded file is not read under another spelling. */
function folded(file: string): string {
  return process.platform === "darwin" ? file.normalize("NFC").toLowerCase() : file;
}

/** Rules files and memory roots outside the admitted scopes. They stay unread even inside an admitted root. */
function exclusion(all: readonly Source[], request: ContextRequest): (file: string) => boolean {
  const denied = all.filter((source) => !allowed(request, source)).flatMap((source) => {
    if (source.kind === "rules") return [{ path: folded(path.join(source.directory, source.file)), tree: false }];
    return source.kind === "memory" ? [{ path: folded(source.directory), tree: true }] : [];
  });
  return (file) => {
    const key = folded(file);
    return denied.some((entry) => key === entry.path || (entry.tree && key.startsWith(entry.path + path.sep)));
  };
}

function missingRule(source: Source, reason: string, file?: string): AuditFinding {
  return {
    code: "required_rule_missing", certainty: "confirmed", sources: [source.id], evidence: [],
    reason: `Required source ${source.id} ${reason}`, ...(file ? { path: file } : {}),
  };
}

function readDocuments(all: readonly Source[], request: ContextRequest, denied: (file: string) => boolean,
  diagnostics: ContextDiagnostic[], cut: (limit: string) => void) {
  const documents: Document[] = [];
  const findings: AuditFinding[] = [];
  const seen = new Set<string>();
  const add = (source: Source, file: string, text: string, body: string) => {
    const key = folded(path.join(source.directory, file));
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
    diagnostics.push(...read.diagnostics);
    const code = read.diagnostics[0]?.code;
    if (source.required && code) {
      const named = code === "missing_or_changed" || code === "file_truncated";
      findings.push(missingRule(source, `cannot be read completely (${code})`, named ? source.file : undefined));
    }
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
    const snapshot = snapshotAuthorizedNotes(memory.map((source) => ({ dir: source.directory, scope: source.scope })));
    const { notes, skips } = admittedNotes(snapshot);
    for (const [reason, count] of Object.entries(skips)) {
      diagnostics.push({ code: reason, severity: "warning", message: `Memory search skipped ${count} (${reason})` });
    }
    if (snapshot.scanTruncated) cut(`the memory scan limits (${MAX_SNAPSHOT_BYTES} bytes of notes at most)`);
    const texts = new Map(snapshot.files.map((file) => [file.path, file.read.buf.toString("utf8")]));
    for (const note of notes.sort((a, b) => compareContextItemIds(a.path, b.path))) {
      const source = memory.find((source) => source.scope === note.scope && path.join(source.directory, note.rel) === note.path);
      if (!source || !validMemoryFile(note.rel) || denied(note.path)) continue;
      if (note.truncated) cut("the per-note read limit");
      add(source, note.rel, texts.get(note.path)!, note.body);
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
    } else {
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
      // An excluded source is named by id and reason only, as `brief --explain` does.
      report.excluded.push({ ...entry, ...(item.reason !== "scope" && config.kind === "rules" ? { file: config.file } : {}) });
    }
  }
  return { report, diagnostics: result.diagnostics };
}

function budgetFindings(task: AuditTask, taskIndex: number, required: ReadonlySet<string>): AuditFinding[] {
  const found: AuditFinding[] = [];
  const { optionalLimit: limit, requiredBytes } = task.budget;
  if (requiredBytes > limit) found.push({
    code: "required_over_budget", certainty: "confirmed", evidence: [], taskIndex,
    sources: task.direct.map((item) => item.source).filter((source) => required.has(source)),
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
  const denied = exclusion(all, request);
  const diagnostics: ContextDiagnostic[] = [];
  const limits = new Set<string>();
  const cut = (limit: string) => limits.add(limit);

  const selected = request.tasks.map((task) => selection(request, task, all, denied));
  diagnostics.push(...selected.flatMap((task) => task.diagnostics));
  const { documents, findings } = readDocuments(all, request, denied, diagnostics, cut);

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
  const required = new Set(all.filter((source) => source.required).map((source) => source.id));
  findings.push(...selected.flatMap((task, index) => budgetFindings(task.report, index, required)));
  const repoRoots = [...new Set(all.filter((source) => source.kind !== "memory" && allowed(request, source))
    .map((source) => source.directory))];
  findings.push(...duplicates(documents), ...conflicts(documents), ...stalePaths(documents, repoRoots, cut));

  findings.sort(compareFindings);
  if (findings.length > MAX_FINDINGS) cut(`${MAX_FINDINGS} findings`);
  for (const finding of findings) {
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
    findings: findings.slice(0, MAX_FINDINGS),
    diagnostics: [...new Map(diagnostics.map((entry) => [JSON.stringify(entry), entry])).values()],
    durationMs: performance.now() - start,
  };
}
