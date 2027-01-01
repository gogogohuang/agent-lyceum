import { taskSections } from "./task-version.js";
import type { ResolvedProject } from "./config.js";
import type { RunState } from "./run-store.js";
import type { RequirementPart } from "./review-input.js";

// Only the task contract can tighten review. Never scan quoted sources, repository
// instructions or the issue body for policy switches.
export function taskRequiresCrossRuntime(text: string): boolean {
  const sections = taskSections(text, { omitFences: true });
  if (sections.get("review policy")?.some(line => line.trim() === "cross_runtime: true")) return true;
  const intent = sections.get("intent");
  if (intent) {
    try {
      const data = JSON.parse(intent.join("\n"));
      if (data.criteria?.some((c: { expected?: string }) => mandated(c.expected ?? ""))) return true;
    } catch {
      if (mandated(intent.join("\n"), true)) return true;
    }
  }
  // Outside acceptance sections, descriptive mentions do not set policy.
  const acceptance = ["acceptance criteria", "constraints", "verification", "驗收"];
  for (const [key, lines] of sections) {
    if (key === "sources" || key === "intent authority" || key === "intent") continue;
    const directiveOnly = sections.size > 1 && !acceptance.includes(key);
    if (mandated(lines.join("\n"), directiveOnly)) return true;
  }
  return false;
}

const review = /跨\s*runtime\s*(?:(?:獨立\s*)?(?:獨審|審查|reviews?)|$)|\bcross[- ]runtime\s+(?:independent\s+)?reviews?\b/i;

// A predicate may precede or follow its object. Resolve negated exemptions
// first, since both the exemption and the positive verb can be substrings.
function obligation(text: string): boolean | undefined {
  if (/(?:不可|不得|不能|不應)(?:免除|省略|略過|跳過)|\bnot optional\b|\b(?:cannot|must not) (?:be )?(?:skip|waive|omit)/i.test(text)) return true;
  if (/(?:不|無|非)(?:必|須|需|用|要求|強制|強求)|免除|可(?:選|省略|略過|跳過)|偏好|建議/i.test(text)) return false;
  if (/\b(?:optional|prefer(?:red)?|unnecessary|no (?:need|requirement|(?:independent )?cross[- ]runtime)|not (?:requir\w*|need\w*|mandatory|necessary)|must not|may be (?:skipped|omitted))\b/i.test(text)) return false;
  if (/明訂|必須|必要|需(?!求)|須|要求|強制|\b(?:require[ds]?|must|mandatory|needs?|needed|necessary|shall)\b/i.test(text)) return true;
  return undefined;
}

function mandated(text: string, directiveOnly = false) {
  const prose = text.replace(/^\s*>.*$/gm, "")
    .replace(/「[^」]*」|“[^”]*”|‘[^’]*’|\x60[^\x60\n]*\x60|(?<!\w)'[^'\n]*'(?!\w)|"[^"\n]*"/g, "")
    .replace(/n['’]t\b/gi, " not").replace(/[ \t]+/g, " ");
  // Preserve comma lists with a final conjunction. Other commas separate clauses.
  for (const sentence of prose.split(/[。；，;.!?！？\n]|但|然而|並?且(?=不|無|必須|需要)|並(?=不需|不用|必須)|\b(?:but|whereas|while)\b/i)) {
    const clauses = /\band\b/i.test(sentence) ? [sentence] : sentence.split(",");
    if (clauses.some(clause => mandatesReview(clause, directiveOnly))) return true;
  }
  return false;
}

function mandatesReview(clause: string, directiveOnly: boolean) {
  // Keep enumeration predicates (需完整回歸及跨 Runtime 獨審). A
  // coordinated item with its own predicate takes precedence over the list.
  if (!review.test(clause)) return false;
  const items = clause.split(/、|,|以及|及|與|和|並?且|\band\b/i);
  const shared = obligation(clause);
  for (const item of items) {
    const match = review.exec(item);
    if (!match) continue;
    const before = item.slice(0, match.index);
    const after = item.slice(match.index + match[0].length);
    if (/(?:修正|支援|顯示|\bsupport|\bdisplay)\s*$/i.test(before) || /^的(?:顯示|標籤)/.test(after)) continue;
    const required = obligation(item) ?? shared;
    if (required ?? (!directiveOnly && !/runtime\s*$/i.test(match[0]))) return true;
  }
  return false;
}

export function runtimePolicy(project: ResolvedProject, state: RunState, parts: RequirementPart[] = [], next?: string) {
  const setting = project.crossRuntimeSetting;
  const task = !!state.solo_task_cross || (!!next && taskRequiresCrossRuntime(next)) ||
    parts.some(p => {
      if (p.label.startsWith("repo:")) return false;
      const segment = /^followup:(\d+)\.md$/.exec(p.label)?.[1];
      if (segment && state.reopened?.[Number(segment) - 1]?.review_fix) return false;
      return taskRequiresCrossRuntime(p.bytes.toString());
    });
  const pinned = !!state.solo_project_cross;
  const required = task || pinned || setting === true || !!project.verify?.require_solo_review;
  return { required, task, pinned, setting: setting ?? "default" as const, conflict: required && setting === false };
}
