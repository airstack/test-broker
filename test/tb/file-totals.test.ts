// The test files that finished in a shard's output (#94).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FileTotals } from '../../src/tb/file-totals.ts'

test('file totals: vitest file lines (with a project, colors, a line split across chunks), not the per-test lines', () => {
  const f = new FileTotals()
  assert.equal(f.summary(), null, 'no file finished')
  f.feed(' \x1b[32m✓\x1b[39m |isolated| src/a.int.test.ts (6 tests) 496ms\n')
  f.feed('     ✓ a case (with 3 tests) in its name 12ms\n')
  f.feed(' ✓ |shared| src/lifecycle.int.test.ts (149 tests | 39 skipped) 31401ms\n ❯ src/b.test.t')
  f.feed('s (46 tests | 2 failed) 34684ms\n     × the bit agrees 5259ms\n')
  f.feed(' ↓ src/c.test.tsx (2 tests | 1 skipped | 1 todo)\n')
  // a file printed again (a retry): its newest line counts
  f.feed(' ✓ |isolated| src/a.int.test.ts (6 tests) 300ms\n')
  assert.deepEqual(f.result(), { files: 4, failedFiles: ['src/b.test.ts'], tests: { passed: 6 + 110 + 44, failed: 2, skipped: 39 + 2 } })
  assert.equal(f.summary(), '4 test file(s) finished before the cut: 2 failed, 160 passed, 41 skipped; failed in: src/b.test.ts. The files not yet finished did not run to the end')
})

test('file totals: a line with no end yet is read at the end; many failed files are cut short', () => {
  const f = new FileTotals()
  for (let i = 0; i < 12; i++) f.feed(` ❯ src/f${i}.test.ts (1 test | 1 failed) 5ms\n`)
  f.feed(' ✓ src/last.test.ts (2 tests) 5ms')
  const s = f.summary()!
  assert.match(s, /^13 test file\(s\) finished before the cut: 12 failed, 2 passed, 0 skipped; failed in: src\/f0\.test\.ts, .*src\/f9\.test\.ts, and 2 more\./)
})

test('file totals: a file that failed to load (no "k failed" part) is a failed file; a file in two projects counts twice', () => {
  const f = new FileTotals()
  f.feed(' ❯ src/broken.test.ts (0 test)\n')
  f.feed(' ✓ |node| src/both.test.ts (2 tests) 5ms\n ✓ |browser| src/both.test.ts (2 tests) 9ms\n')
  assert.deepEqual(f.result(), { files: 3, failedFiles: ['src/broken.test.ts'], tests: { passed: 4, failed: 0, skipped: 0 } })
  assert.match(f.summary()!, /: 0 failed, 4 passed, 0 skipped; failed in: src\/broken\.test\.ts\./)
})

test('file totals (#97): the remote script\'s `cib: test files: <n>` gives how many files did not run; the newest line counts', () => {
  const f = new FileTotals()
  f.feed('cib: test files: 9\n\x1b[2mcib: test fi')
  f.feed('les: 240\x1b[22m\r\n')
  assert.equal(f.summary(), '0 test file(s) finished before the cut (of 240; 240 not run). The files not yet finished did not run to the end')
  f.feed(' ✓ src/a.test.ts (6 tests) 5ms\n ❯ src/b.test.ts (3 tests | 1 failed) 5ms\n')
  assert.match(f.summary()!, /^2 test file\(s\) finished before the cut \(of 240; 238 not run\): 1 failed, 8 passed, 0 skipped; failed in: src\/b\.test\.ts\./)
  // a total under the files that finished is not the shard's: the text as with no total
  f.feed('cib: test files: 1\n')
  assert.match(f.summary()!, /^2 test file\(s\) finished before the cut: 1 failed/)
  // only the line itself, not text that has it
  const g = new FileTotals()
  g.feed('echo "cib: test files: 5"\ncib: test files: many\ncib: test files: 0\n')
  assert.equal(g.summary(), null)
})
