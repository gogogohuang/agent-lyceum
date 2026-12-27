import { createHash } from "node:crypto";
import { z } from "zod";

const text = z.string().refine(s => s.trim().length > 0);
const id = text.refine(s => s.trim() === s && !/\s/u.test(s));
const tick = z.number().int().nonnegative();
const revision = tick.positive();
const action = z.enum(["write-product", "write-test", "verify", "read"]);
const unique = (values: readonly unknown[]) => new Set(values).size === values.length;
const ids = z.array(id).refine(unique);
const relative = text.refine(s =>
  !s.includes("\\") && !s.includes("\0") && !/^[A-Za-z]:/.test(s) &&
  s.split("/").every(part => part && part !== "." && part !== "..")
);
const source = { id, version: text };
const limits = { readOnly: z.boolean(), deny: z.array(action).refine(unique) };
const pathRule = z.strictObject({
  id, sourceId: id, value: relative, kind: z.enum(["literal", "directory", "glob"]),
});
const capability = z.strictObject({
  name: text, state: z.enum(["confirmed", "unconfirmed"]), sourceId: id, at: tick,
});
const work = z.strictObject({
  id, sourceId: id, role: id, phase: id, action, pathIds: ids, capabilities: z.array(capability),
});
const original = z.strictObject({
  request: text, clarifications: z.array(text), assumptions: z.array(text),
  sources: z.array(text).min(1).refine(unique),
  allow: z.array(relative).refine(unique), exclude: z.array(relative).refine(unique),
  criteria: z.array(z.strictObject({ id, expected: text })).min(1).refine(cs => unique(cs.map(c => c.id))),
});
const structured = original.extend({
  contract: z.strictObject({
    version: z.literal(1), revision, ...limits,
    sources: z.array(z.strictObject({ ...source, quote: text })).min(1),
    paths: z.array(pathRule), units: z.array(work).min(1),
  }),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const authority = z.strictObject({
  fingerprint: digest.optional(),
  targets: z.array(z.strictObject({
    unitId: id, pathId: id, action, sourceId: id, version: text, quote: text,
  })).optional(),
  revision, at: tick, ...limits,
  sources: z.array(z.strictObject({ ...source, text })).min(1),
});
const reference = z.strictObject({ revision, unitId: id, pathIds: ids });
const assignment = reference.extend({
  fingerprint: digest, at: tick,
  runId: id, instanceId: id, taskId: id, role: id, phase: id, readOnly: z.boolean(),
});

type Frozen<T> = { readonly [K in keyof T]: Frozen<T[K]> };
export type IntentContract = Frozen<z.infer<typeof structured>>;
export type IntentReference = Frozen<z.infer<typeof reference>>;
export type IntentBinding = Frozen<z.infer<typeof assignment>>;
export type IntentRoot = {
  readonly kind: "root";
  readonly intent: IntentContract;
  readonly fingerprint: string;
  readonly at: number;
};
/** Supplied by the Host from independent snapshots, never by a dispatch message.
 * at is a monotonic evidence cutoff shared by the Host and runtime.
 * For reload only, pin the previously admitted fingerprint from trusted storage. */
export type IntentAuthority = Frozen<z.infer<typeof authority>> & { readonly previous?: IntentRoot };

const admitted = new WeakSet<IntentRoot>();
const invalid = Object.freeze({ kind: "invalid" } as const);
const legacy = Object.freeze({ kind: "legacy" } as const);
type Parsed = IntentRoot | typeof invalid | typeof legacy;

function freeze<T>(value: T): Frozen<T> {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as Frozen<T>;
}

// Same canonical JSON as skills/lyceum/scripts/intent.mjs, including the extension.
function fingerprint(intent: IntentContract): string {
  const json = JSON.stringify(intent, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]))
      : v,
  );
  return createHash("sha256").update(json).digest("hex");
}

const subset = (a: readonly string[], b: readonly string[]) => a.every(x => b.includes(x));
const writes = (a: string) => a === "write-product" || a === "write-test";

function consistent(intent: IntentContract, trusted: z.infer<typeof authority>): boolean {
  const c = intent.contract;
  const sources = new Map(trusted.sources.map(s => [s.id, s]));
  const paths = new Map(c.paths.map(p => [p.id, p]));
  if (c.revision !== trusted.revision || (trusted.readOnly && !c.readOnly) || !subset(trusted.deny, c.deny))
    return false;
  if (sources.size !== trusted.sources.length || sources.size !== c.sources.length || !unique(c.sources.map(s => s.id)) ||
      c.sources.length !== intent.sources.length || !c.sources.every(s => {
        const originalSource = sources.get(s.id);
        return intent.sources.includes(s.id) && originalSource?.version === s.version && originalSource.text.includes(s.quote);
      })) return false;

  // Every legacy rule needs exactly one typed interpretation. Core must still
  // validate syntax, aliases, overlaps, symlinks and actual files, with exclusions first.
  const rules = [...intent.allow, ...intent.exclude];
  if (!unique(rules) || paths.size !== rules.length || paths.size !== c.paths.length ||
      !unique(c.paths.map(p => p.value)) ||
      !c.paths.every(p => rules.includes(p.value) && intent.sources.includes(p.sourceId))) return false;

  // An explicit exclusion mentioned alongside an allowed target makes a
  // legacy unit ambiguous. Only inspect declared rules, never extract paths
  // or classify actions from prose. Scope checks still apply independently.
  const exclusions = c.paths.filter(p => intent.exclude.includes(p.value))
    .map(p => p.kind === "glob" ? p.value.split(/[*?]/u)[0]! : p.value);
  const ambiguous = (s: string) => exclusions.some(prefix => prefix && s.includes(prefix));
  const targets = trusted.targets;
  if (targets) {
    if (targets.length !== c.units.reduce((n, u) => n + u.pathIds.length, 0)) return false;
    for (const t of targets) {
      const p = paths.get(t.pathId);
      const s = sources.get(t.sourceId);
      if (!p || !s || p.sourceId !== t.sourceId || s.version !== t.version ||
          !s.text.includes(t.quote) || !t.quote.includes(p.value) || ambiguous(t.quote)) return false;
    }
  }

  return unique(c.units.map(u => u.id)) && c.units.every(u =>
    intent.sources.includes(u.sourceId) && !c.deny.includes(u.action) &&
    (writes(u.action) ? !c.readOnly && u.pathIds.length > 0 : u.pathIds.length === 0) &&
    u.pathIds.every(key => {
      const p = paths.get(key);
      if (!p || !intent.allow.includes(p.value)) return false;
      if (targets) return targets.filter(t => t.unitId === u.id && t.pathId === key &&
        t.action === u.action && t.sourceId === u.sourceId).length === 1;
      const snapshot = sources.get(u.sourceId)!;
      return !exclusions.includes("") && [snapshot.text, intent.request].every(value =>
        !ambiguous(value.split(p.value).join("")));
    }) &&
    unique(u.capabilities.map(f => f.name)) &&
    u.capabilities.every(f => f.at <= trusted.at && intent.sources.includes(f.sourceId))
  );
}

// Clarifications may narrow an existing grant. A new or wider grant requires
// a separate scope decision outside this continuation API.
function preserves(next: IntentContract, previous: IntentRoot, at: number): boolean {
  const old = previous.intent;
  const a = old.contract;
  const b = next.contract;
  return at >= previous.at && b.revision === a.revision + 1 &&
    next.request === old.request && subset(old.clarifications, next.clarifications) &&
    old.criteria.every(x => next.criteria.some(y => y.id === x.id && y.expected === x.expected)) &&
    subset(old.sources, next.sources) && subset(next.allow, old.allow) && subset(old.exclude, next.exclude) &&
    (!a.readOnly || b.readOnly) && subset(a.deny, b.deny) &&
    a.paths.every(p => (!next.exclude.includes(p.value) && !next.allow.includes(p.value)) ||
      b.paths.some(q => q.id === p.id && q.kind === p.kind && q.value === p.value)) &&
    b.units.every(u => !writes(u.action) || a.units.some(v =>
      u.id === v.id && u.role === v.role && u.phase === v.phase && u.action === v.action && subset(u.pathIds, v.pathIds)
    ));
}

/** Accept the decoded ## Intent JSON. Only a root can supply facts. */
export function parseIntentContract(value: unknown, trust: IntentAuthority): Parsed {
  const data = structured.safeParse(value);
  if (!data.success) return !trust.previous && !trust.fingerprint && original.safeParse(value).success ? legacy : invalid;
  const { previous, ...snapshot } = trust;
  const checked = authority.safeParse(snapshot);
  if (!checked.success || !consistent(data.data, checked.data)) return invalid;
  const hash = fingerprint(data.data);
  const { fingerprint: pin, at } = checked.data;
  if (pin !== undefined && pin !== hash) return invalid;
  if (previous) {
    if (!admitted.has(previous) || !preserves(data.data, previous, at)) return invalid;
  } else if (!pin && data.data.contract.revision !== 1) return invalid;
  const root = freeze({ kind: "root" as const, intent: data.data, fingerprint: hash, at });
  admitted.add(root);
  return root;
}

export function parseTaskIntent(task: string, trust: IntentAuthority): Parsed {
  const headings = [...task.matchAll(/^[ \t]*##[ \t]+Intent[ \t]*\r?$/gim)];
  if (!headings.length) return trust.previous || trust.fingerprint || /^[ \t]*##[ \t]*Intent\b/im.test(task) ? invalid : legacy;
  if (headings.length !== 1) return invalid;
  const heading = headings[0]!;
  const body = task.slice(heading.index + heading[0].length).split(/^[ \t]*#{1,2}[ \t]+/m, 1)[0]!;
  try {
    return parseIntentContract(JSON.parse(body), trust);
  } catch {
    return invalid;
  }
}

/** One trusted binding per task and wake. The caller owns run/instance/task
 * identity and must rebuild it on resume or runtime switch. Never log root. */
export function resolveIntentFacts(root: IntentRoot, value: unknown, binding: IntentBinding) {
  if (!admitted.has(root)) return invalid;
  const dispatch = reference.safeParse(value);
  const checked = assignment.safeParse(binding);
  if (!dispatch.success || !checked.success) return invalid;
  const ref = dispatch.data;
  const b = checked.data;
  const c = root.intent.contract;
  const unit = c.units.find(u => u.id === ref.unitId);
  if (!unit || b.fingerprint !== root.fingerprint || b.at < root.at ||
      b.revision !== c.revision || ref.revision !== b.revision ||
      b.unitId !== ref.unitId || b.role !== unit.role || b.phase !== unit.phase ||
      !subset(b.pathIds, unit.pathIds) || !subset(ref.pathIds, b.pathIds) ||
      (writes(unit.action) && (b.readOnly || !ref.pathIds.length))) return invalid;

  return freeze({
    kind: "facts" as const, binding: { ...b, pathIds: ref.pathIds },
    action: unit.action, sourceId: unit.sourceId, capabilities: unit.capabilities,
    readOnly: c.readOnly || b.readOnly || !writes(unit.action), deny: c.deny,
    scope: writes(unit.action) ? "pending" as const : "none" as const,
    paths: c.paths.filter(p => ref.pathIds.includes(p.id)),
    excludes: c.paths.filter(p => root.intent.exclude.includes(p.value)),
  });
}

export type IntentFacts = Extract<ReturnType<typeof resolveIntentFacts>, { kind: "facts" }>;
