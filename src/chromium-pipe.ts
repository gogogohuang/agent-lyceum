import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { killTree, register, unregister } from "./process-runner.js";

// Chromium frames DevTools pipe messages with NUL. Only one host command
// is outstanding at a time. Never forward page events or errors to the caller.
async function* messages(output: Readable) {
  let parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of output as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(0, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      bytes += part.length;
      if (bytes > 34 * 1024 * 1024) throw new Error("Chromium response too large");
      parts.push(part);
      if (end < 0) break;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(Buffer.concat(parts).toString("utf8"));
      } catch {
        throw new Error("Invalid Chromium response");
      }
      parts = [];
      bytes = 0;
      yield message;
      start = end + 1;
    }
  }
  throw new Error("Chromium pipe closed");
}

type Page = { html: string; width: number; height: number };

export async function renderPipe(input: Writable, output: Readable, page: Page, stage: (name: string) => void) {
  const replies = messages(output);
  // A fast data document can finish loading before Page.navigate replies.
  const loaded = new Map<unknown, unknown>();
  function noteLoad(msg: Record<string, unknown>) {
    if (msg.method !== "Page.lifecycleEvent" || msg.sessionId !== sessionId) return;
    const event = msg.params as Record<string, unknown>;
    if (event.name !== "load") return;
    if (loaded.size >= 4096) throw new Error("Too many Chromium page loads");
    loaded.set(event.loaderId, event.frameId);
  }
  let id = 0;
  let sessionId: string | undefined;
  async function command(method: string, params: Record<string, unknown> = {}) {
    stage(method);
    input.write(JSON.stringify({ id: ++id, method, params, sessionId }) + "\0");
    for (;;) {
      const { value: msg } = await replies.next();
      if (!msg) throw new Error("Chromium pipe closed");
      noteLoad(msg);
      if (msg.id !== id || msg.sessionId !== sessionId) continue;
      if (!msg.result || typeof msg.result !== "object") throw new Error("Chromium failed at " + method);
      return msg.result as Record<string, unknown>;
    }
  }

  const { targetId } = await command("Target.createTarget", { url: "about:blank" });
  const session = await command("Target.attachToTarget", { targetId, flatten: true });
  if (typeof session.sessionId !== "string") throw new Error("Chromium failed to attach");
  sessionId = session.sessionId;
  await command("Emulation.setDeviceMetricsOverride", {
    width: page.width, height: page.height, deviceScaleFactor: 1, mobile: false,
  });
  await command("Page.enable");
  await command("Page.setLifecycleEventsEnabled", { enabled: true });
  const nav = await command("Page.navigate", {
    url: "data:text/html;charset=utf-8;base64," + Buffer.from(page.html).toString("base64"),
  });
  if (nav.errorText || !nav.loaderId) throw new Error("Chromium navigation failed");
  stage("page load");
  while (!loaded.has(nav.loaderId) || loaded.get(nav.loaderId) !== nav.frameId) {
    const { value: msg } = await replies.next();
    if (!msg) throw new Error("Chromium pipe closed");
    noteLoad(msg);
  }
  const { data } = await command("Page.captureScreenshot", { format: "png" });
  if (typeof data !== "string") throw new Error("Missing Chromium screenshot");
  return Buffer.from(data, "base64");
}

export async function runChromium(args: string[], cwd: string, page: Page, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const child = spawn("/usr/bin/sandbox-exec", args, {
    cwd, detached: true, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    env: { HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
  });
  const pid = child.pid;
  if (pid === undefined) {
    return new Promise<never>((_, reject) => child.once("error", reject));
  }
  register(pid);
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  let stage = "startup";
  let stderr = "";
  child.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(-2048); });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("Chromium timed out after 60s at " + stage)), 60000);
  const cancel = () => abort.abort(new Error("Chromium cancelled"));
  signal?.addEventListener("abort", cancel, { once: true });
  const failure = new Promise<never>((_, reject) => {
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
    child.once("error", reject);
    input.on("error", () => reject(new Error("Chromium pipe write failed at " + stage)));
  });
  try {
    return await Promise.race([failure, renderPipe(input, output, page, name => { stage = name; })]);
  } catch (error) {
    if (!abort.signal.aborted) {
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 100))]);
      if (child.exitCode !== null || child.signalCode) {
        throw new Error(`Chromium launch failed (exit ${child.exitCode ?? child.signalCode}) at ${stage}` +
          (stderr.includes("sandbox_apply") ? " sandbox_apply denied" : ""));
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    input.destroy();
    output.destroy();
    killTree(pid, "SIGKILL");
    unregister(pid);
    child.stderr?.destroy();
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 1000).unref())]);
  }
}
