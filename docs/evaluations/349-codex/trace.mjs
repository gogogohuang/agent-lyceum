import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

export const digest = (value) => createHash("sha256").update(value).digest("hex");
const records = (text) => text.trim().split("\n").map(JSON.parse);

// Schema 3 shards contain repeated [u16 ID length, u64 body length, ID, body].
export function extract(bytes, id) {
  let found;
  for (let offset = 0; offset < bytes.length;) {
    const size = bytes.readUInt16LE(offset);
    const length = Number(bytes.readBigUInt64LE(offset + 2));
    offset += 10;
    const end = offset + size + length;
    assert(end <= bytes.length);
    if (bytes.toString("utf8", offset, offset + size) === id) {
      assert(!found);
      found = bytes.subarray(offset + size, end);
    }
    offset = end;
  }
  assert(found);
  return found;
}

export function inspectTrace(events, shard, thread, { task, model, files }) {
  assert(events.every((e, i) => e.schema_version === 3 && e.seq === i + 1));
  assert(events[0].payload.root_thread_id === thread && thread);
  assert.equal(events.at(-1).payload.type, "recording_completed");
  const timeline = events.filter(e => ["codex_turn_started", "inference_started",
    "inference_completed", "codex_turn_ended"].includes(e.payload.type));
  assert.deepEqual(timeline.map(e => e.payload.type),
    ["codex_turn_started", "inference_started", "inference_completed", "codex_turn_ended"]);
  const [turn, start, end, done] = timeline;
  assert(turn.codex_turn_id && timeline.every(e =>
    e.thread_id === thread && e.codex_turn_id === turn.codex_turn_id));
  assert.equal(done.payload.status, "completed");
  const call = start.payload.inference_call_id;
  assert(call && end.payload.inference_call_id === call && end.payload.response_id);
  assert.equal(start.payload.model, model);
  const ref = start.payload.request_payload;
  assert(ref.kind.type === "inference_request" && ref.shard === 1 && /^raw_payload:\d+$/.test(ref.raw_payload_id));
  assert(!ref.parts);
  assert(!ref.capture || ref.capture.status === "complete");
  const raw = extract(shard, ref.raw_payload_id);
  const request = JSON.parse(raw);
  assert(request.type === "response.create" && request.model === model && !request.previous_response_id);
  assert(Array.isArray(request.input));
  assert(request.input.some(item => item.type === "message" && item.role === "user" &&
    item.content.some(part => part.type === "input_text" && part.text === task)));

  // Count verbatim bodies only in message text. Ambiguous hits elsewhere invalidate absence.
  const parts = [];
  for (const [i, item] of request.input.entries()) {
    if (item.type === "additional_tools" || item.type === "configuration_update") continue;
    assert(item.type === "message" && ["user", "developer", "system"].includes(item.role));
    for (const [j, part] of item.content.entries()) {
      assert(part.type === "input_text" && typeof part.text === "string");
      parts.push({ i, j, text: part.text, role: item.role });
    }
  }
  const hits = {};
  for (const [name, body] of Object.entries(files)) {
    if (!name.endsWith("AGENTS.md")) continue;
    hits[name] = [];
    for (const { i, j, text, role } of parts) {
      for (let offset = text.indexOf(body); offset >= 0; offset = text.indexOf(body, offset + body.length))
        hits[name].push({ i, j, role, offset });
    }
    assert.equal(JSON.stringify(request).split(body).length - 1, hits[name].length);
  }
  return {
    threadSha256: digest(thread), callSha256: digest(call), requestSha256: digest(raw),
    schema: 3, shard: 1, payload: ref.raw_payload_id, inputItems: request.input.length,
    timeline: timeline.map(({ seq, wall_time_unix_ms, payload }) => [seq, wall_time_unix_ms, payload.type]),
    messages: parts.map(({ i, j, role, text }) => [i, j, role, Buffer.byteLength(text), digest(text)]),
    hits,
  };
}

export function grade(files, evidence) {
  return Object.keys(files).filter(name => name.endsWith("AGENTS.md")).map(source => {
    const required = source === "AGENTS.md" || source === "api/AGENTS.md";
    const count = evidence?.hits[source]?.length ?? null;
    const status = count === null ? "unknown" : required ? (count ? "confirmed" : "missing")
      : (count ? "unexpected" : "excluded");
    return { source, required, count, status, duplicates: count === null ? null : Math.max(0, count - 1) };
  });
}

export function assess(result, root, fixture) {
  let evidence = null;
  try {
    assert.equal(result.status, 0);
    const stream = records(result.stdout);
    assert.deepEqual(stream.map(e => e.type), ["thread.started", "turn.started", "item.completed", "turn.completed"]);
    assert.equal(stream[2].item.type, "agent_message");
    const folders = fs.readdirSync(root);
    assert.equal(folders.length, 1);
    const dir = path.join(root, folders[0]);
    const events = records(fs.readFileSync(path.join(dir, "trace.jsonl"), "utf8"));
    const shard = zstdDecompressSync(fs.readFileSync(path.join(dir, "payloads/000001.zst")));
    evidence = inspectTrace(events, shard, stream[0].thread_id, fixture);
  } catch {
    // Never echo trace fragments, parser errors, stdout or stderr.
  }
  return { evidence, rules: grade(fixture.files, evidence) };
}
