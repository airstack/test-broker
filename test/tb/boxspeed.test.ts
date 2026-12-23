import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { UsageRun, UsageShard } from '../../src/tb/runs-db.ts'
import { BoxFlags, boxScores, SPEED_DEFAULTS, TimeoutFails, type SpeedConfig } from '../../src/tb/boxspeed.ts'
import { MachineConfigError, parseMachineConfig } from '../../src/tb/machine-config.ts'
import { parseRepoConfig, RepoConfigError } from '../../src/tb/repo-config.ts'
import { tmp } from '../harness.ts'

const H = 3_600_000
const NOW = Date.UTC(2026, 10, 27, 12, 0, 0)
const cfg = (p: Partial<SpeedConfig> = {}): SpeedConfig => ({ ...SPEED_DEFAULTS, ...p })

const shard = (box: string, secs: number, o: Partial<UsageShard> = {}): UsageShard =>
  ({ name: 'unit', box, size: 'large', slot: 0, how: 'reused', units: 2, memMb: 8192, secs, code: 0, started: true, argsKey: '-', ...o }) as UsageShard
const run = (at: number, shards: UsageShard[], o: Partial<UsageRun> = {}): UsageRun =>
  ({ id: `r${at}`, repo: 'o/a', root: '/w', branch: null, head: null, tree: null, suite: 'test-all', shape: 'whole', argsN: 0, whereRan: 'boat', boatWhy: null, startedAt: at, endedAt: at + 60_000, exitCode: 0, endedHow: 'done', cpus: 8, cpuMin: 1, planHours: 0.1, shards, heavy: null, steer: null, ...o }) as UsageRun

/** n runs, one shard each, round-robin over boxes; `slow` boxes take `factor` × 100 s */
function history(n: number, boxes: string[], slow: Record<string, number> = {}, spanH = 10): UsageRun[] {
  const out: UsageRun[] = []
  for (let i = 0; i < n; i++) {
    const b = boxes[i % boxes.length]
    const jitter = 1 + ((i * 7) % 5) / 100
    out.push(run(NOW - spanH * H + (i * spanH * H) / n, [shard(b, Math.round(100 * (slow[b] ?? 1) * jitter))]))
  }
  return out
}

test('a box half again as slow as its peers on the same shard scores about 1.5; its peers about 1.0', () => {
  const s = boxScores(history(80, ['a', 'b', 'c', 'd'], { d: 1.6 }), NOW, cfg())
  assert.ok(s.get('d')!.score >= 1.5 && s.get('d')!.score <= 1.7, JSON.stringify([...s]))
  for (const b of ['a', 'b', 'c']) assert.ok(Math.abs(s.get(b)!.score - 1) < 0.1, `${b}: ${s.get(b)!.score}`)
  assert.equal(s.get('d')!.samples, 20)
  assert.equal(s.get('d')!.last, Math.max(...history(80, ['a', 'b', 'c', 'd']).filter((r) => r.shards![0].box === 'd').map((r) => r.startedAt)))
})

test('no score: too few shards, a key on fewer than 3 boxes, failed or short shards, other keys never mixed', () => {
  // 9 shards on d (minSamples 10)
  assert.equal(boxScores(history(36, ['a', 'b', 'c', 'd'], { d: 2 }), NOW, cfg()).get('d'), undefined)
  // 2 boxes only: no peers to judge by
  assert.equal(boxScores(history(80, ['a', 'd'], { d: 2 }), NOW, cfg()).size, 0)
  // failed and short shards do not count
  const failed = history(80, ['a', 'b', 'c', 'd'], { d: 2 }).map((r) => ({ ...r, shards: r.shards!.map((x) => (x.box === 'd' ? { ...x, code: 1 } : x)) }))
  assert.equal(boxScores(failed, NOW, cfg()).get('d'), undefined)
  assert.equal(boxScores(history(80, ['a', 'b', 'c', 'd'], { d: 2 }), NOW, cfg({ minSecs: 500 })).size, 0)
  // d only runs a key that takes twice as long by nature (other args): it is compared with that key's runs only
  const mixed = [...history(80, ['a', 'b', 'c']), ...history(80, ['a', 'b', 'c', 'd'], { a: 2, b: 2, c: 2, d: 2 }).map((r) => ({ ...r, id: `${r.id}x`, shards: r.shards!.map((x) => ({ ...x, argsKey: 'big' })) }))]
  assert.ok(Math.abs(boxScores(mixed, NOW, cfg()).get('d')!.score - 1) < 0.1)
})

test('only recent shards count, against peers near their time; a recovered box scores normal again', () => {
  // slow 30 h ago, normal in the last day: the window (ageHours 24) holds only the normal runs
  const old = history(80, ['a', 'b', 'c', 'd'], { d: 2 }).map((r) => ({ ...r, id: `${r.id}o`, startedAt: r.startedAt - 30 * H }))
  const s = boxScores([...old, ...history(80, ['a', 'b', 'c', 'd'])], NOW, cfg())
  assert.ok(Math.abs(s.get('d')!.score - 1) < 0.1, JSON.stringify(s.get('d')))
  // the shard got twice as slow for everyone 20 h ago: peers near the time are the measure, so no box is slow
  const before = history(80, ['a', 'b', 'c', 'd'], {}, 4).map((r) => ({ ...r, id: `${r.id}b`, startedAt: r.startedAt - 20 * H }))
  const after = history(80, ['a', 'b', 'c', 'd'], { a: 2, b: 2, c: 2, d: 2 }, 4)
  const t = boxScores([...before, ...after.filter((r) => r.shards![0].box !== 'd')], NOW, cfg({ nearHours: 3 }))
  for (const [, v] of t) assert.ok(Math.abs(v.score - 1) < 0.1)
})

test('box flags: drains and slow clocks persist; undrain restarts the slow clock; prune forgets gone boxes', () => {
  const f = join(tmp('tb-flags-'), 'box-flags.json')
  const a = new BoxFlags(f)
  a.setSlow('x', 100)
  a.setDrain('x', { at: 200, reason: 'slow', by: 'retire' })
  a.setDrain('y', { at: 300, reason: 'bad disk', by: 'operator' })
  const b = new BoxFlags(f)
  assert.equal(b.slowSince('x'), 100)
  assert.deepEqual(b.drain('y'), { at: 300, reason: 'bad disk', by: 'operator' })
  assert.equal(b.retiredSince(0), 1)
  assert.equal(b.undrain('x'), true)
  assert.equal(b.slowSince('x'), null)
  assert.equal(b.undrain('x'), false)
  b.prune(new Set(['x']), 400)
  assert.equal(new BoxFlags(f).drain('y'), null)
})

test('config: boat.speed and a suite\'s avoidSlow are checked', () => {
  const c = parseMachineConfig({ boat: { speed: { mode: 'avoid', slowAt: 1.5 } } })
  assert.equal(c.boat.speed.mode, 'avoid')
  assert.equal(c.boat.speed.slowAt, 1.5)
  assert.equal(c.boat.speed.retireAfterMin, SPEED_DEFAULTS.retireAfterMin)
  assert.equal(parseMachineConfig(undefined).boat.speed.mode, 'retire')
  assert.throws(() => parseMachineConfig({ boat: { speed: { mode: 'fast' } } }), MachineConfigError)
  assert.equal(c.boat.speed.clearAt, 1.25)
  assert.equal(parseMachineConfig({ boat: { speed: { slowAt: 1.2 } } }).boat.speed.clearAt, 1.2)
  assert.throws(() => parseMachineConfig({ boat: { speed: { slowAt: 1.3, clearAt: 1.35 } } }), /clearAt: must not be more than slowAt/)
  assert.throws(() => parseMachineConfig({ boat: { speed: { slowAt: 1 } } }), MachineConfigError)
  // CPU steal (#13)
  assert.deepEqual([c.boat.speed.stealSlowPct, c.boat.speed.stealClearPct, c.boat.speed.stealAgeMin, c.boat.speed.stealMinTicks], [15, 8, 60, 300])
  assert.equal(parseMachineConfig({ boat: { speed: { stealSlowPct: 5 } } }).boat.speed.stealClearPct, 5)
  assert.throws(() => parseMachineConfig({ boat: { speed: { stealSlowPct: 10, stealClearPct: 12 } } }), /stealClearPct: must not be more than stealSlowPct/)
  assert.throws(() => parseMachineConfig({ boat: { speed: { stealSlowPct: 0 } } }), MachineConfigError)
  // steal while a shard runs (#99)
  assert.deepEqual([c.boat.speed.stealMovePct, c.boat.speed.stealMoveWithinMin, c.boat.speed.stealCheckSec], [40, 10, 60])
  assert.equal(parseMachineConfig({ boat: { speed: { stealMovePct: 0 } } }).boat.speed.stealMovePct, 0)
  assert.throws(() => parseMachineConfig({ boat: { speed: { stealCheckSec: 1 } } }), MachineConfigError)
  // slow disk and timeouts (#53)
  assert.deepEqual([c.boat.speed.diskSlowAt, c.boat.speed.diskClearAt, c.boat.speed.diskIoPct, c.boat.speed.timeoutFails, c.boat.speed.timeoutWindowMin], [2, 1.5, 5, 3, 120])
  assert.equal(parseMachineConfig({ boat: { speed: { diskSlowAt: 1.2 } } }).boat.speed.diskClearAt, 1.2)
  assert.throws(() => parseMachineConfig({ boat: { speed: { diskSlowAt: 2, diskClearAt: 3 } } }), /diskClearAt: must not be more than diskSlowAt/)
  assert.throws(() => parseMachineConfig({ boat: { speed: { timeoutFails: 0 } } }), MachineConfigError)
  assert.throws(() => parseMachineConfig({ boat: { speed: { nope: 1 } } }), /unknown key "nope"/)
  assert.throws(() => parseMachineConfig({ boat: { speed: { minSamples: 50, window: 40 } } }), /minSamples/)
  const doc = (avoidSlow: unknown) => ({ remote: { remoteScript: 'r.sh' }, suites: { e2e: { local: { cpus: 2 }, remote: { avoidSlow, shards: [{ name: 'a', args: [] }] } } } })
  assert.equal(parseRepoConfig(doc(true), '/w').suites.e2e.boat!.avoidSlow, true)
  assert.equal(parseRepoConfig({ remote: { remoteScript: 'r.sh' }, suites: { e2e: { local: { cpus: 2 }, remote: { shards: [{ name: 'a', args: [] }] } } } }, '/w').suites.e2e.boat!.avoidSlow, false)
  assert.throws(() => parseRepoConfig(doc('yes'), '/w'), RepoConfigError)
})

test('ssh hosts (#42): a fast host does not make Boat boxes look slow; the host is scored against Boat boxes only', () => {
  // three Boat boxes at 100 s, an ssh host at 50 s on the same shard
  const runs = history(80, ['a', 'b', 'c', 'h'], { h: 0.5 }).map((r) => (r.shards![0].box === 'h' ? { ...r, whereRan: 'ssh' as const, shards: [{ ...r.shards![0], box: 'ssh-h', kind: 'ssh' as const, host: 'h' }] } : r))
  const s = boxScores(runs, NOW, cfg())
  for (const b of ['a', 'b', 'c']) assert.ok(Math.abs(s.get(b)!.score - 1) <= 0.05, `${b}: ${s.get(b)!.score}`)
  assert.ok(Math.abs(s.get('ssh-h')!.score - 0.5) <= 0.05, `ssh-h: ${s.get('ssh-h')!.score}`)
})

test('TimeoutFails (#53): slow at timeoutFails within the window from 2 worktrees or more; old ones age out', () => {
  const c = { ...SPEED_DEFAULTS }
  const f = new TimeoutFails()
  const M = 60_000
  // one worktree failing its own test again and again does not make the box slow
  for (const i of [0, 1, 2, 3]) f.record('b', '/w1', NOW + i * M, c)
  assert.equal(f.high('b', NOW + 4 * M, c), false)
  assert.deepEqual(f.count('b', NOW + 4 * M, c), { n: 4, roots: 1, last: NOW + 3 * M })
  f.record('b', '/w2', NOW + 5 * M, c)
  assert.equal(f.high('b', NOW + 5 * M, c), true)
  // past the window they age out
  assert.equal(f.high('b', NOW + 5 * M + c.timeoutWindowMin * M, c), false)
  // 2 failures from 2 worktrees is below timeoutFails
  f.record('x', '/w1', NOW, c)
  f.record('x', '/w2', NOW, c)
  assert.equal(f.high('x', NOW, c), false)
  f.keep(new Set(['x']))
  assert.equal(f.count('b', NOW + 5 * M, c).n, 0)
})

test('box flags (#65): a pause persists, updates and ends; an uncounted retire; scoreFrom; prune keeps a pause or scoreFrom while the box exists', () => {
  const f = join(tmp('tb-flags-'), 'box-flags.json')
  const a = new BoxFlags(f)
  a.setPause('p', { at: 1, until: 500, reason: 'OS updates' })
  a.setDrain('s', { at: 2, reason: 'slow', by: 'retire' }, { count: false })
  a.setDrain('i', { at: 3, reason: 'install', by: 'install', repo: 'me/app' })
  a.setScoreFrom('f', 700)
  const b = new BoxFlags(f)
  assert.deepEqual(b.pause('p'), { at: 1, until: 500, reason: 'OS updates' })
  assert.equal(b.drain('p'), null, 'a pause is not a drain')
  assert.equal(b.retiredSince(0), 0, 'an ssh host\'s retire is not counted')
  assert.equal(b.drain('i')?.repo, 'me/app')
  assert.equal(b.scoreFrom('f'), 700)
  b.prune(new Set(['p', 'f', 's']), 800)
  const c = new BoxFlags(f)
  assert.ok(c.pause('p') && c.scoreFrom('f') === 700 && c.drain('s'))
  assert.equal(c.drain('i'), null)
  assert.deepEqual(c.unpause('p'), { at: 1, until: 500, reason: 'OS updates' })
  assert.equal(c.unpause('p'), null)
  c.prune(new Set(), 900)
  assert.equal(new BoxFlags(f).scoreFrom('f'), null, 'a gone box is forgotten')
})

test('scores: fromOf (scoreFrom, #65) counts only a box\'s shards after it', () => {
  const runs = history(80, ['a', 'b', 'c', 'd'], { d: 2 })
  assert.ok(boxScores(runs, NOW, cfg()).get('d')!.score >= 1.9)
  // 40 more runs in the next hour, d normal again: from NOW on, d scores on those only
  const late = history(40, ['a', 'b', 'c', 'd'], {}, 1).map((r) => ({ ...r, id: `${r.id}n`, startedAt: r.startedAt + H + 1 }))
  const all = [...runs, ...late]
  const s = boxScores(all, NOW + H, cfg(), (b) => (b === 'd' ? NOW : null))
  assert.ok(Math.abs(s.get('d')!.score - 1) < 0.1, JSON.stringify(s.get('d')))
  assert.equal(s.get('d')!.samples, 10)
  assert.ok(boxScores(all, NOW + H, cfg()).get('d')!.score > 1.2, 'without it the old shards weigh in')
})
