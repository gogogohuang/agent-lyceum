// #389: `search` vs `search --compact` through the real CLI, on the fixed #359 cases. See docs/evaluations/ctx-tool-389-compact.md.
//   npx vitest run test/ctx-eval-389.test.ts      parity, and stdout unchanged since the committed token counts
// Recount the tokens (tiktoken stays out of the repo's dependencies):
//   npm install --prefix /tmp/ctx-tok --ignore-scripts tiktoken@1.0.22
//   CTX_EVAL_TOKENIZER=/tmp/ctx-tok npx vitest run test/ctx-eval-389.test.ts --reporter=default   also prints the raw counts per case
//   CTX_EVAL_TOKENIZER=/tmp/ctx-tok CTX_EVAL_UPDATE=1 npx vitest run test/ctx-eval-389.test.ts   also rewrite the report
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { CTX_EVAL_CASES, CTX_EVAL_FIXTURE_VERSION, type EvalCase } from "./ctx-eval/fixtures.js";
import { materialize } from "./ctx-eval/harness.js";

const REPORT = fileURLToPath(new URL("./ctx-eval/__baseline__/389-compact.json", import.meta.url));
const CLI = fileURLToPath(new URL("../packages/lyceum-ctx-tool/src/cli.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));
const TOKENIZER = { package: "tiktoken", version: "1.0.22", encoding: "o200k_base" };
const END_TO_END = "general-relevant";

interface Match { file: string; score: number; handle: string }
interface Run { status: number | null; stdout: string; stderr: string }

function cli(cwd: string, args: string[]): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", TSX, CLI, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", fail);
    child.on("close", (status) => done({ status, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
  });
}

/**
 * Two parts of stdout change on every run: the timing, and the 22-character key in a handle (a hash of the scratch
 * directory). Both are replaced by fixed text of the same shape so that counts can be committed and compared.
 */
const stable = (text: string) => text
  .replace(/("durationMs": ?)[\d.]+/g, "$1123.456789")
  .replace(/ctx1:([\w-]+):[\w-]{22}:/g, (_all, id: string) =>
    `ctx1:${id}:${createHash("sha256").update(id).digest("base64url").slice(0, 22)}:`);
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

const countTokens = (() => {
  const dir = process.env.CTX_EVAL_TOKENIZER;
  if (!dir) return undefined;
  const load = createRequire(path.join(path.resolve(dir), "index.js"));
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, "node_modules/tiktoken/package.json"), "utf8")) as { version: string };
  if (version !== TOKENIZER.version) throw new Error(`Expected tiktoken ${TOKENIZER.version}, found ${version}`);
  const encoding = (load("tiktoken") as { get_encoding(name: string): { encode_ordinary(text: string): Uint32Array } })
    .get_encoding(TOKENIZER.encoding);
  return (text: string) => encoding.encode_ordinary(text).length;
})();

interface Measured { case: string; args: string[]; full: Run; compact: Run }

async function measure(c: EvalCase): Promise<Measured> {
  const { scratch, cwd } = materialize(c);
  try {
    const args = [...(c.scopes ?? []).flatMap((scope) => ["--scope", scope])];
    if (c.config) {
      fs.writeFileSync(path.join(cwd, "eval-config.json"), JSON.stringify(c.config));
      args.push("--config", "eval-config.json");
    }
    return {
      case: c.id, args,
      full: await cli(cwd, ["search", ...args, c.query]),
      compact: await cli(cwd, ["search", "--compact", ...args, c.query]),
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Failures are reported apart from the token total: a source that cannot be read, and arguments that are refused. */
async function measureErrors(): Promise<Measured[]> {
  const base = CTX_EVAL_CASES.find((c) => c.id === END_TO_END)!;
  const missing: EvalCase = {
    ...base, id: "error-missing-root",
    config: { version: 1, roots: { gone: "gone" }, sources: [{ id: "gone", kind: "memory", root: "gone" }] },
  };
  const invalid: EvalCase = { ...base, id: "error-invalid-config", config: { version: 2 } as unknown as EvalCase["config"] };
  return [await measure(missing), await measure(invalid)];
}

/** Text printed on the way to the same note: read directly, the full chain, and on demand. */
async function measureChain() {
  const c = CTX_EVAL_CASES.find((c) => c.id === END_TO_END)!;
  const { scratch, cwd } = materialize(c);
  try {
    const rules = fs.readFileSync(path.join(cwd, "AGENTS.md"));
    const brief = await cli(cwd, ["brief", "--query", c.query]);
    const loaded = await cli(cwd, ["brief", "--query", c.query, "--loaded", `AGENTS.md=${createHash("sha256").update(rules).digest("hex")}`]);
    const full = await cli(cwd, ["search", c.query]);
    const compact = await cli(cwd, ["search", "--compact", c.query]);
    const { handle, file } = (JSON.parse(compact.stdout) as { matches: Match[] }).matches[0]!;
    const got = await cli(cwd, ["get", handle]);
    const direct = fs.readFileSync(path.join(cwd, "memory", file), "utf8");
    expect((JSON.parse(got.stdout) as { content: string }).content).toBe(direct);
    return { direct, brief: brief.stdout, briefLoaded: loaded.stdout, search: full.stdout, compact: compact.stdout, get: got.stdout };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

let runs: Measured[];
let errors: Measured[];
let chain: Awaited<ReturnType<typeof measureChain>>;
const matches = (run: Run) => (JSON.parse(run.stdout) as { matches: Match[] }).matches;
const percent = (before: number, after: number) => Math.round((1 - after / before) * 10_000) / 100;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

type Count = (text: string) => number;
function buildReport(count: Count) {
  const row = (m: Measured) => {
    const [full, compact] = [stable(m.full.stdout), stable(m.compact.stdout)];
    return {
      case: m.case, exit: m.full.status, hits: m.full.stdout ? matches(m.full).length : null,
      fullTokens: count(full), compactTokens: count(compact),
      fullStdout: digest(full), compactStdout: digest(compact),
    };
  };
  const rows = runs.map(row);
  const nonEmpty = rows.filter((r) => r.hits).map((r) => ({ ...r, reductionPercent: percent(r.fullTokens, r.compactTokens) }));
  const total = { full: sum(nonEmpty.map((r) => r.fullTokens)), compact: sum(nonEmpty.map((r) => r.compactTokens)) };
  const text = Object.fromEntries(Object.entries(chain).map(([name, out]) => [name, stable(out)])) as typeof chain;
  const tokens = Object.fromEntries(Object.entries(text).map(([name, out]) => [name, count(out)])) as Record<keyof typeof chain, number>;
  return {
    tokenizer: TOKENIZER,
    corpus: { cases: "CTX_EVAL_CASES (#359)", fixtureVersion: CTX_EVAL_FIXTURE_VERSION },
    counted: "stdout with durationMs and the handle's directory key replaced by fixed text of the same shape",
    nonEmpty: { cases: nonEmpty.length, total, reductionPercent: percent(total.full, total.compact), rows: nonEmpty },
    zeroHits: rows.filter((r) => r.hits === 0),
    errors: errors.map(row),
    endToEnd: {
      case: END_TO_END,
      stdout: Object.fromEntries(Object.entries(text).map(([name, out]) => [name, digest(out)])),
      tokens,
      paths: {
        "known path: read the file": tokens.direct,
        "on demand: search --compact + get": tokens.compact + tokens.get,
        "full search: search + get": tokens.search + tokens.get,
        "full chain: brief + search + get": tokens.brief + tokens.search + tokens.get,
        "rules already loaded: brief --loaded + search --compact + get": tokens.briefLoaded + tokens.compact + tokens.get,
      },
      unknown: ["model input, output and cache tokens", "elapsed task time", "rework", "task success"],
    },
  };
}
type Report = ReturnType<typeof buildReport>;
const withoutCounts = (report: Report) => JSON.parse(JSON.stringify(report, (key, value) =>
  (["fullTokens", "compactTokens", "reductionPercent", "total", "tokens", "paths"].includes(key) ? undefined : value))) as unknown;

beforeAll(async () => {
  runs = [];
  const queue = CTX_EVAL_CASES.map((c, i) => [i, c] as const);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) runs[next[0]] = await measure(next[1]);
  }));
  errors = await measureErrors();
  chain = await measureChain();
  if (process.env.CTX_EVAL_UPDATE) {
    if (!countTokens) throw new Error("CTX_EVAL_UPDATE needs CTX_EVAL_TOKENIZER");
    fs.writeFileSync(REPORT, `${JSON.stringify(buildReport(countTokens), null, 2)}\n`);
  }
}, 600_000);

describe("#389 compact search on the fixed #359 cases", () => {
  it("returns the same matches in the same order, with the same scores, handles, diagnostics and exit code", () => {
    for (const { case: id, full, compact } of [...runs, ...errors]) {
      expect({ status: compact.status, stderr: compact.stderr }, id).toEqual({ status: full.status, stderr: full.stderr });
      if (!full.stdout) { expect(compact.stdout, id).toBe(""); continue; }
      const { diagnostics } = JSON.parse(full.stdout) as { diagnostics: unknown[] };
      expect(JSON.parse(compact.stdout), id).toEqual({
        matches: matches(full).map(({ file, score, handle }) => ({ file, score, handle })), diagnostics,
      });
      for (const match of matches(compact)) expect(Object.keys(match), id).toEqual(["file", "score", "handle"]);
    }
  });

  it("covers non-empty, zero-hit and error results", () => {
    expect(runs.filter((r) => matches(r.full).length).length).toBeGreaterThan(0);
    expect(runs.filter((r) => !matches(r.full).length).length).toBeGreaterThan(0);
    expect(errors.map((r) => r.full.status)).toEqual([0, 2]);
    expect(errors[0]!.compact.stderr).not.toBe("");
  });

  it("matches the output the committed token counts were taken from", () => {
    const committed = JSON.parse(fs.readFileSync(REPORT, "utf8")) as Report;
    // Without the tokenizer only the text is compared: unchanged text means unchanged counts.
    expect(withoutCounts(buildReport(countTokens ?? (() => 1)))).toEqual(withoutCounts(committed));
    if (countTokens) expect(buildReport(countTokens)).toEqual(committed);
  });

  it("saves at least 70% of the tokens over all non-empty cases", () => {
    const { nonEmpty } = JSON.parse(fs.readFileSync(REPORT, "utf8")) as Report;
    const [full, compact] = [sum(nonEmpty.rows.map((r) => r.fullTokens)), sum(nonEmpty.rows.map((r) => r.compactTokens))];
    expect(nonEmpty.total).toEqual({ full, compact });
    expect(1 - compact / full).toBeGreaterThanOrEqual(0.7);
  });

  it.runIf(countTokens)("saves at least 70% on the raw stdout too", () => {
    const row = (m: Measured) => ({
      case: m.case, hits: m.full.stdout ? matches(m.full).length : null,
      full: countTokens!(m.full.stdout), compact: countTokens!(m.compact.stdout),
    });
    const rows = runs.map(row);
    const hits = rows.filter((r) => r.hits);
    const [full, compact] = [sum(hits.map((r) => r.full)), sum(hits.map((r) => r.compact))];
    const print = (kind: string, list: typeof rows) => list.map((r) => `${kind}\t${r.case}\t${r.full}\t${r.compact}`);
    console.log([
      "raw stdout tokens, nothing replaced (kind, case, full, compact)",
      ...print("hits", hits), ...print("zero", rows.filter((r) => r.hits === 0)), ...print("error", errors.map(row)),
      `total of hits\t${full}\t${compact}\t${percent(full, compact)}% less`,
    ].join("\n"));
    expect(1 - compact / full).toBeGreaterThanOrEqual(0.7);
  });
});
