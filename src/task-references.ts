import fs from "node:fs";
import path from "node:path";
import { isCommitId } from "./attribution.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import type { RunState } from "./run-store.js";

const RUN_ID = /^(?:\d{8}T\d{6,9}Z-[a-f0-9]{32})$/;
const MAX_REFERENCES = 8;
/** Hyphenated technical terms that look like issue keys (UTF-8, SHA-256, GPT-4, ...). */
const NOT_ISSUE_PREFIX = /^(?:UTF|UCS|SHA|MD|ISO|RFC|GPT|CVE|CWE|AES|RSA|HTTP|TLS|SSL|IEEE|ECMA|TS|ARM|X|K|COVID|SARS|WCAG|ANSI|BASE|CP|ASCII|IPV|PEP|HS|RS|ES|PS|SQL)$/;
const MAX_STATE_BYTES = 2 * 1024 * 1024;

function referenceUrl(raw: string): string | undefined {
  if (raw.length > 300) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.port) return undefined;
  const pathname = url.pathname.replace(/[.,;:!]+$/, "");
  const githubPath = /^\/[\w.-]+\/[\w.-]+\/(?:(?:issues|pull)\/\d+|blob\/(?:[a-f0-9]{40}|[a-f0-9]{64})\/[\w./-]+)$/;
  const ticketPath = /^\/browse\/[A-Z][A-Z0-9]+-\d+$/;
  if ((url.hostname === "github.com" && githubPath.test(pathname)) || ticketPath.test(pathname)) {
    // Do not include query strings, which may contain credentials.
    return `${url.origin}${pathname}`;
  }
}

/** Extract bounded, explicit references from user task text, without following links. */
export function taskReferences(text: string): string[] {
  const pattern = /https:\/\/[^\s<>"'`)\]]+|\b\d{8}T\d{6,9}Z-[a-f0-9]{32}\b|\bPR +#\d{1,12}\b|\b[A-Z][A-Z0-9]{1,15}-\d{1,12}\b/g;
  const refs = new Set<string>();
  for (const [raw] of text.slice(0, 64 * 1024).matchAll(pattern)) {
    const isKey = !raw.startsWith("https://") && /^[A-Z][A-Z0-9]*-\d/.test(raw);
    if (isKey && NOT_ISSUE_PREFIX.test(raw.slice(0, raw.lastIndexOf("-")))) continue;
    const ref = raw.startsWith("https://") ? referenceUrl(raw) : raw.replace(/ +/g, " ");
    if (ref) refs.add(ref);
    if (refs.size === MAX_REFERENCES) break;
  }
  return [...refs];
}

function priorRunSummary(runs: string, project: string, id: string): string | undefined {
  const dir = path.join(runs, id);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return undefined;
    const read = readRegularFileCappedNoFollow(path.join(dir, "state.json"), MAX_STATE_BYTES);
    if (!read.ok || read.truncated) return undefined;
    const state: Partial<RunState> | null = JSON.parse(read.buf.toString("utf8"));
    if (!state || state.run_id !== id || state.project !== project || typeof state.ended_at !== "string") return undefined;
    const outcome = state.outcome;
    const result = typeof outcome === "string" && /^(completed|partial|blocked|failed|waiting|cancelled)$/.test(outcome)
      ? `outcome=${outcome}` : "outcome unknown";
    const head = state.result_branch?.head;
    const last = Array.isArray(state.verify) ? state.verify.at(-1)?.passed : undefined;
    return [result, isCommitId(head) && `result commit=${head}`,
      typeof last === "boolean" && `last dispatcher verification=${last ? "passed" : "failed"}`].filter(Boolean).join(", ");
  } catch {
    return undefined;
  }
}

export function describeTaskReferences(input: {
  text: string;
  followup?: readonly string[];
  runs: string;
  project: string;
  runId: string;
}): string | undefined {
  const refs = taskReferences([...(input.followup ?? []), input.text].join("\n")).filter((ref) => ref !== input.runId);
  if (!refs.length) return undefined;
  return refs.map((ref) => {
    if (!RUN_ID.test(ref)) return ref;
    const summary = priorRunSummary(input.runs, input.project, ref);
    return summary ? `${ref} (${summary})` : `${ref} (no completed local record for this project)`;
  }).join(" | ");
}
