// An ssh-only machine end to end (#72, PR 1b): a real server process (`server run`) with Boat off by its config, one
// fake ssh host, and a `boat` and a `gh` on its PATH that record any call. The real CLI runs a suite there, holds a
// run (its remote script waits on a file; no sleep in the test), reads its status, logs and cancel. Then a machine
// with no `boat.enabled` (auto) whose boat CLI fails: one start call, Boat off, runs on the host. Never the live
// server, the real config, boat, gh or ssh.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFailBoatBin, writeFailGhBin } from '../fail-boat.ts'
import { makeFakeSsh } from '../fake-ssh.ts'
import { makeOrigin, tmp } from '../harness.ts'

const BIN = join(import.meta.dirname, '..', '..', 'bin', 'test-broker')

// the remote script: as ssh.test.ts's, with `hold <file>`: the shard runs until <file> exists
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
echo "running $2"
case "$2" in
  hold) while [ ! -e "$3" ] && [ -d "\${3%/*}" ]; do sleep 0.05; done ;;
esac
exit 0
`

type Env = Record<string, string>

/** polls an async condition (each poll is a CLI call) */
async function until(cond: () => Promise<boolean>, what: string, maxMs: number): Promise<void> {
  const t0 = Date.now()
  while (!(await cond())) {
    if (Date.now() - t0 > maxMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

function cli(args: string[], env: Env, cwd?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(BIN, args, { env: { ...process.env, NO_COLOR: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'], ...(cwd ? { cwd } : {}) })
    p.stdin.end()
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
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

/** a temp machine: the tripwires, a fake ssh host h1, a repo with a remote suite, the config, the server's env */
function machine(boat: object) {
  const root = tmp('tb-sshsrv-')
  const bins = join(root, 'bin')
  const boatBin = writeFailBoatBin(bins)
  writeFailGhBin(bins)
  const ssh = makeFakeSsh(join(root, 'ssh'))
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(ssh.root, 'hostbin', 'git'), `#!/usr/bin/env bash\nGIT_ALLOW_PROTOCOL=file exec ${realGit} "$@"\n`)
  chmodSync(join(ssh.root, 'hostbin', 'git'), 0o755)
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  const release = join(root, 'release')
  const never = join(root, 'never')
  mkdirSync(join(work, '.test-broker'))
  writeFileSync(join(work, '.test-broker', 'remote.sh'), REMOTE)
  const suite = (args: string[]) => ({ local: { cpus: 1 }, remote: { shards: [{ name: 'a', units: 1, args }] } })
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify({ remote: { remoteScript: '.test-broker/remote.sh' }, suites: { one: suite(['ok']), hold: suite(['hold', release]), stuck: suite(['hold', never]), big: { local: { cpus: 1 }, remote: { shards: [{ name: 'big', units: 4, args: ['ok'] }] } } } }))
  execFileSync('git', ['-C', work, 'add', '-A'])
  execFileSync('git', ['-C', work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'remote'])
  execFileSync('git', ['-C', work, 'push', '-q', 'origin', 'HEAD:main'])
  const env: Env = {
    XDG_CONFIG_HOME: join(root, 'config'), TEST_BROKER_STATE: join(root, 'state'), TEST_BROKER_SOCKET: join(root, 's.sock'), XDG_STATE_HOME: join(root, 'xstate'),
    PATH: `${bins}:${process.env.PATH}`,
  }
  mkdirSync(join(root, 'config', 'test-broker'), { recursive: true })
  const config = { boatBin, boat: { hostId: 'h1', speed: { probeCpuMb: 1, probeDiskMb: 1 }, ...boat }, ssh: { mode: 'on', minFreeGb: 0, sshBin: ssh.ssh, scpBin: ssh.scp, hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, slots: 2 }] } }
  writeFileSync(join(root, 'config', 'test-broker', 'config.json'), JSON.stringify(config))
  const calls = (name: 'boat' | 'gh') => (existsSync(join(bins, `${name}-calls.log`)) ? readFileSync(join(bins, `${name}-calls.log`), 'utf8') : null)
  return { root, env, work, ssh, release, calls }
}

async function serve(m: ReturnType<typeof machine>) {
  const p = spawn(BIN, ['server', 'run'], { env: { ...process.env, NO_COLOR: '1', ...m.env }, stdio: ['ignore', 'pipe', 'pipe'] })
  await stderrUntil(p, /test-brokerd listening on .*\n/)
  return {
    p,
    stop: async () => {
      const exit = new Promise<number | null>((res) => p.once('exit', (c) => res(c)))
      p.kill('SIGTERM')
      return exit
    },
  }
}

const runs = async (m: ReturnType<typeof machine>) => JSON.parse((await cli(['status', '--json'], m.env)).out).boat.runs as { id: string; done: boolean; where: unknown; shards: { box: string; kind?: string }[] }[]

test('ssh only, Boat off by the config: runs on the host, a held run (status, logs, cancel), box commands; no boat call, no gh call', async () => {
  const m = machine({ enabled: false })
  const srv = await serve(m)
  try {
    // hello and status
    let r = await cli(['server', 'status', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    const h = JSON.parse(r.out)
    assert.deepEqual([h.boat, h.boatSetting, h.boatCause, h.boatWhy, h.ssh, h.sshHosts], ['off', 'off', 'config', 'boat.enabled is false', 'on', 1])
    // a run: on the host, the answer says boatOff
    r = await cli(['run', '--json', 'one', '--', 'false'], m.env, m.work)
    assert.equal(r.code, 0, r.out + r.err)
    const answer = JSON.parse(r.out.split('\n')[0])
    assert.equal(answer.decision, 'boat')
    assert.equal(answer.boat.boatOff, true)
    assert.match(r.out, /\[a\] on=h1 slot=\d/)
    assert.match(r.out, /PASS a +ssh +\d+s +ssh:h1 slot \d/)
    assert.match(r.out, /RESULT: PASS/)
    // a shard no host holds: the peek says none; a run goes here, and the why says so
    r = await cli(['ask', '--json', 'big'], m.env, m.work)
    assert.deepEqual(JSON.parse(r.out).peek.boat.shards.map((x: { how: string }) => x.how), ['none'])
    // --force-load: the run here must not depend on this machine's real load (a busy dev box answers busy, 75)
    r = await cli(['run', '--json', '--force-load', 'big', '--', 'true'], m.env, m.work)
    assert.equal(r.code, 0, r.out + r.err)
    const here = JSON.parse(r.out.split('\n')[0])
    assert.equal(here.decision, 'local')
    assert.equal(here.boatWhy, 'ssh: no host holds big (4 unit(s), 16384 MB); Boat is off on this machine')
    // a peek that fits: the shard on ssh, boatOff and sshMode
    r = await cli(['ask', '--json', 'one'], m.env, m.work)
    const pk = JSON.parse(r.out).peek.boat
    assert.deepEqual([pk.shards.map((s: { how: string }) => s.how), pk.boatOff, pk.sshMode], [['ssh'], 'boat.enabled is false', 'on'])
    // box commands on the host
    r = await cli(['box', 'list', '--json'], m.env)
    assert.equal(r.code, 0, r.err)
    const bl = JSON.parse(r.out)
    assert.deepEqual([bl.boxes.map((b: { name: string }) => b.name), bl.hiddenBoatRows], [['ssh-h1'], 0])
    for (const c of [['box', 'show', 'h1'], ['box', 'pause', 'h1'], ['box', 'resume', 'h1'], ['box', 'reset', 'h1']]) {
      r = await cli(c, m.env)
      assert.equal(r.code, 0, `${c.join(' ')}: ${r.err}`)
    }
    // a held run: on the host until the test lets it go; status, logs, cancel
    const stuck = spawn(BIN, ['run', 'stuck', '--', 'false'], { cwd: m.work, env: { ...process.env, NO_COLOR: '1', ...m.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const stuckExit = new Promise<number | null>((res) => stuck.once('exit', (c) => res(c)))
    let live: Awaited<ReturnType<typeof runs>>[number] | undefined
    await until(async () => !!(live = (await runs(m)).find((x) => !x.done)), 'the held run in status', 60_000)
    assert.deepEqual(live!.shards.map((s) => [s.box, s.kind]), [['ssh-h1', 'ssh']])
    await until(async () => /running hold/.test((await cli(['logs', live!.id], m.env)).out), 'the shard to run', 60_000)
    r = await cli(['status'], m.env)
    assert.match(r.out, new RegExp(`${live!.id}`))
    r = await cli(['cancel', live!.id], m.env)
    assert.equal(r.code, 0, r.err)
    assert.notEqual(await stuckExit, 0)
    // a second held run, let go by the file: exit 0
    const held = spawn(BIN, ['run', 'hold', '--', 'false'], { cwd: m.work, env: { ...process.env, NO_COLOR: '1', ...m.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const heldExit = new Promise<number | null>((res) => held.once('exit', (c) => res(c)))
    await until(async () => (await runs(m)).some((x) => !x.done), 'the second held run', 60_000)
    writeFileSync(m.release, '')
    assert.equal(await heldExit, 0)
    // a reload: a host's cpus apply live
    const cf = join(m.root, 'config', 'test-broker', 'config.json')
    const doc = JSON.parse(readFileSync(cf, 'utf8'))
    doc.ssh.hosts[0].cpus = 6
    writeFileSync(cf, JSON.stringify(doc))
    r = await cli(['server', 'reload', '--json'], m.env)
    assert.deepEqual(JSON.parse(r.out), { ok: true, changes: ['ssh host h1: cpus 4 → 6'], restartNeeded: [], errors: [] })
  } finally {
    assert.equal(await srv.stop(), 0)
  }
  assert.equal(m.calls('boat'), null, 'no boat call')
  assert.equal(m.calls('gh'), null, 'no gh call')
})

test('ssh only, boat.enabled unset (auto) with a boat CLI that fails: one start call, Boat off (failed), runs on the host', async () => {
  const m = machine({})
  const srv = await serve(m)
  try {
    const h = JSON.parse((await cli(['server', 'status', '--json'], m.env)).out)
    assert.deepEqual([h.boat, h.boatSetting, h.boatCause, h.ssh], ['off', 'auto', 'failed', 'on'])
    assert.match(h.boatWhy, /^the boat CLI \(.*\/boat\) failed: /)
    const r = await cli(['run', 'one', '--', 'false'], m.env, m.work)
    assert.equal(r.code, 0, r.out + r.err)
    assert.match(r.out, /PASS a +ssh +\d+s +ssh:h1 slot \d/)
  } finally {
    assert.equal(await srv.stop(), 0)
  }
  assert.equal(m.calls('boat'), 'limits --json\n', 'the one start call')
  assert.equal(m.calls('gh'), null)
})
