// boxstate.ts: the view of a box (its order and every reason it is out), usable, and the call sites that must ask it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boxView, probeUsable, recheckUsable, usable, type BoxCtx } from '../../src/tb/boxstate.ts'
import type { Drain, Pause } from '../../src/tb/boxspeed.ts'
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
    sshTakes: /!usable\(b, this\.boxCtx\(\)\)/, // an ssh host, for a shard now or one that waits
    placeSsh: /!this\.sshTakes\(b, repo, suite\.name, strict\)/,
    bestSshWait: /!this\.sshTakes\(b, repo, suite\.name, true\)/,
    waitSsh: /allow: \(b\) => this\.sshTakes\(b, repo, suite\.name, true\)/, // the claim's filter: asked again when it is served
    peek: /this\.boxRules\(gate, o\.suite\)/, // the shared-box test reads the boxes the rules let through
    probeable: /usable\(b, this\.boxCtx\(\)\)/,
    recheckable: /recheckUsable\(b, this\.boxCtx\(\)\)/,
    sshRecheckOne: /recheckUsable\(cur, this\.boxCtx\(\)\)/,
    serveClaim: /usable\(x, this\.boxCtx\(\), \{ byState: false \}\)/,
    moveShard: /^(?=[\s\S]*this\.boxRules\(gate, suite \?\? \(\{\} as Suite\)\))(?=[\s\S]*this\.placeSsh\()/, // the shard move after a box fault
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
  // after a wait that gave up, a shard is placed again through the suite's box rules (never a paused or drained box)
  const w = body(src, 'waitForBox')
  assert.match(w, /const rules = this\.boxRules\(gate, /)
  assert.match(w, /allow: \(b\) => !run\.badStarts\.has\(b\.name\) && rules\.allow\(b\)/)
  assert.doesNotMatch(w, /gate\.allow\(b\)/)
  // the operator's probe asks probeUsable (a pause does not stop it); the sweep's asks usable
  assert.match(body(src, 'probeable'), /request \? probeUsable\(b, this\.boxCtx\(\)\) : usable\(b, this\.boxCtx\(\)\)/)
  assert.match(body(src, 'probeBox'), /this\.probeable\(b, true\)/)
  assert.match(body(src, 'probeDue'), /!this\.probeable\(b\)/)
  // a pause gives up the claim waiting for the box at once
  assert.match(body(src, 'pauseBox'), /this\.giveUp\(w, /)
})

const pause = (until: number | null = null, reason: string | null = 'OS updates'): Pause => ({ at: 1, until, reason })
function pctx(o: { pauses?: Record<string, Pause>; drains?: Record<string, Drain>; down?: Record<string, { since: number; why: string }>; recheck?: Record<string, { at: number; stopped?: boolean }> } = {}): BoxCtx {
  return { flags: { drain: (b) => o.drains?.[b] ?? null, pause: (b) => o.pauses?.[b] ?? null }, down: new Map(Object.entries(o.down ?? {})), recheck: { get: (b) => o.recheck?.[b] ?? null }, now: 1000 }
}

test('boxView: a pause is first (paused, by you, its until and reason); a paused box that is also quarantined says both', () => {
  const c = pctx({ pauses: { p: pause(5000), q: pause(null, null), d: pause() }, drains: { d: op } })
  assert.deepEqual(boxView(row('p', 'idle'), c), { shown: 'paused', db: 'idle', out: [{ kind: 'paused', by: 'you', why: 'OS updates', until: 5000 }] })
  const q = boxView(row('q', 'quarantined', { reason: 'infra' }), c)
  assert.deepEqual(q.out, [{ kind: 'paused', by: 'you', why: null, until: null }, { kind: 'quarantined', by: 'broker', why: 'infra', until: null }])
  // a pause and an operator drain: both listed, the pause first
  assert.deepEqual(boxView(row('d', 'busy'), c).out.map((x) => x.kind), ['paused', 'drained'])
  assert.equal(usable(row('p', 'idle'), c), false)
  assert.equal(usable(row('q', 'quarantined'), c, { byState: false }), false, 'a pause is not the DB state')
})

test('boxView: an ssh host\'s quarantine and automatic drain last until its next recheck; none while paused or drained by you', () => {
  const r = { at: 9000 }
  const c = pctx({
    drains: { 'ssh-r': { at: 1, by: 'retire', reason: 'slow' }, 'ssh-o': op, 'ssh-ro': { at: 1, by: 'hang', reason: 'x' } },
    pauses: { 'ssh-p': pause() },
    recheck: { 'ssh-q': r, 'ssh-r': r, 'ssh-p': r, 'ssh-o': r, 'ssh-s': { at: 9000, stopped: true }, 'b': r },
  })
  assert.deepEqual(boxView(row('ssh-q', 'quarantined', { ssh: true }), c).out, [{ kind: 'quarantined', by: 'broker', why: null, until: 9000 }])
  assert.deepEqual(boxView(row('ssh-r', 'idle', { ssh: true }), c).out, [{ kind: 'retired', by: 'broker', why: 'slow', until: 9000 }])
  assert.equal(boxView(row('ssh-p', 'quarantined', { ssh: true }), c).out[1].until, null, 'paused: no recheck')
  assert.equal(boxView(row('ssh-o', 'quarantined', { ssh: true }), c).out[1].until, null, 'drained by you: no recheck')
  assert.equal(boxView(row('ssh-s', 'quarantined', { ssh: true }), c).out[0].until, null, 'rechecks stopped')
  assert.equal(boxView(row('b', 'quarantined'), c).out[0].until, null, 'a Boat box is never rechecked')
})

test('recheckUsable: an ssh host quarantined or with an automatic drain, never paused or drained by you; probeUsable: only a pause', () => {
  const c = pctx({
    drains: { 'ssh-r': { at: 1, by: 'retire', reason: 'slow' }, 'ssh-i': { at: 1, by: 'install', reason: 'x', repo: 'me/app' }, 'ssh-o': op, 'ssh-pr': { at: 1, by: 'retire', reason: 'slow' }, b: { at: 1, by: 'retire', reason: 'slow' } },
    pauses: { 'ssh-p': pause(), 'ssh-pr': pause() },
    down: { 'ssh-d': { since: 0, why: 'down' } },
  })
  assert.equal(recheckUsable(row('ssh-r', 'idle', { ssh: true }), c), true)
  assert.equal(recheckUsable(row('ssh-i', 'idle', { ssh: true }), c), true)
  assert.equal(recheckUsable(row('ssh-r', 'quarantined', { ssh: true }), c), true, 'both')
  assert.equal(recheckUsable(row('ssh-o', 'idle', { ssh: true }), c), false, 'an operator drain')
  assert.equal(recheckUsable(row('ssh-o', 'quarantined', { ssh: true }), c), false)
  assert.equal(recheckUsable(row('ssh-p', 'quarantined', { ssh: true }), c), false, 'a pause')
  assert.equal(recheckUsable(row('ssh-pr', 'idle', { ssh: true }), c), false, 'a pause over a retire')
  assert.equal(recheckUsable(row('b', 'idle'), c), false, 'a Boat box\'s retire: deleted once free, not rechecked')
  assert.equal(recheckUsable(row('ssh-x', 'idle', { ssh: true }), c), false, 'nothing to recheck')
  assert.equal(recheckUsable(row('ssh-d', 'idle', { ssh: true }), c), false, 'down only: the down check, not a recheck')
  assert.equal(probeUsable(row('ssh-p', 'idle', { ssh: true }), c), true)
  assert.equal(probeUsable(row('ok', 'idle'), c), true)
  assert.equal(probeUsable(row('ssh-pr', 'idle', { ssh: true }), c), false)
  assert.equal(probeUsable(row('ssh-o', 'idle', { ssh: true }), c), false)
  assert.equal(probeUsable(row('ssh-d', 'idle', { ssh: true }), c), false)
})
