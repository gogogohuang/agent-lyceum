/**
 * Pure helpers that turn #212 retrieval results into optional ContextItems / query text.
 * Retrieval I/O stays in `retrieveMemory`; prompt assembly only places the returned items.
 */
import type { ContextItem } from "./context-select.js";
import type { Message } from "./mailbox.js";
import type { MemoryRetrievalResult, RetrievedMemory } from "./memory-retrieval.js";

/** Prefix for retrieved optional items (distinct from required `memory:<dir>` index ids). */
export const MEMRET_ID_PREFIX = "memret:";

/** Escape a value for a double-quoted attribute (same rules as `prompt.ts` `attr`). */
function attr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Escape untrusted excerpt text so a closing tag cannot break out of `<memory_entry>`. */
function escapeText(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Priority below environment facts (1500) and above queued titles (1000 − qi) for typical scores.
 * Formula: `score * 100 + (99 - rank)` with rank 0-based in Top-K order (ties keep retrieval order).
 */
export function memoryRetrievalPriority(score: number, rank: number): number {
  return score * 100 + (99 - rank);
}

function entryBlock(entry: RetrievedMemory): string {
  const open =
    `<memory_entry scope="${attr(entry.scope)}" file="${attr(entry.rel)}" score="${attr(String(entry.score))}" ` +
    `note="optional context retrieved by keyword match; read the file for the rest">`;
  const lines = ["", open, escapeText(entry.excerpt)];
  if (entry.excerptTruncated) lines.push("[memory excerpt truncated]");
  lines.push("</memory_entry>");
  return lines.join("\n");
}

/** Convert a retrieval result into optional ContextItems (Top-K order). Empty → []. */
export function memoryRetrievalItems(result: MemoryRetrievalResult): ContextItem[] {
  return result.entries.map((entry, rank) => ({
    id: `${MEMRET_ID_PREFIX}${entry.id}`,
    source: "memory" as const,
    content: entryBlock(entry),
    required: false,
    priority: memoryRetrievalPriority(entry.score, rank),
  }));
}

/**
 * Query text for one wake: subject + body of handled mail, joined with LF.
 * Initial pointer-only lead task (single user→lead task, no reply_to) uses full `taskText` when provided.
 */
export function memoryRetrievalQuery(
  handled: readonly Message[],
  opts?: { taskText?: string; agentIsLead?: boolean },
): string {
  if (handled.length === 0) return (opts?.taskText ?? "").trim();
  const taskText = opts?.taskText?.trim();
  const first = handled[0]!;
  if (
    opts?.agentIsLead &&
    handled.length === 1 &&
    first.meta.from === "user" &&
    first.meta.type === "task" &&
    !first.meta.reply_to &&
    taskText
  ) {
    return `${first.meta.subject}\n${taskText}`;
  }
  return handled.map((m) => `${m.meta.subject}\n${m.body}`).join("\n");
}
