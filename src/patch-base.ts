import { execFileSync } from "node:child_process";

/**
 * Where the agent's own work starts. After the agent merges the base branch into its task branch, the merge base of the head and
 * that branch moves up to the merge, so a diff from it leaves out every commit that came in with the merge. Without a base ref,
 * or when the merge base cannot be read, it is the base sha, as it always was.
 * `git` runs `git <args>` and returns its output (undefined on failure); the default runs plain git in `dir`, a caller whose
 * `dir` an agent can write passes its pinned runner.
 */
export function patchBaseFor(dir: string, head: string, baseSha: string, baseRef?: string, git?: (args: string[]) => string | undefined): string {
  if (!baseRef) return baseSha;
  const run = git ?? ((args: string[]) => {
    try {
      return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return undefined;
    }
  });
  const out = run(["merge-base", head, baseRef])?.trim();
  if (!out || !/^[0-9a-f]{40,64}$/.test(out) || out === baseSha) return baseSha;
  // Only a merge base the run started from is a way up: one that is not (the ref moved, or the base is a snapshot outside its history) would add commits to the diff.
  return run(["merge-base", "--is-ancestor", baseSha, out]) === undefined ? baseSha : out;
}
