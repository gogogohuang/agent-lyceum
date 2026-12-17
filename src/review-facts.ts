import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadProjectRaw, type ResolvedProject, resolveProject } from "./config.js";
import { evaluateReviewGate, type GateFacts, type GateReason } from "./delivery-gate.js";
import type { LedgerEntry } from "./review-ledger.js";
import { NAME_RE } from "./paths.js";
import { collectRequirements, inputDigest, type RequirementPart, RequirementsNotText, RequirementsTooLarge } from "./review-input.js";
import { ledgerPath, readLedger } from "./review-ledger.js";
import { loadRunState, type RunState } from "./run-store.js";
import { readWakeMetricsForRun, roundFromWakeId } from "./wake-metrics-read.js";

/** Why the facts could not be gathered in full; `submitReview` refuses with this reason, the gate sees the missing fact. */
export type FactsProblemCode = "not-git" | "requirements-too-large" | "requirements-not-text" | "requirements-unreadable";
export type FactsProblem = FactsProblemCode;

/** Every reason `review gate` can print: the pure gate's, and the facts that could not be gathered (spec 35.5). */
export type GateOutcomeReason = GateReason | FactsProblemCode;
export type GateOutcome = { ok: true; entry: LedgerEntry } | { ok: false; reason: GateOutcomeReason; detail: string };

export interface CollectedFacts {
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
  /** Every runtime a successful, non-read-only wake of the run ran on, sorted (see `implRuntimesOf`). */
  implRuntimes: string[];
  /** The run's lead and every agent that woke in it, by role, sorted: none of them may review the run. */
  implAgents: string[];
  policy: { verifyRequired: boolean; crossRuntimeRequired: boolean };
  runDir: string;
  /** The implementation run's lead (its solo agent, else the project's lead). */
  lead?: string;
  /** The requirement parts `facts.inputDigest` was computed from; absent when they could not be read. */
  requirements?: RequirementPart[];
  problem?: { reason: FactsProblem; detail: string };
}

function gitOut(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

/** An instance `fe-member--2` is its role `fe-member`. */
const roleOf = (agent: string): string => agent.split("--")[0] ?? agent;

/**
 * Every runtime the run's code may have been written on (spec 35 G-07, G-08): the runtimes of all successful wakes that were
 * not read-only, of any agent (lead and members), sorted. The wake's metrics row says what it ran on, else the wake record
 * (which has it only with a fallback chain); only a wake with neither counts as its agent's runtime as configured now.
 */
function implRuntimesOf(state: RunState, project: ResolvedProject, runDir: string): string[] {
  const wakes = state.wakes ?? [];
  const { rows } = readWakeMetricsForRun(runDir, { knownRounds: new Set(wakes.map((w) => w.round)), runId: state.run_id });
  const ran = new Map(rows.map((r) => [roundFromWakeId(r.wakeId, state.run_id), r.runtime]));
  const set = new Set<string>();
  for (const w of state.wakes ?? []) {
    if (!w.ok || w.read_only) continue;
    const rt = ran.get(w.round) ?? w.runtime ?? project.agents[w.agent]?.runtime ?? project.agents[roleOf(w.agent)]?.runtime;
    if (rt) set.add(rt);
  }
  return [...set].sort();
}

/**
 * Everything the review gate decides on, collected fresh (spec 35 G-12). Shared by `submitReview` and `review gate`.
 * Read-only: it takes no lock and writes nothing (not the run, not the ledger, not the repo).
 */
export function collectFacts(input: { home: string; project: string; implRunId: string }): CollectedFacts {
  const project = resolveProject(input.home, input.project);
  const raw = loadProjectRaw(input.home, input.project);
  const projectDir = project.dir;
  const policy = {
    verifyRequired: (project.verify?.commands.length ?? 0) > 0,
    crossRuntimeRequired: raw.verify?.cross_runtime === true || project.verify?.require_solo_review === true,
  };
  const ledger = readLedger(ledgerPath(input.home, input.project));
  const runDir = path.join(project.paths.runs, input.implRunId);
  const none: CollectedFacts = { facts: { ...policy, ledger }, verifyHead: null, projectDir, policy, runDir, implAgents: [], implRuntimes: [] };
  if (!NAME_RE.test(input.implRunId) || !fs.existsSync(path.join(runDir, "state.json"))) return none;

  const state = loadRunState(runDir);
  const lead = state.solo_agent ?? project.lead;
  const implRuntimes = implRuntimesOf(state, project, runDir);
  const implRuntime = implRuntimes.length ? implRuntimes.join(",") : undefined;
  const implAgents = [...new Set([lead, ...(state.wakes ?? []).map((w) => roleOf(w.agent))])].sort();
  const rb = state.result_branch;
  const last = state.verify?.[state.verify.length - 1];
  const run: NonNullable<GateFacts["run"]> = {
    id: input.implRunId,
    ...(rb ? { base: rb.base, head: rb.head } : {}),
    ...(last ? { verify: { passed: last.passed, ...(last.diff_hash ? { diffHash: last.diff_hash } : {}) } } : {}),
    ...(implRuntime ? { implRuntime } : {}),
  };
  const out: CollectedFacts = { ...none, facts: { ...none.facts, run }, state, lead, implAgents, implRuntimes, ...(implRuntime ? { implRuntime } : {}), ...(rb ? { head: rb.head, base: rb.base, ...(rb.patch_base ? { patchBase: rb.patch_base } : {}) } : {}) };

  if (!gitOut(projectDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])) {
    return { ...out, problem: { reason: "not-git", detail: `${projectDir} is not a git repository with a commit` } };
  }
  if (!rb) return out;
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
