import fs from "node:fs";
import path from "node:path";
import { assertRealChain } from "../fs-util.js";
import { isInside } from "../paths.js";
import type { WakeInput } from "./types.js";

export class ReviewerLocationError extends Error {}

function checkoutRoot(dir: string): string {
  const real = fs.realpathSync.native(dir);
  // A registered project can be a subdirectory of its checkout.
  for (let current = real; ; current = path.dirname(current)) {
    if (fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false })) return current;
    if (current === path.dirname(current)) return real;
  }
}

// Check before mkdir and again before allocating any control files. This is
// independent of the optional reviewer TMPDIR and never relies on its grant.
export function reviewerLocation(input: WakeInput, prepared?: string): string | undefined {
  try {
    const result = checkLocation(input);
    if (prepared && (result !== prepared || fs.realpathSync.native(input.workDir) !== prepared)) {
      throw new Error("Directory changed during preparation");
    }
    return result;
  } catch (e) {
    throw new ReviewerLocationError(`Cannot verify reviewer control directory: ${(e as Error).message}`);
  }
}

function checkLocation(input: WakeInput): string | undefined {
  const { project, agent, workDir } = input;
  const { home, paths, run } = project;
  if (!input.policy || input.classifyOnly || input.isolated || project.solo || run?.layout !== "run" ||
      agent.name === project.lead || (agent.runtime !== "codex" && agent.runtime !== "claude-code")) return;

  const names = [project.name, run.id, agent.name];
  if (names.some(n => !n || n === "." || n === ".." || path.basename(n) !== n) ||
      !Object.hasOwn(project.agents, agent.name) || project.agents[agent.name]?.name !== agent.name ||
      paths.root !== path.join(home, "projects", project.name) || paths.runs !== path.join(paths.root, "runs") ||
      run.dir !== path.join(paths.runs, run.id) || workDir !== path.join(run.dir, "agents", agent.name)) {
    throw new Error("Reviewer control directory must match the Data project, run and agent");
  }

  assertRealChain(home, workDir, "Reviewer control files");
  const realHome = fs.realpathSync.native(home);
  const expected = path.join(realHome, "projects", project.name, "runs", run.id, "agents", agent.name);
  if (fs.realpathSync.native(run.dir) !== path.dirname(path.dirname(expected))) {
    throw new Error("Cannot confirm reviewer run directory in Data");
  }
  const roots = [checkoutRoot(project.dir), ...Object.values(project.workspaces ?? {}).map(ws => ws.root)];
  if (input.workspace) roots.push(input.workspace.root);
  for (const root of new Set(roots)) {
    const checkout = fs.realpathSync.native(root);
    if (isInside(checkout, expected) || isInside(expected, checkout)) {
      throw new Error("Reviewer control directory must be separate from the checkout");
    }
  }
  if (fs.lstatSync(workDir, { throwIfNoEntry: false }) && fs.realpathSync.native(workDir) !== expected) {
    throw new Error("Cannot confirm reviewer control directory in Data");
  }
  return expected;
}
