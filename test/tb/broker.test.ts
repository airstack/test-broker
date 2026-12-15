// test-brokerd in-process on a temp socket; the real CLI (bin/test-broker) as a subprocess in a temp git repo.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { availableParallelism } from 'node:os'
import { createConnection } from 'node:net'
import { Broker } from '../../src/tb/broker.ts'
import { BrokerServer } from '../../src/tb/server.ts'
import { askExit, EXIT_BUSY, parseTtl } from '../../src/tb/cli.ts'
import type { Answer } from '../../src/tb/broker.ts'
import { MACHINE_DEFAULTS } from '../../src/tb/machine-config.ts'
import { NOT_SET_UP } from '../../src/tb/providers.ts'
import { RunsDb } from '../../src/tb/runs-db.ts'
import { makeOrigin, tmp, until } from '../harness.ts'

const BIN = join(import.meta.dirname, '..', '..', 'bin', 'test-broker')

function setup(o: { load1?: number; nproc?: number; suites?: Record<string, unknown> } = {}) {
  const root = tmp('tb-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify({ suites: o.suites ?? { unit: { local: { cpus: 4, minCpus: 2, locks: ['db'] } }, lint: { local: { cpus: 1 } } } }))
  const box = { nproc: o.nproc ?? 8, load1: o.load1 ?? 0, memAvailGb: 16 }
  const logs: string[] = []
  const broker = new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, 'state'), box: () => box, repoOf: async () => 'me/app', log: (m) => logs.push(m) })
  const server = new BrokerServer(broker, null, (m) => logs.push(m))
  const sock = join(root, 'tb.sock')
  return { root, work, box, broker, server, sock, logs }
}

function cli(cwd: string, sock: string, args: string[]): { done: Promise<{ code: number; out: string; err: string }>; pid: number } {
  const p = spawn(BIN, args, { cwd, env: { ...process.env, TEST_BROKER_SOCKET: sock } })
  let out = ''
  let err = ''
  p.stdout.on('data', (d) => (out += d))
  p.stderr.on('data', (d) => (err += d))
  return { pid: p.pid!, done: new Promise((resolve) => p.on('close', (code) => resolve({ code: code ?? -1, out, err }))) }
}

test('run: local answer runs the command with TEST_BROKER_CPUS and ends the lease', async () => {
  const t = setup()
  await t.server.listen(t.sock)
  try {
    const r = await cli(t.work, t.sock, ['run', 'unit', '--', 'sh', '-c', 'echo cpus=$TEST_BROKER_CPUS; exit 3']).done
    assert.equal(r.code, 3)
    assert.match(r.out, /cpus=4/)
    assert.match(r.err, /running here with 4 CPU\(s\)/)
    assert.equal(t.broker.activeLeases().length, 0)
  } finally {
    await t.server.close()
  }
})

test('run: a lock held by another run is busy (exit 75, the holder named); it frees when that run ends', async () => {
  const t = setup()
  await t.server.listen(t.sock)
  try {
    const marker = join(t.root, 'go')
    const first = cli(t.work, t.sock, ['run', 'unit', '--', 'sh', '-c', `while [ ! -e ${marker} ]; do sleep 0.05; done`])
    await until(() => t.broker.activeLeases().length === 1, 'the first lease')
    const second = await cli(t.work, t.sock, ['run', 'unit', '--json', '--', 'true']).done
    assert.equal(second.code, 75)
    const a = JSON.parse(second.out.split('\n')[0])
    assert.equal(a.decision, 'busy')
    assert.equal(a.busy.reasons[0].kind, 'lock')
    assert.match(a.busy.reasons[0].holder, /^me\/app .* \(unit, pid \d+\)$/)
    assert.match(second.err, /busy — not started/)
    // another suite without the lock still runs
    assert.equal((await cli(t.work, t.sock, ['run', 'lint', '--', 'true']).done).code, 0)
    writeFileSync(marker, '')
    assert.equal((await first.done).code, 0)
    assert.equal(t.broker.activeLeases().length, 0)
    assert.equal((await cli(t.work, t.sock, ['run', 'unit', '--', 'true']).done).code, 0)
  } finally {
    await t.server.close()
  }
})

test('run: a killed caller frees its lease (the connection closes)', async () => {
  const t = setup()
  await t.server.listen(t.sock)
  try {
    const first = cli(t.work, t.sock, ['run', 'unit', '--', 'sleep', '30'])
    await until(() => t.broker.activeLeases().length === 1, 'the lease')
    process.kill(first.pid, 'SIGKILL')
    await first.done
    await until(() => t.broker.activeLeases().length === 0, 'the lease to end')
  } finally {
    await t.server.close()
  }
})

test('run: load below minCpus is busy; --force-load runs anyway', async () => {
  const t = setup({ load1: 7.5 })
  await t.server.listen(t.sock)
  try {
    const r = await cli(t.work, t.sock, ['run', 'unit', '--', 'true']).done
    assert.equal(r.code, 75)
    assert.match(r.err, /load: 0 CPU\(s\) free, the suite needs at least 2/)
    assert.equal((await cli(t.work, t.sock, ['run', 'unit', '--force-load', '--', 'true']).done).code, 0)
  } finally {
    await t.server.close()
  }
})

test('run: two runs share the CPU budget before load1 shows them', async () => {
  const t = setup({ nproc: 6 })
  await t.server.listen(t.sock)
  try {
    const marker = join(t.root, 'go')
    const wait = ['sh', '-c', `echo cpus=$TEST_BROKER_CPUS; while [ ! -e ${marker} ]; do sleep 0.05; done`]
    // unit: 4 CPUs of 6; a second unit run (minCpus 2) gets the last 2 — if not for the lock; use lint-like suites
    t.broker.cfg.budgetFactor = 1
    const a = cli(t.work, t.sock, ['run', 'lint', '--', ...wait])
    await until(() => t.broker.activeLeases().length === 1, 'lease 1')
    const b = cli(t.work, t.sock, ['run', 'unit', '--', ...wait])
    await until(() => t.broker.activeLeases().length === 2, 'lease 2')
    assert.deepEqual(t.broker.activeLeases().map((l) => l.cpus), [1, 4])
    const c = await cli(t.work, t.sock, ['run', 'lint', '--', 'true']).done
    assert.equal(c.code, 0) // 1 CPU left
    writeFileSync(marker, '')
    await Promise.all([a.done, b.done])
  } finally {
    await t.server.close()
  }
})

test('run fails open: no daemon, or no config → the command runs directly', async () => {
  const t = setup()
  const r = await cli(t.work, t.sock, ['run', 'unit', '--', 'sh', '-c', 'echo direct; echo "[$TEST_BROKER_CPUS]"']).done
  assert.equal(r.code, 0)
  assert.match(r.out, /direct\n\[\]/)
  assert.match(r.err, /test-brokerd is not running .* running the command directly/)
  await t.server.listen(t.sock)
  try {
    const other = tmp('tb-norepo-')
    const { work } = makeOrigin(join(other, 'o'), 'me/other')
    const r2 = await cli(work, t.sock, ['run', 'unit', '--', 'true']).done
    assert.equal(r2.code, 0)
    assert.match(r2.err, /\.test-broker\.json: not found .* running the command directly/)
    const r3 = await cli(t.work, t.sock, ['run', 'nope', '--', 'true']).done
    assert.equal(r3.code, 0)
    assert.match(r3.err, /no suite "nope"/)
  } finally {
    await t.server.close()
  }
})

test('ask is a peek: no lease; status lists leases', async () => {
  const t = setup()
  await t.server.listen(t.sock)
  try {
    const r = await cli(t.work, t.sock, ['ask', 'unit', '--json']).done
    assert.equal(r.code, 0)
    assert.equal(JSON.parse(r.out).decision, 'local')
    assert.equal(t.broker.activeLeases().length, 0)
    const s = await cli(t.work, t.sock, ['status', '--json']).done
    assert.equal(JSON.parse(s.out).box.nproc, 8)
  } finally {
    await t.server.close()
  }
})

test('status: a lease shows its runs.db row, its branch, where it runs, and the Boat run it falls back from (#41)', async () => {
  const root = tmp('tb-leaseview-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify({ suites: { unit: { local: { cpus: 2 } } } }))
  const usage = new RunsDb(':memory:')
  const broker = new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', log: () => {}, usage })
  const a = await broker.ask({ root: work, suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  const b = await broker.ask({ root: work, suite: 'unit', flags: { here: true, fallbackOf: 'tb-007-abcde', allowLocal: true }, pid: 2, args: [] }, 'c2')
  assert.equal(a.decision, 'local')
  assert.equal(b.decision, 'local')
  await until(() => broker.leaseViews().every((l) => l.branch), 'the branches')
  const [x, y] = broker.leaseViews()
  const rows = usage.runsSince(0)
  assert.equal(x.runId, rows.find((r) => r.id.startsWith(`${x.id}-`))!.id)
  assert.equal(x.where.kind, 'local')
  assert.ok(x.where.kind === 'local' && x.where.host.length > 0 && !x.where.host.includes('.'))
  assert.equal(x.fallbackOf, undefined)
  assert.equal(y.fallbackOf, 'tb-007-abcde')
  assert.ok(y.runId && y.runId !== x.runId)
  // the lease's own fields stay as they were: only additions
  assert.deepEqual(Object.keys(broker.activeLeases()[0]).slice(0, 9), ['id', 'repo', 'root', 'suite', 'pid', 'cpus', 'locks', 'since', 'owner'])
  broker.release('c1')
  broker.release('c2')
  assert.equal(broker.leaseViews().length, 0)
})

test('listen refuses a socket another daemon answers on, and replaces a dead one', async () => {
  const t = setup()
  await t.server.listen(t.sock)
  const other = new BrokerServer(t.broker, null, () => {})
  await assert.rejects(other.listen(t.sock), /another test-brokerd/)
  await t.server.close()
  mkdirSync(join(t.root, 'x'), { recursive: true })
  await other.listen(t.sock)
  await new Promise<void>((resolve, reject) => createConnection(t.sock).once('connect', function (this: import('node:net').Socket) {
    this.destroy()
    resolve()
  }).once('error', reject))
  await other.close()
})

test('a caller that goes away during the ask leaves no lease; a slow daemon makes run fail open', async () => {
  const root = tmp('tb-slow-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify({ suites: { unit: { local: { cpus: 1, locks: ['db'] } } } }))
  let open!: () => void
  let gate = new Promise<void>((r) => (open = r))
  const broker = new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => (await gate, 'me/app'), log: () => {} })
  const server = new BrokerServer(broker, null, () => {})
  const sock = join(root, 'tb.sock')
  await server.listen(sock)
  try {
    const p = spawn(BIN, ['run', 'unit', '--', 'sh', '-c', 'echo direct=$TEST_BROKER_CPUS'], { cwd: work, env: { ...process.env, TEST_BROKER_SOCKET: sock, TEST_BROKER_ANSWER_MS: '300' } })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    const code = await new Promise((r) => p.on('close', r))
    assert.equal(code, 0)
    // the daemon is up, so the direct run gets a capped share, not the whole machine
    const cpus = Math.max(1, Math.floor(availableParallelism() / 4))
    assert.match(err, new RegExp(`no answer from test-brokerd within 0.3s; running the command directly with TEST_BROKER_CPUS=${cpus}`))
    assert.match(out, new RegExp(`direct=${cpus}\\n`))
    open()
    gate = Promise.resolve()
    // the ask finishes after the caller left: its lease must not stay
    await until(() => broker.activeLeases().length === 0, 'no lease')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(broker.activeLeases().length, 0)
  } finally {
    await server.close()
  }
})

test('a slow answer: run says it is waiting, then takes the answer (no direct run)', async () => {
  const root = tmp('tb-slowok-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify({ suites: { unit: { local: { cpus: 1 } } } }))
  const broker = new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => (await new Promise((r) => setTimeout(r, 600)), 'me/app'), log: () => {} })
  const server = new BrokerServer(broker, null, () => {})
  const sock = join(root, 'tb.sock')
  await server.listen(sock)
  try {
    const p = spawn(BIN, ['run', 'unit', '--', 'sh', '-c', 'echo cpus=$TEST_BROKER_CPUS lease=$TEST_BROKER_LEASE'], { cwd: work, env: { ...process.env, TEST_BROKER_SOCKET: sock, TEST_BROKER_ANSWER_MS: '5000', TEST_BROKER_SLOW_MS: '200' } })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    const code = await new Promise((r) => p.on('close', r))
    assert.equal(code, 0)
    assert.match(err, /has not answered in 0.2s; waiting up to 5s/)
    assert.doesNotMatch(err, /running the command directly/)
    assert.match(out, /cpus=1 lease=L-/)
  } finally {
    await server.close()
  }
})

test('hint: the daemon takes it and hands it to the Boat side; no daemon or no repo: exit 0, nothing said', async () => {
  const t = setup()
  writeFileSync(join(t.work, '.test-broker.json'), JSON.stringify({ remote: { remoteScript: 'r.sh' }, suites: { unit: { local: { cpus: 1 }, remote: { shards: [{ name: 'u', args: [] }] } } } }))
  const got: unknown[] = []
  t.broker.setBoat({ tryRun: async () => ({ why: 'no' }), hint: (o) => got.push({ root: o.root, repo: o.repo, ttlMs: o.ttlMs, gone: o.gone }) })
  // no daemon yet: still 0
  const none = await cli(t.work, t.sock, ['hint', '--worktree', t.work]).done
  assert.deepEqual([none.code, none.out, none.err], [0, '', ''])
  await t.server.listen(t.sock)
  const r = await cli(t.root, t.sock, ['hint', '--worktree', join(t.work, '.'), '--ttl', '2h']).done
  assert.equal(r.code, 0, r.err)
  await until(() => got.length === 1, 'the hint')
  assert.deepEqual(got[0], { root: t.work, repo: 'me/app', ttlMs: 120 * 60_000, gone: undefined })
  assert.equal((await cli(t.root, t.sock, ['hint', '--worktree', '/no/such/tree', '--gone']).done).code, 0)
  await until(() => got.length === 2, 'the gone hint')
  assert.deepEqual(got[1], { root: '/no/such/tree', repo: undefined, ttlMs: undefined, gone: true })
  // not a git worktree: nothing sent
  assert.equal((await cli(t.root, t.sock, ['hint', '--worktree', t.root]).done).code, 0)
  assert.equal((await cli(t.root, t.sock, ['hint', '--ttl', 'soon']).done).code, 2)
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(got.length, 2)
  await t.server.close()
})

test('ask exit code: busy here but Boat would run every shard now is 0; Boat cannot (or no peek): 75', () => {
  const box = { nproc: 8, load1: 8, leasedCpus: 0, freeCpus: 0, memAvailGb: 1 }
  const busy = (shards: { how: string }[] | null) => ({ decision: 'busy', busy: { reasons: [], retryAfterSec: 30 }, box, peek: { boat: shards ? { shards, pool: {}, budget: null } : null, steer: [] } }) as unknown as Answer
  assert.equal(askExit(busy([{ how: 'shared' }, { how: 'resume' }])), 0)
  assert.equal(askExit(busy([{ how: 'wait' }, { how: 'none' }])), EXIT_BUSY)
  assert.equal(askExit(busy(null)), EXIT_BUSY)
  assert.equal(askExit({ decision: 'local', local: { lease: 'peek', cpus: 2, locks: [] }, box }), 0)
  assert.equal(askExit({ decision: 'error', error: 'x' }), 2)
  assert.equal(parseTtl('90s'), 1.5)
  assert.equal(parseTtl('45'), 45)
  assert.equal(parseTtl('25h'), null)
})

test('daemon log file: every line also goes to the file; it rotates at 10 MB, 3 kept', async () => {
  const { serverLog, setServerLogFile } = await import('../../src/tb/server.ts')
  const { mkdtempSync, readFileSync, writeFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'tb-log-'))
  const f = join(dir, 'test-brokerd.log')
  const err = process.stderr.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    setServerLogFile(f)
    serverLog('one')
    assert.match(readFileSync(f, 'utf8'), /Z one\n$/)
    writeFileSync(f, 'x'.repeat(10 * 1024 * 1024 + 1))
    setServerLogFile(f)
    serverLog('two')
    assert.ok(existsSync(`${f}.1`))
    assert.match(readFileSync(f, 'utf8'), /^\S+ two\n$/)
  } finally {
    setServerLogFile(null)
    process.stderr.write = err
  }
})

// ---- a remote side with Boat off (#72, spec 2026-12-remote-providers §2.5, §3.2, §3.3)

/** one request on the socket; the reply lines until `end` says the reply is whole */
async function ask1(sock: string, req: object, end: (m: { t: string }) => boolean = () => true): Promise<{ t: string; [k: string]: unknown }[]> {
  return new Promise((resolve, reject) => {
    const c = createConnection(sock)
    const got: { t: string }[] = []
    let buf = ''
    c.setEncoding('utf8')
    c.on('connect', () => c.write(`${JSON.stringify(req)}\n`))
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        got.push(m)
        if (end(m)) {
          c.destroy()
          return resolve(got as { t: string; [k: string]: unknown }[])
        }
      }
    })
    c.on('error', reject)
  })
}

test('Boat off: the budget check does not steer (Boat data only), and the boat answer says boatOff; Boat on: the budget advises, no boatOff', async () => {
  const root = tmp('tb-boatoff-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  writeFileSync(join(work, '.test-broker.json'), JSON.stringify({ remote: { remoteScript: 'r.sh' }, suites: { e2e: { heavy: true, local: { cpus: 1 }, remote: { shards: [{ name: 'a', args: [] }] } } } }))
  // a plan with almost no hours left, and a Boat box busy since the day began: the budget is spent, every heavy run is
  // advised (at any time of day)
  const now = Date.now()
  const usage = new RunsDb(':memory:')
  usage.plan({ t: now - 60_000, hoursLeft: 0.001, periodEnd: now + 10 * 86_400_000, last24hHours: null, startsUsed: null, active: null })
  usage.boxEvent({ t: Math.floor(now / 86_400_000) * 86_400_000 - 1, box: 'b', size: 'xlarge', state: 'busy', repo: 'me/app' })
  const tries: string[] = []
  const side = (boatOn: boolean | undefined) => ({ ...(boatOn === undefined ? {} : { boatOn }), tryRun: async () => (tries.push('try'), { run: 'tb-1', shards: 1 }) })
  const mk = (boatOn: boolean | undefined, mode: 'advise' | 'off' = 'advise') => {
    const cfg = structuredClone(MACHINE_DEFAULTS)
    cfg.steer.mode = mode
    cfg.steer.checks = { budget: 'advise', sameTree: 'off', sameCode: 'off' }
    cfg.steer.softAt = 0.1
    return new Broker({ cfg, stateDir: join(root, `state-${boatOn}-${mode}`), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', log: () => {}, usage, boat: side(boatOn) })
  }
  const req = { root: work, suite: 'e2e', flags: {}, pid: 1, args: [] }
  // Boat on, and a side that does not say (an older double): advised by the budget, no run
  for (const on of [true, undefined]) {
    const a = await mk(on).ask(req, 'c1')
    assert.equal(a.decision, 'advise', JSON.stringify(a))
    assert.ok(a.decision === 'advise' && a.advise.checks.includes('budget'))
  }
  assert.deepEqual(tries, [])
  // Boat off: the budget is not judged; the run starts, and the answer says it is on ssh hosts
  const off = await mk(false).ask(req, 'c1')
  assert.deepEqual(off.decision === 'boat' && off.boat, { run: 'tb-1', shards: 1, follow: 'test-broker logs tb-1 -f', boatOff: true })
  // Boat on with steering off: the answer has no boatOff (as before #72)
  const on = await mk(true, 'off').ask(req, 'c1')
  assert.deepEqual(on.decision === 'boat' && on.boat, { run: 'tb-1', shards: 1, follow: 'test-broker logs tb-1 -f' })
})

test('status and the remote ops: providers at the top level (also with boat null); no provider: the old answers; a run still answers logs and cancel', async () => {
  const t = setup()
  const prov = (sshOn: boolean) => ({ boat: { on: false, setting: 'off' as const, why: 'boat.enabled is false', cause: 'config' as const, keptRows: 0 }, ssh: { on: sshOn, mode: sshOn ? ('on' as const) : ('off' as const), hosts: sshOn ? 1 : 0 } })
  let sshOn = false
  const live = new Set(['tb-run-1'])
  const runs = {
    hasProviders: () => sshOn,
    providers: () => prov(sshOn),
    status: () => ({ boxes: [], runs: [] }),
    follow: (run: string, fn: (e: { t: 'log'; shard: string; data: string }) => void) => (live.has(run) ? (fn({ t: 'log', shard: 'a', data: 'hi\n' }), () => {}) : null),
    cancel: (run: string) => live.delete(run),
    readLog: () => null,
    resetQuarantine: () => 0,
    ownerGone: () => {},
    boxesView: () => ({ speed: {}, retiredToday: 0, boxes: [], hiddenBoatRows: 2 }),
    drainBox: () => ({ box: 'x', state: 'idle', deleted: false }),
    undrainBox: () => ({ box: 'x', was: null }),
    probeBox: async () => ({ box: 'x' }),
    pauseBox: () => ({ box: 'x' }),
    resumeBox: () => ({ box: 'x' }),
    resetBox: () => ({ box: 'x' }),
    boxDetail: () => ({ box: 'x' }),
  }
  const server = new BrokerServer(t.broker, runs, () => {})
  await server.listen(t.sock)
  try {
    // no provider: boat null, providers still there (last: the reply's old fields keep their order)
    let [st] = await ask1(t.sock, { op: 'status' })
    assert.equal(st.boat, null)
    assert.deepEqual(st.providers, prov(false))
    assert.deepEqual(Object.keys(st), ['t', 'box', 'leases', 'boat', 'server', 'providers'])
    // the old error for every box op, and for a run there is not
    for (const req of [{ op: 'boxes' }, { op: 'reset' }, { op: 'drain', box: 'x' }, { op: 'undrain', box: 'x' }, { op: 'probe', box: 'x' }, { op: 'pause', box: 'x' }, { op: 'resume', box: 'x' }, { op: 'resetBox', box: 'x' }, { op: 'box', box: 'x' }, { op: 'logs', run: 'nope' }, { op: 'cancel', run: 'nope' }])
      assert.deepEqual(await ask1(t.sock, req), [{ t: 'error', error: NOT_SET_UP }], JSON.stringify(req))
    // a run that started before a reload took the last host away: its logs, its cancel
    const lg = await ask1(t.sock, { op: 'logs', run: 'tb-run-1' }, (m) => m.t === 'end')
    assert.deepEqual(lg.map((m) => m.t), ['run', 'end'])
    assert.deepEqual(await ask1(t.sock, { op: 'cancel', run: 'tb-run-1' }), [{ t: 'ok' }])
    // a host: the side answers
    sshOn = true
    ;[st] = await ask1(t.sock, { op: 'status' })
    assert.deepEqual([st.boat, st.providers], [{ boxes: [], runs: [] }, prov(true)])
    const [bx] = await ask1(t.sock, { op: 'boxes' })
    assert.equal(bx.hiddenBoatRows, 2)
    assert.deepEqual(await ask1(t.sock, { op: 'cancel', run: 'nope' }), [{ t: 'error', error: 'no running run nope' }])
    assert.deepEqual(await ask1(t.sock, { op: 'logs', run: 'nope' }), [{ t: 'error', error: 'no run nope' }])
  } finally {
    await server.close()
  }
  // a server with no remote side at all (older doubles): as before, no providers
  const bare = new BrokerServer(t.broker, null, () => {})
  await bare.listen(t.sock)
  try {
    const [st] = await ask1(t.sock, { op: 'status' })
    assert.deepEqual([st.boat, 'providers' in st], [null, false])
  } finally {
    await bare.close()
  }
})

test('broker: a repo config with the old key boat (#69) is a fatal error answer (run fails closed); other config errors are not', async () => {
  const root = tmp('tb-bk-')
  mkdirSync(join(root, 'w'), { recursive: true })
  const mk = (doc: unknown) => {
    writeFileSync(join(root, 'w', '.test-broker.json'), JSON.stringify(doc))
    return new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', log: () => {} })
  }
  const old = await mk({ boat: { remoteScript: 'r.sh' }, suites: { unit: { local: { cpus: 1 } } } }).ask({ root: join(root, 'w'), suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  assert.equal(old.decision, 'error')
  assert.equal((old as { fatal?: boolean }).fatal, true)
  assert.match((old as { error: string }).error, /"boat" is the old name of "remote"/)
  const other = await mk({ suites: { unit: { local: { cpus: 'x' } } } }).ask({ root: join(root, 'w'), suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  assert.equal(other.decision, 'error')
  assert.equal((other as { fatal?: boolean }).fatal, undefined, 'other config errors still fail open (the direct run)')
})

test('--here (#102): a run here with the reason --here, no remote try; `noBoat` from a client before v0.13.4 still keeps it here', async () => {
  const t = setup()
  writeFileSync(join(t.work, '.test-broker.json'), JSON.stringify({ remote: { remoteScript: 'r.sh' }, suites: { unit: { local: { cpus: 1 }, remote: { shards: [{ name: 'u', args: [] }] } } } }))
  let tries = 0
  t.broker.setBoat({ tryRun: async () => (tries++, { why: 'no' }) })
  for (const [i, flags] of [{ here: true }, { noBoat: true }].entries()) {
    const a = await t.broker.ask({ root: t.work, suite: 'unit', flags, pid: 1, args: [] }, `c${i}`)
    assert.equal(a.decision, 'local')
    assert.equal(a.decision === 'local' && a.boatWhy, '--here')
    t.broker.release(`c${i}`)
  }
  // an old client's local fallback: noBoat with fallbackOf keeps its reason
  const f = await t.broker.ask({ root: t.work, suite: 'unit', flags: { noBoat: true, fallbackOf: 'tb-009-abcde' }, pid: 1, args: [] }, 'c9')
  assert.equal(f.decision === 'local' && f.boatWhy, 'remote run tb-009-abcde not started')
  t.broker.release('c9')
  assert.equal(tries, 0)
})
