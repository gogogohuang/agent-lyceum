import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IntentReference, IntentRoot } from "./intent-contract.js";
import { type RoutedTask, taskReference } from "./intent-mail.js";
import YAML from "yaml";
import type { ResolvedProject } from "./config.js";
import { duplicateNoticeKey, shouldNotifyDuplicate } from "./duplicate-notices.js";
import { acceptanceIssues, formatWarning, missingSections, parseSteps, sectionText, type Step } from "./format.js";
import { readAskReply } from "./ask-reply.js";
import { revisionHistory, revisionProblem } from "./revision-workflow.js";
import { atomicWrite, isRealDir, readRegularFileNoFollow } from "./fs-util.js";
import { countFormatRejection, formatRejectionKey, formatRejections, MAX_FORMAT_REJECTIONS } from "./format-rejections.js";
import { type InstanceCap, parallelFlag, roleOfName } from "./instances.js";
import type { Tier } from "./schema.js";
import { effectiveTier, tierFlag } from "./tiers.js";
import { effectiveReadOnly, extraSections, playbookFlag, readOnlyFlag, type Playbook } from "./playbook.js";
import { isCommitId, isVerdict, type Verdict } from "./attribution.js";
import { deterministicId, fault, RouteJournal, sourceIdOf } from "./message-store.js";
import { inboxDir, outboxDir, sharedDir } from "./policy.js";
import { checkDecisions, listProposals } from "./proposals.js";
import { RECORDS_BUDGET, recordsOverBudget } from "./records.js";
import { must } from "./assert.js";
import { isDuplicateRejectionEnabled } from "./wake-skip.js";

export { atomicWrite };

export const MESSAGE_TYPES = ["task", "reply", "failure", "done", "ask"] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export interface MessageMeta {
  id: string;
  from: string;
  to: string;
  thread: string;
  reply_to?: string;
  task_intent?: IntentReference;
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
  /** A reply's review result. Written only when set (spec 33 / #210). Absent on pre-upgrade mail. */
  verdict?: Verdict;
  review_head?: string;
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
  task_intent?: IntentReference;
  /** Written to the mail only when set (spec 24.5.3), so mail without it is unchanged. */
  tier?: Tier;
  /** Written to the mail only when set; a task from the lead that named a valid playbook. */
  playbook?: Playbook;
  /** Written to the mail only as `true`. */
  read_only?: true;
  /** Written to the mail only when set (a reply's review result). */
  verdict?: Verdict;
  review_head?: string;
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
    ...(input.task_intent ? { task_intent: input.task_intent } : {}),
    type: input.type,
    subject: input.subject,
    created: input.created ?? new Date().toISOString(),
    ...(project.run?.layout === "run" ? { run_id: project.run.id } : {}),
    ...(input.tier ? { tier: input.tier } : {}),
    ...(input.playbook ? { playbook: input.playbook } : {}),
    ...(input.read_only ? { read_only: true as const } : {}),
    ...(input.verdict ? { verdict: input.verdict } : {}),
    ...(input.review_head ? { review_head: input.review_head } : {}),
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
    ...(input.task_intent ? { task_intent: input.task_intent } : {}),
    type: input.type,
    subject: input.subject,
    created: planned.created,
    ...(project.run?.layout === "run" ? { run_id: project.run.id } : {}),
    ...(input.tier ? { tier: input.tier } : {}),
    ...(input.playbook ? { playbook: input.playbook } : {}),
    ...(input.read_only ? { read_only: true as const } : {}),
    ...(input.verdict ? { verdict: input.verdict } : {}),
    ...(input.review_head ? { review_head: input.review_head } : {}),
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

/** Reconstruct team returns across wake-ups, including mail moved to read/. */
export function teamRevisions(project: ResolvedProject): ReturnType<typeof revisionHistory> {
  if (project.solo || project.run?.layout !== "run") return [];
  const inbox = inboxDir(project, project.lead);
  if (!isRealDir(inbox)) return [];
  const messages: Message[] = [];
  for (const dir of [inbox, path.join(inbox, "read")]) {
    if (!isRealDir(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      try {
        const m = readMessageNoFollow(path.join(dir, entry.name));
        if (m.meta.run_id !== project.run.id) continue;
        if (m.meta.from === "user" || Object.hasOwn(project.agents, m.meta.from)) messages.push(m);
      } catch {
        // Unreadable mail is handled separately by listUnread.
      }
    }
  }
  messages.sort((a, b) => path.basename(a.file).localeCompare(path.basename(b.file)));
  return revisionHistory(messages, readAskReply(project.run.dir)?.questions ?? [], project.lead);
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
  delivered: { from: string; to: string; id: string; file: string; type: MessageType; subject: string; /** A reply's `verdict:` (a review result). */ verdict?: Verdict; reviewHead?: string }[];
  rejected: { from: string; file: string; reason: string }[];
  /** Mail that was delivered but lacks required sections (see format.ts). */
  warnings: { from: string; id: string; subject: string; missing: string[]; /** `acceptanceIssues` sentences; kept apart from the heading names in `missing`. */ acceptance?: string[] }[];
  /** The lead's `done`. Its file stays in the outbox until the caller has stored the result and calls `finishDone`. */
  done?: { mailDigest: string; from: string; subject: string; body: string; file: string; meta: Record<string, unknown> };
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
  /**
   * Duplicate outbox mail that was not delivered again (reporting only: does not change delivery, moves, rejections,
   * notices or the journal). `earlierAt` is the directory where the earlier mail was found.
   */
  duplicates: { from: string; to: string; source: string; duplicateOf: string; earlierAt: "inbox" | "pending" | "read" }[];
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

/** Which mailbox directory an earlier-duplicate hit came from. */
function duplicateLocationOf(dir: string): "inbox" | "pending" | "read" {
  const base = path.basename(dir);
  if (base === PENDING_DIR) return "pending";
  if (base === "read") return "read";
  return "inbox";
}

/**
 * An earlier mail from `from` to `to` with the same type, the same reply target and the same text (unread or already read):
 * sending it again changes nothing and is how two agents end up in a loop. Texts too short to mean anything are never duplicates.
 *
 * When `verdictRevisions` is true (never-reopened isolated `run` layout only), `verdict` is compared only when the
 * earlier mail already carries a `verdict` key (stamped by a binary that writes it). An unstamped earlier mail matches
 * as today, ignoring the new message's verdict. When `verdictRevisions` is false (default; reopened runs, legacy layout,
 * or no context), verdict is ignored and a same-body same-target repeat is a duplicate (pre-#210).
 */
function earlierDuplicate(
  project: ResolvedProject,
  from: string,
  to: string,
  type: string,
  replyTo: string | undefined,
  body: string,
  held = false,
  tier: Tier = "high",
  playbook?: Playbook,
  readOnly = false,
  verdict?: Verdict,
  verdictRevisions = false,
  reviewHead?: string,
  ref?: IntentReference,
): { message: Message; earlierAt: "inbox" | "pending" | "read" } | undefined {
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
        if (
          m.meta.from === from &&
          m.meta.type === type &&
          (m.meta.reply_to ?? "") === (replyTo ?? "") &&
          m.meta.task_intent?.revision === ref?.revision &&
          m.meta.task_intent?.unitId === ref?.unitId &&
          (!ref || (m.meta.task_intent?.pathIds.length === ref.pathIds.length &&
            ref.pathIds.every(id => m.meta.task_intent?.pathIds.includes(id)))) &&
          sameText(m.body) === text &&
          effectiveTier(m.meta) === tier &&
          m.meta.playbook === playbook &&
          (m.meta.read_only === true) === readOnly &&
          m.meta.review_head === reviewHead &&
          (!verdictRevisions || m.meta.verdict === undefined || m.meta.verdict === verdict)
        ) {
          return { message: m, earlierAt: duplicateLocationOf(d) };
        }
      } catch {
        /* an unreadable file is not a duplicate of anything */
      }
    }
  }
  return undefined;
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

export function assertDoneMail(done: NonNullable<RouteResult["done"]>, expected = done.mailDigest): void {
  const bytes = readRegularFileNoFollow(done.file);
  if (!bytes || expected !== done.mailDigest || crypto.createHash("sha256").update(bytes).digest("hex") !== expected)
    throw Error("Changed or missing done mail: " + done.file);
}

/**
 * Validate each agent's outbox and move accepted mail into recipients' inboxes. Safe to run again after a crash.
 * `verdictRevisions` (default false) enables the first-segment verdict-only correction; callers decide from run state
 * and mail layout, never from outbox contents.
 */
export function routeOutboxes(
  project: ResolvedProject, routing?: InstanceRouting, verdictRevisions = false,
  root?: IntentRoot, pinTask?: (task: RoutedTask, message: {subject:string; body:string}) => void,
): RouteResult {
  const res: RouteResult = { delivered: [], rejected: [], warnings: [], asks: [], tierIgnored: [], playbookIgnored: [], readOnlyIgnored: [], duplicates: [] };
  const journal = project.run ? new RouteJournal(project.run.dir) : undefined;
  let revisions: ReturnType<typeof teamRevisions> | undefined;
  for (const sender of Object.values(project.agents)) {
    const dir = outboxDir(project, sender.name);
    if (!fs.existsSync(dir)) continue;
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
      let raw: Buffer;
      try {
        raw = fs.readFileSync(file);
        parsed = parseRaw(raw.toString("utf8"));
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
      if (d.task_intent !== undefined && (type !== "task" || sender.name !== project.lead)) {
        reject("Only the lead may include task_intent on a task.");
        continue;
      }
      const subject = String(d.subject ?? "(no subject)");
      // `verdict` is how a reviewer's result is recorded (it ends up as a `Reviewed-by` trailer); it is meaningful on a reply or a pinned solo review.
      let verdict: Verdict | undefined;
      if (d.verdict !== undefined && d.verdict !== null && d.verdict !== "") {
        if (!isVerdict(d.verdict) || (type !== "reply" && !(type === "done" && project.solo === "run" && isCommitId(d.review_head)))) {
          reject(`verdict must be pass, changes_requested or fail, and only a \`reply\` or a solo review \`done\` with \`review_head\` carries one (got ${JSON.stringify(d.verdict)} on a ${type}). Leave the line out if you did not review anything.`);
          continue;
        }
        verdict = d.verdict;
      }
      const reviewHead = d.review_head;
      if (reviewHead !== undefined && (!verdict || !isCommitId(reviewHead))) {
        reject("review_head requires a verdict and a full lowercase Git commit ID.");
        continue;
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
        res.done = { mailDigest: crypto.createHash("sha256").update(raw).digest("hex"), from: sender.name, subject, body: parsed.body, file, meta: d };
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
      let readOnly = effectiveReadOnly(playbook, rf);
      let ref: IntentReference | undefined;
      if (type === "task" && (root || d.task_intent !== undefined)) {
        const target = targets[0];
        ref = project.run?.layout === "run" && target && sender.name === project.lead && targets.length === 1
          ? taskReference(d.task_intent, root, roleOf(target), readOnly) : undefined;
        if (!ref || (d.thread != null && d.thread !== d.reply_to) ||
            (d.reply_to != null && (typeof d.reply_to !== "string" || !d.reply_to.trim()))) {
          reject("Provide a current task_intent reference for one matching role. Use only reply_to to revise an assignment.");
          continue;
        }
        const unit = root?.intent.contract.units.find(u => u.id === ref?.unitId);
        if (unit && !unit.pathIds.length) readOnly = true;
      }

      if (sender.name === project.lead && type === "task") {
        revisions ??= teamRevisions(project);
        const problem = revisionProblem(revisions, parsed.body, readOnly ? "review" : "fix", String(d.reply_to ?? ""));
        if (problem) {
          reject(problem);
          continue;
        }
      }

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
      const repeats = new Map<string, { message: Message; earlierAt: "inbox" | "pending" | "read" }>();
      for (const to of targets) {
        if (journal?.get(source, to)) continue;
        // Spec 33 §4 test seam: when false, skip earlierDuplicate so the repeat is delivered (comparison only).
        const earlier = isDuplicateRejectionEnabled()
          ? earlierDuplicate(
              project,
              sender.name,
              to,
              type,
              replyTo,
              parsed.body,
              !!routing?.held(roleOf(to)),
              tierOf(to) ?? "high",
              playbook,
              readOnly,
              verdict,
              verdictRevisions,
              isCommitId(reviewHead) ? reviewHead : undefined,
              ref,
            )
          : undefined;
        if (earlier) repeats.set(to, earlier);
      }
      const noteDuplicates = () => {
        for (const [to, hit] of repeats) {
          res.duplicates.push({
            from: sender.name,
            to,
            source,
            duplicateOf: hit.message.meta.id,
            earlierAt: hit.earlierAt,
          });
        }
      };
      const repeatNote = (): string =>
        [...repeats]
          .map(([to, hit]) => `to "${to}" it repeats mail ${hit.message.meta.id} ("${hit.message.meta.subject}", ${hit.message.meta.created}) with the same content`)
          .join("; ");
      const REPEAT_HELP =
        "Do not send it again: if that mail has not been answered yet, wait for the reply; if you need something different, change what you ask for; if the work is finished, the lead sends `done`.";
      // A failure mail wakes the sender; an agent that answers with the same text again would be woken forever, so after
      // MAX_DUPLICATE_NOTICES notices for the same repeated mail the repeat is still set aside and logged, but not announced.
      // Bound to a run directory (either layout); a project-only mailbox has no place to count and stays unbounded.
      const notifyRepeat =
        !repeats.size ||
        !project.run ||
        shouldNotifyDuplicate(project.run.dir, duplicateNoticeKey(sender.name, [...repeats].map(([to, hit]) => [to, hit.message.meta.id])), source);
      if (repeats.size === targets.length) {
        noteDuplicates();
        reject(`it is a duplicate: ${repeatNote()}, so it was not sent again. ${REPEAT_HELP}`, notifyRepeat);
        continue;
      }
      if (repeats.size) {
        noteDuplicates();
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
        // Capture from the validated outbox before delivery. A crash can replay
        // this callback with the same id, so the scheduler must pin idempotently.
        if (ref && root && project.run && pinTask) {
          pinTask({
            ...ref, pathIds: [...ref.pathIds], runId: project.run.id, role, readOnly,
            fingerprint: root.fingerprint, taskId: deterministicId(source, to),
            ...(replyTo ? { replyTo } : {}),
          }, {subject, body});
        }
        const { msg, fresh } = deliverOnce(
          project,
          journal,
          source,
          {
            from: sender.name,
            to,
            type,
            subject,
            body,
            thread,
            reply_to: replyTo,
            ...(ref ? { task_intent: ref } : {}),
            ...(tierOf(to) ? { tier: tierOf(to) } : {}),
            ...(playbook ? { playbook } : {}),
            ...(readOnly ? { read_only: true as const } : {}),
            ...(verdict ? { verdict } : {}),
            ...(isCommitId(reviewHead) ? { review_head: reviewHead } : {}),
          },
          {
            ...(held ? { held: true } : {}),
            ...(held && flag === "on" ? { parallel: true } : {}),
            ...(routing?.held(roleOf(sender.name)) ? { from: sender.name } : {}),
          },
        );
        if (!fresh) continue;
        res.delivered.push({ from: sender.name, to, id: msg.meta.id, file: msg.file, type, subject, ...(verdict ? { verdict } : {}), ...(isCommitId(reviewHead) ? { reviewHead } : {}) });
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
