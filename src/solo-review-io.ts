import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./fs-util.js";
import { attemptOutboxDir, listAttempts, mailDir, type AttemptRecord } from "./message-store.js";

/**
 * The attempt of a claim whose folder may hold the reviewer's verdict: the one that is `output_ready` or `committed`.
 * `finishAttempt` marks every failed or interrupted attempt `failed`, so more than one means the store is broken.
 */
export function winningAttempt(runDir: string, claimId: string): AttemptRecord | undefined {
  const won = listAttempts(runDir).filter((a) => a.claim_id === claimId && (a.status === "output_ready" || a.status === "committed"));
  if (won.length > 1) throw new Error(`claim ${claimId} has more than one successful attempt (${won.map((a) => a.id).join(", ")}); the run's mail store is inconsistent`);
  return won[0];
}

const attemptsDir = (runDir: string) => path.join(mailDir(runDir), "attempts");
/** Where the files a snapshot saw are kept, by content hash, so a changed or removed file can be put back after a crash too. */
const blobDir = (runDir: string) => path.join(runDir, "guard", "reviewer-outbox-blobs");
const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** Every regular file under `mail/attempts/*\/outbox`, absolute. */
function attemptOutboxFiles(runDir: string): string[] {
  const root = attemptsDir(runDir);
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const box = attemptOutboxDir(runDir, e.name);
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(box, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of names) out.push(path.join(box, f.name));
  }
  return out.sort();
}

/**
 * Hashes of every file in the run's attempt outboxes (path → sha256), taken before a reviewer wake. Each file's content is kept
 * under `guard/` by hash, so `revertStaleReviewerDirs` can put a changed or removed file back.
 */
export function snapshotReviewerDirs(runDir: string): Map<string, string> {
  const before = new Map<string, string>();
  for (const file of attemptOutboxFiles(runDir)) {
    const st = fs.lstatSync(file);
    if (!st.isFile()) continue;
    const data = fs.readFileSync(file);
    const hash = sha256(data);
    const blob = path.join(blobDir(runDir), hash);
    if (!fs.existsSync(blob)) atomicWrite(blob, data);
    before.set(file, hash);
  }
  return before;
}

/**
 * Undo what changed in the run's attempt outboxes since `before`, except in attempt `keep` (an attempt id; "" keeps none):
 * a new file is removed, a changed or removed one is restored. Returns the paths it touched.
 */
export function revertStaleReviewerDirs(runDir: string, keep: string, before: Map<string, string>): string[] {
  const kept = keep ? attemptOutboxDir(runDir, keep) + path.sep : undefined;
  const mine = (file: string) => kept !== undefined && file.startsWith(kept);
  const touched: string[] = [];
  for (const file of attemptOutboxFiles(runDir)) {
    if (mine(file)) continue;
    const want = before.get(file);
    const st = fs.lstatSync(file);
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
    if (mine(file) || fs.existsSync(file)) continue;
    restore(runDir, file, hash);
    touched.push(file);
  }
  return touched.sort();
}

function restore(runDir: string, file: string, hash: string): void {
  const blob = path.join(blobDir(runDir), hash);
  if (!fs.existsSync(blob)) throw new Error(`cannot restore ${file}: its saved copy ${blob} is missing`);
  atomicWrite(file, fs.readFileSync(blob));
}
