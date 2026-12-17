export type Verdict = "pass" | "changes_requested" | "fail";
export interface Finding {
  severity: "blocking" | "nit";
  scope: "in-scope" | "out-of-scope";
  text: string;
}
export type VerdictCheck = { ok: true; verdict: Verdict; adjusted?: { raw: Verdict } } | { ok: false; reason: "no-findings" | "inconsistent-verdict" };

const LINE = /^\s*FINDING:\s*(blocking|nit)\s+(in-scope|out-of-scope)\s*\|\s*(\S.*?)\s*$/;

/** The `FINDING: <blocking|nit> <in-scope|out-of-scope> | <text>` lines of a reviewer reply (spec 36 D-08). A line in any other shape is not a finding. */
export function parseFindings(text: string): Finding[] {
  const out: Finding[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (m) out.push({ severity: m[1] as Finding["severity"], scope: m[2] as Finding["scope"], text: m[3]! });
  }
  return out;
}

/** Whether the verdict agrees with the findings (spec 36 D-09). Only a blocking, in-scope finding can justify `changes_requested`. */
export function checkVerdict(verdict: Verdict, findings: readonly Finding[]): VerdictCheck {
  if (verdict === "fail") return { ok: true, verdict };
  const blocker = findings.some((f) => f.severity === "blocking" && f.scope === "in-scope");
  if (verdict === "pass") return blocker ? { ok: false, reason: "inconsistent-verdict" } : { ok: true, verdict };
  if (blocker) return { ok: true, verdict };
  if (findings.length === 0) return { ok: false, reason: "no-findings" };
  return { ok: true, verdict: "pass", adjusted: { raw: verdict } };
}

/** Counts for the ledger. */
export function countFindings(findings: readonly Finding[]): { blocking: number; nit: number; in_scope: number; out_of_scope: number } {
  const n = (p: (f: Finding) => boolean) => findings.filter(p).length;
  return { blocking: n((f) => f.severity === "blocking"), nit: n((f) => f.severity === "nit"), in_scope: n((f) => f.scope === "in-scope"), out_of_scope: n((f) => f.scope === "out-of-scope") };
}
