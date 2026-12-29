import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRunState, type RunState } from "./run-store.js";

// Only the dispatcher writes state. A delayed CLI write cannot pause a later resume.
function marker(dir: string, epoch: string) {
  if (!/^[a-f0-9]{32}$/.test(epoch)) throw Error("Invalid pause epoch");
  return join(dir, "pause-" + epoch);
}

export function pauseRequested(dir: string, state: RunState): boolean {
  return !state.end_reason && !!state.pause_epoch && existsSync(marker(dir, state.pause_epoch));
}

export function requestPause(dir: string, state: RunState) {
  if (state.end_reason) return state.end_reason;
  if (!state.pause_epoch) throw Error("This dispatcher does not support safe pause.");
  try {
    writeFileSync(marker(dir, state.pause_epoch), "", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const current = loadRunState(dir);
  if (current.end_reason) return current.end_reason;
  if (current.pause_epoch !== state.pause_epoch) throw Error("Run changed. Check status before requesting pause again.");
  return "pause_requested";
}
