import { createRequire } from "node:module";
import { join } from "node:path";
import { packageRootFrom } from "./package-layout.js";

// tsx also loads Core from CJS children. Keep both Skill modules synchronous
// and let missing or invalid package files abort initialization.
const requireSkill = createRequire(import.meta.url);
const scripts = join(packageRootFrom(import.meta.url), "skills/lyceum/scripts");

export const intentSource = requireSkill(join(scripts, "intent-source.mjs"));
export const intentScope = requireSkill(join(scripts, "intent-scope.mjs"));
