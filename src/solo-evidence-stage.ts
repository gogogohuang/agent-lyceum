import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { assertDoneMail, type RouteResult } from "./mailbox.js";
import { inspectRunLock, type ProjectLease } from "./project-lock.js";
import { deliveryEntries, ledgerPath, readLedger } from "./review-ledger.js";
import { resolvePrior } from "./solo-evidence-review-context.js";
import { findingTargets, retestRecord } from "./solo-evidence-findings.js";
import { digestOf } from "./review-evidence.js";
import type { RunState, VerifyRecord } from "./run-store.js";
import { collectRequirements, inputDigest } from "./review-input.js";
import { stageEvidence, workflowFinal, workflowStage } from "./solo-workflow.js";
import { bindEvidence, evaluate } from "./solo-evidence.js";
import { enabledEvidencePolicy } from "./solo-evidence-admission.js";
import { criteriaFor, resolveRows } from "./solo-evidence-criteria.js";
import { readJournal, advanceJournal } from "./solo-evidence-journal.js";

import { assertInvestigation } from "./solo-evidence-investigation.js";
import { assertHistoryTree } from "./solo-evidence-proof.js";
import { probeInput } from "./solo-evidence-probe-input.js";
import { macProbe, runProbes, serializeProbes } from "./solo-evidence-probes.js";
import { checkProbeFile, checkEvidenceIndex, finalizeEvidence, publishFile } from "./solo-evidence-finalize.js";
import { evidenceGit, type AgentWorkspace } from "./worktree.js";
import { fault } from "./message-store.js";

export const EvidenceMarker = z.strictObject({
  epoch: z.number().int().positive(),
  nonce: z.string().uuid(),
  initial: z.string().regex(/^[a-f0-9]{40,64}$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(["pending", "accepted"]),
  verifyBase: z.number().int().nonnegative(),
  configDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  verification: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  snapshotId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
type Marker = z.infer<typeof EvidenceMarker>;
type Done = NonNullable<RouteResult["done"]>;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function read(file: string, limit = 1024 * 1024) {
  const r = readRegularFileCappedNoFollow(file, Math.min(fs.lstatSync(file).size, limit), { singleLink: true });
  if (!r.ok || r.truncated) throw Error("Invalid evidence input " + file);
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(r.buf);
}
function documents(dir: string, count: number) {
  const folder = path.join(dir, "followups");
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if ((stat && !stat.isDirectory()) || (stat ? fs.readdirSync(folder).length : 0) !== count)
    throw Error("Invalid evidence followups");
  return [
    read(path.join(dir, "task.md")),
    ...Array.from({ length: count }, (_, i) => read(path.join(folder, i + 1 + ".md"))),
  ];
}
function requirements(project: ResolvedProject, dir: string, docs: string[]) {
  const commands = (project.verify?.commands ?? []).map((c) => ({ id: c.name, digest: digestOf(c) }));
  const names = commands.map((c) => c.id);
  const policy = enabledEvidencePolicy(docs[0]!, names);
  if (!policy) throw Error("Missing verify_done policy");
  const criteria = criteriaFor(docs, names);
  const repo = fs.realpathSync(project.dir);
  const data = {
    task: docs[0]!,
    followups: docs.slice(1),
    commands,
    repo,
    run: path.basename(dir),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    environmentDigest: digestOf([process.versions, process.platform, process.arch]),
  };
  return { policy, criteria, names, data, digest: digestOf([data, policy, fs.realpathSync(dir)]) };
}
export function evidenceSetup(
  project: ResolvedProject,
  dir: string,
  lease: ProjectLease,
  head: string | undefined,
  prior?: Marker,
  follow?: string,
  original?: string,
  checkout = false,
  baseSha?: string,
  history: VerifyRecord[] = [],
) {
  function locked() {
    if (
      lease.lost ||
      lease.info.pid !== process.pid ||
      inspectRunLock(project.paths.root, path.basename(dir))?.token !== lease.info.token
    )
      throw Error("Missing evidence run lock");
  }
  locked();
  if (!head) throw Error("Missing evidence source");
  const docs = documents(dir, (prior?.epoch ?? 1) - 1);
  if (original !== undefined && docs[0] !== original) throw Error("Changed evidence task");
  // Only failed attempts may precede the single checkpointed pass in this epoch.
  function checkHistory(m: Marker, records: VerifyRecord[]) {
    const end = records.length - (m.verification ? 1 : 0);
    if (end < m.verifyBase || records.slice(m.verifyBase, end).some((v) => v?.passed !== false) ||
        (m.verification && records[end]?.passed !== true))
      throw Error("Changed evidence verification checkpoint");
  }
  if (prior) checkHistory(prior, history);
  if (
    prior &&
    prior.digest !== digestOf([prior.nonce, prior.initial, baseSha, prior.epoch, prior.verifyBase, history.slice(0, prior.verifyBase), requirements(project, dir, docs).digest])
  )
    throw Error("Changed evidence inputs");
  // A checkout can advance before stage acceptance. Only defer HEAD validation
  // when forced replay will authenticate the saved verification or intent.
  function requiresReplay(m: Marker) {
    return !!m.verification || m.phase === "accepted" ||
      !!fs.lstatSync(path.join(dir, "evidence-journal-" + m.epoch + ".json"), { throwIfNoEntry: false });
  }
  const canReplayCheckout = checkout && prior && requiresReplay(prior);
  if (follow !== undefined) docs.push(follow);
  const req = requirements(project, dir, docs);
  // The project checkout stays at base while the reviewed worktree advances.
  const linkedCode = !checkout && prior && req.policy.kind === "code-review";
  const expectedHead = linkedCode && prior.epoch > 1 ? baseSha : prior?.initial;
  if (follow === undefined && !canReplayCheckout && expectedHead && expectedHead !== head)
    throw Error("Changed evidence source");
  const nonce = randomUUID();
  const initial = linkedCode && follow !== undefined ? history.at(-1)?.head : head;
  if (!initial) throw Error("Missing prior verified source");
  const marker: Marker =
    prior && follow === undefined
      ? prior
      : {
          epoch: docs.length,
          nonce,
          verifyBase: history.length,
          digest: digestOf([nonce, initial, baseSha, docs.length, history.length, history, req.digest]),
          initial,
          phase: "pending",
        };
  const facts = req.criteria.flatMap(({ id, proof }) => "path" in proof ? ["obs." + id] : []);
  const prompt =
    (req.policy.kind === "investigation"
      ? "\nLeave the source tree unchanged. In the final ## Workflow evidence section, immediately after Stage: cause-report and lowercase Status: pass, write exactly one FINDINGS line before ## Verify done. List every observation ref once, excluding commands. Separate hypotheses from facts. Example:\nFINDINGS " +
        JSON.stringify({ facts, hypotheses: [] })
      : "") +
    "\n## Verify done\nAppend a raw JSON array to the final report under this heading. One row per criterion and one additional row per configured command (id = command name). " +
    "Use fields nonce, id, method, expected, actual, status, ref. Include this exact nonce on every row: " +
    marker.nonce +
    '. JSON status must be uppercase "PASS", "FAIL", "BLOCKED" or "NOT RUN". Lowercase pass belongs only in workflow Status: pass. ' +
    'For method "command" include checkId (command name), ref check.<1-based command index>, expected and successful actual "exit 0". For method "observation" use ref obs.<AC-ID> and exact observed text. Mappings and ordered commands (data): ' +
    JSON.stringify([req.criteria, req.names]) +
    (req.policy.kind === "report" ? "\nLeave the source tree unchanged. Before Verify done include a passage for each AC and one WORKFLOW line followed by a space and JSON with coverage, reuse, gaps, exclusions and " +
      (req.policy.estimate === "effort" ? "integer minutes dev, test, total (dev + test)." : "size, rationale, permissionGaps, apiGaps and sequence (array of strings).") : "");
  return {
    marker,
    prompt,
    requiresReplay: () => requiresReplay(marker),
    begin(
      state: RunState,
      done: Done,
      source: string,
      tree: string | undefined,
      sha: string | undefined,
      repo: string,
      workspace?: AgentWorkspace,
    ) {
      const { epoch, nonce } = marker;
      checkHistory(marker, state.verify ?? []);
      function check() {
        locked();
        assertDoneMail(done);
        if (
          marker.digest !==
          digestOf([nonce, marker.initial, baseSha, epoch, marker.verifyBase, (state.verify ?? []).slice(0, marker.verifyBase), requirements(project, dir, documents(dir, epoch - 1)).digest])
        )
          throw Error("Changed evidence requirements");
      }
      check();
      if (!tree || !sha) throw Error("Missing evidence tree");
      const workflow = state.workflow!;
      const accepted = workflow.accepted;
      const replay = marker.phase === "accepted";
      if (replay !== !workflowStage(workflow)) throw Error("Invalid evidence stage receipt");
      if (replay) {
        const prior = { ...workflow, accepted: accepted.slice(0, -1) };
        const last = accepted.at(-1);
        const expected = stageEvidence(prior, done.body);
        if (!workflowFinal(prior) || !last || last.source !== source || last.stage !== workflowStage(prior) ||
            !expected || last.evidence !== expected)
          throw Error("Invalid final evidence receipt");
      }
      const key = {
        epoch,
        nonce,
        mailDigest: done.mailDigest,
        stageDigest: digestOf([
          source,
          workflow.name,
          replay ? accepted.slice(0, -1) : accepted,
          marker.initial,
          marker.digest,
        ]),
      };
      const root = fs.realpathSync(dir);
      const journal = readJournal(root, epoch, key);
      const intent = journal?.receipts[0];
      if ((replay && !intent) || (intent && (intent.phase !== "intent" || intent.tree !== tree)))
        throw Error("Stale evidence intent");
      if (prior && checkout && prior.initial !== sha && !intent && !marker.verification)
        throw Error("Missing evidence checkout intent");
      const branch = workspace?.branch ?? state.task_branch;
      const run = (...args: string[]) => evidenceGit(repo, workspace, args);
      if (!branch || run("symbolic-ref", "HEAD") !== "refs/heads/" + branch)
        throw Error("Changed evidence branch");
      const closing = journal?.receipts[3];
      if (intent && (!intent.git || intent.git.branch !== branch ||
          (closing?.phase !== "finalizing" && intent.git.parent !== sha)))
        throw Error("Changed evidence intent tip");
      const git = intent?.git ?? { parent: sha, branch, index: run("write-tree") };
      checkEvidenceIndex(run, git.parent, git.index, tree);
      const start = baseSha ?? (linkedCode ? workspace?.base : undefined) ?? marker.initial;
      if (linkedCode && !baseSha && start !== head) throw Error("Changed evidence workspace base");
      if (workspace && epoch === 1 && workspace.base !== start) throw Error("Changed evidence workspace base");
      const saved = intent?.verify;
      // The checkpoint and verify array share one atomic state rename, before journal intent.
      const index = (state.verify?.length ?? 0) - 1;
      const record = marker.verification ? state.verify?.[index] : undefined;
      function verificationDigest(v: VerifyRecord) {
        check();
        if (!v.diff_hash || !v.passed || v.source !== source || v.diff_hash !== tree ||
            v.commands_digest !== digestOf(project.verify?.commands) ||
            v.input_digest !== inputDigest(collectRequirements(dir, project.dir, v.diff_hash).parts))
          throw Error("Changed evidence verification inputs");
        const config = digestOf(project.verify);
        if (marker.configDigest !== config) throw Error("Changed evidence verification configuration");
        return digestOf([key, tree, git, start, config, state.verify?.indexOf(v), JSON.stringify(v)]);
      }
      if (marker.verification && (!record || verificationDigest(record) !== marker.verification))
        throw Error("Changed evidence verification checkpoint");
      if (intent && (!!saved !== !!record || (saved && saved.index !== index)))
        throw Error("Unmatched evidence verification intent");
      if (saved && JSON.stringify(record) !== saved.record)
        throw Error("Changed evidence verification");
      const manifest = journal?.receipts[5];
      if (marker.snapshotId && (manifest?.phase !== "manifest" || marker.snapshotId !== manifest.snapshotId))
        throw Error("Unmatched evidence pointer");
      if (journal && !replay && journal.receipts.length !== 1) throw Error("Unexpected evidence journal phase");
      const sections = done.body.split(/^## Verify done\r?$/m);
      if (sections.length !== 2) throw Error("Missing or duplicate evidence rows");
      let submitted: unknown;
      try {
        submitted = JSON.parse(sections[1]!.split(/^## /m)[0]!.trim());
      } catch {
        throw Error("Malformed evidence JSON in Verify done");
      }
      return {
        record,
        tree,
        sha,
        checkpoint(v: VerifyRecord) {
          if (["report", "history", "implementation", "code-review"].includes(req.policy.kind)) v.head = sha;
          marker.configDigest = digestOf(project.verify);
          marker.verification = verificationDigest(v);
        },
        freeze(report: string, v?: VerifyRecord) {
          check();
          const { policy, criteria, names, data } = req;
          if (
            names.length &&
            (!v?.passed ||
              v.diff_hash !== tree ||
              v.source !== source ||
              v.commands.length !== names.length ||
              v.commands.some((r, i) => r.command_digest !== data.commands[i]?.digest))
          )
            throw Error("Invalid evidence verification");
          if (policy.kind === "report" && (sha !== start || !v || v.head !== sha || Buffer.byteLength(report) > 65536))
            throw Error("Report requires an unchanged verified source and at most 65536 bytes");
          const verify = v ? { index: state.verify!.indexOf(v), record: JSON.stringify(v) } : null;
          const rows = resolveRows({ criteria, names, nonce, repo, tree, scope: policy.scope }, v?.commands ?? []);
          const binding = bindEvidence(policy, {
            ...data,
            nonce,
            epoch,
            delivery: String(epoch),
            baseSha: start,
            sourceSha: journal?.receipts[3]?.phase === "finalizing" ? journal.receipts[3].parent : sha,
            tree,
            criteria: criteria.map(({ id, label }) => ({ id, label })),
            dependenciesDigest: digestOf([tree, data.commands]),
            fixturesDigest: digestOf([tree, policy.fixtures]),
            verifyIndex: verify?.index ?? null,
            verifyDigest: verify ? hash(verify.record) : null,
            reportDigest: hash(report),
          });
          const result = evaluate(policy, binding, submitted, {
            bindingId: binding.bindingId,
            rows,
            taskOutcome: "completed",
            verdict: null,
            delivery: { repo: null, ref: null, sha: null, observed: false },
          });
          if (result.mandatory !== "PASS")
            throw Error("Invalid evidence rows: " + result.blockers.join(", ").slice(0, 300));
          const machine = policy.kind === "investigation" && policy.fixtures.length
            ? probeInput(policy, binding, project.verify!.commands) : undefined;
          if (policy.kind === "investigation") {
            if (sha !== start || run("rev-parse", start + "^{tree}") !== tree)
              throw Error("Changed evidence investigation tree");
            assertInvestigation(docs, report, policy.scope, binding.data, machine?.input.cases);
          }
          let priorReview: ReturnType<typeof resolvePrior> | undefined;
          if (policy.kind === "code-review") {
            if (!v || v.head !== sha || sha === start || run("rev-parse", sha + "^{tree}") !== tree)
              throw Error("Expected a clean verified code review commit");
            run("merge-base", "--is-ancestor", start, sha);
            if (state.reopened?.at(-1)?.review_fix) {
              const ledger = readLedger(ledgerPath(project.home, project.name));
              if (ledger.corrupt) throw Error("Corrupt review ledger");
              const entries = deliveryEntries(ledger.entries, state.run_id, state.deliveries?.at(-1));
              priorReview = resolvePrior(root, state, policy, binding, entries);
            }
          }
          let probePin: string | undefined;
          if (policy.kind === "history" || policy.kind === "implementation" || machine || priorReview) {
            if (policy.kind === "history") assertHistoryTree(binding.data, policy);
            const file = path.join(root, "evidence-probes-" + epoch + ".json");
            if (intent) {
              probePin = checkProbeFile(file, policy, binding, intent.probePin);
            } else {
              const { input, overlay, oracle } = machine ?? probeInput(policy, binding, project.verify!.commands,
                priorReview && findingTargets(priorReview));
              const out = runProbes(input, macProbe(data.repo, overlay, oracle));
              if (out.status !== "PASS") throw Error(out.reason);
              const proof = serializeProbes(input, out);
              publishFile(file, proof.bytes);
              probePin = proof.pin;
            }
            if (priorReview) retestRecord(priorReview, { bytes: read(file, 8388608), pin: probePin });
          } else if (intent?.probePin) throw Error("Unexpected probe proof");
          check();
          advanceJournal(root, epoch, key, {
            phase: "intent",
            ...(probePin && { probePin }),
            report,
            verify,
            tree,
            inputsDigest: binding.bindingId,
            git,
          });
          return {
            check,
            ids: rows.map((row) => row.id),
            phase() {
              try {
                return readJournal(root, epoch, key)?.receipts.at(-1)?.phase ?? "unknown";
              } catch {
                return "unreadable";
              }
            },
            accepted() {
              check();
              advanceJournal(root, epoch, key, { phase: "accepted" });
            },
            results(resultFile: string, ws: AgentWorkspace | undefined, save: () => void) {
              check();
              const result = path.join(root, resultFile);
              if (
                epoch > 1 &&
                !journal?.receipts[2] &&
                fs.existsSync(result) &&
                read(result) === read(path.join(root, "done-" + (epoch - 1) + ".md"))
              ) {
                const tmp = result + "." + randomUUID();
                publishFile(tmp, report);
                fs.renameSync(tmp, result);
              }
              publishFile(result, report);
              publishFile(path.join(root, "done-" + epoch + ".md"), report);
              function checked() {
                check();
                const bytes = Buffer.from(report);
                for (const name of [resultFile, "done-" + epoch + ".md"]) {
                  const actual = readRegularFileCappedNoFollow(path.join(root, name), bytes.length, {
                    singleLink: true,
                  });
                  if (!actual.ok || actual.truncated || !actual.buf.equals(bytes))
                    throw Error("Changed evidence result " + name);
                }
              }
              checked();
              advanceJournal(root, epoch, key, { phase: "results", reportDigest: hash(report) });
              const snapshotId = finalizeEvidence(
                root,
                key,
                { policy, binding, submitted, rows, verify: verify?.record ?? null },
                report,
                repo,
                ws,
                ws?.branch ?? state.task_branch,
                checked,
              );
              if (marker.snapshotId && marker.snapshotId !== snapshotId) throw Error("Changed evidence pointer");
              if (policy.kind === "report") {
                state.result_branch = { branch, head: start, base: start, files: 0 };
              } else if (policy.kind === "history" || policy.kind === "implementation" || policy.kind === "code-review") {
                if (!v || v.head !== sha) throw Error("Missing verified evidence tip");
                const files = run("diff", "--name-only", "-z", start, sha, "--").split("\0").filter(Boolean).length;
                state.result_branch = { branch, head: sha, base: start, files };
              }
              marker.snapshotId = snapshotId;
              save();
              fault("evidence:pointer");
              checked();
              const savedState = JSON.parse(read(path.join(root, "state.json"), 16 * 1024 * 1024));
              if (
                savedState.verify_done?.snapshotId !== snapshotId ||
                savedState.verify_done.nonce !== nonce ||
                savedState.verify_done.epoch !== epoch ||
                savedState.verify_done.phase !== "accepted"
              )
                throw Error("Evidence pointer readback failed");
              advanceJournal(root, epoch, key, { phase: "pointer", snapshotId });
            },
          };
        },
      };
    },
  };
}
