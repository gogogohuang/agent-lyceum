import fs from "node:fs";
import path from "node:path";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import { countInjections, type DupReport, type DupSource, findDuplicates } from "./context-dup.js";
import type { EvalRun } from "./eval-metrics.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { commonFile, memoryDirs } from "./policy.js";
import { effectiveActive, listRecords, RECORD_KINDS } from "./records.js";
import { readWakeMetricsForRun } from "./wake-metrics-read.js";

/** An agent whose same-prompt duplicate text reaches this many bytes makes the verdict "significant". */
export const DUP_SIGNIFICANT_BYTES = 1024;

const FILE_CAP = 256 * 1024;
const MAX_DEPTH = 4;
const MAX_FILES = 200;
const TOP_GROUPS = 3;
const TOP_INJECTIONS = 10;

export interface ContextAuditReport {
  agents: { name: string; promptFileBytes: number; samePromptDuplicateBytes: number; groups: DupReport["groups"] }[];
  crossFile: { persona: DupReport };
  injections: { id: string; count: number }[] | null;
  wakesWithItems: number | null;
  skippedFiles: number;
  significant: boolean;
}

interface Skips {
  n: number;
}

/** Read one regular file (never through a symlink, at most 256 KiB); a refusal counts as skipped. */
function readSource(file: string, label: string, kind: DupSource["kind"], skips: Skips, optional = false): DupSource | undefined {
  const r = readRegularFileCappedNoFollow(file, FILE_CAP);
  if (!r.ok) {
    if (!(optional && r.reason === "open_error:ENOENT")) skips.n += 1;
    return undefined;
  }
  return { label, kind, text: r.buf.toString("utf8") };
}

/** Every `*.md` below `dir` (depth <= 4, <= 200 files), never through a symlink. */
function walkMarkdown(dir: string, skips: Skips): string[] {
  const out: string[] = [];
  const visit = (d: string, depth: number): void => {
    let names: string[];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(d, n);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        skips.n += 1;
      } else if (st.isDirectory()) {
        if (depth < MAX_DEPTH) visit(p, depth + 1);
        else skips.n += 1;
      } else if (st.isFile() && n.endsWith(".md")) {
        if (out.length < MAX_FILES) out.push(p);
        else skips.n += 1;
      }
    }
  };
  try {
    if (!fs.lstatSync(dir).isDirectory()) {
      skips.n += 1;
      return out;
    }
  } catch {
    return out; // a missing memory dir is normal
  }
  visit(dir, 1);
  return out;
}

function agentSources(project: ResolvedProject, agent: ResolvedAgent, skips: Skips): { persona: DupSource | undefined; all: DupSource[] } {
  const persona = readSource(agent.agentMd, "persona", "persona", skips, true);
  const all: DupSource[] = persona ? [persona] : [];
  const common = readSource(commonFile(project), "COMMON.md", "common", skips, true);
  if (common) all.push(common);
  for (const kind of RECORD_KINDS) {
    for (const r of effectiveActive(listRecords(project, kind))) {
      all.push({ label: `records/${kind}/${r.id}`, kind: "records", text: r.body });
    }
  }
  for (const dir of memoryDirs(agent)) {
    for (const f of walkMarkdown(dir, skips)) {
      const s = readSource(f, `memory/${path.relative(dir, f)}`, "memory", skips);
      if (s) all.push(s);
    }
  }
  return { persona, all };
}

export function buildContextAudit(project: ResolvedProject, runs: EvalRun[]): ContextAuditReport {
  const skips: Skips = { n: 0 };
  const agents: ContextAuditReport["agents"] = [];
  const personas: DupSource[] = [];
  for (const agent of Object.values(project.agents)) {
    const { persona, all } = agentSources(project, agent, skips);
    if (persona) personas.push({ ...persona, label: `persona:${agent.name}` });
    const dup = findDuplicates(all);
    agents.push({
      name: agent.name,
      promptFileBytes: all.reduce((n, s) => n + Buffer.byteLength(s.text, "utf8"), 0),
      samePromptDuplicateBytes: dup.duplicateBytes,
      groups: dup.groups,
    });
  }
  const rows: { includedContext?: { id: string }[] }[] = [];
  for (const run of runs) {
    if (!run.runDir) continue;
    for (const row of readWakeMetricsForRun(run.runDir).rows) if (row.includedContext !== undefined) rows.push(row);
  }
  const maxDup = agents.reduce((m, a) => Math.max(m, a.samePromptDuplicateBytes), 0);
  return {
    agents,
    crossFile: { persona: findDuplicates(personas) },
    injections: rows.length === 0 ? null : countInjections(rows),
    wakesWithItems: rows.length === 0 ? null : rows.length,
    skippedFiles: skips.n,
    significant: maxDup >= DUP_SIGNIFICANT_BYTES,
  };
}

export function formatContextAudit(r: ContextAuditReport): string {
  const lines: string[] = ["Context duplication audit", "", "Same-prompt duplicates (per agent)"];
  if (r.agents.length === 0) lines.push("  n/a");
  for (const a of r.agents) {
    lines.push(`  ${a.name}: ${a.samePromptDuplicateBytes} B duplicated of ${a.promptFileBytes} B in prompt files`);
    for (const g of a.groups.slice(0, TOP_GROUPS)) lines.push(`    ${g.bytes} B x${g.occurrences}: ${g.labels.join(", ")}`);
  }
  lines.push("", "Cross-file persona duplicates (maintenance cost; not repeated in one prompt)");
  const p = r.crossFile.persona;
  lines.push(`  ${p.duplicateBytes} B`);
  for (const g of p.groups.slice(0, TOP_GROUPS)) lines.push(`    ${g.bytes} B x${g.occurrences}: ${g.labels.join(", ")}`);
  lines.push("", "Injection frequency (top 10)");
  if (r.injections === null) lines.push("  n/a");
  else {
    lines.push(`  wakes with items: ${r.wakesWithItems ?? "n/a"}`);
    for (const i of r.injections.slice(0, TOP_INJECTIONS)) lines.push(`  ${i.id}: ${i.count}`);
  }
  lines.push("", `skipped files: ${r.skippedFiles}`, "bytes per source and selector savings: run lyceum eval wakes", "");
  lines.push(r.significant ? `significant duplication (>= ${DUP_SIGNIFICANT_BYTES} B in at least one agent)` : "no significant duplication");
  return `${lines.join("\n")}\n`;
}
