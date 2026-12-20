import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { types } from "node:util";
import type { ContextItem } from "./context-select.js";
import {
  extractKeywords,
  type MemoryRetrievalSettings,
  type MemoryScope,
  type MemorySkips,
  retrieveMemoryFromRoots,
} from "./memory-retrieval.js";

export type Grant = { id: string; root: string; dir: string; scope: MemoryScope; priority?: number };
export type Authority = { sources: readonly Grant[]; scopes?: readonly MemoryScope[] };
export type RequestS0 = Authority & { query: string; settings?: MemoryRetrievalSettings; delivery: "reference" | "excerpt" };
export type Origin = Pick<Grant, "id" | "root" | "scope"> & { file: string };
export type Candidate = ContextItem & { required: false; source: "memory"; origin: Origin; score: number; reasons: string[]; excerptTruncated: boolean; bytes: number };
export type Hit = Candidate & { delivery: "excerpt" };
export type Ref = Candidate & { delivery: "reference" };
export type Lookup = { found: true; item: Hit } | { found: false; code: "invalid_reference" | "unauthorized" | "unavailable" | "no_match" };
export type Batch = {
  items: (Ref | Hit)[];
  skips: MemorySkips;
  scanTruncated: boolean;
  candidates: number;
  durationMs: number;
  excluded: { id: string; reason: "scope" | "no_query" | "not_returned" }[];
  resolveReference: (token: string, current: Authority) => Lookup;
};

const scopes: readonly MemoryScope[] = ["global", "project", "task", "shared-global", "shared-project"];
type EffectiveAuthority = { sources: Required<Grant>[]; scopes: MemoryScope[] };

function invalid(field: string): never {
  throw new TypeError(`invalid_${field}`);
}

function record(value: unknown, fields: readonly string[], field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid(field);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !fields.includes(key)) invalid(field);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) invalid(field);
    result[key] = descriptor.value;
  }
  return result;
}

function array(value: unknown, limit: number, field: string): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > limit || Reflect.ownKeys(value).length !== value.length + 1) invalid(field);
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor)) invalid(field);
    return descriptor.value;
  });
}

function integer(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) invalid(field);
  return value;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) invalid(field);
  return value;
}

function scope(value: unknown, field: string): MemoryScope {
  if (!scopes.includes(value as MemoryScope)) invalid(field);
  return value as MemoryScope;
}

function overlaps(a: string, b: string): boolean {
  const normalize = (dir: string) => process.platform === "darwin" ? dir.normalize("NFC").toLowerCase() : dir;
  const first = normalize(a);
  const second = normalize(b);
  return first === second || first.startsWith(second === "/" ? "/" : `${second}/`) || second.startsWith(first === "/" ? "/" : `${first}/`);
}

function authority(value: Record<string, unknown>): EffectiveAuthority {
  const ids = new Set<string>();
  const roots = new Set<string>();
  const sources = array(value.sources, 64, "sources").map((raw, index) => {
    const field = `sources[${index}]`;
    const grant = record(raw, ["id", "root", "dir", "scope", "priority"], field);
    const id = identifier(grant.id, field);
    const root = identifier(grant.root, field);
    const dir = grant.dir;
    if (typeof dir !== "string" || !path.isAbsolute(dir) || dir.includes("\0") || Buffer.byteLength(dir) > 4096 || path.normalize(dir) !== dir || (dir !== "/" && dir.endsWith("/"))) invalid(field);
    if (ids.has(id) || roots.has(root)) invalid(field);
    ids.add(id);
    roots.add(root);
    return { id, root, dir, scope: scope(grant.scope, field), priority: grant.priority === undefined ? 0 : integer(grant.priority, -1_000_000, 1_000_000, field) };
  });
  for (const [index, grant] of sources.entries()) {
    if (sources.slice(0, index).some((other) => overlaps(other.dir, grant.dir))) invalid(`sources[${index}]`);
  }
  const selected = value.scopes === undefined ? [...scopes] : array(value.scopes, scopes.length, "scopes").map((item) => scope(item, "scopes"));
  if (new Set(selected).size !== selected.length) invalid("scopes");
  return { sources, scopes: scopes.filter((item) => selected.includes(item)) };
}

function settings(value: unknown): MemoryRetrievalSettings {
  if (value === undefined) return { topK: 5, weights: { title: 3, tag: 3, path: 3, content: 1 } };
  const raw = record(value, ["topK", "weights"], "settings");
  const weights = record(raw.weights, ["title", "tag", "path", "content"], "settings.weights");
  const effective = { title: integer(weights.title, 0, 100, "settings.weights.title"), tag: integer(weights.tag, 0, 100, "settings.weights.tag"), path: integer(weights.path, 0, 100, "settings.weights.path"), content: integer(weights.content, 0, 100, "settings.weights.content") };
  if (!Object.values(effective).some((weight) => weight > 0)) invalid("settings.weights");
  return { topK: integer(raw.topK, 1, 50, "settings.topK"), weights: effective };
}

type PhysicalRoot = { canonical: string; identity: string; ancestors: string[] };

function physicalRoots(grants: readonly Grant[]): PhysicalRoot[] {
  const roots: PhysicalRoot[] = [];
  for (const [index, grant] of grants.entries()) {
    try {
      const ancestors: string[] = [];
      let current = path.parse(grant.dir).root;
      const identify = (dir: string) => {
        const stat = fs.lstatSync(dir, { bigint: true });
        if (!stat.isDirectory()) throw new Error();
        return `${stat.dev}:${stat.ino}`;
      };
      ancestors.push(identify(current));
      for (const component of grant.dir.slice(current.length).split("/").filter(Boolean)) {
        current = path.join(current, component);
        ancestors.push(identify(current));
      }
      const identity = ancestors[ancestors.length - 1]!;
      const canonical = fs.realpathSync.native(grant.dir);
      if (identify(canonical) !== identity || identify(grant.dir) !== identity) throw new Error();
      if (roots.some((other) => overlaps(other.canonical, canonical) || ancestors.includes(other.identity) || other.ancestors.includes(identity))) throw new Error();
      roots.push({ canonical, identity, ancestors });
    } catch {
      throw new Error(`root_unavailable[${index}]`);
    }
  }
  return roots;
}

function safeRelative(file: string): boolean {
  return file.endsWith(".md") && Buffer.byteLength(file) <= 4096 && !/[\\:]/.test(file) &&
    !Array.from(file).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    file.split("/").every((part) => part && !part.startsWith(".") && part !== "MEMORY.md");
}

export function contextCandidates(request: RequestS0): Batch {
  return collectCandidates(request).batch;
}

/** Internal host adapter. Keep path and mtime for Lyceum's manifest without exposing them in the public Batch. */
export function collectCandidates(request: RequestS0) {
  const raw = record(request, ["sources", "scopes", "query", "settings", "delivery"], "request");
  const authorized = authority(raw);
  const query = raw.query;
  const delivery = raw.delivery;
  if (typeof query !== "string") invalid("query");
  if (delivery !== "reference" && delivery !== "excerpt") invalid("delivery");
  const effectiveSettings = settings(raw.settings);
  const physical = physicalRoots(authorized.sources);
  const admitted = authorized.sources.filter((grant) => authorized.scopes.includes(grant.scope));
  const noQuery = extractKeywords(query).length === 0;
  const tokens = new Map<string, string>();
  function verifyRoots() {
    const current = physicalRoots(authorized.sources);
    for (const [index, root] of current.entries()) {
      if (JSON.stringify(root) !== JSON.stringify(physical[index])) throw new Error(`root_unavailable[${index}]`);
    }
  }
  function scan() {
    verifyRoots();
    let result: ReturnType<typeof retrieveMemoryFromRoots>;
    try {
      result = retrieveMemoryFromRoots(query as string, admitted.map(({ dir, scope }) => ({ dir, scope })), effectiveSettings);
    } catch {
      throw new Error("retrieval_unavailable");
    }
    verifyRoots();
    const entries: typeof result.entries = [];
    const items = result.entries.flatMap((entry, index): Hit[] => {
      if (!safeRelative(entry.rel)) return [];
      const matches = admitted.filter((grant) => grant.scope === entry.scope && path.join(grant.dir, entry.rel) === entry.path);
      if (matches.length !== 1) return [];
      entries.push(entry);
      const grant = matches[0]!;
      const origin = { id: grant.id, root: grant.root, scope: grant.scope, file: entry.rel };
      return [{ id: JSON.stringify([origin.id, origin.root, origin.scope, origin.file]), origin, source: "memory", required: false, priority: grant.priority - index / Math.max(1, result.entries.length), score: entry.score, reasons: [...entry.reasons], excerptTruncated: entry.excerptTruncated, delivery: "excerpt", content: entry.excerpt, bytes: Buffer.byteLength(entry.excerpt) }];
    });
    return { entries, items, skips: result.skips, candidates: result.candidates, scanTruncated: result.scanTruncated, durationMs: result.durationMs };
  }
  const { entries, ...result } = scan();
  const excluded: Batch["excluded"] = authorized.sources.flatMap((grant): Batch["excluded"] => {
    if (!authorized.scopes.includes(grant.scope)) return [{ id: grant.id, reason: "scope" }];
    if (noQuery) return [{ id: grant.id, reason: "no_query" }];
    return result.items.some((item) => item.origin.id === grant.id) ? [] : [{ id: grant.id, reason: "not_returned" }];
  });
  const items = result.items.map((item): Ref | Hit => {
    if (delivery === "excerpt") return item;
    let token = randomUUID();
    while (tokens.has(token)) token = randomUUID();
    tokens.set(token, item.id);
    return { ...item, delivery: "reference", content: token, bytes: Buffer.byteLength(token) };
  });
  function resolveReference(token: string, current: Authority): Lookup {
    const id = tokens.get(token);
    if (id === undefined) return { found: false, code: "invalid_reference" };
    try {
      if (JSON.stringify(authority(record(current, ["sources", "scopes"], "authority"))) !== JSON.stringify(authorized)) return { found: false, code: "unauthorized" };
    } catch {
      return { found: false, code: "unauthorized" };
    }
    try {
      const fresh = scan();
      if (fresh.scanTruncated || fresh.skips.unsupported || fresh.skips.io || fresh.skips.identity_changed) return { found: false, code: "unavailable" };
      const matches = fresh.items.filter((item) => item.id === id);
      return matches.length === 1 ? { found: true, item: matches[0]! } : { found: false, code: "no_match" };
    } catch {
      return { found: false, code: "unavailable" };
    }
  }
  const batch: Batch = { ...result, items, excluded, resolveReference };
  return { batch, entries };
}
