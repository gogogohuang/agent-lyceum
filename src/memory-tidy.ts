import { requireRuntimeAccess } from "./runtime-access.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realInvoker, type Invoker, type WakeResult } from "./adapters/index.js";
import { loadGlobal, loadProjectRaw, resolveProjectFrom, type ResolvedAgent, type ResolvedProject } from "./config.js";
import type { TidySettings } from "./schema.js";
import { atomicWrite, readRegularFileNoFollow } from "./fs-util.js";
import { ensureProjectDirs } from "./mailbox.js";
import { commonFile, memoryDirs, proposalsDir, recordsDir, repoDirFor, reviewerNames, writePolicy, type WritePolicy } from "./policy.js";
import { parseProposal, PROPOSAL_KINDS, type Proposal } from "./proposals.js";
import { assertRealChain, listPromotable, promoteDecisions, promotionSkips, undoPromoted } from "./decision-log.js";
import { readPersona, buildTidyPrompts, MEMORY_INDEX_LIMIT, type TidyProposalsContext, type TidyRecordsContext } from "./prompt.js";
import { activeRecordsBytes, effectiveActive, listRecords, RECORD_KINDS, RECORDS_BUDGET } from "./records.js";
import { git, isGitRepo } from "./worktree.js";

import { acquireProjectLock } from "./project-lock.js";
import { canonicalPath, configRoot, homePaths, isInside, NAME_RE } from "./paths.js";
import { parsePersonaMeta } from "./persona.js";

export type Layer = "project" | "global";
export const ARCHIVE_DIR = ".archive";
export const TIDY_STATE_FILE = ".tidy-state.json";
export const TIDY_REPORT_FILE = "tidy-report.md";
export const STAMP_RE = /^\d{8}T\d{6}Z$/;

/** `20261008T031500Z`: UTC, sortable, safe in a file name. */
export const tidyStamp = (d: Date = new Date()): string => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export interface MemoryTarget {
  agent: string;
  layer: Layer;
  dir: string;
  persona?: string;
  skip?: string;
}

function assertMemoryTree(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) assertMemoryTree(file);
    else if (!entry.isFile() || fs.lstatSync(file).nlink !== 1) throw new Error(`Unsafe memory entry: ${file}`);
  }
}

function maintenanceRole(project: ResolvedProject, name: string): ResolvedAgent {
  const raw = loadProjectRaw(project.home, project.name);
  const entry = Object.hasOwn(raw.reviewers ?? {}, name) ? raw.reviewers![name]! : Object.hasOwn(raw.agents, name) ? raw.agents[name]! : {};
  return resolveProjectFrom(project.home, project.name, loadGlobal(project.home), { ...raw, team: { lead: name }, agents: { [name]: entry } }).agents[name]!;
}

function personaDefinition(project:ResolvedProject, layer:Layer, agent:string, persona:string) {
  const agents = layer === "project" ? project.paths.agentsDir : homePaths(project.home).globalAgentsDir;
  const dir = path.join(agents,agent,"personas",persona);
  assertRealChain(configRoot(),dir,"Reviewer persona");
  return dir;
}

function checkReviewerMemory(project: ResolvedProject, target: MemoryTarget, root: string): void {
  const { agent, dir, persona } = target;
  const owner = path.join(root, agent);
  assertRealChain(project.home, dir, "Reviewer memory");
  if (!persona && (!isInside(owner, dir) || isInside(path.join(owner, "personas"), dir))) {
    throw new Error("Reviewer memory must be a separate directory under its own layer and reviewer");
  }
  const resolved = canonicalPath(dir);
  for (const member of Object.values(project.agents)) {
    for (const memory of memoryDirs(member)) {
      const other = canonicalPath(memory);
      if (isInside(other, resolved) || isInside(resolved, other)) throw new Error("Reviewer memory overlaps " + member.name);
    }
  }
  if (fs.existsSync(dir)) assertMemoryTree(dir);
}

/** Shared resolution for preview, execution and undo. */
export function targetsFor(project: ResolvedProject, opts: { layer: Layer; agent?: string; persona?: string }): MemoryTarget[] {
  if (opts.persona !== undefined && (!opts.agent || !NAME_RE.test(opts.persona))) throw new Error("--persona requires --agent and a valid persona name");
  const raw = loadProjectRaw(project.home, project.name);
  const reviewers = new Set([...Object.keys(raw.reviewers ?? {}), ...(project.pipeline.reviewer ? [project.pipeline.reviewer] : []), ...reviewerNames(project)]);
  const names = opts.agent ? [opts.agent] : [...new Set([...Object.keys(project.agents), ...reviewers])];
  const targets: MemoryTarget[] = [];
  const root = path.join(opts.layer === "project" ? project.paths.root : project.home, "memory");
  for (const name of names) {
    if (!NAME_RE.test(name) || (!Object.hasOwn(project.agents, name) && !reviewers.has(name))) throw new Error(`No agent "${name}" in project ${project.name}.`);
    const member = Object.hasOwn(project.agents, name);
    const role = member ? project.agents[name]! : maintenanceRole(project, name);
    const dir = role.memory[opts.layer];
    if (dir && !opts.persona && (member || fs.existsSync(dir))) {
      const target: MemoryTarget = { agent: name, layer: opts.layer, dir };
      if (!member) {
        try {
          checkReviewerMemory(project, target, root);
        } catch (e) {
          target.skip = (e as Error).message;
        }
      }
      targets.push(target);
    }
    if (!reviewers.has(name)) continue;
    const catalog = path.join(root, ".personas", name);
    try {
      assertRealChain(project.home, catalog, "Persona catalog");
    } catch (e) {
      targets.push({ agent: name, persona: opts.persona, layer: opts.layer, dir: catalog, skip: (e as Error).message });
      continue;
    }
    const personas = opts.persona ? [opts.persona] : fs.existsSync(catalog) ? fs.readdirSync(catalog).sort().filter(n => NAME_RE.test(n)) : [];
    for (const persona of personas) {
      const memory = path.join(catalog, persona, "memory");
      const target: MemoryTarget = { agent: name, layer: opts.layer, persona, dir: memory };
      try {
        checkReviewerMemory(project, target, root);
        const owner = personaDefinition(project,opts.layer,name,persona);
        const meta = readRegularFileNoFollow(path.join(owner, "persona.yaml"));
        if (!meta || !readRegularFileNoFollow(path.join(owner, "AGENT.md"))) throw new Error("missing or unsafe persona metadata or AGENT.md");
        parsePersonaMeta(meta.toString("utf8"));
        if (!fs.existsSync(memory)) target.skip = "missing memory directory";
      } catch (e) {
        target.skip = (e as Error).message;
      }
      targets.push(target);
    }
  }
  if (opts.agent && !targets.length) throw new Error(`Agent "${opts.agent}" has no ${opts.layer} memory directory.`);
  const seen = new Set<string>();
  for (const target of targets) {
    if (target.skip) continue;
    const key = fs.existsSync(target.dir) ? fs.realpathSync(target.dir) : path.resolve(target.dir);
    if (seen.has(key)) target.skip = "duplicate memory path";
    else seen.add(key);
  }
  return targets;
}

export interface MemoryFile {
  rel: string;
  bytes: number;
  mtime: string;
}

function walk(dir: string, base: string, out: MemoryFile[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (e.isFile()) {
      const rel = path.relative(base, full).split(path.sep).join("/");
      if (rel === TIDY_STATE_FILE) continue;
      const st = fs.statSync(full);
      out.push({ rel, bytes: st.size, mtime: st.mtime.toISOString() });
    }
  }
}

/** Every file under `dir` (the archive included, the state file not), `/`-separated and sorted. */
export function listMemoryFiles(dir: string): MemoryFile[] {
  const out: MemoryFile[] = [];
  walk(dir, dir, out);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export interface MemoryStats {
  files: number;
  bytes: number;
  indexBytes: number;
  oldest?: string;
  newest?: string;
}

/** Size and age of the live files (the archive is not counted). */
export function memoryStats(dir: string): MemoryStats {
  const live = listMemoryFiles(dir).filter((f) => !f.rel.startsWith(`${ARCHIVE_DIR}/`));
  const times = live.map((f) => f.mtime).sort();
  return {
    files: live.length,
    bytes: live.reduce((n, f) => n + f.bytes, 0),
    indexBytes: live.find((f) => f.rel === "MEMORY.md")?.bytes ?? 0,
    oldest: times[0],
    newest: times.at(-1),
  };
}

/** Content hash of every file (the archive included), to tell whether a directory changed. */
export function fingerprint(dir: string): Record<string, string> {
  return fileHashes(dir, listMemoryFiles(dir));
}

function fileHashes(dir: string, files: MemoryFile[]): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const f of files) out[f.rel] = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f.rel))).digest("hex");
  return out;
}

/** The content hashes of every earlier tidy's archive in `dir` (not this tidy's own folder), which no tidy may touch. */
function earlierArchives(dir: string, stamp: string): Record<string, string> {
  return Object.fromEntries(Object.entries(fingerprint(dir)).filter(([rel]) => rel.startsWith(`${ARCHIVE_DIR}/`) && !rel.startsWith(`${ARCHIVE_DIR}/${stamp}/`)));
}

const slot = (into: string, i: number) => path.join(into, String(i));

/** Copy each directory aside (a directory that does not exist is remembered as absent). */
export function snapshotDirs(dirs: string[], into: string): void {
  fs.rmSync(into, { recursive: true, force: true });
  fs.mkdirSync(into, { recursive: true });
  dirs.forEach((d, i) => {
    if (fs.existsSync(d)) fs.cpSync(d, slot(into, i), { recursive: true });
  });
}

/** Put each directory back as `snapshotDirs` saw it, removing whatever was added since. */
export function restoreDirs(dirs: string[], from: string): void {
  dirs.forEach((d, i) => {
    fs.rmSync(d, { recursive: true, force: true });
    if (fs.existsSync(slot(from, i))) fs.cpSync(slot(from, i), d, { recursive: true });
  });
}

/**
 * Nothing may disappear: every file that existed before is still in place, or archived under the same relative
 * path in this tidy's archive folder. Earlier archives must stay as they were; MEMORY.md is never archived.
 */
export function verifyConservation(before: string[], dir: string, stamp: string): string[] {
  const problems: string[] = [];
  for (const rel of before) {
    const here = fs.existsSync(path.join(dir, rel));
    if (here) continue;
    const inArchive = !rel.startsWith(`${ARCHIVE_DIR}/`) && rel !== "MEMORY.md" && fs.existsSync(path.join(dir, ARCHIVE_DIR, stamp, rel));
    if (!inArchive) problems.push(rel === "MEMORY.md" ? `MEMORY.md is missing (the index must stay in place)` : `${rel} is gone: it is neither in place nor under ${ARCHIVE_DIR}/${stamp}/`);
  }
  return problems;
}

// ---- baseline: where the project stood at the last tidy ----

type ReportScope = "memory" | "records" | "proposals";

export interface TidyState {
  /** Include scopes whose last live file was archived during this wake. */
  reports?: ReportScope[];
  /** Digest of the verified output and its maintenance context. */
  digest?: string;
  /** HEAD of the project repo when the last tidy finished. */
  head?: string;
  at: string;
  /** The archive folder of that tidy. */
  archive?: string;
}

export function readTidyState(dir: string): TidyState | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, TIDY_STATE_FILE), "utf8")) as TidyState;
    return j && typeof j === "object" && typeof j.at === "string" ? j : undefined;
  } catch {
    return undefined;
  }
}

export function writeTidyState(dir: string, st: TidyState): void {
  atomicWrite(path.join(dir, TIDY_STATE_FILE), JSON.stringify(st, null, 2));
}

// ---- what changed in the project since then ----

export interface ProjectChanges {
  head?: string;
  since?: string;
  log: string[];
  stat: string[];
  note?: string;
}

const LOG_LINES = 50;
const STAT_LINES = 40;

function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
}

const lines = (s: string | undefined): string[] => (s ? s.split("\n").filter(Boolean) : []);

export function projectChanges(repoDir: string, since?: string): ProjectChanges {
  if (!fs.existsSync(repoDir) || !isGitRepo(repoDir)) return { log: [], stat: [], note: "the project directory is not a git repository" };
  const head = tryGit(repoDir, ["rev-parse", "HEAD"]);
  if (!head) return { log: [], stat: [], note: "the repository has no commits yet" };
  if (!since) return { head, log: [], stat: [], note: "first tidy: there is no earlier baseline, only the path check applies" };
  if (since === head) return { head, since, log: [], stat: [], note: "no commits since the last tidy" };
  if (tryGit(repoDir, ["cat-file", "-t", `${since}^{commit}`]) !== "commit") return { head, since, log: [], stat: [], note: "the baseline commit of the last tidy no longer exists in this repository (history was rewritten?)" };
  const log = lines(tryGit(repoDir, ["log", "--oneline", "--no-decorate", `${since}..${head}`]));
  const stat = lines(tryGit(repoDir, ["diff", "--stat", since, head]));
  return {
    head,
    since,
    log: log.length > LOG_LINES ? [...log.slice(0, LOG_LINES), `… and ${log.length - LOG_LINES} more commits`] : log,
    stat: stat.length > STAT_LINES ? [...stat.slice(0, STAT_LINES - 1), stat.at(-1) ?? ""] : stat,
  };
}

// ---- paths the memory mentions that are gone ----

export interface MissingPath {
  file: string;
  path: string;
}

const PATH_TOKEN = /`([^`\n]+)`/g;

function looksLikePath(t: string): boolean {
  if (!t.includes("/") || /\s/.test(t) || t.includes("://")) return false;
  if (/^-|[*?{}<>$|;&=]/.test(t)) return false;
  return true;
}

/** Backticked paths in the live Markdown files of `dir` that do not exist. Relative ones are looked up in `repoDir` (skipped without it). */
export function findMissingPaths(dir: string, repoDir: string | undefined): MissingPath[] {
  return scanReferences(dir, repoDir).missing;
}

function scanReferences(dir: string, repoDir: string | undefined) {
  const exists = new Map<string, boolean>();
  const seen = new Set<string>();
  const out: MissingPath[] = [];
  for (const f of listMemoryFiles(dir)) {
    if (f.rel.startsWith(`${ARCHIVE_DIR}/`) || !f.rel.endsWith(".md")) continue;
    const text = fs.readFileSync(path.join(dir, f.rel), "utf8");
    for (const m of text.matchAll(PATH_TOKEN)) {
      const tok = (m[1] ?? "").trim();
      if (!looksLikePath(tok)) continue;
      const abs = tok.startsWith("~/") ? path.join(os.homedir(), tok.slice(2)) : path.isAbsolute(tok) ? tok : repoDir ? path.join(repoDir, tok) : undefined;
      if (!abs) continue;
      if (!exists.has(abs)) exists.set(abs, fs.existsSync(abs));
      if (exists.get(abs)) continue;
      const key = `${f.rel}\0${tok}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file: f.rel, path: tok });
    }
  }
  return { missing: out, exists };
}

export interface TidyOptions {
  full?: boolean;
  persona?: string;
  project: ResolvedProject;
  layer: Layer;
  agent?: string;
  dryRun?: boolean;
  invoker?: Invoker;
  signal?: AbortSignal;
  say?: (line: string) => void;
  now?: () => Date;
}

export interface TidyResult {
  persona?: string;
  agent: string;
  layer: Layer;
  dir: string;
  status: "tidied" | "skipped" | "failed" | "dry-run";
  /** The archive stamp of a finished tidy. */
  archive?: string;
  /** Set when the project records were tidied too: their folder (its archive is `<recordsDir>/.archive/<archive>`). */
  recordsDir?: string;
  /** Set when the proposals were tidied too: their folder (its archive is `<proposalsDir>/.archive/<archive>`). */
  proposalsDir?: string;
  problems: string[];
}

/** Scratch space of one tidy (snapshot and the invocation's logs); outside every memory dir and every run. */
export const tidyWorkDir = (project: ResolvedProject, stamp: string, agent: string): string => path.join(project.paths.root, "tidy-work", stamp, agent);

const kb = (n: number): string => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`);

function describeTarget(t: MemoryTarget, project: ResolvedProject, say: (l: string) => void): void {
  const s = memoryStats(t.dir);
  say(`${t.agent}${t.persona ? `/${t.persona}` : ""} (${t.layer}): ${s.files} file(s), ${kb(s.bytes)}, MEMORY.md ${kb(s.indexBytes)}${s.oldest ? `, modified ${s.oldest.slice(0, 10)} … ${s.newest?.slice(0, 10)}` : ""}`);
  if (t.layer === "project") {
    const c = projectChanges(project.dir, readTidyState(t.dir)?.head);
    say(`  project changes: ${c.note ?? `${c.log.length} commit(s) since ${c.since?.slice(0, 8)}`}`);
  }
  for (const m of findMissingPaths(t.dir, t.layer === "project" ? project.dir : undefined)) say(`  missing path: ${m.path} (in ${m.file})`);
}

/** The live files of the project records (the archive is not listed). */
const liveRecordFiles = (project: ResolvedProject): MemoryFile[] => (isPlainDir(recordsDir(project)) ? listMemoryFiles(recordsDir(project)).filter((f) => !f.rel.startsWith(`${ARCHIVE_DIR}/`)) : []);

/** A decided proposal stays this many days before a tidy may archive it (spec 30, D-12). */
export const PROPOSAL_KEEP_DAYS = 30;

/** The live proposals (not `.archive/`, not the review reports in `.reviews/`). */
const liveProposalFiles = (project: ResolvedProject): MemoryFile[] =>
  isPlainDir(proposalsDir(project)) ? listMemoryFiles(proposalsDir(project)).filter((f) => !f.rel.startsWith(`${ARCHIVE_DIR}/`) && !f.rel.startsWith(".reviews/")) : [];

/** Decided (accepted or rejected) and decided more than `PROPOSAL_KEEP_DAYS` before `now`. The decision date counts, not the proposal date: an old proposal accepted today stays. */
export function proposalArchivable(p: Pick<Proposal, "status" | "decided">, now: Date): boolean {
  if ((p.status !== "accepted" && p.status !== "rejected") || !p.decided) return false;
  const t = Date.parse(`${p.decided}T00:00:00Z`);
  return Number.isFinite(t) && (now.getTime() - t) / 86_400_000 > PROPOSAL_KEEP_DAYS;
}

function proposalsContext(project: ResolvedProject, archiveDir: string, live: MemoryFile[], now: Date): TidyProposalsContext {
  const entries: TidyProposalsContext["entries"] = [];
  for (const f of live) {
    const kind = PROPOSAL_KINDS.find((k) => f.rel.startsWith(`${k}/`));
    if (!kind || !f.rel.endsWith(".md")) continue;
    const p = parseProposal(kind, path.join(proposalsDir(project), f.rel));
    entries.push({ rel: f.rel, status: p.status ?? "unreadable", date: p.date, decided: p.decided ?? "", bytes: f.bytes, title: p.title, eligible: proposalArchivable(p, now) });
  }
  return { dir: proposalsDir(project), archiveDir, today: now.toISOString().slice(0, 10), keepDays: PROPOSAL_KEEP_DAYS, entries };
}

function isPlainDir(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function describeRecords(project: ResolvedProject, say: (l: string) => void): void {
  const live = liveRecordFiles(project);
  const bytes = live.reduce((n, f) => n + f.bytes, 0);
  const active = RECORD_KINDS.map((k) => `${k} ${effectiveActive(listRecords(project, k)).length}`).join(", ");
  say(`records ${recordsDir(project)}: ${live.length} file(s), ${kb(bytes)}; active: ${active}`);
}

/** The lead's wake-up also tidies the project records, in a default project-layer tidy or with `--agent <lead>`. */
const recordsInScope = (o: TidyOptions): boolean => o.layer === "project" && o.persona === undefined && (!o.agent || o.agent === o.project.lead);

function recordsContext(project: ResolvedProject, archiveDir: string, live: MemoryFile[]): TidyRecordsContext {
  const dir = recordsDir(project);
  const entries: TidyRecordsContext["entries"] = [];
  const known = new Set<string>();
  for (const kind of RECORD_KINDS)
    for (const r of listRecords(project, kind)) {
      const rel = `${kind}/${path.basename(r.file)}`;
      known.add(rel);
      entries.push({ kind, id: r.id, rel, status: r.status, date: r.date, bytes: live.find((f) => f.rel === rel)?.bytes ?? 0, title: r.title, invalid: r.invalid });
    }
  return { dir, archiveDir, entries, otherFiles: live.filter((f) => !known.has(f.rel)) };
}

const hasReport = (archiveDir: string): boolean => {
  const f = path.join(archiveDir, TIDY_REPORT_FILE);
  return fs.existsSync(f) && fs.readFileSync(f, "utf8").trim() !== "";
};

/**
 * What a tidy may do to the proposals (spec 30, D-12), checked after the wake: nothing disappears (`verifyConservation`), every
 * file that moved went to this tidy's archive unchanged and is decided long enough ago, every file that stayed is byte for byte
 * as it was (the lead may not edit a proposal while tidying), earlier archives are untouched, and the report was written.
 */
function checkProposalsTidy(pDir: string, before: string[], hashBefore: Record<string, string>, earlierNow: Record<string, string>, earlierBefore: Record<string, string>, stamp: string, now: Date): string[] {
  const problems: string[] = [];
  const label = (m: string) => `proposals: ${m}`;
  if (JSON.stringify(earlierNow) !== JSON.stringify(earlierBefore)) problems.push(label(`the agent changed an earlier archive under ${path.join(pDir, ARCHIVE_DIR)}`));
  problems.push(...verifyConservation(before, pDir, stamp).map(label));
  if (!hasReport(path.join(pDir, ARCHIVE_DIR, stamp))) problems.push(label(`${ARCHIVE_DIR}/${stamp}/${TIDY_REPORT_FILE} is missing or empty`));
  const hashNow = fingerprint(pDir);
  for (const rel of before) {
    if (rel.startsWith(`${ARCHIVE_DIR}/`)) continue; // earlier archives: checked above
    if (rel in hashNow) {
      if (hashNow[rel] !== hashBefore[rel]) problems.push(label(`${rel} was changed; a tidy may only move proposals`));
      continue;
    }
    const moved = `${ARCHIVE_DIR}/${stamp}/${rel}`;
    if (!(moved in hashNow)) continue; // reported by verifyConservation
    if (hashNow[moved] !== hashBefore[rel]) problems.push(label(`${rel} was changed while it was archived`));
    const kind = PROPOSAL_KINDS.find((k) => rel.startsWith(`${k}/`));
    if (!kind) problems.push(label(`${rel} is not a proposal and may not be archived`));
    else if (!proposalArchivable(parseProposal(kind, path.join(pDir, moved)), now)) problems.push(label(`${rel} was archived, but it is not decided more than ${PROPOSAL_KEEP_DAYS} days ago`));
  }
  return problems;
}

/** What `wakeWithRollback` needs to run one maintenance wake of an agent and undo it when it goes wrong. */
export interface RollbackWake {
  project: ResolvedProject;
  /** The agent to wake. */
  agentName: string;
  maintenanceAgent?: ResolvedAgent;
  /** Directories copied aside first and put back on any failure. */
  dirs: string[];
  /** The only directories the runtime may write (what it could read before stays readable). */
  allowDirs: string[];
  /** Directories that must come out exactly as they went in. */
  others: string[];
  /** Appended to "the agent changed <dir>, which is ..." */
  othersLabel: string;
  workDir: string;
  prompts: { systemPrompt: string; userPrompt: string };
  invoker?: Invoker;
  signal?: AbortSignal;
  /** Problems with what the wake left behind; a throw counts as a failed wake. */
  check: (result: WakeResult) => string[];
  /** A single prompt-only invocation, with no tidy overrides, filesystem grants or fallback. */
  promptOnlyReviewer?: ResolvedAgent;
  /** Runs once the wake is accepted, before the snapshot is dropped. */
  onSuccess?: () => void;
  /**
   * When true, parent directories of `allowFiles` stay out of `readDirs` (a parent `Write` deny would cover `records/`)
   * and those files are denied individually. Any other `readDir` that is an ancestor of an `allowDir` is dropped too.
   * Default false keeps a proposals review and a tidy unchanged.
   */
  fileParentsNotReadable?: boolean;
}

/** True when `parent` is a directory above `child` (not the same path). */
function isAncestor(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** The agent as a maintenance wake runs it: its own runtime and effort unless `tidy` names others; the model only from `tidy`. */
export function tidyAgent(agent: ResolvedAgent, tidy: TidySettings | undefined): ResolvedAgent {
  const runtime = tidy?.runtime ?? agent.runtime;
  const switched = runtime !== agent.runtime;
  const effort = tidy?.effort ?? (switched ? undefined : agent.effort);
  const allowWeb = agent.allowWeb ?? (switched && agent.runtime === "claude-code" && runtime === "codex" ? "none" : undefined);
  return { ...agent, runtime, model: tidy?.model, effort, allowWeb };
}

/**
 * One maintenance wake (a memory tidy, a proposals review) with all-or-nothing effect: the directories are copied aside, the
 * agent may write only `allowDirs`, the shared COMMON.md and every directory in `others` must come out unchanged, and anything
 * `check` reports puts everything back as it was. Never goes through the guard (spec 30: it has none on this path).
 */
export async function wakeWithRollback(j: RollbackWake): Promise<{ ok: true } | { ok: false; problems: string[] }> {
  requireRuntimeAccess(j.project.home);
  const { project } = j;
  // Maintenance wakes (tidy, proposals review, from-pr) never use the agent's task model: the `tidy` setting, else the runtime CLI default.
  const agent = j.promptOnlyReviewer ?? tidyAgent(j.maintenanceAgent ?? project.agents[j.agentName]!, project.tidy);
  const watched = [commonFile(project), ...(j.maintenanceAgent && j.fileParentsNotReadable ? [j.maintenanceAgent.agentMd, path.join(path.dirname(j.maintenanceAgent.agentMd), "persona.yaml")] : [])].filter((f) => fs.existsSync(f));
  const watchedBefore = watched.map((f) => fs.readFileSync(f, "utf8"));
  const othersBefore = j.others.map((d) => fingerprint(d));
  const snapshot = path.join(j.workDir, "snapshot");

  ensureProjectDirs(project);
  snapshotDirs(j.dirs, snapshot);
  const fail = (problems: string[]): { ok: false; problems: string[] } => {
    restoreDirs(j.dirs, snapshot);
    for (const [i, f] of watched.entries()) {
      if (readRegularFileNoFollow(f)?.toString("utf8") !== watchedBefore[i]) atomicWrite(f, watchedBefore[i]!);
    }
    fs.rmSync(snapshot, { recursive: true, force: true });
    return { ok: false, problems };
  };

  // The runtime may write only the directories being worked on (and read what it could read before): not the repo, outbox or shared files.
  const normal = writePolicy(project, agent);
  const fileParents = j.fileParentsNotReadable ? [] : normal.allowFiles.map((f) => path.dirname(f));
  const readDirs = [...new Set([repoDirFor(project, j.agentName), ...normal.readDirs, ...normal.allowDirs.filter((d) => !j.allowDirs.includes(d)), ...fileParents])];
  const policy: WritePolicy = {
    allowDirs: j.allowDirs,
    allowFiles: [],
    readDirs: j.fileParentsNotReadable ? readDirs.filter((d) => !j.allowDirs.some((allowed) => isAncestor(d, allowed))) : readDirs,
    deny: j.fileParentsNotReadable ? [...new Set([...normal.deny, ...normal.allowFiles])] : normal.deny,
  };

  const invoke = j.invoker ?? realInvoker;
  const result = await invoke({
    project,
    agent,
    workDir: j.workDir,
    systemPrompt: j.prompts.systemPrompt,
    userPrompt: j.prompts.userPrompt,
    timeoutSec: project.dispatcher.wake_timeout_sec,
    signal: j.signal,
    logDir: path.join(j.workDir, "log"),
    ...(j.promptOnlyReviewer
      ? { classifyOnly: true, policy: { allowDirs: [], allowFiles: [], readDirs: [], deny: [] } }
      : { policy }),
  }).catch((e: Error) => ({ ok: false, text: "", exitCode: null, timedOut: false, error: e.message }));
  if (!result.ok) return fail([`the wake-up failed: ${result.error ?? "unknown error"}`]);

  // Anything that throws from here on (a report path that is a directory, a state file that cannot be written) is a failed wake that is rolled back.
  let problems: string[] = [];
  try {
    j.others.forEach((d, i) => {
      if (JSON.stringify(fingerprint(d)) !== JSON.stringify(othersBefore[i])) problems.push(`the agent changed ${d}, which is ${j.othersLabel}`);
    });
    watched.forEach((f, i) => {
      if (readRegularFileNoFollow(f)?.toString("utf8") !== watchedBefore[i]) problems.push(`the agent changed ${f}, which a tidy may not touch`);
    });
    if (!j.promptOnlyReviewer || !problems.length) problems.push(...j.check(result));
    if (!problems.length) j.onSuccess?.();
  } catch (e) {
    problems = [...problems, `the tidy could not be checked or finished: ${(e as Error).message}`];
  }
  if (problems.length) return fail(problems);
  fs.rmSync(snapshot, { recursive: true, force: true });
  return { ok: true };
}

/** Tidy one agent's memory directory (`dir`, if it has files) and, for the lead, the project records, in one wake-up. */
async function tidyOne(o: TidyOptions, t: Omit<MemoryTarget, "dir"> & { dir: string | undefined }, stamp: string, withRecords: boolean): Promise<TidyResult> {
  const { project } = o;
  const say = o.say ?? ((s: string) => console.log(s));
  const base = { ...(t.persona ? { persona: t.persona } : {}), agent: t.agent, layer: t.layer, dir: t.dir ?? (!withRecords || liveRecordFiles(project).length || !liveProposalFiles(project).length ? recordsDir(project) : proposalsDir(project)) };
  if (t.skip) return { ...base, status: "skipped", problems: [t.skip] };
  const maintenance = !!t.persona || !Object.hasOwn(project.agents, t.agent);
  const agent = maintenance ? {
    ...maintenanceRole(project, t.agent),
    ...(t.persona ? { agentMd: path.join(personaDefinition(project,t.layer,t.agent,t.persona), "AGENT.md") } : {}),
    memory: { [t.layer]: t.dir },
    sandbox: undefined,
    canEditAgentMd: false,
  } : project.agents[t.agent]!;
  const live = t.dir ? listMemoryFiles(t.dir).filter((f) => !f.rel.startsWith(`${ARCHIVE_DIR}/`)) : [];
  const recLive = withRecords ? liveRecordFiles(project) : [];
  const propLive = withRecords ? liveProposalFiles(project) : [];
  const memPart = live.length > 0;
  const recPart = recLive.length > 0;
  const propPart = propLive.length > 0;
  if (!memPart && !recPart && !propPart) {
    if (o.dryRun) say(`  ${t.agent}: skipped — no memory files`);
    return { ...base, status: "skipped", problems: ["no memory files: nothing to tidy"] };
  }

  const recDir = recordsDir(project);
  const pDir = proposalsDir(project);
  const dirs = [...memoryDirs(agent), ...(recPart ? [recDir] : []), ...(propPart ? [pDir] : [])];
  const others = dirs.filter((d) => d !== t.dir && d !== recDir && d !== pDir);
  const today = o.now?.() ?? new Date();
  const archiveDir = t.dir ? path.join(t.dir, ARCHIVE_DIR, stamp) : undefined;
  const recArchive = path.join(recDir, ARCHIVE_DIR, stamp);
  const propArchive = path.join(pDir, ARCHIVE_DIR, stamp);
  const workDir = t.persona ? path.join(tidyWorkDir(project, stamp, t.agent), "personas", t.layer, t.persona) : tidyWorkDir(project, stamp, t.agent);
  if (maintenance) assertRealChain(project.home, workDir, "Persona tidy workspace");
  // Records-only and proposals-only jobs also need a checkpoint inside the rollback snapshot.
  const stateDir = memPart ? t.dir! : recPart ? recDir : pDir;
  const state = readTidyState(stateDir);
  const repo = t.layer === "project" ? project.dir : undefined;
  const changes = repo ? projectChanges(repo, state?.head) : undefined;
  const policy = () => JSON.stringify([
    "tidy-v1", t.layer, t.agent, t.persona, repo, readPersona(agent), project.tidy,
    agent.runtime, agent.effort, agent.allowWeb,
    t.persona ? readRegularFileNoFollow(path.join(path.dirname(agent.agentMd), "persona.yaml"))?.toString() : undefined,
  ]);
  const initialPolicy = policy();
  const reportDirs = { memory: t.dir, records: recDir, proposals: pDir };
  const required: ReportScope[] = [];
  if (memPart) required.push("memory");
  if (recPart) required.push("records");
  if (propPart) required.push("proposals");
  // Keep the complete prompt for a changed target, including potential duplicates and contradictions.
  // Re-read mutable inputs after conservation checks so the agent's own edits become the new baseline.
  const checkpoint = (memory: MemoryFile[], records: MemoryFile[], proposalsLive: MemoryFile[], reports: ReportScope[]) => {
    const dir = memory.length ? t.dir! : records.length ? recDir : proposalsLive.length ? pDir : stateDir;
    const { missing, exists } = memory.length ? scanReferences(dir, repo) : { missing: [], exists: new Map<string, boolean>() };
    const proposals = proposalsLive.length ? proposalsContext(project, propArchive, proposalsLive, today) : undefined;
    const digest = crypto.createHash("sha256").update(JSON.stringify([
      initialPolicy, changes?.head, missing, reports,
      fileHashes(dir, memory), fileHashes(recDir, records), fileHashes(pDir, proposalsLive),
      proposals?.entries.filter(e => e.eligible).map(e => e.rel),
    ])).digest("hex");
    return { dir, digest, missing, exists, proposals };
  };
  const reports = Array.isArray(state?.reports) ? state.reports : [];
  const { digest, missing, exists, proposals } = checkpoint(live, recLive, propLive, reports);
  const archive = state?.archive;
  const unchanged = !o.full && state?.digest === digest && state.head === changes?.head &&
    archive && STAMP_RE.test(archive) && required.every(scope => reports.includes(scope)) &&
    reports.every(scope => {
      const dir = reportDirs[scope];
      return dir && hasReport(path.join(dir, ARCHIVE_DIR, archive));
    });
  if (o.dryRun) {
    say(`  ${t.agent}${t.persona ? "/" + t.persona : ""}: ${unchanged ? "skipped — unchanged" : o.full ? "full tidy" : "candidate — changed or no checkpoint"}`);
    return { ...base, status: "dry-run", problems: [] };
  }
  if (unchanged) return { ...base, status: "skipped", problems: ["unchanged since last tidy"] };
  const collision = [memPart && archiveDir, recPart && recArchive, propPart && propArchive].find(d => d && fs.existsSync(d));
  if (collision) return { ...base, status: "failed", problems: [`Archive already exists: ${collision}`] };
  const before = t.dir && memPart ? listMemoryFiles(t.dir).map((f) => f.rel) : [];
  const recBefore = recPart ? listMemoryFiles(recDir).map((f) => f.rel) : [];
  const propBefore = propPart ? listMemoryFiles(pDir).map((f) => f.rel) : [];
  const propHashBefore = propPart ? fingerprint(pDir) : {};
  const archivesBefore = { mem: t.dir && memPart ? earlierArchives(t.dir, stamp) : {}, rec: recPart ? earlierArchives(recDir, stamp) : {}, prop: propPart ? earlierArchives(pDir, stamp) : {} };
  const index = t.dir && fs.existsSync(path.join(t.dir, "MEMORY.md")) ? fs.readFileSync(path.join(t.dir, "MEMORY.md"), "utf8") : "";
  const prompts = buildTidyPrompts(agent, {
    layer: t.layer,
    ...(memPart ? { dir: t.dir, archiveDir } : {}),
    files: live,
    index,
    changes: memPart ? changes : undefined,
    missing,
    ...(recPart ? { records: recordsContext(project, recArchive, recLive) } : {}),
    proposals,
  });

  const allowDirs = [...(memPart && t.dir ? [t.dir] : []), ...(recPart ? [recDir] : []), ...(propPart ? [pDir] : [])];
  say(`tidying ${t.layer} memory of ${t.agent}${t.persona ? `/${t.persona}` : ""} (${live.length} file(s)${recPart ? `, ${recLive.length} project record file(s)` : ""}${propPart ? `, ${propLive.length} proposal file(s)` : ""}) …`);
  const woke = await wakeWithRollback({
    project,
    agentName: t.agent,
    maintenanceAgent: agent,
    fileParentsNotReadable: !!t.persona,
    dirs,
    allowDirs,
    others,
    othersLabel: `not the ${t.layer} memory being tidied`,
    workDir,
    prompts,
    invoker: o.invoker,
    signal: o.signal,
    check: () => {
      const problems: string[] = [];
      if (memPart && t.dir && archiveDir) {
        if (maintenance) {
          assertRealChain(project.home, t.dir, "Persona memory");
          assertMemoryTree(t.dir);
        }
        if (JSON.stringify(earlierArchives(t.dir, stamp)) !== JSON.stringify(archivesBefore.mem)) problems.push(`the agent changed an earlier archive under ${path.join(t.dir, ARCHIVE_DIR)}`);
        problems.push(...verifyConservation(before, t.dir, stamp));
        if (!hasReport(archiveDir)) problems.push(`${ARCHIVE_DIR}/${stamp}/${TIDY_REPORT_FILE} is missing or empty`);
      }
      if (recPart) {
        if (JSON.stringify(earlierArchives(recDir, stamp)) !== JSON.stringify(archivesBefore.rec)) problems.push(`project records: the agent changed an earlier archive under ${path.join(recDir, ARCHIVE_DIR)}`);
        problems.push(...verifyConservation(recBefore, recDir, stamp).map((p) => `project records: ${p}`));
        if (!hasReport(recArchive)) problems.push(`project records: ${ARCHIVE_DIR}/${stamp}/${TIDY_REPORT_FILE} is missing or empty`);
      }
      if (propPart) problems.push(...checkProposalsTidy(pDir, propBefore, propHashBefore, earlierArchives(pDir, stamp), archivesBefore.prop, stamp, today));
      return problems;
    },
    onSuccess: () => {
      if (o.signal?.aborted || policy() !== initialPolicy || (repo && projectChanges(repo).head !== changes?.head)) {
        throw new Error("Tidy interrupted or project context changed during wake");
      }
      const after = checkpoint(
        memPart ? listMemoryFiles(stateDir).filter(f => !f.rel.startsWith(`${ARCHIVE_DIR}/`)) : [],
        recPart ? liveRecordFiles(project) : [],
        propPart ? liveProposalFiles(project) : [],
        required,
      );
      // Compare only surviving references. A tidy may move or remove references itself.
      for (const [file, present] of after.exists) {
        if (exists.has(file) && exists.get(file) !== present) throw new Error("Referenced path changed during tidy: " + file);
      }
      writeTidyState(after.dir, { digest: after.digest, reports: required, head: changes?.head, at: (o.now?.() ?? new Date()).toISOString(), archive: stamp });
    },
  });
  const parts = { ...(recPart ? { recordsDir: recDir } : {}), ...(propPart ? { proposalsDir: pDir } : {}) };
  if (!woke.ok) return { ...base, status: "failed", ...parts, problems: woke.problems };
  return { ...base, status: "tidied", archive: stamp, ...parts, problems: [] };
}

// Project locks do not serialize two projects sharing the same global archive.
function lockGlobalMemory(project: ResolvedProject) {
  const root = path.join(project.home, ".global-tidy");
  assertRealChain(project.home, path.join(root, "locks"), "Global tidy lock");
  return acquireProjectLock(root, "tidy-" + crypto.randomUUID(), { exclusive: true });
}

/** Tidy the memory of the chosen agents, one after another. Only ever called by a person (`agent-lyceum tidy`). */
export async function tidyMemory(o: TidyOptions): Promise<TidyResult[]> {
  const lease = o.layer === "global" && !o.dryRun ? lockGlobalMemory(o.project) : undefined;
  try {
    return await tidyTargets(o);
  } finally {
    lease?.release();
  }
}

async function tidyTargets(o: TidyOptions): Promise<TidyResult[]> {
  const say = o.say ?? ((s: string) => console.log(s));
  let pending = false;
  const stamp = tidyStamp(o.now?.()); // one per tidy, for every agent
  // Before the lead tidies the records, decisions that runs reported become records, so the tidy can merge them with what is there.
  if (recordsInScope(o)) {
    for (const s of promotionSkips(o.project)) say(`skipped ${s.file}: ${s.reason}`);
    if (o.dryRun) {
      const todo = listPromotable(o.project);
      pending = todo.length > 0;
      if (todo.length) say(`decisions to promote into the project records: ${todo.map((e) => e.id).join(", ")}`);
    } else {
      const ids = promoteDecisions(o.project, stamp);
      if (ids.length) say(`promoted ${ids.length} decision(s) into the project records: ${ids.join(", ")}`);
    }
  }
  const withRecords = recordsInScope(o) && (liveRecordFiles(o.project).length > 0 || liveProposalFiles(o.project).length > 0);
  const lead = o.project.lead;
  let targets: MemoryTarget[];
  try {
    targets = targetsFor(o.project, { layer: o.layer, agent: o.agent, persona: o.persona });
  } catch (e) {
    // `--agent <lead>` with no project memory directory is fine when there are records to tidy.
    if (!(withRecords && !o.persona && o.agent === lead && o.project.agents[lead])) throw e;
    targets = [];
  }
  const results: TidyResult[] = [];
  const jobs: (Omit<MemoryTarget, "dir"> & { dir: string | undefined })[] = targets.map((t) => ({ ...t }));
  if (withRecords && !jobs.some((j) => j.agent === lead && !j.persona)) jobs.push({ agent: lead, layer: o.layer, dir: undefined });
  for (const j of jobs) {
    if (j.skip || (j.persona && j.dir && !memoryStats(j.dir).files)) {
      const reason = j.skip ?? "no memory files: nothing to tidy";
      if (o.dryRun) say(`${j.agent}${j.persona ? `/${j.persona}` : ""} (${j.layer}): skipped — ${reason}`);
      results.push({ ...j, dir: j.dir!, status: "skipped", problems: [reason] });
      continue;
    }
    if (o.dryRun) {
      if (j.dir) describeTarget(j as MemoryTarget, o.project, say);
      if (withRecords && j.agent === lead && !j.persona) {
        describeRecords(o.project, say);
        const n = liveProposalFiles(o.project).length;
        if (n) say(`proposals ${proposalsDir(o.project)}: ${n} file(s)`);
      }
      if (pending && j.agent === lead && !j.persona) {
        say(`  ${lead}: candidate — pending decisions`);
        results.push({ ...j, dir: j.dir ?? recordsDir(o.project), status: "dry-run", problems: [] });
        continue;
      }
    }
    const r = await tidyOne(o, j, stamp, withRecords && j.agent === lead && !j.persona);
    results.push(r);
    if (o.signal?.aborted) break;
  }
  return results;
}

export interface RestoreResult {
  restored: string[];
  skipped: { rel: string; reason: string }[];
  /** The same for the project records archive of that stamp, when the lead's undo found one. */
  records?: { restored: string[]; skipped: { rel: string; reason: string }[] };
  /** The same for the proposals archive of that stamp. */
  proposals?: { restored: string[]; skipped: { rel: string; reason: string }[] };
  /** The decisions that tidy had turned into records, taken back out (a file changed since is kept). */
  promoted?: { removed: string[]; kept: { rel: string; reason: string }[] };
}

function titleOf(file: string, rel: string): string {
  const text = fs.readFileSync(file, "utf8");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const name = fm ? /^name:\s*(.+)$/m.exec(fm[1] ?? "")?.[1]?.trim() : undefined;
  if (name) return name;
  const h = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
  return h || path.basename(rel, path.extname(rel));
}

function pruneEmpty(dir: string, stop: string): void {
  for (let d = dir; d !== stop && d.startsWith(stop + path.sep); d = path.dirname(d)) {
    if (fs.readdirSync(d).length) break;
    fs.rmdirSync(d);
  }
}

/** Move the files of `archive` back under `dir`. Nothing that exists now is overwritten. */
function moveBack(dir: string, archive: string): { restored: string[]; skipped: { rel: string; reason: string }[] } {
  const restored: string[] = [];
  const skipped: { rel: string; reason: string }[] = [];
  for (const f of listMemoryFiles(archive).filter((f) => f.rel !== TIDY_REPORT_FILE)) {
    const from = path.join(archive, f.rel);
    const to = path.join(dir, f.rel);
    if (fs.existsSync(to)) {
      skipped.push({ rel: f.rel, reason: "a file with this name exists now; it was not overwritten" });
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    pruneEmpty(path.dirname(from), archive);
    restored.push(f.rel);
  }
  return { restored, skipped };
}

/**
 * Move the files of one tidy's archive back to where they were. Nothing that exists now is overwritten.
 * For the lead on the project layer this covers the project records archive of the same stamp too; either archive may be the only one.
 */
export function restoreMemory(o: { project: ResolvedProject; agent: string; persona?: string; layer: Layer; stamp: string }): RestoreResult {
  const lease = o.layer === "global" ? lockGlobalMemory(o.project) : undefined;
  try {
    return restoreTarget(o);
  } finally {
    lease?.release();
  }
}

function restoreTarget(o: Parameters<typeof restoreMemory>[0]): RestoreResult {
  if (!STAMP_RE.test(o.stamp)) throw new Error(`"${o.stamp}" is not an archive stamp (expected something like 20261008T031500Z).`);
  const isLead = o.persona === undefined && o.layer === "project" && o.agent === o.project.lead;
  const recDir = recordsDir(o.project);
  const recArchive = path.join(recDir, ARCHIVE_DIR, o.stamp);
  const recHas = isLead && isPlainDir(recDir) && fs.existsSync(recArchive);
  const pDir = proposalsDir(o.project);
  const propArchive = path.join(pDir, ARCHIVE_DIR, o.stamp);
  const propHas = isLead && isPlainDir(pDir) && fs.existsSync(propArchive);
  let dir: string | undefined;
  try {
    const target = targetsFor(o.project, { layer: o.layer, agent: o.agent, persona: o.persona }).find(t => t.persona === o.persona);
    if (!target || target.skip) throw new Error(target?.skip ?? "Specify --persona for a persona memory archive");
    dir = target.dir;
  } catch (e) {
    if (!(isLead && o.project.agents[o.agent])) throw e;
  }
  const archive = dir ? path.join(dir, ARCHIVE_DIR, o.stamp) : undefined;
  const memHas = !!archive && fs.existsSync(archive);
  const promoted = isLead ? undoPromoted(o.project, o.stamp) : undefined;
  const promotedAny = !!promoted && (promoted.removed.length > 0 || promoted.kept.length > 0);
  if (!memHas && !recHas && !propHas && !promotedAny) {
    const recs = isLead ? `${dir ? "; project records archives: " : " Project records archives: "}${listArchives(recDir).join(", ") || "(none)"}` : "";
    throw new Error(`No archive ${o.stamp} for ${o.agent} (${o.layer}).${dir ? ` Archives: ${listArchives(dir).join(", ") || "(none)"}` : ""}${recs}.`);
  }

  const mem = dir && memHas ? moveBack(dir, archive!) : { restored: [], skipped: [] };
  if (dir && memHas) {
    const indexFile = path.join(dir, "MEMORY.md");
    const index = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, "utf8") : "";
    const add = mem.restored.filter((rel) => rel.endsWith(".md") && !index.includes(rel)).map((rel) => `- [${titleOf(path.join(dir, rel), rel)}](${rel}) — restored from tidy ${o.stamp}`);
    if (add.length) atomicWrite(indexFile, `${index.replace(/\n*$/, index ? "\n" : "")}${add.join("\n")}\n`);
  }
  return { ...mem, ...(recHas ? { records: moveBack(recDir, recArchive) } : {}), ...(propHas ? { proposals: moveBack(pDir, propArchive) } : {}), ...(promotedAny ? { promoted } : {}) };
}

/** The stamps of the archives in a memory directory, oldest first. */
export function listArchives(dir: string): string[] {
  try {
    return fs.readdirSync(path.join(dir, ARCHIVE_DIR)).filter((n) => STAMP_RE.test(n)).sort();
  } catch {
    return [];
  }
}

export const ADVICE_COMMITS = 50;

export interface TidyAdvice {
  agent: string;
  reason: string;
}

/** Hints only: project memory whose index is larger than what an agent is shown, or whose baseline is far behind. Never acts. */
export function tidyAdvice(project: ResolvedProject): TidyAdvice[] {
  const out: TidyAdvice[] = [];
  // One report walks every target. The repo check and each baseline count are shared; the text stays the same.
  let repo: boolean | undefined;
  const counts = new Map<string, number>();
  const inRepo = (): boolean => {
    if (repo === undefined) repo = fs.existsSync(project.dir) && isGitRepo(project.dir);
    return repo;
  };
  const commitsSince = (since: string): number => {
    const cached = counts.get(since);
    if (cached !== undefined) return cached;
    const n = Number(tryGit(project.dir, ["rev-list", "--count", `${since}..HEAD`]));
    counts.set(since, n);
    return n;
  };
  for (const agent of Object.values(project.agents)) {
    const dir = agent.memory.project;
    if (!dir || !fs.existsSync(dir)) continue;
    const s = memoryStats(dir);
    if (s.indexBytes > MEMORY_INDEX_LIMIT) {
      out.push({ agent: agent.name, reason: `MEMORY.md is ${s.indexBytes} bytes, more than the ${MEMORY_INDEX_LIMIT} an agent is shown` });
      continue;
    }
    const since = readTidyState(dir)?.head;
    if (!since || !inRepo()) continue;
    const n = commitsSince(since);
    if (Number.isFinite(n) && n >= ADVICE_COMMITS) out.push({ agent: agent.name, reason: `${n} commits since the last tidy` });
  }
  for (const kind of RECORD_KINDS) {
    const bytes = activeRecordsBytes(project, kind);
    if (bytes > RECORDS_BUDGET) out.push({ agent: project.lead, reason: `active ${kind} records are ${bytes} bytes, more than the ${RECORDS_BUDGET} an agent is shown (\`done\` is refused while over)` });
  }
  return out;
}
