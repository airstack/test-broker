// The client side of ssh hosts without Boat (#72, spec docs/specs/2026-12-remote-providers.md, PR 2): `boat.enabled`
// in the machine config; the new fields a server with Boat off sends (the status' top-level `providers`, hello
// `boat*`, boxes `hiddenBoatRows`, the peek's `boatOff`, the boat answer's `boatOff`) and the text they make; with Boat
// on (or from an older server) every line as before. Fake servers speak the socket protocol; `usage` reads an
// in-memory runs.db. The web view's boatPills runs from index.html; server status --json is pinned against main
// before #72.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { makeOrigin, tmp } from '../harness.ts'
import { MachineConfigError, parseMachineConfig } from '../../src/tb/machine-config.ts'
import { boatFail, boatSetting, type BoatState, type RemoteProviders } from '../../src/tb/providers.ts'
import { statusText, type StatusView } from '../../src/tb/cmd/runs.ts'
import { RunsDb } from '../../src/tb/runs-db.ts'
import { formatUsage, usageReport } from '../../src/tb/usage.ts'
import { cliVersion } from '../../src/tb/version.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')

type Reply = (req: Record<string, unknown>, send: (o: unknown) => void, n: number) => unknown

/** a server that answers each request line with `reply` (n: the request's number on this server, from 0) */
async function fakeServer(reply: Reply): Promise<{ sock: string; reqs: Record<string, unknown>[]; close: () => Promise<void> }> {
  const sock = join(tmp('tb-remote-'), 's.sock')
  const reqs: Record<string, unknown>[] = []
  const srv: Server = createServer((c) => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        reqs.push(r)
        void reply(r, (o) => c.write(`${JSON.stringify(o)}\n`), reqs.length - 1)
      }
    })
    c.on('error', () => {})
  })
  await new Promise<void>((r) => srv.listen(sock, r))
  return { sock, reqs, close: () => new Promise<void>((r) => srv.close(() => r())) }
}

let work: string | null = null
const worktree = () => (work ??= makeOrigin(join(tmp('tb-remote-o-'), 'o'), 'me/app').work)

/** the CLI against `sock`, in a worktree, with its own config dir (no color) */
function cliRun(args: string[], o: { sock: string; bin?: string; env?: Record<string, string> }): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(o.bin ?? BIN, args, { cwd: worktree(), env: { ...process.env, TEST_BROKER_SOCKET: o.sock, XDG_CONFIG_HOME: tmp('tb-remote-cfg-'), NO_COLOR: '1', FORCE_COLOR: '', ...o.env } })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

const box = { nproc: 8, load1: 7, leasedCpus: 0, freeCpus: 1, memAvailGb: 10 }
const boatOn: BoatState = { on: true, setting: 'auto', why: null, cause: null, keptRows: 0 }
const boatOffCfg: BoatState = { on: false, setting: 'off', why: 'boat.enabled is false', cause: 'config', keptRows: 0 }
const prov = (boat: BoatState, hosts = 2): RemoteProviders => ({ boat, ssh: { on: hosts > 0, mode: 'on', hosts } })

test('boat.enabled: "auto" by default; true, false or "auto"; true with boat.maxBoxes 0 is an error; boatSetting and boatFail', () => {
  assert.equal(parseMachineConfig({}).boat.enabled, 'auto')
  for (const v of [true, false, 'auto'] as const) assert.equal(parseMachineConfig({ boat: { enabled: v } }).boat.enabled, v)
  for (const v of ['on', 1, null, 'true']) assert.throws(() => parseMachineConfig({ boat: { enabled: v } }), (e: Error) => e instanceof MachineConfigError && /boat\.enabled: must be true, false or "auto"/.test(e.message))
  assert.throws(() => parseMachineConfig({ boat: { enabled: true, maxBoxes: 0 } }), /boat\.enabled is true, but boat\.maxBoxes is 0/)
  assert.equal(parseMachineConfig({ boat: { enabled: false, maxBoxes: 0 } }).boat.enabled, false)
  assert.equal(boatSetting(parseMachineConfig({})), 'auto')
  assert.equal(boatSetting(parseMachineConfig({ boat: { enabled: true } })), 'on')
  assert.equal(boatSetting(parseMachineConfig({ boat: { enabled: false } })), 'off')
  assert.equal(boatSetting(parseMachineConfig({ boat: { maxBoxes: 0 } })), 'off')
  assert.equal(boatSetting(parseMachineConfig({ boat: { enabled: 'auto', maxBoxes: 0 } })), 'off')
  assert.equal(boatFail({ ...boatOffCfg, setting: 'on', cause: 'missing' }), true)
  assert.equal(boatFail({ ...boatOffCfg, setting: 'auto', cause: 'missing' }), false)
  assert.equal(boatFail({ ...boatOn, setting: 'on' }), false)
})

/** a status with an ssh host and a run on it; `providers` at the top level (spec §3.2), or in `boat` (an early build) */
const status = (providers?: RemoteProviders, where: 'top' | 'boat' = 'top'): StatusView => ({
  box, leases: [], server: { version: 'v0.12.0', pid: 7, startedAt: 0 },
  boat: { boxes: [{ name: 'ssh-h1', size: 'ssh', state: 'idle' }], runs: [{ id: 'tb-1', repo: 'o/a', suite: 'all', done: false, startedAt: 0, where: { kind: 'ssh' } }], outage: { paused: false }, ...(providers && where === 'boat' ? { providers } : {}) },
  ...(providers && where === 'top' ? { providers } : {}),
})

test('status text: with Boat off the remote line, the FAIL line and the kept-boxes warning; with Boat on the same text as before', () => {
  const now = 60_000
  const before = statusText(status(), now, false)
  assert.equal(statusText(status(prov(boatOn)), now, false), before, 'Boat on: not one line changes')
  assert.doesNotMatch(before, /remote:|FAIL|may still be up/)
  let t = statusText(status(prov(boatOffCfg)), now, false)
  assert.match(t, /^remote: ssh hosts only \(Boat off: boat\.enabled is false\)$/m)
  assert.doesNotMatch(t, /FAIL|warning/)
  assert.equal(t.replace(/^remote: .*\n/m, ''), before, 'the rest as with Boat')
  t = statusText(status(prov({ on: false, setting: 'on', why: 'no boat CLI on the PATH (boatBin: boat)', cause: 'missing', keptRows: 3 })), now, false)
  assert.match(t, /^FAIL: boat\.enabled is true, but Boat is off: no boat CLI on the PATH \(boatBin: boat\) \(test-broker doctor\)$/m)
  assert.match(t, /^warning: 3 Boat box\(es\) may still be up \(they were up when Boat turned off\)$/m)
  // red on a TTY
  t = statusText(status(prov({ ...boatOffCfg, setting: 'on' })), now, true)
  assert.ok(t.includes('\x1b[31mFAIL: boat.enabled is true'), JSON.stringify(t))
  // providers in boat (an early build) is read too; a paused Boat is not shown with Boat off
  const s = status(prov(boatOffCfg), 'boat')
  s.boat!.outage = { paused: true, until: null, last: 'x' }
  t = statusText(s, now, false)
  assert.match(t, /^remote: ssh hosts only/m)
  assert.doesNotMatch(t, /Boat paused/)
  // the top level wins over boat.providers
  t = statusText({ ...status(prov(boatOn)), boat: { ...status().boat!, providers: prov(boatOffCfg) } }, now, false)
  assert.equal(t, before)
  // the remote line only with ssh hosts on
  assert.doesNotMatch(statusText(status(prov(boatOffCfg, 0)), now, false), /remote:/)
  // server status leaves the remote line out (its boat: line says the why)
  assert.doesNotMatch(statusText(status(prov(boatOffCfg)), now, false, { remoteLine: false }), /remote:/)
})

test('status text with no provider (boat null): as before; with boat.enabled true and Boat off, the FAIL line and the kept-boxes warning too', () => {
  const now = 60_000
  const none = { ...status(), boat: null }
  const before = statusText(none, now, false)
  assert.match(before, /^runs and boxes: no remote boxes are set up on this machine \(Boat is off, no ssh hosts\)\n$/m)
  // a top-level providers with Boat off by config and no ssh host: nothing more
  assert.equal(statusText({ ...none, providers: prov(boatOffCfg, 0) }, now, false), before)
  const t = statusText({ ...none, providers: prov({ on: false, setting: 'on', why: 'no boat CLI on the PATH (boatBin: boat)', cause: 'missing', keptRows: 2 }, 0) }, now, false)
  assert.equal(
    t,
    `${before}FAIL: boat.enabled is true, but Boat is off: no boat CLI on the PATH (boatBin: boat) (test-broker doctor)\nwarning: 2 Boat box(es) may still be up (they were up when Boat turned off)\n`,
  )
  assert.doesNotMatch(t, /remote:/)
})

const helloOf = (o: object) => ({ t: 'hello', version: cliVersion(), pid: 42, startedAt: Date.now() - 5000, socket: '/s', configPath: '/c', stateDir: '/d', ...o })

test('server status: "boat: off (<why>); ssh hosts: on (<n>)" and the FAIL and warning lines with Boat off; Boat on and an older server as before', async () => {
  let h: object = {}
  let st: object = {}
  const s = await fakeServer((r, send) => send(r.op === 'hello' ? helloOf(h) : { t: 'status', ...st }))
  try {
    // Boat on (a new server): today's line
    h = { boat: 'on', ssh: 'on', boatWhy: null, boatSetting: 'auto', boatCause: null, boatKeptRows: 0, sshHosts: 2 }
    st = status(prov(boatOn))
    let r = await cliRun(['server', 'status'], { sock: s.sock })
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^boat: on; ssh hosts: on$/m)
    assert.doesNotMatch(r.out, /remote:|FAIL/)
    // an older server with Boat off: today's line
    h = { boat: 'off', ssh: 'needs-boat' }
    st = { ...status(), boat: null }
    r = await cliRun(['server', 'status'], { sock: s.sock })
    assert.match(r.out, /^boat: off; ssh hosts: listed, but off: they need the Boat side in that release \(#72\)$/m)
    // Boat off: the new line; the FAIL and warning lines once each; the why not again on a remote: line
    h = { boat: 'off', ssh: 'on', boatWhy: 'the boat CLI (boat) failed: boom', boatSetting: 'on', boatCause: 'failed', boatKeptRows: 1, sshHosts: 2 }
    st = status(prov({ on: false, setting: 'on', why: 'the boat CLI (boat) failed: boom', cause: 'failed', keptRows: 1 }))
    r = await cliRun(['server', 'status'], { sock: s.sock })
    assert.match(r.out, /^boat: off \(the boat CLI \(boat\) failed: boom\); ssh hosts: on \(2\)$/m)
    assert.doesNotMatch(r.out, /^remote:/m)
    assert.equal(r.out.match(/^FAIL: boat\.enabled is true, but Boat is off: the boat CLI \(boat\) failed: boom \(test-broker doctor\)$/gm)?.length, 1)
    assert.equal(r.out.match(/^warning: 1 Boat box\(es\) may still be up/gm)?.length, 1)
    // no provider: the FAIL line once, from the status' top-level providers
    h = { boat: 'off', ssh: 'off', boatWhy: 'no boat CLI on the PATH (boatBin: boat)', boatSetting: 'on', boatCause: 'missing', boatKeptRows: 0, sshHosts: 0 }
    st = { ...status(prov({ on: false, setting: 'on', why: 'no boat CLI on the PATH (boatBin: boat)', cause: 'missing', keptRows: 0 }, 0)), boat: null }
    r = await cliRun(['server', 'status'], { sock: s.sock })
    assert.match(r.out, /^boat: off \(no boat CLI on the PATH \(boatBin: boat\)\); ssh hosts: off$/m)
    assert.equal(r.out.match(/^FAIL: boat\.enabled is true, but Boat is off: no boat CLI/gm)?.length, 1)
    assert.match(r.out, /^runs and boxes: no remote boxes are set up on this machine \(Boat is off, no ssh hosts\)$/m)
    // a status with no providers at all (an early build): the FAIL line from the hello
    st = { ...status(), boat: null }
    r = await cliRun(['server', 'status'], { sock: s.sock })
    assert.equal(r.out.match(/^FAIL: boat\.enabled is true, but Boat is off: no boat CLI/gm)?.length, 1)
    // --json: the hello's fields as sent
    r = await cliRun(['server', 'status', '--json'], { sock: s.sock })
    const j = JSON.parse(r.out)
    assert.deepEqual([j.boat, j.boatSetting, j.boatCause, j.sshHosts], ['off', 'on', 'missing', 0])
  } finally {
    await s.close()
  }
})

/** main before #72 (v0.11.0): `server status --json` there is the pin */
const MAIN = 'd1e7f390ad45db18957aab169a753f641863eb18'

test('server status --json with Boat on: the same object as main before #72 printed for the same answers', async (t) => {
  try {
    execFileSync('git', ['-C', REPO, 'cat-file', '-e', `${MAIN}^{commit}`], { stdio: 'ignore' })
  } catch {
    if (process.env.CI) assert.fail(`commit ${MAIN} is not in this clone`)
    return t.skip(`commit ${MAIN} is not in this clone`)
  }
  const dir = tmp('tb-main-')
  execFileSync('sh', ['-c', `git -C "$1" archive "$2" bin src | tar -x -C "$3"`, 'sh', REPO, MAIN, dir])
  const h = helloOf({ boat: 'on', ssh: 'on' })
  const st = { t: 'status', ...status(), boat: { ...status().boat!, boxes: [{ name: 'ssh-h1', size: 'ssh', state: 'idle' }, { name: 'tbx-a-default-abc123', size: 'default', state: 'busy' }] } }
  const s = await fakeServer((r, send) => send(r.op === 'hello' ? h : st))
  try {
    const now = await cliRun(['server', 'status', '--json'], { sock: s.sock })
    const then = await cliRun(['server', 'status', '--json'], { sock: s.sock, bin: join(dir, 'bin', 'test-broker') })
    assert.equal(now.code, 0, now.err)
    assert.equal(then.code, 0, then.err)
    // the client's own version differs between the two checkouts, and versionMatch is new with #78 (not #72); the
    // rest is byte-for-byte
    const strip = (o: string) => o.replace(/"clientVersion":"[^"]*",?/, '').replace(/"versionMatch":"[^"]*",?/, '')
    assert.equal(strip(now.out), strip(then.out))
    assert.deepEqual(JSON.parse(now.out).boxes, { idle: 1, busy: 1 })
  } finally {
    await s.close()
  }
})

const PAGE = readFileSync(join(REPO, 'src', 'tb', 'web', 'index.html'), 'utf8')
/** the page's boatPills, with its esc, run outside a browser */
const boatPills = (() => {
  const esc = /^const esc = .*$/m.exec(PAGE)![0]
  const fn = /^function boatPills\(st\) \{[\s\S]*?^\/\/ end boatPills$/m.exec(PAGE)![0]
  return new Function(`${esc}\n${fn}\nreturn boatPills`)() as (st: unknown) => string[]
})()

test('web view pills (#72): Boat off with ssh hosts, Boat FAIL, Boat boxes still up; none with Boat on; the why escaped', () => {
  assert.deepEqual(boatPills({ providers: prov(boatOn) }), [])
  assert.deepEqual(boatPills({}), [])
  assert.deepEqual(boatPills(null), [])
  assert.deepEqual(boatPills({ providers: prov(boatOffCfg) }), ['<span class="pill" title="boat.enabled is false">Boat off</span>'])
  // no ssh host: no Boat off pill (nothing to say it against)
  assert.deepEqual(boatPills({ boat: null, providers: prov(boatOffCfg, 0) }), [])
  // the FAIL, the why escaped; kept boxes as a number
  const P = boatPills({ boat: null, providers: prov({ on: false, setting: 'on', why: `the boat CLI failed: <b>"x" & 'y'</b>`, cause: 'failed', keptRows: '2' as unknown as number }, 0) })
  assert.deepEqual(P, [
    '<span class="pill bad" title="the boat CLI failed: &lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;">Boat FAIL: enabled, but off</span>',
    '<span class="pill bad" title="they were up when Boat turned off: they run until their ttl">2 Boat box(es) may still be up</span>',
  ])
  // keptRows that is not a number: no pill, no markup from it
  assert.deepEqual(boatPills({ providers: prov({ ...boatOffCfg, keptRows: '<img>' as unknown as number }) }), ['<span class="pill" title="boat.enabled is false">Boat off</span>'])
  // providers in boat (an early build) is read too
  assert.equal(boatPills({ boat: { providers: prov(boatOffCfg) } }).length, 1)
})

const boxesReply = (hidden?: number) => ({
  t: 'boxes', speed: { mode: 'avoid', slowAt: 1.5, clearAt: 1.2, retireAfterMin: 60, maxRetirePerDay: 2, minSamples: 3 }, retiredToday: 0,
  boxes: [{ name: 'ssh-h1', size: 'ssh', state: 'idle', score: null, samples: 0, slow: false, slowMin: null, drain: null, infraFails: 0, kind: 'ssh', host: 'h1', unitsUsed: 0, units: 2, view: { shown: 'idle', db: 'idle', out: [] } }],
  ...(hidden != null ? { hiddenBoatRows: hidden } : {}),
})

test('box list: the hidden Boat rows note when above 0', async () => {
  let hidden: number | undefined
  const s = await fakeServer((r, send) => r.op === 'boxes' && send(boxesReply(hidden)))
  try {
    hidden = 2
    let r = await cliRun(['box', 'list'], { sock: s.sock })
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /\n2 Boat box row\(s\) not shown: Boat is off\n$/)
    r = await cliRun(['box', 'list', '--json'], { sock: s.sock })
    assert.equal(JSON.parse(r.out).hiddenBoatRows, 2)
    hidden = 0
    r = await cliRun(['box', 'list'], { sock: s.sock })
    assert.doesNotMatch(r.out, /not shown/)
    hidden = undefined
    r = await cliRun(['box', 'list'], { sock: s.sock })
    assert.doesNotMatch(r.out, /not shown/)
  } finally {
    await s.close()
  }
})

const peek = (o: { boatOff?: string; shards: { name: string; how: string; box: string | null }[] }) => ({
  boat: { shards: o.shards.map((x) => ({ ...x, startSec: null, runSec: null })), pool: { busy: 0, idle: 0, starting: 0, stopped: 0, quarantined: 0, waiting: 0 }, budget: null, ...(o.boatOff ? { boatOff: o.boatOff } : {}) },
  steer: [],
})

test('ask: with Boat off the peek names the ssh hosts (no pool or budget line), and the trial line; with Boat on as before', async () => {
  let p: object = {}
  let decision = 'local'
  const s = await fakeServer((r, send) => {
    if (r.op !== 'ask') return
    send({ t: 'answer', answer: decision === 'local' ? { decision, local: { lease: 'peek', cpus: 2, locks: [] }, box, peek: p } : { decision, busy: { reasons: [], retryAfterSec: 30 }, box, peek: p } })
  })
  try {
    // Boat on: the remote part (ssh hosts and Boat), then Boat's pool (v0.13.0, #69: provider-neutral labels)
    p = peek({ shards: [{ name: 'a', how: 'ssh', box: 'ssh-h1' }, { name: 'b', how: 'none', box: null }] })
    let r = await cliRun(['ask', 'all'], { sock: s.sock })
    assert.equal(r.out, `local: 2 CPU(s)\n  box: 8 CPUs, load 7, 0 leased, 1 free, 10 GB mem available\nremote: 2 shard(s)\n  a: now on ssh host ssh-h1\n  b: no box now (it would run here)\n  Boat pool: 0 busy, 0 idle, 0 starting, 0 stopped; 0 shard(s) waiting\n`)
    // Boat on, busy here, every shard has a box: the remote boxes run it (exit 0)
    decision = 'busy'
    p = peek({ shards: [{ name: 'a', how: 'ssh', box: 'ssh-h1' }, { name: 'b', how: 'shared', box: 'tbx-1' }] })
    r = await cliRun(['ask', 'all'], { sock: s.sock })
    assert.equal(r.code, 0)
    assert.match(r.out, /^ {2}\(busy here, but the remote boxes would run it now: a run goes to them\)$/m)
    decision = 'local'
    // Boat off, every shard on a host; busy here: the ssh hosts run it (exit 0)
    decision = 'busy'
    p = peek({ boatOff: 'boat.enabled is false', shards: [{ name: 'a', how: 'ssh', box: 'ssh-h1' }, { name: 'b', how: 'ssh', box: 'ssh-h2' }] })
    r = await cliRun(['ask', 'all'], { sock: s.sock })
    assert.equal(r.code, 0)
    assert.equal(r.out, `busy (retry in about 30s)\n  box: 8 CPUs, load 7, 0 leased, 1 free, 10 GB mem available\n  (busy here, but the ssh hosts would run it now: a run goes to them)\nssh hosts: 2 shard(s)\n  a: now on ssh host ssh-h1\n  b: now on ssh host ssh-h2\n`)
    // Boat off, not every shard fits: every shard none (exit 75 when busy)
    p = peek({ boatOff: 'boat.enabled is false', shards: [{ name: 'a', how: 'none', box: null }] })
    r = await cliRun(['ask', 'all'], { sock: s.sock })
    assert.equal(r.code, 75)
    assert.match(r.out, /\nssh hosts: 1 shard\(s\)\n {2}a: no box now \(it would run here\)\n$/)
    assert.doesNotMatch(r.out, /pool:|budget:|^boat:/m)
    // ssh.mode trial (the peek's sshMode, else this machine's config): one more line
    decision = 'local'
    p = { ...peek({ boatOff: 'x', shards: [{ name: 'a', how: 'none', box: null }] }), boat: { ...peek({ boatOff: 'x', shards: [{ name: 'a', how: 'none', box: null }] }).boat, sshMode: 'trial' } }
    r = await cliRun(['ask', 'all'], { sock: s.sock })
    assert.match(r.out, /\nssh\.mode trial: a share of the runs use the hosts \(picked at the run\)\n$/)
    const cfg = tmp('tb-remote-trial-')
    mkdirSync(join(cfg, 'test-broker'))
    writeFileSync(join(cfg, 'test-broker', 'config.json'), JSON.stringify({ boat: { enabled: false }, ssh: { mode: 'trial', hosts: [{ name: 'h1', host: 'h1', cpus: 2, memGb: 2 }] } }))
    p = peek({ boatOff: 'x', shards: [{ name: 'a', how: 'none', box: null }] })
    r = await cliRun(['ask', 'all'], { sock: s.sock, env: { XDG_CONFIG_HOME: cfg } })
    assert.match(r.out, /\nssh\.mode trial: a share of the runs use the hosts \(picked at the run\)\n$/)
    // --json: the answer as sent
    r = await cliRun(['ask', 'all', '--json'], { sock: s.sock })
    assert.equal(JSON.parse(r.out).peek.boat.boatOff, 'x')
  } finally {
    await s.close()
  }
})

test('run: a server with Boat off says boatOff: the two warn lines name the ssh hosts; every frozen line as before', async () => {
  const run = 'tb-9-ssh'
  const s = await fakeServer((r, send, n) => {
    if (r.op === 'ask' && n === 0) {
      send({ t: 'answer', answer: { decision: 'boat', boat: { run, shards: 2, follow: `test-broker logs ${run} -f`, boatOff: true }, box } })
      send({ t: 'run', run, event: { t: 'done', code: 3, receipt: 'FAIL a default 0s -\nRESULT: FAIL', notStarted: true } })
    } else if (r.op === 'ask') send({ t: 'answer', answer: { decision: 'local', local: { lease: 'L-1', cpus: 2, locks: [] }, box } })
    else if (r.op === 'done') send({ t: 'ok' })
  })
  try {
    const r = await cliRun(['run', 'all', '--', 'sh', '-c', 'echo here'], { sock: s.sock })
    assert.equal(r.code, 0)
    assert.equal(r.err, `test-broker: running on ssh hosts: ${run} (2 shard(s)); Ctrl-C cancels it\ntest-broker: the remote run did not start in time; asking again to run here\ntest-broker: running here with 2 CPU(s) (lease L-1)\n`)
    // the stdout lines, provider-neutral since Release B (#69)
    assert.equal(r.out, `\nFAIL a default 0s -\nremote run ${run} not started: asking again to run here\nhere\n\nRESULT: LOCAL-PASS (local fallback; remote run ${run} not started)\n`)
    assert.deepEqual(s.reqs[1].flags, { here: true, noBoat: true, fallbackOf: run })
  } finally {
    await s.close()
  }
})

test('usage: the Boat provider is not configured when Boat is off by config, or auto with no Boat data; its line goes when it has no figures', () => {
  const H = 3_600_000
  const now = Date.UTC(2026, 11, 10, 12)
  const ssh = { mode: 'on', hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8 }] }
  const db = new RunsDb(':memory:')
  db.boxEvent({ t: now - 2 * H, box: 'ssh-h1', size: 'ssh', state: 'busy', repo: 'o/a' })
  db.boxEvent({ t: now - H, box: 'ssh-h1', size: 'ssh', state: 'idle', repo: 'o/a' })
  const boat = (cfg: object) => {
    const u = usageReport(db, { days: 7, now, cfg: parseMachineConfig(cfg) })
    return { p: u.providers.find((x) => x.id === 'boat')!, text: formatUsage(u) }
  }
  // auto, no snapshot, no Boat box event: not configured; no Boat line
  let b = boat({ ssh })
  assert.equal(b.p.configured, false)
  assert.doesNotMatch(b.text, /^ {2}boat \(/m)
  assert.match(b.text, /^ {2}h1 \(ssh/m)
  // on: configured
  assert.equal(boat({ boat: { enabled: true }, ssh }).p.configured, true)
  // auto with a snapshot in the last 30 days: configured, as before
  db.plan({ t: now - 10 * 24 * H, hoursLeft: 100, periodEnd: null, last24hHours: null, startsUsed: null, active: null })
  b = boat({ ssh })
  assert.equal(b.p.configured, true)
  assert.match(b.text, /^ {2}boat \(boat, account default;/m)
  // off by config: not configured; still listed (the schema keeps it)
  assert.equal(boat({ boat: { enabled: false }, ssh }).p.configured, false)
  assert.equal(boat({ boat: { maxBoxes: 0 }, ssh }).p.configured, false)
  // off by config with Boat figures in the window: not configured, but its line stays
  db.boxEvent({ t: now - 3 * H, box: 'tbx-a-default-abc123', size: 'default', state: 'busy', repo: 'o/a' })
  db.boxEvent({ t: now - 2.5 * H, box: 'tbx-a-default-abc123', size: 'default', state: 'stopped', repo: 'o/a' })
  b = boat({ boat: { enabled: false }, ssh })
  assert.equal(b.p.configured, false)
  assert.match(b.text, /^ {2}boat \(boat, account default, not configured;/m)
  // auto with a Boat box event in the window (and no snapshot): configured
  const db2 = new RunsDb(':memory:')
  db2.boxEvent({ t: now - 3 * H, box: 'tbx-a-default-abc123', size: 'default', state: 'busy', repo: 'o/a' })
  assert.equal(usageReport(db2, { days: 7, now, cfg: parseMachineConfig({}) }).providers.find((x) => x.id === 'boat')!.configured, true)
})
