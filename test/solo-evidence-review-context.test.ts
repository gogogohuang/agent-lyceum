import { runPipelineReview } from "../src/solo-pipeline-run.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
vi.mock("node:child_process",async importOriginal=>{
  const actual=await importOriginal<typeof import("node:child_process")>();
  return {...actual,execFileSync:vi.fn(actual.execFileSync)};
});
import { codeReview } from "../src/solo-evidence-review-context.js";
import { expect, it, vi } from "vitest";
import { makeReviewFixture, reply } from "./review-fixture.js";
import { digestOf } from "../src/review-evidence.js";
import { collectFacts } from "../src/review-facts.js";
import { submitReview } from "../src/review-submit.js";
import { loadRunState } from "../src/run-store.js";
import { bindEvidence, evaluate, type EvidencePolicy } from "../src/solo-evidence.js";

import { advanceJournal } from "../src/solo-evidence-journal.js";
import { runProbes, serializeProbes } from "../src/solo-evidence-probes.js";

for (const fix of [false,true,"plan"]) it("authenticates code review at submit and readback, fix="+fix,async ({onTestFinished})=>{
  const f=makeReviewFixture();
  onTestFinished(()=>{f.env.cleanup();});
  const opts={home:f.env.home,project:"demo",implRunId:f.runId,reviewer:"fe-member"};
  const root=fs.realpathSync(f.runDir);
  const hash=digestOf("test");
  const policy:EvidencePolicy={version:1,kind:"code-review",scope:["src"],checks:["test"],fixtures:[],risks:["api"]};
  const commands=f.env.project().verify!.commands;
  const file="src/web/a.txt";
  const detail={id:"a",location:file+":1",trigger:"read",expected:"fixed",actual:"broken",method:"cat",disputed:true};
  const sha=(text:string)=>createHash("sha256").update(text).digest("hex");
  function stage(epoch:number){
    const nonce=randomUUID();
    f.setState(s=>{
      s.schema_version=6;
      s.workflow={name:"fix",accepted:[]};
      s.deliveries=[hash];
      if(epoch>1) s.reopened=Array.from({length:epoch-1},()=>({at:"now",review_fix:true}));
      s.verify_done={nonce,epoch,initial:epoch===1?f.base:s.verify![epoch-2]!.head!,verifyBase:epoch-1,digest:hash,phase:"accepted",snapshotId:digestOf(epoch)};
    });
    const state=loadRunState(root);
    const v=state.verify!.at(-1)!;
    const tree=v.diff_hash!;
    const binding=bindEvidence(policy,{run:f.runId,epoch,nonce,delivery:String(epoch),repo:fs.realpathSync(f.env.repo),
      sourceSha:v.head!,baseSha:f.base,tree,task:fs.readFileSync(path.join(root,"task.md"),"utf8"),followups:Array.from({length:epoch-1},(_,i)=>fs.readFileSync(path.join(root,"followups",i+1+".md"),"utf8")),
      criteria:[{id:"AC1",label:"works"}],dependenciesDigest:hash,node:"22",platform:"linux",arch:"x64",
      environmentDigest:hash,fixturesDigest:digestOf([tree,[]]),commands:commands.map(c=>({id:c.name,digest:digestOf(c)})),
      verifyIndex:epoch-1,verifyDigest:digestOf(v),reportDigest:sha("review")});
    const rows=["AC1","test"].map(id=>({id,nonce,method:"command" as const,checkId:"test",ref:"check.1",
      expected:"exit 0",actual:"exit 0",status:"PASS" as const}));
    const matrix=evaluate(policy,binding,rows,{bindingId:binding.bindingId,rows,taskOutcome:"completed",
      verdict:null,delivery:{repo:null,ref:null,sha:null,observed:false}});
    const files={"report.md":"review","inputs.json":JSON.stringify({policy,binding,verify:JSON.stringify(v),rows,submitted:rows}),
      "matrix.json":JSON.stringify(matrix)};
    const manifest=JSON.stringify({version:1,files:Object.entries(files).map(([name,value])=>({name,digest:sha(value)}))});
    const snapshotId=sha(manifest);
    const folder=path.join(root,"evidence",String(epoch),snapshotId);
    fs.mkdirSync(folder,{recursive:true});
    for(const [name,value] of Object.entries({...files,"manifest.json":manifest})) fs.writeFileSync(path.join(folder,name),value);
    f.setState(s=>{s.verify_done!.snapshotId=snapshotId;});
    return binding;
  }
  let prompt="";
  const submit=(mode:string)=>submitReview({...opts,invoker:async i=>{
    prompt=i.userPrompt;
    if(mode!=="unseen") i.observePrompt?.("",prompt);
    const target=JSON.parse(/^Review target JSON: (.+)$/m.exec(prompt)![1]!);
    const reject=mode==="reject"||mode==="bad";
    const checks=target.required.map((id:string)=>({id,result:reject?"fail":"pass",ref:"verify:1"}));
    const retest=/^RETESTS: (.+)$/m.exec(prompt)?.[1];
    return reply((reject?"FINDING: blocking in-scope | "+(mode==="bad"?"plain":JSON.stringify(detail))+"\n":"")+
      (retest&&mode!=="missing"?"RETESTS: "+(mode==="swap"?JSON.stringify({...JSON.parse(retest),ids:["b"]}):retest)+"\n":"")+
      "REVIEW_EVIDENCE: "+JSON.stringify({...target,checks,findings:reject?[detail.location]:[]})+"\nREVIEW_VERDICT: "+(reject?"changes_requested":"pass"));
  }});
  const original=stage(1);
  expect(await submit("bad")).toMatchObject({ok:false,reason:"invalid-evidence"});
  expect(await submit("unseen")).toMatchObject({ok:false,reason:"invalid-evidence"});
  const initial=await submit(fix?"reject":"pass");
  expect(initial).toMatchObject({ok:true,entry:{verdict:fix?"changes_requested":"pass",evidence:{code:{epoch:1}}}});
  expect(prompt).toContain("disputed");
  expect(collectFacts(opts).facts.solo?.error).toBeUndefined();
  if(!initial.ok) return;
  const review=codeReview(root,loadRunState(root),policy,original,[],"offline");
  const text=fs.readFileSync(path.join(root,"reviews",initial.entry.review_id+".md"),"utf8");
  expect(review.check(text,initial.entry.verdict)).toBeUndefined();
  if(!fix) return;
  expect(review.check(text.replace(detail.location,"other.ts:1"),initial.entry.verdict)).toBeTruthy();
  fs.mkdirSync(path.join(root,"followups"));
  fs.writeFileSync(path.join(root,"followups/1.md"),"fix");
  f.fix(file,"fixed\n");
  const binding=stage(2);
  const input={policy,binding,commands,cases:[],overlayDigest:hash,findings:[{id:"a",head:f.head,mutant:f.head,disputed:true}]};
  expect(commands[0]?.timeout_sec).toBe(0);
  const proof=serializeProbes(input,runProbes(input,(r,command)=>{
    expect(command.timeout_sec).toBe(600);
    expect(r.commandDigest).toBe(digestOf(commands[0]));
    const passed=r.phase!=="mutation";
    return {requestDigest:digestOf(r),exit:passed?0:1,assertions:r.names.map(name=>({name,passed}))};
  }));
  advanceJournal(root,2,{epoch:2,nonce:binding.data.nonce,stageDigest:hash,mailDigest:hash},
    {phase:"intent",tree:binding.data.tree,report:"fixed",verify:null,inputsDigest:binding.bindingId,probePin:proof.pin});
  const sidecar=path.join(root,"evidence-probes-2.json");
  expect(await submit("pass")).toMatchObject({ok:false,reason:"verify-stale"});
  fs.writeFileSync(sidecar,proof.bytes);
  for(const mode of ["missing","swap"]) expect(await submit(mode)).toMatchObject({ok:false,reason:"invalid-evidence"});
  if(fix==="plan"){
    f.env.editProjectYaml(y=>y+"\nsolo: {pipeline: {enabled: true, reviewer: fe-member}}\n");
    f.setState(s=>{s.outcome="completed";});
    expect(await submit("reject")).toMatchObject({ok:true,entry:{verdict:"changes_requested"}});
    let epoch=2;
    const result=await runPipelineReview({...opts,runDir:f.runDir,maxRounds:2,record(){},
      planInvoker:async ({userPrompt})=>{
        const {required}=JSON.parse(/^Plan evidence .+?: (.+)$/m.exec(userPrompt)![1]!);
        return reply(JSON.stringify({originalPlan:"missing",basis:"task",decisions:"none",design:"test changes",
          checks:required.map((id:string)=>({id,diff:"incorrect file",tests:"unit passed"})),
          findings:["1.1","2.1"].map(id=>({id,status:"recurring",cause:"implementation",evidence:"read file"})),
          decision:"adjust",authority:"confirmed",reason:"incorrect content",next:"rewrite",affected:["task"],
          regression:"read file",risks:"coverage",options:[],recommendation:"rewrite"}));
      },
      followup:async instruction=>{
        const head=loadRunState(root).result_branch!.head;
        fs.writeFileSync(path.join(root,"followups",epoch+".md"),instruction);
        f.fix(file,"revision "+(++epoch)+"\n");
        const next=stage(epoch);
        const run={...input,binding:next,findings:[{id:"a",head,mutant:head,disputed:true}]};
        const probe=serializeProbes(run,runProbes(run,r=>{
          const passed=r.phase!=="mutation";
          return {requestDigest:digestOf(r),exit:passed?0:1,assertions:r.names.map(name=>({name,passed}))};
        }));
        advanceJournal(root,epoch,{epoch,nonce:next.data.nonce,stageDigest:hash,mailDigest:hash},
          {phase:"intent",tree:next.data.tree,report:"fixed",verify:null,inputsDigest:next.bindingId,probePin:probe.pin});
        fs.writeFileSync(path.join(root,"evidence-probes-"+epoch+".json"),probe.bytes);
        return {ok:true};
      },
      submit:()=>submit(epoch===3?"reject":"pass"),
    });
    expect(result).toMatchObject({review:"pass",rounds:4});
    expect(collectFacts(opts).facts.solo?.error).toBeUndefined();
    fs.appendFileSync(sidecar," ");
    expect(collectFacts(opts).facts.solo?.error).toBeTruthy();
    return;
  }
  expect(await submit("pass")).toMatchObject({ok:true,entry:{verdict:"pass"}});
  expect(collectFacts(opts).facts.solo?.error).toBeUndefined();
  expect(await submit("pass")).toMatchObject({ok:false,reason:"retry-limit"});
  const ledger=fs.readFileSync(f.ledger,"utf8");
  const entries=ledger.trim().split("\n").map(line=>JSON.parse(line));
  const state=loadRunState(root);
  const offline=()=>codeReview(root,state,policy,binding,entries.slice(0,1),"offline");
  const git=vi.mocked(execFileSync).mockClear();
  const read=vi.spyOn(fs,"readFileSync");
  try {
    expect(offline().code).toEqual(entries[1].evidence.code);
    const priorFile=path.join(root,"reviews",initial.entry.review_id+".md");
    for(const changed of [text.replaceAll(detail.location,"../outside:1"),text.replace("verify:1","verify:999"),text.replace("verify:1",detail.location)]) {
      fs.writeFileSync(priorFile,changed);
      entries[0].reply_sha256=sha(changed);
      expect(offline).toThrow();
    }
    fs.writeFileSync(priorFile,text);
    entries[0].reply_sha256=sha(text);
    expect(git).not.toHaveBeenCalled();
    expect(read.mock.calls.some(([name])=>String(name).startsWith(binding.data.repo+"/"))).toBe(false);
  } finally {git.mockClear();read.mockRestore();}
  const [first,last]=ledger.trim().split("\n");
  for (const patch of [{delivery_id:digestOf("different")},{head:f.base},{base:f.head}]) {
    fs.writeFileSync(f.ledger,JSON.stringify({...JSON.parse(first!),...patch})+"\n"+last+"\n");
    expect(collectFacts(opts).facts.solo?.error).toBeTruthy();
  }
  fs.writeFileSync(f.ledger,first+"\n"+ledger);
  expect(collectFacts(opts).facts.solo?.error).toBeTruthy();
  fs.writeFileSync(f.ledger,ledger);
  expect(collectFacts(opts).facts.solo?.error).toBeUndefined();
  const prior=path.join(root,"reviews",initial.entry.review_id+".md");
  fs.renameSync(prior,prior+".old");
  fs.symlinkSync(prior+".old",prior);
  expect(collectFacts(opts).facts.solo?.error).toBeTruthy();
  fs.unlinkSync(prior);
  fs.renameSync(prior+".old",prior);
  expect(collectFacts(opts).facts.solo?.error).toBeUndefined();
  fs.appendFileSync(sidecar," ");
  expect(offline).toThrow();
  expect(collectFacts(opts).facts.solo?.error).toBeTruthy();
},30000);
