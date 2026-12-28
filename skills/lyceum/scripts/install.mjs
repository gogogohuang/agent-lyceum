#!/usr/bin/env node
// Install, update, remove or inspect this skill in a host's skills directory.
// It copies the folder it lives in and records what it copied in `.lyceum-skill.json`, so it can tell its own
// files from anyone else's. It never touches the Lyceum home, a project or the host's settings.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'lyceum'
const MANIFEST = '.lyceum-skill.json'
const MANIFEST_SCHEMA = 'lyceum-skill-install/1'
/** Lock and staging area next to the skill folder, so every swap is a rename on one file system. */
const WORK = '.lyceum-skill-work'
const OPS = ['install', 'update', 'remove', 'status']
const HOST_DIRS = { claude: ['.claude', 'skills'], codex: ['.agents', 'skills'] }
const USAGE = 'install.mjs install|update|remove|status --host claude|codex [--dest <skills dir>] [--dry-run] [--force]'

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

class Refusal extends Error {
  constructor(code, message, { next = [], candidates = [], exit = 1 } = {}) {
    super(message)
    Object.assign(this, { code, next, candidates, exit })
  }
}

const usage = (message) => new Refusal('usage', message, { next: [USAGE], exit: 2 })

function parse(argv) {
  const [op, ...rest] = argv
  if (!OPS.includes(op)) throw usage(op ? `unknown operation: ${op}` : 'an operation is required')
  const o = { op, dryRun: false, force: false }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--managed') o.managed = true
    else if (a === '--automatic') o.automatic = o.managed = true
    else if (a === '--dry-run') o.dryRun = true
    else if (a === '--force') o.force = true
    else if (a === '--host' || a === '--dest') {
      const v = rest[++i]
      if (!v || v.startsWith('--')) throw usage(`${a} needs a value`)
      o[a.slice(2)] = v
    } else throw usage(`unknown argument: ${a}`)
  }
  if (!Object.hasOwn(HOST_DIRS, o.host ?? '')) throw usage('--host must be claude or codex')
  o.dest = o.dest ? checkedPath(o.dest) : path.join(checkedPath(os.homedir()), ...HOST_DIRS[o.host])
  return o
}

function lstat(p) {
  try {
    return fs.lstatSync(p)
  } catch (e) {
    if (e.code === 'ENOENT') return undefined
    throw e
  }
}

// Resolving the whole string first would erase link/.. before we can inspect it.
// Only cancel an existing directory. New descendants may still be created.
function checkedPath(raw) {
  let current = path.isAbsolute(raw) ? path.parse(raw).root : process.cwd()
  for (const part of raw.split(path.sep)) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!lstat(current)?.isDirectory()) throw new Refusal('unsafe_target', `Cannot safely traverse .. from ${current}`)
      current = path.dirname(current)
    } else {
      current = path.join(current, part)
    }
  }
  return current
}

const inside = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** Real path of `p`, resolving only the part that exists. */
function realish(p) {
  if (lstat(p)) return fs.realpathSync(p)
  const parent = path.dirname(p)
  return parent === p ? p : path.join(realish(parent), path.basename(p))
}

function checkPaths(dest, target) {
  // Below the user's home every component counts; elsewhere the parents may be system links such as /tmp.
  const home = checkedPath(os.homedir())
  const fromEnv = value => checkedPath(value.replace(/^~(?=$|\/)/, () => home))
  const lyceum = process.env.AGENT_LYCEUM_HOME ? fromEnv(process.env.AGENT_LYCEUM_HOME) : path.join(home, 'agent-lyceum-config')
  const data = process.env.AGENT_LYCEUM_DATA_HOME ? fromEnv(process.env.AGENT_LYCEUM_DATA_HOME) : path.join(home, '.local/share/agent-lyceum')
  if (inside(realish(dest), realish(data)) || [target, path.join(dest, WORK)].some(slot => inside(realish(data), realish(slot)))) throw new Refusal('unsafe_target', 'The installer must stay outside the data Home.')
  const legacy = path.join(home, 'agent-lyceum-config')
  if (inside(realish(dest), realish(legacy)) || [target, path.join(dest, WORK)].some(slot => inside(realish(legacy), realish(slot)))) throw new Refusal('unsafe_target', 'Keep the legacy Home untouched.')
  const config = process.env.AGENT_LYCEUM_CONFIG_HOME ? fromEnv(process.env.AGENT_LYCEUM_CONFIG_HOME) : path.join(home, '.config/agent-lyceum')
  const nested = (a, b) => inside(a, b) || inside(b, a)
  const overlaps = (a, b) => nested(a, b) || nested(realish(a), realish(b))
  if (overlaps(data, config) || [data, config].some(root => [legacy, lyceum].some(old => overlaps(root, old))) ||
      inside(realish(dest), realish(config)) || [target, path.join(dest, WORK)].some(slot => overlaps(slot, config))) {
    throw new Refusal('unsafe_target', 'Keep configuration, data, legacy Home and the installed Skill separate.')
  }
  const parts = [target, dest]
  if (inside(dest, home)) for (let p = path.dirname(dest); p !== home && inside(p, home); p = path.dirname(p)) parts.push(p)
  for (const p of parts) {
    const st = lstat(p)
    if (st?.isSymbolicLink()) throw new Refusal('unsafe_target', `${p} is a symlink; nothing was changed`, { next: ['Pass the real skills directory with --dest, or remove the link yourself.'] })
    if (st && !st.isDirectory()) throw new Refusal('unsafe_target', `${p} is not a directory`)
  }
  for (const slot of [target, path.join(dest, WORK)]) {
    if (inside(realish(lyceum), realish(slot))) throw new Refusal('unsafe_target', `${slot} contains the Lyceum home`)
  }
  if (inside(realish(dest), realish(lyceum))) throw new Refusal('unsafe_target', `${dest} is inside the Lyceum home, whose skills are given to workers; this skill is for the outer host only`)
}

/** Relative path -> sha256, or the entry type for anything that is not a regular file. Links are never followed. */
function hashTree(dir, prefix = '', out = Object.create(null)) {
  for (const e of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (rel === MANIFEST) continue
    if (e.isDirectory()) hashTree(dir, rel, out)
    else if (e.isFile()) out[rel] = createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex')
    else out[rel] = e.isSymbolicLink() ? 'symlink' : 'special'
  }
  return out
}

function readManifest(dir) {
  const file = path.join(dir, MANIFEST)
  if (!lstat(file)?.isFile()) return undefined
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'))
    const ok = m?.schema === MANIFEST_SCHEMA && m.name === NAME && typeof m.version === 'string' && m.files && typeof m.files === 'object' && !Array.isArray(m.files)
    return ok ? m : undefined
  } catch {
    return undefined
  }
}

/** Files that differ from what the manifest says was installed. */
function drift(files, manifest) {
  const has = (o, k) => Object.hasOwn(o, k)
  return {
    modified: Object.keys(files).filter((f) => has(manifest.files, f) && manifest.files[f] !== files[f]).sort(),
    extra: Object.keys(files).filter((f) => !has(manifest.files, f)).sort(),
    missing: Object.keys(manifest.files).filter((f) => !has(files, f)).sort(),
  }
}

function inspect(target) {
  if (!lstat(target)) return { installed: false, owned: false }
  const manifest = readManifest(target)
  if (!manifest) return { installed: true, owned: false }
  const files = hashTree(target)
  return { installed: true, owned: true, manifest, files, ...drift(files, manifest) }
}

/** The commit this folder can be traced to: only when all of it is committed there without local changes. */
function sourceCommit(files) {
  const own = readManifest(SOURCE)
  if (own) {
    const d = drift(files, own)
    return d.modified.length + d.extra.length + d.missing.length ? null : (own.source_commit ?? null)
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  const git = (...args) => execFileSync('git', ['-C', SOURCE, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  try {
    if (git('rev-parse', '--show-prefix') !== `skills/${NAME}/`) return null
    if (git('status', '--porcelain', '--ignored', '--untracked-files=all', '--', '.')) return null
    return git('rev-parse', '--verify', 'HEAD')
  } catch {
    return null
  }
}

function npmVersion(value) {
  return typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(value) ? value : null
}

function packageVersion() {
  if (path.basename(SOURCE) !== NAME || path.basename(path.dirname(SOURCE)) !== 'skills' || readManifest(SOURCE)) return null
  const file = path.resolve(SOURCE, '../../package.json')
  if (!lstat(file)?.isFile()) return null
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
  return ['agent-lyceum', 'agent-lyceum-skill'].includes(pkg.name) ? npmVersion(pkg.version) : null
}

function readSource() {
  const bad = (message) => new Refusal('invalid_source', message, { next: ['Download the whole skills/lyceum folder again and run its scripts/install.mjs.'] })
  const files = hashTree(SOURCE)
  const odd = Object.keys(files).filter((f) => files[f] === 'symlink' || files[f] === 'special')
  if (odd.length) throw bad(`the skill to install has entries that are not regular files: ${odd.join(', ')}`)
  for (const f of ['SKILL.md', 'VERSION']) if (!files[f]) throw bad(`the skill to install has no ${f}: ${SOURCE}`)
  const version = fs.readFileSync(path.join(SOURCE, 'VERSION'), 'utf8').trim()
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw bad(`VERSION is not a version number: ${version}`)
  return { schema: MANIFEST_SCHEMA, name: NAME, version, source_commit: sourceCommit(files), files }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code !== 'ESRCH'
  }
}

function conflict(target, ...backups) {
  const candidates = [target, ...backups]
  return new Refusal('recovery_conflict', `Cannot safely reconcile these paths: ${candidates.join(', ')}`, {
    candidates, next: ['Compare and save both copies outside the skills directory. Resolve the conflict manually before retrying.'],
  })
}

/** Take the lock, finish or undo what a killed installer left, run `fn`, and clean up. */
function withLock(dest, target, fn) {
  const work = path.join(dest, WORK)
  const backups = () => ['old', 'removed'].map((name) => path.join(work, name)).filter(lstat)
  fs.mkdirSync(dest, { recursive: true })
  const st = lstat(work)
  if (st) {
    if (!st.isDirectory()) throw new Refusal('unsafe_target', `${work} is not a directory`)
    const pid = Number(lstat(path.join(work, 'pid'))?.isFile() ? fs.readFileSync(path.join(work, 'pid'), 'utf8') : NaN)
    if (!Number.isInteger(pid) || pid <= 0) throw new Refusal('unsafe_target', `${work} was not made by this installer; check it and remove it yourself`)
    if (alive(pid)) throw new Refusal('install_busy', `another installer (pid ${pid}) is working in ${dest}`, { next: ['Wait for it to end and try again.'] })
    // Serialize recovery for this particular abandoned directory. A second
    // installer may have replaced it while we were probing the old owner.
    const claim = `${work}-recover-${st.dev}-${st.ino}`
    // The claim is a sibling of work, outside the slots checked at startup.
    checkPaths(dest, claim)
    try {
      fs.mkdirSync(claim, { mode: 0o700 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      throw new Refusal('install_busy', `Recovery in progress. Retry later or inspect an interrupted recovery at ${claim}`)
    }
    try {
      const current = lstat(work)
      const owner = path.join(work, 'pid')
      if (!current?.isDirectory() || current.dev !== st.dev || current.ino !== st.ino ||
          current.birthtimeMs !== st.birthtimeMs || !lstat(owner)?.isFile() ||
          Number(fs.readFileSync(owner, 'utf8')) !== pid || alive(pid)) {
        throw new Refusal('install_busy', 'Installer ownership changed during recovery. Retry later.')
      }
      for (const entry of fs.readdirSync(work)) {
        if (entry !== 'pid' && (!['old', 'new', 'removed'].includes(entry) || !lstat(path.join(work, entry))?.isDirectory())) {
          throw new Refusal('unsafe_target', `Unexpected recovery entry in ${work}: ${entry}`)
        }
      }
      const saved = backups()
      checkPaths(dest, target)
      if (saved.length > 1 || (saved.length && lstat(target))) throw conflict(target, ...saved)
      if (saved.length) {
        fs.renameSync(saved[0], target)
        checkPaths(dest, work)
      }
      fs.rmSync(work, { recursive: true, force: true })
    } finally {
      fs.rmdirSync(claim)
    }
  }
  // The directory gets its pid before it gets its name, so a lock without an owner never shows.
  const draft = fs.mkdtempSync(`${work}-`)
  try {
    fs.writeFileSync(path.join(draft, 'pid'), String(process.pid))
    fs.renameSync(draft, work)
  } catch (e) {
    fs.rmSync(draft, { recursive: true, force: true })
    if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') throw new Refusal('install_busy', `another installer is working in ${dest}`)
    throw e
  }
  try {
    checkPaths(dest, target)
    return fn(work)
  } finally {
    // A failed rollback or an ambiguous publication must survive every retry.
    if (!backups().length) {
      // A retargeted Home may now point into staging, even on refusal.
      checkPaths(dest, work)
      fs.rmSync(work, { recursive: true, force: true })
    }
  }
}

function verifyMoved(backup, state) {
  if (!lstat(backup)?.isDirectory()) throw new Refusal('unsafe_target', `Unexpected backup: ${backup}`)
  const d = drift(hashTree(backup), state)
  const candidates = [...d.modified, ...d.extra, ...d.missing]
  if (JSON.stringify(readManifest(backup)) !== JSON.stringify(state.manifest)) candidates.push(MANIFEST)
  if (candidates.length) throw new Refusal('modified_files', 'Files changed during installation. Inspect the changes before retrying.', { candidates })
}

function replaceTarget(target, backup, state, next) {
  checkPaths(path.dirname(target), target)
  // A held descriptor can change the original even after the last inventory.
  // Reserve a private sibling of the skills directory, never a reusable slot.
  let retained = null
  if (state.installed) {
    const dest = fs.realpathSync(path.dirname(target))
    const parent = path.dirname(dest)
    if (parent === dest) throw new Refusal('unsafe_target', 'No backup location outside the skills directory')
    const dir = fs.mkdtempSync(path.join(parent, '.lyceum-backup-'))
    retained = path.join(dir, 'original')
    fs.renameSync(target, backup)
  }
  try {
    if (state.installed) verifyMoved(backup, state)
    if (lstat(target)) throw conflict(target, backup)
    if (next) fs.renameSync(next, target)
    // A writer may still hold the original directory open during publication.
    if (state.installed && next) verifyMoved(backup, state)
    if (retained) {
      if (!lstat(path.dirname(retained))?.isDirectory() || lstat(retained)) throw conflict(target, backup, retained)
      fs.renameSync(backup, retained)
    }
    return retained
  } catch (e) {
    if (state.installed) {
      if (lstat(target)) throw conflict(target, backup)
      fs.renameSync(backup, target)
    }
    throw e
  }
}

function swapIn(work, target, manifest, state) {
  const next = path.join(work, 'new')
  const old = path.join(work, 'old')
  for (const f of Object.keys(manifest.files)) {
    const to = path.join(next, f)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(SOURCE, f), to)
  }
  const d = drift(hashTree(next), manifest)
  if (d.modified.length + d.extra.length + d.missing.length) throw new Refusal('invalid_source', 'the skill to install changed while it was copied; nothing was changed')
  fs.writeFileSync(path.join(next, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
  return replaceTarget(target, old, state, next)
}

/** Decide what `op` would do to the folder as it is now, or refuse. */
function plan(o, target, state, source) {
  const cmd = (op, ...more) => `install.mjs ${op} --host ${o.host}${o.explicitDest ? ` --dest ${o.dest}` : ''}${more.map((m) => ` ${m}`).join('')}`
  const isSource = state.installed && fs.realpathSync(target) === fs.realpathSync(SOURCE)
  if (isSource && (o.op !== 'remove' || !state.owned)) throw new Refusal('same_source', `${target} is the folder this installer runs from`, { next: ['Run install.mjs from a newly downloaded copy of the skill.'] })
  if (!state.installed) {
    if (o.op === 'install') return { changed: true, from: null, changes: { added: Object.keys(source.files).sort(), changed: [], removed: [] } }
    throw new Refusal('not_installed', `the skill is not installed in ${o.dest}`, { next: [cmd('install')] })
  }
  if (!state.owned && !o.force) throw new Refusal('foreign_folder', `${target} was not installed by this installer; nothing was changed`, { next: ['Move that folder away, or approve moving it aside with --force.'] })
  if (state.owned && state.manifest.host !== o.host) throw new Refusal('foreign_folder', 'Host mismatch. Inspect the installed Skill.')
  const touched = state.owned ? [...state.modified, ...state.extra, ...state.missing].sort() : []
  const refuseTouched = () => {
    if (touched.length && !o.force) throw new Refusal('modified_files', `${touched.length} file(s) in ${target} were changed after installation; nothing was changed`, { next: ['Inspect your changes before allowing --force to move this folder aside.'], candidates: touched })
  }
  const from = state.manifest?.version ?? null
  const now = state.files ?? hashTree(target)
  if (o.op === 'remove') {
    refuseTouched()
    return { changed: true, from, changes: { added: [], changed: [], removed: Object.keys(now).sort() } }
  }
  const changes = {
    added: Object.keys(source.files).filter((f) => !Object.hasOwn(now, f)).sort(),
    changed: Object.keys(source.files).filter((f) => Object.hasOwn(now, f) && now[f] !== source.files[f]).sort(),
    removed: Object.keys(now).filter((f) => !Object.hasOwn(source.files, f)).sort(),
  }
  // Check the installed version under the swap lock, including concurrent launches.
  if (o.managed) {
    refuseTouched()
    const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
    const a = stable.exec(from.split('-')[0])
    const b = stable.exec(source.version)
    if (from === source.version) return { changed: false, from, changes }
    const diff = a && b && [1, 2, 3].map(i => Number(b[i]) - Number(a[i])).find(n => n !== 0)
    if (!a || !b || a[1] !== b[1] || (diff ?? (from.includes('-') ? 1 : 0)) <= 0)
      throw new Refusal('incompatible_version', 'Keep Skill ' + from + '. Check compatibility before installing ' + source.version + '.')
  }
  const same = state.owned && !changes.added.length && !changes.changed.length && !changes.removed.length && state.manifest.version === source.version && state.manifest.source_commit === source.source_commit
  if (same) return { changed: false, from, changes }
  refuseTouched()
  if (o.op === 'install' && state.owned && !o.force) throw new Refusal('already_installed', `version ${from} is already installed in ${target}`, { next: [cmd('update')] })
  return { changed: true, from, changes }
}

function warnings(o) {
  if (o.host === 'claude' && !o.explicitDest && process.env.CLAUDE_CONFIG_DIR) return ['CLAUDE_CONFIG_DIR is set but not followed; if Claude Code does not list the skill, install with --dest "$CLAUDE_CONFIG_DIR/skills"']
  return []
}

function main(argv) {
  const o = parse(argv)
  if (o.managed && (o.force || (o.automatic && o.op !== 'update'))) throw usage('Managed updates cannot force changes.')
  o.explicitDest = argv.includes('--dest')
  const target = path.join(o.dest, NAME)
  checkPaths(o.dest, target)
  const base = { host: o.host, target, warnings: warnings(o) }

  if (o.op === 'status') {
    const s = inspect(target)
    const fromHere = s.installed && fs.realpathSync(target) === fs.realpathSync(SOURCE)
    const source = fromHere ? undefined : readSource()
    return {
      ...base,
      installed: s.installed,
      owned: s.owned,
      version: s.manifest?.version ?? null,
      source_commit: s.manifest?.source_commit ?? null,
      modified: s.modified ?? [],
      extra: s.extra ?? [],
      missing: s.missing ?? [],
      available_version: source?.version ?? null,
      up_to_date: source && s.owned ? JSON.stringify(Object.entries(s.files).sort()) === JSON.stringify(Object.entries(source.files).sort()) : null,
      interrupted: !!lstat(path.join(o.dest, WORK)),
    }
  }

  const source = o.op === 'remove' ? undefined : readSource()
  if (source && o.managed) source.npm_version = packageVersion()
  const report = (p) => ({ ...base, version: source?.version ?? null, source_commit: source?.source_commit ?? null, from_version: p.from, changed: p.changed, changes: p.changes, dry_run: o.dryRun })
  if (o.dryRun || (o.op !== 'install' && !lstat(o.dest))) return report(plan(o, target, inspect(target), source))
  return withLock(o.dest, target, (work) => {
    const state = inspect(target)
    if (state.installed && !state.owned && o.force) state.files = hashTree(target)
    const p = plan(o, target, state, source)
    let backup = null
    if (p.changed && o.op === 'remove') backup = replaceTarget(target, path.join(work, 'removed'), state)
    else if (p.changed) backup = swapIn(work, target, { ...source, host: o.host }, state)
    if (backup) base.warnings.push('Original retained at ' + backup + '. Close all writers and check for edits before manual cleanup. Each backup uses disk space.')
    return { ...report(p), from_npm_version: npmVersion(state.manifest?.npm_version), backup }
  })
}

const argv = process.argv.slice(2)
const envelope = { schema: 'lyceum-skill/1', ok: true, op: OPS.includes(argv[0]) ? `install.${argv[0]}` : 'install', home: null, project: null, run_id: null, name: null, cli: null }
let exit = 0
try {
  envelope.data = main(argv)
} catch (e) {
  const known = e instanceof Refusal
  exit = known ? e.exit : 1
  envelope.ok = false
  envelope.error = { code: known ? e.code : 'io_error', message: e.message, next: known ? e.next : ['Check the permissions of the skills directory, then run status.'], candidates: known ? e.candidates : [] }
  console.error(`install.mjs: ${e.message}`)
}
process.stdout.write(`${JSON.stringify(envelope)}\n`)
process.exitCode = exit
