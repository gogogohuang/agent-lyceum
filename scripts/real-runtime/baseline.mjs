import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, join, resolve } from "node:path";
import { check, children, directory, json, main } from "./prepare.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
function snapshot(data) {
  const result = {};
  const root = directory(resolve(data));
  check(fs.realpathSync(root) === root);
  for (const project of children(directory(join(root, "projects")))) {
    for (const run of children(join(project, "runs"))) {
      const file = join(run, "state.json");
      const stat = fs.lstatSync(file);
      check(stat.isFile() && stat.nlink === 1);
      const bytes = fs.readFileSync(file);
      const { ended_at } = JSON.parse(bytes);
      if (ended_at == null) continue;
      check(typeof ended_at === "string" && Number.isFinite(Date.parse(ended_at)));
      result[hash(basename(project) + "/" + basename(run))] = hash(bytes);
    }
  }
  return result;
}
main(import.meta.url, (mode, data, file) => {
  check(data && (mode === "record" || (mode === "check" && file)));
  const current = snapshot(data);
  if (mode === "record") return current;
  const original = json(file);
  check(original && typeof original === "object" && !Array.isArray(original));
  const changed = Object.entries(original).filter(([key, digest]) => {
    check(/^[a-f0-9]{64}$/.test(key) && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
    return current[key] !== digest;
  }).length;
  if (changed) process.exitCode = 1;
  return { unchanged: changed === 0, changed, checked: Object.keys(original).length };
});
