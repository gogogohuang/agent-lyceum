import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS } from "../web/src/commands.js";
import { projectTidyJobs, listJobs, readJob, runShort, startJob, type CliLauncher } from "../web/src/server/runner.js";

let dir: string;
let cli: CliLauncher;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-runner-"));
  const fake = path.join(dir, "fake-cli.mjs");
  fs.writeFileSync(
    fake,
    [
      "const args = process.argv.slice(2);",
      "if (args.includes('SLOW')) await new Promise((r) => setTimeout(r, 300));",
      "if (args.includes('HANG')) await new Promise((r) => setTimeout(r, 60000));",
      "process.stdout.write(JSON.stringify({ args, cwd: process.cwd() }));",
      "process.stderr.write('err-line');",
      "if (args.includes('FAIL')) process.exit(3);",
    ].join("\n"),
  );
  cli = { execPath: process.execPath, args: [fake] };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const until = async (fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting");
};

describe("runShort", () => {
  it("passes --home first and argv verbatim, in the given cwd", async () => {
    const r = await runShort(cli, "/h", ["run", "--", "a b; c"], { cwd: dir, timeoutMs: 5000 });
    expect(r.exit).toBe(0);
    const out = JSON.parse(r.stdout) as { args: string[]; cwd: string };
    expect(out.args).toEqual(["--home", "/h", "run", "--", "a b; c"]);
    expect(fs.realpathSync(out.cwd)).toBe(fs.realpathSync(dir));
    expect(r.stderr).toBe("err-line");
  });
  it("reports the exit code", async () => {
    expect((await runShort(cli, "/h", ["FAIL"], { cwd: dir, timeoutMs: 5000 })).exit).toBe(3);
  });
  it("kills a command that runs too long", async () => {
    const r = await runShort(cli, "/h", ["HANG"], { cwd: dir, timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.exit).not.toBe(0);
  });
  it("resolves and leaves no process behind when the CLI ignores SIGTERM and a grandchild holds the pipes", async () => {
    const pidFile = path.join(dir, "gc.pid");
    const stubborn = path.join(dir, "stubborn.mjs");
    fs.writeFileSync(
      stubborn,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        `const gc = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setTimeout(()=>{},60000)"], { stdio: 'inherit' });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
    );
    // The pid file is written after the SIGTERM handler is installed; start the clock only once the child is ready.
    const t0 = Date.now();
    const pending = runShort({ execPath: process.execPath, args: [stubborn] }, "/h", [], { cwd: dir, timeoutMs: 1500 });
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", 1200);
    const r = await pending;
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5500);
    const gc = Number(fs.readFileSync(pidFile, "utf8"));
    await until(() => {
      try {
        process.kill(gc, 0);
        return false;
      } catch {
        return true;
      }
    });
  });
  it("a missing executable is a result, not a throw", async () => {
    const r = await runShort({ execPath: path.join(dir, "nope"), args: [] }, "/h", [], { cwd: dir, timeoutMs: 1000 });
    expect(r.exit).toBeNull();
    expect(r.stderr).not.toBe("");
  });
});

describe("startJob", () => {
  it("returns at once, writes out.log and exit.json, and is listed", async () => {
    const jobsDir = path.join(dir, "web-jobs");
    const t0 = Date.now();
    const job = startJob(cli, "/h", jobsDir, "run", ["run", "SLOW"], dir);
    expect(Date.now() - t0).toBeLessThan(250);
    expect(job.pid).toBeGreaterThan(0);
    await until(() => readJob(jobsDir, job.id)?.state === "ended");
    const view = readJob(jobsDir, job.id);
    expect(view?.exit).toBe(0);
    expect(view?.command).toBe("run");
    expect(view?.tail).toContain('"SLOW"');
    expect(listJobs(jobsDir).map((j) => j.id)).toEqual([job.id]);
  });
  it("resume goes through the given launcher, keeping the run id and a hostile follow-up verbatim", async () => {
    const jobsDir = path.join(dir, "web-jobs");
    const run = "20261110-fix-it";
    const followup = "--help; echo sentinel && \"雙引號\" '單引號' $(x) `y` $HOME %PATH% \\ | > *\n第二行 😀";
    const argv = COMMANDS.resume.argv({ project: "web", run, followup });
    // Packaged: just the script. Dev: loader flags before the script.
    for (const args of [cli.args, ["--no-warnings", ...cli.args]]) {
      const job = startJob({ execPath: cli.execPath, args }, "/h", jobsDir, "resume", argv, dir);
      await until(() => readJob(jobsDir, job.id)?.state === "ended");
      const spec = JSON.parse(fs.readFileSync(path.join(jobsDir, job.id, "spec.json"), "utf8")) as { execPath: string; args: string[] };
      expect(spec.execPath).toBe(cli.execPath);
      expect(spec.args.slice(0, args.length)).toEqual(args);
      const view = readJob(jobsDir, job.id);
      expect(view?.exit).toBe(0);
      const out = JSON.parse((view?.tail ?? "").replace(/err-line$/, "")) as { args: string[] };
      expect(out.args).toEqual(["--home", "/h", "resume", "-p", "web", "--", run, followup]);
    }
  });
  it("records a failing exit code", async () => {
    const jobsDir = path.join(dir, "web-jobs");
    const job = startJob(cli, "/h", jobsDir, "run", ["FAIL"], dir);
    await until(() => readJob(jobsDir, job.id)?.state === "ended");
    expect(readJob(jobsDir, job.id)?.exit).toBe(3);
  });
  it("a job whose process is gone and left no exit record is lost", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "old-1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "old-1", "job.json"), JSON.stringify({ id: "old-1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:00.000Z", pid: 2147483646 }));
    expect(readJob(jobsDir, "old-1")?.state).toBe("lost");
  });
  it("rejects ids that could leave the jobs directory", () => {
    expect(readJob(path.join(dir, "web-jobs"), "../x")).toBeUndefined();
    expect(readJob(path.join(dir, "web-jobs"), "a/b")).toBeUndefined();
  });
  it("skips job records without a started_at", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "bad1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "bad1", "job.json"), JSON.stringify({ id: "bad1", command: "run", pid: 0 }));
    fs.mkdirSync(path.join(jobsDir, "ok1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "ok1", "job.json"), JSON.stringify({ id: "ok1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:01.000Z", pid: 0 }));
    expect(listJobs(jobsDir).map((j) => j.id)).toEqual(["ok1"]);
  });
  it("lists newest first and caps the list", () => {
    const jobsDir = path.join(dir, "web-jobs");
    for (const [id, at] of [["a1", "2026-11-10T00:00:01.000Z"], ["b2", "2026-11-10T00:00:03.000Z"], ["c3", "2026-11-10T00:00:02.000Z"]] as const) {
      fs.mkdirSync(path.join(jobsDir, id), { recursive: true });
      fs.writeFileSync(path.join(jobsDir, id, "job.json"), JSON.stringify({ id, command: "run", argv: [], cwd: dir, started_at: at, pid: 0 }));
    }
    expect(listJobs(jobsDir).map((j) => j.id)).toEqual(["b2", "c3", "a1"]);
    expect(listJobs(jobsDir, 2).map((j) => j.id)).toEqual(["b2", "c3"]);
  });
  it("marks a log past the tail window as truncated and returns the last bytes", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "long1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "long1", "job.json"), JSON.stringify({ id: "long1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:00.000Z", pid: 0 }));
    fs.writeFileSync(path.join(jobsDir, "long1", "out.log"), `HEAD-PARTIAL${"x".repeat(20_000)}`);
    const view = readJob(jobsDir, "long1");
    expect(view?.truncated).toBe(true);
    expect(view?.tail.startsWith("HEAD")).toBe(false);
    expect(view?.tail.endsWith("x")).toBe(true);
    expect(Buffer.byteLength(view?.tail ?? "")).toBe(20_000);
  });
  it("a log of exactly the tail window is not truncated", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "cap1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "cap1", "job.json"), JSON.stringify({ id: "cap1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:00.000Z", pid: 0 }));
    fs.writeFileSync(path.join(jobsDir, "cap1", "out.log"), "y".repeat(20_000));
    const view = readJob(jobsDir, "cap1");
    expect(view?.truncated).toBe(false);
    expect(view?.tail).toBe("y".repeat(20_000));
  });
  it("a short log is not truncated", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "short1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "short1", "job.json"), JSON.stringify({ id: "short1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:00.000Z", pid: 0 }));
    fs.writeFileSync(path.join(jobsDir, "short1", "out.log"), "hi\n");
    const view = readJob(jobsDir, "short1");
    expect(view?.truncated).toBe(false);
    expect(view?.lineStart).toBe(true);
    expect(view?.byteStart).toBe(0);
    expect(view?.gaps).toEqual([]);
    expect(view?.tail).toBe("hi\n");
  });

  it("marks a cut that lands just after a newline, and leaves the tail bytes identical to the baseline window", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "edge1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "edge1", "job.json"), JSON.stringify({ id: "edge1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:00.000Z", pid: 0 }));
    const round = Buffer.from("[round 2/4] waking qa (codex)\ndiagnostic\n", "utf8");
    const body = Buffer.concat([round, Buffer.alloc(20_000 - round.length, 0x78)]);
    const file = Buffer.concat([Buffer.from("preamble\n", "utf8"), body]);
    fs.writeFileSync(path.join(jobsDir, "edge1", "out.log"), file);
    const view = readJob(jobsDir, "edge1");
    expect(view?.truncated).toBe(true);
    expect(view?.lineStart).toBe(true);
    expect(view?.tail).toBe(file.subarray(file.length - 20_000).toString("utf8"));
    expect(view?.tail.startsWith("[round 2/4]")).toBe(true);
    expect(view?.byteStart).toBe(file.length - 20_000);
    expect(view?.gaps).toEqual([]);
  });

  it("keeps the baseline decoding when the cut splits a multibyte character", () => {
    const jobsDir = path.join(dir, "web-jobs");
    fs.mkdirSync(path.join(jobsDir, "utf1"), { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "utf1", "job.json"), JSON.stringify({ id: "utf1", command: "run", argv: [], cwd: dir, started_at: "2026-11-10T00:00:00.000Z", pid: 0 }));
    const you = Buffer.from("你", "utf8");
    const rest = Buffer.from("\n[round 1/2] waking qa (claude)\n", "utf8");
    const window = Buffer.concat([you.subarray(2), rest, Buffer.alloc(20_000 - 1 - rest.length, 0x78)]);
    const file = Buffer.concat([Buffer.from("pre", "utf8"), you.subarray(0, 2), window]);
    fs.writeFileSync(path.join(jobsDir, "utf1", "out.log"), file);
    const view = readJob(jobsDir, "utf1");
    const baseline = file.subarray(file.length - 20_000).toString("utf8");
    expect(view?.tail).toBe(baseline);
    expect(view?.tail.startsWith("\uFFFD\n")).toBe(true);
    expect(view?.lineStart).toBe(false);
    expect(view?.truncated).toBe(true);
    expect(view?.byteStart).toBe(file.length - 20_000);
    expect(Buffer.byteLength(view?.tail ?? "")).not.toBe(20_000);
    expect(view?.gaps).toEqual([{ at: 0, source: 1 }]);
  });

  it("reports the same replacement positions as toString, including a cut through a character", () => {
    const jobsDir = path.join(dir, "web-jobs");
    const check = (id: string, body: Buffer, gaps: { at: number; source: number }[]) => {
      writeOut(jobsDir, dir, id, body);
      const view = readJob(jobsDir, id);
      if (!view) throw new Error(`missing ${id}`);
      const window = body.subarray(Math.max(0, body.length - 20_000));
      expect(view.tail).toBe(window.toString("utf8"));
      expect(view.gaps).toEqual(gaps);
      expect(view.gaps).toEqual(gapsMatchingUtf8(window));
    };
    check("lit", Buffer.from("\uFFFD".repeat(24)), []);
    check("cont", Buffer.alloc(6, 0x80), [0, 1, 2, 3, 4, 5].map((at) => ({ at, source: 1 })));
    check("broken", Buffer.from([0xe4, 0xbd, 0x41]), [{ at: 0, source: 2 }]);
    check("eof2", Buffer.from([0xe4, 0xbd]), [{ at: 0, source: 2 }]);
    check("eof4", Buffer.from([0xf0, 0x9f, 0x98]), []);
    check("over2", Buffer.from([0xc0, 0x80, 0xc1, 0xbf]), [0, 1, 2, 3].map((at) => ({ at, source: 1 })));
    check("over3", Buffer.from([0xe0, 0x80, 0x80]), [0, 1, 2].map((at) => ({ at, source: 1 })));
    check("over4", Buffer.from([0xf0, 0x80, 0x80, 0x80]), [0, 1, 2, 3].map((at) => ({ at, source: 1 })));
    check("surrogate", Buffer.from([0xed, 0xa0, 0x80]), [0, 1, 2].map((at) => ({ at, source: 1 })));
    check("range", Buffer.from([0xf4, 0x90, 0x80, 0x80, 0xf5, 0xff]), [0, 1, 2, 3, 4, 5].map((at) => ({ at, source: 1 })));
    const emoji = Buffer.concat([Buffer.from("😀"), Buffer.from([0x80])]);
    check("emoji", emoji, [{ at: 2, source: 1 }]);
    const endCut = Buffer.alloc(20_000, 0x61);
    endCut[19_998] = 0xe4;
    endCut[19_999] = 0xbd;
    check("endcut", endCut, [{ at: 19_998, source: 2 }]);
    const you = Buffer.from("你", "utf8");
    const mid = Buffer.concat([you.subarray(0, 1), Buffer.concat([you.subarray(1), Buffer.alloc(19_998, 0x62)])]);
    check("midcut", mid, [{ at: 0, source: 1 }, { at: 1, source: 1 }]);
    check("seeded", bytesFromSeed(0x41740006, 180), gapsMatchingUtf8(bytesFromSeed(0x41740006, 180)));
  });

  it("scans a dense replacement tail in one pass", () => {
    const jobsDir = path.join(dir, "web-jobs");
    const literal = Buffer.from("\uFFFD".repeat(6666));
    const hostile = Buffer.alloc(20_000, 0x80);
    writeOut(jobsDir, dir, "dense", literal);
    writeOut(jobsDir, dir, "bytes", hostile);
    const started = performance.now();
    const dense = readJob(jobsDir, "dense");
    const bytes = readJob(jobsDir, "bytes");
    const elapsed = performance.now() - started;
    expect(dense?.tail).toBe("\uFFFD".repeat(6666));
    expect(dense?.gaps).toEqual([]);
    expect(bytes?.tail).toBe("\uFFFD".repeat(20_000));
    expect(bytes?.gaps).toHaveLength(20_000);
    expect(bytes?.gaps[0]).toEqual({ at: 0, source: 1 });
    expect(bytes?.gaps[19_999]).toEqual({ at: 19_999, source: 1 });
    expect(elapsed).toBeLessThan(200);
  });
});

function writeOut(jobsDir: string, cwd: string, id: string, body: Buffer): void {
  fs.mkdirSync(path.join(jobsDir, id), { recursive: true });
  fs.writeFileSync(path.join(jobsDir, id, "job.json"), JSON.stringify({ id, command: "run", argv: [], cwd, started_at: "2026-11-10T00:00:00.000Z", pid: 0 }));
  fs.writeFileSync(path.join(jobsDir, id, "out.log"), body);
}

/** Largest prefix whose `toString("utf8")` equals the text through each U+FFFD. The slow oracle the single pass must match. */
function gapsMatchingUtf8(buf: Buffer): { at: number; source: number }[] {
  const text = buf.toString("utf8");
  const gaps: { at: number; source: number }[] = [];
  let b = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const width = cp > 0xffff ? 2 : 1;
    if (cp === 0xfffd) {
      const expectText = text.slice(0, i + width);
      let best = 0;
      for (let k = 1; b + k <= buf.length; k++) {
        if (buf.subarray(0, b + k).toString("utf8") === expectText) best = k;
        else if (best > 0) break;
      }
      if (best === 0) break;
      if (best !== Buffer.byteLength(text.slice(i, i + width))) gaps.push({ at: i, source: best });
      b += best;
    } else b += Buffer.byteLength(text.slice(i, i + width));
    i += width;
  }
  return gaps;
}

function bytesFromSeed(seed: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  let state = seed >>> 0;
  for (let i = 0; i < len; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = state & 0xff;
  }
  return buf;
}

it("keeps the latest project tidy across pages, excluding global tidy and commit runs", () => {
  let index = 0;
  function record(argv: string[], exit: number | null = 0) {
    const id = String(++index);
    const started_at = new Date(index * 1000).toISOString();
    const folder = path.join(dir, id);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "job.json"), JSON.stringify({ id, command: argv[0], argv, started_at, pid: process.pid }));
    if (exit !== null) fs.writeFileSync(path.join(folder, "exit.json"), JSON.stringify({ exit, ended_at: started_at }));
    return id;
  }
  record(["tidy", "-p", "one"]);
  const failed = record(["tidy", "-p", "one", "--agent", "lead"], 1);
  const running = record(["tidy", "-p", "two"], null);
  record(["tidy", "-p", "two"], 1);
  record(["tidy", "-p", "one", "--layer", "global"]);
  for (let i = 0; i < 51; i++) record(["run", "-p", "one", "--tidy"]);
  expect(projectTidyJobs(dir)).toMatchObject([{ id: running, state: "running" }, { id: failed, exit: 1 }]);
});
