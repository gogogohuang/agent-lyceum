import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PersonaScore } from "./persona.js";

export interface ManifestItem {
  kind: "instructions" | "persona" | "memory" | "skill";
  source: string;
  sha256: string;
  reason: string;
  scope?: string;
  score?: number;
}
export interface ContextManifest {
  schema_version: 1;
  stage: "assemble";
  round: number;
  items: ManifestItem[];
  persona_candidates: PersonaScore[];
  persona_selected: string | null;
  persona_override: string | null;
  context_sha256: string;
}

export const sha256Of = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

export function buildManifest(i: { round: number; items: ManifestItem[]; candidates: PersonaScore[]; selected?: string; override?: string }): ContextManifest {
  const items = [...i.items].sort((a, b) => a.source.localeCompare(b.source));
  const context_sha256 = sha256Of(items.map((x) => `${x.kind}:${x.source}:${x.sha256}`).join("\n"));
  return {
    schema_version: 1,
    stage: "assemble",
    round: i.round,
    items,
    persona_candidates: i.candidates,
    persona_selected: i.selected ?? null,
    persona_override: i.override ?? null,
    context_sha256,
  };
}

export function writeManifest(stageDir: string, m: ContextManifest): string {
  fs.mkdirSync(stageDir, { recursive: true });
  const file = path.join(stageDir, "context-manifest.json");
  fs.writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
  return file;
}
