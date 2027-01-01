import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isRealDir, readRegularFileNoFollow } from "./fs-util.js";
import { taskIntentSchema, type IntentContract, type IntentAuthority } from "./intent-contract.js";
import { intentSource } from "./intent-loader.js";
import { isReadOnlyTask } from "./task.js";

const list = z.array(z.string());
const fixedSchema = z.strictObject({
  version: z.number().int().positive(),
  goal: z.string().min(1),
  constraints: list, prohibitions: list, approvals: list, decisions: list,
  readOnly: z.boolean(), deny: list, allow: list, exclude: list, excludedPaths: list.default([]), grants: list,
});
const snapshot = z.strictObject({
  segment: z.number().int().nonnegative(),
  fixed: fixedSchema,
  current: z.strictObject({
    readOnly: z.boolean(),
    source: z.string(), document: z.string(), increment: z.string(), sources: list,
    intentSources: z.array(z.strictObject({ id: z.string(), version: z.string(), quote: z.string() })),
    criteria: z.array(z.strictObject({ expected: z.string(), refs: list })),
  }),
});
export type TaskVersion = z.infer<typeof snapshot>;
export type FixedTask = TaskVersion["fixed"];

const headings: Record<string, string> = {
  "目標": "goal", "限制": "constraints", "永久限制": "constraints", "permanent constraints": "constraints",
  "needs approval": "constraints", "需核准": "constraints",
  "禁止事項": "prohibitions", "out of scope": "prohibitions",
  "授權": "approvals", "authorization": "approvals", "permissions": "approvals", "authorizations": "approvals",
  "決策": "decisions", "active decisions": "decisions",
  "驗收條件": "acceptance criteria", "驗收標準": "acceptance criteria",
  "來源": "sources", "source": "sources", "acceptance": "acceptance criteria",
};

export function taskSections(text: string, { omitFences = false } = {}) {
  const result = new Map<string, string[]>();
  let lines: string[] = [];
  result.set("", lines);
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence && mark) fence = mark;
    else if (fence && mark?.startsWith(fence) && line.trim() === mark) fence = "";
    if (omitFences && (fence || mark)) continue;
    const title = !fence && /^ {0,3}#{1,2}\s+(.+?)\s*#*\s*$/.exec(line)?.[1]?.toLowerCase();
    if (title) {
      const key = Object.hasOwn(headings, title) ? headings[title]! : title;
      if (key === "intent" && result.has(key)) throw Error("Duplicate Intent");
      lines = result.get(key) ?? [];
      result.set(key, lines);
    } else lines.push(line);
  }
  return result;
}

function item(line: string) {
  return line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s*/, "").trim();
}

type Host = { intent: IntentContract; authority: IntentAuthority };
const { readHostIntent }: { readHostIntent(text: string, previous?: Host): Host | null } = intentSource;

function parseDocument(text: string, source: string, host?: Host) {
  const parts = taskSections(text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, ""));
  const body = (name: string) => parts.get(name)?.join("\n").trim();
  const items = (name: string) => parts.get(name)?.map(item).filter(Boolean);
  const raw = body("intent");
  const intent = host ? taskIntentSchema.parse(host.intent)
    : raw !== undefined && !/^\p{L}/u.test(raw) ? taskIntentSchema.parse(JSON.parse(raw)) : undefined;
  const contract = intent?.contract;
  const criteria = new Map<string, TaskVersion["current"]["criteria"][number]>();
  function add(expected: string, ref: string) {
    const key = expected.trim().normalize().replace(/。$/, "");
    const entry = criteria.get(key) ?? { expected, refs: [] };
    entry.refs.push(ref);
    criteria.set(key, entry);
  }
  for (const c of intent?.criteria ?? []) add(c.expected, "Intent/" + c.id);
  parts.get("acceptance criteria")?.forEach((line, i) => {
    const expected = item(line).replace(/^AC[- ]?\d+(?:\s*[:：.)、]\s*|\s+)/i, "");
    if (expected) add(expected, "Acceptance criteria/" + (i + 1));
  });
  const goal = body("goal") || intent?.request || body("") || body("scope") || body("intent") || text.trim();
  // Preserve typed path semantics and unit bindings even when allow strings match.
  const excludedPaths: string[] = [];
  const grantedPaths: string[] = [];
  for (const p of contract?.paths ?? []) {
    const excluded = intent?.exclude.includes(p.value) && !intent.allow.includes(p.value);
    const paths = excluded ? excludedPaths : grantedPaths;
    paths.push(JSON.stringify([p.id, p.kind, p.value, p.sourceId]));
  }
  const grants = contract ? [
    ...grantedPaths,
    ...contract.units.map(u => JSON.stringify([u.id, u.role, u.phase, u.action, u.sourceId,
      [...u.pathIds].sort(), u.capabilities.map(c => [c.name, c.state, c.sourceId]).sort()])),
  ] : intent ? [] : undefined;
  return {
    current: {
      readOnly: isReadOnlyTask(text),
      source, document: text, increment: goal, criteria: [...criteria.values()],
      intentSources: contract?.sources ?? [],
      sources: [...new Set([...(intent?.sources ?? []), ...(items("sources") ?? [])])],
    },
    fixed: {
      goal, constraints: items("constraints"), prohibitions: items("prohibitions"),
      approvals: items("approvals"), decisions: items("decisions"),
      readOnly: contract?.readOnly,
      deny: intent ? contract?.deny ?? [] : undefined,
      excludedPaths: contract ? excludedPaths : undefined,
      allow: intent?.allow, exclude: intent?.exclude, grants,
    },
  };
}

export class TaskVersionConflict extends Error {
  constructor(readonly segment: number, readonly differences: string[]) {
    super(`Task segment ${segment}: ${differences.join("; ")}`);
  }
}

/** Deltas add to protected lists. An explicit empty list requests a clear.
 * A replacement must restate every protected field.
 * Neither mode admits new grants. Runtime Intent verification remains independent. */
export function parseTaskVersion(text: string, previous?: TaskVersion, mode: "delta" | "replace" = "delta"): TaskVersion {
  return projectVersion(text, previous, mode);
}

// Only replay of a validated Host chain may reflect revised typed grants.
function projectVersion(text: string, previous: TaskVersion | undefined, mode: "delta" | "replace", host?: Host) {
  if (!text.trim()) throw Error("Empty task");
  const segment = previous ? previous.segment + 1 : 0;
  const source = segment ? `followups/${segment}.md` : "task.md";
  const { current, fixed: input } = parseDocument(text, source, host);
  const old = previous?.fixed;
  const inherited = mode === "replace" ? undefined : old;
  const fixed: FixedTask = {
    version: old?.version ?? 1, goal: old?.goal ?? input.goal,
    readOnly: (!old && current.readOnly) || (input.readOnly ?? inherited?.readOnly ?? false),
    decisions: input.decisions ?? inherited?.decisions ?? [],
    constraints: [], prohibitions: [], approvals: [], allow: [], exclude: [], excludedPaths: [], deny: [], grants: [],
  };
  current.readOnly ||= fixed.readOnly;
  const diff: string[] = [];
  if (old?.readOnly && !fixed.readOnly) diff.push("readOnly: true -> false");
  for (const field of ["constraints", "prohibitions", "approvals", "allow", "exclude", "excludedPaths", "deny", "grants"] as const) {
    const before = new Set(old?.[field]);
    const incoming = input[field];
    const typedGrant = field === "allow" || field === "grants";
    const after = new Set(incoming ?? inherited?.[field]);
    // Typed grants bind whole units. Combining old and new bindings could
    // silently restore paths removed by a later scope decision.
    if (inherited && incoming?.length && !typedGrant) {
      for (const value of before) after.add(value);
    }
    fixed[field] = [...after].sort();
    if (!old || (host && typedGrant)) continue;
    for (const value of before) if (!after.has(value)) diff.push(`${field}: -${value}`);
    if (field === "approvals" || typedGrant) {
      for (const value of after) if (!before.has(value)) diff.push(`${field}: +${value}`);
    }
  }
  if (diff.length) throw new TaskVersionConflict(segment, diff);
  if (old && !isDeepStrictEqual(old, fixed)) fixed.version++;
  return snapshot.parse({ segment, fixed, current });
}

function read(file: string) {
  const bytes = readRegularFileNoFollow(file);
  if (!bytes) throw Error("Cannot read task version " + file);
  return new TextDecoder("utf8", { fatal: true }).decode(bytes);
}

function directory(runDir: string) {
  const dir = path.join(runDir, "task-versions");
  if (fs.lstatSync(dir, { throwIfNoEntry: false }) && !isRealDir(dir)) throw Error("Invalid task-versions directory");
  return dir;
}

function latest(dir: string, extension: string) {
  if (!fs.existsSync(dir)) return -1;
  if (!isRealDir(dir)) throw Error("Invalid directory " + dir);
  let max = -1;
  for (const name of fs.readdirSync(dir)) {
    const [number, suffix, ...extra] = name.split(".");
    if (suffix === extension && !extra.length && /^\d+$/.test(number!)) {
      if (!Number.isSafeInteger(Number(number))) throw Error("Invalid task segment " + number);
      max = Math.max(max, Number(number));
    }
  }
  return max;
}

function readSnapshot(dir: string, segment: number) {
  const raw = JSON.parse(read(path.join(dir, segment + ".json")));
  // Snapshots predating the per-segment flag only stored the effective fixed flag.
  if (raw?.current && raw.current.readOnly === undefined) raw.current.readOnly = raw.fixed?.readOnly;
  const value = snapshot.parse(raw);
  if (value.segment !== segment) throw Error("Mismatched task segment");
  return value;
}

/** Fixed versions start at one and only advance on a change. Several segments
 * can share one version, so use the ordered snapshots without replaying deltas. */
export function readFixedVersion(runDir: string, version: number): FixedTask {
  if (!Number.isSafeInteger(version) || version < 1) throw Error("Invalid fixed version");
  const dir = directory(runDir);
  let low = 0;
  let high = latest(dir, "json");
  while (low <= high) {
    const mid = low + Math.floor((high - low) / 2);
    const { fixed } = readSnapshot(dir, mid);
    if (fixed.version === version) return fixed;
    if (fixed.version < version) low = mid + 1;
    else high = mid - 1;
  }
  throw Error("Unknown published fixed version " + version);
}

/** Segment zero is task.md. Once snapshots exist only published segments are active.
 * Older runs can still be read without writing any files. */
export function readTaskVersion(runDir: string, segment?: number): TaskVersion {
  const dir = directory(runDir);
  const head = latest(dir, "json");
  const followups = path.join(runDir, "followups");
  const target = segment ?? (head >= 0 ? head : Math.max(0, latest(followups, "md")));
  if (!Number.isSafeInteger(target) || target < 0) throw Error("Invalid task segment");
  if (head >= 0) {
    return readSnapshot(dir, target);
  }
  const original = read(path.join(runDir, "task.md"));
  const hasAuthority = (text: string) => /^[ \t]*##[ \t]+Intent[ \t]+Authority[ \t]*\r?$/im.test(text);
  let host = hasAuthority(original) ? readHostIntent(original) : null;
  let version = projectVersion(original, undefined, "delta", host ?? undefined);
  if (target && !isRealDir(followups)) throw Error("Missing followups");
  for (let i = 1; i <= target; i++) {
    const text = read(path.join(followups, i + ".md"));
    if (host && hasAuthority(text)) {
      host = readHostIntent(text, host);
      version = projectVersion(text, version, "delta", host ?? undefined);
    } else {
      version = parseTaskVersion(text, version);
    }
  }
  return version;
}

/** Publish in order. A complete file becomes visible in a single no-overwrite link.
 * Callers supply the expected segment so two writers cannot silently rebase. */
export function publishTaskVersion(runDir: string, segment: number, text: string, mode: "delta" | "replace" = "delta") {
  const dir = directory(runDir);
  if (latest(dir, "json") + 1 !== segment) throw Error("Unexpected task segment " + segment);
  const version = parseTaskVersion(text, segment ? readSnapshot(dir, segment - 1) : undefined, mode);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, randomUUID() + ".tmp");
  try {
    fs.writeFileSync(tmp, JSON.stringify(version), { flag: "wx", mode: 0o444 });
    fs.linkSync(tmp, path.join(dir, segment + ".json"));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return version;
}
