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
  if (!doc.has("verify_done") && !header.includes("verify_done")) return;
  if (doc.has("<<") || doc.errors.length || doc.warnings.length) throw new Error("Invalid or ambiguous verify_done frontmatter");
  if (doc.has("verify_done")) return doc;
}

export function parseEvidencePolicy(text: string, configured: readonly string[]): EvidencePolicy | undefined {
  const doc = evidenceHeader(text);
  if (doc) return parsePolicy(doc.toJS({ maxAliasCount: 0 }).verify_done, beginWorkflow(text)?.name, configured);
}

export function refuseEvidence(text: string): void {
  if (evidenceHeader(text)) throw new Error("verify_done is not enabled");
}
