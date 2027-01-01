#!/usr/bin/env node
// Reads what a Lyceum run is doing and whether it can be delivered. Read only: it never starts an agent.
//   status.mjs list      [--project p]
//   status.mjs show      [--run id] [--project p]
//   status.mjs gate      --run id [--project p]
//   status.mjs web-check --run id [--project p] [--url http://127.0.0.1:8787/]
// Common: [--home dir] [--cli-json '["/trusted/bin/agent-lyceum"]']. Prints one JSON object; see references/status.md.
import { spawn } from "node:child_process";
import { defaultHome, guardOuter, invocation, resolveCli } from "./cli-bootstrap.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const OPS = ["list", "show", "gate", "web-check"];
const READ_TIMEOUT_MS = 180_000;

export class Refusal extends Error {
  constructor(code, message, next, extra = {}) {
    super(message);
    this.code = code;
    this.next = next;
    this.extra = extra;
  }
}
const usage = (message) => new Refusal("usage", message, ["status.mjs list|show|gate|web-check [--run <id>] [--project <name>] [--home <dir>]"]);

// ---- the CLI ----

/** The only calls this script may make. */
function isRead(args) {
  if (args.includes("--help") || args[0] === "--version") return true;
  if (args[0] === "status") return !args.some((a) => ["--web", "--watch", "--monitor"].includes(a));
  if (args[0] === "review") return args[1] === "gate";
  return args[0] === "doctor" || (args[0] === "project" && args.length === 1);
}

export function call(ctx, args) {
  if (!isRead(args)) throw new Error(`not a read-only call: ${args.join(" ")}`);
  const { file, args: argv, env, cwd } = invocation(ctx.handle, args);
  return new Promise((resolve) => {
    const child = spawn(file, argv, { shell: false, stdio: ["ignore", "pipe", "pipe"], env, cwd, killSignal: "SIGKILL", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    let failed = false;
    child.on("error", () => { failed = true; });
    child.on("close", (code) => resolve({ code: failed ? null : code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

export const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
export const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
export const inProject = (ctx) => (ctx.project ? ["-p", ctx.project] : []);
export const lastLines = (text) => text.trim().split("\n").slice(-6).join("\n").slice(0, 1500);

export async function needFlags(ctx, sub, flags) {
  const r = sub[0] === "status" ? { code: 0, stdout: ctx.handle.help } : await call(ctx, [...sub, "--help"]);
  const available = new Set(r.stdout.split(/[\s,=]+/));
  const missing = [...flags, "--project"].filter(f => !available.has(f));
  if (r.code !== 0 || missing.length) {
    throw new Refusal("unsupported_cli", `\`agent-lyceum ${sub.join(" ")}\` of this version has no ${missing.join(", ") || "usable help"}.`, ["Use a trusted CLI supporting these options."]);
  }
}

const checkSetup = (ctx) => `Ask the Lyceum Skill "Check the setup for ${ctx.project ? `project ${ctx.project}` : "this project"} in the same Lyceum home."`;

/** What the CLI's error text means. The text is the only thing it gives on a failure. */
async function cliError(ctx, r) {
  const text = lastLines(r.stderr) || `exit ${r.code}`;
  if (/No project given|is not registered in/.test(text)) {
    const list = await call(ctx, ["project"]);
    const candidates = list.stdout.split("\n").flatMap((l) => (/^(\S+) {2}-> {2}(.+)$/.exec(l) ?? []).slice(1, 3).length ? [{ project: l.split("  ->  ")[0], dir: l.split("  ->  ")[1] }] : []);
    return new Refusal("not_registered", "No registered project matched.", ["Run it inside a registered repository, or pass --project with one of the candidates.", "A project registered under another home needs --home."], { candidates });
  }
  if (/matches several runs/.test(text)) return new Refusal("ambiguous_run", "Several runs match.", ["Pass the full run id with --run.", "status.mjs list"]);
  if (/Run ".*" not found/s.test(text)) return new Refusal("run_not_found", "The requested run was not found.", ["Check the id: status.mjs list", "A run of another project or home needs --project or --home."]);
  return new Refusal("cli_failed", "The status query failed.", [checkSetup(ctx)]);
}

const unreadable = (what) => new Refusal("source_unreadable", `${what} could not be read, so nothing is known about the run.`, ["Try again.", "Check the version of the CLI: 0.84.0 or newer is expected."]);

async function readReport(ctx, args, what) {
  const r = await call(ctx, ["status", ...args, "--json", ...inProject(ctx)]);
  if (r.code !== 0) throw await cliError(ctx, r);
  const report = parse(r.stdout);
  if (!isObject(report)) throw unreadable(what);
  if (ctx.project && report.project?.name !== ctx.project) throw unreadable("The selected project");
  if (typeof report.project?.name === "string") ctx.project = report.project.name;
  return report;
}

async function readRuns(ctx) {
  const report = await readReport(ctx, ["--task-list"], "The list of runs");
  if (!Array.isArray(report.runs)) throw unreadable("The list of runs");
  return report.runs.filter((r) => isObject(r) && typeof r.run_id === "string");
}

const brief = (r) => ({ run_id: r.run_id, name: r.name ?? null, state: r.state, summary: r.task_summary ?? null });

/** The named run; otherwise the only one that has not ended, or the only one there is. Several are never guessed between. */
async function readRun(ctx, wanted) {
  let id = wanted;
  if (!id) {
    const runs = await readRuns(ctx);
    const open = runs.filter((r) => r.state !== "ended");
    const pick = open.length ? open : runs;
    if (!pick.length) throw new Refusal("run_not_found", "This project has no runs.", ["Start a task first; see references/run.md."]);
    if (pick.length > 1) throw new Refusal("ambiguous_run", `${pick.length} runs could be meant.`, ["Ask which one, then pass its id with --run."], { candidates: pick.slice(0, 20).map(brief) });
    id = pick[0].run_id;
  }
  const { run } = await readReport(ctx, ["--task-id", id], "The run's report");
  if (!isObject(run) || typeof run.run_id !== "string" || typeof run.state !== "string") throw unreadable("The run's report");
  if (run.run_id !== id && run.name !== id && !run.run_id.startsWith(id) && !String(run.name ?? "").startsWith(id)) throw unreadable(`The report of run ${id} (the CLI answered for ${run.run_id})`);
  ctx.run_id = run.run_id;
  ctx.name = run.name ?? null;
  return run;
}

/** The gate's own answer, or undefined when it cannot be read or is not about this run. */
async function readGate(ctx, runId) {
  await needFlags(ctx, ["review", "gate"], ["--json"]);
  const r = await call(ctx, ["review", "gate", runId, "--json", ...inProject(ctx)]);
  const g = parse(r.stdout);
  if (!isObject(g) || typeof g.ok !== "boolean") return undefined;
  if (!g.ok) return typeof g.reason === "string" ? g : undefined;
  const e = g.entry;
  return r.code === 0 && isObject(e) && e.impl_run_id === runId && e.verdict === "pass" && COMMIT.test(e.head) ? g : undefined;
}

/** Doctor reports the default Solo pipeline but can omit explicit --agent runs. */
async function readPipeline(ctx, runId) {
  await needFlags(ctx, ["doctor"], ["--json"]);
  const report = parse((await call(ctx, ["doctor", "--json", ...inProject(ctx)])).stdout);
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const says = (subject, start) => checks.some((c) => c?.subject === subject && String(c.message).startsWith(start));
  const resolved = parse((await call(ctx, ["doctor", "--resolved", "--json", ...inProject(ctx)])).stdout);
  const enabled = resolved?.values?.["solo.pipeline.enabled"];
  return { active: says("lock", `A run is active: ${runId} (`), configured: says("team", "The solo pipeline reviews each delivery with ") || (typeof enabled === "boolean" ? enabled : undefined) };
}

// ---- delivery ----

/** Gate reason -> [reason, verification, review]. A reason that is not listed proves nothing. */
const GATE = {
  "not-committed": ["not_committed", "unknown", "missing"],
  "head-moved": ["head_moved", "unknown", "stale"],
  "no-entry": ["review_missing", "unknown", "missing"],
  "wrong-version": ["review_stale", "unknown", "stale"],
  "stale-input": ["review_stale", "unknown", "stale"],
  "invalid-evidence": ["review_invalid", "unknown", "stale"],
  "verify-missing": ["verification_missing", "missing", "passed"],
  "verify-stale": ["verification_stale", "stale", "passed"],
  "runtime-missing": ["review_not_independent", "unknown", "missing"],
  "runtime-policy": ["review_not_independent", "unknown", "missing"],
  "retry-limit": ["review_exhausted", "unknown", "exhausted"],
  "verdict-changes_requested": ["changes_requested", "unknown", "changes_requested"],
  "verdict-fail": ["review_failed", "unknown", "failed"],
};

/**
 * The delivery state for a CLI that does not report one. Conservative: only an ended run, with a gate that passes on a verified head
 * and nothing left for a person, is `deliverable`; whatever is missing or not understood blocks.
 */
export function deriveDelivery(run, gate, pipeline) {
  const mapped = gate && !gate.ok ? (GATE[gate.reason] ?? ["gate_rejected", "unknown", "unknown"]) : undefined;
  const entry = gate?.ok ? gate.entry : undefined;
  const evidence = {
    verification: entry ? (entry.verify_head === entry.head ? "passed" : entry.verify_head === null ? "not_configured" : "unknown") : (mapped?.[1] ?? "unknown"),
    review: entry ? "passed" : (mapped?.[2] ?? "unknown"),
    gate: gate ? (gate.ok ? "passed" : "rejected") : "unknown",
    head: entry?.head ?? null,
  };
  const is = (state, reason, detail) => ({ state, reason, detail: detail || reason.replaceAll("_", " "), evidence });

  if (run.state === "running") return is("running", "running", "Agents are working on it.");
  if (run.quota_due_at) return is("waiting", "quota_wait", `Waiting for the runtime's quota, due ${run.quota_due_at}.`);
  if (run.state === "waiting") return is("waiting", "waiting_answer", "The run has questions for you.");
  if (run.state === "interrupted") return is("stopped", "interrupted", "Its dispatcher stopped before the work was finished.");
  if (run.state !== "ended") return is("blocked", "unknown_state", `The CLI reports a state this skill does not know: ${run.state}.`);

  if (run.outcome === "failed") return is("stopped", run.failure ? "agent_failed" : "failed", run.failure ? `${run.failure.agent} failed ${run.failure.attempts} time(s): ${run.failure.error ?? "unknown error"}` : run.outcome_note);
  if (run.outcome === "cancelled") return is("stopped", "cancelled", run.outcome_note);
  if (run.end_reason && run.end_reason !== "done") return is(run.outcome === "blocked" ? "blocked" : "stopped", run.end_reason, run.outcome_note);
  if (run.outcome_verified !== true) return is("blocked", "outcome_unverified", "The run ended before outcomes were recorded, so its result was never checked.");
  if (run.outcome === "blocked") return is("blocked", "outcome_blocked", run.outcome_note);
  if (run.blocked_integrations?.length) return is("blocked", "integration_blocked", run.blocked_integrations.map((b) => `${b.agent}: ${b.reason}`).join("; "));
  if (run.review_recovery === "reconcile" && run.review === "skipped") return is("blocked", "review_reconcile", "A review finished after runtime recovery. Revalidate the existing verdict against the delivery without another submission.");
  if (run.review_retryable === true && run.review === "skipped" && run.review_failure === "busy") return is("blocked", "review_busy", "The reviewer was busy before this round started.");
  if (run.review_retryable === true && run.review === "skipped" && run.review_failure === "auth") return is("blocked", "review_auth", "Restore reviewer authentication before retrying the first review.");
  if (run.review_retryable === true && run.review === "skipped") return is("blocked", "review_quota", "Quota prevented the first verdict. Review is still required.");
  if (run.needs_human_review) return is("blocked", "needs_human_review", "A person has to review this delivery before it is merged.");
  if (run.review !== undefined && run.review !== "pass") {
    const reason = { exhausted: "review_exhausted", fail: "review_failed", skipped: "review_skipped" }[run.review] ?? "review_unknown";
    return is("blocked", reason, `The pipeline's independent review ended as ${run.review}.`);
  }
  if (pipeline?.active) return is("in_review", "pipeline_review_running", "The project's pipeline is reviewing the delivery now.");
  if (pipeline && pipeline.configured === undefined) return is("blocked", "pipeline_unknown", "Confirm solo.pipeline in project.yaml before requesting a review.");
  if (pipeline?.configured) return is("blocked", "pipeline_review_unfinished", "The project's pipeline reviews this delivery, but no review result is recorded and no process is working on it.");

  if (gate === null) return is("blocked", "gate_not_checked", "The review gate was not asked; show the run for its delivery state.");
  if (!gate) return is("blocked", "gate_unknown", "The review gate gave no answer that can be used.");
  if (gate.reason === "wrong-version" && !(run.solo_agent && run.review_status === "pending")) {
    return is("blocked", "preflight_unknown", "A different revision was reviewed. The remaining review budget cannot be confirmed.");
  }
  if (mapped) return is("blocked", mapped[0], gate.detail);
  if (run.outcome !== "completed" && !(run.outcome === "partial" && run.review_status === "passed")) return is("blocked", `outcome_${run.outcome}`, run.outcome_note);
  if (evidence.verification === "not_configured") return is("blocked", "verification_not_configured", "The review passed, but the project has no verify commands, so no check ran on this commit.");
  if (evidence.verification !== "passed") return is("blocked", "verification_unknown", "The review passed, but nothing shows that the verification ran on this commit.");
  return is("deliverable", "gate_passed", "The verification and an independent review passed on the current commit.");
}

// ---- next steps ----

/** True when running the command can call a model. */
export function startsAgents(command) {
  if (command.includes("--cancel-quota")) return false;
  // Paths and project names can contain words like "status" or "resume".
  const args = command.filter((_, i) => !["--home", "--project", "-p", "--run"].includes(command[i - 1]));
  const index = args.findIndex((a) => ["status", "doctor", "project", "run", "resume", "call", "tidy", "demo", "review", "proposals"].includes(a) || a.endsWith("review.mjs"));
  if (index < 0) return false;
  const op = args[index];
  return ["run", "resume", "call", "tidy", "demo"].includes(op) ||
    ((op === "review" || op.endsWith("review.mjs")) && args[index + 1] === "submit") ||
    (op === "proposals" && args[index + 1] === "review");
}
const step = (text, command) => {
  const starts = command ? startsAgents(command) : false;
  return { text, ...(command ? { command } : {}), starts_agents: starts, needs_consent: starts || Boolean(command?.includes("--cancel-quota")) };
};

function nextSteps(ctx, run, delivery) {
  const cli = (...args) => [...ctx.cli.command, "--home", ctx.home, ...args, ...inProject(ctx)];
  const id = run.run_id;
  const resume = (text, ...more) => step(text, cli("resume", id, ...more));
  const followup = step("Send what has to change as a follow-up to this same run (references/resume.md).", cli("resume", id, "--task-file", "<follow-up.md>"));
  const review = step("Look for an independent reviewer; submitting the review needs the user's consent (references/review.md).", ["node", "scripts/review.mjs", "candidates", "--run", id, "--home", ctx.home, ...(ctx.project ? ["--project", ctx.project] : [])]);
  const person = step("A person reviews the delivery and decides. Do not submit another review of the same commit.");
  switch (delivery.reason) {
    case "running":
    case "pipeline_review_running":
      return [step("Ask again later; there is nothing to do now.", cli("status", "--task-id", id, "--json"))];
    case "waiting_answer":
      return [step(`Ask the user the open questions and write the answers into ${run.ask?.path ?? "the run's ask-reply.md"}.`), resume("Continue with those answers.", "--answer", "--no-edit")];
    case "quota_wait":
      return [resume("Wait for the reset and continue by itself. Needed only when the process that was waiting is gone.", "--wait-quota"), resume("Give up on the wait. The run ends as cancelled and can be resumed later.", "--cancel-quota")];
    case "interrupted":
    case "cancelled":
      return [resume("Continue the same run where it stopped.")];
    case "agent_failed":
    case "failed":
    case "lead_failed":
      return [step(`${checkSetup(ctx)} Fix the cause first (login, model, quota or timeout).`), resume("Then continue the same run.")];
    case "max_rounds":
      return [resume("Continue with a higher round limit for this run.", "--max-rounds", "<n>")];
    case "wake_limit":
      return [resume("A person decides whether the agent may be called more often.", "--allow-wakes", "<agent>=<n>", "--reason", "<why>")];
    case "idle":
      return [resume("Continue the same run.")];
    case "pipeline_review_unfinished":
      return [resume("Let the pipeline finish its own review. Do not submit a second one.")];
    case "review_missing":
    case "review_not_independent":
      return [review];
    case "review_stale":
    case "review_invalid":
      return [review, followup];
    case "head_moved":
      return [step("The branch no longer points at the commit the run recorded. Put it back, or let a follow-up run record the new commit."), followup];
    case "changes_requested":
    case "verification_missing":
    case "verification_stale":
    case "outcome_partial":
    case "outcome_blocked":
      return [followup];
    case "review_busy":
      return [step("After release and consent use launch.mjs resume --confirm-recover on this Run without a task file. Recheck the gate.")];
    case "review_reconcile":
    case "review_auth":
    case "review_quota":
      return [step("With consent after resolving any runtime issue, use launch.mjs resume --confirm-recover on this Run without a task file. Recheck the gate.")];
    case "needs_human_review":
    case "preflight_unknown":
    case "review_exhausted":
    case "review_failed":
    case "review_skipped":
    case "outcome_unverified":
      return [person];
    case "verification_not_configured":
      return [step("A person checks the change, or sets verify.commands in project.yaml and sends a follow-up.")];
    case "integration_blocked":
      return [step("Read the integration report, solve the conflict, then continue."), resume("Continue the same run.")];
    case "gate_unknown":
    case "gate_not_checked":
      return [step("Ask the gate again.", cli("review", "gate", id, "--json"))];
    case "gate_passed":
      return [step("Report it. Merging, pushing and opening a pull request each need the user's own request.")];
    default:
      return [step("Read the detail and decide with the user."), step(checkSetup(ctx))];
  }
}

function blockersOf(run, delivery) {
  const out = [];
  if (run.quota_due_at) {
    const due = Date.parse(run.quota_due_at);
    out.push({ reason: "quota_wait", detail: delivery.detail, due_at: run.quota_due_at, overdue: Number.isFinite(due) && due < Date.now(), source: "run.quota_due_at" });
  }
  if (run.ask) out.push({ reason: "waiting_answer", detail: `${run.ask.unanswered} of ${run.ask.total} question(s) are unanswered.`, path: run.ask.path, unanswered: run.ask.unanswered, source: "run.ask" });
  if (run.failure) out.push({ reason: "agent_failed", detail: `${run.failure.agent} failed ${run.failure.attempts} time(s): ${run.failure.error ?? "unknown error"}`, source: "run.failure" });
  for (const b of run.blocked_integrations ?? []) out.push({ reason: "integration_blocked", detail: `${b.agent}: ${b.reason}`, path: b.report, source: "run.blocked_integrations" });
  if (["blocked", "stopped", "waiting"].includes(delivery.state) && !["completed_no_changes", "readonly_completed"].includes(delivery.reason) && !out.some((b) => b.reason === delivery.reason)) {
    out.push({ reason: delivery.reason, detail: delivery.detail ?? "", source: "delivery" });
  }
  return out;
}

// ---- the answer ----

/** Text an agent wrote: a link in it is a claim, not a result. */
const claim = (text) => String(text).replace(/\bhttps?:\/\/\S+/gi, "[link not verified]").slice(0, 600);
const modeOf = (run) => (run.solo_agent ? "solo" : "team");

export function unresolvedPolicy(run) {
  const p = run.review_policy;
  return run.solo_agent && !run.delivery?.report && (!["required", "inherit"].includes(p?.intent) ||
    !/^[a-f0-9]{64}$/.test(p.source ?? "") || typeof p.required !== "boolean" || (p.intent === "required" && !p.required));
}

function view(ctx, run, gate, pipeline) {
  const own = isObject(run.delivery) && typeof run.delivery.state === "string" ? run.delivery : undefined;
  let delivery = own ?? deriveDelivery(run, gate, pipeline);
  if (delivery.state === "deliverable" && unresolvedPolicy(run)) {
    delivery = { state: "blocked", reason: "policy_unknown", detail: "Confirm Solo review policy against the original request.",
      evidence: { ...delivery.evidence, gate: "unknown" } };
    gate = undefined;
  }
  const active = Object.entries(run.active ?? {}).map(([agent, a]) => ({ agent, since: a.since, subjects: (a.handling ?? []).map((h) => h.subject) }));
  const live = run.state === "running";
  const steps = Array.isArray(run.steps) && run.steps.length ? { done: run.steps.filter((s) => s.done).length, total: run.steps.length, items: run.steps, source: "run.steps" } : undefined;
  const usage = Object.fromEntries(["output_tokens", "cache_read_tokens", "cache_write_tokens"].filter((k) => run[k] > 0).map((k) => [k, run[k]]));
  const reviewUsage = gate?.entry?.usage;

  const results = [];
  if (own?.report) results.push({ ...own.report, kind: "readonly_review", source: "run.delivery.report" });
  if (run.result_path) results.push({ kind: "report", path: run.result_path, source: "run.result_path" });
  const entry = gate?.ok ? gate.entry : undefined;
  const head = entry?.head ?? own?.evidence?.head;
  if (head) results.push({ kind: "commit", head, source: entry ? "review gate: entry.head" : "run.delivery.evidence.head" });
  if (entry) results.push({ kind: "review", verdict: entry.verdict, reviewer_runtime: entry.reviewer_runtime, review_id: entry.review_id, head: entry.head, source: "review gate: entry" });
  const branch = run.result_branch?.branch;
  if (typeof branch === "string") results.push({ kind: "branch", branch, source: "run.result_branch.branch" });
  const pr = run.pr_verified === true && typeof run.pr_url === "string" && /^https:\/\/\S+$/.test(run.pr_url) ? run.pr_url : undefined;
  if (pr) results.push({ kind: "pull_request", url: pr, source: "run.pr_url" });

  return {
    task: { summary: run.task_summary ?? null, mode: modeOf(run), agent: run.solo_agent ?? null, started_at: run.started_at ?? null, ended_at: run.ended_at ?? null },
    state: run.state,
    delivery,
    ...(run.review_policy ? { review_policy: run.review_policy } : {}),
    delivery_source: own ? "cli" : "derived",
    current: { step: run.current_step ?? null, active: live ? active : [], ...(!live && active.length ? { was_active: active } : {}), queued_mail: run.queue?.length ?? 0 },
    blockers: blockersOf(run, delivery),
    next: delivery.reason === "policy_unknown" ? [step("Check the original task and resolve its review policy before delivery.")] : run.review_policy?.runtime_skip || (run.review_policy?.supplement && delivery.state === "blocked") ? nextSteps(ctx, run, { reason: "review_not_independent" }) : own?.next?.length ? own.next.map((n) => step(n.text, n.command)) : nextSteps(ctx, run, delivery),
    evidence: {
      ...delivery.evidence,
      ...(gate ? { gate_answer: gate.ok ? { passed: true } : { passed: false, reason: gate.reason, detail: gate.detail } } : {}),
      outcome: run.outcome ?? null,
      ...(typeof run.rounds === "number" ? { rounds: run.rounds } : {}),
      ...(steps ? { steps } : {}),
      ...(Object.keys(usage).length ? { usage: { ...usage, source: "run" } } : {}),
      ...(isObject(reviewUsage) ? { review_usage: { ...reviewUsage, source: "review gate: entry.usage" } } : {}),
      // Written by the agent: shown as its claim, never used to decide the delivery state.
      ...(run.verification ? { agent_says: { verification: claim(run.verification) } } : {}),
      ...(run.notes?.length ? { notes: run.notes.slice(-5).map(claim) } : {}),
    },
    results,
    /** The report does not hold these. That is not the same as "there is none". */
    not_reported: [...(branch ? [] : ["branch"]), ...(pr ? [] : ["pull_request"])],
  };
}

async function show(ctx, wanted) {
  await needFlags(ctx, ["status"], ["--json", "--task-id", "--task-list"]);
  const run = await readRun(ctx, wanted);
  if (run.state !== "ended") return view(ctx, run);
  if (isObject(run.delivery)) {
    const data = view(ctx, run);
    if (run.solo_agent && run.outcome === "completed" && run.review === undefined && run.delivery.reason === "review_pending") {
      const pipeline = await readPipeline(ctx, run.run_id);
      if (pipeline.active || pipeline.configured) data.next = nextSteps(ctx, run, { reason: pipeline.active ? "pipeline_review_running" : "pipeline_review_unfinished" });
    }
    return data;
  }
  const gate = await readGate(ctx, run.run_id);
  // A pipeline saves the finished run before it reviews it: without a recorded review it may be at work, or may have been cut off.
  const pipeline = run.solo_agent && run.outcome === "completed" && run.review === undefined && !gate?.ok ? await readPipeline(ctx, run.run_id) : undefined;
  return view(ctx, run, gate, pipeline);
}

async function list(ctx) {
  await needFlags(ctx, ["status"], ["--json", "--task-list"]);
  const runs = await readRuns(ctx);
  return {
    runs: runs.map((run) => {
      const own = isObject(run.delivery) ? run.delivery : undefined;
      const { state, reason } = own ?? deriveDelivery(run, null);
      return { ...brief(run), mode: modeOf(run), agent: run.solo_agent ?? null, outcome: run.outcome ?? null, delivery: own ?? { state, reason }, delivery_source: own ? "cli" : "derived", started_at: run.started_at ?? null, ended_at: run.ended_at ?? null };
    }),
  };
}

async function gateOp(ctx, wanted) {
  await needFlags(ctx, ["status"], ["--json", "--task-id"]);
  const run = await readRun(ctx, wanted);
  const g = await readGate(ctx, run.run_id);
  if (!g) throw unreadable("The review gate's answer");
  if (!g.ok) {
    if (g.reason === "not-required" && g.required === false && run.delivery?.report?.complete &&
        g.report?.complete && g.report.head === run.delivery.report.head && g.report.base === run.delivery.report.base)
      return { required: false, passed: false, reason: g.reason, report: run.delivery.report };
    const optional = g.reason === "no-entry" && run.delivery?.evidence?.gate === "not_required";
    return { passed: false, reason: g.reason, detail: g.detail, ...(optional ? { required: false } : {}) };
  }
  if (unresolvedPolicy(run)) return { passed: false, reason: "runtime-policy", detail: "Solo review policy is missing or unresolved." };
  const { review_id, verdict, reviewer_runtime, head, verify_head, at } = g.entry;
  return { passed: true, head, review: { review_id, verdict, reviewer_runtime, at, resumes_skip: g.entry.resumes_skip, supplements: g.entry.supplements }, verified_head: verify_head };
}

// ---- the web page ----

export function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 5000 }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 64 * 1024 * 1024) req.destroy(new Error("the answer is too large"));
        else chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function loopbackUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw usage("Invalid --url.");
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username) throw usage("--url must be a local http address such as http://127.0.0.1:8787/");
  return new URL("/", url);
}

const realPath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

async function webCheck(ctx, wanted, base, get) {
  await needFlags(ctx, ["status"], ["--json", "--task-id", "--task-list", "--web", "--port", "--no-open"]);
  const run = await readRun(ctx, wanted);
  const mode = modeOf(run);
  const open = (...more) => [...ctx.cli.command, "--home", ctx.home, "status", "--web", "--no-open", ...more];
  const read = async (p) => {
    const r = await get(new URL(p, base));
    return r.status === 200 ? parse(r.body) : undefined;
  };
  const out = { healthy: false, same_home: null, run_visible: false, mode, url: null, comparison: null, checks: [] };
  const note = (cause, detail, command) => out.checks.push({ cause, detail, ...(command ? { command } : {}) });

  let health;
  try {
    health = await read("/health");
  } catch {
    note("not_running", `No web page answers on port ${base.port || 80}. This command opens one and keeps running until it is stopped; it starts no agent.`, open());
    return out;
  }
  if (health?.app !== "agent-lyceum-web") {
    note("foreign_service", `Port ${base.port || 80} answers, but not as the Lyceum web page. Use another port.`, open("--port", "0"));
    return out;
  }
  out.healthy = true;
  out.same_home = typeof health.home === "string" && health.home !== "" && realPath(health.home) === realPath(ctx.home);
  if (!out.same_home) {
    note("different_home", `The page shows the home ${health.home || "(unknown)"}, this run is in ${ctx.home}. Open a page for this home on another port.`, open("--port", "0"));
    return out;
  }
  let snapshot;
  try {
    snapshot = await read("/snapshot");
  } catch {
    // handled as an unreadable answer below
  }
  if (!Array.isArray(snapshot?.projects)) {
    note("snapshot_unreadable", "The page is healthy but did not list its projects. Reload it, or restart it if it runs an older version.", open("--port", "0"));
    return out;
  }
  const frame = snapshot.projects.find((p) => p?.name === ctx.project)?.frame;
  if (!frame) {
    note("project_not_listed", `The page does not list the project ${ctx.project}. Check that it is registered in this home.`, [...ctx.cli.command, "--home", ctx.home, "project"]);
    return out;
  }
  if (frame.error) {
    note("project_unreadable", `The page cannot read the project. ${checkSetup(ctx)}`);
    return out;
  }
  const shown = frame.runs?.[run.run_id]?.run ?? (frame.report?.run?.run_id === run.run_id ? frame.report.run : undefined);
  if (!shown) {
    note("run_not_listed", "The page has the project but not this run. Wait a few seconds and check again; if it stays, restart the page.", open("--port", "0"));
    return out;
  }
  out.run_visible = true;
  out.url = `${base.href}#!${mode}/${encodeURIComponent(ctx.project)}/${encodeURIComponent(run.run_id)}`;
  const facts = (r) => ({ run_id: r.run_id, state: r.state, outcome: r.outcome ?? null, review: r.review ?? null, needs_human_review: r.needs_human_review === true, delivery: r.delivery?.state ?? null });
  const [cli, web] = [facts(run), facts(shown)];
  out.comparison = { same: JSON.stringify(cli) === JSON.stringify(web), cli, web };
  if (!out.comparison.same) note("web_behind", `The page shows another state than the CLI. The CLI's answer counts. Check again in a few seconds; if it stays, the page runs ${health.version ?? "an unknown version"} and the CLI ${ctx.cli.version ?? "an unknown version"}: restart the page.`);
  note("mode_filter", `This is a ${mode === "solo" ? "Solo" : "Team"} run: the ${mode === "solo" ? "Team" : "Solo"} view does not list it. The address above opens the right view.`);
  if (run.state === "ended") note("ended_run", "The overview lists running tasks first. An ended run is under History.");
  note("browser_filter", "In the browser, clear the search, project and status filters, and show hidden projects.");
  return out;
}

// ---- entry ----

function options(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: Object.fromEntries(["run", "project", "home", "cli-json", "url"].map((k) => [k, { type: "string" }])) });
  } catch {
    throw usage("Check the option names and values.");
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1 || !OPS.includes(positionals[0])) throw usage(`Give one of: ${OPS.join(", ")}.`);
  for (const k of ["run", "project"]) if (values[k] !== undefined && !NAME.test(values[k])) throw usage(`--${k} is not a valid name.`);
  if (["gate", "web-check"].includes(positionals[0]) && !values.run) throw usage(`${positionals[0]} needs --run.`);
  return { op: positionals[0], values, url: loopbackUrl(values.url ?? "http://127.0.0.1:8787/") };
}

export async function withCli(prefix, ops, argv, options, operation) {
  const ctx = { home: null, project: null, run_id: null, name: null, cli: null };
  let op = ops.includes(argv[0]) ? argv[0] : null;
  const envelope = rest => ({ schema: "lyceum-skill/1", ok: !rest.error, op: prefix + "." + (op ?? "unknown"), home: ctx.home, project: ctx.project, run_id: ctx.run_id, name: ctx.name, cli: ctx.cli, ...rest });
  try {
    guardOuter();
    const o = options(argv);
    op = o.op;
    const rawHome = (o.values.home || defaultHome()).replace(/^~(?=$|\/)/, os.homedir());
    guardOuter(rawHome);
    if (rawHome.split("/").includes("..")) {
      try { ctx.home = fs.realpathSync.native(rawHome); }
      catch { throw usage("Supply an absolute home without parent traversal."); }
    } else ctx.home = path.resolve(rawHome);
    ctx.project = o.values.project ?? null;
    const raw = o.values["cli-json"] ?? process.env.LYCEUM_CLI_JSON;
    const command = raw === undefined ? undefined : parse(raw);
    if (raw !== undefined && !Array.isArray(command)) throw usage("Supply trusted absolute CLI argv.");
    const h = await resolveCli({ cwd: process.cwd(), home: ctx.home, command, help: ["status"] });
    try {
      ctx.handle = h;
      ctx.cli = h.cli;
      const data = await operation(ctx, o);
      return { code: 0, out: envelope({ data }) };
    } finally {
      h.close();
    }
  } catch (e) {
    const error = e instanceof Refusal ? e : bootstrapError(e.code);
    return { code: error.code === "usage" ? 2 : 1, out: envelope({ error: { code: error.code, message: error.message, next: error.next, candidates: [], ...error.extra } }) };
  }
}

function bootstrapError(code) {
  if (code === "inside_worker") return new Refusal(code, "Workers cannot use the outer Skill.", ["Use the outer Host outside worker directories."]);
  if (code === "usage") return usage("Use the default source or a trusted absolute CLI executable.");
  return new Refusal(code === "cli_missing" ? code : "cli_failed", "Could not verify or run the CLI.", ["Check Node and the trusted CLI installation. Check the gate before retrying any review."]);
}

export function main(argv, deps = {}) {
  return withCli("status", OPS, argv, options, (ctx, o) => {
    const run = o.values.run;
    if (o.op === "list") return list(ctx);
    if (o.op === "show") return show(ctx, run);
    if (o.op === "gate") return gateOp(ctx, run);
    return webCheck(ctx, run, o.url, deps.httpGet ?? httpGet);
  });
}

if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  const { code, out } = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = code;
}
