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

export function createGate(target: Target, reconcile: (deny: boolean) => void, solo = true) {
  let mode: Permission | null = null;
  let busy = false;
  let denied = false;
  const allowed = (body: Body) => !denied && permitted(mode, target, body);
  return {
    allowed,
    update(next: Permission | null) { mode = next; },
    begin(body: Body) {
      if (busy || !allowed(body)) return false;
      busy = true;
      return true;
    },
    finish(kind?: string) {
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
