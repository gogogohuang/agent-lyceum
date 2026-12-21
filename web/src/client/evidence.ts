type Guard<T> = (value: unknown) => value is T;
type Shape = Record<string, Guard<unknown>>;
type Result<S extends Shape> = { [K in keyof S]: S[K] extends Guard<infer V> ? V : never };

function object<S extends Shape, O extends Shape = {}>(fields: S, optional?: O): Guard<Result<S> & Partial<Result<O>>> {
  const allowed = { ...fields, ...optional };
  return (value): value is Result<S> & Partial<Result<O>> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const data = value as Record<string, unknown>;
    return Object.keys(fields).every(key => Object.hasOwn(data, key)) &&
      Object.keys(data).every(key => Object.hasOwn(allowed, key) && allowed[key]!(data[key]));
  };
}

function oneOf<const T extends readonly (string | number | null)[]>(...values: T): Guard<T[number]> {
  return (x): x is T[number] => values.some(value => value === x);
}

function list<T>(guard: Guard<T>): Guard<T[]> {
  return (x): x is T[] => Array.isArray(x) && x.every(guard);
}

const text = (x: unknown): x is string => typeof x === "string" && x.trim() !== "";
const logical = (x: unknown): x is string => text(x) && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(x);
const nullable = (x: unknown): x is string | null => x === null || text(x);
const bool = (x: unknown): x is boolean => typeof x === "boolean";
const positive = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const digest = (x: unknown): x is string => text(x) && /^[a-f0-9]{64}$/i.test(x);
const sha = (x: unknown): x is string => digest(x) || (text(x) && /^[a-f0-9]{40}$/i.test(x));
const unique = (xs: string[]) => new Set(xs).size === xs.length;
const status = oneOf("PASS", "FAIL", "BLOCKED", "NOT RUN");
const target = { version: oneOf(1), project: text, run: text };
const actions = { blockers: list(text), canResume: bool, canReverify: bool };
const legacy = object({ ...target, kind: oneOf("legacy") });
const blocked = object({ ...target, ...actions, kind: oneOf("blocked") });
const event = object({ seq: positive, stage: text, status, rowIds: list(text) }, { reason: text });
const row = object({
  id: logical, label: text, required: bool, kind: oneOf("ac", "check"), bindingId: digest,
  method: oneOf("command", "observation"), expected: nullable, actual: nullable, status,
  ref: (x: unknown): x is string | null => x === null || logical(x),
}, { reason: text, checkId: logical });

const matrix = object({
  ...target, ...actions, kind: oneOf("matrix"), freshness: oneOf("current", "stale"),
  snapshotId: text, epoch: positive, bindingId: digest, sourceSha: sha, scope: list(text),
  requirementsDigest: digest, dependenciesDigest: digest, environmentDigest: digest, fixturesDigest: digest,
  taskOutcome: oneOf(null, "completed", "partial", "blocked", "failed"), mandatory: status,
  review: object({ required: bool, completed: bool, verdict: oneOf(null, "pass", "fail", "changes_requested"), approved: bool }),
  delivery: object({ repo: nullable, ref: nullable, sha: (x: unknown): x is string | null => x === null || sha(x),
    observed: bool, eligible: bool }),
  timeline: list(event), rows: list(row),
});

type Parsed<G> = G extends Guard<infer T> ? T : never;
type Matrix = Parsed<typeof matrix>;
export type EvidenceView = Parsed<typeof legacy | typeof blocked> | Matrix;

function validCheckLink(r: Matrix["rows"][number], checks: Set<string>) {
  if (r.method === "observation") return r.kind === "ac" && r.checkId === undefined;
  if (r.checkId !== undefined) return r.kind === "check" ? r.checkId === r.id : checks.has(r.checkId);
  // The evaluator omits checkId when emitting a missing check placeholder.
  return r.kind === "check" && r.status === "BLOCKED" &&
    r.expected === null && r.actual === null && r.ref === null;
}

function validRows(view: Matrix) {
  const ids = new Set(view.rows.map(r => r.id));
  if (!ids.size || ids.size !== view.rows.length) return false;
  let previous = 0;
  for (const item of view.timeline) {
    if (item.seq <= previous || !unique(item.rowIds) || !item.rowIds.every(id => ids.has(id))) return false;
    previous = item.seq;
  }
  const checks = new Set(view.rows.filter(r => r.kind === "check").map(r => r.id));
  return view.rows.every(r => {
    if (r.bindingId !== view.bindingId) return false;
    if (r.required && view.mandatory === "PASS" && r.status !== "PASS") return false;
    if (!validCheckLink(r, checks)) return false;
    if ([r.expected, r.actual, r.ref].includes(null)) {
      return !!r.reason && (r.status === "BLOCKED" || r.status === "NOT RUN");
    }
    return true;
  });
}

function consistent(view: Matrix) {
  const { review, delivery, mandatory, blockers } = view;
  if (review.completed !== (review.verdict !== null)) return false;
  if (review.approved && review.verdict !== "pass") return false;
  if (view.freshness === "stale") {
    return mandatory === "BLOCKED" && blockers.length > 0 && !review.approved && !delivery.eligible && !view.canResume;
  }
  if (!delivery.eligible) return true;
  return delivery.observed && delivery.repo !== null && delivery.ref !== null && delivery.sha === view.sourceSha &&
    view.taskOutcome === "completed" && mandatory === "PASS" && blockers.length === 0 &&
    (review.approved || (!review.required && review.verdict === null)) && !view.canResume;
}

export function parseEvidence(input: unknown, project: string, run: string): EvidenceView {
  if (legacy(input) || blocked(input) || matrix(input)) {
    if (input.project !== project || input.run !== run) throw Error("驗證目標不符");
    if (input.kind === "legacy") return input;
    if (input.kind === "blocked") {
      if (!input.canResume && input.blockers.length) return input;
    } else if (input.scope.length && unique(input.scope) && validRows(input) && consistent(input)) {
      return input;
    }
  }
  throw Error("驗證資料格式或內容不符");
}

export function selectRows(view: Matrix, seq: number | null = null) {
  if (seq === null) return view.rows;
  const ids = new Set(view.timeline.find(item => item.seq === seq)?.rowIds);
  return view.rows.filter(r => ids.has(r.id));
}
