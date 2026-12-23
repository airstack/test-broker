// The Boat half against FakeBoat: real bash runs the wrapper and the repo's remote script in each fake box's HOME.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoatRuns } from '../../src/tb/boat-side.ts'
import { RunsDb } from '../../src/tb/runs-db.ts'
import { MACHINE_DEFAULTS, type MachineConfig } from '../../src/tb/machine-config.ts'
import { parseRepoConfig } from '../../src/tb/repo-config.ts'
import type { RunEvent } from '../../src/tb/server.ts'
import { boxName } from '../../src/core/boatpool.ts'
import { poolDays } from '../../src/tb/usage.ts'
import { FakeBoat } from '../fake-boat.ts'
import type { ExecOpts } from '../../src/core/boat.ts'
import { makeOrigin, pushCommit, tmp, until } from '../harness.ts'

const REMOTE = `#!/usr/bin/env bash
echo "remote sha=$1 mode=$2 rest=\${*:3} bundle=\${CIB_BUNDLE:+yes} base=\${CIB_BASE:+yes} dirty=\${CIB_DIRTY:-}"
[ -n "\${CIB_BUNDLE:-}" ] && git bundle list-heads "\$CIB_BUNDLE" | grep -q " refs/cib/snap\$" && echo "bundle has refs/cib/snap"
case "$2" in
  fail) echo boom; exit 1 ;;
  hang) sleep 30 ;;
  hangfiles) d="$HOME/cib/0/me__app"; mkdir -p "$d/out"; echo "dev log" > "$d/out/dev.log"; sleep 30 ;;
  failfiles) d="$HOME/cib/0/me__app"; mkdir -p "$d/out/sub"; echo "dev log" > "$d/out/dev.log"; echo x > "$d/out/sub/y.txt"; echo boom; exit 1 ;;
  bigfiles) d="$HOME/cib/0/me__app"; mkdir -p "$d/out"; head -c 2000000 /dev/urandom > "$d/out/big.bin"; exit 1 ;;
  okfiles) d="$HOME/cib/0/me__app"; mkdir -p "$d/out"; echo "dev log" > "$d/out/dev.log" ;;
esac
exit 0
`

function setup(o: { shards?: { name: string; size?: string; units?: number; memGb?: number; args: string[] }[]; cfg?: (c: MachineConfig) => void; silentSec?: number; artifacts?: string[]; remote?: string; pool?: string; extraRepos?: unknown[]; extraUrl?: (repo: string) => string; isPrivate?: (repo: string) => Promise<boolean>; usage?: RunsDb; now?: () => number; maxSec?: number } = {}) {
  const root = tmp('tb-boat-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  mkdirSync(join(work, '.test-broker'))
  writeFileSync(join(work, '.test-broker', 'remote.sh'), o.remote ?? REMOTE)
  const doc = {
    remote: { ...(o.pool ? { pool: o.pool } : {}), remoteScript: '.test-broker/remote.sh', ...(o.artifacts ? { artifacts: o.artifacts } : {}), ...(o.extraRepos ? { extraRepos: o.extraRepos } : {}) },
    suites: { all: { local: { cpus: 2 }, remote: { shards: o.shards ?? [{ name: 'a', args: ['ok'] }, { name: 'b', args: ['ok'] }], ...(o.silentSec ? { silentSec: 30 } : {}) } } },
  }
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify(doc))
  const cfg = parseRepoConfig(doc, work)
  if (o.silentSec) cfg.suites.all.boat!.silentSec = o.silentSec
  if (o.maxSec) cfg.suites.all.boat!.maxSec = o.maxSec
  const mc = structuredClone(MACHINE_DEFAULTS)
  mc.boat.owners = ['me']
  mc.boat.hostId = 'h1'
  o.cfg?.(mc)
  const boat = new FakeBoat()
  boat.envs['tbx-h1-shared'] = { version: 1, injects: [] }
  const logs: string[] = []
  const runs = new BoatRuns({ cfg: mc, stateDir: join(root, 'state'), boat, log: (m) => logs.push(m), isPrivate: o.isPrivate ?? (async () => true), ...(o.extraUrl ? { extraUrl: o.extraUrl } : {}), ...(o.usage ? { usage: o.usage } : {}), ...(o.now ? { now: o.now } : {}) })
  const ask = (repo = 'me/app') => runs.tryRun({ repo, cfg, suite: cfg.suites.all, args: [], owner: 'c1' })
  const collect = (id: string) => {
    const ev: RunEvent[] = []
    runs.follow(id, (e) => ev.push(e))
    return ev
  }
  return { root, work, boat, runs, ask, collect, logs, mc }
}

const idleBoxes = (t: ReturnType<typeof setup>, n: number, state = 'ready') => {
  for (let i = 0; i < n; i++) poolBox(t, state)
}
/** a free box of this host's shared pool, at its environment's version */
const poolBox = (t: ReturnType<typeof setup>, state = 'ready') =>
  t.boat.addBox(boxName('tb', 'tbx-h1-shared', 'default', Math.random().toString(36).slice(2, 8), 'h1'), state, 'default', { environment: 'tbx-h1-shared', environmentVersion: 1 })

test('no free box: the run creates its boxes (a create counts as a start, inside the start deadline)', async () => {
  const t = setup()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
  assert.equal(ev.find((e) => e.t === 'done')!.t === 'done' && (ev.find((e) => e.t === 'done') as { code: number }).code, 0)
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state), ['idle', 'idle'])
})

test('usage: a Boat run is recorded with its shards, its tree and its cost; box state changes are recorded', async () => {
  const usage = new RunsDb(':memory:')
  const t = setup({ usage })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  // status: the run's start, worktree and where (#41); its branch once git answers
  const sr = t.runs.status().runs.find((x) => x.id === a.run)!
  assert.equal(typeof sr.startedAt, 'number')
  assert.equal(sr.root, t.work)
  assert.equal(sr.where.kind, 'boat')
  assert.deepEqual(sr.where.boxes, [...new Set(sr.shards.map((s) => s.box))])
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  const [r] = usage.runsSince(0)
  assert.equal(r.id, a.run)
  assert.equal(r.whereRan, 'boat')
  assert.equal(r.shape, 'whole')
  assert.equal(r.exitCode, 0)
  assert.equal(r.endedHow, 'done')
  assert.match(r.tree ?? '', /^[0-9a-f]{40}$/)
  await until(() => usage.runsSince(0)[0].head != null, 'git info')
  assert.deepEqual(r.shards!.map((s) => [s.name, s.started, typeof s.secs]), [['a', true, 'number'], ['b', true, 'number']])
  assert.ok(r.cpuMin! >= 0 && r.planHours! >= 0)
  const states = usage.boxEventsSince(0).map((e) => e.state)
  assert.ok(states.includes('creating') && states.includes('busy') && states.includes('idle'), states.join(','))
})

test('usage: a restart records every box as it is, so a box already up counts from the start', async () => {
  const usage = new RunsDb(':memory:')
  const t = setup()
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const again = new BoatRuns({ cfg: t.mc, stateDir: join(t.root, 'state'), boat: t.boat, log: () => {}, usage })
  assert.deepEqual(usage.boxEventsSince(0), [], 'nothing recorded before the socket is ours (#50)')
  again.takeOver()
  assert.deepEqual(usage.boxEventsSince(0).map((e) => e.state), again.pool.boxes().map((b) => b.state))
})

test('no free box and no room (every other box busy): the answer says why at once, nothing is created', async () => {
  const t = setup({ cfg: (c) => { c.boat.maxBoxes = 1 } })
  t.boat.addBox(boxName('tb', 'other', 'default'), 'ready')
  await t.runs.pool.reconcile()
  const [o] = t.runs.pool.boxes()
  t.runs.pool.setState(o.name, 'busy')
  const a = await t.ask()
  assert.ok('why' in a)
  assert.match(a.why, /no free box now for 2 of 2 shard\(s\)/)
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name), [o.name])
})

test('a server that stops while an ask finds too few boxes makes none for the next ask', async () => {
  for (const at of ['before', 'during']) {
    const t = setup()
    idleBoxes(t, 1)
    await t.runs.pool.reconcile()
    const x = t.runs as unknown as { replenish(env: string, repo: string, want: Map<string, number>): void; stopping: boolean }
    const place = t.runs.pool.place.bind(t.runs.pool)
    t.runs.pool.place = async (o) => {
      const p = await place(o)
      x.stopping = true
      return p
    }
    x.stopping = at === 'before'
    x.replenish('tbx-h1-shared', 'me/app', new Map([['default', 2]]))
    await t.runs.idle()
    assert.equal(t.boat.startsUsed, 0, at)
    assert.deepEqual(t.runs.pool.boxes().map((b) => b.state), ['idle'], at)
  }
})

test('one of two boxes free: the run reuses it and creates only the missing one', async () => {
  const t = setup()
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  assert.match(t.logs.join('\n'), /\(reused\).*\(created\)|\(created\).*\(reused\)/)
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  assert.equal(t.runs.pool.boxes().length, 2)
})

test('at maxBoxes: the least-recently-used free box of another environment makes room (stopped before idle)', async () => {
  const t = setup({ cfg: (c) => { c.boat.maxBoxes = 3 } })
  t.boat.addBox(boxName('tb', 'other', 'default'), 'ready')
  t.boat.addBox(boxName('tb', 'other', 'default'), 'stopped')
  t.boat.addBox(boxName('tb', 'other', 'default'), 'ready')
  await t.runs.pool.reconcile()
  const others = t.runs.pool.boxes()
  const stopped = others.find((b) => b.state === 'stopped')!.name
  const [idleOld, idleNew] = others.filter((b) => b.state === 'idle').map((b) => b.name)
  t.runs.pool.setState(idleOld, 'idle', { lastUsed: 1 })
  t.runs.pool.setState(idleNew, 'idle', { lastUsed: 2 })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  const names = t.runs.pool.boxes().map((b) => b.name)
  assert.ok(!names.includes(stopped), 'the stopped box goes first')
  assert.ok(!names.includes(idleOld), 'then the least-recently-used idle one')
  assert.ok(names.includes(idleNew))
  assert.equal(t.runs.pool.boxes().filter((b) => b.env === 'tbx-h1-shared').length, 2)
})

test('at maxBoxes with every other box busy: nothing is deleted, and the log says why', async () => {
  const t = setup({ cfg: (c) => { c.boat.maxBoxes = 1 } })
  t.boat.addBox(boxName('tb', 'other', 'default'), 'ready')
  await t.runs.pool.reconcile()
  const [o] = t.runs.pool.boxes()
  t.runs.pool.setState(o.name, 'busy')
  const a = await t.ask()
  assert.ok('why' in a)
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name), [o.name])
  assert.ok(t.logs.some((l) => /at maxBoxes \(1\) and every other box is busy/.test(l)), t.logs.join('\n'))
})

test('quarantined boxes do not count toward maxBoxes: new boxes take their place', async () => {
  const t = setup({ cfg: (c) => { c.boat.maxBoxes = 2 } })
  poolBox(t, 'stopped')
  poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const bad = t.runs.pool.boxes().map((b) => b.name)
  for (const n of bad) t.runs.pool.setState(n, 'quarantined', { reason: 'test' })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  const rows = t.runs.pool.boxes()
  assert.deepEqual(rows.filter((b) => b.state === 'quarantined').map((b) => b.name).sort(), [...bad].sort())
  assert.equal(rows.filter((b) => b.state !== 'quarantined').length, 2)
})

test('at 2 × maxBoxes with the quarantined ones, the oldest quarantined boxes are deleted to make room', async () => {
  const t = setup({ cfg: (c) => { c.boat.maxBoxes = 2 } })
  for (let i = 0; i < 4; i++) poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const bad = t.runs.pool.boxes().map((b) => b.name)
  bad.forEach((n, i) => {
    t.runs.pool.setState(n, 'quarantined', { reason: 'test' })
    t.runs.pool.d.db.updateBox(n, { since: i + 1 })
  })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  const rows = t.runs.pool.boxes()
  assert.equal(rows.length, 4)
  assert.deepEqual(rows.filter((b) => b.state === 'quarantined').map((b) => b.name).sort(), bad.slice(2).sort(), 'the two oldest go')
  assert.ok(t.logs.some((l) => /over 4 boxes with the quarantined ones/.test(l)), t.logs.join('\n'))
})

test('reset: quarantined boxes come back as stopped, fail counts cleared', async () => {
  const t = setup()
  poolBox(t, 'stopped')
  poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const [q, ok] = t.runs.pool.boxes().map((b) => b.name)
  t.runs.pool.setState(q, 'quarantined', { reason: '3 infra failures in a row', infraFails: 3 })
  assert.equal(t.runs.resetQuarantine(), 1)
  assert.equal(t.runs.resetQuarantine(), 0)
  const row = t.runs.pool.boxes().find((b) => b.name === q)!
  assert.deepEqual([row.state, row.infraFails, row.reason], ['stopped', 0, null])
  assert.equal(t.runs.pool.boxes().find((b) => b.name === ok)!.state, 'stopped')
})

test('a run on idle and stopped boxes: snapshot bundle, each shard runs, receipt, boxes back to idle', async () => {
  const t = setup()
  idleBoxes(t, 1)
  idleBoxes(t, 1, 'stopped')
  await t.runs.pool.reconcile()
  writeFileSync(join(t.work, 'dirty.txt'), 'not committed\n')
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
  const done = ev.find((e) => e.t === 'done')!
  assert.equal(done.t === 'done' && done.code, 0, JSON.stringify(ev))
  const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
  assert.match(out, /remote sha=[0-9a-f]{40} mode=ok rest= bundle=yes base=yes/)
  assert.match(out, /bundle has refs\/cib\/snap/)
  assert.match(out, /dirty=1/)
  assert.match(done.t === 'done' ? done.receipt : '', /RESULT: PASS/)
  assert.match(done.t === 'done' ? done.receipt : '', /^  tree: [0-9a-f]{12} \+ uncommitted changes \(snapshot [0-9a-f]{12}\)$/m)
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state).sort(), ['idle', 'idle'])
  assert.ok(t.boat.calls.some((c) => c.startsWith('resume ')))
})

test('a clean unpushed commit goes as a bundle but is never called a snapshot (#2)', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  writeFileSync(join(t.work, 'new.txt'), 'committed, not pushed\n')
  const g = (...args: string[]) => execFileSync('git', ['-C', t.work, ...args], { encoding: 'utf8' }).trim()
  g('add', '-A')
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'local')
  const head = g('rev-parse', 'HEAD')
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
  const done = ev.find((e) => e.t === 'done')!
  const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
  assert.match(out, new RegExp(`remote sha=${head} mode=ok rest= bundle=yes base=yes dirty=0`))
  const receipt = done.t === 'done' ? done.receipt : ''
  assert.match(receipt, new RegExp(`^  tree: ${head.slice(0, 12)} \\(HEAD, no uncommitted changes\\)$`, 'm'))
  assert.doesNotMatch(receipt, /uncommitted changes \(snapshot/)
  await t.runs.idle()
})

test('a failing shard fails the run with its reason', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['fail'] }] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const done = ev.find((e) => e.t === 'done')!
  assert.equal(done.t === 'done' && done.code, 1)
  assert.match(done.t === 'done' ? done.receipt : '', /FAIL\s+a .*boom/s)
})

test('a shard silent for silentSec is killed', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['hang'] }], silentSec: 0.5 })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done', 20_000)
  const done = ev.find((e) => e.t === 'done')!
  assert.equal(done.t === 'done' && done.code, 1)
  assert.match(done.t === 'done' ? done.receipt : '', /no output for 0.5s/)
})

test('boxes not running within the start deadline: the run ends as not started', async () => {
  const t = setup({ cfg: (c) => (c.boat.startDeadlineSec = 0.3) })
  idleBoxes(t, 2, 'stopped')
  await t.runs.pool.reconcile()
  let open!: () => void
  t.boat.gate.resume = new Promise((r) => (open = r))
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'state' && e.state === 'start-deadline'), 'the deadline')
  open()
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const done = ev.find((e) => e.t === 'done')!
  assert.deepEqual(done.t === 'done' && [done.code, done.notStarted], [3, true])
  await t.runs.idle()
  assert.ok(t.runs.pool.boxes().every((b) => b.state === 'idle' || b.state === 'stopped'), JSON.stringify(t.runs.pool.boxes()))
})

test('the start deadline is held while a resumed box hydrates: the run starts, not falls back (a hydrate wait can be longer than the deadline)', async () => {
  const t = setup({ cfg: (c) => (c.boat.startDeadlineSec = 0.3) })
  idleBoxes(t, 2, 'stopped')
  await t.runs.pool.reconcile()
  t.runs.pool.hydratePollMs = 20
  // each box reads as loading its disk for about 0.6 s: past the 0.3 s deadline
  for (const b of t.runs.pool.boxes()) t.boat.unhydrated.set(b.boatId!, 30)
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  assert.ok(!ev.some((e) => e.t === 'state' && e.state === 'start-deadline'), JSON.stringify(ev.filter((e) => e.t === 'state')))
  const done = ev.find((e) => e.t === 'done')!
  assert.deepEqual(done.t === 'done' && [done.code, !!done.notStarted], [0, false])
  await t.runs.idle()
})

test('the caller going away cancels its run', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['hang'] }] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'state' && e.state === 'running'), 'running')
  t.runs.ownerGone('c1')
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const done = ev.find((e) => e.t === 'done')!
  assert.match(done.t === 'done' ? done.receipt : '', /the caller went away/)
})

test('two asks never take the same box', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['hang'] }] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const [x, y] = await Promise.all([t.ask(), t.ask()])
  // the second creates its own box; never the first one's
  assert.ok('run' in x && 'run' in y)
  const boxes = t.runs.status().runs.flatMap((r) => r.shards.map((s) => s.box))
  assert.equal(new Set(boxes).size, 2, boxes.join(' '))
  t.runs.ownerGone('c1')
  await t.runs.idle()
})

test('cli run: follows a Boat run to its exit code; a missed start deadline falls back to local', async () => {
  const { spawn } = await import('node:child_process')
  const { Broker } = await import('../../src/tb/broker.ts')
  const { BrokerServer } = await import('../../src/tb/server.ts')
  const t = setup({ shards: [{ name: 'a', args: ['fail'] }] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const usage = new RunsDb(':memory:')
  const broker = new Broker({ cfg: t.mc, stateDir: join(t.root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', boat: t.runs, log: () => {}, usage })
  const server = new BrokerServer(broker, t.runs, () => {})
  const sock = join(t.root, 'tb.sock')
  await server.listen(sock)
  const BIN = join(import.meta.dirname, '..', '..', 'bin', 'test-broker')
  const cli = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const p = spawn(BIN, args, { cwd: t.work, env: { ...process.env, TEST_BROKER_SOCKET: sock, ...env } })
      let out = ''
      let err = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (err += d))
      p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
    })
  try {
    const r = await cli(['run', 'all', '--', 'sh', '-c', 'echo LOCAL'])
    assert.equal(r.code, 1, r.err)
    assert.match(r.out, /\[a\] remote sha=\w+ mode=fail/)
    assert.match(r.out, /RESULT: FAIL/)
    assert.doesNotMatch(r.out, /LOCAL/)
    // the server says where the shards started (sshShards, #69): all on Boat
    assert.match(r.err, /^test-broker: running on Boat: tb-\S+ \(1 shard\(s\)\); Ctrl-C cancels it$/m)
    await t.runs.idle()
    // the box now waits on a gated resume: the deadline passes, the client asks again without Boat. The short deadline
    // only from here: under load, the first run's shard was not running within 0.5 s and ran here.
    t.mc.boat.startDeadlineSec = 0.5
    await t.runs.pool.sweep()
    for (const b of t.runs.pool.boxes()) t.runs.pool.setState(b.name, 'stopped')
    t.boat.gate.resume = new Promise(() => {})
    const r2 = await cli(['run', 'all', '--', 'sh', '-c', 'echo LOCAL cpus=$TEST_BROKER_CPUS'])
    assert.equal(r2.code, 0, r2.err)
    assert.match(r2.err, /the remote run did not start in time; asking again to run here/)
    assert.match(r2.out, /LOCAL cpus=2/)
    // #3: the Boat run's not-started receipt gives no RESULT line; the run here gives it, and names the Boat run
    assert.deepEqual(r2.out.match(/^RESULT: .*$/gm), [r2.out.match(/^RESULT: LOCAL-PASS \(local fallback; remote run (tb-\S+) not started\)$/m)![0]])
    assert.match(r2.out, /^remote run tb-\S+ not started: asking again to run here$/m)
    // the local run is recorded as the Boat run's fallback, not as the caller's --here
    const fb = usage.runsSince(0).filter((x) => x.whereRan === 'local')
    assert.deepEqual(fb.map((x) => x.boatWhy), [`remote run ${r2.out.match(/remote run (tb-\S+) not started\)/)![1]} not started`])
    // a local run that fails after the fallback still says FAIL
    t.boat.gate.resume = new Promise(() => {})
    for (const b of t.runs.pool.boxes()) t.runs.pool.setState(b.name, 'stopped')
    const r3 = await cli(['run', 'all', '--', 'sh', '-c', 'exit 4'])
    assert.equal(r3.code, 4, r3.err)
    assert.match(r3.out, /^RESULT: LOCAL-FAIL \(local fallback; remote run tb-\S+ not started\)$/m)
    assert.doesNotMatch(r3.out, /^RESULT: PASS/m)
    // #31: a heavy suite does not fall back to this machine: busy (75), no RESULT line, no local run
    const doc = JSON.parse(readFileSync(join(t.work, '.test-broker.json'), 'utf8'))
    doc.suites.all.heavy = true
    writeFileSync(join(t.work, '.test-broker.json'), JSON.stringify(doc))
    t.boat.gate.resume = new Promise(() => {})
    for (const b of t.runs.pool.boxes()) t.runs.pool.setState(b.name, 'stopped')
    const r4 = await cli(['run', 'all', '--', 'sh', '-c', 'echo LOCAL'])
    assert.equal(r4.code, 75, r4.err)
    assert.doesNotMatch(r4.out, /LOCAL/)
    assert.doesNotMatch(r4.out, /^RESULT:/m)
    assert.match(r4.err, /remote run tb-\S+ gave no test result \(not started, or box faults only\), and this heavy suite does not run here instead: not run/)
    assert.match(r4.err, /heavy suite: it does not fall back to this machine/)
    // the caller may allow it
    t.boat.gate.resume = new Promise(() => {})
    for (const b of t.runs.pool.boxes()) t.runs.pool.setState(b.name, 'stopped')
    const r5 = await cli(['run', 'all', '--', 'sh', '-c', 'echo LOCAL'], { TEST_BROKER_LOCAL_FALLBACK: '1' })
    assert.equal(r5.code, 0, r5.err)
    assert.match(r5.out, /^RESULT: LOCAL-PASS \(local fallback; remote run tb-\S+ not started\)$/m)
  } finally {
    await server.close()
  }
})

test("passEnv: the caller's listed env vars reach the remote script, others do not; the receipt names them (#8)", async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }], remote: '#!/usr/bin/env bash\necho "mode=${HUB_MODE:-default} other=${OTHER_SECRET:-none} empty=${EMPTY_V-unset}"\n' })
  const cfg = parseRepoConfig({ remote: { remoteScript: '.test-broker/remote.sh', passEnv: ['HUB_MODE', 'EMPTY_V', 'NOT_SET'] }, suites: { all: { local: { cpus: 1 }, remote: { shards: [{ name: 'a', args: ['ok'] }] } } } }, t.work)
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const { Broker } = await import('../../src/tb/broker.ts')
  const tried: Record<string, string>[] = []
  const side = { tryRun: (o: Parameters<typeof t.runs.tryRun>[0]) => (tried.push(o.env ?? {}), t.runs.tryRun({ ...o, cfg })) }
  writeFileSync(join(t.work, '.test-broker.json'), JSON.stringify({ remote: { remoteScript: '.test-broker/remote.sh', passEnv: ['HUB_MODE', 'EMPTY_V', 'NOT_SET'] }, suites: { all: { local: { cpus: 1 }, remote: { shards: [{ name: 'a', args: ['ok'] }] } } } }))
  const broker = new Broker({ cfg: t.mc, stateDir: join(t.root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', boat: side, log: () => {} })
  const a = await broker.ask({ root: t.work, suite: 'all', flags: {}, pid: null, args: [], env: { HUB_MODE: "sharded 'x'", EMPTY_V: '', OTHER_SECRET: 's3cret' } }, 'c1', false)
  assert.equal(a.decision, 'boat', JSON.stringify(a))
  assert.deepEqual(tried, [{ HUB_MODE: "sharded 'x'", EMPTY_V: '' }])
  const run = a.decision === 'boat' ? a.boat.run : ''
  const ev = t.collect(run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
  assert.match(out, /mode=sharded 'x' other=none empty=$/m)
  const done = ev.find((e) => e.t === 'done')!
  assert.match(done.t === 'done' ? done.receipt : '', /^  env: HUB_MODE="sharded 'x'" EMPTY_V="" unset: NOT_SET$/m)
  await t.runs.idle()
})

test('passEnv: names the broker or the box sets are refused', () => {
  const doc = (passEnv: unknown) => ({ remote: { remoteScript: 'r.sh', passEnv }, suites: { all: { local: { cpus: 1 } } } })
  for (const bad of [['CIB_SHA'], ['PATH'], ['LD_PRELOAD'], ['BASH_ENV'], ['TEST_BROKER_CPUS'], ['a-b'], 'HUB_MODE', [1]])
    assert.throws(() => parseRepoConfig(doc(bad), '/x'), /passEnv/, JSON.stringify(bad))
  assert.deepEqual(parseRepoConfig(doc(['HUB_MODE', 'HUB_MODE', 'vitest_pool']), '/x').boat!.passEnv, ['HUB_MODE', 'vitest_pool'])
  assert.deepEqual(parseRepoConfig({ remote: { remoteScript: 'r.sh' }, suites: { all: { local: { cpus: 1 } } } }, '/x').boat!.passEnv, [])
})

test('suite args go to passArgs shards only', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const cfg = parseRepoConfig(
    { remote: { environment: 'acme', remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 1 }, remote: { shards: [{ name: 'p', args: ['ok'], passArgs: true }, { name: 'q', args: ['ok'] }] } } } },
    t.work,
  )
  idleBoxes(t, 2)
  await t.runs.pool.reconcile()
  const a = await t.runs.tryRun({ repo: 'me/app', cfg, suite: cfg.suites.all, args: ['--grep', '@core'], owner: 'c1' })
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const log = (shard: string) => ev.filter((e) => e.t === 'log' && e.shard === shard).map((e) => (e.t === 'log' ? e.data : '')).join('')
  assert.match(log('p'), /mode=ok rest=--grep @core /)
  assert.match(log('q'), /mode=ok rest= /)
  await t.runs.idle()
  // this config has the old environment key: it runs on the shared pool's two boxes, no others
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.env), ['tbx-h1-shared', 'tbx-h1-shared'])
})

test('a lost connection runs the shard once more on the same box; a second loss: exit 255 fails it, no exit status ends it as not started (#26)', async () => {
  for (const [losses, lost] of [[1, 255], [2, 255], [2, null]] as const) {
    const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
    idleBoxes(t, 1)
    await t.runs.pool.reconcile()
    let left: number = losses
    t.boat.onCommand = (_id, cmd) => (cmd.includes('cib-wrap.sh" ') && !cmd.includes('--kill') && left-- > 0 ? { code: lost, out: '' } : undefined)
    const a = await t.ask()
    assert.ok('run' in a)
    const ev = t.collect(a.run)
    await until(() => ev.some((e) => e.t === 'done'), 'done')
    const done = ev.find((e) => e.t === 'done')!
    assert.ok(ev.some((e) => e.t === 'state' && e.state === 'retrying'))
    // exit 255 twice may be the test command's own code: a failure. No exit status twice: no test failed, so the run
    // ends as not started and the client asks again (#26)
    const want = losses === 1 ? 0 : lost === 255 ? 1 : 3
    assert.equal(done.t === 'done' && done.code, want, done.t === 'done' ? done.receipt : '')
    if (want === 3) {
      assert.ok(done.t === 'done' && done.notStarted)
      assert.match(done.t === 'done' ? done.receipt : '', /RESULT: FAIL \(no test failed: Boat or box faults only; ask again\)/)
    }
  }
})

test('boxes a dead daemon left busy or resuming are usable again after a restart, only once the socket is ours (#50)', async () => {
  const t = setup()
  idleBoxes(t, 1)
  idleBoxes(t, 1, 'stopped')
  await t.runs.pool.reconcile()
  const [x, y] = t.runs.pool.boxes()
  t.runs.pool.setState(x.name, 'busy')
  t.runs.pool.setState(y.name, 'resuming')
  // a second daemon started by mistake while this one runs: built, it exits at listen() and never takes over
  const again = new BoatRuns({ cfg: t.mc, stateDir: join(t.root, 'state'), boat: t.boat, log: () => {} })
  assert.deepEqual(again.pool.boxes().map((b) => b.state).sort(), ['busy', 'resuming'], 'the live daemon\'s busy boxes stay busy')
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state).sort(), ['busy', 'resuming'])
  // a restart: the new daemon owns the socket
  again.takeOver()
  assert.deepEqual(again.pool.boxes().map((b) => b.state).sort(), ['idle', 'stopped'])
})

test('a failed shard brings its artifacts back; the receipt says where', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['failfiles'] }], artifacts: ['out', 'missing'] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const done = ev.find((e) => e.t === 'done')!
  const dir = join(t.root, 'state', 'runs', `${a.run}.artifacts`, 'a')
  assert.equal(done.t === 'done' && done.code, 1)
  assert.match(done.t === 'done' ? done.receipt : '', new RegExp(`artifacts: ${dir}`))
  assert.equal(readFileSync(join(dir, 'out', 'dev.log'), 'utf8'), 'dev log\n')
  assert.ok(existsSync(join(dir, 'out', 'sub', 'y.txt')))
  assert.ok(!existsSync(join(t.root, 'state', 'runs', `${a.run}.artifacts`, 'a.tgz')))
})

test('a passing shard brings nothing back; a repo with no artifacts brings nothing back', async () => {
  const ok = setup({ shards: [{ name: 'a', args: ['okfiles'] }], artifacts: ['out'] })
  idleBoxes(ok, 1)
  await ok.runs.pool.reconcile()
  const a = await ok.ask()
  assert.ok('run' in a)
  const ev = ok.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  assert.ok(!existsSync(join(ok.root, 'state', 'runs', `${a.run}.artifacts`)))

  const none = setup({ shards: [{ name: 'a', args: ['failfiles'] }] })
  idleBoxes(none, 1)
  await none.runs.pool.reconcile()
  const b = await none.ask()
  assert.ok('run' in b)
  const ev2 = none.collect(b.run)
  await until(() => ev2.some((e) => e.t === 'done'), 'done')
  const done = ev2.find((e) => e.t === 'done')!
  assert.doesNotMatch(done.t === 'done' ? done.receipt : '', /artifacts:/)
  assert.ok(!existsSync(join(none.root, 'state', 'runs', `${b.run}.artifacts`)))
})

test('artifacts over artifactsMaxMb are not brought back, and the log says so', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['bigfiles'] }], artifacts: ['out'], cfg: (c) => (c.boat.artifactsMaxMb = 1) })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done')
  const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
  assert.match(out, /test-broker: artifacts: skipped: \d+ MB is over artifactsMaxMb \(1\)/)
  assert.ok(!existsSync(join(t.root, 'state', 'runs', `${a.run}.artifacts`, 'a', 'out')))
})

test('run logs and artifacts older than keepDays (14 by default) are deleted at start, once the socket is ours', async () => {
  const root = tmp('tb-prune-')
  const runs = join(root, 'state', 'runs')
  mkdirSync(join(runs, 'tb-001-old.artifacts', 'a'), { recursive: true })
  writeFileSync(join(runs, 'tb-001-old.log'), 'old\n')
  writeFileSync(join(runs, 'tb-002-new.log'), 'new\n')
  const old = (Date.now() - 15 * 86400_000) / 1000
  utimesSync(join(runs, 'tb-001-old.artifacts'), old, old)
  utimesSync(join(runs, 'tb-001-old.log'), old, old)
  mkdirSync(join(runs, 'tb-003-ro.artifacts', 'a', 'locked'), { recursive: true })
  writeFileSync(join(runs, 'tb-003-ro.artifacts', 'a', 'locked', 'f'), 'x')
  chmodSync(join(runs, 'tb-003-ro.artifacts', 'a', 'locked'), 0o555)
  utimesSync(join(runs, 'tb-003-ro.artifacts'), old, old)
  const r = new BoatRuns({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, 'state'), boat: new FakeBoat(), log: () => {} })
  await r.idle()
  assert.ok(existsSync(join(runs, 'tb-001-old.log')), 'nothing deleted before the socket is ours (#50)')
  r.takeOver()
  await r.idle()
  assert.ok(!existsSync(join(runs, 'tb-003-ro.artifacts')), 'a read-only dir inside is pruned too')
  assert.ok(!existsSync(join(runs, 'tb-001-old.artifacts')))
  assert.ok(!existsSync(join(runs, 'tb-001-old.log')))
  assert.ok(existsSync(join(runs, 'tb-002-new.log')))
})

test('a shard killed for silence still brings its artifacts back; a cancelled one does not', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['hangfiles'] }], artifacts: ['out'], silentSec: 0.5 })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a)
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'done', 20_000)
  const done = ev.find((e) => e.t === 'done')!
  assert.match(done.t === 'done' ? done.receipt : '', /no output for 0.5s/)
  assert.ok(existsSync(join(t.root, 'state', 'runs', `${a.run}.artifacts`, 'a', 'out', 'dev.log')))

  const c = setup({ shards: [{ name: 'a', args: ['hangfiles'] }], artifacts: ['out'] })
  idleBoxes(c, 1)
  await c.runs.pool.reconcile()
  const b = await c.ask()
  assert.ok('run' in b)
  const ev2 = c.collect(b.run)
  await until(() => ev2.some((e) => e.t === 'log' && e.data.includes('remote sha=')), 'the shard to run')
  await new Promise((r) => setTimeout(r, 300))
  c.runs.cancel(b.run, 'cancelled')
  await until(() => ev2.some((e) => e.t === 'done'), 'done', 20_000)
  await c.runs.idle()
  assert.ok(!existsSync(join(c.root, 'state', 'runs', `${b.run}.artifacts`)))
})

test('a size off in boat.sizes: the ask says why at once (the suite runs here); free boxes of that size are deleted', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }, { name: 'e2e', size: 'large', args: ['ok'] }], cfg: (c) => { c.boat.sizes = ['default'] } })
  t.boat.addBox(boxName('tb', 'acme', 'large'), 'ready')
  t.boat.addBox(boxName('tb', 'acme', 'large'), 'stopped')
  t.boat.addBox(boxName('tb', 'acme', 'large'), 'ready')
  t.boat.addBox(boxName('tb', 'acme', 'default'), 'ready')
  await t.runs.pool.reconcile()
  const busy = t.runs.pool.boxes().find((b) => b.size === 'large' && b.state === 'idle')!.name
  t.runs.pool.setState(busy, 'busy')
  const a = await t.ask()
  assert.ok('why' in a, JSON.stringify(a))
  assert.match(a.why, /size large is off on this machine \(boat\.sizes\)/)
  assert.equal(t.runs.status().runs.length, 0)
  assert.equal(t.runs.dropOffSizes().length, 2)
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name).sort(), [busy, t.runs.pool.boxes().find((b) => b.size === 'default')!.name].sort(), 'the busy one stays until it is free')
  t.runs.pool.setState(busy, 'idle')
  assert.deepEqual(t.runs.dropOffSizes(), [busy])
})

test('the repo gate: only private repos of an owner in boat.owners go to Boat; answers are cached', async () => {
  const none = setup({ cfg: (c) => { c.boat.owners = [] } })
  const a = await none.ask()
  assert.ok('why' in a && /owner me is not in boat\.owners/.test(a.why), JSON.stringify(a))
  assert.equal(none.runs.pool.boxes().length, 0, 'nothing is created')

  let calls = 0
  const pub = setup({ isPrivate: async () => (calls++, false) })
  const b = await pub.ask()
  assert.ok('why' in b && /me\/app is not private/.test(b.why), JSON.stringify(b))
  await pub.ask()
  assert.equal(calls, 1, 'a "not private" answer is cached')
  assert.equal(pub.runs.pool.boxes().length, 0)

  const err = setup({ isPrivate: async () => { throw new Error('HTTP 502') } })
  const c = await err.ask()
  assert.ok('why' in c && /cannot tell if me\/app is private \(HTTP 502\)/.test(c.why), JSON.stringify(c))

  const ok = setup({ cfg: (c) => { c.boat.owners = ['ME'.toLowerCase()] } })
  const d = await ok.ask()
  assert.ok('run' in d, JSON.stringify(d))
  await until(() => ok.runs.status().runs.every((r) => r.done), 'the run to end')
  await ok.runs.idle()
})

// A remote script shaped like acme's: its clone at ~/cib/repos/<owner__name>, a worktree per slot (`worktree add`
// needs the clone's HEAD to resolve), origin never reachable (no GitHub token on the box), the snapshot from the bundle.
const CLONE_REMOTE = `#!/usr/bin/env bash
N="\${CIB_REPO/\\//__}"; C="$HOME/cib/repos/$N"; WT="$HOME/cib/0/$N"
[ -d "$C/.git" ] || { echo "no clone"; exit 90; }
if [ ! -e "$WT/.git" ]; then
  rm -rf "$WT"; git -C "$C" worktree prune
  git -C "$C" worktree add --quiet --detach --no-checkout "$WT" || { echo "cannot add a worktree"; exit 90; }
fi
if [ -n "$CIB_BUNDLE" ]; then git -C "$C" fetch -q "$CIB_BUNDLE" "+refs/cib/snap:refs/cib/slot-0" || { echo "bundle fetch failed"; exit 91; }; fi
git -C "$C" cat-file -e "$1^{commit}" || { echo "sha missing"; exit 91; }
cd "$WT" && git checkout -q --force --detach "$1" || { echo "checkout failed"; exit 92; }
echo "main=$(git -C "$C" rev-parse -q --verify refs/heads/main) promisor=$(git -C "$C" config --get remote.origin.promisor)"
`

test('code reaches the box by bundle only: a seed for a new or partial clone, a smaller one after, none when the base is there', async () => {
  const t = setup({ remote: CLONE_REMOTE, shards: [{ name: 'a', args: ['ok'] }] })
  const home = poolBox(t).home
  await t.runs.pool.reconcile()
  const run = async () => {
    writeFileSync(join(t.work, 'dirty.txt'), `${Math.random()}\n`)
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const ev = t.collect(a.run)
    await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
    await t.runs.idle()
    const done = ev.find((e) => e.t === 'done')!
    const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
    assert.equal(done.t === 'done' && done.code, 0, out)
    return out
  }
  const base1 = execFileSync('git', ['-C', t.work, 'rev-parse', 'origin/main'], { encoding: 'utf8' }).trim()
  const clone = join(home, 'cib', 'repos', 'me__app')
  // a partial clone from the token era, with a slot checkout of it: both replaced
  execFileSync('git', ['init', '-q', clone])
  execFileSync('git', ['-C', clone, 'config', 'remote.origin.promisor', 'true'])
  mkdirSync(join(home, 'cib', '0', 'me__app', 'node_modules'), { recursive: true })
  writeFileSync(join(home, 'cib', '0', 'me__app', '.git'), `gitdir: ${clone}/.git/worktrees/me__app\n`)
  let out = await run()
  assert.match(out, /replacing the partial clone/)
  assert.match(out, new RegExp(`seeded me/app up to ${base1.slice(0, 12)}`))
  assert.match(out, new RegExp(`main=${base1} promisor=$`, 'm'))
  assert.equal(readdirSync(join(t.root, 'state', 'seeds')).filter((f) => f.endsWith('.bundle')).length, 1, 'a whole-history seed, cached')
  // same base: nothing to seed
  out = await run()
  assert.doesNotMatch(out, /seeded/)
  // main moved on: only the new part goes, and main follows the base
  const base2 = pushCommit(t.work, 'f.txt', 'v2\n')
  out = await run()
  assert.match(out, new RegExp(`seeded me/app up to ${base2.slice(0, 12)}`))
  assert.match(out, new RegExp(`main=${base2} `))
  assert.equal(readdirSync(join(t.root, 'state', 'seeds')).filter((f) => f.endsWith('.bundle')).length, 1, 'the second seed was incremental')
})

test('the commit is the base: no snapshot bundle; the cached seed brings the commit to a new box', async () => {
  const t = setup({ remote: CLONE_REMOTE, shards: [{ name: 'a', args: ['ok'] }, { name: 'b', args: ['ok'] }] })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
  const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
  const done = ev.find((e) => e.t === 'done')!
  assert.equal(done.t === 'done' && done.code, 0, out)
  assert.equal(out.match(/seeded me\/app/g)?.length, 2, 'both new boxes are seeded')
  assert.equal(readdirSync(join(t.root, 'state', 'seeds')).filter((f) => f.endsWith('.bundle')).length, 1, 'one seed file for both')
  await t.runs.idle()
})

const finish = async (t: ReturnType<typeof setup>, a: Awaited<ReturnType<ReturnType<typeof setup>['ask']>>) => {
  assert.ok('run' in a, JSON.stringify(a))
  const ev = t.collect(a.run)
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
  await t.runs.idle()
  const done = ev.find((e) => e.t === 'done')!
  assert.equal(done.t === 'done' && done.code, 0, JSON.stringify(ev.slice(-5)))
}

test('a pool: its environment is made to inject nothing, boxes are tbx-<host>-<pool>-…, and every repo of the pool shares them', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  delete t.boat.envs['tbx-h1-shared']
  await finish(t, await t.ask())
  assert.ok(t.boat.calls.includes('env create tbx-h1-shared'), t.boat.calls.join('\n'))
  const [b] = t.runs.pool.boxes()
  assert.match(b.name, /^tbx-h1-shared-default-[a-z0-9]{6}$/)
  assert.equal(b.env, 'tbx-h1-shared')
  // asked again at once (inside the gate's 30 s): the new box is looked at now and reused, not a second one made
  await finish(t, await t.ask('me/other'))
  assert.equal(t.runs.pool.boxes().length, 1, 'no second box')
  assert.equal(t.runs.pool.boxes()[0].lastRepo, 'me/other')
  assert.equal(t.boat.calls.filter((c) => c.startsWith('env create')).length, 1)
})

test('a pool environment that injects: toggles are switched off again (once per 10 min); repos or files refuse the pool', async () => {
  const t = setup({ pool: 'acme', shards: [{ name: 'a', args: ['ok'] }] })
  t.boat.envs['tbx-h1-acme'] = { version: 2, injects: ['safeForThirdParties is not true', 'passGithub'] }
  await finish(t, await t.ask())
  assert.ok(t.boat.calls.includes('env safe tbx-h1-acme'), t.boat.calls.join('\n'))
  assert.ok(!t.boat.calls.some((c) => c.startsWith('env create')), 'an existing environment is never re-made')
  const u = setup({ pool: 'acme', shards: [{ name: 'a', args: ['ok'] }] })
  u.boat.envs['tbx-h1-acme'] = { version: 2, injects: ['secret files'] }
  const a = await u.ask()
  assert.ok('why' in a && /pool environment tbx-h1-acme injects secret files/.test(a.why), JSON.stringify(a))
  assert.match(a.why, /--proxy-ai-credentials false/)
  assert.equal(u.runs.pool.boxes().length, 0)
  await u.ask()
  assert.equal(u.boat.calls.filter((c) => c === 'env safe tbx-h1-acme').length, 1, 'not again inside 10 min')
})

test('a pool box made at an older environment version is deleted, never used', async () => {
  const t = setup({ pool: 'acme', shards: [{ name: 'a', args: ['ok'] }] })
  t.boat.envs['tbx-h1-acme'] = { version: 1, injects: [] }
  await finish(t, await t.ask())
  await finish(t, await t.ask()) // the second ask looks at the new box: Boat lists it at v1
  const [v1] = t.runs.pool.boxes()
  assert.equal(v1.envVersion, 1)
  assert.equal(t.runs.pool.boxes().length, 1)
  t.boat.envs['tbx-h1-acme'] = { version: 2, injects: [] }
  ;(t.runs.pool as unknown as { publicSeen: Map<string, unknown> }).publicSeen.clear()
  await finish(t, await t.ask())
  const names = t.runs.pool.boxes().map((b) => b.name)
  assert.ok(!names.includes(v1.name), 'the v1 box went')
  assert.equal(names.length, 1)
})

test('reconcile adopts this host\'s pool boxes only, and only when Boat puts them in that environment', async () => {
  const t = setup()
  const mine = t.boat.addBox('tbx-h1-shared-default-abc123', 'ready', 'default', { environment: 'tbx-h1-shared' })
  t.boat.addBox('tbx-h1-shared-default-zzz999', 'ready', 'default', { environment: 'someone-else' })
  t.boat.addBox('tbx-h2-shared-default-abc123', 'ready', 'default', { environment: 'tbx-h2-shared' })
  t.boat.addBox('tbx-h10-shared-default-abc123', 'ready', 'default', { environment: 'tbx-h10-shared' })
  t.boat.addBox('llm-wiki-suite', 'ready')
  await t.runs.pool.reconcile()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name), [mine.name])
})

test('box names: tbx-style only for this host\'s pool environments; every other daemon and environment keeps cib-…', () => {
  assert.equal(boxName('tb', 'tbx-h1-shared', 'default', 'abc123', 'h1'), 'tbx-h1-shared-default-abc123')
  assert.equal(boxName('tb', 'tbx-h1-shared', 'default', 'abc123'), 'cib-tb-tbx-h1-shared-default-abc123', 'no poolHost (ci-brokerd)')
  assert.equal(boxName('tb', 'tbx-h2-shared', 'default', 'abc123', 'h1'), 'cib-tb-tbx-h2-shared-default-abc123', 'another host\'s')
  assert.equal(boxName('tb', 'acme', 'default', 'abc123', 'h1'), 'cib-tb-acme-default-abc123')
})

const EXTRA_REMOTE = `#!/usr/bin/env bash
echo "gw=\${CIB_EXTRA_GW:-unset}"
[ -f "\${CIB_EXTRA_GW:-/nope}" ] && echo "heads: $(git bundle list-heads "$CIB_EXTRA_GW")"
exit 0
`

test('extra repos: the pinned commit (read from a JSON file in the commit) is fetched here, bundled once, and sent only to a box that lacks it', async () => {
  const gw = makeOrigin(join(tmp('tb-gw-'), 'o'), 'org/gw')
  const pin2 = pushCommit(gw.work, 'g.txt', 'v2\n')
  const fetched: string[] = []
  const t = setup({
    remote: EXTRA_REMOTE, shards: [{ name: 'a', args: ['ok'] }],
    extraRepos: [{ name: 'gw', repo: 'org/gw', ref: 'pins.json#gw.commit' }],
    extraUrl: (r) => (fetched.push(r), gw.bare),
  })
  const sent: string[] = []
  const scp = t.boat.scp.bind(t.boat)
  t.boat.scp = async (l, id, r, o) => (sent.push(r), scp(l, id, r, o))
  poolBox(t)
  await t.runs.pool.reconcile()
  const run = async () => {
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const ev = t.collect(a.run)
    await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
    await t.runs.idle()
    const done = ev.find((e) => e.t === 'done')!
    const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
    assert.equal(done.t === 'done' && done.code, 0, out + (done.t === 'done' ? done.receipt : ''))
    return out
  }
  writeFileSync(join(t.work, 'pins.json'), JSON.stringify({ gw: { commit: gw.sha } }))
  let out = await run()
  assert.match(out, /gw=\/home\/user\/cib\/extra\/gw\.bundle|gw=.*\/cib\/extra\/gw\.bundle/)
  assert.match(out, new RegExp(`heads: ${gw.sha} refs/cib/extra`))
  assert.equal(sent.filter((r) => r.endsWith('/extra/gw.bundle.part0')).length, 1)
  // same pin: the box has it, nothing sent, nothing fetched again
  out = await run()
  assert.equal(sent.filter((r) => r.endsWith('/extra/gw.bundle.part0')).length, 1, 'not sent again')
  assert.equal(fetched.length, 1, 'not fetched again')
  // the commit under test moves the pin: the new commit goes
  writeFileSync(join(t.work, 'pins.json'), JSON.stringify({ gw: { commit: pin2 } }))
  out = await run()
  assert.match(out, new RegExp(`heads: ${pin2} refs/cib/extra`))
  assert.equal(sent.filter((r) => r.endsWith('/extra/gw.bundle.part0')).length, 2)
})

test('extra repos: a public one, a missing file or a bad sha fails the run here with the reason; no box is charged', async () => {
  const gw = makeOrigin(join(tmp('tb-gw-'), 'o'), 'org/gw')
  const go = async (o: { isPrivate?: (r: string) => Promise<boolean>; pins?: string }) => {
    const t = setup({
      remote: EXTRA_REMOTE, shards: [{ name: 'a', args: ['ok'] }],
      extraRepos: [{ name: 'gw', repo: 'org/gw', ref: 'pins.json#gw.commit' }],
      extraUrl: () => gw.bare, ...(o.isPrivate ? { isPrivate: o.isPrivate } : {}),
    })
    if (o.pins !== undefined) writeFileSync(join(t.work, 'pins.json'), o.pins)
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const ev = t.collect(a.run)
    await until(() => ev.some((e) => e.t === 'done'), 'the run to end')
    await t.runs.idle()
    const done = ev.find((e) => e.t === 'done')!
    assert.equal(done.t === 'done' && done.code, 1)
    assert.ok(t.runs.pool.boxes().every((b) => b.infraFails === 0), 'no box charged')
    return done.t === 'done' ? done.receipt : ''
  }
  const pins = JSON.stringify({ gw: { commit: gw.sha } })
  assert.match(await go({ pins, isPrivate: async (r) => r !== 'org/gw' }), /extra repo org\/gw is not private/)
  assert.match(await go({}), /pins\.json#gw\.commit: cannot read it in the commit/)
  assert.match(await go({ pins: JSON.stringify({ gw: { commit: 'main' } }) }), /not a 40-hex commit sha/)
})

const SLOT_REMOTE = `#!/usr/bin/env bash
echo "shard=$2 slot=$CIB_SLOT units=\${CIB_UNITS:-} cpus=\${CIB_CPUS:-} cpuset=\${CIB_CPUSET:-} mem=\${CIB_MEM_MB:-} attempt=\${CIB_ATTEMPT:-}"
[ "$2" = hold ] && sleep "\${3:-2}"
exit 0
`
const largeBox = (t: ReturnType<typeof setup>, state = 'ready') =>
  t.boat.addBox(boxName('tb', 'tbx-h1-shared', 'large', Math.random().toString(36).slice(2, 8), 'h1'), state, 'large', { environment: 'tbx-h1-shared', environmentVersion: 1 })
const runToEnd = async (t: ReturnType<typeof setup>, id: string, maxMs?: number) => {
  const ev = t.collect(id)
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end', maxMs)
  await t.runs.idle()
  const done = ev.find((e) => e.t === 'done')!
  const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
  return { code: done.t === 'done' ? done.code : -1, out, receipt: done.t === 'done' ? done.receipt : '' }
}

test('packing: the 2-unit shards of a run share one new large box, each in its own slot with its own CPUs; the box goes idle after', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 2, args: ['a'] }, { name: 'b', units: 2, args: ['b'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['default', 'large'] } })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  const boxes = t.runs.pool.boxes()
  assert.deepEqual(boxes.map((b) => [b.size, b.state]), [['large', 'idle']])
  assert.match(r.out, /shard=a slot=0 units=2 cpus=4 cpuset=0-3 mem=8192 attempt=tb-\S+\.a\.1/)
  assert.match(r.out, /shard=b slot=2 units=2 cpus=4 cpuset=4-7 mem=8192/)
  assert.match(r.receipt, /slot 0/)
  const st = t.runs.status()
  assert.equal(st.packing, true)
  assert.equal(st.boxes[0].unitsUsed, 0)
})

test('packing: a second run takes the free units of a box the first still runs; the box is released only when both end', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 2, args: ['hold', '3'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['default', 'large'] } })
  largeBox(t)
  await t.runs.pool.reconcile()
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const ev1 = t.collect(one.run)
  await until(() => ev1.some((e) => e.t === 'state' && e.state === 'running'), 'run 1 running')
  const box = t.runs.pool.boxes()[0].name
  assert.equal(t.runs.status().boxes[0].unitsUsed, 2)
  const two = await t.ask()
  assert.ok('run' in two, JSON.stringify(two))
  assert.ok(t.logs.some((l) => l.includes(`${box} slot 2 (shared)`)), t.logs.join('\n'))
  assert.equal(t.runs.status().boxes[0].unitsUsed, 4)
  // a third has no free units and no other box: it gets a new one (default: 2 units is all it needs)
  const three = await t.ask()
  assert.ok('run' in three, JSON.stringify(three))
  for (const id of [one.run, two.run, three.run]) assert.equal((await runToEnd(t, id)).code, 0)
  assert.deepEqual(t.runs.pool.boxes().map((b) => [b.size, b.state]).sort(), [['default', 'idle'], ['large', 'idle']])
  assert.equal(t.boat.boxes.length, 2)
})

test('packing off: a units-only shard gets the smallest size that holds it, one box per shard, no slot share', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 3, args: ['a'] }, { name: 'b', units: 1, args: ['b'] }], cfg: (c) => { c.boat.sizes = ['default', 'large'] } })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.size).sort(), ['default', 'large'])
  assert.match(r.out, /shard=a slot=0 units= cpus= cpuset= mem= attempt=tb-/)
  // no size on the machine holds the units: the ask says why
  const t2 = setup({ shards: [{ name: 'a', units: 3, args: ['a'] }], cfg: (c) => { c.boat.sizes = ['default'] } })
  const b = await t2.ask()
  assert.ok('why' in b)
  assert.match(b.why, /no box size on this machine \(boat\.sizes\) holds a \(3 unit\(s\), 12288 MB\)/)
})

test('packing: memGb is a second dimension: an e2e-like shard (2 units, 11 GB) leaves its box to a light shard, not to a full-RAM one', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'e2e', units: 2, memGb: 11, args: ['hold', '3'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['default', 'large'] } })
  largeBox(t)
  await t.runs.pool.reconcile()
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const ev1 = t.collect(one.run)
  await until(() => ev1.some((e) => e.t === 'state' && e.state === 'running'), 'run 1 running')
  const box = t.runs.pool.boxes()[0]
  assert.equal(box.size, 'large')
  const st = t.runs.status()
  assert.deepEqual([st.boxes[0].unitsUsed, st.boxes[0].memUsedMb, st.boxes[0].memMb], [2, 11264, 16384])
  const ask = async (shard: object) => {
    const c = parseRepoConfig({ remote: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, remote: { shards: [{ name: 'x', args: ['x'], ...shard }] } } } }, t.work)
    return t.runs.tryRun({ repo: 'me/app', cfg: c, suite: c.suites.all, args: [], owner: 'c2' })
  }
  // 2 units at 8 GB: the CPUs are free, the RAM is not (11 + 8 > 16): a box of its own
  const full = await ask({ units: 2 })
  assert.ok('run' in full, JSON.stringify(full))
  assert.ok(!t.logs.some((l) => l.includes(`${box.name} slot 2 (shared)`)), t.logs.join('\n'))
  // 2 units at 4 GB: fits beside it (11 + 4 <= 16), in slot 2, and is told its RAM
  const light = await ask({ units: 2, memGb: 4 })
  assert.ok('run' in light, JSON.stringify(light))
  assert.ok(t.logs.some((l) => l.includes(`${box.name} slot 2 (shared)`)), t.logs.join('\n'))
  assert.equal(t.runs.status().boxes.find((b) => b.name === box.name)?.memUsedMb, 11264 + 4096)
  const r1 = await runToEnd(t, one.run)
  assert.equal(r1.code, 0, r1.out)
  assert.match(r1.out, /shard=hold slot=0 units=2 cpus=4 cpuset=0-3 mem=11264/)
  const rl = await runToEnd(t, light.run)
  assert.match(rl.out, /shard=x slot=2 units=2 cpus=4 cpuset=4-7 mem=4096/)
  assert.equal((await runToEnd(t, full.run)).code, 0)
  // every holder gave its RAM back with its units
  for (const b of t.runs.status().boxes) assert.deepEqual([b.unitsUsed, b.memUsedMb], [0, 0], JSON.stringify(b))
})

test('packing: a run of a CPU-heavy and a RAM-heavy shard is sized by its total CPUs and RAM, not by each shard', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 3, memGb: 1, args: ['a'] }, { name: 'b', units: 1, memGb: 12, args: ['b'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['default', 'large', 'xlarge'] } })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  assert.equal((await runToEnd(t, a.run)).code, 0)
  // 4 units and 13 GB in all: one large box (not an xlarge from 3 + 3 box units)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.size), ['large'])
})

test('packing off: memGb sizes the box (2 units at 11 GB takes a large one)', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 2, memGb: 11, args: ['a'] }], cfg: (c) => { c.boat.sizes = ['default', 'large'] } })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  assert.equal((await runToEnd(t, a.run)).code, 0)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.size), ['large'])
  const t2 = setup({ shards: [{ name: 'a', units: 1, memGb: 9, args: ['a'] }], cfg: (c) => { c.boat.sizes = ['default'] } })
  const b = await t2.ask()
  assert.ok('why' in b)
  assert.match(b.why, /holds a \(1 unit\(s\), 9216 MB\)/)
})

test('a lost connection: the retry kill fences the lost attempt (it can never start later)', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  idleBoxes(t, 1)
  await t.runs.pool.reconcile()
  let left = 1
  const kills: string[] = []
  const runs: string[] = []
  t.boat.onCommand = (_id, cmd) => {
    if (cmd.includes('--kill')) kills.push(cmd)
    else if (cmd.includes('cib-wrap.sh" ')) runs.push(cmd)
    return cmd.includes('cib-wrap.sh" ') && !cmd.includes('--kill') && left-- > 0 ? 255 : undefined
  }
  const a = await t.ask()
  assert.ok('run' in a)
  assert.equal((await runToEnd(t, a.run)).code, 0)
  assert.ok(kills.some((k) => /--fence 'tb-\S+\.a\.1'/.test(k)), kills.join('\n'))
  // the retry carries the lost attempt in CIB_FENCE (the kill exec may have been lost too)
  assert.ok(runs.some((c) => /CIB_ATTEMPT='tb-\S+\.a\.2' CIB_FENCE='tb-\S+\.a\.1'/.test(c)), runs.join('\n'))
})

test('packing: a run that fails to place after claiming units on a busy box gives that box back when its own run ended meanwhile', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 2, args: ['hold', '1'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['default', 'large'] } })
  largeBox(t)
  await t.runs.pool.reconcile()
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const ev1 = t.collect(one.run)
  await until(() => ev1.some((e) => e.t === 'state' && e.state === 'running'), 'run 1 running')
  const box = t.runs.pool.boxes()[0].name
  // run 2: shard a shares the large box; shard b needs a new box, and the budget read waits for run 1 to end, then says no
  const cfg2 = parseRepoConfig({ remote: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, remote: { shards: [{ name: 'a', units: 2, args: ['a'] }, { name: 'b', units: 2, args: ['b'] }] } } } }, t.work)
  const real = t.boat.starts.bind(t.boat)
  t.boat.starts = async () => {
    await until(() => ev1.some((e) => e.t === 'done'), 'run 1 to end')
    return { ...(await real()), day: 0 }
  }
  const two = await t.runs.tryRun({ repo: 'me/app', cfg: cfg2, suite: cfg2.suites.all, args: [], owner: 'c2' })
  assert.ok('why' in two, JSON.stringify(two))
  await t.runs.idle()
  assert.equal(t.runs.pool.d.db.box(box)?.state, 'idle', 'not left busy with no shard on it')
  assert.equal(t.runs.status().boxes.find((b) => b.name === box)?.unitsUsed, 0)
  // the undone claims gave their RAM back too (no stale pending holder)
  for (const b of t.runs.status().boxes) assert.equal(b.memUsedMb ?? 0, 0, JSON.stringify(b))
})

// the queue
const qsetup = (o: { hold?: number; maxWait?: number; usage?: RunsDb } = {}) => {
  const t = setup({ ...(o.usage ? { usage: o.usage } : {}), remote: SLOT_REMOTE, shards: [{ name: 'a', units: 4, args: ['hold', String(o.hold ?? 2)] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large']; if (o.maxWait != null) c.boat.maxWaitSec = o.maxWait } })
  const key = { repo: 'me/app', suite: 'all', shape: 'whole', shard: 'a', argsKey: '-' }
  const learn = (secs: number) => { for (let i = 0; i < 6; i++) t.runs.eta.add(key, secs, 'reused') }
  return { t, learn }
}

test('queue: no idle box, a busy one about to free: the shard waits for it, no box is resumed', async () => {
  const { t, learn } = qsetup()
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  learn(3)
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const busy = t.runs.pool.boxes().find((b) => b.state === 'busy')!.name
  const two = await t.ask()
  assert.ok('run' in two, JSON.stringify(two))
  assert.ok(t.logs.some((l) => l.includes(`${busy} (wait, about`)), t.logs.join('\n'))
  assert.ok((t.runs.status().runs.find((r) => r.id === two.run)!.shards[0] as { waiting?: unknown }).waiting != null)
  const ev2 = t.collect(two.run)
  for (const id of [one.run, two.run]) assert.equal((await runToEnd(t, id)).code, 0)
  assert.ok(ev2.some((e) => e.t === 'state' && e.state === 'waiting for box'))
  assert.ok(t.logs.some((l) => new RegExp(`a on ${busy} slot 0 after a \\d+s wait`).test(l)), t.logs.join('\n'))
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state).sort(), ['idle', 'stopped'], 'the stopped box was never resumed')
})

test('queue: no history for the holder, or maxWaitSec 0: no wait, the stopped box is resumed', async () => {
  for (const o of [{ learn: false, maxWait: 180 }, { learn: true, maxWait: 0 }]) {
    const { t, learn } = qsetup({ maxWait: o.maxWait })
    largeBox(t)
    largeBox(t, 'stopped')
    await t.runs.pool.reconcile()
    if (o.learn) learn(3)
    const one = await t.ask()
    const two = await t.ask()
    assert.ok('run' in one && 'run' in two)
    assert.ok(t.logs.some((l) => l.includes('(resumed)')), t.logs.join('\n'))
    assert.ok(!t.logs.some((l) => l.includes('(wait,')), t.logs.join('\n'))
    for (const id of [one.run, two.run]) assert.equal((await runToEnd(t, id)).code, 0)
  }
})

test('queue: a holder slower than its estimate: the waiter gives up and is placed again (the stopped box)', async () => {
  // estimate 1 s (5 s left at least), the holder takes 8 s; maxWaitSec 5 bounds the wait
  const usage = new RunsDb(':memory:')
  const { t, learn } = qsetup({ hold: 8, maxWait: 5, usage })
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  learn(1)
  const one = await t.ask()
  const two = await t.ask()
  assert.ok('run' in one && 'run' in two)
  assert.ok(t.logs.some((l) => l.includes('(wait, about')), t.logs.join('\n'))
  const r2 = await runToEnd(t, two.run, 30_000)
  assert.equal(r2.code, 0, r2.out)
  assert.ok(t.logs.some((l) => /gave up \(not free within 5s\)/.test(l)), t.logs.join('\n'))
  assert.ok(t.logs.some((l) => /a on \S+ slot 0 \(resumed\) after a \d+s wait/.test(l)), t.logs.join('\n'))
  assert.equal((await runToEnd(t, one.run)).code, 0)
  const sh = usage.runsSince(0).find((r) => r.id === two.run)!.shards![0]
  assert.equal(sh.waitGaveUp, true, 'runs.db records the give-up')
  assert.equal(sh.how, 'resumed')
})

test('queue: a cancel drops the claim; the box goes back to idle when its holder ends', async () => {
  const { t, learn } = qsetup({ hold: 3 })
  largeBox(t)
  await t.runs.pool.reconcile()
  learn(4)
  const one = await t.ask()
  const two = await t.ask()
  assert.ok('run' in one && 'run' in two, JSON.stringify(two))
  assert.ok(t.logs.some((l) => l.includes('(wait, about')), t.logs.join('\n'))
  assert.equal(t.runs.cancel(two.run, 'cancelled'), true)
  const r2 = await runToEnd(t, two.run)
  assert.notEqual(r2.code, 0)
  assert.equal((await runToEnd(t, one.run)).code, 0)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state), ['idle'])
  assert.equal(t.runs.status().boxes[0].unitsUsed, 0)
})

test('peek: reads only; says what each shard would get now (here: a wait), with no claim and no start', async () => {
  const { t, learn } = qsetup({ hold: 3 })
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const cfg = parseRepoConfig(JSON.parse(readFileSync(join(t.work, '.test-broker.json'), 'utf8')), t.work)
  const peek = () => t.runs.peek({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [] })
  // before any real ask has checked the pool, a peek says so (it never checks it itself: that may write)
  const p0 = await peek()
  assert.ok('why' in p0 && /no run in this pool/.test(p0.why), JSON.stringify(p0))
  assert.ok(!t.boat.calls.some((c) => /env (info|create|safe)/.test(c)), 'a peek made no environment call')
  learn(3)
  const one = await t.ask()
  assert.ok('run' in one)
  const p1 = await peek()
  assert.ok(!('why' in p1))
  assert.equal(p1.shards[0].how, 'wait')
  assert.equal(p1.shards[0].runSec, 3)
  assert.equal(p1.pool.busy, 1)
  assert.equal(p1.pool.waiting, 0, 'a peek takes no claim')
  assert.equal((await runToEnd(t, one.run)).code, 0)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state).sort(), ['idle', 'stopped'])
})

test('queue: the start deadline counts from when a waiting shard gets its box, not from the ask', async () => {
  // the holder takes 7 s; the deadline is 5 s: a deadline from the ask would end run 2 as not started
  const { t, learn } = qsetup({ hold: 7 })
  t.mc.boat.startDeadlineSec = 5
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  learn(7)
  const one = await t.ask()
  const two = await t.ask()
  assert.ok('run' in one && 'run' in two)
  assert.ok(t.logs.some((l) => l.includes('(wait, about')), t.logs.join('\n'))
  const r2 = await runToEnd(t, two.run, 30_000)
  assert.equal(r2.code, 0, r2.receipt)
  assert.equal((await runToEnd(t, one.run)).code, 0)
})

test('queue: a waiter that gives up and finds no box ends the run as not started (exit 3); no box is left busy', async () => {
  // one box (maxBoxes 1), a holder slower than its estimate: after the wait there is nothing to place on
  const { t, learn } = qsetup({ hold: 8, maxWait: 5 })
  t.mc.boat.maxBoxes = 1
  largeBox(t)
  await t.runs.pool.reconcile()
  learn(1)
  const one = await t.ask()
  const two = await t.ask()
  assert.ok('run' in one && 'run' in two, JSON.stringify(two))
  const r2 = await runToEnd(t, two.run, 30_000)
  assert.equal(r2.code, 3, r2.receipt)
  assert.match(r2.receipt, /not started: a has no box after its wait/)
  assert.equal((await runToEnd(t, one.run, 30_000)).code, 0)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.state), ['idle'])
  assert.equal(t.runs.status().boxes[0].unitsUsed, 0)
})

test('infra exit codes: a box whose shards exit with one is charged and quarantined after 3 in a row; a test failure is not charged', async () => {
  // broken: the first box the script runs on is broken (it has no git, say); the rerun on another box passes, so the
  // repo is not at fault (#100)
  const remote = `#!/usr/bin/env bash\nif [ "$2" = broken ]; then [ -f "$3" ] || echo "$HOME" > "$3"; [ "$(cat "$3")" = "$HOME" ] && { echo "cannot fetch"; exit 91; }; fi\n[ "$2" = fail ] && exit 1\nexit 0\n`
  for (const mode of ['broken', 'fail']) {
    // infraFailWindowSec 0: each of the three quick runs counts (#38)
    const t = setup({ remote, shards: [{ name: 'a', args: [mode, join(tmp('tb-infra-'), 'first')] }], cfg: (c) => { c.boat.infraExitCodes = { 'me/app': [91] }; c.boat.infraFailWindowSec = 0 } })
    poolBox(t)
    await t.runs.pool.reconcile()
    const [box] = t.runs.pool.boxes().map((b) => b.name)
    for (let i = 0; i < 3; i++) {
      // every other box paused: the run goes to the first box (its rerun to a new one)
      for (const b of t.runs.pool.boxes()) if (b.name !== box) t.runs.flags.setPause(b.name, { at: Date.now(), until: null, reason: 'test' })
      const a = await t.ask()
      assert.ok('run' in a, JSON.stringify(a))
      const r = await runToEnd(t, a.run)
      if (mode === 'broken') assert.match(r.out, /exit 91 is an infra code of this repo/, t.logs.join("\n"))
      else assert.notEqual(r.code, 0)
      if (i < 2 || mode === 'fail') assert.equal(t.runs.pool.boxes().find((b) => b.name === box)!.state, 'idle', `after run ${i + 1}`)
    }
    const row = t.runs.pool.boxes().find((b) => b.name === box)!
    if (mode === 'broken') {
      assert.equal(row.state, 'quarantined')
      assert.match(row.reason ?? '', /3 infra failures in a row; last: exit 91 \(an infra code of me\/app\)/)
    } else assert.deepEqual([row.state, row.infraFails], ['idle', 0])
  }
})

test('infra exit codes: the repo key wins over the machine map', () => {
  const doc = { remote: { remoteScript: 'r.sh', infraExitCodes: [89, 91, 91] }, suites: { s: { local: { cpus: 2 } } } }
  assert.deepEqual(parseRepoConfig(doc, '/r').boat!.infraExitCodes, [89, 91])
  assert.equal(parseRepoConfig({ remote: { remoteScript: 'r.sh' }, suites: { s: { local: { cpus: 2 } } } }, '/r').boat!.infraExitCodes, null)
  assert.throws(() => parseRepoConfig({ remote: { remoteScript: 'r.sh', infraExitCodes: [1] }, suites: { s: { local: { cpus: 2 } } } }, '/r'), /infraExitCodes/)
})

// ---- the warm pool (Part B)

const wsetup = (o: { usage?: RunsDb } = {}) => {
  // the tests move the clock on by minutes; a start in a UTC day's last 2 hours would cross midnight (days, the
  // day's starts), so it starts 2 hours earlier then
  const real = Date.now()
  let clock = real % 86_400_000 >= 22 * 3_600_000 ? real - 2 * 3_600_000 : real
  const t = setup({ ...(o.usage ? { usage: o.usage } : {}), now: () => clock, remote: SLOT_REMOTE, shards: [{ name: 'a', units: 2, args: ['a'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large']; c.boat.idleStopMin = 8 } })
  const sweep = () => (t.runs as unknown as { sweepWarm(): Promise<unknown> }).sweepWarm()
  return { t, sweep, tick: (min: number) => (clock += min * 60_000), now: () => clock }
}
const states = (t: ReturnType<typeof setup>) => t.runs.pool.boxes().map((b) => b.state).sort()

test('warm pool: idle boxes past the warm target stop after shortIdleMin; the target (one box while the pool is active) stays to idleStopMin', async () => {
  const usage = new RunsDb(':memory:')
  const w = wsetup({ usage })
  for (let i = 0; i < 3; i++) largeBox(w.t)
  await w.t.runs.pool.reconcile()
  w.t.runs.activity.run(w.t.work, 'me/app', 'tbx-h1-shared', w.now())
  const [plan] = w.t.runs.warmPlan()
  assert.equal(plan.targetUnits, 4, 'one large box while the pool ran a test in the last 30 min')
  assert.equal(plan.pastTarget.length, 2)
  w.tick(1)
  await w.sweep()
  assert.deepEqual(states(w.t), ['idle', 'idle', 'idle'], 'not before shortIdleMin')
  w.tick(2)
  await w.sweep()
  assert.deepEqual(states(w.t), ['idle', 'stopped', 'stopped'])
  const early = usage.boxEventsSince(0).filter((e) => e.state === 'stopping')
  assert.deepEqual(early.map((e) => e.reason), ['idle (past the warm target)', 'idle (past the warm target)'])
  w.tick(6)
  await w.sweep()
  assert.deepEqual(states(w.t), ['stopped', 'stopped', 'stopped'], 'the warm box stops at idleStopMin')
  assert.equal(usage.boxEventsSince(0).filter((e) => e.state === 'stopping').at(-1)!.reason, 'idle')
  // summed over the days: the clock starts at the real time, so near midnight UTC the test spans two days
  const days = poolDays(usage.runsSince(0), usage.boxEventsSince(0), 0, w.now() + 1)
  const sum = (f: (d: (typeof days)[number]) => number) => days.reduce((a, d) => a + f(d), 0)
  assert.equal(sum((d) => d.earlyStops), 2)
  assert.ok(sum((d) => d.hours.earlyTail) > 0 && sum((d) => d.hours.tail) > 0)
})

test('warm pool: the starts guard keeps every box on idleStopMin; no activity and no load: target 0', async () => {
  const w = wsetup()
  for (let i = 0; i < 2; i++) largeBox(w.t)
  await w.t.runs.pool.reconcile()
  assert.equal(w.t.runs.warmPlan()[0].targetUnits, 0)
  w.t.runs.pool.lastStarts = { day: 30, hour: 50, minute: 12, dayLimit: 200, at: w.now() }
  assert.equal(w.t.runs.warmPlan()[0].startsGuard, true)
  w.tick(3)
  await w.sweep()
  assert.deepEqual(states(w.t), ['idle', 'idle'])
  w.t.runs.pool.lastStarts = { day: 150, hour: 50, minute: 12, dayLimit: 200, at: w.now() }
  await w.sweep()
  assert.deepEqual(states(w.t), ['stopped', 'stopped'])
})

test('warm pool: load in the last 20 min raises the target (D_recent: p90 of the units held, sampled each minute)', async () => {
  const w = wsetup()
  for (let i = 0; i < 3; i++) largeBox(w.t)
  await w.t.runs.pool.reconcile()
  const boxes = w.t.runs.pool.boxes()
  // two boxes full for 10 samples (8 units), as two runs would hold them
  for (const b of boxes.slice(0, 2)) {
    w.t.runs.pool.setState(b.name, 'busy')
    ;(w.t.runs as unknown as { occupy(box: string, slot: number, units: number, who: string | null, mem?: number): void }).occupy(b.name, 0, 4, `tb-x/${b.name}`, 4096)
  }
  for (let i = 0; i < 10; i++) {
    w.t.runs.sampleLoad()
    w.tick(1)
  }
  for (const b of boxes.slice(0, 2)) {
    ;(w.t.runs as unknown as { occupy(box: string, slot: number, units: number, who: string | null): void }).occupy(b.name, 0, 4, null)
    w.t.runs.pool.release(b.name, 'me/app')
  }
  const [plan] = w.t.runs.warmPlan()
  assert.equal(plan.dRecent, 8)
  assert.deepEqual(plan.pastTarget.length, 1, 'two boxes hold the recent load; the third is past it')
})

test('hints: a hinted worktree counts as an agent (status shows it, the target grows); --gone ends it', async () => {
  const w = wsetup()
  for (let i = 0; i < 2; i++) largeBox(w.t)
  await w.t.runs.pool.reconcile()
  const cfg = parseRepoConfig(JSON.parse(readFileSync(join(w.t.work, '.test-broker.json'), 'utf8')), w.t.work)
  w.t.runs.hint({ root: w.t.work, repo: 'me/app', cfg, ttlMs: 30 * 60_000 })
  const st = w.t.runs.status()
  assert.deepEqual(st.agents, [{ repo: 'me/app', worktree: w.t.work, source: 'hint' }])
  const [plan] = st.warm
  assert.equal(plan.agents, 1)
  assert.equal(plan.dAgents, 1, 'no history: 1 unit per agent')
  assert.equal(plan.pastTarget.length, 1, 'one unit wanted: one box kept')
  w.t.runs.hint({ root: w.t.work, gone: true })
  assert.deepEqual(w.t.runs.status().agents, [])
  // a worktree with no Boat config is ignored
  w.t.runs.hint({ root: '/nowhere', repo: 'me/app', cfg: { ...cfg, boat: null } })
  assert.deepEqual(w.t.runs.status().agents, [])
})

test('usage: each shard keeps a summary of its output; a done run\'s log reads back from its file', async () => {
  const usage = new RunsDb(':memory:')
  const t = setup({ usage, remote: '#!/usr/bin/env bash\necho "=== [0s] setup"\necho "=== [2s] tests"\necho "      Tests  2 failed | 5 passed (7)"\necho " FAIL  a.test.ts > b > c"\necho "=== [5s] done: rc=1"\nexit 1\n' })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  const sh = usage.runsSince(0)[0].shards![0]
  assert.ok(sh.log, JSON.stringify(sh))
  assert.deepEqual(sh.log!.phases, [{ name: 'setup', secs: 2 }, { name: 'tests', secs: 3 }])
  assert.deepEqual(sh.log!.tests, { passed: 5, failed: 2, skipped: 0 })
  assert.deepEqual(sh.log!.failing, ['a.test.ts > b > c'])
  assert.ok(sh.log!.bytes > 0)
  assert.match(t.runs.readLog(a.run) ?? '', /\[a\] === \[2s\] tests/)
})

test('peek at the starts reserve: a shard that needs a box start gets none (the ask exit code then says local)', async () => {
  const { t } = qsetup({ hold: 3, maxWait: 0 })
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const cfg = parseRepoConfig(JSON.parse(readFileSync(join(t.work, '.test-broker.json'), 'utf8')), t.work)
  const peek = () => t.runs.peek({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [] })
  const one = await t.ask()
  assert.ok('run' in one)
  const p1 = await peek()
  assert.ok(!('why' in p1) && p1.shards[0].how === 'resume', JSON.stringify(p1))
  t.runs.pool.lastStarts = { day: 20, hour: 50, minute: 10, at: Date.now() }
  const p2 = await peek()
  assert.ok(!('why' in p2) && p2.shards[0].how === 'none', JSON.stringify(p2))
  t.runs.pool.lastStarts = { day: 21, hour: 50, minute: 10, at: Date.now() }
  const p3 = await peek()
  assert.ok(!('why' in p3) && p3.shards[0].how === 'resume', 'one start left above the reserve')
  assert.equal((await runToEnd(t, one.run)).code, 0)
})

test('a box that fails to resume: only its shard is placed again (here a new box), the run passes; the box is charged (#31)', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }, { name: 'b', args: ['ok'] }] })
  poolBox(t)
  const bad = poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.failResume = true
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`placed again: box ${bad.name} did not start \\(boat resume failed\\)`))
  assert.match(r.out, new RegExp(`test-broker: box ${bad.name} did not start \\(boat resume failed\\); \\w placed again on \\S+ \\(created\\)`))
  const row = t.runs.pool.boxes().find((b) => b.name === bad.name)!
  assert.deepEqual([row.state, row.infraFails], ['stopped', 1])
  assert.match(row.reason ?? '', /resume failed/)
  assert.equal(t.runs.pool.boxes().filter((b) => b.state === 'idle').length, 2, 'the good box and the new one')
})

test('a box that fails to resume, and no other box for its shard: the run ends as not started (exit 3); Boat pauses after failures on 2 boxes', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }, { name: 'b', args: ['ok'] }], cfg: (c) => (c.boat.maxBoxes = 2) })
  idleBoxes(t, 2, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.failResume = true
  for (let i = 0; i < 3 && !t.runs.outage.view().paused; i++) {
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const r = await runToEnd(t, a.run)
    assert.equal(r.code, 3, r.receipt)
    assert.match(r.receipt, /not started: box .* did not start.*boat resume failed/)
  }
  assert.ok(t.runs.pool.boxes().every((b) => b.infraFails >= 1 && /resume failed/.test(b.reason ?? '')), JSON.stringify(t.runs.pool.boxes()))
  const a3 = await t.ask()
  assert.ok('why' in a3 && /^Boat paused until/.test(a3.why), JSON.stringify(a3))
  assert.equal(t.runs.status().outage.paused, true)
  assert.ok(t.logs.some((l) => /boat: paused until/.test(l)), t.logs.join('\n'))
})

test('a shard placed again has its own start deadline, from then: a start past the run\'s deadline is not a miss; a slow one is (#31)', async () => {
  for (const late of [false, true]) {
    const t = setup({ shards: [{ name: 'a', args: ['ok'] }], cfg: (c) => (c.boat.startDeadlineSec = 3) })
    poolBox(t, 'stopped')
    await t.runs.pool.reconcile()
    t.boat.failResume = true
    let resume!: () => void
    t.boat.gate.resume = new Promise((r) => (resume = r))
    let create!: () => void
    t.boat.gate.create = new Promise((r) => (create = r))
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const ev = t.collect(a.run)
    // the resume fails at 2 s; the new box is up 1.5 s later (past the run's 3 s, not its own), or 4.5 s later (past its own)
    setTimeout(resume, 2000)
    await until(() => t.logs.some((l) => / placed again on /.test(l)), 'placed again')
    setTimeout(create, late ? 4500 : 1500)
    const r = await runToEnd(t, a.run)
    if (late) {
      assert.equal(r.code, 3, r.receipt)
      assert.match(r.receipt, /not started: a was not running within 3s of being placed again on \S+ \(box \S+ did not start: boat resume failed\)/)
    } else {
      assert.equal(r.code, 0, r.receipt)
      assert.ok(!ev.some((e) => e.t === 'state' && e.state === 'start-deadline'))
    }
  }
})

test('a shard placed again whose new box does not start either: the run ends as not started (#31)', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const bad = poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.failResume = true
  t.boat.failCreate = true
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 3, r.receipt)
  assert.match(r.receipt, /not started: box \S+ did not start: boat new failed/)
  assert.match(r.out, new RegExp(`box ${bad.name} did not start \\(boat resume failed\\); a placed again on`))
})

test('a box that fails to resume 3 times in a row (minutes apart) is quarantined', async () => {
  let now = Date.now()
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }], now: () => now, cfg: (c) => { c.boat.outageFails = 0; c.boat.maxBoxes = 1 } })
  idleBoxes(t, 1, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.failResume = true
  for (let i = 0; i < 3; i++) {
    const a = await t.ask()
    if (!('run' in a)) break
    // the third failure quarantines it, and a new box takes its place: that run passes there
    assert.equal((await runToEnd(t, a.run)).code, i < 2 ? 3 : 0)
    // failures within infraFailWindowSec count as one (#38)
    now += 60_000
  }
  const q = t.runs.pool.boxes().filter((b) => b.state === 'quarantined')
  assert.equal(q.length, 1, JSON.stringify(t.runs.pool.boxes()))
  assert.match(q[0].reason ?? '', /3 infra failures in a row; last: resume failed/)
})

test('the incident of #31: one packed box\'s resume times out; its shards go to another box, the others go on; the box is counted once and taken as idle when Boat brings it up', async () => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'x', units: 2, args: ['x'] }, { name: 'y', units: 2, args: ['y'] }, { name: 'z', units: 2, args: ['z'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large']; c.boat.outageFails = 0 } })
  largeBox(t)
  const slow = largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.resumeError = 'boat resume timed out after 120s'
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`placed again: box ${slow.name} did not start \\(boat resume timed out after 120s\\)`))
  for (const s of ['x', 'y', 'z']) assert.match(r.out, new RegExp(`shard=${s} slot=`))
  let row = t.runs.pool.boxes().find((b) => b.name === slow.name)!
  assert.deepEqual([row.state, row.infraFails], ['stopped', 1])
  assert.equal(t.runs.pool.resumeHeld(slow.name), true, 'not resumed again while Boat may still bring it up')
  // Boat brings it up: reconcile takes it as idle, and the timeout is not counted
  slow.state = 'ready'
  await t.runs.pool.reconcile()
  row = t.runs.pool.boxes().find((b) => b.name === slow.name)!
  assert.deepEqual([row.state, row.infraFails], ['idle', 0])
})

test('a resume Boat answers "not ready (state: updating)": the shard is placed again, the box is not charged and not resumed again for a while (#38, #46)', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const bad = poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.resumeError = `boat resume failed (1): {"code":"machine_not_running","error":"Sandbox ${bad.id} is not ready (state: updating).","status":409}`
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`placed again: box ${bad.name} did not start \\(.*not ready \\(state: updating\\)`))
  assert.match(r.out, new RegExp(`a placed again on \\S+ \\(created\\)`))
  const row = t.runs.pool.boxes().find((b) => b.name === bad.name)!
  assert.deepEqual([row.state, row.infraFails], ['stopped', 0])
  assert.match(row.reason ?? '', /Boat says the sandbox is not ready/)
  assert.equal(t.runs.pool.resumeHeld(bad.name), true)
})

test('a shard placed again through a wait for a busy box (#31): it runs there once the box frees; the wait does not come out of the suite\'s maxSec (#46)', async () => {
  // run one holds the only idle box for 5 s; run two (maxSec 3 s) resumes the stopped box, which fails
  const { t, learn } = qsetup({ hold: 5, maxWait: 0 })
  largeBox(t)
  const bad = largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  learn(1)
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const busy = t.runs.pool.boxes().find((b) => b.state === 'busy')!.name
  const doc = { remote: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, remote: { shards: [{ name: 'a', units: 4, args: ['hold', '1'] }] } } } }
  const cfg = parseRepoConfig(doc, t.work)
  cfg.suites.all.boat!.maxSec = 3
  t.boat.failResume = true
  let resume!: () => void
  t.boat.gate.resume = new Promise((r) => (resume = r))
  const two = await t.runs.tryRun({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [], owner: 'c2' })
  assert.ok('run' in two, JSON.stringify(two))
  assert.ok(t.logs.some((l) => l.includes(`${bad.name}`) && l.includes('(resumed)')), t.logs.join('\n'))
  // the shard may wait now: placed again, it waits for the busy box rather than start a new one
  t.mc.boat.maxWaitSec = 180
  resume()
  const r2 = await runToEnd(t, two.run)
  assert.equal(r2.code, 0, r2.out + r2.receipt)
  assert.match(r2.out, new RegExp(`box ${bad.name} did not start \\(boat resume failed\\); a placed again on ${busy} \\(wait, about`))
  assert.match(r2.receipt, new RegExp(`placed again: box ${bad.name} did not start`))
  assert.doesNotMatch(r2.receipt, /maxSec/)
  assert.match(r2.out, /shard=hold slot=0/)
  assert.equal((await runToEnd(t, one.run)).code, 0)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name).sort(), [bad.name, busy].sort(), 'no box was created')
})

// ---- box speed and drains

const setScores = (t: ReturnType<typeof setup>, m: Record<string, number>) => {
  ;(t.runs as unknown as { scores: Map<string, { score: number; samples: number }> }).scores = new Map(Object.entries(m).map(([k, v]) => [k, { score: v, samples: 20, last: 0 }]))
}
const speedSetup = (o: { avoidSlow?: boolean; now?: () => number; usage?: RunsDb; cfg?: (c: MachineConfig) => void } = {}) => {
  const t = setup({ remote: SLOT_REMOTE, shards: [{ name: 'a', units: 2, args: ['a'] }], ...(o.now ? { now: o.now } : {}), ...(o.usage ? { usage: o.usage } : {}), cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large']; o.cfg?.(c) } })
  const doc = { remote: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, remote: { avoidSlow: !!o.avoidSlow, shards: [{ name: 'a', units: 2, args: ['a'] }] } } } }
  const cfg = parseRepoConfig(doc, t.work)
  const ask = () => t.runs.tryRun({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [], owner: 'c1' })
  return { ...t, ask }
}

test('speed: a slow box goes last: an idle box that is not slow first, then a stopped one (a resume), then the slow one', async () => {
  const t = speedSetup()
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const [slow, fast] = t.runs.pool.boxes().map((b) => b.name)
  setScores(t, { [slow]: 1.8, [fast]: 1.0 })
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  assert.equal(t.runs.status().runs[0].shards[0].box, fast)
  await runToEnd(t, one.run)
  // the fast box stopped: a resume of it beats the slow idle box
  t.runs.pool.setState(fast, 'stopped')
  const two = await t.ask()
  assert.ok('run' in two, JSON.stringify(two))
  assert.equal(t.runs.status().runs.find((r) => r.id === two.run)!.shards[0].box, fast)
  await runToEnd(t, two.run)
  // the slow box only: it is used (better than no box)
  t.runs.pool.setState(fast, 'quarantined')
  const three = await t.ask()
  assert.ok('run' in three, JSON.stringify(three))
  assert.equal(t.runs.status().runs.find((r) => r.id === three.run)!.shards[0].box, slow)
  assert.equal((await runToEnd(t, three.run)).code, 0)
  const st = t.runs.status().boxes.find((b) => b.name === slow)!
  assert.deepEqual([st.speed, st.slow], [1.8, true])
})

test('speed: an avoidSlow suite never takes a slow box (a new box instead); speed.mode off ignores the scores', async () => {
  const t = speedSetup({ avoidSlow: true })
  largeBox(t)
  await t.runs.pool.reconcile()
  const [slow] = t.runs.pool.boxes().map((b) => b.name)
  setScores(t, { [slow]: 1.6 })
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const box = t.runs.status().runs[0].shards[0].box
  assert.notEqual(box, slow)
  await runToEnd(t, a.run)
  const off = speedSetup({ avoidSlow: true, cfg: (c) => { c.boat.speed.mode = 'off' } })
  largeBox(off)
  await off.runs.pool.reconcile()
  const [s2] = off.runs.pool.boxes().map((b) => b.name)
  setScores(off, { [s2]: 1.6 })
  const b = await off.ask()
  assert.ok('run' in b, JSON.stringify(b))
  assert.equal(off.runs.status().runs[0].shards[0].box, s2)
  await runToEnd(off, b.run)
})

test('drain: a busy box gets no new shards and is deleted when its run ends; a free one at once; undrain; names by suffix', async () => {
  const t = speedSetup()
  t.mc.boat.sizes = ['large']
  const longDoc = { remote: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, remote: { shards: [{ name: 'a', units: 2, args: ['hold', '2'] }] } } } }
  const long = parseRepoConfig(longDoc, t.work)
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const one = await t.runs.tryRun({ repo: 'me/app', cfg: long, suite: long.suites.all, args: [], owner: 'c1' })
  assert.ok('run' in one, JSON.stringify(one))
  const busy = t.runs.status().runs[0].shards[0].box
  const other = t.runs.pool.boxes().find((b) => b.name !== busy)!.name
  const d = t.runs.drainBox(busy.slice(-6), 'bad disk')
  assert.deepEqual(d, { box: busy, state: 'busy', deleted: false })
  // a second run would share the busy box's free units: it gets the other box
  const two = await t.ask()
  assert.ok('run' in two, JSON.stringify(two))
  assert.equal(t.runs.status().runs.find((r) => r.id === two.run)!.shards[0].box, other)
  await runToEnd(t, two.run)
  await runToEnd(t, one.run)
  t.runs.dropDrained()
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name), [other])
  assert.ok(t.logs.some((l) => l.includes(`box ${busy}: deleted (drained by the operator: bad disk)`)), t.logs.join('\n'))
  // a free box goes at once; undrain of a gone box, of a box not drained
  assert.match(JSON.stringify(t.runs.undrainBox(busy)), /no box/)
  assert.match(JSON.stringify(t.runs.undrainBox(other)), /is not drained/)
  assert.match(JSON.stringify(t.runs.drainBox('zzzzzz', null)), /no box zzzzzz/)
  assert.deepEqual(t.runs.drainBox(other, null), { box: other, state: 'idle', deleted: true })
  assert.equal(t.runs.pool.boxes().length, 0)
})

test('drain: undrain before the box is free keeps it; boxesView shows the drain', async () => {
  const t = speedSetup()
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const [b] = t.runs.pool.boxes().map((x) => x.name)
  t.runs.pool.setState(b, 'busy')
  t.runs.drainBox(b, 'look at it')
  assert.deepEqual(t.runs.boxesView().boxes[0].drain?.reason, 'look at it')
  assert.deepEqual((t.runs.undrainBox(b) as { was: { by: string } }).was.by, 'operator')
  t.runs.pool.setState(b, 'idle')
  t.runs.dropDrained()
  assert.equal(t.runs.pool.boxes().length, 1)
})

test('box reset <box> --drain (resetDrain, #78): a busy Boat box\'s automatic drain goes (kept once free, its speed counted afresh); an operator drain stays; undrain keeps its old behavior', async () => {
  const t = speedSetup()
  largeBox(t, 'stopped')
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const [b, c] = t.runs.pool.boxes().map((x) => x.name)
  t.runs.pool.setState(b, 'busy')
  t.runs.flags.setDrain(b, { at: 1, by: 'retire', reason: 'slow for 120 min' })
  t.runs.flags.setSlow(b, 1)
  const r = t.runs.resetDrain(b.slice(-6))
  assert.deepEqual(r, { box: b, cleared: ['retire drain'], drain: { at: 1, by: 'retire', reason: 'slow for 120 min' } })
  assert.equal(t.runs.flags.drain(b), null)
  assert.equal(t.runs.flags.slowSince(b), null)
  assert.ok(t.runs.flags.scoreFrom(b) != null, 'its speed counts only what it does from now on')
  assert.match(t.logs.join('\n'), new RegExp(`box ${b}: reset by the operator \\(retire drain cleared\\) \\(the drain was: slow for 120 min\\)`))
  t.runs.pool.setState(b, 'idle')
  t.runs.dropDrained()
  assert.ok(t.runs.pool.boxes().some((x) => x.name === b), 'kept, not deleted')
  // nothing to clear: empty, drain null; resetBox leaves an automatic drain
  assert.deepEqual(t.runs.resetDrain(b), { box: b, cleared: [], drain: null })
  t.runs.pool.setState(c, 'busy')
  t.runs.flags.setDrain(c, { at: 2, by: 'install', reason: 'install failed', repo: 'me/app' })
  assert.deepEqual(t.runs.resetBox(c), { box: c, cleared: [] })
  assert.equal(t.runs.flags.drain(c)?.by, 'install')
  // an operator drain (the old box drain) is not an automatic one: it stays; the old undrain still removes it
  t.runs.flags.setDrain(c, { at: 3, by: 'operator', reason: 'mine' })
  assert.deepEqual(t.runs.resetDrain(c), { box: c, cleared: [], drain: null })
  assert.equal(t.runs.flags.drain(c)?.by, 'operator')
  assert.equal((t.runs.undrainBox(c) as { was: { by: string } }).was.by, 'operator')
  assert.match(JSON.stringify(t.runs.resetDrain('zzzzzz')), /no box zzzzzz in the pool \(test-broker box list lists them\)/)
})

test('retire: a box slow for retireAfterMin that ran again since (scored from runs.db) is drained and deleted once free; at most maxRetirePerDay', async () => {
  let now = Date.UTC(2026, 10, 27, 12, 0, 0)
  const usage = new RunsDb(':memory:')
  const t = speedSetup({ usage, now: () => now, cfg: (c) => { c.boat.speed.maxRetirePerDay = 1 } })
  for (let i = 0; i < 4; i++) largeBox(t)
  await t.runs.pool.reconcile()
  const names = t.runs.pool.boxes().map((b) => b.name)
  const [slowA, slowB] = names
  // runs round-robin, one every 5 min: two boxes twice as slow
  let n = 0
  const history = (count: number, from: number) => {
    for (let i = 0; i < count; i++) {
      const box = names[n % 4]
      const secs = [slowA, slowB].includes(box) ? 200 : 100
      usage.startRun({ id: `h${n++}`, repo: 'me/app', root: '/w', suite: 'all', shape: 'whole', argsN: 0, whereRan: 'boat', boatWhy: null, startedAt: from + i * 300_000, cpus: 4, shards: [{ name: 'a', box, size: 'large', slot: 0, how: 'reused', units: 2, memMb: 8192, secs, code: 0, started: true, argsKey: '-' } as never] })
    }
  }
  history(120, now - 10 * 3_600_000)
  t.runs.refreshSpeed()
  assert.deepEqual(names.map((n) => t.runs.isSlow(n)), [true, true, false, false])
  assert.equal(t.runs.pool.boxes().length, 4)
  // 2 h later with no new shard: the slow boxes are not judged on the old ones (no drain)
  now += 121 * 60_000
  t.runs.refreshSpeed()
  assert.equal(t.runs.pool.boxes().length, 4)
  assert.equal(t.runs.boxesView().retiredToday, 0)
  // they ran again, still slow: retire
  history(8, now - 40 * 60_000)
  t.runs.refreshSpeed()
  await t.runs.idle()
  // one retire a day: the first slow box goes, the second stays (slow: placement takes it last)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name), names.slice(1))
  assert.match(t.runs.boxesView().boxes.find((b) => b.name === slowB)!.slowMin + '', /^12[01]$/)
  assert.ok(t.logs.some((l) => l.includes(`box ${slowA}: drained (slow (runs 2x over`)), t.logs.join('\n'))
  assert.equal(t.runs.boxesView().retiredToday, 1)
})

test('speed: a slow box is normal again only below clearAt (no flip at a score near slowAt)', async () => {
  const t = speedSetup()
  largeBox(t)
  await t.runs.pool.reconcile()
  const [b] = t.runs.pool.boxes().map((x) => x.name)
  setScores(t, { [b]: 1.3 })
  // not slow yet: 1.3 is under slowAt
  assert.equal(t.runs.isSlow(b), false)
  // once slow (its clock started), 1.3 keeps it slow; 1.2 (under clearAt 1.25) clears it
  t.runs.flags.setSlow(b, Date.now())
  assert.equal(t.runs.isSlow(b), true)
  setScores(t, { [b]: 1.2 })
  assert.equal(t.runs.isSlow(b), false)
})

// ---- probes (probe.ts)

const probeSetup = (o: { now: () => number; usage: RunsDb; cfg?: (c: MachineConfig) => void }) =>
  speedSetup({ now: o.now, usage: o.usage, cfg: (c) => { c.boat.speed.probeCpuMb = 1; c.boat.speed.probeDiskMb = 1; o.cfg?.(c) } })

test('probe: an idle running box is probed once it has been idle probeIdleSec, again after probeEveryMin; never a stopped one', async () => {
  let now = Date.UTC(2026, 10, 27, 20, 0, 0)
  const usage = new RunsDb(':memory:')
  const t = probeSetup({ now: () => now, usage })
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const [idle] = t.runs.pool.boxes().filter((b) => b.state === 'idle').map((b) => b.name)
  // just idle: not yet
  assert.deepEqual(t.runs.probeDue(), [])
  now += 61_000
  assert.deepEqual(t.runs.probeDue(), [idle])
  await t.runs.idle()
  const [p] = usage.boxProbesSince(0)
  assert.equal(p.box, idle)
  assert.equal(p.ok, true, JSON.stringify(p))
  assert.ok(p.cpu1! >= 0 && p.cpuN! >= 0 && p.write! >= 0)
  assert.ok(t.logs.some((l) => l.includes(`box ${idle}: probe ok`)), t.logs.join('\n'))
  // probed: not again within probeEveryMin (30), again after it
  now += 10 * 60_000
  assert.deepEqual(t.runs.probeDue(), [])
  now += 21 * 60_000
  assert.deepEqual(t.runs.probeDue(), [idle])
  await t.runs.idle()
  assert.equal(usage.boxProbesSince(0).length, 2)
  // probes off
  t.mc.boat.speed.probeEveryMin = 0
  now += 60 * 60_000
  assert.deepEqual(t.runs.probeDue(), [])
})

test('probe: a shard that takes the box stops its probe at once; nothing is recorded', async () => {
  let now = Date.UTC(2026, 10, 27, 20, 0, 0)
  const usage = new RunsDb(':memory:')
  const t = probeSetup({ now: () => now, usage })
  largeBox(t)
  await t.runs.pool.reconcile()
  const [b] = t.runs.pool.boxes()
  t.boat.hang.add(b.boatId!)
  now += 61_000
  const pr = t.runs.probe(b.name)
  assert.equal(t.runs.boxesView().boxes[0].probing, true)
  t.runs.pool.setState(b.name, 'busy')
  const r = await pr
  assert.equal(r.aborted, true)
  assert.equal(usage.boxProbesSince(0).length, 0)
  assert.ok(t.logs.some((l) => l.includes(`box ${b.name}: probe stopped (the box left idle)`)))
  // a manual probe of a busy box is refused
  assert.match(JSON.stringify(await t.runs.probeBox(b.name)), /is busy: only an idle running box is probed/)
})

test('probe: faults charge the box; 3 in a row quarantine it', async () => {
  let now = Date.UTC(2026, 10, 27, 20, 0, 0)
  const usage = new RunsDb(':memory:')
  const t = probeSetup({ now: () => now, usage })
  largeBox(t)
  await t.runs.pool.reconcile()
  const [b] = t.runs.pool.boxes()
  // the probe's output: an I/O error reading the clone
  const exec = t.boat.exec.bind(t.boat)
  t.boat.exec = async (id, cmd, o) => (cmd.includes('setsid') ? { code: 0, out: 'probe.cpu1 1\nprobe.cpuN 1\nprobe.write 1\nprobe.read 1\nprobe.git 1\nprobe.freeGb 50\nprobe.error repo read p.pack: cat: Input/output error\n' } : exec(id, cmd, o))
  for (let i = 0; i < 3; i++) {
    const r = await t.runs.probeBox(b.name)
    assert.ok(!('error' in r) && r.faults.length === 1, JSON.stringify(r))
    // faults within infraFailWindowSec of each other count as one (#38)
    now += 60_000
  }
  assert.equal(t.runs.pool.boxes()[0].state, 'quarantined')
  assert.deepEqual(usage.boxProbesSince(0).map((p) => p.ok), [false, false, false])
})

test('probe and runs: either makes a box slow; the newer evidence wins when they disagree', async () => {
  const t = speedSetup()
  largeBox(t)
  await t.runs.pool.reconcile()
  const [b] = t.runs.pool.boxes().map((x) => x.name)
  const set = (run: [number, number] | null, probe: [number, number, number] | null) => {
    const r = t.runs as unknown as { scores: Map<string, unknown>; probeScores: Map<string, unknown> }
    r.scores = new Map(run ? [[b, { score: run[0], samples: 20, last: run[1] }]] : [])
    r.probeScores = new Map(probe ? [[b, { score: probe[0], cpu: probe[0], disk: 1, io: 0, probes: probe[2], last: probe[1] }]] : [])
  }
  set([1.6, 100], null)
  assert.equal(t.runs.isSlow(b), true)
  // a newer normal probe clears it; an older one does not
  set([1.6, 100], [1.0, 200, 1])
  assert.equal(t.runs.isSlow(b), false)
  set([1.6, 300], [1.0, 200, 1])
  assert.equal(t.runs.isSlow(b), true)
  // probes alone: 2 or more slow probes make it slow; 1 does not
  set(null, [1.7, 200, 1])
  assert.equal(t.runs.isSlow(b), false)
  set(null, [1.7, 200, 2])
  assert.equal(t.runs.isSlow(b), true)
  // newer normal shards clear slow probes
  set([1.0, 300], [1.7, 200, 3])
  assert.equal(t.runs.isSlow(b), false)
})

// ---- box faults in a run

const IO_REMOTE = `#!/usr/bin/env bash
case "$2" in
  iofault) if [ ! -f "$3" ]; then touch "$3"; echo "cat: data/x.db: Input/output error"; exit 1; fi; echo passed ;;
  ioalways) echo "write failed: No space left on device"; exit 1 ;;
  ioprint) echo "a test that prints: Input/output error" ;;
  infra) if [ ! -f "$3" ]; then touch "$3"; exit 91; fi; echo passed ;;
  stale) if [ ! -f "$3" ]; then touch "$3"; echo "cib-wrap: box tree mismatch: 1 tracked file(s) differ"; exit 98; fi; echo passed ;;
esac
exit 0
`
const faultSetup = (args: string[], cfg?: (c: MachineConfig) => void) =>
  setup({ remote: IO_REMOTE, shards: [{ name: 'a', units: 2, args }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large']; cfg?.(c) } })

test('box fault: an I/O error in a failed shard quarantines the box and runs the shard again on another; the receipt says why', async () => {
  const marker = join(tmp('tb-io-'), 'm')
  const t = faultSetup(['iofault', marker])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  const other = t.runs.pool.boxes().find((b) => b.name !== first)!.name
  assert.match(r.receipt, new RegExp(`ran again on ${other} after a box fault on ${first}: I/O fault: cat: data/x.db: Input/output error`))
  assert.match(r.out, /test-broker: box fault on .*running the shard again on/)
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.state, 'quarantined')
})

test('box fault: the same I/O fault on the second box too: it fails, and the receipt says it may be the tests', async () => {
  const t = faultSetup(['ioalways'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.match(r.receipt, /and again on .*\(I\/O fault: write failed: No space left on device\): it may be the tests, not the boxes/)
})

test('box fault: no other box to run it again: the shard fails with the cause', async () => {
  const marker = join(tmp('tb-io-'), 'm')
  const t = faultSetup(['iofault', marker])
  largeBox(t)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  // no idle box left, and no box start allowed (Boat's limits cannot be read)
  t.boat.failStarts = 100
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.match(r.receipt, /box fault on \S+: I\/O fault: cat: data\/x\.db: Input\/output error; no other box to run it again/)
})

test('repo at fault (#100): its infra code on 2 Boat boxes in a row with no pass charges neither box; the next shard is not run again; a pass clears it', async () => {
  const flag = join(tmp('tb-rf-'), 'broken')
  writeFileSync(flag, '')
  // broken while the flag file is there: every box fails the same way (the repo's setup, not a box)
  const remote = `#!/usr/bin/env bash\n[ -f "${flag}" ] && { echo "apt install failed"; exit 91; }\nexit 0\n`
  const t = setup({ remote, shards: [{ name: 'a', units: 2, args: ['x'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large']; c.boat.infraExitCodes = { 'me/app': [91] }; c.boat.infraFailWindowSec = 0 } })
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const r1 = await runToEnd(t, one.run)
  assert.notEqual(r1.code, 0)
  assert.match(r1.out, /failed with one on 2 Boat boxes in a row and passed on none: the repo's setup \(its remote script\), not the boxes; no box charged/)
  assert.match(t.logs.join('\n'), /repo me\/app: infra exit codes on 2 Boat boxes in a row with no pass/)
  const two = await t.ask()
  assert.ok('run' in two, JSON.stringify(two))
  const r2 = await runToEnd(t, two.run)
  assert.match(r2.receipt, /on 2 Boat boxes in a row: the repo's setup/)
  assert.doesNotMatch(r2.out, /running the shard again/)
  for (const b of t.runs.pool.boxes()) assert.deepEqual([b.state, b.infraFails, t.runs.flags.repoMark(b.name, 'me/app')], ['idle', 0, null], b.name)
  // fixed: a pass clears the streak, so the next infra code is a box's again
  rmSync(flag)
  const three = await t.ask()
  assert.ok('run' in three, JSON.stringify(three))
  assert.equal((await runToEnd(t, three.run)).code, 0)
  writeFileSync(flag, '')
  const four = await t.ask()
  assert.ok('run' in four, JSON.stringify(four))
  const r4 = await runToEnd(t, four.run)
  assert.match(r4.out, /test-broker: box fault on .*running the shard again on/)
})

test('box fault: exit 98 (the wrapper found a stale checkout, #10) runs the shard again on another box in any repo', async () => {
  const marker = join(tmp('tb-io-'), 'm')
  const t = faultSetup(['stale', marker])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`after a box fault on ${first}: box tree mismatch: the checkout held files of an earlier run`))
  assert.match(r.out, /test-broker: box tree mismatch on box \S+: the box tested files of an earlier run's tree/)
  const box = t.runs.pool.boxes().find((b) => b.name === first)!
  assert.equal(box.infraFails, 1)
  assert.notEqual(box.state, 'quarantined')
})

test('box fault: an infra exit code runs the shard again on another box; I/O text in a passing shard is nothing', async () => {
  const marker = join(tmp('tb-io-'), 'm')
  const t = faultSetup(['infra', marker], (c) => { c.boat.infraExitCodes = { 'me/app': [91] } })
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.receipt)
  assert.match(r.receipt, /after a box fault on \S+: exit 91, an infra code of me\/app/)
  const p = faultSetup(['ioprint'])
  largeBox(p)
  await p.runs.pool.reconcile()
  const b = await p.ask()
  assert.ok('run' in b, JSON.stringify(b))
  const pr = await runToEnd(p, b.run)
  assert.equal(pr.code, 0)
  assert.doesNotMatch(pr.receipt, /box fault/)
  assert.equal(p.runs.pool.boxes()[0].infraFails, 0)
})

test('signed out (#14): a 401 names Boat signed out in asks and peeks, never tells the agent to sign in; signing in again clears it', async () => {
  let now = Date.parse('2026-12-02T17:52:00Z')
  const t = setup({ now: () => now })
  idleBoxes(t, 2)
  await t.runs.pool.reconcile()
  const cfg = parseRepoConfig(JSON.parse(readFileSync(join(t.work, '.test-broker.json'), 'utf8')), t.work)
  const peek = () => t.runs.peek({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [] })
  // a first run checks the pool; then the session ends
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
  t.boat.signedOut = true
  await assert.rejects(t.runs.pool.reconcile())
  const signedOut = /^Boat signed out on this host since 17:52 UTC \(401\): the operator must run `boat login`; agents: do not run it.*reason: boat-auth/
  // the peek reads no Boat, but knows the last call got a 401 (before #14 it reported the cached pool as usable)
  const p = await peek()
  assert.ok('why' in p && signedOut.test(p.why), JSON.stringify(p))
  const a = await t.ask()
  assert.ok('why' in a && signedOut.test(a.why), JSON.stringify(a))
  assert.equal(t.runs.status().auth.signedOut, true)
  // within 30 s an ask makes no Boat call; after, one quick call looks again
  const n = t.boat.calls.length
  now += 10_000
  await t.ask()
  assert.equal(t.boat.calls.length, n, 'no Boat call within 30 s')
  t.boat.signedOut = false
  now += 30_000
  const b = await t.ask()
  assert.ok('run' in b, JSON.stringify(b))
  assert.equal(t.runs.status().auth.signedOut, false)
  assert.ok(t.logs.some((l) => /signed in again/.test(l)))
  await until(() => t.runs.status().runs.every((r) => r.done), 'the run to end')
  await t.runs.idle()
})

test('signed out (#14): a 401 first seen in the pool check gives the signed-out reason, not the raw error', async () => {
  const t = setup()
  t.boat.signedOut = true
  const a = await t.ask()
  assert.ok('why' in a && /^Boat signed out on this host/.test(a.why) && !/run `boat login`"/.test(a.why), JSON.stringify(a))
})

// ---- CPU steal (#13)

const stealLine = (pct: number) => `cib-wrap: cpu steal ${pct.toFixed(1)}% of the CPU time the box wanted over 40s (steal ${Math.round(pct * 40)} of 4000 ticks)\n`
/** each shard run on a box prints what `out(box)` gives and exits with its code (the box's first run, then the rest) */
const fakeShards = (t: ReturnType<typeof setup>, out: (id: string, n: number) => { text: string; code: number }) => {
  const seen = new Map<string, number>()
  t.boat.onCommand = (id, cmd, o) => {
    if (!cmd.includes('cib-wrap.sh" ') || cmd.includes('--kill')) return undefined
    const n = (seen.get(id) ?? 0) + 1
    seen.set(id, n)
    const r = out(id, n)
    o.onData?.(r.text)
    return r.code
  }
}

test('steal: a shard that failed with a timeout under high CPU steal is a box fault: charged, slow, run again on another box', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  // the first box a shard runs on is under steal
  let hot: string | null = null
  // long output after the steal line (a stack's shutdown logs) does not hide it
  fakeShards(t, (id) => ((hot ??= id) === id ? { text: `FAIL a.test.ts > beforeAll\nError: Hook timed out in 10000ms.\n${stealLine(32)}${'shutting down\n'.repeat(1000)}`, code: 1 } : { text: `passed\n${stealLine(2)}`, code: 0 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`after a box fault on ${first}: box under CPU steal: 32% over the shard, and a timeout in its output \\(Error: Hook timed out in 10000ms\\.\\)`))
  assert.match(r.out, /test-broker: box under CPU steal: 32% .*likely the box, not the code under test/)
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.infraFails, 1)
  assert.equal(t.runs.isSlow(first), true, 'high steal makes the box slow')
  const v = t.runs.boxesView().boxes.find((b) => b.name === first)!
  assert.deepEqual(v.steal && [v.steal.pct, v.steal.src], [32, 'shard'])
})

test('steal: runs.db keeps each shard\'s steal, and the first try of one that ran again', async () => {
  const usage = new RunsDb(':memory:')
  const t = setup({ remote: IO_REMOTE, usage, shards: [{ name: 'a', units: 2, args: ['x'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let hot: string | null = null
  fakeShards(t, (id) => ((hot ??= id) === id ? { text: `Error: Hook timed out in 10000ms.\n${stealLine(32)}`, code: 1 } : { text: `passed\n${stealLine(2)}`, code: 0 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  assert.equal((await runToEnd(t, a.run)).code, 0)
  const sh = usage.runsSince(0)[0].shards![0]
  assert.notEqual(sh.box, first)
  assert.equal(sh.steal, 2, 'the last box\'s own')
  assert.deepEqual([sh.rerun!.box, sh.rerun!.steal, sh.rerun!.how], [first, 32, 'reused'])
  assert.equal(typeof sh.rerun!.secs, 'number')
  assert.match(sh.rerun!.reason, /^box under CPU steal: 32%/)
  // a shard that passes on its first box has no rerun
  const b = await t.ask()
  assert.ok('run' in b, JSON.stringify(b))
  await runToEnd(t, b.run)
  const sb = usage.runsSince(0).find((r) => r.id === b.run)!.shards![0]
  assert.deepEqual([sb.steal, sb.rerun], [2, undefined])
})

test('steal: no timeout, or a timeout with low steal, is the tests\' failure (no rerun); high steal still makes the box slow', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  fakeShards(t, () => ({ text: `expected 1 to be 2\n${stealLine(40)}`, code: 1 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.doesNotMatch(r.receipt, /box fault|CPU steal/)
  const used = t.runs.pool.boxes().find((b) => t.runs.isSlow(b.name))
  assert.ok(used, 'the box with high steal is slow')
  // low steal: a timeout alone is not the box
  const t2 = faultSetup(['x'])
  largeBox(t2)
  largeBox(t2)
  await t2.runs.pool.reconcile()
  fakeShards(t2, () => ({ text: `Error: Hook timed out in 10000ms.\n${stealLine(3)}`, code: 1 }))
  const a2 = await t2.ask()
  assert.ok('run' in a2, JSON.stringify(a2))
  const r2 = await runToEnd(t2, a2.run)
  assert.equal(r2.code, 1)
  assert.doesNotMatch(r2.receipt, /box fault/)
  assert.ok(t2.runs.pool.boxes().every((b) => !t2.runs.isSlow(b.name)))
})

test('steal: the second box is judged on its own output, not on the first box\'s steal line', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let hot: string | null = null
  // the second box ends early with no steal line of its own (a wrapper that stopped before the script)
  fakeShards(t, (id) => ((hot ??= id) === id ? { text: `Error: Hook timed out in 10000ms.\n${stealLine(32)}`, code: 1 } : { text: 'cib-wrap: cannot fetch the seed bundle\n', code: 91 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.match(r.receipt, /exit 91: cib-wrap: cannot fetch the seed bundle/)
  const second = t.runs.pool.boxes().find((b) => b.name !== first)!.name
  assert.equal(t.runs.isSlow(first), true)
  assert.equal(t.runs.isSlow(second), false, 'no steal sample of its own')
  assert.equal(t.runs.boxesView().boxes.find((b) => b.name === second)!.steal, null)
})

// ---- slow disk and repeated timeouts (#53)

const setProbe = (t: ReturnType<typeof setup>, box: string, disk: number, io: number, probes = 3, diskLast = disk) =>
  ((t.runs as unknown as { probeScores: Map<string, unknown> }).probeScores = new Map([[box, { score: 1, cpu: 1, disk, diskLast, io, probes, last: 100 }]]))

test('slow disk (#53): a disk score at diskSlowAt with IO pressure over 2 probes makes a box slow; it clears below diskClearAt', async () => {
  const t = speedSetup()
  largeBox(t)
  await t.runs.pool.reconcile()
  const [b] = t.runs.pool.boxes().map((x) => x.name)
  setProbe(t, b, 2.3, 12)
  assert.equal(t.runs.isSlow(b), true)
  // no IO pressure (a disk still loading after a resume), one probe, or a score below diskSlowAt: not slow
  setProbe(t, b, 2.3, 1)
  assert.equal(t.runs.isSlow(b), false)
  setProbe(t, b, 2.3, 12, 1)
  assert.equal(t.runs.isSlow(b), false)
  setProbe(t, b, 1.8, 12)
  assert.equal(t.runs.isSlow(b), false)
  // a fresh normal probe clears it, though the median of the last 3 is still slow
  setProbe(t, b, 2.3, 12, 3, 1)
  assert.equal(t.runs.isSlow(b), false)
  // a box slow for another reason does not get the lower threshold: 1.8 alone never made it slow
  const flags = (t.runs as unknown as { flags: { setSlow(b: string, t: number | null): void } }).flags
  flags.setSlow(b, 1)
  setProbe(t, b, 1.8, 12)
  assert.equal(t.runs.isSlow(b), false)
  flags.setSlow(b, null)
  // once slow for its disk, it stays slow down to diskClearAt
  ;(t.runs as unknown as { diskSlowBoxes: Set<string> }).diskSlowBoxes.add(b)
  setProbe(t, b, 1.8, 12)
  assert.equal(t.runs.isSlow(b), true)
  setProbe(t, b, 1.4, 12)
  assert.equal(t.runs.isSlow(b), false)
})

test('slow disk (#53): a shard that failed with a timeout on a slow-disk box is a box fault: charged, run again on another box', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  const [b1, b2] = t.runs.pool.boxes().map((x) => x.name)
  setProbe(t, b1, 2.5, 20)
  // b1 is slow, so placement takes it last: b2 is drained until the shard is placed on b1
  fakeShards(t, (id) => (id === t.runs.pool.boxes().find((x) => x.name === b1)!.boatId ? { text: 'FAIL a.test.ts > scan\nError: Test timed out in 5000ms.\n', code: 1 } : { text: 'passed\n', code: 0 }))
  t.runs.drainBox(b2, 'test')
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  t.runs.undrainBox(b2)
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`after a box fault on ${b1}: slow disk on the box: 2.5x its peers at IO pressure 20%, and a timeout in this shard's output \\(Error: Test timed out in 5000ms\\.\\)`))
  assert.match(r.out, /test-broker: slow disk on the box.*likely the box, not the code under test/)
  assert.equal(t.runs.pool.boxes().find((b) => b.name === b1)!.infraFails, 1)
})

test('timeouts (#53): 3 timeout failures on a box from 2 worktrees make it slow (placed last); a failure there gets a note, no charge and no rerun', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  fakeShards(t, () => ({ text: 'Error: Test timed out in 5000ms.\n', code: 1 }))
  // one failure: the tests' failure, no rerun
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.doesNotMatch(r.receipt, /box fault/)
  assert.equal(t.runs.isSlow(first), false)
  // two more on that box from another worktree: the box is slow
  const c = t.runs.boxesView().speed
  t.runs.timeouts.record(first, '/other-worktree', Date.now(), c)
  t.runs.timeouts.record(first, '/other-worktree', Date.now(), c)
  assert.equal(t.runs.isSlow(first), true)
  t.runs.refreshSpeed()
  assert.ok(t.logs.some((l) => l.includes(`box ${first}: slow (`) && /3 timeout failure\(s\) from 2 worktree\(s\)/.test(l)), t.logs.join('\n'))
  // another failure there (the other box drained, so placement takes the slow one): a note, not a box fault
  const other = t.runs.pool.boxes().find((b) => b.name !== first)!.name
  t.runs.drainBox(other, 'test')
  const fails = t.runs.pool.boxes().find((b) => b.name === first)!.infraFails
  const a2 = await t.ask()
  assert.ok('run' in a2, JSON.stringify(a2))
  const r2 = await runToEnd(t, a2.run)
  assert.equal(r2.code, 1)
  assert.doesNotMatch(r2.receipt, /box fault/)
  assert.match(r2.out, new RegExp(`test-broker: note: box ${first} had 4 failed shards with timeouts in 120 min, from 2 worktrees`))
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.infraFails, fails)
})

test('steal: speed.mode off ignores steal', async () => {
  const t = faultSetup(['x'], (c) => { c.boat.speed.mode = 'off' })
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  fakeShards(t, () => ({ text: `Error: Hook timed out in 10000ms.\n${stealLine(50)}`, code: 1 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.doesNotMatch(r.receipt, /box fault/)
})

test('signed out (#14): a 401 on a box resume gives the signed-out reason, starts no outage pause, and does not charge the box', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const b = poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  t.boat.resume = async () => {
    throw new Error('boat resume failed (1): {"code":"unauthorized","error":"not signed in, or your session expired. run `boat login`","event":"error","status":401}')
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.match(r.receipt, /Boat signed out on this host since \d\d:\d\d UTC \(401\)/)
  assert.doesNotMatch(r.receipt, /"unauthorized"/)
  assert.equal(t.runs.outage.view().recentFails, 0)
  assert.equal(t.runs.pool.boxes().find((x) => x.name === b.name)!.infraFails, 0)
})

test('signed out (#14): no box is charged (probes, execs with no status), except for its own I/O fault', async () => {
  const t = setup()
  const b = poolBox(t)
  await t.runs.pool.reconcile()
  t.boat.signedOut = true
  await assert.rejects(t.runs.pool.reconcile())
  t.runs.pool.charge(b.name, 'the probe exec failed (no exit status)')
  assert.equal(t.runs.pool.boxes().find((x) => x.name === b.name)!.infraFails, 0)
  assert.ok(t.logs.some((l) => /not charged \(Boat signed out/.test(l)))
  t.runs.pool.chargeHard(b.name, 'I/O fault')
  assert.equal(t.runs.pool.boxes().find((x) => x.name === b.name)!.state, 'quarantined')
})

test('signed out (#14): a 401 on the shard exec is not run again, charges no box, and the caller gets the signed-out reason', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const b = poolBox(t)
  await t.runs.pool.reconcile()
  let runs = 0
  const real = t.boat.exec.bind(t.boat)
  t.boat.exec = async (id: string, cmd: string, o: ExecOpts = {}): Promise<{ code: number | null; out: string; unauthorized?: boolean }> => {
    // signed out from the shard's exec on: every later exec (the kill too) gets the 401
    if (!runs && (!cmd.includes('cib-wrap.sh" ') || cmd.includes('--kill'))) return real(id, cmd, o)
    if (!cmd.includes('--kill')) runs++
    o.onData?.('[boat] 401: Boat is signed out on this host (the operator signs in again)\n')
    return { code: null, out: '', unauthorized: true }
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(runs, 1, 'not run again on the same box')
  assert.match(r.receipt, /Boat signed out on this host since \d\d:\d\d UTC \(401\)/)
  assert.doesNotMatch(r.out + r.receipt, /run `boat login`"/)
  assert.equal(t.runs.pool.boxes().find((x) => x.name === b.name)!.infraFails, 0)
  assert.equal(t.runs.status().auth.signedOut, true)
})

// ---- a sandbox Boat is updating (#26)

test('updating (#26): a lost exec on a box Boat is updating runs the shard on another box, not the same one; the box is not charged', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const b = poolBox(t)
  await t.runs.pool.reconcile()
  let wraps = 0
  t.boat.onCommand = (id, cmd) => {
    if (!cmd.includes('cib-wrap.sh" ') || cmd.includes('--kill') || id !== b.id) return undefined
    wraps++
    // Boat starts updating the sandbox under the shard: the exec ends with no exit status, the kill gets "not ready"
    t.boat.updating.add(id)
    return { code: null, out: '' }
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.receipt)
  assert.equal(wraps, 1, 'not run again on the updating box')
  assert.match(r.out, /Boat: sandbox not ready \(Sandbox bx_\d+ is not ready \(state: updating\)/)
  assert.match(r.receipt, /ran again on .* after a box fault on /)
  const row = t.runs.pool.boxes().find((x) => x.name === b.name)!
  assert.equal(row.infraFails, 0, 'not charged')
  assert.notEqual(row.state, 'quarantined')
  assert.equal(t.runs.isNotReady(b.name), true, 'no new shards for a while')
  assert.ok(t.logs.some((l) => /Boat says its sandbox is not ready .*not a box fault/.test(l)))
})

test('updating (#26): an upload to a box Boat is updating moves the shard to another box, and charges no box', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }] })
  const b = poolBox(t)
  await t.runs.pool.reconcile()
  t.boat.updating.add(b.id)
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.receipt)
  assert.equal(t.runs.pool.boxes().find((x) => x.name === b.name)!.infraFails, 0)
  // the next run does not pick the updating box while the hold lasts
  t.boat.updating.delete(b.id)
  const before = t.boat.calls.filter((c) => c === `exec ${b.id}`).length
  const a2 = await t.ask()
  assert.ok('run' in a2, JSON.stringify(a2))
  assert.equal((await runToEnd(t, a2.run)).code, 0)
  assert.equal(t.boat.calls.filter((c) => c === `exec ${b.id}`).length, before, 'no shard on the held box')
})

test('updating (#26): a box still not ready after its hold is charged, so a sandbox Boat leaves stuck is quarantined in the end', async () => {
  let now = Date.now()
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }], now: () => now })
  const b = poolBox(t)
  await t.runs.pool.reconcile()
  const mark = (t.runs as unknown as { markNotReady: (n: string, why: string) => void }).markNotReady.bind(t.runs)
  const fails = () => t.runs.pool.boxes().find((x) => x.name === b.name)!.infraFails
  mark(b.name, 'state: updating')
  mark(b.name, 'state: updating')
  assert.equal(fails(), 0, 'one hold: not charged')
  now += 11 * 60_000
  assert.equal(t.runs.isNotReady(b.name), false, 'the hold ends')
  mark(b.name, 'state: updating')
  assert.equal(fails(), 1, 'not ready again after its hold: charged')
})

test('updating (#26): with no other box, a shard on an updating box ends the run as not started, not FAIL', async () => {
  const t = setup({ shards: [{ name: 'a', args: ['ok'] }], cfg: (c) => (c.boat.maxBoxes = 1) })
  const b = poolBox(t)
  await t.runs.pool.reconcile()
  t.boat.onCommand = (id, cmd) => {
    if (!cmd.includes('cib-wrap.sh" ') || cmd.includes('--kill')) return undefined
    t.boat.updating.add(id)
    return { code: null, out: '' }
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 3, r.receipt)
  assert.match(r.receipt, /no test failed: Boat or box faults only/)
  assert.equal(t.runs.pool.boxes().find((x) => x.name === b.name)!.infraFails, 0)
})

// ---- OOM kills (#18)

const oomLines = (who: string) =>
  `cib-wrap: oom kill: 1 process(es) killed by the kernel OOM killer over 40s; box memory 15990 MB, lowest available 112 MB\ncib-wrap: oom victim: pid 4242 (node (vitest 3)), 6100 MB resident, ${who}\n`

test('oom: a failed shard with an OOM kill on its box is a box fault: named, not charged, run again on another box', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let hot: string | null = null
  fakeShards(t, (id) =>
    (hot ??= id) === id
      ? { text: `Caused by: Error: Worker exited unexpectedly\n Test Files  1 failed | 1002 passed (1004)\n${oomLines('this shard')}`, code: 1 }
      : { text: ' Test Files  1004 passed (1004)\n', code: 0 },
  )
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`after a box fault on ${first}: box out of memory: the kernel OOM killer stopped node \\(vitest 3\\) \\(pid 4242, 6100 MB, this shard\\); box memory 15990 MB, lowest available 112 MB; 1 test file\\(s\\) never reported`))
  assert.match(r.out, /test-broker: box out of memory: .*the box ran out of memory/)
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.infraFails, 0, 'a full memory is not a broken box')
})

test('oom: a passing shard, or a failed one with no OOM kill, is not a box fault; an OOM kill twice says it may be the tests', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  fakeShards(t, () => ({ text: `ok\n${oomLines('not this shard')}`, code: 0 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0)
  assert.doesNotMatch(r.receipt, /box fault/)

  const t2 = faultSetup(['x'])
  largeBox(t2)
  largeBox(t2)
  await t2.runs.pool.reconcile()
  fakeShards(t2, () => ({ text: 'Caused by: Error: Worker exited unexpectedly\n', code: 1 }))
  const a2 = await t2.ask()
  assert.ok('run' in a2, JSON.stringify(a2))
  const r2 = await runToEnd(t2, a2.run)
  assert.equal(r2.code, 1)
  assert.doesNotMatch(r2.receipt, /box fault/)

  const t3 = faultSetup(['x'])
  largeBox(t3)
  largeBox(t3)
  await t3.runs.pool.reconcile()
  fakeShards(t3, () => ({ text: `boom\n${oomLines('this shard')}`, code: 1 }))
  const a3 = await t3.ask()
  assert.ok('run' in a3, JSON.stringify(a3))
  const r3 = await runToEnd(t3, a3.run)
  assert.equal(r3.code, 1)
  assert.match(r3.receipt, /box out of memory.*and again on .*box out of memory.*it may be the tests, not the boxes/)
})

test('oom: a shard killed with its wrapper (exit 137, no steal line) is a box fault: named, slot killed, not charged, run again', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let hot: string | null = null
  const kills: string[] = []
  const inner = (id: string) => ((hot ??= id) === id ? { text: ' ✓ a.int.test.ts (3 tests)\n', code: 137 } : { text: ` Test Files  4 passed (4)\n${stealLine(1)}`, code: 0 })
  t.boat.onCommand = (id, cmd, o) => {
    if (!cmd.includes('cib-wrap.sh" ')) return undefined
    if (cmd.includes('--kill')) return void kills.push(id)
    const r = inner(id)
    o.onData?.(r.text)
    return r.code
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`after a box fault on ${first}: killed \\(SIGKILL, exit 137\\) together with its wrapper.*likely out of memory`))
  assert.match(r.out, /test-broker: killed \(SIGKILL, exit 137\).*not the code under test/)
  assert.ok(kills.includes(hot!), 'the slot of the killed wrapper is killed')
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.infraFails, 0, 'a full memory is not a broken box')
})

test('oom: exit 137 with the wrapper alive (its steal line, no OOM kill) is named, not a box fault', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  fakeShards(t, () => ({ text: `Killed\n${stealLine(1)}`, code: 137 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1, r.receipt)
  assert.doesNotMatch(r.receipt, /box fault/)
  assert.match(r.out, /script was killed \(SIGKILL, exit 137\) with no OOM kill reported/)
})

// ---- incomplete installs (#20)

const MISSING = "Error: Cannot find module '/home/user/cib/0/me__app/packages/web/node_modules/vitest/vitest.mjs'\n  code: 'MODULE_NOT_FOUND',\n"

/** shard runs that write node_modules into their slot's checkout first, then answer with `out` */
const installShards = (t: ReturnType<typeof setup>, out: (id: string, slot: number, n: number) => { text: string; code: number }) => {
  const seen = new Map<string, number>()
  t.boat.onCommand = (id, cmd, o) => {
    if (!cmd.includes('cib-wrap.sh" ') || cmd.includes('--kill')) return undefined
    const slot = Number(/CIB_SLOT=(\d+)/.exec(cmd)![1])
    const c = join(t.boat.get(id).home, 'cib', String(slot), 'me__app')
    mkdirSync(join(c, 'node_modules', 'vitest'), { recursive: true })
    mkdirSync(join(c, 'packages', 'web', 'node_modules', 'vitest'), { recursive: true })
    const n = (seen.get(id) ?? 0) + 1
    seen.set(id, n)
    const r = out(id, slot, n)
    o.onData?.(r.text)
    return r.code
  }
}

test('install fault: a missing module of node_modules is a slot fault: its node_modules removed, not charged, run again on another box', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let bad: string | null = null
  let badSlot = -1
  installShards(t, (id, slot) => ((bad ??= id) === id ? ((badSlot = slot), { text: MISSING, code: 1 }) : { text: 'ok\n', code: 0 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  // another slot of the same box keeps its install
  const home = t.boat.byName(first)!.home
  mkdirSync(join(home, 'cib', '5', 'me__app', 'node_modules', 'x'), { recursive: true })
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`after a box fault on ${first}: incomplete install in slot ${badSlot}: module '.*vitest\\.mjs' not found`))
  assert.match(r.out, /test-broker: incomplete install in slot \d+ of box .*: the slot's install failed, not the code under test; removed its node_modules \(2 dir\(s\)\)/)
  const c = join(home, 'cib', String(badSlot), 'me__app')
  assert.equal(existsSync(join(c, 'node_modules')), false)
  assert.equal(existsSync(join(c, 'packages', 'web', 'node_modules')), false)
  assert.equal(existsSync(join(c, 'packages', 'web')), true, 'only node_modules goes')
  assert.equal(existsSync(join(home, 'cib', '5', 'me__app', 'node_modules', 'x')), true, "another slot's install stays")
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.infraFails, 0, 'one slot is not a broken box')
})

test('install fault: TS2307, or a test failure after test results, is a test failure', async () => {
  for (const text of [
    "src/a.ts(1,20): error TS2307: Cannot find module 'left-pad' or its corresponding type declarations.\n",
    `${MISSING} ✓ src/a.test.ts (3 tests)\n FAIL  src/b.test.ts > b > works\n Test Files  1 failed | 1 passed (2)\n`,
  ]) {
    const t = faultSetup(['x'])
    largeBox(t)
    largeBox(t)
    await t.runs.pool.reconcile()
    installShards(t, () => ({ text, code: 1 }))
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const r = await runToEnd(t, a.run)
    assert.notEqual(r.code, 0)
    assert.doesNotMatch(r.receipt + r.out, /box fault|incomplete install/)
  }
})

test('install fault: twice in one run says it may be the tests; the same slot again drains the box; a pass in the slot clears its count', async () => {
  const t = faultSetup(['x'])
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let fail = true
  installShards(t, () => (fail ? { text: MISSING, code: 1 } : { text: 'ok\n', code: 0 }))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run)
  assert.equal(r.code, 1)
  assert.match(r.receipt, /incomplete install in slot .*and again on .*incomplete install in slot .*it may be the tests, not the boxes/)
  // one fault in a slot of each box: neither box is charged or drained
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.infraFails), [0, 0])
  assert.deepEqual(t.runs.status().boxes.map((b) => b.drained), [null, null])
  // a pass in the slot clears its count: the next fault there is a first one again
  fail = false
  const a2 = await t.ask()
  assert.ok('run' in a2, JSON.stringify(a2))
  const ok = t.runs.status().runs.find((x) => x.id === a2.run)!.shards[0]
  assert.equal((await runToEnd(t, a2.run)).code, 0)
  fail = true
  const a3 = await t.ask()
  assert.ok('run' in a3, JSON.stringify(a3))
  await runToEnd(t, a3.run)
  assert.equal(t.runs.status().boxes.find((b) => b.name === ok.box)!.drained, null, 'its count started again after the pass')
  // the other box's slot failed in run 1 and again in run 3: drained
  assert.deepEqual(t.runs.status().boxes.filter((b) => b.drained === 'install').map((b) => b.name), t.runs.status().boxes.filter((b) => b.name !== ok.box).map((b) => b.name), JSON.stringify(t.runs.status().boxes))
  assert.match(t.logs.join('\n'), /drained \(incomplete install in slot \d+ for me\/app 2 times in a row/)
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.infraFails).filter((n) => n > 0), [], 'an install fault charges no box')
})

test('install fault: the reset keeps a node_modules that holds tracked files, and stays in its own checkout', async () => {
  const { slotInstallResetCommand } = await import('../../src/core/boat-commands.ts')
  const home = tmp('tb-reset-')
  const c = join(home, 'cib', '2', 'me__app')
  mkdirSync(join(c, 'test', 'fixtures', 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(c, 'test', 'fixtures', 'node_modules', 'pkg', 'index.js'), '1\n')
  mkdirSync(join(c, 'node_modules', '.pnpm', 'x', 'node_modules', 'y'), { recursive: true })
  mkdirSync(join(c, 'packages', 'web', 'node_modules', 'vitest'), { recursive: true })
  mkdirSync(join(home, 'cib', '3', 'me__app', 'node_modules'), { recursive: true })
  execFileSync('git', ['init', '-q', c])
  execFileSync('git', ['-C', c, 'add', 'test/fixtures/node_modules/pkg/index.js'])
  const out = execFileSync('bash', ['-c', slotInstallResetCommand(2, 'me/app')], { env: { ...process.env, HOME: home } }).toString()
  assert.equal(out.trim(), 'removed 2')
  assert.equal(existsSync(join(c, 'node_modules')), false)
  assert.equal(existsSync(join(c, 'packages', 'web', 'node_modules')), false)
  assert.equal(existsSync(join(c, 'test', 'fixtures', 'node_modules', 'pkg', 'index.js')), true, 'a tracked fixture stays')
  assert.equal(existsSync(join(home, 'cib', '3', 'me__app', 'node_modules')), true, 'another slot stays')
  assert.equal(execFileSync('bash', ['-c', slotInstallResetCommand(7, 'me/app')], { env: { ...process.env, HOME: home } }).toString().trim(), 'removed 0')
})

// ---- hangs (#22)

/** each shard run on a box: `hang(id, n)` true → prints a line and then nothing until it is killed; else passes. The
 *  kill (cib-wrap.sh --kill) answers `killSteal`'s steal line for the box, as the wrapper does over the run so far */
const hangShards = (t: ReturnType<typeof setup>, hang: (id: string, n: number) => boolean, killSteal: (id: string) => number | null = () => null) => {
  const seen = new Map<string, number>()
  t.boat.onCommand = (id, cmd, o) => {
    if (cmd.includes('cib-wrap.sh" --kill')) {
      const pct = killSteal(id)
      return { code: 0, out: pct == null ? '' : stealLine(pct) }
    }
    if (!cmd.includes('cib-wrap.sh" ')) return undefined
    const n = (seen.get(id) ?? 0) + 1
    seen.set(id, n)
    if (!hang(id, n)) {
      o.onData?.(`passed\n${stealLine(1)}`)
      return 0
    }
    o.onData?.('started\n')
    return new Promise<number>((res) => {
      if (o.signal?.aborted) return res(143)
      o.signal?.addEventListener('abort', () => res(143), { once: true })
    })
  }
}
const hangSetup = () => setup({ shards: [{ name: 'a', units: 2, args: ['x'] }], silentSec: 0.4, cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })

test('hang: a shard with no output for silentSec is a box fault: run again on another box; the box is charged and named', async () => {
  const t = hangSetup()
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let hot: string | null = null
  hangShards(t, (id) => (hot ??= id) === id)
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run, 20_000)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`ran again on \\S+ after a box fault on ${first}: no output for 0.4s \\(a hang\\)`))
  assert.match(r.out, new RegExp(`test-broker: no output for 0.4s \\(a hang\\) on box ${first}: the shard runs again on another box`))
  assert.equal(t.runs.pool.boxes().find((b) => b.name === first)!.infraFails, 1, 'one hang without steal charges the box')
  assert.equal(t.runs.boxesView().boxes.find((b) => b.name === first)!.drain, null)
})

test('hang: under high CPU steal (the kill\'s steal line over the run so far), the box is drained and the fault names the steal', async () => {
  const t = hangSetup()
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let hot: string | null = null
  hangShards(t, (id) => (hot ??= id) === id, (id) => (id === hot ? 25 : 1))
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const first = t.runs.status().runs[0].shards[0].box
  const r = await runToEnd(t, a.run, 20_000)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, new RegExp(`box fault on ${first}: no output for 0.4s \\(a hang\\); the box's newest CPU steal: 25% \\(shard, 0 min ago\\)`))
  assert.ok(t.logs.some((l) => l.startsWith(`box ${first}: drained (a of run ${a.run} hung (no output for 0.4s) and ended on another box, under CPU steal`)), t.logs.join('\n'))
  assert.equal(t.runs.status().boxes.find((b) => b.name === first)?.drained, 'hang')
})

test('steal: a cancelled shard keeps its steal in runs.db (the kill\'s line), with no rerun', async () => {
  const usage = new RunsDb(':memory:')
  const t = setup({ usage, shards: [{ name: 'a', units: 2, args: ['x'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })
  largeBox(t)
  await t.runs.pool.reconcile()
  hangShards(t, () => true, () => 41)
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  while (!t.runs.status().runs[0].shards[0].started) await new Promise((r) => setTimeout(r, 20))
  t.runs.cancel(a.run, 'cancelled: the caller went away')
  await runToEnd(t, a.run)
  const sh = usage.runsSince(0)[0].shards![0]
  assert.deepEqual([sh.steal, sh.rerun], [41, undefined])
})

test('steal: a cancelled shard: the steal line of either kill counts, and a first kill that never answers does not hold the run', async () => {
  const usage = new RunsDb(':memory:')
  const t = setup({ usage, shards: [{ name: 'a', units: 2, args: ['x'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })
  largeBox(t)
  await t.runs.pool.reconcile()
  hangShards(t, () => true)
  const inner = t.boat.onCommand!
  let kills = 0
  t.boat.onCommand = (id, cmd, o) => {
    if (!cmd.includes('cib-wrap.sh" --kill')) return inner(id, cmd, o)
    return ++kills === 1 ? new Promise<number>(() => {}) : { code: 0, out: stealLine(37) }
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  while (!t.runs.status().runs[0].shards[0].started) await new Promise((r) => setTimeout(r, 20))
  const t0 = Date.now()
  t.runs.cancel(a.run, 'cancelled')
  await runToEnd(t, a.run)
  assert.ok(Date.now() - t0 < 4000, 'no wait for the stuck kill')
  assert.equal(usage.runsSince(0)[0].shards![0].steal, 37)
})

test('hang: a second hang that ended on another box drains the box; a hang on both boxes is the tests (no box charged)', async () => {
  const t = hangSetup()
  const bad = largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  hangShards(t, (id) => id === bad.id)
  // twice: every other box is drained first, so the run lands on the bad box and its rerun creates a new box
  for (let i = 0; i < 2; i++) {
    for (const b of t.runs.pool.boxes()) if (b.name !== bad.name && !t.runs.status().boxes.find((x) => x.name === b.name)?.drained) t.runs.drainBox(b.name, 'test: keep it off')
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    assert.equal(t.runs.status().runs.find((x) => x.id === a.run)!.shards[0].box, bad.name)
    const r = await runToEnd(t, a.run, 20_000)
    assert.equal(r.code, 0, r.out + r.receipt)
    assert.match(r.receipt, new RegExp(`after a box fault on ${bad.name}: no output for 0.4s`))
    assert.equal(t.runs.status().boxes.find((x) => x.name === bad.name)?.drained ?? null, i === 0 ? null : 'hang')
  }
  assert.ok(t.logs.some((l) => l.startsWith(`box ${bad.name}: drained (a of run `) && l.includes('2 such hangs on this box')), t.logs.join('\n'))

  const t2 = hangSetup()
  largeBox(t2)
  largeBox(t2)
  await t2.runs.pool.reconcile()
  hangShards(t2, () => true)
  const a2 = await t2.ask()
  assert.ok('run' in a2, JSON.stringify(a2))
  const r2 = await runToEnd(t2, a2.run, 20_000)
  assert.equal(r2.code, 1)
  assert.match(r2.receipt, /no output for 0.4s \(a hang\)\), and again on \S+ \(no output for 0.4s \(a hang\)\): it may be the tests, not the boxes/)
  assert.ok(t2.runs.pool.boxes().every((b) => b.infraFails === 0), 'no box charged')
  assert.ok(t2.logs.some((l) => /a hung on \S+ and again on another box: likely the tests; no box charged/.test(l)), t2.logs.join('\n'))
})

test('hang: a cancel after the silence kill never runs the shard again', async () => {
  const t = hangSetup()
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  let execs = 0
  const seen = new Set<string>()
  t.boat.onCommand = (id, cmd, o) => {
    if (!cmd.includes('cib-wrap.sh" ') || cmd.includes('--kill')) return undefined
    execs++
    seen.add(id)
    o.onData?.('started\n')
    return new Promise<number>((res) => o.signal?.addEventListener('abort', () => {
      // the cancel lands while the killed exec returns
      if (execs === 1) t.runs.cancel(t.runs.status().runs[0].id, 'cancelled by the caller')
      res(143)
    }, { once: true }))
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run, 20_000)
  assert.notEqual(r.code, 0)
  assert.equal(execs, 1, 'no second run of the shard')
  assert.ok(t.runs.pool.boxes().every((b) => b.infraFails === 0))
})

test('steal: a box under high CPU steal gets no new shards until its sample clears, even when it is the only free box', async () => {
  const t = setup({ shards: [{ name: 'a', units: 2, args: ['x'] }], cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })
  const hot = largeBox(t)
  await t.runs.pool.reconcile()
  fakeShards(t, () => ({ text: `passed\n${stealLine(1)}`, code: 0 }))
  t.runs.steal.record(hot.name, { pct: 25, ticks: 4000, t: Date.now(), src: 'probe' }, t.mc.boat.speed)
  assert.equal(t.runs.stealHigh(hot.name), true)
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const made = t.runs.status().runs.find((x) => x.id === a.run)!.shards[0].box
  assert.notEqual(made, hot.name, 'a new box, not the box under steal')
  await runToEnd(t, a.run)
  // a newer sample below stealClearPct: the box is placed again (the new box is kept off)
  t.runs.steal.record(hot.name, { pct: 2, ticks: 4000, t: Date.now() + 1, src: 'probe' }, t.mc.boat.speed)
  assert.equal(t.runs.stealHigh(hot.name), false)
  t.runs.drainBox(made, 'test: keep it off')
  const b = await t.ask()
  assert.ok('run' in b, JSON.stringify(b))
  assert.equal(t.runs.status().runs.find((x) => x.id === b.run)!.shards[0].box, hot.name)
  await runToEnd(t, b.run)
})

// ---- pause (CLI v1, #65): Boat boxes

test('pause: a claim waiting for the box gives up at once and is placed again through the box rules (never a paused box)', async () => {
  const { t, learn } = qsetup({ hold: 3 })
  largeBox(t)
  largeBox(t, 'stopped')
  await t.runs.pool.reconcile()
  learn(3)
  const one = await t.ask()
  assert.ok('run' in one, JSON.stringify(one))
  const busy = t.runs.pool.boxes().find((b) => b.state === 'busy')!.name
  const stopped = t.runs.pool.boxes().find((b) => b.state === 'stopped')!.name
  const two = await t.ask()
  assert.ok('run' in two, JSON.stringify(two))
  assert.ok(t.logs.some((l) => l.includes(`${busy} (wait, about`)), t.logs.join('\n'))
  // the stopped box first (a wait that gives up would resume it), then the box the shard waits for
  assert.ok(!('error' in t.runs.pauseBox(stopped, null, 'keep it')))
  const p = t.runs.pauseBox(busy, null, 'OS updates')
  assert.ok(!('error' in p) && p.view.shown === 'paused', JSON.stringify(p))
  assert.ok(t.logs.some((l) => l.includes(`on ${busy}: gave up (box ${busy} is paused)`)), t.logs.join('\n'))
  const r2 = await runToEnd(t, two.run, 30_000)
  assert.equal(r2.code, 0, r2.out + r2.receipt)
  assert.equal((await runToEnd(t, one.run)).code, 0, 'the shard on the paused box finishes')
  // run two got a new box: neither paused one
  const created = t.runs.pool.boxes().map((b) => b.name).filter((n) => n !== busy && n !== stopped)
  assert.equal(created.length, 1, t.logs.join('\n'))
  assert.ok(t.logs.some((l) => new RegExp(`a on ${created[0]} slot 0 \\(created\\) after a \\d+s wait`).test(l)), t.logs.join('\n'))
  // both paused boxes are still there, not deleted, and still paused
  assert.deepEqual([t.runs.pool.d.db.box(busy)?.state, t.runs.pool.d.db.box(stopped)?.state], ['idle', 'stopped'])
  assert.ok(t.runs.flags.pause(busy) && t.runs.flags.pause(stopped))
  // a pause again with no reason (to set an end) keeps the reason; a new reason replaces it
  const until = Date.now() + 3_600_000
  assert.ok(!('error' in t.runs.pauseBox(busy, until, null)))
  assert.deepEqual([t.runs.flags.pause(busy)?.reason, t.runs.flags.pause(busy)?.until], ['OS updates', until])
  assert.ok(!('error' in t.runs.pauseBox(busy, null, 'disk swap')))
  assert.equal(t.runs.flags.pause(busy)?.reason, 'disk swap')
})

test('pause: a paused Boat box counts toward maxBoxes and is never deleted (make room, stoppedDeleteHours, evict); not in the warm target', async () => {
  const t = setup({ cfg: (c) => { c.boat.maxBoxes = 2 } })
  t.boat.addBox(boxName('tb', 'other', 'default'), 'stopped')
  t.boat.addBox(boxName('tb', 'other', 'default'), 'ready')
  await t.runs.pool.reconcile()
  const [a, b] = t.runs.pool.boxes().map((x) => x.name)
  for (const n of [a, b]) assert.ok(!('error' in t.runs.pauseBox(n, null, 'kept')))
  assert.equal(t.runs.pool.liveCount(), 2, 'paused boxes count')
  // at maxBoxes with only paused boxes of another environment: no room, nothing deleted
  const ask = await t.ask()
  assert.ok('why' in ask, JSON.stringify(ask))
  await t.runs.idle()
  assert.deepEqual(t.runs.pool.boxes().map((x) => x.name).sort(), [a, b].sort())
  assert.ok(t.logs.some((l) => /at maxBoxes \(2\) and every other box is busy/.test(l)), t.logs.join('\n'))
  assert.equal(t.runs.pool.evict(a, 'test'), false)
  // not in the warm target: no pool lists it past its target
  t.runs.activity.run(t.work, 'me/app', 'other', Date.now())
  assert.ok(t.runs.warmPlan().every((w) => !w.pastTarget.includes(b)))
  // the sweep days later: the idle one stops as usual, neither is deleted for its time stopped
  t.runs.pool.d.now = () => Date.now() + 30 * 86_400_000
  await t.runs.pool.sweep()
  await t.runs.pool.sweep()
  t.runs.pool.d.now = Date.now
  assert.deepEqual(t.runs.pool.boxes().map((x) => x.state), ['stopped', 'stopped'])
  // resumed: the next ask makes room again
  for (const n of [a, b]) t.runs.resumeBox(n)
  const again = await t.ask()
  assert.ok('run' in again, JSON.stringify(again))
  await runToEnd(t, again.run)
  assert.ok(!t.runs.pool.boxes().some((x) => x.name === a || x.name === b), 'room made from the resumed boxes')
})

test('box reset <box>: a quarantined Boat box comes back as stopped; another box\'s quarantine stays', async () => {
  const t = setup()
  poolBox(t, 'stopped')
  poolBox(t, 'stopped')
  await t.runs.pool.reconcile()
  const [a, b] = t.runs.pool.boxes().map((x) => x.name)
  for (const n of [a, b]) t.runs.pool.setState(n, 'quarantined', { reason: 'test', infraFails: 3, holdUntil: Date.now() + 60_000 })
  assert.deepEqual(t.runs.resetBox(a), { box: a, cleared: ['quarantine', 'fail counts', 'hold'] })
  assert.deepEqual([t.runs.pool.d.db.box(a)!.state, t.runs.pool.d.db.box(a)!.infraFails, t.runs.pool.d.db.box(a)!.holdUntil], ['stopped', 0, null])
  assert.equal(t.runs.pool.d.db.box(b)!.state, 'quarantined')
  assert.deepEqual(t.runs.resetBox(a), { box: a, cleared: [] })
})

test('pause and the old box drain: a drain still deletes a paused Boat box once free (the old behavior); undrain leaves the pause', async () => {
  const t = setup()
  poolBox(t)
  poolBox(t)
  await t.runs.pool.reconcile()
  const [a, b] = t.runs.pool.boxes().map((x) => x.name)
  t.runs.pauseBox(a, null, 'look')
  assert.deepEqual(t.runs.drainBox(a, 'bad disk'), { box: a, state: 'idle', deleted: true })
  // busy, paused and drained: kept until free; undrain (old) removes the drain only, so the pause keeps it then
  t.runs.pool.setState(b, 'busy')
  t.runs.pauseBox(b, null, 'look')
  assert.deepEqual(t.runs.drainBox(b, 'x'), { box: b, state: 'busy', deleted: false })
  assert.ok(!('error' in t.runs.undrainBox(b)))
  t.runs.pool.setState(b, 'idle')
  t.runs.dropDrained()
  assert.equal(t.runs.pool.evict(b, 'make room'), false)
  assert.deepEqual(t.runs.pool.boxes().map((x) => x.name), [b])
  assert.equal(t.runs.boxesView().boxes[0].view.shown, 'paused')
})

// ---- maxSec after a box fault, and the totals of a cut shard (#94)

test('maxSec (#94): a shard run again after a hang gets its time on the faulted box back; the cut names the time given back', async () => {
  const t = setup({ shards: [{ name: 'a', units: 2, args: ['x'] }], silentSec: 0.4, maxSec: 5, cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })
  largeBox(t)
  largeBox(t)
  await t.runs.pool.reconcile()
  // the first box prints a line every 0.2 s for about 3 s, then hangs (killed at about 3.4 s); the second runs 2.5 s and
  // passes. maxSec 5: the rerun ends past 5 s from the start, but inside 5 s plus the first box's 3 s
  let hot: string | null = null
  t.boat.onCommand = (id, cmd, o) => {
    if (cmd.includes('cib-wrap.sh" --kill')) return { code: 0, out: '' }
    if (!cmd.includes('cib-wrap.sh" ')) return undefined
    const first = (hot ??= id) === id
    return new Promise<number>((res) => {
      let n = 0
      const tick = setInterval(() => {
        if (first && n++ >= 15) return clearInterval(tick)
        o.onData?.('working\n')
      }, 200)
      if (!first) setTimeout(() => (clearInterval(tick), o.onData?.(`passed\n${stealLine(1)}`), res(0)), 2500)
      o.signal?.addEventListener('abort', () => (clearInterval(tick), res(143)), { once: true })
    })
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run, 30_000)
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, new RegExp(`running the shard again on \\S+ \\(its [34]s on \\S+ do not count toward the suite's maxSec\\)`))
  assert.doesNotMatch(r.receipt, /maxSec/)
})

test('maxSec (#94): a shard cut at maxSec prints the totals of the test files that finished before the cut', async () => {
  const t = setup({ shards: [{ name: 'a', units: 2, args: ['x'] }], maxSec: 1, cfg: (c) => { c.boat.packing = true; c.boat.sizes = ['large'] } })
  largeBox(t)
  await t.runs.pool.reconcile()
  // vitest's line per file, then the shard runs on (no totals line) until the cut
  t.boat.onCommand = (_id, cmd, o) => {
    if (cmd.includes('cib-wrap.sh" --kill')) return { code: 0, out: '' }
    if (!cmd.includes('cib-wrap.sh" ')) return undefined
    o.onData?.(' \x1b[32m✓\x1b[39m |shared| src/a.int.test.ts (4 tests | 1 skipped) 240ms\n')
    o.onData?.(' ❯ |shared| src/b.int.test.ts (3 tests | 1 failed) 5268ms\n     × a case 5259ms\n')
    return new Promise<number>((res) => o.signal?.addEventListener('abort', () => res(143), { once: true }))
  }
  const a = await t.ask()
  assert.ok('run' in a, JSON.stringify(a))
  const r = await runToEnd(t, a.run, 20_000)
  assert.equal(r.code, 1, r.out + r.receipt)
  const said = "over the suite's maxSec \\(1s\\): 2 test file\\(s\\) finished before the cut: 1 failed, 5 passed, 1 skipped; failed in: src/b.int.test.ts"
  assert.match(r.out, new RegExp(`test-broker: ${said}`))
  assert.match(r.receipt, new RegExp(said))
})

// ---- a cold box (#95)

test('cold box (#95): a failed shard with a timeout on a box woken up for it gets a note (still a test failure); on a running box it does not', async () => {
  for (const state of ['stopped', 'ready']) {
    const t = faultSetup(['x'])
    const b = largeBox(t, state)
    await t.runs.pool.reconcile()
    fakeShards(t, () => ({ text: ` × the bit agrees 5259ms\nError: Test timed out in 5000ms.\n${stealLine(1)}`, code: 1 }))
    const a = await t.ask()
    assert.ok('run' in a, JSON.stringify(a))
    const r = await runToEnd(t, a.run, 20_000)
    assert.equal(r.code, 1, r.out + r.receipt)
    const note = new RegExp(`test-broker: note: box ${b.name} was woken up for this shard \\(resumed from stopped\\), so its disk was still loading and tests ran slower; the timeout in its output \\(Error: Test timed out in 5000ms\\.\\) may be the cold box, not the code under test`)
    if (state === 'stopped') {
      assert.match(r.out, note)
      assert.match(r.receipt, new RegExp(`box ${b.name} was woken up for this shard \\(cold disk\\): the timeout may be the box`))
      assert.doesNotMatch(r.receipt, /ran again/, 'not a box fault: the shard does not run again')
    } else {
      assert.doesNotMatch(r.out, /woken up/)
      assert.doesNotMatch(r.receipt, /woken up/)
    }
  }
})
