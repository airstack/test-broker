// boxstate.ts: the view of a box (its order and every reason it is out), usable, and the call sites that must ask it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boxView, recheckUsable, usable, type BoxCtx } from '../../src/tb/boxstate.ts'
import type { Drain } from '../../src/tb/boxspeed.ts'
import type { BoxRow } from '../../src/core/boxes-db.ts'

const row = (name: string, state: BoxRow['state'], o: { ssh?: boolean; reason?: string } = {}) => ({ name, size: o.ssh ? 'ssh' : 'large', state, reason: o.reason ?? null })
function ctx(drains: Record<string, Drain> = {}, down: Record<string, { since: number; why: string }> = {}): BoxCtx {
  return { flags: { drain: (b) => drains[b] ?? null }, down: new Map(Object.entries(down)), now: 1000 }
}
const op: Drain = { at: 1, by: 'operator', reason: 'bad disk' }

test('boxView: the DB state in plain words; creating and resuming are starting, stopping is stopped', () => {
  const c = ctx()
  const shown = (s: BoxRow['state']) => boxView(row('b', s), c).shown
  assert.deepEqual(['idle', 'busy', 'creating', 'resuming', 'stopping', 'stopped', 'quarantined'].map((s) => shown(s as BoxRow['state'])), ['idle', 'busy', 'starting', 'starting', 'stopped', 'stopped', 'quarantined'])
  assert.deepEqual(boxView(row('b', 'idle'), c), { shown: 'idle', db: 'idle', out: [] })
})

test('boxView order: an operator drain (paused, by you) > quarantined > down > retired; out lists every reason', () => {
  const c = ctx({ a: op, r: { at: 1, by: 'retire', reason: 'slow' }, h: { at: 1, by: 'hang', reason: 'hung twice' }, s: { at: 1, by: 'install', reason: 'node_modules' } }, { 'ssh-x': { since: 0, why: 'no route' }, a: { since: 0, why: 'not ssh' } })
  const a = boxView(row('a', 'quarantined', { reason: 'infra' }), c)
  assert.equal(a.shown, 'paused')
  assert.deepEqual(a.out, [{ kind: 'drained', by: 'you', why: 'bad disk', until: null }, { kind: 'quarantined', by: 'broker', why: 'infra', until: null }], 'a Boat box is never down')
  const r = boxView(row('r', 'quarantined'), c)
  assert.deepEqual([r.shown, r.out.map((x) => x.kind)], ['quarantined', ['quarantined', 'retired']])
  assert.deepEqual(boxView(row('h', 'idle'), c).out, [{ kind: 'retired', by: 'broker', why: 'hang: hung twice', until: null }])
  assert.equal(boxView(row('s', 'busy'), c).shown, 'retired')
  const x = boxView(row('ssh-x', 'idle', { ssh: true }), c)
  assert.deepEqual([x.shown, x.out], ['down', [{ kind: 'down', by: 'broker', why: 'no route', until: null }]])
})

test('usable: out empty; byState false leaves the quarantine to the caller; recheckUsable: quarantined, no drain of any kind', () => {
  const c = ctx({ d: op, r: { at: 1, by: 'retire', reason: 'slow' } }, { 'ssh-x': { since: 0, why: 'down' } })
  assert.equal(usable(row('ok', 'idle'), c), true)
  assert.equal(usable(row('ok', 'stopped'), c), true)
  assert.equal(usable(row('d', 'idle'), c), false)
  assert.equal(usable(row('r', 'idle'), c), false)
  assert.equal(usable(row('ssh-x', 'idle', { ssh: true }), c), false)
  assert.equal(usable(row('q', 'quarantined'), c), false)
  assert.equal(usable(row('q', 'quarantined'), c, { byState: false }), true)
  assert.equal(usable(row('d', 'quarantined'), c, { byState: false }), false)
  assert.equal(recheckUsable(row('q', 'quarantined'), c), true)
  assert.equal(recheckUsable(row('ssh-x', 'quarantined', { ssh: true }), c), true, 'down does not stop a recheck (as before)')
  assert.equal(recheckUsable(row('d', 'quarantined'), c), false)
  assert.equal(recheckUsable(row('r', 'quarantined'), c), false)
  assert.equal(recheckUsable(row('q', 'idle'), c), false)
})

/** the body of a BoatRuns method */
function body(src: string, name: string): string {
  const m = new RegExp(`\\n  (?:private |async |private async )*${name}\\(`).exec(src)
  assert.ok(m, `no method ${name}`)
  const end = src.indexOf('\n  }\n', m.index)
  return src.slice(m.index, end)
}

test('every place that decides whether a box takes a shard, a probe or a recheck asks usable (spec §6.1)', () => {
  const src = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'tb', 'boat-side.ts'), 'utf8')
  // the site → how it asks: usable or recheckUsable itself, or the box rules (which ask usable)
  const sites: Record<string, RegExp> = {
    boxRules: /usable\(b, this\.boxCtx\(\), \{ byState: false \}\)/, // Boat placement, and through it the warm pool's replenish
    placeSsh: /!usable\(b, this\.boxCtx\(\)\)/,
    peek: /this\.boxRules\(gate, o\.suite\)/, // the shared-box test reads the boxes the rules let through
    probeable: /usable\(b, this\.boxCtx\(\)\)/,
    recheckable: /recheckUsable\(b, this\.boxCtx\(\)\)/,
    sshRecheckOne: /recheckUsable\(cur, this\.boxCtx\(\)\)/,
    serveClaim: /usable\(x, this\.boxCtx\(\), \{ byState: false \}\)/,
    moveShard: /^(?=[\s\S]*this\.boxRules\(gate, suite\))(?=[\s\S]*this\.placeSsh\()/, // the shard move after a box fault
    replenish: /only\.allow\(b\)/, // the warm pool's resume and create: `only` is the box rules
    reserveBoat: /this\.boxRules\(gate, o\.suite\)/,
  }
  for (const [name, re] of Object.entries(sites)) {
    const b = body(src, name)
    assert.match(b, re, name)
    // no site checks a drain or a down mark by itself any more
    assert.doesNotMatch(b, /this\.flags\.drain\(|this\.sshDown\.has\(/, name)
  }
  // replenish gets the box rules from placeEach
  assert.match(body(src, 'placeEach'), /this\.replenish\(env, repo, want, only\)/)
  // after a wait that gave up, a shard is placed again with the pool gate only (no box rules): today's behavior,
  // kept in this release; the pause work (#65) takes it up
  assert.match(body(src, 'waitForBox'), /allow: \(b\) => !run\.badStarts\.has\(b\.name\) && gate\.allow\(b\)/)
})
