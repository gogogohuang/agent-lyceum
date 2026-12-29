import { isCommitId } from "./attribution.js";
import { NAME_RE } from "./paths.js";
import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { type ContextCall, groupIntentTasks, readContextCalls, receiptKey } from "./context-calls.js";
import { loadEvalRuns, type EvalRun } from "./eval-metrics.js";
import { portableSample, safeReason, type SkillCase } from "./eval-portable.js";
import { buildTaskReport, ledgerEntriesFor, loadTaskLedger } from "./eval-tasks.js";
import { digestOf as hash } from "./review-evidence.js";
import { collectFacts, gateWithFacts, type CollectedFacts } from "./review-facts.js";
import { deliveryEntries, ledgerPath } from "./review-ledger.js";
import { loadRunState } from "./run-store.js";
import { dailySkills, skillMetricIncludes } from "./skill-assessment.js";

type Metric = Parameters<typeof skillMetricIncludes>[0] | "coverage";
type Finding = SkillCase["findings"][number];
const digest = (s?: string | null) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s) ? s : null;
const head = (s?: string) => isCommitId(s) ? s : null;
const compare = (a: string | null, b: string | null) =>
  !a || !b ? "unknown" : a === b ? "same" : "different";
const label = (s: string | undefined, known: string[]) => !s ? null : known.includes(s) ? s : hash(s);
const scope = (s?: string) => label(s, ["project", "config", "builtin", "host"]);

// Use only fields from the parsed call schema. No tool arguments, paths,
// free-form loss reasons, prompt text or model output cross this boundary.
function receipt(row: ContextCall, ids: string[], binding: SkillCase["intent"] | NonNullable<SkillCase["semantic"]>["binding"], boundary?: NonNullable<SkillCase["calls"]>[number]) {
  const matches = (s: { id: string }) => ids.includes(s.id);
  const source = (s: { id: string; scope?: string; version: string | null }) => {
    const candidates = binding?.candidates.filter(m => "skill:" + m.name === s.id && m.scope === s.scope);
    const expected = candidates?.length === 1 ? candidates[0]!.version : null;
    return { id: hash(s.id), scope: scope(s.scope), version: s.version, versionComparison: compare(expected, s.version) };
  };
  return {
    call: hash(row.call), round: row.round, attempt: row.attempt, phase: row.phase,
    request: row.request_sha256, modelUse: "unknown" as const,
    boundary: boundary ? { key: receiptKey(row), closed: boundary.closed, through: boundary.through } : null,
    pins: row.skill_plan?.filter(matches).map(s => ({ ...source(s), rendered: s.rendered_sha256 })),
    sent: row.sources.filter(matches).map(s => ({
      ...source(s), selected: s.selected, sent: s.sent, sha256: s.sent_sha256, lossStage: s.stage,
    })),
    lookupCoverage: row.runtime_lookups.coverage, lookupGaps: row.runtime_lookups.gaps.length,
    reads: row.runtime_lookups.events.flatMap((e, index) => e.sources.filter(matches).map(s => ({
      ...source(s), index, started: e.started, completed: e.completed, state: e.state,
      authorized: s.authorized, returned: s.returned,
    }))),
  };
}

function evidence(c: SkillCase, f: Finding | undefined, rows: Map<string, ContextCall[]>) {
  const b = c.intent ?? c.semantic?.binding;
  const index = c.expected?.findIndex(g => g.mode === f?.mode && g.basis === f.basis && hash(g.ids) === hash(f.ids));
  // semanticExpectation encodes group citations in the basis. Keep only
  // references resolved against the frozen inventory, never the free text.
  const refs = f && c.semantic && index !== undefined && index >= 0
    ? /^(?:evaluate|no match) (s\d+(?:,s\d+)*)(?: |$)/.exec(f.basis)?.[1]?.split(",")
    : undefined;
  const cited = refs?.every(ref => c.semantic?.binding?.sources.some(s => s.ref === ref)) ? refs : null;
  const ids = f?.ids ?? [];
  const calls = new Set(c.calls?.map(t => t.call) ?? [c.call]);
  const credited = f && "evidenceCall" in f ? f.evidenceCall : undefined;
  if (credited) calls.add(credited);
  return {
    rules: c.rules ?? null, revision: b?.revision ?? null, cutoff: b?.cutoff ?? null,
    unitId: b ? hash(b.unitId) : null, task: b ? hash(b.taskId) : null,
    phase: label(b?.phase ?? c.phase, ["edit", "test", "verify", "read", "review", "start", "during"]),
    expectation: f ? {
      index, mode: f.mode, basis: hash(f.basis),
      origin: c.semantic ? c.origin : c.intent ? "intent" : "legacy",
      proof: c.semantic?.proof ?? c.intent?.fingerprint ?? null,
      need: index === undefined ? null : c.semantic?.needs?.[index] ?? null,
      authority: c.semantic?.binding?.authority, sharedAuthority: c.semantic?.binding?.sharedAuthority,
      capabilities: c.intent?.capabilities.map(cap => ({
        name: hash(cap.name), state: cap.state, at: cap.at, source: hash(cap.sourceId), version: hash(cap.sourceVersion),
      })),
      scope: c.intent?.scope,
      sources: c.semantic?.binding?.sources.map(s => ({
        ref: s.ref, cited: cited?.includes(s.ref) ?? null, kind: s.kind, id: hash(s.id), version: hash(s.version), digest: s.digest, at: s.at,
      })) ?? (c.intent ? [{ id: hash(c.intent.sourceId), version: hash(c.intent.sourceVersion) }] : []),
      receipts: c.semantic?.receipts.map(r => ({ call: r.callId, purpose: r.purpose })),
      candidates: b?.candidates.filter(m => ids.includes("skill:" + m.name)).map(m => ({
        id: hash("skill:" + m.name), scope: scope(m.scope), version: m.version, authorized: m.authorized,
        source: "source" in m ? hash(m.source) : m.sourceIdentity, description: "digest" in m ? m.digest : undefined,
      })),
    } : null,
    evidenceCall: credited ? hash(credited) : null,
    receipts: [...calls].flatMap(call => (rows.get(call) ?? []).map(row =>
      receipt(row, ids, b, c.calls?.find(t => t.call === call)))),
  };
}

/** Query the same cohort on drill-down. Filtering before scoring could lose
 * sibling units, disputed evaluation receipts or evidence from earlier calls.
 * Run, call and unit keys follow core-eval/1. Other private IDs use SHA256(JSON(value)). */
export function traceSkillMetric(runs: readonly Pick<EvalRun, "id" | "runDir">[], metric: Metric, finding?: string) {
  const records = runs.map(({ id, runDir }) => ({ id, ...(runDir ? readContextCalls(runDir) : { rows: [], unreadable: 0 }) }));
  const index = new Map<string, Map<string, ContextCall[]>>();
  const duplicates = new Set<string>();
  const excluded = [];
  for (const { id, rows } of records) {
    const byCall = index.get(id) ?? new Map<string, ContextCall[]>();
    index.set(id, byCall);
    for (const row of rows) {
      if (row.purpose !== "wake" && !(row.purpose === "review" && (row.skill_expectation || row.skill_tasks))) {
        excluded.push({ run: hash(id), call: hash(row.call), reason: "excluded purpose" });
        continue;
      }
      const copies = byCall.get(row.call) ?? [];
      if (copies.length) duplicates.add(hash([id, row.call]));
      copies.push(row);
      byCall.set(row.call, copies);
    }
  }
  const owners = new WeakMap<object, string[]>();
  const report = dailySkills(records, groupIntentTasks, owners);
  const items = [];
  for (const c of report.cases) {
    for (const f of c.gap ? [undefined] : c.findings) {
      const sample = f ? portableSample(c, f, duplicates) : null;
      const detail = evidence(c, f, index.get(c.run)!);
      const id = hash([c.run, sample?.calls ?? [hash(c.call)], sample?.unit, sample?.requirement,
        detail.task, detail.unitId, detail.revision, detail.phase, detail.expectation?.proof, detail.expectation?.basis,
        sample?.mode, f?.ids.slice().sort(), c.gap]);
      const unknown = !f || f.result === "unknown";
      const eligible = metric === "coverage" || (!!f && skillMetricIncludes(metric, f.mode));
      items.push({
        id, run: hash(c.run), sample, ...detail, sharedUnits: f ? owners.get(f)?.map(hash) ?? [] : [],
        reasons: c.gap ? [safeReason(c.gap)] : sample!.reasons,
        exclusion: unknown && metric !== "coverage" ? "unknown" : !eligible ? "outside metric" : null,
        numerator: Number(metric === "coverage" ? !unknown : eligible && f?.result === metric),
        denominator: Number(metric === "coverage" || (eligible && !unknown)),
      });
    }
  }
  for (const g of report.gaps) {
    for (const [reason, count] of [["missing records", Number(g.missing)], ["unreadable record", g.unreadable]] as const) {
      if (count) items.push({ id: hash([g.run, reason]), run: hash(g.run), sample: null, reasons: [reason],
        count, exclusion: metric === "coverage" ? null : "unknown", numerator: 0, denominator: metric === "coverage" ? count : 0 });
    }
  }
  const unknownReasons: Record<string, number> = {};
  for (const [raw, count] of Object.entries(report.unknownReasons)) {
    const reason = safeReason(raw);
    unknownReasons[reason] = (unknownReasons[reason] ?? 0) + count;
  }
  const selected = finding === undefined ? items : items.filter(i => i.id === finding);
  return {
    rule: "dailySkills/1", metric, rate: metric === "coverage" ? report.coverage : report[metric].rate,
    numerator: items.reduce((n, i) => n + i.numerator, 0), denominator: items.reduce((n, i) => n + i.denominator, 0),
    unknown: report.unknown, unknownReasons, excluded: finding === undefined ? excluded : [],
    gap: finding === undefined || selected.length === 1 ? null : selected.length ? "ambiguous finding" : "missing finding",
    items: selected,
  };
}

/** Replay the task projection and observe the exact facts consumed by the
 * live gate. Neither a historical pass nor this query authorizes delivery. */
export function traceDelivery(project: ResolvedProject, runId: string) {
  const run = hash(runId);
  const unavailable = (gap: string) => ({ run, status: "unknown" as const, gaps: [gap] });
  const loaded = loadEvalRuns(project.paths.runs, project.lead, project);
  const selected = loaded.runs.find(r => r.id === runId && r.runDir && path.basename(r.runDir) === runId);
  if (!selected?.runDir || !NAME_RE.test(runId)) return unavailable("missing or unfinished run");
  try {
    const ledger = loadTaskLedger(ledgerPath(project.home, project.name));
    let current: CollectedFacts | undefined;
    const report = buildTaskReport({
      runs: [selected], skipped: 0, inFlight: 0, ledger, repoDir: project.dir,
      gate(implRunId) {
        const facts = collectFacts({ home: project.home, project: project.name, implRunId });
        current = facts;
        return gateWithFacts(facts);
      },
    });
    const task = report.tasks[0] ?? report.reviewRuns[0];
    if (!task) return unavailable("missing task evidence");
    const facts: CollectedFacts | undefined = current;
    const state = facts?.state ?? loadRunState(selected.runDir);
    const last = state.verify?.at(-1);
    const reopened = state.reopened?.at(-1);
    const entries = ledgerEntriesFor(ledger.entries, runId);
    const review = deliveryEntries(entries.entries, runId, state.deliveries?.at(-1)).at(-1);
    const proof = review?.v === 2 ? review.evidence : undefined;
    const gaps: string[] = [];
    if (ledger.corrupt || ledger.error || entries.conflicts.length) gaps.push("untrusted ledger");
    if (!last) gaps.push("missing verification");
    else if (reopened && last.at < reopened.at) gaps.push("verification predates reopen");
    else if (task.historical.verification === "unknown") gaps.push("unconfirmed verification binding");
    if (!review) gaps.push("missing review for delivery");
    else if (reopened && review.at < reopened.at) gaps.push("review predates reopen");
    else if (task.historical.review === "unknown") gaps.push("unconfirmed review binding");
    if (!facts) gaps.push(task.gate === "n/a" ? "gate not applicable" : "gate facts unavailable");
    const recorded = digest(last?.commands_digest);
    if (state.solo_agent && !recorded) gaps.push("missing command digest");
    const commands = digest(facts?.commandsDigest);
    return {
      run, status: task.gate, rule: "eval-tasks/1", gaps,
      historical: task.historical,
      verification: last ? {
        index: state.verify!.length, digest: hash(last), head: head(last.head), tree: head(last.diff_hash),
        input: digest(last.input_digest), commands: recorded,
        commandDigests: last.commands?.map(command => digest(command?.command_digest)),
      } : null,
      review: review ? {
        id: hash(review.review_id), version: review.v, head: head(review.head), input: digest(review.input_digest),
        verifyIndex: proof?.verify_index, verifyDigest: digest(proof?.verify_digest),
      } : null,
      gate: {
        status: task.gate, reason: task.gateReason ?? null, head: head(facts?.head),
        tip: head(facts?.facts.run?.branchTip), input: digest(facts?.facts.inputDigest), commands,
      },
      differences: {
        verificationHead: compare(head(last?.head), head(state.result_branch?.head)),
        reviewHead: compare(head(review?.head), head(state.result_branch?.head)),
        reviewedVerification: compare(digest(proof?.verify_digest), last ? hash(last) : null),
        branchTip: compare(head(facts?.head), head(facts?.facts.run?.branchTip)),
        requirements: compare(digest(last?.input_digest), digest(facts?.facts.inputDigest)),
        // The historical digest covers the whole command including any
        // approvalDigest. There is no independent old approval receipt.
        commandsIncludingApproval: compare(recorded, commands),
        approvalOnly: "unknown" as const,
      },
    };
  } catch {
    return unavailable("unreadable delivery evidence");
  }
}
