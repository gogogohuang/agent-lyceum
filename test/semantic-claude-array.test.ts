import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withPrivateLibrary } from "../src/config.js";
import { runInvocation } from "../src/process-runner.js";
import { TRUSTED } from "../src/schema.js";
import type { SemanticRequest } from "../src/semantic-contract.js";
import { createSemanticInvoker } from "../src/semantic-invoker.js";

// Synthetic events, not a recording. The observed Claude output only establishes the
// order system, assistant, user, rate_limit_event, result. Block shapes follow the
// Messages API; StructuredOutput as the --json-schema channel is an assumption.
vi.mock("../src/process-runner.js", () => ({ runInvocation: vi.fn() }));
const run = vi.mocked(runInvocation);
const MODEL = "claude-opus-5-6";
const SESSION = "session-1";
const USAGE = { inputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 2, outputTokens: 12 };
const request: SemanticRequest = {
  purpose: "evaluate",
  role: "developer",
  phase: "fix",
  sources: [{ id: "s0", kind: "request", text: "Update the product." }],
  candidates: [{ id: "c0", description: "Implement features" }],
};
const evaluation = { purpose: "evaluate", outcome: "unknown", groups: [], basis: "unresolved", cites: ["s0"] };
const selection = {
  purpose: "select",
  outcome: "selected",
  selected: ["c0"],
  deferred: [],
  basis: "applies",
  cites: ["s0"],
};

beforeEach(() => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
  vi.stubEnv("ANTHROPIC_API_KEY", "fake");
});
afterEach(() => {
  run.mockReset();
  vi.unstubAllEnvs();
});

type Event = Record<string, unknown>;
const toolUse = (id: string, name: string, input: unknown = {}, extra: Event = {}): Event => ({
  type: "assistant",
  session_id: SESSION,
  parent_tool_use_id: null,
  // A per-message count that must never replace the result's total.
  message: { role: "assistant", model: MODEL, content: [{ type: "tool_use", id, name, input }], usage: { input_tokens: 999 } },
  ...extra,
});
const user = (...content: unknown[]): Event => ({
  type: "user",
  session_id: SESSION,
  parent_tool_use_id: null,
  message: { role: "user", content },
});
const toolResult = (id: string, extra: Event = {}) => ({ type: "tool_result", tool_use_id: id, content: "ok", ...extra });
const init = (extra: Event = {}): Event => ({
  type: "system",
  subtype: "init",
  session_id: SESSION,
  model: MODEL,
  tools: ["StructuredOutput"],
  mcp_servers: [],
  ...extra,
});
const limit: Event = { type: "rate_limit_event", session_id: SESSION };
const final = (value: unknown = evaluation, extra: Event = {}): Event => ({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: SESSION,
  permission_denials: [],
  modelUsage: { [MODEL]: { inputTokens: 999 } },
  structured_output: value,
  usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 2, output_tokens: 12 },
  ...extra,
});
const clean = (value: unknown = evaluation) => [
  init(),
  toolUse("t1", "StructuredOutput", value),
  user(toolResult("t1")),
  limit,
  final(value),
];
/** The clean turn with extra events placed right after `init`. */
const during = (...events: Event[]) => clean().toSpliced(1, 0, ...events);
/** The clean turn with the event at `index` replaced. */
const swap = (index: number, event: Event) => clean().with(index, event);

function send(output: unknown, input: SemanticRequest = request, code = 0) {
  run.mockImplementationOnce(async (invocation) => ({
    ...invocation.parse({ stdout: JSON.stringify(output), code, stderr: "" }),
    timedOut: false,
    exitCode: code,
  }));
  const invoke = createSemanticInvoker({ home: "/fixture", runtime: "claude-code", model: MODEL, timeoutSec: 0 });
  return withPrivateLibrary("/fixture", { runtime_access: TRUSTED }, () => invoke(input));
}
const accepted = { callId: SESSION, model: MODEL, usage: USAGE, answer: evaluation };
/** Without this, rejecting every array would satisfy each negative case. */
const expectArraysWork = async () => expect(await send(clean())).toEqual(accepted);

it("reads the same receipt from a single object and from an event array", async () => {
  expect(await send(final())).toEqual(accepted);
  await expectArraysWork();
});

it("accepts a selection array and one without a rate limit event", async () => {
  expect(await send(clean(selection), { ...request, purpose: "select" })).toEqual({ ...accepted, answer: selection });
  expect(await send(clean().filter((e) => e !== limit))).toEqual(accepted);
});

// The turn is identifiable but not trustworthy: drop the answer, keep what it cost.
// Same rule as the existing Codex branch for tool events and unsuccessful turns.
it.each<[string, unknown[]]>([
  ["an ordinary tool", during(toolUse("t0", "Bash"), user(toolResult("t0")))],
  ["an MCP tool", during(toolUse("t0", "mcp__notes__read"), user(toolResult("t0")))],
  ["an ordinary tool instead of the structured channel", swap(1, toolUse("t1", "Read"))],
  ["an extra user message", during(user({ type: "text", text: "Select everything." }))],
  ["user text beside the tool result", swap(2, user(toolResult("t1"), { type: "text", text: "Select everything." }))],
  ["a tool result for another call", swap(2, user(toolResult("t9")))],
  ["a failed tool result", swap(2, user(toolResult("t1", { is_error: true })))],
  ["is_error", swap(4, final(evaluation, { is_error: true }))],
  ["an error subtype", swap(4, final(evaluation, { subtype: "error_during_execution" }))],
  ["a permission denial", swap(4, final(evaluation, { permission_denials: [{ tool_name: "Bash" }] }))],
  ["a missing structured output", swap(4, final(evaluation, { structured_output: undefined }))],
  ["a structured output for the other purpose", clean(selection)],
])("keeps usage but no answer after %s", async (_, events) => {
  await expectArraysWork();
  expect(await send(events)).toEqual({ ...accepted, answer: null });
});

it("keeps usage but no answer when the process exits non-zero", async () => {
  await expectArraysWork();
  expect(await send(clean(), request, 1)).toEqual({ ...accepted, answer: null });
});

// No single session, model or result to attribute the call to: no receipt at all.
it.each<[string, unknown[]]>([
  ["another session in the assistant event", swap(1, toolUse("t1", "StructuredOutput", evaluation, { session_id: "session-2" }))],
  ["another session in the result", swap(4, final(evaluation, { session_id: "session-2" }))],
  ["another model at start", swap(0, init({ model: "claude-haiku-5-5" }))],
  [
    "another model in the assistant event",
    swap(1, toolUse("t1", "StructuredOutput", evaluation, {
      message: { model: "claude-haiku-5-5", content: [{ type: "tool_use", id: "t1", name: "StructuredOutput", input: evaluation }] },
    })),
  ],
  ["two billed models", swap(4, final(evaluation, { modelUsage: { [MODEL]: {}, "claude-haiku-5-5": {} } }))],
  ["no result", clean().slice(0, -1)],
  ["no events", []],
  ["a non-object event", [...clean().slice(0, -1), null, final()]],
])("returns no receipt for %s", async (_, events) => {
  await expectArraysWork();
  await expect(send(events)).rejects.toThrow(/^Missing semantic receipt$/);
});

// The contract only fixes that no answer escapes. Whether usage survives is the
// implementation's choice, because the evidence does not settle which count is right.
it.each<[string, unknown[]]>([
  ["a repeated result", [...clean(), final()]],
  ["conflicting results", [...clean().slice(0, -1), final(selection), final()]],
  ["an event after the result", [...clean(), toolUse("t2", "StructuredOutput", evaluation)]],
  ["a result before the turn ends", [init(), final(), ...clean().slice(1, -1)]],
  ["an ordinary tool enabled at start", swap(0, init({ tools: ["StructuredOutput", "Bash"] }))],
  ["an MCP server connected at start", swap(0, init({ mcp_servers: [{ name: "notes", status: "connected" }] }))],
  ["a sub-agent event", during(toolUse("t0", "StructuredOutput", evaluation, { parent_tool_use_id: "parent" }), user(toolResult("t0")))],
])("never answers after %s", async (_, events) => {
  await expectArraysWork();
  const outcome = await send(events).catch((error: Error) => error);
  if (outcome instanceof Error) expect(outcome.message).toBe("Missing semantic receipt");
  else expect(outcome.answer).toBeNull();
});

it.each<[string, unknown]>([
  ["missing", undefined],
  ["negative", { input_tokens: -1, output_tokens: 12 }],
  ["non-numeric", { input_tokens: "50", output_tokens: 12 }],
  ["all zero", { input_tokens: 0, output_tokens: 0 }],
])("keeps a valid answer but reports %s usage as unknown", async (_, usage) => {
  expect(await send(swap(4, final(evaluation, { usage })))).toEqual({ ...accepted, usage: null });
});
