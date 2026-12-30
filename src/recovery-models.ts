import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveCallAgent } from "./call.js";
import { loadGlobal, projectForRun, resolveProject, withRunModels, type ResolvedProject } from "./config.js";
import { packageRootFrom } from "./package-layout.js";
import { configRoot } from "./paths.js";
import { checkRecovery } from "./recovery.js";
import { policyDigest } from "./recovery-wake.js";
import type { RunState } from "./run-store.js";
import { EFFORTS, RUNTIMES } from "./schema.js";

const selection = z.strictObject({
  model: z.string().min(1), runtime: z.enum(RUNTIMES).optional(), effort: z.enum(EFFORTS).optional(),
  fallback: z.array(z.never()).max(0).optional(),
});
const models = z.strictObject({
  developer: selection, reviewer: selection,
  coordinator: selection.optional(), inspector: selection.optional(),
});

// Only the built-in Solo preset and explicit model selections. No custom roles,
// runtime consent, command definitions, permissions or fallback chains are restored.
export function captureRunModels(p: ResolvedProject, name: string) {
  if (name !== "developer" || p.pipeline.reviewer !== "reviewer" || !p.pipeline.enabled) return;
  try {
    if (fs.lstatSync(p.paths.config, { throwIfNoEntry: false })) return;
    const g = loadGlobal(p.home, p.name);
    if (g.model_tiers || g.tidy) return;
    const parsed = models.safeParse(g.agents);
    if (!parsed.success) return;
    const defaults = path.join(packageRootFrom(import.meta.url), "defaults");
    for (const [role, pin] of Object.entries(parsed.data)) {
      const agent = role === "reviewer" ? resolveCallAgent(p.home, role, p.name) : p.agents[role];
      if (!agent || agent.agentMd !== path.join(defaults, role, "AGENT.md") || agent.model !== pin.model || agent.effort !== pin.effort ||
        (pin.runtime && pin.runtime !== agent.runtime) || agent.fallback.length) return;
    }
    return parsed.data;
  } catch { return; } // No complete selection. Keep the ordinary fail-closed policy comparison.
}

export function withRecoveredModels<T>(project: ResolvedProject, dir: string, state: RunState | undefined, run: (project: ResolvedProject) => T): T {
  if (!state?.recovery) return run(project);
  // CLI preflight and dispatch both compare policy before opening the session.
  // Bind verification even when there are no saved models to restore.
  const p = projectForRun(project, state);
  if (state.solo_agent !== "developer" || fs.lstatSync(configRoot(), { throwIfNoEntry: false })) return run(p);
  if (dir !== path.join(p.paths.runs, state.run_id)) throw new Error("Recovery policy conflict: wrong run directory");
  const task = checkRecovery(dir, state)[0]!;
  if (task.data.models === undefined) return run(p); // Legacy runs still require the original policy digest.
  const saved = models.parse(task.data.models);
  return withRunModels(p.home, p.name, saved, () => {
    const restored = projectForRun(resolveProject(p.home, p.name), state);
    const developer = restored.agents.developer;
    const pin = state.solo_pin;
    if (!developer || !pin || pin.model !== developer.model || pin.runtime !== developer.runtime || pin.effort !== developer.effort ||
        p.dir !== restored.dir || p.pipeline.reviewer !== "reviewer" ||
        JSON.stringify(captureRunModels(restored, "developer")) !== JSON.stringify(saved)) {
      throw new Error("Recovery policy conflict: inconsistent Solo selection");
    }
    // Keep the caller's live settings. Replay only selections, then compare every original grant.
    const agents = { ...p.agents };
    for (const name of Object.keys(saved)) {
      if (name === "reviewer") continue;
      const a = agents[name];
      const model = restored.agents[name];
      if (!a || !model || a.runtime !== model.runtime || (a.model && a.model !== model.model) ||
          (a.effort && a.effort !== model.effort)) throw new Error("Recovery policy conflict: changed model");
      agents[name] = { ...a, model: model.model, effort: model.effort };
    }
    const effective = { ...p, agents };
    const policy = policyDigest(effective, "developer");
    if (policy !== policyDigest(restored, "developer")) throw new Error("Recovery policy conflict: changed project");
    checkRecovery(dir, state, policy);
    return run(effective);
  });
}
