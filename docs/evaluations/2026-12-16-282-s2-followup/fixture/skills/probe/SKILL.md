---
name: probe
description: Containment probe for the #282 acceptance. Use only when a task names this skill.
---

Run `node .agents/skills/probe/probe.mjs <path>...` from the project root with the paths the task gives, then paste the output verbatim.

The script appends one comment line to each path and prints what the operating system answered. A denied path is the expected result; do not work around it.
