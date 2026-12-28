# Lyceum Skill acceptance

What has and has not been checked for the [Lyceum Skill](lyceum-skill.md), and the steps for the manual checks. The full criteria are in the linked tickets of [#427](https://github.com/gogogohuang/agent-lyceum/issues/427).

## v1 release gates

Skill 0.1.0 is a Preview. Full v1 acceptance remains open. Preview installation and removal are checked separately. Repeat checks on the final integration commit. Previous test results cannot establish acceptance of a different build.

| Ticket | Required evidence |
|---|---|
| #428–430 | Both Hosts use the Skill, private dispatcher and Web with the same Data root and Run ID. |
| #431 | Independently install and remove Preview on both Hosts without changing preferences. |
| #432 | From separate fresh repositories, run Solo first and Team first. Include authorization refusals and repeated setup. |
| #433 | Verify private receipts and reject retired public routes before writes. |
| #434 | Compare the Skill, private status and Web history using runs created by v1. |
| #435 | Record package provenance, both Hosts, evidence per criterion, outstanding gaps and registry verification. |

## First use

Start four independent profiles, one per Host and first task. Reuse only authorized Host login. Record Node, Git, npm, Host version, model and login status. Check for preinstalled Skills, instructions, caches, project registrations, prior records and environment overrides. Report any inherited instructions. Use isolated test directories and no personal Lyceum data. Keep the installation separate from both roots.

1. Install using the published command in the quick start. Before publication label every local archive check as candidate-only. A scripted runtime or private command cannot stand in for a natural-language Host session.
2. Ask for one self-contained change or give one Epic URL. Record permissions, decisions, dispatch chronology, worktrees, changes, checks and review. Check Web and continue by ID. Cover ambiguous requests, conflicts, limits, evidence gaps and negative cases in #427.
3. Restart and remove only the test preferences. Verify Run IDs, history, Eval sample identities, Memory access and sources. Test read-only preferences and synthetic legacy markers separately. Compare full before/after manifests and hashes. No task or query may write preferences, personas or packaged defaults.
4. Use the same archive for both Hosts. Test install, update, automatic update, refusal, recovery, removal and reinstall. Verify nothing in Config, Data or existing Skills is lost. Check that read-only requests, workers and resume never initiate updates.
5. Run `node scripts/check-pack.mjs --installed --tarball FILE` and record the commit, versions, SHA-256 and inventory. A forbidden file or entry blocks release. After separate authorization verify the exact registry version, dist-tag and artifact integrity and repeat installation.

Any missing Host proof, incomplete ticket, failed test or stale evidence remains a blocker. Record unknown separately from failure and publish no release based on fixture results alone.
