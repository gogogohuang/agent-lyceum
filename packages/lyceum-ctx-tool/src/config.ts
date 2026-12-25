import fs from "node:fs";
import path from "node:path";
import type { ContextDiagnostic } from "./core.js";
import { z } from "zod";
import { runDarwinAuthorizedOperation } from "./core/memory-retrieval-darwin.js";
import { type AuthorizedRequest, runPinnedOperation } from "./core/memory-retrieval-fs.js";
import { trimPartialUtf8 } from "./core/utf8.js";

export const DEFAULT_OPTIONAL_BYTES = 8000;
export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const contextScopeSchema = z.enum(["global", "project", "task", "shared-global", "shared-project"]);
export const byteLimitSchema = z.number().int().min(0).max(MAX_FILE_BYTES);
const directory = z.string().min(1).max(4096).refine((value) => !value.includes("\0"), "Invalid root path");

export function relativeComponents(file: string): string[] | undefined {
  const components = file.split("/");
  if (Buffer.byteLength(file) > 4096 || /[\\:]/.test(file) ||
      Array.from(file).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return undefined;
  if (components.some((part) => !part || part === "." || part === "..")) return undefined;
  return components;
}

const source = z.strictObject({
  id: identifier,
  root: identifier,
  scope: contextScopeSchema.default("project"),
  priority: z.number().int().min(-1_000_000).max(1_000_000).default(0),
  required: z.boolean().default(false),
});
export const contextConfigSchema = z.strictObject({
  version: z.literal(1),
  roots: z.record(identifier, directory),
  sources: z.array(z.discriminatedUnion("kind", [
    source.extend({ kind: z.literal("rules"), file: z.string().refine(relativeComponents, "Use a relative path inside the root") }),
    source.extend({ kind: z.literal("environment") }),
    source.extend({ kind: z.literal("memory"), required: z.literal(false).default(false) }),
  ])).max(64),
  budget: byteLimitSchema.default(DEFAULT_OPTIONAL_BYTES),
}).superRefine((config, ctx) => {
  const ids = new Set<string>();
  for (const [i, source] of config.sources.entries()) {
    if (ids.has(source.id)) ctx.addIssue({ code: "custom", path: ["sources", i, "id"], message: "Duplicate source id" });
    if (!Object.hasOwn(config.roots, source.root)) {
      ctx.addIssue({ code: "custom", path: ["sources", i, "root"], message: "Unknown root id" });
    }
    ids.add(source.id);
  }
});

export type ContextConfig = z.input<typeof contextConfigSchema>;
export type EffectiveContextConfig = z.output<typeof contextConfigSchema>;
export type ContextScope = z.infer<typeof contextScopeSchema>;
export type ContextSourceConfig = EffectiveContextConfig["sources"][number];

export interface ContextRequest {
  cwd?: string;
  /** Inline configuration, a file relative to cwd, or false to disable the default file. */
  config?: ContextConfig | string | false;
  /** Limits the configured scopes for this call. */
  scopes?: readonly ContextScope[];
}

export class ContextInputError extends Error {
  override name = "ContextInputError";
}

export function authorizedOperation(request: AuthorizedRequest) {
  return process.platform === "darwin" ? runDarwinAuthorizedOperation(request) : runPinnedOperation(request);
}

const RULE_FILES = [
  ["agents", "AGENTS.md"], ["claude", "CLAUDE.md"], ["gemini", "GEMINI.md"],
  ["cursor", ".cursorrules"], ["copilot", ".github/copilot-instructions.md"],
] as const;
const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "coverage", "vendor", "target",
  "Library", "Applications", "Pictures", "Movies", "Music", "Public", "Downloads", // typical home directory
]);
/** Hidden directories are skipped except the ones that conventionally hold memory. */
const HIDDEN_ALLOWED = new Set([".memory", ".claude"]);
const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_ENTRIES = 2000;
const MAX_DIR_ENTRIES = 500; // one huge directory must not starve the rest of the scan
const MAX_MEMORY_SOURCES = 8;

type Notes = { code: string; severity: "warning"; message: string }[];

/** Plain scan of one directory: regular .md files and subdirectories. Symlinks are never followed. Stops at `budget` entries. */
function listDir(dir: string, budget: number): { files: string[]; dirs: string[]; read: number; capped: boolean } {
  const files: string[] = [];
  const dirs: string[] = [];
  let read = 0;
  let capped = false;
  try {
    const handle = fs.opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (read >= budget) { capped = true; break; }
        read += 1;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          const hidden = entry.name.startsWith(".") && !HIDDEN_ALLOWED.has(entry.name);
          if (!hidden && !SKIP_DIRS.has(entry.name)) dirs.push(entry.name);
        }
        else if (entry.isFile() && entry.name.endsWith(".md")) files.push(entry.name);
      }
    } finally { handle.closeSync(); }
  } catch { /* unreadable directories are simply not discovered */ }
  return { files: files.sort(), dirs: dirs.sort(), read, capped };
}

function hasFrontmatter(file: string): boolean {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const buf = Buffer.alloc(5);
      const n = fs.readSync(fd, buf, 0, 5, 0);
      const head = buf.toString("utf8", 0, n);
      return head.startsWith("---\n") || head.startsWith("---\r\n");
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

/** A directory is memory when it is named like it, has a MEMORY.md index, or has at least two notes with YAML frontmatter. */
function looksLikeMemory(dir: string, files: string[]): boolean {
  if (files.length && /^\.?(memory|memories)$/.test(path.basename(dir))) return true;
  if (files.includes("MEMORY.md")) return true;
  return files.filter((name) => hasFrontmatter(path.join(dir, name))).length >= 2;
}

/** Breadth-first, so shallow directories are always scanned before the entry budget runs out. */
function scanMemory(cwd: string, notes: Notes): string[] {
  const found: string[] = [];
  const queue: { rel: string; depth: number }[] = [{ rel: "", depth: 0 }];
  let seen = 0;
  let stopped: string | undefined;
  let truncated = false;
  for (let next = queue.shift(); next && !stopped; next = queue.shift()) {
    if (found.length >= MAX_MEMORY_SOURCES) { stopped = `found ${MAX_MEMORY_SOURCES} memory directories`; break; }
    if (seen >= MAX_SCAN_ENTRIES) { stopped = `scanned ${MAX_SCAN_ENTRIES} entries`; break; }
    const { files, dirs, read, capped } = listDir(path.join(cwd, next.rel), Math.min(MAX_DIR_ENTRIES, MAX_SCAN_ENTRIES - seen));
    seen += read;
    if (capped) truncated = true;
    if (next.rel && looksLikeMemory(path.join(cwd, next.rel), files)) { found.push(next.rel); continue; }
    if (next.depth >= MAX_SCAN_DEPTH) continue;
    for (const dir of dirs) queue.push({ rel: next.rel ? `${next.rel}/${dir}` : dir, depth: next.depth + 1 });
  }
  if (truncated && !stopped) stopped = `a directory had more than ${MAX_DIR_ENTRIES} entries`;
  if (stopped) {
    const hint = found.length ? "some memory directories may be missing. Add .ctx/config.json to list them."
      : "nothing was found. Run it from a project root or pass --cwd <dir>.";
    notes.push({ code: "discovery_incomplete", severity: "warning", message: `Auto-discovery stopped early (${stopped}); ${hint}` });
  }
  return found;
}

/** Stable id from the relative path, so adding a directory never renumbers the others. */
function memoryId(rel: string, taken: Set<string>): string {
  const base = rel === "memory" ? "memory" : `memory-${rel.replace(/[^a-zA-Z0-9_-]+/g, "-")}`.slice(0, 60);
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/**
 * Zero-config discovery: scan cwd and classify what is found as rules / memory / environment.
 * Only runs when no config was given. An empty directory discovers nothing.
 */
function discoverConfig(cwd: string, notes: Notes): z.input<typeof contextConfigSchema> {
  const roots: Record<string, string> = {};
  const sources: z.input<typeof contextConfigSchema>["sources"] = [];
  for (const [id, file] of RULE_FILES) {
    const read = authorizedOperation({ kind: "read", root: cwd, components: file.split("/"), limit: 1 });
    if (!read.ok || read.kind !== "read") continue;
    roots.repo = ".";
    sources.push({ id, kind: "rules", root: "repo", file, required: true });
  }
  const taken = new Set<string>(["repo", "checks", ...RULE_FILES.map(([id]) => id)]);
  for (const dir of scanMemory(cwd, notes)) {
    if (!authorizedOperation({ kind: "probe", root: path.join(cwd, dir) }).ok) continue;
    const id = memoryId(dir, taken);
    roots[id] = dir;
    sources.push({ id, kind: "memory", root: id, scope: "project" });
  }
  if (sources.length) {
    roots.repo = ".";
    sources.push({ id: "checks", kind: "environment", root: "repo" });
  }
  return { version: 1, roots, sources };
}

export function loadContextConfig(request: ContextRequest) {
  const cwd = path.resolve(request.cwd ?? process.cwd());
  const source = request.config;
  const configPath = typeof source === "string" ? path.resolve(cwd, source) : undefined;
  let raw: unknown = { version: 1, roots: {}, sources: [] };
  let configFile: string | undefined;
  let discovered = false;
  const discoveryDiagnostics: Notes = [];
  if (typeof source === "object") raw = source;
  else if (source !== false) {
    const read = authorizedOperation({
      kind: "read",
      root: configPath ? path.dirname(configPath) : cwd,
      components: configPath ? [path.basename(configPath)] : [".ctx", "config.json"],
      limit: MAX_CONFIG_BYTES,
    });
    if (read.ok && read.kind === "read") {
      configFile = configPath ?? path.join(cwd, ".ctx", "config.json");
      if (read.truncated) throw new ContextInputError("Configuration exceeds 65536 bytes");
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(read.base64, "base64")));
      } catch {
        throw new ContextInputError("Configuration must be a valid UTF-8 JSON document");
      }
    } else if (!read.ok && (configPath || !["missing", "identity_changed"].includes(read.reason))) {
      throw new ContextInputError(`Cannot read configuration (${read.reason})`);
    } else if (source === undefined) {
      raw = discoverConfig(cwd, discoveryDiagnostics);
      discovered = true;
    }
  }

  const parsed = contextConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ContextInputError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("\n"));
  }
  const config = parsed.data;
  const base = configFile ? path.dirname(configFile) : cwd;
  config.roots = Object.fromEntries(Object.entries(config.roots).map(([id, dir]) => [id, path.resolve(base, dir)]));
  if (configFile && !configPath) {
    for (const [id, root] of Object.entries(config.roots)) {
      const relative = path.relative(cwd, root);
      if (path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") {
        throw new ContextInputError(`Implicit config root ${id} leaves the working directory. Use --config to authorize external roots.`);
      }
    }
  }
  const admitted = new Set<string>();
  for (const entry of config.sources) {
    if (entry.kind !== "memory") continue;
    const root = config.roots[entry.root]!;
    if (admitted.has(root)) throw new ContextInputError(`Memory root is configured multiple times: ${entry.root}`);
    admitted.add(root);
  }
  if (request.scopes?.some((scope) => !contextScopeSchema.safeParse(scope).success)) {
    throw new ContextInputError("Unknown context scope");
  }
  return { config, configFile, discovered, discoveryDiagnostics };
}

export type Source = ContextSourceConfig & { directory: string };

export function sources(state: ReturnType<typeof loadContextConfig>): Source[] {
  return state.config.sources.map((source) => ({ ...source, directory: state.config.roots[source.root]! }));
}

export function allowed(request: ContextRequest, source: Source): boolean {
  return !request.scopes || request.scopes.includes(source.scope);
}

export function issue(source: Source, reason: string, error = source.required): ContextDiagnostic {
  return {
    code: reason,
    source: source.id,
    severity: error ? "error" : "warning",
    message: `${source.id}: ${reason}`,
  };
}

export function readText(source: Source, components: string[], limit: number) {
  const read = authorizedOperation({ root: source.directory, kind: "read", components, limit });
  if (!read.ok) {
    return { diagnostics: [issue(source, read.reason === "identity_changed" ? "missing_or_changed" : read.reason)] };
  }
  if (read.kind !== "read") throw new Error("Unexpected file reader response");
  const buf = Buffer.from(read.base64, "base64");
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(read.truncated ? trimPartialUtf8(buf) : buf);
    return {
      content, truncated: read.truncated,
      diagnostics: read.truncated ? [issue(source, "file_truncated")] : [],
    };
  } catch {
    return { diagnostics: [issue(source, "invalid_utf8")] };
  }
}

export function validMemoryFile(file: string): boolean {
  const components = relativeComponents(file);
  return !!components && components.every((part) => !part.startsWith(".")) &&
    file.endsWith(".md") && !components.includes("MEMORY.md");
}
