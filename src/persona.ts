import YAML from "yaml";
import { z } from "zod";

const MetaSchema = z.object({ scope: z.array(z.string()).default([]), keywords: z.array(z.string()).default([]), skills: z.array(z.string()).default([]) }).strict();
export type PersonaMeta = z.infer<typeof MetaSchema>;

export function parsePersonaMeta(yamlText: string): PersonaMeta {
  return MetaSchema.parse(YAML.parse(yamlText) ?? {});
}

/** `*` stays inside a path segment, `**` crosses segments, a `**` followed by a slash may match nothing. No other glob syntax. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Path-like tokens in a task: `a/b.c` or a bare `name.ext`. */
export function extractPaths(taskText: string): string[] {
  const found = taskText.match(/[\w.@-]+(?:\/[\w.@-]+)+|\b[\w-]+\.[A-Za-z0-9]{1,6}\b/g) ?? [];
  return [...new Set(found)];
}

export interface PersonaInput {
  name: string;
  meta?: PersonaMeta;
  /** Retrieval hit score of this persona's memory roots, already normalized to 0..1. */
  memory: number;
}
export interface PersonaScore {
  name: string;
  scope: number;
  keywords: number;
  memory: number;
  total: number;
}
export const PERSONA_WEIGHTS = { scope: 0.5, keywords: 0.3, memory: 0.2 } as const;

export function scorePersonas(taskText: string, candidates: PersonaInput[], paths = extractPaths(taskText)): PersonaScore[] {
  const text = taskText.toLowerCase();
  const scores = candidates.map((c): PersonaScore => {
    const globs = (c.meta?.scope ?? []).map(globToRegExp);
    const scope = paths.length && globs.length ? paths.filter((p) => globs.some((g) => g.test(p))).length / paths.length : 0;
    const kws = c.meta?.keywords ?? [];
    const keywords = kws.length ? kws.filter((k) => text.includes(k.toLowerCase())).length / kws.length : 0;
    const total = PERSONA_WEIGHTS.scope * scope + PERSONA_WEIGHTS.keywords * keywords + PERSONA_WEIGHTS.memory * c.memory;
    return { name: c.name, scope, keywords, memory: c.memory, total };
  });
  return scores.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

export const PERSONA_SELECTION = { threshold: 0.35, margin: 0.1 } as const;

/** The top persona, only when it clears `threshold` and leads the runner-up by `margin`; otherwise nobody. Conservative on purpose. */
export function selectPersona(scores: PersonaScore[], o: { threshold?: number; margin?: number } = {}): string | undefined {
  const threshold = o.threshold ?? PERSONA_SELECTION.threshold;
  const margin = o.margin ?? PERSONA_SELECTION.margin;
  const [top, second] = scores;
  if (!top || top.total < threshold) return undefined;
  if (second && top.total - second.total + Number.EPSILON < margin) return undefined;
  return top.name;
}
