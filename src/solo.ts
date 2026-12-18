import { ConfigError, type ResolvedProject } from "./config.js";
import type { RunState } from "./run-store.js";

/** Resolve the project default for new runs only. */
export function defaultSoloAgent(project: ResolvedProject): string | undefined {
  if (project.defaultSoloAgent !== undefined) return project.defaultSoloAgent;
  const names = Object.keys(project.agents);
  return names.length === 1 && names[0] === project.lead ? project.lead : undefined;
}

/** A Team override must survive both CLI preflight and session creation. */
export function selectSoloAgent(project: ResolvedProject, agent?: string, team = false): string | undefined {
  if (!team) return agent ?? defaultSoloAgent(project);
  if (agent !== undefined) throw new ConfigError("--team and --agent cannot be used together.");
  if (Object.keys(project.agents).length < 2) throw new ConfigError("--team requires at least two project agents.");
  return undefined;
}

/** Preserve the protocol recorded when a run started. */
export function assertResumeRoster(project: ResolvedProject, state: Pick<RunState, "run_id" | "solo_agent">): void {
  if (state.solo_agent !== undefined || Object.keys(project.agents).length > 1) return;
  throw new ConfigError(
    `Run ${state.run_id} started as a team run, but project "${project.name}" now has only one agent. Restore the team configuration to resume this run, or start a new solo run.`,
  );
}

/**
 * The project as `run --agent <name>` sees it: `name` is the lead of a team of one, so the task goes to it and its `done` ends the run.
 * It cannot mail anyone, ask the user, edit any AGENT.md or share the repo with a parallel agent. The other members stay listed, only
 * so that their files stay protected; nobody mails them, so they are never woken.
 * `globalAgents` (names in team.yaml) only improves the error message.
 */
export function soloProject(project: ResolvedProject, name: string, hints: { globalAgents?: string[] } = {}): ResolvedProject {
  const a = Object.hasOwn(project.agents, name) ? project.agents[name] : undefined;
  if (!a) {
    const call = hints.globalAgents?.includes(name) ? ` "${name}" is in the global library: use \`agent-lyceum call ${name}\` to run it outside the project.` : "";
    throw new ConfigError(`Agent "${name}" is not a member of project "${project.name}" (members: ${Object.keys(project.agents).join(", ")}).${call}`);
  }
  return {
    ...project,
    solo: "run",
    lead: name,
    agents: { ...project.agents, [name]: { ...a, canMessage: [], canAskUser: false, canEditAgentMd: false } },
  };
}

/** `project` with only `name` listed: what a preflight of a solo run needs to look at. */
export function onlyAgent(project: ResolvedProject, name: string): ResolvedProject {
  const a = Object.hasOwn(project.agents, name) ? project.agents[name] : undefined;
  if (!a) throw new ConfigError(`Agent "${name}" is not a member of project "${project.name}" (members: ${Object.keys(project.agents).join(", ")}).`);
  return { ...project, agents: { [name]: a } };
}
