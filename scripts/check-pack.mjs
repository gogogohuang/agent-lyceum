import { pathToFileURL } from 'node:url'
// Fails when the npm tarball holds anything but the Skill bridge, built CLI, the web monitor (incl. its favicon), package.json, the READMEs and the LICENSE.
import { execFileSync, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const repo = fs.realpathSync(process.cwd())
const installedSmoke = process.argv.includes('--installed')
const scratch = installedSmoke ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lyceum-pack-'))) : undefined
const env = { ...process.env }
delete env.NODE_PATH
delete env.NODE_OPTIONS
// The packed wake and every Git subprocess must use only the disposable repo.
// Git wrappers/hooks can export repository paths, config overrides and templates.
for (const key of Object.keys(env)) {
  if (key.startsWith('GIT_')) delete env[key]
}
env.GIT_CONFIG_GLOBAL = '/dev/null'
env.GIT_CONFIG_SYSTEM = '/dev/null'
const execute = (file, args, options = {}) => execFileSync(file, args, { env, timeout: 120_000, ...options })
try {
  if (scratch) assert(!scratch.startsWith(repo + path.sep), 'Pack scratch must be outside the checkout')
  const index = process.argv.indexOf('--tarball')
  let pack
  if (index !== -1) {
    assert(scratch && process.argv[index + 1], 'Use --installed --tarball FILE')
    const filename = 'candidate.tgz'
    const archive = path.join(scratch, filename)
    fs.copyFileSync(path.resolve(process.argv[index + 1]), archive, fs.constants.COPYFILE_EXCL)
    const entries = execute('tar', ['-tzf', archive], { encoding: 'utf8' }).trimEnd().split('\n')
    assert(entries.every(f => f.startsWith('package/') && !f.split('/').includes('..')))
    assert.equal(new Set(entries).size, entries.length)
    pack = { filename, files: entries.map(f => ({ path: f.slice('package/'.length) })) }
  } else {
    const mode = scratch ? ['--pack-destination', scratch] : ['--dry-run']
    const parsed = JSON.parse(execute('npm', ['pack', '--json', '--ignore-scripts', ...mode], { cwd: repo, encoding: 'utf8' }))
    pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  }
  const files = pack.files.map((f) => f.path)
  console.log(`Packed ${pack.filename}: ${files.length} files`)
  const allowed = /^(defaults\/skills\/(implementation|regression-test|change-review)\/SKILL\.md|defaults\/(developer|reviewer|coordinator|inspector|classifier)\/AGENT\.md|skills\/lyceum\/scripts\/(install|intent-source|intent-scope)\.mjs|scripts\/resolve-skill\.mjs|dist\/.+\.(js|d\.ts)|web\/dist\/.+\.(js|css|html|svg)|package\.json|README(\.zh-TW)?\.md|LICENSE)$/

  const retired = /(?:^|[\/._-])(?:adopt[-_]?data|(?:home[-_])?migrat(?:e|ion)s?|offline[-_]adoption|storage\.md)(?=[\/._-]|$)/i
  for (const file of files) assert(!retired.test(file), 'Retired migration artifact: ' + file)
  const extra = files.filter((p) => !allowed.test(p))
  if (extra.length) {
    console.error(`pack has files that should not be published:\n${extra.map((p) => `  ${p}`).join('\n')}`)
    throw new Error('Unexpected packed files')
  }
  if (!files.includes('dist/cli.js')) {
    console.error('pack is missing dist/cli.js (run `npm run build` first)')
    throw new Error('Missing CLI entry point')
  }
  for (const required of ['web/dist/start.js', 'web/dist/public/index.html']) {
    if (!files.includes(required)) {
      console.error(`pack is missing ${required} (run \`pnpm --dir web build\` first)`)
      throw new Error(`Missing web file ${required}`)
    }
  }
  for (const required of ['defaults/skills/implementation/SKILL.md', 'defaults/skills/regression-test/SKILL.md', 'defaults/skills/change-review/SKILL.md', 'defaults/classifier/AGENT.md', 'defaults/developer/AGENT.md', 'defaults/coordinator/AGENT.md', 'defaults/reviewer/AGENT.md', 'defaults/inspector/AGENT.md', 'skills/lyceum/scripts/install.mjs', 'skills/lyceum/scripts/intent-source.mjs', 'skills/lyceum/scripts/intent-scope.mjs', 'scripts/resolve-skill.mjs', 'dist/src/cli.js', 'dist/packages/lyceum-ctx-tool/src/core/memory-retrieval-darwin.js']) {
    if (!files.includes(required)) throw new Error(`pack is missing ${required}`)
  }
  if (installedSmoke) {
    checkInstalled(pack)
  } else {
    const help = execute(process.execPath, ['dist/cli.js', '--help'], { cwd: repo, encoding: 'utf8' })
    if (!help.startsWith('Usage: agent-lyceum')) throw new Error('The packaged agent-lyceum entry point did not start')
  }
  console.log(`pack ok: ${files.length} files`)
} finally {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
}

function checkInstalled(pack) {
  const install = ['install', '--ignore-scripts', '--no-audit', '--no-fund']
  if (process.env.LYCEUM_CTX_PACK_OFFLINE === '1') install.push('--offline')
  fs.writeFileSync(path.join(scratch, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  const profile = path.join(scratch, 'profile')
  const home = path.join(profile, 'data')
  const config = path.join(profile, '.config/agent-lyceum')
  // Two fake old homes: the default location under HOME, and a custom one the old variable points at.
  const oldDefault = path.join(profile, 'agent-lyceum-config')
  const oldCustom = path.join(profile, 'custom-old-home')
  writeOldHome(oldDefault, 'default')
  writeOldHome(oldCustom, 'custom')
  const before = [oldDefault, oldCustom].map((dir) => [dir, snapshot(dir)])
  const checkOldHomes = (when) => {
    for (const [dir, entries] of before) assert.deepEqual(snapshot(dir), entries, `Old home ${path.basename(dir)} changed ${when}`)
  }
  const guarded = (label, operation) => {
    checkOldHomes('before ' + label)
    const result = operation()
    checkOldHomes('after ' + label)
    return result
  }
  const skillEnv = { ...env, HOME: profile, AGENT_LYCEUM_HOME: oldCustom, AGENT_LYCEUM_CONFIG_HOME: config, AGENT_LYCEUM_DATA_HOME: home }
  delete skillEnv.CLAUDE_CONFIG_DIR
  delete skillEnv.CODEX_HOME
  // npm keeps the caller's HOME for its cache (needed offline); package scripts are disabled.
  guarded('npm install', () => execute('npm', [...install, path.join(scratch, pack.filename)], { cwd: scratch, stdio: 'inherit' }))
  const modules = path.join(scratch, 'node_modules')
  const installed = fs.realpathSync(path.join(modules, 'agent-lyceum'))
  assert(installed.startsWith(scratch + path.sep))
  const packages = JSON.parse(fs.readFileSync(path.join(scratch, 'package-lock.json'), 'utf8')).packages
  assert(!Object.entries(packages).some(([file, pkg]) => file.endsWith('/lyceum-ctx-tool') || pkg.name === 'lyceum-ctx-tool'))
  for (const entry of fs.readdirSync(modules, { recursive: true })) {
    assert(entry !== 'lyceum-ctx-tool' && !/(^|\/)node_modules\/lyceum-ctx-tool(?:\/|$)/.test(entry))
  }
  const bin = path.join(modules, '.bin', 'agent-lyceum')
  assert.equal(fs.realpathSync(bin), path.join(installed, 'dist/cli.js'))
  for (const {path: rel} of pack.files) {
    const file = path.join(installed, rel)
    assert(fs.lstatSync(file).isFile(), rel)
    if (/\.(?:md|js|mjs|ts|json)$/i.test(rel)) {
      assert(!/\badopt-data\b|\badoptData\b|offline data adoption|references\/storage\.md|\bmigrate-home\b/i.test(fs.readFileSync(file, 'utf8')), 'Retired entry in ' + rel)
    }
  }
  console.log('Isolated npm install succeeded')
  const help = guarded('--help', () => execute(bin, ['--help'], { cwd: scratch, env: skillEnv, encoding: 'utf8' }))
  if (!help.startsWith('Usage: agent-lyceum')) throw new Error('The packaged agent-lyceum entry point did not start')
  console.log('Installed CLI help succeeded')
  const internal = path.join(installed, 'dist/src/cli.js')
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'))).version
  assert.equal(guarded('--version', () => execute(bin, ['--version'], { cwd: scratch, env: skillEnv, encoding: 'utf8' })).trim(), version)
  assert.equal(guarded('internal --version', () => execute(process.execPath, [internal, '--home', home, '--version'], { cwd: scratch, env: skillEnv, encoding: 'utf8' })).trim(), version)
  for (const cmd of ['init', 'project', 'run', 'resume', 'status', 'review', 'call', 'eval', 'tidy', 'doctor', 'clear', 'demo']) {
    const result = guarded('public ' + cmd, () => spawnSync(bin, [cmd], { env: skillEnv, cwd: scratch, encoding: 'utf8' }))
    assert.equal(result.status, 2, cmd)
    assert.match(result.stderr, /Lyceum Skill/)
    assert(!fs.existsSync(home))
    assert.match(guarded(cmd + ' --help', () => execute(process.execPath, [internal, cmd, '--help'], { cwd: scratch, env: skillEnv, encoding: 'utf8' })), /Usage:/)
  }
  const data = path.join(home, 'history')
  const repoDir = path.join(scratch, 'check-project')
  fs.mkdirSync(repoDir)
  const core = args => guarded('core ' + args[0], () => execute(process.execPath, [internal, '--home', home, ...args], { cwd: repoDir, env: skillEnv, encoding: 'utf8' }))
  const stub = path.join(profile, 'bin')
  fs.mkdirSync(stub)
  for (const runtime of ['codex', 'claude']) {
    fs.writeFileSync(path.join(stub, runtime), `#!/bin/sh
case "$*" in
 --version) echo v1 ;;
 *--help) echo '--sandbox --json --settings --resume --output-format' ;;
 'login status') echo 'Logged in using ChatGPT' >&2 ;;
 'auth status --json') echo '{"loggedIn":true}' ;;
 *) exit 3 ;;
esac
`, { mode: 0o700 })
  }
  skillEnv.PATH = stub + path.delimiter + skillEnv.PATH
  for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base']]) {
    execute('git', args, { cwd: repoDir, env: skillEnv })
  }
  core(['init', '--preset', 'managed', '--name', 'check', '--accept-runtime-access', '--json'])
  assert(!fs.readdirSync(home, {recursive:true}).some(f => /AGENT\.md$|\.yaml$/.test(f)))
  const baseline = JSON.parse(core(['status', '--task-list', '--json', '--project', 'check']))
  assert.deepEqual(baseline.runs, [])
  skillEnv.LYCEUM_CLI_JSON = JSON.stringify([process.execPath, internal])
  fs.writeFileSync(data, 'original')
  // Feed real standalone package bytes through the installed CLI without contacting npm.
  const skillPack = path.join(scratch, 'skill.tgz')
  execute(process.execPath, ['scripts/pack-skill.mjs', '--fixture', skillPack], { cwd: repo })
  const downloadEnv = { ...skillEnv, SKILL_FIXTURE: skillPack,
    NODE_OPTIONS: '--import=' + pathToFileURL(path.join(repo, 'test/fixtures/skill-registry.mjs')).href }
  for (const host of ['codex', 'claude']) {
    const run = op => guarded('skill ' + op + ' ' + host, () => execute(bin, ['skill', op, '--host', host], { cwd: scratch, env: op === 'remove' ? skillEnv : downloadEnv, encoding: 'utf8' }))
    assert.match(run('install'), /updated/)
    const target = path.join(profile, host === 'codex' ? '.agents' : '.claude', 'skills/lyceum')
    const dest = path.dirname(target)
    const refuseRemove = kind => {
      const before = snapshot(dest)
      const result = guarded(kind + ' remove ' + host, () => spawnSync(bin, ['skill', 'remove', '--host', host], { cwd: scratch, env: skillEnv, encoding: 'utf8' }))
      assert.equal(result.status, 1, kind + ' remove ' + host)
      assert.deepEqual(snapshot(dest), before)
    }
    for (const rel of ['VERSION', 'SKILL.md', 'scripts/auto-update.mjs', 'assets/contract/run.json']) {
      assert.deepEqual(fs.readFileSync(path.join(target, rel)), fs.readFileSync(path.join(repo, 'skills/lyceum', rel)))
    }
    const status = () => JSON.parse(guarded('skill status ' + host, () => execute(process.execPath, [path.join(target, 'scripts/status.mjs'), 'list', '--home', home, '--project', 'check'], { cwd: repoDir, env: skillEnv, encoding: 'utf8' })))
    assert.equal(status().ok, true)
    assert.match(run('update'), /unchanged/)
    const work = path.join(dest, '.lyceum-skill-work')
    fs.mkdirSync(work)
    fs.writeFileSync(path.join(work, 'pid'), String(process.pid))
    const locked = snapshot(dest)
    const busy = guarded('locked remove ' + host, () => spawnSync(process.execPath, [path.join(installed, 'skills/lyceum/scripts/install.mjs'), 'remove', '--host', host], { cwd: scratch, env: skillEnv, encoding: 'utf8' }))
    assert.equal(busy.status, 1)
    assert.equal(JSON.parse(busy.stdout).error.code, 'install_busy')
    assert.deepEqual(snapshot(dest), locked)
    fs.rmSync(work, { recursive: true })

    // Simulate an updater killed between moving the original and publishing its replacement.
    const original = snapshot(dest)
    const owner = spawnSync(process.execPath, ['-e', ''], { cwd: scratch, env: skillEnv })
    assert.equal(owner.status, 0)
    fs.mkdirSync(path.join(work, 'new'), { recursive: true })
    fs.writeFileSync(path.join(work, 'pid'), String(owner.pid))
    fs.renameSync(target, path.join(work, 'old'))
    fs.writeFileSync(path.join(work, 'new/SKILL.md'), 'half\n')
    const interrupted = JSON.parse(guarded('interrupted status ' + host, () => execute(process.execPath, [path.join(repo, 'skills/lyceum/scripts/install.mjs'), 'status', '--host', host], { cwd: scratch, env: skillEnv, encoding: 'utf8' })))
    assert.equal(interrupted.data.installed, false)
    assert.equal(interrupted.data.interrupted, true)
    assert.match(run('update'), /unchanged/)
    assert.deepEqual(snapshot(dest), original)

    const manifest = path.join(target, '.lyceum-skill.json')
    const saved = fs.readFileSync(manifest, 'utf8')
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(saved), host: host === 'codex' ? 'claude' : 'codex' }))
    refuseRemove('wrong-host')
    fs.writeFileSync(manifest, saved)
    assert.match(run('remove'), /removed/)
    assert(!fs.existsSync(target))
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'SKILL.md'), "someone else's\n")
    refuseRemove('unmanaged')
    fs.unlinkSync(path.join(target, 'SKILL.md'))
    fs.rmdirSync(target)
    assert.match(run('install'), /updated/)
    assert.equal(status().ok, true)
    assert.equal(fs.readFileSync(data, 'utf8'), 'original')
    const entry = path.join(target, 'SKILL.md')
    fs.appendFileSync(entry, '\nlocal edit')
    const refused = guarded('refused skill update ' + host, () => spawnSync(bin, ['skill', 'update', '--host', host], { cwd: scratch, env: downloadEnv }))
    assert.equal(refused.status, 1)
    assert(fs.readFileSync(entry, 'utf8').endsWith('local edit'))
  }
  assert(!fs.existsSync(config))
  console.log('Packaged Skill installed on both targets and same-version update was a no-op')
  fs.writeFileSync(path.join(scratch, 'wake.mjs'), String.raw`
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const scratch = fs.realpathSync(process.cwd())
const installed = fs.realpathSync(path.join(scratch, 'node_modules/agent-lyceum'))
const require = createRequire(import.meta.url)
assert.throws(() => require.resolve('lyceum-ctx-tool'), { code: 'MODULE_NOT_FOUND' })
assert.throws(() => import.meta.resolve('lyceum-ctx-tool'), { code: 'ERR_MODULE_NOT_FOUND' })
const load = async (name) => {
  const file = fs.realpathSync(path.join(installed, 'dist/src', name + '.js'))
  assert(file.startsWith(installed + path.sep) && file.startsWith(scratch + path.sep))
  return import(pathToFileURL(file).href)
}
const { initHome, addProject } = await load('scaffold')
const { resolveProject } = await load('config')
const { runTeam } = await load('dispatcher')
const { prepareTask } = await load('task')
const { outboxDir } = await load('policy')
const { memoryRetrievalRoots, retrieveMemoryDefault, setRetrieveMemoryForTest } = await load('memory-retrieval')

const home = path.join(scratch, 'home')
const repo = path.join(scratch, 'repo')
// Both old homes are in place, and the old variable points at the custom one.
assert.equal(process.env.HOME, path.join(scratch, 'profile'))
assert.equal(process.env.AGENT_LYCEUM_HOME, path.join(scratch, 'profile/custom-old-home'))
for (const dir of [path.join(process.env.HOME, 'agent-lyceum-config'), process.env.AGENT_LYCEUM_HOME]) assert(fs.existsSync(path.join(dir, 'marker')))
process.env.AGENT_LYCEUM_DATA_HOME = home
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
  timeout: 15_000, encoding: 'utf8',
})
fs.mkdirSync(repo)
git('init', '-q', '-b', 'main', '--template=')
const worktree = fs.realpathSync(git('rev-parse', '--show-toplevel').trim())
const gitDir = fs.realpathSync(git('rev-parse', '--absolute-git-dir').trim())
assert.equal(worktree, repo)
assert.equal(gitDir, path.join(repo, '.git'))
assert(worktree.startsWith(scratch + path.sep) && gitDir.startsWith(scratch + path.sep))
git('config', 'user.email', 'pack@example.invalid')
git('config', 'user.name', 'Pack test')
write(path.join(repo, 'fixture.txt'), 'fixture\n')
git('add', '-A')
git('commit', '-q', '-m', 'init')
initHome(home)
process.env.AGENT_LYCEUM_CONFIG_HOME = path.join(scratch, 'preferences')
write(path.join(home, 'access.json'), JSON.stringify({ version: 1, runtime_access: 'i-trust-this-host-and-providers-without-read-isolation' }))
addProject(home, 'demo', repo)
write(path.join(process.env.AGENT_LYCEUM_CONFIG_HOME, 'projects/demo/project.yaml'), JSON.stringify({ dispatcher: {max_rounds: 2, memory_retrieval: { enabled: true }}}))
const project = resolveProject(home, 'demo')
const globalDir = project.agents.coordinator.memory.global
const projectDir = project.agents.coordinator.memory.project
// Checked before any fixture is written: the old variable and the default old home must not decide these.
for (const dir of [project.paths.runs, project.paths.taskMemory, globalDir, projectDir]) {
  assert(path.resolve(dir).startsWith(home + path.sep), 'Not in a new home: ' + dir)
}
const note = (dir, file, content, seconds) => {
  const location = path.join(dir, file)
  write(location, content)
  fs.utimesSync(location, seconds, seconds)
}
note(projectDir, 'a.md', '---\nsupersedes: [old]\n---\nquartzsync retry PROJECT_MARKER\n', 1700000002)
note(globalDir, 'b.md', 'quartzsync retry GLOBAL_MARKER\n', 1700000001)
// Older notes with the same score: with a.md and b.md, two more than the wake may deliver.
const more = [1, 2, 3, 4, 5].map((n) => 'more-' + n + '.md')
for (const [n, file] of more.entries()) note(globalDir, file, 'quartzsync retry MORE_MARKER_' + (n + 1) + '\n', 1700000000 - n)
note(projectDir, 'old.md','quartzsync retry STALE_SENTINEL\n', 1700000003)
note(projectDir, 'broken.md', '---\ntitle: [\n---\nquartzsync retry MALFORMED_SENTINEL\n', 1700000004)
const outside = path.join(scratch, 'unadmitted')
note(outside, 'secret.md', 'quartzsync retry DENIED_SENTINEL\n', 1700000005)
fs.symlinkSync(path.join(outside, 'secret.md'), path.join(projectDir, 'linked.md'))

const calls = []
const prompts = []
const log = []
const runDir = path.join(project.paths.runs, 'pack-wake')
setRetrieveMemoryForTest((query, agent, settings, deps, extra, scopes) => {
  const roots = memoryRetrievalRoots(agent, extra).filter((root) => !scopes?.length || scopes.includes(root.scope))
  const result = retrieveMemoryDefault(query, agent, settings, deps, extra, scopes)
  calls.push({ query, roots, settings, result, injected: deps !== undefined, scopes })
  return result
})
try {
  const summary = await runTeam({
    team: true,
    project,
    task: prepareTask({ text: 'quartzsync\nretry', cwd: scratch, runDir }),
    runDir,
    log: (message) => log.push(message),
    invoker: async (input) => {
      prompts.push(input.userPrompt)
      write(path.join(outboxDir(input.project, 'coordinator'), 'done.md'),
        '---\nto: coordinator\ntype: done\nsubject: "Pack complete"\noutcome: completed\n---\n\n' +
        '## Result\nRetrieved context.\n\n## Files\nNone\n\n## Verification\nFixture wake\n\n## Decisions\nNone\n\n## Not done\nNone\n')
      return { ok: true, text: '', exitCode: 0, timedOut: false }
    },
  })
  assert.equal(summary.outcome, 'completed')
} finally {
  setRetrieveMemoryForTest(undefined)
}
assert(fs.readdirSync(runDir).length > 0, 'The wake must write its run in the new home')
assert.equal(calls.length, 1)
assert.equal(prompts.length, 1)
const wake = calls[0]
assert.equal(wake.query, 'quartzsync\nquartzsync\nretry')
// The search looks 10 further down the ranking, only to record what was not selected (#290). Delivery stays capped at the default 5, below.
const delivered = 5
assert.deepEqual(wake.settings, { topK: delivered + 10, weights: { title: 3, tag: 3, path: 3, content: 1 } })
assert.equal(wake.injected, false)
assert.equal(wake.scopes, undefined)
assert.deepEqual(wake.roots, [
  { scope: 'global', dir: globalDir },
  { scope: 'project', dir: projectDir },
  { scope: 'task', dir: path.join(project.paths.taskMemory, 'pack-wake', 'coordinator') },
])
for (const root of wake.roots) assert.equal(root.dir, fs.realpathSync(root.dir))
assert.deepEqual(wake.result.skips, { invalid_frontmatter: 1, unsafe_path: 1 })
assert.equal(wake.result.scanTruncated, false)
assert.equal(wake.result.candidates, 7)
assert.deepEqual(wake.result.entries.map(({ scope, path, rel, score, reasons }) => ({ scope, path, rel, score, reasons })), [
  { scope: 'project', path: path.join(projectDir, 'a.md'), rel: 'a.md', score: 2, reasons: ['content:quartzsync', 'content:retry'] },
  { scope: 'global', path: path.join(globalDir, 'b.md'), rel: 'b.md', score: 2, reasons: ['content:quartzsync', 'content:retry'] },
  ...more.map((file) => ({ scope: 'global', path: path.join(globalDir, file), rel: file, score: 2, reasons: ['content:quartzsync', 'content:retry'] })),
])
assert(wake.result.entries[0].excerpt.includes('PROJECT_MARKER'))
assert(wake.result.entries[1].excerpt.includes('GLOBAL_MARKER'))
const prompt = prompts[0]
assert.deepEqual([...prompt.matchAll(/<memory_entry scope="[^"]*" file="([^"]*)"/g)].map((match) => match[1]), ['a.md', 'b.md', ...more].slice(0, delivered))
assert(!prompt.includes('MORE_MARKER_4') && !prompt.includes('MORE_MARKER_5'))
assert(prompt.includes('scope="project" file="a.md"'))
assert(prompt.includes('scope="global" file="b.md"'))
assert(prompt.includes('PROJECT_MARKER') && prompt.includes('GLOBAL_MARKER'))
assert(prompt.indexOf('PROJECT_MARKER') < prompt.indexOf('GLOBAL_MARKER'))
for (const content of [prompt, JSON.stringify(wake.result), JSON.stringify(log)]) {
  for (const marker of ['DENIED_SENTINEL', 'STALE_SENTINEL', 'MALFORMED_SENTINEL', 'OLD_HOME_SENTINEL']) assert(!content.includes(marker))
}
console.log('Installed wake completed once: project/a.md, global/b.md; candidates=7; delivered=5; invalid_frontmatter=1; unsafe_path=1')
`)
  // The same profile, old variable and stub runtimes as above; the script picks its own new data and config homes.
  guarded('mock wake', () => execute(process.execPath, ['wake.mjs'], { cwd: scratch, env: skillEnv, stdio: 'inherit' }))
  console.log('Default and custom old homes stayed unchanged through every installed operation')
}

// Synthetic old homes: only this script writes them, and the packed product must leave them alone.
function writeOldHome(dir, name) {
  const files = {
    'marker': name + ' old home\n',
    'access.json': JSON.stringify({ version: 1, marker: name }),
    'projects/check/project.yaml': 'marker: ' + name + '\n',
    'projects/demo/project.yaml': 'marker: ' + name + '\n',
    'runs/check/old-run/state.json': JSON.stringify({ id: 'old-run', marker: name }),
    'runs/demo/old-run/state.json': JSON.stringify({ id: 'old-run', marker: name }),
    'evals/old-eval/result.json': JSON.stringify({ id: 'old-eval', marker: name }),
    // Matches the mock wake query, so reading it by mistake would show up in the results.
    'memory/global/old.md': 'quartzsync retry OLD_HOME_SENTINEL ' + name + '\n',
    'memory/projects/demo/old.md': 'quartzsync retry OLD_HOME_SENTINEL ' + name + '\n',
  }
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, { flag: 'wx' })
  }
}

// Every entry, including directories and links (never followed), with full file contents.
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map((rel) => {
    const file = path.join(dir, rel)
    const stat = fs.lstatSync(file)
    if (stat.isDirectory()) return [rel, 'directory']
    if (stat.isSymbolicLink()) return [rel, 'link', fs.readlinkSync(file)]
    if (stat.isFile()) return [rel, 'file', fs.readFileSync(file).toString('base64')]
    return [rel, 'other']
  })
}
