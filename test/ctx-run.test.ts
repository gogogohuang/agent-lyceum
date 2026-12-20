import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../packages/lyceum-ctx-tool/src/cli.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
let cwd: string;
const file = (name: string) => path.join(cwd, name);
const task = "Review api/lib/retry.ts";
const invoke = (input = task, ...args: string[]) => spawnSync(process.execPath, ["--import", tsx, cli, ...args, "run", input], {
  cwd, encoding: "utf8", env: { ...process.env, PATH: cwd + path.delimiter + process.env.PATH },
});

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctx-run-")));
  for (const dir of [".git", "api/lib", "web"]) fs.mkdirSync(file(dir), { recursive: true });
  for (const dir of [".", "api", "api/lib", "web"]) fs.writeFileSync(file(dir + "/AGENTS.md"), dir + " 私密規則\n");
  fs.writeFileSync(file("api/lib/retry.ts"), "");
  fs.writeFileSync(file("codex"), `#!/bin/sh
echo "$@" >> calls
if [ "$1" = --version ]; then echo codex-cli 0.179.0; exit 0; fi
cat > prompt
echo native
if test -f fail; then exit 1; fi
`, { mode: 0o700 });
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

it("submits exact ancestor bodies once via stdin without changing permission flags", () => {
  const result = invoke();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("native");
  expect(fs.readFileSync(file("calls"), "utf8")).toBe("--version\nexec --json --model gpt-6.3-astra -\n");
  const prompt = fs.readFileSync(file("prompt"), "utf8");
  expect(prompt).toBe("# AGENTS.md\n. 私密規則\n\n\n# api/AGENTS.md\napi 私密規則\n\n\n# api/lib/AGENTS.md\napi/lib 私密規則\n\n\n# Task\n" + task);
  expect(result.stderr).not.toContain("私密規則");
  const report = JSON.parse(result.stderr);
  expect(report.sent).toHaveLength(3);
  expect(report.promptSha256).toBe(createHash("sha256").update(prompt).digest("hex"));
});

it.each(["no target", "../api/lib/retry.ts", task + " or missing.js", "api/../retry.ts", "api/lib/unknown.ts"])(
  "rejects unresolved scope before calling Codex: %s", input => {
    expect(invoke(input).status).toBe(3);
    expect(fs.existsSync(file("calls"))).toBe(false);
  });

it.each(["missing", "symlink", "override", "empty", "encoding", "budget", "directory link"])(
  "rejects unsafe rules or targets before version probe: %s", kind => {
    const rule = file("api/AGENTS.md");
    if (kind === "missing" || kind === "symlink") fs.unlinkSync(rule);
    if (kind === "symlink") fs.symlinkSync(file("web/AGENTS.md"), rule);
    if (kind === "override") fs.writeFileSync(file("AGENTS.override.md"), "other");
    if (kind === "empty") fs.writeFileSync(rule, " ");
    if (kind === "encoding") fs.writeFileSync(rule, Buffer.from([255]));
    if (kind === "budget") fs.writeFileSync(rule, "界".repeat(10922));
    if (kind === "directory link") fs.symlinkSync(file("api"), file("alias"));
    const result = invoke(kind === "directory link" ? "alias/lib/retry.ts" : task);
    expect(result.status).toBe(3);
    expect(result.stderr).not.toContain("私密規則");
    expect(fs.existsSync(file("calls"))).toBe(false);
  });

it("does not silently accept global roots or another runtime version", () => {
  expect(invoke(task, "--cwd", "..").status).toBe(2);
  fs.writeFileSync(file("codex"), "#!/bin/sh\necho codex-cli 0.180.0\n");
  expect(invoke().status).toBe(3);
  expect(fs.existsSync(file("calls"))).toBe(false);
});

it("does not confirm delivery on native failure", () => {
  fs.writeFileSync(file("fail"), "");
  const result = invoke();
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ sent: [], unknown: expect.arrayContaining(["delivery"]) });
});
