import { AsyncLocalStorage } from "node:async_hooks";
import type { RunnerOptions } from "./process-runner.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { parseProcStat } from "./project-lock.js";

// The isolated adapter builds a wrapped invocation and supplies its own options.
export const isolatedLifecycle = new AsyncLocalStorage<Pick<RunnerOptions, "onStarted" | "onStopped">>();

type Leader = { start: string; group: number } | "absent" | "unknown";
export type RuntimeStatus = "running" | "stopped" | "unknown";

// Use the group and start from a single observation. Never infer absence from
// failure to run ps. Linux ticks alone repeat across boots.
export function leader(pid: number): Leader {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = parseProcStat(stat);
      const group = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return ticks && boot && group ? { start: `proc:${boot}:${ticks}`, group } : "unknown";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unknown";
    }
  }
  const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "pgid=,lstart="], {
    encoding: "utf8", timeout: 2000, killSignal: "SIGKILL", env: { LC_ALL: "C", TZ: "UTC" },
  });
  if (ps.status === 1 && !ps.stderr && !ps.stdout.trim()) return "absent";
  const match = ps.status === 0 && ps.stdout.trim().match(/^(\d+)\s+([A-Za-z]{3} [A-Za-z]{3}\s+\d+ \d\d:\d\d:\d\d \d{4})$/);
  return match ? { group: Number(match[1]), start: match[2]! } : "unknown";
}

export function groupStatus(pid: number): RuntimeStatus {
  try {
    process.kill(-pid, 0); // existence only, never terminate on resume
    return "running";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "stopped" : "unknown";
  }
}

export function runtimeStatus(pid: number, start: string, observe = leader, group = groupStatus): RuntimeStatus {
  const current = observe(pid);
  if (current === "unknown") return "unknown";
  if (current !== "absent") return current.group === pid && current.start === start ? "running" : "unknown";
  // A departed leader can leave writers in its group.
  return group(pid);
}
