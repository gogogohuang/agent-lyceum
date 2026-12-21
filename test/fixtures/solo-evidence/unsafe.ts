import { lstatSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { historicalRun } from "./history.js";

// Expected replay diagnostics, never stored in the input. Even ordinary legacy data lacks a manifest.
export const blockedReasons = {
  ordinary: "missing manifest",
  ancestor: "symlink ancestor of reviews/r1.md",
  leaf: "symlink task.md",
  nonregular: "nonregular task.md",
  oversized: "text exceeds 256 KiB",
  total: "archive exceeds 4 MiB",
  "invalid-json": "malformed state.json",
} as const;

export type ArchiveCase = keyof typeof blockedReasons;

/** Caller removes the dedicated scratch root, including any sibling symlink target. */
export function unsafeArchive(root: string, scenario: ArchiveCase) {
  const { dir } = historicalRun(resolve(root), "legacy");
  const task = join(dir, "task.md");
  const outside = dir + "-outside";
  const limit = 256 * 1024;
  switch (scenario) {
    case "ancestor":
    case "leaf": {
      const path = scenario === "ancestor" ? join(dir, "reviews") : task;
      renameSync(path, outside);
      symlinkSync(outside, path, scenario === "ancestor" ? "dir" : "file");
      break;
    }
    case "nonregular":
      renameSync(task, outside);
      mkdirSync(task);
      break;
    case "oversized":
      writeFileSync(task, "a".repeat(limit) + "!");
      break;
    case "total": {
      const overhead = ["state.json", "task.md", "result.md", "reviews/r1.md"]
        .reduce((sum, file) => sum + lstatSync(join(dir, file)).size, 0);
      for (let n = 1; n <= 17; n++) {
        writeFileSync(join(dir, "done-" + n + ".md"), "a".repeat(n === 17 ? 1 + 16 * 1024 - overhead : limit - 1024));
      }
      break;
    }
    case "invalid-json":
      writeFileSync(join(dir, "state.json"), '{"schema_version":4,');
      break;
    case "ordinary":
      break;
  }
  return { dir, expected: { status: "BLOCKED" as const, reason: blockedReasons[scenario] } };
}
