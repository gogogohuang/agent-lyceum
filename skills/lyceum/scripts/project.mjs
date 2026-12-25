#!/usr/bin/env node
// Which registered project does this directory belong to, and could a run start there? Read only: it never starts an agent.
// launch.mjs imports the shared parts (envelope, CLI calls, resolution) from here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_CLI = ["npx", "--yes", "agent-lyceum@latest"];
const QUERY_TIMEOUT_MS = 120_000;
const RUN_ID = String.raw`\d{8}T\d+Z-[0-9a-f]+`;
const WORKER_DIR = new RegExp(String.raw`/(?:projects/[^/]+/(?:runs|worktrees)|calls)/${RUN_ID}(?:/|$)`);

/** A refusal or failure: `code` is what callers act on, `next` what to do about it. `known` fills envelope fields (run_id, name). */
export class Refusal extends Error {
  constructor(code, message, { next = [], candidates = [], ...known } = {}) {
    super(message);
    Object.assign(this, { code, next, candidates, known });
  }
}
export function refuse(code, message, more) {
  throw new Refusal(code, message, more);
}

export const clip = (text, max = 1500) => (text.length > max ? `…${text.slice(-max)}` : text);
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const inside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

// ---- processes ----

/** Run a program with an argument array (never a shell) and collect its output. Rejects only when it cannot start or times out. */
export function exec(command, args, { cwd, env = process.env, timeout = QUERY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout).unref();
    child.once("close", () => clearTimeout(timer));
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === null) reject(new Error(`${command} was stopped by ${signal} (limit ${timeout} ms)`));
      else resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

/**
 * The environment for CLI calls. Without `npm_execpath`: a host that was itself started by npx passes it on, and a CLI that sees it
 * takes its parent for a launcher and cancels the run when that parent (this script) exits. npx sets it again when it is the launcher.
 */
export function cliEnv() {
  const { npm_execpath: _, ...env } = process.env;
  return env;
}

function parseCli(json) {
  if (!json) return DEFAULT_CLI;
  let value;
  try {
    value = JSON.parse(json);
  } catch {}
  if (!Array.isArray(value) || !value.length || value.some((v) => typeof v !== "string" || !v)) refuse("usage", "--cli-json / LYCEUM_CLI_JSON must be a JSON array of non-empty strings.");
  return value;
}

/** One CLI call, `--home` first. */
export async function cli(ctx, args) {
  const [command, ...base] = ctx.cli.command;
  try {
    return await exec(command, [...base, "--home", ctx.home, ...args], { cwd: ctx.cwd, env: cliEnv() });
  } catch (e) {
    return cliBroken(ctx, e);
  }
}
export function cliBroken(ctx, e) {
  if (e.code === "ENOENT") refuse("cli_missing", `Cannot start ${ctx.cli.command[0]}: not found.`, { next: ["Install Node.js 22 or newer (it brings npx), or see references/install.md."] });
  return refuse("cli_failed", e.message);
}
export async function cliJson(ctx, args) {
  const r = await cli(ctx, args);
  try {
    return JSON.parse(r.stdout);
  } catch {
    if (/is not registered in/.test(r.stderr)) refuse("not_registered", clip(r.stderr.trim()));
    return refuse("cli_failed", `\`${args.join(" ")}\` gave no JSON (exit ${r.code}): ${clip((r.stderr || r.stdout).trim())}`);
  }
}

/** The options a subcommand lists in its --help. Only the option list counts: the prose may name options of other commands. */
export async function supported(ctx, sub) {
  const { stdout } = await cli(ctx, [sub, "--help"]);
  const list = stdout.split(/^Options:$/m)[1] ?? "";
  return new Set([...list.matchAll(/^ {1,4}(?:-\w, )?(--[a-z][a-z-]*)/gm)].map((m) => m[1]));
}
export async function requireOptions(ctx, sub, options) {
  const has = await supported(ctx, sub);
  const missing = options.filter((o) => !has.has(o));
  if (missing.length) refuse("unsupported_cli", `This agent-lyceum (${ctx.cli.version ?? "version unknown"}) has no ${missing.join(", ")} for \`${sub}\`.`, { next: ["Use agent-lyceum 0.84.0 or newer."] });
  return has;
}

/** Walk up from the CLI's real file to the package.json of agent-lyceum. */
function packageVersion(file) {
  try {
    for (let dir = path.dirname(fs.realpathSync(file)), up; ; dir = up) {
      const manifest = path.join(dir, "package.json");
      if (fs.existsSync(manifest)) {
        const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
        if (pkg.name === "agent-lyceum") return pkg.version ?? null;
      }
      up = path.dirname(dir);
      if (up === dir) return null;
    }
  } catch {
    return null;
  }
}
const onPath = (name) => (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, name)).find((f) => fs.existsSync(f));

/** 0.84.0 has no --version, so fall back to the package that holds the CLI. `null` when it cannot be told; it never blocks the work. */
async function cliVersion(ctx) {
  const [command, ...base] = ctx.cli.command;
  try {
    const r = await exec(command, [...base, "--home", ctx.home, "--version"], { cwd: ctx.cwd, env: cliEnv() });
    const version = /^v?(\d+\.\d+\.\d+\S*)\s*$/.exec(r.stdout)?.[1];
    if (r.code === 0 && version) return version;
    const at = base.findIndex((a) => /^agent-lyceum(@.+)?$/.test(a));
    if (path.basename(command) === "npx" && at >= 0) {
      const probe = [...base.slice(0, at), "--package", base[at], "--", "node", fileURLToPath(import.meta.url), "cli-package-version"];
      return JSON.parse((await exec(command, probe, { cwd: ctx.cwd, env: cliEnv() })).stdout).data.version;
    }
  } catch (e) {
    if (e.code === "ENOENT") cliBroken(ctx, e);
    return null;
  }
  const file = ctx.cli.command.findLast((a) => path.isAbsolute(a) && fs.existsSync(a)) ?? onPath(path.basename(command));
  return file ? packageVersion(file) : null;
}

// ---- resolution ----

async function gitInfo(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX)$/.test(k)));
  try {
    const r = await exec("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { env });
    const [top, common] = r.stdout.trim().split("\n");
    return r.code === 0 && common ? { top: real(top), common: real(common) } : null;
  } catch {
    return null;
  }
}

async function listProjects(ctx) {
  const r = await cli(ctx, ["project"]);
  if (r.code !== 0) refuse("cli_failed", `Cannot list the projects of ${ctx.home}: ${clip((r.stderr || r.stdout).trim())}`);
  return [...r.stdout.matchAll(/^(\S+) {2}-> {2}(.+)$/gm)].map((m) => ({ project: m[1], dir: m[2] }));
}

/** Cross-check the directory, its git repo, the registered paths and the named project. Exactly one project, or a refusal with candidates. */
export async function resolveProject(ctx, named) {
  const projects = await listProjects(ctx);
  const cwd = real(ctx.cwd);
  const git = await gitInfo(cwd);
  const warnings = [];
  const setup = "To register a project, follow references/setup.md.";
  const choose = "Ask the user which project is meant, then pass --project <name> together with --cwd <its directory>.";

  // In a linked worktree, look at the same place of the main checkout first: that is what is registered.
  const mainTop = git && path.basename(git.common) === ".git" ? path.dirname(git.common) : undefined;
  const linked = mainTop !== undefined && mainTop !== git.top;
  const places = linked ? [path.join(mainTop, path.relative(git.top, cwd)), cwd] : [cwd];
  let here = [];
  for (const place of places) {
    const holding = projects.filter((p) => inside(real(p.dir), place));
    const longest = Math.max(...holding.map((p) => real(p.dir).length));
    here = holding.filter((p) => real(p.dir).length === longest);
    if (here.length) break;
  }
  const theirs = here.length && git ? await gitInfo(here[0].dir) : null;
  const otherRepo = !!theirs && theirs.common !== git.common;

  let found;
  if (named !== undefined) {
    found = projects.find((p) => p.project === named);
    if (!found) refuse("not_registered", `Project "${named}" is not registered in ${ctx.home}.`, { candidates: projects, next: [setup] });
    if (here.length && !otherRepo && !here.includes(found)) {
      refuse("ambiguous_project", `"${named}" was named, but ${cwd} belongs to "${here[0].project}".`, { candidates: [found, ...here], next: [choose] });
    }
    if (!here.length || otherRepo) refuse("ambiguous_project", `${cwd} is outside project ${named}.`, { candidates: [found], next: [choose] });
  } else if (otherRepo) {
    refuse("ambiguous_project", `${cwd} is in the git repo ${git.top}, which is not the repo of the registered ${here[0].dir}.`, { candidates: here, next: [choose, setup] });
  } else if (here.length > 1) {
    refuse("ambiguous_project", `${here[0].dir} is registered more than once.`, { candidates: here, next: [choose] });
  } else if (here.length) {
    found = here[0];
  } else {
    const below = projects.filter((p) => inside(git ? (mainTop ?? git.top) : cwd, real(p.dir)));
    if (below.length) refuse("ambiguous_project", `${cwd} itself is not registered, only parts of it are.`, { candidates: below, next: [choose, setup] });
    refuse("not_registered", `${cwd} is not inside a registered project of ${ctx.home}.`, { candidates: projects, next: [setup, "If the user meant one of the candidates, pass --project <name> and --cwd <its directory>."] });
  }
  if (linked && here.includes(found)) warnings.push(`This is a linked worktree: a run starts from the HEAD of ${found.dir}, not from this worktree's branch.`);
  ctx.project = found.project;
  return { dir: found.dir, git_root: git?.top ?? null, warnings };
}

/**
 * `solo.default_agent` of project.yaml. `doctor --resolved` of 0.84.0 leaves it out, so read that one key; anything unusual counts as
 * "no default", which can only lead to asking for Team consent, never to starting a Team.
 */
function soloDefault(home, project) {
  let lines;
  try {
    lines = fs.readFileSync(path.join(home, "projects", project, "project.yaml"), "utf8").split(/\r?\n/);
  } catch {
    return undefined;
  }
  const roots = lines.filter(line => /^solo:/.test(line));
  if (roots.length !== 1) return undefined;
  const root = roots[0];
  const inline = root.slice(5).replace(/\s+#.*$/, "").trim();
  let fields;
  if (inline) {
    // Only recognize an unambiguous single-line flow map. Never search inside scalar values.
    if (!/^\{.*\}$/.test(inline)) return undefined;
    fields = inline.slice(1, -1).split(",").map(field => field.trim());
    if (fields.some(field => !/^(?:default_agent:|pipeline:\s*\{\s*enabled:\s*(?:true|false)\s*\}$)/.test(field))) return undefined;
  } else {
    fields = [];
    let indent;
    for (const line of lines.slice(lines.indexOf(root) + 1)) {
      if (/^\s*(#|$)/.test(line)) continue;
      const depth = line.search(/\S/);
      if (!depth) break;
      indent ??= depth;
      if (depth < indent) return undefined;
      if (depth === indent) fields.push(line.trim().replace(/\s+#.*$/, ""));
    }
  }
  const defaults = fields.filter(field => field.startsWith("default_agent:"));
  if (defaults.length !== 1) return undefined;
  return /^default_agent:\s+(["']?)([A-Za-z0-9][\w-]*)\1$/.exec(defaults[0])?.[2];
}

/** The members of the project and how `run` would start: Solo with one member, or the Team. */
export async function readMembers(ctx) {
  await requireOptions(ctx, "doctor", ["--project", "--resolved", "--json"]);
  let values;
  try {
    ({ values } = await cliJson(ctx, ["doctor", "--resolved", "--json", "-p", ctx.project]));
  } catch (e) {
    if (e.code === "cli_failed") refuse("config_invalid", e.message, { next: [`Fix the configuration, then check it with: agent-lyceum doctor -p ${ctx.project}`] });
    throw e;
  }
  if (!values || typeof values !== "object") refuse("config_invalid", "Missing resolved settings.");
  const names = [...new Set(Object.keys(values).flatMap((k) => /^agents\.([^.]+)\./.exec(k)?.[1] ?? []))];
  const members = names.map((name) => ({ name, runtime: values[`agents.${name}.runtime`] ?? null }));
  const lead = values["team.lead"] ?? null;
  if (!names.includes(lead) || members.some((m) => !m.runtime)) refuse("config_invalid", "Check the project lead and member runtimes.");
  const preferred = values["solo.default_agent"] ?? soloDefault(ctx.home, ctx.project);
  const solo = names.includes(preferred) ? preferred : names.length === 1 && names[0] === lead ? lead : null;
  return { members, lead, solo_default: solo };
}

/** Check the setup without starting an agent. `agent`: a Solo run needs only that member's runtime. */
export async function checkReady(ctx, members, agent) {
  const report = await cliJson(ctx, ["doctor", "--json", "-p", ctx.project]);
  const needed = agent === undefined ? undefined : members.find((m) => m.name === agent)?.runtime;
  const runtimes = new Set((report.runtimes ?? []).map((r) => r.runtime));
  const errors = (report.checks ?? []).filter((c) => c.level === "error");
  const say = (list) => list.map((c) => `${c.subject}: ${c.message}`).join("\n");
  const doctor = `Check again with: agent-lyceum doctor -p ${ctx.project}`;

  const access = errors.filter((c) => c.subject === "runtime_access");
  if (access.some((c) => c.message.includes("set runtime_access"))) {
    refuse("consent_required", say(access), { next: ["Tell the user what agents can read and which providers receive data; change runtime_access only after they agree (references/setup.md)."] });
  }
  const missing = errors.filter((c) => runtimes.has(c.subject) && (needed == null || c.subject === needed));
  if (missing.length) refuse("runtime_missing", say(missing), { next: ["Install and log in to the runtime, or choose a member that runs on another one.", doctor] });
  const config = errors.filter((c) => ["config", "runtime_access"].includes(c.subject));
  if (config.length) refuse("config_invalid", say(config), { next: [doctor] });
  return errors.length ? [say(errors)] : [];
}

// ---- command line ----

/** Fill the context every operation shares and refuse work from inside a Lyceum worker, before the CLI is touched. */
async function open(ctx, opts) {
  ctx.cwd = path.resolve(opts.cwd ?? process.cwd());
  // AGENT_LYCEUM_AGENT is set by every runtime adapter; the isolated macOS sandbox replaces the environment and sets LYCEUM_BUILD_DIR.
  const dir = [process.cwd(), ctx.cwd].map(real).find((d) => WORKER_DIR.test(d));
  if (process.env.AGENT_LYCEUM_AGENT || process.env.LYCEUM_BUILD_DIR || dir) {
    refuse("inside_worker", `This is inside a Lyceum run${dir ? ` (${dir})` : ""}: a worker does its own task and never starts or steers runs.`, {
      next: ["Worker: go on with your task.", "User: run this from the project's own checkout."],
    });
  }
  const home = (opts.home ?? process.env.AGENT_LYCEUM_HOME) || path.join(os.homedir(), "agent-lyceum-config");
  ctx.home = path.resolve(home.replace(/^~(?=$|\/)/, os.homedir()));
  if (ctx.local) return;
  ctx.cli = { command: parseCli(opts["cli-json"] ?? process.env.LYCEUM_CLI_JSON), version: null };
  if (!fs.existsSync(ctx.cwd)) refuse("usage", `${ctx.cwd} does not exist.`);
  ctx.cli.version = await cliVersion(ctx); // on its own: a first npx call must finish installing before others start
}

const SHARED = { home: { type: "string" }, project: { type: "string" }, cwd: { type: "string" }, "cli-json": { type: "string" } };

/**
 * Run one operation and print exactly one JSON object. `operations`: name -> { options, local?, action(ctx, opts) }; `action` returns `data`.
 * `local`: it needs no agent-lyceum CLI.
 */
export async function main(script, operations) {
  const [name, ...argv] = process.argv.slice(2);
  const ctx = { home: null, project: null, run_id: null, name: null, cli: null };
  const print = (ok, rest) => {
    const { home, project, run_id, name: run, cli: used } = ctx;
    process.stdout.write(`${JSON.stringify({ schema: "lyceum-skill/1", ok, op: Object.hasOwn(operations, name ?? "") ? `${script}.${name}` : script, home, project, run_id, name: run, cli: used, ...rest })}\n`);
  };
  try {
    if (!Object.hasOwn(operations, name ?? "")) refuse("usage", `Usage: ${script}.mjs <${Object.keys(operations).join("|")}> [options]`);
    const operation = operations[name];
    let opts;
    try {
      opts = parseArgs({ args: argv, options: { ...SHARED, ...operation.options }, strict: true, allowPositionals: false }).values;
    } catch (e) {
      refuse("usage", e.message);
    }
    ctx.local = operation.local;
    await open(ctx, opts);
    print(true, { data: await operation.action(ctx, opts) });
  } catch (e) {
    const { code, next, candidates, known } = e instanceof Refusal ? e : { code: "internal", next: [], candidates: [], known: {} };
    if (code === "internal") console.error(e);
    Object.assign(ctx, known);
    print(false, { error: { code, message: e.message, next, candidates } });
    process.exitCode = code === "usage" ? 2 : 1;
  }
}

/** True when `url` is the script node was started with, also through a symlinked skill directory. */
export const isMain = (url) => !!process.argv[1] && real(process.argv[1]) === fileURLToPath(url);

if (isMain(import.meta.url)) {
  if (process.argv[2] === "cli-package-version") {
    const file = onPath("agent-lyceum"); // started by cliVersion() inside npx, which puts the package's bin on PATH
    console.log(JSON.stringify({ data: { version: file ? packageVersion(file) : null } }));
  } else {
    await main("project", {
      resolve: {
        async action(ctx, opts) {
          const { warnings, ...place } = await resolveProject(ctx, opts.project);
          const team = await readMembers(ctx);
          const agent = team.solo_default ?? undefined;
          warnings.push(...(await checkReady(ctx, team.members, agent)));
          const launch = { mode: agent ? "solo" : "team", agent: agent ?? team.lead, needs_team_consent: !agent };
          return { ...place, ...team, launch, warnings };
        },
      },
    });
  }
}
