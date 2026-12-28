// CI only: runs the suite, then reruns each failed file once, alone. A file that passes the rerun is reported as flaky
// (warning, job summary, flaky-tests.txt) and does not fail the job. `pnpm test` stays strict.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** More failed files than this is a broken change, not a flaky test. */
const MAX_RETRY_FILES = 3
const reporter = fileURLToPath(new URL('failed-files-reporter.mjs', import.meta.url))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'test-retry-'))
const report = path.join(scratch, 'report.json')

// Keep the full-name filter when a retry replaces the original file list.
const args = process.argv.slice(2)
const filter = []
if (args[0] === '--shared' || args[0] === '--linux-only') {
  const shared = args.shift() === '--shared'
  const tag = String.raw`\[linux-only\]`
  filter.push('--testNamePattern', shared ? `^(?![\\s\\S]*${tag})` : tag)
}

function run(files) {
  fs.rmSync(report, { force: true })
  const { status } = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--reporter=default', `--reporter=${reporter}`, ...filter, ...files], {
    stdio: 'inherit',
    env: { ...process.env, FAILED_FILES_REPORT: report },
  })
  return { ok: status === 0, result: fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : undefined }
}

function main() {
  const first = run(args)
  if (first.ok) return 0
  const { files = [], unhandled = 0 } = first.result ?? {}
  if (!files.length || unhandled || files.length > MAX_RETRY_FILES) {
    console.error(`Not retried: ${files.length} failed file(s), ${unhandled} error(s) outside a test.`)
    return 1
  }
  const names = files.map((file) => path.relative(process.cwd(), file))
  for (const name of names) {
    console.log(`\nRerunning ${name} alone, once`)
    if (!run([name]).ok) {
      console.error(`${name} failed twice.`)
      return 1
    }
  }
  for (const name of names) console.log(`::warning file=${name}::Flaky test file: failed in the full run, passed alone`)
  fs.writeFileSync('flaky-tests.txt', names.map((name) => `${name}\n`).join(''))
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Flaky test files\n\n${names.map((name) => `- \`${name}\`\n`).join('')}`)
  }
  return 0
}

try {
  process.exitCode = main()
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
