#!/usr/bin/env bash
set -euo pipefail

# Linux runs every suite. These cover what behaves differently on macOS.
suites=(
  # Darwin filesystem helper, symlinks, permissions and case folding
  memory-retrieval-darwin memory-retrieval-fs memory-retrieval memory-retrieval-wiring
  context-candidates context-parity lyceum-ctx-tool lyceum-ctx-tool-audit package-distribution skill-release ctx-eval
  fs-util path-containment instances-containment doctor-instances shared-memory skills wake-metrics-read
  # Seatbelt, local binding and evidence capture
  isolation legacy-receipt sandbox-misc sandbox-run sandbox-allowances policy-readonly
  semantic-invoker semantic-icu
  solo-evidence-probes solo-evidence-stage solo-evidence-offline-probes
  # File watching through FSEvents
  cli status-watch
  # BSD ps, process groups, signals, credential paths and Git worktrees
  claude-tmpdir temporary-lifecycle review-receipt-cleanup project-lock process-runner parent-watch quota-abort quota-sigterm quota-claude-parse quota-cursor
  git-stuck open-pr worktree worktree-isolation run-reopen verify
)
files=()
for suite in "${suites[@]}"; do
  file="test/$suite.test.ts"
  [[ -f "$file" ]] || { echo "Missing macOS suite: $file" >&2; exit 1; }
  files+=("$file")
done
pnpm run test:ci "${files[@]}"
