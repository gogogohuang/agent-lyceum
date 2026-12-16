import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./fs-util.js";
import type { ResolvedProject } from "./config.js";
import { deliverOnce, readMessageNoFollow } from "./mailbox.js";
import { attemptOutboxDir, listAttempts, type AttemptRecord, type RouteJournal } from "./message-store.js";
import { reviewTaskMail } from "./prompt.js";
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
