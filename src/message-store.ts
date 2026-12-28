import { parseSlotName } from "./instances.js";
import { readMessageNoFollow } from "./mailbox.js";
import { NAME_RE } from "./paths.js";
import { checkRetirement } from "./retirement.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendJsonLine, assertRealChain, atomicWrite, readRegularFileNoFollow } from "./fs-util.js";

/** Test seam: called after every durable step of routing and claim commits, so a test can "kill the process" there. */
let faultHook: ((step: string) => void) | undefined;
export function setFaultHook(fn: ((step: string) => void) | undefined): void {
  faultHook = fn;
}
export function fault(step: string): void {
  faultHook?.(step);
}

// Keep output publication checkpoints separate from routing and claim-commit
// checkpoints. A crash during routing must occur after workspace integration.
type ReadyStep = "attempt:ready" | "recovery:ready";
let readyFaultHook: ((step: ReadyStep) => void) | undefined;
export function setReadyFaultHook(fn: typeof readyFaultHook): void {
  readyFaultHook = fn;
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
  private readonly missingIntents = new Set<string>();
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
    } catch (err) {
      // Only an absent journal starts empty. An unreadable delivery history
      // must stop routing before an already delivered message can be sent again.
      if ((err as NodeJS.ErrnoException).code === "ENOENT" &&
          !fs.lstatSync(this.file, { throwIfNoEntry: false })) return;
      throw err;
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
          else this.missingIntents.add(key);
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
    const key = `${source}\u0000${to}`;
    // A later intent cannot establish what was already delivered. Leave other routes usable.
    if (this.missingIntents.has(key)) throw new Error("Inconsistent route journal: delivered without intent. Do not replay.");
    return this.entries.get(key);
  }

  private append(obj: Record<string, unknown>): void {
    appendJsonLine(this.file, obj, { fsync: true });
  }

  intent(e: Omit<JournalEntry, "delivered" | "seq">): JournalEntry {
    this.get(e.source, e.to); // Check for an unmatched delivery before appending.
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
    const e = this.get(source, to);
    if (!e) throw new Error("Inconsistent route journal: delivered without intent. Do not replay.");
    this.append({ t: "delivered", source, to });
    e.delivered = true;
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
  retirement?: { source: string; to: string; id: string; file: string; created: string; body: string };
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

function writerInstant(value: unknown): value is string {
  return typeof value === "string" && writerCreatedInstantMs(value) !== undefined;
}

/** Parse syntax first, then inspect every object key before trusting the parsed values. */
export function parseMailEvidence(raw: Buffer, invalid: Error): unknown {
  const text = raw.toString("utf8");
  if (!Buffer.from(text).equals(raw)) throw invalid;
  const value: unknown = JSON.parse(text);
  // Syntax is already valid. Consume whole strings so braces and quotes in values
  // cannot affect nesting. Decode keys to catch equivalent escaped spellings.
  const objects: Set<string>[] = [];
  const tokens = /"(?:[^"\\]|\\.)*"|[{}]/g;
  for (;;) {
    const match = tokens.exec(text);
    if (!match) break;
    const token = match[0];
    if (token === "{") objects.push(new Set<string>());
    else if (token === "}") objects.pop();
    else {
      let next = tokens.lastIndex;
      while (next < text.length && /[ \t\r\n]/.test(text.charAt(next))) next++;
      if (text.charAt(next) !== ":") continue;
      const keys = objects[objects.length - 1];
      const key = JSON.parse(token) as string;
      if (!keys || keys.has(key)) throw invalid;
      keys.add(key);
    }
  }
  return value;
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

export function checkedReadDestination(file: string): string | undefined {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
  const dir = path.join(path.dirname(file), "read");
  const dest = path.join(dir, path.basename(file));
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (parent && (!parent.isDirectory() || fs.lstatSync(dest, { throwIfNoEntry: false }))) {
    throw new Error("Conflicting read mail. Preserve evidence and do not replay.");
  }
  return dest;
}

function moveToRead(file: string): boolean {
  const dest = checkedReadDestination(file);
  if (!dest) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
  return true;
}

/** Validate the entire batch before moving anything, including a partially completed commit. */
function checkedClaimFiles(runDir: string, c: ClaimRecord, inboxRoot = path.join(mailDir(runDir), "inbox")): string[] {
  const invalid = new Error("Inconsistent claim mail. Preserve evidence and do not replay.");
  if (!NAME_RE.test(c.agent) || new Set(c.files).size !== c.files.length ||
      new Set(c.message_ids).size !== c.message_ids.length) throw invalid;
  const localRoot = path.join(mailDir(runDir), "inbox");
  // A legacy resume may still have completed claims in this run's own read archive.
  // Validate them there, never consuming a pending file outside the active layout.
  const archived = inboxRoot !== localRoot && c.status === "committed" &&
    c.files.every(file => path.dirname(file) === path.join(localRoot, c.agent));
  const local = archived || inboxRoot === localRoot;
  const dir = path.join(local ? localRoot : inboxRoot, c.agent);
  const pending: string[] = [];
  let journal: RouteJournal | undefined;
  for (const [i, file] of c.files.entries()) {
    const id = c.message_ids[i];
    const name = path.basename(file);
    if (!id || !name.endsWith(".md") || name.startsWith(".") || file !== path.join(dir, name)) throw invalid;
    assertRealChain(local ? runDir : inboxRoot, dir, "Claim inbox");
    const dest = checkedReadDestination(file);
    if (archived && dest) throw invalid;
    const current = dest ? file : path.join(dir, "read", name);
    if (!dest) {
      if (c.status !== "committed") throw invalid;
      assertRealChain(dir, path.dirname(current), "Claim read mail");
    }
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink !== 1) throw invalid;
    const { meta } = readMessageNoFollow(current);
    if (meta.id !== id || meta.run_id !== (local ? path.basename(runDir) : undefined)) throw invalid;
    // Held mail retains its original role address when assigned to another instance.
    if (meta.to !== c.agent) {
      journal ??= new RouteJournal(runDir);
      const assignment = journal.assigned(id);
      const entry = journal.byFile(name);
      if (!entry?.held || !entry.delivered || entry.msg_id !== id || entry.to !== meta.to ||
          parseSlotName(c.agent)?.role !== meta.to || assignment?.slot !== c.agent ||
          assignment.file !== name || assignment.role !== meta.to) throw invalid;
    }
    if (dest) pending.push(file);
  }
  if (pending.length) checkRetirement(runDir, c);
  return pending;
}

/** A pending input must belong to exactly one claim, including across a crash mid-batch. */
function checkedBatchFiles(runDir: string, claims: ClaimRecord[], inboxRoot?: string): Map<ClaimRecord, string[]> {
  const pending = new Map<ClaimRecord, string[]>();
  const seen = new Set<string>();
  for (const c of claims) {
    const files = checkedClaimFiles(runDir, c, inboxRoot);
    for (const file of files) {
      if (seen.has(file)) throw new Error("Duplicate claim mail. Preserve evidence and do not replay.");
      seen.add(file);
    }
    pending.set(c, files);
  }
  return pending;
}

/** Preflight all routed inputs together. Still reload and check each claim when committing it. */
export function commitReadyBatch(runDir: string, batch: ClaimRecord[], inboxRoot: string | undefined, afterCommit: (c: ClaimRecord) => void): void {
  const ready = batch.map(expected => {
    const c = loadClaim(runDir, expected.id);
    if (!validMailClaim(c, expected.id + ".json") || c.status !== "output_ready" || c.agent !== expected.agent ||
        c.files.length !== expected.files.length ||
        c.files.some((file, i) => file !== expected.files[i] || c.message_ids[i] !== expected.message_ids[i])) {
      throw new Error("Inconsistent ready claim. Preserve evidence and do not replay.");
    }
    return c;
  });
  checkedBatchFiles(runDir, ready, inboxRoot);
  for (const c of ready) {
    commitClaim(runDir, c.id, inboxRoot);
    afterCommit(c);
  }
}

/** Mark the claim committed, then move its input to `read/`. Safe to repeat after a crash. */
export function commitClaim(runDir: string, claimId: string, inboxRoot?: string, retirement?: ClaimRecord["retirement"]): void {
  const c = loadClaim(runDir, claimId);
  if (!validMailClaim(c, claimId + ".json")) throw new Error("Invalid recovery claim. Preserve evidence and do not replay.");
  if (retirement) c.retirement = retirement;
  const pending = checkedClaimFiles(runDir, c, inboxRoot);
  if (c.status !== "committed" || retirement) saveClaim(runDir, { ...c, status: "committed" });
  fault("claim:marked");
  for (const f of pending) {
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
  /** Already on disk before recovery. Keep this provenance alongside the complete inventory. */
  already_parked?: string[];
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

export function finishAttempt(runDir: string, attemptId: string, status: Exclude<AttemptStatus, "started">, extra: { error?: string; parked?: string[]; already_parked?: string[] } = {}): AttemptRecord {
  const rec = { ...loadAttempt(runDir, attemptId), status, finished_at: new Date().toISOString(), ...extra };
  if (status !== "failed") delete rec.timeout_pending;
  saveAttempt(runDir, rec);
  if (status === "output_ready") readyFaultHook?.("attempt:ready");
  return rec;
}

/** Inspect both sides before moving anything. A previous process may have parked a prefix. */
function inspectParking(runDir: string, outbox: string | undefined, attemptId: string) {
  const dest = attemptOutboxDir(runDir, attemptId);
  const invalid = new Error("Invalid or conflicting parked output. Preserve evidence and do not replay.");
  assertRealChain(runDir, dest, "Attempt outbox");
  const parked = new Set<string>();
  if (fs.existsSync(dest)) {
    for (const entry of fs.readdirSync(dest, { withFileTypes: true })) {
      if (!entry.isFile() || fs.lstatSync(path.join(dest, entry.name)).nlink !== 1) throw invalid;
      parked.add(entry.name);
    }
  }
  const live: string[] = [];
  if (outbox !== undefined) {
    const stat = fs.lstatSync(outbox, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw invalid;
    if (stat) {
      for (const entry of fs.readdirSync(outbox, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        if (parked.has(entry.name) || fs.lstatSync(path.join(outbox, entry.name)).nlink !== 1) throw invalid;
        live.push(entry.name);
      }
    }
  }
  return { dest, parked, live };
}

/** Return the complete inventory, including files moved before a park:moved crash. */
export function parkOutbox(runDir: string, outbox: string, attemptId: string): string[] {
  const { dest, parked, live } = inspectParking(runDir, outbox, attemptId);
  for (const name of live) {
    fs.mkdirSync(dest, { recursive: true });
    const target = path.join(dest, name);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("Conflicting parked output. Preserve evidence and do not replay.");
    fs.renameSync(path.join(outbox, name), target);
    fault("park:moved");
    parked.add(name);
  }
  return [...parked].sort();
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

export function validMailClaim(value: unknown, name: string): value is ClaimRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as ClaimRecord;
  return typeof c.id === "string" && c.id.length > 0 && name === c.id + ".json" &&
    typeof c.agent === "string" && c.agent.length > 0 && CLAIM_STATUSES.has(c.status) &&
    writerInstant(c.created) && !claimContradictsMail(c);
}

function attemptIdentity(value: unknown, name: string): value is AttemptRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const a = value as AttemptRecord;
  return typeof a.id === "string" && name === a.id + ".json" &&
    typeof a.claim_id === "string" && a.claim_id.length > 0 && typeof a.agent === "string" &&
    Number.isSafeInteger(a.n) && a.n > 0 && a.id === `${a.claim_id}-a${a.n}`;
}

export function validMailAttempt(value: unknown, name: string): value is AttemptRecord {
  if (!attemptIdentity(value, name) || !writerInstant(value.started_at)) return false;
  if ("timeout_pending" in value && value.timeout_pending !== true) return false;
  if ("already_parked" in value && (value.status !== "failed" || value.error !== "interrupted" ||
      !Array.isArray(value.parked) || !Array.isArray(value.already_parked) ||
      new Set(value.already_parked).size !== value.already_parked.length ||
      !value.already_parked.every(file => typeof file === "string" && value.parked!.includes(file)))) return false;
  if (value.status === "started") {
    return !("finished_at" in value || "error" in value || "parked" in value);
  }
  return (value.status === "failed" || value.status === "output_ready" || value.status === "committed") &&
    writerInstant(value.finished_at) &&
    (!("error" in value) || typeof value.error === "string") &&
    (!("parked" in value) || (Array.isArray(value.parked) && value.parked.every(file => typeof file === "string")));
}

/** Leave unrelated attempts alone. Reject ambiguous owned evidence before any recovery write. */
function recoveryAttempts(runDir: string, claims: ClaimRecord[]): AttemptRecord[] {
  const dir = path.join(mailDir(runDir), "attempts");
  const directory = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!directory) return [];
  if (!directory.isDirectory()) throw new Error("Invalid recovery attempt directory. Preserve evidence and do not replay.");
  const agents = new Map(claims.map(c => [c.id, c.agent] as const));
  // A draft may survive loss of its attempt record. Redo can still
  // inspect that folder, but cannot establish that replay is safe.
  const entries = new Set(fs.readdirSync(dir));
  for (const name of entries) {
    const owner = /^(.+)-a[1-9]\d*$/.exec(name);
    if (owner && agents.has(owner[1]!) && !entries.has(name + ".json")) {
      throw new Error("Missing attempt record. Preserve drafts and reconcile external effects before replay.");
    }
  }
  return [...entries].filter(name => name.endsWith(".json")).sort().flatMap(name => {
    // Establish possible ownership from the filename, independently of last-key-wins JSON parsing.
    const owner = /^(.+)-a([1-9]\d*)\.json$/.exec(name);
    if (!owner || !Number.isSafeInteger(Number(owner[2])) || !agents.has(owner[1]!)) return [];
    const file = path.join(dir, name);
    const invalid = new Error("Invalid recovery attempt. Preserve evidence and do not replay.");
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw invalid;
    const raw = readRegularFileNoFollow(file);
    if (!raw) throw invalid;
    let a: unknown;
    try {
      a = parseMailEvidence(raw, invalid);
    } catch {
      throw invalid;
    }
    // Check every owned status before selecting interrupted work, including historical failures.
    if (!validMailAttempt(a, name) || agents.get(a.claim_id) !== a.agent) throw invalid;
    return [a];
  });
}

/** A successful wake saves its attempt before its claim. Plan completion of that
 * interrupted write, without consuming mail or retrying an ambiguous result. */
function readyTransitions(runDir: string, claims: ClaimRecord[], attempts: AttemptRecord[]): Set<string> {
  const pending = new Set<string>();
  const open = new Map(claims.filter(c => c.status === "claimed").map(c => [c.id, c]));
  const invalid = new Error("Invalid recovery attempt for ready output. Preserve evidence and do not replay.");
  for (const a of attempts) {
    if (a.status !== "output_ready") continue;
    const c = open.get(a.claim_id);
    if (!c) continue;
    // A later attempt, unfinished sibling, or competing owner of the same
    // outbox makes the success ambiguous. Compare numeric attempt ordinals.
    if ("error" in a || "parked" in a || a.timeout_pending || !c.files.length ||
        ("effect_scope" in a && a.effect_scope !== "local" && a.effect_scope !== "unconfirmed" && a.effect_scope !== "no-external-effects") ||
        nextAttemptNumber(runDir, c.id) !== a.n + 1 ||
        attempts.some(other => other !== a && (
          (other.claim_id === c.id && (other.n >= a.n || other.status !== "failed" || other.timeout_pending)) ||
          (other.agent === a.agent && other.status === "started"))) ||
        claims.some(other => other !== c && other.agent === c.agent &&
          (other.status === "claimed" || other.status === "output_ready")) ||
        inspectParking(runDir, undefined, a.id).parked.size) throw invalid;
    pending.add(c.id);
  }
  return pending;
}

interface RecoveryOptions {
  inboxRoot?: string;
  outboxOf?: (agent: string) => string;
  onUnreadableClaim?: (name: string) => void;
  /** Check both the intact and damaged sides before applying the draft-only exception. */
  checkDraftAttempt?: (attempt: AttemptRecord) => void;
}

// Spec 22 T12 allows a damaged draft index to be logged and left alone on redo.
// A sibling's parked draft needs its own verified failed or interrupted attempt.
// Never make that exception for a batch that could move any input to read/.
function verifyDraftOnlyRecovery(runDir: string, claims: ClaimRecord[], damaged: Set<string>, invalid: Error, opts: RecoveryOptions): Set<string> {
  const { inboxRoot } = opts;
  const archived = new Map<string, string>();
  const redo = new Map<string, ClaimRecord>();
  for (const c of claims) {
    if (c.status === "output_ready") throw invalid;
    if (c.status === "committed") {
      // On a later open the redo may already have archived the very same input.
      if (checkedClaimFiles(runDir, c, inboxRoot).length) throw invalid;
      c.files.forEach((file, i) => { archived.set(file, c.message_ids[i]!); });
    } else redo.set(c.id, c);
  }
  checkedBatchFiles(runDir, claims.filter(c => c.status === "claimed"), inboxRoot);
  const draftAgents = new Set<string>();
  const dir = path.join(mailDir(runDir), "attempts");
  const skipped = new Map<string, AttemptRecord>();
  if (!redo.size || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw invalid;
  // Damaged claims are omitted from recoveryAttempts. Every attempt directory
  // they own still needs a record before the draft-only exception can apply.
  const entries = new Set(fs.readdirSync(dir));
  for (const name of entries) {
    const folderOwner = /^(.+)-a[1-9]\d*$/.exec(name)?.[1];
    if (folderOwner && damaged.has(folderOwner) && !entries.has(name + ".json")) throw invalid;
    const owner = /^(.+)-a[1-9]\d*\.json$/.exec(name)?.[1];
    if (!owner || (!damaged.has(owner) && !redo.has(owner))) continue;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw invalid;
    const raw = readRegularFileNoFollow(file);
    if (!raw) throw invalid;
    const a = parseMailEvidence(raw, invalid);
    if (!validMailAttempt(a, name) || a.claim_id !== owner || a.timeout_pending ||
        (a.status !== "started" && a.status !== "failed")) throw invalid;
    opts.checkDraftAttempt?.(a);
    const c = redo.get(owner);
    if (!c) {
      if (skipped.has(owner)) throw invalid;
      skipped.set(owner, a);
      continue;
    }
    if (a.agent !== c.agent) throw invalid;
    if (!c.files.length || !inspectParking(runDir, undefined, a.id).parked.size) continue;
    if (c.status === "abandoned" && !c.files.every((file, i) => archived.get(file) === c.message_ids[i])) {
      checkedClaimFiles(runDir, c, inboxRoot);
    }
    draftAgents.add(c.agent);
  }
  if (skipped.size !== damaged.size || [...skipped.values()].some(a => !draftAgents.has(a.agent))) throw invalid;
  // priorFailedAttempts reports failed metadata itself during redo. Interrupted
  // attempts are not in that scan, so only those need a separate skip event.
  return new Set([...skipped.values()].filter(a => a.status === "started").map(a => a.claim_id));
}

function recoveryClaims(runDir: string, opts: RecoveryOptions): ClaimRecord[] {
  const dir = path.join(mailDir(runDir), "claims");
  const invalid = new Error("Invalid recovery claim. Preserve evidence and do not replay.");
  const directory = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!directory) return [];
  if (!directory.isDirectory()) throw invalid;
  const damaged = new Set<string>();
  const claims: ClaimRecord[] = [];
  for (const name of fs.readdirSync(dir).filter(name => name.endsWith(".json")).sort()) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw invalid;
    const raw = readRegularFileNoFollow(file);
    if (!raw) throw invalid;
    let c: unknown;
    try {
      c = parseMailEvidence(raw, invalid);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw invalid;
      damaged.add(name.slice(0, -5));
      continue;
    }
    // Abandoned claims still attest to ownership of the original input.
    if (!validMailClaim(c, name)) throw invalid;
    claims.push(c);
  }
  if (damaged.size) {
    let notify = damaged;
    try {
      notify = verifyDraftOnlyRecovery(runDir, claims, damaged, invalid, opts);
    } finally {
      // If recovery was rejected no redo can report the skipped records.
      for (const id of notify) opts.onUnreadableClaim?.(id + ".json");
    }
  }
  return claims;
}

/** Bring a run's claims back to a consistent state. Call before waking anyone on resume. */
export function recoverRunMail(runDir: string, opts: RecoveryOptions = {}): RecoveryReport {
  const claims = recoveryClaims(runDir, opts);
  const report: RecoveryReport = { finalized: [], abandoned: [], ready: [], interrupted: [] };
  // Complete the evidence scan before resolving any outbox. Check all destinations
  // before the first rename, attempt completion or claim transition.
  const attempts = recoveryAttempts(runDir, claims);
  const transitions = readyTransitions(runDir, claims, attempts);
  const pending = checkedBatchFiles(runDir, claims.filter(c => c.status === "committed" || c.status === "output_ready" || transitions.has(c.id)), opts.inboxRoot);
  const plans = attempts.filter(a => a.status === "started").map(a => {
    const outbox = opts.outboxOf?.(a.agent);
    const { parked } = inspectParking(runDir, outbox, a.id);
    return { a, outbox, existing: [...parked].sort() };
  });
  // All inputs and parking destinations passed preflight. Persist each missing
  // transition before routing so another crash resumes from the same ready set.
  for (const c of claims) {
    if (!transitions.has(c.id)) continue;
    c.status = "output_ready";
    saveClaim(runDir, c);
    readyFaultHook?.("recovery:ready");
  }
  for (const { a, outbox, existing } of plans) {
    const parked = outbox === undefined ? existing : parkOutbox(runDir, outbox, a.id);
    const done = finishAttempt(runDir, a.id, "failed", { error: "interrupted", parked, ...(existing.length ? { already_parked: existing } : {}) });
    report.interrupted.push({ attempt: done, parked });
  }
  for (const c of claims) {
    if (c.status === "committed") {
      let moved = false;
      for (const f of pending.get(c) ?? []) moved = moveToRead(f) || moved;
      if (moved) report.finalized.push(c.id);
    } else if (c.status === "claimed") {
      saveClaim(runDir, { ...c, status: "abandoned" });
      report.abandoned.push({ ...c, status: "abandoned" });
    } else if (c.status === "output_ready") report.ready.push(c);
  }
  return report;
}
