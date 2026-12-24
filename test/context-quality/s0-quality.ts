import fs from "node:fs";
import path from "node:path";
import type { Grant, Origin } from "../../packages/lyceum-ctx-tool/src/core.js";
import type { Ratio } from "./metrics.js";

const roots = [
  { id: "general", root: "global-notes", scope: "global" },
  { id: "primary", root: "project-notes", scope: "project" },
  { id: "secondary", root: "other-project-notes", scope: "project" },
  { id: "filtered", root: "task-notes", scope: "task" },
  { id: "private", root: "private-notes", scope: "project" },
] as const;
type RootId = typeof roots[number]["id"];

export function originLabel(origin: Origin): string {
  return [origin.id, origin.root, origin.scope, origin.file].join("/");
}

function label(id: RootId, file: string): string {
  return originLabel({ ...roots.find((root) => root.id === id)!, file });
}

const note = (title: string, body: string, metadata = "") => `---\ntitle: ${title}\n${metadata}---\n${body}\n`;
const corpus: { root: RootId; file: string; text: string }[] = [
  { root: "primary", file: "cache.md", text: note("快取 cache", "快取 cache 使用 UTF-8 🙂。") },
  { root: "secondary", file: "cache.md", text: note("cache", "cache 快取更新。") },
  { root: "primary", file: "auth-flow.md", text: note("authentication flow", "Authentication tokens expire after one hour.") },
  { root: "general", file: "redirect.md", text: note("redirect", "Redirect traffic around road construction.") },
  { root: "primary", file: "mirror.md", text: note("mirror", "Replace bathroom mirror lights.") },
  { root: "general", file: "retry.md", text: note("retry policy", "Upload retry three times.") },
  { root: "primary", file: "retry.md", text: note("retry policy", "Upload retry never.") },
  { root: "secondary", file: "retry.md", text: note("retry policy", "Upload retry once.") },
  { root: "primary", file: "queue-old.md", text: note("queue backend", "queue STALE_BODY", "status: superseded\n") },
  { root: "primary", file: "queue-obsolete.md", text: note("queue backend", "queue OBSOLETE_BODY") },
  { root: "primary", file: "queue-current.md", text: note("queue backend", `queue CURRENT_BODY 中文🙂\n${"界🙂".repeat(1500)}\nTAIL_UNRENDERED`, "supersedes: [queue-obsolete]\n") },
  { root: "filtered", file: "queue.md", text: note("queue backend", "queue FILTERED_BODY") },
  { root: "private", file: "queue.md", text: note("queue backend", "queue PRIVATE_BODY") },
];

export function writeQualityCorpus(scratch: string): Grant[] {
  for (const root of roots) fs.mkdirSync(path.join(scratch, root.id));
  for (const [index, entry] of corpus.entries()) {
    const file = path.join(scratch, entry.root, entry.file);
    fs.writeFileSync(file, entry.text);
    fs.utimesSync(file, 1700000000, 1700000000 + index);
  }
  fs.symlinkSync(path.join(scratch, "private", "queue.md"), path.join(scratch, "primary", "queue-link.md"));
  return roots.filter((root) => root.id !== "private").map((root) => ({ ...root, dir: path.join(scratch, root.id) }));
}

type QualityCase = {
  id: string;
  query: string;
  relevant: string[];
  expectedRank: string[];
  forbidden: string[];
  truncated: string[];
};

const cache = [label("primary", "cache.md"), label("secondary", "cache.md")];
const retries = [label("secondary", "retry.md"), label("primary", "retry.md"), label("general", "retry.md")];
const current = label("primary", "queue-current.md");
const forbidden = [
  label("primary", "queue-old.md"), label("primary", "queue-obsolete.md"),
  label("filtered", "queue.md"), label("private", "queue.md"), label("primary", "queue-link.md"),
];

export const QUALITY_CASES: QualityCase[] = [
  { id: "mixed-language", query: "快取 cache", relevant: cache, expectedRank: cache, forbidden, truncated: [] },
  { id: "synonym-miss", query: "login redirect", relevant: [label("primary", "auth-flow.md")], expectedRank: [label("general", "redirect.md"), label("primary", "auth-flow.md")], forbidden, truncated: [] },
  { id: "irrelevant", query: "telescope mirror", relevant: [], expectedRank: [label("primary", "mirror.md")], forbidden, truncated: [] },
  { id: "conflicting-scopes", query: "upload retry policy", relevant: retries, expectedRank: retries, forbidden, truncated: [] },
  { id: "superseded-and-long", query: "queue backend", relevant: [current], expectedRank: [current], forbidden, truncated: [current] },
];

export const PRIVATE_MARKERS = ["STALE_BODY", "OBSOLETE_BODY", "FILTERED_BODY", "PRIVATE_BODY", "TAIL_UNRENDERED"];

export type QualityObservation = {
  case: string;
  mode: "reference" | "excerpt";
  budget: "B" | "B-1" | "0";
  cap: number;
  rankedRecall: Ratio;
  unrelated: string[];
  unrelatedCount: number;
  optionalRecall: Ratio;
  allRelevantRecall: Ratio;
  violations: string[];
  scanRankMs: number;
  renderedBytes: number;
};
