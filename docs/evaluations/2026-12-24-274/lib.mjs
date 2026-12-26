import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { knownKey, knownValue } from "./vocabulary.mjs";

export const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
export const label = (prefix, index) => prefix + String(index).padStart(2, "0");

/** Projects in directory order, so P01.. stays comparable with the earlier reports on #274. */
export function projectNames(home) {
  const root = path.join(home, "projects");
  return fs.readdirSync(root).filter((name) => fs.existsSync(path.join(root, name, "registration.json"))).sort();
}

function walk(dir, visit) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, visit);
    else if (entry.isFile() || entry.isSymbolicLink()) visit(file);
  }
}

const SKIP = new Set(["worktrees", "locks"]);

/**
 * Copy for a rehearsal that may be written to. A link kept in the copy would let that write reach the original, so links are
 * refused. Run snapshots are evidence that is never written, so a link there is left out instead.
 */
export function copyTree(from, to, { skip = new Set(), root = from } = {}) {
  const info = fs.lstatSync(from);
  if (info.isSymbolicLink()) {
    if (/^projects\/[^/]+\/runs\/./.test(path.relative(root, from).split(path.sep).join("/"))) return;
    throw new Error("Refusing to copy a symbolic link");
  }
  if (info.isDirectory()) {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(from)) if (!skip.has(name)) copyTree(path.join(from, name), path.join(to, name), { skip, root });
  } else if (info.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
}

/** Overwrite one existing file of a copy, only if it is a plain file that really lies inside that copy. */
export function writeInside(root, file, data) {
  const info = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  if (!info.isFile() || info.nlink !== 1 || !real.startsWith(fs.realpathSync(root) + path.sep)) throw new Error("Refusing to write outside the isolated copy");
  fs.writeFileSync(real, data);
}

/** Path and content hash of every file the audits read, links included. Checkouts and locks are left out. */
export function digest(home) {
  const files = new Map();
  const add = (file) => {
    const link = fs.lstatSync(file).isSymbolicLink() ? "link " + fs.readlinkSync(file) + "\0" : "";
    const isFile = fs.statSync(file, { throwIfNoEntry: false })?.isFile();
    files.set(path.relative(home, file), link + (isFile ? sha(fs.readFileSync(file)) : ""));
  };
  if (fs.existsSync(path.join(home, "team.yaml"))) add(path.join(home, "team.yaml"));
  for (const name of projectNames(home)) {
    const root = path.join(home, "projects", name);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      if (entry.isDirectory()) walk(path.join(root, entry.name), add);
      else add(path.join(root, entry.name));
    }
  }
  return files;
}

export function digestChanges(before, after) {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  return names.filter((name) => before.get(name) !== after.get(name));
}

export const digestOf = (files) => sha([...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, hash]) => name + "\0" + hash).join("\n"));

/** Leaf paths where two JSON values differ. Array positions are kept. */
export function jsonDiff(a, b, at = "") {
  if (Object.is(a, b)) return [];
  const nested = (x) => x !== null && typeof x === "object";
  if (!nested(a) || !nested(b) || Array.isArray(a) !== Array.isArray(b)) return [at || "."];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((key) => jsonDiff(a[key], b[key], at ? at + "." + key : key));
}

function unknownWords(value, found = []) {
  if (typeof value === "string") {
    if (!knownValue(value)) found.push(value);
  } else if (value !== null && typeof value === "object") {
    if (!Array.isArray(value)) found.push(...Object.keys(value).filter((key) => !knownKey(key)));
    for (const item of Object.values(value)) unknownWords(item, found);
  }
  return found;
}

function report(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Refuse to print anything that could identify a project, a run, a person or a machine. A JSON report may only use the words in
 * vocabulary.mjs. Prose is only searched for known private values, so a person has to read it as well.
 */
export function assertPublic(text, home) {
  // A single-word suffix such as "reports" is ordinary prose, so only suffixes with a separator count on their own.
  const names = projectNames(home).flatMap((name) => [name, name.slice(name.indexOf("_") + 1)]).filter((name) => /[-_]/.test(name));
  const found = [
    ...names.filter((name) => name !== "agent-lyceum" && text.includes(name)),
    ...(text.match(/\/(?:Users|home|private)\/[^\s"]*|\b\d{8}T\d{9}Z\b|run-\d{8}t\w+|[\w.+-]+@[\w-]+\.[a-z]{2,}|\bLT-\d+/gi) ?? []),
  ];
  const unknown = unknownWords(typeof report(text) === "object" ? report(text) : null);
  if (unknown.length) throw new Error("Refusing export: " + unknown.length + " key(s) or value(s) outside vocabulary.mjs");
  if (found.length) throw new Error("Refusing export: " + found.length + " private value(s), first of type " + (/^\//.test(found[0]) ? "path" : "identifier"));
}

if (import.meta.url === "file://" + process.argv[1]) {
  // node lib.mjs <home> <file>... checks finished reports before they are committed.
  const [home, ...files] = process.argv.slice(2);
  for (const file of files) assertPublic(fs.readFileSync(file, "utf8"), home);
  console.log("public", files.length);
}
