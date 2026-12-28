import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { reviewerLocation } from "../src/adapters/reviewer-location.js";
import type { WakeInput } from "../src/adapters/types.js";

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true });
});

function fixture(runtime = "codex") {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "book-review-"));
  fixtures.push(base);
  const home = path.join(base, "data");
  const root = path.join(home, "projects", "books");
  const runs = path.join(root, "runs");
  const dir = path.join(runs, "sort");
  const checkout = path.join(base, "books");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const agent = { name: "reader--2", runtime };
  return {
    agent, workDir: path.join(dir, "agents", agent.name),
    project: { home, name: "books", paths: { root, runs }, lead: "editor", dir: checkout,
      run: { dir, id: "sort", layout: "run" }, agents: { [agent.name]: agent } },
    policy: { allowFiles: [], allowDirs: [], deny: [], readDirs: [checkout] },
  } as unknown as WakeInput;
}

it.each(["codex", "claude-code"])("checks the assigned %s reviewer before and after creation", runtime => {
  const input = fixture(runtime);
  const prepared = reviewerLocation(input);
  expect(prepared).toBe(input.workDir);
  expect(fs.existsSync(input.workDir)).toBe(false);
  fs.mkdirSync(input.workDir, { recursive: true });
  expect(reviewerLocation(input, prepared)).toBe(fs.realpathSync(input.workDir));
  expect(fs.readdirSync(input.workDir)).toEqual([]);
});

it("reports an incomplete run assignment before creating directories", () => {
  const input = fixture();
  input.project.run!.id = "pending";
  expect(() => reviewerLocation(input)).toThrow("Data project, run and agent");
  expect(fs.existsSync(input.workDir)).toBe(false);
});

it("leaves unbound calls and ordinary development unchanged", () => {
  const input = fixture();
  expect(reviewerLocation({ ...input, policy: undefined })).toBeUndefined();
  expect(reviewerLocation({ ...input, project: { ...input.project, run: undefined } })).toBeUndefined();
});
