// A stand-in for the agent-lyceum CLI: `node fake-cli.mjs <answers.json> <argv...>`.
// It appends every argv to `<answers.json>.log` and prints the answer of that kind of call. It never starts anything.
import fs from "node:fs";

const [file, ...argv] = process.argv.slice(2);
fs.appendFileSync(`${file}.log`, `${JSON.stringify(argv)}\n`);
const answers = JSON.parse(fs.readFileSync(file, "utf8"));

const args = argv[0] === "--home" ? argv.slice(2) : argv;
const has = (flag) => args.includes(flag);
const kind = (() => {
  if (has("--version")) return "version";
  if (has("--help")) return `help:${args.filter((a) => !a.startsWith("-")).join(" ")}`;
  if (args[0] === "status") return has("--task-list") ? "list" : has("--task-id") ? "show" : "status";
  if (args[0] === "review") return args[1];
  if (args[0] === "doctor") return has("--resolved") ? "resolved" : "doctor";
  return args[0];
})();
fs.appendFileSync(file + ".context", JSON.stringify({ cwd: process.cwd(), home: process.env.AGENT_LYCEUM_DATA_HOME, override: process.env.LYCEUM_CLI_JSON }) + "\n");
if (process.env.PAIR && ["doctor", "resolved"].includes(kind)) {
  fs.writeFileSync(file + "." + kind, "");
  const other = file + (kind === "doctor" ? ".resolved" : ".doctor");
  for (let i = 0; i < 100 && !fs.existsSync(other); i++) await new Promise(r => setTimeout(r, 10));
  if (!fs.existsSync(other)) process.exit(1);
}
const a = answers[kind];
if (!a) {
  process.stderr.write(`fake-cli: no answer for ${kind}\n`);
  process.exit(1);
}
// A submitted review changes what the gate says next.
if (a.afterSubmit) fs.writeFileSync(file, JSON.stringify({ ...answers, ...a.afterSubmit }));
if (a.stderr) process.stderr.write(a.stderr);
if (a.stdout !== undefined) process.stdout.write(typeof a.stdout === "string" ? a.stdout : `${JSON.stringify(a.stdout, null, 2)}\n`);
if (a.signal) process.kill(process.pid, a.signal);
else process.exitCode = a.code ?? 0;
