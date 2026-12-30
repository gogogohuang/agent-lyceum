import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string, home: string, repo: string, fake: string, log: string, setup: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "setup-")));
  home = path.join(root, "private home");
  repo = path.join(root, "repo ; $x");
  fs.mkdirSync(repo);
  log = path.join(root, "calls");
  fake = path.join(root, "fake.mjs");
  setup = path.resolve("skills/lyceum/scripts/setup.mjs");
  fs.writeFileSync(fake, `import fs from 'node:fs';
const args=process.argv.slice(2);
const registration=process.env.AGENT_LYCEUM_DATA_HOME+'/registration';
fs.appendFileSync(process.env.LOG,JSON.stringify({args,cwd:process.cwd(),home:process.env.AGENT_LYCEUM_DATA_HOME,override:process.env.LYCEUM_CLI_JSON})+'\\n');
if(args.includes('--version'))console.log(process.env.VERSION || '0.84.0');
else if(args[2]==='project')console.log(fs.existsSync(registration)?fs.readFileSync(registration,'utf8'):'');
else if(args[2]==='doctor' && args.includes('--help'))console.log('Options:\\n  --project\\n  --resolved\\n  --json');
else if(args[2]==='doctor')console.log(JSON.stringify(args.includes('--resolved')
  ? {values:{'team.lead':'dev','agents.dev.runtime':'codex'}} : {ok:true,checks:[]}));
else if(args.includes('--help'))console.log(process.env.OLD?'Options:':'Options:\\n  --preset\\n  --dir\\n  --name\\n  --developer\\n  --reviewer\\n  --approve-local-commit\\n  --accept-runtime-access\\n  --dry-run\\n  --json');
else if(process.env.DENY){console.error('PRIVATE');console.log(JSON.stringify({error:{code:'consent_required',message:'PRIVATE'},next:['PRIVATE']}));process.exitCode=1;}
else {
  if(args[2]==='init' && args.includes('--accept-runtime-access') && !args.includes('--dry-run')){
    fs.mkdirSync(process.env.AGENT_LYCEUM_DATA_HOME,{recursive:true});
    fs.writeFileSync(registration,args[args.indexOf('--name')+1]+'  ->  '+args[args.indexOf('--dir')+1]);
  }
  console.log(JSON.stringify({name:'demo',developer:'codex',reviewer:null,preview:args.includes('--dry-run')}));
}`);
  for (const bin of ["npx", "lyceum"]) {
    fs.writeFileSync(path.join(root, bin), '#!/bin/sh\necho PATH >> "$LOG"\nexit 1\n', { mode: 0o700 });
  }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function call(op: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  const argv = op === "resolve"
    ? [path.join(path.dirname(setup), "project.mjs"), op, "--cwd", repo, ...args]
    : [setup, op, "--dir", repo, "--name", "demo", ...args];
  const r = spawnSync(process.execPath, argv, {
    cwd: root, encoding: "utf8", timeout: 10000,
    env: { HOME: root, PATH: root, LOG: log, AGENT_LYCEUM_DATA_HOME: home, LYCEUM_CLI_JSON: JSON.stringify([process.execPath, fake]), ...env },
  });
  expect(r.stderr + r.stdout).not.toContain("PRIVATE");
  const body = JSON.parse(r.stdout);
  expect(r.status).toBe(body.ok ? 0 : body.error.code === "usage" ? 2 : 1);
  if (!body.ok) expect(body.error.next.length).toBeGreaterThan(0);
  return body;
}
const calls = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];

it.each(["detect", "apply"])("refuses ambiguous dir and new home before %s probes", op => {
  fs.mkdirSync(repo + "/deep");
  fs.symlinkSync(repo + "/deep", root + "/alias");
  const consent = op === "apply" ? ["--accept-runtime-access"] : [];
  const alias = root + "/alias/..";
  expect(fs.realpathSync.native(alias)).toBe(repo);
  const dir = call(op, [...consent, "--dir", alias, "--home", home]);
  const other = call(op, [...consent, "--home", alias + "/new"]);
  expect(calls()).toEqual([]);
  expect([dir.error.code, other.error.code]).toEqual(["usage", "usage"]);
  for (const result of [dir, other]) expect(result.error.next[0]).toContain("without ..");
  expect(fs.existsSync(root + "/new")).toBe(false);
});

it("accepts ordinary relative parents and a missing home", () => {
  fs.mkdirSync(repo + "/deep");
  expect(call("detect", ["--dir", path.basename(repo) + "/deep/..", "--home", "future/home"]).ok).toBe(true);
  const last = calls().at(-1);
  expect(last).toMatchObject({ cwd: repo, home: root + "/future/home" });
  expect(last.args.slice(0, 2)).toEqual(["--home", root + "/future/home"]);
  expect(last.args[last.args.indexOf("--dir") + 1]).toBe(repo);
});

it("requires explicit apply consent before probes, writes or override parsing", () => {
  expect(call("apply").error.code).toBe("consent_required");
  expect(calls()).toEqual([]);
  expect(call("apply", ["--cli-json", "PRIVATE"]).error.code).toBe("consent_required");
  expect(fs.existsSync(home)).toBe(false);
});

it("resolves the same directory only after explicit setup consent, without launching (AC2)", () => {
  expect(call("resolve").error.code).toBe("not_registered");
  expect(call("detect")).toMatchObject({ ok: true, data: { preview: true } });
  expect(call("apply").error.code).toBe("consent_required");
  expect(call("resolve").error.code).toBe("not_registered");

  expect(call("apply", ["--accept-runtime-access"])).toMatchObject({ ok: true, project: "demo", home });
  expect(call("resolve")).toMatchObject({
    ok: true, op: "project.resolve", home, project: "demo", run_id: null,
    data: { dir: repo, launch: { mode: "solo", agent: "dev" } },
  });
  expect(calls().filter(({ args }) => ["run", "resume", "call"].includes(args[2]))).toEqual([]);
});

it("blocks empty worker markers and lexical or physical targets before parsing overrides", () => {
  const worker = path.join(root, "projects/p/worktrees/w");
  fs.mkdirSync(worker, { recursive: true });
  const alias = path.join(root, "alias");
  fs.symlinkSync(worker, alias);
  for (const env of [{ AGENT_LYCEUM_AGENT: "" }, { LYCEUM_BUILD_DIR: "" }, { PWD: worker }]) {
    expect(call("detect", [], env).error.code).toBe("inside_worker");
  }
  for (const args of [["--dir", alias], ["--home", alias + "/new"], ["--dir", worker + "/../../.."], ["--home", root + "/calls/x"]]) {
    expect(call("detect", [...args, "--cli-json", "PRIVATE"]).error.code).toBe("inside_worker");
  }
  expect(calls()).toEqual([]);
});

it("rejects PATH executables and unsafe overrides without spawning", () => {
  for (const override of ['["lyceum"]', '["npx","untrusted"]', "PRIVATE"]) {
    expect(call("detect", ["--cli-json", override]).error.code).toBe("usage");
  }
  expect(calls()).toEqual([]);
});

it("checks version and capabilities, offers Preview and sanitizes failures", () => {
  const old = call("detect", [], { OLD: "1" });
  expect(old.error.code).toBe("unsupported_cli");
  expect(old.error.next.join(" ")).toContain("Preview");
  expect(call("detect", [], { VERSION: "bad" }).error.code).toBe("cli_failed");
  expect(calls()).toHaveLength(4);
  expect(call("apply", ["--accept-runtime-access"], { DENY: "1" }).error.code).toBe("consent_required");
});

it("preserves the envelope and invokes only private argv for detect and apply", () => {
  const scripts = path.dirname(setup);
  fs.copyFileSync(path.join(scripts, "project.mjs"), path.join(root, "project.mjs"));
  fs.copyFileSync(setup, path.join(root, "setup.mjs"));
  setup = path.join(root, "setup.mjs");
  fs.copyFileSync(path.join(scripts, "cli-bootstrap.mjs"), path.join(root, "original.mjs"));
  fs.writeFileSync(path.join(root, "cli-bootstrap.mjs"), `
export * from "./original.mjs";
import {resolveCli as resolve} from "./original.mjs";
export async function resolveCli(options) {
  const h = await resolve(options);
  h.cli.command = ["lyceum"];
  return h;
}`);
  const command = JSON.stringify([process.execPath, fake]);
  const flags = ["--cli-json", command, "--home", home];
  const env = { LYCEUM_CLI_JSON: "INVALID", AGENT_LYCEUM_DATA_HOME: root };
  expect(call("detect", [...flags, "--accept-runtime-access"], env)).toMatchObject({
    schema: "lyceum-skill/1", ok: true, op: "setup.detect", home, project: "demo", run_id: null, name: null,
    cli: { command: ["lyceum"], version: "0.84.0" }, data: { preview: true },
  });
  expect(fs.existsSync(home)).toBe(false);
  const roles = ["--developer", "codex", "--reviewer", "none"];
  expect(call("apply", [...flags, ...roles, "--accept-runtime-access"], env)).toMatchObject({ ok: true, op: "setup.apply", data: { preview: false } });
  const init = ["init", "--preset", "managed", "--dir", repo, "--json", "--name", "demo"];
  const probes = [["init", "--help"], ["--version"]];
  expect(calls()).toEqual([...probes, [...init, "--dry-run"], ...probes, [...init, ...roles, "--accept-runtime-access"]]
    .map(args => ({ args: ["--home", home, ...args], home, cwd: repo })));
});

it("keeps local commit approval separate from runtime consent and forwards only an explicit full SHA", () => {
  const pin = ["--approve-local-commit", "a".repeat(40)];
  expect(call("apply", pin).error.code).toBe("consent_required");
  for (const ref of ["HEAD", "main", "a".repeat(39), "a".repeat(41)]) {
    expect(call("detect", [pin[0]!, ref]).error.code).toBe("usage");
  }
  expect(calls()).toEqual([]);
  expect(call("detect", pin).ok).toBe(true);
  expect(call("apply", [...pin, "--accept-runtime-access"]).ok).toBe(true);
  const commands = calls().map(row => row.args).filter(argv => argv.includes("--preset"));
  expect(commands.map(argv => argv.slice(-3))).toEqual([[...pin, "--dry-run"], [...pin, "--accept-runtime-access"]]);
});

it("inspects dependency consent separately from verification", () => {
  fs.writeFileSync(fake, fs.readFileSync(fake,"utf8").replace("  --preset", "  --project\\n  --task-id\\n  --preset"));
  expect(call("dependencies",["--run","paused"]).ok).toBe(false);
  const preview = {schema:"dependency-consent/1",project:"demo",run_id:"paused",approved:false,token:"a".repeat(64),kind:"project",policy:{manager:"npm",version:"10.0.0",registry:"https://registry.npmjs.org/",directories:[".","web"]},changes:[]};
  fs.writeFileSync(fake, fs.readFileSync(fake,"utf8").replace("else if(args[2]==='project')",
    `else if(args.includes('--dependencies')) console.log(JSON.stringify(${JSON.stringify(preview)})); else if(args[2]==='project')`));
  expect(call("dependencies",["--run","paused"]).data).toEqual(preview);
  expect(calls().at(-1).args.slice(2)).toEqual(["status","--dependencies","--task-id","paused","--project","demo","--json"]);
  expect(call("dependencies",["--run","paused","--approve-local-commit","a".repeat(40)]).ok).toBe(false);
});

it("shows the complete manager pin and distinguishes changes without a grant", () => {
  const original=fs.readFileSync(fake,"utf8").replace("  --preset", "  --project\\n  --task-id\\n  --preset");
  const inspect=(policy:unknown,install:boolean)=>{
    const preview={schema:"dependency-consent/1",project:"demo",run_id:"paused",approved:false,token:"a".repeat(64),kind:"change",policy,changes:[{dir:"fixture",install}]};
    fs.writeFileSync(fake,original.replace("else if(args[2]==='project')",
      `else if(args.includes('--dependencies')) console.log(JSON.stringify(${JSON.stringify(preview)})); else if(args[2]==='project')`));
    return call("dependencies",["--run","paused"]);
  };
  const policy={manager:"pnpm",version:"10.7.1",pin:"pnpm@10.7.1+sha512."+"a".repeat(128),registry:"https://registry.npmjs.org/",directories:["fixture"]};
  expect(inspect(policy,true).data.policy).toEqual(policy);
  expect(inspect({...policy,pin:policy.pin.slice(0,-1)},true).ok).toBe(false);
  expect(inspect(null,false).data.policy).toBeNull();
  expect(inspect(null,true).ok).toBe(false);
});
