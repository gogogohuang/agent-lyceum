import { diagnosticJson } from "./redaction.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { packageRootFrom } from "./package-layout.js";
import type { ResolvedProject } from "./config.js";
import { commonFile } from "./policy.js";
import { effectiveActive, listRecords } from "./records.js";
import { atomicWrite } from "./fs-util.js";
import type { RoundOverride } from "./round-limit.js";
import { RoundOverrideEntry } from "./run-store.js";

/** What the team ran with, frozen at the start of a run. For eval only: never put it in an agent prompt. */
export interface EvalSnapshot {
  version: 1;
  lyceum_version: string;
  /** sha256 of each agent's AGENT.md; null when the file is missing. */
  agents: Record<string, string | null>;
  common_md_sha256: string | null;
  records: { decisions: string[]; lessons: string[] };
  /** `--max-rounds` given for this run, at its start or on a later resume. Absent: the project's `max_rounds` applied. Not a config change. */
  max_rounds_overrides?: RoundOverride[];
}

const FILE = "eval-snapshot.json";

function sha256File(file: string): string | null {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

function lyceumVersion(): string {
  try {
    const root = packageRootFrom(import.meta.url);
    const v = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : "unknown";
  } catch {
    return "unknown";
  }
}

export function buildEvalSnapshot(project: ResolvedProject): EvalSnapshot {
  const agents: Record<string, string | null> = {};
  for (const [name, a] of Object.entries(project.agents)) agents[name] = sha256File(a.agentMd);
  const ids = (kind: "decisions" | "lessons"): string[] => effectiveActive(listRecords(project, kind)).map((r) => r.id).sort();
  return {
    version: 1,
    lyceum_version: lyceumVersion(),
    agents,
    common_md_sha256: sha256File(commonFile(project)),
    records: { decisions: ids("decisions"), lessons: ids("lessons") },
  };
}

/** Writes `eval-snapshot.json` once; a second call leaves the first untouched. */
export function writeEvalSnapshot(runDir: string, snap: EvalSnapshot): void {
  try {
    fs.writeFileSync(path.join(runDir, FILE), `${diagnosticJson(snap, 2)}\n`, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

/** The one part of a snapshot that a resume may change. A run without a valid snapshot stays without one: what it started with is unknown. */
export function recordOverridesInSnapshot(runDir: string, overrides: RoundOverride[]): void {
  const snap = readEvalSnapshot(runDir);
  if (snap) atomicWrite(path.join(runDir, FILE), `${diagnosticJson({ ...snap, max_rounds_overrides: overrides }, 2)}\n`);
}

const isStr = (x: unknown): x is string => typeof x === "string";
const isStrOrNull = (x: unknown): x is string | null => x === null || typeof x === "string";
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function validSnapshot(v: unknown): v is EvalSnapshot {
  if (!isObj(v) || v.version !== 1) return false;
  if (!isStr(v.lyceum_version) || !isStrOrNull(v.common_md_sha256)) return false;
  if (!isObj(v.agents) || !Object.values(v.agents).every(isStrOrNull)) return false;
  if (v.max_rounds_overrides !== undefined && !RoundOverrideEntry.array().safeParse(v.max_rounds_overrides).success) return false;
  const r = v.records;
  return isObj(r) && Array.isArray(r.decisions) && r.decisions.every(isStr) && Array.isArray(r.lessons) && r.lessons.every(isStr);
}

/** A hand-edited or wrong-typed file counts as no snapshot (`undefined`), same as a missing one. */
export function readEvalSnapshot(runDir: string): EvalSnapshot | undefined {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(path.join(runDir, FILE), "utf8"));
    return validSnapshot(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
