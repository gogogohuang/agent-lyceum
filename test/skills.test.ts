import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePersonaMeta } from "../src/persona.js";
import { MAX_SKILL_BYTES, resolveSkills } from "../src/skills.js";
import { parseTaskSkills } from "../src/task.js";
import { write } from "./helpers.js";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-skills-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("parseTaskSkills", () => {
  it("reads a flow list or a comma list from the leading front matter", () => {
    expect(parseTaskSkills("---\nskills: [a, b-c]\n---\nbody")).toEqual(["a", "b-c"]);
    expect(parseTaskSkills("---\nskills: a, b\n---\nbody")).toEqual(["a", "b"]);
    expect(parseTaskSkills("---\npersona: x\nskills: [a]\n---\nbody")).toEqual(["a"]);
  });
  it("ignores a skills line outside a leading block and gives [] without one", () => {
    expect(parseTaskSkills("body\n---\nskills: [a]\n---\n")).toEqual([]);
    expect(parseTaskSkills("no front matter")).toEqual([]);
    expect(parseTaskSkills("---\nskills: []\n---\nbody")).toEqual([]);
  });
});

describe("persona.yaml skills", () => {
  it("accepts a skills list and defaults to none", () => {
    expect(parsePersonaMeta('skills: ["a"]\nkeywords: ["x"]\n').skills).toEqual(["a"]);
    expect(parsePersonaMeta("scope: []\n").skills).toEqual([]);
  });
});

describe("resolveSkills", () => {
  function lib() {
    const project = tmp();
    const global = tmp();
    return { roots: [{ scope: "project" as const, dir: project }, { scope: "global" as const, dir: global }], project, global };
  }
  it("finds a skill, the project one winning over the global one of the same name", () => {
    const { roots, project, global } = lib();
    write(path.join(project, "verify", "SKILL.md"), "project verify\n");
    write(path.join(global, "verify", "SKILL.md"), "global verify\n");
    write(path.join(global, "split", "SKILL.md"), "split\n");
    const r = resolveSkills(["verify", "split"], roots);
    expect(r.missing).toEqual([]);
    expect(r.found.map((s) => [s.name, s.scope, s.text.trim()])).toEqual([
      ["verify", "project", "project verify"],
      ["split", "global", "split"],
    ]);
    expect(r.found[0]!.dir).toBe(path.join(project, "verify"));
  });
  it("reports a missing skill, a directory without SKILL.md, and an invalid name, without throwing", () => {
    const { roots, project } = lib();
    write(path.join(project, "empty", "notes.md"), "x\n");
    const r = resolveSkills(["nope", "empty", "../etc", "a/b"], roots);
    expect(r.found).toEqual([]);
    expect(r.missing).toEqual(["nope", "empty", "../etc", "a/b"]);
  });
  it("keeps each name once, in the first position it was given", () => {
    const { roots, project } = lib();
    write(path.join(project, "a", "SKILL.md"), "a\n");
    write(path.join(project, "b", "SKILL.md"), "b\n");
    expect(resolveSkills(["a", "b", "a"], roots).found.map((s) => s.name)).toEqual(["a", "b"]);
  });
  it("cuts a SKILL.md over the size cap and says so", () => {
    const { roots, project } = lib();
    write(path.join(project, "big", "SKILL.md"), "x".repeat(MAX_SKILL_BYTES + 100));
    const s = resolveSkills(["big"], roots).found[0]!;
    expect(Buffer.byteLength(s.text)).toBeLessThanOrEqual(MAX_SKILL_BYTES);
    expect(s.truncated).toBe(true);
  });
});
