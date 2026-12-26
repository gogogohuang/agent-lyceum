import { it, expect } from "vitest";
import { inventory, reconcile } from "../skills/lyceum/scripts/epic.mjs";
const head = "a".repeat(40);
const issue = (number: number, children: unknown[] = []) => ({ number, body: "- [ ] feature\n- [x] tests", children });
const root = issue(1, [issue(2, [issue(4)]), issue(3)]);
function evidence(tree = root) {
  return {
    issues: inventory(tree).map(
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
it("counts a removed subtree as unknown with or without old evidence", () => {
  const current = issue(1, [issue(3)]);
  const e = evidence(current);
  for (const packets of [[], evidence().issues.slice(1, 3)]) {
    const r = reconcile(root, current, { issues: [...e.issues, ...packets] }, head);
    expect(r.issues.slice(2)).toMatchObject([
      { number: 2, parent: 1, counts: { unknown: 2 } },
      { number: 4, parent: 2, counts: { unknown: 2 } },
    ]);
    expect(r.counts).toEqual({ total: 8, pass: 4, fail: 0, unknown: 4 });
    expect(r.complete).toBe(false);
  }
});
it.each([
  { number: 1, current: { ...root, body: "" } },
  { number: 2, current: issue(1, [{ number: 2, children: [issue(4)] }, issue(3)]) },
])("keeps prior criteria unknown when #$number has no body", ({ number, current }) => {
  const e = evidence();
  const index = number - 1;
  e.issues[index].version = inventory(current)[index].version;
  const r = reconcile(root, current, e, head);
  expect(r.issues[index]).toMatchObject({
    number,
    criteria: [
      { id: "AC1", condition: "feature", verdict: "unknown" },
      { id: "AC2", condition: "tests", verdict: "unknown" },
    ],
  });
  const unknown = number === 2 ? 4 : 2; // #4 depends on #2.
  expect(r.counts).toEqual({ total: 8, pass: 8 - unknown, fail: 0, unknown });
  expect(r.complete).toBe(false);
});
it("requires fresh evidence for a reparented child and counts it once", () => {
  const current = issue(1, [issue(2), issue(3, [issue(4)])]);
  const e = evidence(current);
  for (const check of e.issues[3].checks)
    Object.assign(check, { dependencyVersions: { 2: e.issues[1].version, 3: e.issues[2].version } });
  const r = reconcile(root, current, e, head);
  expect(r.issues[3]).toMatchObject({ number: 4, parent: 3, change: "changed" });
  expect(r.counts.total).toBe(8);
  expect(r.complete).toBe(true);
  e.issues[3] = evidence().issues[2];
  expect(reconcile(root, current, e, head).counts.unknown).toBe(2);
});
it("requires each dependent check to cite the changed prerequisite even after its own evidence is fresh", () => {
  const current = issue(1, [issue(2, [issue(4)]), { ...issue(3), title: "revised" }]);
  const e = evidence(current);
  const checks = e.issues[2].checks;
  Object.assign(checks[0], { dependencyVersions: { 3: evidence().issues[3].version } });
  const stale = reconcile(root, current, e, head);
  expect(stale.issues[2]).toMatchObject({ number: 4, counts: { unknown: 2 } });
  expect(stale.counts).toEqual({ total: 8, pass: 6, fail: 0, unknown: 2 });
  const dependencyVersions = { 3: e.issues[3].version };
  Object.assign(checks[0], { dependencyVersions });
  expect(reconcile(root, current, e, head).counts.unknown).toBe(1);
  Object.assign(checks[1], { dependencyVersions });
  expect(reconcile(root, current, e, head).complete).toBe(true);
});
it("requires the changed version through an unchanged intermediate dependency", () => {
  const current = issue(1, [issue(2, [issue(4)]), { ...issue(3), title: "revised" }]);
  const e = evidence(current);
  e.issues[2].dependencies = [2];
  e.issues[1].dependencies = [3];
  const dependencyVersions = { 3: e.issues[3].version };
  for (const check of e.issues[1].checks) Object.assign(check, { dependencyVersions });
  const stale = reconcile(root, current, e, head);
  expect(stale.issues[2]).toMatchObject({ number: 4, counts: { unknown: 2 } });
  expect(stale.counts.pass).toBe(6);
  for (const check of e.issues[2].checks) Object.assign(check, { dependencyVersions });
  expect(reconcile(root, current, e, head).complete).toBe(true);
});
it("does not resolve a dependency against a retained missing ticket", () => {
  const current = issue(1, [issue(2, [issue(4)])]);
  const r = reconcile(root, current, evidence(current), head);
  expect(r.issues[2]).toMatchObject({ number: 4, dependencies: [2, 3], counts: { unknown: 2 } });
  expect(r.counts).toMatchObject({ total: 8, unknown: 4 });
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
it.each(["未驗證", "缺證", "已過期", "已失效", "missing", "Stale", " expired "])(
  "does not accept the placeholder %j as evidence",
  (placeholder) => {
    const e = evidence();
    e.issues[0].checks[0].result = placeholder;
    const r = reconcile(root, root, e, head);
    expect(r.counts).toEqual({ total: 8, pass: 7, fail: 0, unknown: 1 });
    expect(r.complete).toBe(false);
  },
);
it("keeps a declared gap visible instead of passing the row, until it is cleared", () => {
  const e = evidence(),
    check = Object.assign(e.issues[0].checks[0], { gap: "log-1 expired" });
  const r = reconcile(root, root, e, head);
  expect(r.counts).toEqual({ total: 8, pass: 7, fail: 0, unknown: 1 });
  expect(r.gaps).toEqual(["#1 AC1 log-1 expired"]);
  expect(r.complete).toBe(false);
  check.verdict = "fail";
  expect(reconcile(root, root, e, head).counts).toMatchObject({ fail: 1, unknown: 0 });
  Object.assign(check, { verdict: "pass", gap: null });
  expect(reconcile(root, root, e, head).complete).toBe(true);
});
it("blocks completion when additional criteria are not a list", () => {
  const e = evidence();
  Object.assign(e.issues[0], { additional: { id: "X1", condition: "extra requirement" } });
  const r = reconcile(root, root, e, head);
  expect(r.gaps).toEqual(["#1 invalid additional criterion"]);
  expect(r.complete).toBe(false);
});
it("does not pass duplicate ticket packets or evidence from an older ticket version", () => {
  const e = evidence();
  e.issues.push(e.issues[0]);
  const duplicate = reconcile(root, root, e, head);
  expect(duplicate.counts).toEqual({ total: 8, pass: 6, fail: 0, unknown: 2 });
  expect(duplicate.complete).toBe(false);
  const edited = { ...root, body: root.body + "\n\nnew constraint" };
  const stale = reconcile(root, edited, evidence(), head);
  expect(stale.counts).toEqual({ total: 8, pass: 6, fail: 0, unknown: 2 });
  expect(stale.complete).toBe(false);
});
it("rechecks each final revision,fails on one wrong result and passes after correction", () => {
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
