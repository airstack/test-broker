// The Server group (spec §7.1): `server run` (the real server in the CLI's process, with its own temp config, state
// dir and socket), `server status`, `server reload` (a change, a bad config, SIGHUP), `server logs`, and `server
// start|stop|restart` against a fake systemctl and a fake server. Never the live server or the real units.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { tmp } from '../harness.ts'
import { tailLines } from '../../src/tb/cmd/server.ts'
import { versionMatch } from '../../src/tb/version.ts'
import { writeFailBoatBin, writeFailGhBin } from '../fail-boat.ts'
import { makeFakeSsh } from '../fake-ssh.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')

type Env = Record<string, string>

function cli(args: string[], env: Env, bin = BIN): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { env: { ...process.env, NO_COLOR: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    p.stdin.end()
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

/** a temp machine: its config dir, state dir and socket */
function machine(config: object) {
  const root = tmp('tb-srv-')
  const env: Env = { XDG_CONFIG_HOME: join(root, 'config'), TEST_BROKER_STATE: join(root, 'state'), TEST_BROKER_SOCKET: join(root, 's.sock'), XDG_STATE_HOME: join(root, 'xstate') }
  mkdirSync(join(root, 'config', 'test-broker'), { recursive: true })
  const cfgFile = join(root, 'config', 'test-broker', 'config.json')
  writeFileSync(cfgFile, JSON.stringify(config))
  return { root, env, cfgFile }
}

/** resolves when the child's stderr has printed text matching `re` */
function stderrUntil(p: ChildProcess, re: RegExp): Promise<string> {
  let buf = ''
  return new Promise((resolve, reject) => {
    const on = (d: Buffer) => {
      buf += d
      if (re.test(buf)) {
        p.stderr!.off('data', on)
        resolve(buf)
      }
    }
    p.stderr!.on('data', on)
    p.once('exit', (c) => reject(new Error(`exited ${c} before ${re}: ${buf}`)))
  })
}

test('server run: the server in the foreground; status, reload (a change, ssh hosts live with Boat off, a restart-only key, a bad config), SIGHUP, logs, SIGTERM', async () => {
  // Boat off by the config, an ssh host (a fake one) listed: the hosts run with Boat off (#72). A boat and a gh that
  // record any call, first on the PATH
  const root = tmp('tb-srv-bins-')
  const boatBin = writeFailBoatBin(join(root, 'bin'))
  writeFailGhBin(join(root, 'bin'))
  const ssh = makeFakeSsh(join(root, 'ssh'))
  const h1 = { name: 'h1', host: 'h1', cpus: 4, memGb: 8 }
  const cfgOf = (budgetFactor: number, hosts: object[], boat: object = { enabled: false }) => ({ budgetFactor, boatBin, boat, ssh: { mode: 'on', minFreeGb: 0, sshBin: ssh.ssh, scpBin: ssh.scp, hosts } })
  const m = machine(cfgOf(0.5, [h1]))
  const p = spawn(BIN, ['server', 'run'], { env: { ...process.env, NO_COLOR: '1', ...m.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const up = await stderrUntil(p, /test-brokerd listening on .*s\.sock.*\n/)
    assert.match(up, /listening on .*s\.sock \(budget 0\.5 × nproc; boat off \(boat\.enabled is false\), ssh on \(1 host\(s\)\)\)/)
    // status
    let r = await cli(['server', 'status', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    const s = JSON.parse(r.out)
    assert.equal(s.pid, p.pid, 'the server runs in the CLI\'s own process')
    assert.deepEqual([s.socket, s.configPath, s.stateDir, s.boat, s.ssh], [m.env.TEST_BROKER_SOCKET, m.cfgFile, m.env.TEST_BROKER_STATE, 'off', 'on'])
    // the hello fields of #72
    assert.deepEqual([s.boatWhy, s.boatSetting, s.boatCause, s.boatKeptRows, s.sshHosts], ['boat.enabled is false', 'off', 'config', 0, 1])
    assert.deepEqual([s.leases, s.runs], [0, 0])
    // a checkout has no SERVER_TREE: null, and the versions compare as they are (both unknown here: the same)
    assert.deepEqual([s.serverTree, s.versionMatch], [null, 'same'])
    r = await cli(['server', 'status'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^server: test-brokerd \S+, up \d+s, pid \d+/)
    assert.match(r.out, new RegExp(`socket: ${m.env.TEST_BROKER_SOCKET}`))
    assert.match(r.out, /boat: off \(boat\.enabled is false\); ssh hosts: on \(1\)/)
    assert.match(r.out, /leases here: none/)
    // status: the side answers (boat), providers at the top level
    r = await cli(['status', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    const st = JSON.parse(r.out)
    assert.deepEqual(st.providers, { boat: { on: false, setting: 'off', why: 'boat.enabled is false', cause: 'config', keptRows: 0 }, ssh: { on: true, mode: 'on', hosts: 1 } })
    assert.deepEqual(st.boat.ssh, { mode: 'on', hosts: ['h1'] })
    // a reload: budgetFactor applies, and the ssh hosts change live with Boat off (#72)
    const h2 = { name: 'h2', host: 'h2', cpus: 4, memGb: 8 }
    writeFileSync(m.cfgFile, JSON.stringify(cfgOf(0.25, [h2])))
    r = await cli(['server', 'reload', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(JSON.parse(r.out), { ok: true, changes: ['budgetFactor 0.5 → 0.25', 'ssh host h2 added (h2, 4 CPUs, 8 GB, 1 slot(s))', 'ssh host h1 removed (it goes once no shard of ours is on it)'], restartNeeded: [], errors: [] })
    // Boat on by a reload: restart-only
    writeFileSync(m.cfgFile, JSON.stringify(cfgOf(0.25, [h2], { enabled: 'auto' })))
    r = await cli(['server', 'reload'], m.env)
    assert.equal(r.code, 0)
    assert.equal(r.out, 'reloaded: no changes\n')
    assert.match(r.err, /warning: restart needed for: boat\.enabled/)
    // a bad config: nothing changes, exit 1
    writeFileSync(m.cfgFile, '{ not json')
    r = await cli(['server', 'reload'], m.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /error: .*config\.json: not valid JSON/)
    assert.match(r.err, /nothing changed/)
    r = await cli(['server', 'reload', '--json'], m.env)
    assert.equal(r.code, 1)
    assert.equal(JSON.parse(r.out).ok, false)
    // SIGHUP: the same as a reload, logged
    writeFileSync(m.cfgFile, JSON.stringify(cfgOf(0.75, [h2])))
    const hup = stderrUntil(p, /reload \(SIGHUP\): done \(1 change\(s\)\)/)
    p.kill('SIGHUP')
    const said = await hup
    assert.match(said, /SIGHUP: reloading the machine config/)
    assert.match(said, /reload: budgetFactor 0\.25 → 0\.75/)
    r = await cli(['server', 'reload', '--json'], m.env)
    assert.deepEqual(JSON.parse(r.out).changes, [], 'SIGHUP applied it already')
    // logs: the file, the last N lines
    r = await cli(['server', 'logs', '-n', '2'], m.env)
    assert.equal(r.code, 0, r.err)
    const all = readFileSync(join(m.env.TEST_BROKER_STATE, 'test-brokerd.log'), 'utf8').trimEnd().split('\n')
    assert.equal(r.out, `${all.slice(-2).join('\n')}\n`)
    assert.match(all.join('\n'), /reload \(SIGHUP\): done/)
    // SIGTERM stops it
    const exit = new Promise<number | null>((res) => p.once('exit', (c) => res(c)))
    p.kill('SIGTERM')
    assert.equal(await exit, 0)
    // with the server down: status 69, logs still work
    r = await cli(['server', 'status'], m.env)
    assert.equal(r.code, 69)
    assert.match(r.err, /the server is not running \(no answer on .*\)\. Start it with 'test-broker server start'\./)
    r = await cli(['server', 'logs', '--lines', '1'], m.env)
    assert.equal(r.code, 0)
    assert.match(r.out, /SIGTERM: stopping/)
    // with Boat off: no boat call and no gh call at all; the ssh hosts were used (their slots cleaned)
    assert.equal(existsSync(join(root, 'bin', 'boat-calls.log')), false)
    assert.equal(existsSync(join(root, 'bin', 'gh-calls.log')), false)
    assert.ok(ssh.calls().some((c) => c[0] === 'ssh' && c.includes('h1')), 'h1 was cleaned at the start')
  } finally {
    p.kill('SIGKILL')
  }
})

test('server run: a second server on the same socket exits 1 and leaves the first alone', async () => {
  const m = machine({ boat: { maxBoxes: 0 } })
  const p = spawn(BIN, ['server', 'run'], { env: { ...process.env, ...m.env }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await stderrUntil(p, /listening on/)
    const r = await cli(['server', 'run'], m.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /another test-brokerd answers on/)
    assert.equal((await cli(['server', 'status', '--json'], m.env)).code, 0)
  } finally {
    p.kill('SIGKILL')
  }
})

test('server logs: no log yet is exit 1; tailLines reads the end of a big file', async () => {
  const m = machine({})
  const r = await cli(['server', 'logs'], m.env)
  assert.equal(r.code, 1)
  assert.match(r.err, /no server log at/)
  const f = join(m.root, 'big.log')
  writeFileSync(f, Array.from({ length: 30_000 }, (_, i) => `line ${i}`).join('\n') + '\n')
  assert.equal(tailLines(f, 3), 'line 29997\nline 29998\nline 29999\n')
  assert.equal(tailLines(f, 0), '')
  assert.equal((await cli(['server', 'logs', '-n', 'x'], m.env)).code, 2)
})

/** a fake server: `reply` per op */
async function fakeServer(sock: string, reply: (op: string) => object) {
  const srv: Server = createServer((c) => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        c.write(`${JSON.stringify(reply(r.op))}\n`)
      }
    })
    c.on('error', () => {})
  })
  await new Promise<void>((r) => srv.listen(sock, r))
  return { close: () => new Promise<void>((r) => srv.close(() => r())) }
}

/** a fake systemctl on the PATH: logs its args; `bus` makes it fail as with no user bus */
function fakeSystemctl(root: string, o: { bus?: boolean } = {}) {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const log = join(root, 'systemctl.log')
  writeFileSync(join(bin, 'systemctl'), `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(log)}\n${o.bus ? 'echo "Failed to connect to bus: No medium found" >&2; exit 1' : 'exit 0'}\n`)
  chmodSync(join(bin, 'systemctl'), 0o755)
  return { PATH: `${bin}:${process.env.PATH}`, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
}

const unit = (m: { root: string }) => {
  mkdirSync(join(m.root, 'config', 'systemd', 'user'), { recursive: true })
  writeFileSync(join(m.root, 'config', 'systemd', 'user', 'test-brokerd.service'), '[Service]\n')
}

test('server start|stop|restart: no unit; no user bus; stop and restart with runs active need --yes when stdin is not a terminal', async () => {
  const m = machine({})
  const sc = fakeSystemctl(m.root)
  let r = await cli(['server', 'start'], { ...m.env, PATH: sc.PATH })
  assert.equal(r.code, 1)
  assert.match(r.err, /^test-broker: no service unit \(.*config\/systemd\/user\/test-brokerd\.service\); run 'test-broker server install', or 'test-broker server run'\n$/)
  assert.deepEqual(sc.calls(), [])
  unit(m)
  // a server with a lease here and a remote run going
  const now = Date.now()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (op) =>
    op === 'status'
      ? { t: 'status', box: { nproc: 8, load1: 0, leasedCpus: 2, freeCpus: 2, memAvailGb: 9 }, leases: [{ id: 'L-1', repo: 'me/app', suite: 'unit', cpus: 2, since: now, pid: 1 }], boat: { runs: [{ id: 'tb-001-x', repo: 'me/app', suite: 'e2e', done: false, startedAt: now }, { id: 'tb-000-y', repo: 'me/app', suite: 'e2e', done: true, startedAt: now }], boxes: [] } }
      : op === 'hello' ? { t: 'hello', version: 'v9', pid: 4242, startedAt: now } : { t: 'error', error: `unknown op ${op}` })
  try {
    for (const verb of ['stop', 'restart']) {
      r = await cli(['server', verb], { ...m.env, PATH: sc.PATH })
      assert.equal(r.code, 1, r.err)
      assert.match(r.err, /warning: 2 run\(s\) will be cancelled: L-1 \(me\/app unit, here\), tb-001-x \(me\/app e2e, remote\)/)
      assert.match(r.err, new RegExp(`not ${verb === 'stop' ? 'stopped' : 'restarted'}: runs are active; add --yes`))
    }
    assert.deepEqual(sc.calls(), [], 'systemctl not called')
    r = await cli(['server', 'stop', '--yes'], { ...m.env, PATH: sc.PATH })
    assert.equal(r.code, 0, r.err)
    assert.equal(r.out, 'test-brokerd stopped\n')
    r = await cli(['server', 'restart', '-y'], { ...m.env, PATH: sc.PATH })
    assert.equal(r.code, 0, r.err)
    assert.equal(r.out, `test-brokerd restarted: v9, pid 4242, on ${m.env.TEST_BROKER_SOCKET}\n`)
    r = await cli(['server', 'start', '--json'], { ...m.env, PATH: sc.PATH })
    assert.deepEqual(JSON.parse(r.out), { verb: 'start', ok: true, answers: true, version: 'v9', pid: 4242 })
    assert.deepEqual(sc.calls(), ['--user stop test-brokerd.service', '--user restart test-brokerd.service', '--user start test-brokerd.service'])
    // an older server: server status exits 70
    r = await cli(['server', 'status'], m.env)
    assert.equal(r.code, 0, 'this fake answers hello')
  } finally {
    await srv.close()
  }
  // no user bus (no login session, no lingering)
  const nb = fakeSystemctl(join(m.root, 'nb'), { bus: true })
  r = await cli(['server', 'stop'], { ...m.env, PATH: nb.PATH })
  assert.equal(r.code, 1)
  assert.match(r.err, /cannot reach your user's service manager \(Failed to connect to bus: No medium found\)\. It needs a login session, or lingering for your user: loginctl enable-linger \$USER/)
})

test('server status and reload against an older server: exit 70; status warns when the versions differ', async () => {
  const m = machine({})
  let srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (op) => ({ t: 'error', error: `unknown op ${op}` }))
  try {
    for (const c of [['server', 'status'], ['server', 'reload']]) {
      const r = await cli(c, m.env)
      assert.equal(r.code, 70, c.join(' '))
      assert.match(r.err, /^test-broker: the server is older than this client \(unknown op (hello|reload)\); restart it: test-broker server restart\n$/)
    }
  } finally {
    await srv.close()
  }
  srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (op) => (op === 'hello' ? { t: 'hello', version: 'v0.0.1 (old)', pid: 7, startedAt: Date.now() - 65_000 } : { t: 'status', box: { nproc: 8, load1: 0, leasedCpus: 0, freeCpus: 8, memAvailGb: 9 }, leases: [], boat: null }))
  try {
    const r = await cli(['server', 'status'], m.env)
    assert.equal(r.code, 0)
    assert.match(r.err, /warning: the server runs v0\.0\.1, this client is \S+; restart it to run this version: test-broker server restart/)
    assert.match(r.out, /^server: test-brokerd v0\.0\.1, up 1m, pid 7 \(this client: \S+\)\n/)
  } finally {
    await srv.close()
  }
})

test('a server that takes the connection but does not answer: status and reload exit 69; stop and restart warn and need --yes', async () => {
  const m = machine({})
  unit(m)
  const sc = fakeSystemctl(m.root)
  const srv = createServer((c) => c.on('error', () => {}))
  await new Promise<void>((r) => srv.listen(m.env.TEST_BROKER_SOCKET, r))
  const env = { ...m.env, PATH: sc.PATH, TEST_BROKER_ANSWER_MS: '300' }
  try {
    let r = await cli(['server', 'status'], env)
    assert.equal(r.code, 69)
    assert.match(r.err, /^test-broker: the server did not answer within 0\.3s \(on .*s\.sock\)\n$/)
    r = await cli(['server', 'reload'], env)
    assert.equal(r.code, 69)
    assert.match(r.err, /did not answer within .*; it may still apply the config: see test-broker server logs/)
    r = await cli(['server', 'stop'], env)
    assert.equal(r.code, 1)
    assert.match(r.err, /warning: the server did not say which runs are active \(no status answer in time\): any run\(s\) it has will be cancelled/)
    assert.match(r.err, /not stopped: runs may be active; add --yes/)
    assert.deepEqual(sc.calls(), [])
    r = await cli(['server', 'stop', '--yes'], env)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(sc.calls(), ['--user stop test-brokerd.service'])
  } finally {
    srv.close()
  }
})

/** a release dir as install.sh makes it: the code, VERSION and SERVER_TREE; returns its bin/test-broker */
function release(version: string, tree: string | null): string {
  const dir = tmp('tb-rel-')
  for (const d of ['src', 'bin']) cpSync(join(REPO, d), join(dir, d), { recursive: true })
  cpSync(join(REPO, 'package.json'), join(dir, 'package.json'))
  writeFileSync(join(dir, 'VERSION'), `${version}\n`)
  if (tree) writeFileSync(join(dir, 'SERVER_TREE'), `${tree}\n`)
  return join(dir, 'bin', 'test-broker')
}

test('versionMatch (#78): the same version; another version with the same server tree is a client-only change; else (or a side with no tree) differs', () => {
  assert.equal(versionMatch({ version: 'v0.11.1 extra' }, { version: 'v0.11.1', serverTree: null }), 'same')
  assert.equal(versionMatch({ version: 'v0.11.0', serverTree: 'abc' }, { version: 'v0.11.1', serverTree: 'abc' }), 'client-only')
  assert.equal(versionMatch({ version: 'v0.11.0', serverTree: 'abc' }, { version: 'v0.11.1', serverTree: 'def' }), 'differs')
  assert.equal(versionMatch({ version: 'v0.11.0' }, { version: 'v0.11.1', serverTree: 'abc' }), 'differs', 'an older server sends no tree')
  assert.equal(versionMatch({ version: 'v0.11.0', serverTree: 'abc' }, { version: 'v0.11.1', serverTree: null }), 'differs')
  assert.equal(versionMatch({ version: null }, { version: 'unknown', serverTree: null }), 'same')
})

test('server status and doctor after a client-only release (#78): no restart asked when the server tree is the same; a warning when it differs', async () => {
  const m = machine({ boat: { maxBoxes: 0 } })
  const bin = release('v0.11.1', 'tree-a')
  let tree = 'tree-a'
  const now = Date.now()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (op) =>
    op === 'hello' ? { t: 'hello', version: 'v0.11.0', serverTree: tree, pid: 7, startedAt: now - 65_000, boat: 'off', ssh: 'off', configPath: m.cfgFile }
    : op === 'status' ? { t: 'status', box: { nproc: 8, load1: 0, leasedCpus: 0, freeCpus: 8, memAvailGb: 9 }, leases: [], boat: null }
    : { t: 'error', error: `unknown op ${op}` })
  try {
    let r = await cli(['server', 'status'], m.env, bin)
    assert.equal(r.code, 0, r.err)
    assert.equal(r.err, '', 'no warning')
    assert.match(r.out, /^server: test-brokerd v0\.11\.0, up 1m, pid 7 \(this client: v0\.11\.1, a client-only change: no restart needed\)\n/)
    r = await cli(['server', 'status', '--json'], m.env, bin)
    assert.deepEqual([JSON.parse(r.out).versionMatch, JSON.parse(r.out).serverTree, JSON.parse(r.out).clientVersion], ['client-only', 'tree-a', 'v0.11.1'])
    r = await cli(['doctor', '--json'], m.env, bin)
    const server = JSON.parse(r.out).find((c: { check: string }) => c.check === 'server')
    assert.equal(server.status, 'ok', JSON.stringify(server))
    assert.match(server.detail, /test-brokerd v0\.11\.0, pid 7, .*\(this client: v0\.11\.1, a client-only change: no restart needed\)/)
    // the server code differs: the warning, and doctor's warn
    tree = 'tree-b'
    r = await cli(['server', 'status'], m.env, bin)
    assert.match(r.err, /warning: the server runs v0\.11\.0, this client is v0\.11\.1; restart it to run this version: test-broker server restart/)
    assert.match(r.out, /pid 7 \(this client: v0\.11\.1\)\n/)
    r = await cli(['doctor', '--json'], m.env, bin)
    assert.deepEqual(JSON.parse(r.out).find((c: { check: string }) => c.check === 'server'), { check: 'server', status: 'warn', detail: 'the server runs v0.11.0, this client is v0.11.1', fix: 'test-broker server restart (runs the installed version)' })
  } finally {
    await srv.close()
  }
})

test('scripts/server-tree.sh (#78): the same hash when only client files changed; another when a server file did', () => {
  // the files on disk of a dir (no git); the full cases (mode, symlinks, the import graph) are in install-cmd.test.ts
  const root = tmp('tb-tree-')
  mkdirSync(join(root, 'src', 'tb', 'cmd'), { recursive: true })
  mkdirSync(join(root, 'src', 'core'), { recursive: true })
  const put = (f: string, v: string) => writeFileSync(join(root, f), v)
  put('src/tb/server.ts', '1')
  put('src/tb/cli.ts', '1')
  put('src/tb/cmd/box.ts', '1')
  put('src/core/clikit.ts', '1')
  put('src/core/boatpool.ts', '1')
  put('README.md', '1')
  const hash = () => execFileSync(join(REPO, 'scripts', 'server-tree.sh'), [root], { encoding: 'utf8' }).trim()
  const first = hash()
  assert.match(first, /^[0-9a-f]{64}$/)
  for (const f of ['src/tb/cli.ts', 'src/tb/cmd/box.ts', 'src/core/clikit.ts', 'README.md']) put(f, '2')
  mkdirSync(join(root, 'test'))
  put('test/x.test.ts', '1')
  assert.equal(hash(), first)
  put('src/core/boatpool.ts', '2')
  assert.notEqual(hash(), first)
})

test('server start against an older server (no hello op, #78): says so at once, exit 0; no 15 s wait', async () => {
  const m = machine({})
  unit(m)
  const sc = fakeSystemctl(m.root)
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, (op) => (op === 'status' ? { t: 'status', box: { nproc: 8, load1: 0, leasedCpus: 0, freeCpus: 8, memAvailGb: 9 }, leases: [], boat: null } : { t: 'error', error: `unknown op ${op}` }))
  try {
    const t0 = Date.now()
    let r = await cli(['server', 'start'], { ...m.env, PATH: sc.PATH })
    assert.equal(r.code, 0, r.err)
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`)
    assert.equal(r.out, `test-brokerd runs, but it is older than this client (it has no hello op), on ${m.env.TEST_BROKER_SOCKET}: it was running already; test-broker server restart runs the installed version\n`)
    r = await cli(['server', 'start', '--json'], { ...m.env, PATH: sc.PATH })
    assert.deepEqual(JSON.parse(r.out), { verb: 'start', ok: true, answers: true, older: true })
    r = await cli(['server', 'restart', '--yes'], { ...m.env, PATH: sc.PATH })
    assert.match(r.out, /^test-brokerd restarted, but it is older than this client \(it has no hello op\), .*: the unit runs an older release; run scripts\/install\.sh\n$/)
  } finally {
    await srv.close()
  }
})

test('server run in a terminal (#78): SIGHUP stops it, as Ctrl-C does (the terminal closed); without one it reloads (the test above)', async () => {
  const m = machine({ boat: { maxBoxes: 0 } })
  const main = join(REPO, 'src', 'tb', 'main.ts')
  // a pipe is not a terminal: the option says what a TTY would
  const p = spawn(process.execPath, ['--no-warnings', '-e', `import(${JSON.stringify(main)}).then((m) => m.runServer({ hangupStops: true }))`], { env: { ...process.env, ...m.env }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const said = await stderrUntil(p, /listening on .*; in a terminal: SIGHUP stops it, test-broker server reload reloads/)
    assert.ok(said)
    const exit = new Promise<number | null>((res) => p.once('exit', (c) => res(c)))
    p.kill('SIGHUP')
    assert.equal(await exit, 0)
    const log = readFileSync(join(m.env.TEST_BROKER_STATE, 'test-brokerd.log'), 'utf8')
    assert.match(log, /SIGHUP \(the terminal closed\): stopping/)
    assert.doesNotMatch(log, /reloading the machine config/)
    assert.equal((await cli(['server', 'status'], m.env)).code, 69, 'it stopped')
  } finally {
    p.kill('SIGKILL')
  }
})
