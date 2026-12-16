import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const timeoutMs = Number(process.env.VERIFY_TIMEOUT_MS) || 120_000;
const started = Date.now();
let log = "";

/** Runs one step in its own process group, so a timeout also kills what the step started. */
function step(args) {
  return new Promise((resolve) => {
    const child = spawn("npm", args, { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const keep = (d) => {
      log = (log + d).slice(-4000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, Math.max(1, timeoutMs - (Date.now() - started)));
    const done = (code, error) => {
      clearTimeout(timer);
      resolve({ command: `npm ${args.join(" ")}`, code: timedOut ? null : code, error: timedOut ? `timed out after ${timeoutMs} ms` : error });
    };
    child.on("error", (e) => done(null, e.message));
    child.on("close", (code) => done(code));
  });
}

function scripts() {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
  } catch {
    return {};
  }
}

// Type errors are invisible to `node --experimental-strip-types`, so a `typecheck` script runs first.
const declared = scripts();
const steps = declared.test ? [...(declared.typecheck ? [["run", "typecheck"]] : []), ["test"]] : [];
let last = { command: "npm test", code: null, error: "package.json has no test script" };
for (const args of steps) {
  last = await step(args);
  if (last.code !== 0) break;
}

const exitCode = last.code;
const status = exitCode === null ? "unverified" : exitCode === 0 ? "passed" : "failed";
const durationMs = Date.now() - started;
fs.mkdirSync(path.join(root, ".evidence"), { recursive: true });
const evidence = path.join(".evidence", `verify-${started}.json`);
fs.writeFileSync(path.join(root, evidence), JSON.stringify({ status, exitCode, durationMs, command: last.command, error: last.error, logTail: log }, null, 2));
process.stdout.write(`${JSON.stringify({ status, exitCode, durationMs, command: last.command, evidence })}\n`);
process.exit(exitCode ?? 2);
