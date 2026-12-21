import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readRegularFileCappedNoFollow } from "./fs-util.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const keySchema = z.strictObject({
  epoch: z.number().int().positive(),
  nonce: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/),
  stageDigest: digest,
  mailDigest: digest,
});
const receiptSchema = z.discriminatedUnion("phase", [
  z.strictObject({
    phase: z.literal("intent"),
    report: z.string().min(1),
    verify: z.strictObject({ index: z.number().int().nonnegative(), record: z.string().min(1) }).nullable(),
    inputsDigest: digest,
    probePin: digest.optional(),
    git: z.strictObject({ parent: sha, branch: z.string().min(1), index: sha }).optional(),
    tree: sha,
  }),
  z.strictObject({ phase: z.literal("accepted") }),
  z.strictObject({ phase: z.literal("results"), reportDigest: digest }),
  z.strictObject({
    phase: z.literal("finalizing"),
    parent: sha,
    tree: sha,
    branch: z.string().regex(/\S/),
    marker: z.string().regex(/\S/),
  }),
  z.strictObject({ phase: z.literal("finalized"), sha, tree: sha }),
  z.strictObject({ phase: z.literal("manifest"), snapshotId: digest, manifestDigest: digest }),
  z.strictObject({ phase: z.literal("pointer"), snapshotId: digest }),
]);
export type JournalKey = z.infer<typeof keySchema>;
export type Receipt = z.infer<typeof receiptSchema>;
export interface Journal {
  key: JournalKey;
  receipts: Receipt[];
}
const phases = receiptSchema.options.map((option) => option.shape.phase.value);
const limit = 16 * 1024 * 1024;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function encode({ key, receipts }: Journal) {
  const first = receipts[0];
  if (first?.phase !== "intent") throw Error("Missing evidence intent");
  for (const [index, row] of receipts.entries()) {
    const previous = receipts[index - 1];
    if (
      row.phase !== phases[index] ||
      ("tree" in row && row.tree !== first.tree) ||
      (row.phase === "results" && row.reportDigest !== hash(first.report)) ||
      (row.phase === "pointer" && (previous?.phase !== "manifest" || previous.snapshotId !== row.snapshotId))
    )
      throw Error(`Invalid evidence transition: ${row.phase}`);
  }
  const payload = { version: 1, key, receipts };
  const bytes = Buffer.from(JSON.stringify({ ...payload, checksum: hash(JSON.stringify(payload)) }));
  if (bytes.length > limit) throw Error("Evidence journal exceeds 16 MiB");
  // Reserve 4 KiB for fixed receipts and another 4 KiB for variable strings.
  if (receipts.length === 1 && bytes.length > limit - 8192) throw Error("Cannot reserve evidence receipt space");
  const finalizing = receipts[3];
  if (finalizing?.phase === "finalizing" && Buffer.byteLength(JSON.stringify([finalizing.branch, finalizing.marker])) > 4096)
    throw Error("Evidence branch and marker exceed reserved space");
  return bytes;
}

export function syncDirectory(dir: string) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Caller holds the exclusive run lock, supplies a trusted canonical run directory
 * and current state epoch, and independently authenticates the stage and mail.
 * Absence is only valid before intent. Never recreate a lost accepted journal. */
export function readJournal(dir: string, currentEpoch: number, key: JournalKey): Journal | undefined {
  const expected = keySchema.parse(key);
  if (currentEpoch !== expected.epoch || fs.realpathSync(dir) !== dir)
    throw Error("Stale evidence epoch or unsafe run directory");
  const file = path.join(dir, `evidence-journal-${currentEpoch}.json`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw Error(`Unsafe evidence journal: ${file}`);
  const read = readRegularFileCappedNoFollow(file, Math.min(stat.size, limit), { singleLink: true });
  if (!read.ok || read.truncated) throw Error(`Cannot read evidence journal: ${file}`);
  try {
    const raw = JSON.parse(read.buf.toString("utf8"));
    const journal = { key: expected, receipts: z.array(receiptSchema).parse(raw.receipts) };
    if (!encode(journal).equals(read.buf)) throw Error("Key or checksum mismatch");
    return journal;
  } catch (cause) {
    throw new Error(`Invalid or stale evidence journal: ${file}`, { cause });
  }
}

/** Freeze UTF-8 report and exact verify record (null when unconfigured) before acceptance.
 * Recheck inputsDigest against live inputs. Record results only after comparing BOTH files,
 * finalizing before Git, finalized after verifying the unique child or clean pinned tip,
 * manifest and pointer after durable readback. No external effects are performed here. */
export function advanceJournal(dir: string, currentEpoch: number, key: JournalKey, receipt: Receipt): Journal {
  const journal = readJournal(dir, currentEpoch, key) ?? { key: keySchema.parse(key), receipts: [] as Receipt[] };
  const next = receiptSchema.parse(receipt);
  const existing = journal.receipts.find((row) => row.phase === next.phase);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(next)) throw Error(`Conflicting evidence receipt: ${next.phase}`);
    syncDirectory(dir);
    return journal;
  }
  journal.receipts.push(next);
  const bytes = encode(journal);
  const file = path.join(dir, `evidence-journal-${currentEpoch}.json`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  syncDirectory(dir);
  return journal;
}
