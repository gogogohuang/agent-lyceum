import fs from "node:fs";
import path from "node:path";
import { validateSnapshot } from "./solo-evidence-finalize.js";
import { EvidenceMarker } from "./solo-evidence-stage.js";

import { isDeepStrictEqual as equal } from "node:util";
import { digestOf } from "./review-evidence.js";
import type { VerifyRecord } from "./run-store.js";
import { parseEvidencePolicy } from "./solo-evidence-admission.js";
import { criteriaFor } from "./solo-evidence-criteria.js";
import { readJournal } from "./solo-evidence-journal.js";
import { stageEvidence, WorkflowState, workflowStage } from "./solo-workflow.js";
import { commandPassed } from "./verify.js";

class ArchiveError extends Error {}

function archive(root: string) {
  let remaining = 4 * 1024 * 1024;
  return (name: string) => {
    const file = path.join(root, name);
    let dir = path.parse(file).root;
    for (const part of path.dirname(file).slice(dir.length).split(path.sep)) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) throw new ArchiveError(name + ": unsafe ancestor");
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(262144, remaining)) throw new ArchiveError(name + ": regular file size limit");
      remaining -= stat.size;
      const buf = Buffer.alloc(stat.size);
      if (fs.readSync(fd, buf) !== stat.size || fs.fstatSync(fd).size !== stat.size) throw new ArchiveError(name + ": incomplete read");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } finally {
      fs.closeSync(fd);
    }
  };
}

export function replay(directory: string) {
  const root = path.resolve(directory);
  const read = archive(root);
  const facts: Record<string, string> = {};
  const blockers: string[] = [];
  const base = { historical: true, facts, blockers };
  try {
    const state = JSON.parse(read("state.json"));
    for (const key of ["run_id", "outcome", "end_reason", "review"]) {
      if (typeof state?.[key] === "string") facts[key] = state[key];
    }
    const task = read("task.md");
    const result = read("result.md");
    const marker = EvidenceMarker.safeParse(state?.verify_done);
    if (state?.schema_version !== 6 || !marker.success || !marker.data.snapshotId || marker.data.phase !== "accepted")
      throw Error("state.json: missing or invalid accepted evidence pointer");
    const pointer = marker.data;
    const get = (name: string) => read(`evidence/${pointer.epoch}/${pointer.snapshotId}/${name}`);
    const { binding, matrix, report, policy, rows, submitted, verify } = validateSnapshot(pointer, get("report.md"), get("inputs.json"), get("matrix.json"), get("manifest.json"));
    const data = binding.data;
    if (typeof state.solo_agent !== "string" || !state.solo_agent ||
      (!matrix.review.required && (pointer.initial !== data.sourceSha || state.workflow?.name !== "investigate")) || data.run !== state.run_id || data.delivery !== String(pointer.epoch) ||
      state.outcome !== "completed" || state.end_reason !== "done") blockers.push("state.json mismatch");
    if (task !== data.task) blockers.push("task.md mismatch");
    if (result !== report) blockers.push("result.md mismatch");
    const count = data.followups.length;
    const folder = path.join(root, "followups");
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error("unsafe followups directory");
    let entries = 0;
    if (stat) {
      const handle = fs.opendirSync(folder);
      try {
        while (entries <= count && handle.readSync()) entries++;
      } finally {
        handle.closeSync();
      }
    }
    if (entries !== count || pointer.epoch !== count + 1 ||
      !Array.isArray(state.reopened ?? []) || (state.reopened?.length ?? 0) !== count)
      throw Error("followups count mismatch");
    for (const [i, text] of data.followups.entries()) {
      const name = `followups/${i + 1}.md`;
      if (read(name) !== text) blockers.push(name + " mismatch");
    }
    const done = `done-${count + 1}.md`;
    if (read(done) !== report) blockers.push(done + " mismatch");
    if (matrix.review.required || (state.review !== undefined && state.review !== "skipped") ||
      (state.reviews !== undefined && (!Array.isArray(state.reviews) || state.reviews.length)))
      blockers.push("review approval cannot be proven from archived snapshot");
    const reviews = path.join(root, "reviews");
    const reviewStat = fs.lstatSync(reviews, { throwIfNoEntry: false });
    if (reviewStat) {
      if (!reviewStat.isDirectory()) throw new ArchiveError("Unsafe reviews directory");
      const handle = fs.opendirSync(reviews);
      try {
        if (handle.readSync()) blockers.push("Unverified archived review");
      } finally {
        handle.closeSync();
      }
    }

    const workflow = WorkflowState.parse(state.workflow);
    const prior = { ...workflow, accepted: workflow.accepted.slice(0, -1) };
    const last = workflow.accepted.at(-1);
    if (workflow.readOnlyViolation || workflowStage(workflow) || !last || last.evidence !== stageEvidence(prior, report))
      throw new ArchiveError("Invalid workflow receipt");
    const { commands, repo, run, node, platform, arch, environmentDigest, tree, nonce, epoch, verifyIndex } = data;
    const names = commands.map(c => c.id);
    const criteria = criteriaFor([task, ...data.followups], names);
    if (!equal(parseEvidencePolicy(task, names), policy) ||
        !equal(criteria.map(({ id, label }) => ({ id, label })), data.criteria) ||
        data.dependenciesDigest !== digestOf([tree, commands]) || data.fixturesDigest !== digestOf([tree, policy.fixtures]))
      throw new ArchiveError("Archived requirements mismatch");
    const history: VerifyRecord[] = state.verify === undefined ? [] : state.verify;
    const { initial, verifyBase, verification, digest } = pointer;
    const requirements = { task, followups: data.followups, commands, repo, run, node, platform, arch, environmentDigest };
    const req = digestOf([requirements, policy, root]);
    if (!Array.isArray(history) || verifyBase > history.length || data.baseSha !== (state.base_sha ?? initial) ||
        digest !== digestOf([nonce, initial, state.base_sha, epoch, verifyBase, history.slice(0, verifyBase), req]))
      throw new ArchiveError("Invalid evidence marker or relocated archive");

    const { key } = JSON.parse(read(`evidence-journal-${epoch}.json`));
    const stageDigest = digestOf([last.source, workflow.name, prior.accepted, initial, digest]);
    const journal = readJournal(root, epoch, { epoch, nonce, mailDigest: key.mailDigest, stageDigest });
    const receipts = journal?.receipts;
    const intent = receipts?.[0];
    const final = receipts?.[4];
    const manifest = receipts?.[5];
    const end = receipts?.[6];
    if (intent?.phase !== "intent" || intent.report !== report || intent.tree !== tree ||
        intent.inputsDigest !== binding.bindingId || intent.git?.parent !== initial ||
        final?.phase !== "finalized" || final.sha !== data.sourceSha ||
        manifest?.phase !== "manifest" || manifest.manifestDigest !== pointer.snapshotId ||
        end?.phase !== "pointer" || end.snapshotId !== pointer.snapshotId)
      throw new ArchiveError("Invalid journal receipts");

    const record = verifyIndex === null ? undefined : history[verifyIndex];
    if (verifyIndex === null) {
      if (commands.length || verification !== undefined || history.length !== verifyBase || intent.verify !== null)
        throw new ArchiveError("Unexpected verification");
    } else if (!commands.length || !verification || /^0+$/.test(verification) || verifyIndex !== history.length - 1 ||
        verifyIndex < verifyBase || history.slice(verifyBase, verifyIndex).some(v => v.passed !== false) ||
        !record || record.passed !== true || record.source !== last.source || record.diff_hash !== tree ||
        JSON.stringify(record) !== verify || intent.verify?.index !== verifyIndex || intent.verify.record !== verify ||
        record.commands.length !== commands.length || record.commands.some((c, i) =>
          c.name !== names[i] || c.command_digest !== commands[i]?.digest || !commandPassed(c)))
      throw new ArchiveError("Invalid indexed verification");

    const sections = report.split(/^## Verify done\r?$/m);
    if (sections.length !== 2 || !equal(submitted, JSON.parse(sections[1]!.split(/^## /m)[0]!.trim())))
      throw new ArchiveError("Report claims mismatch");
    function command(id: string, checkId: string) {
      return { nonce, id, method: "command", checkId, expected: "exit 0", actual: "exit 0",
        status: "PASS", ref: "check." + (names.indexOf(checkId) + 1) };
    }
    const expected = criteria.map(({ id, proof }) => {
      if ("check" in proof) return command(id, proof.check);
      if (!policy.scope.some(s => s === "." || proof.path === s || proof.path.startsWith(s + "/")))
        throw new ArchiveError("Observation outside scope");
      return { nonce, id, method: "observation", expected: proof.expected, actual: proof.expected,
        status: "PASS", ref: "obs." + id };
    });
    if (!equal(rows, [...expected, ...names.map(name => command(name, name))]))
      throw new ArchiveError("Evidence rows mismatch");
    return { ...base, status: blockers.length ? "BLOCKED" : matrix.mandatory, matrix, sourceSha: data.sourceSha };
  } catch (error) {
    blockers.push(error instanceof ArchiveError ? error.message : "Invalid archive or missing state.json, task.md, result.md or evidence");
    return { ...base, status: "BLOCKED" };
  }
}
