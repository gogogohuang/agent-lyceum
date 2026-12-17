import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PersonaScore } from "./persona.js";

export interface ManifestItem {
  /** Stable id for the item (`memret:<scope>:<file>`, `persona:<name>`, `skill:<name>`, `instructions:<path>`): what the selector reports as dropped. */
  id: string;
  kind: "instructions" | "persona" | "memory" | "skill";
  source: string;
  sha256: string;
  reason: string;
  scope?: string;
  score?: number;
  /** False when the context selector dropped it: it was found but the agent was never shown it. */
  shown: boolean;
  bytes: number;
}
/** What a caller hands over: `text` is the exact content shown, kept as a snapshot next to the manifest and not inside it. */
export type ManifestItemInput = Omit<ManifestItem, "shown" | "bytes"> & { text: string };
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
  /** Over the items the agent was actually shown. */
  context_sha256: string;
}

export const sha256Of = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

const contextHash = (items: readonly ManifestItem[]): string =>
  sha256Of(items.filter((x) => x.shown).map((x) => `${x.kind}:${x.source}:${x.sha256}`).join("\n"));

export interface BuiltManifest extends ContextManifest {
  /** Not serialized: the content behind each item, for `writeManifest` to snapshot. */
  snapshots: Map<string, string>;
}

export function buildManifest(i: {
  round: number;
  items: ManifestItemInput[];
  candidates: PersonaScore[];
  selected?: string;
  override?: string;
  missingSkills?: string[];
}): BuiltManifest {
  const sorted = [...i.items].sort((a, b) => a.source.localeCompare(b.source));
  const snapshots = new Map(sorted.map((x) => [x.sha256, x.text] as const));
  const items: ManifestItem[] = sorted.map(({ text, ...rest }) => ({ ...rest, shown: true, bytes: Buffer.byteLength(text, "utf8") }));
  return {
    schema_version: 2,
    stage: "assemble",
    round: i.round,
    items,
    persona_candidates: i.candidates,
    persona_selected: i.selected ?? null,
    persona_override: i.override ?? null,
    missing_skills: i.missingSkills ?? [],
    context_sha256: contextHash(items),
    snapshots,
  };
}

/** Writes `context-manifest.json` and, next to it, one `content/<sha256>.txt` per item: the manifest says what was shown, the snapshot says what it said. */
export function writeManifest(stageDir: string, m: BuiltManifest | ContextManifest): string {
  fs.mkdirSync(stageDir, { recursive: true });
  const { snapshots, ...plain } = m as BuiltManifest;
  if (snapshots?.size) {
    const dir = path.join(stageDir, "content");
    fs.mkdirSync(dir, { recursive: true });
    for (const [sha, text] of snapshots) fs.writeFileSync(path.join(dir, `${sha}.txt`), text);
  }
  const file = path.join(stageDir, "context-manifest.json");
  fs.writeFileSync(file, `${JSON.stringify(plain, null, 2)}\n`);
  return file;
}

/** After the prompt is built: mark the items the selector dropped as not shown, and re-hash over what the agent actually got. */
export function sealManifest(file: string, droppedIds: ReadonlySet<string>): ContextManifest {
  const m = JSON.parse(fs.readFileSync(file, "utf8")) as ContextManifest;
  m.items = m.items.map((x) => (droppedIds.has(x.id) ? { ...x, shown: false } : x));
  m.context_sha256 = contextHash(m.items);
  fs.writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
  return m;
}
