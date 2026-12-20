# Native Codex first request · #349 AC5 / #344 S2C-0 A

Run from the checkout with Node 22.23.4, Git and Codex CLI 0.179.0 on macOS.
Use the same signed-in Codex file account for both arms. This makes a live
model request and prints a sanitized JSON report.

```sh
node docs/evaluations/349-codex/run.mjs
```

[run.mjs](run.mjs) creates a fresh ordinary Git repo with four literal files,
no Lyceum install or context configuration. The task explicitly targets
`api/retry.js`. The independent expectation follows its ancestor directories.
The fixed directory `~/.cache/lyceum-349-native` must be absent. Creation is
exclusive. The runner uses temporary HOME and CODEX_HOME, links the existing
auth.json for Codex, inherits only PATH, and removes the directory including
the link, sessions and native traces in finally. Never publish raw traces.
An abrupt kill can leave this private directory behind.

For #377, recreate this fixture at the same absolute repo root after cleanup.
Keep the file hashes, task, cwd, CLI, model slug, low effort, read-only sandbox,
never approval, ignored user config and login identical. Start a different
thread, keep tracing enabled and compare the two request inventories by source.
The A parser expects an unchanged user message. If B wraps it, verify that
envelope separately. Count additional copies separately even on confirmed
sources. No ctx-tool selection or injection took place in A.

## Recorded run

[Evidence](evidence.json) from 2026-12-20 UTC, Codex 0.179.0, gpt-6.3-astra.
The single inference completed before turn end with no tool operations.

| Rule | Expected | Complete copies | Result | Extra copies |
| --- | --- | ---: | --- | ---: |
| AGENTS.md | required at repo root | 1 | confirmed | 0 |
| api/AGENTS.md | required for target | 0 | missing | 0 |
| web/AGENTS.md | unrelated sibling | 0 | excluded | 0 |

Two required, one confirmed, one missing, zero unexpected, zero duplicates,
zero unknown. This measures exact full bodies in this client request only.
It cannot establish server-side transformations, immutable model weights,
semantic equivalents or compliance. The answer is ungraded.

## Evidence boundary

[trace.mjs](trace.mjs) uses CODEX_ROLLOUT_TRACE_ROOT on the same exec.
It matches the CLI thread to the schema 3 trace, checks sequence continuity,
a single turn and a single completed inference, then follows event 13's
request_payload to raw_payload:4 in payloads/000001.zst. It inspects the
response.create request itself. No inference from file reads, prepared
prompts, replies or a separate debug invocation is used.

Timeline tuples give sequence, Unix milliseconds and event type. Message
tuples give zero-based input and content indexes, role, UTF-8 byte length
and SHA-256. The root body occurs at input[5].content[0], UTF-16 offset 94.
The task hash matches input[6].content[0]. Thread, call and raw request
digests identify this run. Hashes allow comparison but cannot reconstruct
the discarded private payload. Reruns produce new IDs and timestamps.

The parser supports the observed single-shard request format. Unsupported
versions, failed runs, missing or truncated evidence, incremental requests,
ambiguous matches and unexpected event shapes yield unknown counts and a
nonzero exit. Setup errors can stop before a report exists. Never score
those runs as missing or as an improvement. Exit zero means usable evidence,
including a measured miss.
