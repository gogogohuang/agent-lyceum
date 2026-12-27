import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { parseIntentContract, resolveIntentFacts } from "../src/intent-contract.js";
import { validateIntentScope, checkIntentChanges, checkIntentDiff } from "../src/intent-scope.js";
import { assess, verify, contractFingerprint } from "../skills/lyceum/scripts/intent.mjs";

const dir = mkdtempSync(join(tmpdir(), "scope-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const paths = [
  ["literal", "app/[id]"],
  ["directory", "測試"],
  ["glob", "src/**/*.ts"],
  ["glob", "**/a.ts"],
  ["glob", "test/**"],
  ["literal", "測試/禁.ts"],
  ["glob", "src/*/secret*"],
].map(([kind, value], i) => ({ id: String(i), sourceId: "s", kind, value }));
const ref = { revision: 1, unitId: "u", pathIds: ["0", "1", "2", "3"] };
const contract = {
  request: "修改",
  clarifications: [],
  assumptions: [],
  sources: ["s"],
  criteria: [{ id: "a", expected: "ok" }],
  allow: paths.slice(0, 4).map((p) => p.value),
  exclude: paths.slice(4).map((p) => p.value),
  contract: {
    version: 1,
    revision: 1,
    readOnly: false,
    deny: [],
    paths,
    sources: [{ id: "s", version: "v", quote: "修改" }],
    units: [
      {
        id: "u",
        sourceId: "s",
        role: "dev",
        phase: "edit",
        action: "write-product",
        pathIds: ref.pathIds,
        capabilities: [],
      },
    ],
  },
};
function fixture() {
  const root = parseIntentContract(contract, {
    revision: 1,
    at: 1,
    readOnly: false,
    deny: [],
    sources: [{ id: "s", version: "v", text: "修改" }],
  });
  if (root.kind !== "root") throw Error("root");
  const facts = resolveIntentFacts(root, ref, {
    ...ref,
    fingerprint: root.fingerprint,
    at: 2,
    runId: "r",
    taskId: "t",
    instanceId: "i",
    role: "dev",
    phase: "edit",
    readOnly: false,
  });
  if (facts.kind !== "facts") throw Error("facts");
  return facts;
}
const report = {
  contractFingerprint: contractFingerprint(contract),
  diffReview: "ok",
  checks: [{ ...contract.criteria[0], observed: "ok", evidence: ["test"], verdict: "pass" }],
};
it("checks pending rules separately from actual paths and fails closed", () => {
  const facts = fixture();
  expect(validateIntentScope(dir, facts)).toBe(true);
  for (const patch of [{ scope: "none" }, { paths: [] }, { readOnly: true }, { deny: ["write-product"] }])
    expect(validateIntentScope(dir, { ...facts, ...patch })).toBe(false);
  for (const value of ["", "../file", "x//a", "C:/x", "測試/禁.ts", "test/a.ts", "src/{a,b}", "src/**x"])
    expect(
      validateIntentScope(dir, {
        ...facts,
        paths: [{ ...facts.paths[0], value, kind: value.startsWith("src") ? "glob" : "literal" }],
        binding: { ...facts.binding, pathIds: ["0"] },
      }),
    ).toBe(false);
  symlinkSync("missing", join(dir, "link"));
  expect(checkIntentChanges(dir, facts, ["link/a.ts"])).toBe(false);
  rmSync(join(dir, "link"));
  symlinkSync("missing", join(dir, "測試"));
  try {
    expect(validateIntentScope(dir, facts)).toBe(false);
    expect(checkIntentChanges(dir, facts, ["測試/new"])).toBe(false);
  } finally {
    rmSync(join(dir, "測試"));
  }
});
it("uses identical file boundaries in Core and delivery", () => {
  for (const [ok, files] of [
    [true, ["app/[id]", "測試/新", "src/a.ts", "src/x/y/a.ts", "./測試/a"]],
    [
      false,
      [
        "app/i",
        "app/[id]/x",
        "測試2/a",
        "測試/禁.ts",
        "test/a.ts",
        "src/x/secret.ts",
        "src/x.js",
        "../src/a.ts",
        "src//x.ts",
        "src/./a.ts",
        "src/a/../a.ts",
        "src/.git/a.ts",
      ],
    ],
  ] as const)
    for (const file of files) {
      expect(checkIntentChanges(dir, fixture(), [file]), file).toBe(ok);
      expect(assess(contract, report, [file]).verdict, file).toBe(ok ? "pass" : "fail");
    }
});
it("checks both Git endpoints including deleted symlinks after checkout changes", () => {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=t@example.invalid", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const check = (base: string, head: string, ok: boolean) => {
    expect(checkIntentDiff(dir, fixture(), base, head)).toBe(ok);
    expect(verify(dir, contract, { ...report, base, head }, base, head).verdict).toBe(ok ? "pass" : "fail");
  };
  git("init", "-q");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test/a.ts"), "x");
  const base = commit();
  mkdirSync(join(dir, "src"));
  git("mv", "test/a.ts", "src/a.ts");
  const moved = commit();
  writeFileSync(join(dir, "src/a.ts"), "new");
  const edited = commit();
  symlinkSync("../outside", join(dir, "src/link.ts"));
  const linked = commit();
  rmSync(join(dir, "src/link.ts"));
  const clean = commit();
  writeFileSync(join(dir, "src/new.ts"), "new");
  const added = commit();
  rmSync(join(dir, "src/new.ts"));
  const deleted = commit();
  check(clean, added, true);
  check(added, deleted, true);
  check(base, moved, false);
  check(moved, edited, true);
  check(edited, linked, false);
  check(linked, clean, false);
});

it("rejects denied subtrees and ambiguous rule aliases before dispatch", () => {
  const facts = fixture();
  for (const [kind, value] of [
    ["directory", "test"],
    ["glob", "TEST/sub/**"],
    ["unknown", "x"],
    ["legacy", "x"],
    ["directory", "./測試"],
  ]) {
    expect(
      validateIntentScope(dir, { ...facts, paths: [{ ...facts.paths[0], kind, value }, ...facts.paths.slice(1)] }),
    ).toBe(false);
  }
  expect(checkIntentChanges(dir, facts, ["TEST/a.ts"])).toBe(false);
  expect(checkIntentChanges(dir, facts, ["測試/a.ts", "test/a.ts"])).toBe(false);
});

it("keeps Unicode exclusion aliases and scoped references narrow", () => {
  const facts = fixture();
  const narrow = {
    ...facts,
    paths: [facts.paths[1]!],
    binding: { ...facts.binding, pathIds: ["1"] },
    excludes: [...facts.excludes, { id: "e", sourceId: "s", kind: "literal" as const, value: "測試/café" }],
  };
  expect(checkIntentChanges(dir, narrow, ["./測試/新"])).toBe(true);
  expect(checkIntentChanges(dir, narrow, ["測試/cafe\u0301"])).toBe(false);
  expect(checkIntentChanges(dir, narrow, ["src/a.ts"])).toBe(false);
});
