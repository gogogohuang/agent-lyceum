import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { replayProbes } from "./solo-evidence-probes.js";
import { fault } from "./message-store.js";
import {
  bindEvidence,
  evaluate,
  type EvidenceBinding,
  type EvidencePolicy,
  type EvidenceClaim,
} from "./solo-evidence.js";
import { advanceJournal, readJournal, syncDirectory, type JournalKey } from "./solo-evidence-journal.js";
import { evidenceGit, type AgentWorkspace } from "./worktree.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const limit = 16 * 1024 * 1024;
type Pointer = { epoch: number; nonce: string; snapshotId?: string };
type Inputs = {
  policy: EvidencePolicy;
  binding: EvidenceBinding;
  submitted: unknown;
  rows: EvidenceClaim[];
  verify: string | null;
};

function matrixFor({ policy, binding, submitted, rows }: Inputs) {
  return evaluate(policy, binding, submitted, {
    bindingId: binding.bindingId,
    rows,
    taskOutcome: "completed",
    verdict: null,
    delivery: { repo: null, ref: null, sha: null, observed: false },
  });
}
function contents(inputs: Inputs, report: string) {
  const files = {
    "report.md": report,
    "inputs.json": JSON.stringify(inputs),
    "matrix.json": JSON.stringify(matrixFor(inputs)),
  };
  const manifest = JSON.stringify({
    version: 1,
    files: Object.entries(files).map(([name, value]) => ({ name, digest: hash(value) })),
  });
  return { files, manifest, snapshotId: hash(manifest) };
}
export function validateSnapshot(pointer: Pointer, report: string, raw: string, matrix: string, manifest: string) {
  const inputs: Inputs = JSON.parse(raw);
  const { binding, policy, verify } = inputs;
  const { data } = binding;
  const canonical = bindEvidence(policy, data);
  const expected = contents(inputs, report);
  const checkedMatrix = matrixFor(inputs);
  if (
    !pointer.snapshotId ||
    expected.snapshotId !== pointer.snapshotId ||
    manifest !== expected.manifest ||
    raw !== expected.files["inputs.json"] ||
    matrix !== expected.files["matrix.json"] ||
    JSON.stringify(binding) !== JSON.stringify(canonical) ||
    data.nonce !== pointer.nonce ||
    data.epoch !== pointer.epoch ||
    data.reportDigest !== hash(report) ||
    data.verifyDigest !== (verify === null ? null : hash(verify)) ||
    checkedMatrix.mandatory !== "PASS"
  )
    throw Error("Invalid evidence snapshot");
  return { ...inputs, report, matrix: checkedMatrix };
}
function folder(root: string, pointer: Pointer, create = false) {
  if (
    !Number.isSafeInteger(pointer.epoch) ||
    pointer.epoch < 1 ||
    !pointer.snapshotId ||
    !/^[a-f0-9]{64}$/.test(pointer.snapshotId)
  )
    throw Error("Invalid evidence pointer");
  let dir = path.resolve(root);
  if (fs.realpathSync(dir) !== dir) throw Error("Noncanonical evidence root");
  for (const part of ["evidence", String(pointer.epoch), pointer.snapshotId]) {
    const parent = dir;
    dir = path.join(dir, part);
    if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.mkdirSync(dir, { mode: 0o700 });
      syncDirectory(parent);
    }
    if (!fs.lstatSync(dir).isDirectory()) throw Error("Unsafe evidence directory " + dir);
  }
  return dir;
}
function read(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw Error("Invalid evidence file " + file);
  const r = readRegularFileCappedNoFollow(file, stat.size, { singleLink: true });
  if (!r.ok || r.truncated || r.buf.length !== stat.size) throw Error("Invalid evidence file " + file);
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(r.buf);
}
export function checkProbeFile(file: string, policy: EvidencePolicy, binding: EvidenceBinding, pin?: string) {
  if (!pin || !replayProbes(policy, binding, read(file), pin))
    throw Error("Missing or changed probe proof " + file);
  return pin;
}

export function readSnapshot(root: string, pointer: Pointer) {
  const dir = folder(root, pointer);
  const get = (name: string) => read(path.join(dir, name));
  const snapshot = validateSnapshot(pointer, get("report.md"), get("inputs.json"), get("matrix.json"), get("manifest.json"));
  if (snapshot.policy.kind === "history" || snapshot.policy.kind === "implementation" ||
      (snapshot.policy.kind === "investigation" && snapshot.policy.fixtures.length)) {
    const { epoch, nonce } = pointer;
    const key = JSON.parse(read(path.join(root, "evidence-journal-" + epoch + ".json"))).key;
    const intent = readJournal(root, epoch, key)?.receipts[0];
    if (key.nonce !== nonce || intent?.phase !== "intent" || intent.inputsDigest !== snapshot.binding.bindingId)
      throw Error("Missing probe intent");
    checkProbeFile(path.join(root, "evidence-probes-" + epoch + ".json"), snapshot.policy, snapshot.binding, intent.probePin);
  }
  return snapshot;
}
export function publishFile(file: string, text: string) {
  if (Buffer.byteLength(text) > limit) throw Error("Oversized evidence file " + file);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    const tmp = file + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
      syncDirectory(path.dirname(file));
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  if (read(file) !== text) throw Error("Changed evidence file " + file);
}

// Each staged entry must agree with either the parent or the tested tree.
export function checkEvidenceIndex(run: (...args: string[]) => string, parent: string, index: string, tree: string) {
  if (index === tree) return;
  const differences = (other: string) =>
    run("diff-tree", "-r", "--no-renames", "--name-only", "-z", index, other, "--").split("\0").filter(Boolean);
  const staged = new Set(differences(parent));
  if (staged.size && differences(tree).some((file) => staged.has(file)))
    throw Error("Conflicting staged evidence index entries");
}

export function finalizeEvidence(
  root: string,
  key: JournalKey,
  inputs: Inputs,
  report: string,
  repo: string,
  ws: AgentWorkspace | undefined,
  branch: string | undefined,
  check: () => void,
) {
  const { epoch } = key;
  const { tree, sourceSha: parent, baseSha } = inputs.binding.data;
  const run = (...args: string[]) => evidenceGit(repo, ws, args);
  if (inputs.policy.kind === "investigation" && run("rev-parse", baseSha + "^{tree}") !== tree)
    throw Error("Changed evidence investigation tree");
  if (run("rev-parse", parent + "^{tree}") !== tree) throw Error("Dirty evidence tip");
  const { sha, current } = finalizeTransaction(root, key, repo, ws, branch, check, parent, tree, false);
  const binding = bindEvidence(inputs.policy, { ...inputs.binding.data, sourceSha: sha });
  const { files, manifest, snapshotId } = contents({ ...inputs, binding }, report);
  const pointer = { epoch, nonce: key.nonce, snapshotId };
  const dir = folder(root, pointer, true);
  for (const [name, value] of Object.entries(files)) publishFile(path.join(dir, name), value);
  fault("evidence:files");
  publishFile(path.join(dir, "manifest.json"), manifest);
  readSnapshot(root, pointer);
  current();
  advanceJournal(root, epoch, key, { phase: "manifest", snapshotId, manifestDigest: hash(manifest) });
  fault("evidence:manifest");
  return snapshotId;
}

export function finalizeTransaction(
  root: string, key: JournalKey, repo: string, ws: AgentWorkspace | undefined,
  branch: string | undefined, check: () => void, parent: string, tree: string, close: boolean,
) {
  const { epoch } = key;
  const run = (...args: string[]) => evidenceGit(repo, ws, args);
  if (!branch || run("symbolic-ref", "HEAD") !== "refs/heads/" + branch) throw Error("Changed evidence branch");
  const existing = readJournal(root, epoch, key)?.receipts[3];
  const marker = existing?.phase === "finalizing" ? existing.marker : "Solo evidence " + randomUUID();
  check();
  advanceJournal(root, epoch, key, { phase: "finalizing", branch, marker, parent, tree });
  const sha = close
    ? evidenceGit(
        repo,
        ws,
        ["commit-tree", tree, "-p", parent, "-m", marker],
        run("show", "-s", "--format=%ct", parent) + " +0000",
      )
    : parent;
  const head = () => run("rev-parse", "HEAD");
  if (close && head() === parent) {
    if (existing && readJournal(root, epoch, key)?.receipts[4]) throw Error("Moved finalized evidence tip");
    const intent = readJournal(root, epoch, key)?.receipts[0];
    if (intent?.phase !== "intent" || !intent.git) throw Error("Missing evidence index");
    const index = path.join(run("rev-parse", "--absolute-git-dir"), "index");
    const lock = index + ".lock";
    // Git owns index.lock.lock while editing our private copy. Keep index.lock
    // continuously present until the tested index is installed.
    const fd = fs.openSync(lock, "wx");
    try {
      try {
        fs.writeFileSync(fd, fs.readFileSync(index));
      } finally {
        fs.closeSync(fd);
      }
      const staged = (...args: string[]) => evidenceGit(repo, ws, args, undefined, lock);
      const currentIndex = staged("write-tree");
      if (currentIndex !== intent.git.index && !(existing && currentIndex === tree))
        throw Error("Changed evidence index");
      checkEvidenceIndex(run, parent, currentIndex, tree);
      staged("read-tree", tree);
      check();
      if (run("symbolic-ref", "HEAD") !== "refs/heads/" + branch || head() !== parent)
        throw Error("Changed evidence branch");
      fs.renameSync(lock, index);
    } catch (error) {
      fs.rmSync(lock, { force: true });
      throw error;
    }
    run("update-ref", "refs/heads/" + branch, sha, parent);
    fault("evidence:commit");
  }
  function current() {
    check();
    if (
      run("symbolic-ref", "HEAD") !== "refs/heads/" + branch ||
      head() !== sha ||
      run("rev-parse", "HEAD^{tree}") !== tree ||
      run("status", "--porcelain", "--untracked-files=all")
    )
      throw Error("Changed evidence tip");
  }
  current();
  advanceJournal(root, epoch, key, { phase: "finalized", sha, tree });
  fault("evidence:finalized");
  return { sha, current };
}
