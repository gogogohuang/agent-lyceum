import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Invoker } from "../src/adapters/index.js";
import { setFaultHook } from "../src/message-store.js";
import { submitReview } from "../src/review-submit.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { digestOf } from "../src/review-evidence.js";
import { loadRunState } from "../src/run-store.js";
import { replay } from "../src/solo-evidence-replay.js";
import { readSnapshot } from "../src/solo-evidence-finalize.js";
import * as probes from "../src/solo-evidence-probes.js";
import { workflowStage } from "../src/solo-workflow.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, write } from "./helpers.js";

it("reviews, fixes and resumes disputed findings", { timeout: 60000 }, async ({ onTestFinished }) => {
  const env = makeEnv();
  onTestFinished(env.cleanup);
  const fixture = JSON.stringify({ version: 1, overlay: [{path:"test/check",content:"abc"}], oracle: { "finding.a": { pass:"ok",fail:"bad" }, unit: { pass: "ok!", fail: "bad" }, "risk.api": {pass:"o",fail:"bad"}, "risk.race": {pass:"k",fail:"bad"}, "risk.ui": {pass:"!",fail:"bad"} }, cases: [], findings: [] });
  initGitRepo(env.repo, { "src/a": "abc\n", "solo-probes.json": fixture });
  registerReviewer(env, "other-reviewer");
  env.editProjectYaml(s => s.replace("  lead:\n", "  lead:\n    runtime: codex\n") + "\nsolo: {pipeline: {enabled: true, reviewer: other-reviewer}}\nverify:\n  commands: [{name: unit, run: 'read x < src/a && [ \"$x\" = fixed ] && printf ok! || { printf bad; exit 1; }', timeout_sec: 5}]\n");
  const project = env.project();
  const runDir = join(project.paths.runs, "implementation");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const base = git(env.repo, "rev-parse", "HEAD");
  const pin = createHash("sha256").update(fixture).digest("hex");
  const text = `---
workflow: fix
verify_done: {version: 1, kind: code-review, scope: [src], checks: [unit], fixtures: [probes:${pin}], risks: [api,race,ui]}
---
## Review policy
cross_runtime: inherit
source: task
## Acceptance criteria
- AC-01 Read | {"path":"src/a","start":1,"end":1,"expected":"fixed"}`;
  const task = prepareTask({ text, cwd: env.repo, runDir, evidenceChecks: ["unit"] });
  const evidenceLease = acquireProjectLock(project.paths.root, "implementation");
  onTestFinished(() => evidenceLease.release());
  onTestFinished(() => { vi.restoreAllMocks(); });
  const phases: string[] = [];
  let tip = "";
  vi.spyOn(probes, "macProbe").mockReturnValue(request => {
    phases.push(request.phase + "@" + request.sha + ":" + request.names.join(","));
    const passed = git(env.repo, "show", request.sha + ":src/b") === "correct";
    return { requestDigest: digestOf(request), exit: passed ? 0 : 1, assertions: request.names.map(name => ({name,passed})) };
  });
  expect(() => prepareTask({ text: text.replace("[api,race,ui]", "[]"), cwd: env.repo, runDir, evidenceChecks: ["unit"] })).toThrow();
  const author: Invoker = async input => {
    const state = loadRunState(runDir);
    const stage = workflowStage(state.workflow!);
    if (stage === "repair") {
      const cwd = input.workspace?.dir ?? env.repo;
      write(join(cwd,"src/a"),"fixed\n");
      write(join(cwd,"src/b"),tip ? "correct" : "wrong");
      git(cwd,"add","src/b");
      git(cwd,"commit","-am","fix");
      tip = git(cwd,"rev-parse","HEAD");
    }
    const nonce = state.verify_done!.nonce;
    const rows = [{ nonce, id: "AC-01", method: "observation", expected: "fixed", actual: "fixed", ref: "obs.AC-01", status: "PASS" },
      { nonce, id: "unit", method: "command", checkId: "unit", expected: "exit 0", actual: "exit 0", status: "PASS", ref: "check.1" }];
    if (state.verify_done!.epoch > 1) rows.splice(1,0,{...rows[1]!,id:"AC-2"});
    write(join(outboxDir(input.project, input.agent.name), stage + ".md"),
      "---\ntype: done\nsubject: Stage\noutcome: completed\n---\n" + FULL_DONE +
      "\n## Workflow evidence\nStage: " + stage + "\nStatus: pass\nPreserve behavior\n## Verify done\n" + JSON.stringify(rows) + "\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const running = runTeam({ project, runDir, task, evidenceLease, soloAgent: "lead", invoker: author });
  expect((await running).outcome).toBe("completed");
  const marker = loadRunState(runDir).verify_done!;
  const snapshot = () => readSnapshot(fs.realpathSync(runDir), marker);
  expect(snapshot().binding.data.sourceSha).toBe(tip);
  expect(git(env.repo,"rev-parse","refs/heads/agent-lyceum/implementation/lead")).toBe(tip);
  expect(phases).toEqual([]);
  const saved = loadRunState(runDir);
  expect(saved.result_branch).toMatchObject({ branch: "agent-lyceum/implementation/lead", base, head: tip });
  expect(saved.verify?.at(-1)?.head).toBe(tip);

  const submit = (reject: boolean) => submitReview({ home: env.home, project: "demo", implRunId: "implementation",
    reviewer: "other-reviewer", structured: true, invoker: async ({userPrompt, observePrompt}) => {
      observePrompt?.("",userPrompt);
      const target = JSON.parse(/^Review target JSON: (.+)$/m.exec(userPrompt)![1]!);
      const checks = target.required.map((id:string)=>({id,result:reject?"fail":"pass",ref:"verify:1"}));
      const detail = {id:"a",location:"src/b:1",trigger:"read ## Acceptance criteria",expected:"correct",actual:"wrong",method:"cat",disputed:true};
      const text = (reject ? "FINDING: blocking in-scope | "+JSON.stringify(detail) : /^RETESTS: .+$/m.exec(userPrompt)?.[0])+
        "\nREVIEW_EVIDENCE: "+JSON.stringify({...target,checks,findings:reject?[detail.location]:[]})+
        "\nREVIEW_VERDICT: "+(reject?"changes_requested":"pass");
      return {ok:true,text,exitCode:0,timedOut:false};
    } });
  const archive = fs.realpathSync(runDir);
  const ledger = () => fs.readFileSync(join(archive, "review-ledger.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  const fixes: string[] = [];
  const pipeline = () => runPipelineReview({
    home: env.home, project: "demo", implRunId: "implementation", runDir, maxRounds: 2,
    reviewer: "other-reviewer", record() {}, submit: () => submit(tip === old),
    followup: async text => {
      expect(ledger()).toMatchObject([{ head: old, verdict: "changes_requested" }]);
      expect(replay(archive)).toMatchObject({ status: "FAIL", sourceSha: old, blockers: [] });
      fixes.push(text);
      const result = await runTeam({project,runDir,evidenceLease,soloAgent:"lead",resume:loadRunState(runDir),
        followup:{text},reviewFix:true,invoker:author});
      return result.outcome === "completed" ? {ok:true} : {ok:false,detail:String(result.outcome)};
    },
  });
  const old = tip;
  onTestFinished(()=>setFaultHook(undefined));
  setFaultHook(step=>{if(step==="evidence:intent") throw Error("interrupted");});
  await expect(pipeline()).rejects.toThrow("interrupted");
  setFaultHook(undefined);
  expect((await runTeam({project,runDir,evidenceLease,resume:loadRunState(runDir),
    invoker:async()=>{throw Error("Unexpected wake");}})).outcome).toBe("completed");
  expect(tip).not.toBe(old);
  expect(phases).toEqual(["retest@"+tip+":finding.a","mutation@"+old+":finding.a","restore@"+tip+":finding.a","risk@"+tip+":risk.api,risk.race,risk.ui"]);
  const file = join(runDir,"evidence-probes-2.json");
  const bytes = fs.readFileSync(file);
  fs.unlinkSync(file);
  expect(await submit(false)).toMatchObject({ok:false});
  fs.writeFileSync(file,Buffer.concat([bytes,Buffer.from(" ")]));
  expect(await submit(false)).toMatchObject({ok:false});
  fs.writeFileSync(file,bytes);
  expect(await pipeline()).toMatchObject({review:"pass",rounds:2});
  expect(fixes).toHaveLength(1);
  expect(fixes[0]?.split(/^## Acceptance criteria$/m)).toHaveLength(2);
  expect(fixes[0]).toMatch(/- AC-2 .* \| {"check":"unit"}$/);

  const entries = ledger();
  expect(entries).toMatchObject([{ head: old, verdict: "changes_requested" }, { head: tip, verdict: "pass" }]);
  const prior = join(archive, "reviews", entries[0].review_id + ".md");
  const final = join(archive, "reviews", entries[1].review_id + ".md");
  const intact = () => expect(replay(archive)).toMatchObject({
    status: "PASS", sourceSha: tip, blockers: [], matrix: { review: { completed: true, approved: true } },
  });
  const state = loadRunState(runDir);
  expect(state.verify_done?.initial).toBe(old);
  expect(state.result_branch).toMatchObject({ base, head: tip });
  expect(readSnapshot(archive, state.verify_done!).binding.data.baseSha).toBe(base);
  intact();

  function blocked(path: string, label: string, edit?: (original: string) => string) {
    const original = fs.readFileSync(path, "utf8");
    try {
      if (edit) {
        const changed = edit(original);
        expect(changed, label).not.toBe(original);
        fs.writeFileSync(path, changed);
      } else fs.unlinkSync(path);
      expect(replay(archive).status, label).toBe("BLOCKED");
    } finally {
      fs.writeFileSync(path, original);
    }
    intact();
  }
  for (const field of ["base", "head"] as const) {
    blocked(join(archive, "state.json"), "wrong branch " + field, text => {
      const saved = JSON.parse(text);
      saved.result_branch[field] = old;
      return JSON.stringify(saved);
    });
    blocked(join(archive, "review-ledger.jsonl"), "wrong predecessor " + field, text => {
      const rows = text.trimEnd().split("\n");
      const first = JSON.parse(rows[0]!);
      if (field === "base") first.base = old;
      else Object.assign(first, { head: base, verify_head: base });
      rows[0] = JSON.stringify(first);
      return rows.join("\n") + "\n";
    });
  }
  blocked(prior, "missing rejected review");
  blocked(prior, "altered finding", text => text.replace('"actual":"wrong"', '"actual":"right"'));
  blocked(final, "missing retest statement", text => text.replace(/^RETESTS: .+$/m, ""));
  blocked(file, "missing probe archive");
  for (const phase of ["mutation", "retest"]) {
    for (const action of ["missing", "wrong head"]) {
      blocked(file, action + " " + phase, text => {
        const proof: { receipts: { request: probes.ProbeRequest }[] } = JSON.parse(text);
        const matches = proof.receipts.filter(r => r.request.phase === phase);
        expect(matches).toHaveLength(1);
        expect(matches[0]!.request.sha).toBe(phase === "mutation" ? old : tip);
        if (action === "missing") proof.receipts = proof.receipts.filter(r => r.request.phase !== phase);
        else matches[0]!.request.sha = base;
        return JSON.stringify(proof);
      });
    }
  }
});
