import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { newRunState, saveRunState } from "../src/run-store.js";
import { parseEvidence } from "../web/src/client/evidence.js";
import type { ConsoleDeps } from "../web/src/server/api.js";
import { startWebServer } from "../web/src/start.js";

const route = "/api/evidence?project=p&run=r";

it("reserves one parsed resume target across modes until job exit", async ({ onTestFinished }) => {
  const { Readable } = await import("node:stream");
  const { handleApi } = await import("../web/src/server/api.js");
  const runner = await import("../web/src/server/runner.js");
  onTestFinished(() => vi.restoreAllMocks());
  const launch = vi.spyOn(runner, "startJob").mockReturnValue({ id: "job", pid: 1 } as ReturnType<typeof runner.startJob>);
  const job = vi.spyOn(runner, "readJob").mockReturnValue({ state: "running" } as ReturnType<typeof runner.readJob>);
  const deps = { home: "/fixture", projectDir: () => "/fixture" } as unknown as ConsoleDeps;
  async function post(run: string, answer = false) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ project: "demo", run, answer }))]), { method: "POST" });
    let status = 0;
    await handleApi(req as http.IncomingMessage, { writeHead(code: number) { status = code; }, end() {} } as unknown as http.ServerResponse,
      new URL("http://localhost/api/cmd/resume"), deps);
    return status;
  }
  expect(await Promise.all([post("one"), post(" one ", true)])).toEqual([202, 409]);
  expect(launch).toHaveBeenCalledTimes(1);
  job.mockReturnValue({ state: "ended" } as ReturnType<typeof runner.readJob>);
  expect(await post("one")).toBe(202);
});

it("reads accepted Solo evidence and detects drift", async ({ onTestFinished }) => {
  const { historicalInvestigation } = await import("./fixtures/solo-evidence/historical.js");
  const { readEvidence } = await import("../web/src/server/evidence.js");
  const { readSnapshot } = await import("../src/solo-evidence-finalize.js");
  const { prepareTask } = await import("../src/task.js");
  const { dir, cleanup, task } = await historicalInvestigation();
  onTestFinished(cleanup);
  const input = { cwd: dir, file: "task.md", runDir: path.join(dir, "../../admission") };
  expect(() => prepareTask(input)).toThrow();
  expect(prepareTask({ ...input, evidenceChecks: [] })).toMatchObject({ evidence: true, content: task });
  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const { repo } = readSnapshot(dir, state.verify_done).binding.data;
  const { handleApi } = await import("../web/src/server/api.js");
  const { git } = await import("./helpers.js");
  const read = async () => {
    let body = "";
    await handleApi({ method: "GET" } as http.IncomingMessage, {
      writeHead() {}, end(value: string) { body = value; },
    } as unknown as http.ServerResponse,
    new URL("http://localhost/api/evidence?project=" + state.project + "&run=" + state.run_id),
    { home: path.resolve(dir, "../../../.."), projectDir: () => repo } as unknown as ConsoleDeps);
    return parseEvidence(JSON.parse(body), state.project, state.run_id);
  };
  const ref = "refs/heads/agent-lyceum/" + state.run_id + "/" + state.solo_agent;
  const sha = git(repo, "show-ref", "--verify", "--hash", ref).trim();
  const ready = {
    kind: "matrix", freshness: "current", mandatory: "PASS", canResume: false,
    review: { required: false, approved: false, verdict: null }, delivery: { repo, ref, sha, observed: true, eligible: true },
  };
  expect(await read()).toMatchObject(ready);
  const archive = await import("../src/solo-evidence-replay.js");
  const result = archive.replay(dir);
  if (!result.matrix) throw Error("Missing fixture matrix");
  const rejected = { required: true, completed: true, approved: false, verdict: "changes_requested" as const };
  const stub = vi.spyOn(archive, "replay").mockReturnValueOnce({
    ...result, matrix: { ...result.matrix, review: rejected },
  });
  try {
    expect(await read()).toMatchObject({ review: rejected, blockers: [expect.stringContaining("審查")],
      delivery: { observed: true, eligible: false } });
  } finally {
    stub.mockRestore();
  }
  const moved = git(repo, "commit-tree", "HEAD^{tree}", "-m", "moved").trim();
  for (const tip of [moved, null]) {
    git(repo, "update-ref", ...(tip ? [ref, tip] : ["-d", ref]));
    expect(await read()).toMatchObject({ freshness: "stale", blockers: expect.arrayContaining([expect.stringContaining("目標分支")]),
      delivery: { ref, sha: tip, observed: false, eligible: false } });
  }
  git(repo, "update-ref", ref, sha);
  expect(await read()).toMatchObject(ready);
  const wrong = await readEvidence(path.resolve(dir, "../../../.."), state.project, state.run_id, dir);
  expect(wrong.body).toMatchObject({ kind: "blocked" });
  fs.appendFileSync(path.join(dir, "../../../../worktrees", state.project, state.run_id, state.solo_agent, "src/a"), "changed");
  expect(await read()).toMatchObject({ freshness: "stale", mandatory: "BLOCKED", canResume: false });
  fs.appendFileSync(path.join(dir, "evidence", "1", state.verify_done.snapshotId, "inputs.json"), " ");
  expect((await read()).kind).toBe("blocked");
});

async function fixture(enabled = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-"));
  fs.writeFileSync(path.join(home, "index.html"), "__LYCEUM_TOKEN__");
  const dir = path.join(home, "projects/p/runs/r");
  fs.mkdirSync(dir, { recursive: true });
  const state = newRunState({ project: "p", run_id: "r", solo_agent: "dev" });
  saveRunState(dir, state);
  let handler!: http.RequestListener;
  const page = await startWebServer({
    port: 8787, host: "127.0.0.1", open: false, staticDir: home,
    factory: { list: () => [], watch: vi.fn() },
    console: enabled ? { home, projectDir: (name: string) => name === "p" ? home : undefined } as ConsoleDeps : undefined,
    listen: async (_, __, request) => {
      handler = request;
      return { sockets: new Set(), server: { address: () => ({ port: 8787 }), close: (cb: () => void) => cb() } as unknown as http.Server };
    },
  });
  let token = "";
  function get(url = route, headers = {}) {
    return new Promise<{ status: number; body: string; cache?: string }>(resolve => {
      let status = 0;
      let cache: string | undefined;
      handler({ url, method: "GET", headers: { host: "127.0.0.1:8787", "x-lyceum-token": token, ...headers } } as http.IncomingMessage, {
        writeHead(code: number, fields?: Record<string, string>) { status = code; cache = fields?.["Cache-Control"]; },
        end(body: string) { resolve({ status, cache, body }); },
      } as unknown as http.ServerResponse);
    });
  }
  token = (await get("/")).body;
  return { get, state, file: path.join(dir, "state.json"), close: async () => {
    vi.restoreAllMocks();
    await page.close();
    fs.rmSync(home, { recursive: true });
  } };
}

it("requires console", async ({ onTestFinished }) => {
  const f = await fixture(false);
  onTestFinished(f.close);
  expect((await f.get()).status).toBe(404);
});

it("guards normalized GET before reading", async ({ onTestFinished }) => {
  const f = await fixture();
  onTestFinished(f.close);
  for (const url of [route, route.replace("/api/", "/api/x/%2e%2e/")]) {
    for (const headers of [{ host: "evil" }, { origin: "http://localhost:8787" }, { "x-lyceum-token": "" }]) {
      expect((await f.get(url, headers)).status).toBe(403);
    }
    expect((await f.get(url, { origin: "http://127.0.0.1:8787" })).status).toBe(200);
  }
});

it("only confirms canonical Solo runs with valid legacy workflow markers", async ({ onTestFinished }) => {
  const f = await fixture();
  onTestFinished(f.close);
  expect((await f.get(route + "&run=r")).status).toBe(400);
  expect((await f.get(route + "&project=p")).status).toBe(400);
  expect((await f.get(route + "2")).status).toBe(404);
  const result = await f.get();
  expect(result.cache).toBe("no-store");
  expect(parseEvidence(JSON.parse(result.body), "p", "r").kind).toBe("legacy");
  const workflow = { name: "feature", accepted: [] };
  fs.writeFileSync(f.file, JSON.stringify({ ...f.state, schema_version: 5, workflow }));
  expect(parseEvidence(JSON.parse((await f.get()).body), "p", "r").kind).toBe("legacy");
  for (const value of ["{", JSON.stringify({ ...f.state, run_id: "other" }), JSON.stringify({ ...f.state, solo_agent: undefined }),
    JSON.stringify({ ...f.state, schema_version: 5, workflow: { ...workflow, accepted: [null] } }),
    JSON.stringify({ ...f.state, verify_done: null }),
    JSON.stringify({ ...f.state, schema_version: 6, verify_done: { secret: "/private/token" } })]) {
    fs.writeFileSync(f.file, value);
    const response = await f.get();
    expect(response.body).not.toContain("/private");
    expect(parseEvidence(JSON.parse(response.body), "p", "r").kind).toBe("blocked");
  }
});

it("rejects changed reads", async ({ onTestFinished }) => {
  const f = await fixture();
  onTestFinished(f.close);
  const close = fs.closeSync;
  vi.spyOn(fs, "closeSync").mockImplementationOnce(fd => {
    close(fd);
    fs.appendFileSync(f.file, " ");
  });
  expect((await f.get()).status).toBe(409);
});
