import { z } from "zod";
import { criteriaFor } from "./solo-evidence-criteria.js";

const text = z.string().trim().min(1);
const requirements = z.strictObject({
  externalSources: z.array(text),
  machineCases: z.array(z.string().regex(/^[\w.:-]{1,100}$/, "Unsafe machine case")).max(64),
});
const findings = z.strictObject({
  facts: z.array(text),
  hypotheses: z.array(text),
});

// Both records are flat objects of string arrays. Reject shadowed keys before decoding.
function record(line: string, prefix: string) {
  if (!line.startsWith(prefix)) throw Error("Missing " + prefix.trim());
  const raw = line.slice(prefix.length);
  const keys = Array.from(raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)).filter(m => m[0].endsWith(":"));
  if (keys.length !== 2) throw Error("Ambiguous investigation record");
  return JSON.parse(raw);
}

function evidence(report: string) {
  const sections = report.replace(/\r\n/g, "\n").split(/^## Workflow evidence$/m);
  if (sections.length === 1) return report.trim();
  if (sections.length !== 2) throw Error("Ambiguous workflow evidence");
  // Optional delivery metadata says nothing about access to the required sources.
  const narrative = sections[0]!.replace(
    /^\s*(?:[-*]\s+)?(?:optional )?shared handoff (?:is )?(?:unavailable|blocked|inaccessible)\b/gim, "",
  );
  // Contradictions in the narrative veto an otherwise valid evidence envelope.
  if (/\b(?:unavailable|inaccessible|unchecked|blocked|not (?:checked|run|verified)|access denied|403)\b|無法存取|未驗證/i.test(narrative))
    throw Error("Unavailable investigation evidence");
  const [body] = sections[1]!.split(/^## Verify done$/m);
  return body!.trim().replace(/^Stage: cause-report\nStatus: pass\n/, "");
}

// Legacy prose can describe local mappings, but cannot establish external access
// or replace a declared machine probe.
function assertLocalDescription(description: string) {
  if (/\b(?:external|remote|PRs?|pull requests?|fetch|download|machine[- ]output|probes?)\b|https?:\/\//i.test(description))
    throw Error("Unsupported investigation requirements");
}

// Stage and replay must independently verify the bound repo/SHA, configured commands
// and actual observation bytes. This function checks coverage, never executes a probe.
export function assertInvestigation(documents: string[], report: string, scope: string[],
  bound: { repo: string; sourceSha: string }, pinnedCases: readonly string[] = []): void {
  const cases: string[] = [];
  const checks = new Set<string>();
  const declared = new Set<string>();
  let explicit = false;
  for (const document of documents) {
    const parts = document.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, "")
      .split(/^## Acceptance criteria\r?$/m);
    const intro = parts[0]!.trim();
    const structured = /^INVESTIGATION\b/m.test(intro);
    if (!structured) assertLocalDescription(intro);
    if (structured) {
      const plan = requirements.parse(record(intro, "INVESTIGATION "));
      // Neither local rows nor self-reported success prove access or probe execution.
      cases.push(...plan.machineCases);
      if (plan.externalSources.length)
        throw Error("Missing trusted external source or machine case evidence");
      explicit = true;
    }
    for (const line of (parts[1] ?? "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (!line.startsWith("- AC-")) throw Error("Unsupported investigation requirements");
      if (structured) declared.add(line.split(" ")[1]!);
      const proof = JSON.parse(line.slice(line.indexOf(" | ") + 3));
      if (typeof proof?.check === "string") checks.add(proof.check);
    }
  }
  if (new Set(cases).size !== cases.length || cases.length !== pinnedCases.length ||
      cases.some((id, i) => id !== pinnedCases[i]))
    throw Error("Missing or mismatched machine cases");
  const sources = new Map<string, { path: string; start: number; end: number; expected: string }>();
  for (const { id, label, proof } of criteriaFor(documents, [...checks])) {
    if (!label.startsWith("Read local ")) assertLocalDescription(label);
    if (label.startsWith("Read local ") &&
        (!declared.has(id) || !("path" in proof) || label !== "Read local " + proof.path))
      throw Error("Unsupported investigation requirement " + id);
    if ("check" in proof) continue;
    if (!scope.some(s => s === "." || s === proof.path || proof.path.startsWith(s + "/")))
      throw Error("Out of scope " + id);
    sources.set("obs." + id, proof);
  }
  if (!sources.size) throw Error("Missing investigation source");
  const body = evidence(report);
  if (!explicit && body.startsWith("Observed ")) {
    const match = /^Observed (.+?):(\d+)(?:-(\d+))? at ([a-f0-9]{40}|[a-f0-9]{64}) in (\/.+) within (.+?): (.+)$/.exec(body);
    if (!match || match[4] !== bound.sourceSha || match[5] !== bound.repo || !scope.includes(match[6]!)) throw Error("Invalid investigation citation");
    const citedScope = match[6]!;
    const values = match[7]!.split(", ");
    if (Number(match[2]) < 1 || Number(match[3] ?? match[2]) !== Number(match[2]) + values.length - 1)
      throw Error("Invalid citation range");
    for (const source of sources.values()) {
      if (citedScope !== "." && source.path !== citedScope && !source.path.startsWith(citedScope + "/"))
        throw Error("Mismatched citation scope");
      if (match[1] !== source.path || Number(match[2]) > source.start ||
          Number(match[3] ?? match[2]) < source.end ||
          values[source.start - Number(match[2])] !== source.expected)
        throw Error("Mismatched source citation");
    }
    return;
  }
  const result = findings.parse(record(body, "FINDINGS "));
  for (const ref of result.facts)
    if (!sources.delete(ref)) throw Error("Unknown or duplicate investigation fact");
  if (sources.size) throw Error("Missing investigation fact");
}
