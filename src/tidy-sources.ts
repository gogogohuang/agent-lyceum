import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ResolvedProject } from "./config.js";
import { sha256Of } from "./context-manifest.js";
import { assertDecisionWriteChain, assertRealChain, reviewedDecisions } from "./decision-log.js";
import { readRegularFileNoFollow } from "./fs-util.js";
import { proposalsDir, recordsKindDir } from "./policy.js";
import { renderedBytes, RECORDS_BUDGET, effectiveActive, listRecords, parseEntry } from "./records.js";
import { maskCredentials } from "./redaction.js";

export const proposalAudit = z.object({
  reviewer: z.string().min(1), runtime: z.string().min(1),
  decisions: z.array(z.object({
    id: z.string(), status: z.string(), accepted_as: z.string().optional(),
    verified: z.boolean(), evidence: z.array(z.string()), reason: z.string(),
    recordSha: z.string().optional(),
    origin: z.object({ run: z.string(), agent: z.string(), runtime: z.string(),
      recovery: z.object({ eligible: z.boolean(), ids: z.array(z.string()).optional() }).optional() }),
  })),
});

function reviews(project: ResolvedProject) {
  const dir = path.join(proposalsDir(project), ".reviews");
  assertRealChain(project.home, dir);
  const found = new Map<string, { run: string; review: string; evidence: string[]; hash?: string }>();
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    if (!name.endsWith(".md")) continue;
    const raw = readRegularFileNoFollow(path.join(dir, name))?.toString();
    if (!raw?.startsWith("# Independent proposal review\n\n")) continue;
    try {
      const { reviewer, runtime, decisions } = proposalAudit.parse(JSON.parse(raw.slice(raw.indexOf("\n"))));
      for (const d of decisions) {
        if (d.status !== "accepted" || !d.verified || !d.evidence.length || d.accepted_as !== d.id ||
            d.origin.agent === reviewer || d.origin.runtime === runtime || d.origin.recovery?.eligible === false) continue;
        found.set(d.id, { run: d.origin.run, review: `${name} (${reviewer}, ${runtime}): ${d.reason}`,
          evidence: [...d.evidence, ...(d.origin.recovery?.ids ?? [])], hash: d.recordSha });
      }
    } catch {
      // A broken review cannot authorize any source.
    }
  }
  return found;
}

export interface Source {
  id: string;
  run: string;
  title: string;
  body: string;
  review: string;
  evidence: string[];
  hash: string;
  promote?: string;
}

export function tidySources(project: ResolvedProject) {
  assertDecisionWriteChain(project);
  assertRealChain(project.home, recordsKindDir(project, "lessons"));
  const audits = reviews(project);
  const { entries, skipped, unheld } = reviewedDecisions(project);
  const decisions = new Map(entries.map((e) => [e.id, e]));
  const sources: Source[] = [];
  const pending = skipped.map(({ file, reason }) => ({ id: file, reason }));
  const decisionRecords = listRecords(project, "decisions");
  const records = [...effectiveActive(decisionRecords), ...effectiveActive(listRecords(project, "lessons"))];
  for (const r of records) {
    const id = r.kind + "/" + r.id;
    const bytes = readRegularFileNoFollow(r.file);
    const raw = bytes?.toString();
    const proof = audits.get(id);
    const decision = r.kind === "decisions" && decisions.get(r.id);
    if (r.invalid || !raw || !r.run || !bytes?.equals(Buffer.from(raw)) ||
        JSON.stringify(parseEntry(r.kind, r.file, bytes)) !== JSON.stringify(r) || maskCredentials(raw) !== raw) {
      pending.push({ id, reason: "invalid or sensitive record" });
    } else if (decision && decision.text === raw) {
      sources.push({ id, title: r.title, body: r.body, run: r.run, hash: sha256Of(raw),
        review: "decision promotion: " + decision.outcome, evidence: [r.run, sha256Of(raw)] });
    } else if (proof && proof.run === r.run && proof.hash === sha256Of(raw)) {
      sources.push({ id, title: r.title, body: r.body, run: r.run, hash: proof.hash, review: proof.review, evidence: proof.evidence });
    } else {
      pending.push({ id, reason: "missing review digest or record differs from approved source" });
    }
  }
  for (const d of unheld) {
    const id = "decisions/" + d.id;
    const r = parseEntry("decisions", d.id + ".md", Buffer.from(d.text));
    if (r.invalid || !r.run || maskCredentials(d.text) !== d.text) {
      pending.push({ id, reason: "invalid or sensitive decision" });
      continue;
    }
    const projected = effectiveActive([...decisionRecords, r]);
    if (!projected.includes(r) || renderedBytes(projected) > RECORDS_BUDGET) {
      pending.push({ id, reason: "Superseded decision or insufficient active records budget" });
      continue;
    }
    sources.push({ id, title: r.title, run: r.run, body: r.body, hash: sha256Of(d.text),
      review: "decision promotion: " + d.outcome, evidence: [r.run, sha256Of(d.text)], promote: d.text });
  }
  return { sources, pending };
}
