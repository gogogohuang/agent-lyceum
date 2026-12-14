// Pure ranking/selection metrics for the context-quality evaluation (#246).
// No I/O, no clock. An undefined ratio is "n/a", never 0.

export type Ratio = number | "n/a";

function assertK(k: number): void {
  if (!Number.isInteger(k) || k < 1) {
    throw new RangeError(`k must be an integer >= 1, got ${String(k)}`);
  }
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

function topK(ranked: readonly string[], k: number): string[] {
  assertK(k);
  return unique(ranked).slice(0, k);
}

function hits(top: readonly string[], relevant: readonly string[]): number {
  const rel = new Set(relevant);
  return top.filter((id) => rel.has(id)).length;
}

export function precisionAtK(ranked: readonly string[], relevant: readonly string[], k: number): Ratio {
  const top = topK(ranked, k);
  return top.length === 0 ? "n/a" : hits(top, relevant) / top.length;
}

export function recallAtK(ranked: readonly string[], relevant: readonly string[], k: number): Ratio {
  const top = topK(ranked, k);
  const rel = unique(relevant);
  return rel.length === 0 ? "n/a" : hits(top, rel) / rel.length;
}

export function reciprocalRank(ranked: readonly string[], relevant: readonly string[], k: number): Ratio {
  const top = topK(ranked, k);
  const rel = new Set(relevant);
  if (rel.size === 0) return "n/a";
  const i = top.findIndex((id) => rel.has(id));
  return i === -1 ? 0 : 1 / (i + 1);
}

export function setRecall(included: readonly string[], expected: readonly string[]): Ratio {
  const exp = unique(expected);
  if (exp.length === 0) return "n/a";
  const inc = new Set(included);
  return exp.filter((id) => inc.has(id)).length / exp.length;
}

export function violations(included: readonly string[], forbidden: readonly string[]): string[] {
  const inc = new Set(included);
  return unique(forbidden)
    .filter((id) => inc.has(id))
    .sort();
}

export function falseRetrievals(ranked: readonly string[], relevant: readonly string[], k: number): string[] {
  const rel = new Set(relevant);
  return topK(ranked, k).filter((id) => !rel.has(id));
}

export function meanDefined(values: readonly Ratio[]): { mean: Ratio; n: number; na: number } {
  const nums = values.filter((v): v is number => typeof v === "number");
  const n = nums.length;
  return { mean: n === 0 ? "n/a" : nums.reduce((a, b) => a + b, 0) / n, n, na: values.length - n };
}
