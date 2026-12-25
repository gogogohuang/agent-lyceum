import { invocation } from "./cli-bootstrap.mjs";
// Explicit read-only allowlist. Never pass free-form commands from a prompt to a shell.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { main, refuse, resolveProject } from "./project.mjs";
import path from "node:path";

const fields = {
  trend: ["window", "playbook"],
  changes: ["window", "playbook"],
  wakes: ["window", "run", "playbook"],
  context: ["window", "run", "playbook"],
  solo: ["window", "run", "playbook"],
  tasks: ["window", "run", "observations"],
  selection: ["cases"],
  replay: ["dir"],
  inventory: ["agent", "layer"],
  proposals: [],
  search: ["query"],
  get: ["handle"],
};
function required(name, value) {
  if (!value?.trim()) refuse("usage", "Provide --" + name);
  return value;
}
function file(name, value, cwd) {
  const absolute = path.resolve(cwd, required(name, value));
  const s = statSync(absolute, { throwIfNoEntry: false });
  if (!(name === "dir" ? s?.isDirectory() : s?.isFile())) refuse("missing_input", "Check --" + name);
  return absolute;
}
function command(key) {
  if (!process.env[key]) refuse("tool_unavailable", "Configure LYCEUM_CTX_CLI_JSON with the trusted absolute lyceum-ctx executable.");
  const args = JSON.parse(process.env[key]);
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === "string" && a.length && !a.includes("\0")) || !path.isAbsolute(args[0]))
    refuse("usage", "Check " + key);
  return args;
}
function invoke(cmd, args, cwd, { env, json = true, report = false } = {}) {
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error?.code === "ENOENT") refuse("tool_unavailable", "Install the requested CLI or check PATH.");
  if (r.error || r.status === null) refuse("query_failed", "Query did not finish. Coverage unknown.");
  let data;
  try {
    data = json ? JSON.parse(r.stdout) : r.stdout.trim();
  } catch {
    data = undefined;
  }
  if (r.status !== 0) {
    if (report && r.status === 1 && data?.status) return data;
    const details = r.stderr + " " + JSON.stringify(data?.diagnostics);
    if (/unauthorized|permission|denied|EACCES|EPERM|forbidden|unsafe/i.test(details))
      refuse("access_denied", "Source not authorized or inaccessible.");
    if (/ENOTFOUND|E404|not found.*executable|could not determine executable/i.test(details))
      refuse("tool_unavailable", "Check package availability.");
    refuse("query_failed", "Check inputs, source coverage and CLI capabilities. Result unknown.");
  }
  if (data === undefined) refuse("invalid_output", "CLI did not return usable JSON.");
  return data;
}

async function query(op, out, v) {
  try {
    return await readQuery(op, out, v);
  } catch (e) {
    if (e.code === "EACCES" || e.code === "EPERM") refuse("access_denied", "Input cannot be read.");
    if (e instanceof SyntaxError) refuse("usage", "Check LYCEUM_CTX_CLI_JSON.");
    throw e;
  }
}
async function readQuery(op, out, v) {
  if (v.window !== undefined && !/^[1-9]\d*$/.test(v.window)) refuse("usage", "Positive --window required.");
  if (v.run !== undefined && v.window !== undefined) refuse("usage", "Choose --window or --run.");
  if (op === "selection") v.cases = file("cases", v.cases, out.cwd);
  if (op === "replay") v.dir = file("dir", v.dir, out.cwd);
  if (v.observations !== undefined) v.observations = file("observations", v.observations, out.cwd);
  if (v.layer !== undefined && !["project", "global"].includes(v.layer)) refuse("usage", "Expected project or global.");
  const { dir: root } = await resolveProject(out, v.project);
  const name = out.project;
  const call = invocation(out.handle, []);
  const ly = (argv, opts) => invoke([call.file, ...call.args], argv, call.cwd, { ...opts, env: call.env });
  if (op === "inventory" || op === "proposals") {
    const layer = v.layer ?? "project";
    const argv =
      op === "inventory"
        ? [
            "tidy",
            "--dry-run",
            "--layer",
            layer,
            ...(v.agent !== undefined ? ["--agent=" + required("agent", v.agent)] : []),
          ]
        : ["proposals", "list"];
    return { layer, agent: v.agent ?? null, report: ly([...argv, "--project", name], { json: false }) };
  }
  if (op === "search" || op === "get") {
    const ctx = command("LYCEUM_CTX_CLI_JSON");
    const key = op === "search" ? "query" : "handle";
    const input = required(key, v[key]);
    if (op === "get") {
      if (!/^ctx1:[\w-]+:[\w-]+:[\w-]+$/.test(input)) refuse("usage", "Use a handle returned by search.");
      return invoke(ctx, ["get", "--max-bytes", "4096", "--", input], root, { env: call.env });
    }
    const info = invoke(ctx, ["inspect"], root, { env: call.env });
    const sources = info.sources
      .filter((s) => s.kind === "memory")
      .map(({ id, scope, status }) => ({ id, scope, status }));
    if (!sources.some((s) => s.status === "available"))
      refuse("not_covered", "No available memory sources in this repository.");
    const result = invoke(ctx, ["search", "--compact", "--", input], root, { env: call.env });
    const diagnostics = [...info.diagnostics, ...result.diagnostics];
    const partial = diagnostics.length > 0 || sources.some((s) => s.status !== "available");
    return {
      sources,
      diagnostics,
      matches: result.matches,
      coverage: partial ? "partial" : "configured",
      result: result.matches.length ? "matches" : partial ? "unknown" : "no_match",
    };
  }
  const flags =
    op === "replay"
      ? [v.dir]
      : [
          "--project",
          name,
          ...fields[op].flatMap((k) => (v[k] === undefined ? [] : ["--" + k + "=" + required(k, v[k])])),
        ];
  out.run_id = v.run ?? null;
  return ly(["eval", op, ...flags, "--json"], { report: op === "selection" || op === "replay" });
}
await main(
  "query",
  Object.fromEntries(
    Object.entries(fields).map(([op, names]) => [
      op,
      {
        options: Object.fromEntries(names.map((k) => [k, { type: "string" }])),
        action: (ctx, opts) => query(op, ctx, opts),
      },
    ]),
  ),
);
