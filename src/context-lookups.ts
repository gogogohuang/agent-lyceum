/**
 * What an agent reads by itself during a call (#290 P1), as far as the runtime reports it. Only Codex does: its event stream has each
 * command with its output. A command counts as understood only when it is a plain `cat` of absolute paths; any other one could have read
 * anything, so it is counted as unresolved and never taken as "nothing was looked up".
 */
import path from "node:path";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import type { Lookups } from "./context-calls.js";
import { sha256Of } from "./context-manifest.js";
import { readFileCapped } from "./fs-util.js";
import { memoryRetrievalRoots, type MemoryRoot } from "./memory-retrieval.js";
import { canonicalPath, homePaths, isInside } from "./paths.js";
import { commonFile } from "./policy.js";
import { discoverSkills, type SkillRoot } from "./skills.js";

/** An adapter's report. `ready`: this runtime does report its tool calls. */
export type LookupEvent =
  | { type: "ready" }
  | { type: "started"; id?: string }
  | { type: "completed"; id?: string; command?: string; output?: string; exit?: number | null };

type LookupSource = Lookups["sources"][number];
type Classified = Omit<LookupSource, "version" | "delivery">;
/** The source a file is, `null` when it is no context source, `undefined` when that cannot be told. */
type Classifier = (file: string) => Classified | null | undefined;

export function lookupClassifier(i: {
  project: ResolvedProject;
  agent: ResolvedAgent;
  /** Memory granted for this wake only: the chosen persona's. */
  extra: readonly MemoryRoot[];
  skillRoots: SkillRoot[];
  /** Set when the agent is a reviewer: it only gets what is shared with that role. */
  reviewer?: string;
  /** The ids this wake already uses, by file. */
  ids?: ReadonlyMap<string, string>;
}): Classifier {
  const home = canonicalPath(i.project.home);
  // The deepest folder decides, should one grant lie inside another.
  const memory = memoryRetrievalRoots(i.agent, i.extra).map((r) => ({ ...r, real: canonicalPath(r.dir) })).sort((a, b) => b.real.length - a.real.length);
  const skills = discoverSkills(i.skillRoots).map((s) => ({ name: s.name, scope: s.scope, real: canonicalPath(s.dir) }));
  // Without a warning, a skill that is not listed is one this project or role may not use.
  const allListed = i.skillRoots.length > 0 && !i.skillRoots.some((r) => r.unsafe || r.warnings?.length);
  const folders = [
    { scope: "project", dir: canonicalPath(i.project.paths.skillsDir) },
    { scope: "global", dir: canonicalPath(homePaths(i.project.home).globalSkillsDir) },
  ];
  const ids = new Map([...(i.ids ?? [])].map(([file, id]) => [canonicalPath(file), id]));
  const common = canonicalPath(commonFile(i.project));
  const domains = path.join(home, "domains");
  const taskMemory = canonicalPath(i.project.paths.taskMemory);
  const runMemory = i.agent.memory.task ? path.dirname(canonicalPath(i.agent.memory.task)) : undefined;
  const ownProject = canonicalPath(i.project.paths.root);

  const skillOf = (file: string): Classified | undefined => {
    const known = skills.find((s) => isInside(s.real, file));
    const id = (name: string, rel: string) => `skill:${name}${rel === "SKILL.md" ? "" : `:${rel}`}`;
    if (known) return { id: id(known.name, path.relative(known.real, file)), kind: "skill", scope: known.scope, authorized: true };
    const folder = folders.find((f) => isInside(f.dir, file));
    if (!folder || !allListed) return undefined;
    const [name = "", ...rest] = path.relative(folder.dir, file).split(path.sep);
    // A shared skill the project replaces is not forbidden: it is the right name from the wrong scope.
    return { id: id(name, rest.join("/")), kind: "skill", scope: folder.scope, authorized: skills.some((s) => s.name === name) };
  };

  return (given) => {
    const file = canonicalPath(given);
    const root = memory.find((r) => isInside(r.real, file));
    if (root) {
      const rel = path.relative(root.real, file);
      if (!rel) return undefined;
      return { id: ids.get(file) ?? (rel === "MEMORY.md" ? `memory:${root.dir}` : `memret:${root.scope}:${rel}`), kind: "memory", scope: root.scope, authorized: true };
    }
    if (file === common) return { id: "common:COMMON.md", kind: "rules", authorized: true };
    if (/^(?:AGENTS|CLAUDE)\.md$/.test(path.basename(file)) && !isInside(home, file)) return { id: `instructions:${given}`, kind: "instructions", authorized: true };
    if (!isInside(home, file)) return null;
    const rel = path.relative(home, file);
    const elsewhere = (authorized: boolean): Classified => ({ id: `home:${rel}`, kind: "memory", authorized });
    if (isInside(domains, file) && file !== domains) {
      const inside = path.relative(domains, file);
      const name = inside.split(path.sep)[0]!;
      const granted = (i.project.domains ?? []).some((d) => d.name === name && (i.reviewer === undefined || d.reviewers.includes(i.reviewer)));
      return { id: `domain:${inside.replace(path.sep, ":").replace(/\.md$/i, "")}`, kind: "memory", scope: "domain", authorized: granted };
    }
    // Members of one run may read each other's task notes. Those of another run are never shared.
    if (isInside(taskMemory, file)) return file === taskMemory || !runMemory ? undefined : elsewhere(isInside(runMemory, file));
    if (/(?:^|\/)agents\/[^/]+\/memory(?:\/|$)/.test(rel.split(path.sep).join("/"))) return elsewhere(false);
    if (folders.some((f) => isInside(f.dir, file)) || /^projects\/[^/]+\/skills\//.test(rel)) return skillOf(file);
    return isInside(ownProject, file) ? null : undefined;
  };
}

const PATHS = /(?<=^|[\s'"=<>|;&(])(?:~(?=\/)|(?=\/))[^\s'"`;|&<>()$*?[\]{}\\]+/g;
/** Codex reports the command with the shell it ran in. */
const unwrap = (command: string) => /^(?:\/\S*\/)?(?:ba|z|da)?sh -l?c (['"])([\s\S]*)\1$/.exec(command.trim())?.[2] ?? command.trim();
const plainRead = (command: string) => /^cat(?:\s+(?:~?\/[^\s'"`;|&<>()$*?[\]{}\\]+))+$/.test(command);
const absolute = (p: string) => (p.startsWith("~") ? path.join(process.env.HOME ?? "~", p.slice(1)) : p);

/** Collects one call's lookups. `result` keeps ids and digests, never a command or its output. */
export function lookupObserver(classify: Classifier) {
  let reported = false;
  /** Per call, whether everything it read is known. */
  const calls: boolean[] = [];
  /** Started and not completed: the call's place in `calls`, by id. */
  const open = new Map<string, number>();
  const sources = new Map<string, LookupSource>();

  /** Whether everything this command read is known. */
  const read = (e: Extract<LookupEvent, { type: "completed" }>): boolean => {
    if (e.command === undefined) return false;
    const command = unwrap(e.command);
    const plain = plainRead(command);
    let clear = plain && e.exit === 0;
    for (const token of new Set(command.match(PATHS))) {
      const file = absolute(token);
      const source = classify(file);
      if (source === undefined) clear = false;
      if (!source) continue;
      const now = readFileCapped(file, 8 * 1024 * 1024);
      const text = now && !now.truncated ? now.text.trim() : undefined;
      const whole = e.exit === 0 && text !== undefined && (text !== "" || plain) && Boolean(e.output?.includes(text));
      if (!whole) clear = false;
      const row: LookupSource = { ...source, version: whole ? sha256Of(text!) : null, delivery: whole ? "full" : "unknown" };
      sources.set(JSON.stringify([row.id, row.version]), row);
    }
    return clear;
  };

  return {
    observe(e: LookupEvent): void {
      if (e.type === "ready") {
        reported = true;
        return;
      }
      if (e.type === "started") {
        if (e.id !== undefined) open.set(e.id, calls.length);
        calls.push(false);
        return;
      }
      // An id that comes back later is another call: its result must not replace the first one's.
      const n = (e.id === undefined ? undefined : open.get(e.id)) ?? calls.length;
      if (e.id !== undefined) open.delete(e.id);
      calls[n] = false;
      try {
        calls[n] = read(e);
      } catch {
        // Stays unresolved. Bookkeeping must not disturb the call.
      }
    },
    result: (): Lookups => ({
      coverage: reported ? "reported" : "opaque",
      calls: calls.length,
      unresolved: calls.filter((clear) => !clear).length,
      sources: [...sources.values()],
    }),
  };
}
