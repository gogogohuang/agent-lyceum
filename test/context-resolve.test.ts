/**
 * #213 S1 — opt-in Context Resolver (repository provider).
 * Unit tests use fake runners only (no network, no real git), except one offline polluted-GIT_DIR case.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WakeInput, WakeResult } from "../src/adapters/index.js";
import {
  environmentFactItems,
  parseGithubStyleRemote,
  resolveConfiguredProviders,
  resolveRepository,
  setContextGitRunnerForTest,
  type ContextGitRunner,
} from "../src/context-resolve.js";
import { ConfigError } from "../src/config.js";
import { contextItemBytes } from "../src/context-select.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir, repoDirFor } from "../src/policy.js";
import { buildUserPrompt, buildUserPromptWithSelection } from "../src/prompt.js";
import { bindRunProject, loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import type { Message } from "../src/mailbox.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, git, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function msg(id: string, body: string, file: string): Message {
  return {
    file,
    body,
    meta: {
      id,
      from: "user",
      to: "lead",
      type: "task",
      subject: "do",
      thread: id,
      created: "2026-01-01T00:00:00.000Z",
    },
  };
}

function countingRunner(impl: ContextGitRunner): { run: ContextGitRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: (cwd, args) => {
      calls.push([...args]);
      return impl(cwd, args);
    },
  };
}

describe("parseGithubStyleRemote", () => {
  it("parses https, ssh scp-like, and ssh:// URLs into host + owner/repo", () => {
    expect(parseGithubStyleRemote("https://github.com/acme/widgets.git")).toEqual({
      host: "github.com",
      ownerRepo: "acme/widgets",
    });
    expect(parseGithubStyleRemote("git@github.com:acme/widgets.git")).toEqual({
      host: "github.com",
      ownerRepo: "acme/widgets",
    });
    expect(parseGithubStyleRemote("ssh://git@github.com/acme/widgets.git")).toEqual({
      host: "github.com",
      ownerRepo: "acme/widgets",
    });
  });

  it("strips userinfo so a token never appears in the parsed value", () => {
    const parsed = parseGithubStyleRemote("https://user:ghp_secretTOKEN@github.com/acme/widgets.git");
    expect(parsed).toEqual({ host: "github.com", ownerRepo: "acme/widgets" });
    expect(JSON.stringify(parsed)).not.toMatch(/ghp_secretTOKEN|user:/);
  });

  it("returns null for URLs that are not host + owner/repo", () => {
    expect(parseGithubStyleRemote("https://github.com/only-one")).toBeNull();
    expect(parseGithubStyleRemote("not-a-url")).toBeNull();
    expect(parseGithubStyleRemote("https://example.com/a/b/c")).toBeNull();
  });
});

describe("resolveRepository", () => {
  const observedAt = "2026-12-10T00:00:00.000Z";
  const now = () => new Date(observedAt);

  it("returns unavailable after a failed repo check without further git commands", () => {
    const { run, calls } = countingRunner((_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: false };
      throw new Error(`unexpected git ${args.join(" ")}`);
    });
    const fact = resolveRepository("/tmp/not-a-repo", run, now);
    expect(fact.status).toBe("unavailable");
    expect(fact.provider).toBe("repository");
    expect(fact.value).toBeUndefined();
    expect(fact.observedAt).toBe(observedAt);
    expect(fact.scope).toContain("/tmp/not-a-repo");
    expect(calls).toEqual([["rev-parse", "--is-inside-work-tree"]]);
  });

  it("returns unavailable when origin is missing (after a successful repo check)", () => {
    const { run, calls } = countingRunner((_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      if (args[0] === "remote" && args[1] === "get-url") return { ok: false };
      throw new Error(`unexpected git ${args.join(" ")}`);
    });
    const fact = resolveRepository("/wt/a", run, now);
    expect(fact.status).toBe("unavailable");
    expect(fact.value).toBeUndefined();
    expect(calls).toEqual([
      ["rev-parse", "--is-inside-work-tree"],
      ["remote", "get-url", "origin"],
    ]);
  });

  it("returns ambiguous when the origin URL does not parse to host/owner/repo", () => {
    const run: ContextGitRunner = (_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: "https://github.com/only-owner" };
    };
    const fact = resolveRepository("/wt/a", run, now);
    expect(fact.status).toBe("ambiguous");
    expect(fact.value).toBeUndefined();
    expect(fact.source).toMatch(/git origin/i);
  });

  it("returns resolved host/owner/repo and never includes credentials from the raw URL", () => {
    const raw = "https://x-access-token:ghs_LEAK@github.com/acme/widgets.git";
    const run: ContextGitRunner = (_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: raw };
    };
    const fact = resolveRepository("/wt/widgets", run, now);
    expect(fact).toMatchObject({
      provider: "repository",
      status: "resolved",
      value: "github.com/acme/widgets",
      observedAt,
    });
    expect(fact.source).toMatch(/git origin of/);
    expect(JSON.stringify(fact)).not.toMatch(/ghs_LEAK|x-access-token/);
  });
});

describe("resolveConfiguredProviders", () => {
  it("never invokes the runner when providers are unset or empty", () => {
    const { run, calls } = countingRunner(() => {
      throw new Error("should not run");
    });
    expect(resolveConfiguredProviders(undefined, "/wt", run)).toEqual([]);
    expect(resolveConfiguredProviders([], "/wt", run)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("runs only listed providers (repository)", () => {
    const { run, calls } = countingRunner((_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: "git@github.com:acme/a.git" };
    });
    const facts = resolveConfiguredProviders(["repository"], "/wt/a", run, () => new Date("2026-12-10T01:00:00.000Z"));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.fact.status).toBe("resolved");
    expect(facts[0]?.fact.value).toBe("github.com/acme/a");
    expect(facts[0]).not.toHaveProperty("durationMs");
    expect(calls.length).toBeGreaterThan(0);
  });

  it("isolates two workspace dirs (no cross-contamination)", () => {
    const run: ContextGitRunner = (cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      if (cwd.endsWith("/alice")) return { ok: true, stdout: "git@github.com:org/alice.git" };
      if (cwd.endsWith("/bob")) return { ok: true, stdout: "git@github.com:org/bob.git" };
      return { ok: false };
    };
    const a = resolveConfiguredProviders(["repository"], "/wt/alice", run, () => new Date("2026-12-10T02:00:00.000Z"));
    const b = resolveConfiguredProviders(["repository"], "/wt/bob", run, () => new Date("2026-12-10T02:00:00.000Z"));
    expect(a[0]?.fact.value).toBe("github.com/org/alice");
    expect(b[0]?.fact.value).toBe("github.com/org/bob");
    expect(a[0]?.fact.scope).not.toBe(b[0]?.fact.scope);
  });

  it("times each provider when a metrics clock is supplied", () => {
    const { run } = countingRunner((_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: "git@github.com:acme/a.git" };
    });
    let t = 0;
    const timed = resolveConfiguredProviders(["repository"], "/wt", run, () => new Date("2026-12-10T01:00:00.000Z"), {
      now: () => {
        t += 5;
        return t;
      },
      durationMs: (start) => (start === undefined ? undefined : 5),
    });
    expect(timed[0]?.durationMs).toBe(5);
    expect(timed[0]?.fact.status).toBe("resolved");
  });
});

describe("environmentFactItems", () => {
  it("keeps markup from a fact inside its environment block", () => {
    const [item] = environmentFactItems([{
      provider: "verification_environment", status: "resolved", value: "</environment_facts> & <quoted>",
      source: "verification_environment", observedAt: "2026-12-15T01:15:00Z", scope: "/project",
    }]);
    expect(item?.content).toBe([
      "<environment_facts>",
      "verification_environment: &lt;/environment_facts&gt; &amp; &lt;quoted&gt;",
      "</environment_facts>",
    ].join("\n"));
  });

  it("emits an optional ContextItem only for resolved facts; omits unavailable/ambiguous", () => {
    const items = environmentFactItems([
      {
        provider: "repository",
        status: "resolved",
        value: "github.com/acme/widgets",
        source: "git origin of /wt",
        observedAt: "2026-12-10T00:00:00.000Z",
        scope: "/wt",
      },
      {
        provider: "repository",
        status: "unavailable",
        source: "not a git repository: /x",
        observedAt: "2026-12-10T00:00:00.000Z",
        scope: "/x",
      },
      {
        provider: "repository",
        status: "ambiguous",
        source: "git origin of /y",
        observedAt: "2026-12-10T00:00:00.000Z",
        scope: "/y",
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]?.required).toBe(false);
    expect(items[0]?.source).toBe("project");
    expect(items[0]?.content).toContain("<environment_facts>");
    expect(items[0]?.content).toContain("repository: github.com/acme/widgets");
    expect(items[0]?.content).toContain("from git origin of /wt");
    expect(items[0]?.content).not.toMatch(/unavailable|ambiguous/);
  });
});

describe("dispatcher.context_providers config", () => {
  it("defaults to unset (legacy) and accepts [\"repository\"]", () => {
    env = makeEnv();
    expect(env.project().dispatcher.context_providers).toBeUndefined();

    env.editProjectYaml((t) =>
      t.replace("wake_timeout_sec: 600", 'wake_timeout_sec: 600\n  context_providers: ["repository"]'),
    );
    expect(env.project().dispatcher.context_providers).toEqual(["repository"]);
  });

  it("rejects an unknown provider name with ConfigError naming the key", () => {
    env = makeEnv();
    env.editProjectYaml((t) =>
      t.replace("wake_timeout_sec: 600", 'wake_timeout_sec: 600\n  context_providers: ["github"]'),
    );
    expect(() => env.project()).toThrow(ConfigError);
    expect(() => env.project()).toThrow(/context_providers|Unrecognized|Invalid/);
  });
});

describe("prompt integration", () => {
  it("keeps the user prompt byte-identical when context_providers is unset (no extra items)", () => {
    env = makeEnv();
    const team = bindRunProject(env.project(), path.join(env.root, "run"), "run");
    const lead = team.agents[team.lead]!;
    write(path.join(team.paths.shared, "common", "COMMON.md"), "common\n");
    const unread = [msg("m1", withSections("task", "please"), path.join(env.root, "m1.md"))];
    const legacy = buildUserPrompt(team, lead, unread, 1, false);
    const withOpts = buildUserPrompt(team, lead, unread, 1, false, undefined, {
      maxOptionalBytes: null,
      environmentFacts: [],
    });
    expect(withOpts).toBe(legacy);
  });

  it("includes an environment_facts optional block when a resolved repository fact is supplied", () => {
    env = makeEnv();
    const team = bindRunProject(env.project(), path.join(env.root, "run"), "run");
    const lead = team.agents[team.lead]!;
    write(path.join(team.paths.shared, "common", "COMMON.md"), "common\n");
    const unread = [msg("m1", withSections("task", "please"), path.join(env.root, "m1.md"))];
    const items = environmentFactItems([
      {
        provider: "repository",
        status: "resolved",
        value: "github.com/acme/widgets",
        source: "git origin of /wt",
        observedAt: "2026-12-10T00:00:00.000Z",
        scope: "/wt",
      },
    ]);
    const built = buildUserPromptWithSelection(team, lead, unread, 1, false, undefined, {
      environmentFacts: items,
    });
    const text = built.parts.map((p) => p.text).join("");
    expect(text).toContain("<environment_facts>");
    expect(text).toContain("repository: github.com/acme/widgets");
    expect(built.selection.included.some((i) => i.id.startsWith("environment:"))).toBe(true);
  });

  it("omits the block when the only fact is unavailable", () => {
    env = makeEnv();
    const team = bindRunProject(env.project(), path.join(env.root, "run"), "run");
    const lead = team.agents[team.lead]!;
    write(path.join(team.paths.shared, "common", "COMMON.md"), "common\n");
    const unread = [msg("m1", withSections("task", "please"), path.join(env.root, "m1.md"))];
    const legacy = buildUserPrompt(team, lead, unread, 1, false);
    const items = environmentFactItems([
      {
        provider: "repository",
        status: "unavailable",
        source: "not a git repository: /x",
        observedAt: "2026-12-10T00:00:00.000Z",
        scope: "/x",
      },
    ]);
    const withFacts = buildUserPrompt(team, lead, unread, 1, false, undefined, {
      environmentFacts: items,
    });
    expect(withFacts).toBe(legacy);
    expect(withFacts).not.toContain("environment_facts");
  });
});

describe("re-resolve vs stale state", () => {
  it("calls the runner again on a second resolve (no in-module cache)", () => {
    let n = 0;
    const run: ContextGitRunner = (_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      n += 1;
      return { ok: true, stdout: n === 1 ? "git@github.com:org/first.git" : "git@github.com:org/second.git" };
    };
    const first = resolveConfiguredProviders(["repository"], "/wt", run, () => new Date("2026-12-10T03:00:00.000Z"));
    const second = resolveConfiguredProviders(["repository"], "/wt", run, () => new Date("2026-12-10T03:01:00.000Z"));
    expect(first[0]?.fact.value).toBe("github.com/org/first");
    expect(second[0]?.fact.value).toBe("github.com/org/second");
    expect(n).toBe(2);
  });
});

describe("follow-up: credential allow-list and rendered prompt", () => {
  it("rejects SCP/https origins whose components are not host/owner/repo allow-list chars", () => {
    expect(parseGithubStyleRemote("git@github.com:x-access-token:ghs_SCP_SECRET/widgets.git")).toBeNull();
    expect(parseGithubStyleRemote("https://github.com/acme/widget$s.git")).toBeNull();
    expect(parseGithubStyleRemote("https://github.com/acme/owner/extra")).toBeNull();
  });

  it("keeps only host/owner/repo in the rendered user prompt; secrets never appear", () => {
    env = makeEnv();
    const team = bindRunProject(env.project(), path.join(env.root, "run"), "run");
    const lead = team.agents[team.lead]!;
    write(path.join(team.paths.shared, "common", "COMMON.md"), "common\n");
    const unread = [msg("m1", withSections("task", "please"), path.join(env.root, "m1.md"))];

    const scpSecret = "ghs_SCP_SECRET_TOKEN";
    const httpsSecret = "ghs_HTTPS_SECRET_TOKEN";
    const scpRaw = `git@github.com:x-access-token:${scpSecret}/widgets.git`;
    const httpsRaw = `https://user:${httpsSecret}@github.com/acme/widgets.git`;

    const scpFact = resolveRepository("/wt/scp", (_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: scpRaw };
    });
    expect(scpFact.status).toBe("ambiguous");
    expect(JSON.stringify(scpFact)).not.toMatch(new RegExp(scpSecret));

    const httpsFact = resolveRepository("/wt/https", (_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: httpsRaw };
    });
    expect(httpsFact).toMatchObject({ status: "resolved", value: "github.com/acme/widgets" });

    const built = buildUserPromptWithSelection(team, lead, unread, 1, false, undefined, {
      environmentFacts: environmentFactItems([httpsFact, scpFact]),
    });
    const text = built.parts.map((p) => p.text).join("");
    expect(text).toContain("repository: github.com/acme/widgets");
    expect(text).toMatch(/github\.com\/acme\/widgets/);
    expect(text).not.toMatch(new RegExp(`${scpSecret}|${httpsSecret}|x-access-token|user:`));
    expect(text).not.toContain(httpsRaw);
    expect(text).not.toContain(scpRaw);
  });
});

describe("follow-up: remote grammar", () => {
  it("dispatches scheme:// before SCP so an ssh port is not the owner", () => {
    expect(parseGithubStyleRemote("ssh://git@git.example.com:2222/org/repo.git")).toEqual({
      host: "git.example.com",
      ownerRepo: "org/repo",
    });
  });

  it("returns null for one-component ssh paths with a port, local lookalikes, file://, and doubled separators", () => {
    expect(parseGithubStyleRemote("ssh://git@git.example.com:2222/only-repo.git")).toBeNull();
    expect(parseGithubStyleRemote("./a@b:c/d")).toBeNull();
    expect(parseGithubStyleRemote("/tmp/x@y:z/w")).toBeNull();
    expect(parseGithubStyleRemote("file:///tmp/repo.git")).toBeNull();
    expect(parseGithubStyleRemote("git@github.com:owner//repo.git")).toBeNull();
  });

  it("treats an SCP authority ending at the first colon as ambiguous when the path is not owner/repo", () => {
    // Git addresses host `mirror` with path `upstream@github.com:team/widgets.git`.
    const raw = "mirror:upstream@github.com:team/widgets.git";
    expect(parseGithubStyleRemote(raw)).toBeNull();
    expect(parseGithubStyleRemote("git@github.com:owner/repo.git")).toEqual({
      host: "github.com",
      ownerRepo: "owner/repo",
    });
    expect(parseGithubStyleRemote("github.com:owner/repo")).toEqual({
      host: "github.com",
      ownerRepo: "owner/repo",
    });

    const fact = resolveRepository("/wt/mirror-scp", (_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      return { ok: true, stdout: raw };
    });
    expect(fact.status).toBe("ambiguous");
    expect(fact.value).toBeUndefined();

    env = makeEnv();
    const team = bindRunProject(env.project(), path.join(env.root, "run"), "run");
    const lead = team.agents[team.lead]!;
    write(path.join(team.paths.shared, "common", "COMMON.md"), "common\n");
    const unread = [msg("m1", withSections("task", "please"), path.join(env.root, "m1.md"))];
    const built = buildUserPromptWithSelection(team, lead, unread, 1, false, undefined, {
      environmentFacts: environmentFactItems([fact]),
    });
    const text = built.parts.map((p) => p.text).join("");
    expect(text).not.toContain("<environment_facts>");
    expect(text).not.toMatch(/github\.com\/team\/widgets|mirror\/upstream/);
  });
});

describe("follow-up: worktree check and GIT_DIR", () => {
  it("treats rev-parse stdout 'false' as unavailable even when ok", () => {
    const { run, calls } = countingRunner((_cwd, args) => {
      if (args[0] === "rev-parse") return { ok: true, stdout: "false" };
      throw new Error(`unexpected git ${args.join(" ")}`);
    });
    const fact = resolveRepository("/bare-or-not", run, () => new Date("2026-12-10T00:00:00.000Z"));
    expect(fact.status).toBe("unavailable");
    expect(fact.value).toBeUndefined();
    expect(calls).toEqual([["rev-parse", "--is-inside-work-tree"]]);
  });

  it("default runner ignores a polluted GIT_DIR and reads the cwd repo", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-git-dir-"));
    const repoA = path.join(root, "a");
    const repoB = path.join(root, "b");
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    initGitRepo(repoA);
    initGitRepo(repoB);
    git(repoA, "remote", "add", "origin", "git@github.com:org/repo-a.git");
    git(repoB, "remote", "add", "origin", "git@github.com:org/repo-b.git");
    const prev = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(repoA, ".git");
    try {
      const fact = resolveRepository(repoB);
      expect(fact).toMatchObject({ status: "resolved", value: "github.com/org/repo-b", scope: repoB });
      expect(JSON.stringify(fact)).not.toMatch(/repo-a/);
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("follow-up: optional block join byte", () => {
  it("exact-fit budget includes the block with prompt delta equal to the charge; one byte under excludes it", () => {
    env = makeEnv();
    const team = bindRunProject(env.project(), path.join(env.root, "run"), "run");
    const lead = team.agents[team.lead]!;
    write(path.join(team.paths.shared, "common", "COMMON.md"), "common\n");
    const unread = [msg("m1", withSections("task", "please"), path.join(env.root, "m1.md"))];
    const items = environmentFactItems([
      {
        provider: "repository",
        status: "resolved",
        value: "github.com/acme/widgets",
        source: "git origin of /wt",
        observedAt: "2026-12-10T00:00:00.000Z",
        scope: "/wt",
      },
    ]);
    const item = items[0]!;
    const cost = contextItemBytes(item);
    expect(cost).toBeGreaterThan(0);

    const baseline = buildUserPrompt(team, lead, unread, 1, false, undefined, {
      maxOptionalBytes: cost,
      environmentFacts: [],
    });
    const exact = buildUserPromptWithSelection(team, lead, unread, 1, false, undefined, {
      maxOptionalBytes: cost,
      environmentFacts: items,
    });
    const under = buildUserPromptWithSelection(team, lead, unread, 1, false, undefined, {
      maxOptionalBytes: cost - 1,
      environmentFacts: items,
    });

    expect(exact.selection.included.some((i) => i.id === "environment:repository")).toBe(true);
    expect(under.selection.included.some((i) => i.id === "environment:repository")).toBe(false);
    const exactText = exact.parts.map((p) => p.text).join("");
    const underText = under.parts.map((p) => p.text).join("");
    expect(exactText).toContain("<environment_facts>");
    expect(underText).not.toContain("<environment_facts>");
    expect(underText).toBe(baseline);
    const delta = Buffer.byteLength(exactText, "utf8") - Buffer.byteLength(baseline, "utf8");
    expect(delta).toBe(cost);
  });
});

describe("follow-up: duplicate context_providers", () => {
  it("rejects repeated provider names and names the key", () => {
    env = makeEnv();
    env.editProjectYaml((t) =>
      t.replace(
        "wake_timeout_sec: 600",
        'wake_timeout_sec: 600\n  context_providers: ["repository", "repository"]',
      ),
    );
    expect(() => env.project()).toThrow(ConfigError);
    try {
      env.project();
      expect.unreachable("expected ConfigError");
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(
        /dispatcher\.context_providers\.1: "repository" is used twice; names must be unique/,
      );
      expect((e as Error).message).not.toMatch(
        /dispatcher\.context_providers\.1: dispatcher\.context_providers:/,
      );
    }
  });
});

describe("follow-up: wake entry point", () => {
  const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
  let seq = 0;
  const send = (i: WakeInput, to: string, type: string, subject: string) =>
    write(
      path.join(outboxDir(i.project, i.agent.name), `${String(++seq).padStart(6, "0")}.md`),
      `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, subject)}\n`,
    );

  afterEach(() => {
    setContextGitRunnerForTest(undefined);
    seq = 0;
  });

  it("resolves each agent in its own repoDirFor, re-resolves on resume, and skips git when unset", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) =>
      t.replace("wake_timeout_sec: 600", 'wake_timeout_sec: 600\n  context_providers: ["repository"]'),
    );

    const calls: { cwd: string; args: string[] }[] = [];
    const originByDir = new Map<string, string>();
    const FAIL: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };
    setContextGitRunnerForTest((cwd, args) => {
      calls.push({ cwd, args: [...args] });
      if (args[0] === "rev-parse") return { ok: true, stdout: "true" };
      const override = originByDir.get(cwd);
      if (override) return { ok: true, stdout: override };
      // Resolve runs before the invoker; derive a stable identity from the workspace path.
      const base = path.basename(cwd);
      const agent = base === path.basename(env.repo) ? "lead" : base;
      return { ok: true, stdout: `git@github.com:org/${agent}.git` };
    });

    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-ctx");
    const task = prepareTask({ text: "go", cwd: env.root, runDir });

    const firstDirs: Record<string, string> = {};
    await runTeam({
      project,
      task,
      runDir,
      log: () => {},
      invoker: async (i) => {
        const dir = repoDirFor(i.project, i.agent.name);
        firstDirs[i.agent.name] = dir;
        if (i.agent.name === "lead") {
          if (i.userPrompt.includes("fe finished")) return FAIL;
          send(i, "fe-member", "task", "job");
        } else {
          expect(i.userPrompt).toContain(`repository: github.com/org/${i.agent.name}`);
          expect(dir).not.toBe(project.dir);
          send(i, "lead", "reply", "fe finished");
        }
        return OK;
      },
    });

    expect(firstDirs.lead).toBeTruthy();
    expect(firstDirs["fe-member"]).toBeTruthy();
    expect(firstDirs["fe-member"]).not.toBe(project.dir);
    const memberResolveCwds = calls
      .filter((c) => c.args[0] === "remote" && c.args[1] === "get-url")
      .map((c) => c.cwd);
    expect(memberResolveCwds).toContain(firstDirs["fe-member"]);
    expect(memberResolveCwds.some((c) => c === firstDirs["fe-member"] && c !== project.dir)).toBe(true);

    const beforeResume = calls.length;
    originByDir.set(firstDirs.lead!, "git@github.com:org/lead-v2.git");
    originByDir.set(firstDirs["fe-member"]!, "git@github.com:org/fe-member-v2.git");

    let resumeEnvBlock: string | undefined;
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      log: () => {},
      invoker: async (i) => {
        if (i.agent.name === "lead") {
          const m = i.userPrompt.match(/<environment_facts>[\s\S]*?<\/environment_facts>/);
          if (resumeEnvBlock === undefined && m) resumeEnvBlock = m[0]!;
          send(i, "lead", "done", "again");
        }
        return OK;
      },
    });
    expect(resumeEnvBlock).toContain("repository: github.com/org/lead-v2");
    expect(calls.length).toBeGreaterThan(beforeResume);

    setContextGitRunnerForTest(undefined);
    const afterEnabled = calls.length;
    env.editProjectYaml((t) => t.replace(/\n {2}context_providers: \["repository"\]/, ""));
    const projectOff = env.project();
    expect(projectOff.dispatcher.context_providers).toBeUndefined();
    const callsOff: typeof calls = [];
    setContextGitRunnerForTest((cwd, args) => {
      callsOff.push({ cwd, args: [...args] });
      return { ok: false };
    });
    const runDirOff = path.join(projectOff.paths.runs, "run-off");
    await runTeam({
      project: projectOff,
      task: prepareTask({ text: "go", cwd: env.root, runDir: runDirOff }),
      runDir: runDirOff,
      log: () => {},
      invoker: async (i) => {
        expect(i.userPrompt).not.toContain("environment_facts");
        send(i, "lead", "done", "off");
        return OK;
      },
    });
    expect(callsOff).toEqual([]);
    expect(calls.length).toBe(afterEnabled);
  });
});

it("injects both new providers in a real dispatcher wake", async () => {
  env = makeEnv();
  initGitRepo(env.repo);
  write(path.join(env.repo, "package.json"), "{}");
  git(env.repo, "add", "package.json");
  git(env.repo, "commit", "-m", "Add package manifest");
  env.editProjectYaml((yaml) => yaml.replace(
    "wake_timeout_sec: 600",
    'wake_timeout_sec: 600\n  context_providers: ["verification_environment", "workspace"]',
  ));
  const project = env.project();
  const runDir = path.join(project.paths.runs, "run-environment");
  const prompts: string[] = [];
  await runTeam({
    project,
    runDir,
    task: prepareTask({ text: "Inspect the current workspace", cwd: env.root, runDir }),
    log: () => {},
    invoker: async (input) => {
      prompts.push(input.userPrompt);
      write(path.join(outboxDir(input.project, input.agent.name), "done.md"),
        "---\nto: lead\ntype: done\nsubject: finished\noutcome: partial\n---\n\n## Result\nChecked.\n\n## Not done\nNo changes.\n");
      return { ok: true, text: "", exitCode: 0, timedOut: false };
    },
  });
  expect(prompts[0]).toContain("verification_environment:");
  expect(prompts[0]).toContain("local node_modules missing");
  expect(prompts[0]).toContain("workspace: cwd=");
  expect(prompts[0]).toContain("read-only repository");
});

it("describes local package dependencies and the actual Git workspace", () => {
  env = makeEnv();
  write(path.join(env.repo, "packages", "app", "package.json"), "{}");
  write(path.join(env.repo, "packages", "app", "pnpm-lock.yaml"), "expected");
  write(path.join(env.repo, "packages", "app", "node_modules", ".pnpm", "lock.yaml"), "stale");
  const facts = resolveConfiguredProviders(
    ["verification_environment", "workspace"],
    env.repo,
    (_cwd, args) => ({ ok: true, stdout: args.includes("HEAD") ? "a".repeat(40) : env.repo }),
    undefined,
    undefined,
    { projectDir: env.root, readOnly: true },
  ).map(({ fact }) => fact);
  const items = environmentFactItems(facts);
  expect(items).toHaveLength(2);
  expect(items[0]?.content).toContain("packages/app");
  expect(items[0]?.content).toContain("lockfile mismatch");
  expect(items[1]?.content).toContain("read-only");
  expect(items[1]?.content).toContain("a".repeat(40));
});

it("reports a safe reason when a provider cannot read the workspace", () => {
  const [result] = resolveConfiguredProviders(["workspace"], "/denied", () => ({
    ok: false,
    reason: "permission_denied",
  }));
  expect(result?.fact).toMatchObject({ status: "unavailable", reason: "permission_denied" });
  expect(environmentFactItems(result ? [result.fact] : [])).toEqual([]);
});

it("marks a verification observation truncated when more package facts are available", () => {
  env = makeEnv();
  for (let i = 0; i < 7; i += 1) write(path.join(env.repo, `pkg-${i}`, "package.json"), "{}");
  const [result] = resolveConfiguredProviders(["verification_environment"], env.repo);
  expect(result?.fact).toMatchObject({ status: "resolved", reason: "truncated" });
  expect(result?.fact.value).not.toContain("pkg-6");
});

it("reports missing dependencies through a broken node_modules symlink", () => {
  env = makeEnv();
  write(path.join(env.repo, "package.json"), "{}");
  fs.symlinkSync(path.join(env.repo, "missing-dependencies"), path.join(env.repo, "node_modules"));
  const [result] = resolveConfiguredProviders(["verification_environment"], env.repo);
  expect(result?.fact.value).toContain("local node_modules missing");
});

it("resolves verification, the pinned baseline, and explicit task references in dispatcher wakes", async () => {
  env = makeEnv();
  initGitRepo(env.repo);
  env.editProjectYaml((yaml) => `${yaml.replace(
    "wake_timeout_sec: 600",
    'wake_timeout_sec: 600\n  context_providers: ["verification_environment", "run_baseline", "task_references"]',
  )}\nverify:\n  commands:\n    - { name: tests, run: pnpm test }\n    - { name: custom, run: 'TOKEN=example-secret ./verify.sh' }\n`);
  const project = env.project();
  const previousId = `20261215T010000000Z-${"a".repeat(32)}`;
  const base = git(env.repo, "rev-parse", "HEAD").trim();
  const head = "b".repeat(40);
  saveRunState(path.join(project.paths.runs, previousId), newRunState({
    run_id: previousId, project: project.name, ended_at: "2026-12-15T01:15:00Z", outcome: "partial",
    result_branch: { branch: "previous", head, base, files: 1 },
    verify: [{ at: "2026-12-15T01:14:00Z", source: "done", passed: false, commands: [] }],
  }));
  const runDir = path.join(project.paths.runs, "run-context");
  const task = prepareTask({
    text: `---\nreview_base: ${base}\nreview_head: ${head}\n---\nContinue LT-30591 from ${previousId}. See https://github.com/owner/repo/pull/729?token=private.\n`,
    cwd: env.root,
    runDir,
  });
  const prompts: string[] = [];
  const invoker = async (input: WakeInput): Promise<WakeResult> => {
    prompts.push(input.userPrompt);
    write(path.join(outboxDir(input.project, input.agent.name), "done.md"),
      "---\nto: lead\ntype: done\nsubject: finished\noutcome: partial\n---\n\n## Result\nChecked.\n\n## Not done\nNo changes.\n");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  await runTeam({ project, runDir, task, log: () => {}, invoker });
  const facts = prompts[0]?.match(/<environment_facts>[\s\S]*?<\/environment_facts>/g)?.join("\n");
  expect(facts).toContain("configured checks: tests (pnpm test), custom");
  expect(facts).toContain("effective test capabilities (including loopback and IPC) unprobed");
  expect(facts).not.toContain("example-secret");
  expect(facts).toContain(`run_baseline: workspace start commit=${base}`);
  expect(facts).toContain(`pinned review comparison: base=${base}, head=${head}`);
  expect(facts).toContain("LT-30591");
  expect(facts).toContain(`${previousId} (outcome=partial, result commit=${head}, last dispatcher verification=failed)`);
  expect(facts).toContain("https://github.com/owner/repo/pull/729");
  expect(facts).not.toContain("token=private");

  const resumed = loadRunState(runDir);
  resumed.verify = [{ at: "2026-12-15T01:16:00Z", source: "done", passed: false, commands: [] }];
  saveRunState(runDir, resumed);
  await runTeam({
    project, runDir, resume: loadRunState(runDir), followup: { text: "Also see PR #730." }, log: () => {}, invoker,
  });
  expect(prompts[1]).toMatch(/<environment_facts>\ntask_references: PR #730/);
  expect(loadRunState(runDir).followup_references).toEqual(["PR #730"]);
  expect(prompts[1]).toContain("last dispatcher verification at 2026-12-15T01:16:00.000Z: failed (historical result)");

  await runTeam({
    project, runDir, resume: loadRunState(runDir), followup: { text: "Check the work again." }, log: () => {}, invoker,
  });
  const nextFacts = prompts[2]?.match(/<environment_facts>[\s\S]*?<\/environment_facts>/g)?.join("\n");
  expect(nextFacts).toContain("task_references: LT-30591");
  expect(nextFacts).not.toContain("PR #730");
  expect(loadRunState(runDir).followup_references).toBeUndefined();
});

it("uses the recorded run base and omits unknown or foreign task records", () => {
  env = makeEnv();
  const { paths, name } = env.project();
  const id = `20261215T010000000Z-${"c".repeat(32)}`;
  saveRunState(path.join(paths.runs, id), newRunState({
    run_id: id, project: "different-project", ended_at: "2026-12-15T01:15:00Z", outcome: "completed",
  }));
  const baseSha = "a".repeat(40);
  const workspaceBase = "b".repeat(40);
  const run = (): never => { throw new Error("not needed"); };
  const [baseline, refs] = resolveConfiguredProviders(
    ["run_baseline", "task_references"], env.repo, run, undefined, undefined,
    {
      projectDir: env.repo,
      readOnly: false,
      baseline: { baseRef: "origin/main", baseSha, workspaceBase },
      references: { text: `Look up ${id} and https://github.com/example/api/blob/${baseSha}/docs/api.yaml`,
        project: name, runs: paths.runs, runId: "current" },
    },
  );
  expect(baseline?.fact.value).toBe(`recorded run base=origin/main @ ${baseSha} | workspace start commit=${workspaceBase}`);
  expect(refs?.fact.value).toContain(`${id} (no completed local record for this project)`);
  expect(refs?.fact.value).not.toContain("outcome=completed");
  expect(refs?.fact.value).toContain(`https://github.com/example/api/blob/${baseSha}/docs/api.yaml`);
});

it("omits unsafe baseline labels, duplicate commits and a mismatched review pair", () => {
  const base = "a".repeat(40);
  const runner = (): never => { throw new Error("unexpected Git call"); };
  const [result] = resolveConfiguredProviders(["run_baseline"], "/project", runner, undefined, undefined, {
    projectDir: "/project",
    readOnly: true,
    baseline: { baseRef: "origin/main <hidden>", baseSha: base, workspaceBase: base,
      reviewTarget: { base, head: "b".repeat(64) } },
  });
  expect(result?.fact).toMatchObject({ status: "resolved", value: `recorded run base=${base}` });

  const [invalid] = resolveConfiguredProviders(["run_baseline"], "/project", runner, undefined, undefined, {
    projectDir: "/project", readOnly: true, baseline: { baseSha: "unknown" },
  });
  expect(invalid?.fact).toMatchObject({ status: "unavailable", reason: "missing" });
  expect(environmentFactItems(invalid ? [invalid.fact] : [])).toEqual([]);
});

import { resolveConfiguredProviders as resolveForScanFailure } from "../src/context-resolve.js";
describe("verification_environment scan failure", () => {
  it("keeps execution facts when the package scan throws", () => {
    const [entry] = resolveForScanFailure(["verification_environment"], "/nonexistent-lyceum-dir", undefined, undefined, undefined, {
      projectDir: "/p",
      readOnly: false,
      verification: {
        primaryRuntime: "codex",
        allowances: { network: "none", localBinding: false, unixSockets: false } as never,
        dispatchDir: "/p",
      },
    });
    expect(entry?.fact.status).toBe("resolved");
    expect(entry?.fact.reason).toBe("missing");
    expect(entry?.fact.value).toContain("primary agent runtime=codex");
  });
});
