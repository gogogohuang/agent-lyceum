import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { appendEntry, attemptsFor, LedgerCorruptError, ledgerPath, LedgerEntrySchema, readLedger, type LedgerEntry } from "../src/review-ledger.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
const ledgerSrc = pathToFileURL(path.join(here, "..", "src", "review-ledger.ts")).href;

const H1 = "a".repeat(40);
const H2 = "b".repeat(64);
const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  v: 1,
  impl_run_id: "run-1",
  review_id: "rev-1",
  base: H1,
  head: H2,
  input_digest: "c".repeat(64),
  verify_head: H2,
  impl_runtime: "claude-code",
  reviewer_runtime: "codex",
  reviewer_model: null,
  verdict: "pass",
  attempt_no: 1,
  at: "2026-12-16T00:00:00.000Z",
  ...over,
});

const dirs: string[] = [];
const file = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "review-ledger-"));
  dirs.push(d);
  return path.join(d, "review-ledger.jsonl");
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("review ledger", () => {
  it("refuses to append to a ledger with a corrupt line, and leaves it as it was", () => {
    const f = file();
    appendEntry(f, entry());
    fs.appendFileSync(f, "{torn\n");
    const before = fs.readFileSync(f);
    expect(() => appendEntry(f, entry({ review_id: "rev-2" }))).toThrow(LedgerCorruptError);
    expect(fs.readFileSync(f)).toEqual(before);
  });

  it("puts the ledger in the project root", () => {
    expect(ledgerPath("/h", "proj")).toBe(path.join("/h", "projects", "proj", "review-ledger.jsonl"));
  });

  it("round-trips entries, with and without usage", () => {
    const f = file();
    const a = entry();
    const b = entry({ review_id: "rev-2", verdict: "changes_requested", reviewer_model: "gpt-5", attempt_no: 2, usage: { input_tokens: 5 } });
    appendEntry(f, a);
    appendEntry(f, b);
    expect(readLedger(f)).toEqual({ entries: [a, b], corrupt: false });
    expect("usage" in (readLedger(f).entries[0] as object)).toBe(false);
  });

  it("reads v1 and v2 lines together without calling the ledger corrupt (spec 36 D-12)", () => {
    const f = file();
    const v1 = entry();
    const v2: LedgerEntry = entry({ v: 2, review_id: "rev-2", attempt_no: 2, findings: { blocking: 1, nit: 3, in_scope: 3, out_of_scope: 1 }, verdict_adjusted: false, raw_verdict: "changes_requested", reply_sha256: "d".repeat(64) } as Partial<LedgerEntry>);
    fs.writeFileSync(f, `${JSON.stringify(v1)}\n${JSON.stringify(v2)}\n`);
    expect(readLedger(f)).toEqual({ entries: [v1, v2], corrupt: false });
  });

  it("reads a v2 line that carries none of the new fields, and still rejects unknown fields and other versions", () => {
    const f = file();
    fs.writeFileSync(f, `${JSON.stringify(entry({ v: 2 } as Partial<LedgerEntry>))}\n`);
    expect(readLedger(f).corrupt).toBe(false);
    fs.writeFileSync(f, `${JSON.stringify({ ...entry(), extra: 1 })}\n${JSON.stringify(entry({ v: 3 } as unknown as Partial<LedgerEntry>))}\n`);
    expect(readLedger(f)).toEqual({ entries: [], corrupt: true });
  });

  it("returns an empty ledger for a missing file", () => {
    expect(readLedger(file())).toEqual({ entries: [], corrupt: false });
  });

  it("refuses a repeated review_id as replayed and writes nothing", () => {
    const f = file();
    appendEntry(f, entry());
    expect(() => appendEntry(f, entry({ attempt_no: 2 }))).toThrow(/replayed/);
    expect(readLedger(f).entries).toHaveLength(1);
  });

  it("flags a torn line as corrupt but keeps the lines before it", () => {
    const f = file();
    appendEntry(f, entry());
    fs.appendFileSync(f, '{"v":1,"impl_run');
    const r = readLedger(f);
    expect(r.corrupt).toBe(true);
    expect(r.entries).toEqual([entry()]);
  });

  it("flags a line that parses but breaks the schema as corrupt", () => {
    const f = file();
    appendEntry(f, entry());
    fs.appendFileSync(f, `${JSON.stringify({ ...entry({ review_id: "rev-9" }), head: "abc123" })}\n`);
    const r = readLedger(f);
    expect(r.corrupt).toBe(true);
    expect(r.entries).toHaveLength(1);
  });

  it("refuses to append after a torn last line (spec 35 G-10: a corrupt ledger is never skipped)", () => {
    const f = file();
    fs.writeFileSync(f, '{"torn');
    expect(() => appendEntry(f, entry())).toThrow(LedgerCorruptError);
    expect(fs.readFileSync(f, "utf8")).toBe('{"torn');
  });

  it("rejects a head that is not a full lowercase commit id", () => {
    for (const head of ["abc123", "A".repeat(40), "a".repeat(41), ""]) {
      expect(LedgerEntrySchema.safeParse(entry({ head })).success).toBe(false);
    }
    expect(LedgerEntrySchema.safeParse(entry({ base: "xyz" })).success).toBe(false);
    expect(LedgerEntrySchema.safeParse(entry({ verify_head: "xyz" })).success).toBe(false);
    expect(LedgerEntrySchema.safeParse(entry({ verify_head: null })).success).toBe(true);
  });

  it("rejects an unknown verdict, version or extra field", () => {
    expect(LedgerEntrySchema.safeParse({ ...entry(), verdict: "maybe" }).success).toBe(false);
    expect(LedgerEntrySchema.safeParse({ ...entry(), v: 3 }).success).toBe(false);
    expect(LedgerEntrySchema.safeParse({ ...entry(), path: "/Users/x" }).success).toBe(false);
  });

  it("counts attempts per implementation run", () => {
    const es = [
      entry({ review_id: "1", verdict: "changes_requested" }),
      entry({ review_id: "2", impl_run_id: "run-2", verdict: "changes_requested" }),
      entry({ review_id: "3", verdict: "fail" }),
      entry({ review_id: "4", verdict: "changes_requested" }),
      entry({ review_id: "5", verdict: "pass" }),
    ];
    expect(attemptsFor(es, "run-1")).toEqual({ total: 4, changesRequested: 2 });
    expect(attemptsFor(es, "run-2")).toEqual({ total: 1, changesRequested: 1 });
    expect(attemptsFor(es, "none")).toEqual({ total: 0, changesRequested: 0 });
  });

  it("does not lose entries when two processes append at once", async () => {
    const f = file();
    const script = (tag: string) =>
      `import { appendEntry } from ${JSON.stringify(ledgerSrc)};
for (let i = 0; i < 25; i++) appendEntry(${JSON.stringify(f)}, { v: 1, impl_run_id: "r", review_id: "${tag}-" + i, base: "${H1}", head: "${H2}", input_digest: "d", verify_head: null, impl_runtime: "a", reviewer_runtime: "b", reviewer_model: null, verdict: "pass", attempt_no: i + 1, at: "2026-12-16T00:00:00.000Z" });`;
    const run = (tag: string) =>
      new Promise<number | null>((resolve, reject) => {
        const p = spawn(tsx, ["--eval", script(tag)], { stdio: "inherit" });
        p.on("error", reject);
        p.on("exit", resolve);
      });
    const codes = await Promise.all([run("x"), run("y")]);
    expect(codes).toEqual([0, 0]);
    const r = readLedger(f);
    expect(r.corrupt).toBe(false);
    expect(r.entries).toHaveLength(50);
    expect(new Set(r.entries.map((e) => e.review_id)).size).toBe(50);
  }, 60_000);
});
