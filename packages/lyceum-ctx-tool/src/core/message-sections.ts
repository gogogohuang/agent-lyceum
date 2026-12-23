/** Required `##` sections per message type. `done` and `failure` are exempt. */
export const REQUIRED_SECTIONS: Record<"task" | "reply", string[]> = {
  task: ["Goal", "Acceptance criteria", "Scope", "Upstream"],
  reply: ["Changes", "Verification", "Open items", "Risks"],
};

/** The heading text of one Markdown line, normalized for comparison, or undefined. Long lines are never section headings. */
function headingOf(line: string): string | undefined {
  if (line.length > 200 || !/^#{1,6}[ \t]/.test(line)) return undefined;
  return line.replace(/^#+/, "").replace(/[ \t:#]+$/, "").trim().normalize("NFKC").toLowerCase();
}

/**
 * Drop the required-section heading lines of Lyceum mail; body text stays.
 * With `type` the caller knows the text is that kind of mail. Without it, a type's headings are dropped only when
 * all of them are present, so ordinary Markdown with a `## Scope` keeps it. Fenced code never counts.
 */
export function stripMailHeadings(text: string, type?: string): string {
  const lines = text.split(/\r?\n/);
  let fence: string | undefined;
  const headings = lines.map((line) => {
    const mark = /^ {0,3}(`{3}|~{3})/.exec(line)?.[1];
    if (mark) {
      if (fence === undefined) fence = mark;
      else if (fence === mark) fence = undefined;
      return undefined;
    }
    return fence === undefined ? headingOf(line) : undefined;
  });
  const present = new Set(headings);
  const drop = new Set<string>();
  for (const [kind, sections] of Object.entries(REQUIRED_SECTIONS)) {
    const names = sections.map((s) => s.toLowerCase());
    if (type === undefined ? names.every((n) => present.has(n)) : type === kind) for (const n of names) drop.add(n);
  }
  if (!drop.size) return text;
  return lines.filter((_, i) => {
    const heading = headings[i];
    return heading === undefined || !drop.has(heading);
  }).join("\n");
}
