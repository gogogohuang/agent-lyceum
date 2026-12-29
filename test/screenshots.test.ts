import fs from "node:fs";
import { PassThrough } from "node:stream";
import { renderPipe } from "../src/chromium-pipe.js";
import { inflateSync } from "node:zlib";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WakeInput } from "../src/adapters/types.js";
import { buildClaudeSettings } from "../src/adapters/claude.js";
import * as chromium from "../src/chromium.js";
import { diagnoseProject } from "../src/doctor.js";
import { newWorld, run, send } from "./instances-harness.js";
import { capturePage } from "../src/chromium.js";
import { outboxDir } from "../src/policy.js";
import { bindRunProject } from "../src/run-store.js";
import { screenshotDirectory, withScreenshots } from "../src/screenshots.js";
import { soloProject } from "../src/solo.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
const ok = { ok: true, text: "", exitCode: 0, timedOut: false };
// Only an opaque data document denied persistent storage paints this color.
const page = {
  html: `<p>Example</p><script>
    try { localStorage.getItem("test") } catch (e) {
      if (e.name === "SecurityError" && location.protocol === "data:" && location.origin === "null")
        document.documentElement.style.background = "#1864ac";
    }
  </script>`,
  width: 390, height: 844,
};
afterEach(() => { vi.restoreAllMocks(); env?.cleanup(); });

function wake(enabled = true, solo = false): WakeInput {
  env = makeEnv();
  if (enabled) env.editProjectYaml(y => y + "\nscreenshots: true\n");
  const base = env.project();
  const project = bindRunProject(solo ? soloProject(base, "fe-member") : base, path.join(base.paths.runs, "run1"), "run");
  const agent = project.agents["fe-member"]!;
  agent.runtime = "claude-code";
  const workDir = outboxDir(project, agent.name);
  fs.mkdirSync(workDir, { recursive: true });
  return { project, agent, workDir, systemPrompt: "", userPrompt: "", timeoutSec: 30 };
}

async function submit(input: WakeInput, data: unknown, capture: typeof capturePage, link?: string) {
  let reply: { png?: string; error?: string; unverified?: boolean } | undefined;
  await withScreenshots(input, async next => {
    const file = /rename a complete JSON file to (.*)-N.json/.exec(next.systemPrompt)![1]!;
    if (link) fs.symlinkSync(link, file + "-1.json");
    else fs.writeFileSync(file + "-1.json", JSON.stringify(data));
    const response = path.join(next.screenshotDir!, path.basename(file).slice(1) + "-1.json");
    await vi.waitFor(() => { reply = JSON.parse(fs.readFileSync(response, "utf8")); }, { timeout: 3000 });
    return ok;
  }, capture);
  return reply;
}

it.each([true, false])("provides evidence outside the checkout (solo=%s)", async solo => {
  const input = wake(true, solo);
  const original = buildClaudeSettings(input.project, input.agent);
  const capture = vi.fn(async () => Buffer.from("png"));
  const response = await submit(input, page, capture);
  expect(capture).toHaveBeenCalledWith(page, expect.any(AbortSignal), input.project);
  expect(response).toMatchObject({ width: 390, height: 844, agent: "fe-member" });
  const file = response!.png!;
  expect(fs.readFileSync(file, "utf8")).toBe("png");
  expect(path.dirname(file)).toBe(screenshotDirectory(input.project.run!.dir));
  expect(fs.readdirSync(env.repo)).toEqual([]);
  expect(buildClaudeSettings(input.project, input.agent)).toEqual(original);
  expect(original.sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
});

it.each(["default", "codex", "override"])("offers no capture for %s", async mode => {
  const input = wake(mode !== "default");
  if (mode === "codex") input.agent.runtime = "codex";
  if (mode === "override") input.policy = { allowDirs: [], allowFiles: [], deny: [], readDirs: [] };
  await withScreenshots(input, async next => { expect(next).toBe(input); return ok; });
  expect(screenshotDirectory(input.project.run!.dir)).toBeUndefined();
});

it.each([{ path: "../../outside" }, { executable: "/bin/sh" }, { args: ["--flag"] }, { width: 4097 }])("rejects %j before launch", async extra => {
  const capture = vi.fn();
  expect(await submit(wake(), { ...page, ...extra }, capture)).toMatchObject({ unverified: true });
  expect(capture).not.toHaveBeenCalled();
});

it("rejects links in either direction", async () => {
  const input = wake();
  const capture = vi.fn();
  const outside = path.join(env.root, "outside");
  fs.writeFileSync(outside, JSON.stringify(page));
  expect(await submit(input, page, capture, outside)).toMatchObject({ unverified: true });
  expect(capture).not.toHaveBeenCalled();
  const run = input.project.run!.dir;
  fs.renameSync(path.join(run, "screenshots"), path.join(run, "old"));
  fs.symlinkSync(env.repo, path.join(run, "screenshots"));
  await expect(withScreenshots(input, async () => ok)).rejects.toThrow("Unsafe screenshot directory");
});

it.each(["Chromium launch failed", "Chromium timed out", "Chromium not found"])("reports %s without evidence", async error => {
  expect(await submit(wake(), page, async () => { throw Error(error); })).toEqual({ unverified: true, error });
});

const liveChrome = process.env.LYCEUM_TEST_CHROMIUM === "1";
function checkRender(label: string, png: Buffer) {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([page.width, page.height]);
  expect(png[24]).toBe(8);
  expect([2, 6]).toContain(png[25]); // RGB or RGBA
  const chunks: Buffer[] = [];
  for (let i = 8; i + 12 <= png.length;) {
    const end = i + 12 + png.readUInt32BE(i);
    expect(end).toBeLessThanOrEqual(png.length);
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") chunks.push(png.subarray(i + 8, end - 4));
    i = end;
  }
  const size = (1 + page.width * (png[25] === 2 ? 3 : 4)) * page.height;
  const rows = inflateSync(Buffer.concat(chunks), { maxOutputLength: size });
  expect(rows.length).toBe(size);
  // The first pixel's predictor is zero for every PNG scanline filter.
  expect(rows.subarray(1, 4).toString("hex")).toBe("1864ac");
  console.log(`Chromium ${label} PASS: ${page.width}x${page.height} PNG, ${png.length} bytes, opaque data origin, storage denied, pixel #1864ac`);
}

it.runIf(liveChrome)("renders the issue data page on a macOS host", async () => {
  checkRender("data page", await capturePage(page));
}, 80000);

it("doctor probes only when enabled and reports an unavailable browser", async () => {
  env = makeEnv();
  const probe = vi.spyOn(chromium, "capturePage").mockRejectedValue(Error("Chromium not found"));
  const opts = { env: { PATH: env.root } };
  await diagnoseProject(env.project(), opts);
  expect(probe).not.toHaveBeenCalled();
  env.editProjectYaml(text => text + "\nscreenshots: true\n");
  const report = await diagnoseProject(env.project(), opts);
  expect(probe).toHaveBeenCalledOnce();
  expect(report.checks).toContainEqual({ subject: "screenshots", level: "warn", message: expect.stringContaining("Chromium not found") });
});

it.each([true, false])("routes a request during a real run session (solo=%s)", async solo => {
  const world = newWorld(project => {
    project.screenshots = true;
    project.agents["fe-member"]!.runtime = "claude-code";
  });
  env = world.env;
  const capture = liveChrome ? undefined : vi.spyOn(chromium, "capturePage").mockResolvedValue(Buffer.from("png"));
  let receipt = "";
  const result = await run(world, async ({ i, n, agent }) => {
    if (agent === "lead") {
      if (n === 1) send(i, "fe-member", "capture");
      else send(i, "lead", "finished", "done");
    } else {
      const file = /rename a complete JSON file to (.*)-N.json/.exec(i.systemPrompt)![1]!;
      fs.writeFileSync(file + "-1.json", JSON.stringify(page));
      receipt = path.join(i.screenshotDir!, path.basename(file).slice(1) + "-1.json");
      await vi.waitFor(() => expect(fs.existsSync(receipt)).toBe(true), { timeout: liveChrome ? 75000 : 3000 });
      send(i, "lead", "captured", solo ? "done" : "reply");
    }
    return ok;
  }, solo ? { soloAgent: "fe-member" } : { team: true });
  const response = JSON.parse(fs.readFileSync(receipt, "utf8"));
  expect(response.png, response.error).toBe(receipt.replace(/json$/, "png"));
  expect(fs.existsSync(response.png)).toBe(true);
  if (capture) expect(capture).toHaveBeenCalledOnce();
  expect(result.outcome, JSON.stringify(world.lines.slice(-5))).toBe("completed");
  expect(path.dirname(response.png)).toBe(screenshotDirectory(world.runDir));
  if (liveChrome) checkRender(solo ? "Solo" : "Team", fs.readFileSync(response.png));
}, 120000);

it.each([true, false])("matches the requested loader even when load precedes the navigation reply (%s)", async early => {
  const input = new PassThrough();
  const output = new PassThrough();
  const methods: string[] = [];
  const frameId = "frame";
  const loaderId = "loader";
  let loaded = false;
  const sendMessage = (message: unknown) => {
    const json = JSON.stringify(message);
    output.write(json.slice(0, 5));
    output.write(json.slice(5) + "\0");
  };
  input.on("data", chunk => {
    const { id, sessionId, method, params } = JSON.parse(chunk.toString().slice(0, -1));
    methods.push(method);
    let result: unknown = {};
    if (method === "Target.createTarget") result = { targetId: "target" };
    if (method === "Target.attachToTarget") result = { sessionId: "session" };
    if (method === "Page.navigate") {
      expect(params).toEqual({ url: "data:text/html;charset=utf-8;base64," + Buffer.from(page.html).toString("base64") });
      result = { frameId, loaderId };
    }
    if (method === "Page.captureScreenshot") {
      expect(loaded).toBe(true);
      result = { data: Buffer.from("response").toString("base64") };
    }
    if (!early || method !== "Page.navigate") sendMessage({ id, sessionId, result });
    if (method === "Page.navigate") {
      const load = (loaderId: string) => sendMessage({ sessionId, method: "Page.lifecycleEvent", params: { name: "load", frameId, loaderId } });
      load("stale");
      setImmediate(() => {
        loaded = true;
        load(loaderId);
        if (early) sendMessage({ id, sessionId, result });
      });
    }
  });
  const png = await renderPipe(input, output, page, () => {});
  expect(png.toString()).toBe("response");
  expect(methods).toEqual(["Target.createTarget", "Target.attachToTarget", "Emulation.setDeviceMetricsOverride",
    "Page.enable", "Page.setLifecycleEventsEnabled", "Page.navigate", "Page.captureScreenshot"]);
});

it("fails closed when the Chromium pipe ends before the first reply", async () => {
  const output = new PassThrough();
  output.end();
  await expect(renderPipe(new PassThrough(), output, page, () => {})).rejects.toThrow("Chromium pipe closed");
});
