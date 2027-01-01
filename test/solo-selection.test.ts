import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { recoverySource, rejectionKey, selectionTrace, verificationSource } from "../src/solo-selection.js";
import type { RunState, VerifyRecord } from "../src/run-store.js";

it("#575 keeps only the latest matching Solo failure without raw errors", () => {
  const failed: VerifyRecord = {
    at: new Date(10).toISOString(), passed: false, source: "done",
    diff_hash: "tree", input_digest: "requirements", commands_digest: "checks",
    commands: [{name: "unit", exit: null, timed_out: true, error: "PRIVATE", ms: 50, log: "PRIVATE"}],
  };
  failed.selection_key = rejectionKey("one", failed);
  const state = {run_id:"one", verify:[failed], verify_rejected:["done"]} as RunState;
  const source = (s = state, tree = "tree", input = "requirements", commands = "checks", at = 11) =>
    verificationSource(s, tree, input, commands, at);
  expect(source()?.text).toContain("timeout");
  expect(source()?.text).toContain("reverify");
  expect(JSON.stringify(source())).not.toContain("PRIVATE");
  expect(source({...state,run_id:"another"})).toBeUndefined();
  expect(source({...state,verify_rejected:[]})).toBeUndefined();
  expect(source(state,"other")).toBeUndefined();
  expect(source(state,"tree","new")).toBeUndefined();
  expect(source(state,"tree","requirements","new")).toBeUndefined();
  expect(source(state,"tree","requirements","checks",9)).toBeUndefined();
  expect(source({...state,verify:[failed,{...failed,passed:true}]})).toBeUndefined();
  failed.commands[0]!.name = "unbound";
  expect(source()).toBeUndefined();
});

it("#575 rejects conflicting, privileged or sensitive resume sources", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "selection-"));
  try {
    const file = fs.realpathSync(dir) + "/input";
    const read = (extra: object) => {
      fs.writeFileSync(file, JSON.stringify({run:"r",revision:1,id:"ticket",version:"v1",text:"please document",...extra}),{mode:0o600});
      return recoverySource(file,"r",1);
    };
    expect(read({})).toMatchObject({kind:"evidence",text:"please document"});
    for (const change of [{run:"other"},{revision:2},{targets:[]},{skills:["foreign"]},{text:"token=PRIVATE"}])
      expect(()=>read(change)).toThrow("Cannot read selection evidence");
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

it("#575 distinguishes transport, evidence, read and capability failures without storing free text", () => {
  const base = { binding:null, evaluation:null, receipts:[], selection:null, gap:null };
  const choice = {purpose:"select" as const, selected:[], deferred:[], cites:["s0"], basis:"PRIVATE"};
  const rows = selectionTrace([], [
    {...base, gap:"select", reason:"sandbox refused"},
    {...base, gap:"evaluate", reason:"invalid or missing response"},
    {...base, selection:{...choice, outcome:"unknown", basis:"missing-confirmation"}},
    {...base, selection:{...choice, outcome:"insufficient"}},
  ], []);
  expect(rows.map(r=>r.reason)).toEqual(["執行環境錯誤","回覆讀取失敗，原因未知","證據不足，缺確認事項","能力不足，具體原因未知"]);
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
});

it("#598 reports only blocking gaps with closed labels and existing refs", () => {
  const base = { binding: null, evaluation: null, receipts: [], gap: null };
  const choice = { purpose: "select" as const, outcome: "insufficient" as const, selected: [], deferred: [], cites: ["s0"], basis: "missing-capability" };
  const rows = selectionTrace([], [
    { ...base, selection: choice },
    { ...base, selection: { ...choice, basis: "PRIVATE", missing: [{ capability: "external-access", need: "unknown", source: "s0" }] } },
  ], []);
  expect(rows.map((r) => [r.reason, r.missing])).toEqual([
    ["必要能力不足（缺少的能力與來源未知）", "unknown"],
    ["必要能力不足（外部工具或存取權，必要性未知，來源 s0）", [{ capability: "external-access", need: "unknown", ref: "s0" }]],
  ]);
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
});

it("#598 keeps located gaps on unknown replies and the evidence reason beside them", () => {
  const base = { binding: null, evaluation: null, receipts: [], gap: null };
  const gap = { capability: "domain-expertise" as const, need: "unknown" as const, source: "s8" };
  const choice = { purpose: "select" as const, outcome: "unknown" as const, selected: [], deferred: [], cites: ["s0"], basis: "missing-capability", missing: [gap] };
  const rows = selectionTrace([], [
    { ...base, selection: choice },
    { ...base, selection: { ...choice, missing: [] } },
    { ...base, selection: { ...choice, basis: "PRIVATE" } },
    { ...base, selection: { ...choice, outcome: "insufficient", basis: "missing-verification" } },
    { ...base, selection: { ...choice, outcome: "insufficient", basis: "missing-verification", missing: [] } },
  ], []);
  const located = [{ capability: "domain-expertise", need: "unknown", ref: "s8" }];
  const detail = "（專門知識，必要性未知，來源 s8）";
  expect(rows.map((r) => [r.outcome, r.reason, r.missing])).toEqual([
    ["unknown", "必要能力不足" + detail, located],
    ["unknown", "必要能力不足（缺少的能力與來源未知）", "unknown"],
    ["unknown", "證據不足，具體原因未知" + detail, located],
    ["insufficient", "證據不足，缺驗證結果" + detail, located],
    ["insufficient", "證據不足，缺驗證結果", "unknown"],
  ]);
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
});
