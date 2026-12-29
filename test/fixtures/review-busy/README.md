# Solo review contention regression (#580)

Node 22.23.4, Vitest 4.1.12. Run `node_modules/.bin/vitest run test/review-busy.test.ts` against each revision with the same test file. Each test uses disposable Config, Data and a Git repository with separate result branches. The holder signals readiness from inside the fake reviewer and is released in `finally`. No historical data is required.

## Baseline a08334573130ff978a3631baf4ea44512360248f (exit 1)

```text
FAIL  test/review-busy.test.ts > recovers reviewer contention before round 1
FAIL  test/review-busy.test.ts > recovers reviewer contention before round 2
AssertionError: expected undefined to be 'retry' // Object.is equality
Tests  2 failed (2)
```

## Fixed working tree (exit 0, --reporter=verbose)

```text
✓ test/review-busy.test.ts > recovers reviewer contention before round 1
✓ test/review-busy.test.ts > recovers reviewer contention before round 2
Tests  2 passed (2)
```

| Case | Blocked gate | Recorded before release | Recorded after concurrent recovery |
| --- | --- | --- | --- |
| First round | no-entry | none | pass on H1 |
| After verified fix | wrong-version | changes_requested on H1 | changes_requested on H1, pass on H2 |

Both cases assert that B finishes normally, a second conflict consumes no round, only one recovery succeeds, the original result branch and verification remain unchanged, and the live gate accepts the current head only after the pass (AC1, AC2, AC4–6).

The CLI case in `test/review-resume.test.ts` constructs the #566 stage sequence with a synthetic call ID and PID, no binding and no round on the failed review end. It checks the existing run, direct-submit refusal, missing or inconsistent evidence, runtime policy, budget, base, head, verification, ledger and delivery (AC3–6). The busy cases in `test/lyceum-skill-{review,launch}.test.ts` check candidate guidance and consent for recovery without a follow-up (AC2, AC6).
