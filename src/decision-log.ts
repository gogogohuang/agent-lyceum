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

/** Body of the `## <name>` section of a done report, up to the next `## ` heading. */
function section(text: string, name: string): string {
  const m = new RegExp(`^##[ \\t]+${name}[ \\t]*\\r?\\n([\\s\\S]*?)(?=^##[ \\t]|(?![\\s\\S]))`, "m").exec(text);
  return (m?.[1] ?? "").trim();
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

/** Six hex characters of the full run id, stable across saves. Used only when the plain id belongs to another run. */
function runHash(runId: string): string {
  return crypto.createHash("sha256").update(runId).digest("hex").slice(0, 6);
}

function preferredId(base: string, index: number): string {
  return index === 0 ? base : `${base}-${index + 1}`;
}

function hashedId(base: string, hash: string, index: number): string {
  const stem = `${base}-${hash}`;
  return index === 0 ? stem : `${stem}-${index + 1}`;
}

type DecisionEntry = { id: string; text: string; outcome?: string };
type BuiltEntry = { text: string; outcome?: string };
type Label = "context" | "decision" | "alternatives" | "consequences";
type Slot = "free" | "ours" | "other" | "bad";
const LABELS: readonly Label[] = ["context", "decision", "alternatives", "consequences"];
const LABEL_HEADING: Record<Label, string> = { context: "Context", decision: "Decision", alternatives: "Alternatives", consequences: "Consequences" };

/**
 * `###` headings outside fenced code. `undefined` when the section is free text (no real heading),
 * so a fenced `### Example` stays inside the one legacy file.
 */
function splitBlocks(decisions: string): { title: string; body: string }[] | undefined {
  const heads: { title: string; bodyStart: number; headingStart: number }[] = [];
  let fence: { ch: string; len: number } | undefined;
  let i = 0;
  while (i <= decisions.length) {
    const next = decisions.indexOf("\n", i);
    const end = next === -1 ? decisions.length : next;
    let line = decisions.slice(i, end);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const fenceLine = /^(?: {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const mark = fenceLine?.[1];
      if (mark && mark[0] === fence.ch && mark.length >= fence.len && /^[ \t]*$/.test(fenceLine?.[2] ?? "")) fence = undefined;
    } else if (fenceLine?.[1]) {
      fence = { ch: fenceLine[1][0]!, len: fenceLine[1].length };
    } else {
      const heading = /^###[ \t]+(\S.*?)\s*$/.exec(line);
      const title = heading?.[1] ? oneLine(heading[1]) : "";
      if (title) heads.push({ title, headingStart: i, bodyStart: next === -1 ? end : end + 1 });
    }
    if (next === -1) break;
    i = next + 1;
  }
  if (!heads.length) return undefined;
  return heads.map((h, index) => ({ title: h.title, body: decisions.slice(h.bodyStart, heads[index + 1]?.headingStart ?? decisions.length).trim() }));
}

/** Labelled lines inside one block, plus any prose before the first label. Match is case-insensitive; order does not matter. */
function parseLabels(body: string): { labels: Partial<Record<Label, string>>; leading: string } {
  const buckets: Record<Label, string[]> = { context: [], decision: [], alternatives: [], consequences: [] };
  const leading: string[] = [];
  let current: Label | undefined;
  for (const line of body.split(/\r?\n/)) {
    const found = /^\*\*(Context|Decision|Alternatives|Consequences):\*\*[ \t]?(.*)$/i.exec(line);
    if (found?.[1]) {
      current = found[1].toLowerCase() as Label;
      buckets[current].push(found[2] ?? "");
      continue;
    }
    if (current) buckets[current].push(line);
    else leading.push(line);
  }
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

/** A regular file counts as this run's saved entry only when its frontmatter `run` matches and it has Context or Decision. */
function inspectFile(file: string, runId: string): Slot {
  let listed: fs.Stats;
  try {
    listed = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "free";
    return "bad";
  }
  if (!listed.isFile()) return "bad";
  const buf = readRegularFileNoFollow(file);
  if (!buf) return "bad";
  const text = buf.toString("utf8");
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m?.[1]) return "bad";
  let fm: unknown;
  try {
    fm = parseYaml(m[1]);
  } catch {
    return "bad";
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) return "bad";
  const run = (fm as { run?: unknown }).run;
  if (typeof run !== "string") return "bad";
  if (run !== runId) return "other";
  if (!/^##[ \t]+(?:Context|Decision)[ \t]*$/m.test(text)) return "bad";
  return "ours";
}

function runOf(text: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m?.[1]) return undefined;
  try {
    const fm = parseYaml(m[1]);
    const run = fm && typeof fm === "object" && !Array.isArray(fm) ? (fm as { run?: unknown }).run : undefined;
    return typeof run === "string" ? run : undefined;
  } catch {
    return undefined;
  }
}

function cannotSave(dir: string, id: string): Error {
  return new Error(`decision entry cannot be saved at ${path.join(dir, `${id}.md`)}: the path is not a complete decision for this run`);
}

/**
 * Plain ids when they are free or already this run's complete entry. An id owned by another run
 * becomes `<base>-<hash>` (first entry) or `<base>-<hash>-N` (later entries). A directory or a
 * half-written file is an error: it is not skipped, so `clear` does not delete the run.
 */
function pickIds(runId: string, count: number, dir: string, inspect: (id: string) => Slot): string[] {
  const base = decisionLogId(runId);
  const hash = runHash(runId);
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const preferred = preferredId(base, index);
    const pref = inspect(preferred);
    if (pref === "free" || pref === "ours") {
      ids.push(preferred);
      continue;
    }
    if (pref === "bad") throw cannotSave(dir, preferred);
    const alt = hashedId(base, hash, index);
    const altSlot = inspect(alt);
    if (altSlot === "free" || altSlot === "ours") {
      ids.push(alt);
      continue;
    }
    throw cannotSave(dir, alt);
  }
  return ids;
}

/** Write `text` to `dir/id.md` by linking a finished temp file. Never replaces an existing path. Removes the temp afterwards. */
function publishNew(dir: string, id: string, text: string, runId: string): "wrote" | "ours" {
  const file = path.join(dir, `${id}.md`);
  const tmp = path.join(dir, `.${id}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try {
    decisionLogFault?.();
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" && inspectFile(file, runId) === "ours") return "ours";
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
  const withOutcome = (text: string): BuiltEntry => ({ text, ...(outcome ? { outcome } : {}) });
  const blocks = splitBlocks(decisions);
  if (!blocks) {
    const title = oneLine(heading || summary || runId).slice(0, 200);
    const sections: [string, string][] = [
      ["## Context", summary.trim() || title],
      ["## Decision", decisions],
    ];
    if (follow) sections.push(["## Follow-ups", follow]);
    return { entries: [withOutcome(renderEntry({ title, date, runId, outcome, sections }))] };
  }
  const entries = blocks.map((block, index) => {
    const { labels, leading } = parseLabels(block.body);
    const sections: [string, string][] = [[`## ${LABEL_HEADING.context}`, labels.context ?? (summary.trim() || block.title)]];
    const decision = [leading, labels.decision].filter((part) => part && part.length > 0).join("\n\n");
    if (decision) sections.push([`## ${LABEL_HEADING.decision}`, decision]);
    if (labels.alternatives) sections.push([`## ${LABEL_HEADING.alternatives}`, labels.alternatives]);
    if (labels.consequences) sections.push([`## ${LABEL_HEADING.consequences}`, labels.consequences]);
    if (index === 0 && follow) sections.push(["## Follow-ups", follow]);
    return withOutcome(renderEntry({ title: block.title, date, runId, outcome, sections }));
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
  fs.mkdirSync(dir, { recursive: true });
  const ids = pickIds(runId, built.entries.length, dir, (id) => inspectFile(path.join(dir, `${id}.md`), runId));
  const written: string[] = [];
  const existing: string[] = [];
  for (let i = 0; i < built.entries.length; i++) {
    const id = ids[i]!;
    const file = path.join(dir, `${id}.md`);
    const slot = inspectFile(file, runId);
    if (slot === "ours") {
      existing.push(file);
      continue;
    }
    if (slot !== "free") throw cannotSave(dir, id);
    const published = publishNew(dir, id, built.entries[i]!.text, runId);
    if (published === "wrote") written.push(file);
    else existing.push(file);
  }
  const first = ids[0]!;
  const firstFile = path.join(dir, `${first}.md`);
  if (!written.length) return { status: "exists", id: first, file: firstFile, ids, files: existing };
  return { status: "saved", id: first, file: firstFile, ids, files: written };
}

const ID_FILE_RE = /^[a-z0-9-]+\.md$/;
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
function heldByRun(project: ResolvedProject, id: string, runId: string): boolean {
  if (inspectFile(path.join(recordsKindDir(project, "decisions"), `${id}.md`), runId) === "ours") return true;
  for (const dir of archiveDecisionDirs(project)) {
    if (inspectFile(path.join(dir, `${id}.md`), runId) === "ours") return true;
  }
  return false;
}

/**
 * The decisions a tidy should turn into records before it tidies: each decision of every completed run, plus what `clear`
 * kept in the decision log (those files are copied as they stand), minus entries this run already holds. Only completed runs
 * count; a partial or failed run's choices are often provisional. Writes nothing.
 */
export function listPromotable(project: ResolvedProject): DecisionEntry[] {
  const writeDir = recordsKindDir(project, "decisions");
  const archives = archiveDecisionDirs(project);
  const logDir = decisionLogDir(project);
  const reserved = new Map<string, string>();
  const occupy = (id: string, runId: string): Slot => {
    const owner = reserved.get(id);
    if (owner !== undefined) return owner === runId ? "ours" : "other";
    const at = inspectFile(path.join(writeDir, `${id}.md`), runId);
    if (at !== "free") return at;
    for (const dir of [...archives, logDir]) {
      const slot = inspectFile(path.join(dir, `${id}.md`), runId);
      if (slot === "ours" || slot === "other") return slot;
    }
    return "free";
  };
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
    const ids = pickIds(runId, built.entries.length, writeDir, (id) => occupy(id, runId));
    for (const id of ids) reserved.set(id, runId);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const entry = built.entries[i]!;
      if (entry.outcome !== "completed" || heldByRun(project, id, runId)) continue;
      out.set(id, { id, text: entry.text, ...(entry.outcome ? { outcome: entry.outcome } : {}) });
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
    const buf = readRegularFileNoFollow(path.join(logDir, n));
    if (!buf) continue;
    const text = buf.toString("utf8");
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    if (!/^outcome:\s*completed\s*$/m.test(fm)) continue;
    const run = runOf(text);
    if (!run || heldByRun(project, id, run)) continue;
    const slot = inspectFile(path.join(writeDir, `${id}.md`), run);
    if (slot === "ours") continue;
    if (slot !== "free") throw cannotSave(writeDir, id);
    const owner = reserved.get(id);
    if (owner !== undefined && owner !== run) throw cannotSave(writeDir, id);
    out.set(id, { id, text, outcome: "completed" });
  }
  return [...out.values()];
}

export const promotedManifest = (project: ResolvedProject, stamp: string): string => path.join(project.paths.root, "tidy-promoted", `${stamp}.json`);

/**
 * Write `listPromotable` into `records/decisions/` (never over an existing file) and note them under `stamp` so `tidy --undo` can take them back.
 * If a later file cannot be published, the files this call created are removed and the error is rethrown, so a failed batch leaves no manifest.
 */
export function promoteDecisions(project: ResolvedProject, stamp: string): string[] {
  const todo = listPromotable(project);
  const dir = recordsKindDir(project, "decisions");
  const done: { rel: string; sha: string }[] = [];
  const created: string[] = [];
  let manifest: string | undefined;
  try {
    for (const e of todo) {
      fs.mkdirSync(dir, { recursive: true });
      const runId = runOf(e.text) ?? "";
      const file = path.join(dir, `${e.id}.md`);
      const slot = inspectFile(file, runId);
      if (slot === "ours") continue;
      if (slot !== "free") throw cannotSave(dir, e.id);
      const published = publishNew(dir, e.id, e.text, runId);
      if (published !== "wrote") continue;
      created.push(file);
      done.push({ rel: `decisions/${e.id}.md`, sha: sha(e.text) });
    }
    if (done.length) {
      manifest = promotedManifest(project, stamp);
      fs.mkdirSync(path.dirname(manifest), { recursive: true });
      fs.writeFileSync(manifest, JSON.stringify({ files: done }, null, 2));
    }
  } catch (err) {
    for (const file of created) fs.rmSync(file, { force: true });
    if (manifest) fs.rmSync(manifest, { force: true });
    throw err;
  }
  return done.map((d) => d.rel.slice("decisions/".length, -3));
}

/** Remove what the tidy `stamp` promoted, except files someone has changed since. */
export function undoPromoted(project: ResolvedProject, stamp: string): { removed: string[]; kept: { rel: string; reason: string }[] } {
  const removed: string[] = [];
  const kept: { rel: string; reason: string }[] = [];
  let files: { rel: string; sha: string }[];
  try {
    files = (JSON.parse(fs.readFileSync(promotedManifest(project, stamp), "utf8")) as { files: { rel: string; sha: string }[] }).files;
  } catch {
    return { removed, kept };
  }
  for (const f of files) {
    const file = path.join(recordsDir(project), f.rel);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      kept.push({ rel: f.rel, reason: "it is gone already (archived or deleted)" });
      continue;
    }
    if (sha(text) !== f.sha) {
      kept.push({ rel: f.rel, reason: "it was changed after the tidy; it was not removed" });
      continue;
    }
    fs.rmSync(file);
    removed.push(f.rel);
  }
  fs.rmSync(promotedManifest(project, stamp), { force: true });
  return { removed, kept };
}
