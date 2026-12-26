import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePersonaMeta } from "../src/persona.js";
import { discoverSkills, MAX_SKILL_BYTES, resolveSkills, type SkillRoot } from "../src/skills.js";
import { parseTaskSkills, taskDirectives } from "../src/task.js";
import { write } from "./helpers.js";

const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;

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
  it("keeps a # that sits inside quotes, and only a comment after the list is dropped", () => {
    expect(parseTaskSkills('---\nskills: ["bad # label", good]\n---\nbody')).toEqual(["bad # label", "good"]);
    expect(parseTaskSkills("---\nskills: [a#b, c]\n---\nbody")).toEqual(["a#b", "c"]);
  });
  it("accepts quoted names and a trailing comment", () => {
    expect(parseTaskSkills('---\nskills: ["a", \'b\', c] # note\n---\nbody')).toEqual(["a", "b", "c"]);
    expect(parseTaskSkills("---\nskills: a, \"b\"  # note\n---\nbody")).toEqual(["a", "b"]);
  });
  it("ignores a skills line outside a leading block and gives [] without one", () => {
    expect(parseTaskSkills("body\n---\nskills: [a]\n---\n")).toEqual([]);
    expect(parseTaskSkills("no front matter")).toEqual([]);
    expect(parseTaskSkills("---\nskills: []\n---\nbody")).toEqual([]);
  });
});

describe("taskDirectives", () => {
  it("follow-ups add their skills to the original task's and the latest persona line wins; one without directives changes nothing", () => {
    const first = "---\npersona: frontend\nskills: [lint]\n---\nbody";
    expect(taskDirectives(first)).toEqual({ persona: "frontend", skills: ["lint"] });
    expect(taskDirectives(first, ["---\nskills: [deploy, lint]\n---\nmore"])).toEqual({ persona: "frontend", skills: ["lint", "deploy"] });
    expect(taskDirectives(first, ["---\npersona: none\n---\nmore"])).toEqual({ persona: "none", skills: ["lint"] });
    expect(taskDirectives("plain", [])).toEqual({ persona: undefined, skills: [] });
  });
  it("a later follow-up that only carries review findings does not drop what an earlier one asked for", () => {
    const first = "---\nskills: [lint]\n---\nbody";
    const user = "---\npersona: none\nskills: [verify]\n---\nfollow up";
    const autoFix = "Review findings to fix:\n- something";
    expect(taskDirectives(first, [user, autoFix])).toEqual({ persona: "none", skills: ["lint", "verify"] });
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
  it("does not follow a SKILL.md or a skill folder that links out of its root", () => {
    const { roots, project } = lib();
    const outside = tmp();
    write(path.join(outside, "secret.md"), "SECRET\n");
    write(path.join(outside, "dir", "SKILL.md"), "OUTSIDE DIR\n");
    fs.mkdirSync(path.join(project, "leak"), { recursive: true });
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(project, "leak", "SKILL.md"));
    fs.symlinkSync(path.join(outside, "dir"), path.join(project, "dirleak"));
    expect(resolveSkills(["leak", "dirleak"], roots)).toMatchObject({ found: [], missing: ["leak", "dirleak"] });
  });
  it("rejects a skill folder that links out even when its SKILL.md links back in", () => {
    const { roots, project } = lib();
    const outside = tmp();
    write(path.join(project, "real", "SKILL.md"), "inside\n");
    fs.symlinkSync(path.join(project, "real", "SKILL.md"), path.join(outside, "SKILL.md"));
    fs.symlinkSync(outside, path.join(project, "trick"));
    expect(resolveSkills(["trick"], roots)).toMatchObject({ found: [], missing: ["trick"] });
  });
  it("keeps the decoded text within the cap even when the bytes decode to something longer", () => {
    const { roots, project } = lib();
    fs.mkdirSync(path.join(project, "bin"), { recursive: true });
    fs.writeFileSync(path.join(project, "bin", "SKILL.md"), Buffer.alloc(MAX_SKILL_BYTES, 0xff));
    const s = resolveSkills(["bin"], roots).found[0]!;
    expect(Buffer.byteLength(s.text)).toBeLessThanOrEqual(MAX_SKILL_BYTES);
  });
  it("refuses a local link that could alias another skill", () => {
    const { roots, project } = lib();
    write(path.join(project, "real", "SKILL.md"), "real\n");
    fs.symlinkSync(path.join(project, "real"), path.join(project, "alias"));
    expect(resolveSkills(["alias"], roots).missing).toEqual(["alias"]);
  });
  it("reads only up to the cap: a 3 GiB sparse SKILL.md (too big for a whole-file read) is still cut and loaded", () => {
    const { roots, project } = lib();
    const file = path.join(project, "huge", "SKILL.md");
    write(file, "y");
    fs.truncateSync(file, 3 * 1024 * 1024 * 1024);
    const s = resolveSkills(["huge"], roots).found[0]!;
    expect(s.truncated).toBe(true);
    expect(Buffer.byteLength(s.text)).toBeLessThanOrEqual(MAX_SKILL_BYTES);
  });
  it.skipIf(!canChmod)("an unreadable global copy does not hide a readable project one, and an unreadable lone skill is only missing", () => {
    const { roots, project, global } = lib();
    write(path.join(project, "a", "SKILL.md"), "project a\n");
    write(path.join(global, "a", "SKILL.md"), "global a\n");
    write(path.join(global, "b", "SKILL.md"), "global b\n");
    fs.chmodSync(path.join(global, "a", "SKILL.md"), 0o000);
    fs.chmodSync(path.join(global, "b", "SKILL.md"), 0o000);
    try {
      const r = resolveSkills(["a", "b"], roots);
      expect(r.found.map((s) => [s.name, s.scope])).toEqual([["a", "project"]]);
      expect(r.missing).toEqual(["b"]);
    } finally {
      fs.chmodSync(path.join(global, "a", "SKILL.md"), 0o644);
      fs.chmodSync(path.join(global, "b", "SKILL.md"), 0o644);
    }
  });

  function configRoots() {
    const anchor = fs.realpathSync.native(tmp());
    const project = path.join(anchor, "projects", "demo", "skills");
    const config = path.join(anchor, "skills");
    const warnings: string[] = [];
    write(path.join(config, "a", "SKILL.md"), "config a\n");
    const roots: SkillRoot[] = [
      { scope: "project", origin: "project", anchor, dir: project, warnings },
      { scope: "global", origin: "config", anchor, dir: config, warnings },
    ];
    return { roots, project, warnings };
  }
  it("a project root that links out is not read and does not block the config root", () => {
    const { roots, project, warnings } = configRoots();
    const outside = tmp();
    write(path.join(outside, "a", "SKILL.md"), "OUTSIDE\n");
    write(path.join(outside, "secret", "SKILL.md"), "OUTSIDE\n");
    fs.mkdirSync(path.dirname(project), { recursive: true });
    fs.symlinkSync(outside, project);
    const r = resolveSkills(["a", "secret"], roots);
    expect(r.found.map((s) => [s.name, s.origin, s.text.trim()])).toEqual([["a", "config", "config a"]]);
    expect(r.missing).toEqual(["secret"]);
    expect(warnings).toContain("Cannot access project skill root");
    expect(discoverSkills(roots).map((s) => [s.name, s.origin])).toEqual([["a", "config"]]);
  });
  it.skipIf(!canChmod)("an unreadable project root does not block the config root", () => {
    const { roots, project, warnings } = configRoots();
    write(path.join(project, "b", "SKILL.md"), "project b\n");
    fs.chmodSync(project, 0o000);
    try {
      expect(discoverSkills(roots).map((s) => [s.name, s.origin])).toEqual([["a", "config"]]);
      expect(resolveSkills(["a"], roots).found.map((s) => s.text.trim())).toEqual(["config a"]);
      expect(warnings).toContain("Cannot access project skill root");
    } finally {
      fs.chmodSync(project, 0o755);
    }
  });
  it("an invalid project copy inside a usable root still shadows the config one", () => {
    const { roots, project } = configRoots();
    write(path.join(project, "a", "SKILL.md"), "---\nunknown: x\n---\nproject a\n");
    expect(resolveSkills(["a"], roots)).toMatchObject({ found: [], missing: ["a"] });
  });
});
