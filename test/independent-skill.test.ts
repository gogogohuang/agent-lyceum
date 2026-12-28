import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "standalone-skill-"));
const archive = path.join(home, "skill.tgz");
beforeAll(() => {
  execFileSync(process.execPath, ["scripts/pack-skill.mjs", "--fixture", archive]);
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function install(host: string, error = "", op = "install") {
  return spawnSync(process.execPath, ["--import", pathToFileURL(path.resolve("test/fixtures/skill-registry.mjs")).href,
    "scripts/resolve-skill.mjs", op, "--host", host, "--managed"], {
    encoding: "utf8", env: { HOME: home, PATH: process.env.PATH, SKILL_FIXTURE: archive, FIXTURE_ERROR: error },
  });
}
it.each(["codex", "claude"])("installs the real standalone archive for %s, then preserves it", host => {
  const r = install(host);
  expect(r.status, r.stderr + r.stdout).toBe(0);
  const target = path.join(home, host === "claude" ? ".claude" : ".agents", "skills/lyceum");
  const version = fs.readFileSync("skills/lyceum/VERSION", "utf8").trim();
  expect(JSON.parse(r.stdout).data.version).toBe(version);
  expect(fs.readFileSync(path.join(target, "VERSION"), "utf8").trim()).toBe(version);
  expect(JSON.parse(install(host, "", "update").stdout).data.changed).toBe(false);
  for (const reason of ["digest", "api", "source"]) {
    expect(install(host, reason, "update").status).toBe(1);
    expect(fs.readFileSync(path.join(target, "VERSION"), "utf8").trim()).toBe(version);
  }
}, 20000);
it("publishes a separate artifact from main after focused checks", () => {
  const file = fs.readFileSync(".github/workflows/npm-publish-skill.yml", "utf8");
  const { jobs } = parse(file);
  expect(jobs.publish.needs).toBe("build");
  expect(jobs.publish.if).toContain("refs/heads/main");
  expect(jobs.build.permissions).toEqual({contents: "read"});
  expect(file).toContain("pnpm run test:skill");
  expect(file).not.toContain("test:ci");
  expect(file).toContain("sha256sum --check");
});
it("normalizes both npm response shapes and rejects ambiguous records", () => {
  const norm = (input: string) => spawnSync("bash", ["-c", ". scripts/npm-object.sh; norm_one"], { input, encoding: "utf8" });
  for (const data of ['{"name":"skill"}','[{"name":"skill"}]']) expect(norm(data).stdout.trim()).toBe('{"name":"skill"}');
  for (const data of ["", "null","{}\n{}", "[{},{}]","[]","[[]]","invalid"]) expect(norm(data).status).not.toBe(0);
});
