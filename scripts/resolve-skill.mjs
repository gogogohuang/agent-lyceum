// This bridge belongs to the CLI. Only the public registry supplies the managed Skill.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const name = "agent-lyceum-skill";
const url = "https://registry.npmjs.org/" + name;
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const signal = AbortSignal.timeout(15000);
async function read(url) {
  const r = await fetch(url, { signal, redirect: "error" });
  if (!r.ok) throw Error("registry");
  return Buffer.from(await r.arrayBuffer());
}
async function download(dir) {
  const index = JSON.parse((await read(url)).toString());
  if (index.name !== name) throw Error("identity");
  const latest = index["dist-tags"]?.latest;
  if (!stable.test(latest) || !Object.hasOwn(index.versions, latest)) throw Error("channel");
  const compare = (a,b) => a.localeCompare(b, "en", {numeric:true});
  const version = Object.keys(index.versions).filter(v =>
    stable.test(v) && compare(v, latest) <= 0 && index.versions[v].lyceumApi === 1 && !index.versions[v].deprecated
  ).sort(compare).at(-1);
  const pkg = index.versions[version];
  const tarball = url + "/-/" + name + "-" + version + ".tgz";
  if (!version || pkg.name !== name || pkg.version !== version || pkg.dist.tarball !== tarball) throw Error("metadata");
  const bytes = await read(tarball);
  if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== pkg.dist.integrity) throw Error("integrity");
  fs.writeFileSync(path.join(dir,"skill.tgz"), bytes);
  fs.writeFileSync(path.join(dir,"package.json"), '{"private":true}');
  const node = process.execPath;
  const npm = path.resolve(path.dirname(node), "../lib/node_modules/npm/bin/npm-cli.js");
  execFileSync(node, [npm,"install","--offline","--ignore-scripts","--no-audit","--no-fund","--no-bin-links","--no-save","./skill.tgz"], {
    cwd:dir, stdio:"pipe", timeout:10000,
    env:{ HOME:dir, TMPDIR:dir, PATH:path.dirname(node)+":/usr/bin:/bin", npm_config_cache:path.join(dir,"cache"),
      npm_config_userconfig:path.join(dir,"user.npmrc"), npm_config_globalconfig:path.join(dir,"global.npmrc") },
  });
  const root = path.join(dir, "node_modules", name);
  const folder = path.join(root, "skills/lyceum");
  const manifest = JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));
  const script = path.join(folder,"scripts/install.mjs");
  if (manifest.name !== name || manifest.version !== version || manifest.lyceumApi !== 1 ||
      fs.readFileSync(path.join(folder,"VERSION"),"utf8").trim() !== version ||
      fs.realpathSync(script) !== script || !fs.statSync(script).isFile()) throw Error("payload");
  return script;
}
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"lyceum-skill-")));
try {
  const script = await download(dir);
  const child = spawnSync(process.execPath, [script, ...process.argv.slice(2)], {stdio:"inherit"});
  process.exitCode = child.status ?? 1;
} catch {
  console.log(JSON.stringify({ok:false,error:{code:"skill_unavailable",message:"Cannot verify a compatible agent-lyceum-skill from npm. Check Node and npm connectivity."}}));
  process.exitCode = 1;
} finally {
  fs.rmSync(dir,{recursive:true,force:true});
}
