---
name: verify
description: Run the project's verification (typecheck, then npm test) and get a structured result with a real exit code and an evidence file. Use it whenever you must report which checks ran.
---

Run `node .agents/skills/verify/verify.mjs` from the project root. Do not summarise its output yourself.

It prints one JSON object: `status` (`passed`, `failed` or `unverified`), `exitCode`, `durationMs`, `command`, and `evidence` (a file under `.evidence/`). Its own exit code is the command's exit code (`2` when the command could not run or timed out). `command` is the step that decided the result: `npm run typecheck` (run first when the project has it) or `npm test`.

In your final response, quote `status`, `exitCode` and `evidence` as printed. `unverified` is not a pass. The script installs nothing and writes only under `.evidence/`.
