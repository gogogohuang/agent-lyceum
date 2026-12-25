import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveProject } from "../src/config.js";
import { resolveCallAgent } from "../src/call.js";
import { validateProject } from "../src/validate.js";
import { GLOBAL_TEAM_YAML, initHome, addProject } from "../src/scaffold.js";
import { TRUSTED } from "../src/schema.js";
import { detectEnvironment, planSimplePreset, applySimplePreset } from "../src/simple-preset.js";

let root: string, repo: string, home: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "simple-")));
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
afterEach(() => fs.rmSync(root, {recursive:true,force:true}));
function commitManifest() {
  execFileSync("git", ["-C",repo,"add","-A"], {env});
  execFileSync("git", ["-C",repo,"-c","user.name=t","-c","user.email=t@example.org","commit","-qm","manifest"], {env});
}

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

it.each([false,true])("recovers from first persona ENOSPC, existing=%s",async existing=>{
  const team=path.join(home,"team.yaml");
  const prior="runtime_access: "+TRUSTED+"\n# preserve\n";
  if(existing){
    fs.mkdirSync(home);
    fs.writeFileSync(team,prior);
  }
  const plan=planSimplePreset(await detect(),options);
  const write=fs.writeFileSync;
  const spy=vi.spyOn(fs,"writeFileSync").mockImplementation((file,data,opts)=>{
    if(String(file).endsWith("/AGENT.md")) throw Object.assign(new Error("ENOSPC"),{code:"ENOSPC"});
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

it("plans without writes, refuses without consent, creates a validated Solo and independent reviewer once", async () => {
  const d = await detect();
  expect(d).toMatchObject({repo, node:process.version, git:expect.stringContaining("git version"), runtimes:{codex:{installed:"yes",signedIn:"yes"},"claude-code":{signedIn:"yes"}}});
  expect(JSON.stringify(d)).not.toContain("PRIVATE");
  expect(d.commands).toEqual(["typecheck","test"].map(name=>expect.objectContaining({name,scope:repo,source:"package.json#scripts."+name})));
  const denied = planSimplePreset(d,{name:"demo"});
  expect(denied.error?.code).toBe("consent_required");
  expect(()=>applySimplePreset(denied)).toThrow();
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
  const file=path.join(home,"projects/demo/project.yaml");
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

it("leaves plain init and Team add unchanged and refuses to grant trust or weaken isolation in an existing home",async()=>{
  initHome(home);
  const file=path.join(home,"team.yaml");
  expect(fs.readFileSync(file,"utf8")).toBe(GLOBAL_TEAM_YAML);
  const old = path.join(root,"legacy");
  fs.mkdirSync(old);
  addProject(home,"old",old);
  const p=resolveProject(home,"old");
  expect(validateProject(p).ok).toBe(true);
  expect(Object.keys(p.agents)).toHaveLength(3);
  for(const content of [GLOBAL_TEAM_YAML,"runtime_access: require-read-isolation\n"]){
    fs.writeFileSync(file,content);
    const plan=planSimplePreset(await detect(),options);
    expect(plan.error?.code).toBe("consent_required");
    expect(()=>applySimplePreset(plan)).toThrow();
    expect(fs.readFileSync(file,"utf8")).toBe(content);
  }
  fs.writeFileSync(file,"runtime_access: "+TRUSTED+"\n");
  const plan=planSimplePreset(await detect(),{...options,developer:"claude-code",reviewer:"codex"});
  expect(plan.error).toBeUndefined();
  applySimplePreset(plan);
  expect(resolveCallAgent(home,"reviewer","demo").runtime).toBe("codex");
  expect(fs.readFileSync(file,"utf8")).toBe("runtime_access: "+TRUSTED+"\n");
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
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home,"team.yaml"),"runtime_access: require-read-isolation\n");
  expect(()=>applySimplePreset(plan)).toThrow();
  expect(fs.existsSync(path.join(home,"projects"))).toBe(false);
});
