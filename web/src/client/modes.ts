import type { WatchFrame } from "../types";
import { focusReport } from "./view";

export type Mode = "team" | "solo";

export function modeFor(frame?: WatchFrame, id?: string): Mode {
  const run = (id ? frame?.runs?.[id] : frame && focusReport(frame))?.run ?? frame?.report?.run;
  if (run) return run.solo_agent ? "solo" : "team";
  return frame?.report?.agents.length === 1 ? "solo" : "team";
}

// Keep the roster for creating tasks, but never let the single-report fallback leak a different run.
export function modeFrame(frame: WatchFrame, mode: Mode): WatchFrame {
  const matches = (agent?: string) => Boolean(agent) === (mode === "solo");
  const runs = Object.fromEntries(Object.entries(frame.runs ?? {}).filter(([, r]) => r.run && matches(r.run.solo_agent)));
  const report = frame.report;
  return {
    ...frame,
    runs,
    report: report?.run && !matches(report.run.solo_agent) ? { ...report, run: undefined } : report,
  };
}

export function modeLink(mode: Mode, project?: string, run?: string) {
  return ["#!" + mode, ...[project, run].filter((s): s is string => !!s).map(encodeURIComponent)].join("/");
}

export const pages = ["overview", "history", "usage", "tidy", "tools", "jobs", "decisions"] as const;
export type Page = (typeof pages)[number];

export function parseRoute(hash: string): { mode?: Mode; project?: string; run?: string; view?: Page } {
  try {
    const parts = hash.replace(/^#/, "").split("/").map(decodeURIComponent);
    const first = parts[0];
    const view = pages.find((page) => first === "!" + page);
    if (view) return parts[1] ? { view, project: parts[1], run: parts[2] } : { view };
    const mode = first === "!solo" ? "solo" : first === "!team" ? "team" : undefined;
    if (mode) parts.shift();
    return { mode, project: parts[0], run: parts.slice(1).join("/") || undefined };
  } catch {
    return {};
  }
}
