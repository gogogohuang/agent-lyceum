import type { ReviewTarget } from "./attribution.js";
import type { ResolvedProject } from "./config.js";
import { roleOfName } from "./instances.js";
import { defaultSoloAgent } from "./solo.js";

export const SOLO_REVIEW_PENDING =
  "Independent cross-runtime review is required for repository changes. A delivery with changes will finish partial pending review of the delivered revision in a separate read-only review run.";

/** The wording older runs recorded, kept so that they still read as waiting for review. */
const SOLO_REVIEW_PENDING_LEGACY =
  "Independent cross-runtime review is required. This run will finish partial pending review of the delivered revision in a separate read-only review run.";

const SOLO_EXTERNAL_PENDING = "Tracked changes require external review by another runtime.";

/** True when `note` is the solo review gate's own and nothing else: a verify failure or a broken contract puts its text in front. */
export function isSoloReviewPending(note: string | undefined): boolean {
  return note !== undefined && (note === SOLO_REVIEW_PENDING || note === SOLO_REVIEW_PENDING_LEGACY || note.startsWith(SOLO_EXTERNAL_PENDING));
}

/**
 * What a solo agent is told in its wake prompt. The run notes above are for the run's result, not the agent: an agent that
 * reads "will finish partial" reports `partial` itself, verify never runs on a non-`completed` report, and `review submit` then
 * has no verify to bind to (`verify-missing`). So the agent is told to report the outcome of its own work.
 */
export const SOLO_REVIEW_PROMPT =
  "Repository changes need an independent external review by another runtime. Nobody arranges it for you: the operator starts it after your delivery with `agent-lyceum review submit <run> --reviewer <agent>`, and the delivery is accepted only when `review gate` passes. Do not tell the user that a review is scheduled or has happened. Report the outcome of your own work: send `outcome: completed` when the task is done and your checks passed (the project's verify commands run only on a `completed` report). Do not report `partial` because of the missing review: the run stays `partial` and review does not change it."

/** The wake-prompt wording for a solo gate note; any other note is shown as is. */
export function soloGatePrompt(note: string | undefined): string | undefined {
  return isSoloReviewPending(note) ? SOLO_REVIEW_PROMPT : note;
}
const TEAM_PASS_PENDING = "A completed report needs `verdict: pass`";
/** How a run's `outcome_note` reads when this gate left it waiting for a review. */
export const REVIEW_PENDING_MARKERS: readonly string[] = [SOLO_REVIEW_PENDING, SOLO_EXTERNAL_PENDING, TEAM_PASS_PENDING];

export function crossRuntimeBlock(
  project: ResolvedProject,
  state: {
    reviews?: readonly { reviewer: string; verdict: string; at: string; head?: string }[];
    instances?: { roles: Record<string, string[]> };
    review_target?: ReviewTarget;
    /** `at` is when the files were integrated. A record with no `at` counts only when this segment has no reopen. */
    implementers?: readonly { agent: string; at?: string }[];
    reopened?: readonly { at: string }[];
    wakes?: readonly { agent: string; at: string; runtime?: string; read_only?: boolean; handling: readonly { type: string }[] }[];
  },
  _mode: "worktree" | "shared",
): string | undefined {
  if (project.verify?.cross_runtime === false) return undefined;
  // Status can evaluate an unbound project. Only the recorded table identifies dynamic slots.
  const slots = new Map(Object.entries(state.instances?.roles ?? {}).flatMap(([name, list]) => list.map(slot => [slot, name] as const)));
  const configured = Object.values(project.agents).map((a) => a.runtime);

  if (configured.length > 0 && configured.every((r) => r === configured[0]) && !state.wakes?.some(w => slots.has(w.agent) && w.runtime && w.runtime !== configured[0])) return undefined;

  const since = state.reopened?.length ? state.reopened[state.reopened.length - 1]!.at : "";
  const role = (name: string) => slots.get(name) ?? roleOfName(project.agents, name);
  const runtimeOf = (name: string, at?: string): string | undefined => {
    const key = role(name);
    const last = [...(state.wakes ?? [])].reverse().find((w) => w.at >= since && w.runtime && w.agent === name && (!at || w.at <= at));
    return last?.runtime ?? project.agents[name]?.runtime ?? project.agents[key]?.runtime;
  };

  // Authors are people whose files were integrated in this segment. Handling a task, even without `read_only: true`, is not authorship.
  const authors = new Set<string>();
  const authorRuntimes = new Set<string>();
  let changedRuntime = false;
  for (const i of state.implementers ?? []) {
    if (since && (i.at === undefined || i.at < since)) continue;
    const owner = role(i.agent);
    authors.add(owner);
    const rt = runtimeOf(i.agent, i.at);
    if (rt) authorRuntimes.add(rt);
    if (i.agent !== owner && rt !== project.agents[owner]?.runtime) changedRuntime = true;
  }
  if (project.solo && authors.size === 0) return undefined;
  // The solo pipeline reviews the delivery itself after the run ends; the run does not wait for it.
  if (project.solo && project.pipeline.enabled) return undefined;
  if (authorRuntimes.size === 0) {
    const leadRt = runtimeOf(project.lead);
    if (leadRt) authorRuntimes.add(leadRt);
  }

  const names = [...new Set([...Object.keys(project.agents), ...slots.keys()])]
    .filter((name) => name !== project.lead && !authors.has(role(name)) && !authorRuntimes.has(runtimeOf(name) ?? ""))
    .sort();
  // Nobody can give the pass (only the lead is on the other runtime, or every other-runtime teammate wrote code). Do not block.
  if (names.length === 0) {
    if (changedRuntime && Object.keys(project.agents).some(name => name !== project.lead && !authors.has(role(name)))) {
      return `${TEAM_PASS_PENDING} from an independent runtime. No eligible teammate remains after the instance runtime change.`;
    }
    return undefined;
  }
  const matching = (state.reviews ?? []).filter((r) => r.at >= since && (!state.review_target || r.head === state.review_target.head));
  // A rejection supersedes the role's approval, but an ineligible sibling pass has no effect.
  const approvedRoles = new Set<string>();
  for (const review of matching) {
    const owner = role(review.reviewer);
    if (review.verdict !== "pass") {
      approvedRoles.delete(owner);
    } else if (names.includes(review.reviewer) && !authorRuntimes.has(runtimeOf(review.reviewer, review.at) ?? "")) {
      approvedRoles.add(owner);
    }
  }
  if (approvedRoles.size > 0) return undefined;
  if (project.solo) return `${SOLO_EXTERNAL_PENDING} This solo run cannot dispatch a reviewer and will finish partial while review is pending.`;
  return `${TEAM_PASS_PENDING} from a teammate whose runtime is not the implementer's. Teammates who can give it: ${names.join(", ")}.`;
}

/**
 * What `doctor` can see before a run. A team lead does not edit the repository; a one-line fix is `run --agent`.
 * When nobody but the lead is on another runtime, a completed done does not wait for a pass. Solo runs are out of this.
 */
export function teamRunFindings(project: ResolvedProject): { level: "info" | "warn"; message: string }[] {
  if (project.solo) return [];
  const soloAgent = defaultSoloAgent(project);
  if (soloAgent) {
    return [
      { level: "info", message: `Runs default to Solo with ${soloAgent}.` },
      ...(project.pipeline.enabled
        ? [{ level: "info" as const, message: `The solo pipeline reviews each delivery with ${project.pipeline.reviewer ?? "(no reviewer set)"} after the run, up to ${project.pipeline.maxReviewRounds} review round(s); the run itself does not wait for it.` }]
        : project.verify?.require_solo_review
          ? [{ level: "warn" as const, message: SOLO_REVIEW_PENDING }]
          : []),
    ];
  }
  const lead = project.agents[project.lead];
  if (!lead) return [];
  const others = Object.values(project.agents).filter((a) => a.name !== project.lead);
  const findings: { level: "info" | "warn"; message: string }[] = [
    {
      level: "info",
      message: `On a team run, ${project.lead} does not edit the repository, including CLAUDE.md and AGENTS.md. A one-line fix is \`run --agent <name>\` of the agent who writes it.`,
    },
  ];
  const reachable = lead.canMessage === "all" ? others.map((a) => a.name) : others.filter((a) => lead.canMessage.includes(a.name)).map((a) => a.name);
  if (reachable.length === 0) {
    findings.push({
      level: "warn",
      message: `${project.lead} cannot send work to a teammate, so a team run cannot land a code change. Use \`run --agent <name>\` of the agent who writes it.`,
    });
  }
  const memberRuntimes = others.map((a) => a.runtime).filter((r): r is NonNullable<typeof r> => !!r);
  const configured = Object.values(project.agents).map((a) => a.runtime).filter((r): r is NonNullable<typeof r> => !!r);
  const mixed = configured.length > 1 && configured.some((r) => r !== configured[0]);
  if (mixed && memberRuntimes.length > 0 && memberRuntimes.every((r) => r === memberRuntimes[0]) && memberRuntimes[0] !== lead.runtime) {
    findings.push({
      level: "info",
      message: `Every teammate except ${project.lead} uses ${memberRuntimes[0]}. A completed done does not wait for a cross-runtime pass then, because nobody else can give one. Set \`verify.cross_runtime: false\` to turn the gate off.`,
    });
  }
  return findings;
}
