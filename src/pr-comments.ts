import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { readRegularFileNoFollow } from "./fs-util.js";

/**
 * Pull-request review comments that a later commit actually changed, and the check that the lead's records copied the
 * evidence. Nothing here calls `gh` or wakes an agent (issue 177, phase 2).
 */

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9-]+$/;

export interface PrCandidate {
  id: number;
  path: string;
  line: number;
  body: string;
  url: string;
  author: string;
  createdAt: string;
  side?: "LEFT" | "RIGHT";
  replies: { id: number; author: string; createdAt: string; body: string; url: string }[];
  commits: { sha: string; committedAt: string; hunk: string }[];
}

export interface PrCommentStateEntry {
  at: string;
  outcome: "recorded" | "skipped";
}

export interface PrCommentState {
  comments: Record<string, PrCommentStateEntry>;
}

/** `https://github.com/owner/repo`, `git@github.com:owner/repo`, or `ssh://git@github.com/owner/repo`, optional `.git`. */
export function parseGitHubOrigin(url: string): { owner: string; repo: string } | undefined {
  const text = url.trim();
  const m =
    /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(text) ??
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(text) ??
    /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(text);
  if (!m?.[1] || !m[2]) return undefined;
  if (m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..") return undefined;
  return { owner: m[1], repo: m[2] };
}

/** A `+` or `-` line of a unified diff covers `line`. An omitted hunk count is 1. Context lines do not count. */
export function hunkCovers(patch: string, line: number, side?: "LEFT" | "RIGHT"): boolean {
  const rows = patch.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const header = HUNK_HEADER.exec(rows[i] ?? "");
    if (!header) continue;
    let oldLine = Number(header[1]);
    let newLine = Number(header[3]);
    for (i += 1; i < rows.length; i++) {
      const row = rows[i] ?? "";
      if (row.startsWith("@@")) {
        i -= 1;
        break;
      }
      if (row.startsWith("\\")) continue;
      if (row.startsWith("+")) {
        if (side !== "LEFT" && newLine === line) return true;
        newLine += 1;
      } else if (row.startsWith("-")) {
        if (side !== "RIGHT" && oldLine === line) return true;
        oldLine += 1;
      } else if (row.startsWith(" ")) {
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  return false;
}

/** The earliest `created_at` among root comments that could still become candidates, before any hunk is looked at. */
export function earliestCommitCutoff(comments: readonly unknown[], prAuthor: string): string | undefined {
  let best: { at: string; time: number } | undefined;
  for (const raw of comments) {
    const comment = asComment(raw);
    if (!comment || !isRoot(comment) || !couldBecomeCandidate(comment, prAuthor)) continue;
    const time = Date.parse(comment.created_at!);
    if (best === undefined || time < best.time) best = { at: comment.created_at!, time };
  }
  return best?.at;
}

export function selectCandidates(input: {
  prAuthor: string;
  comments: readonly unknown[];
  commits: readonly { sha: string; committedAt: string; files: readonly { filename: string; patch?: string | null }[] }[];
}): PrCandidate[] {
  const comments = input.comments.map(asComment).filter((c): c is GhComment => c !== undefined && isSafeId(c.id));
  const byId = new Map(comments.map((c) => [c.id, c]));
  const replies = new Map<number, GhComment[]>();
  for (const comment of comments) {
    if (isRoot(comment)) continue;
    const root = rootId(comment, byId);
    if (root === undefined) continue;
    const list = replies.get(root) ?? [];
    list.push(comment);
    replies.set(root, list);
  }
  const found: PrCandidate[] = [];
  for (const comment of comments) {
    if (!isRoot(comment) || !couldBecomeCandidate(comment, input.prAuthor)) continue;
    const line = commentLine(comment);
    const side = comment.side === "LEFT" || comment.side === "RIGHT" ? comment.side : undefined;
    const created = Date.parse(comment.created_at!);
    const hits: PrCandidate["commits"] = [];
    for (const commit of input.commits) {
      const when = Date.parse(commit.committedAt);
      if (!commit.committedAt || Number.isNaN(when) || !(when > created)) continue;
      const file = commit.files.find((f) => f.filename === comment.path && typeof f.patch === "string" && f.patch !== "");
      if (!file?.patch || !hunkCovers(file.patch, line!, side)) continue;
      hits.push({ sha: commit.sha, committedAt: commit.committedAt, hunk: coveringHunks(file.patch, line!, side) });
    }
    if (hits.length === 0 || line === undefined) continue;
    hits.sort((a, b) => a.committedAt.localeCompare(b.committedAt) || (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0));
    const thread = (replies.get(comment.id) ?? []).slice().sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id - b.id);
    found.push({
      id: comment.id,
      path: comment.path!,
      line,
      body: comment.body ?? "",
      url: comment.html_url?.trim() || "",
      author: comment.user?.login ?? "",
      createdAt: comment.created_at!,
      ...(side ? { side } : {}),
      replies: thread.map((r) => ({
        id: r.id,
        author: r.user?.login ?? "",
        createdAt: r.created_at ?? "",
        body: r.body ?? "",
        url: r.html_url?.trim() || "",
      })),
      commits: hits,
    });
  }
  found.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  return found;
}

/** Where the handled-comment file goes. `owner` and `repo` must each be one path segment. */
export function prCommentsFile(projectRoot: string, fullName: string, pull: number): string | undefined {
  const parts = fullName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  if (parts.some((p) => p === "." || p === ".." || p.includes("\\") || p.includes("/"))) return undefined;
  return path.join(projectRoot, "pr-comments", parts[0], parts[1], `${pull}.json`);
}

/**
 * The state file for this owner/repo, compared case-insensitively. A missing file is an empty state. A file that is
 * not `{ comments: { id: { at, outcome } } }` is `bad` and must not be overwritten.
 */
export function readPrCommentState(projectRoot: string, owner: string, repo: string, pull: number): { ok: true; file: string; state: PrCommentState } | { ok: false; file: string } {
  const preferred = path.join(projectRoot, "pr-comments", owner, repo, `${pull}.json`);
  const found = findStateFile(projectRoot, owner, repo, pull) ?? preferred;
  if (!fs.existsSync(found)) return { ok: true, file: preferred, state: { comments: {} } };
  const buf = readRegularFileNoFollow(found);
  const state = buf ? parseState(buf.toString("utf8")) : undefined;
  if (!state) return { ok: false, file: found };
  return { ok: true, file: found, state };
}

export function checkFromPrOutcome(input: {
  fullName: string;
  pull: number;
  candidates: readonly PrCandidate[];
  report: string;
  recordsRoot: string;
  proposalsRoot: string;
  beforeRecords: ReadonlyMap<string, string>;
  afterRecords: ReadonlyMap<string, string>;
  beforeProposals: ReadonlyMap<string, string>;
  afterProposals: ReadonlyMap<string, string>;
  reportRel: string;
}): string[] {
  const problems: string[] = [];
  if (!input.report.trim()) problems.push("the report is missing or empty");
  const lines = parseReport(input.report, input.pull);
  const byId = new Map<number, ReportLine[]>();
  for (const line of lines) {
    const list = byId.get(line.id) ?? [];
    list.push(line);
    byId.set(line.id, list);
  }
  const wanted = new Set(input.candidates.map((c) => c.id));
  for (const [id, list] of byId) {
    if (!wanted.has(id)) problems.push(`pr-${input.pull}-${id} is not one of the candidates`);
    else if (list.length > 1) problems.push(`pr-${input.pull}-${id} has more than one report line`);
  }
  for (const candidate of input.candidates) {
    const list = byId.get(candidate.id) ?? [];
    if (list.length !== 1) {
      if (list.length === 0) problems.push(`pr-${input.pull}-${candidate.id} has no report line`);
      continue;
    }
    const line = list[0]!;
    if (line.kind === "skipped") continue;
    const rel = `${line.recordKind}/pr-${input.pull}-${candidate.id}.md`;
    problems.push(...checkRecord(input, candidate, rel));
  }
  const allowed = new Set(
    lines.filter((l) => l.kind === "recorded" && wanted.has(l.id) && (byId.get(l.id)?.length ?? 0) === 1).map((l) => `${l.recordKind}/pr-${input.pull}-${l.id}.md`),
  );
  problems.push(...treeDiff("records", input.beforeRecords, input.afterRecords, allowed));
  const reportNew = !input.beforeProposals.has(input.reportRel);
  problems.push(...treeDiff("proposals", input.beforeProposals, input.afterProposals, reportNew ? new Set([input.reportRel]) : new Set()));
  if (input.beforeProposals.has(input.reportRel)) problems.push(`proposals/${input.reportRel} already existed`);
  return problems;
}

/** Every regular file under `dir`, including `.tidy-state.json`, which `fingerprint` skips. Symlinks are not followed. */
export function treeFingerprint(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(dir, full).split(path.sep).join("/");
        out.set(rel, crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex"));
      }
    }
  };
  walk(dir);
  return out;
}

/** A comment id the lead's record for one pull request uses. */
export const recordIdOf = (pull: number, commentId: number): string => `pr-${pull}-${commentId}`;

interface GhComment {
  id: number;
  in_reply_to_id?: number | null;
  path?: string | null;
  line?: number | null;
  original_line?: number | null;
  side?: string | null;
  body?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  user?: { login?: string | null; type?: string | null } | null;
}

function asComment(raw: unknown): GhComment | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const c = raw as GhComment;
  if (typeof c.id !== "number") return undefined;
  return c;
}

const isSafeId = (id: number): boolean => Number.isSafeInteger(id) && id > 0;

function isRoot(comment: GhComment): boolean {
  return comment.in_reply_to_id === undefined || comment.in_reply_to_id === null;
}

function couldBecomeCandidate(comment: GhComment, prAuthor: string): boolean {
  if (!isSafeId(comment.id)) return false;
  const login = comment.user?.login ?? "";
  if (login.toLowerCase() === prAuthor.toLowerCase()) return false;
  if (comment.user?.type === "Bot" || login.endsWith("[bot]")) return false;
  if (typeof comment.path !== "string" || !comment.path.trim()) return false;
  if (commentLine(comment) === undefined) return false;
  return typeof comment.created_at === "string" && !Number.isNaN(Date.parse(comment.created_at));
}

function commentLine(comment: GhComment): number | undefined {
  if (isPositiveInt(comment.original_line)) return comment.original_line;
  if (isPositiveInt(comment.line)) return comment.line;
  return undefined;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function rootId(comment: GhComment, byId: Map<number, GhComment>): number | undefined {
  const seen = new Set<number>();
  let current: GhComment | undefined = comment;
  while (current) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    if (isRoot(current)) return current.id;
    const parent = current.in_reply_to_id;
    if (typeof parent !== "number") return undefined;
    current = byId.get(parent);
  }
  return undefined;
}

function coveringHunks(patch: string, line: number, side?: "LEFT" | "RIGHT"): string {
  const rows = patch.split(/\r?\n/);
  const parts: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!HUNK_HEADER.test(rows[i] ?? "")) continue;
    const start = i;
    const body: string[] = [];
    for (i += 1; i < rows.length && !(rows[i] ?? "").startsWith("@@"); i++) body.push(rows[i] ?? "");
    i -= 1;
    const hunk = [rows[start] ?? "", ...body].join("\n");
    if (hunkCovers(hunk, line, side)) parts.push(hunk);
  }
  return parts.join("\n");
}

interface ReportLine {
  id: number;
  kind: "skipped" | "recorded";
  recordKind?: "lessons" | "decisions";
}

function parseReport(report: string, pull: number): ReportLine[] {
  const out: ReportLine[] = [];
  for (const raw of report.split(/\r?\n/)) {
    const skipped = new RegExp(`^- pr-${pull}-(\\d+): skipped: \\S.*$`).exec(raw);
    if (skipped?.[1]) {
      out.push({ id: Number(skipped[1]), kind: "skipped" });
      continue;
    }
    const recorded = new RegExp(`^- pr-${pull}-(\\d+): recorded: records/(lessons|decisions)/pr-${pull}-\\1\\.md$`).exec(raw);
    if (recorded?.[1] && (recorded[2] === "lessons" || recorded[2] === "decisions")) out.push({ id: Number(recorded[1]), kind: "recorded", recordKind: recorded[2] });
  }
  return out;
}

function checkRecord(input: { fullName: string; pull: number; recordsRoot: string }, candidate: PrCandidate, rel: string): string[] {
  const file = path.join(input.recordsRoot, rel);
  const problems: string[] = [];
  const buf = readRegularFileNoFollow(file);
  if (!buf) return [`records/${rel} is missing`];
  const text = buf.toString("utf8");
  const parsed = parseRecord(path.basename(file, ".md"), text);
  if (parsed.problems.length) return parsed.problems.map((p) => `records/${rel}: ${p}`);
  const evidenceAt = parsed.body.split(/\r?\n/).indexOf("## Evidence");
  if (evidenceAt < 0) return [`records/${rel}: ## Evidence is missing`];
  const after = parsed.body.split(/\r?\n/).slice(evidenceAt + 1).join("\n");
  const copied = [candidate.body, candidate.url, candidate.author, candidate.createdAt].every((bit) => bit === "" || after.includes(bit));
  if (!copied) problems.push(`records/${rel}: the record does not copy the comment`);
  const rows = after.split(/\r?\n/).map(classifyEvidence).filter((r): r is EvidenceRow => r !== undefined);
  const comments = rows.filter((r) => r.kind === "pr_comment");
  if (comments.length !== 1 || !prCommentMatches(comments[0]!.text, input.fullName, input.pull, candidate.id)) problems.push(`records/${rel}: pr_comment must be exactly one line for this comment`);
  const shas = candidate.commits.map((c) => c.sha);
  const paths = rows.filter((r) => r.kind === "path" && pathEvidenceMatches(r.text, candidate.path, shas));
  if (paths.length < 1) problems.push(`records/${rel}: evidence path does not name the commit that changed the line`);
  return problems;
}

function parseRecord(id: string, text: string): { body: string; problems: string[] } {
  const problems: string[] = [];
  if (!ID_RE.test(id)) problems.push("file name must be lowercase letters, digits and -");
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  if (!m) return { body: text, problems: [...problems, "missing frontmatter"] };
  const body = m[2] ?? "";
  let fm: unknown;
  try {
    fm = parseYaml(m[1]!);
  } catch (e) {
    return { body, problems: [...problems, `frontmatter is not valid YAML: ${(e as Error).message.split("\n")[0]}`] };
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) return { body, problems: [...problems, "frontmatter is not a mapping"] };
  const f = fm as Record<string, unknown>;
  if (f.status !== "active") problems.push("status must be active");
  const date = f.date instanceof Date ? f.date.toISOString().slice(0, 10) : f.date;
  if (typeof date !== "string" || !DATE_RE.test(date)) problems.push("date must be YYYY-MM-DD");
  if (typeof f.title !== "string" || !f.title.trim() || /[\r\n]/.test(f.title.trim())) problems.push("title must be one non-empty line");
  return { body, problems };
}

interface EvidenceRow {
  kind: "path" | "pr_comment";
  text: string;
}

function classifyEvidence(line: string): EvidenceRow | undefined {
  const trimmed = line.trim();
  const body = /^(?:- )?(path:.*|pr_comment:.*)$/.exec(trimmed)?.[1];
  if (!body) return undefined;
  if (body.startsWith("pr_comment:")) return { kind: "pr_comment", text: body };
  if (body.startsWith("path:")) return { kind: "path", text: body };
  return undefined;
}

function prCommentMatches(text: string, fullName: string, pull: number, id: number): boolean {
  const m = /^pr_comment:\s+(\S+)#(\d+)\s+(\d+)$/.exec(text.trim());
  return !!m && m[1] === fullName && Number(m[2]) === pull && Number(m[3]) === id;
}

function pathEvidenceMatches(text: string, file: string, shas: readonly string[]): boolean {
  const m = /^path:\s+(.+?)(?::(\d+))?\s+@\s+([0-9a-f]{7,40})$/.exec(text.trim());
  if (!m?.[1] || !m[3] || m[1] !== file) return false;
  const hits = shas.filter((sha) => sha === m[3] || sha.startsWith(m[3]!));
  return hits.length === 1;
}

function treeDiff(label: string, before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, allowedNew: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const [rel, hash] of before) {
    if (!after.has(rel)) problems.push(`${label}/${rel} was deleted`);
    else if (after.get(rel) !== hash) problems.push(`${label}/${rel} was changed`);
  }
  for (const rel of after.keys()) {
    if (!before.has(rel) && !allowedNew.has(rel)) problems.push(`${label}/${rel} was added`);
  }
  return problems;
}

function parseState(text: string): PrCommentState | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const comments = (data as { comments?: unknown }).comments;
  if (!comments || typeof comments !== "object" || Array.isArray(comments)) return undefined;
  const out: PrCommentState["comments"] = {};
  for (const [id, value] of Object.entries(comments)) {
    if (!/^\d+$/.test(id) || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const entry = value as { at?: unknown; outcome?: unknown };
    if (typeof entry.at !== "string" || !entry.at) return undefined;
    if (entry.outcome !== "recorded" && entry.outcome !== "skipped") return undefined;
    out[id] = { at: entry.at, outcome: entry.outcome };
  }
  return { comments: out };
}

function findStateFile(projectRoot: string, owner: string, repo: string, pull: number): string | undefined {
  const base = path.join(projectRoot, "pr-comments");
  let owners: string[];
  try {
    owners = fs.readdirSync(base);
  } catch {
    return undefined;
  }
  const matches: string[] = [];
  for (const o of owners) {
    if (o.toLowerCase() !== owner.toLowerCase()) continue;
    let repos: string[];
    try {
      repos = fs.readdirSync(path.join(base, o));
    } catch {
      continue;
    }
    for (const r of repos) {
      if (r.toLowerCase() !== repo.toLowerCase()) continue;
      const file = path.join(base, o, r, `${pull}.json`);
      if (fs.existsSync(file)) matches.push(file);
    }
  }
  return matches.find((f) => f === path.join(base, owner, repo, `${pull}.json`)) ?? matches[0];
}
