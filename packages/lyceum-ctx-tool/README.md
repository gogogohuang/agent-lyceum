# lyceum-ctx-tool

A read-only CLI and TypeScript ESM SDK for assembling project context. Load required rules and local verification facts, search memory for a task, and retrieve an authorized source when you need its contents. The caller decides when to invoke the tool and how to use the result.

Requires Node.js 22 or later. Source reads use the pinned filesystem backend on Linux with procfs and on macOS with the required no-follow flags. An unavailable backend fails closed.

## Install and try it

No install and no configuration needed. From the root of any project:

```sh
npx lyceum-ctx-tool@latest brief --query 'retry jitter seed' --format markdown
npx lyceum-ctx-tool@latest search 'retry jitter seed'
npx lyceum-ctx-tool@latest get 'HANDLE_FROM_SEARCH' --max-bytes 4096
npx lyceum-ctx-tool@latest inspect      # show what was auto-discovered
```

With `npx`, name the package (`lyceum-ctx-tool`), not the command (`lyceum-ctx`). To install it in a project, run `npm install -D lyceum-ctx-tool`; then `npx lyceum-ctx <command>` works.

### Zero-config discovery

With no `.ctx/config.json` and no source flags, the tool scans the working directory (breadth-first, up to 3 levels deep and 2000 entries; skips symlinks, hidden directories other than `.memory`/`.claude`, `node_modules`, `dist`, and home-directory folders such as `Library`) and classifies what it finds:

| Found | Classified as |
| --- | --- |
| `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.github/copilot-instructions.md` | required rules |
| a directory named `memory`/`.memory`, or containing `MEMORY.md`, or with 2+ Markdown notes that have YAML frontmatter (up to 8) | project memory |
| any of the above found | plus local verification facts |

Discovery trusts the repository the same way `AGENTS.md` does: a repository you do not control can place a notes folder that is then offered as memory (data, never instructions). Use a config file to pin the exact sources. If the scan stops early (2000 entries or 8 memory directories), `inspect` and `brief` report a `discovery_incomplete` warning, and `inspect` shows `"discovered": true`. Memory ids derive from the path (`memory-docs-notes`) so they stay stable as directories are added.

An empty directory discovers nothing. A config file, source flags, or `config: false` in the SDK turn discovery off.

Use `--format markdown` for Markdown. JSON is the default. Results go to stdout. Diagnostics are available in the result and are also printed to stderr. Exit codes are stable.

| Code | Meaning |
| --- | --- |
| 0 | Command completed. An empty search is a valid result. |
| 1 | Internal error |
| 2 | Invalid arguments or configuration |
| 3 | Required context could not be read completely. A partial result is available. |
| 4 | Handle could not be resolved or read |

## Configuration and roots

The default config is `.ctx/config.json`, looked up only in the current working directory or the directory supplied with `--cwd`. The tool resolves relative roots from the config file's directory. SDK inline config and CLI root flags resolve relative roots from the working directory. With no config and no explicit sources, well-known files are auto-discovered (see above); an empty directory gives an empty result.

```json
{
  "version": 1,
  "roots": { "repo": "..", "memory": "../memory" },
  "sources": [
    { "id": "project", "kind": "rules", "root": "repo", "file": "AGENTS.md", "required": true },
    { "id": "checks", "kind": "environment", "root": "repo" },
    { "id": "decisions", "kind": "memory", "root": "memory", "scope": "project", "priority": 10 }
  ],
  "budget": 8000
}
```

The implicit config can grant access only inside the working directory. Pass an explicit `--config <file>` or an inline SDK config to authorize roots outside that directory. Review the roots in a config before granting access. The tool rejects symlinks in source reads, including in roots, and rejects source paths that traverse outside their root. It reads regular files with bounded limits and does not run source instructions. Verification facts report local package layout and lockfile observations using the same checks as Lyceum. The standalone reader skips symlinked paths and keeps filesystem access inside the declared root.

Rules name exact relative files. Environment sources inspect the configured directory. Both are included in a brief subject to optional selection. Memory sources use existing Markdown and optional YAML frontmatter, with `MEMORY.md` as an optional index. Search uses Lyceum keyword weights, ranking, scope and supersession rules. A brief with a query includes handles without embedding the matched excerpts. Search returns up to five matches with excerpts and reasons. Use `get` to read the current source by handle. Handles are stable for the same root, source ID, scope and relative file. They identify sources within current authorization and can become unavailable if sources move or access changes.

All scopes configured for the invocation are admitted by default. Set `--scope` one or more times to admit a subset of `global`, `project`, `task`, `shared-global`, and `shared-project`. Selection retains all required items from the admitted scopes and reports required sources excluded by an explicit scope filter. The budget applies to optional UTF-8 content bytes and any framing bytes a custom provider declares. JSON and Markdown formatting add their own bytes. A required item exceeding the budget stays included and is diagnosed. Unreadable or oversized required files report errors. A single rules or retrieved file is capped at 1 MiB. Memory and its excerpts are labeled as data.

Explicit CLI sources are available with no config file.

```sh
lyceum-ctx brief --root repo=. --rules project=repo:AGENTS.md --environment checks=repo
lyceum-ctx search --root notes=./memory --memory decisions=notes:project 'retry jitter'
```

Use the same root and source flags with `get`. The corresponding SDK functions accept a config path, an inline config, or `config: false` to skip the default config.

## SDK

```ts
import { get, inspect, resolve, search } from "lyceum-ctx-tool";
import { collect, select, type ContextProvider, type ContextSelector } from "lyceum-ctx-tool/core";

const request = { cwd: "/path/to/project", query: "retry jitter seed" };
const brief = resolve({ ...request, explain: true });
const result = search(request);
const handle = result.matches[0]?.handle;
const document = handle ? get({ cwd: request.cwd, handle }) : undefined;
const effective = inspect({ cwd: request.cwd });
```

A `ContextProvider` supplies items for a request. Use `collect` and `select` directly, or pass custom providers and a `ContextSelector` to `resolve`. Selectors can return items from the candidates they receive. The resolver preserves the required items and validates the resulting optional byte total. The SDK exports Zod config validation, TypeScript declarations and a `ContextResolver` callable type.

## Core and verification

The package owns the selector, repository fact parsing and projection, memory ranking and safe filesystem reads, and verification-environment observations. Its runtime dependencies are Commander, YAML and Zod. The package also includes the Node type dependency used by the core declarations. Lyceum builds directly against the same core sources and ships their compiled modules with its CLI. Its dispatcher keeps the agent memory-root mapping, workspace and run providers, verification execution facts and prompt rendering. The standalone entry point uses explicit source configuration and does not create project files.

The repository's existing context-budget golden fixtures and #246 memory fixtures cover runtime rendering and retrieval. The standalone tests exercise byte budgets, missing and conflicting sources, scope enforcement and symlink rejection. The pack check installs the tarball into a fresh project, typechecks the public imports, and compares CLI and SDK outputs for a complete brief, search and get.

```sh
npm --prefix packages/lyceum-ctx-tool run typecheck
npm --prefix packages/lyceum-ctx-tool run lint
npm --prefix packages/lyceum-ctx-tool test
npm --prefix packages/lyceum-ctx-tool run build
npm --prefix packages/lyceum-ctx-tool run check:pack
```

`check:pack` installs the packed tarball and its dependencies from the npm registry. Set `LYCEUM_CTX_PACK_OFFLINE=1` to install from the local npm cache only.

The repository includes a standalone TS/React project, a Codex skill, an SDK example and a repeatable baseline comparison under `examples/native-context`.

| Change | Regression coverage |
| --- | --- |
| Shared selection, runtime adapters and byte-exact prompts | `context-select.test.ts`, `context-resolve.test.ts`, `context-budget.test.ts`, `memory-retrieval-wiring.test.ts` |
| Runtime baseline facts, follow-up references and verification reporting | `context-resolve.test.ts` and `context-resolution-metrics.test.ts` exercise dispatcher wakes and provider output. `run-store.test.ts`, `task-references.test.ts` and `verification-environment.test.ts` cover persistence, reference boundaries and verification detail. |
| Shared ranking, scoped filesystem reads and Darwin helper | `memory-retrieval.test.ts`, `memory-retrieval-fs.test.ts`, `memory-retrieval-darwin.test.ts`, `context-quality-memory.test.ts` |
| SDK providers, selection, config, all CLI commands, budgets and authorized handles | `lyceum-ctx-tool.test.ts` |
| Packaged runtime entry point, source and build layouts, and core change detection | `code-change.test.ts`, `eval-snapshot.test.ts`, root `check:pack` |
| Standalone install, declarations and CLI/SDK equivalence | Standalone `check:pack`, including the React fixture's Node test |
| Native skill and comparison runner | `native-context-evaluation.test.ts` and the six live Codex runs in the example report |
