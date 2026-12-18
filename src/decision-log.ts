import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ResolvedProject } from "./config.js";
import { readRegularFileNoFollow } from "./fs-util.js";
import { decisionLogDir, recordsDir, recordsKindDir } from "./policy.js";
import { outcomeRejection } from "./delivery-gate.js";
import { collectFacts, gateWithFacts } from "./review-facts.js";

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
  /** An existing decision-log path this call left alone. The report backup still holds the run. */
  warnings?: { file: string; reason: string }[];
  /** Verbatim `result.md` for a run that had decisions. */
  backup?: string;
  /** sha256 of the report bytes read before this call wrote anything. */
  sourceSha?: string;
  /** Why a partial Solo run's decisions will not qualify for tidy after clear. */
  promotionWarning?: string;
  /** The prior clear already saved passing evidence before the live report was removed. */
  retainedReview?: boolean;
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

/** Proposal review requires a body under each real Markdown heading. */
export function hasDecisionContent(body: string): boolean {
  return ["Context", "Decision", "Alternatives", "Consequences"].every((name) => section(body, name).length > 0);
}

/** "None", "無" and the like are not a decision. */
function isEmpty(body: string): boolean {
  return body === "" || /^(none|n\/a|無|没有|沒有)[.。]?$/i.test(body.replace(/^[-*]\s*/, "").trim());
}

// Only a standalone, single-line disclaimer. Later lines can contain real legacy decisions.
function hasNoDecisions(body: string): boolean {
  return isEmpty(body) || /^(?:[-*][ \t]*)?none(?:\.[ \t]+.+|[ \t]+[-–—][ \t]+.+|[ \t]+\(.+\))$/i.test(body);
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Where the first entry for a run goes when that name is free. Later decisions of the same report use `<id>-2`, `<id>-3`, … */
export function decisionLogId(runId: string): string {
  return `run-${runId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 28)}`;
}

/** Plain id of entry `index` (0-based). The first is `run-<id>`; later ones are `run-<id>-2`, `run-<id>-3`, … */
function entryId(runId: string, index: number): string {
  const base = decisionLogId(runId);
  return index === 0 ? base : `${base}-${index + 1}`;
}

type DecisionEntry = { id: string; text: string; outcome?: string };
type RenderedEntry = { n: number; total: number; text: string };
type Built = { entries: RenderedEntry[]; legacy: boolean; outcome?: string; solo: boolean; /** Solo pipeline: completed, but the independent review did not pass, so it is not promoted as a completed run. */ unreviewed?: boolean };
type Label = "context" | "decision" | "alternatives" | "consequences";
export type PromotionSkip = { file: string; reason: string };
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

const END_RE = /^<!-- adr-end run=(.+) n=(\d+)\/(\d+) -->$/;

function endLine(runId: string, n: number, total: number): string {
  return `<!-- adr-end run=${runId} n=${n}/${total} -->`;
}

/** The last non-empty line when it is an end marker. Anything else is not a marker. */
function markerOf(text: string): { run: string; n: number; total: number } | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    const m = END_RE.exec(line);
    if (!m?.[1] || !m[2] || !m[3]) return undefined;
    return { run: m[1], n: Number(m[2]), total: Number(m[3]) };
  }
  return undefined;
}

/** A body line that looks like a footer cannot be one: the real footer is appended after the body. */
function shieldFooter(text: string): string {
  return text.split("\n").map((line) => (/^\s*<!--\s*adr-end\b/.test(line) ? `\\${line}` : line)).join("\n");
}

function renderEntry(o: { title: string; date: string; runId: string; outcome?: string; sections: [string, string][]; n: number; total: number }): RenderedEntry {
  const body = [
    "---",
    "status: active",
    `date: ${o.date}`,
    `title: ${JSON.stringify(o.title)}`,
    `run: ${JSON.stringify(o.runId)}`,
    ...(o.outcome ? [`outcome: ${o.outcome}`] : []),
    "---",
    ...o.sections.flatMap(([heading, text]) => [heading, shieldFooter(text), ""]),
  ].join("\n").replace(/\n+$/, "");
  return { n: o.n, total: o.total, text: `${body}\n${endLine(o.runId, o.n, o.total)}\n` };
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

function runOf(text: string): string | undefined {
  const run = frontmatter(text)?.run;
  return typeof run === "string" ? run : undefined;
}

const NOT_COMPLETE = "the path is not a complete decision for this run";

/** An `adr-end` line that is not the last non-empty line. A shielded body line (`\\<!--`) does not count. */
function misplacedFooter(text: string): boolean {
  const lines = text.split(/\r?\n/);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim() !== "") {
      last = i;
      break;
    }
  }
  return lines.some((line, i) => i !== last && /^\s*<!--\s*adr-end\b/.test(line));
}

/**
 * Complete means the last non-empty line is this entry's footer AND frontmatter `run:` is this run.
 * A footer with no `run:`, or a footer that is not last, is not complete.
 */
function completeFor(text: string, runId: string, n: number, total: number): boolean {
  if (misplacedFooter(text)) return false;
  const marker = markerOf(text);
  if (!marker || marker.run !== runId || marker.n !== n || marker.total !== total) return false;
  return runOf(text) === runId;
}

type Occupancy = "missing" | "saved" | "bad";

function occupancy(file: string, runId: string, n: number, total: number): Occupancy {
  let listed: fs.Stats;
  try {
    listed = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "bad";
  }
  if (!listed.isFile()) return "bad";
  const text = readText(file);
  if (text === undefined) return "bad";
  return completeFor(text, runId, n, total) ? "saved" : "bad";
}

/** lstat the config home itself and every component down to `dir`. A missing tail is fine. A symlink throws. */
export function assertRealChain(home: string, dir: string, label = "decision entry"): void {
  const rel = path.relative(home, dir);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`${label} cannot be saved at ${dir}: the path is outside the config home`);
  }
  const parts = rel.split(path.sep).filter((p) => p.length > 0);
  let cur = home;
  for (let i = 0; i <= parts.length; i++) {
    if (i > 0) cur = path.join(cur, parts[i - 1]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (i === 0) throw new Error(`${label} cannot be saved at ${dir}: ${cur} is not a directory`);
        return;
      }
      throw new Error(`${label} cannot be saved at ${dir}: ${(err as Error).message}`);
    }
    if (st.isSymbolicLink()) throw new Error(`${label} cannot be saved at ${dir}: ${cur} is a symlink`);
    if (!st.isDirectory()) throw new Error(`${label} cannot be saved at ${dir}: ${cur} is not a directory`);
  }
}

function assertWritableChain(project: ResolvedProject): void {
  const root = project.paths.root;
  for (const dir of [root, path.join(root, "tidy-promoted"), decisionLogDir(project), path.join(decisionLogDir(project), "reports"), recordsKindDir(project, "decisions"), path.join(recordsDir(project), ".archive")]) {
    assertRealChain(project.home, dir);
  }
}

/** The directory check `clear` and `tidy --undo` run before they take the project lock. */
export function assertDecisionWriteChain(project: ResolvedProject): void {
  assertWritableChain(project);
}

const ID_FILE_RE = /^[a-z0-9-]+\.md$/;

function idPaths(project: ResolvedProject, id: string): string[] {
  return [path.join(decisionLogDir(project), `${id}.md`), path.join(recordsKindDir(project, "decisions"), `${id}.md`), ...archiveDecisionDirs(project).map((dir) => path.join(dir, `${id}.md`))];
}

function existsPath(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** `records/decisions/` or an archive already has something at this id. The bytes do not matter. */
function recordHolds(project: ResolvedProject, id: string): boolean {
  return idPaths(project, id).slice(1).some((file) => existsPath(file));
}

type Placed = RenderedEntry & { id: string; file: string; kind: "free" | "saved" | "blocked" };
type PathWarning = { file: string; reason: string };

/** Only the decision-log path matters. A file already under `records/decisions/` does not skip this write. */
function placeEntries(project: ResolvedProject, runId: string, entries: readonly RenderedEntry[]): { placed: Placed[]; warnings: PathWarning[] } {
  const placed: Placed[] = [];
  const warnings: PathWarning[] = [];
  for (const { n, total, text } of entries) {
    const id = entryId(runId, n - 1);
    const file = path.join(decisionLogDir(project), `${id}.md`);
    const slot = occupancy(file, runId, n, total);
    if (slot === "bad") warnings.push({ file, reason: NOT_COMPLETE });
    placed.push({ id, file, text, n, total, kind: slot === "saved" ? "saved" : slot === "missing" ? "free" : "blocked" });
  }
  return { placed, warnings };
}

/** Link a finished temp file into place. Never replaces an existing path. The temp is removed afterwards, including when the write fails. */
function publishNew(dir: string, id: string, text: string, runId: string, n: number, total: number, tmp?: string): "wrote" | "ours" | "blocked" {
  const file = path.join(dir, `${id}.md`);
  const temp = tmp ?? path.join(dir, `.${id}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temp, text, { flag: "wx" });
    decisionLogFault?.();
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return occupancy(file, runId, n, total) === "saved" ? "ours" : "blocked";
      throw new Error(`decision entry cannot be saved at ${file}: ${(err as Error).message}`);
    }
    return "wrote";
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Follow-ups can reorder or omit blocks. Reuse the original slot of each decision,
 * including archived ones. Report metadata and the first block's Follow-ups are not identity. */
function decisionSlots(project: ResolvedProject, runId: string, entries: { title: string; sections: [string, string][] }[]): number[] {
  const base = decisionLogId(runId);
  const slots = new Map<string, number[]>();
  const used = new Set<number>();
  const key = (title: string, decision: string) => JSON.stringify([title, decision]);
  assertRealChain(project.home, path.join(recordsDir(project), ".archive"));
  for (const dir of [recordsKindDir(project, "decisions"), ...archiveDecisionDirs(project)]) {
    assertRealChain(project.home, dir);
    if (!existsPath(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.startsWith(base) || !ID_FILE_RE.test(name)) continue;
      const text = readText(path.join(dir, name));
      if (!text) continue;
      const marker = markerOf(text);
      if (!marker || marker.run !== runId || !Number.isSafeInteger(marker.n) || marker.n < 1 ||
          marker.n > marker.total || name !== `${entryId(runId, marker.n - 1)}.md` || used.has(marker.n)) continue;
      const fm = frontmatter(text);
      if (fm?.run !== runId || typeof fm.title !== "string" || misplacedFooter(text)) continue;
      used.add(marker.n);
      const body = text.trimEnd().split(/\r?\n/).slice(0, -1).join("\n");
      const identity = key(fm.title, section(body, "Decision"));
      const matches = slots.get(identity) ?? [];
      matches.push(marker.n);
      slots.set(identity, matches);
    }
  }
  let next = 1;
  return entries.map(({ title, sections }) => {
    const decision = sections.find(([heading]) => heading === "## Decision")?.[1] ?? "";
    const prior = slots.get(key(title, shieldFooter(decision).trim()))?.shift();
    if (prior !== undefined) return prior;
    while (used.has(next)) next++;
    return next++;
  });
}

function buildBodies(project: ResolvedProject, runId: string, result: string): Built | { reason: string } {
  const runDir = path.join(project.paths.runs, runId);
  const decisions = section(result, "Decisions");
  if (hasNoDecisions(decisions)) return { reason: "the report lists no decisions" };
  let summary = "";
  let started = "";
  let stateOutcome: string | undefined;
  let solo = false;
  let unreviewed = false;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8")) as { task_summary?: string; started_at?: string; outcome?: string; solo_agent?: string; review?: string };
    summary = state.task_summary ?? "";
    started = state.started_at ?? "";
    stateOutcome = state.outcome;
    solo = Boolean(state.solo_agent);
    unreviewed = state.review !== undefined && state.review !== "pass";
  } catch {
    // The report is enough to keep.
  }
  const heading = /^#\s+(.+)$/m.exec(result)?.[1]?.trim();
  const date = /^\d{4}-\d{2}-\d{2}/.exec(started)?.[0] ?? new Date().toISOString().slice(0, 10);
  const outcome = stateOutcome ?? /^\*\*Outcome:\*\*\s*(\S+)/m.exec(result)?.[1];
  const follow = isEmpty(section(result, "Not done")) ? undefined : section(result, "Not done");
  const blocks = splitBlocks(decisions);
  if (!blocks) {
    const title = oneLine(heading || summary || runId).slice(0, 200);
    const sections: [string, string][] = [
      ["## Context", summary.trim() || title],
      ["## Decision", decisions],
    ];
    if (follow) sections.push(["## Follow-ups", follow]);
    return { legacy: true, outcome, solo, ...(unreviewed ? { unreviewed } : {}), entries: [renderEntry({ title, date, runId, outcome, sections, n: 1, total: 1 })] };
  }
  const bodies = blocks.map((block, index) => {
    const { labels, leading } = parseLabels(block.body);
    const sections: [string, string][] = [[`## ${LABEL_HEADING.context}`, labels.context ?? (summary.trim() || block.title)]];
    const decision = [leading, labels.decision].filter((part) => part && part.length > 0).join("\n\n");
    if (decision) sections.push([`## ${LABEL_HEADING.decision}`, decision]);
    if (labels.alternatives) sections.push([`## ${LABEL_HEADING.alternatives}`, labels.alternatives]);
    if (labels.consequences) sections.push([`## ${LABEL_HEADING.consequences}`, labels.consequences]);
    if (index === 0 && follow) sections.push(["## Follow-ups", follow]);
    return { title: block.title, sections };
  });
  const slots = decisionSlots(project, runId, bodies);
  // A shortened report can still refer to a high slot (e.g. C keeps 3 in a B,C report).
  const total = slots.reduce((max, n) => Math.max(max, n), blocks.length);
  const entries = bodies.map((body, i) => renderEntry({ ...body, date, runId, outcome, n: slots[i]!, total }));
  return { legacy: false, outcome, solo, ...(unreviewed ? { unreviewed } : {}), entries };
}

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function reportBackupFile(project: ResolvedProject, runId: string): string {
  if (runId.length === 0 || runId !== path.basename(runId) || runId === "." || runId === "..") {
    throw new Error(`decision report backup cannot be saved for run ${runId}: the id is not a single path segment`);
  }
  return path.join(decisionLogDir(project), "reports", `${runId}.result.md`);
}

function deliveryFile(project: ResolvedProject, runId: string): string {
  return `${reportBackupFile(project, runId)}.delivery.json`;
}

type DeliveryReview = {
  branch?: string;
  review_id: string;
  head: string;
  base: string;
  input_digest: string;
  verify_head: string | null;
};

type DeliveryCheck = { ok: true; review: DeliveryReview } | { ok: false; reason: string; detail: string };

function reviewedDelivery(project: ResolvedProject, runId: string, built: Built, clearedBranch?: string): DeliveryCheck | undefined {
  if (built.outcome !== "partial" || !built.solo) return outcomeRejection(runId, built.outcome);
  try {
    const collected = collectFacts({ home: project.home, project: project.name, implRunId: runId });
    const { facts, state } = collected;
    if (state?.outcome !== "partial" || !state.solo_agent || state.end_reason !== "done") {
      return { ok: false, reason: "run-incomplete", detail: "the run is not a finished partial Solo delivery" };
    }
    const branch = state.result_branch?.branch;
    if (clearedBranch && branch === clearedBranch && facts.run && !facts.run.branchTip && facts.run.headTree) {
      facts.run.branchTip = facts.run.head;
    }
    const gate = gateWithFacts(collected);
    if (!gate.ok) return gate;
    if (facts.run?.verify?.passed === false) return { ok: false, reason: "verify-failed", detail: "the run's last verify failed" };
    const { review_id, head, base, input_digest, verify_head } = gate.entry;
    return { ok: true, review: { branch, review_id, head, base, input_digest, verify_head } };
  } catch (e) {
    return { ok: false, reason: "facts-unavailable", detail: (e as Error).message };
  }
}

function deliveryRejection(check: Extract<DeliveryCheck, { ok: false }>): string {
  return `delivery gate ${check.reason}: ${check.detail}`;
}

type DeliverySnapshot = {
  version: 1;
  run: string;
  sourceSha: string;
  review?: DeliveryReview;
  rejection?: string;
  decisions: Record<string, string>;
};

function readDeliverySnapshot(project: ResolvedProject, runId: string): DeliverySnapshot | undefined {
  try {
    const file = deliveryFile(project, runId);
    assertRealChain(project.home, path.dirname(file));
    const raw = readText(file);
    if (!raw) return undefined;
    const snapshot = JSON.parse(raw) as DeliverySnapshot;
    if (snapshot.version !== 1 || snapshot.run !== runId || !snapshot.decisions) return undefined;
    return snapshot;
  } catch {
    return undefined;
  }
}

/** Copy `source` to the report backup. An identical file is kept. Different bytes throw, and nothing of the run is deleted. */
function writeReportBackup(project: ResolvedProject, runId: string, source: Buffer): string {
  const file = reportBackupFile(project, runId);
  const sourceSha = sha256(source);
  const same = (buf: Buffer | undefined) => buf !== undefined && sha256(buf) === sourceSha;
  let listed: fs.Stats | undefined;
  try {
    listed = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`decision report backup ${file} cannot be read: ${(err as Error).message}`);
  }
  if (listed) {
    if (same(listed.isFile() ? readRegularFileNoFollow(file) : undefined)) return file;
    throw new Error(`decision report backup ${file} already exists and differs; nothing was deleted`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temp, source, { flag: "wx" });
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        if (same(readRegularFileNoFollow(file))) return file;
        throw new Error(`decision report backup ${file} already exists and differs; nothing was deleted`);
      }
      throw new Error(`decision report backup ${file} cannot be saved: ${(err as Error).message}`);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const again = readRegularFileNoFollow(file);
  if (!same(again)) throw new Error(`decision report backup ${file} does not match the report; nothing was deleted`);
  return file;
}

/** Re-read a backup and refuse when it is no longer the report captured at the start. */
export function assertReportBackup(file: string, sourceSha: string): void {
  const buf = readRegularFileNoFollow(file);
  if (!buf || sha256(buf) !== sourceSha) throw new Error(`decision report backup ${file} does not match the report read at the start; nothing was deleted`);
}

/** Re-read the live report and the backup without following links. Name every path whose bytes are no longer `sourceSha`. */
export function assertLiveReportMatches(resultPath: string, backupPath: string, sourceSha: string): void {
  const mismatch = (file: string): boolean => {
    const buf = readRegularFileNoFollow(file);
    return buf === undefined || sha256(buf) !== sourceSha;
  };
  const paths = [resultPath, backupPath].filter(mismatch);
  if (paths.length > 0) throw new Error(`decision report ${paths.join(", ")} does not match the report read at the start; nothing was deleted`);
}

function loadRunDecisions(project: ResolvedProject, runId: string): { source: Buffer; built: Built } | { reason: string } {
  const resultPath = path.join(project.paths.runs, runId, "result.md");
  let source: Buffer;
  try {
    source = fs.readFileSync(resultPath);
  } catch {
    return { reason: "no result.md" };
  }
  const built = buildBodies(project, runId, source.toString("utf8"));
  if ("reason" in built) return built;
  return { source, built };
}

/** Read-only. True when `saveRunDecisions` would keep this run's decisions. */
export function reportHasDecisions(project: ResolvedProject, runId: string): boolean {
  return !("reason" in loadRunDecisions(project, runId));
}

/**
 * Keep what a run decided before `clear` deletes the run folder: a verbatim report copy, then one ADR file per decision.
 * An existing decision-log path that is not a complete file for this run is a warning. The call still returns, because the backup holds the report.
 * Throws when the backup cannot be verified, so the caller can stop before deleting anything.
 */
export function saveRunDecisions(project: ResolvedProject, runId: string, opts: { resumingCleanup?: boolean } = {}): DecisionLogResult {
  const loaded = loadRunDecisions(project, runId);
  if ("reason" in loaded) {
    const prior = readDeliverySnapshot(project, runId);
    if (prior && opts.resumingCleanup && loaded.reason === "no result.md") {
      return { status: "none", reason: loaded.reason, retainedReview: !!prior.review, promotionWarning: prior.rejection };
    }
    if (prior) fs.unlinkSync(deliveryFile(project, runId));
    return { status: "none", reason: loaded.reason };
  }
  const { source, built } = loaded;
  assertWritableChain(project);
  const backup = writeReportBackup(project, runId, source);
  const sourceSha = sha256(source);
  const { placed, warnings } = placeEntries(project, runId, built.entries);
  const dir = decisionLogDir(project);
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const existing: string[] = [];
  for (const entry of placed) {
    if (entry.kind === "saved") {
      existing.push(entry.file);
      continue;
    }
    if (entry.kind === "blocked") continue;
    const published = publishNew(dir, entry.id, entry.text, runId, entry.n, entry.total);
    if (published === "wrote") written.push(entry.file);
    else if (published === "ours") existing.push(entry.file);
    else warnings.push({ file: entry.file, reason: NOT_COMPLETE });
  }
  assertReportBackup(backup, sourceSha);
  const file = deliveryFile(project, runId);
  const decisions = () => Object.fromEntries(placed.map((entry) => [entry.id, sha256(Buffer.from(entry.text))]));
  const check = reviewedDelivery(project, runId, built);
  let review = check?.ok ? check.review : undefined;
  // A first cleanup attempt may already have removed the result branch. In that case reuse the
  // earlier branch check only if the report and all the other gate bindings still match.
  if (!review && opts.resumingCleanup) {
    const prior = readDeliverySnapshot(project, runId);
    if (prior?.sourceSha === sourceSha && prior.review?.branch) {
      const retried = reviewedDelivery(project, runId, built, prior.review.branch);
      if (retried?.ok && JSON.stringify(retried.review) === JSON.stringify(prior.review) && JSON.stringify(decisions()) === JSON.stringify(prior.decisions)) review = retried.review;
    }
  }
  const promotionWarning = !review && check?.ok === false ? deliveryRejection(check) : undefined;
  if (built.outcome !== "completed" || built.unreviewed) {
    assertLiveReportMatches(path.join(project.paths.runs, runId, "result.md"), backup, sourceSha);
    const snapshot: DeliverySnapshot = { version: 1, run: runId, sourceSha, review, rejection: promotionWarning, decisions: review ? decisions() : {} };
    writeJsonAtomic(file, snapshot);
  } else if (existsPath(file)) {
    fs.unlinkSync(file);
  }
  const first = placed[0]!;
  const ids = placed.map((entry) => entry.id);
  const warned = warnings.length ? warnings : undefined;
  return {
    status: written.length ? "saved" : "exists", id: first.id, file: first.file, ids, files: written.length ? written : existing,
    backup, sourceSha, ...(warned ? { warnings: warned } : {}), ...(promotionWarning ? { promotionWarning } : {}),
  };
}

function archiveDecisionDirs(project: ResolvedProject): string[] {
  const archive = path.join(recordsDir(project), ".archive");
  try {
    return fs.readdirSync(archive).sort().map((stamp) => path.join(archive, stamp, "decisions"));
  } catch {
    return [];
  }
}

const SKIP_REASON = "no end marker and not a legacy decision";

function ownerless(fm: Record<string, unknown>, text: string): boolean {
  if (typeof fm.run === "string") return false;
  if (fm.status !== "active" && fm.status !== "superseded") return false;
  if (typeof fm.title !== "string" || !fm.title.trim()) return false;
  const date = fm.date instanceof Date ? fm.date.toISOString().slice(0, 10) : fm.date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  return section(text, "Decision").length > 0;
}

/**
 * Bytes to copy when `file` is a complete kept entry: a matching end marker, a marker-less legacy file
 * (unless this run's live report is structured), or an ownerless record with a Decision body.
 */
function completeKept(text: string | undefined, id: string, outcome: "completed" | "partial", live?: { runId: string; legacy: boolean }): string | undefined {
  if (text === undefined) return undefined;
  if (misplacedFooter(text)) return undefined;
  const fm = frontmatter(text);
  if (fm?.outcome !== outcome) return undefined;
  const run = typeof fm.run === "string" ? fm.run : undefined;
  const marker = markerOf(text);
  if (marker && run && marker.run === run && marker.n >= 1 && entryId(run, marker.n - 1) === id) return text;
  if (marker) return undefined;
  if (outcome === "partial") return undefined;
  if (run && section(text, "Decision").length > 0) {
    if (live && live.runId === run && !live.legacy) return undefined;
    return text;
  }
  if (!run && ownerless(fm, text)) return text;
  return undefined;
}

function archivedDelivery(project: ResolvedProject, runId: string): DeliverySnapshot | null | undefined {
  // A live run must always go through the live gate, including while clear is still in progress.
  if (runId !== path.basename(runId) || !runId || runId === "." || runId === ".." || existsPath(path.join(project.paths.runs, runId))) return undefined;
  if (!existsPath(deliveryFile(project, runId))) return undefined;
  // A damaged snapshot still prevents treating this as a legacy completed entry.
  const snapshot = readDeliverySnapshot(project, runId);
  if (!snapshot) return null;
  const backup = readRegularFileNoFollow(reportBackupFile(project, runId));
  if (backup && sha256(backup) === snapshot.sourceSha) return snapshot;
  return null;
}

function archivedPromotionProblem(snapshot: DeliverySnapshot | null | undefined, id: string, bytes: Buffer, outcome: unknown): string | undefined {
  if (snapshot === null) return "saved delivery evidence or report backup is invalid";
  if (!snapshot?.review?.review_id) return snapshot?.rejection ?? "no saved passing delivery gate";
  if (outcome !== "partial") return "kept outcome does not match saved delivery outcome partial";
  if (snapshot.decisions[id] !== sha256(bytes)) return "decision hash does not match saved delivery evidence";
  return undefined;
}

function runNames(project: ResolvedProject): string[] {
  try {
    return fs.readdirSync(project.paths.runs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/**
 * The decisions a tidy should turn into records before it tidies: each decision of every completed run, plus what `clear`
 * kept in the decision log (those files are copied as they stand), minus entries already held by Records.
 * Partial Solo runs need a passing delivery gate, live or captured by clear. Writes nothing.
 */
function planPromotion(project: ResolvedProject, includeHeld = false): { entries: DecisionEntry[]; skipped: PromotionSkip[] } {
  const entries: DecisionEntry[] = [];
  const skipped: PromotionSkip[] = [];
  const claimed = new Set<string>();
  const logDir = decisionLogDir(project);
  const live = new Map<string, Built>();
  for (const runId of runNames(project)) {
    const loaded = loadRunDecisions(project, runId);
    if ("reason" in loaded) continue;
    const { built } = loaded;
    live.set(runId, built);
    const check = reviewedDelivery(project, runId, built);
    if (check?.ok === false) {
      skipped.push({ file: path.join(project.paths.runs, runId, "result.md"), reason: deliveryRejection(check) });
      continue;
    }
    const outcome = built.outcome === "completed" && !built.unreviewed ? "completed" : check?.ok ? "partial" : undefined;
    if (!outcome) continue;
    for (const { n, text: entry } of built.entries) {
      const id = entryId(runId, n - 1);
      if (claimed.has(id)) continue;
      const logFile = path.join(logDir, `${id}.md`);
      if (existsPath(logFile)) {
        const bytes = readRegularFileNoFollow(logFile);
        const text = bytes?.toString("utf8");
        const kept = completeKept(text, id, outcome, { runId, legacy: built.legacy });
        if (kept && (outcome === "completed" || bytes?.equals(Buffer.from(entry)))) {
          if (includeHeld || !recordHolds(project, id)) entries.push({ id, text: kept, outcome });
        } else if (!kept) {
          const fm = text === undefined ? undefined : frontmatter(text);
          const reason = fm && fm.outcome !== outcome ? `kept outcome does not match live outcome ${outcome}` : SKIP_REASON;
          skipped.push({ file: logFile, reason });
        }
        else skipped.push({ file: logFile, reason: "does not match the current reviewed report" });
        claimed.add(id);
        continue;
      }
      if (!includeHeld && recordHolds(project, id)) {
        claimed.add(id);
        continue;
      }
      entries.push({ id, text: entry, outcome });
      claimed.add(id);
    }
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(logDir).filter((n) => ID_FILE_RE.test(n)).sort();
  } catch {
    names = [];
  }
  const archived = new Map<string, DeliverySnapshot | null | undefined>();
  for (const name of names) {
    const id = name.slice(0, -3);
    if (claimed.has(id)) continue;
    const file = path.join(logDir, name);
    const bytes = readRegularFileNoFollow(file);
    if (!bytes) continue;
    const text = bytes.toString("utf8");
    const fm = frontmatter(text);
    if (!fm) continue;
    const outcome = fm.outcome;
    if (!includeHeld && recordHolds(project, id)) continue;
    const run = typeof fm.run === "string" ? fm.run : undefined;
    const built = run === undefined ? undefined : live.get(run);
    if (built && (built.outcome !== outcome || outcome === "partial" || built.unreviewed)) continue;
    if (run) {
      if (!archived.has(run)) archived.set(run, archivedDelivery(project, run));
    }
    const snapshot = run ? archived.get(run) : undefined;
    if (outcome === "partial" || snapshot !== undefined) {
      const reason = archivedPromotionProblem(snapshot, id, bytes, outcome);
      if (reason) {
        skipped.push({ file, reason });
        continue;
      }
    }
    if (outcome !== "completed" && outcome !== "partial") continue;
    const kept = completeKept(text, id, outcome, run && built ? { runId: run, legacy: built.legacy } : undefined);
    if (!kept) {
      skipped.push({ file, reason: SKIP_REASON });
      continue;
    }
    entries.push({ id, text: kept, outcome });
  }
  return { entries, skipped };
}

/** Recheck the original delivery rules even when a record already occupies this ID. */
export function reviewedDecisions(project: ResolvedProject) {
  const plan = planPromotion(project, true);
  return { ...plan, unheld: plan.entries.filter((e) => !recordHolds(project, e.id)) };
}

/** Decisions tidy should turn into records. Writes nothing. */
export function listPromotable(project: ResolvedProject): DecisionEntry[] {
  return planPromotion(project).entries;
}

/** Run reports and decision-log files tidy skips, with the reason for each. */
export function promotionSkips(project: ResolvedProject): PromotionSkip[] {
  return planPromotion(project).skipped;
}

export const promotedManifest = (project: ResolvedProject, stamp: string): string => path.join(project.paths.root, "tidy-promoted", `${stamp}.json`);

type ManifestFile = { rel: string; sha?: string; temp?: string };
type Manifest = { pending: boolean; files: ManifestFile[] };

function readManifest(file: string): Manifest | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { pending?: unknown; files?: unknown };
    if (!Array.isArray(raw.files)) return undefined;
    const files: ManifestFile[] = [];
    for (const item of raw.files) {
      if (!item || typeof item !== "object" || typeof (item as ManifestFile).rel !== "string") continue;
      const f = item as ManifestFile;
      files.push({ rel: f.rel, ...(typeof f.sha === "string" ? { sha: f.sha } : {}), ...(typeof f.temp === "string" ? { temp: f.temp } : {}) });
    }
    return { pending: raw.pending === true, files };
  } catch {
    return undefined;
  }
}

function safeRel(rel: string): boolean {
  if (!rel || path.isAbsolute(rel)) return false;
  const parts = rel.split(/[/\\]/);
  return parts.length === 2 && parts[0] === "decisions" && parts[1] !== "" && parts[1] !== "." && parts[1] !== "..";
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

/** Delete a listed final path only when its sha still matches, and a listed temp path only by that exact name. */
function releaseManifest(project: ResolvedProject, manifestFile: string, manifest: Manifest): { removed: string[]; kept: { rel: string; reason: string }[] } {
  assertWritableChain(project);
  const removed: string[] = [];
  const kept: { rel: string; reason: string }[] = [];
  const records = recordsDir(project);
  const dir = recordsKindDir(project, "decisions");
  const seen = new Set<string>();
  for (const f of manifest.files) {
    if (!safeRel(f.rel)) {
      kept.push({ rel: f.rel, reason: "the path is not inside the records directory" });
      continue;
    }
    seen.add(f.rel);
    const buf = readRegularFileNoFollow(path.join(records, f.rel));
    if (buf && f.sha !== undefined && sha256(buf) === f.sha) {
      fs.rmSync(path.join(records, f.rel), { force: true });
      removed.push(f.rel);
    } else if (buf) {
      kept.push({ rel: f.rel, reason: "it was changed after the tidy; it was not removed" });
    } else {
      kept.push({ rel: f.rel, reason: "it is gone already (archived or deleted)" });
    }
    if (!f.temp || !safeRel(f.temp)) continue;
    seen.add(f.temp);
    const tempAbs = path.join(records, f.temp);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(tempAbs);
    } catch {
      st = undefined;
    }
    if (!st) continue;
    if (st.isFile() || st.isSymbolicLink()) {
      fs.rmSync(tempAbs, { force: true });
      removed.push(f.temp);
    } else kept.push({ rel: f.temp, reason: "left alone" });
  }
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    names = [];
  }
  for (const name of names) {
    const rel = `decisions/${name}`;
    if (!seen.has(rel)) kept.push({ rel, reason: "left alone" });
  }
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
    if (manifest?.pending) releaseManifest(project, file, manifest);
  }
}

/**
 * Write `listPromotable` into `records/decisions/` (never over an existing file).
 * The manifest is pending before the first link and records sha values after the batch.
 * A killed batch stays recoverable; a thrown error removes what this call created.
 */
export function promoteDecisions(project: ResolvedProject, stamp: string): string[] {
  assertWritableChain(project);
  recoverPendingManifests(project);
  const todo = listPromotable(project);
  const dir = recordsKindDir(project, "decisions");
  const planned: { id: string; rel: string; sha: string; text: string; runId: string; n: number; total: number; tempRel: string; tempAbs: string }[] = [];
  for (const e of todo) {
    if (recordHolds(project, e.id) || existsPath(path.join(dir, `${e.id}.md`))) continue;
    const marker = markerOf(e.text);
    const tempName = `.${e.id}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    planned.push({
      id: e.id,
      rel: `decisions/${e.id}.md`,
      sha: sha256(Buffer.from(e.text, "utf8")),
      text: e.text,
      runId: runOf(e.text) ?? "",
      n: marker?.n ?? 1,
      total: marker?.total ?? 1,
      tempRel: `decisions/${tempName}`,
      tempAbs: path.join(dir, tempName),
    });
  }
  if (!planned.length) return [];
  const manifest = promotedManifest(project, stamp);
  const listed = planned.map((p) => ({ rel: p.rel, sha: p.sha, temp: p.tempRel }));
  writeJsonAtomic(manifest, { pending: true, files: listed });
  const created: string[] = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const e of planned) {
      const published = publishNew(dir, e.id, e.text, e.runId, e.n, e.total, e.tempAbs);
      if (published !== "wrote") continue;
      created.push(path.join(dir, `${e.id}.md`));
    }
    writeJsonAtomic(manifest, { files: listed });
  } catch (err) {
    for (const e of planned) {
      const file = path.join(dir, `${e.id}.md`);
      if (!created.includes(file)) continue;
      const buf = readRegularFileNoFollow(file);
      if (buf && sha256(buf) === e.sha) fs.rmSync(file, { force: true });
    }
    for (const e of planned) fs.rmSync(e.tempAbs, { force: true });
    fs.rmSync(manifest, { force: true });
    throw err;
  }
  return planned.map((p) => p.id);
}

/** Remove what the tidy `stamp` promoted, except files someone has changed since. A pending manifest is a killed batch. */
export function undoPromoted(project: ResolvedProject, stamp: string): { removed: string[]; kept: { rel: string; reason: string }[] } {
  const manifestFile = promotedManifest(project, stamp);
  const manifest = readManifest(manifestFile);
  if (!manifest) return { removed: [], kept: [] };
  return releaseManifest(project, manifestFile, manifest);
}
