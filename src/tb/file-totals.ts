// The test files that finished in a shard's output, with their counts (#94). A shard cut at the suite's maxSec never
// prints its runner's totals line; these totals say what passed and what failed before the cut.
// Today it reads vitest's one line per file: ` ✓ |project| src/a.test.ts (12 tests | 1 skipped) 345ms`,
// ` ❯ src/b.test.ts (46 tests | 2 failed) 34684ms`, ` ↓ src/c.test.ts (3 tests | 3 skipped)`.

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
/** a file line: its mark, an optional `|project|`, a test file, and `(N tests[ | k failed| k skipped| k todo…])` */
const FILE_LINE = /^\s*(?:✓|❯|×|↓|✗|√)\s+(?:\|[^|\s]+\|\s+)?(\S+\.(?:[cm]?[jt]sx?|mts|cts))\s+\((\d+) tests?((?:\s*\|\s*\d+ [a-z]+)*)\)/
const PART = /(\d+) ([a-z]+)/g
/** the most file names a summary lists as failed */
const MAX_FAILED_FILES = 10

export type FileCounts = { passed: number; failed: number; skipped: number }

export class FileTotals {
  private files = new Map<string, FileCounts>()
  private part = ''

  /** output as it streams in; a line split across chunks is read once it ends */
  feed(chunk: string) {
    const s = this.part + chunk
    const ls = s.split('\n')
    this.part = ls.pop()!.slice(-2000)
    for (const l of ls) this.line(l)
  }

  private line(raw: string) {
    if (raw.length > 2000) return
    const m = FILE_LINE.exec(raw.replace(ANSI, ''))
    if (!m) return
    const total = Number(m[2])
    let failed = 0
    let skipped = 0
    for (const p of m[3].matchAll(PART)) {
      const n = Number(p[1])
      if (p[2] === 'failed') failed += n
      else if (p[2] === 'skipped' || p[2] === 'todo') skipped += n
    }
    // a file printed twice (a retry of the file) counts once: its newest line
    this.files.set(m[1], { passed: Math.max(0, total - failed - skipped), failed, skipped })
  }

  /** the files that finished, and their counts summed; null when none finished */
  result(): { files: number; failedFiles: string[]; tests: FileCounts } | null {
    if (this.part) {
      this.line(this.part)
      this.part = ''
    }
    if (!this.files.size) return null
    const tests = { passed: 0, failed: 0, skipped: 0 }
    const failedFiles: string[] = []
    for (const [f, c] of this.files) {
      tests.passed += c.passed
      tests.failed += c.failed
      tests.skipped += c.skipped
      if (c.failed) failedFiles.push(f)
    }
    return { files: this.files.size, failedFiles, tests }
  }

  /** one line for a cut shard: what finished before the cut; null when no file finished */
  summary(): string | null {
    const r = this.result()
    if (!r) return null
    const { passed, failed, skipped } = r.tests
    const names = r.failedFiles.slice(0, MAX_FAILED_FILES).join(', ') + (r.failedFiles.length > MAX_FAILED_FILES ? `, and ${r.failedFiles.length - MAX_FAILED_FILES} more` : '')
    return `${r.files} test file(s) finished before the cut: ${failed} failed, ${passed} passed, ${skipped} skipped${failed ? `; failed in: ${names}` : ''}. The files not yet finished did not run to the end`
  }
}
