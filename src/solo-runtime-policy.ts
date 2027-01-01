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
  // A goal can describe work on review itself. Only an explicit directive counts there.
  if (sections.get("goal")?.some(line => mandated(line, true))) return true;
  return ["acceptance criteria", "constraints", "verification", "驗收"].some(key =>
    sections.get(key)?.some(line => mandated(line))) || (sections.size === 1 && mandated(text));
}

function mandated(text: string, directiveOnly = false) {
  // An exemption applies to the adjacent review, not to other deliverables.
  const review = /跨\s*runtime\s*(?:(?:獨立\s*)?(?:獨審|審查|review)|$)|cross[- ]runtime (?:independent )?review/gi;
  for (const clause of text.replace(/^\s*>.*$/gm, "").replace(/「[^」]*」|“[^”]*”|"[^"\n]*"/g, "").split(/[。；，,;.!?！？\n]/)) {
    for (const match of clause.matchAll(review)) {
      // A directive can govern a list, e.g. 需完整回歸及跨 Runtime 獨審.
      const before = clause.slice(Math.max(0, match.index - 80), match.index).trimEnd()
        .replace(/(?:完整|全套)?回歸(?:測試)?\s*(?:及|和|與)\s*$/, "").trimEnd();
      const end = match.index + match[0].length;
      const after = clause.slice(end, end + 80).trimStart();
      if (/(?:不可|不得|不能)免除\s*$/.test(before)) return true;
      if (/(?:不必|無須|不須|不需(?:要)?|無需|免除|不用|不要求|不強制|非必要|可選|偏好|建議|optional|prefer(?:red)?|no need(?: for)?|\bno|\bnot (?:require|need)|not required)\s*(?:額外|再)?(?:進行|做|an?)?$/i.test(before)) continue;
      if (/^(?:並?非必要|不必|無須|不須|不需|無需|不用|不要求|不強制|可選|為可選|(?:is )?(?:optional|not (?:required|mandatory|necessary)|preferred)\b)/i.test(after)) continue;
      const explicit = /(?:明訂|必須|需|須|要求|強制|require[ds]?|must)$/i.test(before) ||
        /^(?:(?:is )?(?:required|mandatory|not optional)\b|為必要)/i.test(after);
      if (explicit || (!directiveOnly && !/runtime\s*$/i.test(match[0]))) return true;
    }
  }
  return false;
}

export function runtimePolicy(project: ResolvedProject, state: RunState, parts: RequirementPart[] = [], next?: string) {
  const setting = project.crossRuntimeSetting;
  const task = !!state.solo_task_cross || (!!next && taskRequiresCrossRuntime(next)) ||
    parts.some(p => !p.label.startsWith("repo:") && taskRequiresCrossRuntime(p.bytes.toString()));
  const pinned = !!state.solo_project_cross;
  const required = task || pinned || setting === true || !!project.verify?.require_solo_review;
  return { required, task, pinned, setting: setting ?? "default" as const, conflict: required && setting === false };
}
