// A stand-in for the `codex` CLI, as small as the fallback tests need: `codex exec ... -o <file> -` reads the prompt from stdin,
// writes the last message to <file> and prints JSON events.
//
// FAKE_FAIL=<kind>[:<times>]   fail like the real CLI does for that error kind (rate_limit | quota | network | auth | unknown | crash | timeout):
//                              the first <times> calls fail (counted in FAKE_FAIL_COUNT=<file>, required with <times>), then calls succeed; no <times> = always fail.
// FAKE_SCRIPT=<file.json>      { "calls": [ { fail?, result?, writes?, gitDenied?, mail? } ... ] }: call N (counted in <file>.count) does what entry N says.
//                              gitDenied: run a real `git add -A` while the shared .git/objects is read-only, as in the Codex sandbox;
//                              "{GIT_ERROR}" in a mail body becomes what git printed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.162.1 (fake)");
  process.exit(0);
}
// Capability probes must not consume scripted wakes.
if (args.includes("--help")) {
  console.log("codex exec [resume] --json --sandbox --config");
  process.exit(0);
}
const prompt = fs.readFileSync(0, "utf8");

// kind -> message of the final `turn.failed` event. auth is real captured output; the others follow the documented text. For network, the `error` event is the observed retry message; the final `turn.failed` text is composed, not captured.
const FAILURES = {
  auth: "unexpected status 401 Unauthorized: Incorrect API key provided: sk-bogus. You can find your API key at https://platform.openai.com/account/api-keys., url: https://api.openai.com/v1/responses, auth error: 401, auth error code: invalid_api_key",
  network: "Reconnecting... waiting for network (Connection failed: error sending request)",
  rate_limit: "exceeded retry limit, last status: 429 Too Many Requests",
  quota: "You've hit your usage limit. Upgrade to Pro or try again later.",
  unknown: "something unexpected happened",
};
const ev = (e) => console.log(JSON.stringify(e));
const lifetimeMs = (() => {
  const n = Number(process.env.FIXTURE_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000;
})();
const sleepForever = () => {
  const gc = spawn(process.execPath, ["-e", `setTimeout(() => process.exit(0), ${lifetimeMs}); setInterval(() => {}, 1000);`], { stdio: "inherit" });
  if (process.env.FAKE_MARKER) {
    // Renamed into place: a test waits for the file to exist and then reads it.
    fs.writeFileSync(`${process.env.FAKE_MARKER}.tmp`, JSON.stringify({ pid: process.pid, grandchild: gc.pid }));
    fs.renameSync(`${process.env.FAKE_MARKER}.tmp`, process.env.FAKE_MARKER);
  }
  setTimeout(() => process.exit(0), lifetimeMs);
  setInterval(() => {}, 1000);
};
const fail = (kind) => {
  if (kind === "crash") process.kill(process.pid, "SIGKILL");
  else if (kind === "timeout") sleepForever();
  else if (!FAILURES[kind]) {
    console.error(`fake codex: unknown FAKE_FAIL kind "${kind}"`);
    process.exit(2);
  } else {
    ev({ type: "thread.started", thread_id: "t" });
    ev({ type: "turn.started" });
    if (kind === "network") ev({ type: "error", message: FAILURES[kind] });
    ev({ type: "turn.failed", error: { message: kind === "network" ? "stream disconnected before completion: error sending request" : FAILURES[kind] } });
    process.exit(1);
  }
};
const succeed = (text = "ok") => {
  const out = args[args.indexOf("-o") + 1];
  if (out && args.includes("-o")) fs.writeFileSync(out, text);
  ev({ type: "thread.started", thread_id: "t" });
  ev({ type: "turn.completed", usage: { output_tokens: 1 } });
};

const deniedGitAdd = () => {
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  const objects = path.join(common, "objects");
  const dirs = [objects, ...fs.readdirSync(objects).map((d) => path.join(objects, d))].map((dir) => ({ dir, mode: fs.statSync(dir).mode }));
  for (const { dir } of dirs) fs.chmodSync(dir, 0o555);
  try {
    const r = spawnSync("git", ["add", "-A"], { encoding: "utf8" });
    if (r.status === 0) throw new Error("fake codex: git add was expected to be denied");
    return r.stderr.trim();
  } finally {
    for (const { dir, mode } of dirs) fs.chmodSync(dir, mode);
  }
};
const sendMail = (m, gitError) => {
  const key = "sandbox_workspace_write.writable_roots=";
  const roots = JSON.parse(args.find((a) => a.startsWith(key)).slice(key.length));
  const outbox = roots.find((d) => d.endsWith(path.join("outbox", process.env.AGENT_LYCEUM_AGENT)));
  const body = m.body.replaceAll("{GIT_ERROR}", gitError);
  fs.writeFileSync(path.join(outbox, `m${Date.now()}.md`), `---\ntype: ${m.type}\nsubject: r\noutcome: ${m.outcome}\n---\n\n${body}\n`);
};

const [failKind, failTimes] = (process.env.FAKE_FAIL ?? "").split(":");
let failing = Boolean(failKind);
if (failing && failTimes && !process.env.FAKE_FAIL_COUNT) {
  console.error("fake codex: FAKE_FAIL=<kind>:<times> needs FAKE_FAIL_COUNT=<file> to count calls");
  process.exit(2);
}
if (failing && failTimes && process.env.FAKE_FAIL_COUNT) {
  const countFile = process.env.FAKE_FAIL_COUNT;
  const seen = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
  fs.writeFileSync(countFile, String(seen + 1));
  failing = seen < Number(failTimes);
}
if (failing) fail(failKind);
else if (process.env.FAKE_SCRIPT) {
  const file = process.env.FAKE_SCRIPT;
  const countFile = `${file}.count`;
  const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
  fs.writeFileSync(countFile, String(n + 1));
  const step = JSON.parse(fs.readFileSync(file, "utf8")).calls[n];
  if (!step) {
    console.error(`fake codex: no scripted call #${n}`);
    process.exit(1);
  }
  if (step.fail) fail(step.fail);
  else {
    if (step.waitForRelease) {
      const until = Date.now()+30000;
      while (!fs.existsSync(file+".release") && Date.now()<until) await new Promise(resolve => setTimeout(resolve,25));
    }
    const target = /^Review target JSON: (.+)$/m.exec(prompt);
    if (target && step.result?.includes("REVIEW_VERDICT:")) {
      const data = JSON.parse(target[1]);
      data.checks = data.required.map(id => ({id,result:"pass",ref:"verify:1"}));
      data.findings = Array.from(step.result.matchAll(/^FINDING:/gm), () => "src/web/new.txt:1");
      step.result = step.result.replace("REVIEW_VERDICT:", `REVIEW_EVIDENCE: ${JSON.stringify(data)}\nREVIEW_VERDICT:`);
    }
    for (const [rel, content] of Object.entries(step.writes ?? {})) {
      fs.mkdirSync(path.dirname(path.resolve(rel)), { recursive: true });
      fs.writeFileSync(rel, content);
    }
    const gitError = step.gitDenied ? deniedGitAdd() : "";
    for (const m of step.mail ?? []) sendMail(m, gitError);
    succeed(step.result);
  }
} else succeed();
