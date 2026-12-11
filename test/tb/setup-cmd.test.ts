// The Setup group (spec §8): config path, show, check; doctor with the fake ssh (a down host is a fail; check 4's
// rules with Boat off, #72); box add ssh (with Boat on or off) (a dry run, a new file, a symlink, the backups and the 5 kept, the mtime race,
// --enable, the reload, another configPath) and box remove (the last host sets ssh.mode off; a Boat box). Every test
// has its own XDG_CONFIG_HOME, state dir and socket, a fake boat CLI, the fake ssh and a fake (or its own) server:
// never the real config, the live server, Boat or ssh.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeFakeSsh, type FakeSsh } from '../fake-ssh.ts'
import { backupsOf, backupStamp, readConfigFile, writeConfigFile } from '../../src/tb/cmd/setup.ts'
import { cliVersion } from '../../src/tb/version.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')

type Env = Record<string, string>
type Res = { code: number; out: string; err: string }
type Chk = { check: string; status: string; detail: string; fix: string | null }

/** a temp machine: config dir, state dir, socket, a fake boat CLI (it logs each call's argv to `boatCalls`), the fake
 *  ssh; cwd outside any worktree */
function machine(o: { boat?: 'ok' | 'signed-out' | 'missing' | 'failing' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tb-setup-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const boat = join(bin, 'boat')
  if (o.boat !== 'missing') {
    writeFileSync(
      boat,
      `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(join(root, 'boat-calls.log'))}\n` +
        (o.boat === 'signed-out'
          ? `echo '{"error":{"code":"unauthorized","status":401}}' >&2; exit 1\n`
          : o.boat === 'failing'
            ? `echo 'boat: something else entirely' >&2; exit 1\n`
            : `[ "$1" = limits ] && echo '{"starts":{"day":{"remaining":7},"hour":{"remaining":3},"minute":{"remaining":1}}}' && exit 0\nexit 1\n`),
    )
    chmodSync(boat, 0o755)
  }
  const ssh = makeFakeSsh(join(root, 'ssh'))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const env: Env = {
    XDG_CONFIG_HOME: join(root, 'config'), TEST_BROKER_STATE: join(root, 'state'), TEST_BROKER_SOCKET: join(root, 's.sock'),
    XDG_STATE_HOME: join(root, 'xstate'), XDG_RUNTIME_DIR: join(root, 'run'), NO_COLOR: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  const cfgFile = join(root, 'config', 'test-broker', 'config.json')
  const write = (doc: object | string) => {
    mkdirSync(join(root, 'config', 'test-broker'), { recursive: true })
    writeFileSync(cfgFile, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2) + '\n')
  }
  const read = () => JSON.parse(readFileSync(cfgFile, 'utf8'))
  const cli = (args: string[], more: { cwd?: string } = {}): Promise<Res> =>
    new Promise((resolve) => {
      const p = spawn(BIN, args, { cwd: more.cwd ?? cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
      p.stdin.end()
      let out = ''
      let err = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (err += d))
      p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
    })
  const boatCalls = () => (existsSync(join(root, 'boat-calls.log')) ? readFileSync(join(root, 'boat-calls.log'), 'utf8').split('\n').filter(Boolean) : [])
  return { root, env, cfgFile, boat, ssh, cwd, write, read, cli, boatCalls }
}

/** a config with the fake boat and the fake ssh */
const base = (m: { boat: string; ssh: FakeSsh }, ssh: object = {}) => ({ boatBin: m.boat, ssh: { sshBin: m.ssh.ssh, scpBin: m.ssh.scp, minFreeGb: 0, ...ssh } })

/** a fake server: `reply(op)` per request; records the ops */
async function fakeServer(sock: string, reply: (r: Record<string, unknown>) => object) {
  const ops: string[] = []
  const srv: Server = createServer((c) => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        ops.push(r.op)
        c.write(`${JSON.stringify(reply(r))}\n`)
      }
    })
    c.on('error', () => {})
  })
  await new Promise<void>((r) => srv.listen(sock, r))
  return { ops, close: () => new Promise<void>((r) => srv.close(() => r())) }
}

const hello = (o: object) => ({ t: 'hello', version: cliVersion(), pid: 42, startedAt: Date.now(), boat: 'on', ssh: 'on', ...o })
const reloadOk = (changes: string[]) => ({ t: 'reload', ok: true, changes, restartNeeded: [], errors: [] })

test('config path, show and check: the files, the defaults filled in, each error on a line, --repo', async () => {
  const m = machine()
  let r = await m.cli(['config', 'path'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, new RegExp(`^machine config +${m.cfgFile} \\(not there: the defaults apply\\)$`, 'm'))
  assert.match(r.out, new RegExp(`^socket +${m.env.TEST_BROKER_SOCKET}$`, 'm'))
  assert.doesNotMatch(r.out, /repo config/, 'not in a worktree')
  r = await m.cli(['config', 'path', '--json'])
  const p = JSON.parse(r.out)
  assert.deepEqual(p.machineConfig, { path: m.cfgFile, exists: false })
  assert.equal(p.runsDb, join(m.env.TEST_BROKER_STATE, 'runs.db'))
  assert.equal(p.boxFlags, join(m.env.TEST_BROKER_STATE, 'box-flags.json'))
  assert.equal(p.repoConfig, null)
  // show: the defaults filled in
  m.write({ budgetFactor: 0.5 })
  r = await m.cli(['config', 'show'])
  assert.equal(r.code, 0, r.err)
  const shown = JSON.parse(r.out)
  assert.equal(shown.budgetFactor, 0.5)
  assert.equal(shown.boat.maxBoxes, 12)
  assert.equal(shown.ssh.mode, 'off')
  assert.ok(r.out.includes('\n  "boat"'), 'pretty without --json')
  r = await m.cli(['config', 'show', '--json'])
  assert.equal(r.out.trim().split('\n').length, 1)
  // check: ok; then a bad value, each error on a line, exit 1
  r = await m.cli(['config', 'check'])
  assert.deepEqual([r.code, r.out], [0, `ok     machine config: ${m.cfgFile}\n`])
  m.write({ budgetFactor: 9 })
  r = await m.cli(['config', 'check'])
  assert.equal(r.code, 1)
  assert.equal(r.err, `error: machine config: ${m.cfgFile}.budgetFactor: must be a number from 0.1 to 4\n`)
  r = await m.cli(['config', 'check', '--json'])
  assert.equal(r.code, 1)
  assert.equal(JSON.parse(r.out).ok, false)
  r = await m.cli(['config', 'show'])
  assert.equal(r.code, 1)
  assert.match(r.err, /budgetFactor: must be a number/)
  // --repo: outside a worktree, exit 1; in one, its .test-broker.json
  r = await m.cli(['config', 'check', '--repo'])
  assert.equal(r.code, 1)
  assert.match(r.err, /not inside a git worktree/)
  const wt = join(m.root, 'repo')
  mkdirSync(wt)
  execFileSync('git', ['init', '-q', wt], { env: { ...process.env, ...m.env } })
  r = await m.cli(['config', 'check', '--repo'], { cwd: wt })
  assert.equal(r.code, 1, 'no .test-broker.json, asked for by --repo')
  assert.match(r.err, /not found/)
  r = await m.cli(['config', 'check'], { cwd: wt })
  assert.equal(r.code, 1, 'the machine config is still bad')
  assert.match(r.out, /ok     repo config: .*\(not there: test-broker runs this repo's commands directly\)/)
  m.write({})
  writeFileSync(join(wt, '.test-broker.json'), JSON.stringify({ suites: { unit: { local: { cpus: 2 } } } }))
  r = await m.cli(['config', 'check'], { cwd: wt })
  assert.equal(r.code, 0, r.err)
  assert.equal(r.out.trim().split('\n').length, 2)
  r = await m.cli(['config', 'show', '--repo'], { cwd: wt })
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out).suites.unit.local.cpus, 2)
  r = await m.cli(['config', 'path', '--json'], { cwd: wt })
  assert.deepEqual(JSON.parse(r.out).repoConfig, { path: join(execFileSync('git', ['-C', wt, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), '.test-broker.json'), exists: true })
  writeFileSync(join(wt, '.test-broker.json'), JSON.stringify({ suites: { unit: { local: { cpus: 'x' } } } }))
  r = await m.cli(['config', 'check', '--repo'], { cwd: wt })
  assert.equal(r.code, 1)
  assert.match(r.err, /^error: repo config: .*cpus/)
})

test('config path: a warning when the server reads another config file', async () => {
  const m = machine()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, () => hello({ configPath: '/elsewhere/config.json' }))
  try {
    const r = await m.cli(['config', 'path', '--json'])
    assert.equal(r.code, 0)
    assert.equal(JSON.parse(r.out).serverConfigPath, '/elsewhere/config.json')
    assert.match(r.err, /^warning: the server reads another config file: \/elsewhere\/config\.json/)
  } finally {
    await srv.close()
  }
})

test('doctor: each check; a down host is a fail; warns for few CPUs; the ssh options; --json; exit 1 with a fail', async () => {
  const m = machine()
  m.ssh.down('h2')
  m.write(base(m, { mode: 'on', hosts: [{ name: 'h1', host: 'h1', cpus: 2, memGb: 2 }, { name: 'h2', host: 'h2', cpus: 2, memGb: 2 }, { name: 'h3', host: 'h3', user: 'tb', cpus: 256, memGb: 2 }] }))
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, () => hello({ configPath: m.cfgFile }))
  try {
    let r = await m.cli(['doctor', '--json'])
    assert.equal(r.code, 1, r.err)
    const C = JSON.parse(r.out) as Chk[]
    const by = Object.fromEntries(C.map((c) => [c.check, c]))
    assert.deepEqual(C.map((c) => c.check), ['node', 'config', 'server', 'service', 'boat', 'ssh h1', 'ssh h2', 'ssh h3', 'repo'])
    assert.equal(by.node.status, 'ok')
    assert.equal(by.config.status, 'ok')
    assert.equal(by.server.status, 'ok')
    // no unit in this machine's XDG_CONFIG_HOME: a warn (systemctl is not asked); the rest in install-cmd.test.ts
    assert.equal(by.service.status, 'warn')
    assert.match(by.service.detail, /^no service unit \(.*\/config\/systemd\/user\/test-brokerd\.service\)/)
    assert.equal(by.boat.status, 'ok')
    assert.match(by.boat.detail, /signed in; 7 start\(s\) left today/)
    assert.equal(by['ssh h1'].status, 'ok', by['ssh h1'].detail)
    assert.match(by['ssh h1'].detail, /^h1: ok \(node v\d+\.\d+\.\d+, git \S+, \d+ CPUs, [\d.]+ GB free\)$/)
    assert.equal(by['ssh h2'].status, 'fail')
    assert.match(by['ssh h2'].detail, /^h2: the connection failed: ssh: connect to host h2 port 22: Connection refused$/)
    assert.match(by['ssh h2'].fix!, /BatchMode=yes -o StrictHostKeyChecking=yes h2 true/)
    assert.equal(by['ssh h3'].status, 'warn')
    assert.match(by['ssh h3'].detail, /^tb@h3: \d+ CPUs, fewer than cpus 256/)
    assert.match(by['ssh h3'].fix!, /set cpus to \d+ or less/)
    assert.equal(by.repo.status, 'ok')
    assert.ok(C.every((c) => c.status === 'ok' || c.fix), 'a fix for each warn and fail')
    // every ssh call with test-brokerd's options (SshHost)
    const calls = m.ssh.calls().filter((c) => c[0] === 'ssh')
    assert.ok(calls.length >= 5)
    for (const c of calls) for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ConnectTimeout=20']) assert.ok(c.includes(o), `${o} in ${c.join(' ')}`)
    // the text: one line per check, a fix line under each warn and fail
    r = await m.cli(['doctor'])
    assert.equal(r.code, 1)
    assert.match(r.out, /^ok    node: node v/m)
    assert.match(r.out, /^fail  ssh h2: h2: the connection failed.*\n      fix: make 'ssh -o BatchMode=yes/m)
    assert.match(r.out, /^warn  ssh h3: /m)
    assert.match(r.out, /\n1 fail, 2 warn, 6 ok\n$/)
    // the host back up: no fail, exit 0 (a warn is allowed)
    m.ssh.down('h2', false)
    r = await m.cli(['doctor', '--json'])
    assert.equal(r.code, 0, r.out)
  } finally {
    await srv.close()
  }
  // the server down, and the repo's remote script missing: fails
  const wt = join(m.root, 'repo')
  mkdirSync(wt)
  execFileSync('git', ['init', '-q', wt], { env: { ...process.env, ...m.env } })
  writeFileSync(join(wt, '.test-broker.json'), JSON.stringify({ remote: { remoteScript: 'remote.sh' }, suites: { unit: { local: { cpus: 2 } } } }))
  m.write(base(m))
  let r = await m.cli(['doctor', '--json'], { cwd: wt })
  let by = Object.fromEntries((JSON.parse(r.out) as Chk[]).map((c) => [c.check, c]))
  assert.equal(r.code, 1)
  assert.equal(by.server.status, 'fail')
  assert.match(by.server.detail, /the server is not running/)
  assert.equal(by.repo.status, 'fail')
  assert.match(by.repo.detail, /remote\.sh is not there/)
  writeFileSync(join(wt, 'remote.sh'), '#!/bin/sh\n')
  r = await m.cli(['doctor', '--json'], { cwd: wt })
  by = Object.fromEntries((JSON.parse(r.out) as Chk[]).map((c) => [c.check, c]))
  assert.match(by.repo.detail, /not executable/)
  chmodSync(join(wt, 'remote.sh'), 0o755)
  r = await m.cli(['doctor', '--json'], { cwd: wt })
  by = Object.fromEntries((JSON.parse(r.out) as Chk[]).map((c) => [c.check, c]))
  assert.equal(by.repo.status, 'ok')
  // a bad machine config: a fail, with the fix
  m.write('{ nope')
  r = await m.cli(['doctor', '--json'])
  by = Object.fromEntries((JSON.parse(r.out) as Chk[]).map((c) => [c.check, c]))
  assert.equal(by.config.status, 'fail')
  assert.equal(by.config.fix, 'fix the file: test-broker config check')
})

/** doctor's check 4 lines (#72: the first one, then a warn for Boat boxes still up and one for ssh.mode trial) */
const boatOf = (r: Res) => (JSON.parse(r.out) as Chk[]).filter((c) => c.check === 'boat')
const h1 = { name: 'h1', host: 'h1', cpus: 2, memGb: 2 }

test('doctor check 4 with the server down (#72): Boat off by config is ok, no boat CLI is ok with hosts, a CLI that fails is a warn, boat.enabled true is a fail', async () => {
  // off by config, no ssh hosts: local only, no boat call
  const m = machine()
  m.write({ ...base(m), boat: { maxBoxes: 0 } })
  let r = await m.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', 'Boat is off (boat.maxBoxes is 0): local only']])
  m.write({ ...base(m), boat: { enabled: false } })
  r = await m.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', 'Boat is off (boat.enabled is false): local only']])
  // off by config, ssh hosts on: ok; ssh.mode trial: one more line, a warn
  m.write({ ...base(m, { mode: 'on', hosts: [h1] }), boat: { enabled: false } })
  r = await m.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', 'Boat is off (boat.enabled is false); runs go to ssh hosts, then here']])
  m.write({ ...base(m, { mode: 'trial', trialShare: 0.25, hosts: [h1] }), boat: { enabled: false } })
  r = await m.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail, c.fix]), [
    ['ok', 'Boat is off (boat.enabled is false); runs go to ssh hosts, then here', null],
    ['warn', 'only 25% of the runs use the hosts, the rest run here', 'ssh.mode on'],
  ])
  assert.deepEqual(m.boatCalls(), [], 'no boat call while Boat is off by config')
  // boat.enabled true with boat.maxBoxes 0: a config error
  m.write({ ...base(m), boat: { enabled: true, maxBoxes: 0 } })
  r = await m.cli(['doctor', '--json'])
  assert.equal(r.code, 1)
  const cfgChk = (JSON.parse(r.out) as Chk[]).find((c) => c.check === 'config')!
  assert.equal(cfgChk.status, 'fail')
  assert.match(cfgChk.detail, /boat\.enabled is true, but boat\.maxBoxes is 0/)
  m.write({ ...base(m), boat: { enabled: 'yes' } })
  r = await m.cli(['config', 'check'])
  assert.equal(r.code, 1)
  assert.match(r.err, /boat\.enabled: must be true, false or "auto"/)
  // no boat CLI (auto): ok with ssh hosts, a warn without
  const n = machine({ boat: 'missing' })
  n.write(base(n))
  r = await n.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail, c.fix]), [['warn', 'no remote provider: every run is here', 'test-broker box add ssh …, or set boat.enabled: false']])
  n.write(base(n, { mode: 'on', hosts: [h1] }))
  r = await n.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', `Boat is off (no boat CLI on the PATH (boatBin: ${n.boat})); runs go to ssh hosts, then here`]])
  // boat.enabled true and no boat CLI: a fail (exit 1)
  n.write({ ...base(n, { mode: 'on', hosts: [h1] }), boat: { enabled: true } })
  r = await n.cli(['doctor', '--json'])
  assert.equal(r.code, 1)
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['fail', `boat.enabled is true, but Boat is off: no boat CLI on the PATH (boatBin: ${n.boat})`]])
  assert.match(boatOf(r)[0].fix!, /boat\.enabled to "auto" or false/)
  // a boat CLI that is there but fails (auto): a warn; one call, boat limits --json
  const f = machine({ boat: 'failing' })
  f.write(base(f, { mode: 'on', hosts: [h1] }))
  r = await f.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.fix]), [['warn', 'check the CLI (boat limits --json), or set boat.enabled: false']])
  assert.match(boatOf(r)[0].detail, /^Boat is off: the boat CLI \(.*\) failed: .*something else entirely/)
  assert.deepEqual(f.boatCalls(), ['limits --json'])
  // signed out: Boat is on (the server waits for a login); a warn
  const s = machine({ boat: 'signed-out' })
  s.write(base(s))
  r = await s.cli(['doctor', '--json'])
  assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['warn', 'Boat is on, but the boat CLI is signed out: runs go here (or to ssh hosts)']])
})

test('doctor check 4 from the server\'s hello (#72): its Boat state, Boat boxes still up, an older server (needs-boat: a fail), the restart notes', async () => {
  const m = machine()
  m.write(base(m, { mode: 'on', hosts: [h1] }))
  let h: object = {}
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, () => hello({ configPath: m.cfgFile, ...h }))
  try {
    // Boat off by the server's config (this one too), 2 Boat boxes kept: ok, then a warn; no boat call
    m.write({ ...base(m, { mode: 'on', hosts: [h1] }), boat: { enabled: false } })
    h = { boat: 'off', boatWhy: 'boat.enabled is false', boatSetting: 'off', boatCause: 'config', boatKeptRows: 2, ssh: 'on', sshHosts: 1 }
    let r = await m.cli(['doctor', '--json'])
    assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [
      ['ok', 'Boat is off (boat.enabled is false); runs go to ssh hosts, then here'],
      ['warn', '2 Boat box(es) may still be up (they were up when Boat turned off): they run until their ttl'],
    ])
    assert.match(boatOf(r)[1].fix!, /^boat stop <id> for each/)
    assert.deepEqual(m.boatCalls(), [])
    // boat.enabled true, and the CLI failed at the server's start: a fail
    m.write(base(m, { mode: 'on', hosts: [h1] }))
    h = { boat: 'off', boatWhy: 'the boat CLI (boat) failed: boom', boatSetting: 'on', boatCause: 'failed', boatKeptRows: 0, ssh: 'on', sshHosts: 1 }
    r = await m.cli(['doctor', '--json'])
    assert.equal(r.code, 1)
    assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['fail', 'boat.enabled is true, but Boat is off: the boat CLI (boat) failed: boom']])
    // no boat CLI at the server's start, no ssh hosts: a warn
    h = { boat: 'off', boatWhy: 'no boat CLI on the PATH (boatBin: boat)', boatSetting: 'auto', boatCause: 'missing', boatKeptRows: 0, ssh: 'off', sshHosts: 0 }
    r = await m.cli(['doctor', '--json'])
    assert.deepEqual(boatOf(r).map((c) => c.status), ['warn'])
    // Boat on: the CLI checked from this shell, as before
    h = { boat: 'on', boatWhy: null, boatSetting: 'auto', boatCause: null, boatKeptRows: 0, ssh: 'on', sshHosts: 1 }
    r = await m.cli(['doctor', '--json'])
    assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', 'Boat is on: signed in; 7 start(s) left today']])
    // an older server (v0.11: no boat* fields), Boat off, no ssh host listed: a warn
    h = { boat: 'off', ssh: 'off' }
    r = await m.cli(['doctor', '--json'])
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(boatOf(r).map((c) => c.status), ['warn'])
    assert.match(boatOf(r)[0].detail, /^Boat is off: the server runs with Boat off/)
    // the same with ssh hosts listed (hello ssh: needs-boat): it uses none of them: a fail, fixed by a restart
    h = { boat: 'off', ssh: 'needs-boat' }
    r = await m.cli(['doctor', '--json'])
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(boatOf(r).map((c) => c.status), ['warn', 'fail'])
    assert.match(boatOf(r)[1].detail, /^ssh hosts are listed, but this server is an older release that uses no ssh host while Boat is off: no shard goes to them/)
    assert.equal(boatOf(r)[1].fix, 'restart the server on this release: test-broker server restart')
    // the server runs Boat, the config now turns it off: ok, a restart note, no boat call
    const calls = m.boatCalls().length
    m.write({ ...base(m, { mode: 'on', hosts: [h1] }), boat: { enabled: false } })
    h = { boat: 'on', boatWhy: null, boatSetting: 'auto', boatCause: null, boatKeptRows: 0, ssh: 'on', sshHosts: 1 }
    r = await m.cli(['doctor', '--json'])
    assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', 'Boat is on; boat.enabled is false in the machine config: Boat is off from the next restart (test-broker server restart)']])
    assert.equal(m.boatCalls().length, calls, 'no boat call for a Boat the config turned off')
    // the server runs with Boat off by its config, the config now says true (or auto): a restart note, no boat call
    m.write({ ...base(m, { mode: 'on', hosts: [h1] }), boat: { enabled: true } })
    h = { boat: 'off', boatWhy: 'boat.enabled is false', boatSetting: 'off', boatCause: 'config', boatKeptRows: 0, ssh: 'on', sshHosts: 1 }
    r = await m.cli(['doctor', '--json'])
    assert.deepEqual(boatOf(r).map((c) => [c.status, c.detail]), [['ok', 'Boat is off (boat.enabled is false); runs go to ssh hosts, then here; the machine config now has boat.enabled true: Boat is on from the next restart (test-broker server restart)']])
    m.write(base(m, { mode: 'on', hosts: [h1] }))
    r = await m.cli(['doctor', '--json'])
    assert.match(boatOf(r)[0].detail, /; the machine config now has boat\.enabled "auto": Boat may be on from the next restart/)
    assert.equal(m.boatCalls().length, calls)
  } finally {
    await srv.close()
  }
})

test('box add ssh with Boat off (#72): not refused; the host is added and the server reloaded', async () => {
  // the client alone: boat.maxBoxes 0, no boat CLI
  const n = machine({ boat: 'missing' })
  n.write({ ...base(n), boat: { maxBoxes: 0 } })
  let r = await n.cli(['box', 'add', 'ssh', 'h2', '--host', 'h2', '--cpus', '2', '--mem-gb', '2', '--dry-run'])
  assert.equal(r.code, 0, r.err)
  assert.doesNotMatch(r.err, /#72|Boat side/)
  // a server with Boat off: added and reloaded; no boat call
  const m = machine()
  m.write({ ...base(m, { mode: 'on', hosts: [h1] }), boat: { enabled: false } })
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (q) =>
    q.op === 'hello' ? hello({ configPath: m.cfgFile, boat: 'off', boatWhy: 'boat.enabled is false', boatSetting: 'off', boatCause: 'config', boatKeptRows: 0, sshHosts: 1 }) : q.op === 'reload' ? reloadOk(['ssh host h2 added (h2, 2 CPUs, 2 GB, 1 slot(s))']) : { t: 'error', error: 'no' },
  )
  try {
    r = await m.cli(['box', 'add', 'ssh', 'h2', '--host', 'h2', '--cpus', '2', '--mem-gb', '2'])
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^added ssh host h2 \(h2, 2 CPUs, 2 GB\)/)
    assert.match(r.out, /reloaded: 1 change\(s\)\n {2}ssh host h2 added/)
    assert.deepEqual(m.read().ssh.hosts.map((x: { name: string }) => x.name), ['h1', 'h2'])
    assert.ok(srv.ops.includes('reload'))
    assert.deepEqual(m.boatCalls(), [])
  } finally {
    await srv.close()
  }
})

test('box add ssh: values, a dry run, a new file (dir 0700, file 0600), the reload, already listed, the check', async () => {
  const m = machine()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (r) => (r.op === 'hello' ? hello({ configPath: m.cfgFile }) : r.op === 'reload' ? reloadOk(['ssh host h1 added (h1, 2 CPUs, 2 GB, 1 slot(s))']) : { t: 'error', error: `unknown op ${r.op}` }))
  try {
    // bad arguments and values: exit 2, by the flag
    let r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2'])
    assert.deepEqual([r.code, r.err], [2, 'test-broker box add ssh: missing --mem-gb\n'])
    r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', 'x', '--mem-gb', '2'])
    assert.deepEqual([r.code, r.err], [2, 'test-broker box add ssh: --cpus: must be a number from 2 to 256\n'])
    r = await m.cli(['box', 'add', 'ssh', 'H_1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2'])
    assert.equal(r.code, 2)
    assert.match(r.err, /<name>: must be 1-31 lowercase letters/)
    r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', '-oProxyCommand=x', '--cpus', '2', '--mem-gb', '2'])
    assert.equal(r.code, 2)
    // a dry run: nothing written
    r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2', '--no-check', '--dry-run'])
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^dry run: nothing written to .*config\.json\. The new ssh part:\n/)
    assert.match(r.out, /"mode": "on",\n {4}"hosts": \[/)
    assert.match(r.err, /note: ssh\.mode was off: set to on/)
    assert.equal(existsSync(m.cfgFile), false)
    assert.equal(existsSync(join(m.root, 'config')), false)
    assert.ok(!srv.ops.includes('reload'))
    // a new file: {} with the host; the dir 0700, the file 0600; the server reads it: reloaded
    r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2', '--no-check', '--no-fsync'])
    assert.equal(r.code, 0, r.err)
    assert.equal(r.out, `added ssh host h1 (h1, 2 CPUs, 2 GB) in ${m.cfgFile} (a new file)\nreloaded: 1 change(s)\n  ssh host h1 added (h1, 2 CPUs, 2 GB, 1 slot(s))\n`)
    assert.equal(readFileSync(m.cfgFile, 'utf8'), '{\n  "ssh": {\n    "mode": "on",\n    "hosts": [\n      {\n        "name": "h1",\n        "host": "h1",\n        "cpus": 2,\n        "memGb": 2,\n        "fsync": false\n      }\n    ]\n  }\n}\n')
    assert.equal(statSync(m.cfgFile).mode & 0o777, 0o600)
    assert.equal(statSync(join(m.root, 'config', 'test-broker')).mode & 0o777, 0o700)
    assert.deepEqual(srv.ops.filter((o) => o === 'reload'), ['reload'])
    // already listed: by name, by host
    r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'other', '--cpus', '2', '--mem-gb', '2', '--no-check'])
    assert.deepEqual([r.code, r.err], [1, `test-broker box add ssh: ssh host h1 is already listed in ${m.cfgFile}\n`])
    r = await m.cli(['box', 'add', 'ssh', 'h9', '--host', 'h1', '--cpus', '2', '--mem-gb', '2', '--no-check'])
    assert.equal(r.code, 1)
    assert.match(r.err, /host h1 is already listed .*, as h1/)
    // the check (the fake ssh): a down host stops it, with the fix; nothing written
    const cfg = m.read()
    cfg.boatBin = m.boat
    cfg.ssh = { sshBin: m.ssh.ssh, scpBin: m.ssh.scp, minFreeGb: 0, ...cfg.ssh }
    m.write(cfg)
    m.ssh.down('h2')
    const before = readFileSync(m.cfgFile, 'utf8')
    r = await m.cli(['box', 'add', 'ssh', 'h2', '--host', 'h2', '--cpus', '2', '--mem-gb', '2'])
    assert.equal(r.code, 1)
    assert.match(r.err, /^test-broker box add ssh: h2: the connection failed: .*\nfix: make 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes h2 true' work/)
    assert.equal(readFileSync(m.cfgFile, 'utf8'), before)
    m.ssh.down('h2', false)
    r = await m.cli(['box', 'add', 'ssh', 'h2', '--host', 'h2', '--user', 'tb', '--cpus', '2', '--mem-gb', '2', '--slots', '2', '--json'])
    assert.equal(r.code, 0, r.err)
    const j = JSON.parse(r.out)
    assert.equal(j.ok, true)
    assert.equal(j.added, 'h2')
    assert.match(j.backup, /config\.json\.bak-\d{8}T\d{6}$/)
    assert.deepEqual(j.reload, { changes: ['ssh host h1 added (h1, 2 CPUs, 2 GB, 1 slot(s))'], restartNeeded: [] })
    assert.ok(m.ssh.calls().some((c) => c.includes('tb@h2')), 'the check ran over ssh')
    // key order kept: boatBin first, then ssh with its keys in their order, the new host last
    const after = m.read()
    assert.deepEqual(Object.keys(after), ['ssh', 'boatBin'])
    assert.deepEqual(Object.keys(after.ssh), ['sshBin', 'scpBin', 'minFreeGb', 'mode', 'hosts'])
    assert.deepEqual(after.ssh.hosts.map((h: { name: string }) => h.name), ['h1', 'h2'])
    assert.deepEqual(after.ssh.hosts[1], { name: 'h2', host: 'h2', user: 'tb', cpus: 2, memGb: 2, slots: 2 })
  } finally {
    await srv.close()
  }
})

test('box add ssh: ssh.mode off with other hosts needs --enable (which names them); another configPath: no reload', async () => {
  const m = machine()
  m.write(base(m, { mode: 'off', hosts: [{ name: 'h1', host: 'h1', cpus: 2, memGb: 2 }, { name: 'h3', host: 'h3', cpus: 2, memGb: 2 }] }))
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (r) => (r.op === 'hello' ? hello({ configPath: '/elsewhere/config.json' }) : reloadOk([])))
  try {
    let r = await m.cli(['box', 'add', 'ssh', 'h2', '--host', 'h2', '--cpus', '2', '--mem-gb', '2'])
    assert.equal(r.code, 1)
    assert.equal(r.err, 'test-broker box add ssh: ssh.mode is off, and 2 other host(s) are listed (h1, h3): --enable turns ssh on, and brings them back too\n')
    assert.equal(m.read().ssh.hosts.length, 2)
    r = await m.cli(['box', 'add', 'ssh', 'h2', '--host', 'h2', '--cpus', '2', '--mem-gb', '2', '--enable'])
    assert.equal(r.code, 0, r.err)
    assert.match(r.err, /note: ssh\.mode was off: set to on; this also brings back h1, h3/)
    assert.match(r.err, /warning: the server reads another config file \(\/elsewhere\/config\.json\): not reloaded/)
    assert.ok(!srv.ops.includes('reload'), 'not reloaded')
    assert.equal(m.read().ssh.mode, 'on')
    assert.deepEqual(Object.keys(m.read().ssh), ['sshBin', 'scpBin', 'minFreeGb', 'mode', 'hosts'], 'mode kept in its place')
  } finally {
    await srv.close()
  }
  // the server down: the change applies at its start
  // (and ssh.mode trial set by hand before the first host: not valid alone, kept with the host)
  const t = machine()
  t.write(base(t, { mode: 'trial' }))
  assert.equal((await t.cli(['config', 'check'])).code, 1)
  const rt = await t.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2'])
  assert.equal(rt.code, 0, rt.err)
  assert.deepEqual([t.read().ssh.mode, t.read().ssh.hosts.length], ['trial', 1])
  const r = await m.cli(['box', 'add', 'ssh', 'h4', '--host', 'h4', '--cpus', '2', '--mem-gb', '2'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /\nthe server is not running: the change applies when it starts\n$/)
})

test('box add ssh: a symlinked config is written at its target (the link kept); the backups, the newest 5 kept', async () => {
  const m = machine()
  const real = join(m.root, 'dotfiles', 'tb.json')
  mkdirSync(join(m.root, 'dotfiles'))
  writeFileSync(real, JSON.stringify(base(m), null, 2) + '\n')
  chmodSync(real, 0o640)
  mkdirSync(join(m.root, 'config', 'test-broker'), { recursive: true })
  symlinkSync(real, m.cfgFile)
  // 6 old backups of the target (and one of another file, left alone)
  for (let i = 0; i < 6; i++) writeFileSync(join(m.root, 'dotfiles', `tb.json.bak-2026010${i + 1}T000000`), '{}')
  writeFileSync(join(m.root, 'dotfiles', 'other.json.bak-20260101T000000'), '{}')
  const r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2'])
  assert.equal(r.code, 0, r.err)
  assert.ok(lstatSync(m.cfgFile).isSymbolicLink(), 'still a symlink')
  assert.equal(JSON.parse(readFileSync(real, 'utf8')).ssh.hosts[0].name, 'h1')
  assert.equal(statSync(real).mode & 0o777, 0o640, 'the old mode')
  const baks = backupsOf(real).map((f) => f.slice(f.lastIndexOf('/') + 1))
  assert.equal(baks.length, 5)
  assert.deepEqual(baks.slice(0, 4), ['tb.json.bak-20260103T000000', 'tb.json.bak-20260104T000000', 'tb.json.bak-20260105T000000', 'tb.json.bak-20260106T000000'])
  assert.match(baks[4], /^tb\.json\.bak-\d{8}T\d{6}$/)
  assert.deepEqual(JSON.parse(readFileSync(join(m.root, 'dotfiles', baks[4]), 'utf8')), base(m), 'the backup holds the old file')
  assert.ok(existsSync(join(m.root, 'dotfiles', 'other.json.bak-20260101T000000')))
  assert.deepEqual(readdirSync(join(m.root, 'dotfiles')).filter((n) => n.includes('.tmp-')), [], 'no temp file left')
  assert.deepEqual(readdirSync(join(m.root, 'config', 'test-broker')), ['config.json'], 'nothing next to the link')
})

test('the config write: a file changed since it was read (mtime or size) is not written; same-second backups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-cfgw-'))
  const f = join(dir, 'config.json')
  writeFileSync(f, '{"b":1,"a":2}\n')
  let cf = readConfigFile(f)
  writeFileSync(f, '{"b":1,"a":22}\n')
  assert.throws(() => writeConfigFile(cf, { ...cf.doc, c: 3 }), /changed since it was read .*nothing written/)
  assert.equal(readFileSync(f, 'utf8'), '{"b":1,"a":22}\n')
  assert.deepEqual(readdirSync(dir), ['config.json'], 'no backup, no temp file')
  // a new file that appeared meanwhile
  const g = join(dir, 'new', 'config.json')
  cf = readConfigFile(g)
  assert.equal(cf.exists, false)
  mkdirSync(join(dir, 'new'))
  writeFileSync(g, '{}')
  assert.throws(() => writeConfigFile(cf, { x: 1 }), /changed since it was read/)
  // unchanged: written, key order kept; two writes in one second: two backups
  cf = readConfigFile(f)
  const now = new Date('2026-12-10T10:11:12.345Z')
  assert.equal(backupStamp(now), '20261210T101112')
  const w1 = writeConfigFile(cf, { ...cf.doc, c: 3 }, now)
  assert.equal(readFileSync(f, 'utf8'), '{\n  "b": 1,\n  "a": 22,\n  "c": 3\n}\n')
  const w2 = writeConfigFile(readConfigFile(f), { d: 4 }, now)
  assert.deepEqual([w1.backup, w2.backup], [`${f}.bak-20261210T101112`, `${f}.bak-20261210T101112-2`])
  assert.deepEqual(backupsOf(f), [w1.backup, w2.backup])
  // not JSON: refused, nothing written
  writeFileSync(f, '{ no')
  assert.throws(() => readConfigFile(f), /not valid JSON.*fix it first/)
})

test('box remove: an ssh host out; the last one sets ssh.mode off; a Boat box is refused; no such host', async () => {
  const m = machine()
  m.write(base(m, { mode: 'trial', hosts: [{ name: 'devops2', host: 'd2', cpus: 2, memGb: 2 }, { name: 'h3', host: 'h3', cpus: 2, memGb: 2 }] }))
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (r) =>
    r.op === 'hello' ? hello({ configPath: m.cfgFile }) : r.op === 'reload' ? reloadOk(['ssh host x removed (it goes once no shard of ours is on it)']) : r.op === 'boxes' ? { t: 'boxes', boxes: [{ name: 'tbx-abc-shared-7', size: 'large', state: 'idle' }, { name: 'ssh-h3', size: 'ssh', state: 'idle' }] } : { t: 'error', error: 'no' })
  try {
    let r = await m.cli(['box', 'remove', 'ssh-devops2'])
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^removed ssh host devops2 in .* \(backup: config\.json\.bak-\d{8}T\d{6}\)\nreloaded: 1 change\(s\)\n/)
    assert.deepEqual(m.read().ssh.hosts.map((h: { name: string }) => h.name), ['h3'])
    assert.equal(m.read().ssh.mode, 'trial')
    // a Boat box
    r = await m.cli(['box', 'remove', 'tbx-abc-shared-7'])
    assert.deepEqual([r.code, r.err], [1, "test-broker box remove: tbx-abc-shared-7 is a Boat box: the pool manages Boat boxes; use 'box pause' to keep it out\n"])
    r = await m.cli(['box', 'remove', 'nope', '--json'])
    assert.equal(r.code, 1)
    assert.match(JSON.parse(r.out).error, /^no ssh host nope in .* \(listed: h3\)$/)
    // the last host: ssh.mode off, said
    r = await m.cli(['box', 'remove', 'h3', '--dry-run'])
    assert.equal(r.code, 0)
    assert.equal(m.read().ssh.hosts.length, 1, 'a dry run writes nothing')
    r = await m.cli(['box', 'remove', 'h3'])
    assert.equal(r.code, 0, r.err)
    assert.match(r.err, /note: h3 was the last ssh host: ssh\.mode set to off/)
    const after = m.read()
    assert.deepEqual([after.ssh.mode, after.ssh.hosts], ['off', []])
    assert.deepEqual(srv.ops.filter((o) => o === 'reload').length, 2)
  } finally {
    await srv.close()
  }
})

test('box add ssh: a config that fails for another reason than "mode needs a host" is refused (hosts as an object is never dropped)', async () => {
  const m = machine()
  const text = JSON.stringify({ ...base(m), ssh: { mode: 'on', sshBin: m.ssh.ssh, hosts: { devops2: { name: 'devops2', host: 'd2', cpus: 2, memGb: 2 } } } }, null, 2)
  m.write(text)
  const r = await m.cli(['box', 'add', 'ssh', 'devops3', '--host', 'd3', '--cpus', '2', '--mem-gb', '2', '--no-check'])
  assert.equal(r.code, 1)
  assert.match(r.err, /ssh\.hosts: must be a list .*; fix the config first \(test-broker config check\): nothing written/)
  assert.equal(readFileSync(m.cfgFile, 'utf8'), text)
})

test('box add ssh: a read-only config dir: exit 1, a clean message (also as JSON), no temp file, the file as it was', { skip: process.getuid?.() === 0 ? 'root writes anywhere' : false }, async () => {
  const m = machine()
  m.write(base(m))
  const before = readFileSync(m.cfgFile, 'utf8')
  const dir = join(m.root, 'config', 'test-broker')
  chmodSync(dir, 0o500)
  try {
    let r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2', '--no-check'])
    assert.equal(r.code, 1)
    assert.match(r.err, /^test-broker box add ssh: writing the temp file .*\.tmp-\S+ failed: .*permission denied.*\. Nothing written: .*config\.json is as it was\.\n$/i)
    assert.doesNotMatch(r.err, /\n\s+at /, 'no stack trace')
    r = await m.cli(['box', 'add', 'ssh', 'h1', '--host', 'h1', '--cpus', '2', '--mem-gb', '2', '--no-check', '--json'])
    assert.equal(r.code, 1)
    assert.match(JSON.parse(r.out).error, /Nothing written/)
  } finally {
    chmodSync(dir, 0o700)
  }
  assert.deepEqual(readdirSync(dir), ['config.json'])
  assert.equal(readFileSync(m.cfgFile, 'utf8'), before)
})

test('box remove: the last host on a provider with a providers entry is refused (billing never dropped); a reload that fails after the write says so', async () => {
  const m = machine()
  m.write({ ...base(m, { mode: 'on', hosts: [{ name: 'h1', host: 'h1', cpus: 2, memGb: 2 }, { name: 'h2', host: 'h2', cpus: 2, memGb: 2, provider: 'vps' }, { name: 'h3', host: 'h3', cpus: 2, memGb: 2, provider: 'vps' }] }), providers: { h1: { account: 'a' }, vps: { account: 'b' } } })
  let r = await m.cli(['box', 'remove', 'h1'])
  assert.equal(r.code, 1)
  assert.match(r.err, /ssh host h1 is the last host on the provider "h1", and providers\.h1 is set in .*: remove that entry, or move it to another provider id, first/)
  assert.equal(m.read().ssh.hosts.length, 3)
  // another host still bills to vps: removed; the reload fails after the write: said, with the backup, exit 1
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (q) => (q.op === 'hello' ? hello({ configPath: m.cfgFile }) : { t: 'reload', ok: false, changes: [], restartNeeded: [], errors: ['boom'] }))
  try {
    r = await m.cli(['box', 'remove', 'h2'])
    assert.equal(r.code, 1)
    assert.match(r.out, /^removed ssh host h2 in .* \(backup: config\.json\.bak-/)
    assert.match(r.err, /error: the file is written \(backup: .*config\.json\.bak-\d{8}T\d{6}\), but the server's reload failed: boom/)
    assert.deepEqual(m.read().ssh.hosts.map((h: { name: string }) => h.name), ['h1', 'h3'])
  } finally {
    await srv.close()
  }
  r = await m.cli(['box', 'remove', 'h3'])
  assert.equal(r.code, 1)
  assert.match(r.err, /providers\.vps is set/)
})
