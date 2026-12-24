import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, resolveMemoryRetrievalSettings } from "../src/config.js";
import { MEMORY_RETRIEVAL_DEFAULTS } from "../src/memory-retrieval.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function setMemoryRetrieval(block: string): void {
  env.editProjectYaml((t) =>
    t.includes("memory_retrieval:")
      ? t.replace(/\n {2}memory_retrieval:[\s\S]*?(?=\n {2}[a-z_]+:|\nagents:)/, `\n  memory_retrieval:\n${block}`)
      : t.replace("wake_timeout_sec: 600", `wake_timeout_sec: 600\n  memory_retrieval:\n${block}`),
  );
}

function clearMemoryRetrieval(): void {
  env.editProjectYaml((t) => t.replace(/\n {2}memory_retrieval:[\s\S]*?(?=\n {2}[a-z_]+:|\nagents:)/, "\n"));
}

describe("dispatcher.memory_retrieval config", () => {
  it("absent key or enabled:false resolves to null (off)", () => {
    env = makeEnv();
    expect(env.project().dispatcher.memory_retrieval).toBeUndefined();
    expect(resolveMemoryRetrievalSettings(env.project())).toBeNull();

    setMemoryRetrieval("    enabled: false\n");
    expect(env.project().dispatcher.memory_retrieval).toEqual({ enabled: false });
    expect(resolveMemoryRetrievalSettings(env.project())).toBeNull();
  });

  it("enabled:true applies top_k and weights defaults", () => {
    env = makeEnv();
    setMemoryRetrieval("    enabled: true\n");
    const project = env.project();
    expect(project.dispatcher.memory_retrieval).toEqual({ enabled: true });
    expect(resolveMemoryRetrievalSettings(project)).toEqual(MEMORY_RETRIEVAL_DEFAULTS);
  });

  it("rejects missing enabled, out-of-bound top_k/weights, and all-zero resolved weights", () => {
    env = makeEnv();

    setMemoryRetrieval("    top_k: 5\n");
    expect(() => env.project()).toThrow(ConfigError);
    clearMemoryRetrieval();

    for (const bad of ["0", "51", "1.5", '"five"']) {
      setMemoryRetrieval(`    enabled: true\n    top_k: ${bad}\n`);
      expect(() => env.project()).toThrow(ConfigError);
      clearMemoryRetrieval();
    }

    for (const w of ["title", "tag", "path", "content"]) {
      for (const bad of ["-1", "101", "1.5", '"hi"']) {
        setMemoryRetrieval(`    enabled: true\n    weights:\n      ${w}: ${bad}\n`);
        expect(() => env.project()).toThrow(ConfigError);
        clearMemoryRetrieval();
      }
    }

    setMemoryRetrieval("    enabled: true\n    weights:\n      title: 0\n      tag: 0\n      path: 0\n      content: 0\n");
    expect(() => env.project()).toThrow(ConfigError);
  });

  it("each weight accepts 0 and 100 at the bounds", () => {
    env = makeEnv();
    for (const w of ["title", "tag", "path", "content"]) {
      for (const ok of [0, 100]) {
        // keep one other weight positive so the all-zero rule does not interfere
        const other = w === "title" ? "tag" : "title";
        setMemoryRetrieval(`    enabled: true\n    weights:\n      ${w}: ${ok}\n      ${other}: 1\n`);
        expect(resolveMemoryRetrievalSettings(env.project())!.weights[w as "title"]).toBe(ok);
        clearMemoryRetrieval();
      }
    }
  });

  it("an omitted weight resolves to its own default, checked with the other three at 0", () => {
    env = makeEnv();
    const expected = { title: 3, tag: 3, path: 3, content: 1 } as const;
    for (const omit of ["title", "tag", "path", "content"] as const) {
      const lines = (["title", "tag", "path", "content"] as const)
        .filter((k) => k !== omit)
        .map((k) => `      ${k}: 0\n`)
        .join("");
      setMemoryRetrieval(`    enabled: true\n    weights:\n${lines}`);
      const w = resolveMemoryRetrievalSettings(env.project())!.weights;
      expect(w[omit]).toBe(expected[omit]);
      for (const k of ["title", "tag", "path", "content"] as const) if (k !== omit) expect(w[k]).toBe(0);
      clearMemoryRetrieval();
    }
  });

  it("resolves a valid custom config onto MemoryRetrievalSettings", () => {
    env = makeEnv();
    setMemoryRetrieval(
      "    enabled: true\n    top_k: 7\n    weights:\n      title: 10\n      tag: 0\n      path: 2\n      content: 4\n",
    );
    const project = env.project();
    expect(project.dispatcher.memory_retrieval).toEqual({
      enabled: true,
      top_k: 7,
      weights: { title: 10, tag: 0, path: 2, content: 4 },
    });
    expect(resolveMemoryRetrievalSettings(project)).toEqual({
      topK: 7,
      weights: { title: 10, tag: 0, path: 2, content: 4 },
    });
  });

  it("rejects unknown keys under memory_retrieval like other dispatcher sub-objects", () => {
    env = makeEnv();
    setMemoryRetrieval("    enabled: true\n    extra: 1\n");
    expect(() => env.project()).toThrow(ConfigError);
  });
});
