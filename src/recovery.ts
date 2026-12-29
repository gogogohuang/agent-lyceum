import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { sha256Of } from "./context-manifest.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { withMutexFile } from "./project-lock.js";
import { requestId } from "./review-ledger.js";
import { diagnosticJson } from "./redaction.js";
import type { RunState } from "./run-store.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const meta = z.object({
  v: z.literal(1), run: z.string(), id: digest, at: z.string(), source: z.string(), round: z.number().int(),
  attempt: z.string().optional(), head: z.string().optional(), previous: digest.nullable(),
  sha256: digest, masked: z.boolean(), bytes: z.number().int(),
}).strict();
type Meta = z.infer<typeof meta>;
type Location = Pick<Meta, "round" | "attempt" | "head">;
export type RecoveryEvent = Meta & { data: Record<string, unknown> };
const root = (dir: string) => path.join(dir, "recovery");
const limit = 16 * 1024 * 1024;

export function requiredText(file: string, cap = limit): string {
  // Avoid a cap-sized allocation for every small event. The opened descriptor is still checked independently.
  const size = fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const r = readRegularFileCappedNoFollow(file, Math.min(cap, size));
  if (!r.ok || r.truncated) throw new Error(`Recovery evidence missing, unsafe or oversized: ${path.basename(file)}`);
  return r.buf.toString("utf8");
}

function keyFor(dir: string) {
  if (!isRealDir(root(dir))) throw new Error("Missing or unsafe recovery directory");
  return Buffer.from(digest.parse(requiredText(path.join(root(dir), "key"), 64)), "hex");
}

function index(dir: string): Meta[] {
  let rows: Meta[];
  try {
    rows = z.array(meta).min(1).parse(JSON.parse(requiredText(path.join(root(dir), "index.json"))));
  } catch {
    throw new Error("Missing or invalid recovery index");
  }
  for (const [i, row] of rows.entries()) {
    if (row.run !== path.basename(dir) || row.previous !== (rows[i - 1]?.sha256 ?? null)) throw new Error("Broken recovery chain");
  }
  return rows;
}

function decode(dir: string, key: Buffer, row: Meta): RecoveryEvent {
  const { sha256, ...header } = row;
  const encoded = requiredText(path.join(root(dir), sha256), 2 * limit);
  const aad = JSON.stringify(header);
  if (sha256Of(aad + encoded) !== sha256) throw new Error(`Corrupt recovery evidence: ${row.id}`);
  const bytes = Buffer.from(encoded, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(bytes.subarray(12, 28));
  const plain = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
  return { ...row, data: JSON.parse(plain.toString("utf8")) };
}

/** Only the dispatcher reads full snapshots. Never include them in export, metrics or proposal prompts. */
export function readRecovery(dir: string): RecoveryEvent[] {
  const key = keyFor(dir);
  return index(dir).map((row) => decode(dir, key, row));
}

export function startRecovery(dir: string, policy: string, models?: unknown) {
  fs.mkdirSync(root(dir), { mode: 0o700 });
  fs.writeFileSync(path.join(root(dir), "key"), randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  return append(dir, "task", "task", { round: 0 }, { policy, ...(models ? { models } : {}), ...documentAt(dir, "task.md") }, true);
}

function documentAt(dir: string, name: string) {
  const text = requiredText(path.join(dir, name));
  return { name, text, digest: sha256Of(text) };
}

export function followupEvidence(dir: string, n: number, round: number, fix: boolean) {
  record(dir, "followup", String(n), { round }, { ...documentAt(dir, `followups/${n}.md`), fix });
}

export function recoveryEventId(run: string, source: string, identity: string) {
  return sha256Of(JSON.stringify([run, source, identity]));
}

export function record(dir: string, source: string, identity: string, loc: Location, data: Record<string, unknown>) {
  return append(dir, source, identity, loc, data, false);
}

function append(dir: string, source: string, identity: string, loc: Location, data: Record<string, unknown>, first: boolean) {
  writeBatch(dir, [{ source, identity, loc, data }], first);
  return recoveryEventId(path.basename(dir), source, identity);
}

type PendingEvent = { source: string; identity: string; loc: Location; data: Record<string, unknown> };

export class RecoveryConflict extends Error {
  constructor(source: string, readonly ordinal: number) {
    super(`Conflicting recovery event: ${source}`);
  }
}

export function recordBatch(dir: string, events: PendingEvent[]) {
  writeBatch(dir, events, false);
}

function writeBatch(dir: string, events: PendingEvent[], first: boolean) {
  const key = keyFor(dir);
  const run = path.basename(dir);
  withMutexFile(path.join(root(dir), "lock"), () => {
    const rows = first ? [] : index(dir);
    const pending = new Map<string, string>();
    const blobs = new Map<string, string>();
    for (const [ordinal, { source, identity, loc, data }] of events.entries()) {
      const id = recoveryEventId(run, source, identity);
      const existing = rows.find((r) => r.id === id);
      const plain = diagnosticJson(data);
      if (existing) {
        const previous = pending.get(id) ?? JSON.stringify(decode(dir, key, existing).data);
        if (previous !== plain) throw new RecoveryConflict(source, ordinal);
        continue;
      }
      pending.set(id, plain);
      const bytes = Buffer.byteLength(plain);
      if (bytes > limit) throw new Error(`Recovery snapshot exceeds 16 MiB: ${source}`);
      const header = meta.omit({ sha256: true }).parse({
        v: 1, run, id, at: new Date().toISOString(), source, ...loc, previous: rows.at(-1)?.sha256 ?? null,
        masked: plain !== JSON.stringify(data), bytes,
      });
      const aad = JSON.stringify(header);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(aad));
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      const encoded = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
      const sha256 = sha256Of(aad + encoded);
      rows.push({ ...header, sha256 });
      blobs.set(sha256, encoded);
    }
    if (!blobs.size) return;
    // Only the final index rename publishes events, even if the process dies between blobs.
    const serialized = JSON.stringify(rows);
    if (Buffer.byteLength(serialized) > limit) throw new Error("Recovery index exceeds 16 MiB");
    const options = { flag: "wx", mode: 0o600, flush: true };
    for (const [digest, encoded] of blobs) fs.writeFileSync(path.join(root(dir), digest), encoded, options);
    const tmp = path.join(root(dir), randomUUID());
    fs.writeFileSync(tmp, serialized, options);
    fs.renameSync(tmp, path.join(root(dir), "index.json"));
  }, "recovery index");
}

export function checkRecovery(dir: string, state: RunState, policy?: string) {
  const rows = readRecovery(dir);
  const task = rows[0]!;
  if (task.id !== state.recovery || task.source !== "task" || task.run !== state.run_id) throw new Error("Wrong recovery task");
  if (policy && task.data.policy !== policy) throw new Error("Recovery policy conflict: restore original permissions, reviewer and verification settings");
  const count = state.reopened?.length ?? 0;
  const followups = path.join(dir, "followups");
  if (fs.existsSync(followups) && (!isRealDir(followups) || fs.readdirSync(followups).filter((f) => /^\d+\.md$/.test(f)).length !== count)) {
    throw new Error("Unexpected recovery followups");
  }
  if (count && !isRealDir(path.join(dir, "followups"))) throw new Error("Missing recovery followups");
  const docs = rows.filter((r) => r.source === "task" || r.source === "followup");
  if (docs.length !== count + 1) throw new Error("Incomplete recovery followups");
  const deliveries: string[] = [];
  for (const [i, row] of docs.entries()) {
    const name = i ? `followups/${i}.md` : "task.md";
    const doc = documentAt(dir, name);
    const id = requestId(doc.text);
    if (!row.data.fix && deliveries.at(-1) !== id) deliveries.push(id);
    if (row.data.digest !== doc.digest) throw new Error(`Recovery requirements changed: ${name}. Use a follow-up.`);
  }
  if (state.deliveries && JSON.stringify(deliveries) !== JSON.stringify(state.deliveries)) throw new Error("Recovery delivery history changed");
  const plan = rows.find((r) => r.source === "plan");
  if (plan && documentAt(dir, "plan.json").digest !== plan.data.digest) throw new Error("Recovery plan changed");
  for (const wake of state.wakes) {
    if (!rows.some((r) => r.source === "input" && r.round === wake.round) && wake.error !== "interrupted") throw new Error("Missing recovery attempt");
  }
  if (state.ended_at && !rows.some((r) => r.source === "end" && r.round === state.rounds && r.head === state.result_branch?.head)) {
    throw new Error("Missing recovery result or changed head");
  }
  if (state.review && !rows.some((r) => r.source === "gate" && r.round === state.rounds && r.data.verdict === state.review)) {
    throw new Error("Missing recovery review outcome");
  }
  return rows;
}

/** Minimal read model for eval, knowledge review and cleanup. No free text from runtime inputs or outputs. */
export function evidenceIndex(rows: RecoveryEvent[]) {
  return rows.map(({ data, ...row }) => ({
    ...row, status: data.status, related: data.related, runtime: data.runtime, verdict: data.verdict,
  }));
}

export function archiveRecovery(dir: string, projectRoot: string, state: RunState) {
  if (!state.recovery) return;
  const events = evidenceIndex(checkRecovery(dir, state));
  const dest = path.join(projectRoot, "recovery-evidence");
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  if (!isRealDir(dest)) throw new Error("Unsafe recovery archive");
  const file = path.join(dest, path.basename(dir) + ".json");
  const text = diagnosticJson({ v: 1, content: "expired", events, digest: sha256Of(JSON.stringify(events)) });
  if (!fs.existsSync(file)) fs.writeFileSync(file, text, { flag: "wx", mode: 0o600, flush: true });
  if (requiredText(file) !== text) throw new Error("Recovery archive mismatch");
}

export function saveVerification(dir: string, state: RunState, result: NonNullable<RunState["verify"]>[number], head?: string) {
  const rows = readRecovery(dir);
  const input = rows.slice().reverse().find((e) => e.source === "input");
  const previous = rows.slice().reverse().find((e) => e.source === "verify");
  const related = [input, previous, ...rows.filter((e) => e.source === "correction" && e.round === state.rounds)].flatMap((e) => e ? [e.id] : []);
  if (!isRealDir(path.join(dir, "verify"))) throw new Error("Unsafe verification directory");
  const outputs = result.commands.map((c) => requiredText(path.join(dir, c.log)));
  const failed = result.commands.find((c) => c.timed_out || c.error || c.exit !== 0);
  record(dir, "verify", result.commands.map((c) => c.log).join(","), { round: state.rounds, attempt: input?.attempt, head }, {
    ...result, outputs, truncated: outputs.map((s) => s.startsWith("[agent-lyceum: output truncated")), related, status: result.passed ? "confirmed" : "unresolved",
    expected: "all configured checks pass", actual: result.passed ? "pass" : "fail", cause: null,
    trigger: failed?.name ?? result.source, impact: result.passed ? "verification passed" : "delivery blocked",
    before: previous?.id, after: result.commands.map((c) => c.log), prevention: null,
  });
}
