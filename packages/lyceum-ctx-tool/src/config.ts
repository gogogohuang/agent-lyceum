import path from "node:path";
import { z } from "zod";
import { runDarwinAuthorizedOperation } from "./core/memory-retrieval-darwin.js";
import { type AuthorizedRequest, runPinnedOperation } from "./core/memory-retrieval-fs.js";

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

export function loadContextConfig(request: ContextRequest) {
  const cwd = path.resolve(request.cwd ?? process.cwd());
  const source = request.config;
  const configPath = typeof source === "string" ? path.resolve(cwd, source) : undefined;
  let raw: unknown = { version: 1, roots: {}, sources: [] };
  let configFile: string | undefined;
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
  return { config, configFile };
}
