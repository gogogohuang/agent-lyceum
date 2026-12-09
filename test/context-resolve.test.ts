/**
 * #213 S1 — opt-in Context Resolver (repository provider).
 * Unit tests use fake runners only (no network, no real git).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  environmentFactItems,
  parseGithubStyleRemote,
  resolveConfiguredProviders,
  resolveRepository,
  type ContextGitRunner,
} from "../src/context-resolve.js";
import { ConfigError } from "../src/config.js";
import { buildUserPrompt, buildUserPromptWithSelection } from "../src/prompt.js";
import { bindRunProject } from "../src/run-store.js";
import type { Message } from "../src/mailbox.js";
import { makeEnv, withSections, write, type TestEnv } from "./helpers.js";
import path from "node:path";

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
    expect(facts[0]?.status).toBe("resolved");
    expect(facts[0]?.value).toBe("github.com/acme/a");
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
    expect(a[0]?.value).toBe("github.com/org/alice");
    expect(b[0]?.value).toBe("github.com/org/bob");
    expect(a[0]?.scope).not.toBe(b[0]?.scope);
  });
});

describe("environmentFactItems", () => {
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
    expect(first[0]?.value).toBe("github.com/org/first");
    expect(second[0]?.value).toBe("github.com/org/second");
    expect(n).toBe(2);
  });
});
