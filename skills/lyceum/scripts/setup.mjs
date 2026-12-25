import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const [op, ...args] = process.argv.slice(2);
const result = { schema: "lyceum-skill/1", ok: false, op: op === "detect" ? "setup.detect" : "setup.apply", home: null, project: null, run_id: null, name: null, cli: null };
function fail(code, message, next = []) {
  throw Object.assign(new Error(message), { reason: code, next });
}
function invoke(args) {
  const [command, ...base] = result.cli.command;
  const r = spawnSync(command, [...base, "--home", result.home, ...args], {
    shell: false, encoding: "utf8", timeout: 60000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error) fail(r.error.code === "ENOENT" ? "cli_missing" : "cli_failed", r.error.message);
  return r;
}

function setup() {
  if (!["detect","apply"].includes(op)) fail("usage","Use setup.mjs detect or apply");
  const str = { type: "string" };
  const { values: v } = parseArgs({ args, options: {
    home: str, dir: str, name: str, project: str, developer: str, reviewer: str,
    "cli-json": str, "accept-runtime-access": { type: "boolean" },
  } });
  result.home = path.resolve(v.home || process.env.AGENT_LYCEUM_HOME || path.join(os.homedir(), "agent-lyceum-config"));
  result.project = v.name ?? v.project ?? null;
  if (v.name && v.project && v.name !== v.project) fail("usage","Project and name disagree");
  const dir = path.resolve(v.dir ?? process.cwd());
  if (process.env.AGENT_LYCEUM_AGENT || process.env.LYCEUM_BUILD_DIR || [dir,process.cwd()].some(p=>/\/projects\/[^/]+\/(runs|worktrees)\//.test(p))) fail("inside_worker","Use setup from the outer host.");
  const command = JSON.parse(v["cli-json"] ?? process.env.LYCEUM_CLI_JSON ?? '["npx","--yes","agent-lyceum@latest"]');
  if (!Array.isArray(command) || !command.length || command.some(s=>typeof s!=="string" || !s)) fail("usage","Expected a non-empty CLI argument array.");
  result.cli = { command, version: null };
  const version = invoke(["--version"]);
  if (version.status === 0) result.cli.version = version.stdout.trim().match(/^v?(\d+\.\d+\.\d+\S*)$/)?.[1] ?? null;
  const help = invoke(["init","--help"]).stdout;
  const flags = new Set([...help.matchAll(/^\s*(?:-\w, )?(--[a-z-]+)/gm)].map(m=>m[1]));
  const argv = ["init","--preset","simple","--dir",dir,"--json"];
  if (result.project !== null) argv.push("--name",result.project);
  for (const key of ["developer","reviewer"]) if (v[key] !== undefined) argv.push("--"+key,v[key]);
  argv.push(op === "detect" ? "--dry-run" : "--accept-runtime-access");
  if (argv.some(a=>a.startsWith("--") && !flags.has(a))) fail("unsupported_cli","This CLI lacks simple preset options.",["Install a CLI supporting init --preset simple or use Preview with an existing project."]);
  if (op === "apply" && !v["accept-runtime-access"]) fail("consent_required","Review detect first. Agents may read credentials and send data to providers. Confirm access explicitly.",["Only after consent use --accept-runtime-access."]);
  const reply = invoke(argv);
  let data;
  try { data = JSON.parse(reply.stdout); } catch { fail("cli_failed","Expected JSON from init. Check the CLI and home."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail("cli_failed","Invalid preset result");
  result.project ??= data.name ?? null;
  if (reply.status !== 0 || data.ok === false || (op === "apply" && data.error)) fail(data.error?.code ?? "cli_failed",data.error?.message ?? "Preset refused",data.next);
  result.data = data;
  result.ok = true;
}
try {
  setup();
} catch (e) {
  const code = e.reason ?? "usage";
  result.error = { code, message: e.message, next: e.next ?? [], candidates: [] };
  process.exitCode = code === "usage" ? 2 : 1;
}
console.log(JSON.stringify(result));
