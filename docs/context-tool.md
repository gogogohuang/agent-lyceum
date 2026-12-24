# Context tool (`lyceum-ctx-tool`)

Use the read-only queries or TypeScript SDK in `lyceum-ctx-tool` to load rules, check your environment and search Markdown memory. The separate `run` command launches Codex, which may edit files. See the [package README](../packages/lyceum-ctx-tool/README.md) for details.

## Install and run

The npm package is `lyceum-ctx-tool`; the command it installs is `lyceum-ctx`. Node.js 22 or later is required.

```sh
npx lyceum-ctx-tool@latest inspect
```

With `npx`, name the package, not the command. `npx lyceum-ctx` does not work because no package has that name. `@latest` avoids a stale cached version. To install it in a project, run `npm install -D lyceum-ctx-tool`, after which `npx lyceum-ctx <command>` works.

## run

Start at the root of a trusted, ordinary Git clone (linked worktrees are unsupported). Sign in to Codex CLI 0.179.0 with access to `gpt-6.3-astra`. Codex uses your local permissions.

```sh
npx lyceum-ctx-tool@0.5.0 run "Review the retry limit in api/retry.js"
```

Include one existing repo-relative file path as a separate word. This example passes `AGENTS.md`, `api/AGENTS.md` and the task to Codex. If either rule file is missing or the full prompt exceeds 32 KiB, the command exits with code 3 before launch. `run` skips ctx configuration and memory search. The discovery behavior below applies to queries.

## Zero-config

Run it in any project root with no setup. The tool scans the directory (3 levels deep, no symlinks, skipping `node_modules`, `.git`, `dist`) and classifies what it finds: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules` and `.github/copilot-instructions.md` become rules; any directory named `memory`, containing `MEMORY.md`, or holding two or more Markdown notes with YAML frontmatter becomes searchable memory; verification facts are added. Run `inspect` to see what was found. If the scan stops early (2000 entries or 8 memory directories) a `discovery_incomplete` warning is reported; memory ids derive from the path, e.g. `memory-docs-notes`. Discovery trusts the repository like `AGENTS.md` does, so pin sources with a config for repositories you do not control. Create `.ctx/config.json` only to change this; a config, source flags, or SDK `config: false` turn discovery off.

## Set up a project

Create three things in the project root. Only the config file is required.

```
your-project/
├── AGENTS.md              # rules to always load
├── memory/                # Markdown notes, optional YAML frontmatter
│   ├── MEMORY.md          # optional index
│   └── retry-jitter.md
└── .ctx/config.json
```

```json
{
  "version": 1,
  "roots": { "repo": "..", "memory": "../memory" },
  "sources": [
    { "id": "project", "kind": "rules", "root": "repo", "file": "AGENTS.md", "required": true },
    { "id": "checks", "kind": "environment", "root": "repo" },
    { "id": "decisions", "kind": "memory", "root": "memory", "scope": "project" }
  ],
  "budget": 8000
}
```

Relative `roots` are resolved from the folder that holds the config file, here `.ctx/`, so `..` is the project root. The tool looks for `.ctx/config.json` only in the working directory or the directory given with `--cwd`.

There are three kinds of source:

| Kind | What it loads |
|---|---|
| `rules` | One named file, always included. `required: true` keeps it even when it exceeds the budget. |
| `environment` | Local verification facts for a directory, such as package layout and lockfile state. |
| `memory` | Markdown notes that `search` can rank and `get` can read. |

## Pick the cheapest way in

| What you know | What to do |
|---|---|
| The file's path | Read the file directly. The tool only adds text here. |
| The topic, not the location | `search --compact`, then `get` the match you need. |
| Neither the rules nor the background | `brief`. Add `--loaded` for rules you already hold. |

## The four commands

Each example below starts with `npx lyceum-ctx-tool@latest`, which is left out.

### inspect

```sh
inspect
```

Shows the effective config, each source and its diagnostics. Run it first to confirm every root and source resolved.

### brief

```sh
brief --query 'retry jitter' --format markdown --max-bytes 4000
```

Produces the context to hand to an agent. The rules are included in full, followed by the environment facts. Memory appears only as handles, without its text:

```
### Context — project
    # Rules
    - Run `pnpm test` before claiming done.
### Context — checks
    verification_environment: ".": no local lockfile; ...
### Memory reference (data) — ctx1:decisions:5A3liIx9t35LCsHcWgA4kT:cmV0cnktaml0dGVyLm1k
    {"handle":"ctx1:decisions:...","file":"retry-jitter.md"}
```

Add `--explain` to see why each item was selected.

If you already hold a rules file, say so and its body is left out:

```sh
brief --loaded "AGENTS.md=$SHA256_OF_WHAT_YOU_LOADED"
```

The path is relative to the working directory, and the option can be repeated. The body is omitted only if the path is an admitted rules source and the SHA-256 matches the file's current content. `omitted` then lists the source, its size, the hash and the reason `already_loaded`. A missing, different or contradicting hash delivers the full rules with a `loaded_mismatch` warning, and an unknown path gives `loaded_unmatched`. Hash the content you actually loaded: hashing the file again just before the call only proves what is on disk now.

### search

```sh
search 'retry jitter'
```

Returns up to five matches. Each has a `handle`, a `score`, the `reasons` it matched and an `excerpt`. No match is a valid result and exits 0.

For a query of three or more words, a note that matches only one word, in its body, is not listed unless the note is just a few words long or the word is a rare proper name. A proper name counts when the query capitalizes it mid-sentence, as in "why Falcon reports arrive late", and the few notes that mention it spell it the same way. If an expected note is missing, search again with fewer, more specific words.

Agents can add `--compact` to get one line of JSON with only `file`, `score` and `handle` per match, plus any diagnostics:

```
{"matches":[{"file":"retry-jitter.md","score":7,"handle":"ctx1:decisions:..."}],"diagnostics":[]}
```

Matches, order, scores, handles and exit codes are the same as without the flag. `file` is relative to its source's root, so two sources can both return `notes.md`; the handle tells them apart. `--compact` cannot be combined with `--format markdown`. On the [fixed test cases](evaluations/ctx-tool-389-compact.md) it prints 76% fewer tokens. The effect on a whole task is unknown.

### get

```sh
get 'ctx1:decisions:5A3liIx9t35LCsHcWgA4kT:cmV0cnktaml0dGVyLm1k' --max-bytes 4096
```

Reads the current file behind a handle and returns `content`, `bytes` and `truncated`. Take handles from `search` or `brief`. Do not build them by hand.

## A typical session

```sh
inspect                                          # 1. confirm the setup
brief --query 'the task' --format markdown       # 2. get the background
search 'keyword'                                 # 3. look deeper if needed
get '<handle>'                                   # 4. read one note in full
```

To use it with an agent, run `brief` before the prompt and paste the output in. The agent then holds the rules and the handles of relevant notes, and can run `get` when it needs a note's text.

## Without a config file

Pass sources as flags instead:

```sh
brief --root repo=. --rules project=repo:AGENTS.md --environment checks=repo
search --root notes=./memory --memory decisions=notes:project 'retry jitter'
```

Use the same flags with `get`.

## Options

| Option | Effect |
|---|---|
| `--cwd <dir>` | Project directory. Defaults to the current directory. |
| `--config <file>` | Config file. Defaults to `.ctx/config.json`. |
| `--format markdown` | Markdown output. JSON is the default. |
| `--max-bytes <n>` | Limit the optional content, not the required rules. |
| `--compact` | `search` only: path, score and handle per match. |
| `--loaded <file=sha256>` | `brief` only: omit rules you already hold. Repeatable. |
| `--scope <scope>` | Admit only some scopes. Repeatable: `global`, `project`, `task`, `shared-global`, `shared-project`. |
| `--root`, `--rules`, `--memory`, `--environment` | Declare sources on the command line. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. An empty search is valid. |
| 1 | Internal error |
| 2 | Invalid arguments or configuration |
| 3 | Required context could not be read completely. A partial result is available. |
| 4 | A handle could not be resolved or read |

## Application host SDK

For direct integration, the [Context Core SDK contract](../packages/lyceum-ctx-tool/README.md#context-core-sdk-for-application-hosts) describes `contextCandidates` and `selectDelivery` from both package exports, explicit memory grants, scopes, reference/excerpt delivery, required items and a single final UTF-8 optional budget. The host supplies current authorization and bounds reference lookups. Existing CLI commands and discovery retain their behavior. Lyceum supplies explicit grants from the active role on each wake, including resume. It ignores repository discovery and `.ctx/config.json`. Final selection charges escaped memory blocks and their joining LF. Project calls with retrieval enabled use only the called role’s global notes. Review keeps pinned evidence and accounts for framing. Tidy keeps every inventory item required.

The standalone pack check compiles and executes SDK consumers and CLI commands inside a fresh tarball installation without Lyceum. The separate root pack check installs Lyceum without the standalone package and exercises real packaged wake retrieval with a simulated runtime invoker. Both checks run in existing CI. From the repository root:

```sh
npm --prefix packages/lyceum-ctx-tool run build
npm --prefix packages/lyceum-ctx-tool run check:pack
npm run build
pnpm --dir web build
npm run check:pack
```

An independent macOS standalone install and SDK execution passed with a populated offline cache. Root builds and packing succeeded in the author's check, but missing cached dependency data blocked installation. An independent reviewer subsequently passed the actual root tarball installation, installed CLI help and packaged wake fixture at `6f79c3a` on macOS using a populated private offline cache. The wake used a simulated runtime invoker. This root result covers that revision only. External agent runtime execution, online registry installation and Linux remain unverified.

## Safety

- The default config can grant access only inside the working directory. To read outside it, pass `--config` explicitly, and review the roots in that file first.
- Symlinks are rejected, as is any path that leaves its root. A single file is capped at 1 MiB.
- Memory is always labeled as data. The tool never runs instructions found in a source.
