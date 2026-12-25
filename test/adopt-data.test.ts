import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { adoptData } from "../src/adopt-data.js";
import { addProject, initHome } from "../src/scaffold.js";
import { findProjectForCwd } from "../src/config.js";

let root: string, from: string, to: string, repo: string;
const state = "projects/demo/runs/first/state.json";
function put(name: string, data = "kept") {
  const file = path.join(from, name);
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, data);
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-adopt-")));
  from = path.join(root, "config");
  to = path.join(root, "data");
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  initHome(from);
  addProject(from, "demo", repo);
  put(state, JSON.stringify({ run_id:"first", end_reason:"done", active:{} }));
  put(".gitignore","projects/*/runs/\n**/memory/\n");
  for (const file of ["projects/demo/runs/first/eval-snapshot.json","projects/demo/runs/first/log.jsonl",
    "projects/demo/task-memory/first/lead/MEMORY.md","projects/demo/agents/lead/memory/MEMORY.md",
    "agents/lead/memory/MEMORY.md","projects/demo/reviews.jsonl","projects/demo/worktrees/first/lead/unsaved"]) put(file,file);
});
afterEach(() => fs.rmSync(root, {recursive:true,force:true}));

it("copies ignored records and unmerged files exactly once, independent of a removed config", () => {
  const before = adoptData(from,to);
  expect(fs.existsSync(to)).toBe(false);
  expect(adoptData(from,to,before.digest).status).toBe("copied");
  expect(adoptData(from,to,before.digest).status).toBe("already_adopted");
  expect(adoptData(from,to).digest).toBe(before.digest);
  for (const file of fs.readdirSync(from,{recursive:true}) as string[]) {
    if (fs.statSync(path.join(from,file)).isFile())
      expect(fs.readFileSync(path.join(to,file))).toEqual(fs.readFileSync(path.join(from,file)));
  }
  fs.unlinkSync(path.join(to,"projects/demo/runs/first/log.jsonl"));
  expect(() => adoptData(from,to,before.digest)).toThrow(/conflict/);
  fs.copyFileSync(path.join(from,"projects/demo/runs/first/log.jsonl"), path.join(to,"projects/demo/runs/first/log.jsonl"));
  fs.renameSync(from, from + ".offline");
  expect(findProjectForCwd(to,repo)).toBe("demo");
  expect(JSON.parse(fs.readFileSync(path.join(to,state),"utf8")).run_id).toBe("first");
});
it("does not overwrite conflicts, stale previews or interrupted staging", () => {
  const old = adoptData(from,to);
  put("extra");
  expect(() => adoptData(from,to,old.digest)).toThrow(/changed/);
  fs.mkdirSync(to);
  fs.writeFileSync(path.join(to,"mine"),"mine");
  const next = adoptData(from,to);
  expect(() => adoptData(from,to,next.digest)).toThrow(/conflict/);
  expect(fs.readFileSync(path.join(to,"mine"),"utf8")).toBe("mine");
});
it("refuses live, incomplete, external and overlapping snapshots", () => {
  expect(() => adoptData(from,path.join(from,"inside"))).toThrow(/independent/);
  put("projects/demo/locks/first.json");
  expect(() => adoptData(from,to)).toThrow(/lock/);
  fs.unlinkSync(path.join(from,"projects/demo/locks/first.json"));
  fs.symlinkSync(repo,path.join(from,"external"));
  expect(() => adoptData(from,to)).toThrow(/link/);
  fs.unlinkSync(path.join(from,"external"));
  put(state,"{}");
  expect(() => adoptData(from,to)).toThrow(/Unfinished/);
  fs.unlinkSync(path.join(from,state));
  expect(() => adoptData(from,to)).toThrow(/Incomplete/);
  expect(fs.existsSync(to)).toBe(false);
});
