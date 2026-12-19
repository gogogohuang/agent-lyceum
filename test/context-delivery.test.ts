import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as core from "../packages/lyceum-ctx-tool/src/core.js";
import * as root from "../packages/lyceum-ctx-tool/src/index.js";

const required: core.ContextItem = { id: "required", source: "protocol", content: "必須🙂\n", required: true, priority: 0 };
const optional: core.ContextItem = { id: "optional", source: "memory", content: "秘密🙂", required: false, priority: 1 };

describe("selectDelivery", () => {
  it("exports the same selector from both entry points", () => {
    expect(typeof core.selectDelivery).toBe("function");
    expect(root.selectDelivery).toBe(core.selectDelivery);
  });

  it.each(["reference", "excerpt"] as const)("budgets actual %s payloads after rendering", (delivery) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delivery-")));
    try {
      for (const name of ["a", "b"]) {
        fs.writeFileSync(path.join(dir, `${name}.md`), `---\ntitle: widget\n---\nwidget 中文🙂 \"<&\n${"long text ".repeat(1000)}`);
      }
      const sources = [{ id: "a", root: "a", dir, scope: "project" as const }];
      const batch = core.contextCandidates({ sources, query: "widget", delivery });
      expect(batch.items).toHaveLength(2);
      expect(batch.items.every((item) => item.excerptTruncated)).toBe(true);
      const check = (candidates: readonly core.Candidate[]) => {
        const fragments = candidates.map((candidate) => JSON.stringify({ file: candidate.origin.file, payload: candidate.content, hint: candidate.excerptTruncated ? "截斷" : "完整" }));
        const render = (ids: string[]) => required.content + candidates.map((candidate, i) => ids.includes(candidate.id) ? `\n${fragments[i]}\n` : "").join("");
        const requiredBytes = Buffer.byteLength(render([]));
        const ids = candidates.map((candidate) => candidate.id);
        const budget = Buffer.byteLength(render(ids)) - requiredBytes;
        for (const embedded of [true, false]) {
          const items = [required, ...candidates.map((candidate, i) => ({ ...candidate, priority: 2 - i, bytes: 1, content: embedded ? `\n${fragments[i]}\n` : fragments[i]!, framingBytes: embedded ? 0 : 2 }))];
          for (const [cap, expected] of [[budget, ids], [budget - 1, ids.slice(0, 1)], [0, []], [null, ids]] as const) {
            const result = core.selectDelivery(items, cap);
            expect(result.included.map((item) => item.id)).toEqual([required.id, ...expected]);
            expect(result.included[0]).toEqual(required);
            expect(result.included[0]).not.toBe(required);
            const actualRender = result.included.map((item) => item.required || embedded ? item.content : `\n${item.content}\n`).join("");
            expect(actualRender).toBe(render([...expected]));
            expect(result.requiredBytes).toBe(requiredBytes);
            expect(result.totalBytes).toBe(Buffer.byteLength(render([...expected])));
            expect(result.optionalBytes).toBe(result.totalBytes - requiredBytes);
            if (cap !== null) expect(result.optionalBytes).toBeLessThanOrEqual(cap);
            expect(result.excluded).toEqual(ids.filter((id) => !expected.includes(id)).map((id) => ({ id, bytes: Buffer.byteLength(render([id])) - requiredBytes, reason: "budget" })));
            expect(result.included.every((item) => !("bytes" in item))).toBe(true);
          }
        }
      };
      check(batch.items);
      if (delivery === "reference") {
        const hits = batch.items.map((ref) => {
          const lookup = batch.resolveReference(ref.content, { sources });
          if (!lookup.found) throw new Error("lookup failed");
          return lookup.item;
        });
        check(hits);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips oversized higher-ranked items, preserves input order and ties", () => {
    const huge = { ...optional, id: "huge", priority: 99, framingBytes: 100 };
    const b = { ...optional, id: "b", content: "b" };
    const a = { ...b, id: "a" };
    const items = [b, huge, required, a];
    expect(core.selectDelivery(items, 1).included).toEqual([required, a]);
    expect(core.selectDelivery(items, 2).included).toEqual([b, required, a]);
    expect(core.selectDelivery(items, null).included).toEqual(items);
  });

  it("rejects malformed values and unsafe sums without accessing getters or proxies", () => {
    const trap = () => { throw new Error("private sentinel"); };
    const max = Number.MAX_SAFE_INTEGER;
    const large = { ...optional, content: "", framingBytes: max };
    for (const items of [
      null,
      {},
      Array(1),
      Object.defineProperty([optional], "0", { get: trap }),
      new Proxy([optional], { get: trap }),
      [new Proxy(optional, { get: trap })],
      [Object.create(optional)],
      [{ ...optional, get content() { return trap(); } }],
      [{ ...optional, get metadata() { return trap(); } }],
      [null],
      [{ ...optional, id: "" }],
      [{ ...optional, id: 1 }],
      [{ ...optional, source: "invalid" }],
      [{ ...optional, content: 1 }],
      [{ ...optional, required: 0 }],
      [{ ...optional, priority: Infinity }],
      [{ ...optional, framingBytes: -1 }],
      [{ ...optional, framingBytes: 0.5 }],
      [{ ...optional, framingBytes: undefined }],
      [optional, optional],
      [{ ...large, content: "x" }],
      [large, { ...optional, id: "other" }],
      [large, required],
      [{ ...large, required: true }, required],
    ]) {
      expect(() => core.selectDelivery(items as core.ContextItem[], null)).toThrow(/^invalid_(items|item|bytes)$/);
    }
    for (const cap of [undefined, -1, 0.5, Infinity, NaN, max + 1, "1", {}]) {
      expect(() => core.selectDelivery([optional], cap as number)).toThrow(/^invalid_optionalBytes$/);
    }
  });
});
