export interface DupSource {
  label: string;
  kind: "persona" | "common" | "records" | "memory";
  text: string;
}

export interface DupReport {
  duplicateBytes: number;
  groups: { bytes: number; occurrences: number; labels: string[] }[];
}

export const MIN_PARAGRAPH_CHARS = 60;

export function splitParagraphs(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  const flush = (): void => {
    const joined = cur.join("\n").trim();
    if (joined) out.push(joined);
    cur = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") flush();
    else if (/^#{1,6}\s/.test(line)) {
      // An ATX heading is a paragraph of its own, so a heading glued to its text does not hide a duplicate.
      flush();
      cur.push(line);
      flush();
    } else {
      if (/^\s*[-*] /.test(line)) flush();
      cur.push(line);
    }
  }
  flush();
  return out;
}

export function normalizeParagraph(p: string): string {
  return p
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function findDuplicates(sources: readonly DupSource[]): DupReport {
  const seen = new Map<string, { bytes: number; occurrences: number; labels: Set<string> }>();
  for (const s of sources) {
    for (const p of splitParagraphs(s.text)) {
      const norm = normalizeParagraph(p);
      if ([...norm].length < MIN_PARAGRAPH_CHARS) continue;
      const entry = seen.get(norm) ?? {
        bytes: Buffer.byteLength(p, "utf8"),
        occurrences: 0,
        labels: new Set<string>(),
      };
      entry.occurrences += 1;
      entry.labels.add(s.label);
      seen.set(norm, entry);
    }
  }
  const groups: DupReport["groups"] = [];
  for (const e of seen.values()) {
    if (e.labels.size < 2) continue;
    groups.push({
      bytes: e.bytes * (e.occurrences - 1),
      occurrences: e.occurrences,
      labels: [...e.labels],
    });
  }
  groups.sort((a, b) => b.bytes - a.bytes);
  return { duplicateBytes: groups.reduce((n, g) => n + g.bytes, 0), groups };
}

export function countInjections(
  rows: readonly { includedContext?: { id: string }[] }[],
): { id: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    for (const c of r.includedContext ?? []) counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1));
}
