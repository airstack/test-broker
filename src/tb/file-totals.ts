// The test files that finished in a shard's output, with their counts (#94). A shard cut at the suite's maxSec never
// prints its runner's totals line; these totals say what passed and what failed before the cut.
// Today it reads vitest's one line per file: ` ✓ |project| src/a.test.ts (12 tests | 1 skipped) 345ms`,
// ` ❯ src/b.test.ts (46 tests | 2 failed) 34684ms`, ` ↓ src/c.test.ts (3 tests | 3 skipped)`.
// The shard's number of files is known only when the repo's remote script prints it before the tests:
// `cib: test files: <n>` (#97; the newest line counts). A file
// in two vitest projects is two files, in the total as in vitest's output.

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
/** a file line: its mark, an optional `|project|`, a test file, and `(N tests[ | k failed| k skipped| k todo…])` */
const FILE_LINE = /^\s*(✓|❯|×|↓|✗|√)\s+(?:\|([^|\s]+)\|\s+)?(\S+\.(?:[cm]?[jt]sx?|mts|cts))\s+\((\d+) tests?((?:\s*\|\s*\d+ [a-z]+)*)\)/
const TOTAL_LINE = /^\s*cib: test files: (\d{1,7})\s*$/
const PART = /(\d+) ([a-z]+)/g
/** the most file names a summary lists as failed */
const MAX_FAILED_FILES = 10

export type FileCounts = { passed: number; failed: number; skipped: number }

export class FileTotals {
  private files = new Map<string, FileCounts & { file: string; bad: boolean }>()
  private part = ''
  private total: number | null = null

  /** output as it streams in; a line split across chunks is read once it ends */
  feed(chunk: string) {
    const s = this.part + chunk
    const ls = s.split('\n')
    this.part = ls.pop()!.slice(-2000)
    for (const l of ls) this.line(l)
  }

  private line(raw: string) {
    if (raw.length > 2000) return
    const l = raw.replace(ANSI, '')
    const n = TOTAL_LINE.exec(l)
    if (n) {
      this.total = Number(n[1])
      return
    }
    const m = FILE_LINE.exec(l)
    if (!m) return
    const total = Number(m[4])
    let failed = 0
    let skipped = 0
    for (const p of m[5].matchAll(PART)) {
      const n = Number(p[1])
      if (p[2] === 'failed') failed += n
      else if (p[2] === 'skipped' || p[2] === 'todo') skipped += n
    }
    // a file printed twice (a retry of the file) counts once: its newest line. A file in two projects counts twice
    const key = `${m[2] ?? ''} ${m[3]}`
    // a ❯ or × mark is a failed file, also one that failed to load or in a hook (no "k failed" part)
    this.files.set(key, { file: m[3], passed: Math.max(0, total - failed - skipped), failed, skipped, bad: failed > 0 || m[1] !== '✓' && m[1] !== '√' && m[1] !== '↓' })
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
    for (const c of this.files.values()) {
      tests.passed += c.passed
      tests.failed += c.failed
      tests.skipped += c.skipped
      if (c.bad && !failedFiles.includes(c.file)) failedFiles.push(c.file)
    }
    return { files: this.files.size, failedFiles, tests }
  }

  /** one line for a cut shard: what finished before the cut, and how many files did not run when the total is known;
   *  null when no file finished and there is no total */
  summary(): string | null {
    const r = this.result()
    const total = this.total
    if (!r) return total ? `0 test file(s) finished before the cut (of ${total}; ${total} not run). The files not yet finished did not run to the end` : null
    // more files than the script said: its total is not this shard's, so it is left out
    const of = total != null && total >= r.files ? ` (of ${total}; ${total - r.files} not run)` : ''
    const { passed, failed, skipped } = r.tests
    const names = r.failedFiles.slice(0, MAX_FAILED_FILES).join(', ') + (r.failedFiles.length > MAX_FAILED_FILES ? `, and ${r.failedFiles.length - MAX_FAILED_FILES} more` : '')
    return `${r.files} test file(s) finished before the cut${of}: ${failed} failed, ${passed} passed, ${skipped} skipped${r.failedFiles.length ? `; failed in: ${names}` : ''}. The files not yet finished did not run to the end`
  }
}
