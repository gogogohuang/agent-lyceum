import { expect, it } from "vitest";
import { assess, grade, inspectTrace } from "../docs/evaluations/349-codex/trace.mjs";

const files = { "AGENTS.md": "root rule", "api/AGENTS.md": "api rule", "web/AGENTS.md": "web rule" };
const fixture = { task: "rename", model: "test", files };
const ref = { raw_payload_id: "raw_payload:4", shard: 1, kind: { type: "inference_request" } };
const events = [
  { type: "rollout_started", root_thread_id: "thread" },
  { type: "codex_turn_started" },
  { type: "inference_started", model: "test", inference_call_id: "call", request_payload: ref },
  { type: "inference_completed", inference_call_id: "call", response_id: "response" },
  { type: "codex_turn_ended", status: "completed" },
  { type: "recording_completed" },
].map((payload, i) => ({ seq: i + 1, schema_version: 3, thread_id: "thread", codex_turn_id: "turn", payload }));

function frame(id, text) {
  const header = Buffer.alloc(10);
  header.writeUInt16LE(id.length);
  header.writeBigUInt64LE(BigInt(Buffer.byteLength(text)), 2);
  return Buffer.concat([header, Buffer.from(id), Buffer.from(text)]);
}

const shard = Buffer.concat([
  frame("raw_payload:3", "api rule"),
  frame("raw_payload:4", JSON.stringify({
    type: "response.create", model: "test",
    input: ["root rule twice root rule web rule api/AGENTS.md", "rename"].map(text =>
      ({ type: "message", role: "user", content: [{ type: "input_text", text }] })),
  })),
]);

it("counts only full bodies from the linked request and detects duplicates and wrong scope", () => {
  const evidence = inspectTrace(events, shard, "thread", fixture);
  expect(grade(files, evidence)).toMatchObject([
    { status: "confirmed", count: 2, duplicates: 1 },
    { status: "missing", count: 0 },
    { status: "unexpected", count: 1 },
  ]);
});

it("rejects incomplete, mismatched or ambiguous traces", () => {
  expect(() => inspectTrace(events, shard.subarray(0, -1), "thread", fixture)).toThrow();
  expect(() => inspectTrace(events, shard, "other", fixture)).toThrow();
  expect(() => inspectTrace(events.slice(1), shard, "thread", fixture)).toThrow();
  expect(() => inspectTrace(events, Buffer.concat([shard, shard]), "thread", fixture)).toThrow();
  expect(() => inspectTrace(events, shard, "thread", { ...fixture, task: "other" })).toThrow();
});

it("keeps CLI claims and file reads unknown and out of evidence", () => {
  const report = assess({ status: 0, stdout: JSON.stringify({ type: "read", text: "root rule" }) }, "", fixture);
  expect(report.rules).toHaveLength(3);
  for (const row of report.rules) expect(row).toMatchObject({ status: "unknown", count: null, duplicates: null });
  expect(JSON.stringify(report)).not.toContain("root rule");
});
