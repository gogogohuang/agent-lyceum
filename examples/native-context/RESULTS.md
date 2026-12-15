# Native context comparison

On 2026-12-15, Codex CLI 0.177.4 ran three tasks with `gpt-6.2-sol` and read-only shell permissions. Each arm used a fresh copy of the TS/React fixture and the same task and project prompt. The context arm added the workspace skill and an independently installed npm tarball. There was one run per task and arm.

| Task | Arm | Expected evidence | Answer | Verification reported | Tool calls | CLI calls | Command output bytes | CLI output bytes | Input tokens | Output tokens | Wall time |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Routine | Native | n/a | 2 | No | 1 | 0 | 1,257 | 0 | 30,386 | 88 | 7.266 s |
| Routine | Context | n/a | 2 | Yes | 1 | 0 | 1,257 | 0 | 30,492 | 106 | 6.880 s |
| Historical decision | Native | `retry-current.md` | `workspaceId` stays stable across retries | Yes | 3 | 0 | 1,995 | 0 | 61,573 | 275 | 13.276 s |
| Historical decision | Context | `retry-current.md` | `workspaceId` stays stable across retries | Yes | 6 | 2 | 4,321 | 1,674 | 63,687 | 349 | 14.945 s |
| IME failure | Native | `ime-shortcuts.md` | Suppress Enter when `isComposing` is true | Yes | 3 | 0 | 552 | 0 | 45,616 | 260 | 12.541 s |
| IME failure | Context | `ime-shortcuts.md` | Suppress Enter when `isComposing` is true | Yes | 6 | 2 | 3,274 | 1,648 | 63,191 | 364 | 16.993 s |

Both arms answered all three questions correctly and found both pieces of expected evidence. The native IME response contained a stray quote in its inline JavaScript example. The context arm loaded the skill and successfully called `search` and `get` on both historical lookups. It used neither on the routine question. The required project prompt was present in all six workspaces. The native arm omitted the verification report once.

The two retrieval tasks used more tool calls, output bytes, reported tokens and wall time with the context tool in this fixture. Both arms could directly read the small set of memory files. The context arm also explored the workspace on both retrieval tasks. These runs establish end-to-end operation and provide no measured efficiency or task success gain.

The fixed inputs and grader are in `evaluate.mjs`. Input and output tokens are the runtime totals from `turn.completed`. Command output bytes are UTF-8 bytes from completed command events, including any merged diagnostics. Direct CLI assertions in the repository test suite cover byte-for-byte required rule retention at a zero optional budget, rejected cross-scope handles, unsafe paths and unrelated queries.
