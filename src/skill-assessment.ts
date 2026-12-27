import { testOnlyScope, implementationRequests, taskActions } from "./skill-intent.js";
import { intentProvenance } from "./intent-expectation.js";
import { z } from "zod";
import type { ContextCall } from "./context-calls.js";

export const expectation = z.object({
  version: z.literal(1),
  intent: intentProvenance.optional(),
  role: z.string(),
  at: z.string(),
  groups: z.array(
    z.object({
      basis: z.string(),
      mode: z.enum(["required", "forbidden", "deferred", "optional", "unknown"]),
      ids: z.array(z.string()),
    }),
  ),
});
type Expected = z.infer<typeof expectation>;
type Group = Expected["groups"][number];

// Separate from ranking. No argument containing selected, sent or lookup data.
export function predictSkills(
  role: string,
  evidence: string,
  candidates: readonly { name: string; summary: string; eligibility?: "unverified" }[],
  requested: readonly string[] = [],
  assignment?: string,
): Expected {
  const groups: Group[] = [];
  const seen = new Set<string>();
  function add(mode: Group["mode"], basis: string, names: string[]) {
    const ids = [...new Set(names)].filter((n) => !seen.has(n)).map((n) => "skill:" + n);
    if (!ids.length) return;
    for (const id of ids) seen.add(id.slice(6));
    groups.push({ mode, basis, ids });
  }
  add("unknown", "portable eligibility unverified", candidates.filter(s => s.eligibility === "unverified").map(s => s.name));
  for (const name of requested) add("required", "explicit", [name]);
  const perf = /效能|延遲|載入太慢|performance|latency|slow loading/i.test(evidence);
  // Evaluate observations separately so a tentative diagnosis cannot override a later finding.
  const tentative = /假設|如果|若|可能|疑似|懷疑|待排查|待確認|是否|排除|尚未|未確認|沒有|未發現|未觀察到|無慢|[?？]|\b(?:if|possible|suspect\w*|whether|not|no|without|unconfirmed|check for|rule[ds]? out)\b/i;
  // A negation joined after a confirmed finding describes something else. Drop only that word so other doubts still count.
  const confirmed = /(\b(?:confirmed|found|showed|revealed)\s+(?:a\s+)?slow quer(?:y|ies))\s+(?:without|with no|and no)\b|((?:確認|發現|證實|顯示)有?慢查詢)而?且(?:沒有|未發現|未觀察到)/gi;
  const sql = evidence.replace(confirmed, "$1$2 ").split(/[，,。.;；\n]|但|\bbut\b/i).some(clause =>
    !tentative.test(clause) && /慢(?:速)?查詢|查詢耗時|slow quer(?:y|ies)\b|query plan|database trace|database query latency|sql latency/i.test(clause),
  );
  const defs = candidates.map((s) => ({ ...s, desc: s.name + " " + s.summary }));
  const match = (re: RegExp) => defs.filter((s) => re.test(s.desc)).map((s) => s.name);
  // A prohibition is not a redesign request. The lookbehind keeps 要不要改版 (question) and 不得不改版 (must) intact.
  const changes = evidence.replace(
    /(?:(?<!要|需|改|不[得能可])不(?:要|需要?|用|必|得|可)?|無需|無須|禁止|勿)\s*(?:改版|重新設計|更換驗證)|\b(?:do not|don['’]t|must not|without|no)\s+(?:(?:a|any)\s+)?(?:redesign(?:ing)?|chang(?:e|ing) authentication)\b/gi,
    "",
  );
  if (perf && !/改版|重新設計|更換驗證|redesign|change authentication/i.test(changes))
    add("forbidden", "performance-only", match(/redesign|改版|第三方登入|oauth|authentication overhaul/i));
  const database = match(/sql|database query|資料庫查詢|慢查詢/i);
  if (sql && database.length) add("required", "query evidence", database);
  else if (perf) add("deferred", "performance without query evidence", database);
  const focus = taskActions(assignment ?? evidence);
  const testArtifact = testOnlyScope(focus) || assignment && /\.(?:test|spec)\.[a-z]+\b|回歸測試|寫測試|write (?:unit )?tests/i.test(focus);
  const moduleArtifact = assignment && /具名匯出|具名函式|named (?:function )?export|exports? (?:a )?named function|implement (?:a |the )?(?:function|method|module)/i.test(assignment);
  const reviewing = role === "inspector" || role === "reviewer";
  if (reviewing) {
    add("required", "independent review", match(/change-review|code[- ]review|review code changes|審查程式碼/i));
    add("forbidden", "independent review excludes implementation", match(/^implementation /i));
  }
  if (role === "developer" && (testArtifact || moduleArtifact) && !/review (?:this|the) (?:code|diff)|審查程式碼/i.test(focus))
    add("forbidden", "development assignment excludes review", defs.filter(s => /code[-_]review|change[-_]review/i.test(s.name)).map(s => s.name));
  if (!reviewing && (testArtifact || /回歸測試|補測試|增加測試|regression test|add tests/i.test(focus)))
    add("required", "test deliverable", match(/回歸|regression|unit test|測試案例/i));
  if (!reviewing && ((moduleArtifact && !testArtifact) || /修復|修正|fix (?:the |a )?(?:bug|defect)|implement feature/i.test(implementationRequests(focus))))
    add("required", "implementation deliverable", match(/implementation|修復缺陷|fix bugs/i));
  for (const s of defs)
    add(s.summary ? "optional" : "unknown", s.summary ? "no proven requirement" : "missing description", [s.name]);
  return { version: 1, role, at: new Date().toISOString(), groups };
}

/** through is the inclusive tool-event ordinal at the phase boundary.
 * Without a known end, absence is not proof of a miss. */
export function assessSkills(call: ContextCall, plan: Expected, boundary?: { closed: boolean; through: number }) {
  const intent = plan.intent;
  const events = call.runtime_lookups.events;
  const limit = boundary && Number.isSafeInteger(boundary.through) && boundary.through >= 0
    ? boundary.through : undefined;
  const reads = events.filter(e => !intent || (limit !== undefined && e.state === "resolved" &&
    e.completed !== null && e.completed <= limit && (e.started === null || e.started <= e.completed))).flatMap(e => e.sources);
  const unplaced = intent && events.some(e => limit === undefined || e.completed === null ||
    (e.completed <= limit && (e.state !== "resolved" || (e.started !== null && e.started > e.completed))));
  const mismatch = intent && (intent.instanceId !== call.agent || intent.runtime !== call.runtime);
  const candidates = new Map(intent?.candidates.map(c => ["skill:" + c.name, c]));
  return plan.groups.map((g) => {
    const matches = (s: { id: string; scope?: string; version: string | null }) => {
      const c = candidates.get(s.id);
      return !intent || (c && c.scope === s.scope && c.version && c.version === s.version);
    };
    const offered = call.sources.filter(s => g.ids.includes(s.id));
    const observed = reads.filter(s => g.ids.includes(s.id));
    const sent = offered.filter(matches);
    const looked = observed.filter(matches);
    const full =
      sent.some((s) => s.sent === "full" && s.version) ||
      looked.some((s) => s.returned === "full" && s.version && s.authorized);
    const partial = sent.some((s) => s.sent === "partial");
    const loaded = full || partial || sent.some((s) => s.sent === "full") || looked.some((s) => s.returned === "full");
    const actual = full
      ? "full"
      : partial
        ? "partial"
        : looked.length
          ? "lookup"
          : sent.some((s) => s.selected)
            ? "selected"
            : "metadata";
    const uncertain =
      (intent && (!boundary?.closed || limit === undefined || unplaced || offered.length !== sent.length ||
        observed.length !== looked.length || call.runtime_lookups.gaps.length > 0)) ||
      call.incomplete ||
      !call.request_sha256 ||
      call.runtime_lookups.coverage !== "reported" ||
      sent.some((s) => s.sent === "unknown") ||
      looked.some((s) => s.returned === "unknown") ||
      (loaded && !full && !partial);
    const result: NonNullable<ContextCall["skill_assessment"]>[number]["result"] =
      mismatch || (intent && !call.request_sha256) || g.mode === "unknown"
        ? "unknown"
        : (g.mode === "forbidden" || g.mode === "deferred") && loaded
          ? "wrong_load"
          : g.mode === "required" && full
            ? "satisfied"
            : uncertain
              ? "unknown"
              : g.mode === "required"
                ? "missed"
                : "allowed";
    return {
      ...g,
      actual,
      result,
      evidence: [...offered, ...observed].map((s) => ({ id: s.id, scope: s.scope, version: s.version })),
    };
  });
}
export function dailySkills(records: { id: string; rows: ContextCall[]; unreadable: number }[]) {
  const wakes = new Map<string, { id: string; copies: ContextCall[] }>();
  const groupKey = (g: { mode: string; basis: string; ids: string[] }) =>
    JSON.stringify([g.mode, g.basis, [...g.ids].sort()]);
  // Count each reason once per unknown finding. Multiple causes can coexist.
  const unknownReasons: Record<string, number> = {};
  function count(reason: string, n = 1) {
    unknownReasons[reason] = (unknownReasons[reason] ?? 0) + n;
  }
  for (const r of records) {
    if (r.unreadable) count("unreadable record", r.unreadable);
    if (!r.rows.length) count("missing records");
    for (const c of r.rows) {
      if (c.purpose !== "wake" && !(c.purpose === "review" && c.skill_expectation)) continue;
      const key = JSON.stringify([r.id, c.call]);
      const wake = wakes.get(key);
      if (wake) wake.copies.push(c);
      else wakes.set(key, { id: r.id, copies: [c] });
    }
  }
  const cases = Array.from(
    wakes.values(),
    ({ id, copies }) => {
      const c = copies[0]!;
      const groups = c.skill_expectation?.groups ?? [];
      const planKey = (items: Group[]) => JSON.stringify(items.map(groupKey).sort());
      let gap: string | undefined;
      if (copies.some(row => !row.skill_expectation)) gap = "missing expectations";
      else if (copies.some(row => row.skill_expectation?.intent && (
        row.skill_expectation.intent.runId !== id || row.skill_expectation.intent.instanceId !== row.agent ||
        row.skill_expectation.intent.runtime !== row.runtime))) gap = "intent binding mismatch";
      else if (copies.some(row => row !== c && (planKey(row.skill_expectation!.groups) !== planKey(groups) ||
        JSON.stringify(row.skill_expectation!.intent) !== JSON.stringify(c.skill_expectation?.intent))))
        gap = "conflicting expectations";
      else if (!groups.length || copies.every(row => !row.skill_assessment?.length)) gap = "no assessable candidates";
      if (gap) count(gap);
      const sent = c.sources
        .filter((s) => s.id.startsWith("skill:"))
        .map(({ id, scope, version, selected, sent }) => ({ id, scope, version, selected, sent }));
      const lookups = c.runtime_lookups.events
        .flatMap((e) => e.sources)
        .filter((s) => s.id.startsWith("skill:"))
        .map(({ id, scope, version, returned, authorized }) => ({ id, scope, version, returned, authorized }));
      // Match by expectation, since retry rows can list findings in a different order.
      const assessments = copies.map(row => {
        const index = new Map<string, NonNullable<ContextCall["skill_assessment"]>>();
        for (const item of row.skill_assessment ?? []) {
          const key = groupKey(item);
          const items = index.get(key);
          if (items) items.push(item);
          else index.set(key, [item]);
        }
        return index;
      });
      const findings = (gap ? [] : groups).map((group) => {
        const key = groupKey(group);
        const matches = assessments.flatMap(index => index.get(key) ?? []);
        const f = matches[0];
        function unknown(reason: string) {
          count(reason);
          return { ...group, actual: "unknown", result: "unknown" as const, evidence: [], reasons: [reason] };
        }
        if (!f || assessments.some(index => !index.has(key))) return unknown("missing assessment");
        if (matches.some(item => item.result !== f.result)) return unknown("conflicting assessments");
        if ((f.result === "satisfied" || f.result === "wrong_load") &&
            matches.some(item => !item.evidence.some(e => group.ids.includes(e.id))))
          return unknown("missing load evidence");
        const reasons: string[] = [];
        if (f.result !== "unknown") return { ...f, reasons };
        if (c.skill_expectation?.intent && f.mode === "unknown") reasons.push(f.basis);
        else if (f.mode === "unknown")
          reasons.push(f.basis === "missing description" || f.basis === "portable eligibility unverified" ? f.basis : "unknown expectation");
        if (c.incomplete) reasons.push("incomplete call");
        if (!c.request_sha256) reasons.push("missing request hash");
        if (c.runtime_lookups.coverage !== "reported") reasons.push("lookup coverage not reported");
        const sources = sent.filter((s) => f.ids.includes(s.id));
        const reads = lookups.filter((s) => f.ids.includes(s.id));
        if (sources.some((s) => s.sent === "unknown")) reasons.push("unknown send status");
        if (reads.some((s) => s.returned === "unknown")) reasons.push("unknown lookup result");
        if (sources.some((s) => s.sent === "full" && !s.version) ||
            reads.some((s) => s.returned === "full" && !s.version)) reasons.push("missing version");
        if (reads.some((s) => s.returned === "full" && !s.authorized)) reasons.push("lookup authorization unconfirmed");
        if (c.skill_expectation?.intent) {
          const snapshot = c.skill_expectation.intent.candidates;
          if (f.evidence.some(e => !snapshot.some(s =>
            "skill:" + s.name === e.id && s.scope === e.scope && s.version === e.version)))
            reasons.push("source identity mismatch");
          if (!reasons.length) reasons.push("phase or lookup evidence incomplete");
        }
        if (!reasons.length) reasons.push("reason not recorded");
        for (const reason of reasons) count(reason);
        return { ...f, reasons };
      });
      return {
        run: id,
        call: c.call,
        agent: c.agent,
        runtime: c.runtime,
        phase: c.phase,
        round: c.round,
        attempt: c.attempt,
        role: c.skill_expectation?.role,
        expected: c.skill_expectation?.groups,
        intent: c.skill_expectation?.intent,
        rules: c.skill_expectation?.version,
        at: c.skill_expectation?.at,
        request_sha256: c.request_sha256,
        incomplete: c.incomplete,
        lookupCoverage: c.runtime_lookups.coverage,
        sent,
        lookups,
        findings,
        gap,
      };
    },
  );
  const findings = cases.flatMap((c) => c.findings);
  function rate(error: string, modes: string[]) {
    const known = findings.filter((f) => modes.includes(f.mode) && f.result !== "unknown");
    const errors = known.filter((f) => f.result === error).length;
    return { errors, denominator: known.length, rate: known.length ? errors / known.length : null };
  }
  const gaps =
    records.reduce((n, r) => n + r.unreadable + Number(!r.rows.length), 0) + cases.filter((c) => c.gap).length;
  const known = findings.filter((f) => f.result !== "unknown").length;
  return {
    kind: "automatic-estimate",
    cases,
    missed: rate("missed", ["required"]),
    wrong_load: rate("wrong_load", ["forbidden", "deferred"]),
    unknownReasons,
    unknown: gaps + findings.length - known,
    coverage: findings.length + gaps ? known / (findings.length + gaps) : null,
    gaps: records
      .filter((r) => r.unreadable || !r.rows.length)
      .map((r) => ({ run: r.id, unreadable: r.unreadable, missing: !r.rows.length })),
  };
}
