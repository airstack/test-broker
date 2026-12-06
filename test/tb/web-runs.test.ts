import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RunsDb, type UsageShard } from '../../src/tb/runs-db.ts'
import { parseRunsQuery, runResult, runsPage, type RunsQuery } from '../../src/tb/web-runs.ts'

const NOW = Date.parse('2026-12-06T12:00:00Z')
const DAY = 86_400_000

function db() {
  const d = new RunsDb(':memory:')
  let n = 0
  const add = (o: { repo?: string; at: number; code?: number | null; how?: string; where?: 'boat' | 'local' | 'advised'; tests?: [number, number, number][]; secs?: number; suite?: string }) => {
    const id = `r${++n}`
    const shards: UsageShard[] | null = o.tests ? o.tests.map(([p, f, s], i) => ({ name: `s${i}`, box: `tbx-a-b-large-${i}`, size: 'large', units: 4, memMb: 0, secs: 10, code: f ? 1 : 0, log: { bytes: 0, lines: 0, phases: [], tests: { passed: p, failed: f, skipped: s }, failing: f ? [`t${i}`] : [], sources: [] } }) as unknown as UsageShard) : null
    d.startRun({ id, repo: o.repo ?? 'o/a', root: '/w', suite: o.suite ?? 'test', shape: 'whole', argsN: 0, whereRan: o.where ?? 'boat', boatWhy: null, startedAt: o.at, cpus: 4, shards })
    if (o.code !== undefined) d.endRun(id, { endedAt: o.at + (o.secs ?? 60) * 1000, exitCode: o.code, endedHow: o.how ?? 'done', cpuMin: 1, planHours: 0.1 })
    return id
  }
  return { d, add }
}
const q = (s: string) => parseRunsQuery(new URLSearchParams(s), NOW) as RunsQuery

test('web runs: result classes', () => {
  const r = (whereRan: 'boat' | 'local' | 'advised', exitCode: number | null, endedHow: string | null, ended = true) => runResult({ whereRan, exitCode, endedHow, endedAt: ended ? 1 : null })
  assert.equal(r('boat', null, null, false), 'running')
  assert.equal(r('boat', 0, 'done'), 'passed')
  assert.equal(r('local', 1, 'done'), 'failed')
  assert.equal(r('advised', 76, 'advised'), 'advised')
  assert.equal(r('boat', 3, 'not started'), 'other')
  assert.equal(r('boat', 3, 'done'), 'other', 'exit 3: no test failed, a box fault ended it')
  assert.equal(r('boat', 1, 'daemon restart'), 'other')
  assert.equal(r('local', null, 'released'), 'other')
  assert.equal(r('local', 143, 'done'), 'other', 'killed by a signal')
})

test('web runs: the range, the filters and the counts; tests summed over shards', () => {
  const { d, add } = db()
  add({ at: NOW - DAY, code: 0 }) // yesterday
  add({ at: NOW - 1000, code: 1, tests: [[10, 2, 1], [5, 1, 0]] })
  add({ at: NOW - 2000, code: 0, repo: 'o/b' })
  add({ at: NOW - 3000, code: 76, how: 'advised', where: 'advised' })
  const p = runsPage(d, q(''), NOW)
  assert.deepEqual(p.counts, { all: 3, failed: 1, advised: 1, passed: 1, running: 0, other: 0 })
  assert.deepEqual(p.runs.map((r) => r.id), ['r2', 'r3', 'r4'])
  assert.deepEqual(p.runs[0].tests, { passed: 15, failed: 3, skipped: 1 })
  assert.deepEqual(p.repos, ['o/a', 'o/b'])
  assert.deepEqual(runsPage(d, q('from=2026-12-05'), NOW).runs.map((r) => r.id), ['r1'])
  assert.equal(runsPage(d, q('from=2026-12-05&to=2026-12-06'), NOW).total, 4)
  const f = runsPage(d, q('result=failed'), NOW)
  assert.equal(f.total, 1)
  assert.equal(f.counts.all, 3, 'counts ignore the result filter')
  assert.equal(runsPage(d, q('repo=O/B'), NOW).total, 1)
})

test('web runs: the sort covers the whole range, not the page; no value goes last both ways', () => {
  const { d, add } = db()
  for (let i = 0; i < 10; i++) add({ at: NOW - i * 1000, code: 0, secs: i * 10, tests: [[i, 0, 0]] })
  add({ at: NOW - 50_000 }) // running: no secs
  const desc = runsPage(d, q('sort=time&dir=desc&limit=2'), NOW)
  assert.equal(desc.total, 11)
  assert.deepEqual(desc.runs.map((r) => r.secs), [90, 80], 'the longest of all 11, not of the newest 2')
  const asc = runsPage(d, q('sort=time&dir=asc&limit=20'), NOW)
  assert.equal(asc.runs[0].secs, 0)
  assert.equal(asc.runs.at(-1)!.secs, null)
  assert.equal(runsPage(d, q('sort=time&dir=desc&limit=20'), NOW).runs.at(-1)!.secs, null)
  assert.deepEqual(runsPage(d, q('sort=time&dir=desc&limit=2&offset=2'), NOW).runs.map((r) => r.secs), [70, 60])
})

test('web runs: query defaults and errors', () => {
  assert.deepEqual(q(''), { from: '2026-12-06', to: '2026-12-06', repo: undefined, result: undefined, sort: 'started', dir: 'desc', limit: 300, offset: 0 })
  assert.match(parseRunsQuery(new URLSearchParams('from=2024-01-01&to=2026-01-01'), NOW) as string, /366/)
  assert.match(parseRunsQuery(new URLSearchParams('from=2025-01-01&to=2026-01-02'), NOW) as string, /366/, '367 days')
  assert.equal(typeof parseRunsQuery(new URLSearchParams('from=2025-01-01&to=2026-01-01'), NOW), 'object', '366 days')
  assert.match(parseRunsQuery(new URLSearchParams('from=2026-02-31'), NOW) as string, /YYYY-MM-DD/)
})
