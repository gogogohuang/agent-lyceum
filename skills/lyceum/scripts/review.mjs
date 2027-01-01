#!/usr/bin/env node
// Finds an independent reviewer for a finished run and, only when authorised, submits one review of it.
//   review.mjs candidates --run id [--project p]
//   review.mjs submit     --run id --reviewer agent --authorized [--project p]
// Common: [--home dir] [--cli-json '["/trusted/bin/agent-lyceum"]']. Prints one JSON object; see references/review.md.
// `submit` with `--authorized` is the only path here that calls a model.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { invocation } from "./cli-bootstrap.mjs";
import { call, inProject, isObject, lastLines, needFlags, parse, Refusal, unresolvedPolicy, withCli } from "./status.mjs";
import { parseArgs } from "node:util";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const OPS = ["candidates", "submit", "resolve-policy"];
const PERSON = "A person reviews the delivery and decides.";
const FOLLOW_UP = "Send what has to change as a follow-up to the same run (references/resume.md); a new commit can be reviewed again.";

const usage = (message) => new Refusal("usage", message, ["review.mjs candidates --run <id>", "review.mjs submit --run <id> --reviewer <agent> --authorized"]);
const unavailable = (reason, message, next, extra) => new Refusal("review_unavailable", message, next, { reason, ...extra });

// ---- the CLI ----

function submitOnce(ctx, args) {
  const {file, args: argv, env, cwd} = invocation(ctx.handle, args);
  ctx.handle.retain();
  return new Promise((resolve) => {
    const child = spawn(file, argv, { shell: false, stdio: ["ignore", "pipe", "pipe"], env, cwd });
    const out = [];
    const err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", c => err.push(c));
    const stop = (signal) => child.kill(signal);
    for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
    const end = (r) => {
      for (const s of ["SIGINT", "SIGTERM"]) process.off(s, stop);
      resolve(r);
    };
    let failed = false;
    child.on("error", () => { failed = true; });
    child.on("close", (code) => end({ code: failed ? null : code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

const unreadable = (what) => new Refusal("source_unreadable", `${what} could not be read, so no review is started.`, ["Try again.", "Check the version of the CLI: 0.84.0 or newer is expected."]);

async function readRun(ctx, id) {
  const r = await call(ctx, ["status", "--task-id", id, "--json", ...inProject(ctx)]);
  if (r.code !== 0) {
    const text = lastLines(r.stderr) || `exit ${r.code}`;
    const code = /No project given|is not registered in/.test(text) ? "not_registered" : /matches several runs/.test(text) ? "ambiguous_run" : /Run ".*" not found/s.test(text) ? "run_not_found" : "cli_failed";
    throw new Refusal(code, "Unable to read the requested run.", ["Find the project, home and run id first: status.mjs list"]);
  }
  const report = parse(r.stdout);
  const run = report?.run;
  if (!isObject(run) || typeof run.run_id !== "string" || typeof run.state !== "string") throw unreadable("The run's report");
  if (run.run_id !== id || !NAME.test(run.run_id) || typeof report.project?.name !== "string" || !NAME.test(report.project.name) || (ctx.project && ctx.project !== report.project.name)) throw unreadable("The selected run or project");
  ctx.project = report.project.name;
  ctx.run_id = run.run_id;
  ctx.name = run.name ?? null;
  return { run, lead: report.project?.lead };
}

async function readGate(ctx, runId) {
  const result = await call(ctx, ["review", "gate", runId, "--json", ...inProject(ctx)]);
  const g = parse(result.stdout);
  if (g?.ok && (result.code !== 0 || g.entry?.verdict !== "pass" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(g.entry?.head))) return undefined;
  if (!isObject(g) || typeof g.ok !== "boolean" || (g.ok ? g.entry?.impl_run_id !== runId : typeof g.reason !== "string")) return undefined;
  return g;
}
const gateView = (g) => (g.ok ? { passed: true, head: g.entry.head, review_id: g.entry.review_id } : { passed: false, reason: g.reason, detail: g.detail });

// ---- who can review ----

const roleOf = (agent) => agent.split("--")[0];

// Read only the Core sidecar for this run. Never consult a path supplied by a metric.
function wakeMetrics(ctx) {
  const home = fs.realpathSync.native(ctx.home);
  const dir = path.join(home, "projects", ctx.project, "runs", ctx.run_id);
  if (fs.realpathSync.native(dir) !== dir) throw unreadable("Run directory");
  let fd;
  try {
    fd = fs.openSync(path.join(dir, "wake-metrics.jsonl"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw unreadable("Wake metrics");
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes) !== stat.size) throw unreadable("Wake metrics");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size));
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw unreadable("Wake metrics");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writingRuntimes(writers, runId, text) {
  const byId = new Map(writers.map(w => [runId + ":" + w.round, w]));
  if (writers.some(w => !Number.isSafeInteger(w.round) || w.round < 0) || byId.size !== writers.length) return [];
  const seen = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (Buffer.byteLength(line) > 65536) return [];
    const row = parse(line);
    if (!row || row.runId !== runId) return [];
    if (row.kind === "wake-skip") continue;
    if (row.kind !== "wake") return [];
    const w = byId.get(row.wakeId);
    if (!w) continue;
    if (typeof row.reason !== "string" || row.cancelled || seen.has(row.wakeId) || row.agentId !== w.agent || row.outcome !== "success" ||
        !Number.isSafeInteger(row.attempt) || row.attempt < 0 ||
        !/^(fallback|retry|redo|dispatcher_failure|follow_up|init|unknown|mail:[A-Za-z0-9_.-]{1,32})$/.test(row.reason) ||
        (row.runtime !== undefined && w.runtime !== undefined && row.runtime !== w.runtime)) return [];
    seen.set(row.wakeId, row.runtime);
  }
  return writers.map(w => seen.get(runId + ":" + w.round) ?? w.runtime);
}

/** Every agent the project lists, sorted into those that may review this run and those that may not. */
async function readReviewers(ctx, run, lead) {
  const [config, checksResult] = await Promise.allSettled([
    call(ctx, ["doctor", "--resolved", "--json", ...inProject(ctx)]),
    call(ctx, ["doctor", "--json", ...inProject(ctx)]),
  ]);
  const resolved = config.status === "fulfilled" && parse(config.value.stdout);
  const doctor = checksResult.status === "fulfilled" && parse(checksResult.value.stdout);
  if (!isObject(resolved?.values)) throw unreadable("The project's agents");
  if (!Array.isArray(doctor?.checks) || !Array.isArray(doctor.runtimes)) throw unreadable("The runtime and pipeline checks");
  const checks = doctor.checks;
  const message = (subject, re) => checks.map((c) => (c?.subject === subject ? re.exec(String(c.message)) : null)).find(Boolean);
  const installed = new Set(doctor.runtimes.filter((r) => r?.binary === "found").map((r) => r.runtime));
  if (resolved.project !== ctx.project || doctor.project !== ctx.project) throw unreadable("The reviewer project");
  const policy = resolved.values[run.solo_agent ? "solo.pipeline.enabled" : "verify.cross_runtime"];
  const crossPolicy = resolved.values["verify.cross_runtime"];
  const requiresCross = run.review_policy?.required === true || (crossPolicy === true && resolved.sources?.["verify.cross_runtime"]?.default !== true);
  if (typeof crossPolicy !== "boolean") throw unreadable("The cross-runtime review policy");

  const wakes = Array.isArray(run.wakes) ? run.wakes : [];
  const workers = new Set([run.solo_agent ?? lead, ...wakes.map((w) => roleOf(w.agent))].filter(Boolean));
  const writers = wakes.filter(w => w.ok === true && !w.read_only);
  const wrote = run.review_policy?.writers ?? writingRuntimes(writers, run.run_id, wakeMetrics(ctx));
  const known = wrote.length > 0 && wrote.every(rt => ["claude-code", "codex", "cursor"].includes(rt));
  const runtimes = known ? [...new Set(wrote)].sort() : [];
  const pipelineReviewer = message("team", /^The solo pipeline reviews each delivery with (\S+) after the run/)?.[1] ?? null;

  const available = [];
  const excluded = [];
  for (const key of Object.keys(resolved.values)) {
    const agent = /^agents\.([^.]+)\.runtime$/.exec(key)?.[1];
    if (!agent) continue;
    const runtime = resolved.values[key] ?? null;
    const cross = runtime !== null && runtimes.length > 0 && !runtimes.includes(runtime);
    const why = workers.has(agent) ? "worked_on_run" : !runtime ? "no_runtime" : !installed.has(runtime) ? "runtime_missing" : policy === undefined || unresolvedPolicy(run) ? "policy_unknown" : (run.solo_agent || requiresCross) && !known ? "runtime_unknown" : requiresCross && !cross ? "same_runtime" : undefined;
    if (why) excluded.push({ agent, runtime, why });
    else available.push({ agent, runtime, cross_runtime: cross });
  }
  const rank = (a) => (a.agent === pipelineReviewer ? 0 : 1) + (a.cross_runtime ? 0 : 4) + (/review/i.test(a.agent) ? 0 : 2);
  available.sort((a, b) => rank(a) - rank(b) || a.agent.localeCompare(b.agent));
  const active = Boolean(message("lock", new RegExp(`^A run is active: ${run.run_id} \\(`)));
  return { available, excluded, runtimes, active, pipelineReviewer, policy };
}

// ---- may this run be reviewed now ----

/** Gate reasons that one review of the current commit can settle. */
const REVIEWABLE = ["no-entry", "wrong-version"];

function runtimeSkip(run) {
  return run.solo_agent && run.review === "skipped" && run.review_policy?.runtime_skip;
}

/** Why the run cannot be reviewed whatever the reviewer, from its report alone. */
function runProblem(run) {
  if (run.state === "running") return new Refusal("run_active", "The run is still working; there is nothing finished to review.", ["Ask again later: status.mjs show --run " + run.run_id]);
  if (run.state === "waiting") return new Refusal("waiting_answer", "The run waits for the user's answers.", ["See references/recovery.md."]);
  if (run.state !== "ended") return unavailable("not_finished", `The run is ${run.state}, so it has no finished delivery.`, ["See references/recovery.md."]);
  if (unresolvedPolicy(run)) return unavailable("policy_unknown", "Review the original request and confirmed decisions first.",
    [run.review_policy?.intent === "unknown" ? "Use review.mjs resolve-policy with the current source digest." : "Check the CLI version and the task snapshots."]);
  if (run.review_recovery === "reconcile" && run.review === "skipped") return unavailable("pipeline_unfinished", "Revalidate the existing review without submitting again.", ["With consent use launch.mjs resume --confirm-recover without a follow-up on this run."]);
  if (run.review_retryable === true && run.review === "skipped" && run.review_failure === "busy") return unavailable("pipeline_unfinished", "The reviewer was busy before this round started.", [`After release and consent use launch.mjs resume --run ${run.run_id} --confirm-recover without a task file. Recheck the gate.`]);
  if (run.review_recovery_blocked && run.review === "skipped") return unavailable("pipeline_reviewed", run.review_recovery_blocked, [PERSON]);
  if (run.review_retryable === true && run.review === "skipped") return unavailable("pipeline_unfinished", "The runtime rejected the review before a verdict.", ["After restoring authentication or quota and obtaining consent, use launch.mjs resume --confirm-recover without a follow-up on this run."]);
  if (run.review !== undefined && !runtimeSkip(run) && !(run.review === "pass" && run.review_policy?.supplement)) return unavailable("pipeline_reviewed", `The project's pipeline already ended its independent review of this delivery as "${run.review}". It is not submitted again.`, run.review === "pass" ? ["Check whether it still holds: status.mjs gate --run " + run.run_id] : [PERSON, FOLLOW_UP]);
  if (run.needs_human_review && !runtimeSkip(run)) return unavailable("needs_human_review", "The run is flagged for a person's review; another model review does not replace that.", [PERSON]);
  if (run.outcome !== "completed" && run.outcome !== "partial") return unavailable(`outcome_${run.outcome ?? "unknown"}`, `The run ended as ${run.outcome ?? "unknown"}, so there is no delivery to review.`, ["See references/recovery.md."]);
  if (run.delivery?.evidence?.review === "exhausted") return unavailable("budget_exhausted", "The review budget of this delivery is used up.", [PERSON]);
}

function gateProblem(gate) {
  if (!gate) return unreadable("The review gate's answer");
  if (gate.ok) return unavailable("already_passed", "The current commit already has an independent review that passes.", ["Nothing to submit."]);
  if (gate.reason === "retry-limit") return unavailable("budget_exhausted", gate.detail, [PERSON]);
  if (gate.reason.startsWith("verdict-")) return unavailable("head_rejected", `This commit was already reviewed and not accepted: ${gate.detail}`, [FOLLOW_UP]);
  if (!REVIEWABLE.includes(gate.reason)) return unavailable(gate.reason, gate.detail, ["Solve this first; a review cannot. See references/review.md."]);
}

function pipelineProblem(run, who) {
  if (who.active) return new Refusal("run_active", "A process still works on this run (its pipeline may be reviewing it now).", ["Ask again later: status.mjs show --run " + run.run_id]);
  if (!runtimeSkip(run) && !run.review_policy?.supplement && run.solo_agent && (who.pipelineReviewer || who.policy === true)) return unavailable("pipeline_unfinished", `The project's pipeline reviews this delivery with ${who.pipelineReviewer ?? "its configured reviewer"} and has not recorded a result.`, ["With the user's consent, resume the run without a follow-up: the pipeline then finishes its own review."]);
}

async function inspect(ctx, id) {
  const { run, lead } = await readRun(ctx, id);
  const early = runProblem(run);
  if (early) return { run, lead, problem: early };
  const gate = await readGate(ctx, run.run_id);
  const supplement = run.solo_agent && run.review_policy?.required && run.review_policy.supplement;
  const blocked = supplement && gate?.reason === "runtime-policy" ? undefined : gateProblem(gate);
  if (blocked) return { run, lead, gate, problem: blocked };
  const who = await readReviewers(ctx, run, lead);
  let problem = pipelineProblem(run, who);
  if (!problem && who.policy === undefined) problem = unreadable("The review policy in project.yaml");
  // no-entry proves there are no earlier reviews. Optional first Solo reviews
  // have no pending marker, even when Core reports a verified ready delivery.
  const d = run.delivery;
  const pending = d ? d.reason === "review_pending" : run.solo_agent && run.review_status === "pending";
  const firstSolo = gate.reason === "no-entry" && run.solo_agent && run.review_status === undefined &&
    run.outcome === "completed" && run.outcome_verified === true && run.end_reason === "done" &&
    (d === undefined || (d.reason === "ready" && d.state === "deliverable" &&
      d.evidence?.verification === "passed" && d.evidence.review === "not_required"));
  const firstTeam = gate.reason === "no-entry" && !run.solo_agent && d?.reason !== "review_unavailable";
  if (!problem && !supplement && !runtimeSkip(run) && !pending && !firstSolo && !firstTeam) {
    problem = unavailable("preflight_unknown", "The review budget or eligibility cannot be confirmed for this revision.", [PERSON]);
  }
  return { run, lead, gate, who, problem };
}

async function candidates(ctx, id) {
  const s = await inspect(ctx, id);
  const who = s.who ?? (await readReviewers(ctx, s.run, s.lead));
  const blockers = [];
  if (s.problem) blockers.push({ reason: s.problem.extra.reason ?? s.problem.code, detail: s.problem.message, next: s.problem.next });
  if (!who.available.length) blockers.push({ reason: "no_independent_reviewer", detail: `No agent of the project can review this run independently (it ran on ${who.runtimes.join(", ") || "an unknown runtime"}).`, next: ["Add an agent on another runtime to the project.", PERSON] });
  return {
    submittable: blockers.length === 0,
    review_policy: s.run.review_policy,
    implementer_runtimes: who.runtimes,
    available: who.available,
    excluded: who.excluded,
    /** `doctor` lists only the project's agents. */
    note: "Agents that exist only in the global library are not listed and cannot be confirmed by this script.",
    blockers,
    gate: s.gate ? gateView(s.gate) : null,
  };
}

// ---- submit ----

const EXCLUDED = {
  worked_on_run: "worked on this run, so its review would not be independent",
  same_runtime: "runs on an implementation runtime and this review requires a different one",
  runtime_unknown: "cannot be confirmed independent without the recorded writing runtimes",
  policy_unknown: "cannot be checked against the project review policy",
  no_runtime: "has no runtime configured",
};

async function submit(ctx, id, reviewer, authorized) {
  const { run, who, problem } = await inspect(ctx, id);
  if (problem) throw problem;
  const no = who.excluded.find((a) => a.agent === reviewer);
  if (no?.why === "runtime_missing") throw new Refusal("runtime_missing", `${reviewer} needs ${no.runtime}, whose CLI is not installed.`, ["Install it and log in, or pick another reviewer."], { candidates: who.available });
  if (no) throw unavailable(no.why, `${reviewer} ${EXCLUDED[no.why]}.`, ["Pick one of the candidates."], { candidates: who.available });
  const known = who.available.find((a) => a.agent === reviewer);
  if (!known) throw unavailable("unknown_reviewer", "The reviewer is not listed in this project. Confirm a configured independent reviewer first.", [PERSON], { candidates: who.available });
  if (!authorized) {
    throw new Refusal("consent_required", `Submitting starts ${reviewer} on ${known.runtime} once, read-only. It reads the task and the committed change of run ${run.run_id}, sends them to that provider and uses its quota.`, ["Ask the user. After a yes, repeat the command with --authorized."], { candidates: who.available });
  }

  const supplement = run.review_policy?.supplement;
  const skip = runtimeSkip(run);
  const source = skip ? "skip:" + skip : supplement;
  if (source) await needFlags(ctx, ["review", "submit"], ["--supplement"]);
  const r = await submitOnce(ctx, ["review", "submit", run.run_id, "--reviewer", reviewer,
    ...(source ? ["--supplement", source] : []), ...inProject(ctx)]);
  const started = /^Reviewing \S+ of run /m.test(r.stderr);
  if (r.code === 130) throw new Refusal("cancelled", "The review was cancelled; nothing was recorded.", ["Submit again only when the user asks for it."], { reviewer_started: started });
  if (r.code === null) throw new Refusal("launch_unknown", "The review process ended without an answer; a review may have been recorded.", ["Do not submit again yet. Check first: status.mjs gate --run " + run.run_id], { reviewer_started: started });
  if (r.code !== 0) {
    const reason = /^(retry-limit|no-verdict|no-findings|invalid-evidence|call-failed|inconsistent-verdict|voided|not-git|requirements-too-large|requirements-not-text|requirements-unreadable|no-run|not-committed|head-moved|verify-missing|verify-stale|runtime-policy|ledger-corrupt|reviewer-unknown|reviewer-is-implementer): /m.exec(r.stderr)?.[1] ?? "refused";
    throw unavailable(reason, "Review failed (" + reason + ").", reason === "runtime-policy" ? [PERSON] : ["Check status.mjs gate --run " + run.run_id + " before considering another authorized review."], { reviewer_started: started });
  }
  const field = (name) => new RegExp(`^${name}: (.+)$`, "m").exec(r.stdout)?.[1] ?? null;
  const gate = await readGate(ctx, run.run_id);
  return {
    submitted: true,
    ...(skip ? { resumes_skip: skip } : supplement ? { supplements: supplement } : {}),
    review: { verdict: field("verdict"), review_id: field("review_id"), runtime: field("runtime"), reviewer },
    // The verdict alone decides nothing.
    gate: gate ? gateView(gate) : { passed: false, reason: "gate-unreadable", detail: "The review was recorded, but the gate gave no answer that can be used. Ask it again: status.mjs gate --run " + run.run_id },
  };
}

// ---- entry ----

function options(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { ...Object.fromEntries(["run", "reviewer", "project", "home", "cli-json", "source", "decision"].map((k) => [k, { type: "string" }])), authorized: { type: "boolean" } } });
  } catch {
    throw usage("Check the option names and values.");
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1 || !OPS.includes(positionals[0])) throw usage(`Give one of: ${OPS.join(", ")}.`);
  for (const k of ["run", "reviewer", "project"]) if (values[k] !== undefined && !NAME.test(values[k])) throw usage(`--${k} is not a valid name.`);
  if (!values.run) throw usage(`${positionals[0]} needs --run.`);
  if (positionals[0] === "submit" && !values.reviewer) throw usage("submit needs --reviewer.");
  return { op: positionals[0], values };
}

const { code, out } = await withCli("review", OPS, process.argv.slice(2), options, async (ctx, { op, values }) => {
  await needFlags(ctx, ["status"], ["--json", "--task-id"]);
  if (op === "resolve-policy") {
    if (!["required", "inherit"].includes(values.decision) || !/^[a-f0-9]{64}$/.test(values.source ?? "")) throw usage("Supply --decision required|inherit and --source <digest>.");
    if (!values.authorized) throw new Refusal("consent_required", "Confirm the historical policy before recording it.", [PERSON]);
    const { run } = await readRun(ctx, values.run);
    if (!run.solo_agent || run.review_policy?.intent !== "unknown" || run.review_policy.source !== values.source)
      throw unavailable("policy_changed", "Only the current unresolved policy may be recorded.", [PERSON]);
    await needFlags(ctx, ["review", "resolve-policy"], ["--source", "--decision"]);
    const result = await submitOnce(ctx, ["review", "resolve-policy", run.run_id, "--decision", values.decision, "--source", values.source, ...inProject(ctx)]);
    const policy = parse(result.stdout);
    if (result.code !== 0 || policy?.intent !== values.decision || policy.source !== values.source) throw unreadable("Updated review policy");
    return { review_policy: policy };
  }
  await needFlags(ctx, ["review", "gate"], ["--json"]);
  await needFlags(ctx, ["review", "submit"], ["--reviewer"]);
  await needFlags(ctx, ["doctor"], ["--resolved", "--json"]);
  return op === "candidates" ? candidates(ctx, values.run) : submit(ctx, values.run, values.reviewer, values.authorized === true);
});
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
process.exitCode = code;
