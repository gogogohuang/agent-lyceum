import path from "node:path";
import { expect, it } from "vitest";
import { makeEnv, write } from "./helpers.js";
import { resolveGuideline } from "../src/playbook-guideline.js";
it("prefers project guidance over global and records missing", () => {
  const env = makeEnv();
  try {
    const p = env.project();
    expect(resolveGuideline(p, "fix")).toBe("missing");
    for (const root of [env.home, p.paths.root]) {
      write(path.join(root, "playbooks/fix/PLAYBOOK.md"), root);
      expect(resolveGuideline(p, "fix")).toMatchObject({ text: root });
    }
  } finally {
    env.cleanup();
  }
});
