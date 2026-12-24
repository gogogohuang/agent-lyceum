// Read-only audit of active decision records that tidy leaves out because they differ from the reviewed decision.
// Usage: node --import tsx decisions.mjs <home> <scratch parent> <out file> [pin file]
// The optional pin file (see provenance.mjs) loads that published package instead of this checkout.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertPublic, copyTree, digest, digestChanges, digestOf, label, projectNames, sha, writeInside } from "./lib.mjs";
import { readPin } from "./provenance.mjs";
import { HEADINGS, REASONS } from "./vocabulary.mjs";

const repo = path.resolve(import.meta.dirname, "../../..");

export async function load(root = repo) {
  const get = (name) => import(pathToFileURL(root === repo ? path.join(root, "src", name + ".ts") : path.join(root, "dist/src", name + ".js")).href);
  const [config, tidy, log, records, policy] = await Promise.all(["config", "tidy-sources", "decision-log", "records", "policy"].map(get));
  return { ...config, ...tidy, ...log, ...records, ...policy };
}

/** `## ` sections outside fences, plus frontmatter and whether the last line is an end marker. */
export function parts(text) {
  const lines = text.split(/\r?\n/);
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const sections = {};
  let name;
  let fenced = false;
  for (const line of lines.slice(close + 1)) {
    if (/^ {0,3}(```|~~~)/.test(line)) fenced = !fenced;
    const heading = !fenced && /^## +(.+?) *$/.exec(line);
    if (heading) sections[(name = heading[1])] = [];
    else if (name && !/^<!-- adr-end /.test(line)) sections[name].push(line);
  }
  return {
    frontmatter: lines.slice(1, close).join("\n"),
    marker: /^<!-- adr-end /.test(lines.filter((l) => l.trim()).at(-1) ?? ""),
    sections: Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.join("\n").trim()])),
  };
}

/** What changed between the reviewed text and the kept text. Only template headings are named, any other becomes a code. */
export function changes(approved, kept) {
  const a = parts(approved);
  const b = parts(kept);
  const others = [...new Set([...Object.keys(a.sections), ...Object.keys(b.sections)])].filter((k) => !HEADINGS.includes(k));
  const name = (k) => (HEADINGS.includes(k) ? k : "other-" + (others.indexOf(k) + 1));
  const missing = Object.keys(a.sections).filter((k) => !(k in b.sections));
  const added = Object.keys(b.sections).filter((k) => !(k in a.sections));
  const renamed = [];
  for (const from of [...missing]) {
    const to = added.find((k) => b.sections[k] === a.sections[from]);
    if (!to) continue;
    renamed.push(name(from) + " -> " + name(to));
    missing.splice(missing.indexOf(from), 1);
    added.splice(added.indexOf(to), 1);
  }
  const both = Object.keys(a.sections).filter((k) => k in b.sections && a.sections[k] !== b.sections[k]);
  return {
    identical: approved === kept, frontmatter: a.frontmatter !== b.frontmatter, markerDropped: a.marker && !b.marker, renamed, added: added.map(name), removed: missing.map(name),
    // Text appended to an otherwise intact line keeps every reviewed character.
    amended: both.filter((k) => a.sections[k].split("\n").every((line, i) => (b.sections[k].split("\n")[i] ?? "").startsWith(line))).map(name),
    rewritten: both.filter((k) => !a.sections[k].split("\n").every((line, i) => (b.sections[k].split("\n")[i] ?? "").startsWith(line))).map(name),
  };
}

function versions(home, file) {
  const git = (...args) => execFileSync("git", ["-C", home, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
  const rel = path.relative(home, file);
  try {
    return git("log", "--reverse", "--format=%H %cI", "--", rel).trim().split("\n").filter(Boolean).map((line) => {
      const [commit, date] = line.split(" ");
      return { at: Date.parse(date), date: date.slice(0, 10), text: git("show", commit + ":" + rel) };
    });
  } catch {
    return [];
  }
}

/** Every tidy batch that left a report or a manifest, with what each one says about one record. */
function batches(api, project, root, id) {
  const archive = path.join(api.recordsDir(project), ".archive");
  const promoted = path.join(root, "tidy-promoted");
  const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  const stamps = new Set([...list(archive), ...list(promoted).map((f) => f.replace(/\.json$/, ""))]);
  return [...stamps].filter((s) => /^\d{8}T\d{6}Z$/.test(s)).sort().map((stamp) => {
    const report = read(path.join(archive, stamp, "tidy-report.md")) ?? "";
    const manifest = read(path.join(promoted, stamp + ".json"));
    return {
      at: Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")),
      namesRecord: report.includes(id), hashes: manifest ? (JSON.parse(manifest).files ?? []).filter((f) => f.rel === "decisions/" + id + ".md" && f.sha).map((f) => f.sha) : [],
    };
  });
}

/**
 * One row per committed version: what it changed against the version before (the first against the logged decision), and what
 * ties that edit to a tidy. Only a manifest with the hash of the resulting text confirms it. A batch that merely ran between
 * two commits, or a report that names the record, leaves the origin inferred. No batch at all leaves it unknown.
 */
export function edits(approved, history, tidies) {
  return history.map((version, i) => {
    const previous = i ? history[i - 1].text : approved;
    if (version.text === previous) return { origin: "none", changes: null, evidence: null };
    const near = tidies.filter((b) => b.at <= version.at && (!i || b.at > history[i - 1].at));
    const hashes = near.flatMap((b) => b.hashes);
    const manifest = hashes.includes(sha(version.text)) ? "this text" : hashes.includes(sha(approved)) ? "logged text" : hashes.length ? "other text" : "none";
    return {
      origin: manifest === "this text" ? "confirmed" : near.length ? "inferred" : "unknown",
      changes: changes(previous, version.text), evidence: { batches: near.length, reportNamesRecord: near.some((b) => b.namesRecord), manifest },
    };
  });
}

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);
const known = (reason) => (REASONS.includes(reason) ? reason : "other reason");
const short = (text) => sha(text).slice(0, 12);

/** The byte difference is the exclusion. Format and missing evidence are separate facts about the same record. */
export function classify({ approved, kept, history, changes: change }) {
  return {
    cause: !approved.recoverable ? "evidence-lost" : change.identical ? "unknown" : "version-changed",
    legacyFormat: [...(approved.endMarker ? [] : ["reviewed text has no end marker"]), ...(history.markerless ? ["first kept copy had no end marker"] : [])],
    evidenceGaps: [...(approved.runPresent ? [] : ["run state"]), ...(approved.report ? [] : ["report backup"]), ...(approved.independentReview ? [] : ["independent review"])],
    recoverability: !approved.recoverable ? "not recoverable" : kept.committed ? "both versions recoverable" : "reviewed version only",
  };
}

export function auditProject(api, home, name, id) {
  const project = api.resolveProject(home, name);
  const reviewed = api.reviewedDecisions(project);
  const records = api.listRecords(project, "decisions");
  const active = api.effectiveActive(records);
  const { sources, pending } = api.tidySources(project);
  const root = path.join(home, "projects", name);
  const rows = [];
  for (const entry of reviewed.entries) {
    const record = active.find((r) => r.id === entry.id);
    if (!record) continue;
    if (fs.lstatSync(record.file).isSymbolicLink()) throw new Error("Refusing to audit a record that is a symbolic link");
    const kept = read(record.file);
    if (kept === entry.text) continue;
    const why = pending.find((p) => p.id === "decisions/" + entry.id)?.reason;
    if (!why) throw new Error("A differing record was not excluded");
    const logFile = path.join(api.decisionLogDir(project), entry.id + ".md");
    const history = versions(home, record.file);
    const logHistory = versions(home, logFile);
    const report = read(path.join(api.decisionLogDir(project), "reports", record.run + ".result.md"));
    const decision = parts(entry.text).sections.Decision;
    const promoted = fs.existsSync(path.join(root, "tidy-promoted")) && fs.readdirSync(path.join(root, "tidy-promoted")).some((f) =>
      (JSON.parse(read(path.join(root, "tidy-promoted", f))).files ?? []).some((x) => x.rel === "decisions/" + entry.id + ".md" && x.sha === sha(entry.text)));
    const change = changes(entry.text, kept);
    const firstChange = history.find((v, i) => v.text !== entry.text && (i === 0 || history[i - 1].text === entry.text)) ?? history.find((v) => v.text !== entry.text);
    const steps = edits(entry.text, history, batches(api, project, root, entry.id));
    const row = {
      excludedBecause: known(why),
      approved: {
        sha: short(entry.text), basis: "completed-run outcome in the decision log", independentReview: fs.existsSync(path.join(api.decisionLogDir(project), "reports", record.run + ".result.md.delivery.json")),
        endMarker: parts(entry.text).marker, runPresent: fs.existsSync(path.join(root, "runs", record.run)), promotionHash: promoted, report: report !== undefined,
        reportHasDecision: report === undefined ? null : report.replace(/\s+/g, " ").includes(decision.replace(/\s+/g, " ")),
        logCommitted: logHistory.some((v) => v.text === entry.text), logVersions: new Set(logHistory.map((v) => v.text)).size,
        recoverable: read(logFile) === entry.text,
      },
      kept: { sha: short(kept), committed: history.some((v) => v.text === kept) },
      history: {
        versions: history.map((v, i) => ({ date: v.date, sha: short(v.text), matchesApproved: v.text === entry.text, matchesKept: v.text === kept, endMarker: parts(v.text).marker, edit: steps[i] })),
        everMatched: history.some((v) => v.text === entry.text), firstDifference: firstChange?.date ?? null,
        markerless: parts(entry.text).marker && history.length > 0 && !parts(history[0].text).marker,
      },
      changes: change,
    };
    rows.push({ id: "", project: id, entry: entry.id, ...classify(row), ...row });
  }
  return { rows, totals: { reviewed: reviewed.entries.length, active: active.length + api.effectiveActive(api.listRecords(project, "lessons")).length, sources: sources.length, pending } };
}

/** Put the reviewed bytes back in a throwaway copy only, and see whether tidy accepts them. */
function probe(api, home, scratch, name, rows) {
  const copy = fs.mkdtempSync(path.join(scratch, "decision-probe-"));
  try {
    const root = path.join(copy, "projects", name);
    fs.mkdirSync(root, { recursive: true });
    copyTree(path.join(home, "team.yaml"), path.join(copy, "team.yaml"));
    fs.mkdirSync(path.join(root, "shared"));
    for (const part of ["project.yaml", "shared/common", "tidy-promoted", "proposals", "agents"]) {
      const from = path.join(home, "projects", name, part);
      if (fs.existsSync(from)) copyTree(from, path.join(root, part));
    }
    for (const dir of ["agents", "domains", "skills", "templates"]) if (fs.existsSync(path.join(home, dir))) copyTree(path.join(home, dir), path.join(copy, dir));
    const project = api.resolveProject(copy, name);
    const ids = () => new Set(api.tidySources(project).sources.map((s) => s.id));
    const before = ids();
    for (const row of rows) writeInside(copy, path.join(api.recordsKindDir(project, "decisions"), row.entry + ".md"), fs.readFileSync(path.join(api.decisionLogDir(project), row.entry + ".md")));
    const after = ids();
    for (const row of rows) row.probe = { eligibleAsKept: before.has("decisions/" + row.entry), eligibleAsReviewed: after.has("decisions/" + row.entry) };
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

export async function audit(home, scratch, api) {
  const before = digest(home);
  const totals = { reviewed: 0, activeRecords: 0, eligibleSources: 0, excluded: {}, skippedDecisions: {} };
  const rows = [];
  projectNames(home).forEach((name, i) => {
    const result = auditProject(api, home, name, label("P", i + 1));
    totals.reviewed += result.totals.reviewed;
    totals.activeRecords += result.totals.active;
    totals.eligibleSources += result.totals.sources;
    for (const { id, reason } of result.totals.pending) {
      const bucket = /^(decisions|lessons)\//.test(id) ? totals.excluded : totals.skippedDecisions;
      const key = known(/^delivery gate ([\w-]+)/.exec(reason)?.[0] ?? reason);
      bucket[key] = (bucket[key] ?? 0) + 1;
    }
    if (result.rows.length) probe(api, home, scratch, name, result.rows);
    rows.push(...result.rows);
  });
  rows.forEach((row, i) => { row.id = label("D", i + 1); delete row.entry; });
  const after = digest(home);
  return { integrity: { files: before.size, before: digestOf(before), after: digestOf(after), changed: digestChanges(before, after).length }, totals, decisions: rows };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [home, scratch, out, root] = process.argv.slice(2).map((p) => path.resolve(p));
  const result = await audit(home, scratch, await load(root && (await readPin(root)).dir));
  const text = JSON.stringify(result, null, 2) + "\n";
  assertPublic(text, home);
  fs.writeFileSync(out, text);
  console.log(JSON.stringify(result.totals), result.decisions.length, result.integrity.changed);
}
