// Fails when the npm tarball holds anything but the built CLI, the web monitor (incl. its favicon), package.json, the READMEs and the LICENSE.
import { execFileSync } from 'node:child_process'

const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' })
// npm <=11 prints an array of packs; npm 12 prints an object keyed by package name.
const parsed = JSON.parse(out)
const files = (Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]).files.map((f) => f.path)
const allowed = /^(dist\/.+\.(js|d\.ts)|web\/dist\/.+\.(js|css|html|svg)|package\.json|README(\.zh-TW)?\.md|LICENSE)$/

const extra = files.filter((p) => !allowed.test(p))
if (extra.length) {
  console.error(`pack has files that should not be published:\n${extra.map((p) => `  ${p}`).join('\n')}`)
  process.exit(1)
}
if (!files.includes('dist/cli.js')) {
  console.error('pack is missing dist/cli.js (run `npm run build` first)')
  process.exit(1)
}
for (const required of ['web/dist/start.js', 'web/dist/public/index.html']) {
  if (!files.includes(required)) {
    console.error(`pack is missing ${required} (run \`pnpm --dir web build\` first)`)
    process.exit(1)
  }
}
for (const required of ['dist/src/cli.js', 'dist/packages/lyceum-ctx-tool/src/core/memory-retrieval-darwin.js']) {
  if (!files.includes(required)) throw new Error(`pack is missing ${required}`)
}
const help = execFileSync(process.execPath, ['dist/cli.js', '--help'], { encoding: 'utf8' })
if (!help.startsWith('Usage: agent-lyceum')) throw new Error('The packaged agent-lyceum entry point did not start')
console.log(`pack ok: ${files.length} files`)
