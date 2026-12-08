import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildEvalSnapshot, readEvalSnapshot, writeEvalSnapshot } from "../src/eval-snapshot.js";
import { recordsKindDir } from "../src/policy.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const sha = (s: string | Buffer): string => crypto.createHash("sha256").update(s).digest("hex");

function lesson(id: string, status: "active" | "superseded", extra = ""): void {
  write(
    path.join(recordsKindDir(env.project(), "lessons"), `${id}.md`),
    `---\nstatus: ${status}\ndate: 2026-01-01\ntitle: ${id}\n${extra}---\nbody\n`,
  );
}

describe("eval snapshot", () => {
  it("hashes each agent's AGENT.md, changes with content, and is null when missing", () => {
    env = makeEnv();
    const project = env.project();
    const lead = project.agents[project.lead]!;
    write(lead.agentMd, "hello");
    expect(buildEvalSnapshot(project).agents[project.lead]).toBe(sha("hello"));
    write(lead.agentMd, "hellO");
    expect(buildEvalSnapshot(project).agents[project.lead]).toBe(sha("hellO"));
    fs.rmSync(lead.agentMd);
    expect(buildEvalSnapshot(project).agents[project.lead]).toBeNull();
  });

  it("lists effective-active record ids sorted, leaving out superseded ones", () => {
    env = makeEnv();
    lesson("b-two", "active");
    lesson("a-one", "active");
    lesson("c-old", "superseded");
    const snap = buildEvalSnapshot(env.project());
    expect(snap.version).toBe(1);
    expect(snap.records.lessons).toEqual(["a-one", "b-two"]);
    expect(snap.records.decisions).toEqual([]);
    expect(typeof snap.lyceum_version).toBe("string");
  });

  it("hashes COMMON.md, null when absent", () => {
    env = makeEnv();
    const project = env.project();
    const file = path.join(project.paths.shared, "common", "COMMON.md");
    fs.rmSync(file, { force: true });
    expect(buildEvalSnapshot(project).common_md_sha256).toBeNull();
    write(file, "rules");
    expect(buildEvalSnapshot(project).common_md_sha256).toBe(sha("rules"));
  });

  it("reads back undefined for a missing or corrupt file; write never overwrites", () => {
    env = makeEnv();
    const dir = path.join(env.root, "run");
    fs.mkdirSync(dir);
    expect(readEvalSnapshot(dir)).toBeUndefined();
    write(path.join(dir, "eval-snapshot.json"), "{not json");
    expect(readEvalSnapshot(dir)).toBeUndefined();
    fs.rmSync(path.join(dir, "eval-snapshot.json"));

    const first = buildEvalSnapshot(env.project());
    writeEvalSnapshot(dir, first);
    writeEvalSnapshot(dir, { ...first, lyceum_version: "changed" });
    expect(readEvalSnapshot(dir)).toEqual(first);
  });

  it("returns undefined for a wrong-typed or wrong-version snapshot", () => {
    env = makeEnv();
    const dir = path.join(env.root, "run");
    fs.mkdirSync(dir);
    const good = buildEvalSnapshot(env.project());
    const bad: Record<string, unknown>[] = [
      { ...good, version: 2 },
      { ...good, agents: "x" },
      { ...good, agents: [] },
      { ...good, agents: { lead: 5 } },
      { ...good, records: { ...good.records, decisions: {} } },
      { ...good, records: { ...good.records, decisions: 5 } },
      { ...good, records: { ...good.records, lessons: [1] } },
      { ...good, records: "x" },
      { ...good, common_md_sha256: 7 },
      { ...good, lyceum_version: null },
      { ...good, lyceum_version: 1 },
    ];
    for (const b of bad) {
      write(path.join(dir, "eval-snapshot.json"), JSON.stringify(b));
      expect(readEvalSnapshot(dir), JSON.stringify(b)).toBeUndefined();
    }
    write(path.join(dir, "eval-snapshot.json"), JSON.stringify({ ...good, agents: { a: null, b: "h" }, common_md_sha256: null }));
    expect(readEvalSnapshot(dir)).toBeDefined();
  });
});
