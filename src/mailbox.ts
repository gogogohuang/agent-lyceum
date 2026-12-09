import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { ResolvedProject } from "./config.js";
import { duplicateNoticeKey, shouldNotifyDuplicate } from "./duplicate-notices.js";
import { acceptanceIssues, formatWarning, missingSections, parseSteps, sectionText, type Step } from "./format.js";
import { atomicWrite, readRegularFileBoundedStat, readRegularFileNoFollow } from "./fs-util.js";
import { countFormatRejection, formatRejectionKey, formatRejections, MAX_FORMAT_REJECTIONS } from "./format-rejections.js";
import { type InstanceCap, parallelFlag, roleOfName } from "./instances.js";
import type { Tier } from "./schema.js";
import { effectiveTier, tierFlag } from "./tiers.js";
import { effectiveReadOnly, extraSections, playbookFlag, readOnlyFlag, type Playbook } from "./playbook.js";
import { isVerdict, type Verdict } from "./attribution.js";
import { deterministicId, fault, isClaimableReviewerBasename, movePublished, parseReviewerSnapshotName, publishExclusiveFile, releasePublishAlias, reviewerSettlementDir, reviewerSnapshotName, RouteJournal, sourceIdFrom, sourceIdOf, vacantLeaf } from "./message-store.js";
import { classifyReviewerMail, REVIEWER_MAIL_MAX_BYTES, REVIEWER_OTHER_CAP, reviewReplyFileName, reviewReplyToken, reviewerFrontmatterBudget, reviewerIoDisposition, reviewerScalars } from "./solo-review.js";
import { inboxDir, outboxDir, sharedDir } from "./policy.js";
import { checkDecisions, listProposals } from "./proposals.js";
import { RECORDS_BUDGET, recordsOverBudget } from "./records.js";
import { must } from "./assert.js";

export { atomicWrite };

export const MESSAGE_TYPES = ["task", "reply", "failure", "done", "ask"] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export interface MessageMeta {
  id: string;
  from: string;
  to: string;
  thread: string;
  reply_to?: string;
  type: MessageType;
  subject: string;
  created: string;
  /** The run this mail belongs to. Stamped by the dispatcher; absent on mail of legacy runs. */
  run_id?: string;
  /** The lead-chosen difficulty tier, validated by the dispatcher at delivery (spec 24.5.3). Absent = the ceiling. */
  tier?: Tier;
  /** The lead-chosen playbook of a task. Written only when it took effect. */
  playbook?: Playbook;
  /** The task runs read-only. Written only as `true`: an `investigate` playbook or an explicit `read_only: true`. */
  read_only?: true;
  /** A reviewer's verdict. Written only by the solo-review reply route, and only when set. */
  verdict?: Verdict;
}

export interface Message {
  meta: MessageMeta;
  body: string;
  file: string;
}

export function newId(): string {
  return crypto.randomBytes(3).toString("hex");
}

let lastStampMs = 0;
/** UTC timestamp for filenames; strictly increasing so inbox order always equals delivery order. */
function stamp(): string {
  lastStampMs = Math.max(Date.now(), lastStampMs + 1);
  return new Date(lastStampMs).toISOString().replace(/[-:.]/g, "");
}

export function serialize(meta: MessageMeta, body: string): string {
  const fm = YAML.stringify(meta).trimEnd();
  return `---\n${fm}\n---\n\n${body.trim()}\n`;
}

const ID_KEYS = new Set(["id", "reply_to", "thread", "about", "run_id"]);

export function parseRaw(text: string): { data: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("missing frontmatter (--- ... ---)");
  const fm = m[1] ?? "";
  const data = YAML.parse(fm);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("frontmatter is not a mapping");
  const out = data as Record<string, unknown>;
  // Ids are 8 hex characters: `79e76911` parses as Infinity and `01234567` as 1234567.
  // Only an id key that came out as a number is re-read from its source text; everything else stays as YAML.parse returned it.
  if (Object.entries(out).some(([k, v]) => ID_KEYS.has(k) && typeof v === "number")) {
    const doc = YAML.parseDocument(fm);
    if (YAML.isMap(doc.contents)) {
      for (const pair of doc.contents.items) {
        const key = YAML.isScalar(pair.key) ? String(pair.key.value) : "";
        if (!ID_KEYS.has(key) || typeof out[key] !== "number" || !YAML.isScalar(pair.value)) continue;
        if (pair.value.type === "PLAIN" && typeof pair.value.source === "string") out[key] = pair.value.source;
      }
    }
  }
  return { data: out, body: (m[2] ?? "").trim() };
}

export function ensureProjectDirs(project: ResolvedProject): void {
  fs.mkdirSync(path.join(project.paths.shared, "common"), { recursive: true });
  const handoff = sharedDir(project);
  if (handoff) fs.mkdirSync(handoff, { recursive: true });
  for (const name of Object.keys(project.agents)) ensureAgentDirs(project, name);
}

/** The mailbox and memory directories of one agent (a newly opened instance gets just its own). */
export function ensureAgentDirs(project: ResolvedProject, name: string): void {
  fs.mkdirSync(path.join(inboxDir(project, name), "read"), { recursive: true });
  fs.mkdirSync(path.join(outboxDir(project, name), "rejected"), { recursive: true });
  const a = must(project.agents[name], `agent ${name}`);
  for (const m of [a.memory.global, a.memory.project, a.memory.task]) if (m) fs.mkdirSync(m, { recursive: true });
}

export interface DeliverInput {
  from: string;
  to: string;
  type: MessageType;
  subject: string;
  body: string;
  thread?: string;
  reply_to?: string;
  /** Written to the mail only when set (spec 24.5.3), so mail without it is unchanged. */
  tier?: Tier;
  /** Written to the mail only when set; a task from the lead that named a valid playbook. */
  playbook?: Playbook;
  /** Written to the mail only as `true`. */
  read_only?: true;
  /** Written to the mail only when set. Only the solo-review reply route passes it. */
  verdict?: Verdict;
}

/** Deliver a message into `to`'s inbox (dispatcher-side; senders other than agents allowed). */
export function deliver(project: ResolvedProject, input: DeliverInput & { id?: string; created?: string; fileName?: string }): Message {
  const id = input.id ?? newId();
  const meta: MessageMeta = {
    id,
    from: input.from,
    to: input.to,
    thread: input.thread ?? input.reply_to ?? id,
    ...(input.reply_to ? { reply_to: input.reply_to } : {}),
    type: input.type,
    subject: input.subject,
    created: input.created ?? new Date().toISOString(),
    ...(project.run?.layout === "run" ? { run_id: project.run.id } : {}),
    ...(input.tier ? { tier: input.tier } : {}),
    ...(input.playbook ? { playbook: input.playbook } : {}),
    ...(input.read_only ? { read_only: true as const } : {}),
  };
  const file = path.join(inboxDir(project, input.to), input.fileName ?? `${stamp()}-${input.from}-${id}.md`);
  atomicWrite(file, serialize(meta, input.body));
  return { meta, body: input.body, file };
}

/**
 * Deliver the mail identified by `(sourceKey, input.to)` at most once, even across crashes and restarts:
 * the plan (id, file name, timestamp) is journaled before anything is written, a retry writes the identical file,
 * and mail the recipient already read is never written again. Without a run (no journal) it just delivers.
 */
export function deliverOnce(project: ResolvedProject, journal: RouteJournal | undefined, sourceKey: string, input: DeliverInput, extra: DeliverExtra = {}): { msg: Message; fresh: boolean } {
  if (!journal) return { msg: deliver(project, input), fresh: true };
  const prior = journal.get(sourceKey, input.to);
  const planned =
    prior ??
    journal.intent({
      source: sourceKey,
      to: input.to,
      msg_id: deterministicId(sourceKey, input.to),
      file: `${stamp()}-${input.from}-${deterministicId(sourceKey, input.to)}.md`,
      created: new Date().toISOString(),
      ...(extra.held ? { held: true as const } : {}),
      ...(extra.parallel ? { parallel: true as const } : {}),
      ...(extra.from ? { from: extra.from } : {}),
      ...(extra.about ? { about: extra.about } : {}),
    });
  fault("route:intent");
  // A replay goes where the first attempt was planned to go: the journal's `held`, not the current state of the run.
  const held = planned.held === true;
  const inbox = inboxDir(project, held ? roleOfName(project.agents, input.to) : input.to);
  const dest = path.join(held ? path.join(inbox, PENDING_DIR) : inbox, planned.file);
  const meta = deliveredMeta(project, input, planned);
  const want = serialize(meta, input.body);
  const alreadyRead = fs.existsSync(path.join(path.dirname(dest), "read", planned.file));
  // A held mail that was delivered (or assigned) may have been moved out of `pending/` already: it is never written again.
  const settled = held && (planned.delivered || journal.assigned(planned.msg_id) !== undefined);
  // Write the planned file; if one is already there, verify it instead of trusting it. Mail already read is never written again.
  if (!settled && !alreadyRead && (!fs.existsSync(dest) || fs.readFileSync(dest, "utf8") !== want)) atomicWrite(dest, want);
  fault("route:written");
  const fresh = !planned.delivered;
  if (fresh) journal.delivered(sourceKey, input.to);
  fault("route:delivered");
  return { msg: { meta, body: input.body, file: dest }, fresh };
}

/** What a delivery records in the journal beyond the plain intent (spec 23.7.1); all of it only for roles with several instances. */
export interface DeliverExtra {
  held?: boolean;
  parallel?: boolean;
  from?: string;
  about?: string;
}

/** Mail for a role that has instances waits here, in the role's inbox, until the assigner places it. */
export const PENDING_DIR = "pending";

function deliveredMeta(project: ResolvedProject, input: DeliverInput, planned: { msg_id: string; created: string }): MessageMeta {
  return {
    id: planned.msg_id,
    from: input.from,
    to: input.to,
    thread: input.thread ?? input.reply_to ?? planned.msg_id,
    ...(input.reply_to ? { reply_to: input.reply_to } : {}),
    type: input.type,
    subject: input.subject,
    created: planned.created,
    ...(project.run?.layout === "run" ? { run_id: project.run.id } : {}),
    ...(input.tier ? { tier: input.tier } : {}),
    ...(input.playbook ? { playbook: input.playbook } : {}),
    ...(input.read_only ? { read_only: true as const } : {}),
    ...(input.verdict ? { verdict: input.verdict } : {}),
  };
}

export function readMessage(file: string): Message {
  const { data, body } = parseRaw(fs.readFileSync(file, "utf8"));
  const meta = data as unknown as MessageMeta;
  return { meta, body, file };
}

/** `readMessage` for files that may be anything (held mail): a symlink, FIFO or other non-regular entry throws instead of being followed or blocking. */
export function readMessageNoFollow(file: string): Message {
  const buf = readRegularFileNoFollow(file);
  if (!buf) throw new Error(`${file} is not a readable regular file`);
  const { data, body } = parseRaw(buf.toString("utf8"));
  return { meta: data as unknown as MessageMeta, body, file };
}

/** Paths of the unread messages in an agent's inbox, oldest name first. Does not open them. */
export function unreadFiles(project: ResolvedProject, agent: string): string[] {
  const dir = inboxDir(project, agent);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("."))
    .map((e) => path.join(dir, e.name))
    .sort();
}

export function listUnread(project: ResolvedProject, agent: string): Message[] {
  const files = unreadFiles(project, agent);
  const out: Message[] = [];
  for (const f of files) {
    try {
      out.push(readMessage(f));
    } catch {
      out.push({
        meta: { id: path.basename(f), from: "?", to: agent, thread: "?", type: "reply", subject: "(unreadable message)", created: "" },
        body: fs.readFileSync(f, "utf8"),
        file: f,
      });
    }
  }
  return out;
}

export function markRead(files: string[]): void {
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const dest = path.join(path.dirname(f), "read", path.basename(f));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(f, dest);
  }
}

export interface RouteResult {
  /** Mail delivered by this pass (mail a previous pass already delivered is not repeated). */
  delivered: { from: string; to: string; id: string; file: string; type: MessageType; subject: string; /** A reply's `verdict:` (a review result). */ verdict?: Verdict }[];
  rejected: { from: string; file: string; reason: string }[];
  /** Mail that was delivered but lacks required sections (see format.ts). */
  warnings: { from: string; id: string; subject: string; missing: string[]; /** `acceptanceIssues` sentences; kept apart from the heading names in `missing`. */ acceptance?: string[] }[];
  /** The lead's `done`. Its file stays in the outbox until the caller has stored the result and calls `finishDone`. */
  done?: { from: string; subject: string; body: string; file: string; meta: Record<string, unknown> };
  /** Questions for the user. Like `done`, the file stays in the outbox until the caller has stored the questions. */
  asks: { from: string; subject: string; body: string; file: string; source: string }[];
  /** Latest `## Steps` checklist the lead sent, if any. */
  steps?: Step[];
  /** `tier` fields delivered without effect (spec 24.5.2); the caller logs `tier_ignored` and sends the notes. */
  tierIgnored: { from: string; id: string; to: string; subject: string; type: string; reason: "not-lead" | "not-a-task" | "no-tiers" }[];
  /** `playbook` fields delivered without effect; same shape as `tierIgnored`. */
  playbookIgnored: { from: string; id: string; to: string; subject: string; type: string; reason: "not-lead" | "not-a-task" }[];
  /** `read_only` fields delivered without effect; same shape as `tierIgnored`. */
  readOnlyIgnored: { from: string; id: string; to: string; subject: string; type: string; reason: "not-lead" | "not-a-task" }[];
}

/** Move a handled `done` file out of the outbox (to `read/`). */
export function finishDone(file: string): void {
  if (!fs.existsSync(file)) return;
  const dest = path.join(path.dirname(file), "read", path.basename(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
}

/** Set a `done` that broke the completion contract aside (in the outbox's `rejected/`). */
export function rejectDone(file: string): void {
  if (!fs.existsSync(file)) return;
  const dest = path.join(path.dirname(file), "rejected", path.basename(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(file, dest);
}

/** A body with whitespace collapsed and the dispatcher's own format warning removed, so the same text compares equal. */
function sameText(body: string): string {
  return body.replace(/^\[agent-lyceum\][^\n]*(\n|$)\s*/, "").replace(/\s+/g, " ").trim();
}

/**
 * An earlier mail from `from` to `to` with the same type, the same reply target and the same text (unread or already read):
 * sending it again changes nothing and is how two agents end up in a loop. Texts too short to mean anything are never duplicates.
 */
function earlierDuplicate(project: ResolvedProject, from: string, to: string, type: string, replyTo: string | undefined, body: string, held = false, tier: Tier = "high", playbook?: Playbook, readOnly = false): Message | undefined {
  const text = sameText(body);
  if (text.length < 20) return undefined;
  const dir = inboxDir(project, to);
  const role = roleOfName(project.agents, to);
  const slots = held ? Object.values(project.agents).filter((a) => roleOfName(project.agents, a.name) === role).map((a) => inboxDir(project, a.name)) : [dir];
  const dirs = held ? [...slots.flatMap((d) => [d, path.join(d, "read")]), path.join(inboxDir(project, role), PENDING_DIR)] : [dir, path.join(dir, "read")];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".md") || e.name.startsWith(".")) continue;
      try {
        const m = readMessage(path.join(d, e.name));
        if (m.meta.from === from && m.meta.type === type && (m.meta.reply_to ?? "") === (replyTo ?? "") && sameText(m.body) === text && effectiveTier(m.meta) === tier && m.meta.playbook === playbook && (m.meta.read_only === true) === readOnly) return m;
      } catch {
        /* an unreadable file is not a duplicate of anything */
      }
    }
  }
  return undefined;
}

/** Journal source of one reviewer reply: the file's source id salted with the attempt, so two attempts never share a key. */
export function reviewerReplySourceKey(base: string, attemptId: string): string {
  return `${base}@${attemptId}`;
}

/** Binding the caller computed for the reviewer reply being routed. Absent on every run that is not settling a reviewer wake. */
export interface ReviewRouting {
  reviewer: string;
  implementer: string;
  /** The settling claim's output_ready attempt. undefined = no reviewer wake produced output to route. */
  attemptId: string | undefined;
  /** Id of the last review input (task or nudge) in that claim. undefined = no binding. */
  inputId: string | undefined;
  /** Thread root of the review task. */
  thread: string;
}

/** What the router needs from the run to handle same-role instances (spec 23.7.1); a call without it routes as before. */
export interface InstanceRouting {
  /** The most instances `role` may have, and why it is lower than configured. */
  cap(role: string): InstanceCap;
  /** The role already has instances: its mail waits in `pending/`. */
  held(role: string): boolean;
  /** Make the role's instances durable (slot table, schema_version 3) before any file of the mail that opens them is written. */
  enable(role: string): void;
  /** A `parallel` field that was delivered as an ordinary mail, and why. */
  ignored(reason: string, meta: { from: string; id: string; to: string; subject: string }): void;
}

type ReviewerFileOutcome = "delivered" | "content" | "item" | "absent" | "basename" | "unbound";

function reviewerMarkdownNames(dir: string): string[] {
  const names: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(".") || !name.endsWith(".md")) continue;
    names.push(name);
  }
  return names;
}

function reviewerIoError(reason: string): NodeJS.ErrnoException {
  const code = reason.startsWith("open_error:") ? reason.slice("open_error:".length) : "unknown";
  const err = new Error(`reviewer outbox read failed (${reason})`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function reviewRunDir(project: ResolvedProject): string {
  const dir = project.run?.dir;
  if (!dir) throw new Error("reviewer settlement requires project.run.dir");
  return dir;
}

const INCOMING_LEAF_FILE = "incoming.leaf";

/** The outbox basename of the file in `incoming`, written before the claim so a replay hashes the same source name. */
function readIncomingLeaf(root: string, fallback: string): string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, INCOMING_LEAF_FILE), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
  if (!isClaimableReviewerBasename(text)) {
    throw new Error(`reviewer settlement corrupt: ${path.join(root, INCOMING_LEAF_FILE)} does not hold an outbox file name`);
  }
  return text;
}

function leafExists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** Fixed token in a `settlement/rejected/` name. The `RouteResult` reason string stays the full sentence. */
function reviewReasonCode(reason: string): string {
  if (reason === "hard_link" || reason === "changed" || reason === "symlink" || reason === "not_regular" || reason === "oversize") return reason;
  if (reason.startsWith("unparseable")) return "unparseable";
  if (reason.startsWith("second reply")) return "second_reply";
  if (reason.startsWith("frontmatter")) return "frontmatter";
  if (reason.startsWith("missing or stale")) return "reply_to";
  if (reason.startsWith("rejected field")) return "field";
  if (reason.startsWith("reviewer mail must be")) return "type";
  if (reason.startsWith("reviewer mail must go")) return "addressee";
  if (reason.startsWith("reviewer reply needs")) return "verdict";
  if (reason.includes("mail never crosses runs")) return "run_mismatch";
  // At most 16 characters of the errno name: `isClaimableReviewerBasename` budgets `open_` + 16 + `~` = 22 bytes.
  if (reason.startsWith("open_error:")) return `open_${reason.slice("open_error:".length).replace(/[^A-Za-z0-9_]/g, "_").slice(0, 16)}`;
  return "rejected";
}

function oneSnapshot(dir: string): string | undefined {
  if (!leafExists(dir)) return undefined;
  const names = fs.readdirSync(dir).filter((name) => !name.startsWith("."));
  if (names.length > 1) throw new Error(`settlement ${dir} has ${names.length} snapshots`);
  const name = names[0];
  return name ? path.join(dir, name) : undefined;
}

interface AcceptedReview {
  subject: string;
  body: string;
  verdict: Verdict;
  missing: string[];
}

function classifyReviewerBytes(project: ResolvedProject, review: ReviewRouting, attemptId: string, bytes: Buffer): { ok: true; accepted: AcceptedReview } | { ok: false; reason: string } {
  const budget = reviewerFrontmatterBudget(bytes);
  if (budget !== undefined) return { ok: false, reason: budget };
  let parsed: { data: Record<string, unknown>; body: string };
  try {
    parsed = parseRaw(bytes.toString("utf8"));
  } catch (e) {
    return { ok: false, reason: `unparseable (${(e as Error).message})` };
  }
  const runId = project.run?.layout === "run" ? project.run.id : undefined;
  const inputId = review.inputId ?? "";
  const fields = reviewerScalars(parsed.data, { runId, replyToken: reviewReplyToken(inputId, attemptId) });
  if (!fields.ok) {
    const reason = "literal" in fields ? `it is addressed to run "${fields.literal}", but this is run "${runId}"; mail never crosses runs.` : fields.reason;
    return { ok: false, reason };
  }
  const classified = classifyReviewerMail({ type: fields.type, to: fields.to, verdict: fields.verdict, implementer: review.implementer });
  if (!classified.ok) return classified;
  const missing = missingSections("reply", parsed.body);
  const body = missing.length ? `${formatWarning("reply", missing)}\n\n${parsed.body}` : parsed.body;
  return { ok: true, accepted: { subject: fields.subject, body, verdict: classified.verdict, missing } };
}

/** Rename, or copy into a new inode when `bytes` is set (`nlink !== 1`). Never writes the reviewer's own `sent/` or `rejected/`. */
function archiveClaimed(root: string, leaf: string, reason: string, incoming: string, bytes?: Buffer): string {
  const destDir = path.join(root, "rejected");
  fs.mkdirSync(destDir, { recursive: true });
  const dest = vacantLeaf(destDir, `${reviewReasonCode(reason)}~${leaf}`);
  if (bytes !== undefined) {
    publishExclusiveFile(destDir, path.basename(dest), bytes);
    fs.unlinkSync(incoming);
  } else {
    fs.renameSync(incoming, dest);
  }
  fault("route:moved");
  return dest;
}

function rejectClaimed(res: RouteResult, review: ReviewRouting, root: string, leaf: string, reason: string, incoming: string, bytes?: Buffer): void {
  res.rejected.push({ from: review.reviewer, file: archiveClaimed(root, leaf, reason, incoming, bytes), reason });
}

function reviewerDeliveryInput(review: ReviewRouting, accepted: AcceptedReview): DeliverInput {
  return {
    from: review.reviewer,
    to: review.implementer,
    type: "reply",
    subject: accepted.subject,
    body: accepted.body,
    thread: review.thread,
    reply_to: review.inputId ?? "",
    verdict: accepted.verdict,
  };
}

function emitAccepted(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, res: RouteResult, source: string, accepted: AcceptedReview, snapshot: string, root: string): ReviewerFileOutcome {
  const { msg, fresh } = deliverOnce(project, journal, source, reviewerDeliveryInput(review, accepted));
  if (fresh) {
    res.delivered.push({ from: review.reviewer, to: review.implementer, id: msg.meta.id, file: msg.file, type: "reply", subject: accepted.subject, verdict: accepted.verdict });
    if (accepted.missing.length) res.warnings.push({ from: review.reviewer, id: msg.meta.id, subject: accepted.subject, missing: accepted.missing });
  }
  fault("route:source-done");
  movePublished(snapshot, path.join(root, "sent"));
  fault("route:moved");
  return "delivered";
}

function readReviewerSnapshot(project: ResolvedProject, review: ReviewRouting, attemptId: string, file: string): { source: string; accepted: AcceptedReview } {
  const parsedName = parseReviewerSnapshotName(path.basename(file));
  if (!parsedName) throw new Error(`snapshot name ${path.basename(file)} does not encode basename and mtime (${file})`);
  const opened = readRegularFileBoundedStat(file, REVIEWER_MAIL_MAX_BYTES);
  if (!opened.ok) {
    if (reviewerIoDisposition(opened.reason) === "throw") throw reviewerIoError(opened.reason);
    throw new Error(`settlement snapshot ${file} unreadable (${opened.reason})`);
  }
  if (opened.nlink !== 1) throw new Error(`settlement snapshot ${file} has nlink ${opened.nlink}`);
  const classified = classifyReviewerBytes(project, review, attemptId, opened.bytes);
  if (!classified.ok) throw new Error(`settlement snapshot ${file} is not a legal verdict (${classified.reason})`);
  const source = reviewerReplySourceKey(sourceIdFrom(review.reviewer, parsedName.basename, parsedName.mtimeMs, opened.bytes), attemptId);
  return { source, accepted: classified.accepted };
}

function deliverSnapshot(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, res: RouteResult, attemptId: string, file: string, root: string): ReviewerFileOutcome {
  // A crash between the publish link and the temp removal leaves our own temp name as a second link to this inode.
  releasePublishAlias(file);
  const { source, accepted } = readReviewerSnapshot(project, review, attemptId, file);
  if (journal && !journal.get(source, review.implementer) && journal.hasSourceSuffix(`@${attemptId}`, review.implementer)) {
    throw new Error(`settlement snapshot ${file} is a second reply in attempt ${attemptId}`);
  }
  return emitAccepted(project, journal, review, res, source, accepted, file, root);
}

/** Read the claimed leaf, freeze a legal verdict, or archive a rejection. `leaf` is the outbox basename, not `incoming`. */
function finishIncoming(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, res: RouteResult, root: string, incoming: string, leaf: string, attemptId: string): ReviewerFileOutcome {
  // A directory, FIFO or device is refused by the one open (`not_regular`) and archived by name, never listed or followed.
  const opened = readRegularFileBoundedStat(incoming, REVIEWER_MAIL_MAX_BYTES);
  fault("review:read");
  if (!opened.ok) {
    const how = reviewerIoDisposition(opened.reason);
    if (how === "throw") throw reviewerIoError(opened.reason);
    if (how === "absent") return "absent";
    rejectClaimed(res, review, root, leaf, opened.reason, incoming);
    return "item";
  }
  if (opened.nlink !== 1) {
    rejectClaimed(res, review, root, leaf, "hard_link", incoming, opened.bytes);
    return "item";
  }
  const classified = classifyReviewerBytes(project, review, attemptId, opened.bytes);
  if (!classified.ok) {
    rejectClaimed(res, review, root, leaf, classified.reason, incoming);
    return "content";
  }
  const source = reviewerReplySourceKey(sourceIdFrom(review.reviewer, leaf, opened.mtimeMs, opened.bytes), attemptId);
  if (journal && !journal.get(source, review.implementer) && journal.hasSourceSuffix(`@${attemptId}`, review.implementer)) {
    rejectClaimed(res, review, root, leaf, `second reply in attempt ${attemptId}`, incoming);
    return "content";
  }
  const pendingDir = path.join(root, "pending");
  const snapName = reviewerSnapshotName(leaf, opened.mtimeMs);
  publishExclusiveFile(pendingDir, snapName, opened.bytes);
  fault("review:source-staged");
  fs.unlinkSync(incoming);
  fault("review:source-slot-cleared");
  return emitAccepted(project, journal, review, res, source, classified.accepted, path.join(pendingDir, snapName), root);
}

/**
 * `sent`, then `pending`, then `incoming`. A shared outbox name is not read while one of these exists.
 * A bare `incoming` is hashed and archived under the outbox basename in the `incoming.leaf` sidecar, which the claim wrote
 * before its rename: the expected reply name, or a sibling claimed after the expected file was rejected for its contents.
 * Only a missing sidecar falls back to the expected name. The caller treats a replayed sibling as one item outcome and
 * re-derives whether the expected name was content-rejected, so later siblings stay eligible.
 */
function resumeControlled(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, res: RouteResult, root: string, attemptId: string): ReviewerFileOutcome | undefined {
  const sent = oneSnapshot(path.join(root, "sent"));
  if (sent) return deliverSnapshot(project, journal, review, res, attemptId, sent, root);
  const pending = oneSnapshot(path.join(root, "pending"));
  const incoming = path.join(root, "incoming");
  const hasIncoming = leafExists(incoming);
  if (pending) {
    if (hasIncoming) {
      fs.unlinkSync(incoming);
      fault("review:source-slot-cleared");
    }
    return deliverSnapshot(project, journal, review, res, attemptId, pending, root);
  }
  if (!hasIncoming) return undefined;
  return finishIncoming(project, journal, review, res, root, incoming, readIncomingLeaf(root, reviewReplyFileName(attemptId)), attemptId);
}

/** Item rejections keep the expected name's slot closed to siblings; any other reject of it is a content rejection. */
function expectedWasContentRejected(root: string, expected: string): boolean {
  const dir = path.join(root, "rejected");
  if (!leafExists(dir)) return false;
  const stem = expected.endsWith(".md") ? expected.slice(0, -3) : expected;
  for (const name of fs.readdirSync(dir)) {
    const cut = name.indexOf("~");
    if (cut <= 0) continue;
    const rest = name.slice(cut + 1);
    if (rest !== expected && !(rest.startsWith(`${stem}~`) && rest.endsWith(".md"))) continue;
    const code = name.slice(0, cut);
    if (code === "hard_link" || code === "changed" || code === "symlink" || code === "not_regular" || code === "oversize" || code.startsWith("open_")) continue;
    return true;
  }
  return false;
}

/** The planned inbox or read copy, compared with the journal intent and the current binding. Any difference is corruption. */
function assertPlannedCopy(review: ReviewRouting, intent: { msg_id: string; to: string; file: string }, copy: string, where: string): void {
  const bad = (what: string): Error => new Error(`${where}: planned copy ${copy} ${what}`);
  const opened = readRegularFileBoundedStat(copy, REVIEWER_MAIL_MAX_BYTES + PLANNED_COPY_HEADER_ALLOWANCE);
  if (!opened.ok) throw bad(`is unreadable (${opened.reason})`);
  let data: Record<string, unknown>;
  try {
    data = parseRaw(opened.bytes.toString("utf8")).data;
  } catch (e) {
    throw bad(`is not a mail (${(e as Error).message})`);
  }
  const want: Record<string, string | undefined> = { id: intent.msg_id, to: intent.to, from: review.reviewer, type: "reply", thread: review.thread, reply_to: review.inputId };
  for (const [key, value] of Object.entries(want)) {
    const got = data[key];
    if ((typeof got !== "string" && typeof got !== "number") || String(got) !== value) throw bad(`has ${key} ${JSON.stringify(got)}, expected ${JSON.stringify(value)}`);
  }
  if (!isVerdict(data.verdict)) throw bad(`has no legal verdict (${JSON.stringify(data.verdict)})`);
}

/** The inbox copy adds a header and maybe a warning to the 64 KiB reviewer file. */
const PLANNED_COPY_HEADER_ALLOWANCE = 16 * 1024;

/** Check one planned location against the exact delivery bytes. Only an absent entry can be skipped. */
function matchesSentCopy(copy: string, want: Buffer, where: string): boolean {
  // The compare is exact, so read at most the expected length: decoding can grow the copy past the reviewer cap.
  const opened = readRegularFileBoundedStat(copy, want.length);
  if (!opened.ok) {
    if (opened.reason === "open_error:ENOENT") return false;
    throw new Error(`${where}: planned copy ${copy} is unreadable (${opened.reason})`);
  }
  if (!opened.bytes.equals(want)) throw new Error(`${where}: planned copy ${copy} differs from snapshot delivery`);
  return true;
}

/**
 * Read the journal and the planned inbox files for this attempt before any live input. A reviewer reply that was
 * routed once leaves a snapshot, an intent and an inbox or read copy; a missing piece is corruption, not a reason to deliver again.
 */
function assertReviewerEvidence(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, root: string, attemptId: string): void {
  if (!journal) return;
  const where = `reviewer settlement corrupt for attempt ${attemptId}`;
  const sent = oneSnapshot(path.join(root, "sent"));
  const pending = oneSnapshot(path.join(root, "pending"));
  const intents = journal.intentsEnding(`@${attemptId}`, review.implementer);
  if (sent && intents.length === 0) throw new Error(`${where}: sent snapshot ${path.basename(sent)} has no journal intent for attempt ${attemptId}`);
  // Delivery happens before the rename to sent/, so a pending snapshot is the same evidence.
  const snapshot = sent ?? (intents.length > 0 ? pending : undefined);
  const sentInput = snapshot && reviewerDeliveryInput(review, readReviewerSnapshot(project, review, attemptId, snapshot).accepted);
  const inbox = inboxDir(project, review.implementer);
  for (const intent of intents) {
    const locations = [path.join(inbox, intent.file), path.join(inbox, "read", intent.file)];
    const want = sentInput && Buffer.from(serialize(deliveredMeta(project, sentInput, intent), sentInput.body));
    const copies = locations.filter((copy) => want ? matchesSentCopy(copy, want, where) : fs.existsSync(copy));
    if (copies.length > 0) {
      // Without a snapshot the copy is the only evidence of the first verdict.
      if (!sent && !pending) for (const copy of copies) assertPlannedCopy(review, intent, copy, where);
      continue;
    }
    if (intent.delivered) throw new Error(`${where}: delivered intent for attempt ${attemptId} has no inbox or read copy (${intent.file})`);
    if (!sent && !pending) throw new Error(`${where}: intent ${intent.source} has no snapshot and no inbox or read copy`);
  }
}

function quarantineLive(review: ReviewRouting, res: RouteResult, root: string, live: string, attemptId: string): void {
  if (!leafExists(live)) return;
  const destDir = path.join(root, "rejected");
  fs.mkdirSync(destDir, { recursive: true });
  const dest = vacantLeaf(destDir, `second_reply~${path.basename(live)}`);
  fs.renameSync(live, dest);
  fault("route:moved");
  res.rejected.push({ from: review.reviewer, file: dest, reason: `second reply in attempt ${attemptId}` });
}

/**
 * One reviewer outbox file. Rejections send no failure mail.
 * `acceptWrongName` claims a non-expected name only after the expected file was rejected for its contents.
 */
function routeReviewerFile(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, file: string, res: RouteResult, acceptWrongName: boolean): ReviewerFileOutcome {
  if (review.attemptId === undefined || review.inputId === undefined) {
    res.rejected.push({ from: review.reviewer, file, reason: "written outside a reviewer wake" });
    return "unbound";
  }
  const attemptId = review.attemptId;
  const leaf = path.basename(file);
  if (!acceptWrongName && leaf !== reviewReplyFileName(attemptId)) {
    res.rejected.push({ from: review.reviewer, file, reason: `not the reply file of attempt ${attemptId}` });
    return "basename";
  }
  // One reject, before any rename or sidecar: a name the dispatcher cannot derive its own file names from stays in the outbox.
  if (!isClaimableReviewerBasename(leaf)) {
    res.rejected.push({ from: review.reviewer, file, reason: "reviewer file name cannot be claimed (separator, NUL, or too long to archive)" });
    return "item";
  }
  if (!acceptWrongName) fault("review:before-open");
  if (!leafExists(file)) return "absent";
  const root = reviewerSettlementDir(reviewRunDir(project), attemptId);
  fs.mkdirSync(root, { recursive: true });
  const incoming = path.join(root, "incoming");
  if (leafExists(incoming)) throw new Error(`settlement incoming slot is already taken (${incoming})`);
  atomicWrite(path.join(root, INCOMING_LEAF_FILE), leaf);
  try {
    fs.renameSync(file, incoming);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
  fault("review:source-claimed");
  return finishIncoming(project, journal, review, res, root, incoming, leaf, attemptId);
}

/** Expected reply file first, then other non-hidden `.md` names in readdir order, without statting them to sort. */
function routeReviewerOutbox(project: ResolvedProject, journal: RouteJournal | undefined, review: ReviewRouting, dir: string, res: RouteResult): void {
  if (review.attemptId === undefined || review.inputId === undefined) {
    for (const name of reviewerMarkdownNames(dir)) res.rejected.push({ from: review.reviewer, file: path.join(dir, name), reason: "written outside a reviewer wake" });
    return;
  }
  const attemptId = review.attemptId;
  const expected = reviewReplyFileName(attemptId);
  const root = reviewerSettlementDir(reviewRunDir(project), attemptId);
  assertReviewerEvidence(project, journal, review, root, attemptId);
  const resumed = resumeControlled(project, journal, review, res, root, attemptId);
  let outcome: ReviewerFileOutcome;
  if (resumed !== undefined) {
    outcome = resumed;
    if (outcome === "delivered") quarantineLive(review, res, root, path.join(dir, expected), attemptId);
    // A replayed sibling's own outcome says nothing about the expected name: that gate comes from what was archived for it.
    else if (outcome !== "content" && expectedWasContentRejected(root, expected)) outcome = "content";
  } else {
    outcome = routeReviewerFile(project, journal, review, path.join(dir, expected), res, false);
    if (outcome === "absent" && expectedWasContentRejected(root, expected)) outcome = "content";
  }
  const names = reviewerMarkdownNames(dir);
  const others = names.filter((name) => name !== expected);
  const capped = others.slice(0, REVIEWER_OTHER_CAP);
  let deliveredSibling = false;
  for (const name of capped) {
    const file = path.join(dir, name);
    if (outcome === "content" && !deliveredSibling) {
      const sibling = routeReviewerFile(project, journal, review, file, res, true);
      if (sibling === "delivered") deliveredSibling = true;
      continue;
    }
    routeReviewerFile(project, journal, review, file, res, false);
  }
  if (others.length > REVIEWER_OTHER_CAP) res.rejected.push({ from: review.reviewer, file: dir, reason: "entry_cap" });
}

/** Validate each agent's outbox and move accepted mail into recipients' inboxes. Safe to run again after a crash. */
export function routeOutboxes(project: ResolvedProject, routing?: InstanceRouting, review?: ReviewRouting): RouteResult {
  const res: RouteResult = { delivered: [], rejected: [], warnings: [], asks: [], tierIgnored: [], playbookIgnored: [], readOnlyIgnored: [] };
  const journal = project.run ? new RouteJournal(project.run.dir) : undefined;
  for (const sender of Object.values(project.agents)) {
    const dir = outboxDir(project, sender.name);
    if (!fs.existsSync(dir)) continue;
    if (review !== undefined && sender.name === review.reviewer) {
      routeReviewerOutbox(project, journal, review, dir, res);
      continue;
    }
    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("."))
      .map((e) => path.join(dir, e.name))
      .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs || a.localeCompare(b));

    for (const file of files) {
      const source = sourceIdOf(sender.name, file);
      const reject = (reason: string, notify = true) => {
        if (notify)
          deliverOnce(project, journal, `reject:${source}`, {
            from: "dispatcher",
            to: sender.name,
            type: "failure",
            subject: `Message ${path.basename(file)} was rejected`,
            body: `Your outbox message \`${path.basename(file)}\` was not delivered: ${reason}\n\nIt was moved to \`rejected/\`.`,
          });
        const dest = path.join(dir, "rejected", path.basename(file));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(file, dest);
        fault("route:moved");
        res.rejected.push({ from: sender.name, file: dest, reason });
      };

      let parsed: { data: Record<string, unknown>; body: string };
      try {
        parsed = parseRaw(fs.readFileSync(file, "utf8"));
      } catch (e) {
        reject(`invalid message format (${(e as Error).message}). Expected frontmatter with "to", "type", "subject".`);
        continue;
      }
      const d = parsed.data;
      if (project.run?.layout === "run" && d.run_id !== undefined && String(d.run_id) !== project.run.id) {
        reject(`it is addressed to run "${String(d.run_id)}", but this is run "${project.run.id}"; mail never crosses runs.`);
        continue;
      }
      const type = (d.type ?? "reply") as MessageType;
      if (!MESSAGE_TYPES.includes(type) || type === "failure") {
        reject(`unknown or not allowed message type "${String(d.type)}" (use task, reply, ask or done).`);
        continue;
      }
      const subject = String(d.subject ?? "(no subject)");
      // `verdict` is how a reviewer's result is recorded (it ends up as a `Reviewed-by` trailer); it is only meaningful on a reply.
      let verdict: Verdict | undefined;
      if (d.verdict !== undefined && d.verdict !== null && d.verdict !== "") {
        if (!isVerdict(d.verdict) || type !== "reply") {
          reject(`verdict must be pass, changes_requested or fail, and only a \`reply\` carries one (got ${JSON.stringify(d.verdict)} on a ${type}). Leave the line out if you did not review anything.`);
          continue;
        }
        verdict = d.verdict;
      }

      if (type === "ask") {
        if (!sender.canAskUser) {
          reject(`you may not ask the user directly (can_ask_user is off for "${sender.name}"). Put the question in a reply to the lead ("${project.lead}"), who can ask.`);
          continue;
        }
        res.asks.push({ from: sender.name, subject, body: parsed.body, file, source });
        continue;
      }

      if (type === "done") {
        if (sender.name !== project.lead) {
          reject(`only the lead ("${project.lead}") may send a "done" message.`);
          continue;
        }
        const over = recordsOverBudget(project);
        if (over.length) {
          reject(
            `${over.map((x) => `records/${x.kind} hold ${x.bytes} bytes of active entries`).join(" and ")}; the budget is ${RECORDS_BUDGET} bytes (${RECORDS_BUDGET / 1024} KB) per kind. Merge entries, or mark obsolete ones "status: superseded" (or name them in a newer entry's "supersedes"), then send "done" again.`,
          );
          continue;
        }
        // Spec 30, D-09 layer 1: a decision on a proposal must be complete. Not for a solo run: its lead is the agent that wrote them and cannot fix them.
        const undecided = project.solo ? [] : checkDecisions(listProposals(project), project);
        if (undecided.length) {
          reject(
            `proposals have incomplete decisions: ${undecided
              .slice(0, 5)
              .map((x) => `${x.file} (${x.problem})`)
              .join("; ")}${undecided.length > 5 ? `; and ${undecided.length - 5} more` : ""}. Fix them (an accepted one needs accepted_as and decided, a rejected one reject_reason and decided), then send "done" again.`,
          );
          continue;
        }
        res.done = { from: sender.name, subject, body: parsed.body, file, meta: d };
        const ds = parseSteps(parsed.body);
        if (ds.length) res.steps = ds;
        continue;
      }

      const targets = Array.isArray(d.to) ? d.to.map(String) : d.to ? [String(d.to)] : [];
      if (targets.length === 0) {
        reject(`missing "to".`);
        continue;
      }
      const roleOf = (n: string) => roleOfName(project.agents, n);
      if (sender.instance) {
        const same = targets.find((t) => t !== sender.name && roleOf(t) === roleOf(sender.name));
        if (same !== undefined) {
          reject(`cannot message another instance of your own role ("${same}" is an instance of "${roleOf(sender.name)}"). Put what it needs in your reply to the lead.`);
          continue;
        }
      }
      const bad = targets.find(
        (t) => !project.agents[t] || t === sender.name || (sender.canMessage !== "all" && !sender.canMessage.includes(roleOf(t))),
      );
      if (bad !== undefined) {
        const why = !project.agents[bad]
          ? `no such agent "${bad}"`
          : bad === sender.name
            ? "cannot message yourself"
            : `you may only message: ${(sender.canMessage as string[]).join(", ") || "(nobody)"}`;
        reject(why + ".");
        continue;
      }

      // `parallel` is read here from the outbox file, but only a verdict on it is kept: it goes to the journal (never back into the mail).
      const flags = new Map<string, ReturnType<typeof parallelFlag>>();
      if (routing && d.parallel !== undefined) {
        for (const t of targets) {
          const role = roleOf(t);
          flags.set(t, parallelFlag({ value: d.parallel, senderIsLead: sender.name === project.lead, type, replyTo: d.reply_to, thread: d.thread, cap: routing.cap(role) }));
        }
        if ([...flags.values()].includes("invalid")) {
          reject(`parallel must be true or false (YAML boolean), not ${JSON.stringify(d.parallel)}. Write \`parallel: true\` on a new task to run it in a parallel instance, or leave the line out.`);
          continue;
        }
      }

      // `tier` is judged per recipient like `parallel`, before the duplicate check, which needs the effective tier (spec 24.5.2, 24.5.4).
      const tiers = new Map<string, ReturnType<typeof tierFlag>>();
      for (const t of targets) tiers.set(t, tierFlag({ value: d.tier, senderIsLead: sender.name === project.lead, type, recipientTiers: project.agents[t]?.tiers }));
      if ([...tiers.values()].includes("invalid")) {
        reject(`tier must be low, mid or high, not ${JSON.stringify(d.tier)}. Write \`tier: low\` (or mid/high) on a task to run it on a cheaper model, or leave the line out to use the member's own model.`);
        continue;
      }
      const tierOf = (to: string): Tier | undefined => {
        const f = tiers.get(to);
        return f === "low" || f === "mid" || f === "high" ? f : undefined;
      };

      // `playbook` and `read_only` are the lead's, on a task. Only a value that took effect reaches the mail.
      const pf = playbookFlag({ value: d.playbook, senderIsLead: sender.name === project.lead, type });
      if (pf === "invalid") {
        reject(`playbook must be investigate, fix, feature or refactor, not ${JSON.stringify(d.playbook)}. Write it on a new task, or leave the line out.`);
        continue;
      }
      const rf = readOnlyFlag({ value: d.read_only, senderIsLead: sender.name === project.lead, type });
      if (rf === "invalid") {
        reject(`read_only must be true or false (YAML boolean), not ${JSON.stringify(d.read_only)}.`);
        continue;
      }
      const playbook: Playbook | undefined = typeof pf === "string" && pf !== "absent" ? pf : undefined;
      const readOnly = effectiveReadOnly(playbook, rf);

      const baseMissing = missingSections(type, parsed.body);
      const shapeMissing = extraSections(playbook).filter((s) => sectionText(parsed.body, s) === undefined);
      const missing = [...baseMissing, ...shapeMissing];
      const acceptance = type === "task" ? acceptanceIssues(parsed.body) : [];
      if ((missing.length || acceptance.length) && project.run?.layout === "run") {
        const base = formatRejectionKey(sender.name, type, subject);
        const runDir = project.run.dir;
        // Each reason has its own count; only a reason that is still under the cap holds the mail back (and uses up one try).
        const reasons = [
          { present: baseMissing.length > 0, key: base },
          { present: shapeMissing.length > 0, key: `${base}:shape` },
          { present: acceptance.length > 0, key: `${base}:acceptance` },
        ].filter((r) => r.present);
        const persistent = shapeMissing.length > 0 || acceptance.length > 0;
        if (persistent || reasons.some((r) => formatRejections(runDir, r.key) < MAX_FORMAT_REJECTIONS)) {
          const held = reasons.filter((r) => persistent || formatRejections(runDir, r.key) < MAX_FORMAT_REJECTIONS);
          const n = Math.max(...held.map((r) => countFormatRejection(runDir, r.key)));
          const parts = [
            ...(missing.length ? [`this ${type} is missing required section(s): ${missing.map((s) => `\`## ${s}\``).join(", ")}.`] : []),
            ...acceptance.map((s) => `${s}.`),
          ];
          const tail = persistent
            ? `(Attempt ${n}. A missing \`## Shape\`, or an acceptance line that is not a command, a file or a test name, is not delivered.)`
            : `(Attempt ${n} of ${MAX_FORMAT_REJECTIONS}; after that it is delivered with a warning.)`;
          reject(
            `${parts.join(" ")} Fix them and send it again (an empty section is written \`None\`, except \`## Acceptance criteria\`, which needs a command, a file name or a test name; a lone word in backticks is rejected too). ${tail}`,
          );
          continue;
        }
      }
      const replyTo = d.reply_to ? String(d.reply_to) : undefined;
      const thread = d.thread ? String(d.thread) : undefined;
      // Mail whose delivery was already planned (a replay after a crash) is not a repeat of itself.
      const repeats = new Map<string, Message>();
      for (const to of targets) {
        if (journal?.get(source, to)) continue;
        const earlier = earlierDuplicate(project, sender.name, to, type, replyTo, parsed.body, !!routing?.held(roleOf(to)), tierOf(to) ?? "high", playbook, readOnly);
        if (earlier) repeats.set(to, earlier);
      }
      const repeatNote = (): string =>
        [...repeats]
          .map(([to, m]) => `to "${to}" it repeats mail ${m.meta.id} ("${m.meta.subject}", ${m.meta.created}) with the same content`)
          .join("; ");
      const REPEAT_HELP =
        "Do not send it again: if that mail has not been answered yet, wait for the reply; if you need something different, change what you ask for; if the work is finished, the lead sends `done`.";
      // A failure mail wakes the sender; an agent that answers with the same text again would be woken forever, so after
      // MAX_DUPLICATE_NOTICES notices for the same repeated mail the repeat is still set aside and logged, but not announced.
      // Bound to a run directory (either layout); a project-only mailbox has no place to count and stays unbounded.
      const notifyRepeat =
        !repeats.size ||
        !project.run ||
        shouldNotifyDuplicate(project.run.dir, duplicateNoticeKey(sender.name, [...repeats].map(([to, m]) => [to, m.meta.id])), source);
      if (repeats.size === targets.length) {
        reject(`it is a duplicate: ${repeatNote()}, so it was not sent again. ${REPEAT_HELP}`, notifyRepeat);
        continue;
      }
      if (repeats.size) {
        if (notifyRepeat)
          deliverOnce(project, journal, `dup:${source}`, {
            from: "dispatcher",
            to: sender.name,
            type: "failure",
            subject: `Part of ${path.basename(file)} was not sent`,
            body: `Your outbox message \`${path.basename(file)}\` was delivered, except that ${repeatNote()}. ${REPEAT_HELP}`,
          });
        res.rejected.push({ from: sender.name, file, reason: `duplicate: ${repeatNote()}` });
      }
      const body = missing.length || acceptance.length ? `${formatWarning(type, missing, acceptance)}\n\n${parsed.body}` : parsed.body;
      if (sender.name === project.lead) {
        const st = parseSteps(parsed.body);
        if (st.length) res.steps = st;
      }
      for (const to of targets) {
        if (repeats.has(to)) continue;
        const flag = flags.get(to);
        const role = roleOf(to);
        const tf = tiers.get(to);
        if (typeof tf === "object" && !journal?.get(source, to)) res.tierIgnored.push({ from: sender.name, id: deterministicId(source, to), to, subject, type, reason: tf.ignored });
        if (typeof pf === "object" && !journal?.get(source, to)) res.playbookIgnored.push({ from: sender.name, id: deterministicId(source, to), to, subject, type, reason: pf.ignored });
        if (typeof rf === "object" && !journal?.get(source, to)) res.readOnlyIgnored.push({ from: sender.name, id: deterministicId(source, to), to, subject, type, reason: rf.ignored });
        if (typeof flag === "object" && !journal?.get(source, to)) routing?.ignored(flag.ignored, { from: sender.name, id: deterministicId(source, to), to, subject });
        // The first valid parallel task makes the role's instances durable before a single file of this mail exists.
        if (routing && flag === "on" && !routing.held(role)) routing.enable(role);
        const held = !!routing?.held(role);
        const { msg, fresh } = deliverOnce(
          project,
          journal,
          source,
          { from: sender.name, to, type, subject, body, thread, reply_to: replyTo, ...(tierOf(to) ? { tier: tierOf(to) } : {}), ...(playbook ? { playbook } : {}), ...(readOnly ? { read_only: true as const } : {}) },
          {
            ...(held ? { held: true } : {}),
            ...(held && flag === "on" ? { parallel: true } : {}),
            ...(routing?.held(roleOf(sender.name)) ? { from: sender.name } : {}),
          },
        );
        if (!fresh) continue;
        res.delivered.push({ from: sender.name, to, id: msg.meta.id, file: msg.file, type, subject, ...(verdict ? { verdict } : {}) });
        if (missing.length || acceptance.length) res.warnings.push({ from: sender.name, id: msg.meta.id, subject, missing, ...(acceptance.length ? { acceptance } : {}) });
      }
      fault("route:source-done");
      fs.mkdirSync(path.join(dir, "sent"), { recursive: true });
      fs.renameSync(file, path.join(dir, "sent", path.basename(file)));
      fault("route:moved");
    }
  }
  return res;
}
