import path from "node:path";
import type { z } from "zod";
import { manifest } from "./eval-manifest.js";
import type { EvalRun } from "./eval-metrics.js";
import { allWakes, attemptTokens, independentReviews, ledgerEntriesFor, evalLog, taskKind, type Ledger } from "./eval-tasks.js";
import { pickEvalRunById } from "./eval-wakes.js";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { loadRunState } from "./run-store.js";
import { TOKEN_FIELDS, type WakeTokens, isTokenCount } from "./wake-metrics.js";
import { readWakeMetricsForRun, roundFromWakeId } from "./wake-metrics-read.js";

type SoloRun = EvalRun & { state: ReturnType<typeof loadRunState> };
type ManifestGap = { run: string; round: number; reason: "missing" | "invalid" | "unreadable" };

function manifests(run: SoloRun, gaps: ManifestGap[]) {
  const root = path.join(run.runDir!, "stages");
  const rounds = new Set(allWakes(run.state).map((w) => w.round));
  const rows: z.infer<typeof manifest>[] = [];
  const hasRoot = isRealDir(root);
  for (const round of rounds) {
    const dir = path.join(root, "assemble-r" + round);
    const gap = (reason: ManifestGap["reason"]) => gaps.push({ run: run.id, round, reason });
    if (!hasRoot || !isRealDir(dir)) {
      gap("missing");
      continue;
    }
    const read = readRegularFileCappedNoFollow(path.join(dir, "context-manifest.json"), 8 * 1024 * 1024);
    if (!read.ok) {
      gap(read.reason === "open_error:ENOENT" ? "missing" : "unreadable");
      continue;
    }
    try {
      const row = read.truncated ? null : manifest.parse(JSON.parse(read.buf.toString("utf8")));
      if (row?.round === round) rows.push(row);
      else gap("invalid");
    } catch {
      gap("invalid");
    }
  }
  return rows;
}

function reviewMs(dir: string) {
  let start: number | undefined, total: number | undefined;
  for (const file of ["log.1.jsonl", "log.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(dir, file), 16 * 1024 * 1024);
    if (!read.ok || read.truncated) continue;
    for (const line of read.buf.toString("utf8").split("\n")) {
      try {
        const e = JSON.parse(line);
        if (e.stage !== "review") continue;
        const ts = Date.parse(e.ts);
        if (e.event === "stage-start") start = ts;
        if (e.event === "stage-end" && start !== undefined) {
          if (ts >= start && e.ok) total = (total ?? 0) + ts - start;
          start = undefined;
        }
      } catch {
        /* Ignore incomplete log lines. */
      }
    }
  }
  return total;
}

function stageCost() {
  return {
    durationMs: null as number | null,
    inputTokens: null as number | null,
    outputTokens: null as number | null,
    cacheReadTokens: null as number | null,
    cacheWriteTokens: null as number | null,
  };
}
function add(cost: ReturnType<typeof stageCost>, usage?: Record<string, unknown>, ms?: number) {
  for (const k of TOKEN_FIELDS) {
    const n = usage?.[k];
    if (isTokenCount(n)) cost[k] = (cost[k] ?? 0) + n;
  }
  if (ms !== undefined && Number.isFinite(ms)) cost.durationMs = (cost.durationMs ?? 0) + ms;
}
function costs(
  dir: string,
  state: ReturnType<typeof loadRunState>,
  cost: { implement: ReturnType<typeof stageCost>; fix: ReturnType<typeof stageCost> },
) {
  const wakes = state.wakes ?? [];
  const read = readWakeMetricsForRun(dir, { knownRounds: new Set(wakes.map((w) => w.round)), runId: state.run_id });
  const byRound = new Map(read.rows.map((r) => [roundFromWakeId(r.wakeId, state.run_id)!, r]));
  const segments = [...(state.reopened ?? [])].reverse();
  for (const w of wakes) {
    const segment = segments.find((r) => r.at <= w.at);
    const stage = segment?.review_fix ? cost.fix : cost.implement;
    const usage: WakeTokens = {};
    for (const row of Object.values(attemptTokens([w], byRound)))
      for (const k of TOKEN_FIELDS) {
        const value = row[k].total;
        if (value !== null) usage[k] = value;
      }
    add(stage, usage, w.duration_ms);
  }
  return byRound;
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
function group(playbook: string, runs: SoloRun[], ledger: Ledger) {
  const gaps: ManifestGap[] = [];
  const loaded: Record<string, { items: number; bytes: number; dropped: number; excluded?: number }> = {};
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
    const state = run.state;
    const plan = run.plan;
    const { entries, conflicts } = ledgerEntriesFor(ledger.entries, run.id);
    const reviews = entries.filter((e) => e.v === 2);
    if (state.review) exhausted.push(state.review === "exhausted");
    if (state.review === "skipped") reasons.push(state.review_reason ?? "unknown");
    const log = evalLog(dir, state);
    const metrics = costs(dir, { ...state, reopened: log.reopened }, cost);
    if (
      !conflicts.length && !ledger.corrupt && !ledger.error &&
      reviews[0]?.verdict === "changes_requested" && reviews[0].attempt_no === 1 && reviews[1]?.attempt_no === 2 &&
      independentReviews(reviews.slice(0, 2), allWakes(state), w => metrics.get(w.round)?.runtime ?? w.runtime, state.solo_agent)
    ) nextPass.push(reviews[1].verdict === "pass");
    for (const e of reviews) {
      if (e.findings) {
        findings += e.findings.nit + e.findings.blocking;
        nit += e.findings.nit;
        out += e.findings.out_of_scope;
      }
      if (e.verdict_adjusted !== undefined) adjusted.push(e.verdict_adjusted);
      add(cost.review, e.usage);
    }
    add(cost.review, undefined, reviewMs(dir));
    add(cost.classify, plan?.common_agent?.usage, plan?.common_agent?.duration_ms);
    const wakes = manifests(run, gaps);
    for (const m of wakes) {
      manifestCount++;
      personas.push(m.persona_selected ?? "none");
      missingSkills.push(...m.missing_skills);
      for (const item of m.items) {
        const row = loaded[item.kind] ?? { items: 0, bytes: 0, dropped: 0 };
        loaded[item.kind] = row;
        // Left out on purpose: neither loaded nor dropped by the budget.
        if (item.exclusion) {
          row.excluded = (row.excluded ?? 0) + 1;
          continue;
        }
        row.items++;
        row.bytes += item.bytes;
        if (item.shown === false) row.dropped++;
      }
    }
    if (!plan) continue;
    if (plan.declared_playbook) declared.push(plan.declared_playbook === playbook);
    if (plan.confidence !== null) confidence.push(plan.confidence);
    // The first assembly describes the initial decision. Later directives must not change that comparison.
    const first = wakes.find((m) => m.round === 1);
    if (plan.source !== "common-agent" || !first) continue;
    const items = first.items.filter((x) => x.plan_id === plan.plan_id);
    if (items.length !== first.items.length) continue;
    const explicit = new Set(items.filter((x) => x.origin === "directive").map((x) => x.id));
    const skills = items
      .filter((x) => x.origin === "plan" && x.kind === "skill" && !x.exclusion)
      .map((x) => x.id.slice(6))
      .sort();
    const baseline = plan.baseline.skills.filter((name) => !explicit.has("skill:" + name)).sort();
    const personaChanged =
      !first.persona_override &&
      !items.some((x) => x.kind === "persona" && x.origin === "directive") &&
      first.persona_selected !== plan.baseline.persona;
    const changed = personaChanged || JSON.stringify(skills) !== JSON.stringify(baseline);
    const sent = log.count;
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
    manifestCoverage: { expected: manifestCount + gaps.length, rate: ratio(manifestCount, manifestCount + gaps.length), gaps },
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
  let skipped = input.skipped;
  let runs: SoloRun[] = [];
  for (const run of input.runs) {
    if (!run.solo || !run.runDir || (input.run && input.run !== run.id)) continue;
    try {
      const state = loadRunState(run.runDir);
      if (taskKind(state) === "task") runs.push({ ...run, state });
    } catch {
      skipped++;
    }
  }
  if (input.run) pickEvalRunById({ runs }, input.run);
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
    skipped,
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
    for (const [stage, c] of Object.entries(g.cost))
      lines.push(`  ${stage} ms=${c.durationMs ?? "n/a"} ${TOKEN_FIELDS.map((k) => k + "=" + (c[k] ?? "n/a")).join(" ")}`);
    lines.push(
      `  manifests=${g.manifestCount}/${g.manifestCoverage.expected} loaded=${JSON.stringify(g.loaded)} personas=${JSON.stringify(g.personas)} missing=${JSON.stringify(g.missingSkills)}`,
    );
  }
  return lines.join("\n");
}
