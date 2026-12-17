import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { sha256Of } from "./context-manifest.js";
import { homePaths } from "./paths.js";
import { MEMORY_INDEX_LIMIT } from "./prompt.js";
import { MAX_SKILL_BYTES } from "./skills.js";
import { commitChanges, current, retainDecision, targetFiles, version, type Change, type Target } from "./tidy-change.js";
import { tidySources, type Source } from "./tidy-sources.js";

interface Options extends Target { reuse: string; replace?: string; approve?: string }

function extract(s: Source) {
  const body = s.body.split(/^## (?:Evidence|Follow-ups)$|^<!-- adr-end /m)[0]!.trim();
  const sections = new Map<string, string>();
  for (const part of body.replace(/^\*\*(Skill|Trigger|Steps|Verification):\*\*[ \t]*/gim, "## $1\n").split(/^## /m).slice(1)) {
    const [key, ...lines] = part.split("\n");
    const name = key!.trim().toLowerCase();
    if (sections.has(name)) return { reason: "Ambiguous duplicate section: " + name };
    sections.set(name, lines.join("\n").trim());
  }
  const procedure = ["trigger", "steps", "verification"];
  if (procedure.some((k) => sections.has(k)) || sections.has("skill")) {
    if (!procedure.every((k) => sections.get(k) && !/^(none|n\/a|無)[.。]?$/i.test(sections.get(k)!))) return { reason: "Need Trigger, Steps and Verification" };
    const skill = sections.get("skill");
    const content = ["Trigger", "Steps", "Verification"].map((k) => "### " + k + "\n" + sections.get(k.toLowerCase())).join("\n\n");
    return { content, skill, procedure: true };
  }
  const content = s.id.startsWith("decisions/")
    ? ["decision", "context", "consequences"].map((k) => sections.get(k)).filter(Boolean).join("\n\n")
    : body;
  if ((s.id.startsWith("decisions/") && !sections.get("decision")) || !content || /^(none|n\/a|無)[.。]?$/i.test(content)) {
    return { reason: "No reusable decision or lesson" };
  }
  return { content, procedure: false };
}

// Show only the edited span. Unrelated text in a private Memory or Skill stays out of stdout.
function describe({ file, before, after }: Change) {
  const lines = (s: string | null) => s?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const left = lines(before);
  const right = lines(after);
  let first = 0;
  while (first < left.length && left[first] === right[first]) first++;
  while (left.length > first && left.at(-1) === right.at(-1)) { left.pop(); right.pop(); }
  return { file, before: version(before), after: version(after), line: first + 1,
    diff: [...left.slice(first).map((l) => "-" + l), ...right.slice(first).map((l) => "+" + l)].join("") };
}

const marker = "<!-- tidy:";
const end = "<!-- /tidy -->";
const indexLine = "- [Reviewed project decisions and lessons](reviewed.md)";

function plan(p: ResolvedProject, s: Source, opts: Options) {
  const { id, title, run, evidence, review, hash } = s;
  const base = { project: p.name, id, title, run, evidence, review, hash, retainRecord: !!s.promote };
  const item = extract(s);
  const target: Target = item.procedure ? { skill: opts.skill ?? item.skill } : { agent: opts.agent };
  const hold = (reason: string, action = "pending") => ({ summary: { ...base, target, action, reason } });
  if (!item.content) return hold(item.reason!, item.reason?.startsWith("No reusable") ? "skip" : "pending");
  if (item.content.includes(marker) || item.content.includes(end) || title.includes(marker) || title.includes(end)) return hold("Reserved marker in source");
  if (item.skill && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(item.skill)) return hold("Invalid Skill name in source");
  if (!item.procedure && opts.skill) return hold("Use --agent for stable project memory");
  if (!target.agent && !target.skill) return hold(item.procedure ? "Choose a project --skill" : "Choose a relevant --agent");
  const [file, index] = targetFiles(p, target);
  const before = current(file!);
  if (target.skill && before === null && current(path.join(homePaths(p.home).globalSkillsDir, target.skill, "SKILL.md")) !== null) {
    return hold("Would shadow a global Skill");
  }
  if (item.skill && item.skill !== target.skill && current(targetFiles(p, { skill: item.skill })[0]!) !== null) {
    return hold("Use the existing project Skill " + item.skill);
  }
  const old = before ?? "";
  const block = `${marker}${id} -->\n## ${title}\n\n${item.content}\n${end}`;
  if (old.includes(block)) return hold("Already applied", "skip");
  if (("\n" + old + "\n").includes("\n" + item.content + "\n") && !opts.replace) return hold("Content already present", "skip");
  let after: string;
  if (opts.replace) {
    if (!/^(decisions|lessons)\/[a-z0-9-]+$/.test(opts.replace)) return hold("Invalid replacement ID");
    const start = marker + opts.replace + " -->";
    const at = old.indexOf(start);
    const stop = old.indexOf(end, at);
    if (at < 0 || at !== old.lastIndexOf(start) || stop < 0 || old.slice(at + start.length, stop).includes(marker) ||
        (opts.replace !== id && old.includes(marker + id + " -->"))) return hold("Missing or ambiguous replacement");
    after = old.slice(0, at) + block + old.slice(stop + end.length);
  } else {
    if (old.includes(marker + id + " -->") || old.split("\n").includes("## " + title)) return hold("Conflict: inspect and select --replace <source>");
    const prefix = before ?? (target.skill ? "# " + target.skill : "# Reviewed project memory");
    after = prefix + (prefix.endsWith("\n") ? "\n" : "\n\n") + block + "\n";
  }
  if (target.skill && Buffer.byteLength(after) > MAX_SKILL_BYTES) return hold("Skill would be truncated");
  const changes: Change[] = [{ file: file!, before, after }];
  if (index) {
    const text = current(index);
    if (!text?.includes("(reviewed.md)")) {
      const next = (text ? text + (text.endsWith("\n") ? "" : "\n") : "") + indexLine + "\n";
      if (Buffer.byteLength(next) > MEMORY_INDEX_LIMIT) return hold("Memory index would be truncated");
      changes.push({ file: index, before: text, after: next });
    }
  }
  const details = { ...base, target, replace: opts.replace, action: opts.replace ? "replace" : before === null ? "add" : "merge",
    reason: item.procedure ? "Repeatable procedure with verification" : "Project decision or reviewed lesson", changes: changes.map(describe) };
  const approval = sha256Of(JSON.stringify(details));
  return { summary: { ...details, approval }, changes, target };
}

export function reviewedTidy(p: ResolvedProject, opts: Options) {
  const { sources, pending } = tidySources(p);
  const all = opts.reuse === "all";
  const rows = sources.filter((s) => all || s.id === opts.reuse).map((source) => ({ source, result: plan(p, source, opts) }));
  if (!opts.approve) {
    const result = [...rows.map((r) => r.result.summary), ...pending.filter((r) => all || r.id === opts.reuse).map((r) => ({ ...r, action: "pending" }))];
    if (!all && !result.length) result.push({ id: opts.reuse, action: "pending", reason: "No active reviewed source with this ID" });
    return result;
  }
  const row = rows[0];
  if (all || !row || !("changes" in row.result) || row.result.summary.approval !== opts.approve) {
    throw new Error("No matching approved change. Preview one current source again.");
  }
  const { source, result } = row;
  if (source.promote) retainDecision(p, source.id, source.promote);
  return commitChanges(p, result.target, result.changes, result.summary);
}
