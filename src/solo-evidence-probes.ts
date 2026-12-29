import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isolatedProcess, isolationScratch } from "./isolation.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { digestOf } from "./review-evidence.js";
import { bindEvidence, type EvidenceBinding, type EvidencePolicy } from "./solo-evidence.js";
import { evidenceGit } from "./worktree.js";

const id = z.string().regex(/^[\w.:-]{1,100}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const probePlan = z.strictObject({
  overlayDigest: digest,
  commands: z.array(z.strictObject({
    name: id, run: z.string().min(1), timeout_sec: z.number().int().min(0).max(7200),
  })).min(1).max(32),
  findings: z.array(z.strictObject({
    id, head: sha, disputed: z.boolean(), mutant: sha.optional(),
  })).max(64),
  cases: z.array(id).max(64),
});
type Input = z.infer<typeof probePlan> & { policy: EvidencePolicy; binding: EvidenceBinding };
type Phase = "commit"|"tip"|"red"|"green"|"risk"|"retest"|"mutation"|"restore"|"machine";
export type ProbeRequest = {
  bindingId: string; phase: Phase; sha: string; tree: string; fixturesDigest: string;
  overlayDigest: string; commandDigest: string; check: string; names: string[]; seq: number;
};
const result = z.strictObject({
  requestDigest: digest, exit: z.union([z.literal(0),z.literal(1)]),
  assertions: z.array(z.strictObject({name:z.string().max(128),passed:z.boolean()})).min(1).max(64),
});
type Receipt = { request: ProbeRequest; result: z.infer<typeof result> };

/** Trusted dispatcher capability only. Each call must provision a fresh OS sandbox,
 * verify detached tree, fixture and overlay, enforce timeout and output limits,
 * collect assertions independently of guest stdout and dispose before returning.
 * Throw on setup failure, cancellation or cleanup failure. Never use a shell fallback.
 */
export type IsolatedProbe = (request: ProbeRequest, command: Input["commands"][number]) => unknown;

function requireValid(ok: boolean, reason: string) {
  if (!ok) throw Error(reason);
}

const targets = probePlan.omit({commands:true});
type Targets = z.infer<typeof targets>;
type Lookup = (...args:string[])=>string;

export function probeRequests(input: Input) {
  return livePlan(input,{});
}

function livePlan(input:Input, facts:Record<string,string>) {
  const {policy,binding,...raw} = input;
  const {commands,overlayDigest,cases,findings} = probePlan.parse(raw);
  const {data,bindingId} = binding;
  const {fixturesDigest} = data;
  requireValid(bindEvidence(policy,data).bindingId === bindingId &&
    fixturesDigest === digestOf([data.tree,policy.fixtures]) &&
    isDeepStrictEqual(data.commands,commands.map(c=>({id:c.name,digest:digestOf(c)}))), "Stale probe inputs");
  return buildRequests(policy,binding,{overlayDigest,cases,findings},(...args)=>{
    const key = digestOf(args);
    const value = evidenceGit(data.repo,undefined,args).trim();
    // Record only presence of intent, never commit message text.
    facts[key] = args[0]==="show" ? (value ? "present" : "") : value;
    return facts[key]!;
  });
}

function buildRequests(policy:EvidencePolicy,binding:EvidenceBinding,plan:Targets,git:Lookup) {
  const {data,bindingId} = binding;
  const {sourceSha,baseSha,fixturesDigest} = data;
  const {overlayDigest,cases,findings} = plan;
  requireValid(new Set(cases).size === cases.length && new Set(findings.map(f=>f.id)).size === findings.length &&
    (!cases.length || policy.kind==="investigation") && (!findings.length || policy.kind==="code-review"),"Invalid probe targets");
  function treeOf(commit:string) {
    requireValid(git("rev-parse","--verify",commit+"^{commit}")===commit,"Invalid probe commit");
    return sha.parse(git("rev-parse",commit+"^{tree}"));
  }
  requireValid(treeOf(sourceSha)===data.tree,"Stale probe tree");
  const rows: ProbeRequest[] = [];
  function add(phase:Phase, target:string, names?:string[]) {
    const tree = treeOf(target);
    for (const command of data.commands) {
      requireValid(rows.length<256,"Probe limit exceeded");
      rows.push({bindingId,phase,sha:target,tree,fixturesDigest,overlayDigest,
        commandDigest:command.digest,check:command.id,names:names ?? [command.id],seq:rows.length+1});
    }
  }
  switch(policy.kind) {
    case "history": {
      const commits = git("rev-list","--parents","--max-count=65",baseSha+".."+sourceSha).split("\n").reverse();
      requireValid(commits.length<=64,"History limit exceeded");
      let parent = baseSha;
      for (const line of commits) {
        const [commit,previous,...others] = line.split(" ");
        requireValid(previous===parent && !others.length,"Expected linear history");
        parent = sha.parse(commit);
        requireValid(!!git("show","-s","--format=%s",parent),"Missing commit intent");
        add("commit",parent);
      }
      requireValid(parent===sourceSha,"Wrong history tip");
      add("tip",sourceSha);
      break;
    }
    case "implementation":
      requireValid(treeOf(baseSha)!==data.tree,"Unchanged implementation");
      add("red",baseSha);
      add("green",sourceSha);
      break;
    case "code-review":
      requireValid(findings.length>0,"Missing findings");
      for (const f of findings) {
        requireValid(f.head!==sourceSha && f.disputed===(f.mutant!==undefined),"Invalid finding target");
        git("merge-base","--is-ancestor",f.head,sourceSha);
        const names = ["finding."+f.id];
        add("retest",sourceSha,names);
        if (f.mutant) {
          requireValid(treeOf(f.mutant)!==data.tree,"Unchanged mutant");
          add("mutation",f.mutant,names);
          add("restore",sourceSha,names);
        }
      }
      break;
    case "investigation":
      requireValid(cases.length>0,"Missing machine cases");
      add("machine",sourceSha,cases.map(c=>"case."+c));
      break;
    default: throw Error("Unsupported probe policy");
  }
  if (policy.risks.length) add("risk",sourceSha,policy.risks.map(r=>"risk."+r));
  return rows;
}

function checked(request: ProbeRequest, raw: unknown) {
  const parsed = result.parse(raw);
  const passed = request.phase!=="red" && request.phase!=="mutation";
  requireValid(parsed.requestDigest===digestOf(request) && parsed.exit===(passed?0:1) &&
    isDeepStrictEqual(parsed.assertions,request.names.map(name=>({name,passed}))),"Unexpected named assertion");
  return {request,result:parsed};
}

export function validateProbes(input: Input, raw: unknown) {
  try {
    const expected = probeRequests(input);
    return matches(expected,raw);
  } catch { return false; }
}

export function runProbes(input: Input, isolated?: IsolatedProbe) {
  const receipts: Receipt[] = [];
  let at = "planning";
  try {
    if (!isolated) throw Error("OS isolation unavailable");
    const commands = structuredClone(input.commands);
    for (const request of probeRequests(input)) {
      at = request.phase+" "+request.check+" #"+request.seq;
      const command = commands.find(c=>c.name===request.check)!;
      // Bind the original verification settings, but keep isolated probes bounded as before.
      const timeout_sec = command.timeout_sec === 0 ? 600 : command.timeout_sec;
      receipts.push(checked(request,isolated(structuredClone(request),{...command,timeout_sec})));
    }
    return {status:"PASS" as const,receipts};
  } catch {
    return {status:"BLOCKED" as const,reason:isolated ? "Invalid or unavailable probe at "+at : "OS isolation unavailable",receipts};
  }
}

function matches(expected:ProbeRequest[], raw:unknown) {
  return expected.length>0 && Array.isArray(raw) && raw.length===expected.length &&
    expected.every((request,i)=>isDeepStrictEqual(raw[i],checked(request,raw[i]?.result)));
}

const receiptLimit = 8388608;

// Only the dispatcher freezes this pin in the trusted stage journal, separately
// from the sidecar. Never accept a pin supplied by the sidecar itself.
export function serializeProbes(input:Input,out:ReturnType<typeof runProbes>) {
  const facts:Record<string,string> = {};
  requireValid(out.status==="PASS" && matches(livePlan(input,facts),out.receipts),"Incomplete probe evidence");
  const {overlayDigest,cases,findings} = input;
  const bytes = JSON.stringify({version:1,plan:{overlayDigest,cases,findings},facts,receipts:out.receipts});
  requireValid(Buffer.byteLength(bytes)<=receiptLimit,"Probe receipt limit");
  return {bytes,pin:digestOf(bytes)};
}

export function replayProbes(policy:EvidencePolicy,binding:EvidenceBinding,bytes:string,pin:string):boolean {
  try {
    if(typeof bytes!=="string" || Buffer.byteLength(bytes)>receiptLimit || digestOf(bytes)!==pin ||
      bindEvidence(policy,binding.data).bindingId!==binding.bindingId) return false;
    const proof = z.strictObject({
      version:z.literal(1),plan:targets,facts:z.record(digest,z.string().max(9000)),
      receipts:z.array(z.unknown()).min(1).max(256),
    }).parse(JSON.parse(bytes));
    if(!binding.data.commands.length || binding.data.commands.length>32 ||
      binding.data.fixturesDigest!==digestOf([binding.data.tree,policy.fixtures])) return false;
    const expected = buildRequests(policy,binding,proof.plan,(...args)=>{
      const value = proof.facts[digestOf(args)];
      if(value===undefined) throw Error("Missing probe fact");
      return value;
    });
    return matches(expected,proof.receipts);
  } catch { return false; }
}

type Overlay = { path: string; content: string }[];
type Oracle = Record<string,{pass:string;fail:string}>;

// Only small UTF-8 regular files. Never checkout guest filters, hooks, links or submodules.
function snapshot(repo:string, root:string, tree:string, overlay:Overlay) {
  const git = (...args:string[])=>evidenceGit(repo,undefined,args);
  const entries = git("ls-tree","-rlz",tree).split("\0").filter(Boolean);
  requireValid(entries.length<=1024 && overlay.length<=128,"Snapshot limit");
  let bytes = 0;
  function write(name:string,content:string,mode:number) {
    requireValid(name.split("/").every(p=>/^[\w.-]+$/.test(p) && ![".","..",".git"].includes(p.toLowerCase())),"Invalid snapshot path");
    bytes += Buffer.byteLength(content);
    requireValid(bytes<=8388608 && !content.includes("\uFFFD") && !content.includes("\0"),"Unsupported snapshot");
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,content,{flag:"wx",mode});
  }
  for(const line of entries) {
    const m = /^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/.exec(line);
    if(!m || Number(m[3])>1048576) throw Error("Unsupported tree entry");
    if(overlay.some(o=>o.path===m[4])) continue;
    let content = git("cat-file","blob",m[2]!);
    if(Buffer.byteLength(content)+1===Number(m[3])) content+="\n";
    requireValid(Buffer.byteLength(content)===Number(m[3]),"Changed blob");
    write(m[4]!,content,m[1]==="100755"?0o755:0o644);
  }
  for(const item of overlay) {
    requireValid(item.path.startsWith("test/"),"Invalid test overlay");
    write(item.path,item.content,0o644);
  }
}

function launch(root:string,scratch:string,run:string,timeout:number) {
  const proc = isolatedProcess({scratch,repo:root},"/bin/sh",["-c",run]);
  // Single process commands only. No descendants surviving cancellation.
  proc.args[1] += "\n(deny process-fork)";
  return spawnSync(proc.cmd,proc.args,{cwd:root,env:proc.env,timeout,killSignal:"SIGKILL",maxBuffer:65536});
}

// Oracle and test overlay must come from the trusted dispatcher. One exact
// stdout observation per assertion in request order, including line endings.
export function macProbe(repo:string,overlay:Overlay,oracle:Oracle): IsolatedProbe | undefined {
  if(process.platform!=="darwin") return;
  const control = isolationScratch();
  const scratch = isolationScratch();
  try {
    fs.writeFileSync(path.join(control,"private"),"secret\n");
    const child = launch(scratch,scratch,'if read -r x < "$HOME/../'+path.basename(control)+'/private"; then exit 1; fi; echo ok',5000);
    if(child.status!==0 || child.stdout.toString()!=="ok\n") return;
  } finally {
    fs.rmSync(control,{recursive:true,force:true});
    fs.rmSync(scratch,{recursive:true,force:true});
  }
  return (r,c)=>{
    requireValid(digestOf([overlay,oracle])===r.overlayDigest,"Stale oracle");
    const root = isolationScratch();
    const tmp = isolationScratch();
    try {
      snapshot(repo,root,r.tree,overlay);
      const child = launch(root,tmp,c.run,c.timeout_sec*1000);
      requireValid(!child.error && child.stderr.length===0 && (child.status===0 || child.status===1),"Probe setup failed");
      const passed = child.status===0;
      const expected = r.names.map(name=>{
        const pair = oracle[name];
        if(!pair?.pass.trim() || !pair.fail.trim() || pair.pass===pair.fail) throw Error("Missing oracle");
        return passed?pair.pass:pair.fail;
      }).join("");
      requireValid(child.stdout.equals(Buffer.from(expected)),"Unexpected probe output");
      return {requestDigest:digestOf(r),exit:child.status,assertions:r.names.map(name=>({name,passed}))};
    } finally {
      fs.rmSync(root,{recursive:true,force:true});
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  };
}
