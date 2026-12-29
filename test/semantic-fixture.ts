import fs from "node:fs";
import path from "node:path";
import type { IntentBinding } from "../src/intent-contract.js";

import { beforeEach } from "vitest";
import type { SemanticInvoker, SemanticRequest } from "../src/semantic-contract.js";

// Scripted transport only. Existing workflow fixtures choose their own labels;
// neither production selector nor assessment is mocked.
export const requests: SemanticRequest[] = [];
export const script = { method: "implementation", fault: "" };
beforeEach(() => {
  requests.length = 0;
  Object.assign(script, { method: "implementation", fault: "" });
});
let serial = 0;
export function createSemanticInvoker({ runtime }: { runtime: string }): SemanticInvoker {
  return async (r: SemanticRequest) => {
    requests.push(r);
    if (script.fault === "selection failure" && r.purpose === "select") throw Error("private");
    const common = { basis: "fixture", cites: ["s0"] };
    const candidates = r.candidates;
    const local = candidates.find((c) => ["trace guide", "build guide"].includes(c.description));
    const guides = candidates.filter((c) => c.description === "build tools");
    const method =
      script.method === "mixed"
        ? r.sources.some((s) => s.kind === "dispatch" && s.text === "寫 test/a.test.ts")
          ? "regression-test"
          : "implementation"
        : script.method;
    const target =
      r.phase === "review"
        ? "Review code"
        : ["verify", "check"].includes(r.phase)
          ? ""
          : method === "regression-test"
            ? "Write regression"
            : "Implement features";
    const main = local ?? candidates.find((c) => target && c.description.startsWith(target));
    const defer = r.phase === "evidence" || script.fault === "unconfirmed";
    const needed = guides.length ? guides.map((c) => c.id) : main && !defer ? [main.id] : [];
    const groups = candidates
      .filter((c) => !needed.includes(c.id))
      .map((c) => ({
        ...common,
        need: null, requirement: null,
        ids: [c.id],
        mode:
          c.description === "diagnostics" || (c === main && defer)
            ? "deferred"
            : script.fault === "unknown"
              ? "unknown"
              : script.method === "mixed"
                ? script.fault === "unrelated" ? "unrelated" : "optional"
                : "forbidden",
      }));
    const required = needed.length ? [{
      ...common, ids: needed, mode: "required",
      need: { kind: "change", source: "s0", quote: r.sources[0]!.text.slice(0,512) },
      requirement: r.purpose === "evaluate" && r.history?.length
        ? { id:"r1", relation:"continue", prior:"r1" } : { id:"r1", relation:"new", prior:null },
    }] : [];
    let selected = needed.slice(script.fault === "alternative" ? 1 : 0).slice(0, 1);
    if (script.fault === "early") selected.push(candidates.find((c) => c.description === "diagnostics")!.id);
    if (script.fault === "omit") selected = [];
    if (script.fault === "swap")
      selected = candidates.filter((c) => c.description.startsWith("Write regression")).map((c) => c.id);
    if (script.fault === "unknown") selected = [];
    if (script.fault === "unversioned") {
      required.length = 0;
      groups.splice(0, groups.length, ...candidates.map((c) => ({ ...common, need: null, requirement:null, mode: "unknown", ids: [c.id] })));
    }

    const classified = !(r.phase === "review" && !main) && [...groups,...required].some((g) => g.mode !== "unknown");
    const answer =
      r.purpose === "evaluate"
        ? {
            ...common,
            purpose: r.purpose,
            outcome: classified
              ? "classified"
              : candidates.length || r.phase === "review"
                ? "unknown"
                : "no_match",
            groups: classified ? [...groups,...required] : [],
          }
        : {
            ...common,
            purpose: r.purpose,
            selected,
            deferred: groups
              .filter((g) => g.mode === "deferred")
              .flatMap((g) => g.ids)
              .filter((id) => !selected.includes(id)),
            outcome: !candidates.length
              ? script.fault === "insufficient" ? "insufficient" : "no_match"
              : selected.length
                ? "selected"
                : defer
                  ? "deferred"
                  : "no_match",
          };
    if (script.fault === "product-blocked" && method === "implementation" && r.purpose === "select")
      Object.assign(answer, { outcome: "insufficient", selected: [], deferred: [], basis: "PRIVATE" });
    return {
      callId: "fixture-" + ++serial,
      model: runtime === "codex" ? "gpt-6.3-astra" : "claude-opus-5-6",
      usage: { inputTokens: 3 },
      answer,
    };
  };
}

// Authority stays on the dispatcher side. Check the scheduler's actual claims
// separately from the semantic plan rather than sending path IDs to a model.
export function claimFor(dir: string, taskId: string | undefined): IntentBinding {
  const bindings: IntentBinding[] = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith("intent-claim-"))
    .flatMap((name) => JSON.parse(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).payload));
  const found = bindings.find((b) => b.taskId === taskId);
  if (!found) throw Error("missing claim");
  return found;
}
