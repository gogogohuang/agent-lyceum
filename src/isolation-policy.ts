import { resolveCallAgent } from "./call.js";
import { loadGlobal, loadProjectRaw, type ResolvedProject } from "./config.js";
import { checkIsolation, isolationScopeProblem } from "./isolation.js";
import { requireRuntimeAccess } from "./runtime-access.js";
import type { RunState } from "./run-store.js";

export function checkRunAccess(project: ResolvedProject, owner?: string, resume?: RunState): boolean {
  const isolated = loadGlobal(project.home).runtime_access === "require-read-isolation";
  if (resume && !!resume.isolated !== isolated) throw new Error("Launch refused: cannot change the isolation mode of an existing run");
  if (!isolated) {
    requireRuntimeAccess(project.home);
    return false;
  }
  const reviewer = project.pipeline.reviewer;
  const agent = owner && project.agents[owner];
  if (!agent || !project.pipeline.enabled || !reviewer || reviewer === owner || !project.verify?.commands.length) {
    throw new Error("Launch refused: isolation requires Solo, verify commands and an independent solo.pipeline.reviewer");
  }
  const problem = isolationScopeProblem(project);
  if (problem) throw new Error("Launch refused: " + problem);
  const review = resolveCallAgent(project.home, reviewer, project.name);
  if (review.runtime === agent.runtime && loadProjectRaw(project.home, project.name).verify?.cross_runtime) throw new Error("verify.cross_runtime requires a different reviewer runtime");
  checkIsolation(agent);
  checkIsolation(review);
  return true;
}
