import { authority, requirementState } from "./semantic-history.js";
import { testOnlyScope, implementationRequests, taskActions } from "./skill-intent.js";
import { intentProvenance, localSourceIdentity, semanticProvenance, validSemanticPlan } from "./intent-expectation.js";
import { z } from "zod";
import type { ContextCall, groupIntentTasks } from "./context-calls.js";

export const expectation = z.object({
  version: z.literal(1),
  intent: intentProvenance.optional(),
  semantic: semanticProvenance.optional(),
  role: z.string(),
  at: z.string(),
  groups: z.array(
    z.object({
      basis: z.string(),
      mode: z.enum(["required", "forbidden", "prohibited", "unrelated", "deferred", "optional", "unknown"]),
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

const negativeModes = ["forbidden", "prohibited", "unrelated", "deferred"];

/** through is the inclusive tool-event ordinal at the phase boundary.
 * Without a known end, absence is not proof of a miss. */
export function assessSkills(call: ContextCall, plan: Expected, boundary?: { closed: boolean; through: number }) {
  return plan.groups.map(skillAssessor(call, plan, boundary));
}

function skillAssessor(call: ContextCall, plan: Expected, boundary?: { closed: boolean; through: number }) {
  const intent = plan.intent;
  const semantic = plan.semantic;
  const bound = intent ?? semantic?.binding;
  const methods = new Map(semantic?.binding?.candidates.map(c => ["skill:" + c.name, c]));
  const invalid = semantic && (!validSemanticPlan(plan) || !call.call || !call.request_sha256);
  const events = call.runtime_lookups.events;
  const limit = boundary && Number.isSafeInteger(boundary.through) && boundary.through >= 0
    ? boundary.through : undefined;
  const placed = events.filter(e => !bound || (limit !== undefined && e.state === "resolved" &&
    e.completed !== null && e.completed <= limit && (e.started === null || e.started <= e.completed)));
  const reads = placed.flatMap(e => e.sources);
  const timed = new Set(placed.filter(e => e.started !== null && e.started >= 0 &&
    Number.isSafeInteger(e.started) && Number.isSafeInteger(e.completed)).flatMap(e => e.sources));
  const unplaced = bound && events.some(e => limit === undefined || e.completed === null ||
    (e.completed <= limit && (e.state !== "resolved" || (e.started !== null && e.started > e.completed))));
  const mismatch = bound && (bound.instanceId !== call.agent || bound.runtime !== call.runtime);
  const candidates = new Map(intent?.candidates.map(c => ["skill:" + c.name, c]));
  return (g: Group, index?: number) => {
    // Check the frozen obligation even when no receipt exists. A render pin
    // proves delivery, never that the capability was confirmed at the cutoff.
    const unsupported = intent && g.mode === "required" && g.ids.some(id => {
      const c = candidates.get(id);
      if (!c) return true;
      if (c.version !== null && !c.sourceIdentity) return false;
      const facts = intent.capabilities.filter(f => f.name === c.capability);
      const fact = facts.length === 1 ? facts[0] : undefined;
      return c.authorized !== true || !c.sourceIdentity ||
        c.sourceIdentity !== localSourceIdentity(intent.runtime, c.scope, c.name) ||
        intent.candidates.filter(other => other.name === c.name).length !== 1 ||
        fact?.state !== "confirmed" || fact.at > intent.cutoff || g.basis !== "capability " + fact.name;
    });
    const matches = (s: ContextCall["sources"][number] | (typeof reads)[number]) => {
      if (semantic) {
        const method = methods.get(s.id);
        if (!method || s.kind !== "skill" || method.scope !== s.scope) return false;
        if ("sent" in s && s.sent === "none" && !s.selected && !s.version) return true;
        if (!s.version || (method.version && method.version !== s.version)) return false;
        const pins = call.skill_plan?.filter(p => p.id === s.id) ?? [];
        const pin = pins.length === 1 ? pins[0] : undefined;
        if (pins.length && (!pin || pin.scope !== s.scope || pin.version !== s.version)) return false;
        if ("sent" in s) {
          if (!s.selected) return s.sent === "none";
          if (s.sent !== "none" && (!s.sent_sha256 || (pin && s.sent_sha256 !== pin.rendered_sha256))) return false;
        } else if (!timed.has(s) || !s.authorized) return false;
        // Unopened headers cannot attest a later revision. Require a unique
        // render pin for positive credit. Early forbidden loads still count.
        return !!method.version || !!pin?.rendered_sha256 ||
          negativeModes.includes(g.mode);
      }
      if (!intent) return true;
      const c = candidates.get(s.id);
      if (!c || c.scope !== s.scope) return false;
      if (c.version !== null) return c.version === s.version;
      if (g.mode === "required" && c.sourceIdentity && c.authorized === true &&
          c.sourceIdentity === localSourceIdentity(intent.runtime, c.scope, c.name)) {
        // The pre-request render pins the selected content, independently
        // of the frozen obligation. Never promote an unpinned later read.
        const pins = call.skill_plan?.filter(p => p.id === s.id && p.scope === s.scope);
        const pin = pins?.length === 1 ? pins[0] : undefined;
        if (s.kind !== "skill" || !pin?.version || !pin.rendered_sha256 ||
            pin.version !== s.version) return false;
        return "sent" in s
          ? s.selected && (s.sent === "none" || s.sent_sha256 === pin.rendered_sha256)
          : s.authorized && timed.has(s);
      }
      // Deferral applies to the local method regardless of its body revision.
      // Require a complete receipt, never backfill the pre-ranking snapshot.
      if (g.mode !== "deferred" || g.ids.length !== 1 || c.authorized !== true ||
          !["host", "project", "config"].includes(c.scope) ||
          intent.candidates.filter(other => other.name === c.name).length !== 1 ||
          s.kind !== "skill" || !s.version || !/^[a-f0-9]{64}$/.test(s.version)) return false;
      return "sent" in s
        ? s.selected && s.sent === "full" && !!s.sent_sha256 && /^[a-f0-9]{64}$/.test(s.sent_sha256)
        : s.authorized && s.returned === "full" && timed.has(s);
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
    // A reconciled Skill reached the agent, but the model did not choose it. Count its choice, not the repair.
    const repaired = loaded && !looked.length && sent.every((s) => s.sent === "none" || s.reconciled);
    const uncertain =
      (bound && (!boundary?.closed || limit === undefined || unplaced || offered.length !== sent.length ||
        observed.length !== looked.length || call.runtime_lookups.gaps.length > 0)) ||
      call.incomplete ||
      !call.request_sha256 ||
      call.runtime_lookups.coverage !== "reported" ||
      sent.some((s) => s.sent === "unknown") ||
      looked.some((s) => s.returned === "unknown") ||
      (loaded && !full && !partial);
    // An unindexed probe checks only delivery against the original inventory.
    // The receiving requirement has its own independently validated edge.
    const edge = index === undefined ? undefined : semantic?.lifecycle?.edges[index];
    const unresolved = index !== undefined && semantic?.lifecycle && g.mode === "required" && (!edge || edge.relation === "uncertain");
    const result: NonNullable<ContextCall["skill_assessment"]>[number]["result"] =
      invalid || mismatch || unsupported || unresolved || (intent && !call.request_sha256) || g.mode === "unknown"
        ? "unknown"
        : negativeModes.includes(g.mode) && loaded && !repaired
          ? "wrong_load"
          : g.mode === "required" && full && !repaired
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
  };
}
type RecordSet = { id: string; rows: ContextCall[]; unreadable: number };
type Task = NonNullable<ContextCall["skill_tasks"]>[number];
type Sample = { id: string; copies: ContextCall[]; boundaries?: Task[]; conflict?: boolean };

// context-calls initializes its schema with expectation. Inject its grouping
// function from the query layer to keep this module usable during initialization.
function samples(records: RecordSet[], group?: typeof groupIntentTasks) {
  const runs = new Map<string, Map<string, ContextCall[]>>();
  for (const { id, rows } of records) {
    const calls = runs.get(id) ?? new Map<string, ContextCall[]>();
    runs.set(id, calls);
    for (const row of rows) {
      if (row.purpose !== "wake" && !(row.purpose === "review" && (row.skill_expectation || row.skill_tasks))) continue;
      const copies = calls.get(row.call);
      if (copies) copies.push(row);
      else calls.set(row.call, [row]);
    }
  }
  const result: Sample[] = [];
  for (const [id, calls] of runs) {
    const structured: ContextCall[] = [];
    const conflicts = new Set<string>();
    const owners = new Map<string, Map<Expected, ContextCall>>();
    for (const [call, copies] of calls) {
      if (!copies.some(c => c.skill_tasks?.length)) {
        result.push({ id, copies });
        continue;
      }
      // Even a disputed replay may contain an additional task. Account for
      // all affected bindings, without using any of them as proof of success.
      const distinct = copies.length === 1 ? copies : [...new Map(copies.map(c => [JSON.stringify(c), c])).values()];
      if (distinct.length > 1) conflicts.add(call);
      for (const row of distinct) {
        structured.push(row);
        for (const task of row.skill_tasks ?? []) {
          const plans = owners.get(call) ?? new Map<Expected, ContextCall>();
          plans.set(task.plan, row);
          owners.set(call, plans);
          const intent = task.plan.intent ?? task.plan.semantic?.binding;
          if (!intent || intent.runId !== id || intent.instanceId !== row.agent || intent.runtime !== row.runtime)
            result.push({
              id, copies: [{ ...row, skill_expectation: task.plan, skill_assessment: task.assessment }],
              boundaries: [task], conflict: conflicts.has(call),
            });
        }
      }
    }
    if (!structured.length) continue;
    const groups = (group ?? localGroups)(id, structured);
    for (const task of groups.tasks) {
      result.push({
        id, boundaries: task.calls,
        conflict: task.conflict || task.calls.some(t => conflicts.has(t.call)),
        copies: task.calls.map(t => ({
          ...owners.get(t.call)!.get(t.plan)!, skill_expectation: t.plan, skill_assessment: t.assessment,
        })),
      });
    }
  }
  return result;
}

// Standalone scoring of in-memory fixtures has no context reader. Group
// identical snapshots conservatively and never promote a changed plan.
function localGroups(id: string, rows: ContextCall[]) {
  type Entry = { calls: (Task & {call: string})[]; conflict: boolean };
  const tasks = new Map<string, Entry>();
  for (const row of rows) {
    for (const task of row.skill_tasks ?? []) {
      const i = task.plan.intent ?? task.plan.semantic?.binding;
      if (!i || i.runId !== id || i.instanceId !== row.agent || i.runtime !== row.runtime) continue;
      const key = JSON.stringify([i.taskId, i.instanceId, i.unitId, i.phase, i.revision, task.plan.semantic?.lifecycle ? task.plan.semantic.proof : "fingerprint" in i ? i.fingerprint : i.digest, i.runtime, i.cutoff]);
      const entry = tasks.get(key) ?? { calls: [], conflict: false };
      const previous = entry.calls.find(c => c.call === row.call);
      const next = { call: row.call, ...task };
      if (!previous) entry.calls.push(next);
      else if (JSON.stringify(previous) !== JSON.stringify(next)) entry.conflict = true;
      tasks.set(key, entry);
    }
  }
  return { tasks: [...tasks.values()] };
}

type Need = NonNullable<NonNullable<Expected["semantic"]>["needs"]>[number];
function sameNeed(a: Need, b: Need) {
  return !!a && !!b && a.kind === b.kind && a.ref === b.ref && a.from === b.from && a.to === b.to;
}
// A different kind at a separate passage is independent evidence. Either
// signal alone may be the same requirement described or quoted differently.
function distinctNeeds(a: Need, b: Need) {
  return !!a && !!b && a.kind !== b.kind && (a.ref !== b.ref || a.to <= b.from || b.to <= a.from);
}

export function dailySkills(records: RecordSet[], groupTasks?: typeof groupIntentTasks, sharedOwners?: WeakMap<object, string[]>) {
  const groupKey = (g: { mode: string; basis: string; ids: string[] }) =>
    JSON.stringify([g.mode, g.basis, [...g.ids].sort()]);
  // A repeated evaluation may explain the same decision differently. Identify
  // semantic groups by methods and verified need, never by their explanation.
  function identities(plan: Expected | undefined) {
    const needs = new Map(plan?.groups.map((g, i) => [groupKey(g), plan.semantic?.needs?.[i] ?? null]));
    return (g: { mode: string; basis: string; ids: string[] }) => {
      const key = groupKey(g);
      return plan?.semantic && !plan.semantic.lifecycle && needs.has(key)
        ? JSON.stringify([g.mode, [...g.ids].sort(), needs.get(key)]) : key;
    };
  }
  // Count each reason once per unknown finding. Multiple causes can coexist.
  const unknownReasons: Record<string, number> = {};
  function count(reason: string, n = 1) {
    unknownReasons[reason] = (unknownReasons[reason] ?? 0) + n;
  }
  for (const r of records) {
    if (r.unreadable) count("unreadable record", r.unreadable);
    if (!r.rows.length) count("missing records");
  }
  const usage = new Map<string, NonNullable<Expected["semantic"]>["receipts"][number]>();
  const disputed = new Set<string>();
  const snapshots = new Map<string, string | undefined>();
  for (const {rows} of records) for (const row of rows) {
    for (const task of row.skill_tasks ?? []) for (const receipt of task.plan.semantic?.receipts ?? []) {
      const previous = usage.get(receipt.callId);
      const snapshot = task.plan.semantic?.binding?.digest;
      if (previous && (snapshots.get(receipt.callId) !== snapshot ||
          JSON.stringify(previous) !== JSON.stringify(receipt))) disputed.add(receipt.callId);
      else {
        usage.set(receipt.callId, receipt);
        snapshots.set(receipt.callId, snapshot);
      }
    }
  }
  for (const id of disputed) usage.delete(id);
  type Semantic = NonNullable<Expected["semantic"]>;
  const attempts = new Map<Semantic, { row: ContextCall; task: Task }[]>();
  const cases = samples(records, groupTasks).map(
    ({ id, copies, boundaries, conflict }) => {
      const c = copies[0]!;
      const groups = c.skill_expectation?.groups ?? [];
      const planKey = (plan: Expected) => JSON.stringify(plan.groups.map(identities(plan)).sort());
      let gap: string | undefined;
      if (conflict) gap = "conflicting call records";
      else if (copies.some(row => {
        const plan = row.skill_expectation;
        const b = plan?.semantic?.binding;
        return plan?.semantic && (!boundaries || !validSemanticPlan(plan) || !b || plan.semantic.receipts.some(r => disputed.has(r.callId)) ||
          b.runId !== id || b.instanceId !== row.agent || b.runtime !== row.runtime);
      })) gap = "invalid or missing independent evidence";
      else if (boundaries && !c.skill_expectation?.intent && !c.skill_expectation?.semantic) gap = "missing intent binding";
      else if (copies.some(row => !row.skill_expectation)) gap = "missing expectations";
      else if (copies.some(row => row.skill_expectation?.intent && (
        row.skill_expectation.intent.runId !== id || row.skill_expectation.intent.instanceId !== row.agent ||
        row.skill_expectation.intent.runtime !== row.runtime))) gap = "intent binding mismatch";
      else if (copies.some(row => row !== c && (row.skill_expectation!.role !== c.skill_expectation!.role ||
        planKey(row.skill_expectation!) !== planKey(c.skill_expectation!) ||
        JSON.stringify(row.skill_expectation!.semantic?.binding) !== JSON.stringify(c.skill_expectation?.semantic?.binding) ||
        JSON.stringify(row.skill_expectation!.intent) !== JSON.stringify(c.skill_expectation?.intent))))
        gap = "conflicting expectations";
      else if (!groups.length || copies.every(row => !row.skill_assessment?.length)) gap = "no assessable candidates";
      if (gap) count(gap);
      else if (c.skill_expectation?.semantic && boundaries) {
        attempts.set(c.skill_expectation.semantic, boundaries.map((task, i) => ({ row: copies[i]!, task })));
      }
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
        const identity = identities(row.skill_expectation);
        for (const item of row.skill_assessment ?? []) {
          const key = identity(item);
          const items = index.get(key);
          if (items) items.push(item);
          else index.set(key, [item]);
        }
        return index;
      });
      const identity = identities(c.skill_expectation);
      const findings = (gap ? [] : groups).map((group) => {
        const key = identity(group);
        const matches = assessments.flatMap(index => index.get(key) ?? []);
        const f = matches[0];
        function unknown(reason: string) {
          return { ...group, actual: "unknown", result: "unknown" as const, evidence: [], reasons: [reason] };
        }
        if (!f || assessments.some(index => !index.has(key))) return unknown("missing assessment");
        if (boundaries) {
          if (assessments.some(index => index.get(key)?.length !== 1)) return unknown("duplicate assessment");
          // A witnessed violation survives later retries. Otherwise incomplete
          // attempts cannot prove absence. A phase needs only one full delivery.
          const wrong = matches.find(item => item.result === "wrong_load");
          if (wrong?.evidence.some(e => group.ids.includes(e.id)))
            return { ...wrong, mode: group.mode, evidenceCall: copies[matches.indexOf(wrong)]!.call, reasons: [] };
          if (boundaries.some(b => !b.closed)) return unknown("phase not closed");
          const lifecycle = c.skill_expectation?.semantic?.lifecycle;
          const full = matches.find((item, i) => item.result === "satisfied" &&
            (!lifecycle || (!copies[i]!.incomplete && copies[i]!.request_sha256 && item.evidence.some(e => group.ids.includes(e.id)))));
          if (!lifecycle || !full) {
            if (copies.some(row => row.runtime_lookups.coverage !== "reported" || row.runtime_lookups.gaps.length))
              return unknown("lookup coverage not reported");
            if (copies.some(row => row.incomplete || !row.request_sha256)) return unknown("incomplete call");
            if (matches.some(item => item.result === "unknown") && matches.length > 1)
              return unknown("incomplete phase evidence");
          }
          if (full?.evidence.some(e => group.ids.includes(e.id)))
            return { ...full, mode: group.mode, evidenceCall: copies[matches.indexOf(full)]!.call, reasons: [] };
        }
        if (matches.some(item => item.result !== f.result)) return unknown("conflicting assessments");
        if ((f.result === "satisfied" || f.result === "wrong_load") &&
            matches.some(item => !item.evidence.some(e => group.ids.includes(e.id))))
          return unknown("missing load evidence");
        const reasons: string[] = [];
        if (f.result !== "unknown") return { ...f, mode: group.mode, reasons };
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
          const { candidates, runtime } = c.skill_expectation.intent;
          for (const e of f.evidence) {
            const source = candidates.find(s => "skill:" + s.name === e.id && s.scope === e.scope);
            if (!source || (source.version !== e.version && !(source.version === null &&
                source.sourceIdentity && source.sourceIdentity === localSourceIdentity(runtime, source.scope, source.name)))) {
              reasons.push("source identity mismatch");
              break;
            }
          }
          if (!reasons.length) reasons.push("phase or lookup evidence incomplete");
        }
        if (c.skill_expectation?.semantic && !reasons.length) reasons.push("incomplete semantic delivery evidence");
        if (!reasons.length) reasons.push("reason not recorded");
        return { ...f, mode: group.mode, reasons };
      });
      return {
        calls: boundaries?.map(({ closed, through, plan, assessment }, n) => {
          const row = copies[n]!;
          return {
            call: row.call, recordedAt: row.at, at: plan.at, closed, through, assessment,
            semanticCalls: plan.semantic?.receipts.map(r => r.callId),
            round: row.round, attempt: row.attempt, phase: row.phase, request_sha256: row.request_sha256,
            incomplete: row.incomplete, lookupCoverage: row.runtime_lookups.coverage,
            sent: row.sources.filter(s => s.id.startsWith("skill:"))
              .map(({ id, scope, version, selected, sent }) => ({ id, scope, version, selected, sent })),
            lookups: row.runtime_lookups.events.map(({ started, completed, state, sources }) =>
              ({ started, completed, state, sources: sources.filter(s => s.id.startsWith("skill:")) })),
          };
        }),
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
        semantic: c.skill_expectation?.semantic,
        origin: c.skill_expectation?.semantic
          ? gap ? "unverified" : "independent-evaluation"
          : "legacy",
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
  // Discovery can append candidates several times before one prompt. Keep
  // each snapshot and its receipts, but score shared obligations once.
  // A retry may only repeat one inventory. Preserve witnessed violations,
  // uncertainty and successful delivery in the same order as phase scoring.
  type Finding = (typeof cases)[number]["findings"][number];
  type Obligation = { finding: Finding; need: Need; ids: string };
  type Inventory = { candidates: string[]; names: Set<string>; obligations: Obligation[] };
  const priority = { wrong_load: 3, unknown: 2, satisfied: 1, missed: 0, allowed: 0 };
  const parents = new Map<Finding, Finding>();
  function root(f: Finding): Finding {
    const parent = parents.get(f);
    return parent ? root(parent) : f;
  }
  const extended = new Set<Finding>();
  const unresolved = new Map<Finding, string>();
  const alternatives = new Map<Finding, Set<Finding>>();
  const conflicts: Finding[] = [];
  function reconcile(small: Inventory, large: Inventory) {
    const open = new Set(large.obligations);
    const rest = new Set(small.obligations);
    function join(match: (s: Obligation, l: Obligation) => unknown) {
      for (const s of [...rest]) {
        const [l, ...others] = [...open].filter(o => s.finding.mode === o.finding.mode && match(s, o));
        // More than one counterpart on either side identifies nothing.
        if (!l || others.length || [...rest].some(o => o !== s && o.finding.mode === l.finding.mode && match(o, l))) continue;
        rest.delete(s);
        open.delete(l);
        extended.add(s.finding);
        const projected = l.finding.ids.filter(id => small.names.has(id));
        if (s.finding.result !== l.finding.result &&
            JSON.stringify(projected.sort()) !== s.ids) conflicts.push(s.finding);
        const [from, to] = [root(s.finding), root(l.finding)];
        if (from !== to) parents.set(to, from);
      }
    }
    // Explanations and citations never identify an obligation. The verified
    // passage does. Without one, only the same whole group can be repeated.
    join((s, l) => s.ids === l.ids && (s.finding.mode !== "required" || (s.need && sameNeed(s.need, l.need))));
    join((s, l) => s.need && sameNeed(s.need, l.need));
    join((s, l) => s.ids === l.ids && (!s.need || !l.need));
    for (const s of rest) {
      if (s.finding.mode !== "required") continue;
      const rivals = [...open].filter(l => l.finding.mode === "required" &&
        !distinctNeeds(s.need, l.need));
      if (rivals.length) {
        unresolved.set(s.finding,
          !s.need || rivals.some(l => !l.need) ? "missing requirement evidence" : "requirement identity unconfirmed");
        if (s.finding.result === "satisfied") {
          const targets = alternatives.get(s.finding) ?? new Set<Finding>();
          for (const l of rivals) if (l.finding.result === "missed") targets.add(l.finding);
          alternatives.set(s.finding, targets);
        }
      }
    }
  }
  const seen = new Map<string, Inventory[]>();
  for (const item of cases) {
    const binding = item.semantic?.binding;
    if (binding && !item.semantic?.lifecycle && item.calls && !item.gap) {
      const { digest: _digest, candidates, ...unit } = binding;
      const current: Inventory = {
        candidates: candidates.map(c => JSON.stringify(c)),
        names: new Set(candidates.map(c => "skill:" + c.name)),
        obligations: item.findings.flatMap((finding, i) => finding.ids.length ? [{
          finding, need: item.semantic?.needs?.[i] ?? null, ids: JSON.stringify([...finding.ids].sort()),
        }] : []),
      };
      const overlaps = new Set<Inventory>();
      for (const { call } of item.calls) {
        const key = JSON.stringify([call, unit]);
        const prior = seen.get(key) ?? [];
        for (const other of prior) overlaps.add(other);
        prior.push(current);
        seen.set(key, prior);
      }
      for (const other of overlaps) {
        // Same authorized prefix in either order, including source, version
        // and description digest. Different inventories aren't retries.
        const [small, large] = other.candidates.length < candidates.length ? [other, current] : [current, other];
        if (small.candidates.length < large.candidates.length &&
            small.candidates.every((value, i) => value === large.candidates[i])) reconcile(small, large);
      }
    }
  }
  // Lifecycle plans are independent frozen observations. Replay their
  // evaluation chain in dependency order, irrespective of log/plan order.
  // Only an explicit continuation joins required observations. Nonrequired
  // findings are per-method policy checks on the same evidence.
  const states = new Map<string, ReturnType<typeof requirementState>>();
  type Observation = { finding: Finding; sources: number; history: Set<Semantic> };
  const observed = new Map<string, Observation>();
  const refined = new Set<Finding>();
  const confirmed = new Set<Finding>();
  const pending = new Set<Finding>();
  const probes = new Map<Task, ReturnType<typeof skillAssessor>>();
  function creditPrior(history: Set<Semantic>, child: Semantic, finding: Finding) {
    if (finding.result === "satisfied") return;
    const methods = child.binding!.candidates.filter(c => finding.ids.includes("skill:" + c.name));
    let incomplete = false;
    for (const prior of history) {
      // Match delivery eligibility only after validating the split. A full
      // parent group may have been satisfied by just one of its alternatives.
      const ids = methods.filter(c => prior.binding!.candidates.some(p =>
        p.name === c.name && p.scope === c.scope && p.source === c.source &&
        p.version === c.version && p.digest === c.digest)).map(c => "skill:" + c.name);
      if (!ids.length) continue;
      for (const { row, task } of attempts.get(prior) ?? []) {
        if (!task.closed || row.incomplete || !row.request_sha256) {
          incomplete = true;
          continue;
        }
        const assess = probes.get(task) ?? skillAssessor(row, task.plan, task);
        probes.set(task, assess);
        const receipt = assess({ ...finding, ids });
        if (receipt.result === "satisfied") {
          Object.assign(finding, { actual: receipt.actual, result: receipt.result,
            evidence: receipt.evidence, evidenceCall: row.call, reasons: [] });
          return;
        }
        if (receipt.result === "unknown") incomplete = true;
      }
    }
    if (incomplete && finding.result === "missed")
      Object.assign(finding, { result: "unknown", reasons: ["incomplete phase evidence"] });
  }
  const current = cases.filter(c => c.semantic?.lifecycle && !c.gap)
    .sort((a,b) => a.semantic!.lifecycle!.depth - b.semantic!.lifecycle!.depth);
  for (const item of current) {
    const s = item.semantic!;
    const b = s.binding!;
    const scope = authority(b);
    const state = states.get(scope) ?? requirementState();
    states.set(scope,state);
    const prior = new Map(state.active);
    const origins = state.append(s);
    const open = item.calls?.some(call => !call.closed);
    item.findings.forEach((finding,i) => {
      const edge = s.lifecycle!.edges[i];
      const method = b.candidates.find(c => "skill:" + c.name === finding.ids[0]);
      const key = finding.mode === "required" ? origins?.get(i)
        : JSON.stringify([scope,b.sources,finding.mode,method?.source,method?.name,method?.scope,method?.version,method?.digest]);
      if (!key) {
        Object.assign(finding,{result:"unknown", reasons:["requirement identity unconfirmed"]});
        return;
      }
      const other = observed.get(key);
      const history = other?.history ?? new Set<Semantic>();
      if (edge?.relation === "split" && edge.prior) {
        const parent = prior.get(edge.prior);
        const coarse = parent && observed.get(parent.origin);
        // append verified the authority and immutable, append-only source
        // prefix. Equal lengths therefore mean identical frozen evidence,
        // measured from the origin even after intervening continuations.
        if (coarse && coarse.sources === b.sources.length) {
          refined.add(root(coarse.finding));
          for (const entry of coarse.history) history.add(entry);
          if (!open) creditPrior(history, s, finding);
        }
      }
      if (finding.mode === "required") {
        history.add(s);
        if (open) pending.add(finding);
        if (finding.result === "satisfied") confirmed.add(finding);
      }
      if (other) parents.set(finding, root(other.finding));
      else observed.set(key, { finding, sources: b.sources.length, history });
    });
  }
  // Attribute only after validating the independent plans and replaying their
  // requirement chains. A phase-level success cannot lend credit to a retry.
  const owners = new Map<string, Set<string>>();
  function sharedKey(row: ContextCall, plan: Expected, id: string) {
    const b = plan.semantic!.binding!;
    const method = b.candidates.find(c => "skill:" + c.name === id);
    const sent = row.sources.filter(s => s.id === id);
    const pins = row.skill_plan?.filter(p => p.id === id) ?? [];
    const source = sent[0];
    if (!method || !source || sent.length !== 1 || !source.selected || source.sent !== "full" ||
        source.kind !== "skill" || source.scope !== method.scope || !source.version || !source.sent_sha256 ||
        (method.version && source.version !== method.version) ||
        row.runtime_lookups.events.some(e => e.sources.some(s => s.id === id))) return;
    if (pins.length !== 1 || pins[0]!.version !== source.version || pins[0]!.scope !== source.scope ||
        pins[0]!.rendered_sha256 !== source.sent_sha256) return;
    // A Solo wake can explicitly co-dispatch edit and test. Keep the
    // per-unit lifecycle phase intact and match the physical call here.
    return JSON.stringify([b.runId, row.call, row.request_sha256, b.revision, b.instanceId, b.runtime,
      b.role, row.phase, b.cutoff, b.sharedAuthority, b.sources.filter(s => s.kind !== "dispatch"),
      id, method.scope, method.source, method.digest, method.version, source.version, source.sent_sha256]);
  }
  for (const item of cases) {
    const semantic = item.semantic;
    if (!semantic || item.gap) continue;
    for (const { row, task } of attempts.get(semantic) ?? []) {
      for (const finding of item.findings) {
        if (finding.mode !== "required" || (semantic.lifecycle && !confirmed.has(finding) && !pending.has(finding))) continue;
        if (task.closed && !task.assessment.some(a => a.mode === "required" &&
          a.basis === finding.basis && a.result === "satisfied" && a.actual === "full")) continue;
        for (const id of finding.ids) {
          const key = sharedKey(row, task.plan, id);
          if (!key) continue;
          const units = owners.get(key) ?? new Set<string>();
          units.add(semantic.binding!.unitId);
          owners.set(key, units);
        }
      }
    }
  }
  for (const item of cases) {
    const semantic = item.semantic;
    if (!semantic || item.gap) continue;
    const b = semantic.binding!;
    for (const finding of item.findings) {
      const legacy = finding.mode === "forbidden" && !b.sharedAuthority;
      if (finding.result !== "wrong_load" || (finding.mode !== "unrelated" && !legacy)) continue;
      const id = finding.ids[0]!;
      const calls = attempts.get(semantic) ?? [];
      const violations = calls.filter(({ task }) => task.assessment.some(a =>
        a.mode === finding.mode && a.result === "wrong_load" && a.ids.includes(id)));
      const sharedUnits = sharedOwners && new Set<string>();
      if (!violations.length || !violations.every(({ row, task }) => {
        const key = sharedKey(row, task.plan, id);
        const units = key && owners.get(key);
        if (sharedUnits && units) for (const unit of units) if (unit !== b.unitId) sharedUnits.add(unit);
        return units && (units.size > 1 || !units.has(b.unitId));
      })) continue;
      const uncertain = finding.mode === "forbidden" ? "legacy forbidden: prohibition or unrelated shared skill"
        : !b.sharedAuthority ? "shared authority unconfirmed"
        : calls.some(({ row, task }) => !task.closed || row.incomplete || !row.request_sha256 ||
            row.runtime_lookups.coverage !== "reported" || row.runtime_lookups.gaps.length ||
            task.assessment.some(a => a.ids.includes(id) && a.result === "unknown"))
          ? "incomplete shared skill evidence" : null;
      Object.assign(finding, uncertain ? { result: "unknown", reasons: [uncertain] }
        : { result: "allowed", shared: true });
      if (!uncertain && sharedUnits) sharedOwners?.set(finding, [...sharedUnits].sort());
    }
  }
  const verified = new Map<Finding, string>();
  for (const { obligations } of [...seen.values()].flat())
    for (const { finding, need } of obligations) if (need) verified.set(finding, JSON.stringify(need));
  const components = new Map<Finding, Finding[]>();
  for (const { findings } of cases) for (const finding of findings) {
    const members = components.get(root(finding));
    if (members) members.push(finding);
    else components.set(root(finding), [finding]);
  }
  const explained = new Map<Finding, string>();
  for (const [source, targets] of alternatives) {
    if (extended.has(source)) continue;
    for (const target of targets) explained.set(root(target), unresolved.get(source)!);
  }
  const duplicates = new Set<Finding>();
  for (const members of components.values()) {
    // Require closure first. A gap in a closed retry cannot negate a
    // verified delivery for this ID.
    const best = members.find(f => pending.has(f)) ?? members.find(f => confirmed.has(f)) ??
      members.reduce((a, b) => priority[b.result] > priority[a.result] ||
      (priority[b.result] === priority[a.result] && b.ids.length > a.ids.length) ? b : a);
    for (const member of members) if (member !== best) duplicates.add(member);
    // A later inventory that restates the obligation settles its identity.
    const open = members.find(f => unresolved.has(f) && !extended.has(f));
    // Stages without evidence must not bridge different verified needs.
    const needs = new Set(members.flatMap(f => verified.get(f) ?? []));
    const reason = open ? unresolved.get(open)
      : needs.size > 1 || members.some(f => conflicts.includes(f)) ? "conflicting requirement evidence"
      : best.result === "missed" ? explained.get(root(best)) : undefined;
    if (reason && best.result !== "unknown") Object.assign(best, { result: "unknown", reasons: [reason] });
  }
  for (const item of cases) {
    item.findings = item.findings.filter(finding => !duplicates.has(finding) && !refined.has(root(finding)));
    for (const finding of item.findings) for (const reason of finding.reasons) count(reason);
  }
  const findings = cases.flatMap((c) => c.findings);
  const gaps =
    records.reduce((n, r) => n + r.unreadable + Number(!r.rows.length), 0) + cases.filter((c) => c.gap).length;
  return {
    kind: "automatic-estimate",
    semanticUsage: [...usage.values()],
    disputedSemanticCalls: disputed.size,
    cases,
    ...skillMetrics(findings, gaps),
    unknownReasons,
    gaps: records
      .filter((r) => r.unreadable || !r.rows.length)
      .map((r) => ({ run: r.id, unreadable: r.unreadable, missing: !r.rows.length })),
  };
}

export function skillMetricIncludes(metric: "missed" | "wrong_load", mode: string) {
  return metric === "missed" ? mode === "required" : negativeModes.includes(mode);
}

/** Keep offline cohort comparisons on the same denominators as eval context. */
export function skillMetrics(findings: readonly {mode: string; result: string}[], gaps = 0) {
  function rate(error: "missed" | "wrong_load") {
    const known = findings.filter((f) => skillMetricIncludes(error, f.mode) && f.result !== "unknown");
    const errors = known.filter((f) => f.result === error).length;
    return { errors, denominator: known.length, rate: known.length ? errors / known.length : null };
  }
  const known = findings.filter((f) => f.result !== "unknown").length;
  return {
    missed: rate("missed"),
    wrong_load: rate("wrong_load"),
    unknown: gaps + findings.length - known,
    coverage: findings.length + gaps ? known / (findings.length + gaps) : null,
  };
}
