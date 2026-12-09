import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { readWakeMetricsFile, readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { buildWakeSkipRow } from "../src/wake-skip.js";

let dir: string;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const row = (round: number, over: { durationMs?: number; reason?: string; agentId?: string } = {}) =>
  buildWakeMetricRow({
    runId: "run-a",
    round,
    agentId: over.agentId ?? "lead",
    reason: over.reason ?? "init",
    attempt: 0,
    durationMs: over.durationMs ?? 10,
    ok: true,
  });

function writeFile(name: string, text: string | Buffer): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wmr-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

describe("readWakeMetricsFile", () => {
  it("returns missingFile for a legacy run with no metrics file", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wmr-"));
    const r = readWakeMetricsForRun(dir, { knownRounds: new Set([1]) });
    expect(r.rows).toEqual([]);
    expect(r.diagnostics.missingFile).toBe(true);
    expect(r.diagnostics.unreadable).toBe(false);
  });

  it("reads an empty file as zero rows (not missing)", () => {
    const file = writeFile(WAKE_METRICS_FILE, "");
    const r = readWakeMetricsFile(file);
    expect(r.rows).toEqual([]);
    expect(r.diagnostics.missingFile).toBe(false);
    expect(r.diagnostics.tornTail).toBe(0);
  });

  it("counts a malformed middle line and keeps neighbours", () => {
    const a = row(1);
    const c = row(3);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n{not-json}\n${JSON.stringify(c)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 3]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId, c.wakeId]);
    expect(r.diagnostics.malformedLines).toBe(1);
  });

  it("counts a torn tail (no trailing LF, unparsable) without loading it as a row", () => {
    const a = row(1);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n{"kind":"wake","torn":true`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId]);
    expect(r.diagnostics.tornTail).toBe(1);
    expect(r.diagnostics.malformedLines).toBe(0);
  });

  it("reads a repaired boundary (LF inserted before the next append) as two valid rows plus one malformed", () => {
    const a = row(1);
    const b = row(2);
    const incomplete = '{"kind":"wake","torn":true';
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n${incomplete}\n${JSON.stringify(b)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId, b.wakeId]);
    expect(r.diagnostics.malformedLines).toBe(1);
    expect(r.diagnostics.tornTail).toBe(0);
  });

  it("keeps the first duplicate wakeId and counts the rest", () => {
    const first = row(1, { durationMs: 1 });
    const second = row(1, { durationMs: 99, reason: "retry" });
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.durationMs).toBe(1);
    expect(r.rows[0]!.reason).toBe("init");
    expect(r.diagnostics.duplicateWakeIds).toBe(1);
  });

  it("classifies an orphan row (round not in state.wakes) as diagnostic-only", () => {
    const kept = row(1);
    const orphan = row(99);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(kept)}\n${JSON.stringify(orphan)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([kept.wakeId]);
    expect(r.orphans.map((x) => x.wakeId)).toEqual([orphan.wakeId]);
    expect(r.diagnostics.orphanRows).toBe(1);
  });

  it("ignores an unknown kind (reserved for #210) without counting it malformed", () => {
    const a = row(1);
    const skipped = { kind: "skipped", runId: "run-a", wakeId: "run-a:2" };
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n${JSON.stringify(skipped)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows).toHaveLength(1);
    expect(r.diagnostics.unknownKind).toBe(1);
    expect(r.diagnostics.malformedLines).toBe(0);
  });

  it("skip row with non-ISO at is invalid", () => {
    const bad = {
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "ready:c1",
      at: "yesterday",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
    };
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(bad)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.diagnostics.invalidRows).toBe(1);
    expect(r.skips).toEqual([]);
  });

  it("skip row with impossible calendar at is invalid", () => {
    const impossible = "2026-02-30T00:00:00.000Z";
    expect(Number.isFinite(Date.parse(impossible))).toBe(true);
    const bad = {
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "ready:c1",
      at: impossible,
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
    };
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(bad)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.diagnostics.invalidRows).toBe(1);
    expect(r.skips).toEqual([]);
  });

  it("parses wake-skip rows: first skipId wins, v!==1 and future stay unknownKind, bad reason is invalid", () => {
    const a = row(1);
    const b = row(2);
    const skip = buildWakeSkipRow({
      runId: "run-a",
      skipId: "ready:claim-1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 2,
    });
    const dup = buildWakeSkipRow({
      runId: "run-a",
      skipId: "ready:claim-1",
      at: "2026-12-09T12:01:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 2,
    });
    const future = { kind: "future", runId: "run-a" };
    const v2 = { ...skip, skipId: "ready:claim-2", v: 2 };
    const badReason = { ...skip, skipId: "ready:claim-3", reason: "other" };
    const file = writeFile(
      WAKE_METRICS_FILE,
      [
        JSON.stringify(a),
        JSON.stringify(b),
        JSON.stringify(skip),
        JSON.stringify(dup),
        JSON.stringify(future),
        JSON.stringify(v2),
        JSON.stringify(badReason),
      ].join("\n") + "\n",
    );
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows).toHaveLength(2);
    expect(r.skips).toHaveLength(1);
    expect(r.skips[0]!.skipId).toBe("ready:claim-1");
    expect(r.skips[0]!.reason).toBe("already-processed");
    expect(r.diagnostics.duplicateSkipIds).toBe(1);
    expect(r.diagnostics.unknownKind).toBe(2); // future + v:2
    expect(r.diagnostics.invalidRows).toBe(1); // unknown reason
  });

  it("skips an over-long line and keeps later rows", () => {
    const a = row(1);
    const c = row(3);
    const lineA = `${JSON.stringify(a)}\n`;
    const lineC = `${JSON.stringify(c)}\n`;
    const cap = Math.max(Buffer.byteLength(lineA), Buffer.byteLength(lineC)) + 8;
    const huge = `${"x".repeat(cap + 40)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, `${lineA}${huge}${lineC}`);
    const r = readWakeMetricsFile(file, {
      knownRounds: new Set([1, 3]),
      runId: "run-a",
      maxLineBytes: cap,
    });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId, c.wakeId]);
    expect(r.diagnostics.overLongLines).toBe(1);
  });

  it("stops at the total-bytes bound and sets truncatedRead", () => {
    const a = row(1);
    const b = row(2);
    const lineA = `${JSON.stringify(a)}\n`;
    const lineB = `${JSON.stringify(b)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, lineA + lineB);
    const r = readWakeMetricsFile(file, {
      knownRounds: new Set([1, 2]),
      runId: "run-a",
      maxTotalBytes: Buffer.byteLength(lineA),
    });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId]);
    expect(r.diagnostics.truncatedRead).toBe(true);
  });

  it("16 MiB boundary: skip rows that fill the cap leave a later wake unparsed (known limit)", () => {
    const skip = buildWakeSkipRow({
      runId: "run-a",
      skipId: "empty:lead:0",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "no-actionable-work",
      messageIds: [],
      afterRound: 0,
    });
    const wake = row(1);
    const skipLine = `${JSON.stringify(skip)}\n`;
    const wakeLine = `${JSON.stringify(wake)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, skipLine + skipLine + wakeLine);
    const r = readWakeMetricsFile(file, {
      knownRounds: new Set([1]),
      runId: "run-a",
      maxTotalBytes: Buffer.byteLength(skipLine) * 2,
    });
    expect(r.diagnostics.truncatedRead).toBe(true);
    expect(r.skips).toHaveLength(1); // first-wins on duplicate skipId
    expect(r.diagnostics.duplicateSkipIds).toBe(1);
    expect(r.rows).toHaveLength(0);
  });

  it("earlier mismatch with reason counts as invalidRows", () => {
    const bad = buildWakeSkipRow({
      runId: "run-a",
      skipId: "dup:s:fe",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "fe",
      reason: "already-running",
      messageIds: ["m1"],
      afterRound: 1,
      earlier: "queued",
    });
    const raw = { ...bad, earlier: "read" };
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(raw)}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.diagnostics.invalidRows).toBe(1);
    expect(r.skips).toEqual([]);
  });

  it("keeps all 1000 writer-shaped rows when chunk boundaries reuse the read buffer", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wmr-"));
    const file = path.join(dir, WAKE_METRICS_FILE);
    const lines: string[] = [];
    for (let i = 1; i <= 1000; i++) lines.push(JSON.stringify(row(i)));
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    const known = new Set(Array.from({ length: 1000 }, (_, i) => i + 1));
    const r = readWakeMetricsFile(file, { knownRounds: known, runId: "run-a" });
    expect(r.rows).toHaveLength(1000);
    expect(r.diagnostics.malformedLines + r.diagnostics.invalidRows + r.diagnostics.tornTail).toBe(0);
  });

  it("keeps a row split inside a multi-byte UTF-8 character across a full second chunk", () => {
    const emoji = "😀";
    const mid = Buffer.from(emoji, "utf8");
    const valid = row(1, { agentId: `lead-${emoji}` });
    const validBuf = Buffer.from(`${JSON.stringify(valid)}\n`, "utf8");
    const ei = validBuf.indexOf(mid);
    expect(ei).toBeGreaterThan(0);
    // Pad with LFs so the reader's first 64 KiB chunk ends exactly 2 bytes into the emoji.
    const prefixPad = Buffer.alloc(64 * 1024 - (ei + 2), 0x0a);
    const file = writeFile(WAKE_METRICS_FILE, Buffer.concat([prefixPad, validBuf]));
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.agentId).toBe(`lead-${emoji}`);
    expect(r.diagnostics.malformedLines + r.diagnostics.invalidRows + r.diagnostics.tornTail).toBe(0);
  });

  it("accepts CRLF and a last line without LF", () => {
    const a = row(1);
    const b = row(2);
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\r\n${JSON.stringify(b)}`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual(["run-a:1", "run-a:2"]);
    expect(r.diagnostics.tornTail).toBe(0);
  });

  it("accepts a line whose body is exactly the line cap", () => {
    const c = row(3);
    const exact = JSON.stringify(c);
    const cap = Buffer.byteLength(exact);
    const file = writeFile(WAKE_METRICS_FILE, `${exact}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([3]), runId: "run-a", maxLineBytes: cap });
    expect(r.rows.map((x) => x.wakeId)).toEqual(["run-a:3"]);
    expect(r.diagnostics.overLongLines).toBe(0);
  });

  it("does not mark truncatedRead when the file ends exactly at the byte cap on an LF", () => {
    const a = row(1);
    const lineA = `${JSON.stringify(a)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, lineA);
    const r = readWakeMetricsFile(file, {
      knownRounds: new Set([1]),
      runId: "run-a",
      maxTotalBytes: Buffer.byteLength(lineA),
    });
    expect(r.rows).toHaveLength(1);
    expect(r.diagnostics.truncatedRead).toBe(false);
  });

  it("treats a cap that cuts inside a line as truncatedRead, not a torn tail", () => {
    const a = row(1);
    const b = row(2);
    const lineA = `${JSON.stringify(a)}\n`;
    const lineB = `${JSON.stringify(b)}\n`;
    const file = writeFile(WAKE_METRICS_FILE, lineA + lineB);
    const cut = Buffer.byteLength(lineA) + Math.floor(Buffer.byteLength(lineB) / 2);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a", maxTotalBytes: cut });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId]);
    expect(r.diagnostics.truncatedRead).toBe(true);
    expect(r.diagnostics.tornTail).toBe(0);
  });

  it("counts a complete wrong-schema object without trailing LF as invalid, not torn", () => {
    const a = row(1);
    const bad =
      '{"kind":"wake","runId":"run-a","wakeId":"run-a:2","agentId":"lead","reason":"init","attempt":0,"outcome":"success","durationMs":-1}';
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(a)}\n${bad}`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1, 2]), runId: "run-a" });
    expect(r.rows.map((x) => x.wakeId)).toEqual([a.wakeId]);
    expect(r.diagnostics.tornTail).toBe(0);
    expect(r.diagnostics.invalidRows).toBe(1);
  });

  it("rejects negative durations, mismatched context totals, bad wakeId/runId, and unknown reasons as invalidRows", () => {
    const base = {
      kind: "wake",
      runId: "run-a",
      wakeId: "run-a:1",
      agentId: "lead",
      reason: "init",
      attempt: 0,
      outcome: "success",
    };
    const cases = [
      { ...base, durationMs: -1 },
      { ...base, wakeId: "run-a:01" },
      { ...base, wakeId: "other:1" },
      { ...base, runId: "other", wakeId: "other:1" },
      { ...base, reason: "mail:bad type" },
      { ...base, reason: "__proto__" },
      {
        ...base,
        contextBytes: 2,
        contextSources: { protocol: 1, persona: 1, project: 1, memory: 1, mailbox: 1, redo: 2 },
      },
      { ...base, contextBytes: 1 },
    ];
    const file = writeFile(WAKE_METRICS_FILE, `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`);
    const r = readWakeMetricsFile(file, { knownRounds: new Set([1]), runId: "run-a" });
    expect(r.rows).toHaveLength(0);
    expect(r.diagnostics.invalidRows).toBe(cases.length);
  });

  it("reports a directory/symlink metrics path as unreadable, not legacy", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wmr-"));
    const asDir = path.join(dir, WAKE_METRICS_FILE);
    fs.mkdirSync(asDir);
    const rDir = readWakeMetricsFile(asDir, { runId: "run-a" });
    expect(rDir.diagnostics.missingFile).toBe(false);
    expect(rDir.diagnostics.unreadable).toBe(true);

    const target = path.join(dir, "target.jsonl");
    fs.writeFileSync(target, "");
    const link = path.join(dir, "link.jsonl");
    fs.symlinkSync(target, link);
    const rLink = readWakeMetricsFile(link, { runId: "run-a" });
    expect(rLink.diagnostics.missingFile).toBe(false);
    expect(rLink.diagnostics.unreadable).toBe(true);
  });

  it("reports permission failures as unreadable when the platform can make the file unreadable", () => {
    if (process.platform === "win32") return;
    const file = writeFile(WAKE_METRICS_FILE, `${JSON.stringify(row(1))}\n`);
    fs.chmodSync(file, 0);
    let stillReadable = false;
    try {
      fs.readFileSync(file);
      stillReadable = true;
    } catch {
      // expected when chmod took effect
    }
    if (stillReadable) return;
    const r = readWakeMetricsFile(file, { runId: "run-a", knownRounds: new Set([1]) });
    expect(r.diagnostics.missingFile).toBe(false);
    expect(r.diagnostics.unreadable).toBe(true);
    fs.chmodSync(file, 0o644);
  });
});
