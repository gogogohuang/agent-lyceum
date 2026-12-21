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

function setup() {
  const states: EvidenceState[] = [];
  const controller = createEvidenceController(state => states.push(state));
  controller.start("p", "r");
  return { ...controller, last: () => states.at(-1) };
}

it("revokes approval while refreshing and retains only history after offline failure", async () => {
  request.mockResolvedValueOnce(Response.json(matrix)).mockResolvedValueOnce(Response.json(stale))
    .mockRejectedValueOnce(Error());
  const c = setup();
  await flush();
  expect(c.last()).toMatchObject({ current: matrix });
  expect(request).toHaveBeenCalledWith("/api/evidence?project=p&run=r", expect.objectContaining({
    method: "GET", cache: "no-store", headers: expect.objectContaining({ "X-Lyceum-Token": "token" }),
  }));
  c.refresh();
  expect(c.last()?.current).toBeNull();
  await flush();
  expect(c.last()).toMatchObject({ current: null, history: stale });
  await vi.advanceTimersByTimeAsync(30000);
  expect(c.last()).toMatchObject({ current: null, history: stale, error: "offline" });
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([403, 404, 409])("stops on %i and requires reload for forbidden", async status => {
  request.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(Response.json(legacy));
  const c = setup();
  await flush();
  c.invalidate("p");
  await vi.advanceTimersByTimeAsync(20000);
  expect(c.last()).toMatchObject({ current: null, error: status });
  expect(request).toHaveBeenCalledTimes(1);
  c.refresh();
  await flush();
  expect(c.last()?.current).toEqual(status === 403 ? null : legacy);
});

function defer() {
  let resolve!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  return (value: unknown) => resolve(Response.json(value));
}

it("coalesces selected events and ignores unrelated projects during slow reads", async () => {
  const first = defer();
  const second = defer();
  const c = setup();
  c.invalidate("p");
  c.invalidate("p");
  expect(request).toHaveBeenCalledTimes(1);
  first(matrix);
  await flush();
  expect(c.last()?.current).toBeNull();
  c.invalidate("other");
  await vi.advanceTimersByTimeAsync(9000);
  second(legacy);
  await flush();
  expect(c.last()?.current).toEqual(legacy);
  expect(request).toHaveBeenCalledTimes(2);
});

it("aborts on hide, switch and dispose and ignores late data", async () => {
  const old = defer();
  const hidden = defer();
  const latest = defer();
  const c = setup();
  c.start("p", "new");
  c.setVisible(false);
  await vi.advanceTimersByTimeAsync(30000);
  expect(request).toHaveBeenCalledTimes(2);
  for (const [, init] of request.mock.calls) expect(init?.signal?.aborted).toBe(true);
  c.setVisible(true);
  latest({ ...legacy, run: "new" });
  await flush();
  old(matrix);
  hidden({ ...blocked, run: "new" });
  await flush();
  expect(c.last()?.current?.run).toBe("new");
  expect(c.last()?.current?.kind).toBe("legacy");
  c.dispose();
  await vi.advanceTimersByTimeAsync(20000);
  expect(request).toHaveBeenCalledTimes(3);
});

it("times out even when abort is ignored and rejects mismatched retries", async () => {
  const late = defer();
  request.mockResolvedValueOnce(Response.json({ ...legacy, run: "x" }));
  const c = setup();
  await vi.advanceTimersByTimeAsync(10000);
  late(matrix);
  await flush();
  expect(c.last()?.error).toBe("timeout");
  c.refresh();
  await flush();
  expect(c.last()).toMatchObject({ current: null, error: "invalid" });
});
