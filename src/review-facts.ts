import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadProjectRaw, resolveProject } from "./config.js";
import { evaluateReviewGate, type GateFacts, type GateReason } from "./delivery-gate.js";
import type { LedgerEntry } from "./review-ledger.js";
import { NAME_RE } from "./paths.js";
import { collectRequirements, inputDigest, type RequirementPart, RequirementsNotText, RequirementsTooLarge } from "./review-input.js";
import { ledgerPath, readLedger } from "./review-ledger.js";
import { loadRunState, type RunState } from "./run-store.js";

/** Why the facts could not be gathered in full; `submitReview` refuses with this reason, the gate sees the missing fact. */
export type FactsProblemCode = "not-git" | "requirements-too-large" | "requirements-not-text" | "requirements-unreadable";
export type FactsProblem = FactsProblemCode;

/** Every reason `review gate` can print: the pure gate's, and the facts that could not be gathered (spec 35.5). */
export type GateOutcomeReason = GateReason | FactsProblemCode;
export type GateOutcome = { ok: true; entry: LedgerEntry } | { ok: false; reason: GateOutcomeReason; detail: string };

export interface CollectedFacts {
  facts: GateFacts;
  head?: string;
  base?: string;
  /** `head` when the project requires verify and the run's last verify passed on head's tree; otherwise null (spec 35 G-03). */
  verifyHead: string | null;
  projectDir: string;
  implRuntime?: string;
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

/**
 * The runtime the implementation's lead ran on (spec 35 G-07). Runs record it only with a fallback chain, so in this order:
 * the last successful `wakes[]` entry of the lead that has a runtime; else `last_wake[lead]` when it succeeded and has one;
 * else the lead's runtime in the project config as it is now.
 */
function implRuntimeOf(state: RunState, lead: string, configured: string | undefined): string | undefined {
  const wake = [...(state.wakes ?? [])].reverse().find((w) => w.agent === lead && w.ok && w.runtime);
  if (wake?.runtime) return wake.runtime;
  const last = state.last_wake?.[lead];
  if (last?.ok && last.runtime) return last.runtime;
  return configured;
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
  const none: CollectedFacts = { facts: { ...policy, ledger }, verifyHead: null, projectDir, policy, runDir };
  if (!NAME_RE.test(input.implRunId) || !fs.existsSync(path.join(runDir, "state.json"))) return none;

  const state = loadRunState(runDir);
  const lead = state.solo_agent ?? project.lead;
  const implRuntime = implRuntimeOf(state, lead, project.agents[lead]?.runtime);
  const rb = state.result_branch;
  const last = state.verify?.[state.verify.length - 1];
  const run: NonNullable<GateFacts["run"]> = {
    id: input.implRunId,
    ...(rb ? { base: rb.base, head: rb.head } : {}),
    ...(last ? { verify: { passed: last.passed, ...(last.diff_hash ? { diffHash: last.diff_hash } : {}) } } : {}),
    ...(implRuntime ? { implRuntime } : {}),
  };
  const out: CollectedFacts = { ...none, facts: { ...none.facts, run }, lead, ...(implRuntime ? { implRuntime } : {}), ...(rb ? { head: rb.head, base: rb.base } : {}) };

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
