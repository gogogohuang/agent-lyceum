import { describe, expect, it } from "vitest";
import {
  falseRetrievals,
  meanDefined,
  precisionAtK,
  recallAtK,
  reciprocalRank,
  setRecall,
  violations,
} from "./context-quality/metrics.js";

describe("precisionAtK", () => {
  it("is n/a when ranked is empty", () => {
    expect(precisionAtK([], ["a"], 3)).toBe("n/a");
  });
  it("is 0 (not n/a) when relevant is empty but ranked is not", () => {
    expect(precisionAtK(["a", "b"], [], 2)).toBe(0);
  });
  it("truncates to the list when K is larger", () => {
    expect(precisionAtK(["a", "b"], ["a"], 10)).toBe(0.5);
  });
  it("ignores items past K", () => {
    expect(precisionAtK(["x", "y", "a"], ["a"], 2)).toBe(0);
  });
  it("counts partial hits", () => {
    expect(precisionAtK(["a", "x", "b", "y"], ["a", "b", "c"], 4)).toBe(0.5);
  });
  it("counts duplicates once at their first position", () => {
    expect(precisionAtK(["a", "a", "x"], ["a"], 2)).toBe(0.5);
  });
  it("rejects invalid k", () => {
    expect(() => precisionAtK(["a"], ["a"], 0)).toThrow(RangeError);
    expect(() => precisionAtK(["a"], ["a"], 1.5)).toThrow(RangeError);
    expect(() => precisionAtK(["a"], ["a"], Number.NaN)).toThrow(RangeError);
  });
});

describe("recallAtK", () => {
  it("is n/a when relevant is empty, not 0", () => {
    expect(recallAtK(["a"], [], 3)).toBe("n/a");
  });
  it("is 0 when ranked is empty but relevant is not", () => {
    expect(recallAtK([], ["a"], 3)).toBe(0);
  });
  it("handles K larger than the list", () => {
    expect(recallAtK(["a", "b"], ["a", "c"], 50)).toBe(0.5);
  });
  it("ignores hits past K", () => {
    expect(recallAtK(["x", "a"], ["a"], 1)).toBe(0);
  });
  it("counts partial hits and dedupes relevant", () => {
    expect(recallAtK(["a", "x"], ["a", "a", "b"], 2)).toBe(0.5);
  });
  it("rejects invalid k", () => {
    expect(() => recallAtK(["a"], ["a"], 0)).toThrow(RangeError);
    expect(() => recallAtK(["a"], ["a"], 2.5)).toThrow(RangeError);
  });
});

describe("reciprocalRank", () => {
  it("is 1/3 when the first hit is at rank 3", () => {
    expect(reciprocalRank(["x", "y", "a", "b"], ["a", "b"], 5)).toBeCloseTo(1 / 3);
  });
  it("is 0 when there is no hit", () => {
    expect(reciprocalRank(["x", "y"], ["a"], 5)).toBe(0);
  });
  it("is 0 when the only hit is past K", () => {
    expect(reciprocalRank(["x", "y", "a"], ["a"], 2)).toBe(0);
  });
  it("is n/a when relevant is empty", () => {
    expect(reciprocalRank(["x"], [], 5)).toBe("n/a");
  });
  it("is 0 when ranked is empty and relevant is not", () => {
    expect(reciprocalRank([], ["a"], 5)).toBe(0);
  });
  it("uses first-seen position after dedupe", () => {
    expect(reciprocalRank(["x", "x", "a"], ["a"], 5)).toBeCloseTo(1 / 2);
  });
  it("rejects invalid k", () => {
    expect(() => reciprocalRank(["a"], ["a"], 0)).toThrow(RangeError);
  });
});

describe("setRecall", () => {
  it("is n/a when expected is empty", () => {
    expect(setRecall(["a"], [])).toBe("n/a");
  });
  it("is 0 when nothing expected is included", () => {
    expect(setRecall([], ["a"])).toBe(0);
  });
  it("is partial", () => {
    expect(setRecall(["a", "z"], ["a", "b"])).toBe(0.5);
  });
  it("is 1 when all included", () => {
    expect(setRecall(["a", "b", "c"], ["a", "b"])).toBe(1);
  });
});

describe("violations", () => {
  it("returns forbidden ids present, sorted and deduped", () => {
    expect(violations(["z", "b", "a", "b"], ["b", "z", "q", "b"])).toEqual(["b", "z"]);
  });
  it("is empty when none present", () => {
    expect(violations(["a"], ["b"])).toEqual([]);
  });
});

describe("falseRetrievals", () => {
  it("lists non-relevant ids in topK only", () => {
    expect(falseRetrievals(["a", "x", "y"], ["a"], 2)).toEqual(["x"]);
  });
  it("treats every id as false when nothing is relevant", () => {
    expect(falseRetrievals(["x", "y"], [], 5)).toEqual(["x", "y"]);
  });
  it("is empty for an empty ranking", () => {
    expect(falseRetrievals([], ["a"], 3)).toEqual([]);
  });
  it("rejects invalid k", () => {
    expect(() => falseRetrievals(["a"], [], 0)).toThrow(RangeError);
  });
});

describe("meanDefined", () => {
  it("averages numbers and skips n/a", () => {
    expect(meanDefined([1, "n/a", 0.5, 0])).toEqual({ mean: 0.5, n: 3, na: 1 });
  });
  it("is n/a when all values are n/a", () => {
    expect(meanDefined(["n/a", "n/a"])).toEqual({ mean: "n/a", n: 0, na: 2 });
  });
  it("is n/a for an empty list", () => {
    expect(meanDefined([])).toEqual({ mean: "n/a", n: 0, na: 0 });
  });
  it("keeps a real zero", () => {
    expect(meanDefined([0, 0])).toEqual({ mean: 0, n: 2, na: 0 });
  });
});
