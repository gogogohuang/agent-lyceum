import { scopeApproved } from "./intent-session.js";
import { sha256Of } from "./context-manifest.js";
import path from "node:path";
import type { IntentRoot, IntentFacts } from "./intent-contract.js";
import {
  freezeIntentExpectation,
  type IntentCandidate,
} from "./intent-expectation.js";
import {
  discoverSkills,
  resolveSkills,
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
  // Only the session can approve a host batch. Routed Team assignments,
  // unrelated phases and read-only work keep the intersection of permissions.
  const first = facts[0]?.binding;
  const sharedWrite =
    facts.length > 1 &&
    facts.every((f) => {
      const b = f.binding;
      return (
        scopeApproved(f) &&
        !f.readOnly &&
        b.fingerprint === root.fingerprint &&
        b.runId === first?.runId &&
        b.role === first.role &&
        b.instanceId === first.instanceId &&
        b.phase === first.phase &&
        b.taskId === "host-" + b.revision + "-" + b.unitId
      );
    });
  function writeAction(name: string) {
    if (name === "implementation") return "write-product";
    if (name === "regression-test") return "write-test";
  }
  const permitted = (name: string) => {
    const action = writeAction(name);
    if (sharedWrite && action)
      return (
        facts.some((f) => f.action === action) &&
        facts.every((f) => !f.deny.includes(action))
      );
    return (
      facts.length > 0 &&
      facts.every((f) => {
        if (f.scope === "pending" && !scopeApproved(f)) return false;
        if (action) return f.action === action;
        if (name === "change-review")
          return ["reviewer", "inspector"].includes(f.binding.role);
        return true;
      })
    );
  };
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
  // Freeze the local source before ranking. Reuse the resolver's boundary
  // checks, without falling through to a shadowed copy or a portable root.
  const capabilities = facts.flatMap((f) => f.capabilities);
  function localVersion(s: ResolvedSkill) {
    const source = local.find((r) => r.dir === path.dirname(s.dir));
    if (
      !source ||
      !eligible(s) ||
      !facts.length ||
      (writeAction(s.name) &&
        !facts.some((f) => f.action === writeAction(s.name))) ||
      (s.name === "change-review" &&
        !facts.every((f) =>
          ["reviewer", "inspector"].includes(f.binding.role),
        )) ||
      facts.some((f) => f.scope === "pending" && !scopeApproved(f))
    )
      return null;
    const matches = capabilities.filter((c) => describes(s, c.name));
    if (!matches.length || matches.some((c) => c.state !== "confirmed"))
      return null;
    const full = resolveSkills([s.name], [source]).found[0];
    if (
      !full ||
      full.truncated ||
      full.file !== s.file ||
      !eligible(full) ||
      full.summary !== s.summary ||
      JSON.stringify(full.keywords) !== JSON.stringify(s.keywords)
    )
      return null;
    return sha256Of(full.text.trim());
  }
  const snapshots = meta.map((s) => {
    const scope = remote(s) ? "portable" : (s.origin ?? s.scope);
    const version =
      scope === "builtin"
        ? (release.get(s.name) ?? null)
        : remote(s)
          ? null
          : localVersion(s);
    const authorized = !eligible(s)
      ? false
      : remote(s)
        ? s.portable
          ? null
          : false
        : true;
    return { s, candidate: { name: s.name, scope, version, authorized } };
  });
  const plans = facts.map((f) => {
    const { binding } = f;
    const { revision, unitId, pathIds } = binding;
    const candidates: IntentCandidate[] = [];
    for (const { s, candidate } of snapshots) {
      // Delivery is shared, but each approved action owns its own obligation.
      const action = writeAction(s.name);
      if (
        sharedWrite &&
        action &&
        action !== f.action &&
        facts.some((other) => other.action === action)
      )
        continue;
      const capability = f.capabilities.find((c) => describes(s, c.name))?.name;
      candidates.push(
        capability && candidate.scope !== "builtin"
          ? { ...candidate, capability }
          : candidate,
      );
    }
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
