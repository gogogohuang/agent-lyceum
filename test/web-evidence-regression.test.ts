import { parseEvidence } from "../web/src/client/evidence.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEvidenceController, type EvidenceState } from "../web/src/client/evidence-controller.js";
const legacy = { version: 1, project: "p", run: "r", kind: "legacy" };
const blocked = {
  ...legacy, kind: "blocked", blockers: ["missing"], canResume: false, canReverify: true,
};
const digest = "a".repeat(64);
const sourceSha = "b".repeat(40);
const row = {
  id: "A", label: "結果", kind: "ac", required: true, bindingId: digest,
  method: "observation", expected: "ok", actual: "ok", status: "PASS", ref: "report:1",
};
const event = { seq: 1, stage: "verify", status: "PASS", rowIds: ["A"] };
const matrix = {
  ...blocked, kind: "matrix", blockers: [], freshness: "current", snapshotId: digest,
  epoch: 1, bindingId: digest, sourceSha, scope: ["src"], requirementsDigest: digest,
  dependenciesDigest: digest, environmentDigest: digest, fixturesDigest: digest,
  taskOutcome: "completed", mandatory: "PASS",
  review: { required: true, completed: true, verdict: "pass", approved: true },
  delivery: { repo: "p", ref: "refs/heads/main", sha: sourceSha, observed: true, eligible: true },
  timeline: [event, { ...event, seq: 2, rowIds: [] }],
  rows: [row, { ...row, id: "B", kind: "check", method: "command", checkId: "B" }],
};
const stale = {
  ...matrix, freshness: "stale", mandatory: "BLOCKED", blockers: ["changed"],
  review: { ...matrix.review, approved: false }, delivery: { ...matrix.delivery, eligible: false },
};

const request = vi.fn<typeof fetch>();
const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "token" }) });
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { actual: "ok", ref: "report:1" },
  { actual: "ok", ref: null },
  { actual: null, ref: "report:1" },
])("rejects partial check placeholders without checkId %j", details => {
  const missing = {
    ...row, id: "B", kind: "check", method: "command", status: "BLOCKED",
    reason: "Missing evidence", expected: null, actual: null, ref: null,
  };
  const control = {
    ...matrix, mandatory: "BLOCKED", blockers: ["B: missing"],
    delivery: stale.delivery, rows: [row, missing],
  };
  expect(parseEvidence(control, "p", "r")).toStrictEqual(control);
  const partial = { ...control, rows: [row, { ...missing, ...details }] };
  expect(() => parseEvidence(partial, "p", "r")).toThrow();
});

function defer() {
  let resolve!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  return (value: unknown) => resolve(Response.json(value));
}

const loading = { project: "p", run: "r", loading: true, error: null, current: null, history: null };
const ready = { ...loading, loading: false, current: matrix, history: matrix };
const refreshing = { ...loading, history: matrix };

async function start() {
  const states: EvidenceState[] = [];
  const controller = createEvidenceController(state => states.push(state));
  request.mockResolvedValueOnce(Response.json(matrix));
  controller.start("p", "r");
  await flush();
  expect(states).toStrictEqual([loading, ready]);
  expect(request).toHaveBeenCalledTimes(1);
  states.length = 0;
  return { controller, states };
}

it("keeps published history through slow invalidation and a coalesced reconnect", async () => {
  const { controller, states } = await start();
  const slow = defer();
  const latest = defer();
  controller.invalidate("p");
  await vi.advanceTimersByTimeAsync(9000);
  controller.invalidate();
  controller.invalidate("p");
  expect(states).toStrictEqual([refreshing]);
  expect(request).toHaveBeenCalledTimes(2);
  slow({ ...matrix, epoch: 2, snapshotId: "c".repeat(64) });
  await flush();
  expect(states).toStrictEqual([refreshing, refreshing]);
  expect(request).toHaveBeenCalledTimes(3);
  latest(stale);
  await flush();
  expect(states).toStrictEqual([refreshing, refreshing, { ...loading, loading: false, history: stale }]);
  expect(request).toHaveBeenCalledTimes(3);
  controller.dispose();
});

it("stops after offline failure until explicit refresh, even on reconnect", async () => {
  const { controller, states } = await start();
  request.mockRejectedValueOnce(Error("offline"));
  controller.invalidate();
  await flush();
  controller.invalidate();
  await vi.advanceTimersByTimeAsync(20000);
  const offline = { ...refreshing, loading: false, error: "offline" };
  expect(states).toStrictEqual([refreshing, offline]);
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce(Response.json(matrix));
  controller.refresh();
  await flush();
  expect(states).toStrictEqual([refreshing, offline, refreshing, ready]);
  expect(request).toHaveBeenCalledTimes(3);
  controller.dispose();
});

it("clears history but retains 403 across projects with the same run name", async () => {
  const { controller, states } = await start();
  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  controller.invalidate();
  await flush();
  controller.start("other", "r");
  controller.refresh();
  controller.invalidate("other");
  await vi.advanceTimersByTimeAsync(20000);
  expect(states).toStrictEqual([
    refreshing, { ...refreshing, loading: false, error: 403 },
    { ...loading, project: "other", loading: false, error: 403 },
  ]);
  expect(request).toHaveBeenCalledTimes(2);
  controller.dispose();
});

it.each([false, true])("ignores late success after disposal (queued=%s)", async queued => {
  const { controller, states } = await start();
  const late = defer();
  controller.invalidate();
  if (queued) controller.invalidate();
  controller.dispose();
  expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  late(matrix);
  await vi.advanceTimersByTimeAsync(20000);
  expect(states).toStrictEqual([refreshing]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
