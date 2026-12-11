// The install with no clone and the service commands (#79): scripts/pack.sh makes the release tarball (with
// SHA256SUMS); scripts/install.sh installs from it (no git), refuses an edited unpack, and restarts test-brokerd
// unless the release it runs from (/proc/<MainPID>/cmdline) has the same server code (scripts/server-tree.sh, on the
// files on disk) and the unit did not change; with no user bus it skips the units. `server install` writes the same
// unit text, runs daemon-reload and enable --now (not --now beside a foreground server), and moves ExecStart only
// with --force; `server uninstall`; doctor's service check; release.sh's order (pack, push, draft, publish).
// Every test has its own HOME, XDG dirs and socket, a fake systemctl and a fake server: never the real units.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { installRoot, renderUnit, serviceCheck, unitEnvPath } from '../../src/tb/cmd/install.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')

type Env = Record<string, string>
type Res = { code: number; out: string; err: string }

function run(bin: string, args: string[], env: Env, cwd?: string): Promise<Res> {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { cwd, env: { ...process.env, NO_COLOR: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    p.stdin.end()
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

/**
 * A temp machine: HOME, XDG dirs, a socket, and a fake systemctl that logs its calls (every call fails as with no user
 * bus while the file `nobus` is there, unless XDG_RUNTIME_DIR is the file `busdir`'s text; is-active: the file `active`; is-enabled: the file `enabled`'s text; show -p MainPID: the file
 * `mainpid`; enable --now and restart of test-brokerd make it active).
 */
function machine(o: { dataHome?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tb-inst-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'systemctl.log')
  const f = (n: string) => JSON.stringify(join(root, n))
  writeFileSync(join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
if [ -e ${f('nobus')} ] && [ "\${XDG_RUNTIME_DIR:-}" != "$(cat ${f('busdir')} 2>/dev/null)" ]; then
  echo "Failed to connect to bus: No medium found" >&2; exit 1
fi
case "$2" in
  show-environment) exit 0 ;;
  is-active) if [ -e ${f('active')} ]; then [ "$3" = --quiet ] || echo active; exit 0; fi; [ "$3" = --quiet ] || echo inactive; exit 3 ;;
  is-enabled) if [ -e ${f('enabled')} ]; then cat ${f('enabled')}; exit 0; fi; echo disabled; exit 1 ;;
  show) cat ${f('mainpid')} 2>/dev/null || echo 0 ;;
  restart) [ "$3" = test-brokerd.service ] && : > ${f('active')} ;;
  enable) [ "$3" = --now ] && [ "$4" = test-brokerd.service ] && : > ${f('active')} ;;
esac
exit 0
`)
  chmodSync(join(bin, 'systemctl'), 0o755)
  const home = join(root, 'home')
  mkdirSync(home)
  const env: Env = {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: o.dataHome ?? join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
    TEST_BROKER_SOCKET: join(root, 's.sock'), XDG_RUNTIME_DIR: join(root, 'run'), PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [])
  const reset = () => writeFileSync(log, '')
  const set = (n: string, on: boolean | string = true) => (on === false ? rmSync(join(root, n), { force: true }) : writeFileSync(join(root, n), on === true ? '' : on))
  const isSet = (n: string) => existsSync(join(root, n))
  return { root, home, env, calls, reset, set, isSet, unit: join(home, '.config', 'systemd', 'user', 'test-brokerd.service'), webUnit: join(home, '.config', 'systemd', 'user', 'test-broker-web.service') }
}

/** a fake server: hello and status; it answers while `answers()` (default: always), else it closes at once */
async function fakeServer(sock: string, o: { runs?: number; answers?: () => boolean } = {}) {
  const srv: Server = createServer((c) => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('error', () => {})
    if (o.answers && !o.answers()) return void c.destroy()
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

test('renderUnit gives install.sh\'s text; installRoot prefers the current link, named as install.sh names it; the unit PATH', () => {
  const tpl = readFileSync(join(REPO, 'scripts', 'test-brokerd.service'), 'utf8')
  const sed = execFileSync('sed', ['-e', 's|@BIN@|/x/current/bin/test-brokerd|', '-e', 's|@PATH@|/n/bin:/usr/local/bin:/usr/bin:/bin|', join(REPO, 'scripts', 'test-brokerd.service')], { encoding: 'utf8' })
  assert.equal(renderUnit(tpl, '/x/current/bin/test-brokerd', '/n/bin:/usr/local/bin:/usr/bin:/bin'), sed)
  const base = mkdtempSync(join(tmpdir(), 'tb-inst-'))
  const rel = join(base, 'releases', 'abc')
  mkdirSync(rel, { recursive: true })
  const other = join(base, 'releases', 'def')
  mkdirSync(other)
  symlinkSync(rel, join(base, 'current'))
  const none = { HOME: '/nonexistent' }
  assert.equal(installRoot(realpathSync(rel), none), join(realpathSync(base), 'current'))
  assert.equal(installRoot(realpathSync(other), none), realpathSync(other), 'not the current release: its own dir')
  assert.equal(installRoot(REPO, none), REPO, 'a clone: its own dir')
  // a home behind a symlink: $HOME/.local/share/test-broker/current, not resolved (install.sh's text)
  const real = join(base, 'realhome')
  mkdirSync(join(real, '.local', 'share', 'test-broker', 'releases', 'r1'), { recursive: true })
  symlinkSync(join(real, '.local', 'share', 'test-broker', 'releases', 'r1'), join(real, '.local', 'share', 'test-broker', 'current'))
  symlinkSync(real, join(base, 'linkhome'))
  assert.equal(installRoot(realpathSync(join(real, '.local', 'share', 'test-broker', 'releases', 'r1')), { HOME: join(base, 'linkhome') }), join(base, 'linkhome', '.local', 'share', 'test-broker', 'current'))
  // node's dir first (not resolved), the system dirs last
  const nb = join(base, 'nodebin')
  mkdirSync(nb)
  writeFileSync(join(nb, 'node'), '#!/bin/sh\n')
  chmodSync(join(nb, 'node'), 0o755)
  assert.equal(unitEnvPath(`${nb}:/nonexistent`), `${nb}:/usr/local/bin:/usr/bin:/bin`)
})

test('server install: --dry-run writes nothing; install writes the unit, daemon-reload, enable --now; again: unchanged; --web; a changed unit while it runs', async () => {
  const m = machine()
  // the server answers once the unit runs
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, { answers: () => m.isSet('active') })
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
    assert.doesNotMatch(r.err, /restart|already answers/, 'it was not running: enable --now started it')
    // again: the same text, nothing to apply
    m.reset()
    r = await run(BIN, ['server', 'install', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    const j = JSON.parse(r.out)
    assert.deepEqual([j.ok, j.units.map((u: { changed: boolean }) => u.changed), j.started, j.answers, j.version, j.restartNeeded], [true, [false], true, true, 'v9.9.9', false])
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
    // a changed unit (the same program) while the server runs: written, not restarted (a restart cancels runs); the
    // web view restarts
    writeFileSync(m.unit, `# an old unit\nExecStart=${REPO}/bin/test-brokerd\n`)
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

test('server install: ExecStart moves only with --force; a symlinked unit is written through its link; a space or % in a path is refused', async () => {
  const m = machine()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, { answers: () => m.isSet('active') })
  try {
    mkdirSync(dirname(m.unit), { recursive: true })
    // the unit of another install (a clone elsewhere)
    const elsewhere = join(m.root, 'clone', 'bin', 'test-brokerd')
    const theirs = join(m.root, 'units', 'test-brokerd.service')
    mkdirSync(dirname(theirs), { recursive: true })
    writeFileSync(theirs, `[Service]\nExecStart=${elsewhere}\n`)
    symlinkSync(theirs, m.unit)
    let r = await run(BIN, ['server', 'install', '--dry-run'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, new RegExp(`test-brokerd\\.service: ExecStart moves from ${elsewhere} to ${REPO}/bin/test-brokerd \\(needs --force\\)`))
    r = await run(BIN, ['server', 'install'], m.env)
    assert.equal(r.code, 1)
    assert.match(r.err, new RegExp(`ExecStart moves from ${elsewhere} to ${REPO}/bin/test-brokerd\\. The service would run other code from now on: add --force`))
    assert.equal(readFileSync(theirs, 'utf8'), `[Service]\nExecStart=${elsewhere}\n`, 'nothing written')
    assert.deepEqual(m.calls(), [])
    r = await run(BIN, ['server', 'install', '--force'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, new RegExp(`ExecStart moves from ${elsewhere} to ${REPO}/bin/test-brokerd`))
    assert.ok(lstatSync(m.unit).isSymbolicLink(), 'the link stays')
    assert.match(readFileSync(theirs, 'utf8'), new RegExp(`^ExecStart=${REPO}/bin/test-brokerd$`, 'm'), 'written through the link')
    // node in a dir with a space: the unit's PATH could not hold it
    const spaced = join(m.root, 'my node')
    mkdirSync(spaced)
    writeFileSync(join(spaced, 'node'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
    chmodSync(join(spaced, 'node'), 0o755)
    r = await run(BIN, ['server', 'install', '--dry-run'], { ...m.env, PATH: `${spaced}:${m.env.PATH}` })
    assert.equal(r.code, 1)
    assert.match(r.err, /a path has a space or a % \(the unit's PATH: .*my node.*\): systemd units cannot hold it/)
  } finally {
    await srv.close()
  }
})

test('server install beside a foreground server (server run): the unit is enabled, not started; it says so', async () => {
  const m = machine()
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  try {
    const r = await run(BIN, ['server', 'install'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.deepEqual(m.calls(), ['--user is-active --quiet test-brokerd.service', '--user daemon-reload', '--user enable test-brokerd.service'])
    assert.match(r.out, /ran: systemctl --user enable test-brokerd\.service\n/)
    assert.match(r.err, /note: a server already answers on .* \(pid 4242\), not from the unit \(a foreground 'test-broker server run'\?\): the unit is enabled for the next login but not started now/)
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

test('server-tree.sh hashes every file test-brokerd loads: main.ts\'s import graph, its bin, the wrapper, package.json', () => {
  const files = new Set(execFileSync(join(REPO, 'scripts', 'server-tree.sh'), ['--files', REPO], { encoding: 'utf8' }).trim().split('\n'))
  const seen = new Set<string>()
  const walk = (f: string) => {
    const rel = relative(REPO, f)
    if (seen.has(rel)) return
    seen.add(rel)
    for (const m of readFileSync(f, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+\.ts)'/g)) walk(resolve(dirname(f), m[1]))
  }
  walk(join(REPO, 'src', 'tb', 'main.ts'))
  assert.ok(seen.size > 20, String(seen.size))
  for (const f of [...seen, 'bin/test-brokerd', 'src/core/wrap/cib-wrap.sh', 'package.json', 'scripts/test-brokerd.service']) assert.ok(files.has(f), `${f} is hashed`)
  for (const f of ['src/tb/cli.ts', 'src/tb/cmd/install.ts', 'src/core/completion.ts', 'bin/test-broker', 'bin/test-broker-web', 'src/tb/web.ts', 'README.md', 'docs/test-broker.md', 'scripts/install.sh']) assert.ok(!files.has(f), `${f} is client-only`)
  // only the top level's .md files are docs: a deeper one counts
  assert.ok(files.has('ci/README.md'))
  // a symlink counts by its target
  const d = mkdtempSync(join(tmpdir(), 'tb-tree-'))
  mkdirSync(join(d, 'src'))
  writeFileSync(join(d, 'src', 'a.ts'), '1')
  symlinkSync('a.ts', join(d, 'src', 'b.ts'))
  const h = () => execFileSync(join(REPO, 'scripts', 'server-tree.sh'), [d], { encoding: 'utf8' }).trim()
  const first = h()
  rmSync(join(d, 'src', 'b.ts'))
  symlinkSync('c.ts', join(d, 'src', 'b.ts'))
  assert.notEqual(h(), first)
})

/** the unpacked release tarball of HEAD, and helpers to make other releases from it (a new RELEASE; EXECUTABLES and
 *  SHA256SUMS made again, as pack.sh makes them) */
function tarballRelease(root: string) {
  const out = join(root, 'dist')
  const tarball = execFileSync(join(REPO, 'scripts', 'pack.sh'), ['HEAD', out], { encoding: 'utf8' }).trim()
  const sha = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const version = execFileSync('git', ['-C', REPO, 'describe', '--tags', '--match', 'v*', 'HEAD'], { encoding: 'utf8' }).trim()
  const unpack = join(root, 'unpack')
  mkdirSync(unpack)
  execFileSync('tar', ['-xzf', tarball, '-C', unpack])
  const dir = join(unpack, `test-broker-${version}`)
  let n = 0
  /** a new release: a copy of `from` with a new RELEASE, `edit` applied, and its EXECUTABLES and SHA256SUMS made again */
  const next = (edit: (d: string) => void, from = dir) => {
    const id = (++n).toString(16).padStart(40, 'a')
    const d = join(unpack, `r${n}`)
    cpSync(from, d, { recursive: true })
    writeFileSync(join(d, 'RELEASE'), `${id}\n`)
    edit(d)
    execFileSync('bash', ['-c', 'cd "$1" && export LC_ALL=C && find . -type f -perm -u+x | sort > EXECUTABLES && find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS', '_', d])
    return { dir: d, id }
  }
  return { tarball, sha, version, dir, next }
}

/** a stand-in daemon: a process whose command line names `<release>/src/tb/main.ts`, as test-brokerd's node does, and
 *  whose environment has `path` as PATH (the unit's, or another) */
function daemonOn(release: string, path: string): ChildProcess {
  return spawn('sh', ['-c', 'sleep 60; :', join(release, 'src', 'tb', 'main.ts')], { stdio: 'ignore', env: { PATH: path } })
}

const append = (f: string, s: string) => writeFileSync(f, readFileSync(f, 'utf8') + s)

test('the release tarball installs with no git: SHA256SUMS and EXECUTABLES checked first, the version, the same unit as server install; an edited, partial, added-to or re-moded unpack is refused', async () => {
  const m = machine()
  const t = tarballRelease(m.root)
  const listing = execFileSync('tar', ['-tzf', t.tarball], { encoding: 'utf8' }).split('\n')
  const top = `test-broker-${t.version}`
  for (const f of ['VERSION', 'RELEASE', 'SHA256SUMS', 'EXECUTABLES', 'bin/test-brokerd', 'scripts/server-tree.sh']) assert.ok(listing.includes(`${top}/${f}`), f)
  assert.ok(!listing.some((l) => l.startsWith(`${top}/test/`)), 'no tests in it')
  assert.equal(readFileSync(join(t.dir, 'VERSION'), 'utf8'), `${t.version}\n`)
  assert.equal(readFileSync(join(t.dir, 'RELEASE'), 'utf8'), `${t.sha}\n`)
  assert.match(readFileSync(join(t.dir, 'EXECUTABLES'), 'utf8'), /^\.\/bin\/test-brokerd$/m)
  // a changed file, a missing one, an added one, a lost or a new exec bit: refused before anything is copied
  const base = join(m.home, '.local', 'share', 'test-broker')
  for (const [what, edit, why] of [
    ['changed', (d: string) => append(join(d, 'src', 'tb', 'broker.ts'), '\n// x\n'), 'a file is missing or changed'],
    ['missing', (d: string) => rmSync(join(d, 'src', 'tb', 'broker.ts')), 'a file is missing or changed'],
    ['added', (d: string) => writeFileSync(join(d, 'src', 'tb', 'extra.ts'), 'x'), 'it has files the tarball does not'],
    ['not executable', (d: string) => chmodSync(join(d, 'bin', 'test-brokerd'), 0o644), "a file's exec bit differs"],
    ['executable', (d: string) => chmodSync(join(d, 'src', 'tb', 'broker.ts'), 0o755), "a file's exec bit differs"],
  ] as const) {
    const d = join(m.root, `bad-${what.replace(' ', '-')}`)
    cpSync(t.dir, d, { recursive: true })
    edit(d)
    const r = await run('bash', [join(d, 'scripts', 'install.sh')], m.env)
    assert.equal(r.code, 1, `${what}: ${r.out}`)
    assert.match(r.err, new RegExp(`is not the release tarball as packed \\(${why}\\): download and unpack it again`), what)
    assert.ok(!existsSync(base), `${what}: nothing installed`)
  }
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  try {
    // no git on the way: a PATH whose git fails
    const nogit = join(m.root, 'nogit')
    mkdirSync(nogit)
    writeFileSync(join(nogit, 'git'), '#!/bin/sh\necho "git must not run" >&2\nexit 1\n')
    chmodSync(join(nogit, 'git'), 0o755)
    let r = await run(join(t.dir, 'scripts', 'install.sh'), [], { ...m.env, PATH: `${nogit}:${m.env.PATH}` })
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^install: restarting test-brokerd: test-brokerd is not running$/m)
    assert.match(r.out, new RegExp(`^test-broker ${t.version} \\(${t.sha.slice(0, 7)}\\) installed; daemon: active; web: active$`, 'm'))
    const rel = join(base, 'releases', t.sha)
    assert.equal(readlinkSync(join(base, 'current')), rel)
    assert.equal(readlinkSync(join(m.home, '.local', 'bin', 'test-broker')), join(base, 'current', 'bin', 'test-broker'))
    assert.match(readFileSync(m.unit, 'utf8'), new RegExp(`^ExecStart=${base}/current/bin/test-brokerd$`, 'm'))
    assert.equal(readFileSync(join(rel, 'SERVER_TREE'), 'utf8').trim(), execFileSync(join(REPO, 'scripts', 'server-tree.sh'), [t.dir], { encoding: 'utf8' }).trim())
    assert.equal(statSync(join(rel, 'src')).mode & 0o022, 0, 'go-w')
    assert.ok(!readdirSync(rel).some((f) => f.endsWith('.tmp')), 'no temp file left in the release')
    r = await run(join(m.home, '.local', 'bin', 'test-broker'), ['--version'], m.env)
    assert.deepEqual([r.code, r.out], [0, `test-broker ${t.version}\n`])
    // server install from the installed code: the same unit text (the current link), nothing to change
    r = await run(join(m.home, '.local', 'bin', 'test-broker'), ['server', 'install', '--dry-run'], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^unchanged: .*test-brokerd\.service\n/)
    // what a killed install left (.tmp-<sha>) is cleaned
    mkdirSync(join(base, 'releases', '.tmp-dead'))
    const again = t.next(() => {})
    r = await run(join(again.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    assert.ok(!existsSync(join(base, 'releases', '.tmp-dead')))
  } finally {
    await srv.close()
  }
})

test('install.sh warns that gh is missing only when a boat CLI is on the PATH (the repo gate is Boat\'s only)', async () => {
  const m = machine()
  const t = tarballRelease(m.root)
  // a PATH with every tool of this one but boat and gh (first one of a name wins, as in a PATH lookup)
  const tools = join(m.root, 'tools')
  mkdirSync(tools)
  const seen = new Set(['boat', 'gh'])
  for (const d of (process.env.PATH ?? '').split(':')) {
    if (!d || !existsSync(d)) continue
    for (const f of readdirSync(d)) {
      if (seen.has(f)) continue
      seen.add(f)
      symlinkSync(join(d, f), join(tools, f))
    }
  }
  const fake = (name: string) => {
    const d = join(m.root, `has-${name}`)
    mkdirSync(d)
    writeFileSync(join(d, name), '#!/bin/sh\nexit 1\n')
    chmodSync(join(d, name), 0o755)
    return d
  }
  const boat = fake('boat')
  const gh = fake('gh')
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  try {
    const warn = /gh is not on PATH; the Boat repo gate will refuse every repo/
    for (const [what, extra, warns] of [
      ['no boat, no gh', [], false],
      ['boat, no gh', [boat], true],
      ['boat and gh', [boat, gh], false],
    ] as const) {
      const r = await run(join(t.dir, 'scripts', 'install.sh'), [], { ...m.env, PATH: [join(m.root, 'bin'), ...extra, tools].join(':') })
      assert.equal(r.code, 0, `${what}: ${r.err}`)
      assert.equal(warn.test(r.err), warns, `${what}: ${r.err}`)
    }
  } finally {
    await srv.close()
  }
})

test('install.sh restarts test-brokerd unless the release it runs from has the same server code and PATH: docs only (no), a half-failed install, a mode change, no pid, a changed unit, another PATH, a hash that fails, a gone dir, a path outside the base (yes)', async () => {
  const m = machine()
  const t = tarballRelease(m.root)
  const base = join(m.home, '.local', 'share', 'test-broker')
  const unitPath = unitEnvPath(m.env.PATH)
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  const daemons: ChildProcess[] = []
  /** install a release dir; the daemon (when given) runs from `on`, with `path` */
  const install = async (dir: string, on: string | null, path = unitPath) => {
    m.reset()
    if (on) {
      const d = daemonOn(on, path)
      daemons.push(d)
      m.set('mainpid', `${d.pid}\n`)
      m.set('active')
    } else m.set('mainpid', '0\n')
    const r = await run(join(dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    return { out: r.out, restarted: m.calls().includes('--user restart test-brokerd.service') }
  }
  const rel = (id: string) => join(realpathSync(base), 'releases', id)
  const readme = (from: string, s: string) => t.next((d) => writeFileSync(join(d, 'README.md'), `${s}\n`), from)
  try {
    let r = await install(t.dir, null)
    assert.ok(r.restarted)
    // a docs-only and client-only release, the daemon on the first: no restart; the daemon's release gets SERVER_TREE
    const docs = t.next((d) => {
      writeFileSync(join(d, 'docs', 'test-broker.md'), 'changed\n')
      append(join(d, 'src', 'tb', 'cmd', 'install.ts'), '\n// changed\n')
      append(join(d, 'bin', 'test-broker'), '\n# changed\n')
    })
    rmSync(join(rel(t.sha), 'SERVER_TREE'))
    r = await install(docs.dir, rel(t.sha))
    assert.ok(!r.restarted, r.out)
    assert.match(r.out, new RegExp(`test-brokerd runs the same server code \\(from ${t.sha}\\): it keeps running \\(no run cancelled\\)`))
    assert.equal(readFileSync(join(rel(t.sha), 'SERVER_TREE'), 'utf8'), readFileSync(join(rel(docs.id), 'SERVER_TREE'), 'utf8'))
    // a half-failed install: `current` names a server change, but the daemon still runs the first release. A
    // client-only release after it must restart (it would not when compared with `current`)
    const server = t.next((d) => append(join(d, 'src', 'tb', 'broker.ts'), '\n// server change\n'))
    r = await install(server.dir, rel(t.sha))
    assert.ok(r.restarted)
    r = await install(readme(server.dir, 'x').dir, rel(t.sha))
    assert.ok(r.restarted, r.out)
    assert.match(r.out, new RegExp(`restarting test-brokerd: the server code changed \\(since ${t.sha}\\)`))
    // the same, with the daemon on the server change: no restart
    const again = readme(server.dir, 'y')
    r = await install(again.dir, rel(server.id))
    assert.ok(!r.restarted, r.out)
    // the same code, but the daemon runs with another PATH (a unit written since, not applied): a restart
    r = await install(readme(server.dir, 'p').dir, rel(again.id), '/old/node/bin:/usr/bin:/bin')
    assert.ok(r.restarted, r.out)
    assert.match(r.out, /restarting test-brokerd: the PATH it runs with is not the unit's \(\/old\/node\/bin:\/usr\/bin:\/bin\)/)
    // only a file's mode changed: a restart
    const mode = t.next((d) => chmodSync(join(d, 'src', 'tb', 'broker.ts'), 0o755), server.dir)
    r = await install(mode.dir, rel(again.id))
    assert.ok(r.restarted, r.out)
    // active, but no MainPID (the release it runs from is not known): a restart
    const nopid = readme(mode.dir, 'z')
    m.set('active')
    r = await install(nopid.dir, null)
    assert.ok(r.restarted)
    assert.match(r.out, /restarting test-brokerd: the release test-brokerd runs from is not known/)
    // the same server code, but the unit changed (an edit by hand): a restart
    writeFileSync(m.unit, '# edited\n')
    r = await install(readme(mode.dir, 'w').dir, rel(nopid.id))
    assert.ok(r.restarted)
    assert.match(r.out, /restarting test-brokerd: its unit changed/)
    // the hash of the daemon's release fails (an unreadable dir in it): a restart, never a partial hash
    const unreadable = join(rel(nopid.id), 'docs')
    chmodSync(unreadable, 0o000)
    try {
      assert.throws(() => execFileSync(join(REPO, 'scripts', 'server-tree.sh'), [rel(nopid.id)], { stdio: 'pipe' }), 'server-tree.sh exits non-zero')
      r = await install(readme(mode.dir, 'h').dir, rel(nopid.id))
      assert.ok(r.restarted, r.out)
      assert.match(r.out, /restarting test-brokerd: the server code changed/)
    } finally {
      chmodSync(unreadable, 0o755)
    }
    // the daemon's release dir is gone, or its command line names a path outside the base: a restart
    r = await install(readme(mode.dir, 'g').dir, rel('f'.repeat(40)))
    assert.ok(r.restarted)
    assert.match(r.out, /restarting test-brokerd: the release test-brokerd runs from is not known/)
    r = await install(readme(mode.dir, 'o').dir, mode.dir)
    assert.ok(r.restarted)
    assert.match(r.out, /restarting test-brokerd: the release test-brokerd runs from is not known/)
    // the releases kept: the newest 3, `current`, and the one the daemon runs from
    assert.ok(readdirSync(join(base, 'releases')).filter((f) => !f.startsWith('.')).length <= 5)
  } finally {
    for (const d of daemons) d.kill('SIGKILL')
    await srv.close()
  }
})

test('a clone install and a tarball install of the same commit have the same server code: no restart between them', async () => {
  const m = machine()
  const t = tarballRelease(m.root)
  const clone = join(m.root, 'clone')
  execFileSync('git', ['clone', '-q', REPO, clone], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  let d: ChildProcess | null = null
  try {
    let r = await run(join(clone, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    const rel = join(realpathSync(join(m.home, '.local', 'share', 'test-broker')), 'releases', t.sha)
    assert.ok(existsSync(join(rel, 'test')), 'a clone install has the tests (git archive of HEAD)')
    d = daemonOn(rel, unitEnvPath(m.env.PATH))
    m.set('mainpid', `${d.pid}\n`)
    m.set('active')
    m.reset()
    const same = t.next(() => {})
    r = await run(join(same.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    assert.ok(!m.calls().includes('--user restart test-brokerd.service'), r.out)
    assert.match(r.out, /test-brokerd runs the same server code/)
  } finally {
    d?.kill('SIGKILL')
    await srv.close()
  }
})

test('install.sh with no user bus: retried with /run/user/<uid>; a server that answers anyway: nothing changed, exit 1, loud; none: the code goes in, the units are skipped', async () => {
  const m = machine()
  const t = tarballRelease(m.root)
  const base = join(m.home, '.local', 'share', 'test-broker')
  let up = true
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET, { answers: () => up })
  try {
    m.set('nobus')
    // a server answers (a lingering manager runs it), out of this shell's reach: refused, nothing changed
    let r = await run(join(t.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 1, r.out)
    assert.match(r.err, /install: ERROR: NOT installed\. test-brokerd is running, and this shell cannot restart it/)
    assert.match(r.err, /Run this again from a login session of /)
    assert.ok(!existsSync(base), 'nothing installed')
    // the manager is there under /run/user/<uid> (a shell with no XDG_RUNTIME_DIR): found, a normal install
    const uid = execFileSync('id', ['-u'], { encoding: 'utf8' }).trim()
    m.set('busdir', `/run/user/${uid}`)
    r = await run(join(t.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    assert.ok(m.calls().includes('--user restart test-brokerd.service'))
    assert.ok(existsSync(m.unit))
    // no manager and no server: the code goes in, the units are skipped, exit 0
    m.set('busdir', false)
    up = false
    rmSync(m.unit)
    const next = t.next((x) => writeFileSync(join(x, 'README.md'), 'nobus\n'))
    r = await run(join(next.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /installed, but not its services: systemctl --user cannot reach your user's service manager/)
    assert.match(r.out, /run the server in a terminal: test-broker server run/)
    assert.equal(readlinkSync(join(base, 'current')), join(base, 'releases', next.id))
    assert.ok(!existsSync(m.unit), 'no unit written')
  } finally {
    await srv.close()
  }
})

test('install.sh with the base behind a symlink: the daemon\'s release is found by the resolved base', async () => {
  const real = mkdtempSync(join(tmpdir(), 'tb-inst-real-'))
  const link = join(mkdtempSync(join(tmpdir(), 'tb-inst-')), 'data')
  symlinkSync(real, link)
  const m = machine({ dataHome: link })
  const t = tarballRelease(m.root)
  const srv = await fakeServer(m.env.TEST_BROKER_SOCKET)
  let d: ChildProcess | null = null
  try {
    let r = await run(join(t.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    assert.match(readFileSync(m.unit, 'utf8'), new RegExp(`^ExecStart=${link}/test-broker/current/bin/test-brokerd$`, 'm'), 'the unit names the base as given')
    // the daemon's command line has the resolved path (bin/test-brokerd resolves links)
    d = daemonOn(join(realpathSync(real), 'test-broker', 'releases', t.sha), unitEnvPath(m.env.PATH))
    m.set('mainpid', `${d.pid}\n`)
    m.set('active')
    m.reset()
    const docs = t.next((x) => writeFileSync(join(x, 'docs', 'test-broker.md'), 'changed\n'))
    r = await run(join(docs.dir, 'scripts', 'install.sh'), [], m.env)
    assert.equal(r.code, 0, r.err)
    assert.ok(!m.calls().includes('--user restart test-brokerd.service'), r.out)
  } finally {
    d?.kill('SIGKILL')
    await srv.close()
  }
  // neither a checkout nor a tarball
  const bare = join(m.root, 'bare')
  cpSync(t.dir, bare, { recursive: true })
  writeFileSync(join(bare, 'RELEASE'), '')
  const r = await run(join(bare, 'scripts', 'install.sh'), [], m.env)
  assert.equal(r.code, 1)
  assert.match(r.err, /is neither a git checkout nor an unpacked release tarball/)
})

test('release.sh: the tarball is made before the push (a failed pack pushes nothing and drops the local tag); then a draft with it, then publish', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-rel-'))
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env: gitEnv }).trim()
  // a repo with this tree on main, and its origin (a bare repo)
  const work = join(root, 'work')
  mkdirSync(work)
  git(work, 'init', '-q', '-b', 'main')
  execFileSync('bash', ['-c', `git -C "$1" archive HEAD | tar -x -C "$2"`, '_', REPO, work])
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'tree')
  const origin = join(root, 'origin.git')
  git(root, 'init', '-q', '--bare', origin)
  git(work, 'remote', 'add', 'origin', origin)
  git(work, 'push', '-q', 'origin', 'main')
  // a fake gh: logs its args
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'gh.log')
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexit 0\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  const env = { ...gitEnv, PATH: `${bin}:${process.env.PATH}` }
  const release = (v: string) => run(join(work, 'scripts', 'release.sh'), [v], env as Env, work)
  // a pack that fails
  const pack = readFileSync(join(work, 'scripts', 'pack.sh'), 'utf8')
  writeFileSync(join(work, 'scripts', 'pack.sh'), '#!/bin/sh\necho "pack: broken" >&2\nexit 1\n')
  git(work, 'commit', '-qam', 'broken pack')
  git(work, 'push', '-q', 'origin', 'main')
  let r = await release('v90.0.0')
  assert.equal(r.code, 1)
  assert.match(r.err, /release: scripts\/pack\.sh v90\.0\.0 failed \(above\), so nothing was pushed and the local tag v90\.0\.0 is deleted/)
  assert.equal(git(work, 'tag', '-l', 'v90.0.0'), '', 'no local tag')
  assert.equal(git(origin, 'tag', '-l'), '', 'nothing pushed')
  assert.ok(!existsSync(log), 'gh not called')
  // the pack works: tag pushed, a draft with the tarball, then published
  writeFileSync(join(work, 'scripts', 'pack.sh'), pack)
  git(work, 'commit', '-qam', 'pack back')
  git(work, 'push', '-q', 'origin', 'main')
  r = await release('v90.0.1')
  assert.equal(r.code, 0, r.err)
  assert.equal(git(origin, 'tag', '-l'), 'v90.0.1')
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(calls.length, 2, calls.join('\n'))
  assert.match(calls[0], /^release create v90\.0\.1 \S+\/test-broker-v90\.0\.1\.tar\.gz --draft --verify-tag --title v90\.0\.1 --generate-notes/)
  assert.equal(calls[1], 'release edit v90.0.1 --draft=false')
  assert.match(r.out, /release: v90\.0\.1 is [0-9a-f]+, with test-broker-v90\.0\.1\.tar\.gz/)
})
