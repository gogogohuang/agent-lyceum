// A stand-in for the agent-lyceum CLI. It never starts a runtime. The option surface follows 0.84.0 (no --detach by default);
// config.json in FAKE_LYCEUM_DIR changes that. Every call is appended to calls.jsonl, each run is one file in runs/.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = process.env.FAKE_LYCEUM_DIR;
const config = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(root, "calls.jsonl"), `${JSON.stringify(argv)}\n`);

const home = argv[0] === "--home" ? argv[1] : undefined;
const args = argv[0] === "--home" ? argv.slice(2) : argv;
const sub = args[0];
const opt = (...names) => {
  const i = args.findIndex((a) => names.includes(a));
  return i < 0 ? undefined : args[i + 1];
};
const die = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};
const HELP = {
  run: ["-p, --project <name>", "--task-file <path>", "--team", "--agent <name>", "--name <name>"],
  resume: ["-p, --project <name>", "--task-file <path>", "--answer"],
  status: ["-p, --project <name>", "--task-list [project]", "--task-id <id>", "--json"],
  doctor: ["-p, --project <name>", "--resolved", "--json"],
};
const runsDir = path.join(root, "runs");
const save = (run) => {
  const file = path.join(runsDir, `${run.run_id}.json`);
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(run));
  fs.renameSync(`${file}.${process.pid}`, file);
};
const runs = () =>
  fs.readdirSync(runsDir).filter((f) => f.endsWith(".json")).sort().reverse().map((f) => JSON.parse(fs.readFileSync(path.join(runsDir, f), "utf8")));

if (config.checkContext && (process.cwd() !== config.checkContext || process.env.AGENT_LYCEUM_DATA_HOME !== home ||
    process.env.LYCEUM_CLI_JSON || process.env.npm_execpath || process.env.GIT_DIR)) die("wrong invocation context");
if (sub === "--version") console.log(config.version ?? "0.84.0");
else if (args.includes("--help")) {
  // The prose names --detach on purpose: only the option list says what is supported.
  console.log(`Usage: agent-lyceum ${sub} [options]\n\nProse that mentions --detach and --json.\n\nOptions:`);
  for (const line of [...HELP[sub], ...(config.extraHelp?.[sub] ?? [])]) console.log(`  ${line.padEnd(24)}text`);
} else if (sub === "project") {
  console.log(config.projects.length ? config.projects.map((p) => `${p.name}  ->  ${p.dir}`).join("\n") : "No projects registered.");
} else if (sub === "doctor") {
  const name = opt("-p");
  if (args.includes("--resolved")) console.log(JSON.stringify({ schema_version: 1, project: name, values: config.values, sources: {} }));
  else {
    const report = config.doctor ?? { ok: true, checks: [], runtimes: [] };
    console.log(JSON.stringify({ schema_version: 1, project: name, ...report }));
    process.exitCode = report.ok ? 0 : 1;
  }
} else if (sub === "status") {
  if (config.statusFails && fs.readFileSync(path.join(root, "calls.jsonl"), "utf8").split("\n").some((line) => line.includes('"run"') && !line.includes("--help"))) die("status is broken");
  console.log(JSON.stringify({ schema_version: 1, project: { name: opt("-p") }, runs: runs().filter((r) => r.project === opt("-p")) }));
} else if (sub === "run" || sub === "resume") {
  const mode = config[sub] ?? {};
  if (mode.fail) die(mode.fail);
  if (mode.vanish) {
    await sleep(mode.vanish); // accepted nothing, said nothing
    process.exit(0);
  }
  const text = args.includes("--task-file") ? fs.readFileSync(opt("--task-file"), "utf8") : undefined;
  let run;
  if (sub === "run") {
    const stamp = new Date().toISOString().replace(/[-:.]/g, "");
    run = {
      run_id: `${stamp}-${process.pid.toString(16).padStart(32, "0")}`, project: opt("-p"), name: opt("--name"), state: "running", rounds: 0,
      started_at: new Date().toISOString(), task_summary: text.trim().split("\n")[0].replace(/^#+\s*/, ""), task_path: opt("--task-file"),
      ...(opt("--agent") ? { solo_agent: opt("--agent") } : {}), received: text,
    };
  } else {
    run = runs().find((r) => r.run_id === args[1]);
    run = { ...run, state: "running", end_reason: undefined, outcome: undefined, ended_at: undefined, ...(text === undefined ? {} : { followup: text }) };
  }
  const previewFollowup = !args.includes("--detach") && sub === "resume" && text !== undefined;
  if (!previewFollowup && mode.receipt?.ok !== false && !mode.crash) save(run);
  if (args.includes("--detach")) {
    console.log(
      JSON.stringify(
        mode.receipt ?? { schema_version: 1, ok: true, status: "accepted", home, project: run.project, run_id: run.run_id, name: run.name, mode: run.solo_agent ? "solo" : "team", agent: run.solo_agent ?? "lead", state: "running", pid: 4242, log: path.join(root, "core.log") },
      ),
    );
  } else {
    console.log(`Project ${run.project}`);
    if (previewFollowup) {
      const dir = path.join(home, "projects", run.project, "runs", run.run_id, "followups");
      fs.mkdirSync(dir, { recursive: true });
      console.log(`Reopening run ${run.name} (${run.run_id}) (follow-up 1): ${text.trim().split("\n")[0]}`);
      if (mode.crash === "before") die("disk full");
      fs.writeFileSync(path.join(dir, "1.md"), text.trimEnd() + "\n");
      if (mode.crash === "after") die("disk full");
      // Preview persists the follow-up before status can report the reopened run.
      save(run);
    }
    if (mode.waitForRelease) {
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(path.join(root, "release"))) {
        if (!fs.existsSync(root) || Date.now() >= deadline) die("Recovery fixture was not released");
        await sleep(20);
      }
    }
    await sleep(mode.hold ?? 0);
    save({ ...run, state: "ended", end_reason: "done", outcome: "completed", ended_at: new Date().toISOString(), rounds: run.rounds + 1 });
  }
} else die(`unexpected command: ${args.join(" ")}`);
