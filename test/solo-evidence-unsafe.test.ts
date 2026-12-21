import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { unsafeArchive } from "./fixtures/solo-evidence/unsafe.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "solo-unsafe-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function regular(path: string) {
  const stat = lstatSync(path);
  expect(stat.isFile()).toBe(true);
  expect(stat.size).toBeGreaterThan(0);
  expect(stat.size).toBeLessThanOrEqual(256 * 1024);
  return stat.size;
}

it("builds separate ordinary archives with bounded regular inputs", () => {
  const { dir } = unsafeArchive(root, "ordinary");
  expect(dir).not.toBe(unsafeArchive(root, "invalid-json").dir);
  expect(lstatSync(join(dir, "reviews")).isDirectory()).toBe(true);
  for (const file of ["task.md", "state.json", "result.md", "done-1.md", "reviews/r1.md"]) regular(join(dir, file));
  expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).schema_version).toBe(4);
});

it.each(["ancestor", "leaf"] as const)("places a %s symlink pointing outside the archive", scenario => {
  const { dir } = unsafeArchive(root, scenario);
  const link = join(dir, scenario === "ancestor" ? "reviews" : "task.md");
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  const target = dir + "-outside";
  expect(readlinkSync(link)).toBe(target);
  if (scenario === "ancestor") {
    expect(lstatSync(target).isDirectory()).toBe(true);
    regular(join(target, "r1.md"));
  } else regular(target);
});

it("substitutes a directory for a text leaf without opening it", () => {
  const { dir } = unsafeArchive(root, "nonregular");
  expect(lstatSync(join(dir, "task.md")).isDirectory()).toBe(true);
});

it("exceeds the text limit by one byte", () => {
  const stat = lstatSync(join(unsafeArchive(root, "oversized").dir, "task.md"));
  expect(stat.isFile()).toBe(true);
  expect(stat.size).toBe(262145);
});

it("exceeds the aggregate limit with individually legal done files", () => {
  const { dir } = unsafeArchive(root, "total");
  expect(lstatSync(join(dir, "reviews")).isDirectory()).toBe(true);
  let bytes = 0;
  for (const file of ["task.md", "state.json", "result.md", "reviews/r1.md"]) bytes += regular(join(dir, file));
  for (let n = 1; n <= 17; n++) bytes += regular(join(dir, "done-" + n + ".md"));
  expect(bytes).toBe(4 * 1024 * 1024 + 1);
});

it("isolates invalid JSON in a bounded regular state file", () => {
  const state = join(unsafeArchive(root, "invalid-json").dir, "state.json");
  regular(state);
  const text = readFileSync(state, "utf8");
  expect(() => JSON.parse(text)).toThrow(SyntaxError);
});
