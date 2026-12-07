import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ResolvedProject } from "./config.js";
import { readRegularFileNoFollow } from "./fs-util.js";
import { decisionLogDir, recordsDir, recordsKindDir } from "./policy.js";

/** Test seam: runs after a decision file is written to its temp path and before it is linked into place. */
let decisionLogFault: (() => void) | undefined;
export function setDecisionLogFault(fn: (() => void) | undefined): void {
  decisionLogFault = fn;
}

export type DecisionLogResult = {
  status: "saved" | "exists" | "none";
  /** First entry. Callers that read one id still work when a report has several. */
  id?: string;
  file?: string;
  /** Every entry of this report, in order. */
  ids?: string[];
  /** Files written on this call. When every file already existed, the paths that were left untouched. */
  files?: string[];
  reason?: string;
};

type LineVisit = (line: string, masked: boolean, start: number, next: number) => boolean | undefined;

/**
 * One pass over lines. A line is masked while it is inside a ``` or ~~~ fence, or is a fence marker,
 * so a fenced heading or label stays plain text. The visit returns true to stop.
 */
function scanLines(text: string, visit: LineVisit): void {
  let fence: { ch: string; len: number } | undefined;
  let i = 0;
  while (i <= text.length) {
    const next = text.indexOf("\n", i);
    const end = next === -1 ? text.length : next;
    let line = text.slice(i, end);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const mark = /^(?: {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = mark?.[1];
    let masked = false;
    if (fence) {
      masked = true;
      if (marker && marker[0] === fence.ch && marker.length >= fence.len && /^[ \t]*$/.test(mark?.[2] ?? "")) fence = undefined;
    } else if (marker) {
      fence = { ch: marker[0]!, len: marker.length };
      masked = true;
    }
    if (visit(line, masked, i, next)) return;
    if (next === -1) break;
    i = next + 1;
  }
}

/** Body of the `## <name>` section, up to the next real `## ` heading. A fenced `## ` line does not end it. */
function section(text: string, name: string): string {
  const lines: string[] = [];
  let capturing = false;
  const heading = new RegExp(`^##[ \\t]+${name}[ \\t]*$`);
  scanLines(text, (line, masked) => {
    if (!masked && /^##[ \t]+/.test(line)) {
      if (capturing) return true;
      if (heading.test(line)) capturing = true;
      return;
    }
    if (capturing) lines.push(line);
  });
  return lines.join("\n").trim();
}

/** "None", "無" and the like are not a decision. */
function isEmpty(body: string): boolean {
  return body === "" || /^(none|n\/a|無|没有|沒有)[.。]?$/i.test(body.replace(/^[-*]\s*/, "").trim());
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Where the first entry for a run goes when that name is free. Later decisions of the same report use `<id>-2`, `<id>-3`, … */
export function decisionLogId(runId: string): string {
  return `run-${runId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 28)}`;
}

function preferredId(base: string, index: number): string {
  return index === 0 ? base : `${base}-${index + 1}`;
}

function hashedId(base: string, hash: string, index: number): string {
  const stem = `${base}-${hash}`;
  return index === 0 ? stem : `${stem}-${index + 1}`;
}

type DecisionEntry = { id: string; text: string; outcome?: string };
type BuiltEntry = { title: string; text: string; outcome?: string };
type Label = "context" | "decision" | "alternatives" | "consequences";
type Slot = "free" | "ours" | "other" | "known" | "bad";
const LABELS: readonly Label[] = ["context", "decision", "alternatives", "consequences"];
const LABEL_HEADING: Record<Label, string> = { context: "Context", decision: "Decision", alternatives: "Alternatives", consequences: "Consequences" };

/**
 * `###` headings outside fenced code. Text before the first heading is kept on the first block.
 * `undefined` when the section is free text (no real heading).
 */
function splitBlocks(decisions: string): { title: string; body: string }[] | undefined {
  const heads: { title: string; headingStart: number; bodyStart: number }[] = [];
  scanLines(decisions, (line, masked, start, next) => {
    if (masked) return;
    const heading = /^###[ \t]+(\S.*?)\s*$/.exec(line);
    const title = heading?.[1] ? oneLine(heading[1]) : "";
    if (!title) return;
    heads.push({ title, headingStart: start, bodyStart: next === -1 ? start + line.length : next + 1 });
  });
  if (!heads.length) return undefined;
  const preamble = decisions.slice(0, heads[0]!.headingStart).trim();
  return heads.map((h, index) => {
    let body = decisions.slice(h.bodyStart, heads[index + 1]?.headingStart ?? decisions.length).trim();
    if (index === 0 && preamble) body = body ? `${preamble}\n\n${body}` : preamble;
    return { title: h.title, body };
  });
}

/** Labelled lines inside one block. A fenced `**Label:**` stays in the current text. */
function parseLabels(body: string): { labels: Partial<Record<Label, string>>; leading: string } {
  const buckets: Record<Label, string[]> = { context: [], decision: [], alternatives: [], consequences: [] };
  const leading: string[] = [];
  let current: Label | undefined;
  scanLines(body, (line, masked) => {
    if (!masked) {
      const found = /^\*\*(Context|Decision|Alternatives|Consequences):\*\*[ \t]?(.*)$/i.exec(line);
      if (found?.[1]) {
        current = found[1].toLowerCase() as Label;
        buckets[current].push(found[2] ?? "");
        return;
      }
    }
    if (current) buckets[current].push(line);
    else leading.push(line);
  });
  const labels: Partial<Record<Label, string>> = {};
  for (const k of LABELS) {
    const text = buckets[k].join("\n").trim();
    if (text) labels[k] = text;
  }
  return { labels, leading: leading.join("\n").trim() };
}

function renderEntry(o: { title: string; date: string; runId: string; outcome?: string; sections: [string, string][] }): string {
  return [
    "---",
    "status: active",
    `date: ${o.date}`,
    `title: ${JSON.stringify(o.title)}`,
    `run: ${JSON.stringify(o.runId)}`,
    ...(o.outcome ? [`outcome: ${o.outcome}`] : []),
    "---",
    ...o.sections.flatMap(([heading, body]) => [heading, body, ""]),
  ].join("\n");
}

function frontmatter(text: string): Record<string, unknown> | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m?.[1]) return undefined;
  try {
    const fm = parseYaml(m[1]);
    if (!fm || typeof fm !== "object" || Array.isArray(fm)) return undefined;
    return fm as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function readText(file: string): string | undefined {
  const buf = readRegularFileNoFollow(file);
  return buf ? buf.toString("utf8") : undefined;
}

/**
 * A regular file of this run is saved when its bytes are what we would write now, or (an older file)
 * it has a non-empty `## Decision`. A matching-run file that is neither is `bad`. A file that does
 * not claim this run is `known` (no `run`) or `other` (a different run), never an error.
 */
function inspectFile(file: string, runId: string, expected?: string): Slot {
  let listed: fs.Stats;
  try {
    listed = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "free";
    return "bad";
  }
  if (!listed.isFile()) return "bad";
  const text = readText(file);
  if (text === undefined) return "bad";
  const fm = frontmatter(text);
  if (!fm) return "bad";
  const run = fm.run;
  if (typeof run !== "string") return "known";
  if (run !== runId) return "other";
  if (expected !== undefined && text === expected) return "ours";
  if (section(text, "Decision").length > 0) return "ours";
  return "bad";
}

function runOf(text: string): string | undefined {
  const run = frontmatter(text)?.run;
  return typeof run === "string" ? run : undefined;
}

function titleOf(text: string): string | undefined {
  const title = frontmatter(text)?.title;
  return typeof title === "string" ? oneLine(title) : undefined;
}

function cannotSave(dir: string, id: string): Error {
  return new Error(`decision entry cannot be saved at ${path.join(dir, `${id}.md`)}: the path is not a complete decision for this run`);
}

/** Refuse a symlink (or a non-directory) on the way from the project home to `dir`. A missing tail is fine. */
function assertRealChain(home: string, dir: string): void {
  const rel = path.relative(home, dir);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`decision entry cannot be saved at ${dir}: the path is outside the project home`);
  }
  let cur = home;
  for (const part of rel.split(path.sep).filter((p) => p.length > 0)) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`decision entry cannot be saved at ${dir}: ${(err as Error).message}`);
    }
    if (st.isSymbolicLink()) throw new Error(`decision entry cannot be saved at ${dir}: ${cur} is a symlink`);
    if (!st.isDirectory()) throw new Error(`decision entry cannot be saved at ${dir}: ${cur} is not a directory`);
  }
}

const ID_FILE_RE = /^[a-z0-9-]+\.md$/;

function storeDirs(project: ResolvedProject): string[] {
  return [decisionLogDir(project), recordsKindDir(project, "decisions"), ...archiveDecisionDirs(project)];
}

/** The strictest slot of `id` across the decision log, the records and the archives. */
function inspectId(dirs: readonly string[], id: string, runId: string, expected: string | undefined, reserved: ReadonlyMap<string, string>): Slot {
  const owner = reserved.get(id);
  if (owner !== undefined && owner !== runId) return "other";
  let sawOurs = false;
  let sawKnown = false;
  for (const dir of dirs) {
    const slot = inspectFile(path.join(dir, `${id}.md`), runId, expected);
    if (slot === "bad") return "bad";
    if (slot === "other") return "other";
    if (slot === "ours") sawOurs = true;
    if (slot === "known") sawKnown = true;
  }
  if (sawOurs || owner === runId) return "ours";
  if (sawKnown) return "known";
  return "free";
}

/** A file this run already saved under this title, in any store. A truncated match is an error. */
function findSavedId(dirs: readonly string[], runId: string, title: string, expected: string, used: ReadonlySet<string>): string | undefined {
  const want = oneLine(title);
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => ID_FILE_RE.test(n)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const id = name.slice(0, -3);
      if (used.has(id)) continue;
      const file = path.join(dir, name);
      const text = readText(file);
      if (text === undefined || runOf(text) !== runId || titleOf(text) !== want) continue;
      const slot = inspectFile(file, runId, expected);
      if (slot === "bad") throw cannotSave(dir, id);
      if (slot === "ours") return id;
    }
  }
  return undefined;
}

/**
 * One id assignment for clear, tidy and anything that must agree with them.
 * A previous file of this run and title is reused. Otherwise the plain id, then 6 hex, then 12 hex, then a counter.
 */
function assignIds(project: ResolvedProject, runId: string, entries: readonly BuiltEntry[], reserved: Map<string, string>): string[] {
  const dirs = storeDirs(project);
  const base = decisionLogId(runId);
  const digest = crypto.createHash("sha256").update(runId).digest("hex");
  const hash6 = digest.slice(0, 6);
  const hash12 = digest.slice(0, 12);
  const used = new Set<string>();
  const ids: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const reused = findSavedId(dirs, runId, entry.title, entry.text, used);
    const reusedOwner = reused ? reserved.get(reused) : undefined;
    const id = reused && (reusedOwner === undefined || reusedOwner === runId) ? reused : chooseId(dirs, base, hash6, hash12, index, runId, entry.text, used, reserved);
    ids.push(id);
    used.add(id);
    reserved.set(id, runId);
  }
  return ids;
}

function dirOf(dirs: readonly string[], id: string, runId: string, expected: string, slot: Slot): string {
  for (const dir of dirs) {
    if (inspectFile(path.join(dir, `${id}.md`), runId, expected) === slot) return dir;
  }
  return dirs[0] ?? "";
}

function chooseId(dirs: readonly string[], base: string, hash6: string, hash12: string, index: number, runId: string, expected: string, used: ReadonlySet<string>, reserved: Map<string, string>): string {
  const inspect = (id: string): Slot => (used.has(id) ? "other" : inspectId(dirs, id, runId, expected, reserved));
  const candidates = [preferredId(base, index), hashedId(base, hash6, index), hashedId(base, hash12, index)];
  for (const id of candidates) {
    const slot = inspect(id);
    if (slot === "free" || slot === "ours" || slot === "known") return id;
    if (slot === "bad") throw cannotSave(dirOf(dirs, id, runId, expected, "bad"), id);
  }
  const stem = hashedId(base, hash12, index);
  for (let n = 2; n < 10000; n++) {
    const id = `${stem}-${n}`;
    const slot = inspect(id);
    if (slot === "free" || slot === "ours" || slot === "known") return id;
    if (slot === "bad") throw cannotSave(dirOf(dirs, id, runId, expected, "bad"), id);
  }
  return `${stem}-10000`;
}

/** Write `text` to `dir/id.md` by linking a finished temp file. Never replaces an existing path. Removes the temp afterwards, including when the write fails. */
function publishNew(dir: string, id: string, text: string, runId: string): "wrote" | "ours" {
  const file = path.join(dir, `${id}.md`);
  const tmp = path.join(dir, `.${id}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { flag: "wx" });
    decisionLogFault?.();
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" && inspectFile(file, runId, text) === "ours") return "ours";
      const why = code === "EEXIST" ? "the path is not a complete decision for this run" : (err as Error).message;
      throw new Error(`decision entry cannot be saved at ${file}: ${why}`);
    }
    return "wrote";
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The decision-log bodies of one run, without ids. The same report yields the same bodies. */
function buildBodies(project: ResolvedProject, runId: string): { entries: BuiltEntry[] } | { reason: string } {
  const runDir = path.join(project.paths.runs, runId);
  let result: string;
  try {
    result = fs.readFileSync(path.join(runDir, "result.md"), "utf8");
  } catch {
    return { reason: "no result.md" };
  }
  const decisions = section(result, "Decisions");
  if (isEmpty(decisions)) return { reason: "the report lists no decisions" };
  let summary = "";
  let started = "";
  let stateOutcome: string | undefined;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8")) as { task_summary?: string; started_at?: string; outcome?: string };
    summary = state.task_summary ?? "";
    started = state.started_at ?? "";
    stateOutcome = state.outcome;
  } catch {
    // The report is enough to keep.
  }
  const heading = /^#\s+(.+)$/m.exec(result)?.[1]?.trim();
  const date = /^\d{4}-\d{2}-\d{2}/.exec(started)?.[0] ?? new Date().toISOString().slice(0, 10);
  const outcome = /^\*\*Outcome:\*\*\s*(\S+)/m.exec(result)?.[1] ?? stateOutcome;
  const follow = isEmpty(section(result, "Not done")) ? undefined : section(result, "Not done");
  const withOutcome = (title: string, text: string): BuiltEntry => ({ title, text, ...(outcome ? { outcome } : {}) });
  const blocks = splitBlocks(decisions);
  if (!blocks) {
    const title = oneLine(heading || summary || runId).slice(0, 200);
    const sections: [string, string][] = [
      ["## Context", summary.trim() || title],
      ["## Decision", decisions],
    ];
    if (follow) sections.push(["## Follow-ups", follow]);
    return { entries: [withOutcome(title, renderEntry({ title, date, runId, outcome, sections }))] };
  }
  const entries = blocks.map((block, index) => {
    const { labels, leading } = parseLabels(block.body);
    const sections: [string, string][] = [[`## ${LABEL_HEADING.context}`, labels.context ?? (summary.trim() || block.title)]];
    const decision = [leading, labels.decision].filter((part) => part && part.length > 0).join("\n\n");
    if (decision) sections.push([`## ${LABEL_HEADING.decision}`, decision]);
    if (labels.alternatives) sections.push([`## ${LABEL_HEADING.alternatives}`, labels.alternatives]);
    if (labels.consequences) sections.push([`## ${LABEL_HEADING.consequences}`, labels.consequences]);
    if (index === 0 && follow) sections.push(["## Follow-ups", follow]);
    return withOutcome(block.title, renderEntry({ title: block.title, date, runId, outcome, sections }));
  });
  return { entries };
}

/**
 * Keep what a run decided before `clear` deletes the run folder: one file per `###` decision (free text stays one file).
 * Never overwrites an existing file. Returns `none` when the run reported no decision.
 * Throws when an entry cannot be saved, so the caller can stop before deleting anything.
 */
export function saveRunDecisions(project: ResolvedProject, runId: string): DecisionLogResult {
  const built = buildBodies(project, runId);
  if ("reason" in built) return { status: "none", reason: built.reason };
  const dir = decisionLogDir(project);
  assertRealChain(project.paths.root, dir);
  fs.mkdirSync(dir, { recursive: true });
  const ids = assignIds(project, runId, built.entries, new Map());
  const written: string[] = [];
  const existing: string[] = [];
  for (let i = 0; i < built.entries.length; i++) {
    const id = ids[i]!;
    const file = path.join(dir, `${id}.md`);
    const text = built.entries[i]!.text;
    const slot = inspectFile(file, runId, text);
    if (slot === "ours" || slot === "known") {
      existing.push(file);
      continue;
    }
    if (slot !== "free") throw cannotSave(dir, id);
    const published = publishNew(dir, id, text, runId);
    if (published === "wrote") written.push(file);
    else existing.push(file);
  }
  const first = ids[0]!;
  const firstFile = path.join(dir, `${first}.md`);
  if (!written.length) return { status: "exists", id: first, file: firstFile, ids, files: existing };
  return { status: "saved", id: first, file: firstFile, ids, files: written };
}

const sha = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

function archiveDecisionDirs(project: ResolvedProject): string[] {
  const archive = path.join(recordsDir(project), ".archive");
  try {
    return fs.readdirSync(archive).sort().map((stamp) => path.join(archive, stamp, "decisions"));
  } catch {
    return [];
  }
}

/** True when records, live or archived, already hold a complete entry of this run at `id`. */
function heldByRun(project: ResolvedProject, id: string, runId: string, expected?: string): boolean {
  if (inspectFile(path.join(recordsKindDir(project, "decisions"), `${id}.md`), runId, expected) === "ours") return true;
  for (const dir of archiveDecisionDirs(project)) {
    if (inspectFile(path.join(dir, `${id}.md`), runId, expected) === "ours") return true;
  }
  return false;
}

function knownId(project: ResolvedProject, id: string): boolean {
  for (const dir of storeDirs(project)) {
    if (inspectFile(path.join(dir, `${id}.md`), "") === "known") return true;
  }
  return false;
}

/** Exact bytes of a completed ADR already kept in the decision log for this id. */
function keptCompleted(file: string): string | undefined {
  const text = readText(file);
  if (text === undefined) return undefined;
  const fm = frontmatter(text);
  if (!fm) return undefined;
  if (fm.outcome !== "completed") return undefined;
  if (fm.status !== "active" && fm.status !== "superseded") return undefined;
  if (typeof fm.title !== "string" || !fm.title.trim()) return undefined;
  const date = fm.date instanceof Date ? fm.date.toISOString().slice(0, 10) : fm.date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  if (section(text, "Decision").length === 0) return undefined;
  return text;
}

/**
 * The decisions a tidy should turn into records before it tidies: each decision of every completed run, plus what `clear`
 * kept in the decision log (those files are copied as they stand), minus entries this run already holds. Only completed runs
 * count; a partial or failed run's choices are often provisional. Writes nothing.
 */
export function listPromotable(project: ResolvedProject): DecisionEntry[] {
  const writeDir = recordsKindDir(project, "decisions");
  const logDir = decisionLogDir(project);
  const reserved = new Map<string, string>();
  const out = new Map<string, DecisionEntry>();
  let runs: string[] = [];
  try {
    runs = fs.readdirSync(project.paths.runs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    // No runs yet.
  }
  for (const runId of runs) {
    const built = buildBodies(project, runId);
    if ("reason" in built) continue;
    if (built.entries[0]?.outcome !== "completed") continue;
    const ids = assignIds(project, runId, built.entries, reserved);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const entry = built.entries[i]!;
      if (entry.outcome !== "completed") continue;
      if (knownId(project, id)) continue;
      const kept = keptCompleted(path.join(logDir, `${id}.md`));
      const text = kept ?? entry.text;
      if (heldByRun(project, id, runId, text)) continue;
      const slot = inspectFile(path.join(writeDir, `${id}.md`), runId, text);
      if (slot === "ours" || slot === "known") continue;
      if (slot === "bad") throw cannotSave(writeDir, id);
      if (slot !== "free") throw cannotSave(writeDir, id);
      out.set(id, { id, text, outcome: "completed" });
    }
  }
  let kept: string[] = [];
  try {
    kept = fs.readdirSync(logDir).filter((n) => ID_FILE_RE.test(n)).sort();
  } catch {
    // No decision log.
  }
  for (const n of kept) {
    const id = n.slice(0, -3);
    if (out.has(id)) continue;
    const text = readText(path.join(logDir, n));
    if (text === undefined) continue;
    const fm = frontmatter(text);
    if (fm?.outcome !== "completed") continue;
    const run = runOf(text);
    if (!run || knownId(project, id) || heldByRun(project, id, run, text)) continue;
    const slot = inspectFile(path.join(writeDir, `${id}.md`), run, text);
    if (slot === "ours" || slot === "known") continue;
    if (slot !== "free") throw cannotSave(writeDir, id);
    out.set(id, { id, text, outcome: "completed" });
  }
  return [...out.values()];
}

export const promotedManifest = (project: ResolvedProject, stamp: string): string => path.join(project.paths.root, "tidy-promoted", `${stamp}.json`);

type ManifestFile = { rel: string; sha?: string };
type Manifest = { pending: boolean; files: ManifestFile[] };

function readManifest(file: string): Manifest | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { pending?: unknown; files?: unknown };
    if (!Array.isArray(raw.files)) return undefined;
    const files = raw.files.filter((f): f is ManifestFile => !!f && typeof f === "object" && typeof (f as ManifestFile).rel === "string");
    return { pending: raw.pending === true, files };
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function removePublishTemps(dir: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (/^\..+\.tmp$/.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/** Drop a killed batch: matching files, empty files, and leftover temp files. Leave a file whose bytes changed. */
function recoverManifest(project: ResolvedProject, manifestFile: string, manifest: Manifest): { removed: string[]; kept: { rel: string; reason: string }[] } {
  const removed: string[] = [];
  const kept: { rel: string; reason: string }[] = [];
  const dir = recordsKindDir(project, "decisions");
  assertRealChain(project.paths.root, dir);
  for (const f of manifest.files) {
    if (!f.rel || f.rel.includes("..") || path.isAbsolute(f.rel)) continue;
    const abs = path.join(recordsDir(project), f.rel);
    const text = readText(abs);
    if (text === undefined) continue;
    if ((f.sha !== undefined && sha(text) === f.sha) || text.length === 0) {
      fs.rmSync(abs, { force: true });
      removed.push(f.rel);
    } else {
      kept.push({ rel: f.rel, reason: "it was changed after the tidy; it was not removed" });
    }
  }
  removePublishTemps(dir);
  fs.rmSync(manifestFile, { force: true });
  return { removed, kept };
}

function recoverPendingManifests(project: ResolvedProject): void {
  const dir = path.join(project.paths.root, "tidy-promoted");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const manifest = readManifest(file);
    if (manifest?.pending) recoverManifest(project, file, manifest);
  }
}

/**
 * Write `listPromotable` into `records/decisions/` (never over an existing file).
 * The manifest is pending before the first link and records sha values after the batch.
 * A killed batch stays recoverable; a thrown error removes what this call created.
 */
export function promoteDecisions(project: ResolvedProject, stamp: string): string[] {
  recoverPendingManifests(project);
  const todo = listPromotable(project);
  const dir = recordsKindDir(project, "decisions");
  assertRealChain(project.paths.root, dir);
  const planned: { id: string; rel: string; sha: string; text: string; runId: string }[] = [];
  for (const e of todo) {
    const runId = runOf(e.text) ?? "";
    const slot = inspectFile(path.join(dir, `${e.id}.md`), runId, e.text);
    if (slot === "ours" || slot === "known") continue;
    if (slot !== "free") throw cannotSave(dir, e.id);
    planned.push({ id: e.id, rel: `decisions/${e.id}.md`, sha: sha(e.text), text: e.text, runId });
  }
  if (!planned.length) return [];
  const manifest = promotedManifest(project, stamp);
  const listed = planned.map((p) => ({ rel: p.rel, sha: p.sha }));
  writeJsonAtomic(manifest, { pending: true, files: listed });
  const created: string[] = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const e of planned) {
      const published = publishNew(dir, e.id, e.text, e.runId);
      if (published !== "wrote") continue;
      created.push(path.join(dir, `${e.id}.md`));
    }
    writeJsonAtomic(manifest, { files: listed });
  } catch (err) {
    for (const file of created) fs.rmSync(file, { force: true });
    fs.rmSync(manifest, { force: true });
    removePublishTemps(dir);
    throw err;
  }
  return planned.map((p) => p.id);
}

/** Remove what the tidy `stamp` promoted, except files someone has changed since. A pending manifest is a killed batch. */
export function undoPromoted(project: ResolvedProject, stamp: string): { removed: string[]; kept: { rel: string; reason: string }[] } {
  const removed: string[] = [];
  const kept: { rel: string; reason: string }[] = [];
  const manifestFile = promotedManifest(project, stamp);
  const manifest = readManifest(manifestFile);
  if (!manifest) return { removed, kept };
  if (manifest.pending) return recoverManifest(project, manifestFile, manifest);
  for (const f of manifest.files) {
    const file = path.join(recordsDir(project), f.rel);
    const text = readText(file);
    if (text === undefined) {
      kept.push({ rel: f.rel, reason: "it is gone already (archived or deleted)" });
      continue;
    }
    if (f.sha === undefined || sha(text) !== f.sha) {
      kept.push({ rel: f.rel, reason: "it was changed after the tidy; it was not removed" });
      continue;
    }
    fs.rmSync(file);
    removed.push(f.rel);
  }
  fs.rmSync(manifestFile, { force: true });
  return { removed, kept };
}
