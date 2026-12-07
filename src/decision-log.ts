import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { decisionLogDir, recordsDir, recordsKindDir } from "./policy.js";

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

/** Where the first entry for a run goes. Later decisions of the same report use `<id>-2`, `<id>-3`, … */
export function decisionLogId(runId: string): string {
  return `run-${runId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 28)}`;
}

type DecisionEntry = { id: string; text: string; outcome?: string };
type Label = "context" | "decision" | "alternatives" | "consequences";
const LABELS: readonly Label[] = ["context", "decision", "alternatives", "consequences"];
const LABEL_HEADING: Record<Label, string> = { context: "Context", decision: "Decision", alternatives: "Alternatives", consequences: "Consequences" };

/** `###` blocks, or undefined when the section is free text (no heading). */
function splitBlocks(decisions: string): { title: string; body: string }[] | undefined {
  const re = /^###[ \t]+(\S.*?)\s*$/gm;
  const heads: { title: string; bodyStart: number; headingStart: number }[] = [];
  let m = re.exec(decisions);
  while (m) {
    const title = oneLine(m[1] ?? "").slice(0, 200);
    if (title) heads.push({ title, bodyStart: m.index + m[0].length, headingStart: m.index });
    m = re.exec(decisions);
  }
  if (!heads.length) return undefined;
  return heads.map((h, i) => ({ title: h.title, body: decisions.slice(h.bodyStart, heads[i + 1]?.headingStart ?? decisions.length).trim() }));
}

/** Labelled lines inside one block. Match is case-insensitive; order does not matter; a missing label is absent. */
function parseLabels(body: string): Partial<Record<Label, string>> {
  const buckets: Record<Label, string[]> = { context: [], decision: [], alternatives: [], consequences: [] };
  let current: Label | undefined;
  for (const line of body.split(/\r?\n/)) {
    const found = /^\*\*(Context|Decision|Alternatives|Consequences):\*\*[ \t]?(.*)$/i.exec(line);
    if (found?.[1]) {
      current = found[1].toLowerCase() as Label;
      buckets[current].push(found[2] ?? "");
      continue;
    }
    if (current) buckets[current].push(line);
  }
  const out: Partial<Record<Label, string>> = {};
  for (const k of LABELS) {
    const text = buckets[k].join("\n").trim();
    if (text) out[k] = text;
  }
  return out;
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

/** The decision-log entries of one run, or why there are none. Reads the report and state; writes nothing. The same report yields the same ids. */
function buildEntries(project: ResolvedProject, runId: string): { entries: DecisionEntry[] } | { reason: string } {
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
  const base = decisionLogId(runId);
  const withOutcome = (id: string, text: string): DecisionEntry => ({ id, text, ...(outcome ? { outcome } : {}) });
  const blocks = splitBlocks(decisions);
  if (!blocks) {
    const title = oneLine(heading || summary || runId).slice(0, 200);
    const sections: [string, string][] = [
      ["## Context", summary.trim() || title],
      ["## Decision", decisions],
    ];
    if (follow) sections.push(["## Follow-ups", follow]);
    return { entries: [withOutcome(base, renderEntry({ title, date, runId, outcome, sections }))] };
  }
  const entries = blocks.map((block, index) => {
    const labels = parseLabels(block.body);
    const sections: [string, string][] = [["## Context", labels.context ?? (summary.trim() || block.title)]];
    for (const k of LABELS) if (k !== "context" && labels[k]) sections.push([`## ${LABEL_HEADING[k]}`, labels[k]]);
    if (index === 0 && follow) sections.push(["## Follow-ups", follow]);
    return withOutcome(index === 0 ? base : `${base}-${index + 1}`, renderEntry({ title: block.title, date, runId, outcome, sections }));
  });
  return { entries };
}

/**
 * Keep what a run decided before `clear` deletes the run folder: one file per `###` decision (free text stays one file).
 * Never overwrites an existing file. Returns `none` when the run reported no decision.
 * Throws when an entry cannot be written, so the caller can stop before deleting anything.
 */
export function saveRunDecisions(project: ResolvedProject, runId: string): DecisionLogResult {
  const built = buildEntries(project, runId);
  if ("reason" in built) return { status: "none", reason: built.reason };
  const dir = decisionLogDir(project);
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const existing: string[] = [];
  for (const e of built.entries) {
    const file = path.join(dir, `${e.id}.md`);
    try {
      fs.writeFileSync(file, e.text, { flag: "wx" });
      written.push(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        existing.push(file);
        continue;
      }
      throw err;
    }
  }
  const first = built.entries[0]!;
  const ids = built.entries.map((e) => e.id);
  const firstFile = path.join(dir, `${first.id}.md`);
  if (!written.length) return { status: "exists", id: first.id, file: firstFile, ids, files: existing };
  return { status: "saved", id: first.id, file: firstFile, ids, files: written };
}

const ID_FILE_RE = /^[a-z0-9-]+\.md$/;
const sha = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

/** Ids the records already hold for decisions, live or archived by a tidy: a decision a tidy merged away must not come back. */
function knownDecisionIds(project: ResolvedProject): Set<string> {
  const known = new Set<string>();
  const add = (dir: string) => {
    try {
      for (const n of fs.readdirSync(dir)) if (ID_FILE_RE.test(n)) known.add(n.slice(0, -3));
    } catch {
      // A missing folder holds nothing.
    }
  };
  add(recordsKindDir(project, "decisions"));
  const archive = path.join(recordsDir(project), ".archive");
  try {
    for (const stamp of fs.readdirSync(archive)) add(path.join(archive, stamp, "decisions"));
  } catch {
    // No archive yet.
  }
  return known;
}

/**
 * The decisions a tidy should turn into records before it tidies: each decision of every completed run, plus what `clear`
 * kept in the decision log (those files are copied as they stand), minus ids the records already hold. Only completed runs
 * count; a partial or failed run's choices are often provisional. Writes nothing.
 */
export function listPromotable(project: ResolvedProject): DecisionEntry[] {
  const known = knownDecisionIds(project);
  const out = new Map<string, DecisionEntry>();
  let runs: string[] = [];
  try {
    runs = fs.readdirSync(project.paths.runs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    // No runs yet.
  }
  for (const runId of runs) {
    const built = buildEntries(project, runId);
    if ("reason" in built) continue;
    for (const entry of built.entries) {
      if (entry.outcome !== "completed" || known.has(entry.id)) continue;
      out.set(entry.id, entry);
    }
  }
  let kept: string[] = [];
  try {
    kept = fs.readdirSync(decisionLogDir(project)).filter((n) => ID_FILE_RE.test(n)).sort();
  } catch {
    // No decision log.
  }
  for (const n of kept) {
    const id = n.slice(0, -3);
    if (known.has(id)) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(decisionLogDir(project), n), "utf8");
    } catch {
      continue;
    }
    if (!/^outcome:\s*completed\s*$/m.test(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "")) continue;
    out.set(id, { id, text, outcome: "completed" });
  }
  return [...out.values()];
}

export const promotedManifest = (project: ResolvedProject, stamp: string): string => path.join(project.paths.root, "tidy-promoted", `${stamp}.json`);

/** Write `listPromotable` into `records/decisions/` (never over an existing file) and note them under `stamp` so `tidy --undo` can take them back. */
export function promoteDecisions(project: ResolvedProject, stamp: string): string[] {
  const todo = listPromotable(project);
  const dir = recordsKindDir(project, "decisions");
  const done: { rel: string; sha: string }[] = [];
  for (const e of todo) {
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, `${e.id}.md`), e.text, { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    done.push({ rel: `decisions/${e.id}.md`, sha: sha(e.text) });
  }
  if (done.length) {
    fs.mkdirSync(path.dirname(promotedManifest(project, stamp)), { recursive: true });
    fs.writeFileSync(promotedManifest(project, stamp), JSON.stringify({ files: done }, null, 2));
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
