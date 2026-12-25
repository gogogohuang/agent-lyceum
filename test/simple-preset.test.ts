import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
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
