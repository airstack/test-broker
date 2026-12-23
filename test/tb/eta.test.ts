import { test } from 'node:test'
import assert from 'node:assert/strict'
import { argsKey, DEFAULT_START_COST_SEC, EtaModel } from '../../src/tb/eta.ts'
import { RunsDb } from '../../src/tb/runs-db.ts'

const K = { repo: 'o/r', suite: 'int', shape: 'narrowed', shard: 'int', argsKey: argsKey(['services/a']) }

test('argsKey: a short stable hash; no args is "-"', () => {
  assert.equal(argsKey([]), '-')
  assert.equal(argsKey(['a', 'b']), argsKey(['a', 'b']))
  assert.notEqual(argsKey(['a', 'b']), argsKey(['b', 'a']))
  assert.match(argsKey(['x']), /^[0-9a-f]{10}$/)
})

test('estimate: p75 and p90 of the key, from its first pass on; none of its own: all args; none at all: null', () => {
  const m = new EtaModel()
  assert.equal(m.estimate(K), null)
  for (const s of [100, 110, 120, 130, 140, 150]) m.add({ ...K, argsKey: argsKey(['services/big']) }, s, 'reused')
  // the key has no samples of its own: all args
  assert.deepEqual(m.estimate(K), { p75: 140, p90: 150 })
  assert.equal(m.own(K), null)
  m.add(K, 20, 'shared')
  assert.deepEqual([m.estimate(K), m.own(K)], [{ p75: 20, p90: 20 }, { p75: 20, p90: 20 }], 'one pass with the same args beats many with others')
  for (const s of [21, 22, 23, 24]) m.add(K, s, 'shared')
  assert.deepEqual(m.estimate(K), { p75: 23, p90: 24 })
})

test('remaining: p75 less elapsed, at least 5 s; past p90 it may be stuck: 1.5 × p75 less elapsed, at least 15 s', () => {
  const m = new EtaModel()
  // p75 40, p90 40
  for (const s of [20, 20, 20, 40, 40]) m.add(K, s, 'reused')
  assert.equal(m.remaining(K, 10), 30)
  assert.equal(m.remaining(K, 38), 5)
  assert.equal(m.remaining(K, 41), 19)
  assert.equal(m.remaining(K, 100), 15)
  assert.equal(m.remaining({ ...K, shard: 'other' }, 1), null)
})

test('startCost: p50 started less p50 warm, at least 10 s; too few samples: the default', () => {
  const m = new EtaModel()
  assert.equal(m.startCost(K), DEFAULT_START_COST_SEC)
  for (let i = 0; i < 5; i++) m.add(K, 30, 'reused')
  for (let i = 0; i < 3; i++) m.add(K, 75, 'resumed')
  assert.equal(m.startCost(K), 45)
  for (let i = 0; i < 20; i++) m.add(K, 31, 'created')
  assert.equal(m.startCost(K), 10)
})

test('load: passing Boat shards from runs.db; an old narrowed row (no argsKey) counts toward all args only', () => {
  const db = new RunsDb(':memory:')
  const shard = (o: object) => ({ name: 'int', box: 'b', size: 'large', slot: 0, how: 'reused', units: 2, memMb: 4096, code: 0, started: true, ...o })
  db.startRun({ id: 'r1', repo: 'o/r', root: '/w', suite: 'int', shape: 'narrowed', argsN: 1, whereRan: 'boat', boatWhy: null, startedAt: 1000, cpus: 4, shards: [shard({ secs: 50, argsKey: K.argsKey })] as never })
  for (let i = 0; i < 5; i++)
    db.startRun({ id: `old${i}`, repo: 'o/r', root: '/w', suite: 'int', shape: 'narrowed', argsN: 1, whereRan: 'boat', boatWhy: null, startedAt: 1000 + i, cpus: 4, shards: [shard({ secs: 200 })] as never })
  db.startRun({ id: 'failed', repo: 'o/r', root: '/w', suite: 'int', shape: 'narrowed', argsN: 1, whereRan: 'boat', boatWhy: null, startedAt: 1000, cpus: 4, shards: [shard({ secs: 999, code: 1, argsKey: K.argsKey })] as never })
  const m = new EtaModel()
  m.load(db, 0)
  // its own sample; the old rows count for other args only
  assert.deepEqual(m.estimate(K), { p75: 50, p90: 50 })
  assert.equal(m.estimate({ ...K, argsKey: argsKey(['nothing']) })!.p75, 200)
})

test('load: ssh shards (#42) are not Boat times: neither an ssh run nor an ssh shard of a Boat run counts', () => {
  const db = new RunsDb(':memory:')
  const shard = (o: object) => ({ name: 'int', box: 'b', size: 'large', slot: 0, how: 'reused', units: 2, memMb: 4096, code: 0, started: true, argsKey: K.argsKey, ...o })
  for (let i = 0; i < 5; i++) {
    db.startRun({ id: `s${i}`, repo: 'o/r', root: '/w', suite: 'int', shape: 'narrowed', argsN: 1, whereRan: 'ssh', boatWhy: null, startedAt: 1000 + i, cpus: 4, shards: [shard({ secs: 10, box: 'ssh-h', kind: 'ssh', host: 'h' })] as never })
    db.startRun({ id: `m${i}`, repo: 'o/r', root: '/w', suite: 'int', shape: 'narrowed', argsN: 1, whereRan: 'boat', boatWhy: null, startedAt: 2000 + i, cpus: 4, shards: [shard({ secs: 10, box: 'ssh-h', kind: 'ssh', host: 'h' })] as never })
    db.startRun({ id: `b${i}`, repo: 'o/r', root: '/w', suite: 'int', shape: 'narrowed', argsN: 1, whereRan: 'boat', boatWhy: null, startedAt: 3000 + i, cpus: 4, shards: [shard({ secs: 100 })] as never })
  }
  const m = new EtaModel()
  m.load(db, 0)
  assert.deepEqual(m.estimate(K), { p75: 100, p90: 100 })
})

test('ratioTo: the median time ratio over the args that passed on both sides; under 3 such args, or another shard: null', () => {
  const host = new EtaModel()
  const boat = new EtaModel()
  const add = (a: string, h: number | null, b: number | null) => {
    if (h) host.add({ ...K, argsKey: a }, h, 'reused')
    if (b) boat.add({ ...K, argsKey: a }, b, 'reused')
  }
  add('a', 10, 20)
  add('b', 100, 250)
  add('only-host', 5, null)
  add('only-boat', null, 5)
  assert.equal(host.ratioTo(boat, K), null)
  add('c', 30, 90)
  assert.equal(host.ratioTo(boat, K), 0.4)
  assert.equal(boat.ratioTo(host, K), 2.5)
  assert.equal(host.ratioTo(boat, { ...K, shard: 'other' }), null)
})

test('known: own args, else all args when their times are close together (5 or more, p90 at most 2 x p25); else null', () => {
  const m = new EtaModel()
  const add = (a: string, ...secs: number[]) => secs.forEach((s) => m.add({ ...K, argsKey: a }, s, 'reused'))
  add('a', 100, 110)
  add('b', 120, 190)
  assert.equal(m.known(K), null, '4 passes')
  add('c', 200)
  assert.deepEqual(m.known(K), { p75: 190, p90: 200 }, 'p25 110, p90 200')
  add('d', 13, 500)
  assert.equal(m.known(K), null, 'too far apart')
  assert.deepEqual(m.known({ ...K, argsKey: 'd' }), { p75: 500, p90: 500 }, 'its own args count all the same')
  assert.ok(m.estimate(K), 'estimate still gives its best guess')
})
