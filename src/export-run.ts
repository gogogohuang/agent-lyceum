import { diagnosticJson } from "./redaction.js";
import fs from "node:fs";
import path from "node:path";
import { deliveryEntries, LEDGER_FILE, readLedger } from "./review-ledger.js";

/** `log.jsonl` events worth exporting, by name prefix; everything else (wake-start, note, ...) is run-internal noise. */
const EXPORT_PREFIXES = ["stage-", "review", "fix-", "pipeline-", "verify-", "done"];

export interface ExportOptions {
  /** The implementation run id; defaults to the run directory's name. */
  runId?: string;
  /** The project's review ledger; defaults to `<project>/review-ledger.jsonl` next to the `runs/` directory. */
  ledgerFile?: string;
}

const wanted = (event: unknown): boolean => typeof event === "string" && EXPORT_PREFIXES.some((p) => event.startsWith(p));

function logLines(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { event?: unknown };
      if (wanted(o.event)) out.push(diagnosticJson(o));
    } catch {
      // A torn line is skipped; the export is a record of what parsed.
    }
  }
  return out;
}

/** JSONL lines for one run: its stage-related log events (older half first), each stage's context manifest, and its review-ledger entries. */
export function exportRun(runDir: string, opts: ExportOptions = {}): string[] {
  const runId = opts.runId ?? path.basename(runDir);
  const lines = [...logLines(path.join(runDir, "log.1.jsonl")), ...logLines(path.join(runDir, "log.jsonl"))];

  const stagesDir = path.join(runDir, "stages");
  let stages: string[] = [];
  try {
    stages = fs.readdirSync(stagesDir).sort();
  } catch {
    // no stages directory: not a pipeline run
  }
  for (const s of stages) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(stagesDir, s, "context-manifest.json"), "utf8")) as Record<string, unknown>;
      lines.push(diagnosticJson({ event: "context-manifest", stage_dir: s, ...m }));
    } catch {
      // no manifest in this stage directory, or it does not parse
    }
  }

  const ledger = opts.ledgerFile ?? path.join(path.dirname(path.dirname(runDir)), LEDGER_FILE);
  try {
    for (const e of deliveryEntries(readLedger(ledger).entries, runId)) lines.push(diagnosticJson({ event: "review-ledger", ...e }));
  } catch {
    // an unreadable ledger leaves the ledger part out
  }
  return lines;
}
