import { createHash } from "node:crypto";
import { expect, test, onTestFinished, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verificationGap, dependencyGate, dependencyConsent, prepareDependencies } from "../src/dependency-install.js";
import { listAttempts, loadClaim, setFaultHook } from "../src/message-store.js";
import { runTeam } from "../src/dispatcher.js";
import { loadRunState } from "../src/run-store.js";
import { outboxDir } from "../src/policy.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, git, initGitRepo, makeEnv, write } from "./helpers.js";
vi.mock("../src/semantic-invoker.js", () => import("./semantic-fixture.js"));

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "install-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "repo");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
  for (const d of [".", "web"]) {
    mkdirSync(join(cwd, d), { recursive: true });
    writeFileSync(join(cwd, d, "package.json"), '{"name":"fixture","version":"1.0.0"}');
    writeFileSync(
      join(cwd, d, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } } }),
    );
  }
  return {
    home,
    cwd,
    policy: {
      manager: "npm" as const,
      version: execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
      registry: "https://registry.npmjs.org/",
      directories: [".", "web"],
    },
  };
}
test("authorized clean root and web are prepared before verification", async () => {
  const f = fixture();
  for (const d of [".", "web"]) {
    write(join(f.cwd, d, "package.json"), JSON.stringify({
      name: "fixture", version: "1.0.0", scripts: { postinstall: "exit 42" },
    }));
  }
  const status = () => execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: f.cwd, encoding: "utf8" });
  const before = status();
  prepareDependencies(f, [".", "web"]);
  expect(status()).toBe(before);
  for (const d of [".", "web"]) expect(existsSync(join(f.cwd, d, "node_modules"))).toBe(true);
  const rows = fs.readFileSync(join(f.home, "install.jsonl"), "utf8").trim().split("\n");
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(JSON.parse(row)).toMatchObject({ command: ["npm", "ci", "--ignore-scripts"], exit: 0 });
});

// Deterministic offline resolver. The real npm and pnpm smoke tests above
// and below use dependency-free projects and cannot require a registry.
// Static header and registration fixture only. Never load this as code.
type Platform = "darwin" | "linux";

// Only the synchronous gate sees the simulated target. No package code is loaded.
function checkTarget(platform: Platform, check: () => string | undefined) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: platform });
    return check();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

function addonHeader(platform: Platform, arch = process.arch, symbol = "napi_register_module_v1") {
  const bytes = Buffer.alloc(128);
  if (platform === "darwin") {
    bytes.writeUInt32LE(0xfeedfacf);
    bytes.writeUInt32LE(arch === "arm64" ? 0x100000c : 0x1000007, 4);
  } else {
    bytes.writeUInt32BE(0x7f454c46);
    bytes[4] = 2;
    bytes[5] = 1;
    bytes.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
  }
  bytes.write(symbol, 64);
  return bytes;
}
function manager(root: string, mode = "ok") {
  const file = join(root, "npm");
  writeFileSync(
    file,
    `#!${process.execPath}
const fs=require('fs');
const args=process.argv.slice(2);
if(args.includes('--version')){console.log('10.0.0');process.exit(0)}
if(args[0]==='run')process.exit(require('child_process').spawnSync('./node_modules/.bin/tsc',{stdio:'inherit'}).status);
if(!args.includes('--ignore-scripts'))process.exit(2);
if('${mode}'==='offline'){console.error('ENOTFOUND /private/token SECRET');process.exit(1)}
const pkg=JSON.parse(fs.readFileSync('package.json'));
if(args.includes('--package-lock-only')){
 const packages={"":pkg};
 for(const [name,version] of Object.entries({...pkg.dependencies,indirect:'2.0.0'}))
  packages['node_modules/'+name]={version,resolved:'https://registry.npmjs.org/'+name,integrity:'sha512-AA=='};
 fs.writeFileSync('package-lock.json',JSON.stringify({lockfileVersion:3,packages})); process.exit(0);
}
if(args[0]!=='ci')process.exit(3);
fs.mkdirSync('node_modules/.bin',{recursive:true});
for(const name of Object.keys(pkg.dependencies??{})){
 fs.mkdirSync('node_modules/'+name,{recursive:true});
 if('${mode}'!=='scripts')fs.writeFileSync('node_modules/'+name+'/index.js','');
 fs.writeFileSync('node_modules/'+name+'/package.json' ,JSON.stringify({name,main:'index.js',scripts:${mode === "scripts" ? "{install:'build'}" : "{}"}}));
}
const mode='${mode}';
const artifacts={
 darwin:Buffer.from('${addonHeader("darwin").toString("base64")}','base64'),
 linux:Buffer.from('${addonHeader("linux").toString("base64")}','base64')
};
if(mode.startsWith('addon-')||['nested','physical','unknown','native','prebuilt','optional','complete'].includes(mode)){
 const root=mode==='physical'?'node_modules/.pnpm/child@1.0.0/node_modules/child':'node_modules/typescript/node_modules/child';
 fs.mkdirSync(root,{recursive:true});
 const meta={name:'child',version:'1.0.0',scripts:{postinstall:'exit 1'}};
 if(mode==='nested')meta.exports={'.':'./missing.js'};
 if(mode==='physical')meta.bin={child:'./missing.js'};
 if(mode.startsWith('addon-')){
   fs.writeFileSync(root+'/binding.gyp','{"targets":[{"target_name":"child"}]}');
   meta.gypfile=true;
   meta.main='index.js';
   fs.writeFileSync(root+'/index.js','');
   meta.scripts=mode==='addon-implicit'?{}:{install:mode.slice(6)};
 }
 if(mode==='addon-node-pre-gyp install --fallback-to-build'){
   meta.binary={module_name:'child',module_path:'lib/binding/{node_abi}-{platform}-{arch}'};
   for(const [platform,artifact] of Object.entries(artifacts)){
     const dir=root+'/lib/binding/node-v'+process.versions.modules+'-'+platform+'-'+process.arch;
     fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(dir+'/child.node',artifact);
   }
 }
 if(mode==='addon-node-gyp-build --universal'){
   meta.scripts.install='node-gyp-build';
   for(const [platform,artifact] of Object.entries(artifacts)){
     const dir=root+'/prebuilds/'+platform+'-x64+arm64';
     fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(dir+'/node.napi.node',artifact);
   }
 }
 if(mode==='complete'){
   meta.gypfile=false; // JS-only entry explicitly opts out of npm's implicit build.
   fs.writeFileSync(root+'/binding.gyp','');
   meta.main='index.js';
   fs.writeFileSync(root+'/index.js','');
 }
 if(['prebuilt','native','optional'].includes(mode)){
  fs.writeFileSync(root+'/binding.gyp','');
  meta.scripts.install='node-gyp rebuild';
  // Model a multi-target release with the same contents on every test host.
  if(mode==='optional')meta.optionalDependencies={};
  if(mode!=='native')for(const target of ['darwin-arm64','darwin-x64','linux-arm64','linux-x64']){
    const name='child-'+target;
    if(mode==='optional')meta.optionalDependencies[name]='1.0.0';
    const dir=mode==='optional'?'node_modules/'+name:root+'/prebuilds/'+target;
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(dir+'/child.node',artifacts[target.split('-')[0]]);
  }
 }
 fs.writeFileSync(root+'/package.json',JSON.stringify(meta));
}
if(mode.startsWith('layers')){
 const dir='node_modules/typescript/';
 const entry=mode==='layers-review-esm'?'cli.mjs':mode==='layers-module'?'index.cjs':'cli.js';
 const installer=entry==='cli.js'?'install.mjs':'install.cjs';
 fs.writeFileSync(dir+installer, "throw Error('lifecycle forbidden');downloadBinary('bin/tool')");
 const prefix="const path=require('node:path'), cp=require('node:child_process');";
 const wrappers={
   'layers-review-variable':prefix+"const file=path.join(__dirname,'bin','tool'); const r=cp.spawnSync(file); if(r.error) throw r.error;",
   'layers-review-exec':prefix+"cp.execFileSync(path.join(__dirname,'bin','tool'))",
   'layers-review-resolve':prefix+"const r=cp.spawnSync(path.resolve(__dirname,'bin/tool')); if(r.error) throw r.error;",
   'layers-review-async':prefix+"cp.spawn(path.join(__dirname,'bin','tool'))",
   'layers-review-esm':"import './bin/tool.mjs'",
   'layers-module':"require('./bin/tool.cjs')",
 };
 fs.writeFileSync(dir+entry, wrappers[mode] ??
   "const r=require('node:child_process').spawnSync(require('path').join(__dirname,'bin','tool')); if(r.error) throw r.error;process.exit(r.status)");
 fs.writeFileSync(dir+'package.json',JSON.stringify({name:"typescript",version:"1.0.0",main:entry,bin:entry,scripts:{postinstall:"node "+installer}}));
 fs.writeFileSync('node_modules/.bin/tsc','#!/bin/sh\\nexec node '+dir+entry+'\\n',{mode:0o755});
}else if(mode!=='scripts')fs.writeFileSync('node_modules/.bin/tsc','#!/bin/sh\\nexit 0\\n',{mode:0o755});
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", root + ":" + process.env.PATH);
  onTestFinished(() => vi.unstubAllEnvs());
}
const manifest = JSON.stringify({ dependencies: { typescript: "1.0.0" }, scripts: { check: "tsc" } });
const lock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": JSON.parse(manifest),
    "node_modules/typescript": {
      version: "1.0.0",
      integrity: "sha512-AA==",
      resolved: "https://registry.npmjs.org/typescript",
    },
  },
});
function setup(mode = "ok") {
  const f = fixture();
  manager(f.home, mode);
  for (const d of [".", "web"]) {
    write(join(f.cwd, d, "package.json"), manifest);
    write(join(f.cwd, d, "package-lock.json"), lock);
  }
  const projectRoot = join(f.home, "project");
  const g = { ...f, projectRoot, repo: f.cwd, commands: ["npm run check"] };
  const consent = (token?: string) => dependencyConsent(f.home, projectRoot, f.cwd, token);
  const approve = () => consent(consent().token);
  return { ...g, approve, consent, gate: (initial = true) => dependencyGate(g, initial) };
}

test.each(["unapproved", "verification-only"])(
  "%s lists needs without install; one project grant prepares both, no reinstall",
  (mode) => {
    const f = setup();
    if (mode === "verification-only") write(join(f.projectRoot, "verification.json"), '{"approved":true}');
    expect(f.gate()).toContain("project approval");
    expect(existsSync(join(f.home, "install.jsonl"))).toBe(false);
    expect(f.consent().policy).toEqual({ ...f.policy, version: "10.0.0" });
    f.approve();
    expect(f.gate()).toBeUndefined();
    expect(f.gate()).toBeUndefined();
    const rows = fs.readFileSync(join(f.home, "install.jsonl"), "utf8").trim().split("\n");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0]!)).toMatchObject({
      command: ["npm", "ci", "--ignore-scripts"],
      exit: 0,
      elapsedMs: expect.any(Number),
    });
    fs.rmSync(join(f.cwd, "web/node_modules"), { recursive: true });
    fs.rmSync(join(f.cwd, "node_modules"), { recursive: true });
    expect(f.gate()).toBeUndefined();
    expect(fs.readFileSync(join(f.home, "install.jsonl"), "utf8").trim().split("\n")).toHaveLength(4);
  },
);
test.each(["linked", "visible", "missing", "registry", "mismatch"])("refuses %s installs", (mode) => {
  const f = fixture();
  if (mode === "linked") fs.symlinkSync(f.home, join(f.cwd, "node_modules"));
  if (mode === "visible") fs.unlinkSync(join(f.cwd, ".gitignore"));
  if (mode === "missing") fs.unlinkSync(join(f.cwd, "package-lock.json"));
  if (mode === "registry")
    write(join(f.cwd, "package-lock.json"), lock.replace("registry.npmjs.org", "example.invalid"));
  if (mode === "mismatch") {
    manager(f.home);
    f.policy.version = "10.0.0";
    write(join(f.cwd, "package.json"), manifest);
  }
  expect(() => prepareDependencies(f, ["."])).toThrow(/Linked|ignored|Missing|Registry|mismatch/);
});
test("offline logs only fixed argv, exit and elapsed time; incomplete resume retries", () => {
  const f = setup("offline");
  f.gate();
  f.approve();
  expect(f.gate()).toContain("Offline");
  const log = fs.readFileSync(join(f.home, "install.jsonl"), "utf8");
  expect(log).not.toMatch(/SECRET|private|token/);
  expect(JSON.parse(log).exit).toBe(1);
  for (const d of [".", "web"]) write(join(f.cwd, d, "node_modules/typescript/package.json"), "{}");
  expect(f.gate(false)).toContain("Offline");
  manager(f.home);
  expect(f.gate(false)).toBeUndefined();
});
test("names the missing required tool without inferring script requirements", () => {
  const f = setup("scripts");
  f.gate();
  f.approve();
  expect(f.gate()).toContain("node_modules/.bin/tsc");
  expect(f.gate(false)).toContain("node_modules/.bin/tsc");
});
test("changes after approval invalidate the entire transitive preview", () => {
  const f = setup();
  f.gate();
  f.approve();
  expect(f.gate()).toBeUndefined();
  const change = (v: string) => write(join(f.cwd, "package.json"), manifest.replace("1.0.0", v));
  change("2.0.0");
  expect(f.gate(false)).toContain("indirect");
  const old = f.approve();
  change("3.0.0");
  expect(f.gate(false)).toContain("3.0.0");
  expect(() => f.consent(old.token)).toThrow();
  expect(fs.readFileSync(join(f.cwd, "package-lock.json"), "utf8")).toBe(lock);
  f.approve();
  expect(f.gate(false)).toBeUndefined();
  expect(fs.readFileSync(join(f.cwd, "package-lock.json"), "utf8")).toContain("3.0.0");
});

test.each([
  "layers",
  "layers-review-variable",
  "layers-review-exec",
  "layers-review-resolve",
  "layers-review-async",
  "layers-review-esm",
  "layers-module",
  "layers-before",
  "layers-after",
  "layers-error",
  "layers-drift",
  "layers-command",
  "layers-lock",
  "normal",
  "before-route",
  "claim:marked",
  "claim:moved",
  "baseline persisted",
  "cli",
])(
  "Solo pauses before wake and before done, then finishes the same run with approved lock: %s",
  async (mode) => {
    const env = makeEnv();
    onTestFinished(() => env.cleanup());
    manager(env.root);
    initGitRepo(env.repo, {
      ".gitignore": "node_modules/\n",
      "package.json": manifest,
      "package-lock.json": lock,
      "web/package.json": manifest,
      "web/package-lock.json": lock,
    });
    write(join(env.repo, ".gitignore"), "node_modules/\n");
    git(env.repo, "commit", "-am", "ignore modules");
    env.editProjectYaml((y) => y + '\nverify:\n  commands: [{ name: check, run: "npm run check", timeout_sec: 10 }]\n');
    const project = env.project();
    project.verify = {
      commands: [{ name: "check", run: "npm run check", timeout_sec: 10 }],
      max_rejections: 1,
      cross_runtime: true,
      bind_task: false,
    };
    const runDir = join(project.paths.runs, "run-install");
    const task = prepareTask({ text: "add a package", cwd: env.root, runDir });
    let work = "";
    let wakes = 0;
    const opts: Parameters<typeof runTeam>[0] = {
      project,
      runDir,
      task,
      soloAgent: "fe-member",
      log: () => {},
      invoker: async (input) => {
        work = input.workspace!.dir;
        if (wakes++ > 0) return { ok: true, text: "", exitCode: 0, timedOut: false };
        const cwd = input.workspace!.dir;
        for (const d of [".", "web"]) expect(existsSync(join(cwd, d, "node_modules/.bin/tsc"))).toBe(true);
        expect(execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" })).toBe("");
        write(join(cwd, "package.json"), manifest.replace('"typescript"', '"extra":"1.0.0","typescript"'));
        write(
          join(outboxDir(input.project, input.agent.name), "done.md"),
          "---\ntype: done\nsubject: added\noutcome: completed\n---\n" + FULL_DONE,
        );
        return { ok: true, text: "", exitCode: 0, timedOut: false };
      },
    };
    const first = await runTeam(opts);
    expect(first.outcomeNote).toContain("project approval");
    expect(wakes).toBe(0);
    const resume = () => {
      const consent = () =>
        JSON.parse(
          execFileSync(
            process.execPath,
            [
              "--import",
              join(process.cwd(), "node_modules/tsx/dist/loader.mjs"),
              join(process.cwd(), "src/cli.ts"),
              "--home",
              env.home,
              "status",
              "--dependencies",
              "--task-id",
              first.runId,
              "-p",
              project.name,
              "--json",
            ],
            {
              cwd: env.repo,
              encoding: "utf8",
              env: { HOME: env.root, PATH: process.env.PATH, AGENT_LYCEUM_CONFIG_HOME: env.config },
            },
          ),
        );
      const preview = consent();
      expect(preview).toMatchObject({
        schema: "dependency-consent/1",
        project: project.name,
        run_id: first.runId,
        approved: false,
      });
      if (mode === "cli" && preview.kind === "change") {
        for (const exe of ["codex", "claude"])
          writeFileSync(join(env.root, exe), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        manager(env.root, "offline");
        const output = spawnSync(
          process.execPath,
          [
            "--import",
            join(process.cwd(), "node_modules/tsx/dist/loader.mjs"),
            join(process.cwd(), "src/cli.ts"),
            "--home",
            env.home,
            "resume",
            first.runId,
            "-p",
            project.name,
            "--approve-dependencies",
            preview.token,
          ],
          {
            cwd: env.repo,
            encoding: "utf8",
            env: { HOME: env.root, PATH: process.env.PATH, AGENT_LYCEUM_CONFIG_HOME: env.config },
          },
        );
        expect(output.stdout).toContain("Offline");
        expect(output.status).toBe(2);
        manager(env.root);
      } else expect(dependencyConsent(runDir, project.paths.root, project.dir, preview.token).approved).toBe(true);
      return runTeam({ ...opts, task: undefined, resume: loadRunState(runDir) });
    };
    const second = await resume();
    expect(second.outcomeNote).toContain("indirect");
    expect(second.outcomeNote).toContain("extra");
    const crash = mode === "before-route" || mode.startsWith("claim:");
    if (crash) {
      setFaultHook((step) => {
        if (step === (mode === "before-route" ? "dependencies:before-route" : mode)) throw new Error("route crash");
      });
      try {
        await expect(resume()).rejects.toThrow("route crash");
      } finally {
        setFaultHook(undefined);
      }
      expect(
        JSON.parse(fs.readFileSync(join(runDir, "dependency-progress.json"), "utf8")).checked.output.length,
      ).toBeGreaterThan(1);
    }
    if (mode === "baseline persisted") {
      const spy = crashAfterBaseline(runDir);
      try {
        expect((await resume()).outcomeNote).toContain("Cannot safely validate");
      } finally {
        spy.mockRestore();
      }
      const checked = JSON.parse(fs.readFileSync(join(runDir, "dependency-progress.json"), "utf8")).checked;
      const attempt = listAttempts(runDir).find((a) => a.status === "output_ready")!;
      expect(checked.output).toEqual([attempt.id, ...loadClaim(runDir, attempt.claim_id).message_ids]);
      const policy = join(project.paths.root, "dependency-install.json");
      const grant = JSON.parse(fs.readFileSync(policy, "utf8"));
      grant.policy.directories.splice(1, 0, "extra");
      write(policy, JSON.stringify(grant));
      for (let i = 0; i < 2; i++) {
        const paused = await runTeam({ ...opts, task: undefined, resume: loadRunState(runDir) });
        expect(paused.outcomeNote).toContain("change approval");
        expect(loadClaim(runDir, attempt.claim_id).status).toBe("output_ready");
        expect(installs(runDir)).toBe(3);
      }
    }
    const layers = mode.startsWith("layers");
    const retry = () => runTeam({ ...opts, task: undefined, resume: loadRunState(runDir) });
    if (layers) {
      manager(env.root, mode);
      const rel = mode === "layers-review-esm" ? "bin/tool.mjs" : mode === "layers-module" ? "bin/tool.cjs" : "bin/tool";
      const product = join(work, "node_modules/typescript", rel);
      const seam = mode.slice(7);
      if (seam === "before" || seam === "after") {
        setFaultHook((step) => {
          if (step === "dependencies:" + seam + "-repair") throw Error("repair crash");
        });
        try {
          await expect(resume()).rejects.toThrow("repair crash");
        } finally {
          setFaultHook(undefined);
        }
      }
      const missing = await (seam === "before" || seam === "after" ? retry() : resume());
      expect(missing.outcomeNote).toContain(rel);
      expect(missing.outcomeNote).toContain("typescript");
      expect(missing.outcomeNote).not.toContain(work);
      expect(missing.outcome).toBe("blocked");
      expect((await retry()).outcomeNote).toBe(missing.outcomeNote);
      const paused = loadRunState(runDir);
      expect(paused.verify_rejections ?? 0).toBe(0);
      expect(paused.verify ?? []).toHaveLength(0);
      expect(paused).toMatchObject({
        pending_repair: 0,
        dependency_checks: [
          {
            run: first.runId,
            done: expect.any(String),
            gap: { name: "typescript", version: "1.0.0", product: rel, lock: expect.any(String) },
            record: {
              passed: false,
              source: expect.any(String),
              commands_digest: expect.any(String),
              diff_hash: expect.any(String),
              commands: [{ exit: 1 }],
            },
          },
        ],
      });
      expect(fs.readFileSync(join(runDir, "log.jsonl"), "utf8")).not.toMatch(/"verify-(repeat|rejected)"/);
      for (const attempt of listAttempts(runDir)) expect(loadClaim(runDir, attempt.claim_id).status).toBe("committed");
      if (seam === "after")
        expect(fs.readdirSync(join(runDir, "verify")).filter((n) => n.endsWith(".log"))).toHaveLength(1);
      expect(wakes).toBe(1);
      expect(installs(runDir)).toBe(3);
      if (seam === "lock") {
        const file = join(work, "package-lock.json");
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        data.packages["node_modules/indirect"].version = "3.0.0";
        write(file, JSON.stringify(data));
        expect((await retry()).outcomeNote).toContain("change approval");
        expect(JSON.stringify(dependencyConsent(runDir, project.paths.root, project.dir).changes)).toContain(
          "indirect",
        );
        expect(installs(runDir)).toBe(3);
        expect(wakes).toBe(1);
        return;
      }
      if (mode === "layers") {
        const verify = project.verify;
        project.verify = undefined;
        expect((await retry()).outcomeNote).toContain("approved checks");
        project.verify = verify;
        const pkg = join(work, "node_modules/typescript/package.json");
        const saved = fs.readFileSync(pkg, "utf8");
        write(pkg, JSON.stringify({ ...JSON.parse(saved), version: "9.0.0" }));
        expect((await retry()).outcomeNote).toContain("inputs changed");
        expect(loadRunState(runDir).verify_rejections ?? 0).toBe(0);
        write(pkg, saved);
        fs.symlinkSync(env.root, join(product, ".."));
        expect((await retry()).outcomeNote).toContain("inputs changed");
        fs.unlinkSync(join(product, ".."));
      }
      if (seam === "drift" || seam === "command") {
        if (seam === "drift") write(join(work, "README.md"), "changed");
        else project.verify!.commands[0]!.timeout_sec = 11;
        expect((await retry()).outcomeNote).toContain("change approval");
        const check = dependencyConsent(runDir, project.paths.root, project.dir);
        expect(check.changes).toMatchObject([{ install: false, action: "recheck" }]);
        dependencyConsent(runDir, project.paths.root, project.dir, check.token);
        expect((await retry()).outcomeNote).toContain(rel);
      }
      write(
        product,
        mode === "layers-review-esm" ? "export default 42" : mode === "layers-module" ? "module.exports=42" : "#!/bin/sh\nexit " + (seam === "error" ? "1" : "0") + "\n",
      );
      fs.chmodSync(product, 0o755);
      if (seam === "error") {
        expect((await retry()).outcome).not.toBe("completed");
        expect(loadRunState(runDir).verify_rejections).toBe(1);
        return;
      }
    }
    const last = layers
      ? await retry()
      : crash
        ? await runTeam({ ...opts, task: undefined, resume: loadRunState(runDir) })
        : await resume();
    expect(last, last.outcomeNote).toMatchObject({ runId: first.runId, outcome: "completed" });
    expect(wakes).toBe(1);
    expect(installs(runDir)).toBe(mode === "cli" ? 4 : 3);
    const state = loadRunState(runDir);
    const events = fs.readFileSync(join(runDir, "log.jsonl"), "utf8").trim().split("\n");
    expect(events.filter((line) => JSON.parse(line).event === "done")).toHaveLength(1);
    if (layers) expect(state).not.toHaveProperty("pending_repair");
    expect(state.wakes.flatMap((w) => w.sent ?? []).filter((m) => m.type === "done")).toHaveLength(1);
    for (const attempt of listAttempts(runDir)) expect(loadClaim(runDir, attempt.claim_id).status).toBe("committed");
    expect(last.resultBranch?.files).toBe(mode === "layers-drift" ? 3 : 2);
    expect(loadRunState(runDir).verify?.[0]?.commands[0]?.exit).toBe(0);
    expect(existsSync(join(env.repo, "node_modules"))).toBe(false);
  },
  20000,
);

test("pnpm uses a frozen lock without lifecycle scripts in an isolated empty project", () => {
  const f = fixture();
  const pnpm = execFileSync("pnpm", ["--version"], {
    encoding: "utf8",
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0", COREPACK_DEFAULT_TO_LATEST: "0" },
  }).trim();
  fs.unlinkSync(join(f.cwd, "package-lock.json"));
  write(join(f.cwd, "package.json"), JSON.stringify({ name: "empty", scripts: { postinstall: "exit 42" } }));
  write(
    join(f.cwd, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n",
  );
  prepareDependencies({ ...f, policy: { ...f.policy, manager: "pnpm", version: pnpm } }, ["."]);
  expect(JSON.parse(fs.readFileSync(join(f.home, "install.jsonl"), "utf8"))).toMatchObject({
    command: ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"],
    exit: 0,
  });
});

test("an interrupted install cannot pass with apparently complete bins", () => {
  const f = setup();
  f.gate();
  f.approve();
  expect(f.gate()).toBeUndefined();
  const marker = join(f.home, "install-incomplete.json");
  write(marker, '["web"]');
  manager(f.home, "offline");
  expect(f.gate()).toContain("Offline");
  expect(existsSync(marker)).toBe(true);
  manager(f.home);
  expect(f.gate()).toBeUndefined();
  expect(existsSync(marker)).toBe(false);
});

test("grant is bound to project, manager version and directories", () => {
  const f = setup();
  f.gate();
  f.approve();
  const file = join(f.projectRoot, "dependency-install.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const changed of [
    { repo: f.home },
    { policy: { ...saved.policy, version: "9.0.0" } },
    { policy: { ...saved.policy, directories: ["."] } },
  ]) {
    write(file, JSON.stringify({ ...saved, ...changed }));
    expect(f.gate()).toContain("project approval");
    expect(existsSync(join(f.home, "install.jsonl"))).toBe(false);
  }
});

test("same-version lock change shows both package sources in consent", () => {
  const f = setup();
  f.gate();
  f.approve();
  expect(f.gate()).toBeUndefined();
  const next = JSON.parse(lock);
  const from = next.packages["node_modules/typescript"];
  for (const delta of [
    { name: "replacement" },
    { resolved: f.policy.registry + "replacement" },
    { integrity: "sha512-BB==" },
  ]) {
    const to = { ...from, ...delta };
    next.packages["node_modules/typescript"] = to;
    write(join(f.cwd, "package-lock.json"), JSON.stringify(next));
    expect(f.gate(false)).toContain("change approval required");
    expect(f.consent().changes).toMatchObject([
      { direct: [], locked: [{ name: "node_modules/typescript", from, to }] },
    ]);
  }
});

test.each(["alias", "bundle"])("supports npm registry %s entries", (mode) => {
  const f = setup();
  const data = JSON.parse(lock);
  const parent = data.packages["node_modules/typescript"];
  if (mode === "alias") parent.dependencies = { "string-width-cjs": "npm:string-width@^4.2.0" };
  else {
    parent.bundleDependencies = ["child"];
    data.packages["node_modules/typescript/node_modules/child"] = { version: "1.0.0", inBundle: true };
  }
  write(join(f.cwd, "package-lock.json"), JSON.stringify(data));
  prepareDependencies({ ...f, policy: { ...f.policy, version: "10.0.0" } }, ["."]);
});

test.each(["description", "specifier", "version", "snapshot", "tarball"])("pnpm validates sources in %s", (field) => {
  const f = setup();
  writeFileSync(
    join(f.home, "pnpm"),
    `#!${process.execPath}
if(process.argv.includes('--version'))console.log('10.0.0');
else require('fs').mkdirSync('node_modules');`,
    { mode: 0o755 },
  );
  fs.unlinkSync(join(f.cwd, "package-lock.json"));
  write(join(f.cwd, "package.json"), "{}");
  write(
    join(f.cwd, "pnpm-lock.yaml"),
    `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      uuid:
        specifier: ${field === "specifier" ? "git+https://example.invalid/a" : "^3.4.0"}
        version: ${field === "version" ? "link:../uuid" : "3.4.0"}
snapshots:
  uuid@3.4.0:
    dependencies:
      other: '${field === "snapshot" ? "file:../other" : "@scope/other@1.0.0(@scope/peer@2.0.0)"}'
packages:
  uuid@3.4.0:
    resolution: {integrity: sha512-AA==${field === "tarball" ? ", tarball: https://example.invalid/a" : ""}}
    deprecated: See https://v8.dev/blog
`,
  );
  const install = () =>
    prepareDependencies({ ...f, policy: { ...f.policy, manager: "pnpm", version: "10.0.0" } }, ["."]);
  if (field === "description") install();
  else {
    expect(install).toThrow(/Registry/);
    expect(existsSync(join(f.home, "install.jsonl"))).toBe(false);
  }
});

test("dual locks in unrelated fixture do not block a run", () => {
  const f = setup();
  write(join(f.cwd, "fixture/package.json"), "{}");
  write(join(f.cwd, "fixture/package-lock.json"), lock);
  write(join(f.cwd, "fixture/pnpm-lock.yaml"), "lockfileVersion: '9.0'");
  expect(dependencyGate({ ...f, commands: [] }, true)).toBeUndefined();
  write(join(f.cwd, "fixture/node_modules/.bin/tsc"), "#!/bin/sh\nexit 0");
  fs.chmodSync(join(f.cwd, "fixture/node_modules/.bin/tsc"), 0o755);
  expect(f.gate()).toContain("project approval");
  f.approve();
  expect(f.gate()).toBeUndefined();
  const other = setup();
  write(join(other.cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
  expect(other.gate()).toContain("Ambiguous package manager");
});

test.each(["success", "interrupted"])("cross-device installation: %s", (mode) => {
  const f = setup();
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith("/node_modules") || String(to).endsWith("/previous-modules"))
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    rename(from, to);
  });
  onTestFinished(() => {
    spy.mockRestore();
  });
  const modules = join(f.cwd, "node_modules");
  write(join(modules, "old"), "old");
  fs.symlinkSync("old", join(modules, "relative"));
  const install = () => prepareDependencies({ ...f, policy: { ...f.policy, version: "10.0.0" } }, ["."]);
  if (mode === "interrupted") {
    const copy = fs.cpSync;
    let interrupted = false;
    const fail = vi.spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
      if (!interrupted && (to === modules || String(to).startsWith(modules + "/"))) {
        interrupted = true;
        write(join(modules, "partial"), "incomplete");
        throw new Error("interrupted");
      }
      copy(from, to, options);
    });
    onTestFinished(() => {
      fail.mockRestore();
    });
    expect(install).toThrow(/copy failed/);
    expect(interrupted).toBe(true);
    expect(fs.readFileSync(join(modules, "old"), "utf8")).toBe("old");
    expect(fs.readlinkSync(join(modules, "relative"))).toBe("old");
    expect(existsSync(join(modules, "partial"))).toBe(false);
    expect(existsSync(join(f.home, "install-incomplete.json"))).toBe(true);
  }
  install();
  expect(existsSync(join(f.home, "install-incomplete.json"))).toBe(false);
  expect(existsSync(join(f.cwd, "node_modules/.bin/tsc"))).toBe(true);
});

test.each(["occupied", "linked destination", "linked source", "backup failure"])(
  "cross-device protection: %s",
  (mode) => {
    const f = setup();
    const modules = join(f.cwd, "node_modules");
    const outside = join(f.home, "outside");
    write(join(outside, "sentinel"), "outside");
    if (mode === "backup failure") write(join(modules, "old"), "old");
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to !== modules && !String(to).endsWith("/previous-modules")) return rename(from, to);
      if (mode === "occupied") write(join(modules, "existing"), "keep");
      if (mode === "linked destination") fs.symlinkSync(outside, modules);
      if (mode === "linked source") {
        rename(from, String(from) + ".original");
        fs.symlinkSync(outside, from);
      }
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    });
    onTestFinished(() => { spy.mockRestore(); });
    if (mode === "backup failure") {
      const fail = vi.spyOn(fs, "cpSync").mockImplementationOnce(() => { throw new Error("backup failed"); });
      onTestFinished(() => { fail.mockRestore(); });
    }
    const install = () => prepareDependencies({ ...f, policy: { ...f.policy, version: "10.0.0" } }, ["."]);
    expect(install).toThrow(mode === "linked source" ? /unsafe node_modules/ :
      mode === "backup failure" ? /copy failed/ : /EEXIST/);
    expect(existsSync(join(f.home, "install-incomplete.json"))).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(["sentinel"]);
    expect(fs.readFileSync(join(outside, "sentinel"), "utf8")).toBe("outside");
    if (mode === "occupied") expect(fs.readFileSync(join(modules, "existing"), "utf8")).toBe("keep");
    if (mode === "linked destination") expect(fs.readlinkSync(modules)).toBe(outside);
    if (mode === "linked source") expect(existsSync(modules)).toBe(false);
    if (mode === "backup failure") expect(fs.readFileSync(join(modules, "old"), "utf8")).toBe("old");
  },
);

test.each(["npm:foo@file:../foo", "npm:foo@https://example.invalid/pkg", "npm:owner/repo"])(
  "rejects non-registry alias %s",
  (spec) => {
    const f = setup();
    const data = JSON.parse(lock);
    data.packages["node_modules/typescript"].dependencies = { alias: spec };
    write(join(f.cwd, "package-lock.json"), JSON.stringify(data));
    expect(() => prepareDependencies({ ...f, policy: { ...f.policy, version: "10.0.0" } }, ["."])).toThrow(
      /non-registry/,
    );
  },
);

function ready() {
  const f = setup();
  f.gate();
  f.approve();
  expect(f.gate()).toBeUndefined();
  return f;
}
function installs(home: string) {
  return fs
    .readFileSync(join(home, "install.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter((line) => JSON.parse(line).command.includes("ci")).length;
}
test("redesign removed directory requires review only", () => {
  const f = ready();
  fs.rmSync(join(f.cwd, "web"), { recursive: true });
  expect(f.gate(false)).toContain("typescript");
  f.approve();
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});
test("redesign hashed npm pin is shown in project preview", () => {
  const f = setup();
  const pin = "npm@10.0.0+sha512." + "a".repeat(128);
  write(join(f.cwd, "package.json"), JSON.stringify({ ...JSON.parse(manifest), packageManager: pin }));
  expect(f.gate()).toContain("project approval");
  expect(JSON.stringify(f.consent().policy)).toContain(pin);
});
test("redesign recheck manual repair without overwriting", () => {
  const f = setup("scripts");
  // npm exposes ancestor bins to web. Require a distinct tool there.
  const web = (raw: string) => raw.replaceAll("typescript", "eslint").replaceAll('"tsc"', '"eslint"');
  write(join(f.cwd, "web/package.json"), web(manifest));
  write(join(f.cwd, "web/package-lock.json"), web(lock));
  f.commands.push("npm --prefix web run check");
  f.gate();
  f.approve();
  const files = ["node_modules/.bin/tsc", "web/node_modules/.bin/eslint"];
  for (const file of files) {
    expect(f.gate(false)).toContain(file.replace(/^web\//, ""));
    writeFileSync(join(f.cwd, file), "fixed", { mode: 0o755 });
  }
  expect(f.gate(false)).toBeUndefined();
  for (const file of files) expect(fs.readFileSync(join(f.cwd, file), "utf8")).toBe("fixed");
  expect(installs(f.home)).toBe(2);
});
test("redesign unmanaged fixture approval without install", () => {
  const f = ready();
  write(join(f.cwd, "fixtures/sub/package.json"), manifest);
  expect(f.gate(false)).toContain("typescript");
  f.approve();
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});

function changeRoot() {
  const f = ready();
  write(join(f.cwd, "package.json"), manifest.replace("1.0.0", "2.0.0"));
  expect(f.gate(false)).toContain("indirect");
  f.approve();
  return f;
}
function interrupt(step: string) {
  setFaultHook((s) => {
    if (s === "dependencies:" + step) throw new Error("interrupted");
  });
  onTestFinished(() => setFaultHook(undefined));
}
test.each([
  "before-modules",
  "after-modules",
  "before-lock",
  "after-lock",
  "before-progress",
  "after-progress",
  "checked",
])("crash at %s retries only unfinished publication", (step) => {
  const f = changeRoot();
  interrupt(step);
  expect(f.gate(false)).toBeTruthy();
  setFaultHook(undefined);
  expect(f.gate(false)).toBeUndefined();
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(["after-progress", "checked"].includes(step) ? 3 : 4);
  expect(fs.readFileSync(join(f.cwd, "package-lock.json"), "utf8")).toContain("2.0.0");
});
test("partial write then withdrawal restores baseline instead of stale plan", () => {
  const f = changeRoot();
  interrupt("after-modules");
  expect(f.gate(false)).toBeTruthy();
  setFaultHook(undefined);
  write(join(f.cwd, "package.json"), manifest);
  manager(f.home, "offline");
  expect(f.gate(false)).toContain("Offline");
  expect(() => f.consent()).toThrow();
  manager(f.home);
  expect(f.gate(false)).toBeUndefined();
  expect(fs.readFileSync(join(f.cwd, "package-lock.json"), "utf8")).toBe(lock);
});
test("partial success root then web offline preserves root", () => {
  const f = setup();
  f.gate();
  f.approve();
  setFaultHook((step) => {
    if (step === "dependencies:after-progress") manager(f.home, "offline");
  });
  try {
    expect(f.gate()).toContain("Offline");
  } finally {
    setFaultHook(undefined);
  }
  manager(f.home);
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(3);
});
test.each(["nested", "physical", "unknown", "native", "prebuilt", "optional", "complete"])(
  "script evidence %s",
  (mode) => {
    const f = setup(mode);
    f.gate();
    f.approve();
    expect(f.gate()).toBeUndefined();
    expect(f.gate(false)).toBeUndefined();
    expect(installs(f.home)).toBe(2);
    fs.rmSync(join(f.cwd, "node_modules"), { recursive: true });
    manager(f.home);
    expect(f.gate(false)).toBeUndefined();
  },
);
test("review only with no grant, no commands and shared lock child, refusal then withdrawal", () => {
  const f = setup();
  const gate = () => dependencyGate({ ...f, commands: [] }, false);
  expect(gate()).toBeUndefined();
  write(join(f.cwd, "packages/sub/package.json"), manifest);
  expect(gate()).toContain("typescript");
  const preview = f.consent();
  expect(preview.policy).toBeNull();
  expect(gate()).toContain("approval");
  fs.rmSync(join(f.cwd, "packages"), { recursive: true });
  expect(gate()).toBeUndefined();
  expect(() => f.consent(preview.token)).toThrow();
  write(join(f.cwd, "packages/sub/package.json"), manifest);
  expect(gate()).toContain("approval");
  f.approve();
  expect(gate()).toBeUndefined();
  expect(existsSync(join(f.home, "install.jsonl"))).toBe(false);
});
test("mixed removal and managed addition, then missing managed lock", () => {
  const f = ready();
  fs.rmSync(join(f.cwd, "web"), { recursive: true });
  write(join(f.cwd, "package.json"), manifest.replace('"typescript"', '"extra":"1.0.0","typescript"'));
  expect(f.gate(false)).toContain("extra");
  expect(f.consent().changes).toMatchObject([
    { install: true },
    { action: "remove", install: false, locked: [{ to: null }] },
  ]);
  f.approve();
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(3);
  fs.unlinkSync(join(f.cwd, "package-lock.json"));
  expect(f.gate(false)).toContain("lockfile: .");
});

test.each(["manager", "version", "hash", "registry", "directories", "policy"])(
  "stale change consent blocked on %s drift",
  (field) => {
    const f = changeRoot();
    const file = join(f.projectRoot, "dependency-install.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const changes = {
      manager: { manager: "pnpm" },
      version: { version: "9.0.0" },
      hash: { pin: "npm@10.0.0+sha512." + "a".repeat(128) },
      registry: { registry: "https://example.invalid/" },
      directories: { directories: [".", "web", "extra"] },
      policy: { scripts: true },
    };
    write(file, JSON.stringify({ ...saved, policy: { ...saved.policy, ...changes[field] } }));
    expect(f.gate(false)).toContain("approval");
    expect(installs(f.home)).toBe(2);
    expect(fs.readFileSync(join(f.cwd, "package-lock.json"), "utf8")).toBe(lock);
  },
);
test.each(["npm@10.0.0+sha512.abcd", "pnpm@10.0.0", "npm@10.0.0+sha512." + "z".repeat(128), "npm@9.0.0"])(
  "reject pin %s",
  (pin) => {
    const f = setup();
    write(join(f.cwd, "package.json"), JSON.stringify({ ...JSON.parse(manifest), packageManager: pin }));
    expect(f.gate()).toMatch(/pin|mismatch/);
    expect(existsSync(join(f.home, "install.jsonl"))).toBe(false);
  },
);
test("hashed npm invokes Corepack with complete pin and checks cached hash", () => {
  const f = setup();
  const hash = "sha512." + "a".repeat(128);
  const pin = "npm@10.0.0+" + hash;
  const cache = join(f.home, "cache");
  vi.stubEnv("COREPACK_HOME", cache);
  write(join(f.cwd, "package.json"), JSON.stringify({ ...JSON.parse(manifest), packageManager: pin }));
  writeFileSync(
    join(f.home, "corepack"),
    `#!${process.execPath}
 if(require(process.cwd()+'/package.json').packageManager!=='${pin}'||process.argv[2]!=='npm')process.exit(2);
 process.exit(require("node:child_process").spawnSync("npm",process.argv.slice(3),{stdio:"inherit"}).status);`,
    { mode: 0o755 },
  );
  const file = join(cache, "v1/npm/10.0.0/.corepack");
  write(file, JSON.stringify({ hash }));
  expect(f.gate()).toContain("project approval");
  f.approve();
  write(file, JSON.stringify({ hash: "sha512." + "b".repeat(128) }));
  expect(f.gate()).toContain("hash mismatch");
  write(file, JSON.stringify({ hash }));
  expect(f.gate()).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});
test("post-install preflight repair checks missing tool before replacing modules", () => {
  const f = setup();
  f.gate();
  f.approve();
  const bin = join(f.cwd, "node_modules/.bin/tsc");
  setFaultHook((s) => {
    if (s === "dependencies:after-progress") fs.unlinkSync(bin);
  });
  try {
    expect(f.gate()).toContain("missing");
  } finally {
    setFaultHook(undefined);
  }
  expect(f.gate(false)).toContain("missing");
  expect(installs(f.home)).toBe(1);
  writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});

test("new required root requests project grant before change consent", () => {
  const f = ready();
  const newManifest = manifest.replace('"typescript"', '"extra":"1.0.0","typescript"');
  const next = JSON.parse(lock);
  next.packages[""] = JSON.parse(newManifest);
  next.packages["node_modules/extra"] = {
    version: "1.0.0",
    integrity: "sha512-AA==",
    resolved: f.policy.registry + "extra",
  };
  write(join(f.cwd, "client/package.json"), newManifest);
  write(join(f.cwd, "client/package-lock.json"), JSON.stringify(next));
  expect(f.gate(false)).toContain("project approval");
  expect(f.consent().policy?.directories).toContain("client");
  f.approve();
  expect(f.gate(false)).toContain("change approval");
  expect(installs(f.home)).toBe(2);
  f.approve();
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(3);
});
test.each(["manual", "checking"])("AC30 rechecks legacy %s identities and required bins before resuming", (phase) => {
  const f = setup("scripts");
  f.gate();
  f.approve();
  expect(f.gate()).toContain(".bin/tsc");
  const file = join(f.cwd, "node_modules/typescript/package.json");
  const original = fs.readFileSync(file, "utf8");
  const progress = join(f.home, "dependency-progress.json");
  const journal = JSON.parse(fs.readFileSync(progress, "utf8"));
  Object.assign(journal.progress["."], {
    phase, issues: ["obsolete"],
    packages: [{ file: "typescript/package.json", name: "typescript", identity: createHash("sha256").update(original).digest("hex") }],
  });
  write(progress, JSON.stringify(journal));
  expect(f.gate(false)).toContain(".bin/tsc");
  const bin = join(f.cwd, "node_modules/.bin/tsc");
  writeFileSync(bin, "fixed", { mode: 0o755 });
  write(file, JSON.stringify({ name: "typescript", version: "9.0.0" }));
  expect(f.gate(false)).toContain("Unknown package identity");
  fs.unlinkSync(file);
  fs.symlinkSync(join(f.cwd, "package.json"), file);
  expect(f.gate(false)).toContain("Unknown package identity");
  fs.unlinkSync(file);
  write(file, original);
  expect(installs(f.home)).toBe(1);
  manager(f.home);
  expect(f.gate(false)).toBeUndefined();
  expect(fs.readFileSync(bin, "utf8")).toBe("fixed");
  expect(installs(f.home)).toBe(2);
});
test("drift after module swap cannot publish the old lock", () => {
  const f = changeRoot();
  setFaultHook((step) => {
    if (step === "dependencies:after-modules") write(join(f.cwd, "package.json"), manifest.replace("1.0.0", "3.0.0"));
  });
  try {
    expect(f.gate(false)).toContain("inputs changed");
  } finally {
    setFaultHook(undefined);
  }
  expect(fs.readFileSync(join(f.cwd, "package-lock.json"), "utf8")).toBe(lock);
  expect(f.gate(false)).toContain("3.0.0");
  f.approve();
  expect(f.gate(false)).toBeUndefined();
});

function crashAfterBaseline(home: string) {
  const rename = fs.renameSync;
  return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === join(home, "dependency-baseline.json")) throw new Error("baseline persisted");
  });
}
test.each(["unchanged", "revoked", "expanded"])("baseline persisted before cleanup: %s", (mode) => {
  const f = changeRoot();
  const spy = crashAfterBaseline(f.home);
  try {
    expect(f.gate(false)).toBeTruthy();
  } finally {
    spy.mockRestore();
  }
  expect(installs(f.home)).toBe(3);
  const file = join(f.projectRoot, "dependency-install.json");
  if (mode === "revoked") fs.unlinkSync(file);
  if (mode === "expanded") {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    saved.policy.directories.splice(1, 0, "extra");
    write(file, JSON.stringify(saved));
  }
  if (mode !== "unchanged") {
    expect(f.gate(false)).toContain("approval");
    expect(f.gate(false)).toContain("approval");
  } else {
    expect(f.gate(false)).toBeUndefined();
    expect(f.gate(false)).toBeUndefined();
  }
  expect(installs(f.home)).toBe(3);
});
test.each(["revoked", "manual"])("baseline persisted with pending delivery: %s", (mode) => {
  const f = changeRoot();
  const gate = () => dependencyGate({ ...f, output: ["attempt", "message"] }, false);
  const entry = join(f.cwd, "node_modules/.bin/tsc");
  if (mode === "manual") {
    manager(f.home, "scripts");
    expect(gate()).toContain(".bin/tsc");
    writeFileSync(entry, "fixed", { mode: 0o755 });
  }
  expect(gate()).toBeUndefined();
  if (mode === "revoked") {
    fs.unlinkSync(join(f.projectRoot, "dependency-install.json"));
    expect(gate()).toContain("project approval");
    f.approve();
    expect(gate()).toContain("change approval");
    f.approve();
  } else {
    fs.unlinkSync(entry);
    expect(gate()).toContain(".bin/tsc");
    writeFileSync(entry, "fixed", { mode: 0o755 });
  }
  expect(gate()).toBeUndefined();
  expect(installs(f.home)).toBe(3);
});
test("consumed output retires checked state and a later reversal needs fresh consent", () => {
  const f = changeRoot();
  const gate = (output: string[]) => dependencyGate({ ...f, output }, false);
  expect(gate(["attempt", "message"])).toBeUndefined();
  expect(gate(["attempt", "other"])).toContain("delivery changed");
  expect(gate(["attempt", "message"])).toBeUndefined();
  expect(gate([])).toBeUndefined();
  const journal = JSON.parse(fs.readFileSync(join(f.home, "dependency-progress.json"), "utf8"));
  expect(journal).toEqual({ progress: {} });
  write(join(f.cwd, "package.json"), manifest);
  write(join(f.cwd, "package-lock.json"), lock);
  expect(gate(["next", "later"])).toContain("change approval");
  expect(f.consent().changes).toMatchObject([{ dir: ".", direct: [{ from: "2.0.0", to: "1.0.0" }] }]);
  expect(installs(f.home)).toBe(3);
});

test.each(["node-pre-gyp install", "node-gyp-build", "prebuild-install", "implicit"])(
  "unused native JS wrapper remains unverified for %s",
  (tool) => {
    const f = setup("addon-" + tool);
    f.gate();
    f.approve();
    expect(f.gate()).toBeUndefined();
    manager(f.home);
    expect(f.gate(false)).toBeUndefined();
    const product = join(f.cwd, "node_modules/typescript/node_modules/child/build/Release/child.node");
    write(product, "");
    for (const platform of ["darwin", "linux"] as const) {
      writeFileSync(product, addonHeader(platform));
      expect(checkTarget(platform, () => f.gate(false))).toBeUndefined();
    }
    expect(installs(f.home)).toBe(2);
  },
);

test("review followup shows workspace transitive changes without installation", () => {
  const f = setup();
  const gate = () => dependencyGate({ ...f, commands: [] }, false);
  const file = join(f.cwd, "package-lock.json");
  const data = JSON.parse(lock);
  data.packages["node_modules/local"] = { link: true, resolved: "packages/local" };
  data.packages["packages/local"] = { version: "1.0.0" };
  write(file, JSON.stringify(data));
  expect(gate()).toBeUndefined();
  data.packages["node_modules/indirect"] = { version: "2.0.0" };
  write(file, JSON.stringify(data));
  expect(gate()).toContain("indirect");
  expect(f.consent().changes).toMatchObject([
    { install: false, locked: [{ name: "node_modules/indirect", from: null, to: { version: "2.0.0" } }] },
  ]);
  f.approve();
  expect(gate()).toBeUndefined();
  expect(existsSync(join(f.home, "install.jsonl"))).toBe(false);
});

test("review followup discloses unavailable old and new lock listings", () => {
  const f = setup();
  const gate = () => dependencyGate({ ...f, commands: [] }, false);
  const file = join(f.cwd, "package-lock.json");
  write(file, "invalid-before");
  expect(gate()).toBeUndefined();
  write(file, "invalid-after");
  expect(gate()).toContain("unavailable");
  expect(f.consent().changes).toMatchObject([
    {
      install: false,
      locked: null,
      listingWarning: { before: expect.stringContaining("unavailable"), after: expect.stringContaining("unavailable") },
    },
  ]);
});

test("shared pnpm lock preview shows changed versions and redacts private sources", () => {
  const f = setup();
  const gate = () => dependencyGate({ ...f, commands: [] }, false);
  const file = join(f.cwd, "fixtures/pnpm-lock.yaml");
  const shared = (version: string) =>
    JSON.stringify({
      lockfileVersion: "9.0",
      importers: { ".": {}, web: {} },
      packages: {
        ["@scope/child@" + version]: { resolution: { tarball: "https://private.invalid/pkg?token=SECRET" } },
      },
    });
  write(file, shared("1.0.0"));
  expect(gate()).toBeUndefined();
  write(file, shared("2.0.0"));
  expect(gate()).toContain("child");
  const preview = f.consent();
  expect(JSON.stringify(preview)).not.toMatch(/SECRET|private.invalid/);
  expect(preview.changes).toMatchObject([
    {
      install: false,
      locked: [
        { name: "@scope/child@1.0.0", from: { version: "1.0.0" }, to: null },
        { name: "@scope/child@2.0.0", from: null, to: { version: "2.0.0" } },
      ],
    },
  ]);
  f.approve();
  expect(gate()).toBeUndefined();
});

test.each(["node install.js", "node-pre-gyp install --fallback-to-build", "node-gyp-build --universal"])(
  "native contract %s",
  (tool) => {
    const f = setup("addon-" + tool);
    f.gate();
    f.approve();
    for (const platform of ["darwin", "linux"] as const) {
      const result = checkTarget(platform, f.gate);
      expect(result).toBeUndefined();
    }
  },
);

function installedAddon(extra = {}, body = "", gyp = true, platform: Platform = "darwin") {
  const f = ready();
  const dir = join(f.cwd, "node_modules/child");
  write(
    join(dir, "package.json"),
    JSON.stringify({
      name: "child",
      version: "1.0.0",
      main: "index.js",
      gypfile: gyp,
      scripts: { install: "npm run build-native" },
      ...extra,
    }),
  );
  write(join(dir, "index.js"), body);
  if (gyp) write(join(dir, "binding.gyp"), '{"targets":[{"target_name":"binding"}]}');
  const put = (relative: string, bytes = addonHeader(platform)) => {
    const file = join(dir, relative);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
    return file;
  };
  const check = () => {
    const result = checkTarget(platform, () => f.gate(false));
    const inventory = JSON.parse(fs.readFileSync(join(f.home, "dependency-inventory.json"), "utf8"));
    if (!result) expect(inventory["."]).toEqual({ target: expect.any(String), customBehavior: "unknown" });
    return result;
  };
  return { ...f, dir, put, check };
}
test.each(["darwin", "linux"] as const)(
  "unused native replacements and removals remain unverified without installing (%s)",
  (platform) => {
    const f = installedAddon({}, "", true, platform);
    const product = "build/Release/binding.node";
    f.put("build/Release/unrelated.node");
    expect(f.check()).toBeUndefined();
    const file = f.put(product, addonHeader(platform, process.arch === "arm64" ? "x64" : "arm64"));
    expect(f.check()).toBeUndefined();
    f.put(product, addonHeader(platform === "darwin" ? "linux" : "darwin"));
    expect(f.check()).toBeUndefined();
    f.put(product, addonHeader(platform, process.arch, "node_register_module_v999"));
    expect(f.check()).toBeUndefined();
    f.put(product, addonHeader(platform, process.arch, ""));
    expect(f.check()).toBeUndefined();
    write(
      join(f.dir, "build/config.gypi"),
      JSON.stringify({ variables: { node_module_version: process.versions.modules, target_arch: process.arch } }),
    );
    expect(f.check()).toBeUndefined();
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, "modules")!;
    try {
      Object.defineProperty(process.versions, "modules", { value: "999" });
      expect(f.check()).toBeUndefined();
    } finally {
      Object.defineProperty(process.versions, "modules", descriptor);
    }
    expect(f.check()).toBeUndefined();
    write(file, "truncated");
    expect(f.check()).toBeUndefined();
    f.put(product);
    expect(f.check()).toBeUndefined();
    fs.unlinkSync(file);
    expect(f.check()).toBeUndefined();
    fs.symlinkSync(f.put("../other/binding.node"), file);
    expect(f.check()).toBeUndefined();
    expect(installs(f.home)).toBe(2);
  },
);
test("unused binary declarations supply no evidence even with escaping paths", () => {
  const f = installedAddon({
    binary: { module_name: "addon", module_path: "lib/napi-v{napi_build_version}", napi_versions: [3, 999] },
  });
  f.put("lib/napi-v999/addon.node");
  f.put("build/Release/binding.node");
  expect(f.check()).toBeUndefined();
  f.put("lib/napi-v3/addon.node");
  expect(f.check()).toBeUndefined();
  const escaped = installedAddon({ binary: { module_name: "addon", module_path: "../other" } });
  escaped.put("../other/addon.node");
  expect(escaped.check()).toBeUndefined();
});
test.each(["darwin", "linux"] as const)(
  "unused prebuild does not gate on wrong platform, architecture, runtime, libc and ABI tags (%s)",
  (platform) => {
    const f = installedAddon({ scripts: { install: "node-gyp-build" } }, "", true, platform);
    const base = "prebuilds/" + platform + "-" + process.arch + "/";
    for (const tag of ["node.abi999", "electron.napi", "node.napi.unknown", "unrelated"]) f.put(base + tag + ".node");
    f.put("prebuilds/other-" + process.arch + "/node.napi.node");
    f.put("prebuilds/" + platform + "-s390x/node.napi.node");
    expect(f.check()).toBeUndefined();
    f.put(base + "node.abi" + process.versions.modules + ".node");
    expect(f.check()).toBeUndefined();
  },
);
test.each(["darwin", "linux"] as const)(
  "unused optional package stays unverified across platforms (%s)",
  (platform) => {
    const dep = "child-" + platform + "-" + process.arch;
    const f = installedAddon(
      { optionalDependencies: { [dep]: "1.0.0", "child-other-s390x": "1.0.0" } },
      "",
      true,
      platform,
    );
    f.put("../child-other-s390x/binding.node");
    f.put("../" + dep + "/unrelated.node");
    expect(f.check()).toBeUndefined();
    f.put("../" + dep + "/binding.node");
    expect(f.check()).toBeUndefined();
  },
);
test("native JS fallback, disabled implicit build and pure JS lifecycle stay ready", () => {
  const f = installedAddon(
    { gypfile: false },
    "try {module.exports=require('./binding.node')} catch {module.exports=require('./fallback.js')}",
    true,
  );
  write(join(f.dir, "fallback.js"), "module.exports = 42");
  expect(f.check()).toBeUndefined();
  expect(installedAddon({ gypfile: false, scripts: {} }).check()).toBeUndefined();
  expect(
    installedAddon(
      { scripts: { postinstall: "node notice.js" }, optionalDependencies: { "child-other-s390x": "1" } },
      "",
      false,
    ).check(),
  ).toBeUndefined();
});
test("unused custom download with missing executable stays unverified", () => {
  const f = installedAddon({ scripts: { install: "node install.js" }, bin: { child: "bin/child" } }, "", false);
  write(join(f.dir, "install.js"), "download('bin/child')");
  expect(f.check()).toBeUndefined();
  f.put("bin/child");
  fs.chmodSync(join(f.dir, "bin/child"), 0o755);
  expect(f.check()).toBeUndefined();
});
function installedFsevents() {
  const root = join(process.cwd(), "node_modules");
  const store = join(root, ".pnpm");
  return [
    join(root, "fsevents"),
    ...(existsSync(store)
      ? fs
          .readdirSync(store)
          .filter((name) => name.startsWith("fsevents@"))
          .map((name) => join(store, name, "node_modules/fsevents"))
      : []),
  ].find((dir) => existsSync(join(dir, "package.json")));
}
const fsevents = installedFsevents();
test.each(fsevents ? ["fixture", "installed"] : ["fixture"])(
  "native offline fsevents universal header (%s)",
  (source) => {
    const f = ready();
    const copy = join(f.cwd, "node_modules/fsevents");
    if (source === "installed") {
      fs.cpSync(fs.realpathSync(fsevents!), copy, { recursive: true });
    } else {
      // Keep the universal Mach-O case on hosts without this optional dependency.
      write(
        join(copy, "package.json"),
        JSON.stringify({ name: "fsevents", version: "2.3.3", main: "fsevents.js", files: ["fsevents.node"] }),
      );
      write(join(copy, "fsevents.js"), "module.exports = require('./fsevents.node')");
      const fat = Buffer.alloc(128);
      fat.writeUInt32BE(0xcafebabe);
      fat.writeUInt32BE(2, 4);
      fat.writeUInt32BE(0x1000007, 8);
      fat.writeUInt32BE(0x100000c, 28);
      fat.write("napi_register_module_v1", 64);
      writeFileSync(join(copy, "fsevents.node"), fat);
    }
    const check = () => checkTarget("darwin", () => f.gate(false));
    expect(check()).toBeUndefined();
    fs.unlinkSync(join(copy, "fsevents.node"));
    expect(check()).toBeUndefined();
  },
);

test("native offline esbuild remains unverified with or without the optional platform executable behind its JS bin", () => {
  const f = ready();
  const root = join(process.cwd(), "node_modules");
  const store = join(root, ".pnpm");
  const parent = existsSync(join(root, "esbuild"))
    ? root
    : join(store, fs.readdirSync(store).find((s) => s.startsWith("esbuild@"))!, "node_modules");
  const dest = join(f.cwd, "node_modules");
  fs.cpSync(fs.realpathSync(join(parent, "esbuild")), join(dest, "esbuild"), { recursive: true });
  expect(f.gate(false)).toBeUndefined();
  for (const name of fs.readdirSync(join(parent, "@esbuild"))) {
    fs.cpSync(fs.realpathSync(join(parent, "@esbuild", name)), join(dest, "@esbuild", name), { recursive: true });
  }
  expect(f.gate(false)).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});

test("review native late N-API symbol across a chunk boundary", () => {
  const f = installedAddon({ main: "binding.node", scripts: {} }, "", false);
  const bytes = Buffer.alloc(5 * 1024 * 1024 + 128);
  addonHeader("darwin", process.arch, "").copy(bytes);
  f.put("binding.node", bytes);
  expect(f.check()).toBeUndefined();
  bytes.write("napi_register_module_v1", 5 * 1024 * 1024 + 64 - 8);
  f.put("binding.node", bytes);
  expect(f.check()).toBeUndefined();
  bytes.write("node_register_module_v999", bytes.length - 32);
  f.put("binding.node", bytes);
  expect(f.check()).toBeUndefined();
});

test("review native guarded multi-platform loader is not evaluated at install time", () => {
  const tag = "darwin-" + process.arch;
  const dep = "child-" + tag;
  const fixture = () =>
    installedAddon(
      { scripts: {}, napi: { binaryName: "child" }, optionalDependencies: { [dep]: "1.0.0" } },
      "if (platform === 'linux') require('./child.linux-x64-gnu.node');" +
        "else { try { require('./child." +
        tag +
        ".node') } catch { require('" +
        dep +
        "') } }",
      false,
    );
  const f = fixture();
  f.put("child.linux-x64-gnu.node");
  expect(f.check()).toBeUndefined();
  const file = f.put("../" + dep + "/binding.node");
  write(join(file, "../package.json"), JSON.stringify({ name: dep, version: "1.0.0", main: "binding.node" }));
  expect(f.check()).toBeUndefined();
  fs.unlinkSync(file);
  expect(f.check()).toBeUndefined();
  const local = fixture();
  local.put("child." + tag + ".node");
  expect(local.check()).toBeUndefined();
});

test.each([
  "https.get(url, r => r.pipe(fs.createWriteStream('bin/tool')))",
  "downloadBinary('bin/tool')",
  "https.get(url, saveTool)",
  "input.pipe(fs.createWriteStream('bin/tool'))",
  "fetch(url).then(saveTool)",
  "require('https').get(url)",
  "axios.get(url)",
  "tryDownloadBinary()",
  "fetchBinary('bin/tool')",
  "fs.writeFile('bin/tool', data)",
  "execSync('curl -o bin/tool ...')",
])("review native custom executable download %s", (script) => {
  const f = installedAddon(
    { scripts: { postinstall: "node install.js" } },
    "require('child_process').spawn('bin/tool')",
    false,
  );
  write(join(f.dir, "install.js"), script);
  expect(f.check()).toBeUndefined();
  expect(fs.readFileSync(join(f.home, "dependency-inventory.json"), "utf8")).toContain('"customBehavior":"unknown"');
  const tool = f.put("bin/tool");
  fs.chmodSync(tool, 0o644);
  expect(f.check()).toBeUndefined();
  fs.chmodSync(tool, 0o755);
  expect(f.check()).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});

test.each(["writeFileSync('config.json', '{}')", "fetch(url)", "downloadBinary('bin/tool')"])(
  "layers wrapper %s",
  (script) => {
    const f = installedAddon(
      { bin: "index.js", scripts: { postinstall: "node install.js" } },
      "spawn(path.join(__dirname,'bin','tool'))",
      false,
    );
    write(join(f.dir, "install.js"), script);
    expect(f.check()).toBeUndefined();
  },
);

test("layers attribution requires a locked local entry and corroborated missing product", () => {
  const f = ready();
  const root = fs.realpathSync(join(f.cwd, "node_modules/typescript"));
  const entry = join(root, "index.js");
  const metadata = (version: string) =>
    write(join(root, "package.json"), JSON.stringify({ name: "typescript", main: "index.js", version }));
  const error = (file: string, issuer = entry) =>
    "Error: Cannot find module './" +
    file +
    "'\nRequire stack:\n- " +
    issuer +
    "\n    at Object.<anonymous> (" +
    issuer +
    ":1:1)\n  code: 'MODULE_NOT_FOUND'";
  const gap = (file: string, issuer = entry) => verificationGap(f, error(file, issuer));
  const product = "bin/tool.node";
  metadata("1.0.0");
  write(entry, "require('./" + product + "')");
  expect(gap(product)).toMatchObject({ name: "typescript", product });
  expect(verificationGap(f, error(product).split("\n")[0]!)).toBeUndefined();
  expect(gap(product, join(f.cwd, "app.js"))).toBeUndefined();
  expect(gap("bin/other.node")).toBeUndefined();
  for (const file of ["../tool.node", "cache/data.js", "config.js", "optional.node", "bin/key?token=SECRET"]) {
    write(entry, "require('./" + file + "')");
    expect(gap(file)).toBeUndefined();
  }
  write(entry, "try { require('./bin/tool.node') } catch {}");
  expect(gap(product)).toBeUndefined();
  write(entry, "require('./bin/tool.node')");
  metadata("2.0.0");
  expect(gap(product)).toBeUndefined();
  metadata("1.0.0");
  fs.symlinkSync(f.home, join(root, "bin"));
  expect(gap(product)).toBeUndefined();
  fs.unlinkSync(join(root, "bin"));
  write(join(root, product), "present");
  expect(gap(product)).toBeUndefined();
});

test.each(["async", "esm"])("layers %s requires matching package, declaration and physical path", (kind) => {
  const f = ready();
  const root = fs.realpathSync(join(f.cwd, "node_modules/typescript"));
  const entry = kind === "esm" ? "cli.mjs" : "cli.cjs";
  const product = kind === "esm" ? "bin/tool.mjs" : "bin/tool";
  const metadata = (version: string, bin = entry) =>
    write(join(root, "package.json"), JSON.stringify({ name: "typescript", version, bin }));
  const body = kind === "esm" ? "import './bin/tool.mjs'" :
    "require('child_process').spawn(require('node:path').resolve(__dirname,'bin','tool'))";
  metadata("1.0.0");
  write(join(root, entry), body);
  const output = spawnSync(process.execPath, [join(root, entry)], { encoding: "utf8" });
  expect(output.status).toBe(1);
  const gap = () => verificationGap(f, output.stderr);
  expect(gap()).toMatchObject({ entry, product });
  expect(verificationGap(f, output.stderr.split("\n").find((line) => line.startsWith("Error"))!)).toBeUndefined();
  metadata("2.0.0");
  expect(gap()).toBeUndefined();
  metadata("1.0.0", "other.js");
  expect(gap()).toBeUndefined();
  metadata("1.0.0");
  write(join(root, entry), body.replace("tool", "other"));
  expect(gap()).toBeUndefined();
  write(join(root, entry), body);
  fs.symlinkSync(f.home, join(root, "bin"));
  expect(gap()).toBeUndefined();
  fs.unlinkSync(join(root, "bin"));
  write(join(root, product), "present");
  expect(gap()).toBeUndefined();
});

test("layers unknown custom behaviour remains unverified without commands", () => {
  const f = installedAddon({ scripts: { install: "node --no-warnings install.cjs" } }, "spawn('bin/tool')", false);
  expect(dependencyGate({ ...f, commands: [] }, false)).toBeUndefined();
  expect(fs.readFileSync(join(f.home, "dependency-inventory.json"), "utf8")).toContain('"customBehavior":"unknown"');
  expect(installs(f.home)).toBe(2);
});

// Seed a private store from local archives, then let pnpm itself encode the
// virtual store from a frozen v9 registry lock. Never use a network resolver.
test.each(["plain", "peer", "hashed", "description-only"])("AC29 real pnpm %s repair in the same run", async (kind) => {
  const env = makeEnv();
  onTestFinished(() => env.cleanup());
  const name = "@fixture/cli";
  const peer = "@fixture/" + (kind === "hashed" ? "long".repeat(26) : "peer");
  const version = "1.0.0";
  const peers = kind === "plain" ? {} : { [peer]: version };
  const suffix = kind === "plain" ? "" : "(" + peer + "@" + version + ")";
  const seed = join(env.root, "seed");
  const packages: Record<string, unknown> = {};
  const archives: Record<string, string> = {};
  const snapshots: Record<string, unknown> = {};
  const importer: Record<string, unknown> = {};
  const dependencies = { [name]: version, ...peers };
  for (const [i, id] of Object.keys(dependencies).entries()) {
    const tar = i + ".tgz";
    const key = id + "@" + version;
    const extra = id === name ? suffix : "";
    const meta = {
      name: id, version, scripts: { postinstall: "exit 42" },
      ...(id === name && { peerDependencies: peers }),
      ...(kind === "peer" ? { main: "index.mjs" } : { exports: { ".": { import: "./index.mjs" } } }),
    };
    write(join(seed, "package/package.json"), JSON.stringify(meta));
    write(join(seed, "package/index.mjs"), id === name ? "import './bin/tool.mjs'" : "export default 1");
    execFileSync("tar", ["-czf", tar, "package"], { cwd: seed, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(join(seed, tar))).digest("base64");
    archives[id] = "file:" + tar;
    packages[key] = { resolution: { integrity }, ...(extra && { peerDependencies: peers }) };
    snapshots[key + extra] = extra ? { dependencies: peers } : {};
    importer[id] = { specifier: version, version: version + extra };
  }
  write(join(seed, "package.json"), JSON.stringify({ packageManager: "pnpm@10.7.1", dependencies: archives }));
  const install = (cwd: string, ...args: string[]) =>
    execFileSync("pnpm", ["install", "--offline", "--ignore-scripts", "--store-dir", join(seed, "store"), ...args], {
      cwd, env: { ...process.env, HOME: seed, COREPACK_HOME: process.env.COREPACK_HOME ?? join(process.env.HOME!, ".cache/node/corepack"),
        COREPACK_ENABLE_NETWORK: "0", COREPACK_DEFAULT_TO_LATEST: "0" },
    });
  install(seed);
  // pnpm 10 indexes local archives by file: specifier. Alias the same verified
  // content under its registry identity in this disposable store only.
  const store = join(seed, "store/v10/index");
  for (const file of fs.readdirSync(store, { recursive: true, encoding: "utf8" })) {
    const match = /-file\+(\d+)\.tgz\.json$/.exec(file);
    if (!match) continue;
    const key = Object.keys(packages)[Number(match[1])]!;
    fs.copyFileSync(join(store, file), join(store, file.replace(match[0], "-" + key.replace("/", "+") + ".json")));
  }
  const files = {
    "package.json": JSON.stringify({ packageManager: "pnpm@10.7.1", dependencies }),
    "pnpm-lock.yaml": JSON.stringify({ lockfileVersion: "9.0", importers: { ".": { dependencies: importer } }, packages, snapshots }),
    "check.mjs": "import '@fixture/cli'",
  };
  initGitRepo(env.repo, files);
  write(join(env.repo, ".gitignore"), "node_modules/\n");
  git(env.repo, "commit", "-am", "ignore modules");
  const project = env.project();
  project.verify = { commands: [{ name: "check", run: "node check.mjs", timeout_sec: 10 }],
    max_rejections: 1, cross_runtime: true, bind_task: false };
  const runDir = join(project.paths.runs, "run-peer");
  const task = prepareTask({ text: "check", cwd: env.root, runDir });
  const policy = { manager: "pnpm", version: "10.7.1", registry: "https://registry.npmjs.org/", directories: ["."] };
  write(join(project.paths.root, "dependency-install.json"), JSON.stringify({ repo: fs.realpathSync(project.dir), policy }));
  let wakes = 0;
  let base = "";
  const opts: Parameters<typeof runTeam>[0] = {
    project, runDir, task, soloAgent: "fe-member", log: () => {},
    invoker: async (input) => {
      if (++wakes === 1) {
        const cwd = input.workspace!.dir;
        install(cwd, "--frozen-lockfile");
        base = fs.realpathSync(join(cwd, "node_modules", name));
        write(join(base, "sentinel"), "preserve");
        if (kind === "description-only") {
          write(join(cwd, "package.json"), JSON.stringify({ ...JSON.parse(files["package.json"]), description: "checked" }));
        } else write(join(cwd, "README.md"), "checked");
        write(join(outboxDir(input.project, input.agent.name), "done.md"),
          "---\ntype: done\nsubject: checked\noutcome: completed\n---\n" + FULL_DONE);
      }
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    },
  };
  const first = await runTeam(opts);
  if (kind === "hashed") expect(base).toMatch(/_[a-f0-9]{32}\/node_modules\//);
  if (kind === "peer") expect(base).toContain("_@fixture+peer@1.0.0/");
  expect(first.outcomeNote).toContain("bin/tool.mjs");
  expect(first.outcomeNote).toContain(name);
  const resume = () => runTeam({ ...opts, task: undefined, resume: loadRunState(runDir) });
  expect((await resume()).outcomeNote).toBe(first.outcomeNote);
  expect(loadRunState(runDir).verify_rejections ?? 0).toBe(0);
  write(join(base, "bin/tool.mjs"), "export default 1");
  expect(await resume()).toMatchObject({ runId: first.runId, outcome: "completed" });
  expect(wakes).toBe(1);
  expect(loadRunState(runDir).verify?.[0]?.commands[0]?.exit).toBe(0);
  expect(existsSync(join(base, "sentinel"))).toBe(true);
  expect(existsSync(join(runDir, "install.jsonl"))).toBe(false);
}, 30000);

test("AC29 Node root exports use ordered conditions and never infer subpaths", () => {
  const f = ready();
  const root = fs.realpathSync(join(f.cwd, "node_modules/typescript"));
  const target = "./index.mjs";
  write(join(root, target), "import './bin/tool.mjs'");
  write(join(root, "other.cjs"), "require('./bin/tool.cjs')");
  const metadata = (exports: unknown, main?: string) =>
    write(join(root, "package.json"), JSON.stringify({ name: "typescript", version: "1.0.0", main, exports }));
  const error = (code: string) => spawnSync(process.execPath, ["-e", code], { cwd: f.cwd, encoding: "utf8" }).stderr;
  for (const value of [target, { ".": target }, { import: target, require: "./other.cjs" },
    { ".": [{ browser: null }, { node: { import: target }, default: "./unused.js" }] },
    { "node-addons": target, node: "./unused.js" }, { default: target, import: "./unused.js" },
    ...(process.features.require_module ? [{ "module-sync": target, default: "./unused.js" }] : [])]) {
    metadata(value);
    const output = error("import('typescript')");
    expect(output).toContain("ERR_MODULE_NOT_FOUND");
    expect(verificationGap(f, output)).toMatchObject({ entry: "index.mjs" });
  }
  metadata({ import: target, require: "./other.cjs" }, "missing.cjs");
  const esm = error("import('typescript')");
  const cjs = error("require('typescript')");
  expect(verificationGap(f, cjs)).toMatchObject({ entry: "other.cjs" });
  metadata({ require: target, import: "./other.cjs" });
  expect(verificationGap(f, esm)).toBeUndefined();
  expect(verificationGap(f, cjs)).toBeUndefined();
  for (const value of [{ "./tool": target }, { "./*": target }, { ".": null, "./sub": target },
    { types: target }, { browser: target }, { node: null, default: target }, ["./missing.js", target],
    { ".": "../index.mjs" }, { ".": "./nested/../index.mjs" }, { node: "./other.cjs", default: target }]) {
    metadata(value, target);
    expect(verificationGap(f, esm), JSON.stringify(value)).toBeUndefined();
  }
});

test("AC30 unrequested roots never gate installation regardless of condition order", () => {
  const f = ready();
  const root = join(f.cwd, "node_modules/typescript");
  const check = (exports: unknown) => {
    write(join(root, "package.json"), JSON.stringify({ name: "typescript", version: "1.0.0", main: "absent.js", exports }));
    return f.gate(false);
  };
  for (const value of [{ import: "./index.js", require: "./missing.cjs" }, { "./sub": "./missing.js" },
    { types: "./missing.d.ts" }, { node: null, default: "./missing.js" }, { ".": { import: "./index.js" } }])
    expect(check(value)).toBeUndefined();
  expect(check(["./first.js", "./index.js"])).toBeUndefined();
  expect(check({ node: "./node.js", default: "./index.js" })).toBeUndefined();
});

test("AC29 exact peer snapshots reject lookalikes and preserve distinct peer contexts", () => {
  const f = fixture();
  const cwd = fs.realpathSync(f.cwd);
  const projectRoot = join(f.home, "project");
  const policy = { ...f.policy, manager: "pnpm", version: "10.7.1", directories: ["."] };
  write(join(projectRoot, "dependency-install.json"), JSON.stringify({ repo: cwd, policy }));
  fs.unlinkSync(join(cwd, "package-lock.json"));
  const id = "cli@1.0.0";
  const longPeer = "peer".repeat(30) + "@1.0.0";
  const raw = JSON.stringify({
    lockfileVersion: "9.0", importers: { ".": {} },
    packages: { [id]: { resolution: { integrity: "sha512-AA==" } } },
    snapshots: { [id + "(peer@1.0.0)"]: {}, [id + "(peer@2.0.0)"]: {}, [id + "(" + longPeer + ")"]: {} },
  });
  write(join(cwd, "pnpm-lock.yaml"), raw);
  const g = { ...f, cwd, repo: cwd, projectRoot, commands: [] };
  expect(dependencyGate(g, true)).toBeUndefined();
  const gap = (folder: string, version = "1.0.0") => {
    const root = join(cwd, "node_modules/.pnpm", folder, "node_modules/cli");
    write(join(root, "package.json"), JSON.stringify({ name: "cli", version, main: "index.mjs" }));
    write(join(root, "index.mjs"), "import './bin/tool.mjs'");
    const output = spawnSync(process.execPath, [join(root, "index.mjs")], { encoding: "utf8" });
    expect(output.stderr).toContain("ERR_MODULE_NOT_FOUND");
    return verificationGap(g, output.stderr);
  };
  for (const peer of ["1.0.0", "2.0.0"]) {
    const folder = id + "_peer@" + peer;
    expect(gap(folder)?.pkg).toBe("node_modules/.pnpm/" + folder + "/node_modules/cli");
  }
  expect(gap(id + "_peer@1.0.0", "1.0.1")).toBeUndefined();
  for (const folder of [id, id + "_peer@3.0.0", id + "_peer@1.0.0_fake", (id + "_" + longPeer).slice(0, 87) + "_" + "a".repeat(32),
    "cli@1.0.01_peer@1.0.0", id + "_peer@1.0.0/node_modules/other"])
    expect(gap(folder)).toBeUndefined();
});

test.each([".", "./", "stale.js", "lib/"])("entry review resolves legacy main %s like Node", (main) => {
  const f = installedAddon({ main, scripts: {} }, "", false);
  if (main === "lib/") write(join(f.dir, "lib/index.js"), "module.exports = 1");
  const resolved = execFileSync(process.execPath, ["-p", "require.resolve('child')"], { cwd: f.cwd });
  expect(resolved.toString().trim()).toBe(fs.realpathSync(join(f.dir, main === "lib/" ? "lib/index.js" : "index.js")));
  expect(f.check()).toBeUndefined();
});

test("entry review leaves unrequested missing exports to verification", () => {
  expect(installedAddon({ exports: "./missing.js" }, "", false).check()).toBeUndefined();
});

test("entry review treats napi_versions alone as metadata", () => {
  const f = installedAddon({ binary: { napi_versions: [9] }, scripts: { install: "node install.js" } }, "", false);
  expect(f.check()).toBeUndefined();
});

test("entry review leaves unused optional native subpaths unverified", () => {
  const dep = "@img/child-darwin-" + process.arch;
  const f = installedAddon({
    binary: { napi_versions: [9] },
    scripts: { install: "node-gyp-build" },
    optionalDependencies: { [dep]: "1.0.0" },
  }, "", false);
  const base = "../" + dep + "/";
  const target = "./lib/child-darwin-" + process.arch + ".node";
  write(join(f.dir, base, "package.json"), JSON.stringify({
    name: dep, version: "1.0.0", exports: { "./child.node": target, "./other.node": "./other.node" },
  }));
  f.put(base + "other.node");
  expect(f.check()).toBeUndefined();
  f.put(base + target, addonHeader("linux"));
  expect(f.check()).toBeUndefined();
  const file = f.put(base + target);
  expect(f.check()).toBeUndefined();
  fs.unlinkSync(file);
  expect(f.check()).toBeUndefined();
  expect(installs(f.home)).toBe(2);
});

test("entry review accepts a sharp-style metadata-only wrapper with a platform subpath", () => {
  const dep = "@img/child-darwin-" + process.arch;
  const f = installedAddon({
    binary: { napi_versions: [9] },
    optionalDependencies: { [dep]: "1.0.0" },
    scripts: { install: "node install/check.js" },
  }, "", false);
  const target = "./lib/child-darwin-" + process.arch + ".node";
  write(join(f.dir, "..", dep, "package.json"), JSON.stringify({
    name: dep, version: "1.0.0", exports: { "./child.node": target },
  }));
  f.put("../" + dep + "/" + target);
  expect(f.check()).toBeUndefined();
});

test.each([
  { target_name: "test_extension" },
  { target_name: "helper", type: "static_library" },
  { target_name: "meta", type: "none" },
])(
  "AC30 does not infer a required product from auxiliary gyp target $target_name", (target) => {
    const f = installedAddon({ scripts: { install: "prebuild-install || node-gyp rebuild" } });
    write(join(f.dir, "binding.gyp"), JSON.stringify({ targets: [{ target_name: "addon" }, target] }));
    f.put("build/Release/addon.node");
    expect(f.check()).toBeUndefined();
  },
);
test.each(["child.node", "node.napi.armv8.node"])("AC30 ignores prebuild naming %s", (file) => {
  const f = installedAddon({ scripts: { install: "node-gyp-build" } });
  f.put(`prebuilds/darwin-${process.arch}/${file}`);
  expect(f.check()).toBeUndefined();
});
test("AC30 unused dependency with missing entry and script products does not stop installation", () => {
  const f = installedAddon({ exports: "./missing.js", bin: "absent", scripts: { install: "node-gyp rebuild" } });
  expect(f.check()).toBeUndefined();
});

test.each(["pending", "installing"])("AC30 orphaned %s progress cannot pass on existing bins", (phase) => {
  const f = ready();
  const receipt = JSON.parse(fs.readFileSync(join(f.home, "dependency-inventory.json"), "utf8"));
  const { target } = receipt["."];
  write(join(f.home, "dependency-progress.json"), JSON.stringify({
    progress: { ".": { phase, input: target, target } },
  }));
  manager(f.home, "offline");
  expect(f.gate(false)).toContain("Offline");
  expect(installs(f.home)).toBe(3);
});

test("AC30 never opens unrequested nested manifests or records them as verified", () => {
  const f = ready();
  write(join(f.cwd, "node_modules/typescript/node_modules/unused/package.json"), "{invalid");
  expect(f.gate(false)).toBeUndefined();
  const receipt = JSON.parse(fs.readFileSync(join(f.home, "dependency-inventory.json"), "utf8"));
  expect(receipt["."]).toEqual({ target: expect.any(String), customBehavior: "unknown" });
  expect(installs(f.home)).toBe(2);
});
