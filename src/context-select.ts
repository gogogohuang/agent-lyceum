/**
 * Deterministic optional-context selection (#211).
 *
 * Pure: no I/O, no relevance ranking, no dependency on memory retrieval (#212).
 * `source` reuses `PromptSource` from prompt attribution (#209).
 *
 * Budget unit: UTF-8 bytes. Each item costs `Buffer.byteLength(content) + (framingBytes ?? 0)`.
 * Callers put section headers / join separators that belong to an optional item into `framingBytes`
 * (or fold them into `content`); the selector never invents framing and never truncates `content`.
 */
import type { PromptSource } from "./prompt.js";

export interface ContextItem {
  id: string;
  source: PromptSource;
  content: string;
  required: boolean;
  /** Higher wins among optional items. Ties break by ascending `id` (code-unit order). */
  priority: number;
  /**
   * Extra UTF-8 bytes charged on top of `content` (headers/separators the caller attributes to this item).
   * Default 0. Required items also report these in `requiredBytes`.
   */
  framingBytes?: number;
}

export interface ContextSelection {
  /** Included items in the caller's original relative order. */
  included: ContextItem[];
  /** Excluded optional items in the caller's original relative order. */
  excluded: ContextItem[];
  requiredBytes: number;
  optionalBytes: number;
  totalBytes: number;
}

/** UTF-8 content bytes plus caller-supplied framing. */
export function contextItemBytes(item: ContextItem): number {
  return Buffer.byteLength(item.content, "utf8") + (item.framingBytes ?? 0);
}

/** Locale-independent id order (UTF-16 code units / lexicographic `<`). */
export function compareContextItemIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Keep every required item. When `budget === null`, include every optional item (legacy).
 * Otherwise spend `budget` only on optional items: try them in descending priority, then ascending id;
 * include a candidate only whole if it fits the remaining budget; skip oversized ones and keep going.
 * Required items never consume the optional budget and are never dropped.
 */
export function selectContext(items: readonly ContextItem[], budget: number | null): ContextSelection {
  const required = items.filter((i) => i.required);
  const requiredBytes = required.reduce((n, i) => n + contextItemBytes(i), 0);

  if (budget === null) {
    const optionalBytes = items.filter((i) => !i.required).reduce((n, i) => n + contextItemBytes(i), 0);
    return {
      included: [...items],
      excluded: [],
      requiredBytes,
      optionalBytes,
      totalBytes: requiredBytes + optionalBytes,
    };
  }

  // Index-based take: duplicate ids are distinct slots (budget charged per occurrence).
  const optionalIndexed = items
    .map((item, index) => ({ item, index }))
    .filter((x) => !x.item.required);
  const ranked = [...optionalIndexed].sort((a, b) => {
    if (b.item.priority !== a.item.priority) return b.item.priority - a.item.priority;
    const byId = compareContextItemIds(a.item.id, b.item.id);
    if (byId !== 0) return byId;
    return a.index - b.index;
  });

  const take = new Set<number>();
  let remaining = budget;
  let optionalBytes = 0;
  for (const cand of ranked) {
    const cost = contextItemBytes(cand.item);
    if (cost <= remaining) {
      take.add(cand.index);
      remaining -= cost;
      optionalBytes += cost;
    }
  }

  const included: ContextItem[] = [];
  const excluded: ContextItem[] = [];
  items.forEach((i, index) => {
    if (i.required || take.has(index)) included.push(i);
    else excluded.push(i);
  });

  return {
    included,
    excluded,
    requiredBytes,
    optionalBytes,
    totalBytes: requiredBytes + optionalBytes,
  };
}
