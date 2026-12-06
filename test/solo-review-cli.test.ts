import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { makeEnv, initGitRepo, type TestEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

let env: TestEnv;
afterEach(() => env?.cleanup());

function setup(script: object) {
  env = makeEnv();
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const scriptFile = path.join(env.root, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  const vars = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SCRIPT: scriptFile };
  const sync = (args: string[], cwd?: string) => {
    const r = spawnSync(tsx, [cli, "--home", env.home, ...args], { encoding: "utf8", env: vars, cwd, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { sync };
}

describe("run --agent --reviewer", { timeout: 60_000 }, () => {
  it("refuses an empty --reviewer", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("member name");
  });

  it("exits 2 when the reviewer fails and the report names that outcome", () => {
    const t = setup({
      calls: [
        { agent: "fe-member", mail: [{ type: "done", to: "fe-member", subject: "shipped", outcome: "completed" }] },
        { agent: "qa-member", mail: [{ type: "reply", to: "fe-member", subject: "no", verdict: "fail" }] },
      ],
    });
    initGitRepo(env.repo);
    const r = t.sync(["run", "ship it", "--agent", "fe-member", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.code).toBe(2);
    const reports: string[] = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (fs.statSync(file).isDirectory()) walk(file);
        else if (name === "result.md") reports.push(fs.readFileSync(file, "utf8"));
      }
    };
    walk(env.home);
    expect(reports.some((text) => text.includes("**Outcome:** partial") && !text.includes("**Outcome:** completed"))).toBe(true);
  });

  it("refuses --reviewer without --agent", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("`--reviewer` needs `--agent");
  });

  it("refuses a reviewer that is the same member", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "fe-member", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("different member");
  });

  it("refuses a shared folder", () => {
    const t = setup({ calls: [] });
    const r = t.sync(["run", "x", "--agent", "fe-member", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot be put back");
  });

  it("warns when both members use the same runtime and still reviews", () => {
    const t = setup({
      calls: [
        { agent: "fe-member", mail: [{ type: "done", to: "fe-member", subject: "shipped", outcome: "completed" }] },
        { agent: "qa-member", mail: [{ type: "reply", to: "fe-member", subject: "ok", verdict: "pass" }] },
      ],
    });
    initGitRepo(env.repo);
    const r = t.sync(["run", "ship it", "--agent", "fe-member", "--reviewer", "qa-member", "-p", "demo"]);
    expect(r.err).toContain("The review still runs");
    expect(r.code).toBe(0);
  });
});
