// ssh hosts (#42) against a fake ssh (test/fake-ssh.ts: real bash on a per-host HOME) beside FakeBoat: the run path
// (prep, bundles, the wrapper, artifacts), placement order, slots, faults, quarantine, drains, probes, usage, status.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoatRuns } from '../../src/tb/boat-side.ts'
import { RunsDb } from '../../src/tb/runs-db.ts'
import { MACHINE_DEFAULTS, MachineConfigError, parseMachineConfig, type MachineConfig, type SshHostConfig } from '../../src/tb/machine-config.ts'
import { parseRepoConfig } from '../../src/tb/repo-config.ts'
import { hostRuns } from '../../src/tb/ssh-hosts.ts'
import { boxName } from '../../src/core/boatpool.ts'
import type { RunEvent } from '../../src/tb/server.ts'
import { boxHours, usageReport } from '../../src/tb/usage.ts'
import { FakeBoat } from '../fake-boat.ts'
import { makeFakeSsh } from '../fake-ssh.ts'
import { makeOrigin, tmp, until } from '../harness.ts'

// a remote script that works the way a real one does, with no GitHub: the wrapper seeds the clone from a bundle, the
// script fetches the run's bundle into it and checks out the commit in its slot
const REMOTE = `#!/usr/bin/env bash
set -u
c="$HOME/cib/repos/me__app"
w="$HOME/cib/$CIB_SLOT/me__app"
echo "on=\${FAKE_SSH_HOST:-boat} slot=$CIB_SLOT units=\${CIB_UNITS:-} cpuset=\${CIB_CPUSET:-} nofsync=$CIB_NOFSYNC dirty=\${CIB_DIRTY:-}"
[ -d "$c/.git" ] || { echo "no clone"; exit 90; }
if [ -n "$CIB_BUNDLE" ]; then git -C "$c" fetch -q "$CIB_BUNDLE" "+refs/cib/snap:refs/cib/slot-$CIB_SLOT" || exit 91; fi
git -C "$c" cat-file -e "$CIB_SHA^{commit}" || { echo "no commit"; exit 91; }
[ -d "$w" ] || git -C "$c" worktree add -q --detach "$w" "$CIB_SHA" || exit 92
git -C "$w" checkout -q --detach "$CIB_SHA" || exit 92
echo "checked out $(git -C "$w" rev-parse HEAD)"
[ -n "\${CIB_EXTRA_GW:-}" ] && echo "extra heads: $(git bundle list-heads "$CIB_EXTRA_GW")"
case "$2" in
  fail) mkdir -p "$w/out"; echo "dev log" > "$w/out/dev.log"; echo boom; exit 1 ;;
  lose) [ "\${FAKE_SSH_HOST:-}" = h1 ] && exit 255 ;;
  nolfs) [ "\${FAKE_SSH_HOST:-}" = h1 ] && [ "$CIB_REPO" != ok/app ] && { echo "apt install failed"; exit 91; } ;;
  broken) [ "$CIB_REPO" != ok/app ] && { echo "apt install failed"; exit 91; } ;;
  nap) sleep 3 ;;
  long) sleep 9 ;;
  github) git -C "$c" fetch -q origin 2>&1 | tail -1; echo "fetch exit \${PIPESTATUS[0]}" ;;
esac
exit 0
`

type Shard = { name: string; units?: number; memGb?: number; size?: string; args: string[] }

async function setup(o: { start?: boolean; shards?: Shard[]; hosts?: SshHostConfig[]; mode?: 'off' | 'trial' | 'on'; cfg?: (c: MachineConfig) => void; repo?: Record<string, unknown>; suite?: Record<string, unknown>; extraRepos?: unknown[]; extraUrl?: (r: string) => string; artifacts?: string[]; usage?: RunsDb; now?: () => number } = {}) {
  const root = tmp('tb-ssh-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  mkdirSync(join(work, '.test-broker'))
  writeFileSync(join(work, '.test-broker', 'remote.sh'), REMOTE)
  // committed, so the remote script is in the base: a clean tree needs no snapshot bundle
  execFileSync('git', ['-C', work, 'add', '-A'])
  execFileSync('git', ['-C', work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'remote'])
  execFileSync('git', ['-C', work, 'push', '-q', 'origin', 'HEAD:main'])
  const doc = {
    remote: { remoteScript: '.test-broker/remote.sh', ...(o.artifacts ? { artifacts: o.artifacts } : {}), ...(o.extraRepos ? { extraRepos: o.extraRepos } : {}), ...o.repo },
    suites: { all: { local: { cpus: 2 }, remote: { shards: o.shards ?? [{ name: 'a', units: 1, args: ['ok'] }], ...o.suite } } },
  }
  const cfg = parseRepoConfig(doc, work)
  const ssh = makeFakeSsh(join(root, 'ssh'))
  // the hosts have no GitHub: a git fetch over https (or ssh) fails there
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(ssh.root, 'hostbin', 'git'), `#!/usr/bin/env bash\nGIT_ALLOW_PROTOCOL=file exec ${realGit} "$@"\n`)
  chmodSync(join(ssh.root, 'hostbin', 'git'), 0o755)
  const mc = structuredClone(MACHINE_DEFAULTS)
  mc.boat.owners = ['me']
  mc.boat.hostId = 'h1'
  mc.boat.speed.probeCpuMb = 1
  mc.boat.speed.probeDiskMb = 1
  mc.ssh = { ...mc.ssh, mode: o.mode ?? 'on', minFreeGb: 0, sshBin: ssh.ssh, scpBin: ssh.scp, hosts: o.hosts ?? [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }] }
  o.cfg?.(mc)
  const boat = new FakeBoat()
  boat.envs['tbx-h1-shared'] = { version: 1, injects: [] }
  const logs: string[] = []
  const runs = new BoatRuns({ cfg: mc, stateDir: join(root, 'state'), boat, log: (m) => logs.push(m), isPrivate: async () => true, ...(o.extraUrl ? { extraUrl: o.extraUrl } : {}), ...(o.usage ? { usage: o.usage } : {}), ...(o.now ? { now: o.now } : {}) })
  const ask = () => runs.tryRun({ repo: 'me/app', cfg, suite: cfg.suites.all, args: [], owner: 'c1' })
  const run = async () => {
    const a = await ask()
    assert.ok('run' in a, JSON.stringify(a))
    const ev: RunEvent[] = []
    runs.follow(a.run, (e) => ev.push(e))
    await until(() => ev.some((e) => e.t === 'done'), 'the run to end', 60_000)
    await runs.idle()
    const done = ev.find((e) => e.t === 'done')!
    const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
    return { id: a.run, code: done.t === 'done' ? done.code : -1, receipt: done.t === 'done' ? done.receipt : '', out, ev, placed: a }
  }
  if (o.start !== false) await runs.startSsh()
  return { root, work, cfg, ssh, boat, runs, ask, run, logs, mc }
}

const row = (t: Awaited<ReturnType<typeof setup>>, name: string) => t.runs.pool.boxes().find((b) => b.name === name)

test('ssh is off by default: no host rows, no ssh call, the run goes to Boat as before', async () => {
  assert.equal(MACHINE_DEFAULTS.ssh.mode, 'off')
  assert.deepEqual(parseMachineConfig({}).ssh.hosts, [])
  const t = await setup({ mode: 'off' })
  assert.deepEqual(t.runs.pool.boxes(), [])
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.deepEqual(t.ssh.calls(), [])
  assert.ok(t.runs.pool.boxes().every((b) => !b.name.startsWith('ssh-')))
  assert.equal((t.runs.status() as { ssh: { mode: string } }).ssh.mode, 'off')
})

test('a host row from an earlier config goes when ssh.mode is off (never a Boat call for it)', async () => {
  const t = await setup()
  assert.ok(row(t, 'ssh-h1'))
  const mc = structuredClone(t.mc)
  mc.ssh.mode = 'off'
  const again = new BoatRuns({ cfg: mc, stateDir: join(t.root, 'state'), boat: t.boat, log: () => {}, isPrivate: async () => true })
  await again.startSsh()
  assert.equal(again.pool.boxes().length, 0)
  assert.ok(!t.boat.calls.some((c) => /ssh/.test(c)), t.boat.calls.join(','))
})

test('a full run on an ssh slot: slot prep, the seed and snapshot bundles, an extra repo bundle, no GitHub; usage and status say ssh', async () => {
  const gw = makeOrigin(join(tmp('tb-gw-'), 'o'), 'org/gw')
  const usage = new RunsDb(':memory:')
  const t = await setup({ usage, extraRepos: [{ name: 'gw', repo: 'org/gw', ref: gw.sha }], extraUrl: () => gw.bare, shards: [{ name: 'a', units: 1, args: ['ok'] }, { name: 'g', units: 1, args: ['github'] }], hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }] })
  // uncommitted changes: the run's code goes as a snapshot bundle
  writeFileSync(join(t.work, 'f.txt'), 'changed\n')
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.equal((r.out.match(/on=h1/g) ?? []).length, 2, r.out)
  assert.match(r.out, /dirty=1/)
  assert.match(r.out, /seeded me\/app/)
  assert.match(r.out, new RegExp(`extra heads: ${gw.sha} refs/cib/extra`))
  // an ssh host keeps fsync on, and its slot is pinned to its own CPUs
  assert.match(r.out, /nofsync=0/)
  assert.match(r.out, /units=1 cpuset=0-1/)
  assert.match(r.out, /units=1 cpuset=2-3/)
  // a fetch from origin (GitHub) fails on the host: the run never needed one
  assert.match(r.out, /transport 'https' not allowed|fetch exit [1-9]/)
  assert.match(r.receipt, /ssh:h1 slot 0/)
  const home = t.ssh.home('h1')
  assert.ok(existsSync(join(home, 'cib', 'repos', 'me__app', '.git')), 'the clone stays warm')
  assert.ok(existsSync(join(home, 'cib', 'extra', 'gw.bundle')))
  // every ssh call is BatchMode with a connect timeout, and no call went to Boat
  assert.ok(t.ssh.calls().every((c) => c.includes('BatchMode=yes') && c.includes('ConnectTimeout=20')))
  assert.ok(!t.boat.calls.some((c) => /^(create|resume|exec|list)/.test(c)), t.boat.calls.join(','))
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  // runs.db: where 'ssh', shards with their host, no Boat plan hours
  const [u] = usage.runsSince(0)
  assert.equal(u.whereRan, 'ssh')
  assert.deepEqual(u.shards!.map((s) => [s.name, s.box, s.kind, s.host]), [['a', 'ssh-h1', 'ssh', 'h1'], ['g', 'ssh-h1', 'ssh', 'h1']])
  assert.equal(u.planHours, 0)
  assert.ok(u.cpuMin! > 0)
  const rep = usageReport(usage, { days: 1, cfg: t.mc })
  const app = rep.days[0].repos.find((r) => r.repo === 'me/app')!
  assert.deepEqual(app.where, { remote: 1, local: 0, advised: 0 })
  assert.deepEqual(app.providers.map((p) => [p.id, p.runs, p.billedUnits]), [['h1', 1, null]], 'the run is on the ssh provider h1; no Boat plan hours')
  assert.equal(rep.providers.find((p) => p.id === 'h1')!.configured, true)
  const ev = usage.boxEventsSince(0)
  const now = Date.now()
  assert.ok([...(boxHours(ev, 0, now, true).values())].some((m) => (m.get('(none)') ?? m.get('me/app') ?? 0) > 0), 'the host was busy')
  assert.equal(boxHours(ev, 0, now).size, 0, 'no Boat box hours')
  // status and boxes list the host
  const st = t.runs.status() as unknown as { ssh: { mode: string; hosts: string[] }; boxes: { name: string; kind?: string; host?: string; units?: number }[]; runs: { where: { kind: string; host?: string }; shards: { kind?: string; host?: string }[] }[] }
  assert.deepEqual(st.ssh, { mode: 'on', hosts: ['h1'] })
  assert.deepEqual(st.boxes.map((b) => [b.name, b.kind, b.host, b.units]), [['ssh-h1', 'ssh', 'h1', 2]])
  assert.deepEqual(st.runs[0].shards.map((s) => [s.kind, s.host]), [['ssh', 'h1'], ['ssh', 'h1']])
  assert.deepEqual([st.runs[0].where.kind, st.runs[0].where.host], ['ssh', 'h1'], 'the live card shows ssh · h1 (#41)')
  assert.deepEqual(t.runs.boxesView().boxes.map((b) => [b.name, (b as { kind?: string }).kind]), [['ssh-h1', 'ssh']])
})

test('a failed shard on an ssh host brings its artifacts back over scp', async () => {
  const t = await setup({ artifacts: ['out'], shards: [{ name: 'a', units: 1, args: ['fail'] }] })
  const r = await t.run()
  assert.equal(r.code, 1, r.out + r.receipt)
  const f = join(t.root, 'state', 'runs', `${r.id}.artifacts`, 'a', 'out', 'dev.log')
  assert.equal(readFileSync(f, 'utf8'), 'dev log\n')
})

test('placement: ssh slots first by units, RAM and slots; what does not fit goes to Boat', async () => {
  // 4 CPUs (2 units), 8 GB, one slot (packing off): one shard there, one on Boat
  let t = await setup({ shards: [{ name: 'a', units: 1, args: ['ok'] }, { name: 'b', units: 1, args: ['ok'] }] })
  let r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.equal((r.out.match(/on=h1/g) ?? []).length, 1)
  assert.equal((r.out.match(/on=boat/g) ?? []).length, 1)
  // the ask's answer says how many started on ssh hosts (#69: the client's running line names where)
  assert.deepEqual(r.placed, { run: r.id, shards: 2, sshShards: 1 })
  // two slots: both on the host
  t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }], shards: [{ name: 'a', units: 1, args: ['ok'] }, { name: 'b', units: 1, args: ['ok'] }] })
  r = await t.run()
  assert.equal((r.out.match(/on=h1/g) ?? []).length, 2, r.out)
  assert.deepEqual(r.placed, { run: r.id, shards: 2, sshShards: 2 })
  // two slots, but RAM for one shard of 5 GB only
  t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }], shards: [{ name: 'a', units: 1, memGb: 5, args: ['ok'] }, { name: 'b', units: 1, memGb: 5, args: ['ok'] }] })
  r = await t.run()
  assert.equal((r.out.match(/on=h1/g) ?? []).length, 1, r.out)
  assert.equal((r.out.match(/on=boat/g) ?? []).length, 1, r.out)
  // with boat.packing on, a host takes as many shards as fit (slots default to its units)
  t = await setup({ cfg: (c) => { c.boat.packing = true }, shards: [{ name: 'a', units: 1, args: ['ok'] }, { name: 'b', units: 1, args: ['ok'] }] })
  r = await t.run()
  assert.equal((r.out.match(/on=h1/g) ?? []).length, 2, r.out)
  // a shard bigger than every host goes to Boat
  t = await setup({ shards: [{ name: 'a', units: 4, args: ['ok'] }] })
  r = await t.run()
  assert.match(r.out, /on=boat/)
  assert.deepEqual(r.placed, { run: r.id, shards: 1, sshShards: 0 })
})

test('trial: only a share of the runs uses the hosts; the rest run on Boat', async () => {
  const t = await setup({ mode: 'trial', cfg: (c) => { c.ssh.trialShare = 0.5 } })
  const where: string[] = []
  for (let i = 0; i < 4; i++) {
    const r = await t.run()
    assert.equal(r.code, 0, r.out)
    where.push(/on=h1/.test(r.out) ? 'ssh' : 'boat')
  }
  assert.deepEqual(where, ['boat', 'ssh', 'boat', 'ssh'])
  assert.equal((t.runs.status() as { ssh: { trialShare?: number } }).ssh.trialShare, 0.5)
})

test('opt out: a repo with boat.ssh false, or a suite with ssh false, runs on Boat only', async () => {
  let t = await setup({ repo: { ssh: false } })
  let r = await t.run()
  assert.match(r.out, /on=boat/)
  assert.ok(!t.ssh.calls().some((c) => c.at(-1)!.includes('free_gb')), 'only the cleanup at start went to the host')
  t = await setup({ suite: { ssh: false } })
  r = await t.run()
  assert.match(r.out, /on=boat/)
  assert.ok(!t.ssh.calls().some((c) => c.at(-1)!.includes('free_gb')), 'only the cleanup at start went to the host')
})

test('a lost connection (ssh exit 255) is a host fault: charged, and the shard runs again on Boat', async () => {
  const t = await setup({ shards: [{ name: 'a', units: 1, args: ['lose'] }] })
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /connection to ssh host h1 lost \(ssh exit 255\)/)
  assert.match(r.out, /on=boat/)
  assert.match(r.receipt, /ran again on .* after a box fault on ssh-h1/)
  assert.equal(row(t, 'ssh-h1')!.infraFails, 1)
  // the slot's group was killed after the lost connection
  assert.ok(t.ssh.calls().some((c) => c.at(-1)!.includes('--kill')))
})

test('a host that is down: the shard is placed again (another host first, then Boat); the run is not failed, the host not charged', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }, { name: 'h2', host: 'h2', cpus: 4, memGb: 8 }], shards: [{ name: 'a', units: 1, args: ['ok'] }] })
  // one host down: the shard goes to the other host
  t.ssh.down('h1')
  let r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h2/)
  assert.match(r.receipt, /placed again: box ssh-h1 did not start/)
  // h1 is known to be down now: not tried again. h2 goes down too: tried once, then Boat
  t.ssh.down('h2')
  r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.match(r.receipt, /placed again: box ssh-h2 did not start/)
  assert.doesNotMatch(r.receipt, /ssh-h1/)
  // down is not bad: no charge, so a reboot never quarantines a host
  assert.ok(t.runs.pool.boxes().filter((b) => b.name.startsWith('ssh-')).every((b) => b.infraFails === 0 && b.state === 'idle'))
  assert.match(t.logs.join('\n'), /box ssh-h1: ssh host down, not charged/)
})

test('a down host takes no shard and no probe until it answers; the check each minute brings it back (slots cleaned)', async () => {
  const t = await setup()
  t.ssh.down('h1')
  let r = await t.run()
  assert.match(r.out, /on=boat/)
  // still down: the next run does not even try it (no new slot prep over ssh)
  const preps = () => t.ssh.calls().filter((c) => c[0] === 'ssh' && c.at(-1)!.includes('free_gb=')).length
  const before = preps()
  r = await t.run()
  assert.match(r.out, /on=boat/)
  assert.equal(preps(), before)
  const v = t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!
  assert.ok(v.down && v.down.min >= 0, JSON.stringify(v))
  const p = await t.runs.probeBox('h1')
  assert.ok('error' in p, 'a down host is not probed')
  // the check while it is still down: nothing changes
  await t.runs.sshDownCheck()
  assert.ok(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.down)
  // it answers again: the check kills what is left in its slots and the host takes shards
  t.ssh.down('h1', false)
  const kills = () => t.ssh.calls().filter((c) => c[0] === 'ssh' && c.at(-1)!.includes('cib/[0-9]*')).length
  const k0 = kills()
  await t.runs.sshDownCheck()
  assert.equal(kills(), k0 + 1)
  assert.match(t.logs.join('\n'), /box ssh-h1: ssh host answers again after \d+ min; it takes shards again/)
  assert.equal(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.down, null)
  r = await t.run()
  assert.match(r.out, /on=h1/)
  assert.equal(row(t, 'ssh-h1')!.infraFails, 0)
})

test('a probe that cannot reach an ssh host marks it down, not charged', async () => {
  const t = await setup()
  t.ssh.down('h1')
  const p = await t.runs.probeBox('h1')
  assert.ok(!('error' in p) && p.faults.length, JSON.stringify(p))
  assert.equal(row(t, 'ssh-h1')!.infraFails, 0)
  assert.ok(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.down)
})

/** quarantine ssh-h1 now (3 charges), at the test clock */
const quarantine = (t: Awaited<ReturnType<typeof setup>>) => {
  for (let i = 0; i < 3; i++) t.runs.pool.charge('ssh-h1', 'test fault')
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
}
const MIN = 60_000

test('a quarantined ssh host is rechecked 2 min after its quarantine; a recheck that passes brings it back', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  quarantine(t)
  assert.deepEqual(t.runs.sshRecheckDue(), [])
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.recheck, { inMin: 2 })
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  const b = row(t, 'ssh-h1')!
  assert.equal(b.state, 'idle')
  assert.equal(b.infraFails, 0)
  assert.equal(b.reason, null)
  const log = t.logs.join('\n')
  assert.match(log, /box ssh-h1: back from quarantine: a recheck passed 2 min after it \(was: 3 infra failures in a row; last: test fault\)/)
  // the recheck probed the host, then killed what was left in its slots
  assert.ok(t.ssh.calls().some((c) => c.at(-1)!.includes('probe.cpu1')))
  assert.ok(t.ssh.calls().some((c) => c.at(-1)!.includes('cib/[0-9]*')))
  const r = await t.run()
  assert.match(r.out, /on=h1/)
})

test('a recheck that fails charges nothing and waits twice as long each time: 2, 4, 8, 16, 30, then every 30 min', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  quarantine(t)
  t.ssh.down('h1')
  const waits: number[] = []
  let last = clk.t
  for (let i = 0; i < 7; i++) {
    // step a minute at a time until the next recheck runs
    for (;;) {
      clk.t += MIN
      if (t.runs.sshRecheckDue().length) break
    }
    waits.push(Math.round((clk.t - last) / MIN))
    last = clk.t
    await t.runs.idle()
    assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 30, 30, 30])
  assert.equal(row(t, 'ssh-h1')!.infraFails, 3, 'a recheck never charges')
  assert.match(t.logs.join('\n'), /box ssh-h1: still quarantined: the recheck failed \(the probe exec failed \(exit 255\)\); next one in 30 min/)
  // it answers again: the next recheck brings it back
  t.ssh.down('h1', false)
  clk.t += 30 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('a drained quarantined host is never rechecked (the drain is the operator\'s)', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  quarantine(t)
  assert.ok(!('error' in t.runs.drainBox('h1', 'mine')))
  clk.t += 60 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [])
  assert.equal(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.recheck, null)
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  // undrained: rechecked at the next sweep
  assert.ok(!('error' in t.runs.undrainBox('h1')))
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
})

test('a host back from quarantine 3 times in 24 h is rechecked no more; reset brings it back and starts the count again', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  for (let i = 0; i < 3; i++) {
    quarantine(t)
    clk.t += 2 * MIN
    assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
    await t.runs.idle()
    assert.equal(row(t, 'ssh-h1')!.state, 'idle')
    clk.t += MIN
  }
  quarantine(t)
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [])
  assert.match(t.logs.join('\n'), /box ssh-h1: no more automatic rechecks: back from quarantine 3 time\(s\) in 24 h/)
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.recheck, { stopped: true })
  clk.t += 3 * 60 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [], 'stopped for this quarantine')
  assert.equal(t.runs.resetQuarantine(), 1)
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  quarantine(t)
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('a host down 3 times in 60 min (it answers a login but fails the work) is quarantined; the recheck takes over', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t })
  for (let i = 0; i < 2; i++) {
    t.runs.sshMarkDown('ssh-h1', 'slot prep exited 255')
    assert.equal(row(t, 'ssh-h1')!.infraFails, 0)
    await t.runs.sshDownCheck()
    clk.t += 10 * MIN
  }
  t.runs.sshMarkDown('ssh-h1', 'slot prep exited 255')
  const b = row(t, 'ssh-h1')!
  assert.equal(b.state, 'quarantined')
  assert.match(b.reason!, /ssh host down 3 times in 60 min/)
  assert.equal(t.runs.boxesView().boxes.find((x) => x.name === 'ssh-h1')!.down, null)
  // down marks more than 60 min apart never add up
  const u = await setup({ now: () => clk.t })
  for (let i = 0; i < 5; i++) {
    u.runs.sshMarkDown('ssh-h1', 'x')
    await u.runs.sshDownCheck()
    clk.t += 31 * MIN
  }
  assert.equal(row(u, 'ssh-h1')!.state, 'idle')
})

test('a late charge on a quarantined host keeps its quarantine time, reason and recheck schedule', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  quarantine(t)
  const since = row(t, 'ssh-h1')!.since
  clk.t += MIN
  t.runs.pool.charge('ssh-h1', 'late')
  assert.equal(row(t, 'ssh-h1')!.since, since)
  clk.t += MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('recheckFirstMin 0: no recheck; machine config checks the recheck keys', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0; c.ssh.recheckFirstMin = 0 } })
  quarantine(t)
  clk.t += 24 * 60 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [])
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  assert.deepEqual([MACHINE_DEFAULTS.ssh.recheckFirstMin, MACHINE_DEFAULTS.ssh.recheckMaxMin, MACHINE_DEFAULTS.ssh.recheckMaxReturns], [2, 30, 3])
  const c = parseMachineConfig({ ssh: { recheckFirstMin: 5, recheckMaxMin: 60, recheckMaxReturns: 0 } }).ssh
  assert.deepEqual([c.recheckFirstMin, c.recheckMaxMin, c.recheckMaxReturns], [5, 60, 0])
  assert.throws(() => parseMachineConfig({ ssh: { recheckFirstMin: 10, recheckMaxMin: 5 } }), MachineConfigError)
  assert.throws(() => parseMachineConfig({ ssh: { recheckMaxReturns: 1.5 } }), MachineConfigError)
  // only recheckFirstMin above the default cap: the cap rises to it
  assert.equal(parseMachineConfig({ ssh: { recheckFirstMin: 45 } }).ssh.recheckMaxMin, 45)
  assert.throws(() => parseMachineConfig({ ssh: { recheckFirstMin: -1 } }), MachineConfigError)
})

test('a host with too little free disk takes no shard (ssh.minFreeGb)', async () => {
  const t = await setup({ cfg: (c) => { c.ssh.minFreeGb = 1_000_000 } })
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.match(r.receipt + t.logs.join('\n'), /under ssh\.minFreeGb/)
})

test('quarantine never deletes or stops an ssh host; reset brings it back as idle', async () => {
  const t = await setup({ cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  for (let i = 0; i < 3; i++) t.runs.pool.charge('ssh-h1', 'test')
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  // the sweep (even days later) and reconcile leave it alone; maxBoxes does not count it
  await t.runs.pool.sweep()
  t.runs.pool.d.now = () => Date.now() + 30 * 86_400_000
  await t.runs.pool.sweep()
  await t.runs.pool.reconcile()
  t.runs.pool.d.now = Date.now
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  assert.equal(t.runs.pool.liveCount(), 0)
  assert.ok(!t.boat.calls.some((c) => /^(stop|delete) ssh/.test(c)), t.boat.calls.join(','))
  // a quarantined host gets no shard
  const r = await t.run()
  assert.match(r.out, /on=boat/)
  assert.equal(t.runs.resetQuarantine(), 1)
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  assert.equal(row(t, 'ssh-h1')!.infraFails, 0)
  // a host is never held (the resume hold of #46 is Boat's): a stray hold on its row is ignored
  t.runs.pool.d.db.updateBox('ssh-h1', { holdUntil: Date.now() + 3_600_000 })
  assert.equal(t.runs.pool.resumeHeld('ssh-h1'), false)
  assert.equal(t.runs.pool.evict('ssh-h1', 'test'), false)
})

test('drain: an ssh host gets no new shards and is kept; undrain brings it back', async () => {
  const t = await setup()
  const d = t.runs.drainBox('h1', 'testing')
  assert.ok(!('error' in d) && d.kept && !d.deleted, JSON.stringify(d))
  assert.ok(row(t, 'ssh-h1'))
  let r = await t.run()
  assert.match(r.out, /on=boat/)
  t.runs.dropDrained()
  assert.ok(row(t, 'ssh-h1'), 'never deleted')
  assert.ok(!('error' in t.runs.undrainBox('ssh-h1')))
  r = await t.run()
  assert.match(r.out, /on=h1/)
})

test('probe: an idle ssh host is probed over ssh and scored against the Boat size with as many CPUs', async () => {
  const usage = new RunsDb(':memory:')
  const t = await setup({ usage })
  const p = await t.runs.probeBox('h1')
  assert.ok(!('error' in p), JSON.stringify(p))
  assert.ok(!p.aborted && p.result && p.result.cpu1 != null, JSON.stringify(p))
  assert.deepEqual(p.faults, [])
  const [row0] = usage.boxProbesSince(0)
  assert.equal(row0.box, 'ssh-h1')
  // 4 CPUs: scored against default boxes, never one of their peers
  assert.equal(row0.size, 'ssh:default')
  assert.ok(t.ssh.calls().some((c) => c.at(-1)!.includes('probe.cpu1')))
})

test('Boat signed out: a run whose shards all fit on ssh hosts still runs; one that needs Boat gets the reason', async () => {
  let t = await setup()
  t.boat.signedOut = true
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h1/)
  t = await setup({ shards: [{ name: 'a', units: 1, args: ['ok'] }, { name: 'b', units: 1, args: ['ok'] }] })
  t.boat.signedOut = true
  const a = await t.ask()
  assert.ok('why' in a && /signed out/.test(a.why), JSON.stringify(a))
  // the ssh pick was given back
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('peek with ssh.mode on: the shards that fit show as ssh', async () => {
  const t = await setup()
  const p = await t.runs.peek({ repo: 'me/app', cfg: t.cfg, suite: t.cfg.suites.all, args: [] })
  assert.ok(!('why' in p), JSON.stringify(p))
  assert.deepEqual(p.shards.map((s) => [s.name, s.how, s.box]), [['a', 'ssh', 'ssh-h1']])
  // nothing was claimed
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('machine config: ssh hosts are checked (names, an ssh host never starting with a dash, mode needs hosts)', () => {
  const ok = parseMachineConfig({ ssh: { mode: 'trial', trialShare: 0.25, hosts: [{ name: 'godlike', host: 'godlike-vps', user: 'tb', cpus: 8, memGb: 16, slots: 2 }] } })
  assert.deepEqual(ok.ssh.hosts, [{ name: 'godlike', host: 'godlike-vps', user: 'tb', cpus: 8, memGb: 16, slots: 2 }])
  assert.equal(ok.ssh.mode, 'trial')
  const bad = (doc: unknown, re: RegExp) => assert.throws(() => parseMachineConfig(doc), (e: Error) => e instanceof MachineConfigError && re.test(e.message))
  bad({ ssh: { mode: 'on' } }, /needs at least one host/)
  bad({ ssh: { mode: 'maybe' } }, /must be one of off, trial, on/)
  bad({ ssh: { hosts: [{ name: 'a', host: '-oProxyCommand=x', cpus: 8, memGb: 16 }] } }, /host: must be an ssh alias/)
  bad({ ssh: { hosts: [{ name: 'A b', host: 'x', cpus: 8, memGb: 16 }] } }, /name:/)
  bad({ ssh: { hosts: [{ name: 'a', host: 'x', cpus: 8, memGb: 16 }, { name: 'a', host: 'y', cpus: 8, memGb: 16 }] } }, /named twice/)
  bad({ ssh: { hosts: [{ name: 'a', host: 'x', cpus: 8 }] } }, /memGb/)
  bad({ ssh: { other: 1 } }, /unknown key/)
  assert.throws(() => parseRepoConfig({ remote: { remoteScript: 'r.sh', ssh: 'no' }, suites: { a: { local: { cpus: 1 } } } }, '/x'), /remote\.ssh: must be true or false/)
})

test('a host with fsync: false and pin: false: shards run with fsync off and no CPUs of their own; units still place them', async () => {
  const t = await setup({ shards: [{ name: 'a', units: 1, args: ['ok'] }, { name: 'b', units: 1, args: ['ok'] }], hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2, fsync: false, pin: false }] })
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.equal((r.out.match(/on=h1/g) ?? []).length, 2, r.out)
  assert.equal((r.out.match(/nofsync=1/g) ?? []).length, 2, r.out)
  // the share is still sent (units, CPUs, RAM), with no CPU set: the wrapper does not pin the slot
  assert.equal((r.out.match(/units=1 cpuset= /g) ?? []).length, 2, r.out)
  assert.doesNotMatch(r.out, /cib-wrap: slot \d+ on CPUs/)
  assert.deepEqual([...r.receipt.matchAll(/ssh:h1 slot (\d)/g)].map((m) => m[1]).sort(), ['0', '1'])
})

test("machine config: an ssh host's fsync and pin are true or false", () => {
  const c = parseMachineConfig({ ssh: { hosts: [{ name: 'a', host: 'x', cpus: 8, memGb: 14, fsync: false, pin: false }] } })
  assert.deepEqual(c.ssh.hosts[0], { name: 'a', host: 'x', cpus: 8, memGb: 14, fsync: false, pin: false })
  assert.equal(parseMachineConfig({ ssh: { hosts: [{ name: 'a', host: 'x', cpus: 8, memGb: 14 }] } }).ssh.hosts[0].fsync, undefined)
  for (const k of ['fsync', 'pin']) assert.throws(() => parseMachineConfig({ ssh: { hosts: [{ name: 'a', host: 'x', cpus: 8, memGb: 14, [k]: 'no' }] } }), (e: Error) => e instanceof MachineConfigError && new RegExp(`${k}: must be true or false`).test(e.message))
})

test('two runs at once share a host by slots: each gets its own slot dir and CPUs', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }] })
  const [r1, r2] = await Promise.all([t.run(), t.run()])
  assert.equal(r1.code, 0, r1.out)
  assert.equal(r2.code, 0, r2.out)
  // the first run holds slot 0 until its shard ends: the second, asked at once, gets slot 1
  assert.deepEqual([r1.receipt, r2.receipt].map((x) => /ssh:h1 slot (\d)/.exec(x)?.[1]).sort(), ['0', '1'])
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  // a daemon start kills what is left in every slot of every host
  await t.runs.sshCleanup()
  assert.ok(t.ssh.calls().some((c) => c.at(-1)!.includes('cib/[0-9]*') && c.at(-1)!.includes('--kill')))
  assert.ok(!t.logs.some((l) => /cleanup at start failed/.test(l)), t.logs.join('\n'))
})

test('a daemon that does not own the socket yet never touches the hosts: no ssh call, no row synced, removed or set idle', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }] })
  // the live daemon has a shard on h1
  t.runs.pool.setState('ssh-h1', 'busy')
  const before = t.ssh.calls().length
  // a second daemon (started by mistake) with ssh off, and one with another host: built, never started
  for (const mode of ['off', 'on'] as const) {
    const mc = structuredClone(t.mc)
    mc.ssh.mode = mode
    if (mode === 'on') mc.ssh.hosts = [{ name: 'h2', host: 'h2', cpus: 4, memGb: 8 }]
    new BoatRuns({ cfg: mc, stateDir: join(t.root, 'state'), boat: t.boat, log: () => {}, isPrivate: async () => true })
  }
  assert.equal(t.ssh.calls().length, before, 'no ssh call')
  assert.deepEqual(t.runs.pool.boxes().map((b) => [b.name, b.state]), [['ssh-h1', 'busy']])
})

test('a host takes no shard (and no peek shows it) until its cleanup at start is done; a failed cleanup is tried again', async () => {
  let t = await setup({ start: false })
  // the cleanup is under way: not done yet
  const started = t.runs.startSsh()
  const p = await t.runs.peek({ repo: 'me/app', cfg: t.cfg, suite: t.cfg.suites.all, args: [] })
  assert.ok('why' in p || p.shards.every((s) => s.how !== 'ssh'), JSON.stringify(p))
  let r = await t.run()
  assert.match(r.out, /on=boat/)
  await started
  r = await t.run()
  assert.match(r.out, /on=h1/)
  // a host down at start stays out of use; the sweep's next cleanup brings it in
  t = await setup({ start: false })
  t.ssh.down('h1')
  await t.runs.startSsh()
  assert.match(t.logs.join('\n'), /cleanup at start failed/)
  r = await t.run()
  assert.match(r.out, /on=boat/)
  t.ssh.down('h1', false)
  await t.runs.sshCleanup()
  r = await t.run()
  assert.match(r.out, /on=h1/)
})

test('a slot prep with no free_gb line (df failed) takes no shard there', async () => {
  const t = await setup()
  writeFileSync(join(t.ssh.root, 'hostbin', 'df'), '#!/usr/bin/env bash\nexit 1\n')
  chmodSync(join(t.ssh.root, 'hostbin', 'df'), 0o755)
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.match(r.receipt, /no free_gb line/)
})

test('passEnv: GITHUB_TOKEN and GH_TOKEN may not be passed', () => {
  for (const n of ['GITHUB_TOKEN', 'GH_TOKEN'])
    assert.throws(() => parseRepoConfig({ remote: { remoteScript: 'r.sh', passEnv: [n] }, suites: { a: { local: { cpus: 1 } } } }, '/x'), new RegExp(`${n} may not be passed`))
})

// ---- pause, resume, reset one box, box show, and the automatic drains coming back (CLI v1, #65)

test('pause: a paused host takes no shard and no probe on the sweep, but is probed on request; --for ends it on the sweep', async () => {
  const clk = { t: Date.now() }
  const usage = new RunsDb(':memory:')
  const t = await setup({ usage, now: () => clk.t })
  const p = t.runs.pauseBox('h1', clk.t + 2 * 60 * MIN, 'OS updates')
  assert.ok(!('error' in p), JSON.stringify(p))
  assert.deepEqual([p.box, p.until, p.view.shown, p.view.out], ['ssh-h1', clk.t + 2 * 60 * MIN, 'paused', [{ kind: 'paused', by: 'you', why: 'OS updates', until: clk.t + 2 * 60 * MIN }]])
  assert.match(t.logs.join('\n'), /box ssh-h1: paused by the operator \(until .*: OS updates\); no new shards/)
  let r = await t.run()
  assert.match(r.out, /on=boat/)
  // the sweep does not probe it, and peeks do not show it
  clk.t += 10 * MIN
  assert.ok(!t.runs.probeDue().includes('ssh-h1'))
  const pk = await t.runs.peek({ repo: 'me/app', cfg: t.cfg, suite: t.cfg.suites.all, args: [] })
  assert.ok('why' in pk || pk.shards.every((s) => s.how !== 'ssh'), JSON.stringify(pk))
  // box probe works on it (a check after the updates, before resume)
  const pr = await t.runs.probeBox('h1')
  assert.ok(!('error' in pr) && !pr.aborted && pr.faults.length === 0, JSON.stringify(pr))
  assert.equal(t.runs.pool.d.db.box('ssh-h1')!.state, 'idle')
  // pausing again updates the end and the reason, and keeps since when
  const again = t.runs.pauseBox('ssh-h1', null, 'longer')
  assert.ok(!('error' in again) && again.until === null)
  assert.deepEqual(t.runs.flags.pause('ssh-h1'), { at: clk.t - 10 * MIN, until: null, reason: 'longer' })
  assert.deepEqual(t.runs.endPauses(), [], 'no end: until resumed')
  t.runs.pauseBox('ssh-h1', clk.t + 30 * MIN, null)
  clk.t += 29 * MIN
  assert.deepEqual(t.runs.endPauses(), [])
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.endPauses(), ['ssh-h1'])
  assert.match(t.logs.join('\n'), /box ssh-h1: pause ended \(paused for 41 min: longer\)/)
  assert.equal(t.runs.flags.pause('ssh-h1'), null)
  r = await t.run()
  assert.match(r.out, /on=h1/)
  // a pause in the past is refused; an unknown box is an error
  assert.match(JSON.stringify(t.runs.pauseBox('h1', clk.t - 1, null)), /in the past/)
  assert.match(JSON.stringify(t.runs.pauseBox('nope', null, null)), /no box nope/)
})

test('pause: survives a restart (box-flags.json); resume ends it, and says when there was none', async () => {
  const t = await setup()
  t.runs.pauseBox('h1', null, 'disk swap')
  const again = new BoatRuns({ cfg: t.mc, stateDir: join(t.root, 'state'), boat: t.boat, log: () => {}, isPrivate: async () => true })
  await again.startSsh()
  assert.equal(again.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.shown, 'paused')
  // the sweep's prune keeps a pause while the box exists
  again.refreshSpeed()
  assert.ok(again.flags.pause('ssh-h1'))
  const r = again.resumeBox('h1')
  assert.ok(!('error' in r) && r.was?.reason === 'disk swap', JSON.stringify(r))
  assert.deepEqual(again.resumeBox('h1'), { box: 'ssh-h1', was: null })
  // resume also ends an operator drain (the old box drain shows as paused), never an automatic one
  again.drainBox('h1', 'old way')
  const d = again.resumeBox('h1')
  assert.ok(!('error' in d) && d.was?.drain === true && d.was.reason === 'old way', JSON.stringify(d))
  again.flags.setDrain('ssh-h1', { at: 1, by: 'hang', reason: 'hung' })
  assert.deepEqual(again.resumeBox('h1'), { box: 'ssh-h1', was: null })
  assert.equal(again.flags.drain('ssh-h1')?.by, 'hang')
})

test('pause: a paused quarantined host is not rechecked; once resumed it is', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  quarantine(t)
  t.runs.pauseBox('h1', null, 'look at it')
  const v = t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!
  assert.deepEqual([v.view.shown, v.view.out.map((x) => x.kind), v.recheck], ['paused', ['paused', 'quarantined'], null])
  clk.t += 60 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [])
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  t.runs.resumeBox('h1')
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('box reset <box>: its quarantine and fail counts; an ssh host\'s down mark and recheck counts; nothing: empty; not a pause or a drain', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  assert.deepEqual(t.runs.resetBox('h1'), { box: 'ssh-h1', cleared: [] })
  t.runs.pool.charge('ssh-h1', 'one')
  assert.deepEqual(t.runs.resetBox('h1'), { box: 'ssh-h1', cleared: ['fail counts'] })
  assert.equal(row(t, 'ssh-h1')!.infraFails, 0)
  quarantine(t)
  t.runs.sshMarkDown('ssh-h1', 'no route')
  t.runs.pauseBox('h1', null, 'mine')
  t.runs.flags.setDrain('ssh-h1', { at: clk.t, by: 'hang', reason: 'hung' })
  assert.deepEqual(t.runs.resetBox('ssh-h1'), { box: 'ssh-h1', cleared: ['quarantine', 'fail counts', 'down mark'] })
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  assert.ok(t.runs.flags.pause('ssh-h1'), 'the pause stays')
  assert.equal(t.runs.flags.drain('ssh-h1')?.by, 'hang', 'the automatic drain stays')
  assert.match(t.logs.join('\n'), /box ssh-h1: reset by the operator \(quarantine, fail counts, down mark cleared\)/)
  t.runs.resumeBox('h1')
  t.runs.undrainBox('h1')
  // rechecks stopped after 3 returns: reset <box> starts them again
  for (let i = 0; i < 3; i++) {
    quarantine(t)
    clk.t += 2 * MIN
    assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
    await t.runs.idle()
    clk.t += MIN
  }
  quarantine(t)
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [])
  assert.deepEqual(t.runs.resetBox('h1'), { box: 'ssh-h1', cleared: ['quarantine', 'fail counts', 'recheck counts'] })
  quarantine(t)
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  assert.match(JSON.stringify(t.runs.resetBox('zz')), /no box zz/)
})

test('box reset <box> --drain (resetDrain, #78): an ssh host\'s automatic drain goes with its quarantine and down mark; its recheck plan goes; a pause stays', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  quarantine(t)
  t.runs.sshMarkDown('ssh-h1', 'no route')
  t.runs.flags.setDrain('ssh-h1', { at: clk.t, by: 'hang', reason: 'hung twice' })
  t.runs.pauseBox('h1', null, 'mine')
  clk.t += MIN
  assert.ok(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.out.some((o) => o.kind === 'retired'))
  const r = t.runs.resetDrain('h1')
  assert.deepEqual(r, { box: 'ssh-h1', cleared: ['quarantine', 'fail counts', 'down mark', 'hang drain'], drain: { at: clk.t - MIN, by: 'hang', reason: 'hung twice' } })
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  assert.equal(t.runs.flags.drain('ssh-h1'), null)
  assert.equal(t.runs.flags.scoreFrom('ssh-h1'), clk.t)
  assert.ok(t.runs.flags.pause('ssh-h1'), 'a pause stays: box resume ends it')
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.out.map((o) => o.kind), ['paused'])
  t.runs.resumeBox('h1')
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.view.shown, 'idle')
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.recheck, null, 'nothing left to recheck')
  assert.match(t.logs.join('\n'), /box ssh-h1: reset by the operator \(quarantine, fail counts, down mark, hang drain cleared\) \(the drain was: hung twice\)/)
})

test('box reset <box> --drain (#78): the hang and install-fault counts go too; an ssh host is cleaned (slots killed, the drain\'s repo installs reset) before its next shard', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }, { name: 'h2', host: 'h2', cpus: 4, memGb: 8 }] })
  const priv = t.runs as unknown as { hangs: Map<string, number[]>; installFaults: Map<string, number>; sshClean: Set<string> }
  priv.hangs.set('ssh-h1', [Date.now()])
  priv.installFaults.set('ssh-h1#0#me/app', 2)
  priv.installFaults.set('ssh-h2#0#me/app', 1)
  t.runs.flags.setDrain('ssh-h1', { at: Date.now(), by: 'install', reason: 'install failed twice', repo: 'me/app' })
  assert.ok(priv.sshClean.has('ssh-h1'))
  const before = t.ssh.calls().length
  const r = t.runs.resetDrain('h1')
  assert.deepEqual((r as { cleared: string[] }).cleared, ['install drain'])
  assert.equal(priv.hangs.has('ssh-h1'), false)
  assert.deepEqual([...priv.installFaults.keys()], ['ssh-h2#0#me/app'], 'only this box\'s counts')
  assert.equal(priv.sshClean.has('ssh-h1'), false, 'no shard until it is cleaned')
  await t.runs.idle()
  assert.ok(priv.sshClean.has('ssh-h1'), 'cleaned')
  const calls = t.ssh.calls().slice(before).map((c) => c.at(-1)!)
  assert.ok(calls.some((c) => c.includes('cib/[0-9]*')), 'the slots killed')
  assert.ok(calls.some((c) => c.includes('me__app') && c.includes('removed $total')), 'the repo\'s installs reset')
  assert.match(t.logs.join('\n'), /box ssh-h1: install reset of me\/app in each slot: removed 0/)
})

test('box show: the view, the row, speed, fails, the pause, the recheck plan and the last 20 events newest first', async () => {
  const clk = { t: Date.now() }
  const usage = new RunsDb(':memory:')
  const t = await setup({ usage, now: () => clk.t, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  await t.runs.probeBox('h1')
  clk.t += MIN
  quarantine(t)
  const d = t.runs.boxDetail('h1') as Record<string, any>
  assert.equal(d.box, 'ssh-h1')
  assert.deepEqual(d.view.out, [{ kind: 'quarantined', by: 'broker', why: '3 infra failures in a row; last: test fault', until: clk.t + 2 * MIN }])
  assert.deepEqual([d.row.kind, d.row.host, d.row.units, d.row.unitsUsed, d.row.memMb], ['ssh', 'h1', 2, 0, 8192])
  assert.deepEqual([d.infraFails, d.reason], [3, '3 infra failures in a row; last: test fault'])
  assert.deepEqual(d.recheck, { at: clk.t + 2 * MIN, inMin: 2, stepMin: 2 })
  const kinds = d.events.map((e: { kind: string; state?: string }) => (e.kind === 'state' ? e.state : e.kind))
  assert.equal(kinds[0], 'quarantined')
  assert.ok(d.events.some((e: { kind: string; ok?: boolean }) => e.kind === 'probe' && e.ok), JSON.stringify(d.events))
  for (let i = 0; i < 30; i++) usage.boxEvent({ t: clk.t + i, box: 'ssh-h1', size: 'ssh', state: i % 2 ? 'idle' : 'busy', repo: 'me/app' })
  const e = (t.runs.boxDetail('ssh-h1') as { events: { t: number }[] }).events
  assert.equal(e.length, 20)
  assert.equal(e[0].t, clk.t + 29)
  assert.match(JSON.stringify(t.runs.boxDetail('nope')), /no box nope/)
})

/** ssh-h1 drained by `by` now, as the broker does it */
const autoDrain = (t: Awaited<ReturnType<typeof setup>>, at: number, by: 'retire' | 'hang' | 'install', repo?: string) =>
  t.runs.flags.setDrain('ssh-h1', { at, by, reason: `test ${by}`, ...(repo ? { repo } : {}) }, { count: by !== 'retire' })

test('an automatic drain of an ssh host is rechecked like a quarantine: a hang drain comes back after a probe and the slot cleanup', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t })
  autoDrain(t, clk.t, 'hang')
  const v = t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!
  assert.deepEqual([v.view.shown, v.view.out[0].until, v.recheck], ['retired', clk.t + 2 * MIN, { inMin: 2 }])
  let r = await t.run()
  assert.match(r.out, /on=boat/)
  // the drain is never deleted (an ssh host), the recheck takes it back
  t.runs.dropDrained()
  assert.ok(row(t, 'ssh-h1'))
  t.ssh.down('h1')
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.match(t.logs.join('\n'), /box ssh-h1: still drained \(hang\): the recheck failed \(the probe exec failed \(exit 255\)\); next one in 4 min/)
  assert.equal(t.runs.flags.drain('ssh-h1')?.by, 'hang')
  t.ssh.down('h1', false)
  clk.t += 4 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.runs.flags.drain('ssh-h1'), null)
  assert.equal(t.runs.flags.scoreFrom('ssh-h1'), clk.t)
  assert.match(t.logs.join('\n'), /box ssh-h1: back from hang: a recheck passed 6 min after it \(was: test hang\)/)
  r = await t.run()
  assert.match(r.out, /on=h1/)
  // a pause or an operator drain is never rechecked
  t.runs.drainBox('h1', 'mine')
  clk.t += 60 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), [])
})

test('an install drain\'s recheck resets the drain\'s repo in every slot (another repo stays); with no repo, every repo', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t })
  const home = join(t.ssh.root, 'hosts', 'h1')
  const nm = (slot: number, repo: string) => join(home, 'cib', String(slot), repo, 'node_modules', 'x')
  for (const p of [nm(0, 'me__app'), nm(1, 'me__app'), nm(0, 'org__other')]) mkdirSync(p, { recursive: true })
  autoDrain(t, clk.t, 'install', 'me/app')
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.runs.flags.drain('ssh-h1'), null, t.logs.join('\n'))
  assert.deepEqual([existsSync(nm(0, 'me__app')), existsSync(nm(1, 'me__app')), existsSync(nm(0, 'org__other'))], [false, false, true])
  assert.match(t.logs.join('\n'), /box ssh-h1: recheck: install reset of me\/app in each slot: removed 2/)
  assert.match(t.logs.join('\n'), /box ssh-h1: back from install: a recheck passed 2 min after it/)
  // a drain from before the repo was kept: every repo
  autoDrain(t, clk.t, 'install')
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(existsSync(nm(0, 'org__other')), false)
  assert.match(t.logs.join('\n'), /install reset of every repo in each slot: removed 1/)
})

test('an install fault drain keeps its repo', async () => {
  const t = await setup()
  // the drain the second incomplete install makes (boat-side installFault) carries the repo
  const src = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'tb', 'boat-side.ts'), 'utf8')
  assert.match(src, /this\.flags\.setDrain\(s\.box, \{ at: this\.d\.now\(\), by: 'install', reason, repo \}\)/)
  t.runs.flags.setDrain('ssh-h1', { at: 1, by: 'install', reason: 'x', repo: 'me/app' })
  const again = new BoatRuns({ cfg: t.mc, stateDir: join(t.root, 'state'), boat: t.boat, log: () => {}, isPrivate: async () => true })
  assert.equal(again.flags.drain('ssh-h1')?.repo, 'me/app')
})

test('retire of an ssh host: not counted in maxRetirePerDay; its recheck needs a probe that is not slow (steal here); back, its slow mark cleared', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, cfg: (c) => { c.boat.speed.maxRetirePerDay = 0; c.boat.speed.stealMinTicks = 1e12 } })
  const steal = (pct: number) => t.runs.steal.record('ssh-h1', { pct, ticks: 1e13, t: clk.t, src: 'probe' }, t.mc.boat.speed)
  steal(40)
  t.runs.refreshSpeed()
  assert.equal(t.runs.isSlow('ssh-h1'), true)
  clk.t += 121 * MIN
  steal(40)
  t.runs.refreshSpeed()
  assert.equal(t.runs.flags.drain('ssh-h1')?.by, 'retire', t.logs.join('\n'))
  assert.equal(t.runs.boxesView().retiredToday, 0, 'an ssh host\'s retire does not count')
  assert.match(t.logs.join('\n'), /box ssh-h1: drained \(slow .*\); an ssh host: kept, and rechecked from 2 min on/)
  // the recheck at 2 min: the steal sample (2 min old) is still high
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.runs.flags.drain('ssh-h1')?.by, 'retire')
  assert.match(t.logs.join('\n'), /box ssh-h1: still drained \(retire\): the recheck failed \(CPU steal 40% \(probe, 2 min ago; needs below 8%\)\); next one in 4 min/)
  // once the sample is older than stealAgeMin (60), a recheck passes
  let n = 0
  while (t.runs.flags.drain('ssh-h1') && n++ < 200) {
    clk.t += MIN
    if (t.runs.sshRecheckDue().length) await t.runs.idle()
  }
  assert.equal(t.runs.flags.drain('ssh-h1'), null)
  assert.match(t.logs.join('\n'), /box ssh-h1: back from retire: a recheck passed \d+ min after it \(was: slow /)
  assert.equal(t.runs.flags.slowSince('ssh-h1'), null)
  assert.equal(t.runs.isSlow('ssh-h1'), false)
  assert.equal(t.runs.flags.scoreFrom('ssh-h1'), clk.t)
  const r = await t.run()
  assert.match(r.out, /on=h1/)
})

test('retire recheck: a probe score at or above clearAt against its Boat peers keeps the drain; a fast one brings it back; scoreFrom drops old probes', async () => {
  const clk = { t: Date.now() }
  const usage = new RunsDb(':memory:')
  // no steal sample from the real machine the fake host runs on
  const t = await setup({ usage, now: () => clk.t, cfg: (c) => { c.boat.speed.stealMinTicks = 1e12 } })
  // two Boat peers of the host's size (4 CPUs: default) that probe far faster than any real probe
  const peer = (box: string, secs: number, at: number) => usage.boxProbe({ t: at, box, size: 'default', secs: 1, cpu1: secs, cpuN: secs, write: secs, read: secs, repoSecs: null, repoMb: null, freeGb: 50, memMb: 1000, ioSome: 0, load1: 0, ok: true, faults: [] })
  for (const b of ['p1', 'p2']) for (let i = 0; i < 3; i++) peer(b, 0.00001, clk.t - 10 * MIN + i)
  autoDrain(t, clk.t, 'retire')
  clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.runs.flags.drain('ssh-h1')?.by, 'retire')
  assert.match(t.logs.join('\n'), /still drained \(retire\): the recheck failed \(probe score \d+(\.\d+)?x \(needs below 1\.25x\)\)/)
  // the peers are slow now: the host's next probe is fast against them
  for (const b of ['p1', 'p2']) for (let i = 0; i < 3; i++) peer(b, 1000, clk.t + i)
  clk.t += 4 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h1'])
  await t.runs.idle()
  assert.equal(t.runs.flags.drain('ssh-h1'), null, t.logs.join('\n'))
  // its probe score counts only probes from its return on: none yet
  assert.equal(t.runs.flags.scoreFrom('ssh-h1'), clk.t)
  assert.equal(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.probe, null)
})

// ---- a repo's infra exit codes block a host for that repo only (#100)

/** a run of the suite for another repo (the same checkout and config) */
async function runAs(t: Awaited<ReturnType<typeof setup>>, repo: string) {
  const a = await t.runs.tryRun({ repo, cfg: t.cfg, suite: t.cfg.suites.all, args: [], owner: 'c1' })
  assert.ok('run' in a, JSON.stringify(a))
  const ev: RunEvent[] = []
  t.runs.follow(a.run, (e) => ev.push(e))
  await until(() => ev.some((e) => e.t === 'done'), 'the run to end', 60_000)
  await t.runs.idle()
  const done = ev.find((e) => e.t === 'done')!
  return { code: done.t === 'done' ? done.code : -1, receipt: done.t === 'done' ? done.receipt : '', out: ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('') }
}

test('infra exit codes (#100): 3 in a row of one repo block the host for that repo only; other repos still use it; box reset clears the block', async () => {
  const t = await setup({ shards: [{ name: 'a', units: 1, args: ['nolfs'] }], repo: { infraExitCodes: [91] }, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  for (let i = 0; i < 3; i++) {
    const r = await t.run()
    // each time: the host fails for this repo, and the shard passes on Boat
    assert.equal(r.code, 0, r.out + r.receipt)
    assert.match(r.out, /exit 91 is an infra code of this repo: the box failed for this repo/)
    assert.match(r.receipt, /ran again on .* after a box fault on ssh-h1: exit 91/)
  }
  const h = row(t, 'ssh-h1')!
  assert.deepEqual([h.state, h.infraFails], ['idle', 0], 'never charged to the host itself')
  assert.match(t.logs.join('\n'), /box ssh-h1: blocked for me\/app: 3 infra failures in a row; last: exit 91 \(an infra code of me\/app\)\. Other repos still use it/)
  // the next run of the repo goes to Boat at once
  const r4 = await t.run()
  assert.equal(r4.code, 0, r4.out + r4.receipt)
  assert.doesNotMatch(r4.out, /on=h1/)
  assert.match(r4.out, /on=boat/)
  // another repo still runs on the host
  const other = await runAs(t, 'ok/app')
  assert.equal(other.code, 0, other.out + other.receipt)
  assert.match(other.out, /on=h1/)
  // the views say so
  const d = t.runs.boxDetail('h1') as { repos: { repo: string; fails: number; blockedAt: number | null; endsMin: number | null }[] }
  assert.deepEqual(d.repos.map((m) => [m.repo, m.fails, m.blockedAt != null]), [['me/app', 3, true]])
  assert.ok(d.repos[0].endsMin! > 23 * 60)
  assert.deepEqual(t.runs.boxesView().boxes.find((b) => b.name === 'ssh-h1')!.blocked, ['me/app'])
  // box reset ends the block
  assert.deepEqual(t.runs.resetBox('h1'), { box: 'ssh-h1', cleared: ['repo blocks'] })
  assert.equal(t.runs.repoBlock('ssh-h1', 'me/app'), null)
})

test('infra exit codes (#100): a pass of another repo does not clear a repo\'s count; a block ends after 24 h', async () => {
  const clk = { t: Date.now() }
  const t = await setup({ now: () => clk.t, shards: [{ name: 'a', units: 1, args: ['nolfs'] }], repo: { infraExitCodes: [91] }, cfg: (c) => { c.boat.infraFailWindowSec = 0 } })
  for (let i = 0; i < 3; i++) {
    assert.equal((await t.run()).code, 0)
    // a pass of another repo on the host between them
    if (i < 2) assert.match((await runAs(t, 'ok/app')).out, /on=h1/)
  }
  assert.ok(t.runs.repoBlock('ssh-h1', 'me/app'), 'blocked: the other repo\'s passes did not clear its count')
  clk.t += 24 * 3_600_000 + 1000
  assert.equal(t.runs.repoBlock('ssh-h1', 'me/app'), null)
  assert.match(t.logs.join('\n'), /box ssh-h1: no longer blocked for me\/app: the block ended after 24 h/)
})

test('infra exit codes (#100): a host blocked for 2 repos is quarantined (the host, not the repos)', async () => {
  const t = await setup({ shards: [{ name: 'a', units: 1, args: ['nolfs'] }], repo: { infraExitCodes: [91] }, cfg: (c) => { c.boat.infraFailWindowSec = 0; c.boat.owners = ['me', 'two'] } })
  for (const repo of ['me/app', 'two/app']) for (let i = 0; i < 3; i++) { const r = await runAs(t, repo); assert.equal(r.code, 0, repo + i + r.out + r.receipt) }
  const h = row(t, 'ssh-h1')!
  assert.equal(h.state, 'quarantined')
  assert.match(h.reason ?? '', /blocked for 2 repos \(me\/app, two\/app\): the host, not the repos/)
})

test('infra exit codes (#100): a repo broken on every host blocks them for itself only: never quarantined, other repos still use them', async () => {
  const t = await setup({ shards: [{ name: 'a', units: 1, args: ['broken'] }], repo: { infraExitCodes: [91] }, hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }, { name: 'h2', host: 'h2', cpus: 4, memGb: 8 }], cfg: (c) => { c.boat.infraFailWindowSec = 0; c.boat.owners = ['me', 'ok'] } })
  for (let i = 0; i < 4; i++) assert.notEqual((await t.run()).code, 0)
  for (const h of ['ssh-h1', 'ssh-h2']) {
    assert.notEqual(row(t, h)!.state, 'quarantined', h)
    assert.equal(row(t, h)!.infraFails, 0, h)
    assert.ok(t.runs.repoBlock(h, 'me/app'), `${h} blocked for me/app`)
  }
  const other = await runAs(t, 'ok/app')
  assert.equal(other.code, 0, other.out + other.receipt)
  assert.match(other.out, /on=h[12]/)
})

test('infra exit codes (#100): a host left idle with 2 blocks (a restart before its shard left) is quarantined at the next placement', async () => {
  const t = await setup({ repo: { infraExitCodes: [91] } })
  const now = Date.now()
  for (const r of ['a/app', 'b/app']) t.runs.flags.setRepoMark('ssh-h1', r, { fails: 3, at: now, reason: 'exit 91', blockedAt: now })
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  const r = await t.run()
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.equal(row(t, 'ssh-h1')!.state, 'quarantined')
  assert.match(row(t, 'ssh-h1')!.reason ?? '', /blocked for 2 repos \(a\/app, b\/app\): the host, not the repos/)
})

// ---- CPU steal while a shard runs on a Boat box (#99)

/** Every host unit is held at the ask, so the shard starts on Boat; `free()` gives the host back. On Boat box n (0: the
 *  first) the shard runs until it is killed or `boatRun(n)` ends it, and each steal check answers the next of `steal(n)`
 *  (%; the last one repeats). `checks`: how many checks were answered per box. */
async function stealSetup(o: { steal: number[]; silentSec?: number; cfg?: (c: MachineConfig) => void; boatRun?: (n: number, checks: () => number) => Promise<{ text: string; code: number }> | null }) {
  const usage = new RunsDb(':memory:')
  const t = await setup({ usage, cfg: (c) => { c.boat.speed.stealCheckSec = 0.03; o.cfg?.(c) } })
  if (o.silentSec) t.cfg.suites.all.boat!.silentSec = o.silentSec
  const inner = t.runs as unknown as { occupy(box: string, slot: number, units: number, who: string | null, memMb?: number): void; occ: Map<string, unknown> }
  t.runs.pool.setState('ssh-h1', 'busy')
  inner.occupy('ssh-h1', 0, 2, 'other/x', 1024)
  const free = () => {
    inner.occupy('ssh-h1', 0, 2, null)
    t.runs.pool.release('ssh-h1', 'me/app')
  }
  const ids: string[] = []
  const checks: number[] = []
  const reads = { n: 0 }
  /** box → ends the script that runs there */
  const running = new Map<string, (code: number) => void>()
  const ticks = new Map<string, { busy: number; steal: number }>()
  t.boat.onCommand = (id, cmd, x) => {
    if (cmd.includes('cib-ticks')) {
      reads.n++
      const n = ids.indexOf(id)
      const k = ticks.get(id) ?? { busy: 1000, steal: 0 }
      if (ticks.has(id)) {
        const pct = o.steal[Math.min(checks[n], o.steal.length - 1)]
        k.steal += pct * 10
        k.busy += 1000 - pct * 10
        checks[n]++
      }
      ticks.set(id, k)
      return { code: 0, out: `cib-ticks ${k.busy} ${k.steal}\n` }
    }
    if (/cib-wrap\.sh" --(kill|stop)/.test(cmd)) {
      // as the wrapper: it stops a running script and prints its steal; --stop also says whether it did
      const end = running.get(id)
      running.delete(id)
      end?.(143)
      const said = !cmd.includes('--stop') ? '' : end ? 'cib-wrap: stopped\n' : 'cib-wrap: not running\n'
      return { code: 0, out: said + (end ? 'cib-wrap: cpu steal 66.0% of the CPU time the box wanted over 40s (steal 2640 of 4000 ticks)\n' : '') }
    }
    if (!cmd.includes('cib-wrap.sh" ')) return undefined
    const n = ids.push(id) - 1
    checks.push(0)
    x.onData?.('started\n')
    const killed = new Promise<number>((res) => {
      running.set(id, res)
      if (x.signal?.aborted) res(143)
      else x.signal?.addEventListener('abort', () => res(143), { once: true })
    })
    const own = o.boatRun?.(n, () => checks[n])
    return own ? Promise.race([killed, own.then((r) => (x.onData?.(r.text), r.code))]) : killed
  }
  return { ...t, usage, free, ids, checks, reads, running, held: () => inner.occ.has('ssh-h1'), shard: () => usage.runsSince(0)[0].shards![0] }
}
/** resolves once `n` steal checks were answered */
const after = async (checks: () => number, n: number, r: { text: string; code: number }) => {
  await until(() => checks() >= n, `${n} steal checks`)
  return r
}

test('steal while it runs (#99): high in 2 checks, no room on the host: it stays; once the host is free it is stopped and passes there', async () => {
  const t = await stealSetup({ steal: [52, 55] })
  const done = t.run()
  await until(() => (t.checks[0] ?? 0) >= 5, 'checks with no free host')
  assert.equal(t.runs.status().runs[0].shards[0].box, t.runs.pool.boxes().find((b) => b.name !== 'ssh-h1')!.name, 'still on its box')
  t.free()
  const r = await done
  assert.equal(r.code, 0, r.out + r.receipt)
  const from = t.runs.pool.boxes().find((b) => b.name !== 'ssh-h1')!
  assert.match(r.receipt, new RegExp(`ran again on ssh-h1 after a box fault on ${from.name}: CPU steal 55% and 55% in 2 checks in a row while the shard ran \\(40% or more\\), and h1 was free`))
  assert.match(r.out, /on=h1/)
  const sh = t.shard()
  assert.deepEqual([sh.box, sh.rerun?.box], ['ssh-h1', from.name])
  assert.match(sh.rerun!.reason, /^CPU steal 55% and 55%/)
  assert.equal(sh.rerun!.steal, 66, 'the steal of the whole try, from the kill')
  assert.equal(from.infraFails, 0, 'the box is not charged')
  assert.equal(t.runs.stealHigh(from.name), true, 'but it gets no new shards')
  assert.equal(t.boat.startsUsed, 1, 'no Boat start for the move')
  assert.equal(t.held(), false, 'the host is free again')
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
})

test('steal while it runs (#99): one high check, or steal under stealMovePct, moves nothing; a test failure there stays one', async () => {
  for (const steal of [[60, 10], [39]]) {
    // high, low, high, low … : never 2 in a row
    const seq = steal.length === 2 ? Array.from({ length: 200 }, (_, i) => steal[i % 2]) : steal
    const t = await stealSetup({ steal: seq, boatRun: (_n, checks) => after(checks, 6, { text: 'expected 1 to be 2\n', code: 1 }) })
    const done = t.run()
    await until(() => t.ids.length === 1, 'the shard on Boat')
    t.free()
    const r = await done
    assert.equal(r.code, 1)
    assert.doesNotMatch(r.receipt + r.out, /box fault|CPU steal/)
    assert.equal(t.shard().rerun, undefined)
  }
})

test('steal while it runs (#99): stealMovePct 0 or speed.mode off reads no ticks; after stealMoveWithinMin nothing moves', async () => {
  for (const off of [(c: MachineConfig) => { c.boat.speed.stealMovePct = 0 }, (c: MachineConfig) => { c.boat.speed.mode = 'off' }]) {
    const t = await stealSetup({ steal: [90], cfg: off, boatRun: () => new Promise((r) => setTimeout(r, 300, { text: 'ok\n', code: 0 })) })
    const done = t.run()
    await until(() => t.ids.length === 1, 'the shard on Boat')
    t.free()
    assert.equal((await done).code, 0)
    assert.deepEqual([t.reads.n, t.shard().rerun], [0, undefined], 'not even the first reading')
  }
  // the host is free only after the window
  const t = await stealSetup({ steal: [90], cfg: (c) => { c.boat.speed.stealMoveWithinMin = 0.3 / 60 }, boatRun: () => new Promise((r) => setTimeout(r, 1000, { text: 'ok\n', code: 0 })) })
  const done = t.run()
  await until(() => t.ids.length === 1, 'the shard on Boat')
  await new Promise((r) => setTimeout(r, 500))
  t.free()
  assert.equal((await done).code, 0)
  assert.ok(t.checks[0] >= 2, 'it was high')
  assert.equal(t.shard().rerun, undefined)
})

test('steal while it runs (#99): a shard that already ran again is not moved a second time', async () => {
  const t = await stealSetup({
    steal: [90],
    boatRun: (n) => (n === 0 ? Promise.resolve({ text: 'EIO: i/o error, read\n', code: 1 }) : new Promise((r) => setTimeout(r, 500, { text: 'ok\n', code: 0 }))),
  })
  const done = t.run()
  await until(() => t.ids.length === 2, 'the rerun on a second Boat box')
  t.free()
  const r = await done
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.equal(t.checks[1], 0, 'no steal checks on the rerun')
  assert.match(t.shard().rerun!.reason, /^I\/O fault/)
  assert.notEqual(t.shard().box, 'ssh-h1')
})

test('steal while it runs (#99): a cancel while the shard is being stopped ends it, and gives the claimed place back', async () => {
  const t = await stealSetup({ steal: [70] })
  const inner = t.boat.onCommand!
  let kills = 0
  let letGo!: () => void
  const gate = new Promise<void>((r) => (letGo = r))
  t.boat.onCommand = async (id, cmd, x) => {
    if (!/--(kill|stop)/.test(cmd)) return inner(id, cmd, x)
    kills++
    await gate
    return 0
  }
  const done = t.run()
  await until(() => t.ids.length === 1, 'the shard on Boat')
  t.free()
  await until(() => kills > 0, 'the stop')
  assert.equal(t.held(), true, 'its place is claimed before the stop')
  t.runs.cancel(t.runs.status().runs[0].id, 'cancelled by the caller')
  assert.equal(t.held(), false, 'given back at once, not when the kill returns')
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  letGo()
  const r = await done
  assert.equal(r.code, 1)
  assert.match(r.receipt, /cancelled by the caller/)
  assert.equal(t.held(), false)
  assert.equal(row(t, 'ssh-h1')!.state, 'idle')
  assert.equal(t.shard().rerun, undefined)
})

test('steal while it runs (#99): once the wrapper printed its steal line the result counts: a test failure is not run again', async () => {
  const line = 'cib-wrap: cpu steal 80.0% of the CPU time the box wanted over 40s (steal 3200 of 4000 ticks)\n'
  let atLine = 0
  const t = await stealSetup({ steal: [80], boatRun: () => new Promise((r) => setTimeout(r, 700, { text: '', code: 1 })) })
  const inner = t.boat.onCommand!
  t.boat.onCommand = (id, cmd, x) => {
    const r = inner(id, cmd, x)
    // the tests failed; the wrapper is still cleaning up
    if (cmd.includes('cib-wrap.sh" ') && !/--(kill|stop)/.test(cmd))
      setTimeout(() => {
        x.onData?.(`expected 1 to be 2\n${line}`)
        atLine = t.checks[0]
        t.free()
      }, 200)
    return r
  }
  const r = await t.run()
  assert.equal(r.code, 1, r.out + r.receipt)
  assert.ok(atLine >= 2, 'steal was high before the line')
  assert.ok(t.checks[0] <= atLine + 1, 'the checks ended with it')
  assert.equal(t.shard().rerun, undefined)
  assert.doesNotMatch(r.out, /stopped on box/)
})

test('steal while it runs (#99): a retry after a lost connection does not start the time window again', async () => {
  let n = 0
  const t = await stealSetup({
    steal: [90], cfg: (c) => { c.boat.speed.stealMoveWithinMin = 0.4 / 60 },
    boatRun: () => new Promise((r) => setTimeout(r, 500, n++ === 0 ? { text: '', code: 255 } : { text: 'ok\n', code: 0 })),
  })
  const done = t.run()
  await until(() => n === 2, 'the retry on the same box')
  t.free()
  const r = await done
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.equal(new Set(t.ids).size, 1)
  assert.equal(t.shard().rerun, undefined)
})

test('steal while it runs (#99): the script ended just before the stop reached the box: its failure counts, and the claimed place goes back', async () => {
  let end!: (r: { text: string; code: number }) => void
  const t = await stealSetup({ steal: [80], boatRun: () => new Promise((r) => (end = r)) })
  const inner = t.boat.onCommand!
  let kills = 0
  t.boat.onCommand = (id, cmd, x) => {
    if (cmd.includes('--stop') && ++kills === 1) {
      assert.equal(t.held(), true, 'claimed first')
      // the script has ended: the kill finds nothing to stop; the wrapper's exec returns a little later
      t.running.delete(id)
      setTimeout(() => end({ text: 'expected 1 to be 2\n', code: 1 }), 100)
    }
    return inner(id, cmd, x)
  }
  const done = t.run()
  await until(() => t.ids.length === 1, 'the shard on Boat')
  t.free()
  const r = await done
  assert.ok(kills >= 1, 'a stop was tried')
  assert.equal(r.code, 1, r.out + r.receipt)
  assert.match(r.out, /expected 1 to be 2/)
  assert.doesNotMatch(r.out + r.receipt, /stopped on box|box fault/)
  assert.deepEqual([t.shard().rerun, t.ids.length, t.held(), row(t, 'ssh-h1')!.state], [undefined, 1, false, 'idle'])
})

test('steal while it runs (#99): a stop that found the script not started yet changes nothing; the next check stops it', async () => {
  const t = await stealSetup({ steal: [80] })
  const inner = t.boat.onCommand!
  let stops = 0
  t.boat.onCommand = (id, cmd, x) => (cmd.includes('--stop') && ++stops === 1 ? { code: 0, out: 'cib-wrap: not running\n' } : inner(id, cmd, x))
  const done = t.run()
  await until(() => t.ids.length === 1, 'the shard on Boat')
  t.free()
  const r = await done
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.equal(stops, 2)
  assert.match(r.out, /on=h1/)
  assert.equal(t.held(), false)
})

test('steal while it runs (#99): a stop with no answer moves the shard: its result would say nothing', async () => {
  const t = await stealSetup({ steal: [80] })
  const inner = t.boat.onCommand!
  t.boat.onCommand = (id, cmd, x) => (cmd.includes('--stop') ? { code: 255, out: '' } : inner(id, cmd, x))
  const done = t.run()
  await until(() => t.ids.length === 1, 'the shard on Boat')
  t.free()
  const r = await done
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h1/)
  assert.equal(t.held(), false)
})

test('steal while it runs (#99): silence that runs out during a stop that changes nothing is still a hang', async () => {
  // only the first two checks see high steal: one stop is tried
  const t = await stealSetup({ steal: [80, 80, 1], silentSec: 4 })
  const inner = t.boat.onCommand!
  let stops = 0
  t.boat.onCommand = async (id, cmd, x) => {
    if (!cmd.includes('--stop')) return inner(id, cmd, x)
    stops++
    await new Promise((r) => setTimeout(r, 4600))
    return { code: 0, out: 'cib-wrap: not running\n' }
  }
  const done = t.run()
  await until(() => t.ids.length === 1, 'the shard on Boat')
  t.free()
  const r = await done
  assert.equal(stops, 1)
  assert.match(r.receipt, /no output for 4s \(a hang\)/)
  assert.equal(r.code, 0, r.out + r.receipt)
})

// ---- the wait for a busy ssh host (#82), and hosts that are not alike

type T = Awaited<ReturnType<typeof setup>>
const inside = (t: T) => t.runs as unknown as {
  etaOf(box: string): import('../../src/tb/eta.ts').EtaModel; claims: Map<string, unknown>; occ: Map<string, unknown>
  occupy(box: string, slot: number, units: number, who: string | null, memMb?: number): void
  placeSsh(repo: string, suite: unknown, shards: unknown[], strict: boolean, exclude: Set<string>, opt?: { dry?: boolean; noSlower?: boolean }): { box: string }[]
  freeAt(box: string, s: { units: number; memMb: number }, plus?: { units: number; memMb: number }): number | null
  claimKept(box: string, s: { units: number; memMb: number }): boolean
  slowJudge(box: string): { slow: boolean }
  probeScores: Map<string, unknown>
}
/** one host with room for one shard, which passes in `host` s there and in `boat` s on Boat, by history (null: none) */
async function waitSetup(o: { arg?: string; host?: number | null; boat?: number | null; maxWait?: number }) {
  const usage = new RunsDb(':memory:')
  const t = await setup({ usage, shards: [{ name: 'a', units: 2, args: [o.arg ?? 'nap'] }], cfg: (c) => { c.boat.packing = true; c.ssh.maxWaitSec = o.maxWait ?? 60 } })
  const key = { repo: 'me/app', suite: 'all', shape: 'whole', shard: 'a', argsKey: '-' }
  for (let i = 0; i < 5; i++) {
    if (o.host !== null) inside(t).etaOf('ssh-h1').add(key, o.host ?? 3, 'reused')
    if (o.boat !== null) t.runs.eta.add(key, o.boat ?? 100, 'reused')
  }
  const shardOf = (id: string) => usage.runsSince(0).find((r) => r.id === id)!.shards![0]
  return { ...t, usage, shardOf }
}

test('ssh wait (#82): a shard with no room waits for the busy host when that ends before Boat would; no Boat box starts', async () => {
  const t = await waitSetup({})
  const one = t.run()
  await until(() => row(t, 'ssh-h1')?.state === 'busy', 'the first run on the host')
  // a peek needs the pool's gate from an ask before
  await (t.runs as unknown as { poolGate(env: string): Promise<unknown> }).poolGate('tbx-h1-shared')
  const p = await t.runs.peek({ repo: 'me/app', cfg: t.cfg, suite: t.cfg.suites.all, args: [] })
  assert.ok(!('why' in p), JSON.stringify(p))
  assert.deepEqual([p.shards[0].how, p.shards[0].box, p.shards[0].runSec], ['wait', 'ssh-h1', 3], 'its time on the host, not on Boat')
  const two = await t.run()
  assert.equal((await one).code, 0)
  assert.equal(two.code, 0, two.out + two.receipt)
  assert.match(two.out, /on=h1/)
  assert.ok(two.ev.some((e) => e.t === 'state' && e.state === 'waiting for box' && /ssh-h1 \(about \d+s; Boat would take about/.test(e.message ?? '')))
  assert.equal(t.boat.startsUsed, 0)
  const s = t.shardOf(two.id)
  assert.deepEqual([s.box, s.waitGaveUp ?? false], ['ssh-h1', false])
  assert.ok(s.waitSecs! >= 0)
  assert.deepEqual([inside(t).claims.size, inside(t).occ.size, row(t, 'ssh-h1')!.state], [0, 0, 'idle'])
})

test('ssh wait (#82): no wait when Boat would end it first, with no history, or with maxWaitSec 0', async () => {
  // each case has its own machine: side by side
  await Promise.all([{ boat: 6 }, { boat: null }, { host: null }, { maxWait: 0 }].map(async (o) => {
    const t = await waitSetup(o)
    // Boat has an idle box, so no start is added to its time
    t.boat.addBox(boxName('tb', 'tbx-h1-shared', 'default', 'abc123', 'h1'), 'ready', 'default', { environment: 'tbx-h1-shared', environmentVersion: 1 })
    await t.runs.pool.reconcile()
    const one = t.run()
    await until(() => row(t, 'ssh-h1')?.state === 'busy', 'the first run on the host')
    const two = await t.run()
    await one
    assert.equal(two.code, 0, JSON.stringify(o) + two.out + two.receipt)
    assert.match(two.out, /on=boat/, JSON.stringify(o))
    assert.ok(!two.ev.some((e) => e.t === 'state' && e.state === 'waiting for box'), JSON.stringify(o))
  }))
})

test('ssh wait (#82): a holder slower than its estimate: the wait gives up at maxWaitSec and the shard runs on Boat', async () => {
  const t = await waitSetup({ arg: 'long', maxWait: 6 })
  const one = t.run()
  await until(() => row(t, 'ssh-h1')?.state === 'busy', 'the first run on the host')
  const two = await t.run()
  assert.equal(two.code, 0, two.out + two.receipt)
  assert.match(two.out, /on=boat/)
  assert.equal(t.shardOf(two.id).waitGaveUp, true)
  assert.equal((await one).code, 0)
  assert.deepEqual([inside(t).claims.size, row(t, 'ssh-h1')!.state], [0, 'idle'])
})

test('ssh wait (#82): a cancel while it waits drops the claim; the host goes back to idle', async () => {
  const t = await waitSetup({})
  const one = t.run()
  await until(() => row(t, 'ssh-h1')?.state === 'busy', 'the first run on the host')
  const a = await t.ask()
  assert.ok('run' in a)
  assert.equal(inside(t).claims.size, 1)
  t.runs.cancel(a.run, 'cancelled')
  assert.equal((await one).code, 0)
  await t.runs.idle()
  assert.deepEqual([inside(t).claims.size, inside(t).occ.size, row(t, 'ssh-h1')!.state], [0, 0, 'idle'])
})

test('ssh wait (#82): another shard starts beside a waiting one only when that one gets its place as soon', async () => {
  const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 16, memGb: 14, slots: 2 }] })
  const x = inside(t)
  const gb = (n: number) => ({ units: 2, memMb: n * 1024 })
  const runs = (t.runs as unknown as { runs: Map<string, unknown> }).runs
  // a holder of 6 GB that is done in about 50 s
  const key = { repo: 'me/app', suite: 'all', shape: 'whole', shard: 'a', argsKey: '-' }
  for (let i = 0; i < 5; i++) x.etaOf('ssh-h1').add(key, 50, 'reused')
  runs.set('r1', { shards: [{ shard: { name: 'a' }, box: 'ssh-h1', etaKey: key, t0: Date.now(), left: false }] })
  t.runs.pool.setState('ssh-h1', 'busy')
  x.occupy('ssh-h1', 0, 2, 'r1/a', 6 * 1024)
  assert.equal(Math.round(x.freeAt('ssh-h1', gb(9))! / 10), 5)
  assert.equal(x.claimKept('ssh-h1', gb(6)), true, 'none waits')
  x.claims.set('ssh-h1', gb(9))
  assert.equal(x.claimKept('ssh-h1', gb(3)), true, '3 + 9 GB fit once the holder is gone')
  assert.equal(x.claimKept('ssh-h1', gb(6)), false, '6 + 9 GB do not')
  // both slots in use: free only when a holder leaves, whatever the RAM
  x.claims.clear()
  x.occupy('ssh-h1', 2, 2, 'other/y', 1024)
  assert.equal(Math.round(x.freeAt('ssh-h1', gb(1))! / 10), 5)
  runs.delete('r1')
})

test('ssh hosts that are not alike: the lowest slowBy first, `only` limits the suites, noSlower leaves the slow ones out', async () => {
  const host = (name: string, o: object = {}) => ({ name, host: name, cpus: 4, memGb: 8, ...o })
  const t = await setup({ hosts: [host('h1', { slowBy: 2.5 }), host('h2'), host('h3', { slowBy: 0.5, only: ['me/other', 'me/app:e2e'] })] })
  const x = inside(t)
  const sh = [{ name: 'a', units: 1, memMb: 1024, args: [] }]
  const pick = (suite: string, ex: string[] = [], opt = {}) => x.placeSsh('me/app', { name: suite }, sh, false, new Set(ex), { dry: true, ...opt })[0]?.box
  assert.equal(pick('all'), 'ssh-h2')
  assert.equal(pick('all', ['ssh-h2']), 'ssh-h1')
  assert.equal(pick('all', ['ssh-h2'], { noSlower: true }), undefined)
  assert.equal(pick('e2e'), 'ssh-h3')
  // a probe score of 3 is slow for h2, and as expected for h1 (1.4 x 2.5)
  for (const b of ['ssh-h1', 'ssh-h2']) x.probeScores.set(b, { score: 3, cpu: 3, disk: 1, diskLast: 1, io: 0, probes: 3, last: Date.now() })
  assert.deepEqual([x.slowJudge('ssh-h1').slow, x.slowJudge('ssh-h2').slow], [false, true])
})

test('ssh config: maxWaitSec, hosts[].slowBy and hosts[].only are checked; `only` matches a repo in any case', () => {
  const parse = (o: object, top: object = {}) => parseMachineConfig({ ssh: { ...top, hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, ...o }] } }).ssh
  assert.equal(parse({}).maxWaitSec, 0)
  assert.equal(parse({}, { maxWaitSec: 300 }).maxWaitSec, 300)
  assert.deepEqual([parse({ slowBy: 2.5 }).hosts[0].slowBy, parse({ only: ['a/b', 'a/c:unit'] }).hosts[0].only], [2.5, ['a/b', 'a/c:unit']])
  for (const bad of [{ slowBy: 0 }, { only: [] }, { only: ['app'] }, { only: 'a/b' }]) assert.throws(() => parse(bad), /slowBy|only/)
  assert.throws(() => parse({}, { maxWaitSec: -1 }), /maxWaitSec/)
  const only = ['Me/App:unit', 'me/lib']
  assert.deepEqual([hostRuns({ only }, 'me/app', 'unit'), hostRuns({ only }, 'me/app', 'e2e'), hostRuns({ only }, 'ME/lib', 'x'), hostRuns({}, 'a/b', 'c')], [true, false, true, true])
})

test('ssh wait (#82): no claim is served on a host that shrank under its holders, was not cleaned, is blocked for 2 repos, or while the server stops', async () => {
  const mk = async () => {
    const t = await setup({ hosts: [{ name: 'h1', host: 'h1', cpus: 8, memGb: 14, slots: 4 }] })
    const x = t.runs as unknown as { occupy(b: string, slot: number, units: number, who: string | null, memMb?: number): void; claimBox(b: object, s: object, only: object, repo: string): { slot: number | null; done: boolean }; serveClaim(b: string): void; sshTakes(b: unknown, repo: string, suite: string, strict: boolean): boolean; sshClean: Set<string>; stopping: boolean }
    t.runs.pool.setState('ssh-h1', 'busy')
    x.occupy('ssh-h1', 0, 2, 'r1/a', 1024)
    x.occupy('ssh-h1', 2, 2, 'r2/a', 1024)
    const only = { repo: 'me/app', allow: (b: unknown) => x.sshTakes(b, 'me/app', 'all', true), envs: new Set(), max: 0 }
    const w = x.claimBox({ box: 'ssh-h1', t: 5, startCost: 50, max: 60 }, { name: 'a', units: 2, memMb: 1024 }, only, 'me/app')
    return { t, x, w }
  }
  // as it should be: the first holder leaves, and the claim gets its units
  let { t, x, w } = await mk()
  x.occupy('ssh-h1', 0, 2, null)
  x.serveClaim('ssh-h1')
  assert.equal(w.slot, 0)
  // 8 CPUs become 4 while both holders run: the free half is past what the host has now
  ;({ t, x, w } = await mk())
  t.mc.ssh.hosts[0].cpus = 4
  x.occupy('ssh-h1', 0, 2, null)
  x.serveClaim('ssh-h1')
  assert.deepEqual([w.slot, w.done], [null, false], 'it still waits')
  x.occupy('ssh-h1', 2, 2, null)
  x.serveClaim('ssh-h1')
  assert.equal(w.slot, 0)
  // gives up: too small now; not cleaned; blocked for 2 other repos; stopping
  const now = Date.now()
  const bad: ((t: T, x: Awaited<ReturnType<typeof mk>>['x']) => void)[] = [
    (t) => { t.mc.ssh.hosts[0].cpus = 2 },
    (_t, x) => { x.sshClean.delete('ssh-h1') },
    (t) => { for (const r of ['o/a', 'o/b']) (t.runs as unknown as { flags: { setRepoMark(b: string, r: string, m: object): void } }).flags.setRepoMark('ssh-h1', r, { fails: 3, at: now, reason: 'x', blockedAt: now }) },
    (_t, x) => { x.stopping = true },
  ]
  for (const [i, f] of bad.entries()) {
    ;({ t, x, w } = await mk())
    f(t, x)
    x.occupy('ssh-h1', 0, 2, null)
    x.serveClaim('ssh-h1')
    assert.deepEqual([w.slot, w.done], [null, true], `case ${i}`)
  }
})

test('ssh wait (#82): an idle Boat box too small for the shard does not count as free; a host\'s times from before scoreFrom do not count', async () => {
  const t = await waitSetup({ host: 20, boat: 30 })
  const x = t.runs as unknown as { bestSshWait(r: string, su: unknown, s: unknown, k: object, env: string): unknown; sshEta: Map<string, unknown>; loadSshEta(db: RunsDb, since: number): void; etaOf(b: string): { estimate(k: object): unknown }; flags: { setScoreFrom(b: string, at: number): void }; runs: Map<string, unknown> }
  const key = { repo: 'me/app', suite: 'all', shape: 'whole', shard: 'a', argsKey: '-' }
  // the host's holder has about 20 s left: 40 s there, against 30 s on Boat, plus 40 s for a box start
  x.runs.set('r1', { shards: [{ shard: { name: 'a' }, box: 'ssh-h1', etaKey: key, t0: Date.now(), left: false }] })
  t.runs.pool.setState('ssh-h1', 'busy')
  inside(t).occupy('ssh-h1', 0, 2, 'r1/a', 8 * 1024)
  const ask = () => x.bestSshWait('me/app', t.cfg.suites.all, t.cfg.suites.all.boat!.shards[0], key, 'tbx-h1-shared')
  assert.ok(ask(), 'no idle box')
  const add = async (size: string) => {
    t.boat.addBox(boxName('tb', 'tbx-h1-shared', size, `abc${size.slice(0, 3)}`, 'h1'), 'ready', size, { environment: 'tbx-h1-shared', environmentVersion: 1 })
    await t.runs.pool.reconcile()
  }
  // an idle box of a size that is off here, and one the pool's gate refuses, are not free either
  t.mc.boat.sizes = ['default']
  await add('large')
  assert.ok(ask(), 'large is off on this machine')
  t.mc.boat.sizes = ['small', 'default', 'large']
  const gates = (t.runs as unknown as { lastGate: Map<string, object> }).lastGate
  gates.set('tbx-h1-shared', { repo: '', allow: () => false, envs: new Set(), max: 9 })
  assert.ok(ask(), 'the gate refuses it')
  gates.clear()
  assert.equal(ask(), null)
  t.mc.boat.sizes = ['small', 'default']
  await add('small')
  assert.ok(ask(), 'a small box holds 1 unit, the shard needs 2')
  await add('default')
  assert.equal(ask(), null, 'a free box that fits: Boat ends it first')
  x.runs.delete('r1')
  // runs.db holds a passing run on the host; then the host is another machine
  const db = new RunsDb(':memory:')
  db.startRun({ id: 'o1', repo: 'me/app', root: '/w', suite: 'all', shape: 'whole', argsN: 0, whereRan: 'ssh', boatWhy: null, startedAt: Date.now() - 5000, cpus: 4, shards: null })
  db.endRun('o1', { endedAt: Date.now(), exitCode: 0, endedHow: 'done', cpuMin: 1, planHours: 0, shards: [{ name: 'a', box: 'ssh-h1', size: 'ssh', slot: 0, how: 'reused', units: 2, memMb: 1, secs: 7, code: 0, started: true, argsKey: '-', kind: 'ssh', host: 'h1' }] })
  x.sshEta.clear()
  x.loadSshEta(db, 0)
  assert.ok(x.etaOf('ssh-h1').estimate(key))
  x.sshEta.clear()
  x.flags.setScoreFrom('ssh-h1', Date.now())
  x.loadSshEta(db, 0)
  assert.equal(x.etaOf('ssh-h1').estimate(key), null)
})

test('ssh wait (#82): a server that stops while Boat places a run\'s other shard starts nothing and gives every place back', async () => {
  const t = await setup({
    shards: [{ name: 'a', units: 2, args: ['ok'] }, { name: 'b', units: 2, args: ['ok'] }],
    cfg: (c) => { c.boat.packing = true },
  })
  const x = t.runs as unknown as { reserveBoat(...a: unknown[]): Promise<unknown>; occ: Map<string, unknown> }
  const inner = x.reserveBoat.bind(t.runs)
  let stopped: Promise<void> | null = null
  x.reserveBoat = async (...a) => {
    const r = await inner(...a)
    stopped = t.runs.stop()
    return r
  }
  const a = await t.ask()
  assert.ok('why' in a && /stopping/.test(a.why), JSON.stringify(a))
  await stopped
  assert.deepEqual([x.occ.size, row(t, 'ssh-h1')!.state, t.boat.startsUsed], [0, 'idle', 0])
  assert.ok(!t.runs.pool.boxes().some((b) => b.state === 'creating' || b.state === 'busy'), JSON.stringify(t.runs.pool.boxes()))
  assert.ok('why' in (await t.ask()), 'nothing new after the stop')
})

test('ssh wait (#82): a wait that gives up when no Boat size holds the shard any more ends the run as not started', async () => {
  const t = await waitSetup({ arg: 'long', maxWait: 6 })
  const one = t.run()
  await until(() => row(t, 'ssh-h1')?.state === 'busy', 'the first run on the host')
  const two = t.run()
  await until(() => inside(t).claims.size === 1, 'the wait')
  t.mc.boat.sizes = ['small']
  const r = await two
  assert.equal(r.code, 3, r.out + r.receipt)
  assert.match(r.receipt + r.out, /no box/)
  assert.equal(t.boat.startsUsed, 0)
  assert.equal((await one).code, 0)
})

test('ssh wait (#82): times go by the same args: another args\' long runs do not count, one side is scaled to the other, unknown args never wait', async () => {
  const t = await waitSetup({ host: null, boat: null })
  const x = t.runs as unknown as { bestSshWait(r: string, su: unknown, s: unknown, k: object, env: string): { t: number; boatSecs: number; runSecs: number } | null; runs: Map<string, unknown> }
  const key = (argsKey: string) => ({ repo: 'me/app', suite: 'all', shape: 'narrowed', shard: 'a', argsKey })
  const host = (a: string, s: number) => inside(t).etaOf('ssh-h1').add(key(a), s, 'reused')
  const boat = (a: string, s: number) => t.runs.eta.add(key(a), s, 'reused')
  // the host takes half of Boat's time; most runs there are long ones with other args
  for (const [a, s] of [['p', 500], ['q', 480], ['r', 520]] as const) for (let i = 0; i < 3; i++) { host(a, s); boat(a, s * 2) }
  // the holder: one pass of 15 s with its args
  host('short', 15)
  x.runs.set('r1', { shards: [{ shard: { name: 'a' }, box: 'ssh-h1', etaKey: key('short'), t0: Date.now(), left: false }] })
  t.runs.pool.setState('ssh-h1', 'busy')
  inside(t).occupy('ssh-h1', 0, 2, 'r1/a', 8 * 1024)
  const ask = (a: string) => x.bestSshWait('me/app', t.cfg.suites.all, t.cfg.suites.all.boat!.shards[0], key(a), 'tbx-h1-shared')
  boat('w', 200)
  const w = ask('w')!
  assert.deepEqual([Math.round(w.t), w.runSecs], [15, 100], 'known on Boat only: half of it on the host')
  host('v', 60)
  assert.equal(Math.round(ask('v')!.boatSecs), 120 + 40, 'known on the host only: twice that on Boat, and a box start')
  // args that never ran: all args are a guide only while their times are close together (15 s and 500 s here are not)
  for (const a of ['s1', 's2', 's3', 's4']) { host(a, 15); boat(a, 30) }
  assert.equal(ask('never-ran'), null)
  // a holder whose args never passed: when it ends is not known
  x.runs.set('r1', { shards: [{ shard: { name: 'a' }, box: 'ssh-h1', etaKey: key('new'), t0: Date.now(), left: false }] })
  assert.equal(ask('w'), null)
  x.runs.delete('r1')
})

test('ssh wait (#82): args that never ran wait too when the shard takes about as long with any args', async () => {
  const t = await waitSetup({ host: null, boat: null, maxWait: 300 })
  const x = t.runs as unknown as { bestSshWait(r: string, su: unknown, s: unknown, k: object, env: string): { t: number; boatSecs: number; runSecs: number } | null; runs: Map<string, unknown> }
  const key = (argsKey: string) => ({ repo: 'me/app', suite: 'all', shape: 'narrowed', shard: 'a', argsKey })
  for (const [i, s] of [200, 210, 190, 205, 195].entries()) { inside(t).etaOf('ssh-h1').add(key(`h${i}`), s, 'reused'); t.runs.eta.add(key(`b${i}`), s * 2, 'reused') }
  x.runs.set('r1', { shards: [{ shard: { name: 'a' }, box: 'ssh-h1', etaKey: key('new1'), t0: Date.now() - 100_000, left: false }] })
  t.runs.pool.setState('ssh-h1', 'busy')
  inside(t).occupy('ssh-h1', 0, 2, 'r1/a', 8 * 1024)
  const w = x.bestSshWait('me/app', t.cfg.suites.all, t.cfg.suites.all.boat!.shards[0], key('new2'), 'tbx-h1-shared')!
  assert.deepEqual([Math.round(w.t), w.runSecs, w.boatSecs], [105, 205, 410 + 40])
  x.runs.delete('r1')
})
