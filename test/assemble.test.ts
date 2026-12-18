import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assemble, personaDirs, roleSkills } from "../src/assemble.js";
import { MAX_SKILL_BYTES } from "../src/skills.js";
import { parseTaskPersona } from "../src/task.js";
import { write } from "./helpers.js";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-assemble-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function persona(root: string, name: string, yaml?: string) {
  write(path.join(root, name, "AGENT.md"), `# ${name}\n`);
  if (yaml) write(path.join(root, name, "persona.yaml"), yaml);
  return path.join(root, name);
}

describe("parseTaskPersona", () => {
  it("reads the persona line of a leading front matter block", () => {
    expect(parseTaskPersona("---\npersona: frontend\n---\nbody")).toBe("frontend");
    expect(parseTaskPersona("---\r\npersona: none\r\n---\r\nbody")).toBe("none");
  });
  it("ignores a persona line outside a leading block, or an invalid name", () => {
    expect(parseTaskPersona("body\n---\npersona: frontend\n---\n")).toBeUndefined();
    expect(parseTaskPersona("persona: frontend\n")).toBeUndefined();
    expect(parseTaskPersona("---\npersona: ../x y\n---\nbody")).toBeUndefined();
  });
});

describe("assemble", () => {
  it.each(["inside", "escape", "broken", "directory", "oversize", "invalid"])("handles persona.yaml link (%s)", (kind) => {
    const root = tmp();
    const dir = persona(root, "service");
    const descriptionFile = path.join(dir, "AGENT.md");
    write(descriptionFile, "Backend API tests");
    const target = path.join(kind === "escape" ? root : dir, "rules", "private-token");
    if (kind === "directory") fs.mkdirSync(target, { recursive: true });
    else if (kind !== "broken") write(target, kind === "invalid" ? "skills: [private-token" :
      'scope: ["server/**"]\nskills: [contract]\n' + (kind === "oversize" ? " ".repeat(65536) : ""));
    fs.symlinkSync(path.relative(dir, target), path.join(dir, "persona.yaml"));
    write(path.join(root, "skills/contract/SKILL.md"), kind === "inside" ? "Validate schema" : "Backend API tests");
    const result = assemble({
      taskText: "Fix backend API tests server/route.ts", round: 1, instructionFiles: [],
      candidates: [{ name: "service", dir, descriptionFile, memory: 0 }],
      skillRoots: [{ scope: "project", dir: path.join(root, "skills") }],
    });
    const valid = kind === "inside";
    expect(result.persona?.name).toBe(valid ? "service" : undefined);
    if (valid) expect(result.persona?.inferred).toBe(false);
    expect(result.skills.map((skill) => skill.name)).toEqual(valid ? ["contract"] : []);
    expect(result.manifest.warnings).toHaveLength(valid ? 0 : 1);
    const warnings: string[] = [];
    const skills = roleSkills({ name: "service", dir, text: "Backend API tests" }, "Fix backend API tests",
      [{ scope: "project", dir: path.join(root, "skills") }], false, warnings);
    expect(skills).toEqual(valid ? ["contract"] : []);
    expect(warnings).toEqual(result.manifest.warnings);
    for (const warning of result.manifest.warnings) {
      expect(warning).toMatch(/persona\.yaml of service/);
      expect(warning).not.toContain("private-token");
      expect(warning.length).toBeLessThan(180);
    }
  });

  it("records every candidate's scores and the instruction files that exist", () => {
    const root = tmp();
    const fe = persona(root, "frontend", 'scope: ["src/**"]\nkeywords: ["rsuite"]\n');
    const be = persona(root, "backend", 'scope: ["api/**"]\nkeywords: ["grpc"]\n');
    write(path.join(root, "CLAUDE.md"), "rules\n");
    const a = assemble({
      taskText: "change src/a.tsx for rsuite",
      round: 1,
      candidates: [
        { name: "frontend", dir: fe, memory: 0 },
        { name: "backend", dir: be, memory: 0 },
      ],
      instructionFiles: [path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md")],
    });
    expect(a.persona?.name).toBe("frontend");
    expect(a.manifest.persona_candidates.map((c) => c.name)).toEqual(["frontend", "backend"]);
    expect(a.manifest.items.filter((i) => i.kind === "instructions").every((i) => i.shown === null)).toBe(true);
    expect(a.manifest.items.map((i) => [i.kind, path.basename(i.source)])).toEqual([
      ["instructions", "CLAUDE.md"],
      ["persona", "AGENT.md"],
    ]);
  });
  it("never picks a reviewer by score, but an explicit override may name any candidate", () => {
    const root = tmp();
    const rv = persona(root, "frontend-reviewer", 'scope: ["src/**"]\nkeywords: ["rsuite"]\n');
    const input = { taskText: "change src/a.tsx for rsuite", round: 1, candidates: [{ name: "frontend-reviewer", dir: rv, memory: 1 }], instructionFiles: [] };
    const auto = assemble(input);
    expect(auto.persona).toBeUndefined();
    expect(auto.manifest.persona_candidates).toEqual([]);
    expect(assemble({ ...input, override: "frontend-reviewer" }).persona?.name).toBe("frontend-reviewer");
  });
  it("an override naming nobody loads nothing but is still recorded; none turns the choice off", () => {
    const root = tmp();
    const fe = persona(root, "frontend", 'scope: ["src/**"]\nkeywords: ["rsuite"]\n');
    const input = { taskText: "change src/a.tsx for rsuite", round: 1, candidates: [{ name: "frontend", dir: fe, memory: 0 }], instructionFiles: [] };
    const ghost = assemble({ ...input, override: "ghost" });
    expect(ghost.persona).toBeUndefined();
    expect(ghost.manifest).toMatchObject({ persona_selected: null, persona_override: "ghost" });
    expect(assemble({ ...input, override: "none" }).persona).toBeUndefined();
  });
  it("the same inputs give the same context hash", () => {
    const root = tmp();
    const fe = persona(root, "frontend", 'keywords: ["rsuite"]\n');
    const input = { taskText: "rsuite", round: 1, candidates: [{ name: "frontend", dir: fe, memory: 0 }], instructionFiles: [] };
    expect(assemble(input).manifest.context_sha256).toBe(assemble(input).manifest.context_sha256);
  });
});

describe("personaDirs", () => {
  it("lists directories holding an AGENT.md; the first root wins a repeated name; a missing root is skipped", () => {
    const a = tmp();
    const b = tmp();
    persona(a, "frontend");
    persona(b, "frontend");
    persona(b, "backend");
    write(path.join(b, "notes", "x.md"), "no AGENT.md here\n");
    const got = personaDirs([a, path.join(a, "missing"), b]);
    expect(got.map((d) => d.name).sort()).toEqual(["backend", "frontend"]);
    expect(got.find((d) => d.name === "frontend")?.dir).toBe(path.join(a, "frontend"));
  });

  describe("skills", () => {
    const skillRoot = (root: string, names: string[]) => {
      for (const n of names) write(path.join(root, n, "SKILL.md"), `skill ${n}\n`);
      return [{ scope: "project" as const, dir: root }];
    };
    it("loads the skills a task asks for and the chosen persona's, each once, and records both reasons", () => {
      const root = tmp();
      const fe = persona(root, "frontend", 'keywords: ["rsuite"]\nskills: ["verify", "lint"]\n');
      const skills = skillRoot(tmp(), ["verify", "lint", "extra"]);
      const a = assemble({
        taskText: "rsuite", override: "frontend", round: 1, candidates: [{ name: "frontend", dir: fe, memory: 0 }], instructionFiles: [],
        taskSkills: ["extra", "verify"], skillRoots: skills,
      });
      expect(a.skills.map((s) => s.name)).toEqual(["extra", "verify", "lint"]);
      const items = a.manifest.items.filter((i) => i.kind === "skill");
      expect(items.map((i) => [i.id, i.reason, i.scope])).toEqual([
        ["skill:extra", "task", "project"],
        ["skill:lint", "persona", "project"],
        ["skill:verify", "task", "project"],
      ]);
    });
    it("reports a skill nobody has instead of failing, and loads the persona's skills only when it is chosen", () => {
      const root = tmp();
      const fe = persona(root, "frontend", 'keywords: ["rsuite"]\nskills: ["verify"]\n');
      const input = { round: 1, candidates: [{ name: "frontend", dir: fe, memory: 0 }], instructionFiles: [], skillRoots: skillRoot(tmp(), ["verify"]) };
      const chosen = assemble({ ...input, taskText: "rsuite", override: "frontend", taskSkills: ["ghost"] });
      expect(chosen.manifest.missing_skills).toEqual(["ghost"]);
      expect(chosen.skills.map((s) => s.name)).toEqual(["verify"]);
      const none = assemble({ ...input, taskText: "rsuite", override: "none" });
      expect(none.skills).toEqual([]);
    });
  });

  it("snapshots the persona and skill text as the prompt places it: trimmed", () => {
    const root = tmp();
    write(path.join(root, "frontend", "AGENT.md"), "\n\n  # frontend\n\n");
    const fe = path.join(root, "frontend");
    const sk = tmp();
    write(path.join(sk, "s", "SKILL.md"), "  indented first line\n\n");
    const a = assemble({
      taskText: "x", override: "frontend", round: 1, candidates: [{ name: "frontend", dir: fe, memory: 0 }], instructionFiles: [],
      taskSkills: ["s"], skillRoots: [{ scope: "project", dir: sk }],
    });
    expect(a.manifest.snapshots.get(a.manifest.items.find((i) => i.kind === "persona")!.sha256)).toBe("# frontend");
    expect(a.manifest.snapshots.get(a.manifest.items.find((i) => i.kind === "skill")!.sha256)).toBe("indented first line");
    expect(a.persona?.text.trim()).toBe("# frontend");
  });

  it("a persona.yaml that does not parse is ignored with a warning; it does not stop the other candidates or the skills", () => {
    const root = tmp();
    const bad = persona(root, "broken", "skills: lint\n");
    const fe = persona(root, "frontend", 'keywords: ["rsuite"]\nskills: ["verify"]\n');
    const sk = tmp();
    write(path.join(sk, "verify", "SKILL.md"), "v\n");
    const a = assemble({
      taskText: "rsuite", override: "frontend", round: 1, instructionFiles: [],
      candidates: [{ name: "broken", dir: bad, memory: 0 }, { name: "frontend", dir: fe, memory: 0 }],
      skillRoots: [{ scope: "project", dir: sk }],
    });
    expect(a.persona?.name).toBe("frontend");
    expect(a.skills.map((s) => s.name)).toEqual(["verify"]);
    expect(a.manifest.warnings).toEqual([expect.stringContaining("broken")]);
    const brokenChosen = assemble({ taskText: "x", override: "broken", round: 1, instructionFiles: [], candidates: [{ name: "broken", dir: bad, memory: 0 }] });
    expect(brokenChosen.persona?.name).toBe("broken");
    expect(brokenChosen.skills).toEqual([]);
  });

  it("a skill cut at the cap snapshots the cut notice the prompt carries, so it hashes differently from one that just fits", () => {
    const sk = tmp();
    write(path.join(sk, "fits", "SKILL.md"), "z".repeat(MAX_SKILL_BYTES));
    write(path.join(sk, "cut", "SKILL.md"), "z".repeat(MAX_SKILL_BYTES + 1));
    const a = assemble({ taskText: "x", round: 1, candidates: [], instructionFiles: [], taskSkills: ["fits", "cut"], skillRoots: [{ scope: "project", dir: sk }] });
    const [cut, fits] = ["skill:cut", "skill:fits"].map((id) => a.manifest.items.find((i) => i.id === id)!);
    expect(a.manifest.snapshots.get(cut!.sha256)).toContain("[skill truncated");
    expect(a.manifest.snapshots.get(fits!.sha256)).not.toContain("[skill truncated");
    expect(cut!.sha256).not.toBe(fits!.sha256);
  });
});
