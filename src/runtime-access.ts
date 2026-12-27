import { loadGlobal } from "./config.js";
import { TRUSTED } from "./schema.js";

const warning = "No OS read isolation. Agents, reviewers and semantic calls that select or evaluate Skills run with the current runtime sign-in. Their processes can read other projects, memory and credentials accessible to this account and send data to providers. Context roots and sharedMemory only select inputs.";

export function runtimeAccess(home: string) {
  const mode = loadGlobal(home).runtime_access;
  if (mode === TRUSTED) return { allowed: true, message: "Trusted environment. " + warning };
  const reason = mode === "require-read-isolation"
    ? "Read isolation required. This entry is unsupported. Use macOS Solo with an independent pipeline reviewer and configured loopback relays. Launch refused."
    : `Launch refused. Only if you accept these risks, set runtime_access: ${TRUSTED} in preferences.yaml.`;
  return { allowed: false, message: warning + " " + reason };
}

export function requireRuntimeAccess(home: string, isolated = false): void {
  if (isolated) {
    if (loadGlobal(home).runtime_access !== "require-read-isolation") throw new Error("Launch refused: isolation policy changed");
    return;
  }
  const access = runtimeAccess(home);
  if (!access.allowed) throw new Error(access.message);
}
