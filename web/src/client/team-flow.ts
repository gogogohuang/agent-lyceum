import type { Run } from "../types";
import { confirmedRunning } from "./run-overview";

export type Connection = { from: string; to: string; type: string; state: "處理中" | "排隊中" | "已送出" };

// Keep the most recent evidence per direction and message type. A sent
// message can also appear in the queue or in the recipient's active wake.
export function teamFlow(run: Run, live: "up" | "down"): Connection[] {
  const edges = new Map<string, Connection>();
  function add(from: string, to: string, type: string, state: Connection["state"]) {
    if (!from || !to || to === "(done)") return;
    const key = JSON.stringify([from, to, type]);
    if (!edges.has(key)) edges.set(key, { from, to, type, state });
  }
  if (confirmedRunning(run, live)) {
    for (const [to, wake] of Object.entries(run.active ?? {})) {
      for (const mail of wake.handling ?? []) add(mail.from, to, mail.type, "處理中");
    }
    for (const mail of run.queue ?? []) add(mail.from, mail.agent, mail.type, "排隊中");
  }
  for (const wake of [...(run.wakes ?? [])].reverse()) {
    for (const mail of [...(wake.sent ?? [])].reverse()) add(wake.agent, mail.to, mail.type, "已送出");
  }
  return [...edges.values()];
}
