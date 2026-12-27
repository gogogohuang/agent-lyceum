import { scopeApproved } from "./intent-session.js";
import path from "node:path";
import type { IntentRoot, IntentFacts } from "./intent-contract.js";
import {
  freezeIntentExpectation,
  type IntentCandidate,
} from "./intent-expectation.js";
import {
  discoverSkills,
  gateSkills,
  type SkillGate,
  type SkillRoot,
  type ResolvedSkill,
} from "./skills.js";

export interface StructuredWake {
  root: IntentRoot;
  facts: readonly IntentFacts[];
}

// Release metadata for bundled methods only. Do not open a body for Eval.
// A selected revision that differs from this digest is not evidence of delivery.
const release = new Map([
  [
    "implementation",
    "b73fd06898442f4874c3c313018e70410dbb98109a14ddb7baebe94fd9764f38",
  ],
  [
    "regression-test",
    "a3d4c22283d0bcc564df9d6b21a032b9075b9c6b83c37ff98df002cf93c64e3f",
  ],
  [
    "change-review",
    "71a923409a3c8e9c09e5cad50391c368c6cbb41b7ac2655ff8e54eac735797aa",
  ],
]);

export function prepareMethods(
  wake: StructuredWake,
  runtime: string,
  local: SkillRoot[],
  portable: () => SkillRoot[],
  builtin: SkillRoot[],
  explicit: string[],
  gate: SkillGate,
  preloaded: readonly string[],
) {
  const { root, facts } = wake;
  const confirmed = new Set(
    facts.flatMap((f) =>
      f.capabilities.filter((c) => c.state === "confirmed").map((c) => c.name),
    ),
  );
  const eligible = (s: ResolvedSkill) =>
    gateSkills([s], explicit, gate).loaded.length > 0;
  const describes = (s: ResolvedSkill, key: string) =>
    s.name === key || s.keywords.includes(key);
  const permitted = (name: string) =>
    facts.length > 0 &&
    facts.every((f) => {
      if (f.scope === "pending" && !scopeApproved(f)) return false;
      if (name === "implementation") return f.action === "write-product";
      if (name === "regression-test") return f.action === "write-test";
      if (name === "change-review")
        return ["reviewer", "inspector"].includes(f.binding.role);
      return true;
    });
  const own = discoverSkills(local, explicit);
  const foreign = [...confirmed, ...explicit].some(
    (k) =>
      permitted(k) &&
      !release.has(k) &&
      !own.some((s) => eligible(s) && describes(s, k)),
  )
    ? portable()
    : [];
  const roots = [...local, ...foreign, ...builtin];
  const meta = discoverSkills(roots, explicit);
  const remote = (s: ResolvedSkill) =>
    foreign.some((r) => r.dir === path.dirname(s.dir));
  const candidates = meta.map((s): IntentCandidate => {
    const scope = remote(s) ? "portable" : (s.origin ?? s.scope);
    const capability = facts
      .flatMap((f) => f.capabilities)
      .find((c) => describes(s, c.name))?.name;
    return {
      name: s.name,
      scope,
      version: scope === "builtin" ? (release.get(s.name) ?? null) : null,
      authorized: !eligible(s)
        ? false
        : remote(s)
          ? s.portable
            ? null
            : false
          : true,
      ...(capability && scope !== "builtin" ? { capability } : {}),
    };
  });
  const plans = facts.map((f) => {
    const { binding } = f;
    const { revision, unitId, pathIds } = binding;
    return freezeIntentExpectation({
      root,
      binding,
      reference: { revision, unitId, pathIds },
      runtime,
      candidates,
      scope: scopeApproved(f) ? "approved" : undefined,
    });
  });
  // The selector consumes dispatch facts and headers, never the expected groups.
  const names = new Set<string>();
  for (const s of meta) {
    if (!eligible(s) || !permitted(s.name) || (remote(s) && !s.portable))
      continue;
    const requested = explicit.includes(s.name) || preloaded.includes(s.name);
    if (
      !release.has(s.name) &&
      !requested &&
      ![...confirmed].some((k) => describes(s, k))
    )
      continue;
    if (
      facts.some((f) =>
        f.capabilities.some(
          (c) => c.state === "unconfirmed" && describes(s, c.name),
        ),
      )
    )
      continue;
    names.add(s.name);
  }
  return { plans, names, roots, meta };
}
