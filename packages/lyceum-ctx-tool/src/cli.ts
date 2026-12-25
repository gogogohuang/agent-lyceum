#!/usr/bin/env node
import { Command, CommanderError, Option } from "commander";
import {
  audit,
  ContextInputError,
  type ContextConfig,
  type ContextRequest,
  get,
  inspect,
  resolve,
  search,
} from "./index.js";
import { contextScopeSchema } from "./config.js";
import { run } from "./run.js";

interface Options {
  config?: string;
  cwd?: string;
  root?: string[];
  rules?: string[];
  memory?: string[];
  environment?: string[];
  scope?: string[];
  format: "json" | "markdown";
  explain?: boolean;
  query?: string;
  maxBytes?: string;
  compact?: boolean;
  loaded?: string[];
  task?: string[];
}

function append(value: string, values: string[] = []): string[] {
  return [...values, value];
}

function pair(raw: string, separator: string, expected: string): [string, string] {
  const index = raw.indexOf(separator);
  if (index < 1 || index === raw.length - 1) throw new ContextInputError(`Expected ${expected}`);
  return [raw.slice(0, index), raw.slice(index + 1)];
}

function scope(value: string) {
  const result = contextScopeSchema.safeParse(value);
  if (!result.success) throw new ContextInputError(`Unknown scope: ${value}`);
  return result.data;
}

function request(opts: Options): ContextRequest {
  const roots = new Map<string, string>();
  const sources: ContextConfig["sources"] = [];
  const explicit = !!(opts.root?.length || opts.rules?.length || opts.memory?.length || opts.environment?.length);
  if (explicit && opts.config) throw new ContextInputError("Use --config or explicit source flags");
  for (const raw of opts.root ?? []) {
    const [id, dir] = pair(raw, "=", "--root id=directory");
    if (roots.has(id)) throw new ContextInputError(`Conflicting root id: ${id}`);
    roots.set(id, dir);
  }
  for (const raw of opts.rules ?? []) {
    const [id, spec] = pair(raw, "=", "--rules id=root:file");
    const [root, file] = pair(spec, ":", "--rules id=root:file");
    sources.push({ id, root, file, kind: "rules", required: true });
  }
  for (const kind of ["memory", "environment"] as const) {
    for (const raw of opts[kind] ?? []) {
      const [id, spec] = pair(raw, "=", `--${kind} id=root[:scope]`);
      const [root, name] = spec.includes(":") ? pair(spec, ":", `--${kind} id=root[:scope]`) : [spec, undefined];
      sources.push({ id, root, scope: name ? scope(name) : "project", kind });
    }
  }
  return {
    cwd: opts.cwd,
    scopes: opts.scope?.length ? opts.scope.map(scope) : undefined,
    config: explicit ? { version: 1, roots: Object.fromEntries(roots), sources } : opts.config,
  };
}

function maxBytes(opts: Options): number | undefined {
  if (opts.maxBytes === undefined) return undefined;
  if (!/^\d+$/.test(opts.maxBytes)) throw new ContextInputError("--max-bytes must be a nonnegative integer");
  return Number(opts.maxBytes);
}

/** `file=sha256`. A missing hash is passed on as empty: it cannot match, so the full rules are delivered with a warning. */
function loaded(values: readonly string[] | undefined) {
  return values?.map((raw) => {
    const at = raw.lastIndexOf("=");
    return at < 0 ? { file: raw, sha256: "" } : { file: raw.slice(0, at), sha256: raw.slice(at + 1) };
  });
}

/** Indented code blocks keep retrieved text literal in the Markdown format. */
function literal(value: string): string {
  // A lone CR ends a line in Markdown too.
  return `    ${value.replace(/\r\n|\r|\n/g, "$&    ")}`;
}

type Brief = ReturnType<typeof resolve>;
type Search = ReturnType<typeof search>;
type Get = ReturnType<typeof get>;
type Inspect = ReturnType<typeof inspect>;
type Audit = ReturnType<typeof audit>;
type Result = Brief | Search | Get | Inspect | Audit;

function auditMarkdown(report: Audit): string {
  const block = (value: unknown) => literal(JSON.stringify(value, null, 2));
  return [
    `### Audit — schema ${report.schemaVersion}, selected by ${report.selectedBy}`,
    ...report.tasks.map((task, index) => `## Task ${index + 1}\n\n${block(task)}`),
    "## Findings",
    ...(report.findings.length ? report.findings.map((finding) => [
      `### ${finding.code} (${finding.certainty})`,
      block({ ...finding, evidence: finding.evidence.map(({ snippet: _, ...location }) => location) }),
      ...finding.evidence.flatMap((item) => item.snippet === undefined ? [] : [literal(item.snippet)]),
    ].join("\n\n")) : ["No findings."]),
    `## Diagnostics\n\n${block(report.diagnostics)}`,
  ].join("\n\n");
}

function markdown(result: Result): string {
  if ("schemaVersion" in result) return auditMarkdown(result);
  if ("items" in result) {
    const sections = result.items.map((item) => {
      const heading = item.classification === "data" ? "Memory reference (data)" : "Context";
      return `### ${heading} — ${item.id}\n\n${literal(item.content)}`;
    });
    for (const { id, origin, bytes, sha256, reason } of result.omitted ?? []) {
      sections.push(`### Already loaded — ${id}\n\n${literal(JSON.stringify({ origin, bytes, sha256, reason }))}`);
    }
    if (result.included) sections.push(`### Selection\n\n${literal(JSON.stringify({
      included: result.included, excluded: result.excluded, providersMs: result.providersMs,
      memorySearchMs: result.memorySearchMs, budget: result.budget,
    }, null, 2))}`);
    return sections.join("\n\n") || "No context selected.";
  }
  if ("matches" in result) {
    return result.matches.map((match) => [
      `### Memory (data) — ${match.source.id}`,
      literal(JSON.stringify({ file: match.file, handle: match.handle, score: match.score, reasons: match.reasons, bytes: match.bytes })),
      literal(match.excerpt),
    ].join("\n\n")).join("\n\n") || "No matching memory.";
  }
  if ("found" in result) {
    return result.found ? `### Memory (data) — ${result.source.id}\n\n${literal(result.content)}` : "Source unavailable.";
  }
  return `### Effective configuration\n\n${literal(JSON.stringify({
    configFile: result.configFile, config: result.config, sources: result.sources, durationMs: result.durationMs,
  }, null, 2))}`;
}

/** What an agent needs to pick a match and read it with get. No excerpt, reasons or source details, no indentation. */
function compact({ matches, diagnostics }: Search): string {
  return JSON.stringify({ matches: matches.map(({ file, score, handle }) => ({ file, score, handle })), diagnostics });
}

function emit(result: Result, format: Options["format"], text?: string) {
  for (const diagnostic of result.diagnostics) {
    process.stderr.write(`[${diagnostic.severity}] ${diagnostic.code} — ${diagnostic.message}\n`);
  }
  process.stdout.write(`${text ?? (format === "json" ? JSON.stringify(result, null, 2) : markdown(result))}\n`);
  if ("found" in result && !result.found) process.exitCode = 4;
  else if (result.diagnostics.some((diagnostic) => diagnostic.severity === "error")) process.exitCode = 3;
}

const program = new Command().name("lyceum-ctx")
  .description("Resolve read-only context and retrieve memory by handle.")
  .option("--cwd <dir>", "base directory, defaults to the current working directory")
  .option("--config <file>", "explicit config file, defaults to .ctx/config.json")
  .option("--root <id=dir>", "authorize a source directory (repeatable)", append, [])
  .option("--rules <id=root:file>", "load a required rules file (repeatable)", append, [])
  .option("--memory <id=root[:scope]>", "authorize memory search and retrieval (repeatable)", append, [])
  .option("--environment <id=root[:scope]>", "include verification environment facts (repeatable)", append, [])
  .option("--scope <scope>", "admit a configured scope (repeatable)", append, [])
  .addOption(new Option("--format <format>", "result format").choices(["json", "markdown"]).default("json"))
  .exitOverride();

program.command("run <task>")
  .description("Start Codex with required AGENTS.md rules for one repo-relative file")
  .action((task: string, _local: Options, cmd: Command) => {
    if (Object.keys(cmd.optsWithGlobals()).some(key => program.getOptionValueSource(key) === "cli")) {
      throw new ContextInputError("run accepts only a task from the current Git root");
    }
    process.exitCode = run(task);
  });

program.command("brief")
  .description("Resolve rules, environment facts and lightweight memory references")
  .option("--query <query>", "find relevant memory references")
  .option("--max-bytes <bytes>", "optional-context byte budget")
  .option("--explain", "report selection decisions and provider timings")
  .option("--loaded <file=sha256>", "omit a rules body you already hold if its content still matches (repeatable)", append)
  .action((local: Options, cmd: Command) => {
    const opts = { ...cmd.optsWithGlobals<Options>(), ...local };
    emit(resolve({ ...request(opts), query: opts.query, maxBytes: maxBytes(opts), explain: opts.explain, loaded: loaded(opts.loaded) }), opts.format);
  });

program.command("search <query>")
  .description("Find relevant memory with stable handles")
  .option("--compact", "print only path, score and handle per match, as one-line JSON")
  .action((query: string, _local: Options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<Options>();
    if (opts.compact && opts.format !== "json") throw new ContextInputError("--compact is JSON only; drop --format markdown");
    const result = search({ ...request(opts), query });
    emit(result, opts.format, opts.compact ? compact(result) : undefined);
  });

program.command("get <handle>")
  .description("Read memory from a configured, authorized source")
  .option("--max-bytes <bytes>", "maximum content bytes to return")
  .action((handle: string, local: Options, cmd: Command) => {
    const opts = { ...cmd.optsWithGlobals<Options>(), ...local };
    emit(get({ ...request(opts), handle, maxBytes: maxBytes(opts) }), opts.format);
  });

program.command("audit")
  .description("Report selected context and problems in the authorized sources, without writing")
  .option("--task <text>", "representative task (repeatable, at least one)", append)
  .option("--max-bytes <bytes>", "optional-context byte budget")
  .action((local: Options, cmd: Command) => {
    const opts = { ...cmd.optsWithGlobals<Options>(), ...local };
    emit(audit({ ...request(opts), tasks: opts.task ?? [], maxBytes: maxBytes(opts) }), opts.format);
  });

program.command("inspect")
  .description("Show effective configuration, source status and diagnostics")
  .action((_local: Options, cmd: Command) => {
    const opts = cmd.optsWithGlobals<Options>();
    emit(inspect(request(opts)), opts.format);
  });

try {
  program.parse();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode === 0 ? 0 : 2;
  else if (error instanceof ContextInputError) {
    process.stderr.write(`[error] invalid_input — ${error.message}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write("[error] internal_error — Context operation failed\n");
    process.exitCode = 1;
  }
}
