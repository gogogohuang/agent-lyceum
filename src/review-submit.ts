import { acquireProjectLock, type ProjectLease } from "./project-lock.js";
import { planInstructions } from "./solo-plan.js";
import { semanticSkills, skillDelivery } from "./semantic-session.js";
import { openIntent } from "./intent-session.js";
import { reviewWake } from "./intent-review.js";
import { bindRunProject } from "./run-store.js";
import { soloProject } from "./solo.js";
import { MAX_SKILL_BYTES } from "./skills.js";
import { workflowReview } from "./solo-evidence-proof.js";
import { resolveProject } from "./config.js";
import { type CallSource, type ContextCall, closeIntentCall, readContextCalls, wholeSource } from "./context-calls.js";
import { lookupClassifier } from "./context-lookups.js";
import { skillRoots } from "./knowledge.js";
import type { MemoryRoot } from "./memory-retrieval.js";
import { runtimeSkills } from "./runtime-skills.js";
import { reviewContext } from "./review-context.js";
import { evidenceError, instructions } from "./review-evidence.js";
import { requireRuntimeAccess } from "./runtime-access.js";
import { createRunLog } from "./run-log.js";
import { checkIsolation } from "./isolation.js";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { sha256Of } from "./context-manifest.js";
import { screenshotDirectory, screenshotNotice } from "./screenshots.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveReview } from "./recovery-review.js";
import { observe } from "./recovery-wake.js";
import { realInvoker, type Invoker } from "./adapters/index.js";
import { AgentBusyError, callAgent, resolveCallAgent } from "./call.js";
import type { GateReason } from "./delivery-gate.js";
import { collectFacts, gateWithFacts, type FactsProblem } from "./review-facts.js";
import { atomicWrite, isRealDir } from "./fs-util.js";
import { checkVerdict, countFindings, parseFindings } from "./review-findings.js";
import { buildReviewPrompt, diffOrUndefined } from "./review-input.js";
import { BUSY_DETAIL, reviewerSettings } from "./review-quota.js";
import { reviewPreflight, runtimeSkipFor, supplementFor } from "./review-preflight.js";
import { skipBinding, appendEntry, attemptsFor, deliveryEntries, LedgerCorruptError, type LedgerEntry, ledgerPath, LedgerEntrySchema, readLedger, ReviewLimitError } from "./review-ledger.js";

/** Why a review is not sent (spec 35 G-02, G-03, G-08, G-09, G-10): the reviewer is never called. */
export type SubmitRefusal =
  | Extract<GateReason, "no-run" | "not-committed" | "head-moved" | "verify-missing" | "verify-stale" | "retry-limit" | "runtime-policy" | "ledger-corrupt">
  | FactsProblem
  | "reviewer-unknown"
  | "reviewer-is-implementer";

export type SubmitResult =
  | { ok: true; entry: LedgerEntry; text: string }
  | { ok: false; reason: SubmitRefusal | "invalid-evidence" | "call-failed" | "no-verdict" | "no-findings" | "inconsistent-verdict" | "voided" | "cancelled"; detail: string; busy?: boolean; runtimeSkip?: string; skillIssue?: string };

export interface SubmitOptions {
  /** Authorized source: a previous pass ID or skip:<digest> for a pre-call refusal. */
  supplement?: string;
  /** Only the locked pipeline can resume a proven pre-call conflict. */
  busyRetry?: boolean;
  home: string;
  project: string;
  implRunId: string;
  /** A global agent (team.yaml), which need not be a member of the project, or an agent the project lists under `agents` or `reviewers`; the project's settings apply when it does. */
  reviewer: string;
  invoker?: Invoker;
  signal?: AbortSignal;
  say?: (s: string) => void;
  idGen?: () => string;
  /** Request structured findings. Every Solo review also requires evidence, including manual submissions. */
  structured?: boolean;
}

const VERDICTS = ["pass", "changes_requested", "fail"] as const;
type Verdict = (typeof VERDICTS)[number];

/** The last `REVIEW_VERDICT:` line decides (spec 35 G-06); undefined when there is none or its value is not a verdict. */
export function parseVerdict(text: string): Verdict | undefined {
  const lines = text.split(/\r?\n/).filter((l) => /^\s*REVIEW_VERDICT\s*:/.test(l));
  const last = lines[lines.length - 1];
  if (!last) return undefined;
  const v = last.replace(/^\s*REVIEW_VERDICT\s*:/, "").trim();
  return (VERDICTS as readonly string[]).includes(v) ? (v as Verdict) : undefined;
}

function git(dir: string, args: string[], maxBuffer = 16 * 1024 * 1024): string {
  return execFileSync("git", args, { cwd: dir, maxBuffer, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
}

/** refname → object id of every ref in the repository. */
function refMap(dir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of git(dir, ["for-each-ref", "--format=%(objectname) %(refname)"]).split("\n")) {
    if (!line) continue;
    const i = line.indexOf(" ");
    m.set(line.slice(i + 1), line.slice(0, i));
  }
  return m;
}

/** Refs added, removed or moved, by name. */
function changedRefs(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}

const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split("\n")[0] ?? "";

interface PlanInput { reviewId: string; evidence: string }
type PlanResult = { ok: true; text: string } | Extract<SubmitResult, { ok: false }>;

/**
 * One independent, read-only review of a finished implementation run's committed head (spec 35 G-01..G-10).
 * A throwaway detached worktree at head is always removed, also when the call fails, is cancelled or throws.
 * A ledger line is written only when every check after the call passed and the reply carries a verdict.
 */
export function submitReview(o: SubmitOptions): Promise<SubmitResult> {
  return invokeReview(o);
}

/** A planning call shares the read-only review boundary. It never supersedes a verdict. */
export function reassessPlan(o: SubmitOptions, plan: PlanInput): Promise<PlanResult> {
  return invokeReview(o, plan);
}

function invokeReview(o: SubmitOptions): Promise<SubmitResult>;
function invokeReview(o: SubmitOptions, plan: PlanInput): Promise<PlanResult>;
async function invokeReview(o: SubmitOptions, plan?: PlanInput): Promise<SubmitResult | PlanResult> {
  const say = o.say ?? ((s: string) => console.error(s));
  let skillIssue: string | undefined;
  const no = (reason: Extract<SubmitResult, { ok: false }>["reason"], detail: string): SubmitResult => ({ ok: false, reason, detail, ...(skillIssue ? { skillIssue } : {}) });

  let reviewerRuntime: string;
  let settings: string | undefined;
  try {
    if (o.supplement) settings = reviewerSettings(o.home, o.project, o.reviewer).digest;
    reviewerRuntime = resolveCallAgent(o.home, o.reviewer, o.project).runtime ?? ""; // resolveCallAgent throws when it has none
  } catch (e) {
    return no("reviewer-unknown", `${(e as Error).message} Pick a reviewer from the global library or the project with --reviewer.`);
  }

  const c = collectFacts({ home: o.home, project: o.project, implRunId: o.implRunId });
  const run = c.facts.run;
  if (!run) return no("no-run", `No run "${o.implRunId}" in project ${o.project}. Check the id with \`agent-lyceum status\`.`);
  if (c.implAgents.includes(o.reviewer)) {
    return no("reviewer-is-implementer", `${o.reviewer} worked on run ${run.id} (its agents: ${c.implAgents.join(", ")}), so its review would not be independent. Pick a reviewer that did not work on the run.`);
  }
  if (plan && c.facts.unknownPolicy) return no("runtime-policy", "Unknown Solo review policy.");
  if (plan && (!c.target || !c.base || run.branchTip !== c.head || c.facts.ledger.corrupt ||
      c.facts.solo?.error || c.facts.solo?.reviewId !== plan.reviewId))
    return no("invalid-evidence", "Plan review target changed");
  const ready = plan ? { ok: true as const, head: c.head!, base: c.base!, changesRequested: 2, workflow: undefined }
    : reviewPreflight(c, run, ledgerPath(o.home, o.project), o.busyRetry);
  if (!ready.ok) {
    if (ready.reason === "runtime-policy" && c.runtimePolicy?.intent === "unknown" && c.state && c.implRuntime) {
      const prior = deliveryEntries(c.facts.ledger.entries, run.id, c.facts.solo?.delivery);
      return { ...ready, runtimeSkip: skipBinding(c.state, c.implRuntime, prior, c.runtimePolicy.source) };
    }
    return no(ready.reason, ready.detail);
  }
  const { head, base, changesRequested, workflow } = ready;
  const solo = c.facts.solo;
  if (!plan && solo && gateWithFacts(c).ok)
    return no("invalid-evidence", "This delivery already has a valid independent pass.");
  const retrySkip = o.supplement?.startsWith("skip:");
  const sourceFor = (facts: ReturnType<typeof collectFacts>) => {
    const skip = runtimeSkipFor(facts);
    return skip ? "skip:" + skip : supplementFor(facts);
  };
  const source = plan ? undefined : sourceFor(c);
  if (!plan && (o.supplement !== undefined || (solo && (c.state?.review === "pass" || c.state?.review_reason === "runtime-policy" || c.state?.runtime_skip)) || source)) {
    if (!o.supplement || o.supplement !== source)
      return no("invalid-evidence", "A current same-runtime pass or bound runtime-policy refusal and matching authorization are required.");
  }
  const structured = Boolean(solo || o.structured);
  if (c.policy.crossRuntimeRequired && c.implRuntimes.includes(reviewerRuntime)) {
    const detail = `A cross-runtime review is required by the effective policy; run ${run.id} ran on ${c.implRuntime} and ${o.reviewer} is configured on ${reviewerRuntime}. Pick a reviewer on another runtime.`;
    const prior = deliveryEntries(c.facts.ledger.entries, run.id, solo?.delivery);
    return { ok: false, reason: "runtime-policy", detail,
      runtimeSkip: solo && c.state && c.implRuntime ? skipBinding(c.state, c.implRuntime, prior) : undefined };
  }

  const requirements = c.requirements;
  const digest = c.facts.inputDigest;
  if (!requirements || !digest) return no("requirements-unreadable", `The requirements of run ${run.id} could not be read.`);

  const isolated = c.state?.isolated;
  try {
    requireRuntimeAccess(o.home, isolated);
    if (isolated) {
      if (!solo) return no("runtime-policy", "Isolation requires Solo review");
      checkIsolation(resolveCallAgent(o.home, o.reviewer, o.project));
    }
  } catch (error) {
    return no("runtime-policy", (error as Error).message);
  }
  const reviewId = (o.idGen ?? randomUUID)();
  const repo = c.projectDir;
  // Outside the agent-lyceum home on purpose: a call refuses a directory inside the home (it could reach other agents' files).
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lyceum-review-"));
  const checkout = path.join(isolated ? fs.realpathSync(scratch) : scratch, "checkout");
  let lease: ProjectLease | undefined;
  try {
    const config = resolveProject(o.home, o.project);
    if (o.supplement) {
      lease = acquireProjectLock(config.paths.root, run.id);
      if (sourceFor(collectFacts(o)) !== o.supplement) return no("voided", "Supplement superseded before dispatch");
    }
    const bound = bindRunProject(c.state?.solo_agent ? soloProject(config, c.state.solo_agent) : config, c.runDir, "run");
    const loadIntent = () => openIntent(bound, c.state?.reopened?.length ?? 0);
    const session = loadIntent();
    const checkIntent = () => {
      session?.assertCurrent();
      if (session && loadIntent()?.root.fingerprint !== session.root.fingerprint) throw Error("Review intent changed");
    };
    if (solo || session) {
      if (!/^[\w-][\w.-]*$/.test(reviewId) || c.facts.ledger.entries.some(e => e.review_id === reviewId)) return no("voided", "invalid or reused review ID");
      if (solo && !plan && !o.supplement) atomicWrite(path.join(c.runDir, "review-attempt"), reviewId);
    }
    git(repo, ["worktree", "add", "--detach", "--quiet", checkout, head]);
    const refsBefore = refMap(repo);
    // The same parts the digest was computed from (collectFacts), so the reviewer sees exactly what input_digest names.
    // From where the run's own work starts: commits that came in with a merge of the base branch are not what is under review.
    const from = c.patchBase ?? base;
    const required = { reassessment: plan && { instructions: planInstructions, evidence: plan.evidence }, response: c.response, parts: requirements, base: from, head, diffStat: git(repo, ["diff", "--stat", from, head]),
      diff: isolated ? c.isolatedDiff : diffOrUndefined(repo, from, head), digest, structured };
    const promptBytes = (context: string) => {
      const { system, user } = buildReviewPrompt({ ...required, context });
      return Buffer.byteLength(system) + Buffer.byteLength(user);
    };
    let context: string | undefined;
    let optional: CallSource[] = [];
    let gaps: string[] = [];
    let personaMemory: MemoryRoot[] = [];
    let pending: ContextCall | undefined;
    let plans: ReturnType<typeof runtimeSkills>["plans"];
    let reviewSkills: import("./call.js").CallRecord["reviewSkills"];
    if (solo || session) {
      const paths = git(repo, ["diff", "--name-only", "-z", from, head]).split("\0").filter(Boolean);
      // Legacy context resolves bodies from persona and ticket keywords before
      // the actual runtime is known. Structured reviews defer all methods.
      const assembled = session ? {
        text: "", sources: [], gaps: [], personaMemory: [],
        manifest: { reviewer: o.reviewer, persona: null, reason: "structured-review", scores: [], budget: config.dispatcher.max_optional_bytes ?? MAX_SKILL_BYTES, framingBytes: 0, included: [], skipped: [] },
      } : reviewContext(config, o.reviewer, requirements, paths,
        text => promptBytes(text) - promptBytes("") - Buffer.byteLength(text));
      context = assembled.text;
      const remaining = Math.max(0, assembled.manifest.budget - (promptBytes(context) - promptBytes("")));
      reviewSkills = async (runtime, model) => {
        pending = undefined;
        checkIntent();
        const project = resolveProject(o.home, o.project);
        const roots = skillRoots(project, o.reviewer);
        const skillInput = {
          runtime, project: o.project, home: o.home, reviewer: o.reviewer, role: "reviewer",
          task: "Review code changes and audit the diff.\n" + paths.join("\n"), roots, budget: remaining,
          loaded: new Set(optional.filter(s => s.selected && s.kind === "skill").map(s => s.id.slice(6))),
          gate: required.diff === undefined ? { noDiff: true } : {},
        };
        const auto = session ? await semanticSkills(session, skillInput,
          session.semanticUnits(reviewWake(session, run.id, o.reviewer, reviewId, digest, head).facts, runtime, [], digest),
          {home:o.home,runtime,model,signal:o.signal,timeoutSec:project.dispatcher.wake_timeout_sec,isolated})
          : runtimeSkills(skillInput);
        checkIntent();
        plans = auto.plans;
        if ("summary" in auto) say(`  ${o.reviewer} (${runtime}) ${auto.summary}`);
        if ("failure" in auto && typeof auto.failure === "string") {
          skillIssue = auto.failure;
          throw Error(skillIssue);
        }
        return { ...auto, pending: (row: ContextCall) => { pending = row; }, classifier: () => lookupClassifier({ project, agent: resolveCallAgent(o.home, o.reviewer, o.project),
          extra: personaMemory, skillRoots: auto.roots, reviewer: o.reviewer }) };
      };
      ({ sources: optional, gaps, personaMemory } = assembled);
      const manifest = { review_id: reviewId, delivery_id: solo?.delivery, head, base: from, input_digest: digest, ...assembled.manifest };
      atomicWrite(path.join(c.runDir, `review-context-${reviewId}.json`), JSON.stringify(manifest, null, 2));
    }
    const prompt = buildReviewPrompt({ ...required, context });
    if (!plan && c.target) prompt.system += "\n" + instructions(c.target, reviewId, c.state!.verify!.at(-1)!);
    let seen = false;
    if (workflow) prompt.user += workflow.prompt;
    const screenshotDir = config.screenshots ? screenshotDirectory(c.runDir) : undefined;
    const where = [
      ...(screenshotDir ? [screenshotNotice(screenshotDir)] : []),
      isolated ? `The change is checked out at \`${checkout}\` (detached at head ${head}). Read files by absolute path. Use the supplied diff. Git metadata is isolated.` :
      `The change is checked out at \`${checkout}\` (detached at head ${head}). You start in an empty folder: read the files there by path, and run git as \`git -C ${checkout} …\`.`,
      "Leave that checkout exactly as it is: no edits, no new files, no commits, no branches. Any change voids this review.",
    ].join("\n");
    say(`Reviewing ${head} of run ${run.id} with ${o.reviewer} (review ${reviewId})`);
    const wake = readContextCalls(c.runDir).rows.filter((x) => x.purpose === "wake" && x.agent === c.lead).at(-1);
    const repoFiles = wake?.sources.filter((s) => s.kind === "instructions") ?? [];
    const sources: CallSource[] = [
      wholeSource("review:instructions", "rules", prompt.system),
      ...(plan ? [wholeSource("review:plan", "evidence", plan.evidence)] : []),
      wholeSource("review:checkout", "protocol", where),
      ...requirements.map((p) => {
        const text = p.bytes.toString("utf8");
        const trimmed = sha256Of(text.trim());
        if (!p.label.startsWith("repo:")) return { ...wholeSource(p.label === "task" ? "task:original" : `requirement:${p.label}`, "task", text), version: trimmed };
        // What is shown is the file as committed at head. Its id is the one the run's wakes gave it: they may have worked in a worktree.
        const file = p.label.slice("repo:".length);
        const known = repoFiles.find((s) => path.basename(s.id) === file);
        return { ...wholeSource(known?.id ?? `instructions:${path.join(c.projectDir, file)}`, "instructions", text), version: trimmed };
      }),
      ...(c.response ? [wholeSource("review:response", "evidence", c.response)] : []),
      ...(workflow ? [wholeSource("review:workflow", "rules", workflow.prompt.trim())] : []),
      required.diff === undefined
        ? { id: "review:diff", kind: "diff", required: false, version: null, selected: true, loss: { stage: "limit", reason: "too large for the prompt, which only has its stat" } }
        : wholeSource("review:diff", "diff", required.diff, false),
      ...optional,
    ];
    let attempt = 0;
    // Wrap the adapter inside recovery, which installs its own prompt observer.
    const adapter: Invoker = workflow || c.response || plan ? input => {
      if (plan && !input.userPrompt.includes(prompt.user)) throw new Error("Incomplete planning prompt");
      seen = false;
      return (o.invoker ?? realInvoker)({ ...input, observePrompt(system, user) {
        seen = workflow ? user.includes(workflow.prompt) : user.includes(prompt.user);
        input.observePrompt?.(system, user);
      } });
    } : o.invoker ?? realInvoker;
    const invoker: Invoker = c.state?.recovery && structured
      ? (input) => observe(c.runDir, "review", { round: changesRequested + 1, head, attempt: reviewId + "/" + ++attempt },
          { reviewId, digest, base: from, fallbackOrRetry: attempt > 1 }, adapter)(input)
      : adapter;
    const excluded = new Set<string>();
    const r = await callAgent({
      home: o.home,
      agent: o.reviewer,
      allowRuntime: runtime => {
        if (!solo || !c.implRuntimes.includes(runtime) || (!c.policy.crossRuntimeRequired && runtime === reviewerRuntime)) return true;
        excluded.add(runtime);
        return false;
      },
      agentProject: o.project,
      timeoutSec: config.runWakeTimeoutSec,
      task: `${prompt.system}\n\n${where}\n\n${prompt.user}`,
      dir: checkout,
      isolatedReview: isolated, screenshotDir,
      sandboxSink: isolated ? { event: createRunLog(path.join(c.runDir, "log.jsonl"), resolveProject(o.home, o.project).dispatcher.log_max_bytes) } : undefined,
      readOnly: true,
      record: {
        dir: c.runDir, purpose: "review", phase: "during", id: reviewId, sources, gaps, reviewSkills,
        classifier: () => {
          const project = resolveProject(o.home, o.project);
          return lookupClassifier({ project, agent: resolveCallAgent(o.home, o.reviewer, o.project), extra: personaMemory, skillRoots: skillRoots(project, o.reviewer), reviewer: o.reviewer });
        },
      },
      invoker,
      signal: o.signal,
      say,
    });
    if (r.cancelled || o.signal?.aborted) return no("cancelled", "The review was cancelled; nothing was recorded. Submit again when ready.");

    // Spec 35 G-05: whatever the sandbox did, the checkout and the repo's refs must be as they were. A check that cannot run fails too.
    const problems: string[] = [];
    try {
      const nowHead = git(checkout, ["rev-parse", "HEAD"]).trim();
      if (nowHead !== head) problems.push(`the checkout moved to ${nowHead}`);
      const status = git(checkout, ["status", "--porcelain", "--ignored", "--untracked-files=all"]).trim();
      if (status) problems.push(`the checkout has changes:\n${status}`);
      const changed = changedRefs(refsBefore, refMap(repo));
      if (changed.length) problems.push(`refs ${changed.join(", ")} changed during the review; if you changed them yourself, submit again`);
    } catch (e) {
      problems.push(`the checkout could not be checked (${firstLine(e)})`);
    }
    if (problems.length) return no("voided", `This review does not count, because the checkout or the repository was not left as it was: ${problems.join("; ")}.`);

    if (!r.ok && excluded.size) {
      return no("runtime-policy", `Review call failed (${r.error ?? "unknown error"}). Skipped reviewer fallback on implementation runtime ${[...excluded].join(", ")}. Seek human review.`);
    }
    if (!r.ok) return no("call-failed", `The review call failed: ${r.error ?? "unknown error"}. Nothing was recorded; submit again.`);
    if (session) {
      const { loaded, issue } = skillDelivery(pending, plans);
      if (issue) {
        skillIssue = issue;
        say(issue);
        return no("call-failed", issue);
      }
      if (loaded.length) say("  已載入 Skill " + loaded.join(", "));
    }
    if (plan) {
      checkIntent();
      const fresh = collectFacts(o);
      if (!r.used || (fresh.policy.crossRuntimeRequired && fresh.implRuntimes.includes(r.used.runtime)) ||
          fresh.implAgents.includes(o.reviewer) || fresh.facts.solo?.reviewId !== plan.reviewId ||
          fresh.facts.solo.error || fresh.facts.ledger.corrupt || fresh.facts.run?.branchTip !== head ||
          JSON.stringify(fresh.target) !== JSON.stringify(c.target)) return no("voided", "Plan review superseded");
      if (pending && pending.runtime === r.used.runtime) closeIntentCall(c.runDir, pending);
      return { ok: true, text: r.text };
    }
    const verdict = parseVerdict(r.text);
    if (!verdict) return no("no-verdict", "The reviewer's reply has no valid `REVIEW_VERDICT: pass|changes_requested|fail` line. Nothing was recorded; submit again.");
    const findings = structured ? parseFindings(r.text) : [];
    const checked: ReturnType<typeof checkVerdict> = structured ? checkVerdict(verdict, findings) : { ok: true, verdict };
    if (!checked.ok) {
      return no(
        checked.reason,
        checked.reason === "no-findings"
          ? "The reviewer asked for changes but its reply has no `FINDING: <blocking|nit> <in-scope|out-of-scope> | <text>` line, so nothing says what to fix. Nothing was recorded; submit again."
          : "The reviewer said pass but also listed a blocking, in-scope finding. Nothing was recorded; submit again.",
      );
    }
    if (!r.used) return no("call-failed", "The call did not say which runtime answered. Nothing was recorded.");
    if (c.policy.crossRuntimeRequired && c.implRuntimes.includes(r.used.runtime)) {
      return no("runtime-policy", `The review was answered on ${r.used.runtime} after a fallback, one of the runtimes run ${run.id} ran on (${c.implRuntime}); a cross-runtime review is required, so nothing was recorded. Seek human review.`);
    }

    if (c.target) {
      const error = evidenceError(r.text, verdict, c.target, reviewId, repo, c.state!.verify!.at(-1)!.commands.length);
      if (error) return no("invalid-evidence", error);
      const fresh = collectFacts(o);
      if (c.response && (!seen || fresh.response !== c.response)) return no("invalid-evidence", "Response missing or changed during review");
      const prior = deliveryEntries(fresh.facts.ledger.entries, run.id, solo?.delivery);
      const currentWorkflow = workflowReview(c.runDir, fresh.state, head, repo, o.supplement && !retrySkip ? prior.slice(0, -1) : prior);
      if (workflow && "code" in workflow && (!seen || fresh.facts.ledger.corrupt)) return no("invalid-evidence", "Missing code review prompt or corrupt ledger");
      if (workflow && !seen) return no("invalid-evidence", "Reviewer did not receive the frozen report");
      if (workflow && "code" in workflow && (!currentWorkflow || !("code" in currentWorkflow) ||
          JSON.stringify(currentWorkflow.code) !== JSON.stringify(workflow.code))) return no("voided", "Code review snapshot changed");
      if (currentWorkflow?.prompt !== workflow?.prompt) return no("voided", "Workflow snapshot changed");
      const issue = currentWorkflow?.check(r.text, verdict);
      if (issue) return no("invalid-evidence", issue);
      if (o.supplement && (sourceFor(fresh) !== o.supplement ||
          reviewerSettings(o.home, o.project, o.reviewer).digest !== settings))
        return no("voided", "Supplement source or reviewer configuration changed during review");
      if (JSON.stringify(c.runtimePolicy) !== JSON.stringify(fresh.runtimePolicy) || fresh.implAgents.includes(o.reviewer) || (fresh.policy.crossRuntimeRequired && fresh.implRuntimes.includes(r.used.runtime)) ||
          JSON.stringify(fresh.target) !== JSON.stringify(c.target) || fresh.implRuntime !== c.implRuntime ||
          fresh.facts.solo?.delivery !== solo?.delivery || fresh.base !== base || fresh.facts.run?.branchTip !== head ||
          (!retrySkip && fs.readFileSync(path.join(c.runDir, "review-attempt"), "utf8") !== (o.supplement ?? reviewId))) {
        return no("voided", "Review superseded or verified target changed during review");
      }
    }
    checkIntent();
    // Count again just before writing: another submission may have landed meanwhile.
    const attemptNo = attemptsFor(readLedger(ledgerPath(o.home, o.project)).entries, run.id).total + 1;
    const replyBytes = Buffer.from(r.text, "utf8");
    const storeReply = () => {
      // The full reply is kept next to the run so a later fix round can read it back; the ledger holds only its digest.
      const reviewsDir = path.join(c.runDir, "reviews");
      try {
        fs.mkdirSync(reviewsDir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      if (!isRealDir(reviewsDir)) return no("voided", `${reviewsDir} is not a real directory (a symlink or a file), so the reply was not stored and nothing was recorded. Remove it, then submit again.`);
      atomicWrite(path.join(reviewsDir, `${reviewId}.md`), replyBytes);
    };
    if (structured && !o.supplement) {
      const refusal = storeReply();
      if (refusal) return refusal;
    }
    const entry: LedgerEntry = LedgerEntrySchema.parse({
      v: structured ? 2 : 1,
      ...(solo?.delivery ? { delivery_id: solo.delivery } : {}),
      impl_run_id: run.id,
      review_id: reviewId,
      base,
      head,
      input_digest: digest,
      verify_head: c.verifyHead,
      ...(c.target ? { evidence: { tree: c.target.tree, verify_digest: c.target.verify_digest, verify_index: c.target.verify_index, read_only: true, ...(workflow ? ("code" in workflow ? { code: workflow.code } : { report: workflow.receipt }) : {}) } } : {}),
      ...(c.runtimePolicy ? { runtime_policy: c.runtimePolicy } : {}),
      ...(retrySkip ? { resumes_skip: c.state?.runtime_skip } : o.supplement ? { supplements: o.supplement } : {}),
      impl_runtime: c.implRuntime ?? "",
      ...(solo && c.implRuntimes.includes(r.used.runtime) ? { reviewer_agent: o.reviewer } : {}),
      reviewer_runtime: r.used.runtime,
      reviewer_model: r.used.model ?? null,
      verdict: checked.verdict,
      attempt_no: attemptNo,
      at: new Date().toISOString(),
      ...(structured && checked.ok
        ? { findings: countFindings(findings), verdict_adjusted: checked.adjusted !== undefined, raw_verdict: verdict, reply_sha256: createHash("sha256").update(replyBytes).digest("hex") }
        : {}),
      ...(r.usage ? { usage: { ...r.usage } } : {}),
    });
    appendEntry(ledgerPath(o.home, o.project), entry, solo?.retryLimit, solo && c.state?.verify_done ? c.runDir : undefined,
      o.supplement ? () => {
        if (lease?.lost || sourceFor(collectFacts(o)) !== o.supplement) throw new ReviewLimitError("Supplement no longer eligible");
        if (storeReply()) throw new Error("Invalid review reply directory");
        atomicWrite(path.join(c.runDir, "review-attempt"), reviewId);
      } : undefined);
    if (pending && pending.runtime === r.used.runtime) {
      try { closeIntentCall(c.runDir, pending); }
      catch { say("warn   missing review intent receipt"); }
    }
    if (c.state?.recovery && structured) saveReview(c.runDir, entry, r.text);
    say(`Review ${reviewId}: ${checked.verdict}`);
    return { ok: true, entry, text: r.text };
  } catch (e) {
    if (e instanceof ReviewLimitError) return no("retry-limit", e.message);
    if (e instanceof LedgerCorruptError) return no("ledger-corrupt", e.message);
    // Anything that throws once the checkout is being made (git, the call, the ledger write) is a result, never a rejection.
    if (o.signal?.aborted) return no("cancelled", `The review was cancelled (${firstLine(e)}); nothing was recorded.`);
    if (e instanceof AgentBusyError) return { ok: false, reason: "call-failed", busy: true, detail: BUSY_DETAIL };
    return no("call-failed", `The review could not be completed: ${firstLine(e)}. Nothing was recorded; submit again.`);
  } finally {
    // A checkout the reviewer deleted, or one never made, is not removable: prune below drops its registration.
    lease?.release();
    if (fs.existsSync(checkout)) {
      try {
        git(repo, ["worktree", "remove", "--force", "--force", checkout]);
      } catch (e) {
        say(`warn   could not remove the review checkout: ${firstLine(e)}`);
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
    try {
      git(repo, ["worktree", "prune"]);
    } catch {
      // best effort
    }
  }
}
