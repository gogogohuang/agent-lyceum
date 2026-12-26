// The host evaluates behavior. This read-only check enforces coverage, revision and file boundaries.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isMain, main, refuse } from "./project.mjs";

const text = (x) => typeof x === "string" && x.trim().length > 0;
const strings = (xs) => Array.isArray(xs) && Array.from(xs).every(text);
const validPath = (s) => text(s) && !s.includes("\\") && !s.split("/").some((x) => !x || x === ".." || x === ".");
const inside = (p, root) => p === root || p.startsWith(root + "/");
const validRevision = (x) => typeof x === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x);
export function contractFingerprint(contract) {
  if (
    !contract ||
    !text(contract.request) ||
    !strings(contract.clarifications) ||
    !strings(contract.assumptions) ||
    !strings(contract.sources) ||
    !contract.sources.length ||
    !strings(contract.allow) ||
    !strings(contract.exclude) ||
    ![...contract.allow, ...contract.exclude].every(validPath) ||
    !Array.isArray(contract.criteria) ||
    !contract.criteria.length ||
    !contract.criteria.every((c) => text(c?.id) && text(c?.expected)) ||
    new Set(contract.criteria.map((c) => c.id)).size !== contract.criteria.length
  )
    refuse("usage", "Supply original intent, scope, decisions, sources and unique observable criteria.");
  const canonical = JSON.stringify(contract, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export function assess(contract, report, changed) {
  const current = contractFingerprint(contract) === report?.contractFingerprint;
  const outside = changed.filter(
    (p) => !validPath(p) || !contract.allow.some((r) => inside(p, r)) || contract.exclude.some((r) => inside(p, r)),
  );
  const rows = Array.isArray(report?.checks) ? report.checks : [];
  const results = contract.criteria.map(({ id, expected }) => {
    const matches = rows.filter((r) => r?.id === id);
    const r = matches.find((row) => row.verdict === "fail") ?? (matches.length === 1 ? matches[0] : null);
    const observed = text(r?.observed) ? r.observed : null;
    const evidence = strings(r?.evidence) ? r.evidence : [];
    const verdict =
      r?.verdict === "fail"
        ? "fail"
        : current && r?.verdict === "pass" && r.expected === expected && observed && evidence.length
          ? "pass"
          : "unknown";
    return { id, expected, observed, evidence, verdict };
  });
  const verdict =
    outside.length || results.some((r) => r.verdict === "fail")
      ? "fail"
      : results.every((r) => r.verdict === "pass") && text(report?.diffReview) && rows.length === results.length
        ? "pass"
        : "unknown";
  return { verdict, changed, outside, results };
}

export function verify(cwd, contract, report, base, head) {
  if (!validRevision(base) || !validRevision(head) || report?.base !== base || report?.head !== head)
    refuse("evidence_mismatch", "Get current evidence for the exact base and delivered head.");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  let paths;
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
    for (const rev of [base, head]) if (git("cat-file", "-t", rev).trim() !== "commit") throw Error();
    paths = git(
      "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative", "--ignore-submodules=none",
      "--name-only", "-z", base, head, "--",
    )
      .split("\0")
      .filter(Boolean);
  } catch {
    refuse("source_unreadable", "Cannot verify committed changes. Keep delivery unknown.");
  }
  return { ...assess(contract, report, paths), base, head };
}
function read(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    refuse("source_unreadable", "Supply readable private intent and evidence JSON files.");
  }
}
const arg = { type: "string" };
if (isMain(import.meta.url))
  await main("intent", {
    fingerprint: {
      local: true,
      options: { contract: arg },
      action: (_ctx, o) => ({ contractFingerprint: contractFingerprint(read(o.contract)) }),
    },
    check: {
      local: true,
      options: { contract: arg, report: arg, base: arg, head: arg },
      action: (ctx, o) => verify(ctx.cwd, read(o.contract), read(o.report), o.base, o.head),
    },
  });
