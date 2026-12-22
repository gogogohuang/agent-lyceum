import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const THREAD = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** `token_count` follows every model call, so the last one is near the end of the file. */
const TAIL = 1024 * 1024;

/** `sessions/<yyyy>/<mm>/<dd>` of the days around the thread's creation (its id is a UUIDv7; the folder uses local time). */
function dayDirs(root: string, thread: string): string[] {
  const created = Number.parseInt(thread.replace(/-/g, "").slice(0, 12), 16);
  return [0, -1, 1].map((d) => {
    const t = new Date(created + d * 86_400_000);
    return path.join(root, String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, "0"), String(t.getDate()).padStart(2, "0"));
  });
}

function tail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Context size after a Codex thread's last model call, and its model's window, from the thread's rollout file (codex-cli 0.179.0).
 * The file is not a documented interface: anything unexpected reads as unknown, and the caller then starts a new session.
 */
export function codexContext(thread: string, home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")): { contextTokens?: number; contextWindow?: number } {
  if (!THREAD.test(thread)) return {};
  try {
    for (const dir of dayDirs(path.join(home, "sessions"), thread)) {
      const name = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.startsWith("rollout-") && f.endsWith(`-${thread}.jsonl`)) : undefined;
      if (!name) continue;
      for (const line of tail(path.join(dir, name)).split("\n").reverse()) {
        if (!line.includes('"token_count"')) continue;
        let info: { last_token_usage?: { total_tokens?: unknown }; model_context_window?: unknown } | undefined;
        try {
          const j = JSON.parse(line);
          if (j.payload?.type !== "token_count") continue;
          info = j.payload.info;
        } catch {
          return {}; // a line cut short
        }
        const tokens = info?.last_token_usage?.total_tokens;
        const window = info?.model_context_window;
        if (typeof tokens === "number" && tokens > 0 && typeof window === "number" && window > 0) return { contextTokens: tokens, contextWindow: window };
        return {}; // an older count would be out of date
      }
    }
  } catch {
    // unreadable: unknown
  }
  return {};
}
