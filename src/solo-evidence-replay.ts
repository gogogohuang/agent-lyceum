import { reviewLimit, PlanRecord } from "./solo-plan.js";
import { assertInvestigation } from "./solo-evidence-investigation.js";
import { replayProbes } from "./solo-evidence-probes.js";
import fs from "node:fs";
import path from "node:path";
import { reportReview } from "./solo-evidence-proof.js";
import { validateSnapshot } from "./solo-evidence-finalize.js";
import { EvidenceMarker } from "./solo-evidence-stage.js";

import { isDeepStrictEqual as equal } from "node:util";
import { createHash } from "node:crypto";
import { linkedSkip, linkedPass, independentSoloReviewer, LedgerEntrySchema, LEDGER_FILE } from "./review-ledger.js";
import { countFindings, parseFindings } from "./review-findings.js";
import { codeReview } from "./solo-evidence-review-context.js";
import { bindEvidence, type EvidenceBinding, type EvidencePolicy } from "./solo-evidence.js";
import { criteria as reviewCriteria, digestOf, evidenceError } from "./review-evidence.js";
import type { RunState, VerifyRecord } from "./run-store.js";
import { enabledEvidencePolicy, parseEvidencePolicy } from "./solo-evidence-admission.js";
import { criteriaFor } from "./solo-evidence-criteria.js";
import { readJournal } from "./solo-evidence-journal.js";
import { stageEvidence, WorkflowState, workflowStage } from "./solo-workflow.js";
import { commandPassed } from "./verify.js";

class ArchiveError extends Error {}

function archive(root: string, limit = 262144) {
  let remaining = Math.max(limit, 4 * 1024 * 1024);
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
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(limit, remaining)) throw new ArchiveError(name + ": regular file size limit");
      remaining -= stat.size;
      const buf = Buffer.alloc(stat.size);
      if (fs.readSync(fd, buf) !== stat.size || fs.fstatSync(fd).size !== stat.size) throw new ArchiveError(name + ": incomplete read");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } finally {
      fs.closeSync(fd);
    }
  };
}

function checkReview(root: string, read: (name: string) => string, state: RunState,
  binding: EvidenceBinding, record: VerifyRecord | undefined, required: boolean, policy: EvidencePolicy) {
  const { data } = binding;
  const reportKind = policy.kind === "report";
  const code = policy.kind === "code-review";
  const invalid = () => { throw new ArchiveError("Invalid archived review"); };
  if (state.reviews !== undefined && (!Array.isArray(state.reviews) || state.reviews.length)) invalid();
  const dir = path.join(root, "reviews");
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  const id = required ? read("review-attempt") : "";
  const entries = required ? read(LEDGER_FILE).trimEnd().split("\n").map(line => LedgerEntrySchema.parse(JSON.parse(line))) : [];
  const names = new Set(entries.map(row => row.review_id + ".md"));
  if (names.size !== entries.length) invalid();
  if (stat) {
    if (!stat.isDirectory()) invalid();
    const handle = fs.opendirSync(dir);
    try {
      for (let item = handle.readSync(); item; item = handle.readSync()) if (!names.delete(item.name)) invalid();
      if (names.size) invalid();
    } finally {
      handle.closeSync();
    }
  }
  if (code && !required) invalid();
  if (!required) {
    if ((state.review !== undefined && state.review !== "skipped") || state.review_rounds ||
        [LEDGER_FILE, "review-attempt"].some(file => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false }))) invalid();
    return;
  }
  if (!record?.input_digest || data.verifyIndex === null || !/^[\w-][\w.-]*$/.test(id) ||
      (state.result_branch &&
        (state.result_branch.head !== data.sourceSha || state.result_branch.base !== data.baseSha))) return invalid();
  // A run-local export only. Never consult the live project's ledger or Git objects.
  const entry = entries.at(-1);
  const writers = new Set(state.wakes.filter(w => !w.read_only).map(w => w.runtime));
  if (entry?.v !== 2 || entry.delivery_id !== state.deliveries?.at(-1) || entry.review_id !== id ||
      entry.base !== data.baseSha || entry.head !== data.sourceSha ||
      entry.input_digest !== record.input_digest || entry.evidence?.tree !== data.tree ||
      entry.evidence.verify_index !== data.verifyIndex + 1 || entry.evidence.verify_digest !== digestOf(record) ||
      !writers.size || writers.has(undefined) || [...writers].sort().join(",") !== entry.impl_runtime ||
      !independentSoloReviewer(entry, state)) return invalid();

  const delivery = entries.filter(row => row.delivery_id === entry.delivery_id);
  const resumed = linkedSkip(entry, state, delivery.slice(0, -1));
  if (!resumed && (entry.resumes_skip || state.review_reason !== undefined)) return invalid();
  const original = entry.supplements ? delivery.at(-2) : undefined;
  if (entry.supplements && (!original || !linkedPass(entry, original, state))) return invalid();
  const pipeline = original ? delivery.slice(0, -1) : delivery;
  // Manual submissions have no pipeline summary. Never relax the approval gate.
  const manual = entry.verdict !== "pass" && state.review === undefined &&
    state.review_rounds === undefined && state.needs_human_review === undefined;
  const summary = original ? "pass" : entry.verdict === "changes_requested" ? "exhausted" : entry.verdict;
  if (!resumed && !manual && (state.review !== summary || state.review_rounds !== pipeline.length ||
      state.needs_human_review !== (summary !== "pass"))) invalid();
  if (state.solo_plans) state.solo_plans = PlanRecord.array().parse(state.solo_plans);
  const limit = reviewLimit(state,delivery,2);
  if (delivery.length > limit || (reportKind && state.reopened?.at(-1)?.review_fix && delivery.length !== limit)) invalid();
  let workflow: ReturnType<typeof codeReview> | undefined;
  if (code) {
    if (record.head !== data.sourceSha || entries.length !== delivery.length || pipeline.length !== (state.reopened?.at(-1)?.review_fix ? limit : 1)) return invalid();
    workflow = codeReview(root, state, policy, binding, pipeline.slice(0, -1), "offline");
    if (!equal(workflow.code, entry.evidence.code)) invalid();
  }
  let previousEpoch = 0;
  for (const [i, row] of entries.entries()) {
    if (row.impl_run_id !== data.run || row.attempt_no !== i + 1 || row.v !== 2 || !row.evidence ||
        !/^[\w-][\w.-]*$/.test(row.review_id) || row.head !== row.verify_head ||
        row.raw_verdict !== row.verdict || row.verdict_adjusted !== false) return invalid();
    const text = read("reviews/" + row.review_id + ".md");
    let documents = [data.task, ...data.followups];
    const receipt = row.evidence.report;
    if (reportKind) {
      if (!receipt || (receipt.epoch <= previousEpoch && !(original && row === entry && receipt.epoch === previousEpoch)) || receipt.epoch > data.epoch ||
          (row === entry && receipt.epoch !== data.epoch)) return invalid();
      previousEpoch = receipt.epoch;
      const get = (name: string) => read(`evidence/${receipt.epoch}/${receipt.snapshotId}/${name}`);
      const frozen = validateSnapshot(receipt, get("report.md"), get("inputs.json"), get("matrix.json"), get("manifest.json"));
      const target = frozen.binding.data;
      const review = reportReview(frozen, receipt.snapshotId);
      documents = documents.slice(0, receipt.epoch);
      const verified = state.verify?.[row.evidence.verify_index - 1];
      if (!equal(review.receipt, receipt) || review.check(text) || target.run !== data.run ||
          target.repo !== data.repo || target.baseSha !== row.base || target.sourceSha !== row.head ||
          target.tree !== row.evidence.tree || !equal(documents, [target.task, ...target.followups]) ||
          !verified?.passed || verified.input_digest !== row.input_digest || digestOf(verified) !== row.evidence.verify_digest ||
          target.verifyIndex !== row.evidence.verify_index - 1 || frozen.verify !== JSON.stringify(verified) ||
          read("done-" + receipt.epoch + ".md") !== frozen.report || !equal(target.criteria,
            criteriaFor(documents, target.commands.map(c => c.id)).map(({ id, label }) => ({ id, label }))) ||
          !equal(frozen.policy, parseEvidencePolicy(data.task, target.commands.map(c => c.id))) ||
          (row === entry && !equal(target, data))) invalid();
    } else if (receipt) invalid();
    const checks = reviewCriteria(documents.map(t => ({ label: "task", bytes: Buffer.from(t) })));
    if (row.delivery_id === entry.delivery_id) {
      if (row !== entry && row !== original) {
        if (row.verdict === "pass" || row.base !== entry.base || (code && row === delivery.at(-2) && row.head !== state.verify_done?.initial)) invalid();
        if (reportKind) {
          if (row.verdict !== "changes_requested" || receipt?.content === entry.evidence.report?.content ||
              row.head !== entry.head) invalid();
        } else if (row.head === entry.head) invalid();
      }
    } else if (!row.delivery_id || !state.deliveries?.includes(row.delivery_id)) invalid();
    if (row.reply_sha256 !== createHash("sha256").update(text).digest("hex") ||
        !equal(row.findings, countFindings(parseFindings(text)))) invalid();
    if (code && row !== entry && row !== original) continue; // resolvePrior checked the frozen task and command count.
    if (workflow?.check(text, row.verdict)) invalid();
    if (evidenceError(text, row.verdict, { head: row.head, tree: row.evidence.tree, input_digest: row.input_digest,
      verify_index: row.evidence.verify_index, verify_digest: row.evidence.verify_digest, required: checks },
      row.review_id, root, record.commands.length, undefined, code ? "offline" : "commands")) invalid();
  }
  return entry.verdict;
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
      (policy.kind === "investigation" && (pointer.initial !== data.sourceSha || state.workflow?.name !== "investigate")) ||
      (policy.kind === "report" && (!state.result_branch || data.baseSha !== data.sourceSha || state.workflow?.name !== "feature")) || data.run !== state.run_id || data.delivery !== String(pointer.epoch) ||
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


    const workflow = WorkflowState.parse(state.workflow);
    const prior = { ...workflow, accepted: workflow.accepted.slice(0, -1) };
    const last = workflow.accepted.at(-1);
    if (workflow.readOnlyViolation || workflowStage(workflow) || !last || last.evidence !== stageEvidence(prior, report))
      throw new ArchiveError("Invalid workflow receipt");
    const { commands, repo, run, node, platform, arch, environmentDigest, tree, nonce, epoch, verifyIndex } = data;
    const names = commands.map(c => c.id);
    const criteria = criteriaFor([task, ...data.followups], names);
    const parse = policy.kind === "investigation" ? enabledEvidencePolicy : parseEvidencePolicy;
    if (!equal(parse(task, names), policy) ||
        !equal(criteria.map(({ id, label }) => ({ id, label })), data.criteria) ||
        data.dependenciesDigest !== digestOf([tree, commands]) || data.fixturesDigest !== digestOf([tree, policy.fixtures]))
      throw new ArchiveError("Archived requirements mismatch");
    const history: VerifyRecord[] = state.verify === undefined ? [] : state.verify;
    const { initial, verifyBase, verification, digest } = pointer;
    const requirements = { task, followups: data.followups, commands, repo, run, node, platform, arch, environmentDigest };
    const req = digestOf([requirements, policy, root]);
    // A linked fix starts at the rejected head. resolvePrior checks that head and the original base.
    const linkedFix = policy.kind === "code-review" && state.reopened?.at(-1)?.review_fix;
    const expectedBase = state.base_sha ?? (linkedFix ? state.result_branch?.base : initial);
    if (!Array.isArray(history) || verifyBase > history.length || data.baseSha !== expectedBase ||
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
        !intent.git || intent.inputsDigest !== bindEvidence(policy, { ...data, sourceSha: intent.git.parent }).bindingId ||
        receipts?.[3]?.phase !== "finalizing" || receipts[3].parent !== intent.git.parent ||
        receipts[3].tree !== tree || final?.phase !== "finalized" || final.tree !== tree ||
        final.sha !== data.sourceSha ||
        manifest?.phase !== "manifest" || manifest.manifestDigest !== pointer.snapshotId ||
        end?.phase !== "pointer" || end.snapshotId !== pointer.snapshotId)
      throw new ArchiveError("Invalid journal receipts");

    const machine = policy.kind === "investigation" && policy.fixtures.length > 0;
    let cases: string[] | undefined;
    if (machine || policy.kind === "history" || policy.kind === "implementation" || linkedFix) {
      const file = `evidence-probes-${epoch}.json`;
      try {
        const bytes = archive(root, 8388608)(file);
        if (!intent.probePin || !replayProbes(policy, binding, bytes, intent.probePin))
          blockers.push(file + ": invalid or incomplete probe evidence");
        else if (machine) cases = JSON.parse(bytes).plan.cases;
      } catch {
        blockers.push(file + ": missing or unsafe probe evidence");
      }
    }

    if (policy.kind === "investigation") {
      if (intent.git.parent !== initial || intent.inputsDigest !== binding.bindingId || (!machine && intent.probePin))
        throw new ArchiveError("Invalid investigation intent");
      try {
        assertInvestigation([task, ...data.followups], report, policy.scope, data, cases);
      } catch {
        blockers.push("Invalid or unavailable investigation sources");
      }
    }

    const record = verifyIndex === null ? undefined : history[verifyIndex];
    if (verifyIndex === null) {
      if (commands.length || pointer.configDigest !== undefined || verification !== undefined || history.length !== verifyBase || intent.verify !== null)
        throw new ArchiveError("Unexpected verification");
    } else if (!commands.length || !pointer.configDigest ||
        verification !== digestOf([{ epoch, nonce, mailDigest: key.mailDigest, stageDigest }, tree, intent.git,
          data.baseSha, pointer.configDigest, verifyIndex, verify]) || verifyIndex !== history.length - 1 ||
        verifyIndex < verifyBase || history.slice(verifyBase, verifyIndex).some(v => v.passed !== false) ||
        !record || record.passed !== true || record.source !== last.source || record.diff_hash !== tree ||
        JSON.stringify(record) !== verify || intent.verify?.index !== verifyIndex || intent.verify.record !== verify ||
        record.commands.length !== commands.length || record.commands.some((c, i) =>
          c.name !== names[i] || c.command_digest !== commands[i]?.digest || !commandPassed(c)))
      throw new ArchiveError("Invalid indexed verification");

    try {
      const verdict = checkReview(root, read, state, binding, record, matrix.review.required, policy);
      if (verdict && !blockers.length) matrix.review = { required: true, completed: true, approved: verdict === "pass", verdict };
    } catch {
      blockers.push("Missing, stale or conflicting archived review evidence");
    }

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
    const rejected = matrix.review.completed && !matrix.review.approved;
    return { ...base, status: blockers.length ? "BLOCKED" : rejected ? "FAIL" : matrix.mandatory, matrix, sourceSha: data.sourceSha };
  } catch (error) {
    blockers.push(error instanceof ArchiveError ? error.message : "Invalid archive or missing state.json, task.md, result.md or evidence");
    return { ...base, status: "BLOCKED" };
  }
}
