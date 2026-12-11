// `server reload` (spec §7.2): the plan (each key class, the restart-only keys, Boat off), the swap under serial() in
// one step, a test per component that holds config, and the ssh hosts (added, removed while a shard runs and a claim
// waits, host changed while busy, re-added while removing, shrunk below its use, mode off and on). Fake ssh and
// FakeBoat, temp state dirs: never the live server.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoatRuns } from '../../src/tb/boat-side.ts'
import { Broker } from '../../src/tb/broker.ts'
import { MACHINE_DEFAULTS, MachineConfigError, type MachineConfig, type SshHostConfig } from '../../src/tb/machine-config.ts'
import { parseRepoConfig, type RepoConfig } from '../../src/tb/repo-config.ts'
import { planReload, reload } from '../../src/tb/reload.ts'
import type { BoatState } from '../../src/tb/providers.ts'
import type { RunEvent } from '../../src/tb/server.ts'
import { FakeBoat } from '../fake-boat.ts'
import { failBoat } from '../fail-boat.ts'
import { makeFakeSsh } from '../fake-ssh.ts'
import { makeOrigin, tmp, until } from '../harness.ts'

const base = (): MachineConfig => structuredClone(MACHINE_DEFAULTS)
/** Boat on; Boat off by the config; Boat off with no CLI (auto) */
const ON: BoatState = { on: true, setting: 'auto', why: null, cause: null, keptRows: 0 }
const OFF: BoatState = { on: false, setting: 'off', why: 'boat.enabled is false', cause: 'config', keptRows: 0 }
const MISSING: BoatState = { on: false, setting: 'auto', why: 'no boat CLI on the PATH (boatBin: boat)', cause: 'missing', keptRows: 0 }

// ---- the plan

test('plan: a key that applies is a change line; nothing else is reported', () => {
  const a = base()
  const b = base()
  b.boat.maxBoxes = a.boat.maxBoxes + 4
  b.budgetFactor = 0.5
  b.steer.mode = 'advise'
  b.boat.owners = ['me', 'you']
  b.boat.infraExitCodes = { 'me/app': [90, 91] }
  const p = planReload(a, b, ON)
  assert.deepEqual(p.restartNeeded, [])
  assert.deepEqual(p.changes.sort(), [
    `boat.maxBoxes ${a.boat.maxBoxes} → ${a.boat.maxBoxes + 4}`,
    'boat.infraExitCodes {} → {"me/app":[90,91]}',
    `boat.owners ${JSON.stringify(a.boat.owners)} → ["me","you"]`,
    `budgetFactor ${a.budgetFactor} → 0.5`,
    `steer.mode ${a.steer.mode} → advise`,
  ].sort())
  assert.equal(p.use.boat.maxBoxes, a.boat.maxBoxes + 4)
  assert.deepEqual(planReload(a, base(), ON), { use: a, changes: [], restartNeeded: [] })
})

test('plan: restart-only keys are reported and kept as they are; the rest still applies', () => {
  const a = base()
  a.boat.maxBoxes = 12
  const b = base()
  Object.assign(b, { boatBin: '/opt/boat' })
  b.boat.hostId = 'other'
  b.boat.packing = !a.boat.packing
  b.boat.maxBoxes = 0
  b.ssh.sshBin = '/x/ssh'
  b.ssh.scpBin = '/x/scp'
  b.keepDays = a.keepDays + 1
  const p = planReload(a, b, ON)
  assert.deepEqual(p.restartNeeded.sort(), ['boat.hostId', 'boat.maxBoxes', 'boat.packing', 'boatBin', 'ssh.scpBin', 'ssh.sshBin'])
  for (const k of ['boatBin'] as const) assert.equal(p.use[k], a[k])
  assert.deepEqual([p.use.boat.hostId, p.use.boat.packing, p.use.boat.maxBoxes, p.use.ssh.sshBin, p.use.ssh.scpBin], [a.boat.hostId, a.boat.packing, 12, a.ssh.sshBin, a.ssh.scpBin])
  assert.deepEqual(p.changes, [`keepDays ${a.keepDays} → ${a.keepDays + 1}`])
  // maxBoxes from 0 to more: the Boat side on, a restart
  const off = base()
  off.boat.maxBoxes = 0
  const on = base()
  on.boat.maxBoxes = 4
  assert.deepEqual(planReload(off, on, OFF).restartNeeded, ['boat.maxBoxes'])
  // between two values above 0: applies
  const more = structuredClone(a)
  more.boat.maxBoxes = 16
  assert.deepEqual(planReload(a, more, ON), { use: more, changes: ['boat.maxBoxes 12 → 16'], restartNeeded: [] })
})

test('plan: Boat off (#72): ssh changes apply; Boat-only keys apply with no effect; shared keys apply', () => {
  const a = base()
  a.boat.enabled = false
  const b = structuredClone(a)
  b.ssh.mode = 'on'
  b.ssh.hosts = [{ name: 'h1', host: 'h1', cpus: 8, memGb: 14 }]
  b.ssh.minFreeGb = 3
  b.budgetFactor = 0.6
  b.boat.idleStopMin = 20
  b.boat.sizes = ['small']
  b.boat.silentSec = 900
  const p = planReload(a, b, OFF)
  assert.deepEqual(p.restartNeeded, [])
  assert.deepEqual(p.use, b, 'every key in the config in use')
  assert.deepEqual(p.changes.sort(), [
    `boat.idleStopMin ${a.boat.idleStopMin} → 20 (no effect: Boat is off)`,
    `boat.silentSec ${a.boat.silentSec} → 900`,
    `boat.sizes ${JSON.stringify(a.boat.sizes)} → ["small"] (no effect: Boat is off)`,
    `budgetFactor ${a.budgetFactor} → 0.6`,
    'ssh host h1 added (h1, 8 CPUs, 14 GB, 1 slot(s))',
    `ssh.minFreeGb ${a.ssh.minFreeGb} → 3`,
    'ssh.mode off → on',
  ].sort())
  // with Boat on: the same keys, no note
  const q = planReload(base(), { ...structuredClone(b), boat: { ...b.boat, enabled: 'auto' } }, ON)
  assert.ok(q.changes.includes(`boat.idleStopMin ${a.boat.idleStopMin} → 20`), q.changes.join('\n'))
  // Boat off since the start (no CLI, auto): a Boat-only change waits for a restart, and says so
  const m = planReload(base(), { ...base(), boat: { ...base().boat, owners: ['me'] } }, MISSING)
  assert.deepEqual(m.restartNeeded, ['boat (off since the start: no boat CLI on the PATH (boatBin: boat))'])
  assert.deepEqual(m.changes, [`boat.owners ${JSON.stringify(a.boat.owners)} → ["me"] (no effect: Boat is off)`])
  // a shared key only: nothing waits
  assert.deepEqual(planReload(base(), { ...base(), boat: { ...base().boat, silentSec: 900 } }, MISSING).restartNeeded, [])
})

test('plan: Boat on or off is restart-only: boat.enabled (any change), maxBoxes 0 or more; both kept as in use', () => {
  const on = base()
  for (const [next, keys] of [
    [{ enabled: false }, ['boat.enabled']],
    [{ enabled: true }, ['boat.enabled']],
    [{ maxBoxes: 0 }, ['boat.maxBoxes']],
    [{ enabled: false, maxBoxes: 0 }, ['boat.enabled', 'boat.maxBoxes']],
  ] as const) {
    const n = base()
    Object.assign(n.boat, next)
    const p = planReload(on, n, ON)
    assert.deepEqual(p.restartNeeded.sort(), [...keys], JSON.stringify(next))
    assert.deepEqual([p.use.boat.enabled, p.use.boat.maxBoxes], [on.boat.enabled, on.boat.maxBoxes])
    assert.deepEqual(p.changes, [])
  }
  // off → on
  const off = base()
  off.boat.enabled = false
  off.boat.maxBoxes = 0
  const n = base()
  n.boat.enabled = true
  n.boat.maxBoxes = 4
  const p = planReload(off, n, OFF)
  assert.deepEqual(p.restartNeeded.sort(), ['boat.enabled', 'boat.maxBoxes'])
  assert.deepEqual([p.use.boat.enabled, p.use.boat.maxBoxes], [false, 0])
  // off stays off (enabled false): maxBoxes 0 → 4 applies, with no effect
  const o2 = structuredClone(off)
  o2.boat.maxBoxes = 4
  assert.deepEqual(planReload(off, o2, OFF), { use: o2, changes: ['boat.maxBoxes 0 → 4 (no effect: Boat is off)'], restartNeeded: [] })
})

test('plan: ssh host lines: added, removed, host or user changed, other fields; mode off removes every host', () => {
  const a = base()
  a.ssh.mode = 'on'
  a.ssh.hosts = [{ name: 'h1', host: 'h1', cpus: 8, memGb: 14 }, { name: 'h2', host: 'h2', cpus: 8, memGb: 14 }, { name: 'h3', host: 'h3', cpus: 8, memGb: 14 }]
  const b = structuredClone(a)
  b.ssh.hosts = [{ name: 'h1', host: 'h1', user: 'tb', cpus: 8, memGb: 14 }, { name: 'h2', host: 'h2', cpus: 4, memGb: 14, slots: 2 }, { name: 'h4', host: 'h4', cpus: 2, memGb: 3 }]
  assert.deepEqual(planReload(a, b, ON).changes, [
    'ssh host h1: h1 → tb@h1 (the new host takes shards once the old one is free)',
    'ssh host h2: cpus 8 → 4',
    'ssh host h2: slots unset → 2',
    'ssh host h4 added (h4, 2 CPUs, 3 GB, 1 slot(s))',
    'ssh host h3 removed (it goes once no shard of ours is on it)',
  ])
  const off = structuredClone(a)
  off.ssh.mode = 'off'
  assert.deepEqual(planReload(a, off, ON).changes, ['ssh.mode on → off', ...['h1', 'h2', 'h3'].map((h) => `ssh host ${h} removed (it goes once no shard of ours is on it)`)])
})

// ---- the broker

const deferred = <T>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

function broker(o: { repoOf?: () => Promise<string>; cfg?: MachineConfig; boat?: BoatRuns } = {}) {
  const dir = tmp('tb-reload-b-')
  const repoCfg = parseRepoConfig({ suites: { unit: { local: { cpus: 4 } } } }, dir)
  const b = new Broker({
    cfg: o.cfg ?? base(), stateDir: dir, box: () => ({ nproc: 8, load1: 0, memAvailGb: 30 }), loadConfig: () => repoCfg,
    repoOf: o.repoOf ?? (async () => 'me/app'), log: () => {}, ...(o.boat ? { boat: o.boat } : {}),
  })
  return b
}

test('broker: reads the config through one field; an ask reads it once, at its start, across its awaits', async () => {
  const cfg = base()
  cfg.budgetFactor = 1
  cfg.steer.mode = 'off'
  const gate = deferred<string>()
  const b = broker({ cfg, repoOf: () => gate.promise })
  const ask = b.ask({ root: '/w', suite: 'unit', flags: {}, pid: 1 }, 'c1')
  // a reload while the ask waits: budget 0.25 (2 of 8 CPUs) would make it busy
  const next = structuredClone(cfg)
  next.budgetFactor = 0.25
  const r = await reload({ broker: b, boat: null, load: () => next, log: () => {} })
  assert.deepEqual(r, { ok: true, changes: ['budgetFactor 1 → 0.25'], restartNeeded: [], errors: [] })
  assert.deepEqual(b.cfg, next)
  gate.resolve('me/app')
  const a = await ask
  assert.equal(a.decision, 'local', JSON.stringify(a))
  // the next ask reads the new config
  assert.equal((await b.ask({ root: '/w', suite: 'unit', flags: {}, pid: 1 }, 'c2')).decision, 'busy')
  b.release('c1')
  assert.equal(b.boxView().freeCpus, 2, 'a quarter of 8 CPUs')
})

test('a config that does not parse changes nothing: ok false, the error, logged', async () => {
  const cfg = base()
  const b = broker({ cfg })
  const logs: string[] = []
  const r = await reload({ broker: b, boat: null, load: () => { throw new MachineConfigError('config.json: budgetFactor: must be a number from 0.05 to 1') }, log: (m) => logs.push(m), via: 'SIGHUP' })
  assert.deepEqual(r, { ok: false, changes: [], restartNeeded: [], errors: ['config.json: budgetFactor: must be a number from 0.05 to 1'] })
  assert.equal(b.cfg, cfg)
  assert.deepEqual(logs, ['reload (SIGHUP): failed: config.json: budgetFactor: must be a number from 0.05 to 1; nothing changed'])
})

test('a throw while applying (#78): the Boat side goes back to the config in use, the broker never sees the new one; ok false, logged', async () => {
  const cfg = base()
  const b = broker({ cfg })
  const next = structuredClone(cfg)
  next.budgetFactor = 0.3
  const seen: MachineConfig[] = []
  const target = {
    exclusive: <T>(fn: () => T) => Promise.resolve(fn()),
    reconfigure: (c: MachineConfig) => {
      seen.push(c)
      if (seen.length === 1) throw new Error('boom')
    },
  }
  const logs: string[] = []
  const r = await reload({ broker: b, boat: target, load: () => next, log: (m) => logs.push(m) })
  assert.deepEqual(r, { ok: false, changes: [], restartNeeded: [], errors: ['applying the config failed: boom'] })
  assert.equal(b.cfg, cfg, 'the broker keeps the config in use')
  assert.deepEqual(seen.map((c) => c.budgetFactor), [0.3, cfg.budgetFactor])
  assert.equal(seen[1], cfg, 'the Boat side is put back on the very config in use')
  assert.deepEqual(logs, ['reload: failed while applying it: boom; the config in use stays'])
  // putting it back fails too: said, with what to do
  const always = { exclusive: target.exclusive, reconfigure: () => { throw new Error('boom') } }
  const r2 = await reload({ broker: b, boat: always, load: () => next, log: () => {} })
  assert.deepEqual(r2.errors, ['applying the config failed: boom; putting the old config back failed too (boom): restart the server'])
  assert.equal(b.cfg, cfg)
})

// ---- the Boat side, with ssh hosts

// the run path of ssh.test.ts, with `hold <name>`: the shard runs until the test writes ~/release-<name> on the host
const REMOTE = `#!/usr/bin/env bash
set -u
c="$HOME/cib/repos/me__app"
w="$HOME/cib/$CIB_SLOT/me__app"
echo "on=\${FAKE_SSH_HOST:-boat} slot=$CIB_SLOT cpuset=\${CIB_CPUSET:-}"
[ -d "$c/.git" ] || { echo "no clone"; exit 90; }
if [ -n "$CIB_BUNDLE" ]; then git -C "$c" fetch -q "$CIB_BUNDLE" "+refs/cib/snap:refs/cib/slot-$CIB_SLOT" || exit 91; fi
[ -d "$w" ] || git -C "$c" worktree add -q --detach "$w" "$CIB_SHA" || exit 92
echo "running $2 \${3:-}"
case "$2" in
  hold) while [ ! -e "$HOME/release-$3" ]; do sleep 0.05; done ;;
  holdexit) while [ ! -e "$HOME/release-$3" ]; do sleep 0.05; done; exit "$4" ;;
esac
exit 0
`

type Shard = { name: string; units?: number; args: string[] }

async function setup(o: { hosts?: SshHostConfig[]; mode?: 'off' | 'trial' | 'on'; cfg?: (c: MachineConfig) => void; boatOff?: boolean } = {}) {
  const root = tmp('tb-reload-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  mkdirSync(join(work, '.test-broker'))
  writeFileSync(join(work, '.test-broker', 'remote.sh'), REMOTE)
  execFileSync('git', ['-C', work, 'add', '-A'])
  execFileSync('git', ['-C', work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'remote'])
  execFileSync('git', ['-C', work, 'push', '-q', 'origin', 'HEAD:main'])
  const repoCfg = (shards: Shard[]): RepoConfig => parseRepoConfig({ boat: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, boat: { shards } } } }, work)
  const ssh = makeFakeSsh(join(root, 'ssh'))
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(ssh.root, 'hostbin', 'git'), `#!/usr/bin/env bash\nGIT_ALLOW_PROTOCOL=file exec ${realGit} "$@"\n`)
  chmodSync(join(ssh.root, 'hostbin', 'git'), 0o755)
  const mc = base()
  mc.boat.owners = ['me']
  mc.boat.hostId = 'h1'
  mc.ssh = { ...mc.ssh, mode: o.mode ?? 'on', minFreeGb: 0, sshBin: ssh.ssh, scpBin: ssh.scp, hosts: o.hosts ?? [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }] }
  o.cfg?.(mc)
  const boat = new FakeBoat()
  boat.envs['tbx-h1-shared'] = { version: 1, injects: [] }
  const logs: string[] = []
  // Boat off (#72): a Boat that fails any call, and a repo gate that fails the test
  const fail = failBoat()
  const gateCalls: string[] = []
  const runs = new BoatRuns({
    cfg: mc, stateDir: join(root, 'state'), boat: o.boatOff ? fail.boat : boat, log: (m) => logs.push(m),
    isPrivate: async (r) => (o.boatOff && gateCalls.push(r), true), ...(o.boatOff ? { boatOff: 'boat.enabled is false' } : {}),
  })
  const b = new Broker({ cfg: mc, stateDir: join(root, 'state'), log: () => {}, boat: runs })
  await runs.startSsh()
  /** start a run; `done` resolves at its end */
  const start = async (shards: Shard[] = [{ name: 'a', units: 1, args: ['ok'] }]) => {
    const cfg = repoCfg(shards)
    const a = await runs.tryRun({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [], owner: 'c1' })
    assert.ok('run' in a, JSON.stringify(a))
    const ev: RunEvent[] = []
    runs.follow(a.run, (e) => ev.push(e))
    const out = () => ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
    const done = (async () => {
      await until(() => ev.some((e) => e.t === 'done'), 'the run to end', 60_000)
      const d = ev.find((e) => e.t === 'done')!
      return { code: d.t === 'done' ? d.code : -1, out: out(), receipt: d.t === 'done' ? d.receipt : '' }
    })()
    return { id: a.run, out, done }
  }
  /** a run whose shard holds its host until release(name), then exits `code` */
  const hold = async (name: string, code?: number) => {
    const r = await start([{ name: 'a', units: 1, args: code == null ? ['hold', name] : ['holdexit', name, String(code)] }])
    await until(() => r.out().includes(`running hold${code == null ? '' : 'exit'} ${name}`), `shard ${name} to run`, 60_000)
    return r
  }
  const release = (host: string, name: string) => writeFileSync(join(ssh.home(host), `release-${name}`), '')
  /** reload to the config `edit` makes of the one in use */
  const reloadWith = (edit: (c: MachineConfig) => void) => {
    const next = structuredClone(b.cfg)
    edit(next)
    return reload({ broker: b, boat: runs, load: () => next, log: (m) => logs.push(m) })
  }
  const shown = (box: string) => runs.boxesView().boxes.find((x) => x.name === box)?.view.shown
  const killAlls = (host: string) => ssh.calls().filter((c) => c[0] === 'ssh' && c.includes(host) && c.at(-1)!.includes('cib/[0-9]*')).length
  return { root, ssh, boat, runs, broker: b, logs, start, hold, release, reloadWith, shown, killAlls, mc, fail, gateCalls }
}

test('the swap waits for the reservation queue, then the broker, the Boat side, the pool and the ssh hosts change together', async () => {
  const t = await setup()
  const held = deferred<void>()
  // a placement halfway: the queue is busy
  void (t.runs as unknown as { serial: (fn: () => Promise<void>) => Promise<void> }).serial(() => held.promise)
  const p = t.reloadWith((c) => {
    c.boat.maxBoxes = 21
    c.budgetFactor = 0.3
    c.ssh.hosts[0].cpus = 8
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(t.broker.cfg.budgetFactor, t.mc.budgetFactor, 'nothing swapped while a placement is halfway')
  assert.equal(t.runs.pool.d.resource.maxBoxes, t.mc.boat.maxBoxes)
  held.resolve()
  const r = await p
  assert.ok(r.ok)
  assert.equal(t.broker.cfg.budgetFactor, 0.3)
  const d = (t.runs as unknown as { d: { cfg: MachineConfig } }).d
  assert.equal(d.cfg, t.broker.cfg, 'one config object for the broker and the Boat side')
  assert.equal(t.runs.pool.d.resource.maxBoxes, 21)
  assert.equal((t.runs.pool as unknown as { maxBoxes: number }).maxBoxes, 21)
  assert.equal(t.runs.ssh.cfg, d.cfg.ssh)
  assert.equal(t.runs.ssh.cap('ssh-h1')!.units, 4)
  assert.match(t.logs.join('\n'), /reload: boat\.maxBoxes \d+ → 21\n[^]*reload: done \(3 change\(s\)\)/)
})

test('BoatRuns reads its config through d.cfg: boat.owners after a reload', async () => {
  const t = await setup()
  assert.equal(await t.runs.gate('me/app'), null)
  await t.reloadWith((c) => (c.boat.owners = ['you']))
  assert.match((await t.runs.gate('me/app'))!, /owner me is not in boat\.owners/)
})

test('BoatPool reads d.cfg and resource.maxBoxes: the new idle stop, starts reserve and box cap', async () => {
  const t = await setup()
  await t.reloadWith((c) => {
    c.boat.idleStopMin = 7
    c.boat.startsReserve = 9
    c.boat.maxBoxes = 3
  })
  const pc = t.runs.pool.d.cfg
  assert.deepEqual([pc.pool.idleStopSec, pc.startsReserve, t.runs.pool.d.resource.maxBoxes, t.runs.pool.d.resource.id], [420, 9, 3, 'boat'])
  // the pool's idle stop: a box idle 8 min is stopped at the next sweep
  t.boat.boxes.push({ id: 'b1', name: 'tbx-h1-shared-default-aaaaaa', state: 'running', size: 'default', environment: 'tbx-h1-shared' } as never)
  t.runs.pool.d.db.insertBox({ name: 'tbx-h1-shared-default-aaaaaa', boatId: 'b1', env: 'tbx-h1-shared', size: 'default', state: 'idle', since: Date.now() - 8 * 60_000, lastRepo: null, lastUsed: Date.now() - 8 * 60_000, infraFails: 0, reason: null, createdAt: Date.now(), pubRepo: null })
  await t.runs.pool.sweep()
  await t.runs.idle()
  assert.notEqual(t.runs.pool.d.db.box('tbx-h1-shared-default-aaaaaa')!.state, 'idle')
})

test('OutagePause reads the Boat side\'s config: outageFails after a reload', async () => {
  const t = await setup({ cfg: (c) => (c.boat.outageFails = 0) })
  t.runs.outage.failed('b1', 'x')
  t.runs.outage.failed('b2', 'x')
  assert.equal(t.runs.outage.check(), null)
  await t.reloadWith((c) => (c.boat.outageFails = 2))
  t.runs.outage.failed('b1', 'x')
  t.runs.outage.failed('b2', 'x')
  assert.match(t.runs.outage.check()!, /Boat paused until/)
})

test('a run that started keeps the config it started with; a later run takes the new one', async () => {
  const t = await setup()
  const r = await t.hold('a')
  const runOf = (id: string) => (t.runs as unknown as { runs: Map<string, { cfg: MachineConfig }> }).runs.get(id)!
  const was = runOf(r.id).cfg
  await t.reloadWith((c) => (c.boat.startDeadlineSec = 77))
  assert.equal(runOf(r.id).cfg, was)
  assert.notEqual(was.boat.startDeadlineSec, 77)
  t.release('h1', 'a')
  assert.equal((await r.done).code, 0)
  const r2 = await t.start()
  assert.equal(runOf(r2.id).cfg.boat.startDeadlineSec, 77)
  await r2.done
})

test('ssh host added: a row (idle) and a connection; cleaned before its first shard', async () => {
  const t = await setup()
  assert.equal(t.killAlls('h2'), 0)
  const r = await t.reloadWith((c) => c.ssh.hosts.push({ name: 'h2', host: 'h2', cpus: 4, memGb: 8 }))
  assert.deepEqual(r.changes, ['ssh host h2 added (h2, 4 CPUs, 8 GB, 1 slot(s))'])
  assert.equal(t.runs.pool.d.db.box('ssh-h2')!.state, 'idle')
  await t.runs.idle()
  assert.equal(t.killAlls('h2'), 1, 'the slots of the new host were cleaned')
  // h1 busy: the next run's shard goes to h2
  const a = await t.hold('x')
  const b = await t.start()
  assert.match((await b.done).out, /on=h2/)
  t.release('h1', 'x')
  await a.done
})

test('Boat off (#72): no provider at the start; a reload adds a host (live, no restart) and a run uses it; Boat-only keys apply with no effect; Boat on is restart-only; no Boat call, no gate call', async () => {
  const t = await setup({ boatOff: true, mode: 'off', cfg: (c) => (c.boat.enabled = false) })
  assert.equal(t.runs.hasProviders(), false)
  const cfg = parseRepoConfig({ boat: { remoteScript: '.test-broker/remote.sh' }, suites: { all: { local: { cpus: 2 }, boat: { shards: [{ name: 'a', units: 1, args: ['ok'] }] } } } }, t.root)
  assert.deepEqual(await t.runs.tryRun({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [], owner: 'c1' }), { why: 'Boat is not set up on this machine' })
  // ssh on with a host, and a Boat-only key: both in one reload
  let r = await t.reloadWith((c) => {
    c.ssh.mode = 'on'
    c.boat.idleStopMin = 33
  })
  assert.deepEqual(r.restartNeeded, [])
  assert.deepEqual(r.changes.sort(), ['boat.idleStopMin 15 → 33 (no effect: Boat is off)', 'ssh host h1 added (h1, 4 CPUs, 8 GB, 1 slot(s))', 'ssh.mode off → on'])
  assert.equal(t.runs.hasProviders(), true)
  assert.equal(t.broker.cfg.boat.idleStopMin, 33, 'kept in the config in use')
  // the new host's slots are cleaned before its first shard
  await t.runs.idle()
  const run = await t.start()
  const d = await run.done
  assert.equal(d.code, 0, d.out + d.receipt)
  assert.match(d.out, /on=h1/)
  // Boat on by a reload: restart-only, the config in use keeps it off
  r = await t.reloadWith((c) => (c.boat.enabled = true))
  assert.deepEqual([r.restartNeeded, r.changes], [['boat.enabled'], []])
  assert.equal(t.broker.cfg.boat.enabled, false)
  // a host's cpus: applies
  r = await t.reloadWith((c) => (c.ssh.hosts[0].cpus = 2))
  assert.deepEqual([r.restartNeeded, r.changes], [[], ['ssh host h1: cpus 4 → 2']])
  await t.runs.stop()
  await t.runs.idle()
  assert.deepEqual([t.fail.calls, t.gateCalls], [[], []])
})

test('ssh host removed with a shard running and a claim waiting: no new shard, the claim gives up at once, the old connection serves the shard; then it goes', async () => {
  const t = await setup()
  const r = await t.hold('a')
  // a claim waiting for the host (a test's own: today's claims are on Boat boxes; the rule covers every box)
  const ins = t.runs as unknown as { claims: Map<string, unknown>; giveUp: unknown }
  const gave = deferred<number | null>()
  ins.claims.set('ssh-h1', { box: 'ssh-h1', units: 1, memMb: 0, holder: 'pending-wait-1/z', etaSec: 5, startCost: 30, limitSec: 60, only: { allow: () => true }, slot: null, done: false, timer: null, promise: gave.promise, resolve: gave.resolve })
  const res = await t.reloadWith((c) => (c.ssh.hosts = []))
  assert.deepEqual(res.changes, ['ssh host h1 removed (it goes once no shard of ours is on it)'])
  assert.equal(await gave.promise, null, 'the claim gave up at once')
  assert.match(t.logs.join('\n'), /wait pending-wait-1\/z on ssh-h1: gave up \(box ssh-h1 is removing\)/)
  assert.equal(t.shown('ssh-h1'), 'removing')
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.out[0], { kind: 'removing', by: 'you', why: 'removed from the config: it goes once no shard of ours is on it', until: null })
  // no new shard on it (ssh.mode on with no host: the run goes to Boat)
  const b = await t.start()
  assert.match((await b.done).out, /on=boat/)
  // still busy: the sweep keeps it
  assert.deepEqual(t.runs.sshFinish(), [])
  assert.ok(t.runs.pool.d.db.box('ssh-h1'))
  t.release('h1', 'a')
  const d = await r.done
  assert.equal(d.code, 0, d.out + d.receipt)
  assert.match(d.out, /on=h1/)
  await t.runs.idle()
  assert.equal(t.killAlls('h1'), 1, 'only the cleanup at start: never a kill-all while the shard ran')
  assert.deepEqual(t.runs.sshFinish(), ['ssh-h1'])
  assert.equal(t.runs.pool.d.db.box('ssh-h1'), null)
  assert.match(t.logs.join('\n'), /box ssh-h1: removed \(no shard of ours on it; taken out of the config by a reload\)/)
  await assert.rejects(t.runs.probeBox('h1').then((x) => ('error' in x ? Promise.reject(new Error(x.error)) : x)), /no box h1/)
})

test('ssh host whose host changed while busy: the old connection serves the shard; the new host is cleaned and used only once the old one is free', async () => {
  const t = await setup()
  const r = await t.hold('a')
  const k0 = t.killAlls('h1')
  const res = await t.reloadWith((c) => (c.ssh.hosts[0].host = 'h1b'))
  assert.deepEqual(res.changes, ['ssh host h1: h1 → h1b (the new host takes shards once the old one is free)'])
  assert.equal(t.shown('ssh-h1'), 'removing')
  assert.match(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.out[0].why!, /host changed to h1b/)
  // until it is free: no new shard there
  const b = await t.start()
  assert.match((await b.done).out, /on=boat/)
  assert.deepEqual(t.runs.sshFinish(), [])
  assert.equal(t.killAlls('h1b'), 0, 'the new host is not touched while the old one is busy')
  t.release('h1', 'a')
  const d = await r.done
  assert.match(d.out, /on=h1 /)
  await t.runs.idle()
  assert.equal(t.killAlls('h1'), k0, 'never a kill-all on the old host while a shard of ours was there')
  assert.deepEqual(t.runs.sshFinish(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.killAlls('h1b'), 1, 'the new host cleaned before its first shard')
  assert.equal(t.shown('ssh-h1'), 'idle')
  const c = await t.start()
  assert.match((await c.done).out, /on=h1b/)
})

test('ssh host re-added while removing: the removal is cancelled with the same host; a new host makes it a change', async () => {
  const t = await setup()
  const r = await t.hold('a')
  await t.reloadWith((c) => (c.ssh.hosts = []))
  assert.equal(t.shown('ssh-h1'), 'removing')
  await t.reloadWith((c) => (c.ssh.hosts = [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }]))
  assert.equal(t.shown('ssh-h1'), 'busy')
  // removed, then back under another host: it waits for the old one to be free
  await t.reloadWith((c) => (c.ssh.hosts = []))
  await t.reloadWith((c) => (c.ssh.hosts = [{ name: 'h1', host: 'h1c', cpus: 4, memGb: 8 }]))
  assert.match(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.out[0].why!, /host changed to h1c/)
  // and back to the old host: cancelled again
  await t.reloadWith((c) => (c.ssh.hosts = [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }]))
  assert.equal(t.shown('ssh-h1'), 'busy')
  t.release('h1', 'a')
  await r.done
  await t.runs.idle()
  assert.deepEqual(t.runs.sshFinish(), [])
  const c = await t.start()
  assert.match((await c.done).out, /on=h1 /)
})

test('ssh host other fields: the next placement uses them; a host that shrank below its use takes no shard until it fits', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }] })
  const a = await t.hold('a')
  const b = await t.hold('b')
  assert.match(b.out(), /slot=1/)
  t.release('h1', 'a')
  await a.done
  // 2 CPUs now: one unit, and unit 1 is still in use by b
  const res = await t.reloadWith((c) => (c.ssh.hosts[0].cpus = 2))
  assert.deepEqual(res.changes, ['ssh host h1: cpus 4 → 2'])
  assert.equal(t.runs.ssh.cap('ssh-h1')!.units, 1)
  const c = await t.start()
  assert.match((await c.done).out, /on=boat/)
  t.release('h1', 'b')
  await b.done
  await t.runs.idle()
  const d = await t.start()
  const out = (await d.done).out
  assert.match(out, /on=h1 slot=0 cpuset=0-1/)
  // units kept while in use; the view shows the new size
  assert.equal(t.runs.boxesView().boxes.find((x) => x.name === 'ssh-h1')!.units, 1)
})

test('ssh.mode off → on: every listed host added; → off: every host removing; back on: cancelled', async () => {
  const t = await setup({ mode: 'off' })
  assert.equal(t.runs.pool.d.db.box('ssh-h1'), null)
  let r = await t.reloadWith((c) => (c.ssh.mode = 'on'))
  assert.deepEqual(r.changes, ['ssh.mode off → on', 'ssh host h1 added (h1, 4 CPUs, 8 GB, 1 slot(s))'])
  await t.runs.idle()
  const a = await t.hold('a')
  r = await t.reloadWith((c) => (c.ssh.mode = 'off'))
  assert.equal(t.shown('ssh-h1'), 'removing')
  r = await t.reloadWith((c) => (c.ssh.mode = 'on'))
  assert.equal(t.shown('ssh-h1'), 'busy')
  await t.reloadWith((c) => (c.ssh.mode = 'off'))
  t.release('h1', 'a')
  await a.done
  await t.runs.idle()
  assert.deepEqual(t.runs.sshFinish(), ['ssh-h1'])
  assert.equal(t.runs.pool.boxes().length, 0)
})

test('restart-only keys through a reload: reported, kept; the new ssh connections keep the ssh and scp in use', async () => {
  const t = await setup()
  const r = await t.reloadWith((c) => {
    c.ssh.sshBin = '/nonexistent/ssh'
    c.boat.packing = true
    c.ssh.hosts.push({ name: 'h2', host: 'h2', cpus: 4, memGb: 8 })
  })
  assert.deepEqual(r.restartNeeded.sort(), ['boat.packing', 'ssh.sshBin'])
  assert.equal(t.runs.ssh.cfg.sshBin, t.ssh.ssh)
  assert.equal(t.broker.cfg.boat.packing, false)
  assert.match(t.logs.join('\n'), /reload: done \(1 change\(s\); restart needed for: (boat\.packing, ssh\.sshBin|ssh\.sshBin, boat\.packing)\)/)
  await t.runs.idle()
  assert.equal(t.killAlls('h2'), 1, 'h2 reached with the ssh in use')
})

test('boxView: removing is out by you, after a pause and before quarantined and down; usable says no; no recheck', async () => {
  const { boxView, recheckUsable, usable } = await import('../../src/tb/boxstate.ts')
  const row = { name: 'ssh-h1', size: 'ssh', state: 'quarantined' as const, reason: 'faults' }
  const ctx = (o: { drain?: boolean; removing?: boolean; down?: boolean }) => ({
    flags: { drain: () => (o.drain ? { at: 0, by: 'operator' as const, reason: 'mine' } : null) },
    down: { get: () => (o.down ? { since: 0, why: 'no answer' } : undefined) },
    removing: { get: () => (o.removing ? { why: 'removed from the config' } : undefined) },
    now: 0,
  })
  assert.deepEqual(boxView(row, ctx({ removing: true, down: true })).out.map((x) => [x.kind, x.by]), [['removing', 'you'], ['quarantined', 'broker'], ['down', 'broker']])
  assert.equal(boxView(row, ctx({ removing: true, drain: true })).shown, 'paused')
  assert.equal(boxView({ ...row, state: 'idle' }, ctx({ removing: true })).shown, 'removing')
  assert.equal(usable({ ...row, state: 'idle' }, ctx({ removing: true })), false)
  assert.equal(recheckUsable(row, ctx({ removing: true })), false)
  assert.equal(recheckUsable(row, ctx({})), true)
  // no removing in the context (an older server's box, the client's view): as before
  const { removing: _r, ...old } = ctx({})
  assert.equal(usable({ ...row, state: 'idle' }, old), true)
})

test('a run that started uses its own infraExitCodes: a code the reload made an infra code still fails the run, the host not charged', async () => {
  const t = await setup()
  const r = await t.hold('a', 93)
  await t.reloadWith((c) => (c.boat.infraExitCodes = { 'me/app': [93] }))
  t.release('h1', 'a')
  const d = await r.done
  assert.notEqual(d.code, 0)
  assert.match(d.receipt, /FAIL a .*ssh:h1 slot 0 .*exit 93/)
  assert.doesNotMatch(d.receipt, /box fault|ran again/)
  assert.equal(t.runs.pool.d.db.box('ssh-h1')!.infraFails, 0, 'not an infra code for this run: the host is not charged')
  assert.deepEqual((t.runs as unknown as { d: { cfg: MachineConfig } }).d.cfg.boat.infraExitCodes, { 'me/app': [93] })
})

test('a host renamed by a reload (the same host and user): no slot cleanup on the machine while the old row\'s shard runs; the new row is cleaned once the old one is free', async () => {
  const t = await setup()
  const r = await t.hold('a')
  const k0 = t.killAlls('h1')
  const res = await t.reloadWith((c) => (c.ssh.hosts = [{ name: 'h2', host: 'h1', cpus: 4, memGb: 8 }]))
  assert.deepEqual(res.changes, ['ssh host h2 added (h1, 4 CPUs, 8 GB, 1 slot(s))', 'ssh host h1 removed (it goes once no shard of ours is on it)'])
  // (not runs.idle(): it waits for the held run too)
  await t.runs.sshCleanup()
  await t.runs.sshDownCheck()
  assert.equal(t.killAlls('h1'), k0, 'no kill-all on the shared machine while the old row has a shard there')
  // the new row takes no shard before its cleanup
  const b = await t.start()
  assert.match((await b.done).out, /on=boat/)
  t.release('h1', 'a')
  const d = await r.done
  assert.equal(d.code, 0, d.out + d.receipt)
  await t.runs.idle()
  assert.deepEqual(t.runs.sshFinish(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.killAlls('h1'), k0 + 1, 'cleaned once the old row is gone')
  const c = await t.start()
  const out = await c.done
  assert.match(out.out, /on=h1 /)
  assert.match(out.receipt, /ssh:h2 slot 0/)
})

test('machine config: one machine and login listed twice is an error naming both; another user on it is not', async () => {
  const { parseMachineConfig } = await import('../../src/tb/machine-config.ts')
  const h = (name: string, host: string, user?: string) => ({ name, host, cpus: 4, memGb: 8, ...(user ? { user } : {}) })
  assert.throws(() => parseMachineConfig({ ssh: { mode: 'on', hosts: [h('a', 'x'), h('b', 'x')] } }), (e: Error) => e instanceof MachineConfigError && /hosts\[1\]: b and a are the same host and user \(x\)/.test(e.message))
  assert.throws(() => parseMachineConfig({ ssh: { mode: 'on', hosts: [h('a', 'x', 'tb'), h('b', 'x', 'tb')] } }), /b and a are the same host and user \(tb@x\)/)
  assert.equal(parseMachineConfig({ ssh: { mode: 'on', hosts: [h('a', 'x', 'tb'), h('b', 'x')] } }).ssh.hosts.length, 2)
})

test('a host replaced by another machine starts with no speed of the old one: steal, timeouts, scores and probes cleared; runs.db samples before the swap do not count', async () => {
  const t = await setup()
  const sc = t.mc.boat.speed
  const now = Date.now()
  t.runs.steal.record('ssh-h1', { pct: 90, ticks: 10_000, t: now, src: 'probe' }, sc)
  for (const root of ['/a', '/b', '/c']) t.runs.timeouts.record('ssh-h1', root, now, sc)
  const ins = t.runs as unknown as { scores: Map<string, unknown>; probeScores: Map<string, unknown> }
  ins.scores.set('ssh-h1', { score: 3, samples: 9, last: now })
  ins.probeScores.set('ssh-h1', { score: 3, probes: 3, last: now })
  assert.ok(t.runs.steal.latest('ssh-h1', now, sc))
  await t.reloadWith((c) => (c.ssh.hosts[0].host = 'h1b'))
  await t.runs.idle()
  assert.ok(t.runs.flags.scoreFrom('ssh-h1')! >= now)
  assert.equal(t.runs.steal.latest('ssh-h1', now, sc), null)
  assert.equal(t.runs.timeouts.count('ssh-h1', now, sc).n, 0)
  assert.equal(ins.scores.has('ssh-h1'), false)
  assert.equal(ins.probeScores.has('ssh-h1'), false)
  // runs.db samples from before scoreFrom do not count: boxScores and probeScores take it (fromOf; boxspeed.test.ts and
  // probe.test.ts pin that), so the scores rebuilt after the swap start empty
  t.runs.refreshSpeed()
  assert.equal(ins.scores.has('ssh-h1'), false)
})

test('a replaced host keeps what the operator set on the name (a pause, an operator drain), not the old machine\'s automatic drain; a removed host loses its pause (#78)', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }, { name: 'h2', host: 'h2', cpus: 4, memGb: 8 }] })
  t.runs.pauseBox('h1', null, 'moving it')
  t.runs.flags.setDrain('ssh-h2', { at: 1, by: 'retire', reason: 'slow' })
  await t.reloadWith((c) => {
    c.ssh.hosts[0].host = 'h1b'
    c.ssh.hosts[1].host = 'h2b'
  })
  await t.runs.idle()
  assert.equal(t.runs.flags.pause('ssh-h1')?.reason, 'moving it', 'the pause stays on the new host')
  assert.equal(t.shown('ssh-h1'), 'paused')
  assert.match(t.logs.join('\n'), /box ssh-h1: ssh host h1 is free: replaced by the new one \(cleaned before its first shard\); still paused: test-broker box resume puts it in rotation/)
  assert.equal(t.runs.flags.drain('ssh-h2'), null, 'the old machine\'s retire drain goes')
  assert.notEqual(t.shown('ssh-h2'), 'retired')
  // an operator drain (the old box drain) is a pause in the new model: it stays too
  t.runs.drainBox('h2', 'mine')
  await t.reloadWith((c) => (c.ssh.hosts[1].host = 'h2c'))
  await t.runs.idle()
  assert.equal(t.runs.flags.drain('ssh-h2')?.by, 'operator')
  assert.equal(t.shown('ssh-h2'), 'paused')
  // removed: its pause goes with it (a host added later under the name starts with none)
  await t.reloadWith((c) => (c.ssh.hosts = c.ssh.hosts.filter((h) => h.name !== 'h1')))
  await t.runs.idle()
  assert.equal(t.runs.flags.pause('ssh-h1'), null)
  assert.equal(t.shown('ssh-h1'), undefined)
})
