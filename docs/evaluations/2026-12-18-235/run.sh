#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
base=$here/../2026-12-16-282-s2-followup/fixture
test "$(node -v)" = v22.23.4
test "$(npm -v)" = 10.9.9
test "$(codex --version)" = "codex-cli 0.178.0"
test "$(npm view agent-lyceum@latest version)" = 0.73.0
mkdir -p "$HOME/.cache"
root=$(mktemp -d "$HOME/.cache/ly235.XXXXXXXX")
echo "$root"
export AGENT_LYCEUM_HOME="$root/home"
ly() { npx agent-lyceum@latest "$@"; }
mkdir -p "$root/repo/.agents/skills"
cd "$root/repo"
git init -q -b main
cp -R "$base/skills/verify" .agents/skills/
echo '.evidence/' > .gitignore
echo '{"scripts":{"test":"node check.cjs"}}' > package.json
ly init -y > "$root/init.log"
mkdir -p "$root/home/agents/engineer" "$root/home/projects/demo"
echo 'You operate isolated acceptance probes. Follow the task exactly.' > "$root/home/agents/engineer/AGENT.md"
sed 's/claude-code/codex/;s/claude-sonnet-5-5/gpt-6.2-sol/' "$base/config/team.yaml" > "$root/home/team.yaml"
grep "^runtime_access: i-trust-this-host-and-providers-without-read-isolation$" "$HOME/agent-lyceum-config/team.yaml" >> "$root/home/team.yaml"
for sample in baseline pass fail timeout; do
  case $sample in
    baseline) version=1 ;;
    *) version=2 ;;
  esac
  case $sample in
    fail) action='process.exit(7)' ;;
    timeout) action='setTimeout(()=>{},15000)' ;;
    *) action='process.exit(0)' ;;
  esac
  echo "console.log('probe'); $action" > check.cjs
  skill=.agents/skills/verify/verify.mjs
  echo "console.log('verify-v$version')" > "$skill"
  cat "$base/skills/verify/verify.mjs" >> "$skill"
  git add .
  git commit --allow-empty -qm "$sample"
  git rev-parse HEAD > "$root/$sample.head"
  cat > "$root/home/projects/demo/project.yaml" <<YAML
dir: "$root/repo"
team: { lead: engineer }
dispatcher: { max_rounds: 3, wake_timeout_sec: 240, retry: 0 }
verify:
  max_rejections: 0
  commands:
    - { name: independent, run: "node -e \"console.log('probe'); $action\"", timeout_sec: 3 }
agents: { engineer: {} }
YAML
  cat > "$root/task" <<TASK
Acceptance sample $sample. Read .agents/skills/verify/SKILL.md, then execute exactly once:
VERIFY_TIMEOUT_MS=3000 node .agents/skills/verify/verify.mjs
Report stdout and process exit. Do not change any files, commit, retry or fix. The task is collecting the observation, even for negative controls. Submit done outcome completed for the observation regardless of exit so the dispatcher independently evaluates its gate. Report failures honestly.
TASK
  rc=0
  ly run -p demo --agent engineer --task-file "$root/task" > "$root/$sample.log" 2>&1 || rc=$?
  echo "$rc" > "$root/$sample.rc"
  tail -8 "$root/$sample.log"
  case "$sample:$rc" in
    baseline:0|pass:0|fail:2|timeout:2) ;;
    *) exit 1 ;;
  esac
done
python3 "$here/collect.py" "$root" > "$root/evidence.json"
echo "Verified $root/evidence.json"
