import { createHash } from "node:crypto";
import path from "node:path";
import {
  collect,
  contextItemBytes,
  type ContextDiagnostic,
  type ContextItem,
  type ContextProvider,
  type ContextSelector,
  extractKeywords,
  MEMORY_RETRIEVAL_DEFAULTS,
  retrieveMemoryFromRoots,
  selectContext,
} from "./core.js";
import {
  authorizedOperation,
  byteLimitSchema,
  ContextInputError,
  type ContextRequest,
  type ContextSourceConfig,
  loadContextConfig,
  MAX_FILE_BYTES,
  relativeComponents,
} from "./config.js";
import { environmentFactItems } from "./core/context-resolve.js";
import { trimPartialUtf8 } from "./core/utf8.js";

export * from "./core.js";
export {
  contextConfigSchema,
  ContextInputError,
  DEFAULT_OPTIONAL_BYTES,
  type ContextConfig,
  type ContextRequest,
  type ContextScope,
  type ContextSourceConfig,
  type EffectiveContextConfig,
} from "./config.js";

type ConfigState = ReturnType<typeof loadContextConfig>;
type Source = ContextSourceConfig & { directory: string };
type SourceInfo = ReturnType<typeof sourceInfo>;

interface SearchRequest extends ContextRequest { query: string }
export type { SearchRequest };
/** The caller's statement that it already holds this file's full text. The path alone proves nothing. */
export interface LoadedRules {
  /** Rules file, absolute or relative to cwd. */
  file: string;
  /** SHA-256 (hex) of the bytes the caller actually loaded. */
  sha256: string;
}
export interface ResolveRequest extends ContextRequest {
  query?: string;
  maxBytes?: number;
  explain?: boolean;
  providers?: readonly ContextProvider[];
  selector?: ContextSelector;
  /** Omit the bodies of these rules when both the file and its current content match. */
  loaded?: readonly LoadedRules[];
}
export interface GetRequest extends ContextRequest {
  handle: string;
  maxBytes?: number;
}

function sourceInfo(source: Source) {
  return {
    id: source.id,
    root: source.root,
    kind: source.kind,
    scope: source.scope,
    priority: source.priority,
    required: source.required,
    ...(source.kind === "rules" ? { file: source.file } : {}),
  };
}

function sources(state: ConfigState): Source[] {
  return state.config.sources.map((source) => ({ ...source, directory: state.config.roots[source.root]! }));
}

function allowed(request: ContextRequest, source: Source): boolean {
  return !request.scopes || request.scopes.includes(source.scope);
}

function issue(source: Source, reason: string, error = source.required): ContextDiagnostic {
  return {
    code: reason,
    source: source.id,
    severity: error ? "error" : "warning",
    message: `${source.id}: ${reason}`,
  };
}

function bytesLimit(input: number): number {
  if (!byteLimitSchema.safeParse(input).success) throw new ContextInputError(`Byte limit must be an integer from 0 through ${MAX_FILE_BYTES}`);
  return input;
}

function readText(source: Source, components: string[], limit: number) {
  const read = authorizedOperation({ root: source.directory, kind: "read", components, limit });
  if (!read.ok) {
    return { diagnostics: [issue(source, read.reason === "identity_changed" ? "missing_or_changed" : read.reason)] };
  }
  if (read.kind !== "read") throw new Error("Unexpected file reader response");
  const buf = Buffer.from(read.base64, "base64");
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(read.truncated ? trimPartialUtf8(buf) : buf);
    return {
      content, truncated: read.truncated,
      diagnostics: read.truncated ? [issue(source, "file_truncated")] : [],
    };
  } catch {
    return { diagnostics: [issue(source, "invalid_utf8")] };
  }
}

function sourceKey(source: Source): string {
  return createHash("sha256").update(JSON.stringify([source.directory, source.scope, source.kind]))
    .digest("base64url").slice(0, 22);
}

function memoryHandle(source: Source, file: string): string {
  return `ctx1:${source.id}:${sourceKey(source)}:${Buffer.from(file).toString("base64url")}`;
}

function searchSources(selected: readonly Source[], query: string) {
  const diagnostics: ContextDiagnostic[] = [];
  const ready: Source[] = [];
  const memory = selected.filter((source) => source.kind === "memory");
  if (extractKeywords(query).length > 0) {
    for (const source of memory) {
      const check = authorizedOperation({ root: source.directory, kind: "probe" });
      if (check.ok) ready.push(source);
      else diagnostics.push(issue(source, check.reason));
    }
  }
  const result = retrieveMemoryFromRoots(ready.length ? query : "",
    ready.map((source) => ({ dir: source.directory, scope: source.scope })), MEMORY_RETRIEVAL_DEFAULTS);
  for (const [reason, count] of Object.entries(result.skips)) {
    diagnostics.push({ code: reason, severity: "warning", message: `Memory search skipped ${count} (${reason})` });
  }
  if (result.scanTruncated) diagnostics.push({ code: "scan_truncated", severity: "warning", message: "Memory scan reached its limit" });
  const matches = result.entries.flatMap((entry) => {
    const source = ready.find((source) => source.scope === entry.scope && path.join(source.directory, entry.rel) === entry.path);
    if (!source || !validMemoryFile(entry.rel)) return [];
    return [{
      source: sourceInfo(source),
      file: entry.rel,
      handle: memoryHandle(source, entry.rel),
      score: entry.score,
      reasons: entry.reasons,
      excerpt: entry.excerpt,
      excerptTruncated: entry.excerptTruncated,
      bytes: Buffer.byteLength(entry.excerpt),
      classification: "data" as const,
    }];
  });
  return { matches, diagnostics, candidates: result.candidates, durationMs: result.durationMs };
}

export function search(request: SearchRequest) {
  const start = performance.now();
  const result = searchSources(sources(loadContextConfig(request)).filter((source) => allowed(request, source)), request.query);
  return { ...result, durationMs: performance.now() - start };
}

function validMemoryFile(file: string): boolean {
  const components = relativeComponents(file);
  return !!components && components.every((part) => !part.startsWith(".")) &&
    file.endsWith(".md") && !components.includes("MEMORY.md");
}

export function get(request: GetRequest) {
  const start = performance.now();
  const state = loadContextConfig(request);
  const maxBytes = bytesLimit(request.maxBytes ?? MAX_FILE_BYTES);
  const handle = /^ctx1:([\w-]{1,64}):([\w-]{22}):([\w-]{1,5462})$/.exec(request.handle);
  const fail = (code: string) => ({
    found: false as const,
    diagnostics: [{ severity: "error" as const, code, message: `Handle unavailable (${code})` }],
    durationMs: performance.now() - start,
  });
  if (!handle) return fail("invalid_handle");
  const [, id, key, encoded] = handle;
  const source = sources(state).find((source) => source.id === id && source.kind === "memory");
  if (!source || !allowed(request, source) || sourceKey(source) !== key) return fail("unauthorized_handle");
  const file = Buffer.from(encoded!, "base64url").toString("utf8");
  if (!validMemoryFile(file) || memoryHandle(source, file) !== request.handle) return fail("invalid_handle");
  const result = readText(source, relativeComponents(file)!, maxBytes);
  if (result.content === undefined) return { found: false as const, diagnostics: result.diagnostics, durationMs: performance.now() - start };
  return {
    found: true as const,
    source: sourceInfo(source),
    handle: request.handle,
    file,
    classification: "data" as const,
    delivery: "on-demand" as const,
    content: result.content,
    bytes: Buffer.byteLength(result.content),
    truncated: result.truncated,
    diagnostics: result.diagnostics,
    durationMs: performance.now() - start,
  };
}

export function inspect(request: ContextRequest = {}) {
  const start = performance.now();
  const state = loadContextConfig(request);
  const diagnostics: ContextDiagnostic[] = [...state.discoveryDiagnostics];
  const statuses = sources(state).map((source) => {
    if (!allowed(request, source)) return { ...sourceInfo(source), status: "scope_excluded" };
    const check = authorizedOperation(source.kind === "rules"
      ? { root: source.directory, kind: "read", components: relativeComponents(source.file)!, limit: 0 }
      : { root: source.directory, kind: "probe" });
    if (!check.ok) diagnostics.push(issue(source, check.reason));
    return { ...sourceInfo(source), status: check.ok ? "available" : check.reason };
  });
  const { discoveryDiagnostics: _notes, ...rest } = state; // already merged into diagnostics
  return { ...rest, sources: statuses, diagnostics, durationMs: performance.now() - start };
}

function builtInProvider(source: Source): ContextProvider {
  return {
    id: source.id,
    collect() {
      const item = (content: string): ContextItem => ({
        id: source.id, source: "project", priority: source.priority, required: source.required, content,
      });
      if (source.kind === "rules") {
        const read = readText(source, relativeComponents(source.file)!, MAX_FILE_BYTES);
        return { items: read.content === undefined ? [] : [item(read.content)], diagnostics: read.diagnostics };
      }
      const result = authorizedOperation({ root: source.directory, kind: "environment" });
      if (!result.ok) return { items: [], diagnostics: [issue(source, result.reason)] };
      if (result.kind !== "environment") throw new Error("Unexpected environment reader response");
      const diagnostics: ContextDiagnostic[] = [];
      if (!result.value) diagnostics.push(issue(source, "environment_unavailable"));
      if (result.truncated) diagnostics.push(issue(source, "environment_truncated"));
      if (result.unsafePaths) diagnostics.push(issue(source, "unsafe_path", false));
      const [fact] = environmentFactItems([{
        provider: "verification_environment", status: "resolved", value: result.value,
        observedAt: "", scope: source.scope, source: source.id,
      }]);
      return { items: fact ? [item(fact.content)] : [], diagnostics };
    },
  };
}

function selectItems(items: readonly ContextItem[], budget: number, selector?: ContextSelector) {
  if (!selector) return selectContext(items, budget);
  // Give a custom policy a snapshot so in-place changes cannot alter required items or their cost.
  const candidates = items.map((item) => Object.freeze({ ...item }));
  const chosen = new Set(selector(Object.freeze(candidates), budget).included);
  const kept = items.filter((item, i) => item.required || chosen.has(candidates[i]!));
  const verified = selectContext(kept, null);
  if (verified.optionalBytes > budget) throw new ContextInputError("Custom selector exceeded the optional byte budget");
  const included = new Set(kept);
  return { ...verified, excluded: items.filter((item) => !included.has(item)) };
}

/**
 * Finds rules whose current content the caller has confirmed. Anything short of a match keeps the full body and warns,
 * except a source that could not be read completely: its own diagnostic already says so.
 */
function confirmedRules(request: ResolveRequest, admitted: readonly Source[], items: readonly ContextItem[],
  diagnostics: ContextDiagnostic[]): Map<string, string> {
  const claims = new Map<string, Set<string>>();
  // JavaScript callers can pass anything. A record that is not a complete claim is skipped, so it never omits a body.
  const loaded: unknown = request.loaded ?? [];
  for (const record of (Array.isArray(loaded) ? loaded : [undefined]) as (Partial<Record<keyof LoadedRules, unknown>> | null | undefined)[]) {
    const { file, sha256 } = record ?? {};
    if (typeof file !== "string" || typeof sha256 !== "string") {
      diagnostics.push({
        code: "loaded_invalid", severity: "warning", message: "A loaded record needs a file and a sha256 string; it was ignored",
      });
      continue;
    }
    const target = path.resolve(request.cwd ?? process.cwd(), file);
    claims.set(target, (claims.get(target) ?? new Set()).add(sha256.toLowerCase()));
  }
  const incomplete = new Set(diagnostics.map((diagnostic) => diagnostic.source));
  const confirmed = new Map<string, string>();
  for (const [target, hashes] of claims) {
    const matching = admitted.filter((source) => source.kind === "rules" && path.join(source.directory, source.file) === target);
    if (!matching.length) diagnostics.push({
      code: "loaded_unmatched", severity: "warning", message: "A file passed as loaded is not an admitted rules source",
    });
    for (const source of matching) {
      const item = items.find((item) => item.id === source.id);
      if (!item || incomplete.has(source.id)) continue;
      const hash = createHash("sha256").update(item.content).digest("hex");
      if (hashes.size === 1 && hashes.has(hash)) confirmed.set(source.id, hash);
      else diagnostics.push(issue(source, "loaded_mismatch", false));
    }
  }
  return confirmed;
}

export function resolve(request: ResolveRequest = {}) {
  const start = performance.now();
  const state = loadContextConfig(request);
  const budget = bytesLimit(request.maxBytes ?? state.config.budget);
  const all = sources(state);
  const admitted = all.filter((source) => allowed(request, source));
  const collected = collect([
    ...admitted.filter((source) => source.kind !== "memory").map(builtInProvider),
    ...(request.providers ?? []),
  ], request);
  const diagnostics: ContextDiagnostic[] = [...state.discoveryDiagnostics, ...collected.diagnostics];
  for (const source of all) {
    if (source.required && !allowed(request, source)) diagnostics.push(issue(source, "required_scope_excluded", false));
  }
  const sourceByItem = new Map<string, SourceInfo>(admitted.map((source) => [source.id, sourceInfo(source)]));
  const related = request.query ? searchSources(admitted, request.query) : undefined;
  const references = new Map<string, { handle: string; file: string; score: number; reasons: string[] }>();
  if (related) {
    diagnostics.push(...related.diagnostics);
    for (const [rank, match] of related.matches.entries()) {
      const { handle, file, score, reasons } = match;
      const reference = { handle, file, score, reasons };
      references.set(handle, reference);
      sourceByItem.set(handle, match.source);
      collected.items.push({
        id: handle, source: "memory", required: false, priority: match.source.priority - rank / related.matches.length,
        content: JSON.stringify({ handle, file }),
      });
    }
  }
  const seen = new Set<string>();
  for (const item of collected.items) {
    if (seen.has(item.id)) throw new ContextInputError(`Conflicting context item id: ${item.id}`);
    if (item.framingBytes !== undefined && (!Number.isSafeInteger(item.framingBytes) || item.framingBytes < 0)) {
      throw new ContextInputError(`Invalid framing byte count for ${item.id}`);
    }
    seen.add(item.id);
  }
  const confirmed = confirmedRules(request, admitted, collected.items, diagnostics);
  const selection = selectItems(collected.items.filter((item) => !confirmed.has(item.id)), budget, request.selector);
  if (selection.requiredBytes > budget) diagnostics.push({
    code: "required_over_budget", severity: "warning",
    message: `Required context uses ${selection.requiredBytes} bytes (optional budget reference: ${budget})`,
  });
  if (selection.excluded.length) diagnostics.push({
    code: "optional_excluded", severity: "warning",
    message: `${selection.excluded.length} optional items excluded by ${request.selector ? "custom selection" : "byte budget"}`,
  });
  const providerByItem = new Map(collected.providersMs.flatMap((provider) =>
    provider.items.map((id) => [id, provider.id] as const)));
  const describe = (item: ContextItem) => ({
    id: item.id, origin: sourceByItem.get(item.id), provider: providerByItem.get(item.id), bytes: contextItemBytes(item),
  });
  return {
    items: selection.included.map((item) => ({
      ...item, ...describe(item),
      classification: item.source === "memory" ? "data" as const : "context" as const,
      delivery: references.has(item.id) ? "conditional" as const : "always" as const,
      reference: references.get(item.id),
    })),
    ...(request.loaded ? {
      omitted: collected.items.filter((item) => confirmed.has(item.id)).map((item) => ({
        id: item.id, origin: sourceByItem.get(item.id), bytes: contextItemBytes(item),
        sha256: confirmed.get(item.id)!, reason: "already_loaded" as const,
      })),
    } : {}),
    budget: { optionalLimit: budget, requiredBytes: selection.requiredBytes, optionalBytes: selection.optionalBytes, totalBytes: selection.totalBytes },
    diagnostics,
    ...(request.explain ? {
      included: selection.included.map((item) => ({
        ...describe(item), reason: item.required ? "required" : references.has(item.id) ? "query_match" : "selected",
      })),
      excluded: [
        ...selection.excluded.map((item) => ({ ...describe(item), reason: request.selector ? "selector" : "budget" })),
        ...all.filter((source) => !allowed(request, source)).map((source) => ({
          id: source.id, origin: sourceInfo(source), bytes: 0, reason: "scope",
        })),
        ...admitted.filter((source) => source.kind === "memory" && !related?.matches.some((match) => match.source.id === source.id))
          .map((source) => ({ id: source.id, origin: sourceInfo(source), bytes: 0, reason: request.query ? "no_match" : "no_query" })),
        ...diagnostics.filter((d) => d.source && !seen.has(d.source) && admitted.some((source) => source.kind !== "memory" && source.id === d.source))
          .map((d) => ({ id: d.source!, origin: sourceByItem.get(d.source!), bytes: 0, reason: d.code })),
      ],
      providersMs: collected.providersMs,
      memorySearchMs: related?.durationMs,
    } : {}),
    durationMs: performance.now() - start,
  };
}
