// Fails when the npm tarball holds anything but the managed Skill, built CLI, the web monitor (incl. its favicon), package.json, the READMEs and the LICENSE.
import { execFileSync } from 'node:child_process'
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
  const mode = scratch ? ['--pack-destination', scratch] : ['--dry-run']
  const out = execute('npm', ['pack', '--json', '--ignore-scripts', ...mode], { cwd: repo, encoding: 'utf8' })
  // npm <=11 prints an array of packs; npm 12 prints an object keyed by package name.
  const parsed = JSON.parse(out)
  const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  const files = pack.files.map((f) => f.path)
  console.log(`Packed ${pack.filename}: ${files.length} files`)
  const allowed = /^(skills\/lyceum\/(VERSION|SKILL\.md|(?:assets(?:\/contract)?|references|scripts)\/[a-z0-9.-]+\.(?:mjs|md|json))|dist\/.+\.(js|d\.ts)|web\/dist\/.+\.(js|css|html|svg)|package\.json|README(\.zh-TW)?\.md|LICENSE)$/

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
  for (const required of ['dist/src/cli.js', 'dist/packages/lyceum-ctx-tool/src/core/memory-retrieval-darwin.js']) {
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
  execute('npm', [...install, path.join(scratch, pack.filename)], { cwd: scratch, stdio: 'inherit' })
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
  console.log('Isolated npm install succeeded')
  const help = execute(bin, ['--help'], { cwd: scratch, encoding: 'utf8' })
  if (!help.startsWith('Usage: agent-lyceum')) throw new Error('The packaged agent-lyceum entry point did not start')
  console.log('Installed CLI help succeeded')
  const profile = path.join(scratch, 'profile')
  const skillEnv = { ...env, HOME: profile }
  for (const host of ['codex', 'claude']) {
    const run = op => execute(bin, ['skill', op, '--host', host], { cwd: scratch, env: skillEnv, encoding: 'utf8' })
    assert.match(run('install'), /updated/)
    const target = path.join(profile, host === 'codex' ? '.agents' : '.claude', 'skills/lyceum')
    for (const rel of ['VERSION', 'SKILL.md', 'scripts/auto-update.mjs', 'assets/contract/run.json']) {
      assert.deepEqual(fs.readFileSync(path.join(target, rel)), fs.readFileSync(path.join(repo, 'skills/lyceum', rel)))
    }
    assert.match(run('update'), /unchanged/)
  }
  console.log('Packaged Skill installed on both targets and same-version update was a no-op')
  fs.writeFileSync(path.join(scratch, 'wake.mjs'), String.raw`
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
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
process.env.AGENT_LYCEUM_HOME = home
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
const team = path.join(home, 'team.yaml')
write(team, 'runtime_access: i-trust-this-host-and-providers-without-read-isolation\n' + fs.readFileSync(team, 'utf8'))
const { config } = addProject(home, 'demo', repo)
write(config, fs.readFileSync(config, 'utf8')
  .replace('  lead:\n    resume: true', '  lead:\n    memory: { project: agents/lead/memory }\n    resume: true')
  .replace('wake_timeout_sec: 600', 'wake_timeout_sec: 600\n  memory_retrieval:\n    enabled: true'))
const project = resolveProject(home, 'demo')
const globalDir = project.agents.lead.memory.global
const projectDir = project.agents.lead.memory.project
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
    project,
    task: prepareTask({ text: 'quartzsync\nretry', cwd: scratch, runDir }),
    runDir,
    log: (message) => log.push(message),
    invoker: async (input) => {
      prompts.push(input.userPrompt)
      write(path.join(outboxDir(input.project, 'lead'), 'done.md'),
        '---\nto: lead\ntype: done\nsubject: "Pack complete"\noutcome: completed\n---\n\n' +
        '## Result\nRetrieved context.\n\n## Files\nNone\n\n## Verification\nFixture wake\n\n## Decisions\nNone\n\n## Not done\nNone\n')
      return { ok: true, text: '', exitCode: 0, timedOut: false }
    },
  })
  assert.equal(summary.outcome, 'completed')
} finally {
  setRetrieveMemoryForTest(undefined)
}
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
  { scope: 'task', dir: path.join(project.paths.taskMemory, 'pack-wake', 'lead') },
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
  for (const marker of ['DENIED_SENTINEL', 'STALE_SENTINEL', 'MALFORMED_SENTINEL']) assert(!content.includes(marker))
}
console.log('Installed wake completed once: project/a.md, global/b.md; candidates=7; delivered=5; invalid_frontmatter=1; unsafe_path=1')
`)
  execute(process.execPath, ['wake.mjs'], { cwd: scratch, stdio: 'inherit' })
}
