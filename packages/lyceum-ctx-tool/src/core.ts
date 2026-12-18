/// <reference types="node" preserve="true" />

export {
  type ContextItem,
  type ContextSelection,
  type ContextSource,
  contextItemBytes,
  selectContext,
  selectContext as select,
} from "./core/context-select.js";
export { selectDelivery } from "./core/context-delivery.js";
export {
  extractKeywords,
  rankMemorySnapshot,
  retrieveMemoryFromRoots,
  MEMORY_RETRIEVAL_DEFAULTS,
  type MemoryRetrievalSettings,
  type MemoryRetrievalWeights,
  type MemorySkips,
  type RetrievedMemory,
  type MemoryRoot,
  type MemoryScope,
  type MemorySnapshot,
} from "./core/memory-retrieval.js";
export {
  contextCandidates,
  type Grant,
  type Authority,
  type RequestS0,
  type Origin,
  type Candidate,
  type Hit,
  type Ref,
  type Lookup,
  type Batch,
} from "./core/context-candidates.js";

import type { ContextItem, ContextSelection } from "./core/context-select.js";

export interface ContextDiagnostic {
  code: string;
  message: string;
  source?: string;
  severity: "warning" | "error";
}

export interface ProviderContext {
  query?: string;
  scopes?: readonly string[];
}

export interface ContextProvider {
  id: string;
  collect(context: ProviderContext): {
    items: readonly ContextItem[];
    diagnostics?: readonly ContextDiagnostic[];
  };
}

export type ContextSelector = (items: readonly ContextItem[], optionalBytes: number) => ContextSelection;

export type ContextResolver<Request, Result> = (request: Request) => Result;

export function collect(providers: readonly ContextProvider[], context: ProviderContext = {}) {
  const started = performance.now();
  const items: ContextItem[] = [];
  const diagnostics: ContextDiagnostic[] = [];
  const providersMs = providers.map((provider) => {
    const start = performance.now();
    const result = provider.collect(context);
    items.push(...result.items);
    diagnostics.push(...(result.diagnostics ?? []));
    return { id: provider.id, items: result.items.map((item) => item.id), durationMs: performance.now() - start };
  });
  return { items, diagnostics, providersMs, durationMs: performance.now() - started };
}
