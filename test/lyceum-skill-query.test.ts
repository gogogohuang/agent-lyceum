import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";

const script = resolve("skills/lyceum/scripts/query.mjs");
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "query-"));
  writeFileSync(
    join(cwd, "fake.cjs"),
    `
const args=process.argv.slice(2);
const fs=require('node:fs');
if(args.includes("--help") && args[2]==="status"){console.log("status");process.exit(0)}
if(args.includes("--version")){console.log("0.84.0");process.exit(0)}
fs.appendFileSync("calls",JSON.stringify(args)+"\\n");
const mode=process.env.MODE;
if(args[2]==="project")console.log("example  ->  "+process.cwd()+(mode==="two"?"\\nother  ->  "+process.cwd():""));
else if(args[0]==="inspect") console.log(JSON.stringify({sources:mode==="none"?[]:[{id:"m",scope:"project",kind:"memory",status:"available"}],diagnostics:[]}));
else if(args[0]==="search")console.log(JSON.stringify({matches:[],diagnostics:mode==="partial"?[{code:"scan_truncated"}]:[]}));
else if(args[0]==="get"){console.log(JSON.stringify({found:false,diagnostics:[{code:"unauthorized_handle"}]}));process.exitCode=4;}
else if(args[3]==="context" && mode==="report")console.log(fs.readFileSync("report.json","utf8"));
else if(args[3]==="selection"){console.log(JSON.stringify({status:"insufficient"}));process.exitCode=1;}
else console.log(JSON.stringify(args));
`,
  );
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));
function query(args: string[], mode = "") {
  const cli = JSON.stringify([process.execPath, join(cwd, "fake.cjs")]);
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      MODE: mode,
      LYCEUM_CLI_JSON: cli,
      LYCEUM_CTX_CLI_JSON: mode === "unset" ? "" : mode === "relative" ? '["./ctx"]' : mode === "missing" ? '["/missing/ctx"]' : cli,
    },
  });
  const log = join(cwd, "calls");
  const calls: string[][] = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x))
    : [];
  return { code: r.status, body: JSON.parse(r.stdout), last: calls.at(-1), calls };
}
describe("read-only skill queries", () => {
  it.each(["trend", "changes", "wakes", "context", "solo", "tasks", "selection", "replay"])("routes eval %s", (op) => {
    const args =
      op === "replay"
        ? ["--dir", "."]
        : op === "selection"
          ? ["--cases", "fake.cjs"]
          : op === "context"
            ? ["--run", "abc"]
            : ["--window", "10"];
    const r = query([op, ...args]);
    expect(r.code).toBe(0);
    expect(r.last?.slice(2, 4)).toEqual(["eval", op]);
    expect(r.last?.at(-1)).toBe("--json");
    if (op === "selection") expect(r.body.data.status).toBe("insufficient");
    if (op === "tasks") expect(r.last).toContain("--window=10");
    if (op === "context") expect(r.last).toContain("--run=abc");
  });
  it("preserves populated context reports and nulls without extra queries", () => {
    const report = {
      rotationDelivery: [
        { run: "abc", report: { freshness: { known: 3, conflicts: 2, confirmedStale: 1, unknown: 4 } } },
      ],
      automaticSkills: {
        wrong_load: { errors: 1, denominator: 2, rate: 0.5 },
        missed: { errors: 0, denominator: 0, rate: null },
      },
      sessions: [
        { run: "abc", history: { rotationOccupancy: { known: 0, rotations: 0, coverage: null } } },
      ],
      cache: [{ runtime: "codex", model: "example", phase: "fresh", rate: null, read: 0 }],
    };
    writeFileSync(join(cwd, "report.json"), JSON.stringify(report));
    const r = query(["context", "--window", "10"], "report");
    expect(r.code).toBe(0);
    expect(r.body.data).toStrictEqual(report);
    expect(r.calls.map((args) => args.slice(2))).toEqual([
      ["project"],
      ["eval", "context", "--project", "example", "--window=10", "--json"],
    ]);
  });
  it.each([
    {
      question: "最近十次 Run 的 Cache 命中率如何？輪替後有省 Token 嗎？",
      rules: [
        /one row per runtime \/ model \/ phase \(resumed, fresh, first call after rotation, later calls\)/,
        /numerator \(cache read tokens\), denominator \(input tokens including cache\), rate, samples, coverage, and unknown count with reasons/,
        /No valid denominator: show 無法計算, not 0%/,
        /first calls cannot be separated, mark that phase unknown/,
        /List separately cache read, cache write, total input, window occupancy and checkpoint reload tokens/,
        /file size is not reload cost; if reload was not measured, say unknown/,
        /Never fill missing fields with zero/,
        /No paired baseline means savings unknown/,
        /No reliable pricing means no amount/,
      ],
    },
    {
      question: "最近十次任務有哪些 Skill 誤載或漏載？",
      rules: [
        /List every wrong-load and missed-load case, not just rates or a few examples/,
        /Run \/ call, expected, actual, basis and evidence/,
        /lacks evidence, say so and do not infer/,
        /wrong loads and missed loads separately, each with numerator, denominator, rate, coverage, and unknown count with reasons/,
        /No valid denominator: show 無法計算, not 0%/,
        /automatic estimates\. Keep separate from labelled selection/,
        /Show the manual baseline separately even when unavailable/,
        /include the checked calls when there are no errors/,
        /Never require user labels/,
      ],
    },
  ])("documents the full report contract for $question", ({ question, rules }) => {
    const rows = readFileSync(resolve("skills/lyceum/references/query.md"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()))
      .filter(([intent]) => intent === question);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveLength(3);
    const [, args, scope] = rows[0]!;
    for (const rule of rules) expect(scope).toMatch(rule);
    // The documented arguments must still reach the read-only eval route.
    const r = query(args!.split(" "));
    expect(r.code).toBe(0);
    expect(r.last?.slice(2, 4)).toEqual(["eval", "context"]);
    expect(r.last).toContain("--window=10");
  });
  it("permits only a scoped dry run and listing", () => {
    expect(query(["inventory", "--agent", "dev", "--layer", "global"]).last?.slice(2)).toEqual([
      "tidy",
      "--dry-run",
      "--layer",
      "global",
      "--agent=dev",
      "--project",
      "example",
    ]);
    expect(query(["proposals"]).last?.slice(2)).toEqual(["proposals", "list", "--project", "example"]);
  });
  it("does not guess project or accept writes", () => {
    const r = query(["tasks"], "two");
    expect(r.calls.length).toBe(1);
    expect(r.body.error.code).toBe("ambiguous_project");
    expect(query(["tasks", "--project", "other"], "two").body.project).toBe("other");
    for (const bad of [
      ["run"],
      ["resume"],
      ["tidy"],
      ["call"],
      ["inventory", "--approve"],
      ["tasks", "--playbook", "bug"],
      ["selection"],
      ["replay"],
      ["context", "--window", "-1"],
    ])
      expect(query(bad).code).toBe(2);
  });
  it("distinguishes missing, denied, partial and no match and never executes input", () => {
    const q = "--help ; touch bad $(touch bad)";
    const r = query(["search", "--query=" + q]);
    expect(r.last).toEqual(["search", "--compact", "--", q]);
    expect(existsSync(join(cwd, "bad"))).toBe(false);
    expect(r.body.data.result).toBe("no_match");
    expect(query(["search", "--query=x"], "partial").body.data.result).toBe("unknown");
    expect(query(["search", "--query=x"], "none").body.error.code).toBe("not_covered");
    expect(query(["search", "--query=x"], "unset").body.error.code).toBe("tool_unavailable");
    expect(query(["search", "--query=x"], "relative").body.error.code).toBe("usage");
    expect(query(["search", "--query=x"], "missing").body.error.code).toBe("tool_unavailable");
    expect(query(["get", "--handle=ctx1:m:test:test"]).body.error.code).toBe("access_denied");
  });
});
