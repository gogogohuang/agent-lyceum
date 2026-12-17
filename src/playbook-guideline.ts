import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { sha256Of } from "./context-manifest.js";
import { isRealDir, readRegularFileNoFollow } from "./fs-util.js";
import type { Playbook } from "./playbook.js";

export function resolveGuideline(project: ResolvedProject, name: Playbook) {
  for (const root of [project.paths.root, project.home]) {
    const dir = path.join(root, "playbooks", name);
    if (!isRealDir(dir)) continue;
    const text = readRegularFileNoFollow(path.join(dir, "PLAYBOOK.md"))?.toString("utf8");
    if (text?.trim()) return { text, sha256: sha256Of(text) };
  }
  return "missing";
}
