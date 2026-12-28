import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";

const root = "skills/lyceum";
export const required = [
  "VERSION", "SKILL.md", "assets/task-template.md",
  ...["auto-update", "epic", "intent", "issue", "query", "cli-bootstrap", "install", "launch", "project", "review", "setup", "status"].map(n => "scripts/" + n + ".mjs"),
  ...["epic", "intent", "issue", "query", "contract", "install", "recovery", "resume", "review", "run", "setup", "status"].map(n => "references/" + n + ".md"),
];

function parse(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) return null;
  const core = match.slice(1, 4);
  const pre = match[4]?.split(".") ?? [];
  if ([...core, ...pre].some(id => /^0\d+$/.test(id))) return null;
  return { value, core, pre };
}

function compare(a, b) {
  for (const key of ["core", "pre"]) {
    const left = a[key], right = b[key];
    if (!left.length || !right.length) return Math.sign(right.length - left.length);
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      const x = left[i], y = right[i];
      if (x === y) continue;
      const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      if (nx !== ny) return nx ? -1 : 1;
      if (nx && x.length !== y.length) return x.length - y.length;
      return x < y ? -1 : 1;
    }
    if (left.length !== right.length) return left.length - right.length;
  }
  return 0;
}

export function increases(current, candidate) {
  const from = parse(current), to = parse(candidate);
  return !!from && !!to && compare(to, from) > 0;
}

function skillVersion(text, source) {
  const version = parse(text.replace(/\r?\n$/, ""));
  const preview = version?.core[0] === "0" && version.core[1] === "1";
  if (!preview && version?.core[0] !== "1") throw Error(source + ": invalid or incompatible skills/lyceum/VERSION");
  return version;
}

function git(...args) {
  const result = spawnSync("git", args, {
    encoding: "utf8", timeout: 15000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0" },
  });
  // Git may skip a broken ref with a warning and still exit successfully.
  if (result.status !== 0 || result.stderr) {
    throw Error("git " + args[0] + " failed: " + (result.error?.message ?? result.stderr.trim()));
  }
  return result.stdout;
}

// Read the working tree directly so untracked additions and raw binary edits count.
function candidateFiles() {
  const files = new Map();
  function walk(path) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) walk(path + "/" + name);
    } else if (stat.isFile()) {
      files.set(path, { bytes: readFileSync(path), mode: stat.mode & 0o100 ? "100755" : "100644" });
    } else {
      throw Error("Expected regular Skill file: " + path);
    }
  }
  if (!lstatSync("skills").isDirectory()) throw Error("Expected skills directory");
  walk(root);
  for (const name of required) {
    if (!files.get(root + "/" + name)?.bytes.length) throw Error("Missing or empty " + root + "/" + name);
  }
  return files;
}

function released(tag, files) {
  const ref = "refs/tags/v" + tag.value + "^{commit}";
  const rows = git("ls-tree", "-rlz", ref, "--", root).split("\0").filter(Boolean);
  if (!rows.length) return null;
  let changed = rows.length !== files.size;
  let version;
  for (const row of rows) {
    const [mode, type, oid, size] = row.slice(0, row.indexOf("\t")).split(/ +/);
    const path = row.slice(row.indexOf("\t") + 1);
    if (!/^100(644|755)$/.test(mode) || type !== "blob" || !/^\d+$/.test(size)) {
      throw Error("Invalid git release entry: " + path);
    }
    if (path === root + "/VERSION") version = skillVersion(git("cat-file", "blob", oid), ref);
    const file = files.get(path);
    if (!file || file.mode !== mode) {
      changed = true;
      continue;
    }
    const digest = createHash(oid.length === 40 ? "sha1" : "sha256")
      .update("blob " + file.bytes.length + "\0").update(file.bytes).digest("hex");
    if (digest !== oid) changed = true;
  }
  if (!version) throw Error(ref + ": missing skills/lyceum/VERSION");
  return { version, changed };
}

// publish-release.sh tags a package.json version commit on top of the verified HEAD.
function matchesRetry(tag, files) {
  const ref = "refs/tags/v" + tag.value + "^{commit}";
  const parents = git("rev-list", "--parents", "-1", ref).trim().split(" ");
  if (parents.length !== 2 || parents[1] !== git("rev-parse", "HEAD").trim()) return false;
  if (git("diff-tree", "--no-commit-id", "--name-only", "-r", ref).trim() !== "package.json") return false;
  const pkg = JSON.parse(git("show", ref + ":package.json"));
  const original = JSON.parse(git("show", "HEAD:package.json"));
  return isDeepStrictEqual(pkg, { ...original, version: tag.value }) && (!files || released(tag, files)?.changed === false);
}

function check() {
  const { values } = parseArgs({
    options: { version: { type: "string", multiple: true }, "dry-run": { type: "boolean", multiple: true } },
  });
  const dry = values["dry-run"]?.length ?? 0;
  if (dry > 1 || (values.version?.length ?? 0) > 1 || (!dry && !values.version)) {
    throw Error("Usage: skill-release.mjs --version VERSION [--dry-run] | --dry-run");
  }
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const current = parse(manifest.version);
  // Legacy bundled releases bind VERSION to a CLI tag. Standalone releases use skill-v tags.
  const standalone = manifest.files?.includes("scripts/resolve-skill.mjs") && !manifest.files.includes(root);
  const npm = values.version ? parse(values.version[0]) : current;
  if (!npm || !current) throw Error("Invalid npm version or package.json version");
  const files = standalone ? null : candidateFiles();
  const skill = files && skillVersion(files.get(root + "/VERSION").bytes.toString(), "candidate");
  if (!dry && !npm.pre.length && skill?.pre.length) throw Error("Cannot publish prerelease Skill to latest");
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") throw Error("Shallow git history");
  git("rev-parse", "--verify", "HEAD^{commit}");
  const tags = git("for-each-ref", "--format=%(refname:strip=2)", "refs/tags/v*")
    .split("\n").map(name => parse(name.slice(1))).filter(Boolean).sort((a, b) => compare(b, a));
  if (values.version && compare(npm, current) <= 0) throw Error("npm version must increase from package.json");
  if (tags[0] && compare(npm, tags[0]) < 0) throw Error("npm version below latest release");
  if (values.version && tags[0] && compare(npm, tags[0]) === 0) {
    if (dry || (tags[1] && compare(npm, tags[1]) === 0) || tags[0].value !== npm.value || !matchesRetry(npm, files)) throw Error("npm version already released or invalid retry");
    tags.shift();
  }
  if (tags[1] && compare(tags[0], tags[1]) === 0) throw Error("Ambiguous npm release tags");
  if (standalone) return;
  const prior = tags[0] && released(tags[0], files);
  if (!prior) return;
  const order = compare(skill, prior.version);
  if (order < 0) throw Error("Skill VERSION decreased from " + prior.version.value);
  if (!order && prior.changed) throw Error("Skill content changed without increasing VERSION from " + prior.version.value);
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) check();
} catch (error) {
  console.error(error.code?.startsWith("ERR_PARSE_ARGS") ? "Usage error: " + error.message : "Skill release: " + error.message);
  process.exitCode = 1;
}
