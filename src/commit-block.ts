/** Told to every solo agent up front: the Codex sandbox cannot write the shared `.git`, and nobody needs it to. */
export const SOLO_COMMIT_RULE =
  "- Do not stage, commit, push or switch branches, even when the task mentions a commit: the dispatcher commits everything you leave in the repository directory after you finish, and any review reads that commit. Your sandbox may refuse writes to `.git`; that is expected, so do not work around it. Uncommitted changes are not unfinished work: never list them under `## Not done` or report `partial`/`blocked` because of them.";

/** Sent back once when a report that is not `completed` mentions a refused Git write. The agent, not the dispatcher, says which case it is. */
export const COMMIT_BLOCK_REPLY =
  "The run was not ended. Your report is not `completed` and mentions a Git write that was refused. You do not need to commit: the dispatcher commits the files in the repository directory after you finish. Do not retry Git.\n\n" +
  "- If committing was the only thing left, send `type: done` again with `outcome: completed` and all required headings (`## Result`, `## Files`, `## Verification`, `## Decisions`, `## Not done`). Count checklist steps that only ask for a commit as done.\n" +
  "- If anything else is unfinished, failing or unverified, finish it if you can. Otherwise send the same outcome again and list what is left; it will be accepted as it is.\n\n" +
  "Do not report `completed` for work that is not done. This is asked only once.";

const GIT_WRITE = /\.git\b|\bindex\.lock\b|\bgit\s+(?:add|commit|stash)\b|\b(?:un)?commit(?:ted|ting)?\b|提交/i;
const REFUSED = /\bpermission\b|not permitted|\bdenied\b|read-only file system|\bsandbox|\bEPERM\b|\bEACCES\b|權限|沙盒|沙箱|拒絕/i;

/**
 * Whether a report mentions a refused Git write. Deliberately loose: a match never changes an outcome, it only asks the agent
 * once whether anything else is left, so a false match costs one wake-up.
 */
export function mentionsCommitBlock(body: string): boolean {
  return body.split(/[。！？!?；;\r\n]|\.\s/u).some(part => GIT_WRITE.test(part) && REFUSED.test(part));
}
