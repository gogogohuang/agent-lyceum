import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { digestOf } from "../src/review-evidence.js";
import { bindEvidence } from "../src/solo-evidence.js";
import { probeInput } from "../src/solo-evidence-probe-input.js";
import { runProbes, serializeProbes, replayProbes } from "../src/solo-evidence-probes.js";

const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"input-")));
afterAll(()=>fs.rmSync(repo,{recursive:true}));
const git = (...args:string[])=>execFileSync("git",["-c","user.name=T","-c","user.email=t@example.org",...args],{cwd:repo}).toString().trim();
git("init","-q");
const command = {name:"unit",run:"private configured command",timeout_sec:5};
const fixture = {version:1,overlay:[{path:"test/unit",content:"test"}],oracle:{unit:{pass:"ok",fail:"bad"}},cases:[],findings:[]};
function setup(value:unknown=fixture) {
  const bytes = JSON.stringify(value)+"\n";
  const hash = createHash("sha256").update(bytes).digest("hex");
  const policy = {version:1 as const,kind:"implementation" as const,scope:["src"],checks:["unit"],risks:[],fixtures:["probes:"+hash]};
  fs.writeFileSync(path.join(repo,"solo-probes.json"),bytes);
  git("add","solo-probes.json");
  const baseSha = git("commit-tree",git("write-tree"),"-m","base");
  fs.writeFileSync(path.join(repo,"solo-probes.json"),"untrusted");
  git("add","solo-probes.json");
  const tree = git("write-tree");
  const sourceSha = git("commit-tree",tree,"-p",baseSha,"-m","tip");
  const binding = bindEvidence(policy,{
    run:"r",epoch:1,nonce:"n",delivery:"d",repo,baseSha,sourceSha,tree,task:"t",followups:[],
    criteria:[{id:"AC1",label:"works"}],dependenciesDigest:hash,node:"22",platform:"linux",arch:"x64",
    environmentDigest:hash,fixturesDigest:digestOf([tree,policy.fixtures]),commands:[{id:"unit",digest:digestOf(command)}],
    verifyIndex:0,verifyDigest:hash,reportDigest:hash,
  });
  return {policy,binding};
}
it("round trips base proof without repository access or command disclosure",()=>{
  const {policy,binding} = setup();
  const {input,overlay,oracle} = probeInput(policy,binding,[command]);
  expect({overlay,oracle}).toEqual({overlay:fixture.overlay,oracle:fixture.oracle});
  // Fixed test harness observes the actual target blob, never executes guest input.
  const out = runProbes(input,r=>{
    const passed = git("show",r.sha+":solo-probes.json")==="untrusted";
    return {requestDigest:digestOf(r),exit:passed?0:1,assertions:[{name:"unit",passed}]};
  });
  const {bytes,pin} = serializeProbes(input,out);
  expect(bytes).not.toContain(command.run);
  const dir = path.join(repo,".git");
  fs.renameSync(dir,dir+"-hidden");
  try {
    expect(replayProbes(policy,binding,bytes,pin)).toBe(true);
    for(const changed of ["",bytes.slice(1),bytes.replace('"exit":1','"exit":0'),bytes.replace('"seq":1','"seq":2')])
      expect(replayProbes(policy,binding,changed,pin)).toBe(false);
    expect(replayProbes(policy,binding,bytes,"")).toBe(false);
    for(const tampered of [bytes.replace('"exit":1','"exit":0'),JSON.stringify({...JSON.parse(bytes),facts:{}})])
      expect(replayProbes(policy,binding,tampered,digestOf(tampered))).toBe(false);
  } finally { fs.renameSync(dir+"-hidden",dir); }
  expect(()=>probeInput(policy,binding,[{...command,run:"changed"}])).toThrow();
  expect(()=>serializeProbes(input,{...out,receipts:out.receipts.slice(1)})).toThrow();
});
it("rejects executable fields, unsafe paths, ambiguous oracle and missing pin",()=>{
  for(const value of [{...fixture,run:"sh"},{...fixture,overlay:[{path:"test/../x",content:"x"}]},
    {...fixture,oracle:{unit:{pass:"x",fail:"x"}}}]) {
    const {policy,binding} = setup(value);
    expect(()=>probeInput(policy,binding,[command])).toThrow();
  }
  const {policy,binding} = setup();
  expect(()=>probeInput({...policy,fixtures:[]},binding,[command])).toThrow();
});
