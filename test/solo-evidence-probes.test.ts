import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { digestOf } from "../src/review-evidence.js";
import { bindEvidence, type EvidencePolicy } from "../src/solo-evidence.js";
import { replayProbes, serializeProbes, macProbe, runProbes, validateProbes, type ProbeRequest } from "../src/solo-evidence-probes.js";

const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "probes-")));
afterAll(() => fs.rmSync(repo, { recursive: true }));
const git = (...args: string[]) => execFileSync("git", ["-c","user.name=Test","-c","user.email=test@example.org",...args], { cwd: repo }).toString().trim();
git("init","-q");
function commit(value: string) {
  fs.writeFileSync(path.join(repo,"file"),value);
  git("add","file");
  return git("commit-tree",git("write-tree"),...(parent ? ["-p",parent] : []),"-m",value);
}
let parent = "";
const baseSha = commit("base");
parent = baseSha;
const middle = commit("middle");
parent = middle;
const sourceSha = commit("tip");
const mutant = commit("mutant");
const tree = git("rev-parse",sourceSha+"^{tree}");
const commands = [{ name:"unit",run:"test",timeout_sec:5 }];
const hash = digestOf("fixture");
const common = { version:1 as const, scope:["src"], checks:["unit"], fixtures:[], risks:[] };
function input(policy: EvidencePolicy = {...common,kind:"implementation",risks:["api"]}) {
  const binding = bindEvidence(policy, {
    run:"r",epoch:1,nonce:"n",delivery:"d",repo,baseSha,sourceSha,tree,task:"t",followups:[],
    criteria:[{id:"AC1",label:"works"}],dependenciesDigest:hash,node:"22",platform:"linux",arch:"x64",
    environmentDigest:hash,fixturesDigest:digestOf([tree,[]]),commands:[{id:"unit",digest:digestOf(commands[0])}],
    verifyIndex:0,verifyDigest:hash,reportDigest:hash,
  });
  return {policy,binding,commands,overlayDigest:hash,findings:[],cases:[]};
}
function fake(r: ProbeRequest) {
  const failed = r.phase==="red" || r.phase==="mutation";
  return { requestDigest:digestOf(r),exit:failed?1:0, assertions:r.names.map(name=>({name,passed:!failed})) };
}
it("orders every history check and repeats tip",()=>{
  const i = input({...common,kind:"history",originalTip:sourceSha,targetRef:"refs/heads/main"});
  const out = runProbes(i,fake);
  if(out.status!=="PASS") throw Error(out.reason);
  expect(out.receipts.map(r=>r.request.sha)).toEqual([middle,sourceSha,sourceSha]);
  expect(validateProbes(i,JSON.parse(JSON.stringify(out.receipts)))).toBe(true);
  const {bytes,pin} = serializeProbes(i,out);
  expect(replayProbes(i.policy,i.binding,bytes,pin)).toBe(true);
  const proof = JSON.parse(bytes);
  proof.receipts.pop();
  const partial = JSON.stringify(proof);
  expect(replayProbes(i.policy,i.binding,partial,digestOf(partial))).toBe(false);
  expect(validateProbes(i,out.receipts.reverse())).toBe(false);
});
it("requires red, green and named risks with unchanged commands",()=>{
  const i = input();
  const seen: ProbeRequest[] = [];
  expect(runProbes(i,r=>{seen.push(r);return fake(r)}).status).toBe("PASS");
  expect(seen.map(r=>r.phase)).toEqual(["red","green","risk"]);
  expect(seen[2]?.names).toEqual(["risk.api"]);
  i.commands[0]!.run="different";
  expect(runProbes(i,fake).status).toBe("BLOCKED");
});
it("retests findings and restores after disputed mutation",()=>{
  const i = {...input({...common,kind:"code-review"}),findings:[{id:"F1",head:middle,disputed:true,mutant}]};
  const out = runProbes(i,fake);
  if(out.status!=="PASS") throw Error(out.reason);
  expect(out.receipts.map(r=>r.request.sha)).toEqual([sourceSha,mutant,sourceSha]);
  expect(validateProbes(i,out.receipts.slice(0,-1))).toBe(false);
  expect(runProbes({...i,findings:[{...i.findings[0]!,head:sourceSha}]},fake).status).toBe("BLOCKED");
});
it("requires machine cases",()=>{
  const i = input({...common,kind:"investigation"});
  expect(runProbes(i,fake).status).toBe("BLOCKED");
  expect(runProbes({...i,cases:["json"]},fake).status).toBe("PASS");
});
it("blocks missing isolation, setup errors, truncated, duplicate or wrong assertions",()=>{
  expect(runProbes(input()).status).toBe("BLOCKED");
  for(const patch of [{exit:127},{truncated:true},{timeout:true},{assertions:[]},{requestDigest:hash},
    {assertions:Array(2).fill({name:"unit",passed:false})},{assertions:[{name:"wrong",passed:false}]}])
    expect(runProbes(input(),r=>({...fake(r),...patch})).status).toBe("BLOCKED");
});

it("runs the macOS isolated text snapshot or explicitly blocks unavailable isolation",({skip})=>{
  const i = input({...common,kind:"implementation"});
  const command = {name:"unit",run:`read -r value < file || :; if [ "$value" = base ]; then echo bad; exit 1; fi; echo good`,timeout_sec:5};
  const binding = bindEvidence(i.policy,{...i.binding.data,commands:[{id:"unit",digest:digestOf(command)}]});
  const actual = {...i,commands:[command],binding,overlayDigest:digestOf([[],{unit:{pass:"good\n",fail:"bad\n"}}])};
  const out = runProbes(actual,macProbe(repo,[],{unit:{pass:"good\n",fail:"bad\n"}}));
  if(out.status==="BLOCKED" && out.reason.includes("isolation unavailable")) {
    skip(out.reason);
  }
  expect(out.status).toBe("PASS");
});
