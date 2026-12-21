import { createHash } from "node:crypto";
import { z } from "zod";
import { digestOf } from "./review-evidence.js";
import { bindEvidence, type EvidenceBinding, type EvidencePolicy } from "./solo-evidence.js";
import { probePlan, probeRequests } from "./solo-evidence-probes.js";
import { evidenceGit } from "./worktree.js";

const observation = z.string().max(8192).refine(s=>!!s.trim());
const fixture = probePlan.pick({cases:true,findings:true}).extend({
  version:z.literal(1),
  overlay:z.array(z.strictObject({
    path:z.string().max(240).regex(/^test\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/),
    content:z.string().min(1).refine(s=>!/[\0\uFFFD]/.test(s)),
  })).max(128),
  oracle:z.record(z.string().regex(/^[\w.:-]{1,128}$/).refine(k=>!Object.hasOwn(Object.prototype,k)),
    z.strictObject({pass:observation,fail:observation}).refine(o=>o.pass!==o.fail)),
});

// evidenceGit strips a single trailing LF. Recover it only against the Git size.
function readFixture(repo:string,base:string,pin:string) {
  const git = (...args:string[])=>evidenceGit(repo,undefined,args);
  const entry = git("ls-tree","-l",base,"--","solo-probes.json");
  const match = /^100644 blob ([a-f0-9]+) +(\d+)\tsolo-probes\.json$/.exec(entry);
  if(!match || Number(match[2])>262144) throw Error("Invalid base solo-probes.json entry");
  let bytes = git("cat-file","blob",match[1]!);
  if(Buffer.byteLength(bytes)+1===Number(match[2])) bytes+="\n";
  if(bytes.includes("\uFFFD") || Buffer.byteLength(bytes)!==Number(match[2]) ||
    "probes:"+createHash("sha256").update(bytes).digest("hex")!==pin)
    throw Error("Invalid solo-probes.json digest");
  return fixture.parse(JSON.parse(bytes));
}

export function probeInput(policy:EvidencePolicy,binding:EvidenceBinding,commands:z.infer<typeof probePlan>["commands"], targets?: z.infer<typeof probePlan>["findings"]) {
  const pins = policy.fixtures.filter(f=>f.startsWith("probes:"));
  if(pins.length!==1 || bindEvidence(policy,binding.data).bindingId!==binding.bindingId)
    throw Error("Missing or stale probe binding");
  const {overlay,oracle,cases,findings} = readFixture(binding.data.repo,binding.data.baseSha,pins[0]!);
  if(policy.kind==="investigation" && Object.keys(oracle).some(key=>key.startsWith("case.") && !cases.includes(key.slice(5))))
    throw Error("Unexpected machine oracle");
  if(policy.kind==="implementation" && !overlay.length) throw Error("Missing implementation overlay");
  if(new Set(overlay.map(o=>o.path.toLowerCase())).size!==overlay.length)
    throw Error("Duplicate overlay path");
  const input = {policy,binding,commands,overlayDigest:digestOf([overlay,oracle]),cases,findings:targets ?? findings};
  for(const r of probeRequests(input)) {
    if(r.names.some(name=>!Object.hasOwn(oracle,name))) throw Error("Missing probe oracle");
  }
  return {input,overlay,oracle};
}
