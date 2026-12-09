import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite, readRegularFileBoundedStat } from "./fs-util.js";

/** Test seam: called after every durable step of routing and claim commits, so a test can "kill the process" there. */
let faultHook: ((step: string) => void) | undefined;
export function setFaultHook(fn: ((step: string) => void) | undefined): void {
  faultHook = fn;
}
export function fault(step: string): void {
  faultHook?.(step);
}

export const mailDir = (runDir: string): string => path.join(runDir, "mail");

// ---- route journal: which (source, recipient) deliveries were planned and completed ----

export interface JournalEntry {
  source: string;
  to: string;
  msg_id: string;
  /** Inbox file name chosen when the delivery was planned, so a retry writes the same file. */
  file: string;
  created: string;
  delivered: boolean;
  /** Same-role instances (spec 23): the mail waits in `inbox/<role>/pending/` for the assigner. Only written for an activated role. */
  held?: true;
  /** The lead marked it `parallel: true` (read only from here, never from the mail file). */
  parallel?: true;
  /** The instance of an activated role that sent it. */
  from?: string;
  /** The instance a dispatcher notice is about. */
  about?: string;
  /** Position of the intent among the journal's records (a line cut short by a crash does not count). */
  seq?: number;
}

/** What the journal knows about one message id: where the assigner put it, who sent it or what it is about, and its delivery line. */
export interface Ownership {
  assign?: string;
  from?: string;
  about?: string;
  intent?: { seq: number; to: string; file: string; source: string; msg_id: string };
}

/** Append-only log of deliveries. A delivery is identified by `(source, recipient)`, never by a random id. */
export class RouteJournal {
  private readonly file: string;
  private readonly entries = new Map<string, JournalEntry>();
  private readonly byMsg = new Map<string, JournalEntry>();
  private readonly byFileName = new Map<string, JournalEntry>();
  private readonly assigns = new Map<string, { slot: string; file: string; role: string }>();
  private readonly firstHeldSeq = new Map<string, number>();
  private seqNext = 0;

  constructor(runDir: string) {
    this.file = path.join(mailDir(runDir), "journal.jsonl");
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch {
      return;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        const key = `${j.source}\u0000${j.to}`;
        if (j.t === "intent") {
          this.index({
            source: j.source,
            to: j.to,
            msg_id: j.msg_id,
            file: j.file,
            created: j.created,
            delivered: false,
            ...(j.held === true ? { held: true as const } : {}),
            ...(j.parallel === true ? { parallel: true as const } : {}),
            ...(typeof j.from === "string" ? { from: j.from } : {}),
            ...(typeof j.about === "string" ? { about: j.about } : {}),
          });
        } else if (j.t === "delivered") {
          const e = this.entries.get(key);
          if (e) e.delivered = true;
        } else if (j.t === "assign" && typeof j.msg_id === "string" && typeof j.slot === "string") {
          this.assigns.set(j.msg_id, { slot: j.slot, file: String(j.file), role: String(j.role) });
        }
      } catch {
        /* a line cut short by a crash: ignore it */
      }
    }
  }

  /** Enter an intent in every index; `seq` is its position among the records read or appended. */
  private index(e: JournalEntry): JournalEntry {
    e.seq = this.seqNext++;
    this.entries.set(`${e.source}\u0000${e.to}`, e);
    this.byMsg.set(e.msg_id, e);
    this.byFileName.set(e.file, e);
    if (e.held && !this.firstHeldSeq.has(e.to)) this.firstHeldSeq.set(e.to, e.seq);
    return e;
  }

  get(source: string, to: string): JournalEntry | undefined {
    return this.entries.get(`${source}\u0000${to}`);
  }

  /** Read-only: a journaled delivery to `to` whose source ends with `suffix` (a replayed line cut short never counts). */
  hasSourceSuffix(suffix: string, to: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.to === to && entry.source.endsWith(suffix)) return true;
    }
    return false;
  }

  /** Intents to `to` whose source ends with `suffix`, in journal order. A torn tail never counts. */
  intentsEnding(suffix: string, to: string): JournalEntry[] {
    const found: JournalEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.to === to && entry.source.endsWith(suffix)) found.push(entry);
    }
    return found;
  }

  private append(obj: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const fd = fs.openSync(this.file, "a+");
    try {
      let text = `${JSON.stringify(obj)}\n`;
      // A crash or a short write can leave the last line without its newline; appending straight after it would glue the two into one
      // unreadable line. The real tail is read on every append (one byte), so no cached check can go stale, even with another writer.
      const size = fs.fstatSync(fd).size;
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) text = `\n${text}`;
      }
      const bytes = Buffer.from(text);
      const written = fs.writeSync(fd, bytes);
      if (written < bytes.length) throw new Error(`Short write to ${this.file}: ${written} of ${bytes.length} bytes (disk full?). Resume the run after freeing space.`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  intent(e: Omit<JournalEntry, "delivered" | "seq">): JournalEntry {
    this.append({ t: "intent", ...e });
    return this.index({ ...e, delivered: false });
  }

  /** The assigner's decision for a held mail, made durable before the file moves (spec 23.7.2). */
  assign(a: { msg_id: string; file: string; role: string; slot: string }): void {
    this.append({ t: "assign", ...a });
    this.assigns.set(a.msg_id, { slot: a.slot, file: a.file, role: a.role });
  }

  assigned(msgId: string): { slot: string; file: string; role: string } | undefined {
    return this.assigns.get(msgId);
  }

  byFile(file: string): JournalEntry | undefined {
    return this.byFileName.get(file);
  }

  /** Position of the first held intent addressed to `name`; undefined when there is none. */
  firstHeld(name: string): number | undefined {
    return this.firstHeldSeq.get(name);
  }

  ownership(msgId: string): Ownership | undefined {
    const intent = this.byMsg.get(msgId);
    const assign = this.assigns.get(msgId)?.slot;
    if (!intent && assign === undefined) return undefined;
    return {
      ...(assign !== undefined ? { assign } : {}),
      ...(intent?.from ? { from: intent.from } : {}),
      ...(intent?.about ? { about: intent.about } : {}),
      ...(intent ? { intent: { seq: intent.seq as number, to: intent.to, file: intent.file, source: intent.source, msg_id: intent.msg_id } } : {}),
    };
  }

  delivered(source: string, to: string): void {
    this.append({ t: "delivered", source, to });
    const e = this.entries.get(`${source}\u0000${to}`);
    if (e) e.delivered = true;
  }
}

/** Stable id of one outbox file instance. `mtimeMs` is the raw stat value; rounding stays here so every caller matches. */
export function sourceIdFrom(sender: string, basename: string, mtimeMs: number, bytes: Buffer): string {
  return crypto
    .createHash("sha256")
    .update(`${sender}\0${basename}\0${Math.round(mtimeMs)}\0`)
    .update(bytes)
    .digest("hex")
    .slice(0, 16);
}

/** Stable id of one outbox file instance: who wrote it, its name, when, and what it said. */
export function sourceIdOf(sender: string, file: string): string {
  const st = fs.statSync(file);
  return sourceIdFrom(sender, path.basename(file), st.mtimeMs, fs.readFileSync(file));
}

export function deterministicId(sourceKey: string, to: string): string {
  return crypto.createHash("sha256").update(`${sourceKey}\0${to}`).digest("hex").slice(0, 8);
}

// ---- input claims: the inbox mail a wake-up is working on ----

export type ClaimStatus = "claimed" | "output_ready" | "committed" | "abandoned";

export interface ClaimRecord {
  id: string;
  agent: string;
  message_ids: string[];
  files: string[];
  status: ClaimStatus;
  created: string;
  /** Set when the wake must not edit the repo. Absent on older claims, which are not read-only. */
  read_only?: true;
  /** The checkout's HEAD when the read-only wake started. */
  head?: string;
  /** Paths already dirty at the start. A read-only wake does not put these back. */
  dirty?: string[];
}

const claimFile = (runDir: string, id: string) => path.join(mailDir(runDir), "claims", `${id}.json`);

function saveClaim(runDir: string, c: ClaimRecord): void {
  atomicWrite(claimFile(runDir, c.id), JSON.stringify(c, null, 2));
}

export function loadClaim(runDir: string, id: string): ClaimRecord {
  return JSON.parse(fs.readFileSync(claimFile(runDir, id), "utf8")) as ClaimRecord;
}

/** Mark a claim read-only. `head` and `dirty` are the checkout at the start; shared mode may have neither. */
export function setClaimReadOnly(runDir: string, claimId: string, head?: string, dirty?: string[]): void {
  const c = loadClaim(runDir, claimId);
  saveClaim(runDir, { ...c, read_only: true, ...(head ? { head } : {}), ...(dirty ? { dirty } : {}) });
}

/** The latest other claim for `agent`, read from disk. The in-memory map only holds the claim being woken. */
export function previousClaim(runDir: string, agent: string, exceptId: string): ClaimRecord | undefined {
  const dir = path.join(mailDir(runDir), "claims");
  if (!fs.existsSync(dir)) return undefined;
  let best: ClaimRecord | undefined;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    let c: ClaimRecord;
    try {
      c = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as ClaimRecord;
    } catch {
      continue;
    }
    if (c.agent !== agent || c.id === exceptId) continue;
    if (!best || c.created > best.created) best = c;
  }
  return best;
}

/** Record that `agent` is about to handle these messages. They stay unread until `commitClaim`. */
export function claimMessages(runDir: string, agent: string, messages: { file: string; meta: { id: string } }[]): ClaimRecord {
  const rec: ClaimRecord = {
    id: `${Date.now().toString(36)}-${agent}-${crypto.randomBytes(3).toString("hex")}`,
    agent,
    message_ids: messages.map((m) => m.meta.id),
    files: messages.map((m) => m.file),
    status: "claimed",
    created: new Date().toISOString(),
  };
  saveClaim(runDir, rec);
  return rec;
}

/** The wake-up was stopped before it finished: its input stays unread and will be handled again. */
export function abandonClaim(runDir: string, claimId: string): void {
  const c = loadClaim(runDir, claimId);
  if (c.status === "claimed" || c.status === "output_ready") saveClaim(runDir, { ...c, status: "abandoned" });
}

/** The wake-up finished and left its output in the outbox; from here on the output is routed, not redone. */
export function markOutputReady(runDir: string, claimId: string): void {
  const c = loadClaim(runDir, claimId);
  if (c.status === "claimed") saveClaim(runDir, { ...c, status: "output_ready" });
}

function moveToRead(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const dest = path.join(path.dirname(file), "read", path.basename(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
  return true;
}

/** Mark the claim committed, then move its input to `read/`. Safe to repeat after a crash. */
export function commitClaim(runDir: string, claimId: string): void {
  const c = loadClaim(runDir, claimId);
  if (c.status !== "committed") saveClaim(runDir, { ...c, status: "committed" });
  fault("claim:marked");
  for (const f of c.files) {
    moveToRead(f);
    fault("claim:moved");
  }
}

// ---- attempts: one invocation of an agent for a claim ----

export type AttemptStatus = "started" | "output_ready" | "committed" | "failed";

export interface AttemptRecord {
  /** `<claim id>-a<n>` */
  id: string;
  claim_id: string;
  agent: string;
  n: number;
  status: AttemptStatus;
  started_at: string;
  finished_at?: string;
  error?: string;
  /** Outbox files set aside because this attempt did not succeed. */
  parked?: string[];
}

const attemptFile = (runDir: string, id: string) => path.join(mailDir(runDir), "attempts", `${id}.json`);
export const attemptLogDir = (runDir: string, id: string): string => path.join(mailDir(runDir), "attempts", id, "log");
export const attemptOutboxDir = (runDir: string, id: string): string => path.join(mailDir(runDir), "attempts", id, "outbox");

function saveAttempt(runDir: string, a: AttemptRecord): void {
  atomicWrite(attemptFile(runDir, a.id), JSON.stringify(a, null, 2));
}

export function loadAttempt(runDir: string, id: string): AttemptRecord {
  return JSON.parse(fs.readFileSync(attemptFile(runDir, id), "utf8")) as AttemptRecord;
}

export function listAttempts(runDir: string): AttemptRecord[] {
  const dir = path.join(mailDir(runDir), "attempts");
  if (!fs.existsSync(dir)) return [];
  const out: AttemptRecord[] = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as AttemptRecord);
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * One more than the highest number any entry under `attempts/` already uses for this claim. Only names count (a damaged JSON or a
 * bare folder still holds its number), because a new attempt's paths come from the name and a rename would overwrite them.
 */
function nextAttemptNumber(runDir: string, claimId: string): number {
  const dir = path.join(mailDir(runDir), "attempts");
  const re = new RegExp(`^${claimId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-a(\\d+)(\\.json)?$`);
  let max = 0;
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const m = re.exec(name);
      const used = m ? Number(m[1]) : 0;
      if (Number.isSafeInteger(used) && used > max) max = used;
    }
  }
  if (!Number.isSafeInteger(max + 1)) throw new Error(`attempt numbers exhausted for claim ${claimId} (highest used: ${max}) in ${dir}`);
  return max + 1;
}

/** Start the next attempt for a claim (a1, a2, ...). */
export function beginAttempt(runDir: string, claimId: string): AttemptRecord {
  const claim = loadClaim(runDir, claimId);
  const n = nextAttemptNumber(runDir, claimId);
  const rec: AttemptRecord = { id: `${claimId}-a${n}`, claim_id: claimId, agent: claim.agent, n, status: "started", started_at: new Date().toISOString() };
  saveAttempt(runDir, rec);
  return rec;
}

export function finishAttempt(runDir: string, attemptId: string, status: Exclude<AttemptStatus, "started">, extra: { error?: string; parked?: string[] } = {}): AttemptRecord {
  const rec = { ...loadAttempt(runDir, attemptId), status, finished_at: new Date().toISOString(), ...extra };
  saveAttempt(runDir, rec);
  return rec;
}

/** Dispatcher-owned reviewer archive for one attempt. Not a path any agent may write. */
export function reviewerSettlementDir(runDir: string, attemptId: string): string {
  return path.join(mailDir(runDir), "attempts", attemptId, "settlement");
}

/** `sourceIdFrom` rounds `mtimeMs`, so the snapshot name stores that rounded value beside the logical basename. */
export function reviewerSnapshotName(basename: string, mtimeMs: number): string {
  return `${Math.round(mtimeMs)}~${basename}`;
}

/** NAME_MAX of macOS (APFS) and Linux (ext4, xfs): 255 bytes of one path component. */
const NAME_MAX_BYTES = 255;
/**
 * Longest prefix the dispatcher puts before a reviewer's basename, from the one file name it derives:
 * `<mtime>~` in `pending/`, `sent/` (a safe integer: 16 digits, or 17 with a sign, plus `~` = 18) and `<code>~` in `rejected/`
 * (`open_` + the errno name capped at 16 by `reviewReasonCode` + `~` = 22; `second_reply~` is 13).
 */
export const REVIEWER_NAME_PREFIX_MAX = 22;
/** `vacantLeaf` inserts `~N` (N < 1000) before the extension: at most `~999`. */
export const REVIEWER_NAME_COLLISION_MAX = 4;

/**
 * Whether a reviewer outbox basename may be claimed. The one rule behind the claim, the `incoming.leaf` sidecar and the snapshot name:
 * a non-hidden `.md` name with no separator or NUL whose derived names (`<prefix>~name`, `name~999`) still fit NAME_MAX.
 */
export function isClaimableReviewerBasename(name: string): boolean {
  if (name.length === 0 || name.startsWith(".") || !name.endsWith(".md")) return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return Buffer.byteLength(name, "utf8") + REVIEWER_NAME_PREFIX_MAX + REVIEWER_NAME_COLLISION_MAX <= NAME_MAX_BYTES;
}

export function parseReviewerSnapshotName(name: string): { basename: string; mtimeMs: number } | undefined {
  const cut = name.indexOf("~");
  if (cut <= 0) return undefined;
  const mtimeMs = Number(name.slice(0, cut));
  const basename = name.slice(cut + 1);
  if (!Number.isSafeInteger(mtimeMs) || !isClaimableReviewerBasename(basename)) return undefined;
  return { basename, mtimeMs };
}

function leafTaken(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** A path under `dir` that does not exist yet. An occupied leaf keeps its bytes; the new name is `stem~N.ext`. */
export function vacantLeaf(dir: string, leaf: string): string {
  const direct = path.join(dir, leaf);
  if (!leafTaken(direct)) return direct;
  const dot = leaf.lastIndexOf(".");
  const stem = dot > 0 ? leaf.slice(0, dot) : leaf;
  const ext = dot > 0 ? leaf.slice(dot) : "";
  for (let n = 2; n < 1000; n++) {
    const candidate = path.join(dir, `${stem}~${n}${ext}`);
    if (!leafTaken(candidate)) return candidate;
  }
  throw new Error(`no free file name for ${leaf} in ${dir}`);
}

function fsyncDir(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

let publishSeq = 0;

/** A failed temp removal must not replace the write or link error that caused the cleanup. */
function removeTemp(tmp: string, error: unknown): void {
  try {
    fs.rmSync(tmp, { force: true });
  } catch (cleanup) {
    if (typeof error === "object" && error !== null) (error as { cause?: unknown }).cause = cleanup;
  }
}

/**
 * New inode in `dir`. `O_EXCL` temp, write, fsync, then `link` onto `name`.
 * `link` fails with EEXIST instead of replacing, which `rename` would do. The temp is not evidence.
 * Same bytes on EEXIST are the publish already done. Different bytes are an error.
 */
export function publishExclusiveFile(dir: string, name: string, bytes: Buffer): void {
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, name);
  const tmp = path.join(dir, `.tmp-${process.pid}-${publishSeq++}`);
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o644);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.writeSync(fd, bytes, offset);
      if (n <= 0) {
        const err = new Error(`short write to ${dest}`) as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      }
      offset += n;
    }
    fs.fsyncSync(fd);
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      /* the write error is the one to surface */
    }
    removeTemp(tmp, e);
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.linkSync(tmp, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      const opened = readRegularFileBoundedStat(dest, bytes.length);
      const mismatch = !opened.ok || !opened.bytes.equals(bytes);
      const reported = mismatch ? Object.assign(new Error(`exclusive publish ${dest} already exists with different bytes`), { code: "EEXIST" }) : e;
      removeTemp(tmp, reported);
      if (mismatch || (reported as { cause?: unknown }).cause !== undefined) throw reported;
      return;
    }
    removeTemp(tmp, e);
    throw e;
  }
  // After the link, before the temp name is removed. A crash here leaves two names for one inode.
  if (path.basename(dir) === "pending") fault("review:pending-linked");
  fs.rmSync(tmp, { force: true });
  fsyncDir(dir);
}

/**
 * Unlink dispatcher temp names in the same directory that are extra hard links of `file`.
 * A crash after `link` and before removing the temp leaves `nlink > 1`. Only a same-inode regular file counts.
 */
export function releasePublishAlias(file: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  if (!st.isFile() || st.nlink < 2) return;
  const dir = path.dirname(file);
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(".tmp-")) continue;
    const alias = path.join(dir, name);
    let aliasSt: fs.Stats;
    try {
      aliasSt = fs.lstatSync(alias);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    if (!aliasSt.isFile() || aliasSt.dev !== st.dev || aliasSt.ino !== st.ino) continue;
    fs.unlinkSync(alias);
  }
  fsyncDir(dir);
}

/** Move a snapshot we published. Never replaces a name that is already there. */
export function movePublished(from: string, toDir: string): void {
  fs.mkdirSync(toDir, { recursive: true });
  const dest = path.join(toDir, path.basename(from));
  if (from !== dest && !leafTaken(dest)) fs.renameSync(from, dest);
  fsyncDir(toDir);
}

/** Move whatever is in an agent's outbox into the attempt's own folder, so it can never be mistaken for a later attempt's result. */
export function parkOutbox(runDir: string, outbox: string, attemptId: string, opts: { noOverwrite?: boolean } = {}): string[] {
  if (!fs.existsSync(outbox)) return [];
  const moved: string[] = [];
  const dest = attemptOutboxDir(runDir, attemptId);
  for (const e of fs.readdirSync(outbox, { withFileTypes: true })) {
    if (!e.isFile() || e.name.startsWith(".")) continue;
    fs.mkdirSync(dest, { recursive: true });
    const plain = path.join(dest, e.name);
    const target = opts.noOverwrite && leafTaken(plain) ? vacantLeaf(dest, e.name) : plain;
    fs.renameSync(path.join(outbox, e.name), target);
    fault("park:moved");
    moved.push(e.name);
  }
  return moved;
}

export interface RecoveryReport {
  /** Committed claims whose input had not been moved to `read/` yet; now it has. */
  finalized: string[];
  /** Claims that never produced output; their input stays unread and will be handled again. */
  abandoned: ClaimRecord[];
  /** Claims whose wake-up finished but whose output was not fully routed yet; the caller routes, then commits them. */
  ready: ClaimRecord[];
  /** Attempts that were running when the process died: failed now, their outbox set aside. External side effects may have happened. */
  interrupted: { attempt: AttemptRecord; parked: string[] }[];
}

/** Bring a run's claims back to a consistent state. Call before waking anyone on resume. */
export function recoverRunMail(runDir: string, opts: { outboxOf?: (agent: string) => string } = {}): RecoveryReport {
  const report: RecoveryReport = { finalized: [], abandoned: [], ready: [], interrupted: [] };
  for (const a of listAttempts(runDir)) {
    if (a.status !== "started") continue;
    const parked = opts.outboxOf ? parkOutbox(runDir, opts.outboxOf(a.agent), a.id) : [];
    const done = finishAttempt(runDir, a.id, "failed", { error: "interrupted", parked });
    report.interrupted.push({ attempt: done, parked });
  }
  const dir = path.join(mailDir(runDir), "claims");
  if (!fs.existsSync(dir)) return report;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    let c: ClaimRecord;
    try {
      c = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as ClaimRecord;
    } catch {
      continue;
    }
    if (c.status === "committed") {
      let moved = false;
      for (const f of c.files) moved = moveToRead(f) || moved;
      if (moved) report.finalized.push(c.id);
    } else if (c.status === "claimed") {
      saveClaim(runDir, { ...c, status: "abandoned" });
      report.abandoned.push({ ...c, status: "abandoned" });
    } else if (c.status === "output_ready") report.ready.push(c);
  }
  return report;
}
