/**
 * What an agent reads by itself during a call (#290 P1), as far as the runtime reports it. Only Codex does: its event stream has each
 * command with its output. A command counts as understood only when it is a plain `cat` of absolute paths; any other one could have read
 * anything, so it is kept as unresolved and never taken as "nothing was looked up". Codex does not report the model requests between tool
 * calls, so what a tool gave back is no evidence that the model received it.
 */
import path from "node:path";
import type { ResolvedAgent, ResolvedProject } from "./config.js";
import type { Lookups } from "./context-calls.js";
import { sha256Of } from "./context-manifest.js";
import { readFileCapped } from "./fs-util.js";
import { memoryRetrievalRoots, type MemoryRoot } from "./memory-retrieval.js";
import { canonicalPath, isInside } from "./paths.js";
import { commonFile } from "./policy.js";
import { discoverSkills, resolveSkills, type SkillRoot } from "./skills.js";

/** An adapter's report. Each is a valid event of the runtime, except `gap` and `end`. */
export type LookupEvent =
  | { type: "thread"; id: string }
  | { type: "turn"; state: "started" | "completed" }
  | { type: "started"; id?: string; tool?: string }
  /** `sourceless`: this tool cannot have read a local source. */
  | { type: "completed"; id?: string; tool?: string; sourceless?: boolean; command?: string; output?: string; exit?: number | null }
  /** Something may have been missed. `reason` is a fixed text, never output of the runtime. */
  | { type: "gap"; reason: string }
  /** The process ended by itself and all it printed was read. */
  | { type: "end" };

type Lookup = Lookups["events"][number];
type LookupSource = Lookup["sources"][number];
type Classified = Omit<LookupSource, "version" | "returned">;
/** The source a file is, `null` when it is no context source, `undefined` when that cannot be told. */
export type Classifier = (file: string) => Classified | null | undefined;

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
  const denied = new Set<string>();
  const skills = discoverSkills(i.skillRoots.map(r => ({...r, denied}))).map((s) => ({ name: s.name, scope: s.scope, real: canonicalPath(s.dir) }));
  // Without a warning, a skill that is not listed is one this project or role may not use.
  const allListed = i.skillRoots.length > 0 && !i.skillRoots.some((r) => r.unsafe || r.warnings?.length);
  const folders = i.skillRoots.filter(r => !r.unsafe).map(root => ({root, scope: root.scope, dir: canonicalPath(root.dir)}));
  const ids = new Map([...(i.ids ?? [])].map(([file, id]) => [canonicalPath(file), id]));
  const common = canonicalPath(commonFile(i.project));
  const domains = path.join(home, "domains");
  const taskMemory = canonicalPath(i.project.paths.taskMemory);
  const runMemory = i.agent.memory.task ? path.dirname(canonicalPath(i.agent.memory.task)) : undefined;
  const ownProject = canonicalPath(i.project.paths.root);

  const skillOf = (file: string): Classified | undefined => {
    const known = skills.find((s) => isInside(s.real, file));
    const id = (name: string, rel: string) => `skill:${name}${rel === "SKILL.md" ? "" : `:${rel}`}`;
    const portable=i.skillRoots.find(root=>root.portableNames && isInside(canonicalPath(root.dir),file));
    if (portable && (!known || !portable.portableNames!.includes(known.name) || path.relative(known.real,file)!=="SKILL.md")) {
      return {id:"skill:restricted",kind:"skill",scope:"portable",authorized:false};
    }
    if (known) return { id: id(known.name, path.relative(known.real, file)), kind: "skill", scope: known.scope, authorized: true };
    const folder = folders.find((f) => isInside(f.dir, file));
    if (!folder) return undefined;
    const blocked = [...denied].find(dir => isInside(dir, file));
    if (blocked) return { id: id(path.basename(blocked), path.relative(blocked, file)), kind: "skill", scope: folder.scope, authorized: false };
    if (!allListed) return undefined;
    const [name = "", ...rest] = path.relative(folder.dir, file).split(path.sep);
    // A shadowed copy can still be allowed, but discovery only checked the winning copy's policy.
    const authorized = skills.some((s) => s.name === name) && resolveSkills([name], [folder.root], true).found.length > 0;
    return { id: id(name, rest.join("/")), kind: "skill", scope: folder.scope, authorized };
  };

  return (given) => {
    const file = canonicalPath(given);
    // A linked file or directory must not inherit the target's skill grant, even within one root.
    const requested = path.resolve(given);
    for (const folder of folders) {
      const base = isInside(folder.dir, requested) ? folder.dir : path.resolve(folder.root.dir);
      const inside = isInside(base, requested);
      if (!inside && !isInside(folder.dir, file)) continue;
      if (!inside || path.join(folder.dir, path.relative(base, requested)) !== file) {
        return { id: "skill:escape", kind: "skill", scope: folder.scope, authorized: false };
      }
      return skillOf(file);
    }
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
    if (/(?:^|\/)memory(?:\/|$)/.test(rel.split(path.sep).join("/"))) return elsewhere(false);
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
  const events: Lookup[] = [];
  const gaps = new Set<string>();
  /** Started and not completed, by item id. */
  const open = new Map<string, Lookup>();
  let thread: string | null = null;
  let turns = 0;
  let inTurn = false;
  let valid = false;
  let ended = false;
  let count = 0;

  /** Adds what this command read to `sources`. Returns whether that is known to be everything. */
  const read = (e: Extract<LookupEvent, { type: "completed" }>, sources: LookupSource[]): boolean => {
    if (e.command === undefined) return false;
    const command = unwrap(e.command);
    const plain = plainRead(command);
    let clear = plain && e.exit === 0;
    for (const token of new Set(command.match(PATHS))) {
      const file = absolute(token);
      const source = classify(file);
      if (source === undefined) clear = false;
      if (!source) continue;
      // Failed commands cannot establish delivery. Never reopen a reference
      // (including a denied path or symlink) merely to confirm that failure.
      const now = e.exit === 0 ? readFileCapped(file, 8 * 1024 * 1024) : undefined;
      const text = now && !now.truncated ? now.text.trim() : undefined;
      const whole = e.exit === 0 && text !== undefined && (text !== "" || plain) && Boolean(e.output?.includes(text));
      if (!whole) clear = false;
      sources.push({ ...source, version: whole ? sha256Of(text!) : null, returned: whole ? "full" : "unknown" });
    }
    return clear;
  };
  const add = (e: { id?: string; tool?: string }): Lookup => {
    const row: Lookup = {
      item: e.id ?? null, thread, turn: turns || null, tool: e.tool ?? null, started: null, completed: null, state: "unfinished", sources: [], next_request: "unknown",
    };
    events.push(row);
    return row;
  };

  return {
    observe(e: LookupEvent): void {
      if (e.type === "gap") {
        gaps.add(e.reason);
        return;
      }
      if (e.type === "end") {
        ended = true;
        return;
      }
      valid = true;
      if (e.type === "thread") thread = e.id;
      else if (e.type === "turn") {
        const starts = e.state === "started";
        if (inTurn === starts) gaps.add("the start or the end of a turn is missing");
        inTurn = starts;
        if (starts) turns++;
      } else if (e.type === "started") {
        const row = add(e);
        row.started = ++count;
        if (e.id !== undefined) open.set(e.id, row);
      } else {
        // An id that comes back later is another call: its result must not replace the first one's.
        const row = (e.id === undefined ? undefined : open.get(e.id)) ?? add(e);
        if (e.id !== undefined) open.delete(e.id);
        row.completed = ++count;
        row.state = "unresolved";
        try {
          if (e.sourceless || read(e, row.sources)) row.state = "resolved";
        } catch {
          // Stays unresolved. Bookkeeping must not disturb the call.
        }
      }
    },
    result(): Lookups {
      const missing = [...gaps];
      if (!valid) missing.push("the runtime reported no events");
      else {
        if (!turns) missing.push("no turn was reported");
        if (inTurn) missing.push("a turn did not end");
        if (!ended) missing.push("the end of the process was not seen");
      }
      return { coverage: !valid ? "opaque" : missing.length ? "partial" : "reported", gaps: missing, events: structuredClone(events) };
    },
  };
}
