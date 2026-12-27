import { parseIntentContract, resolveIntentFacts } from "./intent-contract.js";
import type { IntentSession } from "./intent-session.js";
import type { StructuredWake } from "./intent-runtime.js";

// The independent review is its own assignment, not a dispatch of an author
// unit. Its sole source is the verified Host snapshot and the exact review
// target. Never inherit a capability, path grant or persona from the author.
export function reviewWake(
  session: IntentSession,
  runId: string,
  instanceId: string,
  taskId: string,
  digest: string,
  head: string,
): StructuredWake {
  session.assertCurrent();
  const parent = session.root;
  if (parent.intent.contract.deny.includes("read"))
    throw Error("Intent prohibits review reads");
  const source = {
    id: "intent-" + parent.intent.contract.revision,
    version: parent.fingerprint,
  };
  const request = JSON.stringify([source.version, digest, head]);
  const limits = {
    revision: 1,
    readOnly: true,
    deny: ["write-product", "write-test", "verify"] as const,
  };
  const role = "reviewer",
    phase = "review";
  const ref = { revision: 1, unitId: "review", pathIds: [] };
  const at = Date.now();
  const root = parseIntentContract(
    {
      request,
      clarifications: [],
      assumptions: [],
      sources: [source.id],
      allow: [],
      exclude: [],
      criteria: [
        {
          id: "review",
          expected: "Review the pinned requirements and change read-only",
        },
      ],
      contract: {
        version: 1,
        ...limits,
        sources: [{ ...source, quote: request }],
        paths: [],
        units: [
          {
            id: ref.unitId,
            sourceId: source.id,
            role,
            phase,
            action: "read",
            pathIds: [],
            capabilities: [],
          },
        ],
      },
    },
    { ...limits, at, sources: [{ ...source, text: request }] },
  );
  if (root.kind !== "root" || at < parent.at)
    throw Error("Invalid review intent");
  const facts = resolveIntentFacts(root, ref, {
    ...ref,
    at,
    role,
    phase,
    instanceId,
    taskId,
    runId,
    readOnly: true,
    fingerprint: root.fingerprint,
  });
  if (facts.kind !== "facts") throw Error("Invalid review assignment");
  return { root, facts: [facts] };
}
