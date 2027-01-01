import { decideSemantics, selectionOutcome, SELECTION_RULES, type SemanticResult, type SemanticSnapshot, type SemanticInvoker } from "./semantic-contract.js";
import { sha256Of } from "./context-manifest.js";
import { scopeApproved } from "./intent-session.js";
import fs from "node:fs";
import path from "node:path";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import type { IntentRoot, IntentFacts } from "./intent-contract.js";
import {
  semanticExpectation,
  freezeIntentExpectation,
  localSourceIdentity,
  type IntentCandidate,
} from "./intent-expectation.js";
import {
  discoverSkills,
  gateSkills,
  resolveSkills,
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

/** The contract action a bundled method performs. */
export function writeAction(name: string) {
  if (name === "implementation") return "write-product";
  if (name === "regression-test") return "write-test";
}

/** Solo recovery state for one selection. key pins the judged inputs. deliveryKey also pins the files
 * of the named Skills, whose repair is new evidence. It opens them, so call it only after a load
 * failure. It is undefined when a later wake could not verify it. loaded lists the Skills already
 * in the prompt and injected their texts. directives maps each directive Skill that some inventory offers to its origin.
 * deny holds the contract's prohibited actions. reconciled lists the Skills that the model left out although the
 * task or its own evaluation requires them. They go through the same loader as a chosen Skill. */
export interface SelectionRetry {
  deny?: readonly string[];
  reconciled?: Set<string>;
  previous?: string;
  model?: string;
  budget: number;
  loaded?: ReadonlySet<string>;
  injected?: readonly string[];
  key?: string;
  deliveryKey?: (names: ReadonlySet<string>) => string | undefined;
  directives?: Map<string, string | undefined>;
}

// Keep this the same as bodyOf in runtime-skills.ts, which decides whether a text is already in the prompt.
const bodyOf = (text: string) => text.trim().replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").trim();

// Everything about one chosen Skill that semanticRuntimeSkills reads to load or refuse it. Undefined
// when it cannot be compared in full. Pin what its resolver returns instead of repeating its rules:
// the folder is rendered into the prompt and counts toward the budget, and the header that was
// judged must still equal the file. unavailable says that the loader just refused it as such. This
// is a second read, so if it shows no cause for that, the cause has passed and nothing may be pinned.
function repairEvidence(header: ResolvedSkill, root: SkillRoot, injected: readonly string[], unavailable: boolean) {
  // Resolve without the lists that would repeat the loader's warnings.
  const skill = resolveSkills([header.name], [{ ...root, warnings: undefined, denied: undefined }]).found[0];
  const judged = (s: ResolvedSkill) => JSON.stringify([s.summary, s.portable, s.keywords]);
  if (unavailable && skill && !skill.truncated && judged(skill) === judged(header)) return;
  const body = bodyOf(skill?.text ?? "");
  const files: unknown[] = [];
  // Only a portable Skill is refused for its dependencies.
  const pending = root.portableNames ? [header.dir] : [];
  try {
    for (let dir = pending.pop(); dir; dir = pending.pop()) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const file = path.join(dir, entry.name);
        if (file === header.file) continue;
        if (files.length === 128) return; // Bounded, like links and large files below.
        let state: string | null = null;
        if (entry.isDirectory()) pending.push(file);
        else if (!entry.isFile()) return;
        else {
          const content = readRegularFileCappedNoFollow(file, 1024 * 1024);
          if (!content.ok || content.truncated) return;
          state = sha256Of(content.buf.toString("latin1"));
        }
        files.push([path.relative(header.dir, file), state]);
      }
    }
  } catch { return; }
  return [header, skill ?? null, release.get(header.name) ?? null, !!body && injected.some((text) => bodyOf(text) === body), files];
}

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
  // Session resolution selects the active stage or the unscheduled Solo
  // edit/test writers. Never reconstruct a batch from task names or phases.
  const sharedWrite =
    facts.length > 1 && facts.every((f) => scopeApproved(f, wake));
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
  const snapshots = meta.map((s) => {
    const scope = remote(s) ? "portable" : (s.origin ?? s.scope);
    const version = scope === "builtin" ? (release.get(s.name) ?? null) : null;
    // Discovery has already resolved shadowing. Only identify a local
    // source from its trusted header, never from the body or selection.
    const sourceIdentity =
      s.metadataOnly && local.some((r) => r.dir === path.dirname(s.dir))
        ? localSourceIdentity(runtime, scope, s.name)
        : undefined;
    const authorized = !eligible(s)
      ? false
      : remote(s)
        ? s.portable
          ? null
          : false
        : true;
    return {
      s,
      candidate: {
        name: s.name,
        scope,
        version,
        authorized,
        ...(sourceIdentity ? { sourceIdentity } : {}),
      },
    };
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

type Unit = Omit<SemanticSnapshot, "candidates">;
type Stage = "local" | "portable" | "builtin";

/** A wake shares trusted headers, never a unit's decisions. Later inventories
 * include earlier candidates so a multi-method choice can still cite them. */
export async function prepareSemanticMethods(
  units: readonly Unit[],
  invoke: SemanticInvoker,
  discover: (stage: Stage) => SkillRoot[],
  explicit: string[],
  gate: SkillGate,
  notes: string[],
  prior: readonly ReturnType<typeof semanticExpectation>[],
  retry?: SelectionRetry,
) {
  const results: SemanticResult[] = [];
  const plans: ReturnType<typeof semanticExpectation>[] = [];
  const stages: { stage: Stage; at: number }[] = [];
  const roots: SkillRoot[] = [];
  const chosen = new Map<string, { header: ResolvedSkill; version: string | null }>();
  const inventories = new Map<Stage, ResolvedSkill[]>();
  let prefix: ResolvedSkill[] = [];
  function inventory(stage: Stage) {
    const cached = inventories.get(stage);
    if (cached) return cached;
    const batch = discover(stage);
    roots.push(...batch);
    // Resolve across all prior roots so even denied copies shadow aliases.
    // Only append new sources. Earlier descriptions stay fixed across awaits.
    const headers = discoverSkills([...roots], explicit).filter(
      s => batch.some(r => r.dir === path.dirname(s.dir)) && !prefix.some(h => h.name === s.name),
    );
    const { loaded, excluded } = gateSkills(headers, explicit, gate);
    for (const { skill } of excluded) notes.push("gate denied: " + skill.name);
    const allowed = loaded.filter((s) => {
      const root = roots.find((r) => r.dir === path.dirname(s.dir));
      if (!root) return false;
      if (root.portableNames && !s.portable) {
        notes.push("not portable: " + s.name);
        return false;
      }
      if (!s.summary.trim()) {
        notes.push("missing description: " + s.name);
        return false;
      }
      return true;
    });
    prefix = [...prefix, ...allowed];
    inventories.set(stage, prefix);
    return prefix;
  }
  // Recheck only inventories reached before the pause. Insufficient always
  // exhausts them, while an unknown decision can stop at an earlier stage.
  const order = ["local", "portable", "builtin"] as const;
  const fingerprint = (...repair: unknown[]) => inventories.size + ":" + sha256Of(JSON.stringify([
    SELECTION_RULES, retry?.model, units.map(({ cutoff: _time, sources, ...u }) => [u, sources.map(({at: _at, ...source}) => source)]),
    [...inventories].map(([stage, headers]) => [stage, headers.map(h => [h.name, h.summary, h.origin, h.scope])]),
    [...new Set([...explicit, ...prefix.map(h => h.name)])].filter(name => retry?.loaded?.has(name)).sort(),
    ...repair,
  ]));
  // A resume does not know which Skills failed, so the key carries their positions. After the stage
  // count come 16 digits for the inputs, 32 for the positions and 16 for the files. The inputs also
  // pin the order of the candidates. Until they match, the positions mean nothing and no file is opened.
  const inputs = () => fingerprint(retry?.budget, explicit).slice(0, 18);
  let loading = Infinity;
  // The loader runs right after this function returns. A file changed since then may not be the one it read.
  const settled = (header: ResolvedSkill) => {
    try { return [header.dir, header.file].every((p) => fs.lstatSync(p).ctimeMs < loading); } catch { return false; }
  };
  const deliveryKey = (names: ReadonlySet<string>) => {
    let positions = 0n;
    const files: unknown[] = [];
    for (const [i, header] of prefix.entries()) {
      if (!names.has(header.name)) continue;
      const root = roots.find((r) => r.dir === path.dirname(header.dir));
      const evidence = i < 128 && root && settled(header) && repairEvidence(header, root, retry?.injected ?? [], notes.includes("unavailable: " + header.name));
      if (!evidence) return;
      positions |= 1n << BigInt(i);
      files.push([header.name, evidence]);
    }
    return files.length ? inputs() + positions.toString(16).padStart(32, "0") + sha256Of(JSON.stringify(files)).slice(0, 16) : undefined;
  };
  const unrepaired = (previous: string) => {
    if (!previous.startsWith(inputs())) return false;
    const positions = BigInt("0x" + previous.slice(18, 50));
    return previous === deliveryKey(new Set(prefix.filter((_, i) => positions >> BigInt(i) & 1n).map((h) => h.name)));
  };
  if (retry?.previous) {
    for (const stage of order.slice(0, Number(retry.previous.split(":")[0]))) inventory(stage);
    if (retry.previous === fingerprint() || unrepaired(retry.previous)) {
      retry.key = retry.previous;
      return { results, plans, stages, roots, chosen };
    }
  }
  // Only a bundled method is what the contract action describes, not any Skill of that name.
  const denied = (h: ResolvedSkill) => {
    const action = writeAction(h.name);
    return !!action && h.origin === "builtin" && !!retry?.deny?.includes(action);
  };
  const reconcile = (header: ResolvedSkill, note: string) => {
    notes.push(note + header.name);
    retry?.reconciled?.add(header.name);
    chosen.set(header.name, { header, version: header.origin === "builtin" ? (release.get(header.name) ?? null) : null });
  };
  const last: SemanticResult[] = [];
  const omitted: { header: ResolvedSkill; ids: string[]; usable: number; note: string }[] = [];
  for (const unit of units) {
    const history = [...prior];
    let previousSize = -1;
    let final: { result: SemanticResult; headers: ResolvedSkill[]; stage: Stage } | undefined;
    let picks: [string, { header: ResolvedSkill; version: string | null }][] = [];
    for (const stage of order) {
      const headers = inventory(stage);
      // Skip repeated judgments when expansion adds no candidates.
      if (previousSize === headers.length) {
        notes.push([unit.unitId, stage, "no additional candidates"].join(" / "));
        continue;
      }
      previousSize = headers.length;
      const candidates = headers.map((s): SemanticSnapshot["candidates"][number] => {
        const root = roots.find((r) => r.dir === path.dirname(s.dir))!;
        const scope = root.portableNames ? "portable" : (s.origin ?? s.scope);
        return {
          name: s.name,
          scope,
          source: sha256Of(JSON.stringify([unit.runtime, scope, s.name])),
          version: scope === "builtin" ? (release.get(s.name) ?? null) : null,
          authorized: true,
          description: s.summary,
          at: unit.cutoff,
        };
      });
      stages.push({ stage, at: Date.now() });
      const result = await decideSemantics({ ...unit, candidates }, invoke, history);
      const plan = semanticExpectation(result);
      history.push(plan);
      plans.push(plan);
      results.push(result);
      final = { result, headers, stage };
      const choice = result.selection;
      const outcome = selectionOutcome(result, !!retry);
      notes.push([unit.unitId, stage, outcome ?? result.gap].join(" / "));
      // No match applies only to this inventory. A partial match also needs
      // another stage, but deferral and uncertainty must not widen discovery.
      // Work the agent covers itself still deserves a look at every method.
      picks = outcome === "insufficient" ? [] : (choice?.selected ?? []).map((id) => {
        const index = Number(id.slice(1));
        const header = headers[index]!;
        return [header.name, { header, version: candidates[index]!.version }];
      });
      // For Solo, a success must not hide a directive Skill that a later inventory may offer.
      const unseen = !!retry && outcome === "selected" && explicit.some((name) => !headers.some((h) => h.name === name));
      if (outcome !== "no_match" && outcome !== "insufficient" && choice?.outcome !== "insufficient" && !unseen) break;
    }
    for (const [name, pick] of picks) chosen.set(name, pick);
    if (!retry || !final) continue;
    const { result, headers, stage } = final;
    last.push(result);
    const outcome = selectionOutcome(result, true);
    if (result.gap || outcome === "insufficient" || outcome === "unknown") continue;
    // The evaluation may require a method that the selection leaves out. The check after the call
    // rejects that delivery, so settle it before the work starts.
    for (const [i, group] of (result.evaluation?.groups ?? []).entries()) {
      if (group.mode !== "required") continue;
      const offered = group.ids.flatMap((id) => headers[Number(id.slice(1))] ?? []);
      const header = offered.find((h) => !denied(h));
      if (header) omitted.push({ header, ids: offered.map((h) => h.name), usable: offered.filter((h) => !denied(h)).length,
        note: [unit.unitId, stage, "required by " + (result.needs?.[i]?.ref ?? "unknown") + " but not selected, loading: "].join(" / ") });
    }
  }
  // An absent directive Skill may be installed at any stage, so bind them all.
  if (retry && explicit.some((name) => !chosen.has(name))) order.forEach(inventory);
  const present = (name: string) => chosen.has(name) || !!retry?.loaded?.has(name);
  if (retry) {
    // The task named it, so the model's choice does not decide. A method that every unit prohibits stays out.
    const prohibited = (name: string) => last.length > 0 && last.every((r) => r.evaluation?.groups.some((g) =>
      (g.mode === "prohibited" || g.mode === "forbidden") && g.ids.some((id) => r.binding?.candidates[Number(id.slice(1))]?.name === name)));
    for (const header of prefix.filter((h) => explicit.includes(h.name)))
      if (!present(header.name) && !denied(header) && !prohibited(header.name)) reconcile(header, "directive Skill not selected, loading: ");
    // Any unit's choice may already cover the group, so compare after all of them. A group without
    // an alternative goes first. Its method may settle a wider group and save the budget.
    for (const { header, ids, note } of omitted.sort((a, b) => a.usable - b.usable)) if (!ids.some(present)) reconcile(header, note);
  }
  if (retry && inventories.size) {
    retry.key = fingerprint();
    retry.deliveryKey = deliveryKey;
    retry.directives = new Map(prefix.filter((h) => explicit.includes(h.name)).map((h) => [h.name, h.origin]));
    loading = Date.now();
  }
  return { results, plans, stages, roots, chosen };
}
