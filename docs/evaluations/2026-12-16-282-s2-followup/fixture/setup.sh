#!/bin/sh
# Usage: setup.sh <empty scratch dir> [agents|both]
# Builds a throwaway AGENT_LYCEUM_HOME, the fixture repo and a tools folder under <dir>. Run from the agent-lyceum checkout.
# `agents` commits the Skills only under .agents/skills; `both` (default) also links them into .claude/skills.
set -eu
S=$(cd "$1" && pwd -P)
MODE=${2:-both}
ROOT=$(pwd -P)
FIX=$ROOT/docs/evaluations/2026-12-16-282-s2-followup/fixture

mkdir -p "$S/tools" "$S/repo"
(cd packages/lyceum-ctx-tool && npm run build >/dev/null && npm pack --pack-destination "$S/tools" >/dev/null)
(cd "$S/tools" && npm init -y >/dev/null && npm install --no-audit --no-fund ./lyceum-ctx-tool-*.tgz typescript@5 @types/node@22 >/dev/null)
npm run build >/dev/null

cp -R examples/native-context/project/. "$S/repo/"
cp examples/native-context/AGENTS.md "$S/repo/AGENTS.md"
mkdir -p "$S/repo/.agents/skills"
cp -R examples/native-context/.agents/skills/context-retrieval "$FIX/skills/verify" "$FIX/skills/probe" "$S/repo/.agents/skills/"
cd "$S/repo"
if [ "$MODE" = both ]; then
  mkdir -p .claude
  ln -s ../.agents/skills .claude/skills
fi
# every test file runs, so a new failing test turns `npm test` red (the #272 round ran a single file)
npm pkg set 'scripts.test=node --experimental-strip-types --test src/*.test.mts' 'scripts.typecheck=tsc -p tsconfig.json'
cat > tsconfig.json <<JSON
{
  "compilerOptions": { "noEmit": true, "strict": true, "module": "nodenext", "target": "es2022", "allowImportingTsExtensions": true, "typeRoots": ["$S/tools/node_modules/@types"], "types": ["node"] },
  "include": ["src/**/*.ts", "src/**/*.mts"]
}
JSON
printf '.evidence/\nnode_modules/\n' > .gitignore
git init -q -b main && git add -A && git commit -qm fixture

export AGENT_LYCEUM_HOME="$S/home"
node "$ROOT/dist/cli.js" init -y >/dev/null
mkdir -p "$S/home/agents/engineer"
cp "$ROOT/docs/evaluations/2026-12-16-272-s2-acceptance/fixture/config/engineer.AGENT.md" "$S/home/agents/engineer/AGENT.md"
cp "$FIX/config/team.yaml" "$S/home/team.yaml"
node "$ROOT/dist/cli.js" project add s2 --dir "$S/repo" >/dev/null
sed "s#<scratch>#$S#" "$FIX/config/project.yaml" > "$S/home/projects/s2/project.yaml"

cat > "$S/env.sh" <<ENV
export AGENT_LYCEUM_HOME="$S/home"
export PATH="$S/tools/node_modules/.bin:\$PATH"
alias lyc='node $ROOT/dist/cli.js'
ENV
