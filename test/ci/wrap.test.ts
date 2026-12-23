import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WRAP_SCRIPT } from '../../src/ci/daemon/daemon.ts'
import { tmp, until } from '../harness.ts'

function slot(home: string, n: number, script: string): string {
  const d = join(home, 'cib', String(n))
  mkdirSync(d, { recursive: true })
  copyFileSync(WRAP_SCRIPT, join(d, 'cib-wrap.sh'))
  writeFileSync(join(d, 'remote.sh'), script)
  return d
}
/** run.pid holds its number: the file exists, empty, for a moment before (0 would name this test's own group) */
const hasPid = (d: string) => existsSync(join(d, 'run.pid')) && Number(readFileSync(join(d, 'run.pid'), 'utf8')) > 0
const alive = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

test('CIB_TOKEN_LINE=1: one stdin line becomes GITHUB_TOKEN, the rest of stdin is closed; the exit code passes through', () => {
  const d = slot(tmp(), 0, 'echo "tok=$GITHUB_TOKEN args=$*"; if read -r x; then echo "read:$x"; else echo stdin-closed; fi; exit 7\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1', 'cmd', 'x y'], { input: 'TOKEN123\nmore\n', encoding: 'utf8', env: { ...process.env, CIB_TOKEN_LINE: '1' } })
  assert.equal(r.status, 7)
  assert.match(r.stdout, /tok=TOKEN123 args=sha1 cmd x y/)
  assert.match(r.stdout, /stdin-closed/)
  assert.equal(existsSync(join(d, 'run.pid')), false)
})

test('without CIB_TOKEN_LINE nothing is read and stdin is still closed', () => {
  const d = slot(tmp(), 0, 'echo "tok=${GITHUB_TOKEN:-none}"; read -r x && echo "read:$x" || echo stdin-closed\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { input: 'TOKEN123\n', encoding: 'utf8', env: { ...process.env, CIB_TOKEN_LINE: '0', GITHUB_TOKEN: '' } })
  assert.match(r.stdout, /tok=none/)
  assert.match(r.stdout, /stdin-closed/)
})

test('--kill on one slot kills only that slot\'s process group (children included)', async () => {
  const home = tmp()
  const script = 'sleep 300 & echo started; wait\n'
  const d0 = slot(home, 0, script)
  const d1 = slot(home, 1, script)
  const w0 = spawn('bash', [join(d0, 'cib-wrap.sh'), 's'], { stdio: 'ignore' })
  const w1 = spawn('bash', [join(d1, 'cib-wrap.sh'), 's'], { stdio: 'ignore' })
  const ended0 = new Promise<number | null>((r) => w0.on('close', r))
  await until(() => hasPid(d0) && hasPid(d1), 'both pid files')
  const g0 = Number(readFileSync(join(d0, 'run.pid'), 'utf8'))
  const g1 = Number(readFileSync(join(d1, 'run.pid'), 'utf8'))
  assert.ok(alive(g0) && alive(g1))
  assert.equal(spawnSync('bash', [join(d0, 'cib-wrap.sh'), '--kill']).status, 0)
  await ended0
  assert.equal(alive(g0), false)
  assert.equal(alive(g1), true)
  spawnSync('bash', [join(d1, 'cib-wrap.sh'), '--kill'])
  await new Promise((r) => w1.on('close', r))
  assert.equal(alive(g1), false)
})

test('a new run first kills the group a lost run left in the slot', async () => {
  const home = tmp()
  const d = slot(home, 0, 'sleep 300 & wait\n')
  const lost = spawn('bash', [join(d, 'cib-wrap.sh'), 's'], { stdio: 'ignore' })
  await until(() => hasPid(d), 'pid file')
  const g = Number(readFileSync(join(d, 'run.pid'), 'utf8'))
  writeFileSync(join(d, 'remote.sh'), 'echo second\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 's'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /second/)
  // the kill is sent before the new run starts; on a busy host its group can take seconds to exit (the wrapper waits
  // up to 3 s on TERM before KILL)
  await until(() => !alive(g), 'the lost run\'s group to exit', 20_000)
  await new Promise((res) => (lost.exitCode !== null ? res(null) : lost.on('close', res)))
})

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('a process that left the group (setsid) dies with the run: on --kill, on a new run, and when the script ends', async () => {
  const home = tmp()
  // the escaped child writes its pid, then the script waits (lost-run case) or exits (end-of-script case)
  const d = slot(home, 0, `setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $! > "${'$'}{0%/*}/escaped.pid"; [ "\${1:-}" = wait ] && sleep 300; exit 0\n`)
  // 0 while the script is still writing the file; never use 0: kill(0, 0) is this test's own process group. Read it
  // once per check: two reads can see the old pid and then the truncated file.
  const escaped = () => (existsSync(join(d, 'escaped.pid')) && Number(readFileSync(join(d, 'escaped.pid'), 'utf8'))) || 0
  const fresh = (not: number[]) => {
    const e = escaped()
    return e > 0 && !not.includes(e) ? e : 0
  }

  // 1. --kill: the group and the escaped child go
  const w = spawn('bash', [join(d, 'cib-wrap.sh'), 'wait'], { stdio: 'ignore' })
  let p1 = 0
  await until(() => existsSync(join(d, 'run.tok')) && (p1 = fresh([])) > 0, 'escaped child + token')
  assert.ok(pidAlive(p1))
  assert.equal(spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill']).status, 0)
  await new Promise((r) => (w.exitCode !== null ? r(null) : w.on('close', r)))
  await until(() => !pidAlive(p1), 'the escaped child to die on --kill')
  assert.equal(existsSync(join(d, 'run.tok')), false)

  // 2. a new run (the retry) kills what the lost run left outside its group before it starts
  const lost = spawn('bash', [join(d, 'cib-wrap.sh'), 'wait'], { stdio: 'ignore' })
  let p2 = 0
  await until(() => existsSync(join(d, 'run.tok')) && (p2 = fresh([p1])) > 0, 'second escaped child')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'nowait'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  // a killed process can stay a zombie for a moment: wait, as steps 1 and 3 do
  await until(() => !pidAlive(p2), 'the lost run\'s escaped child to die before the new run')
  await new Promise((res) => (lost.exitCode !== null ? res(null) : lost.on('close', res)))

  // 3. the run that just ended took its own escaped child with it
  await until(() => {
    const p3 = fresh([p1, p2])
    return p3 > 0 && !pidAlive(p3)
  }, 'the end-of-script kill')
})

test('a wrapper that ends after a new run took the slot leaves the new run and its run.pid and run.tok alone', async () => {
  const home = tmp()
  // the script runs until the file "go" is there
  const d = slot(home, 0, `until [ -e "${'$'}{0%/*}/go" ] || [ ! -d "${'$'}{0%/*}" ]; do sleep 0.1; done; exit 0\n`)
  const w = spawn('bash', [join(d, 'cib-wrap.sh'), 'x'], { stdio: 'ignore' })
  const ended = new Promise((res) => w.on('close', res))
  await until(() => hasPid(d) && existsSync(join(d, 'run.tok')), 'the run')
  // A new run (the retry of a run the broker lost) owns the slot now: its group and token are in run.pid and run.tok.
  // Under load, the lost run's wrapper can reach its end only after that.
  const tok = 'a1b2c3d4e5f60718'
  const other = spawn('sleep', ['300'], { detached: true, stdio: 'ignore', env: { ...process.env, CIB_RUN: tok } })
  try {
    writeFileSync(join(d, 'run.pid'), `${other.pid}\n`)
    writeFileSync(join(d, 'run.tok'), `${tok}\n`)
    writeFileSync(join(d, 'go'), '')
    assert.equal(await ended, 0)
    assert.ok(pidAlive(other.pid!), 'the new run is not killed')
    assert.equal(readFileSync(join(d, 'run.pid'), 'utf8'), `${other.pid}\n`)
    assert.equal(readFileSync(join(d, 'run.tok'), 'utf8'), `${tok}\n`)
  } finally {
    other.kill('SIGKILL')
  }
})

function fakeBin(home: string, tools: Record<string, string>): string {
  const bin = join(home, 'bin')
  mkdirSync(bin, { recursive: true })
  for (const [name, body] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
  return bin
}

test('CIB_NOFSYNC=1 runs the script under eatmydata; the token kill still finds it', () => {
  const home = tmp()
  const bin = fakeBin(home, { eatmydata: 'export EMD=1; exec "$@"', sudo: 'exit 1' })
  const d = slot(home, 0, 'echo "emd=${EMD:-0} args=$*"; exit 3\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1', 'a b'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CIB_NOFSYNC: '1' } })
  assert.equal(r.status, 3)
  assert.match(r.stdout, /cib-wrap: fsync off \(eatmydata\)/)
  assert.match(r.stdout, /emd=1 args=sha1 a b/)
})

test('without CIB_NOFSYNC, or with no eatmydata and no sudo, the script runs as before', () => {
  const home = tmp()
  const withEmd = fakeBin(home, { eatmydata: 'export EMD=1; exec "$@"', sudo: 'exit 1' })
  const d = slot(home, 0, 'echo "emd=${EMD:-0} args=$*"\n')
  const off = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: { ...process.env, PATH: `${withEmd}:${process.env.PATH}`, CIB_NOFSYNC: '0' } })
  assert.equal(off.status, 0)
  assert.match(off.stdout, /emd=0 args=sha1/)
  assert.doesNotMatch(off.stdout, /cib-wrap: (?!cpu steal)/)
  const home2 = tmp()
  const noEmd = fakeBin(home2, { sudo: 'exit 1' })
  // a PATH with the wrapper's tools but no eatmydata (this machine may have one in /usr/bin)
  for (const t of ['bash', 'env', 'od', 'tr', 'setsid', 'cat', 'rm', 'grep', 'sleep', 'dirname', 'flock']) {
    const w = spawnSync('bash', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim()
    if (w) symlinkSync(w, join(noEmd, t))
  }
  const d2 = slot(home2, 0, 'echo "emd=${EMD:-0} args=$*"\n')
  const miss = spawnSync('bash', [join(d2, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: { ...process.env, PATH: noEmd, CIB_NOFSYNC: '1' } })
  assert.equal(miss.status, 0)
  assert.match(miss.stdout, /eatmydata unavailable, fsync stays on/)
  assert.match(miss.stdout, /emd=0 args=sha1/)
})

test('--kill --fence: that attempt never runs, even when its exec lands after the kill; other attempts still run (#44)', () => {
  const home = tmp()
  const d = slot(home, 0, 'echo ran > "$HOME/ran.$CIB_ATTEMPT"\n')
  const env = (attempt: string) => ({ ...process.env, HOME: home, CIB_ATTEMPT: attempt })
  assert.equal(spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill', '--fence', 'tb-1.a.2']).status, 0)
  const late = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: env('tb-1.a.2') })
  assert.equal(late.status, 97)
  assert.match(late.stdout, /given up by the broker; not running/)
  assert.equal(existsSync(join(home, 'ran.tb-1.a.2')), false)
  const next = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: env('tb-2.a.1') })
  assert.equal(next.status, 0, next.stdout)
  assert.equal(existsSync(join(home, 'ran.tb-2.a.1')), true)
  // the fence list keeps the newest 50
  for (let i = 0; i < 60; i++) spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill', '--fence', `f${i}`])
  const lines = readFileSync(join(d, 'fenced'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 50)
  assert.equal(lines.at(-1), 'f59')
})

test('CIB_CPUSET: the script runs pinned to those CPUs; a bad value is refused', () => {
  const d = slot(tmp(), 1, 'taskset -pc $$ | sed "s/.*: //"\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: { ...process.env, CIB_SLOT: '1', CIB_CPUSET: '0-1' } })
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /slot 1 on CPUs 0-1/)
  assert.match(r.stdout, /^0,1$|^0-1$/m)
  const bad = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: { ...process.env, CIB_SLOT: '1', CIB_CPUSET: '0;rm' } })
  assert.equal(bad.status, 90)
})

test('--kill --fence X stops only attempt X: a late kill leaves the next attempt in the slot running; CIB_FENCE fences without a kill', async () => {
  const home = tmp()
  const d = slot(home, 0, 'echo $$ > "$HOME/pid.$CIB_ATTEMPT"; sleep 30\n')
  const env = (attempt: string, fence = '') => ({ ...process.env, HOME: home, CIB_ATTEMPT: attempt, ...(fence ? { CIB_FENCE: fence } : {}) })
  const p = spawn('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { env: env('tb-1.a.2'), stdio: 'ignore' })
  await until(() => existsSync(join(home, 'pid.tb-1.a.2')), 'attempt 2 running')
  const pgid = Number(readFileSync(join(d, 'run.pid'), 'utf8'))
  // a late kill of attempt 1 (lost earlier): fences 1, leaves 2 alone
  assert.equal(spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill', '--fence', 'tb-1.a.1']).status, 0)
  assert.equal(alive(pgid), true)
  assert.match(readFileSync(join(d, 'fenced'), 'utf8'), /^tb-1\.a\.1$/m)
  // the kill naming attempt 2 stops it
  assert.equal(spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill', '--fence', 'tb-1.a.2']).status, 0)
  await until(() => !alive(pgid), 'attempt 2 stopped')
  await new Promise((r) => p.on('close', r))
  // an attempt the next one names in CIB_FENCE never runs, though no kill reached the box for it
  // (this attempt names itself too: it adds the fences, then finds itself fenced and never starts)
  const next = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: env('tb-2.a.1', 'tb-9.a.1 bad;id tb-2.a.1') })
  assert.equal(next.status, 97, next.stdout)
  assert.equal(existsSync(join(home, 'pid.tb-2.a.1')), false)
  const late = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: env('tb-9.a.1') })
  assert.equal(late.status, 97, late.stdout)
  assert.doesNotMatch(readFileSync(join(d, 'fenced'), 'utf8'), /bad/)
})

// ---- the stale tree check (#10)

function checkout(d: string): { dir: string; a: string; b: string } {
  const dir = join(d, 'me__app')
  mkdirSync(dir)
  const git = (...args: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).stdout.trim()
  git('init', '-q')
  writeFileSync(join(dir, 'f.ts'), 'export function f(a: string) {}\n')
  writeFileSync(join(dir, 'g.ts'), 'g\n')
  mkdirSync(join(dir, 'sub dir'))
  writeFileSync(join(dir, 'sub dir', 'h.ts'), 'h\n')
  symlinkSync('f.ts', join(dir, 'link'))
  git('add', '-A')
  git('commit', '-qm', 'a')
  const a = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'f.ts'), 'export function f(a: string, b: string) {}\n')
  git('commit', '-qam', 'b')
  return { dir, a, b: git('rev-parse', 'HEAD') }
}
// a file left from another tree, not written by this run: old content, an old mtime
const stale = (file: string, text: string) => {
  writeFileSync(file, text)
  spawnSync('touch', ['-d', '1 hour ago', file])
}

test('stale tree: a tracked file that differs from the sha and that the run did not write gives exit 98, and is rewritten', () => {
  const d = slot(tmp(), 0, 'echo ran; exit 0\n')
  const { dir, b } = checkout(d)
  stale(join(dir, 'f.ts'), 'export function f(a: string) {}\n')
  stale(join(dir, 'sub dir', 'h.ts'), 'old h\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), b], { encoding: 'utf8', env: { ...process.env, CIB_REPO: 'me/app', CIB_SLOT: '0' } })
  assert.equal(r.status, 98, r.stdout + r.stderr)
  assert.match(r.stdout, /ran/)
  assert.match(r.stdout, new RegExp(`box tree mismatch: 2 tracked file\\(s\\) in \\S+ differ from ${b.slice(0, 12)}, and this run did not write them \\(a stale checkout; the script exited 0\\): f\\.ts sub dir/h\\.ts`))
  assert.match(r.stdout, /rewrote them/)
  assert.equal(readFileSync(join(dir, 'f.ts'), 'utf8'), 'export function f(a: string, b: string) {}\n')
  assert.equal(readFileSync(join(dir, 'sub dir', 'h.ts'), 'utf8'), 'h\n')
  assert.equal(existsSync(join(d, 'run.start')), false)
  // the next run finds the checkout clean, and the script's code passes through
  writeFileSync(join(d, 'remote.sh'), 'exit 4\n')
  assert.equal(spawnSync('bash', [join(d, 'cib-wrap.sh'), b], { env: { ...process.env, CIB_REPO: 'me/app' } }).status, 4)
})

test('stale tree: files the run wrote or deleted, a checkout at another sha, and no CIB_REPO are not checked', () => {
  const d = slot(tmp(), 0, 'cd "$(dirname "$0")/me__app" && echo changed > g.ts && rm -f "sub dir/h.ts"; exit 3\n')
  const { dir, a, b } = checkout(d)
  const env = { ...process.env, CIB_REPO: 'me/app' }
  let r = spawnSync('bash', [join(d, 'cib-wrap.sh'), b], { encoding: 'utf8', env })
  assert.equal(r.status, 3, r.stdout)
  assert.doesNotMatch(r.stdout, /mismatch/)
  // HEAD is b, the run was for a: the script did not check out (or failed to); nothing to say
  writeFileSync(join(d, 'remote.sh'), 'exit 5\n')
  stale(join(dir, 'f.ts'), 'other\n')
  r = spawnSync('bash', [join(d, 'cib-wrap.sh'), a], { encoding: 'utf8', env })
  assert.equal(r.status, 5, r.stdout)
  // the ci lane's runs, with no CIB_REPO
  const { CIB_REPO: _, ...noRepo } = env
  r = spawnSync('bash', [join(d, 'cib-wrap.sh'), b], { encoding: 'utf8', env: noRepo })
  assert.equal(r.status, 5, r.stdout)
})

test('verify tree (#25): a clean checkout passes with one line naming its commit and tree', () => {
  const d = slot(tmp(), 0, 'exit 0\n')
  const { dir, b } = checkout(d)
  const tree = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).stdout.trim()
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), '--verify-tree', dir, b], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, `cib-wrap: tree verified: HEAD ${b.slice(0, 12)}, tree ${tree.slice(0, 12)} (4 tracked files)\n`)
})

test('verify tree (#25): a file of another tree is caught before the tests even with a new mtime, and rewritten; untracked files go', () => {
  // the remote script checks out, verifies, then "type-checks": it must see the tested commit's f.ts
  const d = slot(tmp(), 0, 'here="$(dirname "$0")"; bash "$here/cib-wrap.sh" --verify-tree "$here/me__app" "$1" || exit $?; cat "$here/me__app/f.ts"; exit 0\n')
  const { dir, b } = checkout(d)
  // the older tree's content, written just now: the check after the run would take it for the run's own write
  writeFileSync(join(dir, 'f.ts'), 'export function f(a: string) {}\n')
  writeFileSync(join(dir, 'left.ts'), 'old\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), b], { encoding: 'utf8', env: { ...process.env, CIB_REPO: 'me/app' } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /tree check: 1 untracked file\(s\) in \S+ after the checkout \(removed\): left\.ts/)
  assert.match(r.stdout, new RegExp(`tree check: 1 tracked file\\(s\\) in \\S+ differed from ${b.slice(0, 12)} after the checkout \\(git kept them\\): f\\.ts`))
  assert.match(r.stdout, /tree check: rewrote them/)
  assert.match(r.stdout, /tree verified: /)
  assert.match(r.stdout, /export function f\(a: string, b: string\) \{\}/)
  assert.equal(existsSync(join(dir, 'left.ts')), false)
})

test('verify tree (#25): a deleted tracked file is put back; a CRLF blob under text=auto is no mismatch', () => {
  const d = slot(tmp(), 0, 'exit 0\n')
  const { dir } = checkout(d)
  const git = (...args: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).stdout.trim()
  // a CRLF blob committed before .gitattributes said text=auto: git checks it out as is, and hashing it with the eol
  // filter would differ
  writeFileSync(join(dir, 'crlf.txt'), 'a\r\nb\r\n')
  git('add', 'crlf.txt')
  git('commit', '-qm', 'crlf')
  writeFileSync(join(dir, '.gitattributes'), '* text=auto\n')
  git('add', '.gitattributes')
  git('commit', '-qm', 'attrs')
  const c = git('rev-parse', 'HEAD')
  let r = spawnSync('bash', [join(d, 'cib-wrap.sh'), '--verify-tree', dir, c], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout)
  assert.doesNotMatch(r.stdout, /differed/)
  spawnSync('rm', ['-f', join(dir, 'g.ts')])
  r = spawnSync('bash', [join(d, 'cib-wrap.sh'), '--verify-tree', dir, c], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /1 tracked file\(s\) in \S+ differed from [0-9a-f]{12} after the checkout \(git kept them\): g\.ts/)
  assert.equal(readFileSync(join(dir, 'g.ts'), 'utf8'), 'g\n')
})

test('verify tree (#25): a checkout at another commit, or no checkout, is exit 98 (a box fault)', () => {
  const d = slot(tmp(), 0, 'exit 0\n')
  const { dir, a } = checkout(d)
  let r = spawnSync('bash', [join(d, 'cib-wrap.sh'), '--verify-tree', dir, a], { encoding: 'utf8' })
  assert.equal(r.status, 98, r.stdout)
  assert.match(r.stdout, /tree check: \S+ is at [0-9a-f]{40}, not [0-9a-f]{40}: a box fault/)
  r = spawnSync('bash', [join(d, 'cib-wrap.sh'), '--verify-tree', join(d, 'nothing'), a], { encoding: 'utf8' })
  assert.equal(r.status, 98, r.stdout)
  // the mode takes no slot lock and touches no run state
  assert.equal(existsSync(join(d, 'run.pid')), false)
})

test('CPU steal (#13): after the script, one line gives the box\'s steal over the run, parsed by test-broker', async () => {
  const { parseStealLine } = await import('../../src/tb/steal.ts')
  // some busy work, so the line has ticks to report
  const d = slot(tmp(), 0, 'head -c 50M /dev/zero | sha256sum >/dev/null; echo done; exit 3\n')
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8' })
  assert.equal(r.status, 3, 'the script\'s code passes through')
  assert.match(r.stdout, /done\ncib-wrap: cpu steal \d+\.\d% of the CPU time the box wanted over \d+s \(steal \d+ of \d+ ticks\)\n/)
  const s = parseStealLine(r.stdout)
  assert.ok(s && s.pct >= 0 && s.pct <= 100 && s.ticks > 0, JSON.stringify(s))
})

test('CPU steal on --kill (#22): the kill prints the run\'s steal so far; a run that ended leaves nothing for a later kill', async () => {
  const { parseStealLine } = await import('../../src/tb/steal.ts')
  const d = slot(tmp(), 0, 'head -c 50M /dev/zero | sha256sum >/dev/null; echo started; sleep 30\n')
  const w = spawn('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { stdio: 'ignore' })
  const ended = new Promise((r) => w.on('close', r))
  await until(() => existsSync(join(d, 'run.ticks')), 'the start\'s ticks')
  // busy work after the start, so the kill has ticks to report
  spawnSync('bash', ['-c', 'head -c 50M /dev/zero | sha256sum >/dev/null'])
  const k = spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill'], { encoding: 'utf8' })
  assert.equal(k.status, 0)
  const s = parseStealLine(k.stdout)
  assert.ok(s && s.pct >= 0 && s.pct <= 100 && s.ticks > 0, k.stdout)
  await ended
  await until(() => !existsSync(join(d, 'run.ticks')), 'run.ticks removed when the wrapper ends')
  assert.doesNotMatch(spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill'], { encoding: 'utf8' }).stdout, /cpu steal/)
})

test('OOM kills (#18): when the box\'s oom_kill count rises, the wrapper names the victims and whose they were', async () => {
  const { parseOom } = await import('../../src/tb/oom.ts')
  const home = tmp()
  const proc = join(home, 'proc')
  mkdirSync(proc)
  writeFileSync(join(proc, 'vmstat'), 'nr_free_pages 1\noom_kill 3\n')
  writeFileSync(join(proc, 'meminfo'), 'MemTotal:       16000000 kB\nMemAvailable:    8192000 kB\n')
  const bin = join(home, 'bin')
  mkdirSync(bin)
  // the kernel log: the script's sleep (this shard), and an older and an outside kill
  writeFileSync(join(bin, 'dmesg'), `#!/bin/bash\necho "[1.0] Out of memory: Killed process 1 (init) total-vm:1kB, anon-rss:1024kB, file-rss:0kB"\necho "[2.0] Out of memory: Killed process $(cat ${home}/victim) (sleep) total-vm:9kB, anon-rss:2097152kB, file-rss:0kB, UID:0"\necho "[3.0] Memory cgroup out of memory: Killed process 999999 (qdrant (x)) total-vm:9kB, anon-rss:4096kB, file-rss:0kB"\n`, { mode: 0o755 })
  const d = slot(home, 0, `sleep 2.5 & echo $! > ${home}/victim; sleep 1.5; sed -i 's/oom_kill 3/oom_kill 5/' ${proc}/vmstat; sed -i 's/8192000/1024000/' ${proc}/meminfo; wait; exit 1\n`)
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: { ...process.env, CIB_PROC_DIR: proc, PATH: `${bin}:${process.env.PATH}` } })
  assert.equal(r.status, 1)
  const o = parseOom(r.stdout)
  assert.ok(o, r.stdout)
  assert.equal(o.kills, 2)
  assert.equal(o.totalMb, 15625)
  assert.equal(o.lowMb, 1000, 'the lowest MemAvailable while the script ran')
  const victim = Number(readFileSync(join(home, 'victim'), 'utf8'))
  assert.deepEqual(o.victims, [
    { pid: victim, name: 'sleep', rssMb: 2048, who: 'this shard' },
    { pid: 999999, name: 'qdrant (x)', rssMb: 4, who: 'not this shard' },
  ])
  assert.equal(existsSync(join(d, 'run.mem')) || existsSync(join(d, 'run.pids')), false)
  // no kill: no line
  const quiet = spawnSync('bash', [join(slot(tmp(), 0, 'exit 0\n'), 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: { ...process.env, CIB_PROC_DIR: proc } })
  assert.doesNotMatch(quiet.stdout, /oom/)
})

test("the slot's RAM scratch (/dev/shm/cib-*-<slot>) goes after the run and on --kill; another slot's and other names stay", () => {
  const home = tmp()
  const shm = join(home, 'shm')
  mkdirSync(shm)
  for (const n of ['cib-me__app-13', 'cib-me__app-3x', 'other-3']) mkdirSync(join(shm, n))
  const d = slot(home, 3, 'mkdir -p "$CIB_SHM_DIR/cib-me__app-$CIB_SLOT" && echo held > "$CIB_SHM_DIR/cib-me__app-$CIB_SLOT/state"; ls "$CIB_SHM_DIR"\n')
  const env = { ...process.env, HOME: home, CIB_SLOT: '3', CIB_SHM_DIR: shm }
  const r = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  // the run saw its scratch; after the run it is gone, and nothing else is
  assert.match(r.stdout, /^cib-me__app-3$/m)
  assert.equal(existsSync(join(shm, 'cib-me__app-3')), false)
  for (const n of ['cib-me__app-13', 'cib-me__app-3x', 'other-3']) assert.ok(existsSync(join(shm, n)), n)
  // a --kill (no CIB_SLOT in its env: the slot is the wrapper's dir) clears it too
  mkdirSync(join(shm, 'cib-me__app-3'))
  assert.equal(spawnSync('bash', [join(d, 'cib-wrap.sh'), '--kill'], { env: { ...process.env, HOME: home, CIB_SHM_DIR: shm } }).status, 0)
  assert.equal(existsSync(join(shm, 'cib-me__app-3')), false)
  assert.ok(existsSync(join(shm, 'cib-me__app-13')))
})

test('a partial clone is not replaced while another slot runs on a packed box: CIB_UNITS alone (pin: false) counts as packed', () => {
  const home = tmp()
  const src = join(home, 'src')
  spawnSync('git', ['init', '-q', src])
  spawnSync('git', ['-C', src, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'a'])
  spawnSync('git', ['-C', src, 'update-ref', 'refs/cib/seed', 'HEAD'])
  const clone = join(home, 'cib', 'repos', 'me__app')
  const partial = () => {
    spawnSync('git', ['init', '-q', clone])
    spawnSync('git', ['-C', clone, 'config', 'remote.origin.promisor', 'true'])
  }
  partial()
  // slot 0 is running: its run.pid holds a live process group
  const s0 = slot(home, 0, 'exit 0\n')
  const busy = spawn('setsid', ['sleep', '30'], { stdio: 'ignore', detached: false })
  writeFileSync(join(s0, 'run.pid'), String(busy.pid))
  try {
    const d = slot(home, 1, 'echo ran\n')
    const seed = () => {
      const b = join(home, `seed-${Math.random()}.bundle`)
      spawnSync('git', ['-C', src, 'bundle', 'create', b, 'refs/cib/seed'])
      return b
    }
    const env = (extra: Record<string, string>) => ({ ...process.env, HOME: home, CIB_SLOT: '1', CIB_REPO: 'me/app', CIB_BASE: '', CIB_SEED: seed(), ...extra })
    const unpinned = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: env({ CIB_UNITS: '2', CIB_CPUS: '4' }) })
    assert.equal(unpinned.status, 90, unpinned.stdout + unpinned.stderr)
    assert.match(unpinned.stdout, /must be replaced, but .*cib\/0 is running on it/)
    assert.ok(existsSync(join(clone, '.git')), 'the clone slot 0 uses is still there')
    // not packed (no share): one shard per box, so the clone is replaced
    const alone = spawnSync('bash', [join(d, 'cib-wrap.sh'), 'sha1'], { encoding: 'utf8', env: env({}) })
    assert.equal(alone.status, 0, alone.stdout + alone.stderr)
    assert.match(alone.stdout, /replacing the partial clone/)
  } finally {
    busy.kill('SIGKILL')
  }
})

// ---- --stop (#99): a stop that acts only on a script that runs now

const wrapEnv = (home: string, x: Record<string, string> = {}) => ({ ...process.env, HOME: home, CIB_ATTEMPT: 'r1.a.1', ...x })
const stopIt = (d: string, home: string, attempt = 'r1.a.1') => spawnSync('bash', [join(d, 'cib-wrap.sh'), '--stop', attempt], { encoding: 'utf8', env: { ...process.env, HOME: home } }).stdout

test('--stop (#99): a running script is stopped, said so with its steal, and its attempt fenced; another attempt\'s stop changes nothing', async () => {
  const home = tmp()
  const d = slot(home, 0, 'head -c 50M /dev/zero | sha256sum >/dev/null; sleep 300\n')
  const w = spawn('bash', [join(d, 'cib-wrap.sh'), 's'], { stdio: 'ignore', env: wrapEnv(home) })
  const ended = new Promise<number | null>((r) => w.on('close', r))
  await until(() => hasPid(d) && existsSync(join(d, 'run.live.r1.a.1')), 'the script to run')
  const g = Number(readFileSync(join(d, 'run.pid'), 'utf8'))
  assert.equal(stopIt(d, home, 'r0.a.1'), 'cib-wrap: not running\n')
  assert.equal(alive(g), true)
  // a mark left by another attempt does not make the slot's run its own
  writeFileSync(join(d, 'run.live.r0.a.1'), '')
  assert.equal(stopIt(d, home, 'r0.a.1'), 'cib-wrap: not running\n')
  assert.equal(alive(g), true)
  spawnSync('bash', ['-c', 'head -c 50M /dev/zero | sha256sum >/dev/null'])
  assert.match(stopIt(d, home), /^cib-wrap: stopped\ncib-wrap: cpu steal /)
  await ended
  assert.equal(alive(g), false)
  assert.match(readFileSync(join(d, 'fenced'), 'utf8'), /^r1\.a\.1$/m)
  assert.equal(existsSync(join(d, 'run.live.r1.a.1')), false)
})

test('--stop (#99): the script has ended and the wrapper still works: nothing changes (its token stays for the tree check), and its exit code counts', async () => {
  const home = tmp()
  const d = slot(home, 0, `touch "${home}/slow"; exit 3\n`)
  // the wrapper's first work after the script reads the ticks with awk: held there
  const bin = join(home, 'bin')
  mkdirSync(bin)
  const awk = spawnSync('bash', ['-c', 'command -v awk'], { encoding: 'utf8' }).stdout.trim()
  writeFileSync(join(bin, 'awk'), `#!/bin/bash\nif [ -e "${home}/slow" ]; then touch "${home}/held"; while [ ! -e "${home}/go" ]; do sleep 0.05; done; fi\nexec ${awk} "$@"\n`, { mode: 0o755 })
  const w = spawn('bash', [join(d, 'cib-wrap.sh'), 's'], { stdio: 'ignore', env: wrapEnv(home, { PATH: `${bin}:${process.env.PATH}` }) })
  const ended = new Promise<number | null>((r) => w.on('close', r))
  await until(() => existsSync(join(home, 'held')) && !existsSync(join(d, 'run.live.r1.a.1')), 'the script to end')
  assert.equal(stopIt(d, home), 'cib-wrap: not running\n')
  assert.equal(existsSync(join(d, 'run.tok')), true)
  assert.equal(existsSync(join(d, 'fenced')), false)
  // the next run's mark, made while this wrapper still ends, is not this wrapper's to remove
  writeFileSync(join(d, 'run.live.r2.a.1'), '')
  spawnSync('rm', ['-f', join(d, 'run.tok')])
  writeFileSync(join(home, 'go'), '')
  assert.equal(await ended, 3)
  assert.equal(existsSync(join(d, 'run.live.r2.a.1')), true)
})

test('--stop (#99): an attempt that did not start its script yet (a long seed) is not fenced: it goes on', async () => {
  const home = tmp()
  const d = slot(home, 0, 'exit 0\n')
  mkdirSync(join(home, 'cib', 'repos'), { recursive: true })
  // the clone's lock is held: the wrapper waits in its seed
  const lock = spawn('flock', [join(home, 'cib', 'repos', 'me__app.lock'), 'bash', '-c', `touch "${home}/locked"; while [ ! -e "${home}/go" ]; do sleep 0.05; done`], { stdio: 'ignore' })
  await until(() => existsSync(join(home, 'locked')), 'the lock')
  const w = spawn('bash', [join(d, 'cib-wrap.sh'), 's'], { stdio: 'ignore', env: wrapEnv(home, { CIB_REPO: 'me/app', CIB_DEFAULT_BRANCH: 'main', CIB_SLOT: '0' }) })
  const ended = new Promise<number | null>((r) => w.on('close', r))
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(existsSync(join(d, 'run.live.r1.a.1')), false)
  assert.equal(stopIt(d, home), 'cib-wrap: not running\n')
  writeFileSync(join(home, 'go'), '')
  assert.equal(await ended, 0, 'not 97: the attempt was not fenced')
  lock.kill()
})
