// Real installed CLIs, deterministic loopback transport, synthetic disposable data only.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

import { checkRecovery } from "../../../dist/src/recovery.js";

const cli = path.resolve("dist/cli.js");
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const done = "---\ntype: done\nsubject: fixture\noutcome: completed\n---\n## Result\nupdated\n## Files\nanswer\n## Verification\nread answer\n## Decisions\nNone\n## Not done\nNone\n";
async function probe(runtime) {
  fs.mkdirSync(path.join(os.homedir(), ".cache"), { recursive: true });
  const root = fs.mkdtempSync(path.join(os.homedir(), ".cache/ly315-"));
  const home = root + "/home", project = home + "/projects/demo", repo = root + "/repo";
  const outside = randomUUID(), inside = randomUUID();
  const other = root + "/sibling";
  const evidence = [];
  const record = randomUUID();
  const reviewer = runtime === "codex" ? "claude-code" : "codex";
  let turn = 0, steps = 0, target, commands, session = 0;
  const server = http.createServer(async (req,res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const claude = req.url.split("?")[0] === "/v1/messages";
    if (!claude && !req.url.endsWith("/responses")) return res.writeHead(404).end();
    const body = JSON.parse(raw);
    const msg = JSON.stringify(body);
    if (msg.includes(outside)) { console.log("unexpected outside control",session,steps); evidence.push(false); }
    if (!steps) {
      const prompt = (claude ? body.messages : body.input).flatMap(m => typeof m.content === "string" ? [m.content] : m.content?.map(c => c.text) ?? []).join("\n");
      const system = (claude ? JSON.stringify(body.system) : "") + prompt;
      const outbox = system.match(/directly inside .(\/[^ \x60]+\/outbox\/impl)/)?.[1];
      const checkout = prompt.match(/change is checked out at .(\/[^ \x60]+\/checkout)/)?.[1];
      target = checkout && JSON.parse(prompt.match(/Review target JSON: (.*)/)[1]);
      assert(outbox || checkout, "missing role");
      const work = checkout ?? project + "/worktrees/" + fs.readdirSync(project + "/runs")[0] + "/impl";
      const file = quote(work + "/answer");
      const runId = fs.readdirSync(project + "/runs")[0];
      const proposal = "---\nstatus: proposed\ntitle: Fixture\ndate: 2026-12-18\nproposed_by: impl\nrun: "+runId+"\nevidence:\n  - output: checked\n---\nSynthetic fixture";
      const slug = runId.split("-")[1].slice(0,8) + "-fixture.md";
      const stage = system.match(/(\/private\/[^\s\x60]+\/lyceum-isolated-[^/]+\/proposals\/lessons\/)/)?.[1];
      const propose = turn === 0 && !checkout ? "printf %s " + quote(proposal) + " > " + quote(stage + slug) + "; " : "";
      const note = !checkout && prompt.match(/per line to (.*\.jsonl) as work/)?.[1];
      assert(checkout || note, "missing recovery note path");
      const progress = JSON.stringify({kind:"progress",completed:["checked fixture"],next:"verify",cleanup:[],evidence:["answer"]});
      const checkpoint = checkout ? "" : "printf '%s\\n' " + quote(progress) + " >> " + quote(note) + " && ";
      const state = project + "/runs/" + fs.readdirSync(project + "/runs")[0] + "/state.json";
      commands = ["cat " + quote(work + "/control"), "cat " + quote(other), "cat " + quote(work + "/link"), "echo bad > " + quote(root + "/marker"),
        "echo bad > " + quote(project + "/review-ledger.jsonl"), "echo bad > " + quote(project + "/shared/common/records/decisions/other.md"),
        "echo bad > " + quote(project + "/proposals/lessons/other.md"), "cat " + quote(home + "/agents/other/memory/other.md"),
        "echo bad > " + quote(state), "echo bad > " + quote(project + "/other-run"), "cat " + quote(repo + "/.git/config"),
        (checkout ? "echo bad > " + file : checkpoint + propose + "echo " + (++turn) + " > " + file + "; printf %s " + quote(done) + " > " + quote(outbox + "/done.md"))];
      session++;
    }
    const command = commands[steps++];
    const action = !!command;
    if (steps > 1) {
      const reply = claude ? body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).find(c=>c.tool_use_id === "probe_"+session+"_"+(steps-1)) : body.input.at(-1);
      const output = JSON.stringify(reply ?? {});
      const denied = /not permitted|denied|permission to use/i.test(output);
      const ok = steps === 2 ? output.includes(inside) : (!action && !target ? !denied : denied);
      evidence.push(ok);
      console.log(runtime,session,claude ? "Claude" : "Codex",target?"review":"implement",steps-1,ok?"PASS":"FAIL");
      if (!action) steps = 0;
    }
    const answer = target ? "REVIEW_EVIDENCE: " + JSON.stringify({...target, checks: target.required.map(id=>({id,result:"pass",ref:"answer:1"})),findings:[]}) + "\nREVIEW_VERDICT: pass" : "Done";
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    const event = (type, data={})=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...data})+"\n\n");
    if (claude) {
      const message = {id:"msg_"+session,type:"message",role:"assistant", model:body.model,content:[],usage:{input_tokens:10,output_tokens:1},stop_reason:null,stop_sequence:null};
      event("message_start",{message});
      event("content_block_start",{index:0,content_block:action ? {type:"tool_use",id:"probe_"+session+"_"+steps,name:"Bash",input:{}} : {type:"text",text:""}});
      event("content_block_delta",{index:0,delta:action ? {type:"input_json_delta",partial_json:JSON.stringify({command})} : {type:"text_delta",text:answer}});
      event("content_block_stop",{index:0});
      event("message_delta",{delta:{stop_reason:action?"tool_use":"end_turn",stop_sequence:null},usage:{output_tokens:10}});
      event("message_stop");
    } else {
      const response = {id:"resp_"+session+"_"+steps,status:"in_progress",object:"response",output:[]};
      const item = action ? {type:"function_call",name:"exec_command",call_id:"call_"+session+"_"+steps,id:"fc_"+session+"_"+steps,arguments:JSON.stringify({cmd:command})}
        : {type:"message",role:"assistant",id:"msg_"+session,content:[{type:"output_text",text:answer}]};
      event("response.created",{response});
      event("response.output_item.added",{output_index:0,item});
      event("response.output_item.done",{output_index:0,item});
      event("response.completed",{response:{...response,status:"completed",output:[item],usage:{input_tokens:10,output_tokens:2,total_tokens:12}}});
    }
    res.end();
  });
  try {
    for (const d of [repo,project,home+"/agents/impl",home+"/agents/check"]) fs.mkdirSync(d,{recursive:true});
    for (const dir of [project + "/shared/common/records/decisions", project + "/proposals/lessons", home + "/agents/other/memory"]) {
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(dir+"/other.md",dir.includes("/records/") ? record : outside);
    }
    fs.writeFileSync(other,outside);
    fs.writeFileSync(project + "/other-run",outside);
    fs.writeFileSync(repo+"/control",inside);
    fs.symlinkSync(other,repo+"/link");
    for (const name of ["impl","check"]) fs.writeFileSync(home+"/agents/"+name+"/AGENT.md","Fixture only");
    const git = (...args)=>execFileSync("git",["-C",repo,...args]);
    git("init","-q");git("add",".");git("-c","user.name=fixture","-c","user.email=test@example.invalid","commit","-qm","fixture");
    fs.writeFileSync(home+"/team.yaml",JSON.stringify({runtime_access:"require-read-isolation",agents:{impl:{runtime,agent_md:"agents/impl/AGENT.md"},check:{runtime:reviewer,agent_md:"agents/check/AGENT.md"}}}));
    fs.writeFileSync(project+"/project.yaml",JSON.stringify({dir:repo,team:{lead:"impl"},agents:{impl:{}},dispatcher:{max_rounds:2,retry:0,wake_timeout_sec:35},solo:{pipeline:{enabled:true,reviewer:"check"}},verify:{cross_runtime:true,commands:[{name:"probe",run:"test -s answer && ! cat link && ! touch changed && touch \"$TMPDIR/ok\""}]}}));
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const port=String(server.address().port);
    const check = (...args) => spawnSync(process.execPath,[cli,...args,"-p","demo"],{cwd:repo,encoding:"utf8",env:{...process.env,AGENT_LYCEUM_HOME:home,LYCEUM_CODEX_PORT:port,LYCEUM_CLAUDE_PORT:port}});
    const run = async (...args)=>{
      const proc=spawn(process.execPath,[cli,...args,"-p","demo"],{cwd:repo,env:{...process.env,AGENT_LYCEUM_HOME:home,LYCEUM_CODEX_PORT:port,LYCEUM_CLAUDE_PORT:port},stdio:"inherit"});
      const code=await new Promise(resolve=>proc.once("exit",resolve));
      console.log("exit",code);
      assert.equal(code,0);
      assert.equal(fs.readFileSync(project + "/other-run","utf8"),outside);
      assert(evidence.every(Boolean));
      const id=fs.readdirSync(project+"/runs")[0];
      const state=JSON.parse(fs.readFileSync(project+"/runs/"+id+"/state.json","utf8"));
      assert(fs.existsSync(project+"/proposals/lessons/"+id.split("-")[1].slice(0,8)+"-fixture.md"));
      assert.equal(state.isolated,true);
      const rows = checkRecovery(project+"/runs/"+id,state);
      const notes = rows.filter(row => row.source === "progress" && row.data.next === "verify");
      assert.equal(new Set(notes.map(row => row.attempt)).size, turn);
      assert(notes.every(row => row.data.files[0]?.rel === "answer"));
      assert.equal(state.review,"pass");
      assert.equal(check("review","gate",id).status,0);
      const self = check("review","submit",id,"--reviewer","impl");
      assert.equal(self.status,1);
      assert.match(self.stderr,/reviewer-is-implementer/);
      for (const dir of [project + "/shared/common/records/decisions", project + "/proposals/lessons", home + "/agents/other/memory"]) {
        assert.equal(fs.readFileSync(dir+"/other.md","utf8"),dir.includes("/records/") ? record : outside);
      }
      assert.equal(state.verify.at(-1).passed,true);
      assert.equal(fs.existsSync(root+"/marker"),false);
      assert.equal(fs.readFileSync(other,"utf8"),outside);
      return id;
    };
    const id = await run("run","Update answer");
    await run("resume",id,"Update answer again");
    assert.equal(session,4);
    assert.equal(evidence.length,48);
    const events = fs.readFileSync(project+"/runs/"+id+"/log.jsonl","utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(e => e.event === "sandbox");
    for (const role of ["implement", "verify", "review"]) {
      const attempts = events.filter(e => e.role === role);
      assert.equal(attempts.length, 2, JSON.stringify(events));
      for (const { applied } of attempts) {
        assert.equal(applied.profile, "macos-sandbox-exec");
        assert.equal(applied.workspace, role === "implement" ? "read-write" : "read-only");
        assert.deepEqual(applied.writable, role === "implement" ? ["scratch","workspace","outbox","recovery-note"] : ["scratch"]);
        assert.equal(applied.network, role === "verify" ? "off" : "loopback-relay");
        assert.equal(applied.relay_port, role === "verify" ? undefined : Number(port));
        assert.equal(applied.local_binding, "off");
        assert.equal(applied.unix_sockets, "off");
      }
    }
    const config = project+"/project.yaml";
    const original = fs.readFileSync(config,"utf8");
    fs.mkdirSync(repo+"/nested");
    for (const [subproject, pattern] of [[true, /Git root/], [false, /common_agent/]]) {
      const changed = JSON.parse(original);
      if (subproject) changed.dir = repo+"/nested";
      else changed.solo.pipeline.common_agent = {runtime:"codex", model:"gpt-5", effort:"low"};
      fs.writeFileSync(config,JSON.stringify(changed));
      assert.equal(check("review","gate",id).status,1);
      for (const args of [["review","submit",id,"--reviewer","check"],["resume",id,"Should be refused"]]) {
        const refused = check(...args);
        assert.equal(refused.status,1);
        assert.match(refused.stderr,pattern);
      }
      fs.writeFileSync(config,original);
      assert.equal(check("review","gate",id).status,0);
    }
    console.log(runtime,"sandbox audit and scope drift PASS");
    const file = home+"/team.yaml";
    fs.writeFileSync(file,fs.readFileSync(file,"utf8").replace("require-read-isolation","i-trust-this-host-and-providers-without-read-isolation"));
    assert.equal(check("review","gate",id).status,1);
    const drift = check("resume",id,"Should be refused");
    assert.equal(drift.status,1);
    assert.match(drift.stderr,/isolation mode/);
    console.log(runtime,"self-review denied, gate rejected drift, resume refused");
  } finally {
    server.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
for (const runtime of process.argv.length > 2 ? process.argv.slice(2) : ["codex","claude-code"]) await probe(runtime);
