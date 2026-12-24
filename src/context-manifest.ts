import { diagnosticJson } from "./redaction.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PersonaScore } from "./persona.js";

export interface ManifestItem {
  plan_id?: string;
  origin?: "plan" | "directive";
  /** Stable id for the item (`memret:<scope>:<file>`, `persona:<name>`, `skill:<name>`, `instructions:<path>`): what the selector reports as dropped. */
  id: string;
  kind: "instructions" | "persona" | "memory" | "skill";
  source: string;
  sha256: string;
  reason: string;
  scope?: string;
  score?: number;
  /**
   * true: placed in the prompt. false: found, but the context selector dropped it, so the agent was never shown it.
   * null: loaded by the runtime itself (the repo's AGENTS.md / CLAUDE.md), which lyceum cannot see: unverified either way.
   */
  shown: boolean | null;
  bytes: number;
  /** Found, but left out before the prompt was built: by the plan, or because the task itself rules it out. Always `shown: false`. */
  exclusion?: Exclusion;
}
export interface Exclusion {
  stage: "plan" | "task";
  reason: string;
}
/** What a caller hands over: `text` is the exact content shown, kept as a snapshot next to the manifest and not inside it. */
export type ManifestItemInput = Omit<ManifestItem, "shown" | "bytes"> & { text: string; viaRuntime?: boolean };
export interface ContextManifest {
  schema_version: 2;
  stage: "assemble";
  round: number;
  items: ManifestItem[];
  persona_candidates: PersonaScore[];
  persona_selected: string | null;
  persona_override: string | null;
  /** Skills a task or the chosen persona asked for that no skill folder had. */
  missing_skills: string[];
  /** Every id the context selector dropped, manifest item or not (a provider block, a queued mail title): set when the manifest is sealed. */
  dropped: string[];
  /** Things that were skipped rather than failing the wake, e.g. a persona.yaml that does not parse. */
  warnings: string[];
  /** Over every item except the ones the selector dropped (runtime-loaded items count: their content shapes the run), plus the ids that were dropped. */
  context_sha256: string;
}

export const sha256Of = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

const contextHash = (items: readonly ManifestItem[], dropped: readonly string[]): string =>
  sha256Of([...items.filter((x) => x.shown !== false).map((x) => `${x.kind}:${x.source}:${x.sha256}`), ...[...dropped].sort().map((id) => `dropped:${id}`)].join("\n"));

export interface BuiltManifest extends ContextManifest {
  /** Not serialized: the content behind each item, for in-memory inspection only. */
  snapshots: Map<string, string>;
}

export function buildManifest(i: {
  round: number;
  items: ManifestItemInput[];
  candidates: PersonaScore[];
  selected?: string;
  override?: string;
  missingSkills?: string[];
  warnings?: string[];
}): BuiltManifest {
  const sorted = [...i.items].sort((a, b) => a.source.localeCompare(b.source));
  const snapshots = new Map(sorted.map((x) => [x.sha256, x.text] as const));
  const items: ManifestItem[] = sorted.map(({ text, viaRuntime, ...rest }) => ({ ...rest, shown: rest.exclusion ? false : viaRuntime ? null : true, bytes: Buffer.byteLength(text, "utf8") }));
  return {
    schema_version: 2,
    stage: "assemble",
    round: i.round,
    items,
    persona_candidates: i.candidates,
    persona_selected: i.selected ?? null,
    persona_override: i.override ?? null,
    missing_skills: i.missingSkills ?? [],
    warnings: i.warnings ?? [],
    dropped: [],
    context_sha256: contextHash(items, []),
    snapshots,
  };
}

/** Write through a temporary name and rename, so an interrupted write never leaves a half-written record under the real name. */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Persist only metadata. Even dropped candidates may contain private memory. */
export function writeManifest(stageDir: string, m: BuiltManifest | ContextManifest): string {
  fs.mkdirSync(stageDir, { recursive: true });
  const { snapshots: _snapshots, ...plain } = m as BuiltManifest;
  const file = path.join(stageDir, "context-manifest.json");
  writeAtomic(file, `${diagnosticJson(plain, 2)}\n`);
  return file;
}

/**
 * After the prompt is built: a copy with the items the selector dropped marked as not shown and the hash redone. Pure, so the manifest
 * is written once, already sealed: a record on disk never claims content was shown that the agent did not get.
 */
export function sealManifest(m: BuiltManifest, droppedIds: ReadonlySet<string>): BuiltManifest {
  const items = m.items.map((x) => (droppedIds.has(x.id) && x.shown === true ? { ...x, shown: false } : x));
  const dropped = [...droppedIds].sort();
  return { ...m, items, dropped, context_sha256: contextHash(items, dropped) };
}
