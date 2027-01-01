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

const runtime = /跨\s*runtime|\bcross[- ]runtime\b/i;
const review = /獨審|審查|\breviews?\b/i;

// A standalone predicate annotates its neighbour ("review: optional").
// An aside with its own subject ("screenshots optional") is independent.
const predicateOnly = /^(?:(?:is |are )?(?:not )?(?:required|mandatory|optional|needed|necessary)|must(?: pass)?|必須(?:通過)?|必要|非必要|可選|可省略|不需要?|無須|不必)$/i;

function separateAsides(text: string) {
  const asides: string[] = [];
  const main = text.replace(/[（(]([^()（）\n]*)[）)]/g, (_, body: string) => {
    if (obligation(body) === undefined || predicateOnly.test(body.trim())) return ` ${body} `;
    asides.push(body);
    return " ";
  });
  return [main, ...asides].join("\n");
}

// A predicate may precede or follow its object. Resolve negated exemptions
// first, since both the exemption and the positive verb can be substrings.
function obligation(text: string): boolean | undefined {
  if (/(?:不可|不得|不能|不應)(?:免除|省略|略過|跳過)|\bnot optional\b|\b(?:cannot|must not) (?:be )?(?:skip|waive|omit)/i.test(text)) return true;
  if (/(?:不|無|非)(?:必|須|需|用|要求|強制|強求)|免除|可(?:選|省略|略過|跳過)|偏好|建議/i.test(text)) return false;
  if (/\b(?:optional|prefer(?:red)?|unnecessary|no (?:need|requirement|(?:independent )?cross[- ]runtime)|not (?:requir\w*|need\w*|mandatory|necessary)|must not|need not|not (?:be )?cross[- ]runtime|may be (?:skipped|omitted))\b/i.test(text)) return false;
  if (/明訂|必須|必要|需(?!求)|須|要求|強制|\b(?:require[ds]?|must|mandatory|needs?|needed|necessary|shall)\b/i.test(text)) return true;
  return undefined;
}

function mandated(text: string, directiveOnly = false) {
  const prose = text.replace(/^\s*>.*$/gm, "")
    .replace(/「[^」]*」|“[^”]*”|‘[^’]*’|\x60[^\x60\n]*\x60|(?<!\w)'[^'\n]*'(?!\w)|"[^"\n]*"/g, "")
    .replace(/n['’]t\b/gi, " not").replace(/[ \t]+/g, " ");
  // Preserve comma lists with a final conjunction. Other commas separate clauses.
  for (const sentence of separateAsides(prose).split(/[。；，;.!?！？\n]|但|然而|即使|即便|雖然|儘管|除非|並?且(?=不|無|必須|需要)|並(?=不需|不用|必須)|\b(?:but|whereas|while|although|though|if|unless|when|whether|regardless of|because)\b/i)) {
    const clauses = /\band\b/i.test(sentence) ? [sentence] : sentence.split(",");
    for (const clause of clauses) {
      const parts = clause.split(/[:：—–]|--+| - /).map(part => part.trim()).filter(Boolean);
      let group = "";
      for (const part of parts) {
        if (group && !predicateOnly.test(group) && !predicateOnly.test(part)) {
          if (mandatesReview(group, directiveOnly)) return true;
          group = "";
        }
        group = group ? `${group} ${part}` : part;
      }
      if (mandatesReview(group, directiveOnly)) return true;
    }
  }
  return false;
}

function mandatesReview(clause: string, directiveOnly: boolean) {
  // Keep enumeration predicates (需完整回歸及跨 Runtime 獨審). A
  // coordinated item with its own predicate takes precedence over the list.
  if (!runtime.test(clause)) return false;
  const items = clause.split(/、|,|以及|及|與|和|並?且|\band\b/i);
  const shared = obligation(clause);
  for (const item of items) {
    const cross = runtime.exec(item);
    if (!cross) continue;
    const subject = review.exec(item);
    // Keep the legacy shorthand "任務驗收明訂跨 Runtime" directive-only.
    if (!subject && !/跨\s*runtime\s*$/i.test(item)) continue;
    const other = subject ?? cross;
    const before = item.slice(0, Math.min(cross.index, other.index));
    const after = item.slice(Math.max(cross.index + cross[0].length, other.index + other[0].length)).trimStart();
    if (/(?:修正|支援|顯示|\bsupport|\bdisplay)\s*$/i.test(before) || /^的(?:顯示|標籤)/.test(after)) continue;
    const required = obligation(item) ?? shared;
    if (required ?? (!directiveOnly && !!subject)) return true;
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
