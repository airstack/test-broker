import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseStealLine, StealTracker, TIMEOUT_RE, timeoutLine, StealWatch, TICKS_COMMAND, parseTicks } from '../../src/tb/steal.ts'
import { SPEED_DEFAULTS } from '../../src/tb/boxspeed.ts'
import { parseProbe } from '../../src/tb/probe.ts'

const line = (pct: number, s: number, n: number) => `cib-wrap: cpu steal ${pct.toFixed(1)}% of the CPU time the box wanted over 40s (steal ${s} of ${n} ticks)`

test('parseStealLine: the last wrapper line, also after a partial line; none is null', () => {
  assert.deepEqual(parseStealLine(`x\n${line(3, 30, 1000)}\ny\n${line(32, 1280, 4000)}\n`), { pct: 32, ticks: 4000, secs: 40 })
  assert.equal(parseStealLine('no line'), null)
  assert.equal(parseStealLine(`partial output with no newline${line(32, 1280, 4000)}`)!.pct, 32, 'after a partial line too')
})

test('TIMEOUT_RE: hook and test timeouts, not every use of the word', () => {
  for (const s of ['Error: Hook timed out in 10000ms.', 'Error: Timeout of 2000ms exceeded.', 'connect ETIMEDOUT 10.0.0.1:443', 'Exceeded timeout of 5000 ms for a test.', 'thrown: "Exceeded timeout"'])
    assert.ok(TIMEOUT_RE.test(s), s)
  for (const s of ['✓ sets a timeout (3 ms)', 'timeouts.test.ts passed', 'PASS src/timeout.ts']) assert.ok(!TIMEOUT_RE.test(s), s)
  assert.ok(TIMEOUT_RE.test('Failed: Timeout >10.0s'), 'pytest-timeout')
})

test('timeoutLine: a passing test named for a timeout is not one; the first real one is returned', () => {
  assert.equal(timeoutLine(' ✓ retries when upstream timed out (3 ms)\nok 3 - gives up after a timed out call\ntests/a.py::test_x PASSED'), null)
  assert.equal(timeoutLine(' ✓ retries when upstream timed out\n FAIL a.test.ts > beforeAll\n Error: Hook timed out in 10000ms.\n'), 'Error: Hook timed out in 10000ms.')
  // coloured output (vitest under CI=1)
  assert.equal(timeoutLine('   \x1b[32m✓\x1b[39m retries when upstream timed out \x1b[2m(3 ms)\x1b[22m'), null)
  assert.equal(timeoutLine('\x1b[31mError: Hook timed out in 10000ms.\x1b[39m'), 'Error: Hook timed out in 10000ms.')
})

test('StealTracker: too few ticks say nothing; the newest sample counts until stealAgeMin; slow at stealSlowPct, clear below stealClearPct', () => {
  const c = { ...SPEED_DEFAULTS }
  const t = new StealTracker()
  const at = 1_000_000_000
  assert.equal(t.record('b', { pct: 50, ticks: c.stealMinTicks - 1, t: at, src: 'probe' }, c), false)
  assert.equal(t.latest('b', at, c), null)
  t.record('b', { pct: 20, ticks: 4000, t: at, src: 'shard' }, c)
  assert.equal(t.high('b', at, c), true)
  // an older sample never replaces a newer one
  t.record('b', { pct: 1, ticks: 4000, t: at - 1, src: 'probe' }, c)
  assert.equal(t.latest('b', at, c)!.pct, 20)
  t.record('b', { pct: 10, ticks: 4000, t: at + 1, src: 'shard' }, c)
  assert.equal(t.high('b', at + 1, c), true, 'once steal made it slow, it stays slow until below stealClearPct')
  assert.equal(t.high('b', at + 1 + c.stealAgeMin * 60_000 + 1, c), false, 'too old: it no longer counts')
  // the bar is back at stealSlowPct (another signal's slow does not lower it)
  t.record('b', { pct: 10, ticks: 4000, t: at + 2 + c.stealAgeMin * 60_000, src: 'shard' }, c)
  assert.equal(t.high('b', at + 2 + c.stealAgeMin * 60_000, c), false)
  t.keep(new Set())
  assert.equal(t.latest('b', at + 1, c), null)
})

test('parseProbe: probe.steal and probe.stealTicks', () => {
  const r = parseProbe('probe.cpu1 1.2\nprobe.cpuN 1.7\nprobe.steal 23.5\nprobe.stealTicks 800\nprobe.git 1\n')
  assert.equal(r.steal, 23.5)
  assert.equal(r.stealTicks, 800)
})

test('StealWatch (#99): counts the high checks in a row; a low, tiny, failed or backward reading starts again', () => {
  const w = new StealWatch()
  const feed = (busy: number, steal: number) => w.feed({ busy, steal }, 40, 300)
  feed(1000, 1000)
  assert.deepEqual(w.high, [], 'the first reading has nothing to compare with')
  feed(1500, 1500)
  feed(2100, 1900)
  assert.deepEqual([w.high, w.ticks], [[50, 40], 1000])
  feed(3000, 1950)
  assert.deepEqual(w.high, [], 'low')
  feed(3500, 2450)
  feed(3510, 2550)
  assert.deepEqual(w.high, [], 'too few ticks')
  feed(4010, 3050)
  w.feed(null, 40, 300)
  assert.deepEqual(w.high, [], 'a failed reading')
  feed(5000, 9000)
  assert.deepEqual(w.high, [], 'nothing to compare with after it')
  feed(10, 10)
  assert.deepEqual(w.high, [], 'the box restarted')
})

test('TICKS_COMMAND prints this machine\'s ticks; parseTicks reads them, and nothing else', () => {
  const t = parseTicks(execFileSync('bash', ['-c', TICKS_COMMAND], { encoding: 'utf8' }))
  assert.ok(t && t.busy > 0 && t.steal >= 0)
  assert.equal(parseTicks('bash: awk: not found'), null)
})
