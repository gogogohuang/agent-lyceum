import { createHash } from "node:crypto";
import type { RunState } from "./run-store.js";

type Input = { task: string; followups: string[]; steps: NonNullable<RunState["steps"]> };
type Ref = { sha256: string } & (
  | { source: "task"; line: number }
  | { source: "intent"; line: number; field: string; index?: number }
  | { source: "followups" | "steps"; index: number }
);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const limit = 8192;

const fields = {
  allow: "constraints", exclude: "constraints", constraints: "constraints",
  clarifications: "decisions", assumptions: "decisions", decisions: "decisions",
  criteria: "criteria", sources: "sources",
  dependencies: "dependencies", blockers: "blockers",
} as const;
const headings = new Map([
  ["goal", "goals"], ["目標", "goals"], ["scope", "constraints"], ["constraints", "constraints"],
  ["allow", "constraints"], ["允許", "constraints"], ["允许", "constraints"],
  ["exclude", "constraints"], ["排除", "constraints"],
  ["dependency", "dependencies"], ["dependencies", "dependencies"], ["依賴", "dependencies"], ["依赖", "dependencies"],
  ["blocker", "blockers"], ["blockers", "blockers"], ["阻塞", "blockers"], ["阻礙", "blockers"], ["阻碍", "blockers"],
  ["限制", "constraints"], ["範圍", "constraints"], ["范围", "constraints"], ["acceptance criteria", "criteria"],
  ["ac", "criteria"], ["驗收", "criteria"], ["驗收標準", "criteria"], ["decisions", "decisions"], ["決策", "decisions"],
  ["assumptions", "decisions"], ["clarifications", "decisions"], ["sources", "sources"],
] as const);

/**
 * Positions are one-based lines (without CR/LF, otherwise exact) and zero-based
 * array indices. Intent line points to the JSON block. Hash decoded string
 * values, JSON.stringify([id, expected]) for criteria, and step.text for steps.
 * Only the checklist determines progress. Coverage says nothing about acceptance.
 */
export function checkpointIndex({ task, followups, steps }: Input) {
  const groups = {
    goals: [], constraints: [], criteria: [], decisions: [], sources: [],
    dependencies: [], blockers: [], followups: [], progress: [], pending: [],
  };
  type Group = keyof typeof groups;
  const refs: Record<Group, Ref[]> = groups;
  const result = { version: 1, complete: true, omitted: 0, acceptance: "unknown" as const, ...refs };
  function add(group: Group, ref: Ref) {
    // Even the digest alone consumes 64 bytes. Bound staging for large inputs.
    if (refs[group].length >= limit / 64) result.omitted++;
    else refs[group].push(ref);
  }

  function intent(json: string, line: number) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(json);
    } catch {
      result.complete = false;
      return;
    }
    if (!data || typeof data.request !== "string" || !data.request.trim()) result.complete = false;
    else add("goals", { source: "intent", line, field: "request", sha256: digest(data.request) });
    for (const [field, group] of Object.entries(fields)) {
      const items = data?.[field];
      if (items === undefined && field !== "criteria") continue;
      if (!Array.isArray(items) || (field === "criteria" && !items.length)) {
        result.complete = false;
        continue;
      }
      const ids = new Set<string>();
      items.forEach((item, index) => {
        let value = item;
        if (field === "criteria") {
          if (typeof item?.id !== "string" || !item.id.trim() || ids.has(item.id) ||
              typeof item.expected !== "string" || !item.expected.trim()) {
            result.complete = false;
            return;
          }
          ids.add(item.id);
          value = JSON.stringify([item.id, item.expected]);
        }
        if (typeof value !== "string" || !value.trim()) result.complete = false;
        else add(group, { source: "intent", line, field, index, sha256: digest(value) });
      });
    }
  }

  const lines = task.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim());
  if (task.trimStart().startsWith("{")) {
    intent(task, first + 1);
  } else {
    let section: Group | "intent" | undefined = "goals";
    const sections: ReadonlyMap<string, Group> = headings;
    const parents: { depth: number; group: Group | undefined }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      const text = raw.trim();
      if (!text) continue;
      const heading = /^(#{1,6})\s+(.+)$/.exec(text);
      if (heading) {
        const depth = heading[1]!.length;
        const name = heading[2]!.replace(/#+$/, "").trim().replace(/[:：]$/, "").trim().toLowerCase();
        while (parents.length && parents[parents.length - 1]!.depth >= depth) parents.pop();
        section = /^intent(?:\s+json)?$/.test(name) ? "intent" : sections.get(name) ?? parents[parents.length - 1]?.group;
        parents.push({ depth, group: section === "intent" ? undefined : section });
        continue;
      }
      const fence = /^(`{3,}|~{3,})(.*)$/.exec(text);
      if (fence) {
        const start = ++i;
        const mark = fence[1]!;
        while (i < lines.length && !lines[i]!.trim().startsWith(mark)) i++;
        if (i === lines.length) result.complete = false;
        if (section === "intent" || (start === first + 1 && fence[2]!.trim().toLowerCase() === "json")) {
          intent(lines.slice(start, i).join("\n"), start + 1);
        }
      } else if (section === "intent") {
        const start = i;
        while (i + 1 < lines.length && !/^\s*#{1,6}\s/.test(lines[i + 1]!)) i++;
        intent(lines.slice(start, i + 1).join("\n"), start + 1);
      } else if (section) {
        add(section, { source: "task", line: i + 1, sha256: digest(raw) });
      }
    }
  }
  for (const [index, text] of followups.entries()) {
    if (!text.trim()) result.complete = false;
    add("followups", { source: "followups", index, sha256: digest(text) });
  }
  for (const [index, { text, done }] of steps.entries()) {
    if (!text.trim()) result.complete = false;
    add(done ? "progress" : "pending", { source: "steps", index, sha256: digest(text) });
  }
  if (!refs.goals.length || !refs.criteria.length || result.omitted) result.complete = false;

  // Trim the longest lists first so a long checklist cannot crowd out intent.
  const lists = Object.values(refs);
  if (Buffer.byteLength(JSON.stringify(result)) <= limit) return result;
  result.complete = false;
  // Budget for the largest possible omission count before dropping any refs.
  const total = lists.reduce((count, list) => count + list.length, result.omitted);
  let bytes = Buffer.byteLength(JSON.stringify({ ...result, omitted: total }));
  while (bytes > limit) {
    const list = lists.reduce((a, b) => a.length > b.length ? a : b);
    const removed = list.pop()!;
    bytes -= Buffer.byteLength(JSON.stringify(removed)) + (list.length ? 1 : 0);
    result.omitted++;
  }
  return result;
}
