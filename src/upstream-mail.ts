import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { sectionText } from "./format.js";
import { cutUtf8, isRealDir, readRegularFileCappedNoFollow } from "./fs-util.js";
import { parseRaw, type Message } from "./mailbox.js";
import { RouteJournal } from "./message-store.js";
import { inboxDir } from "./policy.js";

const MAX_REFERENCES = 3;
const MAX_LOOKUPS = 16;
const MAX_MISSING = 3;
const EXCERPT_BYTES = 4096;

// Resolve one hop only. A citation never grants access to another pair's correspondence.
function previousMail(project: ResolvedProject, journal: RouteJournal, agent: string, peer: string, id: string) {
  const owner = journal.ownership(id);
  const intent = owner?.intent;
  if (!intent || !journal.get(intent.source, intent.to)?.delivered) return;
  const to = owner.assign ?? intent.to;
  if (to !== agent && to !== peer) return;
  const from = to === agent ? peer : agent;
  const file = intent.file;
  if (typeof file !== "string" || path.basename(file) !== file || !file.endsWith(`-${from}-${id}.md`)) return;
  const inbox = inboxDir(project, to);
  if (!isRealDir(project.paths.inboxRoot) || !isRealDir(inbox)) return;
  // Only the sender can see its own outgoing mail while the peer is still handling it.
  const read = path.join(inbox, "read");
  for (const dir of to === agent ? [read] : [inbox, read]) {
    if (!isRealDir(dir)) continue;
    const raw = readRegularFileCappedNoFollow(path.join(dir, file), 32 * 1024, { singleLink: true });
    if (!raw.ok) continue;
    try {
      const { data, body } = parseRaw(raw.buf.toString("utf8"));
      if (data.run_id !== project.run?.id || data.id !== id || data.from !== from || data.to !== intent.to) return;
      const bytes = Buffer.from(body);
      const excerpt = cutUtf8(bytes, EXCERPT_BYTES);
      const suffix = raw.truncated || bytes.length > excerpt.length ? "\n[upstream mail truncated]" : "";
      return `<upstream_mail id="${id}" from="${from}" note="prior evidence only, no reply required">\n${excerpt.toString("utf8")}${suffix}\n</upstream_mail>`;
    } catch {
      return;
    }
  }
}

export function upstreamMail(project: ResolvedProject, agent: string, current: Message[]): string[] {
  if (project.run?.layout !== "run" || project.solo) return [];
  const seen = new Set(current.map(m => m.meta.id));
  const lines: string[] = [];
  const missing: string[] = [];
  let lookups = 0;
  let journal: RouteJournal | undefined;
  tasks: for (const { meta, body } of current) {
    if (meta.type !== "task" || meta.run_id !== project.run.id || !Object.hasOwn(project.agents, meta.from)) continue;
    const refs = sectionText(body, "Upstream") ?? "";
    for (const match of refs.matchAll(/\b[\da-f]{8}\b/gi)) {
      // Short commit hashes share the mail ID format. Ignore explicit revision references.
      const prefix = refs.slice(Math.max(0, match.index - 48), match.index);
      if (/\b(?:commit|sha|revision|re-review of|pass on)[:= \t]*`?$/i.test(prefix)) continue;
      const id = match[0].toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      journal ??= new RouteJournal(project.run.dir);
      const evidence = previousMail(project, journal, agent, meta.from, id);
      if (evidence) lines.push(evidence);
      else if (missing.length < MAX_MISSING) missing.push(`[upstream mail ${id} unavailable]`);
      lookups++;
      if (lines.length === MAX_REFERENCES || lookups === MAX_LOOKUPS) break tasks;
    }
  }
  return [...lines, ...missing];
}
