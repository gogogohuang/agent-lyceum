import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, resolveMemoryRetrievalSettings } from "../src/config.js";
import { MEMORY_RETRIEVAL_DEFAULTS } from "../src/memory-retrieval.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function setMemoryRetrieval(block: string): void {
  env.editProjectYaml((t) =>
    t.includes("memory_retrieval:")
      ? t.replace(/\n  memory_retrieval:[\s\S]*?(?=\n  [a-z_]+:|\nagents:)/, `\n  memory_retrieval:\n${block}`)
      : t.replace("wake_timeout_sec: 600", `wake_timeout_sec: 600\n  memory_retrieval:\n${block}`),
  );
}

function clearMemoryRetrieval(): void {
  env.editProjectYaml((t) => t.replace(/\n  memory_retrieval:[\s\S]*?(?=\n  [a-z_]+:|\nagents:)/, "\n"));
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

    for (const bad of ["-1", "101", "1.5", '"hi"']) {
      setMemoryRetrieval(`    enabled: true\n    weights:\n      title: ${bad}\n`);
      expect(() => env.project()).toThrow(ConfigError);
      clearMemoryRetrieval();
    }

    setMemoryRetrieval("    enabled: true\n    weights:\n      title: 0\n      tag: 0\n      path: 0\n      content: 0\n");
    expect(() => env.project()).toThrow(ConfigError);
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
