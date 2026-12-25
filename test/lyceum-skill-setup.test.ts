import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect } from "vitest";

it("uses one envelope, checks CLI help and consent before writing and never launches",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"setup-"));
  try {
    const fake=path.join(dir,"fake.mjs");
    const log=path.join(dir,"calls");
    fs.writeFileSync(fake,`import fs from 'node:fs';
const args=process.argv.slice(2);
fs.appendFileSync(process.env.LOG,JSON.stringify(args)+'\\n');
if(args.includes('--version'))console.log('0.84.0');
else if(args.includes('--help'))console.log(process.env.OLD?'Options:':'Options:\\n  --preset\\n  --dir\\n  --name\\n  --developer\\n  --reviewer\\n  --accept-runtime-access\\n  --dry-run\\n  --json');
else console.log(JSON.stringify({name:'demo',developer:'codex',reviewer:null,preview:args.includes('--dry-run')}));`);
    const call=(op:string,args:string[]=[], OLD="")=>{
      const r=spawnSync(process.execPath,[path.resolve("skills/lyceum/scripts/setup.mjs"),op,"--dir",dir,"--name","demo",...args],{cwd:dir,encoding:"utf8",env:{HOME:dir,LOG:log,OLD,AGENT_LYCEUM_HOME:dir,LYCEUM_CLI_JSON:JSON.stringify([process.execPath,fake])}});
      return JSON.parse(r.stdout);
    };
    expect(call("detect",[],"1").error.code).toBe("unsupported_cli");
    expect(call("detect")).toMatchObject({schema:"lyceum-skill/1",ok:true,home:dir,project:"demo",data:{preview:true}});
    expect(call("apply").error.code).toBe("consent_required");
    expect(call("apply",["--accept-runtime-access","--developer","codex","--reviewer","none"]).data.preview).toBe(false);
    const calls=fs.readFileSync(log,"utf8").trim().split("\n").map(l=>JSON.parse(l) as string[]);
    for(const c of calls)expect(c.slice(0,2)).toEqual(["--home",dir]);
    expect(calls.filter(c=>!c.includes("--help")&&!c.includes("--version")&&!c.includes("--dry-run"))).toEqual([expect.arrayContaining(["init","--preset","simple","--accept-runtime-access","--json","--reviewer","none"])]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
