import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const event = z.record(z.string(), z.unknown());
type Event = z.infer<typeof event>;
/** Added by Claude Code for --json-schema. It only returns the answer. */
const OUTPUT = "StructuredOutput";
/** System events about transport. Anything else (hooks, tasks, denials, compaction) means more than one plain turn. */
const TRANSPORT = new Set<unknown>(["status", "api_retry", "thinking_tokens"]);

/** Model ID without a context window suffix such as `[1m]`. */
export const bareModel = (name: string) => name.replace(/\[\d+[km]\]$/, "");

/**
 * Claude Code prints either the result alone or an array of every event ending with it.
 * Throws when the array cannot be tied to one result, session and model.
 * `clean` is false when it shows, or cannot rule out, anything but one tool-free turn: usage still counts, the answer does not.
 */
export function readClaudeOutput(stdout: string, model: string): { result: Event; clean: boolean } {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) return { result: event.parse(parsed), clean: true };
  const events = parsed.map((e) => event.parse(e));
  const result = events.at(-1);
  if (!result || events.findIndex((e) => e.type === "result") !== events.length - 1)
    throw Error("Expected one final semantic result");
  if (events.some((e) => e.session_id !== undefined && e.session_id !== result.session_id))
    throw Error("Mixed semantic sessions");
  const turn = events.slice(0, -1);
  for (const e of turn) {
    const used = e.type === "assistant" ? event.safeParse(e.message).data?.model : e.type === "system" ? e.model : undefined;
    // Claude Code writes its own error text under this placeholder.
    if (typeof used === "string" && used !== "<synthetic>" && bareModel(used) !== model)
      throw Error("Mixed semantic models");
  }
  return { result, clean: singleOutputTurn(turn, result.structured_output) };
}

function singleOutputTurn(turn: Event[], output: unknown): boolean {
  const calls = new Map<unknown, unknown>();
  let started = false;
  let pending: unknown;
  let accepted = false;
  for (const e of turn) {
    // The published types let only user events omit the session.
    if (e.session_id === undefined && e.type !== "user") return false;
    if (e.type === "rate_limit_event") continue;
    if (e.type === "system") {
      if (TRANSPORT.has(e.subtype)) continue;
      if (e.subtype !== "init" || started || !toolFree(e)) return false;
      started = true;
      continue;
    }
    if (!started || (e.type !== "assistant" && e.type !== "user") || e.parent_tool_use_id != null || e.error !== undefined) return false;
    const message = event.safeParse(e.message).data;
    const blocks = z.array(event).safeParse(message?.content).data;
    if (!blocks || message?.model === "<synthetic>") return false;
    for (const block of blocks) {
      if (e.type === "user") {
        if (block.type !== "tool_result" || pending === undefined || block.tool_use_id !== pending) return false;
        if (block.is_error !== true) {
          if (!isDeepStrictEqual(calls.get(pending), output)) return false;
          accepted = true;
        }
        pending = undefined;
      } else if (block.type === "tool_use") {
        // A call after an error result is a schema retry. One after acceptance, or a second open one, is ambiguous.
        if (block.name !== OUTPUT || typeof block.id !== "string" || calls.has(block.id) || pending !== undefined || accepted) return false;
        calls.set(block.id, block.input);
        pending = block.id;
      } else if (block.type !== "text" && block.type !== "thinking" && block.type !== "redacted_thinking") return false;
    }
  }
  return accepted && pending === undefined;
}

function toolFree(init: Event): boolean {
  return isDeepStrictEqual(init.tools, [OUTPUT]) && isDeepStrictEqual(init.mcp_servers, []);
}
