import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RunsDb, type UsageShard } from '../../src/tb/runs-db.ts'
import { liveRuns, parseRunsQuery, runResult, runsPage, type LiveStatus, type RunsQuery } from '../../src/tb/web-runs.ts'

const NOW = Date.parse('2026-12-06T12:00:00Z')
const DAY = 86_400_000

function db() {
  const d = new RunsDb(':memory:')
  let n = 0
  const add = (o: { repo?: string; at: number; code?: number | null; how?: string; where?: 'boat' | 'local' | 'advised'; tests?: [number, number, number][]; codes?: number[]; secs?: number; suite?: string }) => {
    const id = `r${++n}`
    const shards: UsageShard[] | null = o.tests ? o.tests.map(([p, f, s], i) => ({ name: `s${i}`, box: `tbx-a-b-large-${i}`, size: 'large', units: 4, memMb: 0, secs: 10, code: o.codes?.[i] ?? (f ? 1 : 0), log: { bytes: 0, lines: 0, phases: [], tests: { passed: p, failed: f, skipped: s }, failing: f ? [`t${i}`] : [], sources: [] } }) as unknown as UsageShard) : null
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

test('web runs: each shard has its own exit code; the result sort puts a run with a 137 shard apart from a plain 1', () => {
  const { d, add } = db()
  const plain = add({ at: NOW - 1000, code: 1, tests: [[5, 1, 0]] })
  // shard s1: SIGKILL (its tests passed so far, and it printed no failure)
  const killed = add({ at: NOW - 2000, code: 1, tests: [[5, 0, 0], [3, 0, 0]], codes: [0, 137] })
  const passed = add({ at: NOW - 3000, code: 0, tests: [[5, 0, 0]] })
  const running = add({ at: NOW - 4000 })
  const p = runsPage(d, q('sort=result&dir=asc'), NOW)
  assert.deepEqual(p.runs.map((x) => x.id), [plain, killed, running, passed], 'failed (plain 1, then 1 with a 137 shard), running, passed')
  assert.deepEqual(p.runs[1].shardCodes, [{ name: 's0', code: 0 }, { name: 's1', code: 137 }])
  assert.deepEqual(p.runs[0].shardCodes, [{ name: 's0', code: 1 }])
  assert.deepEqual(runsPage(d, q('sort=result&dir=desc'), NOW).runs.map((x) => x.id), [passed, running, killed, plain])
})

test('web runs: query defaults and errors', () => {
  assert.deepEqual(q(''), { from: '2026-12-06', to: '2026-12-06', repo: undefined, result: undefined, sort: 'started', dir: 'desc', limit: 300, offset: 0 })
  assert.match(parseRunsQuery(new URLSearchParams('from=2024-01-01&to=2026-01-01'), NOW) as string, /366/)
  assert.match(parseRunsQuery(new URLSearchParams('from=2025-01-01&to=2026-01-02'), NOW) as string, /366/, '367 days')
  assert.equal(typeof parseRunsQuery(new URLSearchParams('from=2025-01-01&to=2026-01-01'), NOW), 'object', '366 days')
  assert.match(parseRunsQuery(new URLSearchParams('from=2026-02-31'), NOW) as string, /YYYY-MM-DD/)
})

test('live runs: leases and Boat runs in one list, newest first; state from the shards; finished runs left out', () => {
  const st: LiveStatus = {
    box: { nproc: 12, load1: 9.1, leasedCpus: 4 },
    leases: [
      { id: 'L-1', repo: 'o/a', root: '/w/a/.claude/worktrees/agent-1', suite: 'unit', cpus: 4, locks: ['db'], since: NOW - 30_000, runId: 'L-1-abc', branch: 'feat', where: { kind: 'local', host: 'devops1' } },
      { id: 'L-2', repo: 'o/a', root: '/w/a', suite: 'e2e', cpus: 1, locks: [], since: NOW - 5_000, runId: 'L-2-abd', fallbackOf: 'tb-009-x', where: { kind: 'local', host: 'devops1' } },
    ],
    boat: {
      runs: [
        { id: 'tb-001', repo: 'o/b', suite: 'test', done: false, startedAt: NOW - 60_000, root: '/w/b', where: { kind: 'boat', boxes: ['bx1', 'bx2'] }, shards: [{ name: 's1', box: 'bx1', started: true }, { name: 's2', box: 'bx2', started: false }, { name: 's3', box: 'bx2', started: false, waiting: { etaSec: 40, limitSec: 300 } }] },
        { id: 'tb-002', repo: 'o/b', suite: 'test', done: false, startedAt: NOW - 1_000, root: '/w/b', where: { kind: 'boat', boxes: ['bx3'] }, shards: [{ name: 's1', box: 'bx3', started: false, waiting: { etaSec: 20, limitSec: 300 } }] },
        { id: 'tb-003', repo: 'o/b', suite: 'test', done: false, startedAt: NOW - 2_000, root: '/w/b', where: { kind: 'boat', boxes: ['bx3'] }, shards: [{ name: 's1', box: 'bx3', started: false }] },
        { id: 'tb-000', repo: 'o/b', suite: 'test', done: true, startedAt: NOW - 90_000, root: '/w/b', shards: [] },
      ],
    },
  }
  const { runs, summary } = liveRuns(st, NOW)
  assert.deepEqual(runs.map((r) => [r.id, r.state, r.sinceSec]), [['tb-002', 'waiting', 1], ['tb-003', 'starting', 2], ['L-2-abd', 'fallback', 5], ['L-1-abc', 'running', 30], ['tb-001', 'running', 60]])
  const l1 = runs.find((r) => r.id === 'L-1-abc')!
  assert.equal(l1.worktree, 'agent-1')
  assert.equal(l1.branch, 'feat')
  assert.deepEqual(l1.where, { kind: 'local', host: 'devops1', cpus: 4 })
  assert.deepEqual(l1.open, { kind: 'run', run: 'L-1-abc' })
  assert.match(runs.find((r) => r.id === 'L-2-abd')!.detail, /remote run tb-009-x did not start/)
  assert.equal(runs.find((r) => r.id === 'tb-003')!.detail, 'its box starts')
  const b1 = runs.find((r) => r.id === 'tb-001')!
  assert.deepEqual(b1.open, { kind: 'log', run: 'tb-001' })
  assert.deepEqual(b1.shards!.map((s) => s.state), ['running', 'starting', 'waiting'])
  assert.equal(b1.detail, '1 of 3 shards running, 1 waiting for a busy box (about 40s), 1 starting')
  assert.deepEqual(summary, { total: 5, byKind: { boat: 3, local: 2 }, boxes: 3, leasedCpus: 4, nproc: 12, load1: 9.1 })
})

test('live runs: an older daemon (no new fields), no Boat, no status; a kind the view does not know', () => {
  assert.deepEqual(liveRuns(null, NOW), { runs: [], summary: { total: 0, byKind: {}, boxes: 0, leasedCpus: null, nproc: null, load1: null } })
  const old = liveRuns({ box: { nproc: 4 }, leases: [{ id: 'L-3', repo: 'o/a', root: '/w/a', suite: 'unit', cpus: 2, since: NOW - 3_000 }], boat: null }, NOW)
  assert.deepEqual(old.runs.map((r) => [r.id, r.where.kind, r.state, r.open]), [['L-3', 'local', 'running', null]])
  const o2 = liveRuns({ boat: { runs: [{ id: 'tb-1', repo: 'o/a', suite: 'u', shards: [{ name: 's', box: 'b', started: true }] }] } }, NOW)
  assert.deepEqual([o2.runs[0].sinceSec, o2.runs[0].worktree, o2.runs[0].where], [null, '', { kind: 'boat', boxes: ['b'] }])
  const ssh = liveRuns({ boat: { runs: [{ id: 'tb-2', repo: 'o/a', suite: 'u', startedAt: NOW, where: { kind: 'ssh', host: 'vps1' }, shards: [{ name: 's', box: 'vps1', started: false }] }] } }, NOW)
  assert.deepEqual([ssh.runs[0].where, ssh.runs[0].state, ssh.runs[0].detail], [{ kind: 'ssh', host: 'vps1' }, 'starting', ''])
  assert.deepEqual(ssh.summary.byKind, { ssh: 1 })
  // boat and local first in the counts, then other kinds
  const mix = liveRuns({ leases: [{ id: 'L-1', repo: 'o/a', root: '/w', suite: 'u', cpus: 1, since: NOW }], boat: { runs: [{ id: 'tb-3', repo: 'o/a', suite: 'u', startedAt: NOW, where: { kind: 'ssh', host: 'h' } }, { id: 'tb-4', repo: 'o/a', suite: 'u', startedAt: NOW }] } }, NOW)
  assert.deepEqual(Object.keys(mix.summary.byKind), ['boat', 'local', 'ssh'])
  assert.equal(ssh.summary.boxes, 0)
})
