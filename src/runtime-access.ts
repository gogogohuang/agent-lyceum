import { loadGlobal } from "./config.js";
import { TRUSTED } from "./schema.js";

const warning = "No OS read isolation. Agents and reviewers can read other projects, memory and credentials accessible to this account and send data to providers. Context roots and sharedMemory only select inputs.";

export function runtimeAccess(home: string) {
  const mode = loadGlobal(home).runtime_access;
  if (mode === TRUSTED) return { allowed: true, message: "Trusted environment. " + warning };
  const reason = mode === "require-read-isolation"
    ? "Read isolation required but unsupported on every runtime. Launch refused."
    : `Launch refused. Only if you accept these risks, set runtime_access: ${TRUSTED} in team.yaml.`;
  return { allowed: false, message: warning + " " + reason };
}

export function requireRuntimeAccess(home: string): void {
  const access = runtimeAccess(home);
  if (!access.allowed) throw new Error(access.message);
}
