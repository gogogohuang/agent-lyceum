# #347 AC0 — legacy context compatibility

Baseline commit `dc40fae97b1037331e86a18bf085af2caaeec60a` (#345). The test was run on
`727b2c0a4eedab78bb097abda2e39a12cb68ddd5`, which differs only in three documentation files.
The fixture, fixed invoker and expected observations are in `test/context-compat.test.ts`.
Use the same test file against the baseline when investigating drift. No intentional delivery changes.

From a clean checkout on Node 22 or 24 run

```sh
pnpm install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm --dir web build
pnpm run check:context-compat
```

The root prepare hook builds the CLI. Each pack check installs its own tarball outside the checkout
without the other package. PR CI already runs all Vitest files and both installed checks in
`.github/actions/check-node/action.yml`. Both npm workflows run the focused gate before publishing.
For an intentional difference, record the old and new observations, reason and regression test
in the change before editing the expectation.

| Flow | Observations for the same quartzsync task |
| --- | --- |
| Solo | Role, common rules and task remain at 0 and 4096 bytes. PR reference appears only at 4096. Own outbox writable, records excluded. |
| Team | Same budget split. Lead can write records. Other role text absent. |
| Resume | Follow-up reloads changed COMMON.md, then proceeds without it after removal. Role retained. Same budget and team grants. |
| Call | Global role and task, no project common text or writes. Missing AGENT.md rejects before another invocation. No dispatcher budget. |
| Review | Read-only pinned head and base, evidence tied to input digest, private plan absent. Companion review-context tests cover missing Skill, zero budget and runtime denial. |
| Tidy | Empty target skips. Task in memory index, both conflicting notes listed and preserved in the sole writable directory at zero budget. Tidy lists files for reading and does not inline every body. |

Companion context-budget and context-parity suites check required memory, retrieval ranking,
missing and unsafe roots. The invoker captures delivery and policy, not OS enforcement or model compliance.
As a negative control, replacing the dispatcher optional limit with null caused exactly the
three zero-budget Solo, Team and Resume cases to fail. Restoring it passed all nine matrix cases.
