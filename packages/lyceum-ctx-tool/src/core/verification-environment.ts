import fs from "node:fs";
import path from "node:path";
export const MAX_LOCK_BYTES = 4 * 1024 * 1024;
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];

function lockBytes(file: string): Buffer | undefined {
  try {
    const info = fs.lstatSync(file);
    if (info.isFile() && info.size <= MAX_LOCK_BYTES) return fs.readFileSync(file);
  } catch {
    // Missing or unreadable lockfiles cannot establish a match.
  }
}

function compareLocks(expected?: Buffer, installed?: Buffer) {
  if (!expected || !installed) return "lockfile match unknown";
  return expected.equals(installed) ? "lockfile match" : "lockfile mismatch";
}

function childDirectories(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."))
    .map((entry) => path.join(dir, entry.name)).sort();
}

export interface VerificationFiles {
  directories(dir: string): string[];
  hasFile(file: string): boolean;
  modules(dir: string): string | undefined;
  lockBytes(file: string): Buffer | undefined;
}

const localFiles: VerificationFiles = {
  directories: dir => childDirectories(dir).slice(0, 128),
  hasFile: (file) => fs.existsSync(file),
  modules: (dir) => {
    try {
      if (fs.statSync(dir).isDirectory()) return fs.realpathSync(dir);
    } catch {
      // A broken symlink is also unavailable.
    }
  },
  lockBytes,
};

function packageDirectories(root: string, list: (dir: string) => string[]): string[] {
  const packages = [root, ...list(root)];
  for (const folder of ["packages", "apps", "services"]) {
    const dir = path.join(root, folder);
    if (packages.includes(dir)) packages.push(...list(dir));
  }
  return packages;
}

export function describeVerificationEnvironment(
  dir: string,
  files: VerificationFiles = localFiles,
): { value?: string; truncated: boolean } {
  const root = files === localFiles ? fs.realpathSync(dir) : dir;
  const packages = packageDirectories(root, files.directories.bind(files));

  const descriptions: string[] = [];
  for (const pkg of packages) {
    if (!files.hasFile(path.join(pkg, "package.json"))) continue;
    if (descriptions.length === 6) return { value: descriptions.join(" | "), truncated: true };
    const lockfiles = LOCKFILES.filter((name) => files.hasFile(path.join(pkg, name)));
    const modules = path.join(pkg, "node_modules");
    const dependencyPath = files.modules(modules);
    const expected = dependencyPath && files.lockBytes(path.join(pkg, "pnpm-lock.yaml"));
    const installed = dependencyPath && files.lockBytes(path.join(dependencyPath, ".pnpm", "lock.yaml"));
    const match = compareLocks(expected || undefined, installed || undefined);
    const dependencies = dependencyPath
      ? `node_modules present (${match}${dependencyPath === modules ? "" : `; resolves to ${JSON.stringify(dependencyPath)}`})`
      : "local node_modules missing (check workspace root for shared dependencies)";
    descriptions.push(`${JSON.stringify(path.relative(root, pkg) || ".")}: ${lockfiles.join(", ") || "no local lockfile"}; ${dependencies}`);
  }
  return { value: descriptions.length ? descriptions.join(" | ") : undefined, truncated: false };
}

export interface DependencyFinding {
  status: "available" | "missing" | "unknown";
  packagePath: string;
  reason: string;
  installDir?: string;
}

// Never interpret shell syntax or include command arguments in diagnostics.
function executable(script: unknown): string | undefined {
  if (typeof script !== "string") return;
  return /^([a-zA-Z0-9_][\w.-]*)(?:[ \t]+[\w./:@=-]+)*$/.exec(script.trim())?.[1];
}

// The local bin directory cannot establish availability of a runtime, shell builtin or wrapper.
const wrappers = new Set([
  "node", "npm", "pnpm", "yarn", "bun", "npx", "sh", "bash", "echo", "true", "false", "git",
  "cd", "export", "exec", "env", "command", "exit", "set", "source", "test", "make", "python", "python3",
]);

const scriptCommand = /^(?:npm|pnpm|yarn|bun)(?: (?:--prefix|--dir|-C) ([\w./-]+))? (?:run )?([\w:-]+)$/;

// These commands can precede a consumer without preparing its dependencies.
const passiveCommand = /^(cd|cat|echo|printf|test|\[|true|false|logger|grep|git|pwd|set|export|rm|:|fi|done|\})$/;
const versionFlag = /^(-v|--version|--help|-h)$/;
const shellName = /^(?:ba|da|z|k)?sh$/;

function commandPosition(words: string[], cwd: string) {
  // Strip known prefixes to retain local tool checks and directory options.
  let start = 0;
  let dir = cwd;
  while (start < words.length) {
    const head = words[start]!;
    if (/^(?:if|then|else|elif|do|while|until|!|\{|[A-Za-z_]\w*=.*)$/.test(head)) {
      start++;
      continue;
    }
    const launcher = path.basename(head);
    if (!/^(exec|command|env|corepack|time|nice|nohup)$/.test(launcher)) break;
    start++;
    while (words[start]?.startsWith("-")) {
      const flag = words[start++]!;
      if (flag === "--") break;
      if (launcher === "env" && /^(?:-C|--chdir)(?:=|$)/.test(flag)) {
        dir = path.resolve(dir, literal(flag.split("=")[1] ?? words[start++] ?? "."));
      } else if ((launcher === "env" && /^(-u|--unset)$/.test(flag)) ||
        (launcher === "time" && /^(-o|--output|-f|--format)$/.test(flag)) ||
        (launcher === "nice" && /^(-n|--adjustment)$/.test(flag)) ||
        (launcher === "exec" && flag === "-a")) {
        start++;
      }
    }
  }
  // Only look through known launchers. Other programs may take command
  // names as data, or perform arbitrary setup themselves.
  const launcher = path.basename(words[start] ?? "");
  const wrapped = /^(sudo|timeout|npx)$/.test(launcher);
  for (let i = start; i < words.length; i++) {
    if (i > start && !wrapped) break;
    const word = words[i]!;
    if (i > start && (/^['"-]/.test(word) || word.includes("="))) continue;
    const name = path.basename(literal(word)).replace(/^(npm|pnpm|yarn|bun)@.+$/, "$1");
    if (passiveCommand.test(name)) return { cwd: dir, name, args: words.slice(i + 1) };
    if (/^(npm|pnpm|yarn|bun|ln|cp|mv)$/.test(name) || shellName.test(name)) {
      return { cwd: dir, name, args: words.slice(i + 1) };
    }
  }
  const [name, ...args] = words.slice(start);
  return { cwd: dir, name, args };
}

// Only command positions matter here. Keep quoted/escaped text in its word,
// so a separator in an argument cannot introduce an apparent installation.
function* commandSteps(command: string, base: string) {
  const stack: string[] = [];
  let cwd = base;
  let words: string[] = [];
  // Substitutions stay opaque within their operand. Redirection targets
  // are not verbs (notably for a bare yarn invocation).
  const tokens = /#[^\n]*|(?:&>>?|\d*(?:>>?|<)(?:&\d+)?)|[;&|\n()]|(?:\$\([^()]*\)|[^\s;&|()<>'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g;
  let redirect = false;
  for (const [token] of (command.replace(/\\\r?\n/g, "") + "\n").matchAll(tokens)) {
    if (token.startsWith("#")) continue;
    if (/^(?:&|\d*)[<>]/.test(token)) {
      redirect = !/\d$/.test(token);
      continue;
    }
    if (!/^[;&|\n()]$/.test(token)) {
      if (!redirect) words.push(token);
      redirect = false;
      continue;
    }
    redirect = false;
    const { cwd: dir, name, args } = commandPosition(words, cwd);
    if (name === "cd" && args[0]) cwd = path.resolve(cwd, literal(args[0]));
    else if (name) yield { cwd: dir, name, args };
    words = [];
    if (token === "(") stack.push(cwd);
    if (token === ")") cwd = stack.pop() ?? base;
  }
}

function literal(word: string) {
  return word.replace(/^(['"])(.*)\1$/, "$2");
}

// Directory options apply on either side of the verb. Stop at the argument
// delimiter: forwarded script arguments do not configure the package manager.
function managerInvocation(name: string, args: string[]) {
  if (!/^(npm|pnpm|bun|yarn)$/.test(name)) return;
  let prefix: string | undefined;
  const positionals: string[] = [];
  const installVerb = /^(ci|clean-install|install-clean|isntall|install|i|in|add|link|up|update|upgrade|install-test|it|install-ci-test|cit)$/;
  let possibleInstall = false;
  let hooks = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--ignore-scripts" || arg === "--ignore-scripts=true") hooks = false;
    const option = /^(?:--prefix|--dir|--cwd|-C)(?:=(.*))?$/.exec(arg);
    if (option) prefix = literal(option[1] ?? args[++i] ?? "");
    else if (/^(?:--filter|-F|--registry|--cache|--loglevel)$/.test(arg) ||
      (name === "npm" && (arg === "--workspace" || arg === "-w"))) i++;
    else if (!arg.startsWith("-")) positionals.push(literal(arg));
    else if (!positionals.length && !arg.includes("=") && !/^(--silent|-s|-r|-w|--recursive|--verbose|--ignore-scripts)$/.test(arg)) {
      // An unfamiliar leading option can take one value or none. Preserve
      // possible install verbs, but never search past a definite verb.
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        const word = literal(next);
        if (installVerb.test(word)) possibleInstall = true;
        if (!/^(run|run-script|test|t|exec|start)$/.test(word)) i++;
      }
    }
  }
  const [verb, script] = positionals;
  const install = possibleInstall || installVerb.test(verb ?? "");
  const passive = verb ? /^(ls|list|help|root|prefix|view|info|why)$/.test(verb) : args.some(a => versionFlag.test(a));
  const run = verb === "run" || verb === "run-script";
  const key = run ? script : name === "npm" && verb === "t" ? "test" : verb;
  return { prefix, install, passive, hooks, key, consumer: run || /^(test|t|start)$/.test(verb ?? "") };
}

// A directory operand receives the source basename. We only need to
// consider destinations that could contain the package being checked.
function moduleDestination(cwd: string, args: string[]) {
  const operands: string[] = [];
  let directory: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-t" || arg === "--target-directory") directory = literal(args[++i] ?? ".");
    else if (arg.startsWith("--target-directory=")) directory = literal(arg.slice(arg.indexOf("=") + 1));
    else if (arg.startsWith("-t")) directory = literal(arg.slice(2));
    else if (!arg.startsWith("-")) operands.push(literal(arg));
  }
  const dest = directory ?? (operands.length > 1 ? operands.pop()! : ".");
  const target = path.resolve(cwd, dest);
  if (path.basename(target) === "node_modules") return path.dirname(target);
  const dynamic = /[$\x60]/;
  if (dynamic.test(dest) || operands.some(source => dynamic.test(source) || path.basename(source) === "node_modules")) {
    return target;
  }
  return undefined;
}

// Only the state before the first possible dependency change is observable.
// Bound script traversal even for cyclic or branching package scripts.
function beforeSetup(
  root: string, pkg: string, commands: readonly string[], localTool: (bin: string, cwd: string) => boolean,
  scriptAt: (dir: string, key: string) => unknown,
) {
  const uncertainSetup = "cannot confirm dependencies after verification setup";
  let remaining = 32;
  function inspect(base: string, list: readonly string[], depth: number): { checks: string[]; setup?: string } {
    const checks: string[] = [];
    for (const command of list) {
      const consumers: string[] = [];
      for (const { cwd, name, args } of commandSteps(command, base)) {
        // Substitution can run before the command, even in a double-quoted argument.
        if (args.some(arg => /\$\(|\x60/.test(arg.replace(/'[^']*'/g, ""))) &&
          (pkg === cwd || pkg.startsWith(cwd + path.sep))) {
          return { checks: checks.concat(consumers), setup: uncertainSetup };
        }
        // Only a shell command argument is code. Reuse the script budget
        // and ordering without evaluating substitutions or reading files.
        if (shellName.test(name)) {
          const index = args.findIndex(arg => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
          const payload = index >= 0 && args[index + 1];
          if (payload) {
            if (depth >= 8 || --remaining < 0) return { checks: checks.concat(consumers), setup: uncertainSetup };
            const inner = inspect(cwd, [literal(payload)], depth + 1);
            consumers.push(...inner.checks);
            if (inner.setup) return { checks: checks.concat(consumers), setup: inner.setup };
            continue;
          }
        }
        const manager = managerInvocation(name, args);
        const prefix = manager?.prefix;
        const target = path.resolve(cwd, prefix ?? ".");
        const key = manager?.key;
        const script = key && scriptAt(target, key);
        const step = [name, ...args].join(" ");
        // Recognizing dependency use does not require parsing the arguments.
        // scriptBins still requires a simple script for a binary diagnostic.
        const bin = executable(name);
        const consumer = manager
          ? manager.consumer || typeof script === "string"
          : bin && !wrappers.has(bin) && localTool(bin, cwd);

        // Unknown verbs (including aliases and launchers) and opaque programs
        // can change the snapshot. Only retain checks already reached.
        const passive = manager ? manager.passive : passiveCommand.test(name) ||
          (name === "node" && versionFlag.test(args[0] ?? "")) || (name === "cargo" && args[0] === "test");
        if (manager?.install || (!consumer && !passive)) {
          const setup = /^(ln|cp|mv)$/.test(name) ? moduleDestination(cwd, args) : target;
          if (setup && (pkg === setup || pkg.startsWith(setup + path.sep) || /[$\x60*?]/.test(setup))) {
            const reason = manager ? uncertainSetup : /[;&|\n()]/.test(command)
              ? "cannot confirm verification script" : "cannot confirm verification setup or tool on PATH";
            return { checks: checks.concat(consumers), setup: reason };
          }
          continue;
        }

        if (typeof script === "string") {
          if (depth >= 8 || --remaining < 0) return { checks: checks.concat(consumers), setup: uncertainSetup };
          const lifecycle = manager?.hooks
            ? [scriptAt(target, "pre" + key), script, scriptAt(target, "post" + key)]
            : [script];
          const nested = inspect(target, lifecycle.filter((body): body is string => typeof body === "string"), depth + 1);
          // A known script contributes only its actual consumers. In particular,
          // output before a post hook does not establish dependency use.
          consumers.push(...nested.checks);
          if (nested.setup) return { checks: checks.concat(consumers), setup: nested.setup };
          continue;
        }
        if ((prefix || cwd !== root) && target !== pkg) continue;
        if (consumer) {
          consumers.push(manager && key && /^[\w:-]+$/.test(key) ? name + " run " + key : step);
        }
      }
      // Without a setup boundary, keep compound scripts opaque to executable lookup.
      if (consumers.length && /[;&|\n()]/.test(command)) checks.push(command);
      else checks.push(...consumers);
    }
    return { checks };
  }
  return inspect(root, commands, 0);
}

function scriptBins(root: string, pkg: string, scripts: Record<string, unknown>, commands: readonly string[]) {
  const bins = new Set<string>();
  let unknown = false;
  for (const command of commands) {
    const match = scriptCommand.exec(command.trim());
    if (match?.[1] && path.resolve(root, match[1]) !== pkg) continue;
    const key = match?.[2];
    if (key && pkg !== root && !match?.[1] && !Object.hasOwn(scripts, key)) continue;
    const bin = executable(key ? scripts[key] : command);
    if (!bin || wrappers.has(bin)) unknown = true;
    else bins.add(bin);
  }
  return { bins, unknown };
}

function ancestors(pkg: string, root: string): string[] {
  const dirs = [pkg];
  while (pkg !== root) {
    pkg = path.dirname(pkg);
    dirs.push(pkg);
  }
  return dirs;
}

// A same-name library alone does not establish that the command is a local CLI.
function declaresBinary(installed: string[], name: string, provider = name): boolean {
  for (const dir of installed) {
    const file = path.join(dir, "node_modules", provider, "package.json");
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = lockBytes(file);
    if (!bytes) return false;
    const bin = JSON.parse(bytes.toString("utf8"))?.bin;
    return typeof bin === "string" || typeof bin?.[name] === "string";
  }
  return false;
}

function hasProvider(bin: string, dirs: string[], installed: string[], required: Set<string>) {
  const provider = bin === "tsc" ? "typescript" : bin === "eslint" ? "eslint" : undefined;
  if (bin === "biome" && required.has("@biomejs/biome")) return declaresBinary(installed, bin, "@biomejs/biome");
  if (!provider) return required.has(bin) && declaresBinary(installed, bin);
  if (required.has(provider) || installed.some(dir =>
    fs.statSync(path.join(dir, "node_modules", provider, "package.json"), { throwIfNoEntry: false })?.isFile())) return true;
  return dirs.slice(1).some(dir => {
    const bytes = lockBytes(path.join(dir, "package.json"));
    if (!bytes) return false;
    const data = JSON.parse(bytes.toString("utf8"));
    return !Object.hasOwn(data?.optionalDependencies ?? {}, provider) &&
      [data?.dependencies, data?.devDependencies].some(list => typeof list?.[provider] === "string");
  });
}

function hasExecutable(dir: string, name: string): boolean {
  const file = path.join(dir, "node_modules", ".bin", name);
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EACCES") return false;
    throw error;
  }
}

export function scanVerificationEnvironment(dir: string, commands: readonly string[]): DependencyFinding[] {
  const findings: DependencyFinding[] = [];
  const root = path.resolve(dir);
  const relative = (pkg: string) => path.relative(root, pkg) || ".";
  const unknown = (pkg: string, reason: string) => findings.push({ packagePath: relative(pkg), status: "unknown", reason });
  let packages: string[];
  try {
    packages = packageDirectories(root, folder => {
      const children = childDirectories(folder);
      if (children.length > 128) unknown(folder, "directory scan truncated");
      return children.slice(0, 128);
    });
  } catch {
    unknown(root, "cannot list packages");
    return findings;
  }

  // Many packages can share one pair of multi-megabyte lockfiles.
  const locks = new Map<string, ReturnType<typeof compareLocks>>();
  const manifests = new Map<string, {
    scripts?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
    optionalDependencies?: Record<string, unknown>;
  }>();
  // A script in a later package can prepare an earlier one. Only read
  // manifests in the discovered tree, never arbitrary command paths.
  function scriptAt(target: string, key: string) {
    if (!manifests.has(target) && packages.includes(target)) {
      const bytes = lockBytes(path.join(target, "package.json"));
      manifests.set(target, bytes ? JSON.parse(bytes.toString("utf8")) ?? {} : {});
    }
    return manifests.get(target)?.scripts?.[key];
  }
  for (const pkg of packages) {
    try {
      const manifest = path.join(pkg, "package.json");
      if (!fs.lstatSync(manifest, { throwIfNoEntry: false })) continue;
      const bytes = lockBytes(manifest);
      if (!bytes) {
        unknown(pkg, "cannot read package.json");
        continue;
      }
      const data = JSON.parse(bytes.toString("utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        unknown(pkg, "invalid package.json");
        continue;
      }
      const dirs = ancestors(pkg, root);
      // npm also adds ancestor bins when the registered project is a workspace subdirectory.
      // Keep lock discovery and all reported paths relative to the verification directory.
      const lookup = ancestors(pkg, path.parse(root).root);
      // Resolving Yarn Plug'n'Play would require loading project code.
      if (lookup.some(d => fs.statSync(path.join(d, ".pnp.cjs"), { throwIfNoEntry: false })?.isFile())) {
        unknown(pkg, "cannot confirm Yarn Plug'n'Play dependencies");
        continue;
      }
      const installed = lookup.filter(d => fs.statSync(path.join(d, "node_modules"), { throwIfNoEntry: false })?.isDirectory());
      const lockDir = dirs.find(d => LOCKFILES.some(name => fs.existsSync(path.join(d, name))));
      const packagePath = relative(pkg);
      let installDir = packagePath;
      const missing = (reason: string) => findings.push({ packagePath, installDir, status: "missing", reason });
      const start = findings.length;
      // A matching lock and a local node_modules can still describe a partial install.
      const required = new Set<string>();
      for (const list of [data.dependencies, data.devDependencies]) {
        if (list === undefined) continue;
        if (!list || typeof list !== "object" || Array.isArray(list)) {
          unknown(pkg, "cannot confirm dependency list");
          continue;
        }
        for (const [name, spec] of Object.entries(list)) {
          if (Object.hasOwn(data.optionalDependencies ?? {}, name)) continue;
          if (typeof spec !== "string" || !/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)) {
            unknown(pkg, "cannot confirm dependency name");
          } else {
            required.add(name);
          }
        }
      }
      // A declared package matching the command is evidence of dependency use.
      // Reporting a missing executable still requires provider metadata below.
      manifests.set(pkg, data);
      const localTool = (bin: string, cwd: string) => {
        // The calling script can belong to a different package from the one being checked.
        const caller = manifests.get(cwd);
        const provider = bin === "biome" ? "@biomejs/biome" : bin === "tsc" ? "typescript" : bin;
        const declared = [bin, provider].some(name => required.has(name) ||
          (!Object.hasOwn(caller?.optionalDependencies ?? {}, name) &&
            [caller?.dependencies, caller?.devDependencies].some(list => typeof list?.[name] === "string")));
        return declared || installed.some(d => hasExecutable(d, bin)) ||
          hasProvider(bin, dirs, installed, required);
      };
      const { checks, setup } = beforeSetup(root, pkg, commands, localTool, scriptAt);
      if (setup) unknown(pkg, setup);
      if (!checks.length) {
        if (!setup) unknown(pkg, "cannot confirm verification target or tool on PATH");
        continue;
      }
      const { bins, unknown: uncertain } = scriptBins(root, pkg, data.scripts ?? {}, checks);
      if (uncertain) unknown(pkg, "cannot confirm verification script");
      // A parent lock alone does not make an independent child a workspace.
      // Suggest the shared installation only when it actually supplies dependencies.
      if (lockDir && lockDir !== pkg && !installed.includes(pkg) && [...required].some(name =>
        fs.statSync(path.join(lockDir, "node_modules", name, "package.json"), { throwIfNoEntry: false })?.isFile())) {
        installDir = relative(lockDir);
      }
      if (!installed.length && required.size) missing("node_modules missing");
      if (installed.length) {
        const absent = [...required].filter(name => !installed.some(d =>
          fs.statSync(path.join(d, "node_modules", name, "package.json"), { throwIfNoEntry: false })?.isFile()));
        if (absent.length) missing(`missing dependencies: ${absent.join(", ")}`);
      }
      for (const bin of bins) {
        if (installed.some(d => hasExecutable(d, bin))) continue;
        // Only diagnose project tools. Other commands may be supplied by the verification PATH.
        if (hasProvider(bin, dirs, installed, required)) {
          missing(`node_modules/.bin/${bin} missing or not executable`);
        } else {
          unknown(pkg, `cannot confirm ${bin} on PATH`);
        }
      }
      let match: ReturnType<typeof compareLocks> | undefined = lockDir ? locks.get(lockDir) : undefined;
      if (lockDir && !match) {
        const expected = lockBytes(path.join(lockDir, "pnpm-lock.yaml"));
        const actual = lockBytes(path.join(lockDir, "node_modules", ".pnpm", "lock.yaml"));
        match = expected?.length && actual?.length ? compareLocks(expected, actual) : "lockfile match unknown";
        locks.set(lockDir, match);
      }
      if (!match || match === "lockfile match unknown") unknown(pkg, "lockfile match unknown");
      else if (match === "lockfile mismatch") missing("pnpm-lock.yaml lockfile mismatch");
      if (!setup && start === findings.length) findings.push({ packagePath, status: "available", reason: "lockfile match and checks passed" });
    } catch {
      unknown(pkg, "cannot inspect package");
    }
  }
  if (!findings.length) unknown(root, "no package.json found");
  return findings;
}
