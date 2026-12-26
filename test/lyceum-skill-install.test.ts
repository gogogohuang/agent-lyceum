import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newRunState, saveRunState } from "../src/run-store.js";
import { makeEnv, type TestEnv } from "./helpers.js";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const installer = path.join(repoRoot, "skills", "lyceum", "scripts", "install.mjs");
const MANIFEST = ".lyceum-skill.json";
const WORK = ".lyceum-skill-work";
const HOSTS = [["claude", ".claude/skills"], ["codex", ".agents/skills"]] as const;

/** No inherited Git location, Lyceum home or Claude config directory may reach the installer. */
function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") && k !== "AGENT_LYCEUM_HOME" && k !== "CLAUDE_CONFIG_DIR") env[k] = v;
  return { ...env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...extra };
}

/** Every path below `dir` with its type, mode and content hash. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of fs.readdirSync(at).sort()) {
      const p = path.join(at, name);
      const st = fs.lstatSync(p);
      const rel = path.relative(dir, p);
      if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(p)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${st.mode}`;
        walk(p);
      } else out[rel] = `file ${st.mode} ${createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

let root: string;
let home: string;
let source: string;
let lyceum: TestEnv | undefined;

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-skill-install-")));
  home = path.join(root, "user");
  fs.mkdirSync(home);
  // A stand-in for a downloaded copy of the skill; the installer copies the folder it lives in.
  source = path.join(root, "download", "skills", "lyceum");
  write(path.join(source, "SKILL.md"), "---\nname: lyceum\ndescription: fixture\n---\nv1\n");
  write(path.join(source, "VERSION"), "1.0.0-rc.1\n");
  write(path.join(source, "references", "run.md"), "run\n");
  write(path.join(source, "references", "old.md"), "dropped in v2\n");
  fs.mkdirSync(path.join(source, "scripts"));
  fs.copyFileSync(installer, path.join(source, "scripts", "install.mjs"));
});
afterEach(() => {
  lyceum?.cleanup();
  lyceum = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

function call(args: string[], opts: { from?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync(process.execPath, [path.join(opts.from ?? source, "scripts", "install.mjs"), ...args], { encoding: "utf8", cwd: root, env: cleanEnv(home, opts.env) });
  expect(r.stdout.trim().split("\n"), r.stderr).toHaveLength(1);
  const json = JSON.parse(r.stdout);
  expect(json).toMatchObject({ schema: "lyceum-skill/1", home: null, project: null, run_id: null, name: null, cli: null });
  return { code: r.status, json, err: r.stderr };
}

function release2() {
  write(path.join(source, "SKILL.md"), "---\nname: lyceum\ndescription: fixture\n---\nv2\n");
  write(path.join(source, "VERSION"), "1.0.0\n");
  write(path.join(source, "references", "new.md"), "new\n");
  fs.rmSync(path.join(source, "references", "old.md"));
}

describe.each(HOSTS)("skill installer on %s", (host, rel) => {
  const target = () => path.join(home, rel, "lyceum");
  const run = (op: string, ...rest: string[]) => call([op, "--host", host, ...rest]);

  it("installs an exact copy with a manifest, and a second install changes nothing", () => {
    const r = run("install");
    expect(r).toMatchObject({ code: 0, json: { ok: true, op: "install.install", data: { host, target: target(), version: "1.0.0-rc.1", source_commit: null, changed: true } } });
    const manifest = JSON.parse(fs.readFileSync(path.join(target(), MANIFEST), "utf8"));
    expect(manifest).toMatchObject({ schema: "lyceum-skill-install/1", name: "lyceum", version: "1.0.0-rc.1", source_commit: null, host });
    expect(Object.keys(manifest.files).sort()).toEqual(["SKILL.md", "VERSION", "references/old.md", "references/run.md", "scripts/install.mjs"]);
    const { [MANIFEST]: _m, ...copied } = snapshot(target());
    expect(copied).toEqual(snapshot(source));
    expect(fs.readdirSync(path.join(home, rel))).toEqual(["lyceum"]);

    const before = snapshot(home);
    expect(run("install")).toMatchObject({ code: 0, json: { data: { changed: false } } });
    expect(snapshot(home)).toEqual(before);
    expect(run("status").json.data).toMatchObject({ installed: true, owned: true, version: "1.0.0-rc.1", available_version: "1.0.0-rc.1", up_to_date: true, modified: [], extra: [], missing: [] });
  });

  it.each([["update", "old"], ["remove", "removed"]])("preserves an open writer after the last %s scan", (op, slot) => {
    expect(run("install").code).toBe(0);
    const original = fs.readFileSync(path.join(target(), "SKILL.md"), "utf8");
    release2();
    const hook = path.join(root, "writer.cjs");
    write(hook, `
      const fs = require("node:fs");
      const fd = fs.openSync(${JSON.stringify(path.join(target(), "SKILL.md"))}, "a");
      const read = fs.readFileSync;
      let remaining = ${op === "update" ? 2 : 1};
      fs.readFileSync = (file, ...args) => {
        const bytes = read(file, ...args);
        if (String(file).endsWith("/${slot}/SKILL.md") && --remaining === 0) {
          fs.writeSync(fd, "saved");
          fs.fsyncSync(fd);
          process.stderr.write("writer synced");
        }
        return bytes;
      };
    `);
    const result = call([op, "--host", host], { env: { NODE_OPTIONS: `--require="${hook}"` } });
    expect(result.err).toContain("writer synced");
    expect(result.code).toBe(0);
    const saved = result.json.data.backup;
    expect(Object.values(snapshot(home))).toContain(`file ${fs.statSync(path.join(source, "SKILL.md")).mode} ${createHash("sha256").update(original + "saved").digest("hex")}`);
    expect(path.dirname(path.dirname(saved))).toBe(path.dirname(path.join(home, rel)));
    expect(fs.lstatSync(saved).isDirectory()).toBe(true);
    expect(run("install").code).toBe(0);
    fs.appendFileSync(path.join(target(), "SKILL.md"), "another");
    const second = run("remove", "--force").json.data.backup;
    expect(second).not.toBe(saved);
    expect(fs.readFileSync(path.join(second, "SKILL.md"), "utf8")).toMatch(/another$/);
    expect(run("install").code).toBe(0);
    expect(fs.readFileSync(path.join(saved, "SKILL.md"), "utf8")).toBe(original + "saved");
  });

  it("updates, drops files the new version no longer has, and can go back", () => {
    run("install");
    const v1 = snapshot(target());
    const old = path.join(root, "download-old", "skills", "lyceum");
    fs.cpSync(source, old, { recursive: true });
    release2();
    expect(run("install")).toMatchObject({ code: 1, json: { error: { code: "already_installed" } } });
    expect(run("update")).toMatchObject({ code: 0, json: { data: { from_version: "1.0.0-rc.1", version: "1.0.0", changed: true, changes: { added: ["references/new.md"], removed: ["references/old.md"], changed: ["SKILL.md", "VERSION"] } } } });
    const { [MANIFEST]: _m, ...now } = snapshot(target());
    expect(now).toEqual(snapshot(source));
    expect(call(["update", "--host", host], { from: old })).toMatchObject({ code: 0, json: { data: { version: "1.0.0-rc.1" } } });
    expect(snapshot(target())).toEqual(v1);
  });

  it.each(["edited", "added", "deleted"])("refuses to update or remove a copy with an %s file unless forced", (kind) => {
    run("install");
    if (kind === "edited") fs.appendFileSync(path.join(target(), "SKILL.md"), "mine\n");
    if (kind === "added") write(path.join(target(), "notes", "mine.md"), "mine\n");
    if (kind === "deleted") fs.rmSync(path.join(target(), "references", "run.md"));
    release2();
    const before = snapshot(home);
    for (const op of ["update", "remove"]) {
      const r = run(op);
      expect(r).toMatchObject({ code: 1, json: { ok: false, error: { code: "modified_files" } } });
      expect(r.json.error.candidates).toEqual([{ edited: "SKILL.md", added: "notes/mine.md", deleted: "references/run.md" }[kind]]);
      expect(snapshot(home)).toEqual(before);
    }
    expect(run("update", "--force").code).toBe(0);
    const { [MANIFEST]: _m, ...now } = snapshot(target());
    expect(now).toEqual(snapshot(source));
  });

  it.each(["none", "broken", "other"])("never touches a folder it did not install (manifest: %s)", (kind) => {
    write(path.join(target(), "SKILL.md"), "someone else's\n");
    if (kind === "broken") write(path.join(target(), MANIFEST), "{");
    if (kind === "other") write(path.join(target(), MANIFEST), JSON.stringify({ schema: "x", name: "lyceum", files: {} }));
    const before = snapshot(home);
    for (const op of ["install", "update", "remove"]) {
      expect(run(op)).toMatchObject({ code: 1, json: { error: { code: "foreign_folder" } } });
      expect(snapshot(home)).toEqual(before);
    }
    expect(run("status").json.data).toMatchObject({ installed: true, owned: false });
  });

  it("removes only its own folder and leaves other skills and host settings", () => {
    write(path.join(home, rel, "other", "SKILL.md"), "other\n");
    write(path.join(home, rel.split("/")[0]!, "settings.json"), "{}\n");
    const before = snapshot(home);
    run("install");
    const installed = snapshot(target());
    const removal = run("remove");
    expect(removal).toMatchObject({ code: 0, json: { data: { changed: true } } });
    const saved = removal.json.data.backup;
    expect(snapshot(saved)).toEqual(installed);
    const dir = path.dirname(saved);
    expect(fs.readdirSync(dir)).toEqual(["original"]);
    const prefix = path.relative(home, dir);
    const remaining = Object.entries(snapshot(home)).filter(([key]) => key !== prefix && !key.startsWith(prefix + path.sep));
    expect(Object.fromEntries(remaining)).toEqual(before);
    expect(run("remove")).toMatchObject({ code: 1, json: { error: { code: "not_installed" } } });
    expect(run("update")).toMatchObject({ code: 1, json: { error: { code: "not_installed" } } });
  });

  it("the installed copy can report and remove itself but not update from itself", () => {
    run("install");
    expect(call(["status", "--host", host], { from: target() })).toMatchObject({ code: 0, json: { data: { installed: true } } });
    expect(call(["update", "--host", host], { from: target() })).toMatchObject({ code: 1, json: { error: { code: "same_source" } } });
    expect(call(["remove", "--host", host], { from: target() }).code).toBe(0);
    expect(fs.existsSync(target())).toBe(false);
  });

  it("dry runs write nothing", () => {
    expect(run("install", "--dry-run")).toMatchObject({ code: 0, json: { data: { dry_run: true, changed: true } } });
    expect(snapshot(home)).toEqual({});
    run("install");
    release2();
    const before = snapshot(home);
    expect(run("update", "--dry-run")).toMatchObject({ code: 0, json: { data: { version: "1.0.0" } } });
    expect(run("remove", "--dry-run").code).toBe(0);
    expect(snapshot(home)).toEqual(before);
  });

  it.each(["dest", "home"])("rejects link/.. in %s before touching either sibling", (field) => {
    const a = path.join(root, "A");
    const b = path.join(root, "B");
    fs.mkdirSync(a);
    fs.mkdirSync(path.join(b, "child"), { recursive: true });
    fs.symlinkSync("../B/child", path.join(a, "link"));
    const raw = a + "/link/..";
    expect(fs.realpathSync.native(raw)).toBe(b);
    const dest = field === "dest" ? raw + "/skills" : path.join(b, "config", "skills");
    const env = { AGENT_LYCEUM_HOME: field === "home" ? raw + "/config" : path.join(home, "config") };
    const check = (op: string, ...flags: string[]) => {
      const before = snapshot(root);
      const result = call([op, "--host", host, "--dest", dest, ...flags], { env });
      const installed = (dir: string) => fs.existsSync(path.join(dir, "skills", "lyceum", "SKILL.md"));
      expect(result, `${op} A=${installed(a)} B=${installed(b)} Home=${installed(path.join(b, "config"))}`).toMatchObject({
        code: 1, json: { error: { code: "unsafe_target" } },
      });
      expect(snapshot(root)).toEqual(before);
    };
    check("install");
    check("install", "--dry-run");
    for (const dir of [a, b]) {
      const skills = field === "dest" ? path.join(dir, "skills") : path.join(dir, "config", "skills");
      expect(run("install", "--dest", skills).code).toBe(0);
    }
    release2();
    for (const op of ["status", "install", "update", "remove"]) {
      check(op);
      check(op, "--dry-run");
      check(op, "--force");
    }
  });

  it("allows ordinary parent traversal and missing destination descendants", () => {
    fs.mkdirSync(path.join(root, "child"));
    const args = ["--dest", "child/../new/skills"];
    const before = snapshot(root);
    expect(run("install", ...args, "--dry-run").code).toBe(0);
    expect(snapshot(root)).toEqual(before);
    expect(run("install", ...args).code).toBe(0);
    expect(fs.existsSync(path.join(root, "new/skills/lyceum/SKILL.md"))).toBe(true);
  });

  it("refuses a symlinked skill folder or skills directory, even with --force", () => {
    const real = path.join(root, "real");
    write(path.join(real, "SKILL.md"), "real\n");
    fs.mkdirSync(path.join(home, rel), { recursive: true });
    fs.symlinkSync(real, target());
    const before = [snapshot(home), snapshot(real)];
    for (const op of ["install", "update", "remove"]) expect(run(op, "--force")).toMatchObject({ code: 1, json: { error: { code: "unsafe_target" } } });
    expect([snapshot(home), snapshot(real)]).toEqual(before);

    fs.rmSync(path.join(home, rel), { recursive: true });
    fs.symlinkSync(real, path.join(home, rel));
    expect(run("install", "--force")).toMatchObject({ code: 1, json: { error: { code: "unsafe_target" } } });
    expect(snapshot(real)).toEqual(before[1]);
  });
});

describe("skill installer safety", () => {
  const dest = () => path.join(root, "dest");
  const target = () => path.join(dest(), "lyceum");
  const run = (op: string, ...rest: string[]) => call([op, "--host", "claude", "--dest", dest(), ...rest]);
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

  it.each(["install", "update", "remove"])("refuses %s on another host's installation even with --force", (op) => {
    expect(call(["install", "--host", "codex", "--dest", dest()]).code).toBe(0);
    if (op === "update") release2();
    const before = snapshot(root);
    for (const flags of [[], ["--force"], ["--managed"], ["--dry-run"]]) {
      expect(run(op, ...flags)).toMatchObject({ code: 1, json: { ok: false, error: { code: "foreign_folder" } } });
      expect(snapshot(root)).toEqual(before);
    }
  });

  it.each(["__proto__", ".DS_Store/notes"])("preserves added files named %s", (name) => {
    expect(run("install").code).toBe(0);
    write(path.join(target(), name), "keep");
    expect(run("remove").json.error?.code).toBe("modified_files");
    expect(fs.readFileSync(path.join(target(), name), "utf8")).toBe("keep");
  });

  it("rejects a target containing the Lyceum home even with force", () => {
    const dir = path.join(target(), "config");
    write(path.join(dir, "team.yaml"), "keep");
    expect(call(["remove", "--host", "claude", "--dest", dest(), "--force"], { env: { AGENT_LYCEUM_HOME: dir } }).json.error?.code).toBe("unsafe_target");
    expect(fs.readFileSync(path.join(dir, "team.yaml"), "utf8")).toBe("keep");
  });

  it("rejects a symlink in the recovery slot", () => {
    write(path.join(dest(), WORK, "pid"), String(deadPid()));
    fs.symlinkSync(source, path.join(dest(), WORK, "old"));
    expect(run("update").json.error?.code).toBe("unsafe_target");
    expect(fs.existsSync(target())).toBe(false);
  });

  it("installs the integrated skill from the checkout", () => {
    const from = path.dirname(path.dirname(installer));
    expect(call(["install", "--host", "codex", "--dest", dest()], { from }).code).toBe(0);
    expect(fs.readFileSync(path.join(target(), "SKILL.md"))).toEqual(fs.readFileSync(path.join(from, "SKILL.md")));
  });

  it("reports usage errors with exit 2", () => {
    for (const args of [[], ["install"], ["install", "--host", "cursor"], ["upgrade", "--host", "claude"], ["install", "--host", "claude", "--nope"], ["install", "--host", "claude", "--dest"]]) {
      expect(call(args)).toMatchObject({ code: 2, json: { ok: false, error: { code: "usage" } } });
    }
    expect(snapshot(home)).toEqual({});
  });

  it("force removes a symlink inside the folder without following it", () => {
    run("install");
    const outside = path.join(root, "outside");
    write(path.join(outside, "keep.md"), "keep\n");
    fs.symlinkSync(outside, path.join(target(), "link"));
    expect(run("remove")).toMatchObject({ code: 1, json: { error: { code: "modified_files", candidates: ["link"] } } });
    expect(run("remove", "--force").code).toBe(0);
    expect(fs.readFileSync(path.join(outside, "keep.md"), "utf8")).toBe("keep\n");
  });

  function interceptMove(action: string, watch = target()) {
    const hook = path.join(root, "move.cjs");
    write(hook, `
      const fs = require("node:fs");
      const move = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (from === ${JSON.stringify(watch)}) { ${action} }
        return move(from, to);
      };
    `);
    return { NODE_OPTIONS: `--require="${hook}"` };
  }

  it.each(["update", "remove"])("refuses a note added immediately before the %s move", (op) => {
    expect(run("install").code).toBe(0);
    const before = snapshot(target());
    release2();
    const env = interceptMove('fs.writeFileSync(from + "/note", "keep");');
    const result = call([op, "--host", "claude", "--dest", dest()], { env });
    expect(result).toMatchObject({ code: 1, json: { error: { code: "modified_files" } } });
    expect(fs.readFileSync(path.join(target(), "note"), "utf8")).toBe("keep");
    expect(snapshot(target())).toMatchObject(before);
    expect(run(op).json.error.code).toBe("modified_files");
  });

  it.each([["update", "old"], ["remove", "removed"]])("keeps both copies on repeated recovery after %s", (op, slot) => {
    expect(run("install").code).toBe(0);
    release2();
    const env = interceptMove("move(from, to); process.exit(73);");
    const child = spawnSync(process.execPath, [path.join(source, "scripts/install.mjs"), op, "--host", "claude", "--dest", dest()], { cwd: root, env: cleanEnv(home, env) });
    expect(child.status).toBe(73);
    const backup = path.join(dest(), WORK, slot);
    write(path.join(backup, "keep"), "old");
    write(path.join(target(), "note"), "new");
    const before = snapshot(dest());
    for (const args of [[], [], ["--force"]]) {
      expect(run(op, ...args)).toMatchObject({ code: 1, json: { error: { code: "recovery_conflict", candidates: [target(), backup] } } });
      expect(snapshot(dest())).toEqual(before);
    }
  });

  it("retains an edit to the backup during publication and on retry", () => {
    expect(run("install").code).toBe(0);
    release2();
    const backup = path.join(dest(), WORK, "old");
    const env = interceptMove('move(from, to); fs.writeFileSync(require("node:path").join(from, "../old/keep"), "late"); return;', path.join(dest(), WORK, "new"));
    const result = call(["update", "--host", "claude", "--dest", dest()], { env });
    expect(result.json.error).toMatchObject({ code: "recovery_conflict", candidates: [target(), backup] });
    expect(fs.readFileSync(path.join(backup, "keep"), "utf8")).toBe("late");
    expect(fs.readFileSync(path.join(target(), "VERSION"), "utf8")).toBe("1.0.0\n");
    const before = snapshot(dest());
    expect(run("update").json.error.code).toBe("recovery_conflict");
    expect(snapshot(dest())).toEqual(before);
  });

  it("puts the old version back when an update was killed between its two renames", () => {
    run("install");
    const v1 = snapshot(target());
    write(path.join(dest(), WORK, "pid"), String(deadPid()));
    fs.renameSync(target(), path.join(dest(), WORK, "old"));
    write(path.join(dest(), WORK, "new", "SKILL.md"), "half\n");
    expect(run("status").json.data).toMatchObject({ installed: false, interrupted: true });
    release2();
    expect(run("update")).toMatchObject({ code: 0, json: { data: { from_version: "1.0.0-rc.1", version: "1.0.0" } } });
    expect(snapshot(target())["SKILL.md"]).not.toBe(v1["SKILL.md"]);
    expect(fs.readdirSync(dest())).toEqual(["lyceum"]);
  });

  it.each([
    ["AGENT_LYCEUM_CONFIG_HOME", "mkdirSync"],
    ["AGENT_LYCEUM_DATA_HOME", "writeFileSync"],
  ])("refuses a retargeted %s after acquiring the recovery claim or staging an update", (key, method) => {
    expect(run("install").code).toBe(0);
    release2();
    const work = path.join(dest(), WORK);
    let trigger = path.join(work, "new", MANIFEST);
    let protectedDir = target();
    if (method === "mkdirSync") {
      write(path.join(work, "pid"), String(deadPid()));
      protectedDir = path.join(work, "old");
      fs.renameSync(target(), protectedDir);
      const { dev, ino } = fs.lstatSync(work);
      trigger = `${work}-recover-${dev}-${ino}`;
    }
    const link = path.join(home, "alias");
    fs.mkdirSync(path.join(home, "safe"));
    fs.symlinkSync(path.join(home, "safe"), link);
    const hook = path.join(root, "retarget.cjs");
    write(hook, `
      const fs = require("node:fs");
      const original = fs.${method};
      fs.${method} = (p, ...args) => {
        const result = original(p, ...args);
        if (p === ${JSON.stringify(trigger)}) {
          fs.unlinkSync(${JSON.stringify(link)});
          fs.symlinkSync(${JSON.stringify(protectedDir)}, ${JSON.stringify(link)});
        }
        return result;
      };
    `);
    const before = snapshot(dest());
    const env = {
      AGENT_LYCEUM_CONFIG_HOME: path.join(home, "config"),
      AGENT_LYCEUM_DATA_HOME: path.join(home, "data"),
      [key]: link,
      NODE_OPTIONS: "--require=" + JSON.stringify(hook),
    };
    const result = call(["update", "--host", "claude", "--dest", dest()], { env });
    expect(fs.readlinkSync(link)).toBe(protectedDir);
    expect(result).toMatchObject({ code: 1, json: { error: { code: "unsafe_target" } } });
    expect(snapshot(dest())).toEqual(before);
  });

  it.each(["AGENT_LYCEUM_HOME", "AGENT_LYCEUM_CONFIG_HOME"])("never creates or removes a recovery claim at %s", (key) => {
    const work = path.join(dest(), WORK);
    write(path.join(work, "pid"), String(deadPid()));
    const { dev, ino } = fs.lstatSync(work);
    const claim = `${work}-recover-${dev}-${ino}`;
    const hook = path.join(root, "watch-claim.cjs");
    const log = path.join(root, "claim-operations");
    // A final snapshot alone would miss a transient mkdir/rmdir pair.
    write(hook, `
      const fs = require("node:fs");
      for (const method of ["mkdirSync", "rmdirSync"]) {
        const original = fs[method];
        fs[method] = (p, ...args) => {
          if (p === ${JSON.stringify(claim)}) fs.appendFileSync(${JSON.stringify(log)}, method);
          return original(p, ...args);
        };
      }
    `);
    const before = snapshot(dest());
    const env = {
      AGENT_LYCEUM_CONFIG_HOME: path.join(home, "config"),
      AGENT_LYCEUM_DATA_HOME: path.join(home, "data"),
      [key]: claim,
      NODE_OPTIONS: "--require=" + JSON.stringify(hook),
    };
    const result = call(["install", "--host", "claude", "--dest", dest()], { env });
    expect(fs.existsSync(log)).toBe(false);
    expect(result).toMatchObject({ code: 1, json: { error: { code: "unsafe_target" } } });
    expect(snapshot(dest())).toEqual(before);
  });

  it("does not reap a new owner's swap directory after probing a stale pid", () => {
    expect(run("install").code).toBe(0);
    const work = path.join(dest(), WORK);
    const dead = deadPid();
    write(path.join(work, "pid"), String(dead));
    // Simulate another recovery winning the race immediately after the liveness probe.
    const hook = path.join(root, "swap.cjs");
    write(hook, `
      const fs = require("node:fs");
      const probe = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid !== ${dead} || signal !== 0) return probe(pid, signal);
        const work = ${JSON.stringify(work)};
        fs.renameSync(work, work + "-prior");
        fs.mkdirSync(work);
        fs.writeFileSync(work + "/pid", String(process.ppid));
        fs.mkdirSync(work + "/new");
        fs.writeFileSync(work + "/new/progress", "active");
        throw Object.assign(new Error("gone"), {code:"ESRCH"});
      };
    `);
    const before = snapshot(target());
    const result = call(["update", "--host", "claude", "--dest", dest()], {env:{ NODE_OPTIONS: "--require=" + JSON.stringify(hook) }});
    expect(result.json.error?.code).toBe("install_busy");
    expect(fs.readFileSync(path.join(work, "new/progress"), "utf8")).toBe("active");
    expect(snapshot(target())).toEqual(before);
  });

  it("refuses while another installer is working in the same directory", () => {
    run("install");
    write(path.join(dest(), WORK, "pid"), String(process.pid));
    const before = snapshot(dest());
    expect(run("remove")).toMatchObject({ code: 1, json: { error: { code: "install_busy" } } });
    expect(snapshot(dest())).toEqual(before);
  });

  it("keeps the old version when the new one cannot be written", () => {
    run("install");
    release2();
    const before = snapshot(target());
    fs.chmodSync(dest(), 0o500);
    try {
      expect(run("update")).toMatchObject({ code: 1, json: { error: { code: "io_error" } } });
    } finally {
      fs.chmodSync(dest(), 0o755);
    }
    expect(snapshot(target())).toEqual(before);
  });

  it("refuses an incomplete download and one with a symlink", () => {
    fs.symlinkSync("run.md", path.join(source, "references", "link.md"));
    expect(run("install")).toMatchObject({ code: 1, json: { error: { code: "invalid_source" } } });
    fs.rmSync(path.join(source, "references", "link.md"));
    fs.rmSync(path.join(source, "SKILL.md"));
    expect(run("install")).toMatchObject({ code: 1, json: { error: { code: "invalid_source" } } });
    expect(fs.existsSync(dest())).toBe(false);
  });

  it("records the commit only when the skill folder is committed and clean", () => {
    const repo = path.join(root, "download");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", env: cleanEnv(home) }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "x");
    const head = git("rev-parse", "HEAD");
    expect(run("install").json.data.source_commit).toBe(head);
    fs.appendFileSync(path.join(source, "SKILL.md"), "local\n");
    expect(run("update").json.data.source_commit).toBeNull();
    git("checkout", "-q", ".");
    run("update");
    // An installed copy passes its recorded commit on to another host.
    expect(call(["install", "--host", "codex"], { from: target() }).json.data.source_commit).toBe(head);
  });

  it.each(["absolute", "tilde"])("refuses to install into the Lyceum home (%s)", (form) => {
    const lyceumHome = path.join(home, "lyceum-home");
    write(path.join(lyceumHome, "team.yaml"), "agents: {}\n");
    const before = snapshot(lyceumHome);
    const env = { AGENT_LYCEUM_HOME: form === "tilde" ? "~/lyceum-home" : lyceumHome };
    const r = call(["install", "--host", "claude", "--dest", path.join(lyceumHome, "skills")], { env });
    expect(r).toMatchObject({ code: 1, json: { error: { code: "unsafe_target" } } });
    expect(snapshot(lyceumHome)).toEqual(before);
  });

  it.each([
    ["shared", "shared/out/data"],
    ["shared/out/config", "shared"],
    ["shared", "alias"],
    ["alias/config", "shared"],
    ["shared", "alias/data"],
  ])("refuses overlapping Config %s and Data %s before writing", (config, data) => {
    const shared = path.join(home, "shared");
    const outside = path.join(home, "outside");
    write(path.join(shared, "marker"), "keep");
    write(path.join(outside, "marker"), "keep");
    fs.symlinkSync(outside, path.join(shared, "out"));
    fs.symlinkSync(shared, path.join(home, "alias"));
    const env = {
      AGENT_LYCEUM_CONFIG_HOME: path.join(home, config),
      AGENT_LYCEUM_DATA_HOME: path.join(home, data),
    };
    const before = snapshot(home);
    const result = call(["install", "--host", "claude", "--dest", dest()], { env });
    expect(result).toMatchObject({ code: 1, json: { error: { code: "unsafe_target" } } });
    expect(snapshot(home)).toEqual(before);
    expect(fs.existsSync(dest())).toBe(false);
  });

  it.each(["AGENT_LYCEUM_CONFIG_HOME", "AGENT_LYCEUM_DATA_HOME"])("protects tilde-prefixed %s", (key) => {
    const root = path.join(home, "protected");
    write(path.join(root, "marker"), "unchanged");
    const before = snapshot(root);
    const r = call(["install", "--host", "claude", "--dest", path.join(root, "skills")], { env: { [key]: "~/protected" } });
    expect(r.json.error?.code).toBe("unsafe_target");
    expect(snapshot(root)).toEqual(before);
  });

  it("installs separately without touching a tilde-prefixed legacy Home", () => {
    const legacy = path.join(home, "lyceum-home");
    write(path.join(legacy, "runs", "marker"), "old");
    const before = snapshot(legacy);
    const r = call(["install", "--host", "claude"], { env: { AGENT_LYCEUM_HOME: "~/lyceum-home" } });
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(home, ".claude", "skills", "lyceum", "SKILL.md"))).toBe(true);
    expect(snapshot(legacy)).toEqual(before);
  });

  it("warns that CLAUDE_CONFIG_DIR is not followed", () => {
    const r = call(["install", "--host", "claude"], { env: { CLAUDE_CONFIG_DIR: path.join(root, "cfg") } });
    expect(r.json.data.warnings.join()).toMatch(/CLAUDE_CONFIG_DIR/);
    expect(fs.existsSync(path.join(root, "cfg"))).toBe(false);
  });

  it("leaves v1 Data byte-identical and a completed result readable without a runtime", () => {
    lyceum = makeEnv();
    const env = lyceum;
    const id = "20261225T000000000Z-00000000000000000000000000000001";
    const runDir = path.join(env.home, "projects", "demo", "runs", id);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "task.md"), "Fix login\n");
    fs.writeFileSync(path.join(runDir, "result.md"), "Fixed.\n");
    saveRunState(runDir, { ...newRunState({ run_id: id }), end_reason: "done", outcome: "completed", ended_at: "2026-12-25T00:01:00Z" });
    const cli = (...args: string[]) => {
      const r = spawnSync(process.execPath, ["--import", "tsx", path.join(repoRoot, "src", "cli.ts"), "--home", env.home, ...args], { encoding: "utf8", cwd: repoRoot, env: cleanEnv(home, { PATH: "/usr/bin:/bin", AGENT_LYCEUM_CONFIG_HOME: env.config }) });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    const look = () => [cli("status", "-p", "demo", "--task-id", id, "--json"), cli("resume", id, "-p", "demo")];
    const [status, resumed] = look();
    expect(status!.code).toBe(0);
    expect(status!.out).toContain(id);
    expect(resumed!.code, resumed!.err).toBe(0);
    expect(resumed!.out).toContain("Fixed.");
    const followup = cli("resume", id, "Continue the work", "-p", "demo");
    expect(followup.code).not.toBe(0);
    expect(followup.err).toContain("claude not found on PATH");
    const before = snapshot(env.home);

    const withHome = { env: { AGENT_LYCEUM_HOME: env.home } };
    for (const [host] of HOSTS) {
      for (const op of ["install", "status", "update", "remove"]) expect(call([op, "--host", host], withHome).code).toBe(0);
    }
    expect(snapshot(env.home)).toEqual(before);
    expect(look().map((r) => r.code)).toEqual([0, 0]);
    expect(JSON.parse(look()[0]!.out).run?.run_id ?? look()[0]!.out).toContain(id);
  }, 60_000);
});
