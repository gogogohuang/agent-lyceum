import { runtimePolicy } from "./solo-runtime-policy.js";
import { reviewReport } from "./readonly-run.js";
import { reviewLimit } from "./solo-plan.js";
import { isCommitId } from "./attribution.js";
import { RUNTIMES } from "./schema.js";
import { quotaReviewAction } from "./review-quota.js";
import { type AcceptanceChecks, type CheckCounts, criteria, digestOf, storedError, type Target } from "./review-evidence.js";
import { isolationScopeProblem } from "./isolation.js";
import { readSnapshot } from "./solo-evidence-finalize.js";
import { commandPassed } from "./verify.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadGlobal, projectForRun, type ResolvedProject, resolveProject } from "./config.js";
import { evaluateReviewGate, type GateFacts, type GateReason } from "./delivery-gate.js";
import type { LedgerEntry } from "./review-ledger.js";
import { NAME_RE } from "./paths.js";
import { responseEvidence, taskParts, collectRequirements, diffOrUndefined, inputDigest, type RequirementPart, RequirementsNotText, RequirementsTooLarge } from "./review-input.js";
import { linkedSkip, deliveryEntries, independentSoloReviewer, ledgerPath, readLedger } from "./review-ledger.js";
import { loadRunState, type RunState } from "./run-store.js";
import { readWakeMetricsForRun, roundFromWakeId } from "./wake-metrics-read.js";

/** Why the facts could not be gathered in full; `submitReview` refuses with this reason, the gate sees the missing fact. */
export type FactsProblemCode = "not-git" | "requirements-too-large" | "requirements-not-text" | "requirements-unreadable";
export type FactsProblem = FactsProblemCode;

/** Every reason `review gate` can print: the pure gate's, and the facts that could not be gathered (spec 35.5). */
export type GateOutcomeReason = GateReason | FactsProblemCode;
export type GateOutcome = { ok: true; entry: LedgerEntry } | { ok: false; reason: GateOutcomeReason; detail: string };

export interface CollectedFacts {
  /** The exact diff checked by the gate. Isolated reviewers cannot access Git. */
  isolatedDiff?: string;
  target?: Target;
  acceptance?: AcceptanceChecks;
  checks?: import("./review-evidence.js").CheckCounts;
  verifyError?: string;
  /** Includes approval metadata when configured. */
  commandsDigest?: string;
  facts: GateFacts;
  state?: RunState;
  head?: string;
  base?: string;
  /** Where the run's own work starts when that is not `base` (the base branch was merged in); the reviewer's diff is measured from it. */
  patchBase?: string;
  /** `head` when the project requires verify and the run's last verify passed on head's tree; otherwise null (spec 35 G-03). */
  verifyHead: string | null;
  projectDir: string;
  /** `implRuntimes` joined by ","; absent when the set is empty. It is what the ledger records as `impl_runtime`. */
  implRuntime?: string;
  /** Observed implementation or read-only Solo execution runtimes, sorted (see `implRuntimesOf`). */
  implRuntimes: string[];
  /** The run's lead and every agent that woke in it, by role, sorted: none of them may review the run. */
  implAgents: string[];
  runtimePolicy?: ReturnType<typeof runtimePolicy>;
  policy: { verifyRequired: boolean; crossRuntimeRequired: boolean };
  runDir: string;
  /** The implementation run's lead (its solo agent, else the project's lead). */
  lead?: string;
  /** The requirement parts `facts.inputDigest` was computed from; absent when they could not be read. */
  requirements?: RequirementPart[];
  response?: string;
  problem?: { reason: FactsProblem; detail: string };
}

function gitOut(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

/** Eval only. Check the recorded snapshot without consulting today's command
 * approvals. This intentionally returns no GateFacts, target or authorization. */
export function historicalSoloEvidence(state: RunState, dir: string, repo: string, entries: LedgerEntry[]) {
  const result: { verification: "unknown" | "pass" | "fail"; review: LedgerEntry["verdict"] | "unknown"; checks: CheckCounts | null } =
    { verification: "unknown", review: "unknown", checks: null };
  const rb = state.result_branch;
  const last = state.verify?.at(-1);
  const since = state.reopened?.at(-1)?.at ?? "";
  if (!rb || !last?.at || last.at < since || last.head !== rb.head ||
      !last.diff_hash || !/^[a-f0-9]{64}$/.test(last.commands_digest ?? "") || !Array.isArray(last.commands) || !last.commands.length ||
      !last.commands.every(c => c?.name && /^[a-f0-9]{64}$/.test(c.command_digest ?? "") && typeof c.timed_out === "boolean") ||
      !isCommitId(rb.head)) return result;
  try {
    const tree = gitOut(repo, ["rev-parse", "--verify", "--quiet", rb.head + "^{tree}"]);
    if (!tree || tree !== last.diff_hash) return result;
    const { parts } = collectRequirements(dir, repo, rb.head);
    const required = criteria(parts);
    if (!required.length || last.input_digest !== inputDigest(parts)) return result;
    if (last.passed === false) {
      result.verification = "fail";
      return result;
    }
    if (last.passed !== true || !last.commands.every(commandPassed)) return result;
    result.verification = "pass";
    const entry = entries.at(-1);
    if (!entry || entry.at < since || entry.head !== rb.head || entry.base !== rb.base ||
        entry.verify_head !== rb.head || entry.input_digest !== last.input_digest ||
        entry.delivery_id !== state.deliveries?.at(-1) || !independentSoloReviewer(entry, state) ||
        (state.review_target && state.review_target.head !== rb.head)) return result;
    const target = { head: rb.head, tree, required, input_digest: last.input_digest,
      verify_digest: digestOf(last), verify_index: state.verify!.length };
    let checks: CheckCounts | null = null;
    const error = storedError(dir, entry, target, repo, last.commands.length,
      counts => { checks = counts; }, state, entries.slice(0, -1));
    if (!error) {
      result.review = entry.verdict;
      result.checks = checks;
    }
  } catch {
    // Missing archived inputs cannot establish an independent verdict.
  }
  return result;
}

/** An instance `fe-member--2` is its role `fe-member`. */
const roleOf = (agent: string): string => agent.split("--")[0] ?? agent;

/**
 * Every runtime the run's code may have been written on (spec 35 G-07, G-08): the runtimes of all Solo attempts or successful Team wakes that were
 * not read-only, of any agent (lead and members), sorted. The wake's metrics row says what it ran on, else the wake record
 * (which has it only with a fallback chain); only Team runs may fall back to current configuration when neither is recorded.
 */
export function implRuntimesOf(state: RunState, project: ResolvedProject, runDir: string): string[] {
  const wakes = state.wakes ?? [];
  const { rows, diagnostics } = readWakeMetricsForRun(runDir, { knownRounds: new Set(wakes.map((w) => w.round)), runId: state.run_id });
  // For an unchanged read-only Solo delivery, establish independence from the
  // actual executor. Require a unique matching receipt for every wake.
  const branch = state.result_branch;
  if (state.solo_agent && wakes.length && wakes.every(w => w.read_only === true)) {
    if (state.outcome !== "completed" || !branch?.base || branch.base !== branch.head || branch.files !== 0 ||
        (branch.patch_base !== undefined && branch.patch_base !== branch.head) ||
        rows.length !== wakes.length || Object.values(diagnostics).some(Boolean)) return [];
    const receipts = new Map(rows.map(r => [roundFromWakeId(r.wakeId, state.run_id), r]));
    const runtime = wakes[0]?.runtime;
    if (!runtime || !RUNTIMES.some(r => r === runtime)) return [];
    for (const w of wakes) {
      const receipt = receipts.get(w.round);
      if (!w.ok || w.agent !== state.solo_agent || w.runtime !== runtime || receipt?.agentId !== w.agent ||
          receipt.outcome !== "success" || receipt.runtime !== runtime) return [];
      receipts.delete(w.round);
    }
    return [runtime];
  }
  const ran = new Map(rows.map((r) => [roundFromWakeId(r.wakeId, state.run_id), r.runtime]));
  const set = new Set<string>();
  // A failed writable attempt can leave edits for a retry or fallback.
  if (state.solo_agent) {
    if (!diagnostics.missingFile && Object.values(diagnostics).some(Boolean)) return [];
    const agents = new Map(wakes.map(w => [w.round, w.agent]));
    if (rows.some(row => agents.get(roundFromWakeId(row.wakeId, state.run_id) ?? -1) !== row.agentId)) return [];
  }
  for (const w of wakes) {
    if (w.read_only || (!state.solo_agent && !w.ok)) continue;
    const observed = ran.get(w.round);
    if (state.solo_agent && ((!observed && !w.runtime) || (observed && w.runtime && observed !== w.runtime))) return [];
    const rt = observed ?? w.runtime ?? project.agents[w.agent]?.runtime ?? project.agents[roleOf(w.agent)]?.runtime;
    if (state.solo_agent && !RUNTIMES.some(r => r === rt)) return [];
    if (rt) set.add(rt);
  }
  return [...set].sort();
}

/**
 * Everything the review gate decides on, collected fresh (spec 35 G-12). Shared by `submitReview` and `review gate`.
 * Read-only: it takes no lock and writes nothing (not the run, not the ledger, not the repo).
 */
export function collectFacts(input: { home: string; project: string; implRunId: string }, finalizingReviewId?: string): CollectedFacts {
  const project = resolveProject(input.home, input.project);
  const projectDir = project.dir;
  const policy = {
    verifyRequired: (project.verify?.commands.length ?? 0) > 0,
    crossRuntimeRequired: project.crossRuntimeSetting === true || project.verify?.require_solo_review === true,
  };
  const ledger = readLedger(ledgerPath(input.home, input.project));
  const runDir = path.join(project.paths.runs, input.implRunId);
  const none: CollectedFacts = { facts: { ...policy, ledger }, verifyHead: null, projectDir, policy, runDir, implAgents: [], implRuntimes: [] };
  if (!NAME_RE.test(input.implRunId) || !fs.existsSync(path.join(runDir, "state.json"))) return none;

  const state = loadRunState(runDir);
  if (state.solo_agent) {
    // Solo always verifies. Only an explicit cross-runtime policy restricts the chosen reviewer.
    policy.verifyRequired = true;
    none.facts.verifyRequired = true;
    const delivery = state.deliveries?.at(-1);
    const rows = deliveryEntries(ledger.entries, state.run_id, delivery);
    none.facts.solo = { delivery, retryLimit: project.pipeline.enabled ? reviewLimit(state, rows, project.pipeline.maxReviewRounds) : 2 };
  }
  const lead = state.solo_agent ?? project.lead;
  const implRuntimes = implRuntimesOf(state, project, runDir);
  const implRuntime = implRuntimes.length ? implRuntimes.join(",") : undefined;
  const implAgents = [...new Set([lead, ...(state.wakes ?? []).map((w) => roleOf(w.agent))])].sort();
  const rb = state.result_branch;
  const last = state.verify?.[state.verify.length - 1];
  const run: NonNullable<GateFacts["run"]> = {
    id: input.implRunId,
    outcome: state.outcome,
    ...(rb ? { base: rb.base, head: rb.head } : {}),
    ...(last ? { verify: { passed: last.passed, ...(last.diff_hash ? { diffHash: last.diff_hash } : {}) } } : {}),
    ...(implRuntime ? { implRuntime } : {}),
  };
  const out: CollectedFacts = { ...none, facts: { ...none.facts, run, report: reviewReport(state) }, state, lead, implAgents, implRuntimes, ...(implRuntime ? { implRuntime } : {}), ...(rb ? { head: rb.head, base: rb.base, ...(rb.patch_base ? { patchBase: rb.patch_base } : {}) } : {}) };

  if (!gitOut(projectDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])) {
    return { ...out, problem: { reason: "not-git", detail: `${projectDir} is not a git repository with a commit` } };
  }
  if (!rb) {
    if (state.solo_agent) {
      try { out.runtimePolicy = runtimePolicy(project, state, taskParts(runDir)); }
      catch (e) { out.problem = { reason: "requirements-unreadable", detail: (e as Error).message }; }
    }
    return out;
  }
  const tip = gitOut(projectDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${rb.branch}^{commit}`]);
  if (tip) run.branchTip = tip;
  const headTree = gitOut(projectDir, ["rev-parse", "--verify", "--quiet", `${rb.head}^{tree}`]);
  if (!headTree) return out; // the head commit is gone
  run.headTree = headTree;
  if (policy.verifyRequired && last?.passed && last.diff_hash === headTree) out.verifyHead = rb.head;

  try {
    const { parts } = collectRequirements(runDir, projectDir, rb.head);
    out.requirements = parts;
    out.facts.inputDigest = inputDigest(parts);
    const solo = out.facts.solo;
    if (solo) {
      out.runtimePolicy = runtimePolicy(project, state, parts);
      if (out.runtimePolicy.intent === "unknown") out.facts.unknownPolicy = true;
      policy.crossRuntimeRequired = out.facts.crossRuntimeRequired = out.runtimePolicy.required;
      let runProject: ResolvedProject;
      try {
        runProject = projectForRun(project, state);
      } catch {
        out.verifyError = solo.error = "Cannot verify run approval";
        return out;
      }
      const commands = runProject.verify?.commands ?? [];
      out.commandsDigest = digestOf(commands);
      const required = criteria(parts);
      const scopeProblem = state.isolated && isolationScopeProblem(project);
      if (!!state.isolated !== (loadGlobal(input.home).runtime_access === "require-read-isolation")) out.verifyError = "Isolation mode changed";
      else if (scopeProblem) out.verifyError = scopeProblem;
      else if (!required.length) out.verifyError = "Empty task or follow-up";
      else if (!commands.length || !last?.passed || last.commands_digest !== out.commandsDigest ||
          last.commands.length !== commands.length || last.commands.some((r, i) => !commandPassed(r) || r.name !== commands[i]?.name || r.command_digest !== digestOf(commands[i]))) {
        out.verifyError = "Missing, failed or changed verify commands";
      } else if (last.head !== rb.head || last.diff_hash !== headTree || last.input_digest !== out.facts.inputDigest) {
        out.verifyError = "Verify is not bound to this head, tree and requirements digest";
      } else {
        if (!state.verify_done) {
          try { out.response = responseEvidence(runDir, parts, state.reopened?.length ?? 0, last.response_digest); }
          catch {
            out.verifyError = solo.error = "Cannot verify the current response-only delivery";
            return out;
          }
        }
        if (state.isolated) {
          try {
            out.isolatedDiff = diffOrUndefined(projectDir, out.patchBase ?? rb.base, rb.head);
            if (out.isolatedDiff === undefined) out.verifyError = "Isolated review requires a complete diff (maximum 256 KiB). Split the change before review.";
          } catch {
            out.verifyError = "Cannot read the complete diff for isolated review";
          }
          if (out.verifyError) {
            solo.error = out.verifyError;
            return out;
          }
        }
        out.target = { head: rb.head, tree: headTree, input_digest: out.facts.inputDigest, required,
          verify_index: state.verify!.length, verify_digest: digestOf(last) };
        const entry = ledger.entries.filter(e => e.impl_run_id === run.id).at(-1);
        if (entry) {
          if (entry.head !== rb.head || entry.base !== rb.base || entry.input_digest !== out.facts.inputDigest || entry.verify_head !== rb.head) {
            solo.error = "Stale review target";
          } else if (!implRuntime || entry.impl_runtime !== implRuntime || !independentSoloReviewer(entry, state)) {
            solo.error = "Missing or changed writing runtimes or invalid reviewer identity";
          } else {
            solo.error = storedError(runDir, entry, out.target, projectDir, commands.length, (counts, checks) => {
              out.checks = counts;
              out.acceptance = checks;
            }, state, ledger.entries.filter(e => e.impl_run_id === run.id && e.delivery_id === entry.delivery_id && e !== entry));
          }
          if (!solo.error) solo.reviewId = entry.review_id;
        }
      }
      if (out.verifyError) solo.error = out.verifyError;
      // The pipeline persists its new verdict only after this gate. Validate the
      // ledger and live delivery first, leaving the previous skip intact on disk.
      // A pending pipeline result is not public until the locked writer commits it.
      // Exclude only the stale summary, never a failure from the live evidence checks.
      const reconciling = !!finalizingReviewId && !solo.error && solo.reviewId === finalizingReviewId &&
        quotaReviewAction(state, runDir) === "reconcile";
      const rows = deliveryEntries(ledger.entries, run.id, solo.delivery);
      const latest = rows.at(-1);
      const recovered = latest && latest.review_id === solo.reviewId && linkedSkip(latest, state, rows.slice(0, -1));
      if (!recovered && latest?.v === 2 && latest.resumes_skip) solo.error = "Invalid runtime refusal binding";
      if (!recovered && !reconciling && (state.review === "skipped" || state.review === "exhausted")) {
        const retry = state.review === "skipped" && state.review_rounds === 0 && state.review_reason === "verify-stale" &&
          state.verify_done && solo.delivery && evaluateReviewGate(out.facts).ok;
        solo.error = `Solo review was ${state.review}`;
        if (retry && state.verify_done && readSnapshot(fs.realpathSync(runDir), state.verify_done).policy.kind === "history")
          delete solo.error;
      }
    }
  } catch (e) {
    const reason: FactsProblem = e instanceof RequirementsTooLarge ? "requirements-too-large" : e instanceof RequirementsNotText ? "requirements-not-text" : "requirements-unreadable";
    out.problem = { reason, detail: (e as Error).message };
  }
  return out;
}

/**
 * The gate's answer for collected facts. A fact that could not be gathered says more than the gate's reading of its absence:
 * `not-git` replaces any rejection (no branch tip can be read), and a requirements-* problem replaces `stale-input` only when
 * the digest is missing because of it. Every other gate reason passes through untouched.
 */
export function gateWithFacts(c: CollectedFacts): GateOutcome {
  const res = evaluateReviewGate(c.facts);
  if (res.ok || !c.problem) return res;
  const { reason, detail } = c.problem;
  if (reason === "not-git") return { ok: false, reason, detail };
  if (res.reason === "stale-input" && c.facts.inputDigest === undefined) return { ok: false, reason, detail };
  return res;
}
