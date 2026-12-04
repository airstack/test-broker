import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OomLines, oomFault, parseOom, unreportedFiles } from '../../src/tb/oom.ts'

test('parseOom: the last kill line and the victim lines after it; "?" is unknown', () => {
  const out = [
    'cib-wrap: oom kill: 1 process(es) killed by the kernel OOM killer over 5s; box memory 100 MB, lowest available 1 MB',
    'cib-wrap: oom victim: pid 1 (old), 9 MB resident, this shard',
    'partial line from a backgroundcib-wrap: oom kill: 2 process(es) killed by the kernel OOM killer over 61s; box memory ? MB, lowest available 87 MB',
    'cib-wrap: oom victim: pid 77 (node), 3000 MB resident, this shard',
    'cib-wrap: oom victim: pid 78 (qdrant), 900 MB resident, not this shard',
  ].join('\n')
  assert.deepEqual(parseOom(out), {
    kills: 2, secs: 61, totalMb: null, lowMb: 87,
    victims: [
      { pid: 77, name: 'node', rssMb: 3000, who: 'this shard' },
      { pid: 78, name: 'qdrant', rssMb: 900, who: 'not this shard' },
    ],
  })
  assert.equal(parseOom('all fine\n'), null)
})

test('unreportedFiles: vitest summaries, colour codes stripped, summed over runs', () => {
  assert.equal(unreportedFiles('[changed]  Test Files  1 failed | 1002 passed (1004)\n'), 1)
  assert.equal(unreportedFiles(' \x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m2 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m5 passed\x1b[39m\x1b[22m | 1 skipped\x1b[90m (10)\x1b[39m\n'), 2)
  assert.equal(unreportedFiles(' Test Files  3 passed (3)\n Test Files  1 passed (2)\n'), 1)
  assert.equal(unreportedFiles('no vitest here\n'), 0)
})

test('OomLines: keeps only its lines; oomFault names victims, memory and unreported files', () => {
  const l = new OomLines()
  l.feed('noise\n Test Files  4 passed (5)\nmore')
  l.feed('cib-wrap: oom kill: 1 process(es) killed by the kernel OOM killer over 9s; box memory 8000 MB, lowest available 50 MB')
  const r = l.report()!
  assert.equal(l.unreported(), 1)
  assert.equal(oomFault(r, l.unreported()), 'box out of memory: the kernel OOM killer stopped 1 process(es); the kernel log was not readable; box memory 8000 MB, lowest available 50 MB; 1 test file(s) never reported, so their tests did not run')
})
