import { taskSections } from "./task-version.js";
import type { ResolvedProject } from "./config.js";
import type { RunState } from "./run-store.js";
import type { RequirementPart } from "./review-input.js";

// Only the task contract can tighten review. Never scan quoted sources, repository
// instructions or the issue body for policy switches.
export function taskRequiresCrossRuntime(text: string): boolean {
  const sections = taskSections(text);
  if (sections.get("review policy")?.some(line => line.trim() === "cross_runtime: true")) return true;
  const intent = sections.get("intent");
  if (intent) {
    try {
      const data = JSON.parse(intent.join("\n"));
      if (data.criteria?.some((c: { expected?: string }) => mandated(c.expected ?? ""))) return true;
    } catch { /* Legacy tasks may use free-form intent. */ }
  }
  return ["acceptance criteria", "constraints", "verification", "驗收"].some(key =>
    sections.get(key)?.some(mandated)) || (sections.size === 1 && mandated(text));
}

function mandated(text: string) {
  return text.split(/[。；\n]/).some(line =>
    !/(?:不需|無需|免除|不用|不強制|非必要|可選|偏好|optional|not required|prefer|no need|do not require)/i.test(line) &&
    /(?:跨\s*runtime\s*(?:獨立\s*)?(?:獨審|審查|review)|cross[- ]runtime (?:independent )?review)/i.test(line));
}

export function runtimePolicy(project: ResolvedProject, state: RunState, parts: RequirementPart[] = [], next?: string) {
  const setting = project.crossRuntimeSetting;
  const task = !!state.solo_task_cross || (!!next && taskRequiresCrossRuntime(next)) ||
    parts.some(p => !p.label.startsWith("repo:") && taskRequiresCrossRuntime(p.bytes.toString()));
  const pinned = !!state.solo_project_cross;
  const required = task || pinned || setting === true || !!project.verify?.require_solo_review;
  return { required, task, pinned, setting: setting ?? "default" as const, conflict: required && setting === false };
}
