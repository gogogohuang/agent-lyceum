import { describe, expect, it } from "vitest";
import {
  contextItemBytes,
  selectContext,
  type ContextItem,
} from "../src/context-select.js";
import type { PromptSource } from "../src/prompt.js";

function item(
  partial: Partial<ContextItem> & Pick<ContextItem, "id" | "content" | "required" | "priority">,
): ContextItem {
  return {
    source: (partial.source ?? "memory") as PromptSource,
    framingBytes: partial.framingBytes,
    ...partial,
  };
}

describe("contextItemBytes", () => {
  it("counts UTF-8 content bytes plus framingBytes (headers/separators)", () => {
    // "café" = 5 UTF-8 bytes; framing 3 → 8
    expect(contextItemBytes(item({ id: "a", content: "café", required: true, priority: 1, framingBytes: 3 }))).toBe(8);
    expect(contextItemBytes(item({ id: "b", content: "x", required: true, priority: 1 }))).toBe(1);
  });
});

describe("selectContext", () => {
  it("with budget null includes everything (legacy) in original order", () => {
    const items = [
      item({ id: "r", content: "req", required: true, priority: 0 }),
      item({ id: "b", content: "opt-b", required: false, priority: 1 }),
      item({ id: "a", content: "opt-a", required: false, priority: 2 }),
    ];
    const out = selectContext(items, null);
    expect(out.included.map((i) => i.id)).toEqual(["r", "b", "a"]);
    expect(out.excluded).toEqual([]);
    expect(out.requiredBytes).toBe(3);
    expect(out.optionalBytes).toBe(5 + 5);
    expect(out.totalBytes).toBe(out.requiredBytes + out.optionalBytes);
  });

  it("keeps every required item even when they exceed the optional budget", () => {
    const items = [
      item({ id: "big", content: "ABCDEFGHIJ", required: true, priority: 0 }),
      item({ id: "opt", content: "x", required: false, priority: 1 }),
    ];
    const out = selectContext(items, 0);
    expect(out.included.map((i) => i.id)).toEqual(["big"]);
    expect(out.excluded.map((i) => i.id)).toEqual(["opt"]);
    expect(out.requiredBytes).toBe(10);
    expect(out.optionalBytes).toBe(0);
  });

  it("budget 0 excludes all optional items", () => {
    const items = [
      item({ id: "r", content: "r", required: true, priority: 0 }),
      item({ id: "o1", content: "aa", required: false, priority: 5 }),
      item({ id: "o2", content: "b", required: false, priority: 1 }),
    ];
    const out = selectContext(items, 0);
    expect(out.included.map((i) => i.id)).toEqual(["r"]);
    expect(out.excluded.map((i) => i.id).sort()).toEqual(["o1", "o2"]);
  });

  it("orders optional by descending priority then ascending id (locale-independent)", () => {
    const items = [
      item({ id: "r", content: "r", required: true, priority: 0 }),
      item({ id: "b", content: "1", required: false, priority: 5 }),
      item({ id: "a", content: "1", required: false, priority: 5 }),
      item({ id: "c", content: "1", required: false, priority: 9 }),
    ];
    // Budget fits two optional bytes → c (prio 9) then a before b at prio 5
    const out = selectContext(items, 2);
    expect(out.included.map((i) => i.id)).toEqual(["r", "a", "c"]);
    expect(out.excluded.map((i) => i.id)).toEqual(["b"]);
  });

  it("skips an oversized optional and keeps evaluating smaller ones", () => {
    const items = [
      item({ id: "r", content: "r", required: true, priority: 0 }),
      item({ id: "huge", content: "12345", required: false, priority: 10 }),
      item({ id: "small", content: "ab", required: false, priority: 1 }),
    ];
    const out = selectContext(items, 2);
    expect(out.included.map((i) => i.id)).toEqual(["r", "small"]);
    expect(out.excluded.map((i) => i.id)).toEqual(["huge"]);
    expect(out.optionalBytes).toBe(2);
  });

  it("charges framingBytes against the optional budget", () => {
    const items = [
      item({ id: "r", content: "r", required: true, priority: 0 }),
      // content 2 + framing 3 = 5
      item({ id: "framed", content: "ab", required: false, priority: 1, framingBytes: 3 }),
      item({ id: "plain", content: "xy", required: false, priority: 1 }),
    ];
    const out = selectContext(items, 4);
    expect(out.included.map((i) => i.id)).toEqual(["r", "plain"]);
    expect(out.excluded.map((i) => i.id)).toEqual(["framed"]);
  });

  it("is deterministic: shuffled input yields the same included/excluded sets and bytes", () => {
    const base = [
      item({ id: "r", content: "req", required: true, priority: 0 }),
      item({ id: "m1", content: "aaa", required: false, priority: 3 }),
      item({ id: "m2", content: "bb", required: false, priority: 3 }),
      item({ id: "q", content: "c", required: false, priority: 1 }),
    ];
    const shuffled = [base[2]!, base[0]!, base[3]!, base[1]!];
    const a = selectContext(base, 4);
    const b = selectContext(shuffled, 4);
    // included[] follows each caller's input order; the selected id set must match.
    expect([...b.included.map((i) => i.id)].sort()).toEqual([...a.included.map((i) => i.id)].sort());
    expect([...b.excluded.map((i) => i.id)].sort()).toEqual([...a.excluded.map((i) => i.id)].sort());
    expect(b.requiredBytes).toBe(a.requiredBytes);
    expect(b.optionalBytes).toBe(a.optionalBytes);
    expect(b.totalBytes).toBe(a.totalBytes);
  });

  it("accepts items shaped like memory-retrieval results (#212) without depending on retrieval", () => {
    // Retrieval would only supply these fields; no ranking keys required.
    const retrieved: ContextItem = {
      id: "memory:skill-x",
      source: "memory",
      content: "lesson body",
      required: false,
      priority: 2,
      framingBytes: 2,
    };
    const out = selectContext(
      [item({ id: "r", content: "r", required: true, priority: 0 }), retrieved],
      20,
    );
    expect(out.included.map((i) => i.id)).toEqual(["r", "memory:skill-x"]);
  });

  it("never truncates content of an included optional item", () => {
    const body = "exact-whole-item";
    const out = selectContext(
      [item({ id: "o", content: body, required: false, priority: 1 })],
      Buffer.byteLength(body, "utf8"),
    );
    expect(out.included[0]?.content).toBe(body);
  });

  it("treats duplicate ids as distinct slots (budget charged per occurrence)", () => {
    // Two optional items share an id (e.g. the same memory path listed twice).
    // Selection must charge each occurrence and keep/exclude by slot, not collapse on id.
    const items = [
      item({ id: "dup", content: "aa", required: false, priority: 1 }),
      item({ id: "dup", content: "bb", required: false, priority: 1 }),
      item({ id: "other", content: "c", required: false, priority: 1 }),
    ];
    // Budget fits one 2-byte item only → first "dup" by id tie-break among equals is both "dup"s then "other".
    // With index-based selection: ranked by id then encounter — take first that fits.
    const out = selectContext(items, 2);
    expect(out.included).toHaveLength(1);
    expect(out.excluded).toHaveLength(2);
    expect(out.optionalBytes).toBe(2);
    // Both remaining excluded even if one shares the taken id.
    expect(out.excluded.map((i) => i.content).sort()).toEqual(["bb", "c"].sort());
  });
});
