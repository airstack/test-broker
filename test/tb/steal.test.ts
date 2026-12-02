import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseStealLine, StealTracker, TIMEOUT_RE } from '../../src/tb/steal.ts'
import { SPEED_DEFAULTS } from '../../src/tb/boxspeed.ts'
import { parseProbe } from '../../src/tb/probe.ts'

const line = (pct: number, s: number, n: number) => `cib-wrap: cpu steal ${pct.toFixed(1)}% of the CPU time the box wanted over 40s (steal ${s} of ${n} ticks)`

test('parseStealLine: the last wrapper line; none, or a test printing something like it, is null', () => {
  assert.deepEqual(parseStealLine(`x\n${line(3, 30, 1000)}\ny\n${line(32, 1280, 4000)}\n`), { pct: 32, ticks: 4000, secs: 40 })
  assert.equal(parseStealLine('no line'), null)
  assert.equal(parseStealLine(`  echo ${line(32, 1280, 4000)}`), null, 'only a whole line counts')
})

test('TIMEOUT_RE: hook and test timeouts, not every use of the word', () => {
  for (const s of ['Error: Hook timed out in 10000ms.', 'Error: Timeout of 2000ms exceeded.', 'connect ETIMEDOUT 10.0.0.1:443', 'Exceeded timeout of 5000 ms for a test.', 'thrown: "Exceeded timeout"'])
    assert.ok(TIMEOUT_RE.test(s), s)
  for (const s of ['✓ sets a timeout (3 ms)', 'timeouts.test.ts passed', 'PASS src/timeout.ts']) assert.ok(!TIMEOUT_RE.test(s), s)
})

test('StealTracker: too few ticks say nothing; the newest sample counts until stealAgeMin; slow at stealSlowPct, clear below stealClearPct', () => {
  const c = { ...SPEED_DEFAULTS }
  const t = new StealTracker()
  const at = 1_000_000_000
  assert.equal(t.record('b', { pct: 50, ticks: c.stealMinTicks - 1, t: at, src: 'probe' }, c), false)
  assert.equal(t.latest('b', at, c), null)
  t.record('b', { pct: 20, ticks: 4000, t: at, src: 'shard' }, c)
  assert.equal(t.high('b', at, c, false), true)
  // an older sample never replaces a newer one
  t.record('b', { pct: 1, ticks: 4000, t: at - 1, src: 'probe' }, c)
  assert.equal(t.latest('b', at, c)!.pct, 20)
  t.record('b', { pct: 10, ticks: 4000, t: at + 1, src: 'shard' }, c)
  assert.equal(t.high('b', at + 1, c, false), false, 'below stealSlowPct: not slow')
  assert.equal(t.high('b', at + 1, c, true), true, 'once slow, it stays slow until below stealClearPct')
  assert.equal(t.high('b', at + 1 + c.stealAgeMin * 60_000 + 1, c, true), false, 'too old: it no longer counts')
  t.keep(new Set())
  assert.equal(t.latest('b', at + 1, c), null)
})

test('parseProbe: probe.steal and probe.stealTicks', () => {
  const r = parseProbe('probe.cpu1 1.2\nprobe.cpuN 1.7\nprobe.steal 23.5\nprobe.stealTicks 800\nprobe.git 1\n')
  assert.equal(r.steal, 23.5)
  assert.equal(r.stealTicks, 800)
})
