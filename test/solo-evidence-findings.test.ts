import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { digestOf } from "../src/review-evidence.js";
import { countFindings, parseFindings } from "../src/review-findings.js";
import { bindEvidence, type EvidencePolicy } from "../src/solo-evidence.js";
import { findingTargets, originalFindings, validateRetest } from "../src/solo-evidence-findings.js";
import { runProbes, serializeProbes, type ProbeRequest } from "../src/solo-evidence-probes.js";

const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"findings-")));
afterAll(()=>fs.rmSync(repo,{recursive:true}));
const git = (...args:string[])=>execFileSync("git",["-c","user.name=QA","-c","user.email=qa@example.org",...args],{cwd:repo,encoding:"utf8"}).trim();
git("init","-q");
function commit(value:string,parent?:string){
  fs.writeFileSync(path.join(repo,"file"),value);
  git("add","file");
  return git("commit-tree",git("write-tree"),...(parent?["-p",parent]:[]),"-m",value);
}
const baseSha=commit("base");
const head=commit("broken",baseSha);
const sourceSha=commit("fixed",head);
const tree=git("rev-parse",sourceSha+"^{tree}");
const policy:EvidencePolicy={version:1,kind:"code-review",scope:["file"],checks:["unit"],fixtures:[],risks:["api"]};
const commands=[{name:"unit",run:"check",timeout_sec:5}];
const hash=digestOf("data");
const binding=bindEvidence(policy,{
  run:"r",epoch:2,nonce:"n",delivery:"2",repo,baseSha,sourceSha,tree,task:"t",followups:[],
  criteria:[{id:"AC1",label:"works"}],dependenciesDigest:hash,node:"22",platform:"linux",arch:"x64",
  environmentDigest:hash,fixturesDigest:digestOf([tree,[]]),commands:[{id:"unit",digest:digestOf(commands[0])}],
  verifyIndex:1,verifyDigest:hash,reportDigest:hash,
});
const detail={id:"a",location:"file:1",trigger:"read file",expected:"fixed",actual:"broken",method:"git show",disputed:true};
function prior(first:unknown=detail){
  const reply=[first,{...detail,id:"b",disputed:false}].map(d=>"FINDING: blocking in-scope | "+JSON.stringify(d)).join("\n")+"\nREVIEW_VERDICT: changes_requested";
  return {reply,entry:{v:2 as const,impl_run_id:"r",delivery_id:hash,review_id:"review",base:baseSha,head,
    input_digest:hash,verify_head:head,impl_runtime:"impl",reviewer_runtime:"review",reviewer_model:null,
    verdict:"changes_requested" as const,attempt_no:1,at:"now",findings:countFindings(parseFindings(reply)),
    raw_verdict:"changes_requested" as const,verdict_adjusted:false,reply_sha256:createHash("sha256").update(reply).digest("hex")}};
}
const original=prior();
const context={policy,binding,deliveryId:hash,reviewedHead:head,prior:original};
const targets=[{id:"a",head,disputed:true,mutant:head},{id:"b",head,disputed:false}];
function observe(r:ProbeRequest){
  const passed=git("show",r.sha+":file")==="fixed";
  return {requestDigest:digestOf(r),exit:passed?0:1,assertions:r.names.map(name=>({name,passed}))};
}
function proof(findings=targets){
  const input={policy,binding,commands,overlayDigest:hash,cases:[],findings};
  return serializeProbes(input,runProbes(input,observe));
}
const receipt=proof();
const review={bindingId:binding.bindingId,priorDigest:original.entry.reply_sha256,ids:["a","b"],risks:["api"],pin:receipt.pin};
function reply(patch={},verdict="pass"){
  return "RETESTS: "+JSON.stringify({...review,...patch})+"\nREVIEW_VERDICT: "+verdict;
}
it("distinguishes completed rejection from approval and checks real corrected Git bytes",()=>{
  expect(originalFindings(original.reply,"changes_requested").approved).toBe(false);
  expect(originalFindings("REVIEW_VERDICT: pass","pass").approved).toBe(true);
  expect(findingTargets(context)).toEqual(targets);
  expect(validateRetest(context,reply(),"pass",receipt)).toEqual({completed:true,approved:true});
  expect(validateRetest(context,reply({},"fail"),"fail",receipt)).toEqual({completed:true,approved:false});
});
it("rejects incomplete, duplicate and malformed original evidence even with fresh digest",()=>{
  for(const key of Object.keys(detail))
    expect(()=>findingTargets({...context,prior:prior({...detail,[key]:undefined})})).toThrow();
  for(const patch of [{location:" "},{id:"b"},{actual:"fixed"},{method:"x".repeat(4097)}])
    expect(()=>findingTargets({...context,prior:prior({...detail,...patch})})).toThrow();
  expect(()=>originalFindings(original.reply.replace("changes_requested","pass"),"pass")).toThrow();
});
it("blocks stale prior, same head, wrong scope and missing or duplicate retests",()=>{
  for(const patch of [{head:sourceSha},{base:head},{delivery_id:digestOf("other")},{impl_run_id:"x"},{reply_sha256:hash},{verdict:"pass" as const}])
    expect(()=>findingTargets({...context,prior:{...original,entry:{...original.entry,...patch}}})).toThrow();
  for(const patch of [{ids:["a"]},{ids:["a","a"]},{bindingId:hash},{priorDigest:hash},{risks:[]},{pin:hash}])
    expect(validateRetest(context,reply(patch),"pass",receipt).completed).toBe(false);
  for(const text of ["REVIEW_VERDICT: pass",reply()+"\n"+reply(),reply({},"fail")])
    expect(validateRetest(context,text,"pass",receipt).completed).toBe(false);
});
it("requires regression risks and independently supplied reviewed head",()=>{
  const empty={...policy,risks:[]};
  expect(()=>findingTargets({...context,policy:empty,binding:bindEvidence(empty,binding.data)})).toThrow();
  expect(()=>findingTargets({...context,reviewedHead:baseSha})).toThrow();
  const unchanged=bindEvidence(policy,{...binding.data,sourceSha:head});
  expect(()=>findingTargets({...context,binding:unchanged})).toThrow();
  expect(()=>findingTargets({...context,prior:{...original,reply:original.reply+" "}})).toThrow();
});
it("rejects valid receipts for a subset, dispute downgrade or substituted mutant",()=>{
  for(const other of [targets.slice(1),[{id:"a",head,disputed:false},targets[1]!],[{...targets[0]!,mutant:baseSha},targets[1]!]]){
    const wrong=proof(other);
    expect(validateRetest(context,reply({pin:wrong.pin}),"pass",wrong).completed).toBe(false);
  }
});
it("rejects fake mutation and missing restoration even when re-pinned",()=>{
  for(const phase of ["mutation","restore","risk","retest"]){
    const raw=JSON.parse(receipt.bytes);
    const index=raw.receipts.findIndex((r:{request:ProbeRequest})=>r.request.phase===phase);
    if(phase==="mutation") raw.receipts[index].result.exit=0;
    else raw.receipts.splice(index,1);
    const bytes=JSON.stringify(raw);
    const pin=digestOf(bytes);
    expect(validateRetest(context,reply({pin}),"pass",{bytes,pin}).completed).toBe(false);
  }
});
