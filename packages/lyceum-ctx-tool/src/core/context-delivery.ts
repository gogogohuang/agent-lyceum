import { types } from "node:util";
import { type ContextItem, type ContextSelection, type ContextSource, contextItemBytes, selectContext } from "./context-select.js";

const sources: ReadonlySet<unknown> = new Set<ContextSource>(["protocol", "persona", "project", "memory", "mailbox", "redo"]);

function invalid(field: string): never {
  throw new TypeError(`invalid_${field}`);
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function copyItem(value: unknown): ContextItem {
  if (value === null || typeof value !== "object" || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid("item");
  }
  const fields = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(fields)) {
    if (!("value" in fields[key as keyof typeof fields]!)) invalid("item");
  }
  const id: unknown = fields.id?.value;
  const source: unknown = fields.source?.value;
  const content: unknown = fields.content?.value;
  const required: unknown = fields.required?.value;
  const priority: unknown = fields.priority?.value;
  const framingBytes: unknown = fields.framingBytes?.value;
  if (typeof id !== "string" || id.length === 0 || !sources.has(source) ||
      typeof content !== "string" || typeof required !== "boolean" ||
      typeof priority !== "number" || !Number.isFinite(priority)) invalid("item");
  const item: ContextItem = { id, source: source as ContextSource, content, required, priority };
  if (fields.framingBytes) {
    if (!nonnegativeInteger(framingBytes)) invalid("item");
    item.framingBytes = framingBytes;
  }
  return item;
}

/** Select final rendered payloads once. Attribute fixed per-item framing to content or framingBytes. */
export function selectDelivery(
  items: readonly ContextItem[],
  optionalBytes: number | null,
): Omit<ContextSelection, "excluded"> & { excluded: { id: string; bytes: number; reason: "budget" }[] } {
  if (optionalBytes !== null && !nonnegativeInteger(optionalBytes)) invalid("optionalBytes");
  if (types.isProxy(items) || !Array.isArray(items) || Object.getPrototypeOf(items) !== Array.prototype ||
      Reflect.ownKeys(items).length !== items.length + 1) invalid("items");

  const copied: ContextItem[] = [];
  const ids = new Set<string>();
  let requiredTotal = 0;
  let optionalTotal = 0;
  for (let index = 0; index < items.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(items, String(index));
    if (!descriptor || !("value" in descriptor)) invalid("items");
    const item = copyItem(descriptor.value);
    if (ids.has(item.id)) invalid("item");
    ids.add(item.id);
    const bytes = contextItemBytes(item);
    if (!nonnegativeInteger(bytes)) invalid("bytes");
    if (item.required) requiredTotal += bytes;
    else optionalTotal += bytes;
    if (!Number.isSafeInteger(requiredTotal) || !Number.isSafeInteger(optionalTotal) ||
        !Number.isSafeInteger(requiredTotal + optionalTotal)) invalid("bytes");
    copied.push(item);
  }

  const result = selectContext(copied, optionalBytes);
  return {
    ...result,
    excluded: result.excluded.map((item) => ({ id: item.id, bytes: contextItemBytes(item), reason: "budget" })),
  };
}
