import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { nextSkill } from "./next-skill.mjs";

const tags = execFileSync("git", ["tag", "--list", "skill-v*", "--sort=-v:refname"], { encoding:"utf8" })
  .split("\n").filter(t => /^skill-v\d+\.\d+\.\d+$/.test(t));
const source = readFileSync("skills/lyceum/VERSION", "utf8").trim();
const version = nextSkill(source, tags[0]?.slice(7) ?? null, process.argv[2]);
console.log(version);
