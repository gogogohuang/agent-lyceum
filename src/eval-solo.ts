import { manifests, reviewMs } from "./eval-stages.js";
import type { EvalRun } from "./eval-metrics.js";
import {
  type TokensByRuntime,
  usageTokens,
  mergeTokens,
  allWakes,
  attemptTokens,
  ledgerEntriesFor,
  loggedSendBacks,
  type Ledger,
} from "./eval-tasks.js";
import { pickEvalRunById } from "./eval-wakes.js";
import { loadRunState } from "./run-store.js";
import { TOKEN_FIELDS } from "./wake-metrics.js";
import { readWakeMetricsForRun, roundFromWakeId } from "./wake-metrics-read.js";

function stageCost() {
  return {
    durationMs: null as number | null,
    inputTokens: null as number | null,
    outputTokens: null as number | null,
    cacheReadTokens: null as number | null,
    cacheWriteTokens: null as number | null,
    byRuntime: {} as TokensByRuntime,
  };
}
function add(cost: ReturnType<typeof stageCost>, tokens: TokensByRuntime, ms?: number) {
  cost.byRuntime = mergeTokens([cost.byRuntime, tokens]);
  // Preserve the legacy scalar only for a single runtime.
  const rows = Object.values(cost.byRuntime);
  for (const k of TOKEN_FIELDS) cost[k] = rows.length === 1 ? rows[0]![k].total : null;
  if (ms !== undefined && Number.isFinite(ms)) cost.durationMs = (cost.durationMs ?? 0) + ms;
}
function costs(
  dir: string,
  state: ReturnType<typeof loadRunState>,
  cost: { implement: ReturnType<typeof stageCost>; fix: ReturnType<typeof stageCost> },
) {
  const wakes = allWakes(state);
  const read = readWakeMetricsForRun(dir, { knownRounds: new Set(wakes.map((w) => w.round)), runId: state.run_id });
  const byRound = new Map(read.rows.map((r) => [roundFromWakeId(r.wakeId, state.run_id)!, r]));
  const segments = [...(state.reopened ?? [])].reverse();
  for (const w of wakes) {
    const segment = segments.find((r) => r.at <= w.at);
    const stage = segment?.review_fix ? cost.fix : cost.implement;
    add(stage, attemptTokens([w], byRound), w.duration_ms);
  }
}

const ratio = (n: number, d: number) => (d ? n / d : null);
const rate = (values: boolean[]) => ratio(values.filter(Boolean).length, values.length);
const mean = (values: number[]) =>
  ratio(
    values.reduce((a, b) => a + b, 0),
    values.length,
  );
function histogram(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Object.fromEntries(counts);
}
function group(playbook: string, runs: EvalRun[], ledger: Ledger) {
  const loaded: Record<string, { items: number; bytes: number; dropped: number }> = {};
  const personas: string[] = [],
    missingSkills: string[] = [],
    reasons: string[] = [],
    confidence: number[] = [],
    declared: boolean[] = [],
    exhausted: boolean[] = [],
    nextPass: boolean[] = [],
    adjusted: boolean[] = [];
  const comparisons: { changed: boolean; clean: boolean; rounds: number; sentBack: number | null; outputTokens: number }[] = [];
  const cost = { classify: stageCost(), implement: stageCost(), review: { ...stageCost(), coverage: "partial" }, fix: stageCost() };
  let nit = 0,
    out = 0,
    findings = 0,
    manifestCount = 0;
  for (const run of runs) {
    const dir = run.runDir!;
    const state = loadRunState(dir);
    const plan = run.plan;
    const reviews = ledgerEntriesFor(ledger.entries, run.id);
    if (state.review) exhausted.push(state.review === "exhausted");
    if (state.review === "skipped") reasons.push(state.review_reason ?? "unknown");
    if (!ledger.error && !ledger.corrupt && reviews[0]?.verdict === "changes_requested" && reviews[1])
      nextPass.push(reviews[1].verdict === "pass");
    for (const e of reviews) {
      add(cost.review, usageTokens(e.reviewer_runtime, e.usage));
      if (e.v !== 2) continue;
      if (e.findings) {
        findings += e.findings.nit + e.findings.blocking;
        nit += e.findings.nit;
        out += e.findings.out_of_scope;
      }
      if (e.verdict_adjusted !== undefined) adjusted.push(e.verdict_adjusted);
    }
    add(cost.review, {}, reviewMs(dir));
    const classifier = plan?.common_agent;
    if (classifier) add(cost.classify, usageTokens(classifier.runtime, classifier.usage), classifier.duration_ms);
    costs(dir, state, cost);
    const rounds = new Set(allWakes(state).map((w) => w.round));
    const wakes = manifests(dir).filter((m) => rounds.has(m.round));
    for (const m of wakes) {
      manifestCount++;
      personas.push(m.persona_selected ?? "none");
      missingSkills.push(...m.missing_skills);
      for (const item of m.items) {
        const row = loaded[item.kind] ?? { items: 0, bytes: 0, dropped: 0 };
        loaded[item.kind] = row;
        row.items++;
        row.bytes += item.bytes;
        if (item.shown === false) row.dropped++;
      }
    }
    if (!plan) continue;
    if (plan.declared_playbook) declared.push(plan.declared_playbook === playbook);
    if (plan.confidence !== null) confidence.push(plan.confidence);
    // The first assembly describes the initial decision. Later directives must not change that comparison.
    const first = wakes[0];
    if (plan.source !== "common-agent" || !first) continue;
    const items = first.items.filter((x) => x.plan_id === plan.plan_id);
    if (items.length !== first.items.length) continue;
    const explicit = new Set(items.filter((x) => x.origin === "directive").map((x) => x.id));
    const skills = items
      .filter((x) => x.origin === "plan" && x.kind === "skill")
      .map((x) => x.id.slice(6))
      .sort();
    const baseline = plan.baseline.skills.filter((name) => !explicit.has("skill:" + name)).sort();
    const personaChanged =
      !first.persona_override &&
      !items.some((x) => x.kind === "persona" && x.origin === "directive") &&
      first.persona_selected !== plan.baseline.persona;
    const changed = personaChanged || JSON.stringify(skills) !== JSON.stringify(baseline);
    const sent = loggedSendBacks(dir);
    comparisons.push({
      changed,
      clean: run.clean,
      rounds: run.rounds,
      outputTokens: run.outputTokens,
      sentBack: sent === null ? null : sent + reviews.filter((e) => e.verdict === "changes_requested").length,
    });
  }
  const comparison = [false, true].map((changed) => {
    const rows = comparisons.filter((r) => r.changed === changed);
    return {
      changed,
      n: rows.length,
      insufficient: rows.length < 5,
      cleanRate: rate(rows.map((r) => r.clean)),
      meanRounds: mean(rows.map((r) => r.rounds)),
      meanSentBack: mean(rows.flatMap((r) => r.sentBack ?? [])),
      meanOutputTokens: mean(rows.map((r) => r.outputTokens)),
    };
  });
  return {
    playbook,
    runs: runs.map((r) => r.id),
    n: runs.length,
    insufficient: runs.length < 5,
    declaredAgreement: rate(declared),
    declaredCount: declared.length,
    confidence: confidence.sort((a, b) => a - b),
    changedRate: rate(comparisons.map((r) => r.changed)),
    comparison,
    review: {
      nitRate: ratio(nit, findings),
      outOfScopeRate: ratio(out, findings),
      adjustedRate: rate(adjusted),
      reasons: histogram(reasons),
      exhaustedRate: rate(exhausted),
      nextPassRate: rate(nextPass),
      nextRoundCount: nextPass.length,
    },
    cost,
    manifestCount,
    loaded,
    personas: histogram(personas),
    missingSkills: histogram(missingSkills),
  };
}

export function buildSoloReport(input: {
  runs: EvalRun[];
  ledger: Ledger;
  skipped: number;
  inFlight: number;
  playbook?: string;
  window?: number;
  run?: string;
}) {
  let runs = [...new Map(input.runs.filter((r) => r.solo && !r.tidy && r.runDir).map((r) => [r.id, r])).values()];
  if (input.run) runs = [pickEvalRunById({ runs }, input.run)];
  if (input.playbook) runs = runs.filter((r) => r.playbook === input.playbook);
  if (input.window) runs = runs.slice(-input.window);
  const groups = [...new Set(runs.map((r) => r.playbook))].sort().map((p) =>
    group(
      p,
      runs.filter((r) => r.playbook === p),
      input.ledger,
    ),
  );
  return {
    runs: runs.map((r) => r.id),
    groups,
    skipped: input.skipped,
    inFlight: input.inFlight,
    ledger: input.ledger.error || input.ledger.corrupt ? "partial" : "ok",
    reviewCost: "partial",
    caveat: "相關，非因果。Review cost is partial.",
  };
}
export function formatSolo(report: ReturnType<typeof buildSoloReport>) {
  const pct = (n: number | null) => (n === null ? "n/a" : (100 * n).toFixed(1) + "%");
  const lines = [`Solo runs: ${report.runs.length} · ledger ${report.ledger} · ${report.caveat}`];
  for (const g of report.groups) {
    lines.push(
      `${g.playbook} n=${g.n}${g.insufficient ? " 樣本不足" : ""} · declared ${pct(g.declaredAgreement)} · changed ${pct(g.changedRate)} · confidence ${g.confidence.join(", ") || "n/a"}`,
    );
    for (const c of g.comparison)
      lines.push(
        `  ${c.changed ? "changed" : "baseline"} n=${c.n}${c.insufficient ? " 樣本不足" : ""} clean=${pct(c.cleanRate)} rounds=${c.meanRounds ?? "n/a"} sentBack=${c.meanSentBack ?? "n/a"} outputTokens=${c.meanOutputTokens ?? "n/a"}`,
      );
    const r = g.review;
    lines.push(
      `  review nit=${pct(r.nitRate)} out-of-scope=${pct(r.outOfScopeRate)} adjusted=${pct(r.adjustedRate)} exhausted=${pct(r.exhaustedRate)} next-pass=${pct(r.nextPassRate)} skipped=${JSON.stringify(r.reasons)}`,
    );
    for (const [stage, c] of Object.entries(g.cost)) {
      lines.push(`  ${stage} ms=${c.durationMs ?? "n/a"} ${TOKEN_FIELDS.map((k) => k + "=" + (c[k] ?? "n/a")).join(" ")}`);
      if (Object.keys(c.byRuntime).length > 1)
        for (const [runtime, row] of Object.entries(c.byRuntime))
          lines.push("    " + runtime + " " + TOKEN_FIELDS.map((k) => k + "=" + (row[k].total ?? "n/a")).join(" "));
    }
    lines.push(
      `  manifests=${g.manifestCount} loaded=${JSON.stringify(g.loaded)} personas=${JSON.stringify(g.personas)} missing=${JSON.stringify(g.missingSkills)}`,
    );
  }
  return lines.join("\n");
}
