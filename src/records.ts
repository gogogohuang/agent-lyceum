import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ResolvedProject } from "./config.js";
import { readRegularFileNoFollow } from "./fs-util.js";
import { decisionLogDir, recordsDir, recordsKindDir } from "./policy.js";

export type RecordKind = "decisions" | "lessons";
export const RECORD_KINDS: readonly RecordKind[] = ["decisions", "lessons"];

/** Cap of one kind's effective-active entries in a prompt (and, for `done`, the most they may add up to). */
export const RECORDS_BUDGET = 12 * 1024;

const ID_RE = /^[a-z0-9-]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ProjectRecord {
  kind: RecordKind;
  id: string;
  file: string;
  status: "active" | "superseded";
  /** `YYYY-MM-DD`; empty when the frontmatter is invalid. */
  date: string;
  run?: string;
  supersedes: string[];
  title: string;
  body: string;
  /** How many times this lesson has come up. Absent when the file does not say. */
  seen?: number;
  /** The only guard a lesson may ask the doctor to check. */
  guard?: "verify-configured";
  /** Why the entry could not be read as a record; set entries still count as active so nothing silently disappears. */
  invalid?: string;
}

export function parseEntry(kind: RecordKind, file: string, buf = readRegularFileNoFollow(file)): ProjectRecord {
  const id = path.basename(file, ".md");
  const fallback: ProjectRecord = { kind, id, file, status: "active", date: "", supersedes: [], title: path.basename(file), body: "" };
  // Never open a symlink (it could point into .archive/ or outside the tree) or a FIFO/device (it blocks the reader).
  if (!buf) return { ...fallback, invalid: "not a readable regular file (symlinks and special files are never read)" };
  const text = buf.toString("utf8");
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  if (!m) return { ...fallback, body: text.trim(), invalid: "missing frontmatter" };
  const body = (m[2] ?? "").trim();
  let fm: unknown;
  try {
    fm = parseYaml(m[1]!);
  } catch (e) {
    return { ...fallback, body, invalid: `frontmatter is not valid YAML: ${(e as Error).message.split("\n")[0]}` };
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) return { ...fallback, body, invalid: "frontmatter is not a mapping" };
  const f = fm as Record<string, unknown>;
  const problems: string[] = [];
  if (!ID_RE.test(id)) problems.push("file name must be lowercase letters, digits and -");
  if (f.status !== "active" && f.status !== "superseded") problems.push("status must be active or superseded");
  // YAML parses an unquoted 2026-01-02 as a Date.
  const date = f.date instanceof Date ? f.date.toISOString().slice(0, 10) : f.date;
  if (typeof date !== "string" || !DATE_RE.test(date)) problems.push("date must be YYYY-MM-DD");
  if (typeof f.title !== "string" || !f.title.trim() || /[\r\n]/.test(f.title.trim())) problems.push("title must be one non-empty line");
  let supersedes: string[] = [];
  if (f.supersedes !== undefined) {
    if (Array.isArray(f.supersedes) && f.supersedes.every((x) => typeof x === "string")) supersedes = f.supersedes as string[];
    else problems.push("supersedes must be a list of ids");
  }
  if (f.run !== undefined && typeof f.run !== "string") problems.push("run must be a string");
  let seen: number | undefined;
  if (f.seen !== undefined) {
    if (typeof f.seen === "number" && Number.isInteger(f.seen) && f.seen >= 1) seen = f.seen;
    else problems.push("seen must be a positive integer");
  }
  let guard: "verify-configured" | undefined;
  if (f.guard !== undefined) {
    if (f.guard === "verify-configured") guard = "verify-configured";
    else problems.push("guard must be verify-configured");
  }
  if (problems.length) return { ...fallback, body, invalid: problems.join("; ") };
  return {
    kind,
    id,
    file,
    status: f.status as "active" | "superseded",
    date: date as string,
    run: f.run as string | undefined,
    supersedes,
    title: (f.title as string).trim(),
    body,
    ...(seen !== undefined ? { seen } : {}),
    ...(guard ? { guard } : {}),
  };
}

function lessonTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Doctor findings for lessons that keep coming back. Superseded lessons are skipped. Nothing here runs a shell. */
export function lessonGuardFindings(lessons: readonly ProjectRecord[], verifyCommandCount: number): { level: "warn" | "error"; file: string; message: string }[] {
  const active = effectiveActive([...lessons]).filter((r) => r.kind === "lessons" && !r.invalid);
  const found: { level: "warn" | "error"; file: string; message: string }[] = [];
  for (const r of active) {
    if (r.seen !== undefined && r.seen >= 2 && r.guard === undefined) {
      found.push({ level: "warn", file: r.file, message: `${r.title}: seen ${r.seen} times with no guard. Set guard: verify-configured or mark it superseded.` });
    }
    if (r.seen !== undefined && r.seen >= 2 && r.guard === "verify-configured" && verifyCommandCount === 0) {
      found.push({ level: "error", file: r.file, message: `${r.title}: seen ${r.seen} times and asks for verify.commands, but verify.commands is empty.` });
    }
  }
  const byTitle = new Map<string, ProjectRecord[]>();
  for (const r of active) {
    const key = lessonTitle(r.title);
    const list = byTitle.get(key) ?? [];
    list.push(r);
    byTitle.set(key, list);
  }
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    for (const r of group) found.push({ level: "warn", file: r.file, message: `duplicate lesson title "${r.title}".` });
  }
  return found;
}

/** Every `*.md` entry of one kind, sorted by id. Entries that cannot be parsed are listed with `invalid` set; a missing folder is an empty list. */
export function listRecords(project: ResolvedProject, kind: RecordKind): ProjectRecord[] {
  const dir = recordsKindDir(project, kind);
  let names: string[];
  try {
    // A symlinked records/ or kind folder could point at archived or outside entries: list nothing, never descend.
    for (const d of [recordsDir(project), dir]) if (!fs.lstatSync(d).isDirectory()) return [];
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((n) => parseEntry(kind, path.join(dir, n)));
}

/** Decisions kept from cleared runs, same file format as a record. A missing or symlinked folder is an empty list. */
export function listDecisionLog(project: ResolvedProject): ProjectRecord[] {
  const dir = decisionLogDir(project);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort().map((n) => parseEntry("decisions", path.join(dir, n)));
  } catch {
    return [];
  }
}

/** Entries shown in prompts: `status: active` and not named in another entry's `supersedes`. */
export function effectiveActive(records: ProjectRecord[]): ProjectRecord[] {
  const replaced = new Set<string>();
  for (const r of records) for (const id of r.supersedes) if (id !== r.id) replaced.add(id);
  return records.filter((r) => r.status === "active" && !replaced.has(r.id));
}

function newestFirst(records: ProjectRecord[]): ProjectRecord[] {
  return [...records].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}

export function renderEntry(r: ProjectRecord): string {
  return `## ${r.title} [${r.id}]${r.body ? `\n${r.body}` : ""}`;
}

/** The kinds whose effective-active entries take more than the budget: what `done` and `proposals review` refuse to leave behind. */
export function recordsOverBudget(project: ResolvedProject): { kind: RecordKind; bytes: number }[] {
  return RECORD_KINDS.map((kind) => ({ kind, bytes: activeRecordsBytes(project, kind) })).filter((x) => x.bytes > RECORDS_BUDGET);
}

/** Bytes the effective-active entries of a kind take in a prompt (each rendered whole, as `buildRecordsView` does). */
export function activeRecordsBytes(project: ResolvedProject, kind: RecordKind): number {
  return renderedBytes(effectiveActive(listRecords(project, kind)));
}

export function renderedBytes(records: ProjectRecord[]): number {
  return Buffer.byteLength(records.map(renderEntry).join("\n\n"));
}

/**
 * The text of one kind for a prompt: effective-active entries, newest first, whole entries only until the budget is
 * used (never cut inside one); the rest are one line each, to read on demand. Undefined when there is nothing to show.
 */
export function buildRecordsView(project: ResolvedProject, kind: RecordKind, budgetBytes: number = RECORDS_BUDGET): string | undefined {
  const { shown: shownParts, rest } = recordsViewParts(listRecords(project, kind), budgetBytes);
  if (shownParts.length === 0 && rest.length === 0) return undefined;
  const shown = shownParts.map((s) => s.text);
  const parts = [...shown];
  if (rest.length) {
    parts.push(
      `${shown.length ? "More" : "These"} active entries did not fit in ${budgetBytes} bytes; read the file on demand:`,
      rest.map((r) => `- [${r.id}] ${r.title} (read: ${r.file})`).join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** The entries {@link buildRecordsView} shows whole (id and rendered text), and those it lists on one line. */
export function recordsViewParts(
  records: ProjectRecord[],
  budgetBytes: number = RECORDS_BUDGET,
): { shown: { id: string; text: string }[]; rest: ProjectRecord[] } {
  const entries = newestFirst(effectiveActive(records));
  const shown: { id: string; text: string }[] = [];
  let used = 0;
  let i = 0;
  for (; i < entries.length; i++) {
    const text = renderEntry(entries[i]!);
    const size = Buffer.byteLength(text) + (shown.length ? 2 : 0);
    if (used + size > budgetBytes) break;
    shown.push({ id: entries[i]!.id, text });
    used += size;
  }
  return { shown, rest: entries.slice(i) };
}
