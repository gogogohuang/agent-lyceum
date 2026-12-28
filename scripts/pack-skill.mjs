import { required } from "./skill-release.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const fixture = process.argv[2] === "--fixture";
const source = "skills/lyceum";
const version = fixture ? fs.readFileSync(source + "/VERSION", "utf8").trim()
  : execFileSync(process.execPath, ["scripts/skill-version.mjs", process.argv[2]], { encoding: "utf8" }).trim();
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const dest = path.resolve(fixture ? process.argv[3] : "skill.tgz");
const dir = fs.mkdtempSync(path.join(os.tmpdir(),"skill-pack-"));
try {
  const pkg = {
    name: "agent-lyceum-skill", version, lyceumApi: 1,
    bin: { "agent-lyceum-skill": "skills/lyceum/scripts/bin.mjs" },
    description: "Managed Lyceum Skill for Codex and Claude Code",
    repository: JSON.parse(fs.readFileSync("package.json","utf8")).repository,
    license: "MIT", engines: { node: ">=22" }, files: [source],
  };
  fs.writeFileSync(path.join(dir,"package.json"), JSON.stringify(pkg,null,2)+"\n");
  fs.copyFileSync("LICENSE",path.join(dir,"LICENSE"));
  const expected = new Set(["package.json","LICENSE"]);
  assert(fs.lstatSync("skills").isDirectory() && fs.lstatSync(source).isDirectory());
  for (const rel of fs.readdirSync(source,{recursive:true})) {
    const file = path.join(source,rel);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    assert(stat.isFile() && /^(VERSION|SKILL\.md|references\/[a-z0-9-]+\.md|scripts\/[a-z0-9-]+\.mjs|assets\/(contract\/)?[a-z0-9.-]+\.(json|md))$/.test(rel),file);
    expected.add(file);
    fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});
    fs.copyFileSync(file,path.join(dir,file));
  }
  fs.writeFileSync(path.join(dir,source,"VERSION"),version+"\n");
  for (const rel of [...required, "scripts/intent-source.mjs", "scripts/intent-scope.mjs"]) {
    assert(expected.has(source+"/"+rel) && fs.statSync(path.join(dir,source,rel)).size > 0,rel);
  }
  fs.chmodSync(path.join(dir, pkg.bin[pkg.name]), 0o755);
  const filename = execFileSync("npm",["pack","--silent","--ignore-scripts"],{cwd:dir,encoding:"utf8",env:{...process.env,npm_config_cache:path.join(dir,"cache")}}).trim();
  assert.equal(filename,pkg.name+"-"+version+".tgz");
  const archive = path.join(dir,filename);
  const files = execFileSync("tar",["-tzf",archive],{encoding:"utf8"}).trim().split("\n");
  assert.deepEqual(files.sort(), [...expected].map(f=>"package/"+f).sort());
  fs.copyFileSync(archive,dest,fs.constants.COPYFILE_EXCL);
} finally {
  fs.rmSync(dir,{recursive:true,force:true});
}
