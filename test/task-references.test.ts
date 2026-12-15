import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeTaskReferences, taskReferences } from "../src/task-references.js";

it("extracts normalized explicit references and strips query strings and fragments", () => {
  const commit = "a".repeat(40);
  expect(taskReferences([
    "PR   #730 PR #730 LT-30591",
    "https://github.com/owner/repo/issues/5?token=private#comment",
    `https://github.com/owner/repo/blob/${commit}/docs/api.yaml.`,
    "https://tracker.example/browse/LT-12?session=private",
    "https://user:secret@github.com/owner/repo/pull/7",
    "https://github.com:8443/owner/repo/pull/8",
    "https://github.com/owner/repo/blob/main/docs/api.yaml",
  ].join("\n"))).toEqual([
    "PR #730",
    "LT-30591",
    "https://github.com/owner/repo/issues/5",
    `https://github.com/owner/repo/blob/${commit}/docs/api.yaml`,
    "https://tracker.example/browse/LT-12",
  ]);
});

it("bounds input scanning and the number of unique references", () => {
  const refs = Array.from({ length: 10 }, (_, i) => `PR #${i + 1}`);
  expect(taskReferences(["PR #1", ...refs].join("\n"))).toEqual(refs.slice(0, 8));
  expect(taskReferences(`${" ".repeat(64 * 1024)} PR #2`)).toEqual([]);
});

describe("local task references", () => {
  const id = `20261215T010000000Z-${"a".repeat(32)}`;
  const current = `20261215T020000000Z-${"b".repeat(32)}`;
  const record = {
    run_id: id, project: "project", ended_at: "2026-12-15T01:15:00Z",
    outcome: "partial", result_branch: { head: "b".repeat(40) },
    verify: [{ passed: true }, { passed: false }],
  };
  let scratch: string;
  let runs: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "task-references-"));
    runs = path.join(scratch, "runs");
    fs.mkdirSync(runs);
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const describeText = (text: string, followup?: string[]) =>
    describeTaskReferences({ text, followup, project: "project", runs, runId: current });

  it("prioritizes the follow-up, skips the current run and summarizes the latest completed local record", () => {
    const dir = path.join(runs, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(record));
    expect(describeText(`${current} ${id} PR #2`, ["PR #1"])).toBe(
      `PR #1 | ${id} (outcome=partial, result commit=${record.result_branch.head}, last dispatcher verification=failed) | PR #2`,
    );
    expect(describeText(current)).toBeUndefined();
  });

  it.each([
    ["unfinished", { ...record, ended_at: undefined }],
    ["foreign project", { ...record, project: "other" }],
    ["wrong run id", { ...record, run_id: current }],
  ])("does not summarize an %s record", (_name, metadata) => {
    const dir = path.join(runs, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(metadata));
    expect(describeText(id)).toBe(`${id} (no completed local record for this project)`);
  });

  it.each(["directory", "state file"])("does not follow a symlinked %s", (kind) => {
    const outside = path.join(scratch, "outside");
    const dir = path.join(runs, id);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "state.json"), JSON.stringify(record));
    if (kind === "directory") fs.symlinkSync(outside, dir);
    else {
      fs.mkdirSync(dir);
      fs.symlinkSync(path.join(outside, "state.json"), path.join(dir, "state.json"));
    }
    expect(describeText(id)).toBe(`${id} (no completed local record for this project)`);
  });
});

it("ignores technical terms that look like issue keys", () => {
  expect(taskReferences("Use UTF-8 and SHA-256, see GPT-4, ISO-8601, then fix LT-30591 and PR #729"))
    .toEqual(["LT-30591", "PR #729"]);
});
