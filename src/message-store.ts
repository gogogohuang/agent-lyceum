import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendJsonLine, atomicWrite, readRegularFileNoFollow } from "./fs-util.js";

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

  private append(obj: Record<string, unknown>): void {
    appendJsonLine(this.file, obj, { fsync: true });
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

/** Stable id of one outbox file instance: who wrote it, its name, when, and what it said. */
export function sourceIdOf(sender: string, file: string): string {
  const st = fs.statSync(file);
  return crypto
    .createHash("sha256")
    .update(`${sender}\0${path.basename(file)}\0${Math.round(st.mtimeMs)}\0`)
    .update(fs.readFileSync(file))
    .digest("hex")
    .slice(0, 16);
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

const CLAIM_STATUSES: ReadonlySet<ClaimStatus> = new Set(["claimed", "output_ready", "committed", "abandoned"]);

/**
 * Writer `created` must be a finite instant whose exact form is `new Date(ms).toISOString()`.
 * Rejects offset spellings and impossible calendar dates that Date.parse still accepts.
 */
function writerCreatedInstantMs(created: string): number | undefined {
  const ms = Date.parse(created);
  if (!Number.isFinite(ms)) return undefined;
  if (new Date(ms).toISOString() !== created) return undefined;
  return ms;
}

/**
 * Fields the skip classifier uses for ordering/status. Invalid → unusable (omit via metrics_error),
 * not a silent clean miss. A valid claim for another messageId is fine.
 */
function usableClaimForLookup(
  parsed: unknown,
): { message_ids: string[]; status: ClaimStatus; created: string; createdMs: number } | undefined {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const c = parsed as Record<string, unknown>;
  if (!Array.isArray(c.message_ids) || !c.message_ids.every((id) => typeof id === "string" && id.length > 0)) return undefined;
  if (typeof c.status !== "string" || !CLAIM_STATUSES.has(c.status as ClaimStatus)) return undefined;
  if (typeof c.created !== "string") return undefined;
  const createdMs = writerCreatedInstantMs(c.created);
  if (createdMs === undefined) return undefined;
  return { message_ids: c.message_ids as string[], status: c.status as ClaimStatus, created: c.created, createdMs };
}

/**
 * Read-only: the newest usable claim that lists `messageId`, or undefined when the scan is clean and finds none.
 * Confirmed absence of `claims/` (ENOENT) is a clean miss. Enumeration errors (ELOOP, EIO, …) and unusable
 * `.json` candidates (FIFO, symlink, bad JSON, invalid classifier fields, non-writer `created`) throw so the
 * skip emitter omits the row — never a false queued. Ranking uses the parsed instant. A valid match beside an
 * unusable sibling still wins. Never blocks on a FIFO.
 */
export function openClaimStatusOf(runDir: string, messageId: string): ClaimStatus | undefined {
  const dir = path.join(mailDir(runDir), "claims");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`claim status lookup failed for ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let best: { status: ClaimStatus; createdMs: number } | undefined;
  let unusable = false;
  for (const name of names) {
    const file = path.join(dir, name);
    const buf = readRegularFileNoFollow(file);
    if (buf === undefined) {
      unusable = true;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString("utf8"));
    } catch {
      unusable = true;
      continue;
    }
    const c = usableClaimForLookup(parsed);
    if (!c) {
      unusable = true;
      continue;
    }
    if (!c.message_ids.includes(messageId)) continue;
    if (!best || c.createdMs > best.createdMs) best = { status: c.status, createdMs: c.createdMs };
  }
  if (best) return best.status;
  if (unusable) {
    throw new Error(`claim status lookup for ${messageId} saw unusable claim file(s) under ${dir}`);
  }
  return undefined;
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
  /** The runtime timed out before the dispatcher could record a disposition. */
  timeout_pending?: true;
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
      const raw = readRegularFileNoFollow(path.join(dir, f));
      if (!raw) continue;
      const record = JSON.parse(raw.toString("utf8")) as AttemptRecord;
      if (record && typeof record.id === "string" && f === record.id + ".json" &&
          typeof record.claim_id === "string" && Number.isSafeInteger(record.n) && record.n > 0 &&
          record.id === record.claim_id + "-a" + record.n) out.push(record);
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

export function markTimeoutPending(runDir: string, attempt: AttemptRecord): void {
  saveAttempt(runDir, { ...attempt, timeout_pending: true });
}

export function finishAttempt(runDir: string, attemptId: string, status: Exclude<AttemptStatus, "started">, extra: { error?: string; parked?: string[] } = {}): AttemptRecord {
  const rec = { ...loadAttempt(runDir, attemptId), status, finished_at: new Date().toISOString(), ...extra };
  if (status !== "failed") delete rec.timeout_pending;
  saveAttempt(runDir, rec);
  return rec;
}

/** Move whatever is in an agent's outbox into the attempt's own folder, so it can never be mistaken for a later attempt's result. */
export function parkOutbox(runDir: string, outbox: string, attemptId: string): string[] {
  if (!fs.existsSync(outbox)) return [];
  const moved: string[] = [];
  const dest = attemptOutboxDir(runDir, attemptId);
  for (const e of fs.readdirSync(outbox, { withFileTypes: true })) {
    if (!e.isFile() || e.name.startsWith(".")) continue;
    fs.mkdirSync(dest, { recursive: true });
    fs.renameSync(path.join(outbox, e.name), path.join(dest, e.name));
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

/** Validate the writer's stamped filename without opening any claim-supplied path. */
function claimContradictsMail(c: ClaimRecord): boolean {
  const { message_ids: ids, files } = c;
  if (!Array.isArray(ids) || !Array.isArray(files) || ids.length !== files.length) return true;
  return files.some((file, i) => {
    if (typeof file !== "string" || typeof ids[i] !== "string") return true;
    const name = path.basename(file);
    return /^\d{8}T\d{9}Z-/.test(name) && !name.endsWith("-" + ids[i] + ".md");
  });
}

/**
 * Started attempts that recovery may finish. A malformed record, or one whose file name, claim or agent does not match its
 * identity, is left untouched as evidence: finishing it by id could overwrite another attempt's record.
 */
function recoveryAttempts(runDir: string, claims: ClaimRecord[]): AttemptRecord[] {
  const dir = path.join(mailDir(runDir), "attempts");
  if (!fs.existsSync(dir)) return [];
  const agents = new Map(claims.map(c => [c.id, c.agent] as const));
  return fs.readdirSync(dir).filter(name => name.endsWith(".json")).sort().flatMap(name => {
    const raw = readRegularFileNoFollow(path.join(dir, name));
    if (!raw) return [];
    let a: AttemptRecord | null;
    try {
      a = JSON.parse(raw.toString("utf8")) as AttemptRecord | null;
    } catch {
      return [];
    }
    if (a?.status !== "started" || typeof a.id !== "string" || name !== a.id + ".json" ||
        typeof a.claim_id !== "string" || typeof a.agent !== "string" || !Number.isSafeInteger(a.n) ||
        a.id !== `${a.claim_id}-a${a.n}`) return [];
    if (a.n < 1 || agents.get(a.claim_id) !== a.agent) return [];
    // Never rewrite ambiguous duplicate keys.
    if (!raw.equals(Buffer.from(JSON.stringify(a, null, 2))) && !raw.equals(Buffer.from(JSON.stringify(a)))) return [];
    // markTimeoutPending can precede a crash. Only finishAttempt writes completion fields.
    // Reject conflicts during the full scan, before parking output or changing any claim.
    if ("finished_at" in a || "error" in a || "parked" in a) {
      throw new Error("Invalid recovery attempt. Preserve evidence and do not replay.");
    }
    return [a];
  });
}

function recoveryClaims(runDir: string, unreadable?: (name: string) => void): ClaimRecord[] {
  const dir = path.join(mailDir(runDir), "claims");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith(".json")).sort().flatMap(name => {
    const file = path.join(dir, name);
    const invalid = new Error("Invalid recovery claim. Preserve evidence and do not replay.");
    if (fs.lstatSync(file).nlink !== 1) throw invalid;
    const raw = readRegularFileNoFollow(file);
    if (!raw) throw invalid;
    let c: ClaimRecord;
    try {
      c = JSON.parse(raw.toString("utf8")) as ClaimRecord;
    } catch {
      // Preserve unreadable JSON as evidence. Its attempts remain ineligible for recovery.
      unreadable?.(name);
      return [];
    }
    // Both compact and indented records are valid. Never rewrite ambiguous duplicate keys.
    if (!c || typeof c.id !== "string" || name !== c.id + ".json" ||
        (!raw.equals(Buffer.from(JSON.stringify(c, null, 2))) && !raw.equals(Buffer.from(JSON.stringify(c))))) throw invalid;
    // Recovery neither rewrites nor moves anything for an abandoned claim. Check every other claim before the first change.
    if (c.status !== "abandoned" && claimContradictsMail(c)) throw invalid;
    return c;
  });
}

/** Bring a run's claims back to a consistent state. Call before waking anyone on resume. */
export function recoverRunMail(runDir: string, opts: { outboxOf?: (agent: string) => string; onUnreadableClaim?: (name: string) => void } = {}): RecoveryReport {
  const claims = recoveryClaims(runDir, opts.onUnreadableClaim);
  const report: RecoveryReport = { finalized: [], abandoned: [], ready: [], interrupted: [] };
  for (const a of recoveryAttempts(runDir, claims)) {
    const parked = opts.outboxOf ? parkOutbox(runDir, opts.outboxOf(a.agent), a.id) : [];
    const done = finishAttempt(runDir, a.id, "failed", { error: "interrupted", parked });
    report.interrupted.push({ attempt: done, parked });
  }
  for (const c of claims) {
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
