// Copies a config home for an older CLI version and drops only the YAML keys that version rejects. The source is not changed.
// Usage: node --import tsx isolate.mjs <home> <new directory> <source dir of the older version>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import { copyTree, label, projectNames, writeInside } from "./lib.mjs";

const [home, target, version] = process.argv.slice(2).map((p) => path.resolve(p));
if (fs.existsSync(target)) throw new Error("The target already exists");
const skip = new Set([".git", "node_modules", "worktrees", "locks", "calls", "web-jobs", "tmp-tasks", "tidy-work", "evidence"]);
copyTree(fs.realpathSync(home), target, { skip });

const { resolveProject } = await import(pathToFileURL(path.join(version, "src/config.ts")).href);
function drop(file, message) {
  const doc = parse(fs.readFileSync(file, "utf8"));
  const removed = [];
  for (const [, at, keys] of message.matchAll(/- ([^:\n]+): Unrecognized keys?: ([^\n]+)/g)) {
    const node = at === "(root)" ? doc : at.split(".").reduce((x, key) => x?.[key], doc);
    for (const [, key] of keys.matchAll(/"([^"]+)"/g)) {
      if (!node || !(key in node)) throw new Error("Cannot locate a rejected key");
      delete node[key];
      removed.push(at === "(root)" ? key : at.replace(/^agents\.[^.]+/, "agents.*") + "." + key);
    }
  }
  if (!removed.length) throw new Error("The older version rejects this config for another reason");
  writeInside(target, file, stringify(doc));
  return removed;
}
const removed = {};
for (const [i, name] of projectNames(target).entries()) {
  for (let left = 5; ; left--) {
    try {
      resolveProject(target, name);
      break;
    } catch (e) {
      if (!left) throw new Error(label("P", i + 1) + " stays invalid");
      const team = !e.message.includes("project.yaml");
      for (const key of drop(team ? path.join(target, "team.yaml") : path.join(target, "projects", name, "project.yaml"), e.message)) (removed[key] ??= new Set()).add(team ? "team" : label("P", i + 1));
    }
  }
}
console.log(JSON.stringify(Object.fromEntries(Object.entries(removed).map(([k, v]) => [k, v.size === 1 && v.has("team") ? "team" : v.size + " projects"])), null, 2));
