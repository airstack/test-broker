import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoatPool, boxName, inWarmHours, parseBoxName, parseLegacyName } from '../../src/core/boatpool.ts'
import { harness } from '../harness.ts'

test('box names: cib-<daemonId>-<env>-<size>-<rand6>; another daemon\'s and v0.1 names are told apart', () => {
  assert.match(boxName('ub1', 'acme', 'large'), /^cib-ub1-acme-large-[a-z0-9]{6}$/)
  assert.deepEqual(parseBoxName('ub1', 'cib-ub1-my-env-default-abc123'), { env: 'my-env', size: 'default', rand: 'abc123' })
  assert.equal(parseBoxName('ub1', 'cib-ub2-acme-default-abc123'), null)
  assert.equal(parseBoxName('ub1', 'cib-ub1-acme-huge-abc123'), null)
  assert.deepEqual(parseLegacyName('cib-acme-large-abc123', (p) => p === 'acme'), { profile: 'acme', size: 'large', rand: 'abc123' })
  assert.equal(parseLegacyName('cib-ub2-acme-default-abc123', (p) => p === 'acme'), null)
})

test('warm hours, including a window across midnight', () => {
  const at = (h: number, m = 0) => new Date(2026, 0, 1, h, m).getTime()
  assert.equal(inWarmHours('09:00-18:00', at(12)), true)
  assert.equal(inWarmHours('09:00-18:00', at(20)), false)
  assert.equal(inWarmHours('22:00-06:00', at(23)), true)
  assert.equal(inWarmHours(null, at(12)), false)
})

test('reconcile: adopts our unknown boxes, renames + adopts v0.1 boxes of known profiles, ignores others, drops vanished rows', async () => {
  const h = harness()
  h.boat.addBox('cib-tst-acme-default-aaaaaa', 'ready')
  h.boat.addBox('cib-tst-acme-large-bbbbbb', 'stopped', 'large', { stoppedAt: 5 })
  const legacy = h.boat.addBox('cib-app-default-cccccc', 'stopped')
  h.boat.addBox('cib-other-acme-default-dddddd', 'ready')
  h.boat.addBox('my-own-box', 'ready')
  const pool = h.d.c.pool!
  const rep = await pool.reconcile()
  assert.deepEqual(rep.renamed, ['cib-app-default-cccccc → cib-tst-acme-default-cccccc'])
  assert.equal(legacy.name, 'cib-tst-acme-default-cccccc')
  assert.deepEqual(pool.boxes().map((b) => [b.name, b.state]), [
    ['cib-tst-acme-default-aaaaaa', 'idle'],
    ['cib-tst-acme-default-cccccc', 'stopped'],
    ['cib-tst-acme-large-bbbbbb', 'stopped'],
  ])
  assert.equal(pool.boxes()[2].since, 5)
  h.boat.boxes = h.boat.boxes.filter((b) => b.name !== 'cib-tst-acme-default-aaaaaa')
  await pool.reconcile()
  assert.equal(pool.boxes().length, 2)
})

test('reconcile leaves transitional rows alone until they are 10 min old, then reads the box again', async () => {
  const h = harness()
  const pool = h.d.c.pool!
  const now = h.clock.t
  h.d.c.db.insertBox({ name: 'cib-tst-acme-default-eeeeee', boatId: null, env: 'acme', size: 'default', state: 'creating', since: now, lastRepo: null, lastUsed: now, infraFails: 0, reason: null, createdAt: now })
  h.d.c.db.insertBox({ name: 'cib-tst-acme-default-ffffff', boatId: null, env: 'acme', size: 'default', state: 'creating', since: now, lastRepo: null, lastUsed: now, infraFails: 0, reason: null, createdAt: now })
  h.boat.addBox('cib-tst-acme-default-eeeeee', 'ready')
  await pool.reconcile()
  assert.deepEqual(pool.boxes().map((b) => b.state), ['creating', 'creating'])
  h.advance(11 * 60_000)
  await pool.reconcile()
  assert.deepEqual(pool.boxes().map((b) => [b.name, b.state]), [['cib-tst-acme-default-eeeeee', 'idle']])
})

test('sweep: a box quarantined longer than deleteAfterDays is deleted; a newer one stays', async () => {
  const h = harness({ cfg: { pool: { idleStopSec: 60, warmHours: null, deleteAfterDays: 7, ttlSec: 100 } } })
  h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  h.boat.addBox('cib-tst-acme-default-bbbbbb', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  pool.setState('cib-tst-acme-default-aaaaaa', 'quarantined', { reason: 'test' })
  h.advance(6 * 86400_000)
  pool.setState('cib-tst-acme-default-bbbbbb', 'quarantined', { reason: 'test' })
  h.advance(2 * 86400_000)
  const rep = await pool.sweep()
  await h.d.idle()
  assert.deepEqual(rep.deleted, ['cib-tst-acme-default-aaaaaa'])
  assert.deepEqual(pool.boxes().map((b) => [b.name, b.state]), [['cib-tst-acme-default-bbbbbb', 'quarantined']])
})

test('Boat says stopped → stopped; quarantined boxes stay quarantined and are stopped if running', async () => {
  const h = harness()
  const b = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'ready')
  const q = h.boat.addBox('cib-tst-acme-default-qqqqqq', 'ready')
  const pool = h.d.c.pool!
  await pool.reconcile()
  pool.setState(q.name, 'quarantined', { reason: 'test' })
  b.state = 'stopped'
  await pool.reconcile()
  await h.d.idle()
  assert.deepEqual(pool.boxes().map((x) => x.state), ['stopped', 'quarantined'])
  assert.ok(h.boat.calls.includes(`stop ${q.id}`))
})

test('sweep: idle past idleStopSec → stopping → stopped; the last running box of a size stays in warm hours; long-stopped → deleted', async () => {
  const h = harness({ cfg: { pool: { idleStopSec: 60, warmHours: null, deleteAfterDays: 7, ttlSec: 100 } } })
  h.boat.addBox('cib-tst-acme-default-aaaaaa', 'ready')
  h.boat.addBox('cib-tst-acme-default-bbbbbb', 'ready')
  const pool = h.d.c.pool!
  await pool.reconcile()
  let release!: () => void
  h.boat.gate.stop = new Promise((r) => (release = r))
  h.advance(61_000)
  const sweeping = pool.sweep()
  assert.deepEqual(pool.boxes().map((b) => b.state), ['stopping', 'stopping'], 'written before the Boat call returns')
  release()
  assert.deepEqual((await sweeping).stopped.length, 2)
  assert.deepEqual(pool.boxes().map((b) => b.state), ['stopped', 'stopped'])
  h.advance(8 * 86400_000)
  await pool.sweep()
  await h.d.idle()
  assert.equal(pool.boxes().length, 0)
  assert.equal(h.boat.boxes.length, 0)

  const w = harness({ cfg: { pool: { idleStopSec: 60, warmHours: '00:00-23:59', deleteAfterDays: 7, ttlSec: 100 } } })
  w.boat.addBox('cib-tst-acme-default-aaaaaa', 'ready')
  w.boat.addBox('cib-tst-acme-default-bbbbbb', 'ready')
  await w.d.c.pool!.reconcile()
  w.advance(61_000)
  const rep = await w.d.c.pool!.sweep()
  assert.equal(rep.stopped.length, 1)
  assert.equal(rep.kept.length, 1)
})

test('reconcile never acts on a row that changed while `boat list` ran (a resume finished under a new shard)', async () => {
  const h = harness()
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  assert.equal(pool.boxes()[0].state, 'stopped')
  let release!: () => void
  h.boat.gate.list = new Promise((r) => (release = r))
  h.advance(1000)
  const rec = pool.reconcile() // Boat answers "stopped"
  // meanwhile a shard resumes the box and starts on it
  const got = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.deepEqual(got, { box: bx.name, how: 'resumed' })
  await pool.start(bx.name)
  assert.equal(pool.boxes()[0].state, 'busy')
  release()
  await rec
  assert.equal(pool.boxes()[0].state, 'busy', 'not forced stopped under the running shard')
  delete h.boat.gate.list
  await pool.reconcile()
  assert.equal(pool.boxes()[0].state, 'busy')
})

test('`boat limits` is read once per ~5 s, not per placement attempt; a start invalidates the cached read', async () => {
  const h = harness()
  h.boat.budget.day = 0 // every placement attempt needs a start the budget refuses
  const { makeOrigin } = await import('../harness.ts')
  const { sha } = makeOrigin(h.origins, 'me/app')
  await h.submit({ sha }) // test-all: 3 shards, each tries to place
  const limits = () => h.boat.calls.filter((c) => c === 'limits').length
  await h.pass()
  assert.equal(limits(), 1)
  await h.pass()
  assert.equal(limits(), 1, 'still cached')
  h.advance(5_001)
  await h.pass()
  assert.equal(limits(), 2)
  // with budget, a create is a start: the next placement reads the limits again
  h.boat.budget.day = 100
  h.advance(5_001)
  await h.pass()
  const after = limits()
  const pool = h.d.c.pool!
  const r = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.ok('box' in r || 'none' in r)
  assert.equal(limits(), after + 1, 'the starts placed in that pass invalidated the cache')
  for (const j of h.d.c.db.recentJobs({ limit: 5 })) h.d.c.jobs.cancel(j.id, 'test')
  await h.d.idle()
})

test('a resumed or created box is not handed out until Boat says it is hydrated; a box that never is, after hydrateMaxMs', async () => {
  const h = harness()
  const stopped = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped', 'default', { stoppedAt: 5 })
  const pool = h.d.c.pool!
  pool.hydratePollMs = 5
  await pool.reconcile()
  h.boat.unhydrated.set(stopped.id, 2)
  const r = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.ok('box' in r, JSON.stringify(r))
  await pool.start(r.box)
  assert.equal(h.boat.calls.filter((c) => c === `hydrated ${stopped.id}`).length, 3, 'polled until hydrated')
  assert.ok(h.boat.calls.indexOf(`resume ${stopped.id}`) < h.boat.calls.indexOf(`hydrated ${stopped.id}`))
  assert.equal(pool.boxes().find((b) => b.name === r.box)?.state, 'busy')

  // a create waits too; a box that stays unhydrated is used after hydrateMaxMs, with a log line
  pool.hydrateMaxMs = 30
  const logs: string[] = []
  const log = h.d.c.pool!.d.log
  pool.d.log = (m: string) => { logs.push(m); log(m) }
  const realCreate = h.boat.create.bind(h.boat)
  h.boat.create = async (o) => {
    const id = await realCreate(o)
    h.boat.unhydrated.set(id, 1000)
    return id
  }
  const c = await pool.place({ env: 'acme', size: 'large', repo: 'me/app', avoid: [] })
  assert.ok('box' in c, JSON.stringify(c))
  await pool.start(c.box)
  assert.ok(logs.some((m) => /still not hydrated after 0s; going on/.test(m)), logs.join('\n'))
  assert.equal(pool.boxes().find((b) => b.name === c.box)?.state, 'busy')
})

test('infra failures of one box within infraFailWindowSec count as one; an I/O fault counts at once; a pass resets the window (#38)', async () => {
  const name = 'cib-tst-acme-default-aaaaaa'
  const h = harness({ cfg: { infraFailLimit: 3 } })
  h.boat.addBox(name, 'ready')
  const pool = h.d.c.pool!
  await pool.reconcile()
  const fails = () => pool.boxes()[0].infraFails
  // the incident (2026-12-06 00:17 UTC): Boat updated the sandbox, and every shard on the box failed within about 5 s
  pool.setState(name, 'busy')
  assert.equal(pool.charge(name, 'no exit status'), true)
  h.advance(250)
  assert.equal(pool.charge(name, 'no exit status'), false)
  h.advance(4_800)
  assert.equal(pool.charge(name, 'upload failed: mkdir exited null'), false)
  assert.equal(fails(), 1)
  pool.release(name, 'me/app')
  assert.equal(pool.boxes()[0].state, 'idle', 'one Boat event does not quarantine the box')
  // a failure past the window counts
  h.advance(30_000)
  assert.equal(pool.charge(name, 'no exit status'), true)
  assert.equal(fails(), 2)
  // an I/O fault is the box's own: it counts within the window too, and quarantines
  h.advance(1_000)
  pool.chargeHard(name, 'I/O fault')
  assert.equal(pool.boxes()[0].state, 'quarantined')

  // a pass in between resets the count and the window
  const r = harness({ cfg: { infraFailLimit: 3 } })
  r.boat.addBox(name, 'ready')
  await r.d.c.pool!.reconcile()
  r.d.c.pool!.charge(name, 'no exit status')
  r.d.c.pool!.resetFails(name)
  r.advance(1_000)
  assert.equal(r.d.c.pool!.charge(name, 'no exit status'), true)
  assert.equal(r.d.c.pool!.boxes()[0].infraFails, 1)

  // infraFailWindowSec 0: each counts
  const z = harness({ cfg: { infraFailLimit: 3, infraFailWindowSec: 0 } })
  z.boat.addBox(name, 'ready')
  await z.d.c.pool!.reconcile()
  for (let i = 0; i < 3; i++) z.d.c.pool!.charge(name, 'no exit status')
  assert.equal(z.d.c.pool!.boxes()[0].state, 'quarantined')
})

test('a resume Boat answers "not ready" in another state (state: error): counted as a failed resume, no hold (#38)', async () => {
  const h = harness()
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  h.boat.resumeError = `boat resume failed (1): {"code":"machine_not_running","error":"Sandbox ${bx.id} is not ready (state: error).","status":409}`
  await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  await assert.rejects(pool.start(bx.name), /not ready/)
  const row = pool.boxes()[0]
  assert.deepEqual([row.state, row.infraFails], ['stopped', 1])
  assert.equal(pool.resumeHeld(bx.name), false)
})

test('a resume Boat answers "not ready (state: updating)": not charged; the box is not resumed again for a while (#38)', async () => {
  const h = harness()
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  h.boat.resumeError = `boat resume failed (1): {"code":"machine_not_running","error":"Sandbox ${bx.id} is not ready (state: updating).","status":409}`
  const r = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.deepEqual(r, { box: bx.name, how: 'resumed' })
  await assert.rejects(pool.start(bx.name), /not ready/)
  const row = pool.boxes()[0]
  assert.deepEqual([row.state, row.infraFails], ['stopped', 0])
  assert.match(row.reason ?? '', /Boat says the sandbox is not ready/)
  assert.equal(pool.resumeHeld(bx.name), true)
  // the next pick makes a new box rather than resume it again
  h.boat.resumeError = null
  const r2 = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.ok('box' in r2 && r2.how === 'created', JSON.stringify(r2))
  // after the hold it is resumed again
  h.advance(11 * 60_000)
  assert.equal(pool.resumeHeld(bx.name), false)
  const r3 = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.deepEqual(r3, { box: bx.name, how: 'resumed' })
})

test('a resume that times out is counted once, the box is not resumed again for a while, and reconcile takes it as idle when it comes up (#31)', async () => {
  const h = harness({ cfg: { infraFailLimit: 3 } })
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  h.boat.resumeError = 'boat resume timed out after 120s'
  await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  await assert.rejects(pool.start(bx.name), /timed out/)
  let row = pool.boxes()[0]
  assert.deepEqual([row.state, row.infraFails], ['stopped', 1])
  assert.match(row.reason ?? '', /resume timed out \(Boat may still bring it up\)/)
  assert.equal(pool.resumeHeld(bx.name), true)
  // Boat brings it up a few minutes later: reconcile takes it as idle, and the timeout is not counted
  h.advance(4 * 60_000)
  bx.state = 'ready'
  await pool.reconcile()
  row = pool.boxes()[0]
  assert.deepEqual([row.state, row.infraFails, row.reason], ['idle', 0, null])
  assert.equal(pool.resumeHeld(bx.name), false)
})

const TIMEOUT = 'boat resume timed out after 120s'

test('the resume hold is on the box\'s row: after a restart the box is still not resumed, and its charge is still taken back when it comes up (#46)', async () => {
  const h = harness({ cfg: { infraFailLimit: 3 } })
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  await h.d.c.pool!.reconcile()
  h.boat.resumeError = TIMEOUT
  await h.d.c.pool!.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  await assert.rejects(h.d.c.pool!.start(bx.name), /timed out/)
  // a restart: a new pool on the same DB, nothing in memory
  const pool = new BoatPool(h.d.c.pool!.d)
  assert.equal(pool.resumeHeld(bx.name), true)
  const r = await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  assert.ok('box' in r && r.how === 'created', JSON.stringify(r))
  bx.state = 'ready'
  await pool.reconcile()
  const row = pool.boxes().find((b) => b.name === bx.name)!
  assert.deepEqual([row.state, row.infraFails, row.holdUntil, row.holdCharges], ['idle', 0, null, 0])
})

test('a box whose resume timed out comes up after the hold ended: its charges are still taken back (#46)', async () => {
  const h = harness({ cfg: { infraFailLimit: 3 } })
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  h.boat.resumeError = TIMEOUT
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] }), { box: bx.name, how: 'resumed' })
    await assert.rejects(pool.start(bx.name), /timed out/)
    // past the hold: it is resumed again, and a second timeout counts again
    h.advance(11 * 60_000)
    assert.equal(pool.resumeHeld(bx.name), false)
  }
  let row = pool.boxes()[0]
  assert.deepEqual([row.state, row.infraFails, row.holdCharges], ['stopped', 2, 2])
  h.advance(30 * 60_000)
  bx.state = 'ready'
  await pool.reconcile()
  row = pool.boxes()[0]
  assert.deepEqual([row.state, row.infraFails, row.holdCharges, row.reason], ['idle', 0, 0, null])
  assert.ok(h.logs.some((l) => l.includes('those 2 failures are not counted')), h.logs.join('\n'))
})

test('a pass (resetFails) leaves nothing to take back: a later failure stays counted when the box comes up (#46)', async () => {
  const h = harness({ cfg: { infraFailLimit: 3 } })
  const bx = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  h.boat.resumeError = TIMEOUT
  await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  await assert.rejects(pool.start(bx.name), /timed out/)
  pool.resetFails(bx.name)
  h.advance(60_000)
  pool.charge(bx.name, 'no exit status')
  bx.state = 'ready'
  await pool.reconcile()
  assert.deepEqual([pool.boxes()[0].state, pool.boxes()[0].infraFails], ['idle', 1])
})

test('a held box keeps its place under maxBoxes: it is not deleted to make room while Boat may still start it (#46)', async () => {
  const h = harness({ resources: [{ id: 'boat', kind: 'boat', profiles: ['*'], maxBoxes: 2 }] })
  const held = h.boat.addBox('cib-tst-acme-default-aaaaaa', 'stopped')
  h.boat.addBox('cib-tst-acme-large-bbbbbb', 'ready')
  const pool = h.d.c.pool!
  await pool.reconcile()
  pool.setState('cib-tst-acme-large-bbbbbb', 'busy')
  h.boat.resumeError = TIMEOUT
  await pool.place({ env: 'acme', size: 'default', repo: 'me/app', avoid: [] })
  await assert.rejects(pool.start(held.name), /timed out/)
  assert.equal(pool.resumeHeld(held.name), true)
  // another size at maxBoxes: the held box would be the one to delete; it is not
  const r = await pool.place({ env: 'acme', size: 'xlarge', repo: 'me/app', avoid: [] })
  assert.ok('none' in r && /at maxBoxes \(2\)/.test(r.none), JSON.stringify(r))
  assert.equal(pool.evict(held.name, 'test'), false)
  const c = await pool.placeForCheck('other', 'me/app', true)
  assert.ok('none' in c && /at maxBoxes/.test(c.none), JSON.stringify(c))
  assert.deepEqual(pool.boxes().map((b) => b.name).sort(), [held.name, 'cib-tst-acme-large-bbbbbb'])
  // after the hold it is free again
  h.advance(11 * 60_000)
  assert.equal(pool.evict(held.name, 'test'), true)
})

test('keep (test-broker\'s paused boxes): never deleted for its time stopped or quarantined, by evict or to make room; still counted', async () => {
  const h = harness({ cfg: { pool: { idleStopSec: 60, warmHours: null, deleteAfterDays: 7, ttlSec: 100 } } })
  for (const r of ['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd']) h.boat.addBox(`cib-tst-acme-default-${r}`, 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  const [a, b, c, d] = pool.boxes().map((x) => x.name)
  const kept = new Set([a, c, d])
  pool.d.keep = (n) => kept.has(n)
  pool.setState(c, 'quarantined', { reason: 'test' })
  pool.setState(d, 'quarantined', { reason: 'test' })
  assert.equal(pool.evict(a, 'test'), false)
  assert.equal(pool.liveCount(), 2, 'a kept box counts toward maxBoxes')
  h.advance(8 * 86400_000)
  const rep = await pool.sweep()
  await h.d.idle()
  assert.deepEqual(rep.deleted, [b])
  assert.deepEqual(pool.boxes().map((x) => x.name), [a, c, d])
  // over 2 × maxBoxes with the quarantined ones: a kept quarantined box is not trimmed
  pool.d.resource.maxBoxes = 1
  pool.trimQuarantined(1)
  assert.deepEqual(pool.boxes().map((x) => x.name), [a, c, d])
  // at maxBoxes, a kept stopped box is no victim: no room
  const p = await pool.place({ env: 'acme', size: 'large', repo: 'o/r', avoid: [] })
  assert.ok('none' in p, JSON.stringify(p))
  assert.deepEqual(pool.boxes().map((x) => x.name), [a, c, d])
  // without the hook (ci-broker): deleted as before
  pool.d.keep = undefined
  assert.equal(pool.evict(a, 'test'), true)
})

test('hidden (test-broker with Boat off): rows left out of boxes(), never touched, never adopted again by reconcile; ci-broker passes none', async () => {
  const h = harness({ cfg: { pool: { idleStopSec: 60, warmHours: null, deleteAfterDays: 7, ttlSec: 100 } } })
  h.boat.addBox('cib-tst-acme-default-aaaaaa', 'ready')
  h.boat.addBox('cib-tst-acme-default-bbbbbb', 'stopped')
  const pool = h.d.c.pool!
  await pool.reconcile()
  const [a, b] = pool.boxes().map((x) => x.name)
  pool.setState(b, 'quarantined', { reason: 'test' })
  const before = h.d.c.db.boxes().map((x) => ({ ...x }))
  pool.d.hidden = (x) => x.name === a || x.name === b
  assert.deepEqual(pool.boxes(), [])
  assert.equal(pool.liveCount(), 0)
  assert.equal(pool.pendingStarts(), 0)
  // reset and sweep see no hidden row: the quarantined one stays, the idle one is not stopped
  assert.equal(pool.reset(), 0)
  h.advance(8 * 86400_000)
  const rep = await pool.sweep()
  await h.d.idle()
  assert.deepEqual(rep, { stopped: [], deleted: [], kept: [] })
  // reconcile: a hidden row is known (not adopted as a new box), and not changed
  const r = await pool.reconcile()
  assert.deepEqual(r, { adopted: [], dropped: [], renamed: [] })
  assert.deepEqual(h.d.c.db.boxes(), before)
  // without the hook (ci-broker): every row, as before
  pool.d.hidden = undefined
  assert.deepEqual(pool.boxes().map((x) => x.name).sort(), [a, b].sort())
})
