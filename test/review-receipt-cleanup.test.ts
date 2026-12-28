import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { reviewScope, reviewScratch } from "../src/adapters/review-scratch.js";
import type { WakeInput } from "../src/adapters/types.js";
import * as files from "../src/fs-util.js";

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const home of fixtures.splice(0)) fs.rmSync(home, { recursive: true });
});

function fixture() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "receipt-"));
  fixtures.push(home);
  const root = path.join(home, "projects", "books");
  const runs = path.join(root, "runs");
  const dir = path.join(runs, "fixture");
  const task = Buffer.from("Review the reading list");
  const workDir = path.join(dir, "agents", "reader");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(dir, "task.md"), task);
  vi.stubEnv("LYCEUM_REVIEW_SCRATCH_SCOPE", reviewScope(root, "reader", task));
  const scratch = reviewScratch({
    project: { home, name: "books", dir: path.join(home, "books"), lead: "editor",
      paths: { root, runs }, run: { dir, layout: "run", id: "fixture" } },
    agent: { name: "reader", runtime: "codex" }, workDir, policy: { deny: [], readDirs: [] },
  } as unknown as WakeInput)!;
  scratch.started(process.pid);
  const marker = scratch.dir + ".owner";
  const original = fs.readFileSync(marker);
  return { scratch, marker, original };
}

it("removes its unchanged receipt and directory", () => {
  const { scratch, marker } = fixture();
  scratch.close();
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(scratch.dir)).toBe(false);
});

it("preserves the receipt when a reader reports a different payload", () => {
  const { scratch, marker, original } = fixture();
  const buf = Buffer.alloc(original.length, 32);
  vi.spyOn(files, "readRegularFileCappedNoFollow").mockReturnValueOnce({ ok: true, buf, size: buf.length, truncated: false });
  scratch.close();
  expect(fs.readFileSync(marker)).toEqual(original);
});

it("preserves an unreadable receipt", () => {
  const { scratch, marker, original } = fixture();
  vi.spyOn(files, "readRegularFileCappedNoFollow").mockReturnValueOnce({ ok: false, reason: "open_error" });
  scratch.close();
  expect(fs.readFileSync(marker)).toEqual(original);
});

it("keeps identical bytes if the reported receipt identity differs", () => {
  const { scratch, marker, original } = fixture();
  const lstat = fs.lstatSync;
  const stat = fs.lstatSync(marker, { bigint: true });
  stat.ino += 1n;
  vi.spyOn(fs, "lstatSync").mockImplementation(new Proxy(lstat, {
    apply(target, receiver, args) {
      return args[0] === marker ? stat : Reflect.apply(target, receiver, args);
    },
  }));
  scratch.close();
  expect(fs.readFileSync(marker)).toEqual(original);
});
