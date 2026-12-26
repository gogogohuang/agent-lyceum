import { checkpointIndex } from "./checkpoint-index.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { assertRealChain } from "./fs-util.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const limit = 16384;
type Identity = { run: string; agent: string; task: string; grants: string; cwd: string };
type Snapshot = Identity & {
  round: number;
  attempt: string;
  phase: "before" | "after";
  session?: string;
  head?: string;
  tree?: string;
  messages: string[];
  followups?: string[];
  steps?: { text: string; done: boolean }[];
  verification?: { passed: boolean; head?: string; diff_hash?: string };
};
const scope = ({ run, agent, task, grants, cwd }: Identity) => digest(JSON.stringify([run, agent, task, grants, cwd]));
const directory = (root: string, i: Identity) => path.join(root, "session-checkpoints", scope(i));

// The latest result may describe older work. Keep it only when it was run on this
// tree. A head is recorded only after delivery, so it may be absent but not differ.
function currentVerification({ verification: v, head, tree }: Snapshot) {
  if (!v || !tree || v.diff_hash !== tree || (v.head !== undefined && v.head !== head)) return undefined;
  return { passed: v.passed, head: v.head };
}

// Each attempt has its own immutable entry. Publish only after sync, without
// replacing a concurrent writer. The durable task and mailbox own the text.
export function checkpoint(root: string, i: Snapshot) {
  const dir = directory(root, i);
  assertRealChain(root, dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertRealChain(root, dir);
  const key = digest(JSON.stringify([i.round, i.attempt, i.phase]));
  const target = path.join(dir, key + ".json");
  const payload = {
    version: 1,
    scope: scope(i),
    key,
    round: i.round,
    phase: i.phase,
    session: i.session && digest(i.session),
    taskRef: digest(i.task),
    index: checkpointIndex({ task: i.task, followups: i.followups ?? [], steps: i.steps ?? [] }),
    worktree: digest(i.cwd),
    head: i.head,
    tree: i.tree,
    messages: i.messages.slice(0, 64).map(digest),
    messageCount: i.messages.length,
    verification: currentVerification(i),
  };
  const hash = digest(JSON.stringify(payload));
  const content = JSON.stringify({ payload, hash });
  const bytes = Buffer.byteLength(content);
  if (bytes > limit) throw Error("Checkpoint exceeds limit");
  const temp = path.join(dir, randomUUID() + ".tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temp, target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // A concurrent publisher briefly holds two links, between linkSync and
      // unlinkSync. Wait for it (briefly, up to 31 ms) instead of accepting two links.
      let existing = readRegularFileCappedNoFollow(target, limit, { singleLink: true });
      for (let delay = 1; !existing.ok && existing.reason === "link_count" && delay <= 16; delay *= 2) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        existing = readRegularFileCappedNoFollow(target, limit, { singleLink: true });
      }
      if (!existing.ok || existing.truncated || !existing.buf.equals(Buffer.from(content))) throw Error("Checkpoint conflict");
    }
  } finally {
    fs.unlinkSync(temp);
  }
  return { key, hash, bytes, version: 1 };
}

export function checkCheckpoint(
  root: string,
  i: Identity,
  ref: { key: string; hash: string },
  head?: string,
  tree?: string,
  expected?: { session_id: string; round: number },
) {
  if (!/^[a-f0-9]{64}$/.test(ref.key)) return "invalid";
  const dir = directory(root, i);
  try {
    assertRealChain(root, dir);
    const file = readRegularFileCappedNoFollow(path.join(dir, ref.key + ".json"), limit, { singleLink: true });
    if (!file.ok || file.truncated) return "unavailable";
    const { payload, hash } = JSON.parse(file.buf.toString());
    if (
      payload.version !== 1 ||
      payload.scope !== scope(i) ||
      payload.key !== ref.key ||
      (expected !== undefined &&
        (payload.phase !== "after" || payload.round !== expected.round || payload.session !== digest(expected.session_id))) ||
      hash !== ref.hash ||
      hash !== digest(JSON.stringify(payload)) ||
      // JSON.parse discards duplicate keys. Require the exact bytes the writer emits.
      !file.buf.equals(Buffer.from(JSON.stringify({ payload, hash })))
    )
      return "invalid";
    if (!head || !tree || !payload.head || !payload.tree) return "unknown";
    return payload.head === head && payload.tree === tree ? "verified" : "stale";
  } catch {
    return "invalid";
  }
}
