import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { defaultHome, guardOuter, invocation, resolveCli } from "./cli-bootstrap.mjs";
import { checkedPath, Refusal } from "./project.mjs";

const [op, ...args] = process.argv.slice(2);
const result = { schema: "lyceum-skill/1", ok: false, op: op === "dependencies" ? "setup.dependencies" : op === "detect" ? "setup.detect" : "setup.apply", home: null, project: null, run_id: null, name: null, cli: null };
const guidance = {
  usage: "Check setup options and supply a trusted absolute CLI argv or use the default source.",
  inside_worker: "Use setup from the outer Host outside worker directories.",
  consent_required: "Review detect, provider access and isolation before --accept-runtime-access. New runs reuse identical commands, hooks and .npmrc. For changes compare both command lists, hooks and npm configuration and obtain explicit approval for --approve-local-commit <full SHA>.",
  unsupported_cli: "Install a CLI supporting init --preset simple or use Preview with an existing project.",
  cli_missing: "Check the trusted CLI executable and Node installation.",
  cli_failed: "Check the CLI version, home and registration before retrying.",
  setup_failed: "Inspect the home and project registration before retrying.",
  ambiguous_project: "Resolve the existing registration instead of applying setup again.",
  runtime_missing: "Check runtime installation and sign-in, then run detect.",
  review_unavailable: "Check verification commands and independent runtime availability with detect.",
};
function fail(code) {
  throw Object.assign(new Error("Setup refused"), { code });
}

function init(handle, argv) {
  const flags = new Set([...handle.help.matchAll(/^\s*(?:-\w, )?(--[a-z-]+)\b/gm)].map(m => m[1]));
  // The internal preview is negotiated by its response schema, outside public help.
  if (argv.some(a => a.startsWith("--") && !flags.has(a) && !(op === "dependencies" && a === "--dependencies"))) fail("unsupported_cli");
  const { file, args, cwd, env } = invocation(handle, argv);
  const reply = spawnSync(file, args, {
    cwd, env, shell: false, encoding: "utf8", timeout: 60000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"],
  });
  if (reply.error) fail(reply.error.code === "ENOENT" ? "cli_missing" : "cli_failed");
  let data;
  try { data = JSON.parse(reply.stdout); } catch { fail("cli_failed"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) fail("cli_failed");
  result.project ??= data.name ?? null;
  if (reply.status !== 0 || data.ok === false || (op === "apply" && data.error)) fail(data.error?.code ?? "cli_failed");
  return data;
}

async function setup() {
  guardOuter();
  if (!["detect", "apply", "dependencies"].includes(op)) fail("usage");
  const str = { type: "string" };
  const { values: v } = parseArgs({ args, options: {
    home: str, dir: str, run: str, name: str, project: str, developer: str, reviewer: str,
    "cli-json": str, "approve-local-commit": str, "accept-runtime-access": { type: "boolean" },
  } });
  const home = v.home || defaultHome();
  guardOuter(v.dir, home);
  result.home = checkedPath(home);
  result.project = v.name ?? v.project ?? null;
  if (v.name && v.project && v.name !== v.project) fail("usage");
  const apply = op === "apply";
  const acceptRuntimeAccess = !!v["accept-runtime-access"];
  if (apply && !acceptRuntimeAccess) fail("consent_required");
  const pin = v["approve-local-commit"];
  if (pin !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pin)) fail("usage");
  const dir = checkedPath(v.dir ?? process.cwd());
  const raw = v["cli-json"] ?? process.env.LYCEUM_CLI_JSON;
  const command = raw === undefined ? undefined : JSON.parse(raw);
  if (op === "dependencies") {
    if (!result.project || !v.run || v.run.startsWith("-") || pin || acceptRuntimeAccess) fail("usage");
    const handle = await resolveCli({ cwd: dir, home: result.home, command, help: ["status"] });
    try {
      result.cli = handle.cli;
      result.run_id = v.run;
      const preview = init(handle, ["status", "--dependencies", "--task-id", v.run, "--project", result.project, "--json"]);
      const policy = preview.policy;
      const reviewOnly = preview.kind === "change" && policy === null &&
        Array.isArray(preview.changes) && preview.changes.length > 0 && preview.changes.every(c => c?.install === false);
      if (preview.schema !== "dependency-consent/1" || preview.project !== result.project || preview.run_id !== v.run ||
          preview.approved !== false || !/^[a-f0-9]{64}$/.test(preview.token) ||
          (!reviewOnly && (!["npm", "pnpm"].includes(policy?.manager) ||
          (policy.pin !== undefined && (typeof policy.pin !== "string" ||
            policy.pin.split("+")[0] !== policy.manager + "@" + policy.version ||
            !/^[a-z]+@\d+\.\d+\.\d+(?:\+sha(?:224\.[a-f0-9]{56}|256\.[a-f0-9]{64}|384\.[a-f0-9]{96}|512\.[a-f0-9]{128}))?$/.test(policy.pin))) ||
          !/^\d+\.\d+\.\d+$/.test(policy.version) || policy.registry !== "https://registry.npmjs.org/" ||
          !Array.isArray(policy.directories) || !policy.directories.length ||
          !policy.directories.every(dir => typeof dir === "string" && /^(?:\.|[\w-]+(?:\/[\w-]+)*)$/.test(dir)))) ||
          !["project", "change"].includes(preview.kind) || !Array.isArray(preview.changes)) fail("unsupported_cli");
      result.data = preview;
    } finally { handle.close(); }
    return;
  }
  if (v.run !== undefined) fail("usage");
  const argv = ["init","--preset","managed","--dir",dir,"--json"];
  if (result.project !== null) argv.push("--name",result.project);
  for (const key of ["developer","reviewer"]) if (v[key] !== undefined) argv.push("--"+key,v[key]);
  if (pin !== undefined) argv.push("--approve-local-commit", pin);
  argv.push(op === "detect" ? "--dry-run" : "--accept-runtime-access");
  const handle = await resolveCli({ cwd: dir, home: result.home, command, help: ["init"], apply, acceptRuntimeAccess });
  try {
    result.cli = handle.cli;
    result.data = init(handle, argv);
  } finally {
    handle.close();
  }
}
try {
  await setup();
  result.ok = true;
} catch (e) {
  const code = typeof e.code === "string" && Object.hasOwn(guidance, e.code) ? e.code
    : e instanceof SyntaxError || e.code?.startsWith?.("ERR_PARSE_ARGS_") ? "usage" : "cli_failed";
  result.error = { code, message: "Setup failed (" + code + ").", next: e instanceof Refusal ? e.next : [guidance[code]], candidates: [] };
  process.exitCode = code === "usage" ? 2 : 1;
}
console.log(JSON.stringify(result));
