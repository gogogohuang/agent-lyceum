import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const helper = pathToFileURL(path.resolve("skills/lyceum/scripts/cli-bootstrap.mjs")).href;
let root: string, repo: string, npm: string;
function write(file: string, body: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o700 });
}

const cli = `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--late")) console.log(require("late-dependency"));
else if (args.includes("--help")) console.log("Options: --json");
else if (args.includes("--version")) console.log("0.84.0");
else console.log(JSON.stringify({args, cwd:process.cwd(), path:process.env.PATH, home:process.env.HOME,
  config:process.env.AGENT_LYCEUM_CONFIG_HOME,
  leaked:Object.keys(process.env).filter(k=>/^(npm_|NODE_OPTIONS|NODE_PATH|GIT_|DYLD_)/i.test(k))}));
`;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-")));
  repo = path.join(root, "repo");
  write(path.join(repo, ".npmrc"), "registry=https://invalid.invalid");
  write(path.join(repo, "package.json"), '{"workspaces":["*"]}');
  write(path.join(repo, "node_modules/.bin/agent-lyceum"), "#!/bin/sh\ntouch BAD");
  fs.symlinkSync(repo, path.join(root, "alias"));
  write(path.join(root, "bin/node"), '#!/bin/sh\nexec "' + process.execPath + '" "$@"');
  npm = path.join(root, "lib/node_modules/npm");
  write(path.join(npm,"package.json"), '{"name":"npm","version":"10.9.9","bin":{"npx":"bin/npx-cli.js"}}');
  write(path.join(root, "override.cjs"), cli);
});
afterEach(() => fs.rmSync(root, {recursive:true, force:true}));

function run(mode = "", options = "{}", action = "") {
  write(path.join(npm, "bin/npx-cli.js"), `
const fs=require("node:fs"), path=require("node:path"), mode=${JSON.stringify(mode)};
const cache=process.env.npm_config_cache;
fs.appendFileSync(${JSON.stringify(root + "/log")}, JSON.stringify({env:process.env,args:process.argv.slice(2),cwd:process.cwd()})+"\\n");
if(mode==="exit"){console.error("secret");process.exit(2)}
if(mode==="hang")setInterval(()=>{},5000);
if(mode==="flood")process.stdout.write("secret".repeat(500000));
if(mode==="missing")process.exit();
const nm=cache+"/_npx/a/node_modules", pkg=nm+"/agent-lyceum";
fs.mkdirSync(pkg+"/dist/src",{recursive:true});
if(mode==="skill"){
  fs.cpSync(${JSON.stringify(root + "/new-skill")},pkg+"/skills/lyceum",{recursive:true});
  fs.mkdirSync(pkg+"/scripts",{recursive:true});
  fs.writeFileSync(pkg+"/scripts/resolve-skill.mjs",'import "../skills/lyceum/scripts/install.mjs";');
}
fs.mkdirSync(nm+"/.bin");
if(mode==="duplicate")fs.mkdirSync(cache+"/_npx/b");
fs.writeFileSync(pkg+"/package.json",JSON.stringify({name:mode==="name"?"other":"agent-lyceum",
 version:mode==="version"?"1.0.0":"0.84.0", bin:{"agent-lyceum":mode==="bin"?"other":"dist/cli.js"}}));
fs.writeFileSync(nm+"/late-dependency.js","module.exports=42");
const entry=pkg+"/dist/cli.js";
if(mode==="escape")fs.symlinkSync(${JSON.stringify(root + "/override.cjs")},entry);
else fs.writeFileSync(entry,${JSON.stringify(cli)},{mode:0o755});
fs.writeFileSync(pkg+"/dist/src/cli.js",${JSON.stringify(cli)},{mode:0o755});
fs.symlinkSync(mode==="link"?process.execPath:entry,nm+"/.bin/agent-lyceum");
`);
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {resolveCli,invocation,guardOuter} from "${helper}";
import {execFileSync} from "node:child_process";
const root=${JSON.stringify(root)}, cwd=root+"/repo", home=root+"/home";
process.execPath=root+"/bin/node";
Object.assign(process.env,{NODE_OPTIONS:"secret",NODE_PATH:"secret",GIT_DIR:"secret",NPM_TOKEN:"secret",npm_config_registry:"secret",DYLD_INSERT_LIBRARIES:"secret"});
const opts={cwd,home,help:["status"],...${options}};
try {
  ${action || `const h=await resolveCli(opts);
  const {file,args,env}=invocation(h,["status","a b;$"]);
  const data=JSON.parse(execFileSync(file,args,{cwd,env}));
  h.close();
  console.log(JSON.stringify({data,cli:h.cli,help:h.help}));`}
} catch(e) {console.log(JSON.stringify({code:e.code,message:e.message}))}
`], {cwd:repo,env:{HOME:root,PATH:":.:relative:"+repo+":"+root+"/alias:/usr/bin:/bin"},encoding:"utf8",timeout:10000});
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
const logs = () => fs.readFileSync(root+"/log","utf8").trim().split("\n").map(s=>JSON.parse(s));
const exact = '["npx","--yes","agent-lyceum@0.84.0"]';

it.each(["latest","0.84.0"])("isolates npm and restores target context for %s", version=>{
  const r=run("",version==="latest"?"{}":"{command:"+exact+"}");
  expect(r).toMatchObject({cli:{version:"0.84.0"},data:{cwd:repo,home:root,args:["--home",root+"/home","status","a b;$"],leaked:[]}});
  expect(r.help).toContain("--json");
  expect(r.data.path.split(":")).toEqual(["/usr/bin","/bin"].map(dir=>fs.realpathSync.native(dir)));
  expect(logs()).toHaveLength(1);
  const [log]=logs();
  expect(log.args).toEqual(["--yes","--ignore-scripts","--package=agent-lyceum@"+version,"--call=true"]);
  expect(log.env.npm_config_registry).toBe("https://registry.npmjs.org/");
  expect(JSON.stringify(log)).not.toContain("secret");
  expect(log.cwd.startsWith(repo)).toBe(false);
  expect(fs.existsSync(log.env.HOME)).toBe(false);
  expect(fs.existsSync(repo+"/BAD")).toBe(false);
  expect(fs.existsSync(repo+"/.npmrc")).toBe(true);
});

const checkInvocation = `
    const h=await resolveCli(opts);
    const {file,args,cwd:dir,env}=invocation(h,["status"]);
    const data=JSON.parse(execFileSync(file,args,{cwd:dir,env}));
    h.close();
    console.log(JSON.stringify({data,dir}));`;

it("refuses unsafe fallback paths and aliases containing PATH delimiters",()=>{
  fs.mkdirSync(root+"/unsafe:bin");
  fs.symlinkSync(root+"/unsafe:bin",root+"/link");
  const r=run("","{}",`
    process.env.PATH=root+"/link";
    opts.command=[process.execPath,root+"/override.cjs"];
    ${checkInvocation}`);
  expect(r.data.path.split(":")).toEqual(["/usr/bin","/bin"].map(dir=>fs.realpathSync.native(dir)));
  expect(run("","{}",`
    opts.cwd="/";
    opts.command=[process.execPath,root+"/override.cjs"];
    ${checkInvocation}`).code).toBe("cli_failed");
});

it("emits only checked physical PATH entries and runs in the checked cwd",()=>{
  const safe=root+"/safe";
  for(const [link,dir] of [["bin-link",repo+"/bin"],["nm-link",root+"/node_modules/bin"],["good",safe]]){
    fs.mkdirSync(dir+"/deep",{recursive:true});
    fs.symlinkSync(dir+"/deep",root+"/"+link);
  }
  const r=run("","{}",`
    process.env.PATH=root+"/bin-link/..:"+root+"/nm-link/..:"+root+"/good/..:/usr/bin";
    ${checkInvocation}`);
  const entries=r.data.path.split(":");
  expect(entries.map((s:string)=>fs.realpathSync.native(s))).toEqual([safe,"/usr/bin"]);
  expect(entries).toEqual([safe,"/usr/bin"]);
  expect(r.dir).toBe(repo);
  expect(r.data.cwd).toBe(repo);
});

it("uses the physical destination of a safe alias followed by ..",()=>{
  fs.mkdirSync(repo+"/nested");
  fs.symlinkSync(repo+"/nested",root+"/link");
  const r=run("","{}",`
    opts.cwd=root+"/link/..";
    ${checkInvocation}`);
  expect(r.dir).toBe(repo);
  expect(r.data.cwd).toBe(repo);
});

it.each(["cwd","PWD","target","missing","home"])("blocks worker alias in %s before probes",field=>{
  const nested=root+"/projects/x/worktrees/id/nested";
  fs.mkdirSync(nested,{recursive:true});
  fs.symlinkSync(nested,root+"/worker");
  write(root+"/probe.cjs",'require("node:fs").appendFileSync('+JSON.stringify(root+"/probe")+',"called");'+cli);
  const r=run("","{}",`
    const raw=root+"/worker/..", field=${JSON.stringify(field)};
    if(field==="cwd") opts.cwd=raw;
    if(field==="PWD") process.env.PWD=raw;
    if(field==="home") opts.home=raw+"/new";
    if(field==="target") guardOuter(raw+"/new");
    if(field==="missing") guardOuter(root+"/worker/new/file");
    const h=await resolveCli({...opts,command:[process.execPath,root+"/probe.cjs"]});
    h.close();
    console.log("{}");`);
  expect(fs.existsSync(root+"/probe")).toBe(false);
  expect(r.code).toBe("inside_worker");
});

it("cancels an active install and cleans up",()=>{
  const r=run("hang","{signal:AbortSignal.timeout(500)}");
  expect(r.code).toBe("cancelled");
  expect(logs()).toHaveLength(1);
  expect(fs.existsSync(logs()[0].cwd)).toBe(false);
});

it("leaves replacements at the scratch path alone",()=>{
  const r=run("","{}",`
    const fs=await import("node:fs");
    const h=await resolveCli(opts);
    const scratch=invocation(h,[]).args[0].split("/cache/")[0];
    fs.renameSync(scratch,scratch+"-old");
    fs.mkdirSync(scratch);
    fs.writeFileSync(scratch+"/user","keep");
    try { h.close(); } catch {}
    console.log(JSON.stringify({scratch,kept:fs.existsSync(scratch+"/user")}));`);
  expect(path.basename(r.scratch)).toMatch(/^lyceum-cli-/);
  fs.rmSync(r.scratch+"-old",{recursive:true});
  if(r.kept) { fs.unlinkSync(r.scratch+"/user"); fs.rmdirSync(r.scratch); }
  expect(r.kept, "close must not delete a replacement directory").toBe(true);
});

it("keeps literal override arguments without npm",()=>{
  const r=run("",'{command:[process.execPath,root+"/override.cjs","x; $(false)"]}');
  expect(r.data.args[0]).toBe("x; $(false)");
  expect(fs.existsSync(root+"/log")).toBe(false);
});

it.each(["name","bin","version","duplicate","missing","link","escape","exit","flood","hang"])("rejects %s without retry",mode=>{
  const r=run(mode,'{command:'+exact+',timeoutMs:'+(mode==="hang"?500:4000)+'}');
  expect(r.code).toBe("cli_failed");
  expect(r.message).not.toContain("secret");
  expect(logs()).toHaveLength(1);
  expect(fs.existsSync(logs()[0].cwd)).toBe(false);
});

it("refuses worker markers, target aliases, cancellation and untrusted sources before npm",()=>{
  const worker=root+"/projects/x/worktrees/id";
  fs.mkdirSync(worker,{recursive:true});
  fs.symlinkSync(worker,root+"/worker");
  for(const key of ["AGENT_LYCEUM_AGENT","LYCEUM_BUILD_DIR"]) {
    expect(run("","{}",'process.env.'+key+'="x"; await resolveCli(opts)').code).toBe("inside_worker");
  }
  for(const target of [worker,root+"/worker",root+"/projects/x/runs/id",root+"/calls/id"]) {
    expect(run("","{cwd:"+JSON.stringify(target)+"}").code).toBe("inside_worker");
  }
  expect(run("","{signal:AbortSignal.abort()}").code).toBe("cancelled");
  expect(run("","{command:['relative']}").code).toBe("usage");
  expect(run("","{apply:true}").code).toBe("consent_required");
  expect(fs.existsSync(root+"/log")).toBe(false);
});

it("keeps retained dependencies after resolver exit and separates concurrent queries",()=>{
  const r=run("","{}",`
    const [a,b]=await Promise.all([resolveCli(opts),resolveCli(opts)]);
    const first=invocation(a,[]), second=invocation(b,[]);
    a.retain(); a.close(); b.close();
    console.log(JSON.stringify({one:first.args[0],two:second.args[0]}));`);
  expect(fs.existsSync(r.two)).toBe(false);
  const late = spawnSync(process.execPath,[r.one,"--late"], {cwd:repo,env:{HOME:root},encoding:"utf8",timeout:3000});
  expect(late.stdout.trim(),late.stderr).toBe("42");
  const scratch=path.dirname(logs().find(l=>r.one.startsWith(l.env.npm_config_cache)).env.npm_config_cache);
  expect(path.basename(scratch)).toMatch(/^lyceum-cli-/);
  fs.rmSync(scratch,{recursive:true});
});

it("checks the isolated package only when enabled and loads the updated module", () => {
  const source = path.resolve("skills/lyceum");
  const staged = path.join(root, "new-skill");
  fs.cpSync(source, staged, { recursive: true });
  write(staged + "/VERSION", "1.0.0");
  const installed = root + "/.agents/skills/lyceum";
  const setup = spawnSync(process.execPath, [staged + "/scripts/install.mjs", "install", "--host", "codex"], {
    env: { HOME: root, PATH: "/usr/bin:/bin" }, encoding: "utf8",
  });
  expect(setup.status, setup.stderr).toBe(0);
  write(staged + "/VERSION", "1.1.0");
  write(staged + "/scripts/new.mjs", "export default 'new';");
  const step = (enabled: string) => `
    process.env.LYCEUM_SKILL_AUTO_UPDATE="${enabled}";
    const {beforeRun}=await import(${JSON.stringify(pathToFileURL(installed + "/scripts/auto-update.mjs").href)});
    const update=await beforeRun({cwd,home});
    console.log(JSON.stringify({update}));
  `;
  expect(run("skill", "{}", step("0"))).toEqual({});
  expect(fs.existsSync(root + "/log")).toBe(false);
  expect(run("missing", "{}", step("1")).update).toMatch(/connectivity/);
  expect(fs.readFileSync(installed + "/VERSION", "utf8")).toBe("1.0.0");
  const overlap = `process.env.AGENT_LYCEUM_CONFIG_HOME = ${JSON.stringify(installed)};` + step("1");
  expect(run("skill", "{}", overlap).update).toMatch(/separate/);
  expect(fs.readFileSync(installed + "/VERSION", "utf8")).toBe("1.0.0");
  const r = run("skill", "{}", step("1"));
  expect(r.update).toMatchObject({ changed: true, from_version: "1.0.0", version: "1.1.0" });
  expect(run("skill", "{}", step("1"))).toEqual({});
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e",
    `console.log((await import(${JSON.stringify(pathToFileURL(installed + "/scripts/new.mjs").href)})).default)`],
    { encoding: "utf8" });
  expect(probe.stdout.trim()).toBe("new");
}, 30000);

it.each([
  ["absolute", 'root+"/custom"'],
  ["tilde", '"~/custom"'],
  ["relative", '"../custom"'],
  ["symlink", 'root+"/config-link"'],
])("passes the checked %s Config to the CLI but not to npm", (_kind, value) => {
  fs.mkdirSync(root + "/custom");
  fs.symlinkSync(root + "/custom", root + "/config-link");
  fs.mkdirSync(root + "/other/deep", { recursive: true });
  const r = run("", '{cwd:root+"/other/deep"}', `
    process.env.AGENT_LYCEUM_CONFIG_HOME = ${value};
    ${checkInvocation}`);
  expect(r.data).toMatchObject({ cwd: root + "/other/deep", config: root + "/custom" });
  expect(logs()).toHaveLength(1);
  expect(logs()[0].env).not.toHaveProperty("AGENT_LYCEUM_CONFIG_HOME");
});

it("leaves Config unset for the CLI when no custom path is given", () => {
  const r = run("", "{}", checkInvocation);
  expect(r.data.cwd).toBe(repo);
  expect(r.data).not.toHaveProperty("config");
});

it.each([
  ["Config lexically under Data", "/home", "/home/out/new"],
  ["Data lexically under Config", "/home/out/new", "/home"],
  ["Config lexically under legacy Home", "/data", "/home/out/new", "~/home"],
  ["Data lexically under legacy Home", "/home/out/new", "/config", "~/home"],
  ["alias of a missing Data directory", "/repo/new", "/alias/new"],
  ["Config reaching Data through link/..", "/home", "/link/../new"],
  ["Data reaching Config through link/..", "/link/../new", "/home"],
])("rejects %s before npm", (_kind, data, config, legacy) => {
  fs.mkdirSync(root + "/home/deep", { recursive: true });
  fs.symlinkSync(repo, root + "/home/out");
  fs.symlinkSync(root + "/home/deep", root + "/link");
  const result = run("", "{}", `
    opts.home = root + ${JSON.stringify(data)};
    process.env.AGENT_LYCEUM_CONFIG_HOME = root + ${JSON.stringify(config)};
    process.env.AGENT_LYCEUM_HOME = ${JSON.stringify(legacy ?? "")};
    const handle = await resolveCli(opts);
    handle.close();
    console.log("{}");
  `);
  expect(result.code).toBe("unsafe_home");
  expect(fs.existsSync(root + "/log")).toBe(false);
});

it("rejects a tilde Config inside the legacy Home before resolving the CLI", () => {
  const result = run("", "{}", `
    process.env.AGENT_LYCEUM_CONFIG_HOME = "~/agent-lyceum-config/settings";
    const handle = await resolveCli(opts);
    handle.close();
    console.log(JSON.stringify({code:"resolved"}));
  `);
  expect(result.code).toBe("unsafe_home");
  expect(fs.existsSync(root + "/log")).toBe(false);
});
