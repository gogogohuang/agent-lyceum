import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isMain, main, refuse } from "./project.mjs";

const text = (x) =>
  typeof x === "string" &&
  x.trim() !== "" &&
  !/^(unknown|pending|todo|missing|stale|expired|未驗|未驗證|未知|缺證|缺失|過期|已過期|失效|已失效)$/i.test(x.trim());
const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const rows = (x) => (Array.isArray(x) ? x : []);
const stats = (items) => ({
  total: items.length,
  pass: items.filter((x) => x.verdict === "pass").length,
  fail: items.filter((x) => x.verdict === "fail").length,
  unknown: items.filter((x) => x.verdict === "unknown").length,
});

export function inventory(root, missingBodies = undefined) {
  const issues = [],
    seen = new Set();
  function visit(node, parent) {
    if (
      !Number.isSafeInteger(node?.number) ||
      node.number < 1 ||
      seen.has(node.number) ||
      !Array.isArray(node.children)
    )
      refuse("source_unreadable", "Unreadable or duplicate issue. Resolve the tree before claiming coverage.");
    seen.add(node.number);
    const body = typeof node.body === "string" ? node.body : "";
    if (!body.trim()) missingBodies?.add(node.number);
    const lines = body.split(/\r?\n/);
    const criteria = [];
    for (let i = 0; i < lines.length; i++) {
      const match = /^\s*[-*+]\s+\[[ xX]\]\s*(.*)$/.exec(lines[i]);
      if (match) {
        const parts = [match[1]];
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s*[-*+]\s+\[/.test(lines[i + 1]))
          parts.push(lines[++i].trim());
        criteria.push({ id: "AC" + (criteria.length + 1), condition: parts.join("\n") });
      }
    }
    const version = hash([
      node.url,
      node.title,
      body,
      (node.comments ?? []).map((c) => c.body ?? c),
      parent,
      node.children.map((c) => c.number),
    ]);
    issues.push({ number: node.number, parent, version, criteria });
    for (const child of node.children) visit(child, node.number);
  }
  visit(root, null);
  return issues;
}

export function reconcile(previous, current, evidence, head) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head ?? "")) refuse("usage", "Supply the final integrated commit.");
  const missingBodies = new Set();
  const old = inventory(previous),
    fresh = inventory(current, missingBodies);
  const gaps = [],
    issues = [];
  const packets = rows(evidence?.issues);
  const priorVersions = new Map(old.map((i) => [i.number, i.version]));
  const changed = new Map(
    fresh.filter((i) => priorVersions.get(i.number) !== i.version).map((i) => [i.number, i.version]),
  );
  const direct = new Map(packets.map((p) => [p?.number, rows(p?.dependencies)]));
  function changedPrerequisites(number) {
    const seen = new Set([number]);
    const pending = [...(direct.get(number) ?? [])];
    const required = [];
    while (pending.length) {
      const n = pending.pop();
      if (seen.has(n)) continue;
      seen.add(n);
      if (changed.has(n)) required.push(n);
      pending.push(...(direct.get(n) ?? []));
    }
    return required;
  }
  // Keep the last known criteria for every missing descendant in the matrix.
  const currentNumbers = new Set(fresh.map((x) => x.number));
  const missing = old.filter((prior) => !currentNumbers.has(prior.number));
  for (const issue of [...fresh, ...missing]) {
    const { number, version, parent } = issue;
    const missingBody = missingBodies.has(number);
    const removed = !currentNumbers.has(number);
    const change = !priorVersions.has(number) ? "added" : removed || changed.has(number) ? "changed" : "unchanged";
    const matches = packets.filter((x) => x?.number === number);
    const packet = matches.length === 1 ? matches[0] : null;
    const dependencies = packet?.dependencies;
    const scoped =
      !removed && !missingBody &&
      packet?.version === version &&
      packet.scopeConfirmed === true &&
      Array.isArray(dependencies) &&
      dependencies.every((n) => Number.isSafeInteger(n) && n !== number && currentNumbers.has(n));
    if (removed) gaps.push("Reconcile removed or unexpected #" + number);
    else if (!scoped) gaps.push("#" + number + " missing, duplicate, stale or unresolved scope");
    const expected = [...(missingBody ? old.find(x => x.number === number)?.criteria ?? [] : issue.criteria)];
    if (packet?.additional != null && !Array.isArray(packet.additional))
      gaps.push("#" + number + " invalid additional criterion");
    for (const extra of rows(packet?.additional)) {
      if (!text(extra?.id) || !text(extra.condition) || expected.some((c) => c.id === extra.id))
        gaps.push("#" + number + " invalid additional criterion");
      else expected.push({ id: extra.id, condition: extra.condition });
    }
    if (!expected.length) gaps.push("#" + number + " missing acceptance criteria");
    const checks = rows(packet?.checks);
    const required = scoped ? changedPrerequisites(number) : [];
    if (checks.some((c) => !expected.some((x) => x.id === c?.id))) gaps.push("#" + number + " unmatched evidence");
    const criteria = expected.map(({ id, condition }) => {
      const hits = checks.filter((c) => c?.id === id);
      const r = hits.length === 1 ? hits[0] : {};
      const complete =
        scoped &&
        required.every((n) => !missingBodies.has(n) && r.dependencyVersions?.[n] === changed.get(n)) &&
        text(condition) &&
        r.head === head &&
        r.condition === condition &&
        [r.diff, r.method, r.result, r.review, r.source].every(text);
      // A pass that still declares a gap contradicts itself, so it stays unknown.
      const verdict = complete && (r.verdict === "fail" || (r.verdict === "pass" && !r.gap)) ? r.verdict : "unknown";
      const gap =
        verdict === "pass" ? null : r.gap || (!complete ? "Missing, duplicate or stale evidence" : "Fix or recheck");
      if (gap) gaps.push("#" + number + " " + id + " " + gap);
      return {
        number,
        id,
        condition,
        head: r.head,
        diff: r.diff,
        method: r.method,
        result: r.result,
        review: r.review,
        source: r.source,
        verdict,
        gap,
      };
    });
    issues.push({ number, parent, change, version, dependencies, criteria, counts: stats(criteria) });
  }
  for (const node of packets)
    if (!issues.some((x) => x.number === node?.number)) gaps.push("Reconcile removed or unexpected #" + node?.number);
  const counts = stats(issues.flatMap((i) => i.criteria));
  return {
    head,
    issues,
    counts,
    gaps: [...new Set(gaps)],
    complete: counts.total > 0 && counts.pass === counts.total && gaps.length === 0,
  };
}

const option = { type: "string" };
function load(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    refuse("source_unreadable", "Supply readable private JSON files.");
  }
}
function tree(file) {
  const value = load(file);
  if (!value?.ok || value.op !== "issue.read") refuse("source_unreadable", "Fetch the complete issue tree first.");
  return value.data;
}
if (isMain(import.meta.url))
  await main("epic", {
    inventory: { local: true, options: { tree: option }, action: (_, o) => inventory(tree(o.tree)) },
    check: {
      local: true,
      options: { before: option, tree: option, evidence: option, head: option },
      action: (_, o) => reconcile(tree(o.before), tree(o.tree), load(o.evidence), o.head),
    },
  });
