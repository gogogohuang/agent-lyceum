// Vitest reporter for test-with-retry.mjs: which files failed, and whether anything failed outside a test.
import fs from 'node:fs'

export default class FailedFilesReporter {
  onTestRunEnd(modules, unhandledErrors, reason) {
    const files = modules.filter((m) => m.state() === 'failed').map((m) => m.moduleId)
    fs.writeFileSync(process.env.FAILED_FILES_REPORT, JSON.stringify({ files, unhandled: unhandledErrors.length, reason }))
  }
}
