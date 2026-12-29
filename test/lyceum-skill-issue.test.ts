import { describe, expect, it } from "vitest";
import { plan, tree } from "../skills/lyceum/scripts/issue.mjs";

const roles = ["backend", "docs"];
const task = (id: string, file: string, after: string[] = [], role = "backend") => ({
  id,
  role,
  after,
  writes: [file],
  acceptance: "Test " + id,
});
const a = task("a", "src/a.ts");
const b = task("b", "src/b.ts");
const c = task("c", "src/c.ts", ["a", "b"]);
const epic = [a, b, c];

describe("Issue routing", () => {
  it("chooses one member for a single ticket or serial changes", () => {
    for (const jobs of [[a], [a, task("b", "src/b.ts", ["a"])]])
      expect(plan(jobs, roles)).toMatchObject({ mode: "solo", flags: ["--agent", "backend"] });
  });
  it("requires consent independently of the Solo default, including for same-role parallel work", () => {
    expect(plan(epic, roles)).toMatchObject({ mode: "team", needsConsent: true, flags: null });
    const p = plan(epic, roles, { approved: true });
    expect(p.flags).toEqual(["--team", "--allow-team"]);
    expect(p.waves.map((w: typeof epic) => w.map((t) => t.id))).toEqual([["a", "b"], ["c"]]);
    expect(p.waves[0].every((t: { parallel: boolean }) => t.parallel)).toBe(true);
    expect(p.instructions).toContain("parallel: true");
  });
  it("schedules the prerequisite first in every input order so independent work can run together", () => {
    const a = task("a", "x.ts");
    const b = task("b", "x.ts");
    const c = task("c", "y.ts", ["b"]);
    for (const jobs of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      expect(plan(jobs, roles)).toMatchObject({
        mode: "team",
        waves: [[{ id: "b", parallel: false }], [{ id: "a", parallel: true }, { id: "c", parallel: true }]],
      });
    }
  });
  it("recovers independent work even when both competing tasks are prerequisites", () => {
    const p = plan([task("a", "x"), task("b", "x"), task("c", "y", ["b"]), task("d", "x", ["a", "c"])], roles);
    expect(p.mode).toBe("team");
    expect(p.waves.map((w: typeof epic) => w.map(t => t.id))).toEqual([["b"], ["a", "c"], ["d"]]);
  });
  it("serializes writes to the same path, descendants or unknown scope", () => {
    for (const f of ["src/a.ts", "SRC", "*", "src/*.ts"]) {
      const p = plan([a, task("b", f)], roles, { team: true, approved: true });
      expect(p.waves).toHaveLength(2);
      expect(p.waves[1][0].writes).toEqual([f]);
      expect(p.waves.flat().some((t: { parallel: boolean }) => t.parallel)).toBe(false);
    }
  });
  it("chooses Team across roles even for sequential work and preserves explicit choices", () => {
    expect(plan([a, task("d", "docs", ["a"], "docs")], roles)).toMatchObject({
      mode: "team",
      reason: "multiple_roles",
      needsConsent: true,
    });
    expect(plan(epic, roles, { agent: "backend" })).toMatchObject({ mode: "solo", flags: ["--agent", "backend"] });
    expect(plan([a], roles, { team: true })).toMatchObject({ mode: "team", flags: null });
  });
  it("fails closed on cycles, missing evidence and conflicting explicit choices", () => {
    for (const jobs of [
      [a, a],
      [c],
      [task("b", "x", ["b"])],
      [{ ...a, acceptance: "" }],
      [{ ...a, role: "ghost" }],
      [task("b", "../other")],
    ])
      expect(() => plan(jobs, roles)).toThrow();
    expect(() => plan(epic, roles, { team: true, agent: "backend" })).toThrow();
  });
  const repo = "owner/repo";
  const prefix = "https://github.com/" + repo + "/issues/";
  const gh = async (args: string[]) => {
    if (args[0] === "issue") {
      expect(args.at(-1)?.split(",")).toContain("updatedAt");
      return { number: Number(args[2]), url: prefix + args[2], updatedAt: "2026-01-01T00:00:00Z", body: "AC " + args[2], comments: [] };
    }
    return args.at(-1)?.includes("/1/sub_issues")
      ? [[{ number: 2, html_url: prefix + "2" }], [{ number: 3, html_url: prefix + "3" }]]
      : [[]];
  };
  it.each(["#1", prefix + "1"])("reads paginated native children with acceptance evidence for %s", async (input) => {
    expect(await tree(input, repo, gh)).toMatchObject({ body: "AC 1", children: [{ body: "AC 2" }, { body: "AC 3" }] });
  });
  it("does not treat unreadable sources as a small task", async () => {
    await expect(tree("#1", repo, async (args: string[]) => (args[0] === "api" ? null : gh(args)))).rejects.toThrow();
    await expect(tree("https://github.com/other/repo/issues/1", repo, gh)).rejects.toThrow();
  });
});

import { newWorld, overlap, run, send } from "./instances-harness.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { write } from "./helpers.js";

it("dispatches a mixed plan through the real scheduler, then releases the dependent only after integration", async () => {
  const world = newWorld();
  try {
    const role = "fe-member";
    const { waves } = plan(
      epic.map((t) => ({ ...t, role, writes: ["src/web/" + t.id + ".txt"] })),
      [role],
      { approved: true },
    );
    const barrier = overlap(2);
    const trace: string[] = [];
    let next = 0;
    const result = await run(world, async (w) => {
      if (w.agent === "lead") {
        if (next > 0 && !waves[next - 1].every((t: typeof a) => existsSync(join(w.dir, t.writes[0]!)))) return;
        if (next === waves.length) {
          send(w.i, "lead", "bye", "done");
          return;
        }
        for (const t of waves[next++]) send(w.i, t.role, "unit-" + t.id, "task", t.parallel ? "parallel: true\n" : "");
        return;
      }
      const key = ["c", "b", "a"].find((k) => w.i.userPrompt.includes("unit-" + k))!;
      trace.push("start-" + key);
      if (key !== "c") await barrier.hold();
      write(join(w.dir, "src/web/" + key + ".txt"), key + "\n");
      trace.push("end-" + key);
      send(w.i, "lead", "finished " + key, "reply");
    });
    expect(result.endReason).toBe("done");
    expect(barrier.max()).toBe(2);
    expect(world.dirs["fe-member"]?.[0]).toBeTruthy();
    expect(world.dirs["fe-member--2"]?.[0]).toBeTruthy();
    expect(world.dirs["fe-member"]?.[0]).not.toBe(world.dirs["fe-member--2"]?.[0]);
    expect(trace.slice(0, 2).sort()).toEqual(["start-a", "start-b"]);
    expect(trace.slice(2, 4).sort()).toEqual(["end-a", "end-b"]);
    expect(trace.slice(4)).toEqual(["start-c", "end-c"]);
  } finally {
    world.env.cleanup();
  }
}, 30000);
