import fs from "node:fs";
import path from "node:path";
import { readRegularFileNoFollow } from "./fs-util.js";
import { taskSections } from "./task-version.js";
import type { ResolvedProject } from "./config.js";
import type { RunState } from "./run-store.js";
import { inputDigest, taskParts, type RequirementPart } from "./review-input.js";

type Decision = "required" | "inherit" | "unknown";

// The Host owns interpretation. Only a dedicated section can express its decision.
export function taskPolicy(text: string): Decision {
  const sections = taskSections(text, { omitFences: true });
  const lines = sections.get("review policy")?.filter(line => line.trim());
  if (lines?.some(line => line.trim() === "cross_runtime: true")) return "required";
  if (lines?.length !== 2) return "unknown";
  const [value, ref] = lines;
  if (!ref?.startsWith("source: ")) return "unknown";
  const source = ref.slice(8).trim();
  const authority = sections.get("intent authority");
  if (authority) {
    try {
      const { sources } = JSON.parse(authority.join("\n"));
      if (!source || !sources.some((s: {id: string; version: string; text: string}) =>
        s.id === source && s.version && s.text?.trim())) return "unknown";
    } catch { return "unknown"; }
  } else if (source !== "task") return "unknown";
  if (value === "cross_runtime: required") return "required";
  if (value === "cross_runtime: inherit") return "inherit";
  return "unknown";
}

export function policyFile(dir: string, digest: string) {
  return path.join(dir, "review-policy-" + digest + ".json");
}

function resolution(dir: string, digest: string): Decision | undefined {
  const file = policyFile(dir, digest);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  try {
    const row = JSON.parse(readRegularFileNoFollow(file)!.toString());
    if (row.source === digest && (row.decision === "inherit" || row.decision === "required")) return row.decision;
  } catch { /* malformed or unreadable decisions never authorize delivery */ }
  return "unknown";
}

// Legacy draft recovery may have mail but no task snapshot. Keep the
// requirement reader strict for verification and never invent a task on disk.
export function runPolicy(project: ResolvedProject, state: RunState, dir: string, next?: string) {
  let parts: RequirementPart[];
  try {
    parts = taskParts(dir);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code !== "ENOENT" || failure.path !== path.join(dir, "task.md")) throw error;
    parts = [];
  }
  return runtimePolicy(project, state, parts, next);
}

export function runtimePolicy(project: ResolvedProject, state: RunState, parts: RequirementPart[], next?: string) {
  const setting = project.crossRuntimeSetting;
  const dir = path.join(project.paths.runs, state.run_id);
  const history: RequirementPart[] = [];
  let task = !!state.solo_task_cross;
  let unresolved = !parts.some(p => p.label === "task");
  let historical = false;
  // A historical decision covers only that exact prefix. A new user message
  // needs its own policy, while automatic review fixes have no authority.
  for (const p of parts) {
    const segment = /^followup:(\d+)\.md$/.exec(p.label)?.[1];
    if (p.label !== "task" && (!segment || state.reopened?.[Number(segment) - 1]?.review_fix)) continue;
    history.push(p);
    const decision = taskPolicy(p.bytes.toString());
    task ||= decision === "required";
    unresolved ||= decision === "unknown";
    if (unresolved && !task) {
      const saved = resolution(dir, inputDigest(history));
      historical ||= saved === "required" || saved === "inherit";
      task = saved === "required";
      unresolved = saved !== "inherit";
    }
  }
  if (next !== undefined) {
    // Match the follow-up snapshot written by RunSession, including the final newline.
    const bytes = Buffer.from(state.verify_done ? next : next.trimEnd() + "\n");
    history.push({ label: `followup:${(state.reopened?.length ?? 0) + 1}.md`, bytes });
    const decision = taskPolicy(next);
    task ||= decision === "required";
    unresolved ||= decision === "unknown";
  }
  const intent: Decision = task ? "required" : unresolved ? "unknown" : "inherit";
  const pinned = !!state.solo_project_cross;
  const required = task || pinned || setting === true || !!project.verify?.require_solo_review;
  const origin = intent === "unknown" ? "unresolved" : historical ? "history" : state.solo_task_cross ? "pinned" : "task";
  return { intent, origin, source: inputDigest(history), required, task, pinned, setting: setting ?? "default" as const, conflict: required && setting === false };
}
