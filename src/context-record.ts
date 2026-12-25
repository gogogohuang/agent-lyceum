import {assessSkills} from "./skill-assessment.js";
import type { Invoker } from "./adapters/types.js";
import { appendContextCall, contextCall, type CallSource, type ContextCall } from "./context-calls.js";
import { type Classifier, lookupObserver } from "./context-lookups.js";

export interface CallRecording {
  /** The folder whose `context-calls.jsonl` gets the record. */
  dir: string;
  /** Names one process start; asked once per start, so retries inside one attempt stay apart. */
  call: () => string;
  onRequest?:(call:string,system:string)=>void;
  meta: Pick<ContextCall, "purpose" | "round" | "attempt" | "agent" | "runtime" | "model" | "phase">;
  expected?:ContextCall["skill_expectation"];
  sources: readonly CallSource[];
  /** Why `sources` may lack some. */
  gaps: readonly string[];
  /** Built only when the agent looked something up. */
  classifier: () => Classifier;
  log: (event: string, data: Record<string, unknown>) => void;
}

/** Writes one record per process start. Goes innermost, where the prompt is the one the adapter really builds. A record that fails is logged, never thrown. */
export function recordCalls(invoke: Invoker, r: CallRecording): Invoker {
  return async (input) => {
    const call = r.call();
    const { agent } = r.meta;
    let request: { system: string; user: string } | undefined;
    let ran = false;
    let classify: Classifier | undefined;
    const lookups = lookupObserver((file) => {
      classify ??= r.classifier();
      return classify(file);
    });
    try {
      const result = await invoke({
        ...input,
        observePrompt: (system, user) => {
          request = { system, user };
          input.observePrompt?.(system, user);
        },
        observeLookup: lookups.observe,
      });
      ran = result.exitCode !== null || result.timedOut || result.cancelled === true;
      return result;
    } finally {
      try {
        if(request) r.onRequest?.(call,request.system);
        const row = contextCall({ ...r.meta, call, sources: r.sources, request, started: ran, lookups: lookups.result(), ...(r.gaps.length ? { incomplete: r.gaps.join("; ") } : {}) });
        const lost = row.failed.filter((f) => f.stage !== "lookup");
        const ungranted = row.failed.filter((f) => f.stage === "lookup").map((f) => f.id);
        if (lost.length) r.log("context-required-lost", { agent, call, failed: lost });
        if (ungranted.length) r.log("context-unauthorized-lookup", { agent, call, sources: ungranted });
        if (r.expected) {
          row.skill_expectation=r.expected;
          row.skill_assessment=assessSkills(row,r.expected);
        }
        appendContextCall(r.dir, row);
      } catch (e) {
        r.log("context-call-unrecorded", { agent, call, error: (e as Error).message.split("\n")[0] });
      }
    }
  };
}
