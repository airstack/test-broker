// The install with no clone and the service commands (#79): scripts/pack.sh makes the release tarball;
// scripts/install.sh installs from it (no git) and restarts the daemon only when a file it runs changed; `server
// install` writes the same unit text, runs daemon-reload and enable --now; `server uninstall`; doctor's service check.
// Every test has its own HOME, XDG dirs and socket, a fake systemctl and a fake server: never the real units.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installRoot, renderUnit, serviceCheck, unitEnvPath } from '../../src/tb/cmd/install.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')

type Env = Record<string, string>
type Res = { code: number; out: string; err: string }

function run(bin: string, args: string[], env: Env): Promise<Res> {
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

/** a temp machine: HOME, XDG dirs, a socket, and a fake systemctl that logs its calls (is-active: the file `active`;
 *  is-enabled: the file `enabled`'s text, else disabled) */
function machine() {
  const root = mkdtempSync(join(tmpdir(), 'tb-inst-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'systemctl.log')
  writeFileSync(join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
case "$2" in
  is-active) if [ -e ${JSON.stringify(join(root, 'active'))} ]; then [ "$3" = --quiet ] || echo active; exit 0; fi; [ "$3" = --quiet ] || echo inactive; exit 3 ;;
  is-enabled) if [ -e ${JSON.stringify(join(root, 'enabled'))} ]; then cat ${JSON.stringify(join(root, 'enabled'))}; exit 0; fi; echo disabled; exit 1 ;;
  show) echo 0 ;;
esac
exit 0
`)
  chmodSync(join(bin, 'systemctl'), 0o755)
  const home = join(root, 'home')
  mkdirSync(home)
  const env: Env = {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
    TEST_BROKER_SOCKET: join(root, 's.sock'), PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  const reset = () => writeFileSync(log, '')
  return { root, home, env, calls, reset, unit: join(home, '.config', 'systemd', 'user', 'test-brokerd.service'), webUnit: join(home, '.config', 'systemd', 'user', 'test-broker-web.service') }
}

/** a fake server: hello and status; `runs` remote runs going */
async function fakeServer(sock: string, o: { runs?: number } = {}) {
  const srv: Server = createServer((c) => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('error', () => {})
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        const now = Date.now()
        const reply = r.op === 'hello'
          ? { t: 'hello', version: 'v9.9.9', pid: 4242, startedAt: now }
          : { t: 'status', box: { nproc: 8, load1: 0, leasedCpus: 0, freeCpus: 8, memAvailGb: 9 }, leases: [], boat: { runs: Array.from({ length: o.runs ?? 0 }, (_, k) => ({ id: `tb-00${k}`, repo: 'me/app', suite: 'e2e', done: false, startedAt: now })), boxes: [] } }
        c.write(`${JSON.stringify(reply)}\n`)
      }
    })
  })
  await new Promise<void>((r) => srv.listen(sock, r))
  return { close: () => new Promise<void>((r) => srv.close(() => r())) }
}

test('renderUnit gives install.sh\'s text; installRoot prefers the current link of a release; the unit PATH', () => {
  const tpl = readFileSync(join(REPO, 'scripts', 'test-brokerd.service'), 'utf8')
  const sed = execFileSync('sed', ['-e', 's|@BIN@|/x/current/bin/test-brokerd|', '-e', 's|@PATH@|/n/bin:/usr/local/bin:/usr/bin:/bin|', join(REPO, 'scripts', 'test-brokerd.service')], { encoding: 'utf8' })
  assert.equal(renderUnit(tpl, '/x/current/bin/test-brokerd', '/n/bin:/usr/local/bin:/usr/bin:/bin'), sed)
  const base = mkdtempSync(join(tmpdir(), 'tb-inst-'))
  const rel = join(base, 'releases', 'abc')
  mkdirSync(rel, { recursive: true })
  const other = join(base, 'releases', 'def')
  mkdirSync(other)
  symlinkSync(rel, join(base, 'current'))
  assert.equal(installRoot(realpathSync(rel)), join(realpathSync(base), 'current'))
  assert.equal(installRoot(realpathSync(other)), realpathSync(other), 'not the current release: its own dir')
  assert.equal(installRoot(REPO), REPO, 'a clone: its own dir')
  // node's dir first (not resolved), the system dirs last
  const nb = join(base, 'nodebin')
  mkdirSync(nb)
  writeFileSync(join(nb, 'node'), '#!/bin/sh\n')
  chmodSync(join(nb, 'node'), 0o755)
  assert.equal(unitEnvPath(`${nb}:/nonexistent`), `${nb}:/usr/local/bin:/usr/bin:/bin`)
})

test('server install: --dry-run writes nothing; install writes the unit, daemon-reload, enable --now; again: unchanged; --web; a changed unit while it runs', async () => {
  const m = machine()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  try {
    let r = await run(BIN, ['server', 'install', '--dry-run'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, new RegExp(`^would write ${m.unit}\n`))
    assert.match(r.out, new RegExp(`  ExecStart=${REPO}/bin/test-brokerd\n`))
    assert.match(r.out, /then: systemctl --user daemon-reload; systemctl --user enable --now test-brokerd\.service\n\(dry run: nothing written\)\n$/)
    assert.ok(!existsSync(m.unit))
    assert.deepEqual(m.calls(), [])
    r = await run(BIN, ['server', 'install'], m.env)
    assert.equal(r.code, 0, r.err)
    const text = readFileSync(m.unit, 'utf8')
    assert.match(text, new RegExp(`^ExecStart=${REPO}/bin/test-brokerd$`, 'm'))
    assert.match(text, /^Environment=PATH=\S+:\/usr\/local\/bin:\/usr\/bin:\/bin$/m)
    assert.equal(text, renderUnit(readFileSync(join(REPO, 'scripts', 'test-brokerd.service'), 'utf8'), join(REPO, 'bin', 'test-brokerd'), unitEnvPath(m.env.PATH)))
    assert.deepEqual(m.calls(), ['--user is-active --quiet test-brokerd.service', '--user daemon-reload', '--user enable --now test-brokerd.service'])
    assert.match(r.out, /^wrote: .*test-brokerd\.service \(runs .*bin\/test-brokerd\)\nran: systemctl --user daemon-reload\nran: systemctl --user enable --now test-brokerd\.service\ntest-brokerd answers: v9\.9\.9, pid 4242, on /)
    assert.doesNotMatch(r.err, /restart/, 'it was not running: enable --now started it')
    // again: the same text, nothing to apply
    m.reset()
    writeFileSync(join(m.root, 'active'), '')
    r = await run(BIN, ['server', 'install', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    const j = JSON.parse(r.out)
    assert.deepEqual([j.ok, j.units.map((u: { changed: boolean }) => u.changed), j.answers, j.version, j.restartNeeded], [true, [false], true, 'v9.9.9', false])
    // --web: the web unit and its token (made once, 0600)
    r = await run(BIN, ['server', 'install', '--web'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(readFileSync(m.webUnit, 'utf8'), new RegExp(`^ExecStart=${REPO}/bin/test-broker-web$`, 'm'))
    const token = join(m.home, '.config', 'test-broker', 'web-token')
    assert.match(readFileSync(token, 'utf8'), /^[0-9a-f]{64}$/)
    assert.equal(statSync(token).mode & 0o777, 0o600)
    assert.match(r.out, /^unchanged: .*test-brokerd\.service$/m)
    assert.match(r.out, /made the web view's token/)
    assert.match(r.out, /web view: http:\/\/127\.0\.0\.1:18100\/ui\//)
    const tok = readFileSync(token, 'utf8')
    // a changed unit while the server runs: written, not restarted (a restart cancels runs); the web view restarts
    writeFileSync(m.unit, '# an old unit\n')
    writeFileSync(m.webUnit, '# an old unit\n')
    m.reset()
    r = await run(BIN, ['server', 'install', '--web'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.equal(readFileSync(token, 'utf8'), tok, 'the token is kept')
    assert.deepEqual(m.calls(), ['--user is-active --quiet test-brokerd.service', '--user daemon-reload', '--user enable --now test-brokerd.service', '--user enable --now test-broker-web.service', '--user restart test-broker-web.service'])
    assert.match(r.out, /^changed: .*test-brokerd\.service/m)
    assert.match(r.err, /note: test-brokerd was running when its unit changed: it runs the old one until a restart .*: test-broker server restart/)
  } finally {
    await srv.close()
  }
})

test('server uninstall: nothing to remove; runs active need --yes; --dry-run; then the units go, the code and state stay', async () => {
  const m = machine()
  let r = await run(BIN, ['server', 'uninstall'], m.env)
  assert.deepEqual([r.code, r.out], [0, 'nothing to remove: no unit in ~/.config/systemd/user\n'])
  mkdirSync(join(m.home, '.config', 'systemd', 'user'), { recursive: true })
  writeFileSync(m.unit, '[Service]\n')
  writeFileSync(m.webUnit, '[Service]\n')
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, { runs: 1 })
  try {
    r = await run(BIN, ['server', 'uninstall', '--dry-run'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^would run: systemctl --user disable --now test-brokerd\.service; systemctl --user disable --now test-broker-web\.service; systemctl --user daemon-reload\n/)
    r = await run(BIN, ['server', 'uninstall'], m.env)
    assert.equal(r.code, 1)
    assert.match(r.err, /warning: 1 run\(s\) will be cancelled: tb-000 \(me\/app e2e, remote\)/)
    assert.match(r.err, /not uninstalled: runs are active; add --yes to uninstall anyway/)
    assert.deepEqual(m.calls(), [])
    assert.ok(existsSync(m.unit))
    r = await run(BIN, ['server', 'uninstall', '--yes'], m.env)
    assert.equal(r.code, 0, r.err)
  } finally {
    await srv.close()
  }
  assert.deepEqual(m.calls(), ['--user disable --now test-brokerd.service', '--user disable --now test-broker-web.service', '--user daemon-reload'])
  assert.ok(!existsSync(m.unit) && !existsSync(m.webUnit))
  assert.match(r.out, /^kept: the code \(.*\), the config \(.*\), the state and run history \(.*\)\./m)
})

test('doctor\'s service check: no unit (warn); a unit whose program is gone (fail); disabled (warn); enabled (ok)', async () => {
  const m = machine()
  const path = process.env.PATH
  process.env.PATH = m.env.PATH
  try {
    let c = await serviceCheck(m.env)
    assert.deepEqual([c.status, c.fix], ['warn', 'test-broker server install (or run it in the foreground: test-broker server run)'])
    assert.match(c.detail, /^no service unit \(.*test-brokerd\.service\): the server does not start by itself$/)
    mkdirSync(join(m.home, '.config', 'systemd', 'user'), { recursive: true })
    writeFileSync(m.unit, `[Service]\nExecStart=${m.root}/gone/bin/test-brokerd\n`)
    c = await serviceCheck(m.env)
    assert.equal(c.status, 'fail')
    assert.match(c.detail, /runs .*gone\/bin\/test-brokerd, which is not there/)
    writeFileSync(m.unit, `[Service]\nExecStart=${REPO}/bin/test-brokerd\n`)
    c = await serviceCheck(m.env)
    assert.equal(c.status, 'warn')
    assert.match(c.detail, /test-brokerd\.service is installed but disabled: the server does not start at login/)
    writeFileSync(join(m.root, 'enabled'), 'enabled\n')
    c = await serviceCheck(m.env)
    assert.equal(c.status, 'ok', c.detail)
    assert.match(c.detail, new RegExp(`^test-brokerd\\.service enabled, runs ${REPO}/bin/test-brokerd`))
  } finally {
    process.env.PATH = path
  }
})

test('the release tarball installs with no git: install.sh from it, the same unit as server install, the version; a new tarball restarts the daemon only when a file it runs changed', async () => {
  const m = machine()
  const out = join(m.root, 'dist')
  const tarball = execFileSync(join(REPO, 'scripts', 'pack.sh'), ['HEAD', out], { encoding: 'utf8' }).trim()
  const sha = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const version = execFileSync('git', ['-C', REPO, 'describe', '--tags', '--match', 'v*', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal(tarball, join(out, `test-broker-${version}.tar.gz`))
  const listing = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).split('\n')
  assert.ok(listing.includes(`test-broker-${version}/VERSION`) && listing.includes(`test-broker-${version}/RELEASE`) && listing.includes(`test-broker-${version}/bin/test-brokerd`))
  assert.ok(!listing.some((l) => l.startsWith(`test-broker-${version}/test/`)), 'no tests in it')
  const unpack = join(m.root, 'unpack')
  mkdirSync(unpack)
  execFileSync('tar', ['-xzf', tarball, '-C', unpack])
  const dir = join(unpack, `test-broker-${version}`)
  assert.equal(readFileSync(join(dir, 'VERSION'), 'utf8'), `${version}\n`)
  assert.equal(readFileSync(join(dir, 'RELEASE'), 'utf8'), `${sha}\n`)
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  try {
    // no git on the way: a PATH whose git fails
    const nogit = join(m.root, 'nogit')
    mkdirSync(nogit)
    writeFileSync(join(nogit, 'git'), '#!/bin/sh\necho "git must not run" >&2\nexit 1\n')
    chmodSync(join(nogit, 'git'), 0o755)
    const env = { ...m.env, PATH: `${nogit}:${m.env.PATH}` }
    let r = await run(join(dir, 'scripts', 'install.sh'), [], env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, new RegExp(`^test-broker ${version} \\(${sha.slice(0, 7)}\\) installed; daemon: inactive; web: inactive$`, 'm'))
    const base = join(m.home, '.local', 'share', 'test-broker')
    assert.equal(readlinkSync(join(base, 'current')), join(base, 'releases', sha))
    assert.equal(readlinkSync(join(m.home, '.local', 'bin', 'test-broker')), join(base, 'current', 'bin', 'test-broker'))
    assert.match(readFileSync(m.unit, 'utf8'), new RegExp(`^ExecStart=${base}/current/bin/test-brokerd$`, 'm'))
    assert.ok(m.calls().includes('--user restart test-brokerd.service'))
    r = await run(join(m.home, '.local', 'bin', 'test-broker'), ['--version'], m.env)
    assert.deepEqual([r.code, r.out], [0, `test-broker ${version}\n`])
    // server install from the installed code: the same unit text (the current link), nothing to change
    r = await run(join(m.home, '.local', 'bin', 'test-broker'), ['server', 'install', '--dry-run'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^unchanged: .*test-brokerd\.service\n/)
    // a new release that changes only docs: the daemon keeps running
    writeFileSync(join(m.root, 'active'), '')
    const next = (name: string, edit: (d: string) => void) => {
      const d = join(unpack, name)
      cpSync(dir, d, { recursive: true })
      edit(d)
      return d
    }
    const docsOnly = next('docs-only', (d) => {
      writeFileSync(join(d, 'RELEASE'), `${'a'.repeat(40)}\n`)
      writeFileSync(join(d, 'docs', 'test-broker.md'), 'changed\n')
      writeFileSync(join(d, 'src', 'tb', 'cmd', 'install.ts'), readFileSync(join(d, 'src', 'tb', 'cmd', 'install.ts'), 'utf8') + '\n// changed\n')
    })
    m.reset()
    r = await run(join(docsOnly, 'scripts', 'install.sh'), [], env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /only the web view or the client changed since [0-9a-f]{7}: test-brokerd keeps running/)
    assert.ok(!m.calls().includes('--user restart test-brokerd.service'))
    assert.equal(readlinkSync(join(base, 'current')), join(base, 'releases', 'a'.repeat(40)))
    // one that changes a file the daemon runs: a restart
    const daemon = next('daemon', (d) => {
      writeFileSync(join(d, 'RELEASE'), `${'b'.repeat(40)}\n`)
      writeFileSync(join(d, 'src', 'tb', 'broker.ts'), readFileSync(join(d, 'src', 'tb', 'broker.ts'), 'utf8') + '\n// changed\n')
    })
    m.reset()
    r = await run(join(daemon, 'scripts', 'install.sh'), [], env)
    assert.equal(r.code, 0, r.err)
    assert.ok(m.calls().includes('--user restart test-brokerd.service'), m.calls().join('\n'))
    assert.ok(lstatSync(join(base, 'current')).isSymbolicLink())
  } finally {
    await srv.close()
  }
  // neither a checkout nor a tarball
  const bare = join(m.root, 'bare')
  cpSync(dir, bare, { recursive: true })
  writeFileSync(join(bare, 'RELEASE'), '')
  const r = await run(join(bare, 'scripts', 'install.sh'), [], m.env)
  assert.equal(r.code, 1)
  assert.match(r.err, /is neither a git checkout nor an unpacked release tarball/)
})
