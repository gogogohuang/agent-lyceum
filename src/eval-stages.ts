import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
const manifest = z.object({
  round: z.number(),
  context_sha256: z.string().optional(),
  persona_selected: z.string().nullable(),
  persona_override: z.string().nullable().optional(),
  missing_skills: z.array(z.string()),
  items: z.array(
    z.object({
      kind: z.enum(["persona", "memory", "skill", "instructions"]),
      id: z.string(),
      sha256: z.string().optional(),
      bytes: z.number().nonnegative(),
      shown: z.boolean().nullable(),
      origin: z.enum(["directive", "plan"]).optional(),
      plan_id: z.string().optional(),
    }),
  ),
});
export function manifests(dir: string) {
  const root = path.join(dir, "stages");
  if (!isRealDir(root)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .flatMap((e) => {
      if (!e.isDirectory() || !/^assemble-r\d+$/.test(e.name)) return [];
      const read = readRegularFileCappedNoFollow(path.join(root, e.name, "context-manifest.json"), 8 * 1024 * 1024);
      if (!read.ok || read.truncated) return [];
      try {
        const parsed = manifest.parse(JSON.parse(read.buf.toString("utf8")));
        return e.name === "assemble-r" + parsed.round ? [parsed] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.round - b.round);
}

export function reviewMs(dir: string) {
  let start: number | undefined, total: number | undefined;
  for (const file of ["log.1.jsonl", "log.jsonl"]) {
    const read = readRegularFileCappedNoFollow(path.join(dir, file), 16 * 1024 * 1024);
    if (!read.ok || read.truncated) continue;
    for (const line of read.buf.toString("utf8").split("\n")) {
      try {
        const e = JSON.parse(line);
        if (e.stage !== "review") continue;
        const ts = Date.parse(e.ts);
        if (e.event === "stage-start") start = ts;
        if (e.event === "stage-end" && start !== undefined) {
          if (ts >= start) total = (total ?? 0) + ts - start;
          start = undefined;
        }
      } catch {
        /* Ignore incomplete log lines. */
      }
    }
  }
  return total;
}
