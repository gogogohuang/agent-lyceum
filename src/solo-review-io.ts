import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./fs-util.js";
import type { ResolvedProject } from "./config.js";
import { deliverOnce, readMessageNoFollow } from "./mailbox.js";
import { attemptOutboxDir, deterministicId, listAttempts, mailDir, type AttemptRecord, type ClaimRecord, type RouteJournal } from "./message-store.js";
import { runStamp } from "./guard.js";
import { reviewTaskMail } from "./prompt.js";
import { prefixOf, proposalStatusOf } from "./proposals.js";
import { classifyReviewerMail, type ReviewReport, type ReviewVerdict } from "./solo-review.js";

/**
 * The attempt of a claim whose folder may hold the reviewer's verdict: the one that is `output_ready` or `committed`.
 * `finishAttempt` marks every failed or interrupted attempt `failed`, so more than one means the store is broken.
 */
export function winningAttempt(runDir: string, claimId: string): AttemptRecord | undefined {
  const won = listAttempts(runDir).filter((a) => a.claim_id === claimId && (a.status === "output_ready" || a.status === "committed"));
  if (won.length > 1) throw new Error(`claim ${claimId} has more than one successful attempt (${won.map((a) => a.id).join(", ")}); the run's mail store is inconsistent`);
  return won[0];
}

/** Where the files a snapshot saw are kept, by content hash, so a changed or removed file can be put back after a crash too. */
const blobDir = (runDir: string) => path.join(runDir, "guard", "reviewer-outbox-blobs");
const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");
/** The snapshot value of an entry that is not a regular file (a folder, a link): it was there before, so it is left alone. */
const NOT_A_FILE = "not-a-file";

/** Which folders a reviewer wake is held to: the reviewer's own attempt outboxes and its shared outbox. */
export interface ReviewerScope {
  reviewer: string;
  /** `outboxDir(project, reviewer)` without an attempt: nothing the reviewer writes there may survive its wake. */
  sharedOutbox: string;
}

/** The folders a scope covers: every attempt outbox of the reviewer (by attempt record; other agents' are never touched), and its shared outbox. */
function scopeDirs(runDir: string, scope: ReviewerScope): string[] {
  const own = listAttempts(runDir).filter((a) => a.agent === scope.reviewer).map((a) => attemptOutboxDir(runDir, a.id));
  return [...own, scope.sharedOutbox];
}

/** The entries directly inside `dirs`, absolute; a folder that does not exist has none. */
function entriesIn(dirs: string[]): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) out.push(path.join(dir, n));
  }
  return out.sort();
}

/** lstat that reads a path removed since it was listed as missing. */
function lstatIfThere(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * What the reviewer's folders hold before its wake (path → sha256), taken before the first attempt. Each file's content is kept
 * under `guard/` by hash, so `revertStaleReviewerDirs` can put a changed or removed file back.
 */
export function snapshotReviewerDirs(runDir: string, scope: ReviewerScope): Map<string, string> {
  const before = new Map<string, string>();
  for (const file of entriesIn(scopeDirs(runDir, scope))) {
    const st = lstatIfThere(file);
    if (!st) continue;
    if (!st.isFile()) {
      before.set(file, NOT_A_FILE);
      continue;
    }
    const data = fs.readFileSync(file);
    const hash = sha256(data);
    const blob = path.join(blobDir(runDir), hash);
    if (!fs.existsSync(blob)) atomicWrite(blob, data);
    before.set(file, hash);
  }
  return before;
}

/**
 * Undo what changed in the reviewer's folders since `before`, except in attempt `keep` (an attempt id; "" keeps none): a new
 * entry is removed, a changed or removed file is restored; an entry that was not a file before is left as it is.
 * Returns the paths it touched.
 */
export function revertStaleReviewerDirs(runDir: string, keep: string, before: Map<string, string>, scope: ReviewerScope): string[] {
  const kept = keep ? attemptOutboxDir(runDir, keep) + path.sep : undefined;
  const mine = (file: string) => kept !== undefined && file.startsWith(kept);
  const touched: string[] = [];
  for (const file of entriesIn(scopeDirs(runDir, scope))) {
    if (mine(file)) continue;
    const want = before.get(file);
    if (want === NOT_A_FILE) continue;
    const st = lstatIfThere(file);
    if (!st) continue; // gone since it was listed: the loop over `before` below puts it back if it was there
    if (want === undefined || !st.isFile()) {
      fs.rmSync(file, { recursive: true, force: true });
      if (want !== undefined) restore(runDir, file, want);
      touched.push(file);
    } else if (sha256(fs.readFileSync(file)) !== want) {
      restore(runDir, file, want);
      touched.push(file);
    }
  }
  for (const [file, hash] of before) {
    if (hash === NOT_A_FILE || mine(file) || lstatIfThere(file)) continue;
    restore(runDir, file, hash);
    touched.push(file);
  }
  return [...new Set(touched)].sort();
}

function restore(runDir: string, file: string, hash: string): void {
  const blob = path.join(blobDir(runDir), hash);
  if (!fs.existsSync(blob)) throw new Error(`cannot restore ${file}: its saved copy ${blob} is missing`);
  atomicWrite(file, fs.readFileSync(blob));
}

/**
 * The reviewer's verdict for a claim, read only from the winning attempt's own outbox. With more than one qualifying reply the
 * first by file name wins, so a resume reads the same one. No winning attempt, or no qualifying reply, is `none`.
 */
export function readVerdict(
  runDir: string,
  claimId: string,
  implementer: string,
): { kind: "verdict"; verdict: ReviewVerdict; reply: { subject: string; body: string } } | { kind: "none" } {
  const won = winningAttempt(runDir, claimId);
  if (!won) return { kind: "none" };
  const dir = attemptOutboxDir(runDir, won.id);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { kind: "none" };
  }
  for (const name of names.filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort()) {
    let msg: ReturnType<typeof readMessageNoFollow>;
    try {
      msg = readMessageNoFollow(path.join(dir, name));
    } catch {
      continue;
    }
    const m = msg.meta as unknown as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const c = classifyReviewerMail({ type: str(m.type) ?? "", to: str(m.to), verdict: str(m.verdict), body: msg.body, implementer });
    if (c.kind === "verdict") return { kind: "verdict", verdict: c.verdict, reply: { subject: str(m.subject) ?? "", body: msg.body } };
  }
  return { kind: "none" };
}

/** The deterministic id of one piece of review mail: the same stage, purpose and attempt always give the same key. */
export function reviewKey(stage: { source: string; n: number }, purpose: "task" | "reply" | "nudge" | "changes", attempt?: string): string {
  const base = `review:${stage.source}:${stage.n}:${purpose}`;
  return attempt === undefined ? base : `${base}:${attempt}`;
}

/** The key of the mail a review turn waits on: its own "task", or for a nudge-born turn the nudge sent from the silent turn before it. */
export function reviewMailKey(stage: { source: string; n: number; nudged?: true }): string {
  return stage.nudged ? reviewKey({ source: stage.source, n: stage.n - 1 }, "nudge") : reviewKey(stage, "task");
}

/**
 * The reviewer's claim that handled this turn's mail and finished (`output_ready` or `committed`), newest first; its winning
 * attempt holds the verdict. None while the mail is unread, or when the wake that took it failed or was cancelled (`abandoned`).
 */
export function reviewClaim(runDir: string, reviewer: string, stage: { source: string; n: number; nudged?: true }): string | undefined {
  const id = deterministicId(reviewMailKey(stage), reviewer);
  const dir = path.join(mailDir(runDir), "claims");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return undefined;
  }
  let best: ClaimRecord | undefined;
  for (const name of names) {
    let c: ClaimRecord;
    try {
      c = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as ClaimRecord;
    } catch {
      continue;
    }
    if (c.agent !== reviewer || !c.message_ids.includes(id) || (c.status !== "output_ready" && c.status !== "committed")) continue;
    if (!best || c.created > best.created) best = c;
  }
  return best?.id;
}

/**
 * Move a done the review took over out of the outbox, into `<runDir>/mail/parked-done/`. The name carries the done's source id,
 * so a byte-identical done sent again after a send-back does not collide. A file that is already gone is skipped (a replay).
 */
export function parkDone(runDir: string, file: string, source: string): string {
  const dest = path.join(runDir, "mail", "parked-done", `${source}-${path.basename(file)}`);
  if (!fs.existsSync(file)) return dest;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
  return dest;
}

/** The review task (or a nudge) for one turn of the review, delivered at most once under its `reviewKey`. */
export function sendReviewTask(
  project: ResolvedProject,
  journal: RouteJournal,
  stage: { source: string; n: number },
  purpose: "task" | "nudge",
  input: { reviewer: string; implementer: string; report: ReviewReport; base?: string; taskFile: string; nudge?: { n: number; max: number } },
): void {
  const mail = reviewTaskMail({ implementer: input.implementer, report: input.report, base: input.base, head: input.report.head, taskFile: input.taskFile, nudge: input.nudge });
  deliverOnce(project, journal, reviewKey(stage, purpose), { from: "dispatcher", to: input.reviewer, type: "task", read_only: true, subject: mail.subject, body: mail.body });
}

// ---- the proposals tree before a reviewer wake (spec 31.9 rule 6, D-15) ----

const baselineDir = (runDir: string) => path.join(runDir, "guard", "proposals-baseline");
/**
 * Written last, holding the baseline's stamp (a run-id timestamp) and the project's other runs that were live then: a baseline
 * without it was cut short and is never restored.
 */
const baselineMark = (runDir: string) => path.join(runDir, "guard", "proposals-baseline.complete");

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The guard's rule: a proposals tree reached through a linked parent folder is not watched, so it is not saved or written either. */
const linkedRoot = (root: string) => isLink(root) || isLink(path.dirname(root)) || isLink(path.dirname(path.dirname(root)));

/** Regular files under `root`, relative; links and other entries are not followed or kept. */
function filesUnder(root: string, rel = ""): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...filesUnder(root, r));
    else if (e.isFile()) out.push(r);
  }
  return out.sort();
}

function readIfFile(file: string): Buffer | undefined {
  try {
    return fs.lstatSync(file).isFile() ? fs.readFileSync(file) : undefined;
  } catch {
    return undefined;
  }
}

/** Make every folder from `root` down to `dir` a real folder: a link or a file in the way is removed, never written through. */
function realDirs(root: string, dir: string): void {
  let cur = root;
  for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(cur);
    } catch {}
    if (st?.isDirectory()) continue;
    if (st) fs.rmSync(cur, { force: true });
    fs.mkdirSync(cur);
  }
}

/** Remove the folders between `dir` and `root` that are empty now. */
function pruneEmpty(root: string, dir: string): void {
  let cur = dir;
  while (cur !== root && cur.startsWith(root + path.sep)) {
    try {
      fs.rmdirSync(cur);
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}

/** What the completion marker records. */
export interface BaselineMark {
  stamp: string;
  /** Ids of the project's other runs with a live lock when the baseline was taken. */
  live: string[];
}

/**
 * Keep a copy of the proposals tree before the reviewer is woken: written to a temporary folder, renamed into place, and only
 * then marked complete with `stamp` and the other `live` runs. A crash before the guard has looked at the reviewer's batch is
 * undone from it on resume. A tree behind a linked parent folder is not copied (the guard does not watch it either).
 */
export function saveProposalBaseline(runDir: string, proposalsRoot: string, mark: Partial<BaselineMark> = {}): void {
  dropProposalBaseline(runDir);
  if (linkedRoot(proposalsRoot)) return;
  const tmp = `${baselineDir(runDir)}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  for (const rel of filesUnder(proposalsRoot)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.copyFileSync(path.join(proposalsRoot, rel), path.join(tmp, rel));
  }
  fs.renameSync(tmp, baselineDir(runDir));
  const full: BaselineMark = { stamp: mark.stamp ?? runStamp(), live: mark.live ?? [] };
  atomicWrite(baselineMark(runDir), `${JSON.stringify(full)}\n`);
}

/** Forget the baseline (the guard has judged the reviewer's batch). The mark goes first, so a half-removed baseline is never used. */
export function dropProposalBaseline(runDir: string): void {
  fs.rmSync(baselineMark(runDir), { force: true });
  fs.rmSync(baselineDir(runDir), { recursive: true, force: true });
  fs.rmSync(`${baselineDir(runDir)}.tmp`, { recursive: true, force: true });
}

const decided = (buf: Buffer | undefined) => {
  const st = buf ? proposalStatusOf(buf) : undefined;
  return st === "accepted" || st === "rejected" ? st : undefined;
};

export interface RestoreOptions {
  /** Short ids of other calls and runs whose proposals are their own (the guard's `otherPrefixes`), at the baseline's stamp. */
  foreignPrefixes?: (stamp: string) => string[];
  /**
   * True when another run of the project may have written the tree in the window (it was live at the baseline, is live now, or
   * started after the stamp). Then only files under `ownPrefix` are restored; everything else is left and reported to `left`.
   */
  othersActive?: (mark: BaselineMark) => boolean;
  /** This run's short id: the only proposals the reviewer is known to have written when others were active. */
  ownPrefix?: string;
  /** Called for each changed file that was left in place because another run may have made the change (unattributed). */
  left?: (file: string) => void;
}

function readMark(runDir: string): BaselineMark | undefined {
  let text: string;
  try {
    text = fs.readFileSync(baselineMark(runDir), "utf8").trim();
  } catch {
    return undefined;
  }
  try {
    const m = JSON.parse(text) as Partial<BaselineMark>;
    if (typeof m.stamp === "string") return { stamp: m.stamp, live: Array.isArray(m.live) ? m.live.filter((x): x is string => typeof x === "string") : [] };
  } catch {}
  return undefined;
}

/**
 * On resume: when a complete baseline is there, put this run's part of the proposals tree back to it (new files removed, changed
 * or removed ones restored), then remove the baseline. True when it was restored; an incomplete one is only removed.
 * The tree is shared by the project's runs, so, like the guard, it leaves alone:
 * - files whose short-id prefix is in `foreignPrefixes(stamp)` (other calls, and runs started after the baseline was taken);
 * - when `othersActive`, every file not under `ownPrefix` (reported to `left`, as the guard keeps such a change unattributed);
 * - a file of the baseline whose status was moved to `accepted` or `rejected` since (that is a person deciding it).
 */
export function restoreProposalBaseline(runDir: string, proposalsRoot: string, opts: RestoreOptions = {}): boolean {
  const mark = readMark(runDir);
  if (!mark) {
    dropProposalBaseline(runDir);
    return false;
  }
  const { stamp } = mark;
  const shared = opts.othersActive?.(mark) === true;
  if (linkedRoot(proposalsRoot)) {
    dropProposalBaseline(runDir);
    return false;
  }
  const base = baselineDir(runDir);
  const theirs = new Set(opts.foreignPrefixes?.(stamp) ?? []);
  const was = new Set(filesUnder(base));
  for (const rel of new Set([...was, ...filesUnder(proposalsRoot)])) {
    const prefix = prefixOf(path.basename(rel));
    if (theirs.has(prefix)) continue;
    const dest = path.join(proposalsRoot, rel);
    const before = was.has(rel) ? fs.readFileSync(path.join(base, rel)) : undefined;
    const cur = readIfFile(dest);
    if (cur && before && cur.equals(before)) continue;
    if (shared && (opts.ownPrefix === undefined || prefix !== opts.ownPrefix)) {
      opts.left?.(dest);
      continue;
    }
    const now = decided(cur);
    if (before && now && now !== decided(before)) continue;
    if (!before) {
      fs.rmSync(dest, { force: true });
      pruneEmpty(proposalsRoot, path.dirname(dest));
      continue;
    }
    realDirs(proposalsRoot, path.dirname(dest));
    fs.rmSync(dest, { recursive: true, force: true });
    atomicWrite(dest, before);
  }
  dropProposalBaseline(runDir);
  return true;
}
