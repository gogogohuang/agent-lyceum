import { it, expect } from "vitest";
import { inventory, reconcile } from "../skills/lyceum/scripts/epic.mjs";
const head = "a".repeat(40);
const issue = (number: number, children: unknown[] = []) => ({ number, body: "- [ ] feature\n- [x] tests", children });
const root = issue(1, [issue(2, [issue(4)]), issue(3)]);
function evidence() {
  return {
    issues: inventory(root).map(
      (i: { number: number; version: string; criteria: { id: string; condition: string }[] }) => ({
        number: i.number,
        version: i.version,
        dependencies: i.number === 4 ? [2, 3] : [],
        scopeConfirmed: true,
        checks: i.criteria.map((c) => ({
          ...c,
          head,
          verdict: "pass",
          diff: head,
          source: "log-1",
          method: "node check",
          result: "exit 0",
          review: "accepted R1",
        })),
      }),
    ),
  };
}
it("reconciles every ticket including nested children exactly once", () => {
  const r = reconcile(root, root, evidence(), head);
  expect(r.issues.map((i: { number: number; parent: number | null }) => [i.number, i.parent])).toEqual([
    [1, null],
    [2, 1],
    [4, 2],
    [3, 1],
  ]);
  expect(r.complete).toBe(true);
  expect(r.counts).toEqual({ total: 8, pass: 8, fail: 0, unknown: 0 });
});
it("retains missing tickets and detects changed scope, absent criteria or duplicate IDs", () => {
  const e = evidence();
  e.issues.splice(2, 1);
  expect(reconcile(root, root, e, head).counts.unknown).toBe(2);
  expect(reconcile(root, issue(1, [issue(2)]), e, head).complete).toBe(false);
  expect(reconcile(root, issue(1, [issue(2), issue(3), issue(5)]), e, head).complete).toBe(false);
  expect(reconcile(root, { ...root, body: "" }, evidence(), head).complete).toBe(false);
  const d = evidence();
  d.issues[0].checks.push(d.issues[0].checks[0]);
  expect(reconcile(root, root, d, head).counts).toMatchObject({ total: 8, unknown: 1 });
  expect(() => inventory(issue(1, [issue(1)]))).toThrow();
});
it("rechecks each final revision, fails on one wrong result and passes after correction", () => {
  const e = evidence(),
    check = e.issues[1].checks[0];
  check.verdict = "fail";
  expect(reconcile(root, root, e, head).counts).toMatchObject({ fail: 1, pass: 7 });
  check.verdict = "pass";
  check.source = "";
  expect(reconcile(root, root, e, head).counts.unknown).toBe(1);
  check.source = "log-2";
  check.head = "b".repeat(40);
  expect(reconcile(root, root, e, head).complete).toBe(false);
  check.head = head;
  expect(reconcile(root, root, e, head).complete).toBe(true);
});
