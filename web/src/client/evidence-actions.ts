import type { Body } from "../commands";

type Target = { project: string; run: string };
export type Permission = "blocked" | "legacy" | "answer" | "resume" | "followup" | "both";

export function permitted(mode: Permission | null, target: Target, body: Body) {
  if (!mode || mode === "blocked" || target.project !== body.project || target.run !== body.run) return false;
  if (body.answer === true) return mode === "answer" && !body.followup;
  if (mode === "answer") return false;
  if (mode === "legacy" || mode === "both") return true;
  return body.followup ? mode === "followup" && typeof body.followup === "string" && !!body.followup.trim()
    : mode === "resume";
}

// Page lifetime, independent of keyed dialogs and the selected project.
type Pending = { phase: "posting" | "refresh" } | { phase: "job"; id: string };
const pending = new Map<string, Pending>();
const listeners = new Set<() => void>();
export function subscribePending(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function pendingFor(project: string, run: string) {
  return pending.get(JSON.stringify([project, run]));
}
function change(key: string, value?: Pending) {
  if (value) pending.set(key, value);
  else pending.delete(key);
  for (const notify of listeners) notify();
}
export function terminal(project: string, run: string, id: string) {
  const current = pendingFor(project, run);
  if (current?.phase !== "job" || current.id !== id) return false;
  change(JSON.stringify([project, run]), { phase: "refresh" });
  return true;
}
export function refreshed(project: string, run: string) {
  if (pendingFor(project, run)?.phase === "refresh") change(JSON.stringify([project, run]));
}

export function createGate(target: Target, reconcile: (deny: boolean) => void, solo = true) {
  let mode: Permission | null = null;
  const key = JSON.stringify([target.project, target.run]);
  let busy = false;
  let denied = false;
  const allowed = (body: Body) => !denied && permitted(mode, target, body);
  return {
    allowed,
    update(next: Permission | null) { mode = next; },
    begin(body: Body) {
      if (busy || !allowed(body)) return false;
      if (solo && pending.has(key)) return false;
      if (solo) pending.set(key, { phase: "posting" });
      busy = true;
      return true;
    },
    finish(kind?: string, jobId?: string) {
      if (solo && busy) change(key, kind === "job" && jobId ? { phase: "job", id: jobId } : undefined);
      busy = false;
      if (mode === null || kind === "invalid") return;
      denied ||= kind === "stale";
      if (solo) {
        mode = "blocked";
        reconcile(denied);
      }
    },
  };
}

export type ActionGate = ReturnType<typeof createGate>;
