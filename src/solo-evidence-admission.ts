import { parseDocument } from "yaml";
import { type EvidencePolicy, parsePolicy } from "./solo-evidence.js";
import { beginWorkflow } from "./solo-workflow.js";

function evidenceHeader(text: string) {
  const source = text.replace(/^\uFEFF/, "");
  if (!source.startsWith("---")) return;
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!block) {
    if (/^---[ \t]*\r?\n/.test(source) && /^ *["']?verify_done["']?\s*:/m.test(source))
      throw new Error("Unterminated verify_done frontmatter");
    return;
  }
  const header = block[1]!;
  const doc = parseDocument(header);
  const invalid = () => new Error("Invalid or ambiguous verify_done frontmatter");
  const direct = doc.has("verify_done");
  if ((direct || header.includes("verify_done")) && (doc.errors.length || doc.warnings.length)) throw invalid();
  if (direct) {
    if (doc.has("<<")) throw invalid();
    return doc;
  }

  // Document.has does not resolve alias keys or inherited merge entries.
  let decoded: unknown;
  try {
    const resolved = doc.has("<<") ? parseDocument(header, { merge: true }) : doc;
    decoded = resolved.toJS({ maxAliasCount: 100 });
  } catch {
    throw invalid();
  }
  if (decoded && typeof decoded === "object" && Object.hasOwn(decoded, "verify_done")) throw invalid();
}

export function parseEvidencePolicy(text: string, configured: readonly string[]): EvidencePolicy | undefined {
  const doc = evidenceHeader(text);
  if (doc) return parsePolicy(doc.toJS({ maxAliasCount: 0 }).verify_done, beginWorkflow(text)?.name, configured);
}

export function enabledEvidencePolicy(text: string, configured: readonly string[]) {
  const policy = parseEvidencePolicy(text, configured);
  if (!policy) return;
  if ((((policy.kind === "history" || policy.kind === "investigation") && !policy.risks.length) ||
       ((policy.kind === "implementation" || policy.kind === "code-review") && policy.risks.length)) && configured.length &&
      policy.fixtures.length === 1 && /^probes:[a-f0-9]{64}$/.test(policy.fixtures[0]!)) return policy;
  if ((policy.kind !== "investigation" && policy.kind !== "report") || policy.fixtures.length || policy.risks.length)
    throw Error("Unsupported verify_done workflow, fixtures or risks");
  return policy;
}

export function refuseEvidence(text: string): void {
  if (evidenceHeader(text)) throw new Error("verify_done is not enabled");
}
