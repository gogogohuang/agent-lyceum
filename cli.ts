#!/usr/bin/env node
// Keep the npm binary separate from the internal dispatcher, including on invalid input.
import fs from "node:fs";
import { manageSkill } from "./src/skill.js";

const [command, operation, ...rest] = process.argv.slice(2);
const help = `Usage: agent-lyceum skill <install|update|remove> [--host codex|claude]
       agent-lyceum --help | --version

Use the Lyceum Skill in Codex or Claude Code to start, continue or inspect tasks.
Install from a trusted directory with npx agent-lyceum@latest skill install.`;
if (!command || ["-h", "--help", "help"].includes(command) ||
    (command === "skill" && (!operation || ["-h", "--help"].includes(operation) || rest.includes("--help")))) {
  console.log(help);
} else if (["--version", "-V"].includes(command) && !operation) {
  const pkg = new URL(import.meta.url.endsWith(".ts") ? "./package.json" : "../package.json", import.meta.url);
  console.log(JSON.parse(fs.readFileSync(pkg, "utf8")).version);
} else if (command === "skill" && ["install", "update", "remove"].includes(operation!) &&
    (rest.length === 0 || (rest.length === 2 && rest[0] === "--host" && ["codex", "claude"].includes(rest[1]!)))) {
  try {
    manageSkill(operation!, { host: rest[1] });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
} else {
  console.error("Task commands moved to the Lyceum Skill. No action taken.\n" + help);
  process.exitCode = 2;
}
