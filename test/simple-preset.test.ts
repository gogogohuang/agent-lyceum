import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveProject, resolveProjectWithSources } from "../src/config.js";
import { resolveCallAgent } from "../src/call.js";
import { validateProject } from "../src/validate.js";
import { soloProject } from "../src/solo.js";
import { runVerify } from "../src/verify.js";
import { newRunState } from "../src/run-store.js";
import { planWorkspace, snapshotCommit, prepareAgentWorkspace } from "../src/worktree.js";
import { TRUSTED } from "../src/schema.js";
import { suggestVerify } from "../src/doctor.js";
import { detectEnvironment, planSimplePreset, applySimplePreset } from "../src/simple-preset.js";

let root: string, repo: string, home: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simple-")));
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", path.join(root, "config"));
  repo = path.join(root, "repo #1");
  home = path.join(root, "home");
  env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  execFileSync("git", ["init", "-q", repo], { env });
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "--allow-empty", "-m", "base"], { env });
  fs.writeFileSync(path.join(repo,"package.json"), JSON.stringify({ scripts: { test:"echo ok", typecheck:"tsc", lint:"" } }));
  commitManifest();
  for (const bin of ["codex","claude"]) fs.writeFileSync(path.join(root,bin), `#!/bin/sh
case "$*" in
  --version) echo v1 ;;
  *--help) echo '--sandbox --json --settings --resume --output-format' ;;
  'login status') echo 'Logged in using ChatGPT' >&2 ;;
  'auth status --json') echo '{"loggedIn":true,"email":"PRIVATE"}' ;;
  *) exit 3 ;;
esac
`, {mode:0o700});
  env.PATH = root + path.delimiter + env.PATH;
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, {recursive:true,force:true}); });
function commitManifest() {
  execFileSync("git", ["-C",repo,"add","-A"], {env});
  execFileSync("git", ["-C",repo,"-c","user.name=t","-c","user.email=t@example.org","commit","-qm","manifest"], {env});
}

it.each([
  [{ "pretype-check": "echo pre", "type-check": "tsc -b", "posttype-check": "echo post", test: "echo ok" }, ["npm run type-check", "npm test"]],
  [{ typecheck: "tsc", "type-check": "tsc -b", test: "echo ok" }, ["npm run typecheck", "npm test"]],
  [{ typecheck: " ", "type-check": "tsc -b" }, ["npm run type-check"]],
  [{ "type-check": "echo no test specified", lint: "", test: "echo ok" }, ["npm test"]],
])("detects one type check and suggests the same commands in doctor: %j", async (scripts, expected) => {
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts }));
  commitManifest();
  const { commands } = await detect();
  expect(commands.map(c => c.run)).toEqual(expected);
  expect([...suggestVerify(repo)!.matchAll(/run: "([^"]+)"/g)].map(m => m[1])).toEqual(expected);
  if (scripts["pretype-check"]) {
    expect(commands[0]).toMatchObject({ name: "type-check", source: "package.json#scripts.type-check",
      lifecycle: { "pretype-check": "echo pre", "type-check": "tsc -b", "posttype-check": "echo post" } });
  }
});

it.each(["demo ", "$USER"])("never registers a sibling for %s",async leaf=>{
  fs.mkdirSync(path.join(root,leaf==="demo "?"demo":process.env.USER || "expanded"));
  const moved=path.join(root,leaf);
  fs.renameSync(repo,moved);
  repo=moved;
  const plan=planSimplePreset(await detect(),options);
  expect(plan.repo).toBe(repo);
  if(plan.error){
    expect(()=>applySimplePreset(plan)).toThrow();
    expect(fs.existsSync(home)).toBe(false);
  }else{
    applySimplePreset(plan);
    expect(fs.realpathSync(resolveProject(home,"demo").dir)).toBe(repo);
  }
});

it.each(["dirty","untracked"])("requires new consent for %s manifest",async kind=>{
  const file=path.join(repo,"package.json");
  if(kind==="dirty"){
    fs.writeFileSync(file,JSON.stringify({scripts:{test:"echo base",pretest:"echo committed"}}));
    commitManifest();
  }
  if(kind==="untracked"){
    fs.unlinkSync(file);
    commitManifest();
  }
  fs.writeFileSync(file,JSON.stringify({scripts:{test:"echo different",pretest:"echo before"}}));
  const plan=planSimplePreset(await detect(),options);
  expect(plan.commands).toEqual([]);
  expect(plan.error?.message).toMatch(/package.json.*confirm/i);
  if(kind==="dirty") expect(plan).toMatchObject({committedCommands:[{lifecycle:{test:"echo base",pretest:"echo committed"}}]});
  expect(()=>applySimplePreset(plan)).toThrow();
  expect(fs.existsSync(home)).toBe(false);
});

it("discloses committed lifecycle and rejects changes before publication",async()=>{
  const file=path.join(repo,"package.json");
  const scripts={pretest:"echo before",test:"echo test",posttest:"echo after"};
  fs.writeFileSync(file,JSON.stringify({scripts}));
  commitManifest();
  const plan=planSimplePreset(await detect(),options);
  expect(plan.commands).toMatchObject([{name:"test",lifecycle:scripts}]);
  expect(plan).toMatchObject({commit:execFileSync("git",["-C",repo,"rev-parse","HEAD"],{env,encoding:"utf8"}).trim()});
  fs.writeFileSync(file,"{}");
  expect(()=>applySimplePreset(plan)).toThrow(/confirm/i);
  commitManifest();
  expect(()=>applySimplePreset(plan)).toThrow(/confirm/i);
  expect(fs.existsSync(home)).toBe(false);
});

it.each([false,true])("recovers from registration ENOSPC, existing=%s",async existing=>{
  const team=path.join(home,"access.json");
  const prior=JSON.stringify({version:1,runtime_access:TRUSTED});
  if(existing){
    fs.mkdirSync(home);
    fs.writeFileSync(team,prior);
  }
  const plan=planSimplePreset(await detect(),options);
  const write=fs.writeFileSync;
  const spy=vi.spyOn(fs,"writeFileSync").mockImplementation((file,data,opts)=>{
    if(String(file).endsWith("/registration.json")) throw Object.assign(new Error("ENOSPC"),{code:"ENOSPC"});
    write(file,data,opts);
  });
  try { expect(()=>applySimplePreset(plan)).toThrow("ENOSPC"); }
  finally { spy.mockRestore(); }
  if(existing) expect(fs.readFileSync(team,"utf8")).toBe(prior);
  else expect(fs.existsSync(team)).toBe(false);
  expect(fs.existsSync(path.join(home,"projects/demo"))).toBe(false);
  applySimplePreset(plan);
  expect(resolveProject(home,"demo").dir).toBe(repo);
});

const detect = () => detectEnvironment(home,repo,{ env });
const options = { name:"demo", acceptRuntimeAccess:true };

it.each(["fetch","cached"])("keeps verification informational for a mutable origin (%s)", async mode => {
  const git = (...args: string[]) => execFileSync("git", ["-C",repo,...args], {env, encoding:"utf8"}).trim();
  const local = git("rev-parse","HEAD");
  const scripts = {pretest:"echo before",test:"echo remote",posttest:"echo after"};
  fs.writeFileSync(path.join(repo,"package.json"), JSON.stringify({scripts}));
  commitManifest();
  const remote = git("rev-parse","HEAD");
  git("branch","-M","main");
  git("clone","-q","--bare",repo,root+"/remote.git");
  git("checkout","-q","--detach",local);
  git("remote","add","origin",root+"/remote.git");
  if (mode === "cached") git("update-ref","refs/remotes/origin/main",remote);
  const refs = git("show-ref");
  const plan = planSimplePreset(await detect(),options);
  expect(git("show-ref")).toBe(refs);
  expect(fs.existsSync(repo+"/.git/FETCH_HEAD")).toBe(false);
  expect(fs.existsSync(home)).toBe(false);
  applySimplePreset(plan);
  const p = resolveProject(home,"demo");
  const workspace = planWorkspace(p,undefined,mode === "cached" ? {fetch:()=>({ok:false})} : {});
  expect(workspace.baseSha).toBe(remote);
  expect(!!workspace.fetchFailed).toBe(mode === "cached");
  expect(JSON.parse(git("show",workspace.baseSha+":package.json")).scripts).toEqual(scripts);
  expect(plan.committedCommands ?? plan.commands).toContainEqual(expect.objectContaining({lifecycle:{test:"echo ok"}}));
  expect([p.pipeline.enabled, p.verify?.commands.length ?? 0]).toEqual([false,0]);
  expect(plan.commands).toEqual([]);
  expect(plan.limits.join(" ")).toMatch(/reconfirm/i);
  expect(validateProject(p).ok).toBe(true);
});

it("rechecks locality before writing even for a cached ref matching HEAD without origin", async () => {
  const plan = planSimplePreset(await detect(), options);
  expect(plan.commands.length).toBeGreaterThan(0);
  execFileSync("git", ["-C", repo, "update-ref", "refs/remotes/origin/main", "HEAD"], { env });
  expect(() => applySimplePreset(plan)).toThrow(/reconfirm/i);
  expect(fs.existsSync(home)).toBe(false);
  const next = await detect();
  expect(next.commands).toEqual([]);
  expect(planSimplePreset(next, {...options, reviewer:"claude-code"}).error?.code).toBe("review_unavailable");
});

it("plans without writes, refuses without consent, creates a validated Solo and independent reviewer once", async () => {
  const d = await detect();
  expect(d).toMatchObject({repo, node:process.version, git:expect.stringContaining("git version"), runtimes:{codex:{installed:"yes",signedIn:"yes"},"claude-code":{signedIn:"yes"}}});
  expect(JSON.stringify(d)).not.toContain("PRIVATE");
  expect(d.commands).toEqual(["typecheck","test"].map(name=>expect.objectContaining({name,scope:repo,source:"package.json#scripts."+name})));
  const denied = planSimplePreset(d,{name:"demo"});
  expect(denied.error?.code).toBe("consent_required");
  const notice = denied.error!.message;
  for (const text of ["No OS read isolation", "Agents, reviewers and semantic calls that select or evaluate Skills", "current runtime sign-in", "other projects, memory and credentials accessible to your account", "send data to their providers", "--accept-runtime-access"]) expect(notice).toContain(text);
  expect(()=>applySimplePreset(denied)).toThrow();
  expect(fs.existsSync(home)).toBe(false);
  const plan = planSimplePreset(d,options);
  expect(fs.existsSync(home)).toBe(false);
  expect(plan).toMatchObject({developer:"codex",reviewer:"claude-code"});
  applySimplePreset(plan);
  const p = resolveProject(home,"demo");
  expect(validateProject(p).ok).toBe(true);
  expect(p.defaultSoloAgent).toBe("developer");
  expect(p.pipeline).toMatchObject({enabled:true,reviewer:"reviewer"});
  expect(resolveCallAgent(home,"reviewer","demo").runtime).toBe("claude-code");
  expect(p.verify?.commands.map(c=>c.run)).toEqual(["npm run typecheck","npm test"]);
  const file=path.join(home,"projects/demo/registration.json");
  fs.writeFileSync(file,"preserve");
  expect(()=>applySimplePreset(plan)).toThrow();
  expect(fs.readFileSync(file,"utf8")).toBe("preserve");
});

it("distinguishes absent, signed out and unknown, never silently substitutes a requested reviewer",async()=>{
  const d=await detect();
  for(const name of ["codex","claude-code"] as const){
    const only=structuredClone(d);
    only.runtimes[name].installed="no";
    const p=planSimplePreset(only,options);
    expect(p.developer).toBe(name==="codex"?"claude-code":"codex");
    expect(p.reviewer).toBeNull();
    expect(p.limits.join(" ")).toMatch(/no qualified independent reviewer/i);
    expect(planSimplePreset(only,{...options,reviewer:name}).error?.code).toBe("review_unavailable");
  }
  fs.writeFileSync(path.join(root,"codex"),'#!/bin/sh\necho "Not logged in" >&2\nexit 1\n');
  fs.writeFileSync(path.join(root,"claude"),'#!/bin/sh\nexit 2\n');
  expect((await detect()).runtimes).toMatchObject({codex:{signedIn:"no"},"claude-code":{signedIn:"unknown"}});
  for(const status of Object.values(d.runtimes)) status.installed="no";
  expect(planSimplePreset(d,options).error?.code).toBe("runtime_missing");
});

it("refuses a missing access receipt without reading settings from Data", async()=>{
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "team.yaml"), "runtime_access: "+TRUSTED);
  const plan=planSimplePreset(await detect(),options);
  expect(plan.error?.code).toBe("consent_required");
  expect(()=>applySimplePreset(plan)).toThrow();
  expect(fs.readdirSync(home)).toEqual(["team.yaml"]);
});

it("avoids enabling a delivery pipeline without verify and never grants access on preview",async()=>{
  fs.unlinkSync(path.join(repo,"package.json"));
  commitManifest();
  const d=await detect();
  expect(d.access.allowed).toBe(false);
  expect(d.commands).toEqual([]);
  expect(planSimplePreset(d,{...options,reviewer:"claude-code"}).error?.code).toBe("review_unavailable");
  const plan=planSimplePreset(d,options);
  applySimplePreset(plan);
  expect(resolveProject(home,"demo").pipeline.enabled).toBe(false);
  expect(fs.existsSync(path.join(home,"projects/demo/agents/reviewer"))).toBe(false);
});

it("refuses a non-repo and refuses stale plans after isolation is requested",async()=>{
  expect(planSimplePreset(await detectEnvironment(home,root,{env}),options).error?.code).toBe("usage");
  const plan=planSimplePreset(await detect(),options);
  fs.mkdirSync(path.join(root,"config"));
  fs.writeFileSync(path.join(root,"config","preferences.yaml"),"runtime_access: require-read-isolation\n");
  expect(()=>applySimplePreset(plan)).toThrow();
  const strict=planSimplePreset(await detect(),options);
  expect(strict.error).toEqual({code:"consent_required",message:"Read isolation required."});
  expect(()=>applySimplePreset(strict)).toThrow("Read isolation required.");
  expect(fs.existsSync(path.join(home,"projects"))).toBe(false);
});

it("prepares Solo and Team on first use with stable identity, no custom roles and no overwrite", async () => {
  const plan = planSimplePreset(await detect(), { managed: true, acceptRuntimeAccess: true });
  expect(plan.error).toBeUndefined();
  expect(plan.name).toMatch(/^repo-[a-f0-9]{24}$/);
  const saved = applySimplePreset(plan);
  const project = resolveProject(home, plan.name);
  expect(project.defaultSoloAgent).toBe("developer");
  expect(project.lead).toBe("coordinator");
  expect(Object.keys(project.agents).sort()).toEqual(["coordinator","developer","inspector"]);
  expect(project.pipeline.reviewer).toBe("reviewer");
  const { implementationRoleFilter } = await import("../src/assemble-wake.js");
  const implementation = implementationRoleFilter(project);
  expect(implementation("inspector")).toBe(false);
  expect(implementation("developer")).toBe(true);
  expect(project.agents.inspector!.runtime).not.toBe(project.agents.developer!.runtime);
  const prior = fs.readFileSync(saved.config);
  const next = planSimplePreset(await detect(), { managed: true, acceptRuntimeAccess: true });
  expect(next.registered).toBe(plan.name);
  expect(next.error).toBeUndefined();
  expect(applySimplePreset(next)).toMatchObject({ reused: true, config: saved.config });
  const env = await detect();
  expect(planSimplePreset(env, { name: "other", acceptRuntimeAccess: true }).error?.code).toBe("ambiguous_project");
  expect(planSimplePreset(env, { reviewer: "none", acceptRuntimeAccess: true }).error?.code).toBe("ambiguous_project");
  expect(planSimplePreset(env).error?.code).toBe("consent_required");
  fs.writeFileSync(saved.config, "{}");
  expect(() => applySimplePreset(next)).toThrow();
  expect(fs.readFileSync(saved.config, "utf8")).toBe("{}");
  fs.writeFileSync(saved.config, prior);
  expect(fs.readFileSync(saved.config)).toEqual(prior);
});

it("keeps managed registrations, worktrees and memories independent of settings and legacy data", async () => {
  const { resolveHome, projectWorktrees } = await import("../src/paths.js");
  const old = path.join(root, "agent-lyceum-config");
  const config = path.join(root, ".config", "agent-lyceum");
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, "marker"), "unchanged");
  vi.stubEnv("HOME", root);
  vi.stubEnv("AGENT_LYCEUM_HOME", old);
  vi.stubEnv("AGENT_LYCEUM_CONFIG_HOME", config);
  vi.stubEnv("AGENT_LYCEUM_DATA_HOME", undefined);
  try {
    home = resolveHome();
    expect(home).toBe(path.join(root, ".local/share/agent-lyceum"));
    expect(() => resolveHome(path.join(old, "nested"))).toThrow(/legacy/);
    expect(() => resolveHome(config)).toThrow(/separate/);
    fs.symlinkSync(old, path.join(root,"alias"));
    expect(() => resolveHome(path.join(root,"alias","new"))).toThrow(/legacy/);
    const plan = planSimplePreset(await detect(), { managed: true, acceptRuntimeAccess: true });
    const saved = applySimplePreset(plan);
    expect(fs.existsSync(config)).toBe(false);
    expect(fs.readdirSync(home,{recursive:true}).filter(file => /yaml$|AGENT\.md$/.test(String(file)))).toEqual([]);
    const before = fs.readFileSync(saved.config);
    const initial = resolveProject(home,plan.name);
    expect(projectWorktrees(initial)).toBe(path.join(home,"worktrees",plan.name));
    expect(initial.agents.developer!.memory.project).toBe(path.join(saved.root,"memory","developer"));
    const custom = path.join(config, "agents/developer/AGENT.md");
    fs.mkdirSync(path.dirname(custom),{recursive:true});
    fs.writeFileSync(custom,"custom",{mode:0o400});
    expect(resolveProject(home,plan.name).agents.developer!.agentMd).toBe(custom);
    fs.renameSync(config,config+".removed");
    expect(resolveProject(home,plan.name).agents.developer!.agentMd).toBe(initial.agents.developer!.agentMd);
    expect(fs.readFileSync(saved.config)).toEqual(before);
    expect(fs.readdirSync(old)).toEqual(["marker"]);
    expect(fs.readFileSync(path.join(old,"marker"), "utf8")).toBe("unchanged");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["agents", "projects/demo/agents"])("keeps Data memory when a read-only Config persona in %s is removed", async personas => {
  const config = path.join(root, "config");
  const custom = path.join(config, personas, "developer", "AGENT.md");
  const tree = (dir: string) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).sort().map(entry => {
    const file = path.join(dir, entry);
    return [entry, fs.statSync(file).isDirectory() ? null : fs.readFileSync(file, "utf8")];
  }));
  fs.mkdirSync(path.dirname(custom), { recursive: true });
  fs.writeFileSync(custom, "# Custom developer\n", { mode: 0o400 });
  const settings = tree(config);
  const dirs = [config, ...Object.keys(settings).filter(entry => settings[entry] === null).map(entry => path.join(config, entry))];
  try {
    for (const dir of dirs) fs.chmodSync(dir, 0o500);

    // A new project can be created and loaded without writing to Config.
    const plan = planSimplePreset(await detect(), options);
    expect(plan.error).toBeUndefined();
    const saved = applySimplePreset(plan);
    const resolved = resolveProjectWithSources(home, "demo");
    const customized = resolved.project.agents.developer!;
    const key = "agents.developer.agent_md";
    expect(resolved.sources[key]).toEqual({ file: custom, key });
    expect(customized.agentMd).toBe(custom);
    expect(customized.memory).toEqual({
      project: path.join(saved.root, "memory", "developer"),
      global: path.join(home, "memory", "developer"),
    });
    for (const [scope, dir] of Object.entries(customized.memory)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "MEMORY.md"), scope + " memory\n");
    }
    const data = tree(home);
    expect(tree(config)).toEqual(settings);

    for (const dir of dirs) fs.chmodSync(dir, 0o700);
    fs.rmSync(config, { recursive: true });

    // Without Config the packaged persona loads, and Data is left exactly as it was.
    const { project: fallback, sources } = resolveProjectWithSources(home, "demo");
    expect(sources[key]).toEqual({ default: true });
    const developer = fallback.agents.developer!;
    expect(developer.agentMd.endsWith(path.join("defaults", "developer", "AGENT.md"))).toBe(true);
    expect(fs.readFileSync(developer.agentMd, "utf8")).not.toBe("# Custom developer\n");
    expect(validateProject(fallback).ok).toBe(true);
    expect(developer.memory).toEqual(customized.memory);
    for (const [scope, dir] of Object.entries(developer.memory)) {
      expect(fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8")).toBe(scope + " memory\n");
    }
    expect(tree(home)).toEqual(data);
    expect(fs.existsSync(config)).toBe(false);
  } finally {
    // Let afterEach delete the fixture even when an assertion fails early.
    if (fs.existsSync(config)) for (const dir of dirs) fs.chmodSync(dir, 0o700);
  }
});

it("attributes Node, Git and repository detection to their actual sources and scopes", async () => {
  const detected = await detect();
  expect(detected).toMatchObject({
    sources: { node: "process.version", git: "git --version", repo: "git rev-parse --show-toplevel" },
    scopes: { node: "process", git: "PATH", repo: "project" },
  });
});

it("pins approved managed verification to local HEAD with origin", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  git("remote", "add", "origin", path.join(root, "absent.git"));
  git("update-ref", "refs/remotes/origin/main", "HEAD~1");
  const commit = git("rev-parse", "HEAD");
  const approval = { ...options, managed: true, reviewer: "claude-code" as const, approveLocalCommit: commit };
  const plan = planSimplePreset(await detect(), approval);
  expect(plan.error).toBeUndefined();
  applySimplePreset(plan);
  const project = resolveProject(home, "demo");
  const fetch = vi.fn(() => ({ ok: false }));
  expect(planWorkspace(project, undefined, { fetch })).toMatchObject({ baseSha: commit, leadWorktree: true });
  expect(fetch).not.toHaveBeenCalled();
  expect(project.pipeline.enabled).toBe(true);
  expect(project.verify?.cross_runtime).toBe(true);
});

it("requires the full approved SHA and rejects stale plans and historical runs", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  git("remote", "add", "origin", path.join(root, "absent.git"));
  const d = await detect();
  const commit = git("rev-parse", "HEAD");
  for (const approveLocalCommit of ["HEAD", commit.slice(0, 10), git("rev-parse", "HEAD~1")]) {
    expect(planSimplePreset(d, { ...options, approveLocalCommit }).error?.code).toBe("consent_required");
  }
  const approved = { ...options, approveLocalCommit: commit };
  const plan = planSimplePreset(d, approved);
  expect(() => applySimplePreset({ ...plan, commands: plan.commands.slice(1) })).toThrow(/reconfirm/);
  git("replace", commit, "HEAD~1");
  expect(() => applySimplePreset(plan)).toThrow(/approval/);
  expect(planSimplePreset(d, approved).error?.code).toBe("consent_required");
  git("replace", "-d", commit);
  const saved = applySimplePreset(plan);
  const retry = planSimplePreset(await detect(), approved);
  expect(applySimplePreset(retry).reused).toBe(true);
  const project = resolveProject(home, "demo");
  const historical = newRunState({ project: "demo", run_id: "old", workspace_mode: "worktree", lead_workspace: true,
    base_sha: commit, base_ref: commit });
  expect(() => planWorkspace(project, historical)).toThrow(/approval/);
  const resume = { ...historical, local_approval: plan.approval!.digest };
  expect(planWorkspace(project, resume).baseSha).toBe(commit);
  expect(() => planWorkspace(project, { ...resume, base_sha: git("rev-parse", "HEAD~1") })).toThrow(/base/);
  const record = JSON.parse(fs.readFileSync(saved.config, "utf8"));
  record.commands[0].run = "echo unapproved";
  fs.writeFileSync(saved.config, JSON.stringify(record));
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/approval/);
  fs.writeFileSync(path.join(repo, "unrelated"), "new");
  commitManifest();
  expect(() => planWorkspace(project)).toThrow(/approval/);
  expect(() => applySimplePreset(retry)).toThrow(/approval/);
});

it("checks the actual worktree before every npm invocation, including after a task edit", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  const scripts = { typecheck: "echo checked", pretest: "echo pre", test: "echo test", posttest: "echo post" };
  const manifest = JSON.stringify({ scripts });
  fs.writeFileSync(path.join(repo, "package.json"), manifest);
  commitManifest();
  git("remote", "add", "origin", path.join(root, "absent.git"));
  const commit = git("rev-parse", "HEAD");
  const plan = planSimplePreset(await detect(), { ...options, approveLocalCommit: commit });
  applySimplePreset(plan);
  const p = soloProject(resolveProject(home, "demo"), "developer");
  const runDir = path.join(p.paths.runs, "fixture");
  const ref = snapshotCommit(p, "fixture", commit);
  const ws = prepareAgentWorkspace(p, "fixture", "developer", ref);
  const file = path.join(ws.dir, "package.json");
  const opts = { cwd: ws.dir, project: p, workspace: ws };
  vi.stubEnv("HOME", root);
  vi.stubEnv("npm_config_offline", "true");
  fs.writeFileSync(path.join(ws.dir, "task.txt"), "ordinary edit");
  expect(await runVerify(p.verify!, runDir, [], opts)).toMatchObject({ passed: true });
  const edit = (key: string) => fs.writeFileSync(file, JSON.stringify({ scripts: { ...scripts, [key]: "touch UNAPPROVED" } }));
  const blocked = { passed: false, failed: { exit: null, error: expect.any(String) } };
  for (const key of ["test", "pretest", "posttest"]) {
    edit(key);
    expect(await runVerify(p.verify!, runDir, [], opts)).toMatchObject(blocked);
  }
  fs.writeFileSync(file, manifest);
  expect(await runVerify(p.verify!, runDir, [], opts, { end: c => {
    if (c.name === "typecheck") edit("pretest");
  }})).toMatchObject({ ...blocked, commands: [{ exit: 0 }, { exit: null }] });
  expect(fs.existsSync(path.join(ws.dir, "UNAPPROVED"))).toBe(false);
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(repo, "package.json"), file);
  expect(await runVerify(p.verify!, runDir, [], opts)).toMatchObject(blocked);
  fs.unlinkSync(file);
  fs.writeFileSync(file, manifest);
  fs.writeFileSync(path.join(ws.dir, ".npmrc"), "script-shell=/bin/false");
  expect(await runVerify(p.verify!, runDir, [], opts)).toMatchObject(blocked);
  fs.unlinkSync(path.join(ws.dir, ".npmrc"));
  expect(await runVerify(p.verify!, runDir, [], { ...opts, cwd: repo })).toMatchObject(blocked);
  expect(await runVerify(p.verify!, runDir, [], { cwd: ws.dir })).toMatchObject(blocked);
  const pointer = path.join(ws.dir, ".git");
  const original = fs.readFileSync(pointer);
  fs.writeFileSync(pointer, "gitdir: " + ws.commonDir + "\n");
  expect(await runVerify(p.verify!, runDir, [], opts)).toMatchObject(blocked);
  fs.writeFileSync(pointer, original);
  git("update-ref", ref, "HEAD~1");
  expect(await runVerify(p.verify!, runDir, [], opts)).toMatchObject(blocked);
  expect(git("remote")).toBe("origin");
  expect(fs.existsSync(path.join(repo, ".git/FETCH_HEAD"))).toBe(false);
}, 20000);

// Registrations written before type-check was recognized, on a real Git repository.
it.each([
  [{ "type-check": "tsc -b", test: "echo ok" }, ["npm test"]],
  [{ "type-check": "tsc -b" }, []],
])("keeps an unpinned registration when only detection changed and updates it after approval: %j", async (scripts, old) => {
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts }));
  commitManifest();
  const config = applySimplePreset(planSimplePreset(await detect(), options)).config;
  const record = JSON.parse(fs.readFileSync(config, "utf8"));
  const commands = record.commands.filter((c: { name: string }) => c.name !== "type-check");
  const before = JSON.stringify({ ...record, commands, reviewer: commands.length ? record.reviewer : null });
  fs.writeFileSync(config, before);
  const again = planSimplePreset(await detect(), options);
  expect(again.error).toBeUndefined();
  expect(again.previousApproval).toBeUndefined();
  expect(again.previousCommands?.map(c => c.run)).toEqual(old);
  expect(again.limits.join(" ")).toMatch(/keeps its previous commands/);
  // Report the registered reviewer, not the one the new commands would allow.
  expect(again.reviewer).toBe(JSON.parse(before).reviewer);
  expect(again.limits.some(limit => limit.startsWith("Review uses the other runtime"))).toBe(!!again.reviewer);
  expect(planSimplePreset(await detect(), { ...options, reviewer: "claude-code" }).error?.code)
    .toBe(old.length ? undefined : "review_unavailable");
  expect(applySimplePreset(again)).toMatchObject({ reused: true });
  expect(fs.readFileSync(config, "utf8")).toBe(before);
  const approveLocalCommit = again.commit!;
  const d = await detect();
  const approved = planSimplePreset(d, { ...options, managed: true, approveLocalCommit });
  expect(approved.error).toBeUndefined();
  for (const change of [{ commands: [{ name: "test", run: "other" }] }, { dir: root }, { extra: true }]) {
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(before), ...change }));
    expect(planSimplePreset(d, { ...options, managed: true, approveLocalCommit }).error, JSON.stringify(change)).toBeDefined();
    expect(() => applySimplePreset(approved)).toThrow();
    expect(JSON.parse(fs.readFileSync(config, "utf8"))).toEqual({ ...JSON.parse(before), ...change });
  }
  fs.writeFileSync(config, before);
  expect(applySimplePreset(approved)).toMatchObject({ updated: true });
  expect(JSON.parse(fs.readFileSync(config, "utf8"))).toMatchObject({ version: 2, approval: { commit: approveLocalCommit }, commands: record.commands });
}, 20000);

it("renews changed commands against real commits", async () => {
  const approve = async () => {
    const d = await detect();
    return planSimplePreset(d, { ...options, managed: true, approveLocalCommit: d.commit! });
  };
  const first = await approve();
  const { config } = applySimplePreset(first);
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "type-check": "tsc -b", lint: "eslint" } }));
  commitManifest();
  const plan = await approve();
  expect(plan.error).toBeUndefined();
  expect(plan.previousApproval).toEqual(first.approval);
  expect(plan.previousCommands).toEqual(first.commands);
  expect(applySimplePreset(plan)).toMatchObject({ updated: true });
  expect(JSON.parse(fs.readFileSync(config, "utf8")).commands.map((c: { run: string }) => c.run)).toEqual(["npm run type-check", "npm run lint"]);
}, 20000);

it("supports one explicitly selected runtime and model for all four managed roles", async () => {
  const d = await detect();
  d.runtimes["claude-code"].installed = "no";
  const selection = { ...options, managed: true, developer: "codex", reviewer: "codex" } as const;
  const plan = planSimplePreset(d, selection);
  expect(plan.error).toBeUndefined();
  applySimplePreset(plan);
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  const roles = ["developer", "coordinator", "inspector", "reviewer"];
  fs.writeFileSync(path.join(root, "config/preferences.yaml"), "agents:\n" + roles.map(r => "  " + r + ": { model: gpt-5 }\n").join(""));
  const project = resolveProject(home, plan.name);
  expect(validateProject(project).ok).toBe(true);
  for (const role of roles) {
    const agent = role === "reviewer" ? resolveCallAgent(home, role, plan.name) : project.agents[role];
    expect(agent).toMatchObject({ runtime: "codex", model: "gpt-5" });
  }
  const retry = planSimplePreset(await detect(), selection);
  expect(applySimplePreset(retry)).toMatchObject({ reused: true });
  const file = path.join(root, "config/preferences.yaml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("reviewer: {", "reviewer: { allow_web: fetch,"));
  expect(() => applySimplePreset(retry)).toThrow(/preset permissions/);
});

async function approveHead() {
  const d = await detect();
  return applySimplePreset(planSimplePreset(d, { ...options, managed: true, approveLocalCommit: d.commit! }));
}

it("chains three new Run approvals, auditing dependency drift without granting permissions or moving the original Run", async () => {
  const { config } = await approveHead();
  const read = () => JSON.parse(fs.readFileSync(config, "utf8"));
  const first = read();
  const { approval, ...settings } = first;
  const historical = { ...newRunState({ project: "demo", run_id: "old", workspace_mode: "worktree",
    lead_workspace: true, base_sha: approval.commit, base_ref: approval.commit }), local_approval: approval.digest };
  let previous = approval;
  const receipt = fs.readFileSync(path.join(home, "access.json"));
  const fetch = vi.fn();
  for (const version of [1, 2, 3]) {
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version, scripts: { test: "echo ok", typecheck: "tsc" },
      dependencies: { fixture: String(version) } }));
    commitManifest();
    const project = resolveProject(home, "demo");
    const { verify, ...before } = project;
    const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
    expect(planWorkspace(project, undefined, { fetch }).baseSha).toBe(sha);
    const { approval: next, reuse, ...rest } = read();
    expect(rest).toEqual(settings);
    expect(reuse).toEqual({ sourceCommit: previous.commit, reason: "unchanged_commands_hooks_npmrc",
      node: process.version, npm: expect.any(String), dependencies: expect.stringMatching(/missing|unknown/) });
    expect(next).toEqual(project.verify?.approval);
    expect(next.digest).not.toBe(previous.digest);
    expect(project).toEqual({ ...before, verify: { ...verify, approval: next,
      commands: verify!.commands.map(c => ({ ...c, approvalDigest: next.digest })) } });
    expect(planWorkspace(project, historical).baseSha).toBe(approval.commit);
    expect((await approveHead()).reused).toBe(true);
    previous = next;
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(home, "access.json"))).toEqual(receipt);
  expect(fs.existsSync(path.join(repo, "node_modules"))).toBe(false);
}, 30000);

it("requires consent for .npmrc addition, modification and deletion even with identical commands", async () => {
  const { config } = await approveHead();
  const file = path.join(repo, ".npmrc");
  for (const content of ["", "ignore-scripts=true\n", null]) {
    const before = fs.readFileSync(config, "utf8");
    if (content === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, content);
    commitManifest();
    expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/approval required.*npmrc.*Previous:.*npm test.*New:.*npm test/);
    const preview = planSimplePreset(await detect(), { ...options, managed: true });
    expect(preview.error?.code).toBe("consent_required");
    expect(preview.previousCommands).toEqual(preview.commands);
    expect(fs.readFileSync(config, "utf8")).toBe(before);
    expect((await approveHead()).updated).toBe(true);
  }
}, 30000);

it("blocks dirty manifests and refuses unreadable or revoked sources at launch", async () => {
  const { config } = await approveHead();
  const project = resolveProject(home, "demo");
  const original = fs.readFileSync(config, "utf8");
  fs.writeFileSync(path.join(repo, "file"), "new");
  commitManifest();
  const manifest = path.join(repo, "package.json");
  const clean = fs.readFileSync(manifest);
  fs.appendFileSync(manifest, " ");
  expect(() => planWorkspace(project)).toThrow(/package.json/);
  fs.writeFileSync(manifest, clean);
  const broken = JSON.parse(original);
  broken.approval.commit = "f".repeat(40);
  fs.writeFileSync(config, JSON.stringify(broken));
  expect(() => planWorkspace(resolveProject(home, "demo"))).toThrow(/source approval/);
  fs.writeFileSync(config, original);
  fs.renameSync(path.join(home, "access.json"), path.join(home, "revoked"));
  expect(() => planWorkspace(project)).toThrow(/approval/);
  expect(fs.readFileSync(config, "utf8")).toBe(original);
  fs.unlinkSync(config);
  expect(() => planWorkspace(project)).toThrow(/registration/);
  expect(fs.existsSync(config)).toBe(false);
});
