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
