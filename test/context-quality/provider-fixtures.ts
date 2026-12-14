/**
 * #246 S1 — synthetic, hand-labelled provider fixtures (case 8 with sub-cases).
 * Bump PROVIDER_FIXTURE_VERSION whenever a case or its expected facts change.
 * `<DIR>` in an expected value stands for the case's temp working directory.
 */
import type { ContextFactReason, ContextFactStatus, ContextGitResult } from "../../src/context-resolve.js";

export const PROVIDER_FIXTURE_VERSION = 1;

export const DIR_PLACEHOLDER = "<DIR>";

export interface ExpectedFact {
  status: ContextFactStatus;
  reason?: ContextFactReason;
  /** Only for `resolved`; unavailable/ambiguous must never carry one. */
  value?: string;
}

export interface ProviderCase {
  id: string;
  description: string;
  providers: string[];
  /** `absent`: the working directory does not exist. */
  dir: "create" | "absent";
  /** Files written under the working directory (relative path → content). */
  files?: Record<string, string>;
  /** Scripted git responses keyed by `args.join(" ")`; anything else fails (ok:false). */
  git: Record<string, ContextGitResult>;
  workspace?: { projectDir: string; readOnly: boolean };
  expected: Record<string, ExpectedFact>;
}

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const INSIDE: ContextGitResult = { ok: true, stdout: "true" };
const origin = (url: string): Record<string, ContextGitResult> => ({
  "rev-parse --is-inside-work-tree": INSIDE,
  "remote get-url origin": { ok: true, stdout: url },
});

export const PROVIDER_CASES: ProviderCase[] = [
  {
    id: "repository-normal",
    description: "fixed https remote resolves to host/owner/repo",
    providers: ["repository"],
    dir: "create",
    git: origin("https://github.com/acme/widgets.git"),
    expected: { repository: { status: "resolved", value: "github.com/acme/widgets" } },
  },
  {
    id: "repository-normal-userinfo-stripped",
    description: "credentials in the remote never reach the value",
    providers: ["repository"],
    dir: "create",
    git: origin("https://user:s3cret-token@github.com/acme/widgets"),
    expected: { repository: { status: "resolved", value: "github.com/acme/widgets" } },
  },
  {
    id: "repository-missing-not-work-tree",
    description: "not a work tree is unavailable/missing",
    providers: ["repository"],
    dir: "create",
    git: { "rev-parse --is-inside-work-tree": { ok: false } },
    expected: { repository: { status: "unavailable", reason: "missing" } },
  },
  {
    id: "repository-missing-bare-repo",
    description: "bare repo prints false with exit 0 and is not a work tree",
    providers: ["repository"],
    dir: "create",
    git: { "rev-parse --is-inside-work-tree": { ok: true, stdout: "false" } },
    expected: { repository: { status: "unavailable", reason: "missing" } },
  },
  {
    id: "repository-missing-no-origin",
    description: "work tree without an origin remote is unavailable/missing",
    providers: ["repository"],
    dir: "create",
    git: { "rev-parse --is-inside-work-tree": INSIDE, "remote get-url origin": { ok: false } },
    expected: { repository: { status: "unavailable", reason: "missing" } },
  },
  {
    id: "repository-ambiguous-no-repo-segment",
    description: "remote path with only an owner is ambiguous/unrecognized",
    providers: ["repository"],
    dir: "create",
    git: origin("https://github.com/acme"),
    expected: { repository: { status: "ambiguous", reason: "unrecognized" } },
  },
  {
    id: "repository-ambiguous-local-path",
    description: "file:// remote has no host/owner/repo and is ambiguous",
    providers: ["repository"],
    dir: "create",
    git: origin("file:///srv/git/widgets.git"),
    expected: { repository: { status: "ambiguous", reason: "unrecognized" } },
  },
  {
    id: "workspace-normal",
    description: "workspace fact carries cwd, full HEAD, access mode and project checkout",
    providers: ["workspace"],
    dir: "create",
    git: { "rev-parse --verify HEAD": { ok: true, stdout: HEAD } },
    workspace: { projectDir: "/fixture/project", readOnly: false },
    expected: {
      workspace: {
        status: "resolved",
        value: `cwd="${DIR_PLACEHOLDER}", HEAD=${HEAD}, writes subject to run policy, project checkout="/fixture/project"`,
      },
    },
  },
  {
    id: "workspace-missing-no-head",
    description: "no resolvable HEAD is unavailable/missing",
    providers: ["workspace"],
    dir: "create",
    git: { "rev-parse --verify HEAD": { ok: false } },
    workspace: { projectDir: "/fixture/project", readOnly: false },
    expected: { workspace: { status: "unavailable", reason: "missing" } },
  },
  {
    id: "workspace-missing-malformed-head",
    description: "a HEAD that is not a full hex object id is not presented as resolved",
    providers: ["workspace"],
    dir: "create",
    git: { "rev-parse --verify HEAD": { ok: true, stdout: "HEAD" } },
    expected: { workspace: { status: "unavailable", reason: "missing" } },
  },
  {
    id: "verification-environment-normal",
    description: "package with a pnpm lockfile and no node_modules",
    providers: ["verification_environment"],
    dir: "create",
    files: { "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: 9\n" },
    git: {},
    expected: {
      verification_environment: {
        status: "resolved",
        value: '".": pnpm-lock.yaml; local node_modules missing (check workspace root for shared dependencies)',
      },
    },
  },
  {
    id: "verification-environment-missing-no-package",
    description: "directory without any package.json is unavailable/missing",
    providers: ["verification_environment"],
    dir: "create",
    git: {},
    expected: { verification_environment: { status: "unavailable", reason: "missing" } },
  },
  {
    id: "verification-environment-missing-dir",
    description: "nonexistent directory is unavailable/missing",
    providers: ["verification_environment"],
    dir: "absent",
    git: {},
    expected: { verification_environment: { status: "unavailable", reason: "missing" } },
  },
];
