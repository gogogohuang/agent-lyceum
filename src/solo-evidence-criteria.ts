import { execFileSync } from "node:child_process";
import { z } from "zod";
import type { VerifyCommandRecord } from "./run-store.js";
import type { EvidenceClaim } from "./solo-evidence.js";
import { commandPassed } from "./verify.js";

const literal = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s && !s.includes("\0"));
const mapping = z.union([
  z.strictObject({ check: literal }),
  z.strictObject({
    path: literal,
    start: z.number().int().positive(),
    end: z.number().int().positive(),
    expected: literal.max(65536),
  }),
]);
type Criterion = { id: string; label: string; proof: z.infer<typeof mapping> };

export function criteriaFor(documents: string[], names: string[]): Criterion[] {
  const seen = new Set(names);
  if (!documents.length || seen.size !== names.length)
    throw Error("Missing requirements or duplicate checks");
  return documents.flatMap((document) => {
    const lines = document.split(/\r?\n/);
    const headings = lines.flatMap((line, i) =>
      /^\s*##\s+Acceptance criteria\s*#*\s*$/i.test(line) ? [i] : [],
    );
    const index = headings[0];
    if (index === undefined || headings.length !== 1 || lines[index] !== "## Acceptance criteria")
      throw Error("Expected one Acceptance criteria section");
    const items: Criterion[] = [];
    for (const line of lines.slice(index + 1)) {
      if (/^#{1,2}\s/.test(line)) break;
      if (!line.trim()) continue;
      const split = line.indexOf(" | ");
      const match = /^- (AC-[0-9]+) (.+)$/.exec(line.slice(0, split));
      if (split < 0 || !match) throw Error("Malformed acceptance criterion");
      const id = match[1]!;
      if (seen.has(id)) throw Error("Duplicate requirement " + id);
      seen.add(id);
      const raw = line.slice(split + 3);
      const proof = mapping.parse(JSON.parse(raw));
      // Count string tokens followed by colons before JSON.parse's duplicate keys can be lost.
      const keys = Array.from(raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)).filter((m) => m[0].endsWith(":"));
      if (keys.length !== Object.keys(proof).length) throw Error("Duplicate mapping key " + id);
      if ("check" in proof) {
        if (!names.includes(proof.check)) throw Error("Unknown configured check " + id);
      } else if (
        proof.path.split("/").some((p) => !p || p === "." || p === ".." || p.trim() !== p) ||
        /[\\:\p{Cc}]/u.test(proof.path) ||
        proof.end < proof.start ||
        proof.end > 1048576 ||
        proof.end - proof.start >= 4096
      )
        throw Error("Invalid observation " + id);
      items.push({ id, label: literal.parse(match[2]), proof });
    }
    if (!items.length) throw Error("Empty Acceptance criteria");
    return items;
  });
}

interface Target {
  criteria: Criterion[];
  names: string[];
  nonce: string;
  repo: string;
  tree: string;
  scope: string[];
}
export function resolveRows(target: Target, records: VerifyCommandRecord[]): EvidenceClaim[] {
  const { criteria, names, nonce, repo, tree, scope } = target;
  if (records.some((r, i) => r.name !== names[i])) throw Error("Unexpected verification order");
  function command(id: string, checkId: string): EvidenceClaim {
    const i = names.indexOf(checkId);
    const record = records[i];
    const passed = record && commandPassed(record);
    return {
      id,
      nonce,
      method: "command",
      checkId,
      expected: "exit 0",
      actual: !record ? "NOT RUN" : record.timed_out ? "timeout" : record.error || "exit " + record.exit,
      status: !record ? "NOT RUN" : passed ? "PASS" : "FAIL",
      ref: "check." + (i + 1),
    };
  }
  function git(...args: string[]) {
    return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd: repo,
      maxBuffer: 1048576,
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  const rows = criteria.map(({ id, proof }): EvidenceClaim => {
    if ("check" in proof) return command(id, proof.check);
    const { path, start, end, expected } = proof;
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ||
      !scope.some((s) => s === "." || path === s || path.startsWith(s + "/"))
    )
      throw Error("Out of scope " + id);
    const entry = git("ls-tree", "-z", tree, "--", path).toString();
    const oid = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
    if (!oid || entry.split("\t")[1] !== path + "\0") throw Error("Missing regular blob " + id);
    const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
      git("cat-file", "blob", oid),
    );
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    if (text.includes("\0") || end > lines.length) throw Error("Invalid blob range " + id);
    const actual = literal.parse(lines.slice(start - 1, end).join("\n"));
    return {
      id,
      nonce,
      method: "observation",
      expected,
      actual,
      status: actual === expected ? "PASS" : "FAIL",
      ref: "obs." + id,
    };
  });
  return [...rows, ...names.map((name) => command(name, name))];
}

