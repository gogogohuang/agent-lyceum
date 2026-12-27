import { pathToFileURL } from "node:url";
import { join } from "node:path";
import type { IntentFacts } from "./intent-contract.js";
import { packageRootFrom } from "./package-layout.js";

type Rule = IntentFacts["paths"][number];
type ScopeModule = {
  canonical(value: unknown): string | null;
  scopeMatcher(paths: readonly Rule[], excludes: readonly Rule[]): ((value: string) => boolean) | null;
  safePath(root: string, value: string, kind?: Rule["kind"]): boolean;
  committedChanges(cwd: string, base: string, head: string): { paths: string[]; unsafe: Set<string> };
};

const modulePath = join(packageRootFrom(import.meta.url), "skills/lyceum/scripts/intent-scope.mjs");
const rules: ScopeModule = await import(pathToFileURL(modulePath).href);

// Accept only facts from resolveIntentFacts. This checks pending constraints,
// never grants capabilities or replaces a check of the actual paths.
export function validateIntentScope(cwd: string, facts: IntentFacts): boolean {
  if (
    facts?.kind !== "facts" ||
    facts.scope !== "pending" ||
    facts.readOnly !== false ||
    facts.binding?.readOnly !== false ||
    !["write-product", "write-test"].includes(facts.action) ||
    !Array.isArray(facts.deny) ||
    facts.deny.includes(facts.action)
  )
    return false;
  const { paths, excludes, binding } = facts;
  const matches = rules.scopeMatcher(paths, excludes);
  if (
    !matches ||
    !Array.isArray(binding.pathIds) ||
    binding.pathIds.length !== paths.length ||
    new Set([...paths, ...excludes].map((p) => p.id)).size !== paths.length + excludes.length
  )
    return false;
  return paths.every((p) => binding.pathIds.includes(p.id) && rules.safePath(cwd, p.value, p.kind));
}

export function checkIntentChanges(cwd: string, facts: IntentFacts, changed: readonly string[]): boolean {
  if (!validateIntentScope(cwd, facts) || !Array.isArray(changed)) return false;
  const matches = rules.scopeMatcher(facts.paths, facts.excludes);
  return !!matches && Array.from(changed).every((path) => matches(path) && rules.safePath(cwd, path));
}

export function checkIntentDiff(cwd: string, facts: IntentFacts, base: string, head: string): boolean {
  try {
    const { paths, unsafe } = rules.committedChanges(cwd, base, head);
    return !unsafe.size && checkIntentChanges(cwd, facts, paths);
  } catch {
    return false;
  }
}
