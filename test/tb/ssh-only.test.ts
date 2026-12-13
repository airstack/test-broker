// ssh hosts without Boat (#72, spec docs/specs/2026-12-remote-providers.md §2.7): a remote side with Boat off places,
// runs, moves, probes, rechecks and reloads on the ssh hosts with no Boat call (failBoat) and no repo-gate call (the
// isPrivate tripwire); the Boat rows of an earlier start stay as they were (S1, S2). Then the repo gate as a Boat
// placement check on a machine with Boat on (B1), and startBoat.
import '../tmp-root.ts'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoxesDb, type BoxRow } from '../../src/core/boxes-db.ts'
import { BoatRuns, startBoat } from '../../src/tb/boat-side.ts'
import { RunsDb } from '../../src/tb/runs-db.ts'
import { MACHINE_DEFAULTS, MachineConfigError, parseMachineConfig, type MachineConfig, type SshHostConfig } from '../../src/tb/machine-config.ts'
import { boatSetting, NOT_SET_UP } from '../../src/tb/providers.ts'
import { parseRepoConfig } from '../../src/tb/repo-config.ts'
import type { RunEvent } from '../../src/tb/server.ts'
import { boxHours } from '../../src/tb/usage.ts'
import { FakeBoat } from '../fake-boat.ts'
import { failBoat, writeFailBoatBin } from '../fail-boat.ts'
import { makeFakeSsh } from '../fake-ssh.ts'
import { makeOrigin, tmp, until } from '../harness.ts'

// the remote script: as ssh.test.ts's, with a lost connection and a hang on h2 only
const REMOTE = `#!/usr/bin/env bash
set -u
c="$HOME/cib/repos/me__app"
w="$HOME/cib/$CIB_SLOT/me__app"
echo "on=\${FAKE_SSH_HOST:-boat} slot=$CIB_SLOT"
[ -d "$c/.git" ] || { echo "no clone"; exit 90; }
if [ -n "$CIB_BUNDLE" ]; then git -C "$c" fetch -q "$CIB_BUNDLE" "+refs/cib/snap:refs/cib/slot-$CIB_SLOT" || exit 91; fi
git -C "$c" cat-file -e "$CIB_SHA^{commit}" || { echo "no commit"; exit 91; }
[ -d "$w" ] || git -C "$c" worktree add -q --detach "$w" "$CIB_SHA" || exit 92
git -C "$w" checkout -q --detach "$CIB_SHA" || exit 92
case "$2" in
  lose) [ "\${FAKE_SSH_HOST:-}" = h2 ] && exit 255 ;;
  hang) [ "\${FAKE_SSH_HOST:-}" = h2 ] && sleep 60 ;;
esac
exit 0
`

const H1: SshHostConfig = { name: 'h1', host: 'h1', cpus: 4, memGb: 8 }
const H2: SshHostConfig = { name: 'h2', host: 'h2', cpus: 2, memGb: 4 }
const MIN = 60_000
const HOUR = 3_600_000
/** a Boat box of an earlier start with Boat on */
const HID = 'tbx-h1-shared-default-abc123'

/** extra: an extra repo `org/gw` (remote.extraRepos) at this commit, fetched from `bare`; privOf: the repo gate's (and
 *  the extra repo check's) answer per repo, else `priv` */
type Opts = { boatOn?: boolean; owners?: string[]; priv?: boolean; privOf?: (repo: string) => boolean; hosts?: SshHostConfig[]; mode?: 'off' | 'trial' | 'on'; hidden?: boolean; start?: boolean; cfg?: (c: MachineConfig) => void; extra?: { bare: string; sha: string } }

async function setup(o: Opts = {}) {
  const root = tmp('tb-sshonly-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  mkdirSync(join(work, '.test-broker'))
  writeFileSync(join(work, '.test-broker', 'remote.sh'), REMOTE)
  execFileSync('git', ['-C', work, 'add', '-A'])
  execFileSync('git', ['-C', work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'remote'])
  execFileSync('git', ['-C', work, 'push', '-q', 'origin', 'HEAD:main'])
  const suite = (shards: { name: string; units?: number; args: string[] }[], extra: Record<string, unknown> = {}) => ({ local: { cpus: 2 }, remote: { shards, ...extra } })
  const a = { name: 'a', units: 1, args: ['ok'] }
  const doc = {
    remote: { remoteScript: '.test-broker/remote.sh', ...(o.extra ? { extraRepos: [{ name: 'gw', repo: 'org/gw', ref: o.extra.sha }] } : {}) },
    suites: {
      one: suite([a]),
      two: suite([a, { name: 'b', units: 1, args: ['ok'] }]),
      three: suite([a, { name: 'b', units: 1, args: ['ok'] }, { name: 'c', units: 1, args: ['ok'] }]),
      big: suite([{ name: 'big', units: 4, args: ['ok'] }]),
      lose: suite([{ name: 'a', units: 1, args: ['lose'] }]),
      hang: suite([{ name: 'a', units: 1, args: ['hang'] }]),
      nossh: suite([a], { ssh: false }),
    },
  }
  const cfg = parseRepoConfig(doc, work)
  // a hang is a shard silent this long (the repo config's floor is 30 s)
  cfg.suites.hang.boat!.silentSec = 3
  const ssh = makeFakeSsh(join(root, 'ssh'))
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(ssh.root, 'hostbin', 'git'), `#!/usr/bin/env bash\nGIT_ALLOW_PROTOCOL=file exec ${realGit} "$@"\n`)
  chmodSync(join(ssh.root, 'hostbin', 'git'), 0o755)
  const mc = structuredClone(MACHINE_DEFAULTS)
  mc.boat.owners = o.owners ?? ['me']
  mc.boat.hostId = 'h1'
  mc.boat.infraFailWindowSec = 0
  mc.boat.speed.probeCpuMb = 1
  mc.boat.speed.probeDiskMb = 1
  mc.ssh = { ...mc.ssh, mode: o.mode ?? 'on', trialShare: 0.5, minFreeGb: 0, sshBin: ssh.ssh, scpBin: ssh.scp, hosts: o.hosts ?? [H1, H2] }
  o.cfg?.(mc)
  const clk = { t: Date.now() }
  const stateDir = join(root, 'state')
  const usage = new RunsDb(':memory:')
  // before the start: a Boat row (idle: it may still be up), its flags, and its last box event
  const t0 = clk.t
  const flags = { drain: { at: t0 - HOUR, reason: 'old drain', by: 'operator' }, pause: { at: t0 - HOUR, until: null, reason: 'old pause' }, slowSince: t0 - HOUR, scoreFrom: t0 - HOUR }
  let hidRow: BoxRow | null = null
  if (o.hidden) {
    const db = new BoxesDb(join(stateDir, 'boxes.db'))
    db.insertBox({ name: HID, boatId: 'bx_old', env: 'tbx-h1-shared', size: 'default', state: 'idle', since: t0 - 2 * HOUR, lastRepo: 'me/app', lastUsed: t0 - 2 * HOUR, infraFails: 0, reason: null, createdAt: t0 - 3 * HOUR, pubRepo: 'pool:tbx-h1-shared' })
    hidRow = db.box(HID)
    db.close()
    writeFileSync(join(stateDir, 'box-flags.json'), JSON.stringify({ boxes: { [HID]: flags }, retired: [] }))
    usage.boxEvent({ t: t0 - 2 * HOUR, box: HID, size: 'default', state: 'idle', repo: 'me/app' })
  }
  // the repo gate's tripwire: the real `gh` is never asked
  const gateCalls: string[] = []
  const isPrivate = async (r: string) => {
    gateCalls.push(r)
    return o.privOf ? o.privOf(r) : (o.priv ?? true)
  }
  const fail = failBoat()
  const fake = new FakeBoat()
  fake.envs['tbx-h1-shared'] = { version: 1, injects: [] }
  const logs: string[] = []
  const runs = new BoatRuns({
    cfg: mc, stateDir, boat: o.boatOn ? fake : fail.boat, log: (m) => logs.push(m), isPrivate, usage, now: () => clk.t, ...(o.extra ? { extraUrl: () => o.extra!.bare } : {}),
    ...(o.boatOn ? {} : { boatOff: 'test' }),
  })
  const req = (suite: string) => ({ repo: 'me/app', cfg, suite: cfg.suites[suite], args: [] as string[] })
  const ask = (suite = 'one') => runs.tryRun({ ...req(suite), owner: 'c1' })
  const peek = (suite = 'one') => runs.peek(req(suite))
  const follow = async (id: string) => {
    const ev: RunEvent[] = []
    runs.follow(id, (e) => ev.push(e))
    await until(() => ev.some((e) => e.t === 'done'), 'the run to end', 90_000)
    await runs.idle()
    const done = ev.find((e) => e.t === 'done')!
    const out = ev.filter((e) => e.t === 'log').map((e) => (e.t === 'log' ? e.data : '')).join('')
    return { id, code: done.t === 'done' ? done.code : -1, receipt: done.t === 'done' ? done.receipt : '', out }
  }
  const run = async (suite = 'one') => {
    const a = await ask(suite)
    assert.ok('run' in a, JSON.stringify(a))
    return follow(a.run)
  }
  let stopTimers = () => {}
  if (o.start !== false) {
    runs.takeOver()
    stopTimers = runs.startTimers()
    await runs.startSsh()
    await runs.idle()
  }
  const end = async () => {
    stopTimers()
    await runs.stop()
    await runs.idle()
  }
  const row = (name: string) => runs.pool.d.db.box(name)
  started.push(end)
  return { root, cfg, mc, ssh, runs, fail, fake, gateCalls, logs, clk, usage, stateDir, flags, hidRow, ask, peek, run, follow, end, row }
}
type T = Awaited<ReturnType<typeof setup>>
/** every setup's end: a test that fails before its own end() must not leave its timers running */
const started: (() => Promise<void>)[] = []
after(async () => {
  for (const end of started) await end()
})

/** no Boat call and no repo-gate call happened */
const noBoat = (t: T) => {
  assert.deepEqual(t.fail.calls, [], 'no Boat call with Boat off')
  assert.deepEqual(t.gateCalls, [], 'no repo-gate call with Boat off')
}

test('machine config: boat.enabled is true, false or "auto" (default auto); true with maxBoxes 0 is an error; boatSetting', () => {
  assert.equal(parseMachineConfig({}).boat.enabled, 'auto')
  for (const v of [true, false, 'auto'] as const) assert.equal(parseMachineConfig({ boat: { enabled: v } }).boat.enabled, v)
  assert.throws(() => parseMachineConfig({ boat: { enabled: 'yes' } }), (e) => e instanceof MachineConfigError && /boat\.enabled: must be true, false or "auto"/.test(e.message))
  assert.throws(() => parseMachineConfig({ boat: { enabled: true, maxBoxes: 0 } }), /boat\.enabled is true, but boat\.maxBoxes is 0/)
  assert.equal(boatSetting(parseMachineConfig({})), 'auto')
  assert.equal(boatSetting(parseMachineConfig({ boat: { enabled: true } })), 'on')
  assert.equal(boatSetting(parseMachineConfig({ boat: { enabled: false } })), 'off')
  assert.equal(boatSetting(parseMachineConfig({ boat: { maxBoxes: 0 } })), 'off')
  assert.equal(boatSetting(parseMachineConfig({ boat: { enabled: 'auto', maxBoxes: 0 } })), 'off')
})

test('Boat off, ssh only: runs that fit, half fit and never fit; peeks; status; the timers and their ticks; then stop. No Boat call, no gate call', async () => {
  const t = await setup()
  assert.equal(t.runs.boatOn, false)
  // a run that fits: on a host
  let r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h[12]/)
  assert.match(r.receipt, /ssh:h[12] slot 0/)
  // two shards: one on each host
  r = await t.run('two')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h1/)
  assert.match(r.out, /on=h2/)
  // three shards on two one-slot hosts: two fit, but the hosts never hold three at once (2 slots in all); the run
  // takes no host, goes here, and the why says it never fits
  let a = await t.ask('three')
  assert.ok('why' in a, JSON.stringify(a))
  assert.equal(a.why, 'ssh: the hosts can never hold the 3 shard(s) of this run at once (2 slot(s) in all): add a host, or give one more slots (ssh.hosts[].slots); Boat is off on this machine')
  assert.deepEqual([t.row('ssh-h1')!.state, t.row('ssh-h2')!.state], ['idle', 'idle'], 'the ssh picks were given back')
  // two shards that fit on the hosts, one of them paused: no room now (not never)
  t.runs.pauseBox('h2', null, null)
  a = await t.ask('two')
  assert.ok('why' in a, JSON.stringify(a))
  assert.match(a.why, /^ssh: no room now for 1 of 2 shard\(s\) \(h1 busy, h2 paused[^)]*\); Boat is off on this machine$/)
  t.runs.resumeBox('h2')
  // a shard no host can hold
  a = await t.ask('big')
  assert.ok('why' in a && a.why === 'ssh: no host holds big (4 unit(s), 16384 MB); Boat is off on this machine', JSON.stringify(a))
  // a suite that does not use ssh hosts
  a = await t.ask('nossh')
  assert.ok('why' in a && a.why === 'Boat is off on this machine, and this suite does not use ssh hosts', JSON.stringify(a))
  // peeks: every shard fits (ssh), or every shard is none (a run is all ssh or not remote); no Boat part
  let p = await t.peek('two')
  assert.ok(!('why' in p), JSON.stringify(p))
  assert.deepEqual(p.shards.map((s) => s.how), ['ssh', 'ssh'])
  assert.equal(p.boatOff, 'test')
  assert.equal(p.sshMode, 'on')
  assert.equal(p.budget, null)
  assert.deepEqual(p.pool, { busy: 0, idle: 0, starting: 0, stopped: 0, quarantined: 0, waiting: 0 })
  p = await t.peek('three')
  assert.ok(!('why' in p), JSON.stringify(p))
  assert.deepEqual(p.shards.map((s) => [s.how, s.box, s.startSec]), [['none', null, null], ['none', null, null], ['none', null, null]])
  assert.deepEqual([p.boatOff, p.budget, p.pool.idle], ['test', null, 0])
  // status: no Boat part, no warm pool, no budget pressure
  const st = t.runs.status()
  assert.deepEqual([st.starts, st.warm, st.outage.paused, st.auth.signedOut], [null, [], false, false])
  assert.deepEqual(st.boxes.map((b) => b.name).sort(), ['ssh-h1', 'ssh-h2'])
  assert.equal(t.runs.budgetView(), null)
  assert.deepEqual(t.runs.warmPlan(), [])
  // the timers' bodies, now
  t.runs.reconcileTick()
  t.runs.sweepTick()
  t.runs.planTick()
  await t.runs.idle()
  // a hint still answers (and does nothing for Boat)
  t.runs.hint({ root: t.cfg.root, repo: 'me/app', cfg: t.cfg })
  await t.end()
  noBoat(t)
})

test('Boat off: a run the hosts never hold for their units in all says so (not "no room now")', async () => {
  // one host, 4 CPUs (2 units), 4 slots: three 1-unit shards never fit at once
  const t = await setup({ hosts: [{ ...H1, slots: 4 }] })
  const a = await t.ask('three')
  assert.ok('why' in a, JSON.stringify(a))
  assert.equal(a.why, 'ssh: the hosts can never hold the 3 shard(s) of this run at once (2 unit(s) in all, the run needs 3; 8192 MB in all, the run needs 12288): add a host; Boat is off on this machine')
  await t.end()
  noBoat(t)
})

test('Boat off: a host fault moves the shard to the other host; with none free it ends (never Boat); a hang moves too', async () => {
  const t = await setup()
  // a lost connection on h2: the shard runs again on h1
  let r = await t.run('lose')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, /ran again on ssh-h1 after a box fault on ssh-h2/)
  assert.equal(t.row('ssh-h2')!.infraFails, 1)
  // h1 paused: no other host free, and Boat is off
  assert.ok(!('error' in t.runs.pauseBox('h1', null, 'test')))
  r = await t.run('lose')
  assert.notEqual(r.code, 0)
  assert.match(r.receipt, /no other box to run it again \(no other ssh host free now \(Boat is off on this machine\)\)/)
  assert.ok(!('error' in t.runs.resumeBox('h1')))
  t.runs.resetBox('h2')
  // a hang on h2 (silent for the suite's silentSec): the shard runs again on h1
  r = await t.run('hang')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, /ran again on ssh-h1 after a box fault on ssh-h2/)
  await t.end()
  noBoat(t)
})

test('Boat off: a host down and back; a quarantine and its recheck; a probe; pause, resume, reset, box show, boxes', async () => {
  const t = await setup()
  // h2 down: the shard is placed again on h1; the check brings h2 back
  t.ssh.down('h2')
  let r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h1/)
  assert.match(r.receipt, /placed again: box ssh-h2 did not start/)
  t.ssh.down('h2', false)
  await t.runs.sshDownCheck()
  r = await t.run('one')
  assert.match(r.out, /on=h2/)
  // a quarantine (3 charges), then its recheck 2 min later brings the host back
  for (let i = 0; i < 3; i++) t.runs.pool.charge('ssh-h2', 'test fault')
  assert.equal(t.row('ssh-h2')!.state, 'quarantined')
  t.clk.t += 2 * MIN
  assert.deepEqual(t.runs.sshRecheckDue(), ['ssh-h2'])
  await t.runs.idle()
  assert.equal(t.row('ssh-h2')!.state, 'idle')
  // a probe on request
  const pr = await t.runs.probeBox('h1')
  assert.ok(!('error' in pr) && !pr.aborted && pr.faults.length === 0, JSON.stringify(pr))
  // the box commands
  const pa = t.runs.pauseBox('h1', t.clk.t + HOUR, 'maint')
  assert.ok(!('error' in pa) && pa.view.shown === 'paused', JSON.stringify(pa))
  r = await t.run('one')
  assert.match(r.out, /on=h2/, 'a paused host takes no shard')
  assert.ok(!('error' in t.runs.resumeBox('h1')))
  const rs = t.runs.resetBox('h1')
  assert.ok(!('error' in rs), JSON.stringify(rs))
  const show = t.runs.boxDetail('ssh-h1')
  assert.ok(!('error' in show) && show.box === 'ssh-h1', JSON.stringify(show))
  assert.deepEqual(t.runs.boxesView().boxes.map((b) => b.name).sort(), ['ssh-h1', 'ssh-h2'])
  assert.equal(t.runs.resetQuarantine(), 0)
  await t.end()
  noBoat(t)
})

test('Boat off: a reload adds a host and removes one, with no restart', async () => {
  const t = await setup({ hosts: [H1] })
  const next = structuredClone(t.mc)
  next.ssh.hosts = [H1, H2]
  const add = await t.runs.exclusive(() => t.runs.reconfigure(next))
  assert.deepEqual(add.added, ['h2'])
  assert.ok(t.row('ssh-h2'))
  await t.runs.idle()
  // h1 paused: the run goes to the new host
  t.runs.pauseBox('h1', null, null)
  const r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h2/)
  const less = structuredClone(next)
  less.ssh.hosts = [H1]
  await t.runs.exclusive(() => t.runs.reconfigure(less))
  await t.runs.idle()
  assert.equal(t.row('ssh-h2'), null)
  await t.end()
  noBoat(t)
})

test('Boat off: trial mode runs only the picked share on the hosts, the rest here; no provider at all: the old answer', async () => {
  let t = await setup({ mode: 'trial' })
  // trialShare 0.5: the first ask is not picked, the second is
  const a = await t.ask('one')
  assert.ok('why' in a && a.why === 'Boat is off on this machine, and this run was not picked for the ssh hosts (ssh.mode trial)', JSON.stringify(a))
  const r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  // a trial peek: every shard none, and it says the mode
  const p = await t.peek('one')
  assert.ok(!('why' in p) && p.shards[0].how === 'none' && p.sshMode === 'trial', JSON.stringify(p))
  await t.end()
  noBoat(t)
  // Boat off and no ssh host: the broker's answer for no Boat side
  t = await setup({ mode: 'off', hosts: [] })
  assert.deepEqual(await t.ask('one'), { why: NOT_SET_UP })
  assert.deepEqual(await t.peek('one'), { why: NOT_SET_UP })
  await t.end()
  noBoat(t)
})

test('Boat off, hidden rows (S1, S2): a Boat row is unchanged, no box command finds it, its flags stay, and usage ends its up-hours at the start', async () => {
  const t = await setup({ hidden: true })
  assert.equal(t.runs.keptRows(), 1)
  // the pool lists the ssh hosts only
  assert.deepEqual(t.runs.pool.boxes().map((b) => b.name).sort(), ['ssh-h1', 'ssh-h2'])
  const r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  // no box command finds it, by name, Boat id or its last 6 characters
  const hiddenWhy = (q: string) => `no box ${q} in the pool (Boat is off on this machine; its Boat boxes are not managed)`
  for (const q of [HID, 'bx_old', 'abc123']) {
    assert.deepEqual(t.runs.boxDetail(q), { error: hiddenWhy(q) })
    assert.deepEqual(t.runs.pauseBox(q, null, null), { error: hiddenWhy(q) })
    assert.deepEqual(t.runs.resumeBox(q), { error: hiddenWhy(q) })
    assert.deepEqual(t.runs.resetBox(q), { error: hiddenWhy(q) })
    assert.deepEqual(t.runs.drainBox(q, null), { error: hiddenWhy(q) })
    assert.deepEqual(t.runs.undrainBox(q), { error: hiddenWhy(q) })
  }
  assert.ok('error' in (await t.runs.probeBox(HID)))
  assert.ok(!t.runs.boxesView().boxes.some((b) => b.name === HID))
  // what the server says (PR 1b): the boxes reply counts it, the providers name it as kept
  assert.equal(t.runs.boxesView().hiddenBoatRows, 1)
  assert.deepEqual(t.runs.providers(), { boat: { on: false, setting: 'auto', why: 'test', cause: 'config', keptRows: 1 }, ssh: { on: true, mode: 'on', hosts: 2 } })
  assert.equal(t.runs.hasProviders(), true)
  assert.ok(!t.runs.status().boxes.some((b) => b.name === HID))
  // the ticks: refreshSpeed prunes the flags of rows that are gone, not of hidden ones
  t.clk.t += 10 * MIN
  t.runs.reconcileTick()
  t.runs.sweepTick()
  t.runs.planTick()
  t.runs.refreshSpeed()
  await t.end()
  noBoat(t)
  // S1: the row and its four flags as they were
  assert.deepEqual(t.row(HID), t.hidRow)
  const doc = JSON.parse(readFileSync(join(t.stateDir, 'box-flags.json'), 'utf8'))
  assert.deepEqual(doc.boxes[HID], t.flags)
  // S2: one untracked event at the start, after which no up-hours count
  const evs = t.usage.boxEventsSince(0).filter((e) => e.box === HID)
  assert.deepEqual(evs.map((e) => [e.state, e.reason ?? null]), [['idle', null], ['untracked', 'boat off']])
  const start = evs[1].t
  const hours = [...boxHours(t.usage.boxEventsSince(0), start - 3 * HOUR, start + 5 * HOUR).values()].flatMap((d) => [...d.values()]).reduce((x, y) => x + y, 0)
  assert.equal(Math.round(hours * 100) / 100, 2, 'up from 2 h before the start until the start, not until now')
})

test('B1, Boat on: a repo outside boat.owners runs on the hosts; the gate (no gh call) never lets a shard placed again reach Boat', async () => {
  const t = await setup({ boatOn: true, owners: [] })
  const r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=h[12]/)
  // a host fault with the other host paused: the owners check refuses Boat (no gh call), the shard ends
  t.runs.pauseBox('h1', null, null)
  const l = await t.run('lose')
  assert.notEqual(l.code, 0)
  assert.match(l.receipt, /no other box to run it again \(Boat: owner me is not in boat\.owners on this machine\)/)
  assert.deepEqual(t.gateCalls, [])
  assert.ok(!t.fake.calls.some((c) => /^(create|resume|env)/.test(c)), t.fake.calls.join(','))
  await t.end()
})

test('B1, Boat on: a private repo in owners: no gate call when every shard fits on the hosts; one when a shard needs Boat, and the shard goes there', async () => {
  const t = await setup({ boatOn: true })
  // Boat on: the boxes reply as before (no hiddenBoatRows); the providers say on
  assert.equal('hiddenBoatRows' in t.runs.boxesView(), false)
  assert.deepEqual(t.runs.boatState(), { on: true, setting: 'auto', why: null, cause: null, keptRows: 0 })
  let r = await t.run('two')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.deepEqual(t.gateCalls, [])
  // a peek that fits on the hosts asks no gate either
  const p = await t.peek('two')
  assert.ok(!('why' in p) && p.boatOff === undefined && p.sshMode === undefined, JSON.stringify(p))
  assert.deepEqual(t.gateCalls, [])
  // one shard too big for any host: the gate is asked once, and the shard goes to Boat
  r = await t.run('big')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.deepEqual(t.gateCalls, ['me/app'])
  await t.end()
})

test('B1, Boat on: a repo the gate refuses, its run on hosts: a host fault with no free host ends the shard with the gate\'s why, never on Boat', async () => {
  const t = await setup({ boatOn: true, priv: false })
  // every shard fits on the hosts: it runs there (before: here), and the gate was not asked
  const r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.deepEqual(t.gateCalls, [])
  t.runs.pauseBox('h1', null, null)
  const l = await t.run('lose')
  assert.notEqual(l.code, 0)
  assert.match(l.receipt, /no other box to run it again \(Boat: me\/app is not private\)/)
  assert.deepEqual(t.gateCalls, ['me/app'])
  assert.ok(!t.fake.calls.some((c) => /^(create|resume|env)/.test(c)), t.fake.calls.join(','))
  // not every shard fits: the gate's why, as before
  t.runs.resumeBox('h1')
  const a = await t.ask('three')
  assert.ok('why' in a && /me\/app is not private/.test(a.why), JSON.stringify(a))
  const p = await t.peek('three')
  assert.ok('why' in p && /me\/app is not private/.test(p.why), JSON.stringify(p))
  await t.end()
})

test('B1, Boat on: a run whose gate was not checked: a host fault with no free host checks it then; it passes and the shard moves to Boat', async () => {
  const t = await setup({ boatOn: true })
  t.runs.pauseBox('h1', null, null)
  const r = await t.run('lose')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.match(r.receipt, /ran again on tbx-h1-shared-\S+ after a box fault on ssh-h2/)
  assert.deepEqual(t.gateCalls, ['me/app'])
  await t.end()
})

test('B1, Boat on: two asks race for the last host slots; the one that lost asks the gate outside the queue, once, and goes to Boat (no gh call inside the queue)', async () => {
  const t = await setup({ boatOn: true })
  const [a, b] = await Promise.all([t.ask('two'), t.ask('two')])
  assert.ok('run' in a, JSON.stringify(a))
  assert.ok('run' in b, JSON.stringify(b))
  // the gate was asked once: for the run that lost the race, after its first place in the queue
  assert.deepEqual(t.gateCalls, ['me/app'])
  const ra = await t.follow(a.run)
  const rb = await t.follow(b.run)
  assert.equal(ra.code, 0, ra.out + ra.receipt)
  assert.equal(rb.code, 0, rb.out + rb.receipt)
  assert.match(ra.out, /on=h1/)
  assert.match(ra.out, /on=h2/)
  assert.doesNotMatch(rb.out, /on=h[12]/)
  assert.match(rb.out, /on=boat/)
  await t.end()
})

test('B1, Boat on: the same race with a repo the gate refuses: the run that lost goes here with a why that names the full hosts and the gate (#93), and Boat is not called', async () => {
  // the owner not in boat.owners (no gh call), then a public repo (one gh call, for the run that lost)
  const cases: [Opts, string, string[]][] = [
    [{ owners: [] }, 'Boat: owner me is not in boat.owners on this machine', []],
    [{ priv: false }, 'Boat: me/app is not private', ['me/app']],
  ]
  for (const [o, why, gate] of cases) {
    const t = await setup({ boatOn: true, ...o })
    const [a, b] = await Promise.all([t.ask('two'), t.ask('two')])
    assert.ok('run' in a, JSON.stringify(a))
    assert.ok('why' in b, JSON.stringify(b))
    // the hosts could hold the run but have no room now, and Boat refuses the repo: both parts, so it is not read as a
    // setup problem (#93)
    assert.match(b.why, new RegExp(`^ssh: no room now for 2 of 2 shard\\(s\\) \\(h1 busy, h2 busy\\); ${why.replace(/[.()]/g, '\\$&')}$`), 'the broker runs it here')
    assert.deepEqual(t.gateCalls, gate)
    const ra = await t.follow(a.run)
    assert.equal(ra.code, 0, ra.out + ra.receipt)
    assert.ok(!t.fake.calls.some((c) => /^(create|resume|env|place)/.test(c)), t.fake.calls.join(','))
    await t.end()
  }
})

test('extra repos on ssh hosts (#72): no privacy check (no gh call) with Boat off, a public repo ships; with Boat on a shard on Boat still checks', async () => {
  const gw = makeOrigin(join(tmp('tb-gw-'), 'o'), 'org/gw')
  const pub = (r: string) => r !== 'org/gw'
  // Boat off: the run on a host gets the extra repo, public as it is; no gate call, no extra repo check
  let t = await setup({ extra: gw, privOf: pub })
  let r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  const host = /on=(h[12])/.exec(r.out)![1]
  assert.ok(existsSync(join(t.ssh.home(host), 'cib', 'extra', 'gw.bundle')), 'the bundle is on the host')
  await t.end()
  noBoat(t)
  // Boat on: a run on the hosts makes no check either; a shard on Boat checks the bundle the ssh run built, and a
  // public extra repo does not go there
  t = await setup({ boatOn: true, extra: gw, privOf: pub })
  r = await t.run('one')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.deepEqual(t.gateCalls, [])
  r = await t.run('big')
  assert.notEqual(r.code, 0)
  assert.match(r.receipt, /extra repo org\/gw is not private: test-broker ships only private repos to Boat/)
  assert.deepEqual(t.gateCalls, ['me/app', 'org/gw'])
  await t.end()
  // Boat on, a private extra repo: a shard on Boat checks it at the snapshot (as before #72), once
  t = await setup({ boatOn: true, extra: gw })
  r = await t.run('big')
  assert.equal(r.code, 0, r.out + r.receipt)
  assert.match(r.out, /on=boat/)
  assert.deepEqual(t.gateCalls, ['me/app', 'org/gw'])
  await t.end()
})

test('extra repos, Boat on: a run that fit on the hosts (its bundle unchecked) moves a shard to Boat: the check runs then, and a public extra repo never reaches Boat', async () => {
  const gw = makeOrigin(join(tmp('tb-gw-'), 'o'), 'org/gw')
  const t = await setup({ boatOn: true, extra: gw, privOf: (r) => r !== 'org/gw' })
  // every Boat scp, by its remote path
  const sent: string[] = []
  const scp = t.fake.scp.bind(t.fake)
  t.fake.scp = async (l, id, r, o) => (sent.push(r), scp(l, id, r, o))
  // h1 paused: the shard fits on h2 at the ask (no gate, no extra repo check: the bundle is built unchecked); h2
  // loses the connection, no other host is free, and moveShard places the shard on Boat
  t.runs.pauseBox('h1', null, null)
  const r = await t.run('lose')
  assert.notEqual(r.code, 0, r.out + r.receipt)
  assert.match(r.receipt, /extra repo org\/gw is not private: test-broker ships only private repos to Boat/)
  // the gate was asked at the move (it passed), then the extra repo check (it refused)
  assert.deepEqual(t.gateCalls, ['me/app', 'org/gw'])
  // the shard was placed on Boat, but nothing of the extra repo went there
  assert.ok(t.fake.calls.some((c) => /^(create|resume) /.test(c)), t.fake.calls.join(','))
  assert.deepEqual(sent.filter((x) => /extra\/gw\.bundle/.test(x)), [])
  await t.end()
})

test('startBoat: off by config makes no boat call; auto with a failing CLI makes one; a missing CLI; enabled true logs a FAIL', async () => {
  const dir = tmp('tb-startboat-')
  const bin = writeFailBoatBin(join(dir, 'bin'))
  const log = join(dir, 'bin', 'boat-calls.log')
  const cfg = (boat: Record<string, unknown>, boatBin = bin) => parseMachineConfig({ boatBin, boat: { hostId: 'h1', ...boat } })
  const logs: string[] = []
  // off by config: no call at all, also through the timers and the ssh start
  let s = await startBoat(cfg({ enabled: false }), join(dir, 's1'), (m) => logs.push(m))
  assert.deepEqual(s.providers(), { boat: { on: false, setting: 'off', why: 'boat.enabled is false', cause: 'config', keptRows: 0 }, ssh: { on: false, mode: 'off', hosts: 0 } })
  s.afterListen()
  await s.stop()
  assert.equal(existsSync(log), false)
  s = await startBoat(cfg({ maxBoxes: 0 }), join(dir, 's2'), (m) => logs.push(m))
  assert.deepEqual([s.providers().boat.why, s.providers().boat.cause], ['boat.maxBoxes is 0', 'config'])
  assert.equal(existsSync(log), false)
  // auto: the one start call, which fails
  s = await startBoat(cfg({}), join(dir, 's3'), (m) => logs.push(m))
  assert.equal(readFileSync(log, 'utf8'), 'limits --json\n')
  const b = s.providers().boat
  assert.deepEqual([b.on, b.setting, b.cause], [false, 'auto', 'failed'])
  assert.match(b.why!, /^the boat CLI \(.*\/boat\) failed: boat limits failed \(1\)/)
  assert.equal(s.boatRuns.boatOn, false)
  // no CLI on the PATH
  s = await startBoat(cfg({}, join(dir, 'nope', 'boat')), join(dir, 's4'), (m) => logs.push(m))
  assert.deepEqual([s.providers().boat.cause, s.providers().boat.why], ['missing', `no boat CLI on the PATH (boatBin: ${join(dir, 'nope', 'boat')})`])
  // enabled true: still starts, Boat off, and the log says FAIL
  s = await startBoat(cfg({ enabled: true }), join(dir, 's5'), (m) => logs.push(m))
  assert.deepEqual([s.providers().boat.on, s.providers().boat.setting], [false, 'on'])
  assert.ok(logs.some((l) => /^FAIL: boat\.enabled is true, but boat off: the boat CLI/.test(l)), logs.join('\n'))
  assert.ok(logs.includes('boat off: boat.enabled is false'))
})
