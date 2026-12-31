// Shared by the installed Skill and Core. No package or runtime dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function canonical(value) {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed()) return null;
  const path = value.replace(/^\.\//, "").normalize("NFC");
  if (/[\\:\x00-\x1f\x7f]/u.test(path) || path.split("/").some((s) => !s || /[. ]$/.test(s) || /^\.git$/i.test(s)))
    return null;
  return path;
}

const fold = (s) => s.toUpperCase().normalize("NFC");

// Match whole components only. '*' cannot cross '/', '**' spans zero or more
// components. Avoid regex backtracking and implicit dotfile/negation rules.
function matches(parts, names, wildcard) {
  let i = 0,
    j = 0,
    star = -1,
    retry = 0;
  while (j < names.length) {
    if (parts[i] === wildcard) {
      star = i++;
      retry = j;
    } else if (
      i < parts.length &&
      (wildcard === "*" ? parts[i] === names[j] || parts[i] === "?" : matches([...parts[i]], [...names[j]], "*"))
    ) {
      i++;
      j++;
    } else if (star !== -1) {
      i = star + 1;
      j = ++retry;
    } else return false;
  }
  while (parts[i] === wildcard) i++;
  return i === parts.length;
}

function compile(rule, exclude, legacy) {
  const value = canonical(rule?.value);
  if (!value) return null;
  const pattern = exclude ? fold(value) : value;
  const { kind } = rule;
  if (kind === "glob") {
    if (
      !/[*?]/.test(pattern) ||
      /[\[\]{}()!]/.test(pattern) ||
      pattern.split("/").some((s) => s !== "**" && s.includes("**"))
    )
      return null;
    const parts = pattern.split("/");
    const raw = value.split("/");
    return (path) => matches(parts, path.split("/"), "**") || (exclude && matches(raw, path.split("/"), "**"));
  }
  if (!(kind === "literal" || kind === "directory" || (legacy && kind === "legacy")) || /[*?]/.test(pattern))
    return null;
  return (path) =>
    ((exclude || kind !== "directory") && path === pattern) || (kind !== "literal" && path.startsWith(pattern + "/"));
}

export function scopeMatcher(paths, excludes, legacy = false) {
  if (!Array.isArray(paths) || !paths.length || !Array.isArray(excludes)) return null;
  const allow = Array.from(paths, (p) => compile(p, false, legacy));
  const deny = Array.from(excludes, (p) => compile(p, true, legacy));
  if (allow.includes(null) || deny.includes(null)) return null;
  const keys = [...paths, ...excludes].map((p) => fold(canonical(p.value)));
  if (new Set(keys).size !== keys.length) return null;
  // Reject a concrete grant rooted inside an excluded subtree. A partially
  // overlapping directory/glob still requires per-file checks at execution.
  const denied = (path) => deny.some((test) => test(path) || test(fold(path)));
  if (
    !legacy &&
    paths.some((rule) => {
      const prefix = [];
      for (const part of canonical(rule.value).split("/")) {
        if (/[*?]/.test(part)) break;
        prefix.push(part);
      }
      return prefix.length && denied(prefix.join("/"));
    })
  )
    return null;
  return (value) => {
    const path = canonical(value);
    return !!path && !denied(path) && allow.some((test) => test(path));
  };
}

export function deliveryMatcher(intent) {
  const { allow, exclude, contract } = intent;
  if (contract === undefined) {
    const legacy = (value) => ({ value, kind: /[*?]/.test(value) ? "glob" : "legacy" });
    // Legacy grants were file/directory names. Never widen them into globs.
    if (allow.some((v) => /[*?]/.test(v)) || [...allow, ...exclude].some((v) => /[{}()!]/.test(v))) return null;
    return scopeMatcher(allow.map(legacy), exclude.map(legacy), true);
  }
  const rules = contract?.paths;
  const values = [...allow, ...exclude];
  if (
    contract?.version !== 1 ||
    typeof contract.readOnly !== "boolean" ||
    !Array.isArray(rules) ||
    rules.length !== values.length ||
    new Set(rules.map((p) => p?.id)).size !== values.length ||
    rules.some((p) => typeof p?.id !== "string" || !p.id.trim() || !intent.sources.includes(p.sourceId)) ||
    new Set(rules.map((p) => p?.value)).size !== values.length ||
    rules.some((p) => !values.includes(p?.value) || !["literal", "directory", "glob"].includes(p.kind))
  )
    return null;
  if (contract.readOnly) return () => false;
  return scopeMatcher(
    rules.filter((p) => allow.includes(p.value)),
    rules.filter((p) => exclude.includes(p.value)),
  );
}

// Inspect each existing ancestor, including dangling links. A missing suffix
// is valid for a new or removed file. Do not follow filesystem aliases.
export function safePath(root, value, kind = "literal") {
  const path = canonical(value);
  if (!path) return false;
  try {
    if (!lstatSync(root).isDirectory()) return false;
    const parts = path.split("/");
    let parent = root;
    for (const [i, part] of parts.entries()) {
      if (kind === "glob" && /[*?]/.test(part)) return true;
      const names = readdirSync(parent).filter((name) => fold(name) === fold(part));
      if (names.length > 1 || names.some((name) => name.normalize("NFC") !== part)) return false;
      parent = join(parent, names[0] ?? part);
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (!stat) return !names.length;
      if (!names.length) return false;
      const file = i === parts.length - 1 && kind === "literal";
      if (file ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Enumerate files inside ignored directories. Never read their contents or
// follow symlinks. Persist only a digest, including metadata for in-place edits.
export function ignoredSnapshot(git) {
  const files = git(["ls-files", "--others", "--ignored", "--exclude-standard", "--full-name", "-z", "--", ":/"]);
  if (!files) return "empty";
  if (!files.endsWith("\0") || files.includes("\ufffd")) throw Error("Incomplete ignored paths");
  const root = git(["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
  const hash = createHash("sha256");
  for (const file of files.slice(0, -1).split("\0")) {
    const st = lstatSync(join(root, file), { bigint: true });
    hash.update(JSON.stringify([file, String(st.ino), String(st.mode), String(st.size), String(st.ctimeNs), String(st.mtimeNs)]));
  }
  return hash.digest("hex");
}

export function checkWorkspace(git, base, baseline = "empty") {
  if (!base || !baseline) return "unknown";
  try {
    if (git(["rev-parse", "HEAD"]).trim() !== base ||
        git(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])) return "changed";
    return ignoredSnapshot(git) === baseline ? "clean" : "changed";
  } catch {
    return "unknown";
  }
}

function hostGit(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return (args) =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      execFileSync("git", ["--no-replace-objects", ...args], {
        cwd,
        env,
        timeout: 20000,
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
}

export function hostSnapshot(cwd) {
  return ignoredSnapshot(hostGit(cwd));
}

export function committedChanges(cwd, base, head, readOnly = false, baseline) {
  const reader = hostGit(cwd);
  const git = (...args) => reader(args);
  for (const rev of [base, head]) {
    if (
      typeof rev !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(rev) ||
      git("cat-file", "-t", rev).trim() !== "commit"
    )
      throw Error("Invalid revision");
  }
  const root = git("rev-parse", "--show-toplevel").replace(/\n$/, "");
  const fields = git(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    "--ignore-submodules=none",
    "--raw",
    "-z",
    base,
    head,
    "--",
  ).split("\0");
  if (fields.pop() !== "" || fields.length % 2) throw Error("Incomplete diff");
  const paths = [],
    unsafe = new Set();
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1];
    paths.push(path);
    // No rename detection: both deleted and added names must be covered.
    if (!/^:(000000|100644|100755) (000000|100644|100755) /.test(fields[i]) || !safePath(root, path)) unsafe.add(path);
  }
  const workspace = readOnly ? checkWorkspace(reader, base, baseline) : undefined;
  return { paths, unsafe, ...(workspace ? { workspace } : {}) };
}
