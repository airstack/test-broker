// The compatibility contract of CLI v1, Release A (spec §3): run's argv and its frozen lines (exact text and
// stream, never styled, also with FORCE_COLOR=1), the old names' output byte-for-byte against the code before v1,
// the old ops against the new server, and the exports of cli.ts. A fake server speaks the socket protocol, so each
// answer is exact.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { makeOrigin, tmp } from '../harness.ts'
import * as cli from '../../src/tb/cli.ts'
import { parseFlags } from '../../src/tb/cmd/common.ts'
import { runPrescan } from '../../src/tb/cmd/run.ts'
import { noteText } from '../../src/tb/cmd/box.ts'
import { adviceText } from '../../src/tb/steer.ts'
import { BrokerServer, type Runs } from '../../src/tb/server.ts'
import { Broker } from '../../src/tb/broker.ts'
import { MACHINE_DEFAULTS } from '../../src/tb/machine-config.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')
/** the last release before CLI v1 (v0.10.0, on main): the old code paths the aliases are pinned against */
const BASE = 'b8a16079fcae48fdf550238f2ed19c81f6185dc2'
const ESC = '\x1b'

type Reply = (req: Record<string, unknown>, send: (o: unknown) => void, n: number) => unknown

/** a server that answers each request line with `reply` (n: the request's number on this server, from 0) */
async function fakeServer(reply: Reply): Promise<{ sock: string; reqs: Record<string, unknown>[]; close: () => Promise<void> }> {
  const sock = join(tmp('tb-fake-'), 's.sock')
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
const worktree = () => (work ??= makeOrigin(join(tmp('tb-compat-'), 'o'), 'me/app').work)

function cliRun(args: string[], o: { sock: string; bin?: string; env?: Record<string, string> }): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(o.bin ?? BIN, args, { cwd: worktree(), env: { ...process.env, TEST_BROKER_SOCKET: o.sock, FORCE_COLOR: '1', NO_COLOR: '', ...o.env } })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code: code ?? -1, out, err }))
  })
}

const box = { nproc: 8, load1: 7, leasedCpus: 0, freeCpus: 1, memAvailGb: 10 }

test('run argv: flags before and after the suite; -f after it; a -x suite arg; -- in the command; --help after the suite', () => {
  const p = (argv: string[]) => parseFlags(runPrescan(argv)!)
  assert.deepEqual(p(['--cpus', '2', '--no-boat', 'unit', '--', 'x']), { flags: { cpus: 2, noBoat: true }, rest: ['unit'], cmd: ['x'] })
  assert.deepEqual(p(['unit', '--cpus', '2', '--force-load', '--json', '--', 'x']), { flags: { cpus: 2, forceLoad: true, json: true }, rest: ['unit'], cmd: ['x'] })
  assert.deepEqual(p(['unit', '-f', '--follow', '--', 'x']), { flags: { follow: true }, rest: ['unit'], cmd: ['x'] })
  assert.deepEqual(p(['unit', '-x', '--grep=a', 'b', '--', 'x']), { flags: {}, rest: ['unit', '-x', '--grep=a', 'b'], cmd: ['x'] })
  assert.deepEqual(p(['unit', '--', 'sh', '-c', 'a -- b', '--', '--json']), { flags: {}, rest: ['unit'], cmd: ['sh', '-c', 'a -- b', '--', '--json'] })
  assert.deepEqual(p(['unit', '--help', '-h', '--no-color', '--', 'x']), { flags: {}, rest: ['unit', '--help', '-h', '--no-color'], cmd: ['x'] })
  assert.deepEqual(p(['--no-color', 'unit', '--', 'x']), { flags: {}, rest: ['unit'], cmd: ['x'] })
  assert.equal(runPrescan(['--cpus', '2', '--help', 'unit']), null)
  assert.equal(runPrescan(['-h']), null)
  assert.throws(() => p(['-x', 'unit', '--', 'x']), /unknown option -x/)
  assert.throws(() => p(['unit', '--cpus', 'z', '--', 'x']), /--cpus needs a whole number/)
})

test('run through the CLI: --help after the suite is a suite arg (the command runs); before it, the help; a bad flag exit 2', async () => {
  const sock = join(tmp('tb-none-'), 'none.sock')
  const a = await cliRun(['run', 'unit', '--help', '--', 'sh', '-c', 'echo ran'], { sock })
  assert.equal(a.code, 0, a.err)
  assert.equal(a.out, 'ran\n')
  assert.equal(a.err, `test-broker: test-brokerd is not running (no answer on ${sock}); running the command directly\n`)
  const h = await cliRun(['run', '--help'], { sock, env: { FORCE_COLOR: '', NO_COLOR: '1' } })
  assert.equal(h.code, 0)
  assert.match(h.out, /^Usage: test-broker run \[options\] <suite> \[suite args…\] -- <command…>\n/)
  const b = await cliRun(['run', '--bogus', 'unit', '--', 'true'], { sock })
  assert.deepEqual([b.code, b.out, b.err], [2, '', 'test-broker: unknown option --bogus\n'])
  const u = await cliRun(['run', 'unit'], { sock })
  assert.deepEqual([u.code, u.err], [2, 'test-broker: usage: test-broker run [flags] <suite> [suite args…] -- <command…>\n'])
  // the command's own exit code, here
  const c = await cliRun(['run', '--no-color', 'unit', '--', 'sh', '-c', 'exit 7'], { sock })
  assert.equal(c.code, 7)
})

test('run frozen lines: busy (75), with --json the answer first on stdout; never styled', async () => {
  const answer = { decision: 'busy', busy: { reasons: [{ kind: 'load', freeCpus: 1, needCpus: 2 }], retryAfterSec: 30, boatWhy: 'no box' }, box }
  const s = await fakeServer((r, send) => r.op === 'ask' && send({ t: 'answer', answer }))
  try {
    const r = await cliRun(['run', 'unit', '--json', '--', 'true'], { sock: s.sock })
    assert.equal(r.code, 75)
    assert.equal(r.out, `${JSON.stringify(answer)}\n`)
    assert.equal(r.err, [
      'test-broker: busy — not started. Retry in about 30s, ask with fewer --cpus, or run the direct command.',
      'test-broker:   load: 1 CPU(s) free, the suite needs at least 2',
      'test-broker:   boat: no box',
      'test-broker:   box: 8 CPUs, load 7, 0 leased, 1 free, 10 GB mem available',
      '',
    ].join('\n'))
    assert.deepEqual(s.reqs[0].flags, { noBoat: false })
  } finally {
    await s.close()
  }
})

test('run frozen lines: advised (76) prints the advice text as is on stderr', async () => {
  const message = adviceText({ heavy: true, reasons: [{ check: 'sameTree', mode: 'advise', message: 'This exact code already passed test-all 5 min ago.' }] } as never, null, 'test-all')
  assert.match(message, /^test-broker: `test-all` was not run\. It is a heavy suite, and:\n {2}- This exact code already passed/)
  const s = await fakeServer((r, send) => r.op === 'ask' && send({ t: 'answer', answer: { decision: 'advise', advise: { message } } }))
  try {
    const r = await cliRun(['run', 'test-all', '--', 'true'], { sock: s.sock })
    assert.deepEqual([r.code, r.out, r.err], [76, '', `${message}\n`])
  } finally {
    await s.close()
  }
})

const runEvents = (run: string, send: (o: unknown) => void, done: { code: number; receipt: string; notStarted?: boolean }) => {
  send({ t: 'answer', answer: { decision: 'boat', boat: { run, shards: 2, follow: `test-broker logs ${run} -f` }, box } })
  send({ t: 'run', run, event: { t: 'state', shard: 'a', state: 'running' } })
  send({ t: 'run', run, event: { t: 'log', shard: 'a', data: 'one\n\x1b[32mgreen\x1b[0m\ntwo' } })
  send({ t: 'run', run, event: { t: 'log', shard: 'b', data: 'b1\n' } })
  send({ t: 'run', run, event: { t: 'log', shard: 'a', data: ' parts\nlast-no-newline' } })
  send({ t: 'run', run, event: { t: 'done', ...done } })
}

test('run frozen lines: remote output prefixed [<shard>], unchanged; the receipt; the run\'s exit code', async () => {
  const receipt = 'PASS a default 12s ssh-devops2\nFAIL b default 3s tbx-1\nRESULT: FAIL'
  const s = await fakeServer((r, send) => r.op === 'ask' && runEvents('tb-1-abc', send, { code: 1, receipt }))
  try {
    const r = await cliRun(['run', 'all', '--', 'true'], { sock: s.sock })
    assert.equal(r.code, 1)
    assert.equal(r.out, `[a] one\n[a] \x1b[32mgreen\x1b[0m\n[b] b1\n[a] two parts\n[a] last-no-newline\n\n${receipt}\n`)
    assert.equal(r.err, 'test-broker: running on Boat: tb-1-abc (2 shard(s)); Ctrl-C cancels it\ntest-broker: [a] running\n')
  } finally {
    await s.close()
  }
})

test('run frozen lines: a remote run not started runs here: the receipt\'s RESULT replaced, then RESULT: LOCAL-PASS / LOCAL-FAIL', async () => {
  for (const [code, word] of [[0, 'PASS'], [3, 'FAIL']] as const) {
    const s = await fakeServer((r, send, n) => {
      if (r.op === 'ask' && n === 0) runEvents('tb-2-xyz', send, { code: 3, receipt: 'FAIL a default 0s -\nRESULT: FAIL', notStarted: true })
      else if (r.op === 'ask') send({ t: 'answer', answer: { decision: 'local', local: { lease: 'L-1', cpus: 2, locks: [] }, box } })
      else if (r.op === 'done') send({ t: 'ok' })
    })
    try {
      const r = await cliRun(['run', 'all', '--', 'sh', '-c', `echo here cpus=$TEST_BROKER_CPUS lease=$TEST_BROKER_LEASE; exit ${code}`], { sock: s.sock })
      assert.equal(r.code, code)
      assert.equal(r.out, `[a] one\n[a] \x1b[32mgreen\x1b[0m\n[b] b1\n[a] two parts\n[a] last-no-newline\n\nFAIL a default 0s -\nBoat run tb-2-xyz not started: asking again without Boat\nhere cpus=2 lease=L-1\n\nRESULT: LOCAL-${word} (local fallback; Boat run tb-2-xyz not started)\n`)
      assert.equal(r.err, 'test-broker: running on Boat: tb-2-xyz (2 shard(s)); Ctrl-C cancels it\ntest-broker: [a] running\ntest-broker: Boat did not start in time; asking again without Boat\ntest-broker: running here with 2 CPU(s) (lease L-1)\n')
      assert.deepEqual(s.reqs[1].flags, { noBoat: true, fallbackOf: 'tb-2-xyz' })
      assert.deepEqual(s.reqs[2], { op: 'done', lease: 'L-1', code })
    } finally {
      await s.close()
    }
  }
})

test('run frozen lines: a heavy suite with no result: the no-result line, exit 75', async () => {
  const s = await fakeServer((r, send, n) => {
    if (n === 0) runEvents('tb-3-q', send, { code: 3, receipt: 'RESULT: FAIL', notStarted: true })
    else send({ t: 'answer', answer: { decision: 'busy', busy: { reasons: [], retryAfterSec: 60, boatWhy: 'heavy suite: it does not fall back to this machine', noFallback: true }, box } })
  })
  try {
    const r = await cliRun(['run', 'all', '--', 'echo', 'LOCAL'], { sock: s.sock })
    assert.equal(r.code, 75)
    assert.doesNotMatch(r.out, /LOCAL|^RESULT/m)
    assert.ok(r.err.includes('\ntest-broker: Boat run tb-3-q gave no test result (not started, or box faults only), and this heavy suite does not run here instead: not run. Ask again in about 60s.\n'), r.err)
  } finally {
    await s.close()
  }
})

test('run: a server that closes or errors: the command runs directly at a quarter of the machine', async () => {
  const s = await fakeServer((_r, send) => send({ t: 'error', error: 'boom' }))
  try {
    const r = await cliRun(['run', 'unit', '--', 'sh', '-c', 'echo cpus=$TEST_BROKER_CPUS'], { sock: s.sock })
    assert.equal(r.code, 0)
    assert.match(r.out, /^cpus=\d+\n$/)
    assert.match(r.err, /^test-broker: daemon error: boom; running the command directly with TEST_BROKER_CPUS=\d+\n$/)
  } finally {
    await s.close()
  }
})

test('ask --json: the answer object, unchanged, as the first stdout line; ask and status keep the lenient parser', async () => {
  const answer = { decision: 'local', local: { lease: 'peek', cpus: 2, locks: [] }, box }
  const s = await fakeServer((r, send) => (r.op === 'ask' ? send({ t: 'answer', answer }) : r.op === 'status' && send({ t: 'status', box, leases: [], boat: null })))
  try {
    const r = await cliRun(['ask', 'unit', '--json'], { sock: s.sock })
    assert.deepEqual([r.code, r.out], [0, `${JSON.stringify(answer)}\n`])
    const st = await cliRun(['status', '--json'], { sock: s.sock })
    assert.deepEqual([st.code, st.out], [0, `${JSON.stringify({ box, leases: [], boat: null })}\n`])
    const t = await cliRun(['status'], { sock: s.sock, env: { FORCE_COLOR: '', NO_COLOR: '1' } })
    assert.equal(t.code, 0)
    assert.match(t.out, /^server: up \(an older server: no version\)\nhere: 8 CPUs, load 7/)
    assert.match(t.out, /runs and boxes: Boat is not set up on this machine\n$/)
    const bad = await cliRun(['ask', '--bogus', 'unit'], { sock: s.sock })
    assert.deepEqual([bad.code, bad.err], [2, 'test-broker: unknown option --bogus\n'])
  } finally {
    await s.close()
  }
})

// ---- the old names, against the code before v1

const BOXES = {
  speed: { mode: 'retire', slowAt: 1.4, clearAt: 1.25, retireAfterMin: 120, maxRetirePerDay: 2, minSamples: 10, stealSlowPct: 15 },
  retiredToday: 1,
  boxes: [
    { name: 'tbx-a-large-aaaa', env: 'e', size: 'large', state: 'stopped', lastRepo: 'me/app', score: 1.5, samples: 12, slow: true, probe: { score: 1.2, disk: 1.1, probes: 3 }, probedMin: 30, probing: false, slowMin: 40, drain: { at: 1, by: 'operator', reason: 'bad disk' }, infraFails: 1, steal: { pct: 3.4, src: 'probe', min: 2 } },
    { name: 'ssh-devops2', env: 'ssh', size: 'ssh', state: 'quarantined', lastRepo: null, score: null, samples: 0, slow: false, probe: null, probedMin: null, probing: true, slowMin: null, drain: null, infraFails: 3, steal: null, kind: 'ssh', host: 'devops2', units: 4, unitsUsed: 0, memMb: 8192, memUsedMb: 0, slots: 2, down: { min: 4, why: 'no route' }, recheck: { inMin: 7 } },
  ],
}
const withView = {
  ...BOXES,
  boxes: BOXES.boxes.map((b) => ({ ...b, view: { shown: 'x', db: b.state, out: [] } })),
}

let oldBin: string | null | undefined
/** the client as it was before CLI v1 (null: the commit is not in this clone) */
function oldClient(): string | null {
  if (oldBin !== undefined) return oldBin
  try {
    execFileSync('git', ['-C', REPO, 'cat-file', '-e', `${BASE}^{commit}`], { stdio: 'ignore' })
  } catch {
    return (oldBin = null)
  }
  const dir = tmp('tb-old-')
  execFileSync('sh', ['-c', `git -C "$1" archive "$2" bin src | tar -x -C "$3"`, 'sh', REPO, BASE, dir])
  return (oldBin = join(dir, 'bin', 'test-broker'))
}

/** the old server's replies (no view), and the new server's (a view on each box) */
const replies = (newer: boolean): Reply => (r, send) => {
  if (r.op === 'boxes') send({ t: 'boxes', ...(newer ? withView : BOXES) })
  else if (r.op === 'reset') send({ t: 'reset', boxes: 2 })
  else if (r.op === 'drain') send(r.box === 'nope' ? { t: 'error', error: 'no box nope in the pool (test-broker boxes lists them)' } : { t: 'drain', box: 'tbx-a-large-aaaa', state: 'busy', deleted: false })
  else if (r.op === 'undrain') send({ t: 'undrain', box: 'tbx-a-large-aaaa', was: { by: 'retire', reason: 'slow' } })
  else send({ t: 'error', error: `unknown op ${r.op}` })
}

test('the old names: stdout byte-for-byte as before v1 (also with FORCE_COLOR=1), the same exit code, one note on stderr first', async (t) => {
  const old = oldClient()
  // CI fetches the full history (test.yml: fetch-depth 0): there a missing base is a failure, never a silent skip
  if (!old) {
    if (process.env.CI) assert.fail(`commit ${BASE} is not in this clone: the alias pin cannot run`)
    return t.skip(`commit ${BASE} is not in this clone`)
  }
  const oldS = await fakeServer(replies(false))
  const newS = await fakeServer(replies(true))
  const notes: Record<string, string> = {
    boxes: noteText('boxes', 'box list'),
    reset: noteText('reset', 'box reset --all'),
    'box drain': noteText('box drain', 'box pause', ' (a pause never deletes a box)'),
    'box undrain': noteText('box undrain', 'box resume'),
  }
  assert.equal(notes.boxes, "test-broker: note: 'boxes' is now 'box list'; the old name goes in a later release.\n")
  assert.equal(notes['box drain'], "test-broker: note: 'box drain' is now 'box pause' (a pause never deletes a box); the old name goes in a later release.\n")
  try {
    const cases: [string, string[]][] = [
      ['boxes', ['boxes']], ['boxes', ['boxes', '--json']], ['boxes', ['boxes', '--bogus']], ['reset', ['reset']], ['reset', ['reset', 'x']],
      ['box drain', ['box', 'drain', 'aaaa', '--reason', 'bad disk']], ['box drain', ['box', 'drain', 'nope']], ['box drain', ['box', 'drain']],
      ['box undrain', ['box', 'undrain', 'aaaa']],
    ]
    for (const [name, args] of cases) {
      const a = await cliRun(args, { sock: oldS.sock, bin: old })
      const b = await cliRun(args, { sock: newS.sock })
      assert.equal(b.out, a.out, args.join(' '))
      assert.equal(b.code, a.code, args.join(' '))
      assert.equal(b.err, `${notes[name]}${a.err}`, args.join(' '))
      assert.ok(!b.out.includes(ESC) && !b.err.includes(ESC), args.join(' '))
    }
    // the server down: the old line, exit 2
    const down = join(tmp('tb-none-'), 'none.sock')
    for (const args of [['boxes'], ['reset'], ['box', 'drain', 'x'], ['box', 'probe', 'x']]) {
      const a = await cliRun(args, { sock: down, bin: old })
      const b = await cliRun(args, { sock: down })
      assert.equal(b.code, 2)
      assert.equal(b.code, a.code)
      assert.ok(b.err.endsWith(a.err), `${args.join(' ')}: ${b.err}`)
    }
  } finally {
    await oldS.close()
    await newS.close()
  }
})

test('box list: a state column first; --json is the old object plus a view per box (worked out for an older server)', async () => {
  const s = await fakeServer(replies(false))
  try {
    const r = await cliRun(['box', 'list', '--json'], { sock: s.sock })
    assert.equal(r.code, 0, r.err)
    const v = JSON.parse(r.out)
    assert.deepEqual(v.boxes.map((b: { view: unknown }) => b.view), [
      { shown: 'paused', db: 'stopped', out: [{ kind: 'drained', by: 'you', why: 'bad disk', until: null }] },
      { shown: 'quarantined', db: 'quarantined', out: [{ kind: 'quarantined', by: 'broker', why: null, until: null }, { kind: 'down', by: 'broker', why: 'no route', until: null }] },
    ])
    assert.deepEqual(v.boxes.map(({ view: _v, ...b }: Record<string, unknown>) => b), BOXES.boxes)
    const t = await cliRun(['box', 'list'], { sock: s.sock, env: { FORCE_COLOR: '', NO_COLOR: '1' } })
    const lines = t.out.split('\n')
    assert.match(lines[1], /^state {8}box {15}db {11}score/)
    assert.match(lines[2], /^paused {7}tbx-a-large-aaaa {2}stopped .*paused by you: bad disk; slow for 40 min; 1 infra fail\(s\)$/)
    assert.match(lines[3], /^quarantined  ssh-devops2 .*ssh host devops2 \(0\/4 units in use\); quarantined; down for 4 min .*; recheck in 7 min; probing now$/)
    const c = await cliRun(['box', 'list'], { sock: s.sock })
    assert.ok(c.out.includes(`${ESC}[33mpaused${ESC}[39m`), 'paused in yellow with FORCE_COLOR')
    const down = await cliRun(['box', 'list'], { sock: join(tmp('tb-none-'), 'none.sock') })
    assert.equal(down.code, 69)
    assert.match(down.err, /^test-broker: the server is not running \(no answer on .*\)\. Start it with 'test-broker server start'\.\n$/)
    const older = await fakeServer((_r, send) => send({ t: 'error', error: 'unknown op boxes' }))
    const o = await cliRun(['box', 'list'], { sock: older.sock })
    await older.close()
    assert.equal(o.code, 70)
  } finally {
    await s.close()
  }
})

test('box reset --all: today\'s reset op; a box argument is not supported yet', async () => {
  const s = await fakeServer(replies(false))
  try {
    const r = await cliRun(['box', 'reset', '--all'], { sock: s.sock })
    assert.deepEqual([r.code, r.out], [0, '2 quarantined box(es) back as stopped\n'])
    assert.deepEqual(s.reqs.at(-1), { op: 'reset' })
    const j = await cliRun(['box', 'reset', '--all', '--json'], { sock: s.sock })
    assert.deepEqual(JSON.parse(j.out), { boxes: 2 })
    const one = await cliRun(['box', 'reset', 'devops2'], { sock: s.sock })
    assert.equal(one.code, 2)
    assert.match(one.err, /not supported yet/)
    assert.equal(s.reqs.length, 2, 'nothing sent for a bad call')
  } finally {
    await s.close()
  }
})

test('old ops against the new server: {op:boxes} and {op:reset} keep their reply shape', async () => {
  const runs = { follow: () => null, cancel: () => false, resetQuarantine: () => 3, ownerGone: () => {}, status: () => ({}), boxesView: () => ({ speed: {}, retiredToday: 0, boxes: [] }) } as Runs
  const broker = new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(tmp('tb-st-'), 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', log: () => {} })
  const server = new BrokerServer(broker, runs, () => {})
  const sock = join(tmp('tb-srv-'), 's.sock')
  await server.listen(sock)
  const ask = (o: object) => new Promise<unknown>((resolve) => {
    const c = createConnection(sock)
    let buf = ''
    c.on('data', (d) => {
      buf += d
      if (buf.includes('\n')) {
        c.destroy()
        resolve(JSON.parse(buf.slice(0, buf.indexOf('\n'))))
      }
    })
    c.write(`${JSON.stringify(o)}\n`)
  })
  try {
    assert.deepEqual(await ask({ op: 'reset' }), { t: 'reset', boxes: 3 })
    assert.deepEqual(await ask({ op: 'boxes' }), { t: 'boxes', speed: {}, retiredToday: 0, boxes: [] })
    const st = (await ask({ op: 'status' })) as Record<string, unknown>
    assert.deepEqual(Object.keys(st), ['t', 'box', 'leases', 'boat', 'server'], 'status: fields only added')
  } finally {
    await server.close()
  }
})

test('the exports of cli.ts stay (spec §3.2)', () => {
  for (const name of ['main', 'askExit', 'EXIT_BUSY', 'EXIT_ADVISED', 'parseTtl', 'Conn', 'describeReason', 'peekText', 'fallbackCpus', 'boxesText']) assert.ok(name in cli, name)
  assert.equal(cli.EXIT_BUSY, 75)
  assert.equal(cli.EXIT_ADVISED, 76)
  assert.equal(cli.parseTtl('24h'), 1440)
  assert.equal(cli.parseTtl('25h'), null, 'the 24 h cap by default')
  assert.equal(cli.parseTtl('2d', 30 * 1440), 2880)
  assert.ok(readFileSync(join(REPO, 'src', 'tb', 'web.ts'), 'utf8').includes("import { Conn, type Msg } from './cli.ts'"))
  assert.ok(existsSync(BIN))
})

test('--version: the first word of VERSION, else unknown', async () => {
  const r = await cliRun(['--version'], { sock: '/nonexistent' })
  const v = existsSync(join(REPO, 'VERSION')) ? readFileSync(join(REPO, 'VERSION'), 'utf8').trim().split(/\s+/)[0] : 'unknown'
  assert.deepEqual([r.code, r.out], [0, `test-broker ${v}\n`])
})

test('each command in the table is in docs/test-broker.md and the README; help fits 100 columns', async () => {
  const doc = readFileSync(join(REPO, 'docs', 'test-broker.md'), 'utf8')
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  const { commandHelp, topHelp } = await import('../../src/core/clikit.ts')
  const app = cli.app()
  for (const c of cli.COMMANDS.filter((x) => !x.hidden)) {
    assert.ok(doc.includes(`test-broker ${c.path.join(' ')}`), c.path.join(' '))
    assert.ok(readme.includes(`  ${c.usage ?? c.path.join(' ')} `), c.path.join(' '))
    // docs (usage's schema text) are kept as they were
    for (const l of commandHelp(app, { ...c, docs: undefined }, false).split('\n')) assert.ok(l.length <= 100 || !l.includes(' '), `${c.path.join(' ')}: ${l}`)
  }
  for (const l of topHelp(app, false).split('\n')) assert.ok(l.length <= 100, l)
})

test('status text: the server, leases, runs and boxes by state, each box that is out with why; lists capped', async () => {
  const { statusText } = await import('../../src/tb/cmd/runs.ts')
  const now = 10 * 3600_000
  const runs = Array.from({ length: 12 }, (_, i) => ({ id: `tb-${i}`, repo: 'me/app', suite: 'unit', done: i > 0, startedAt: now - (i + 1) * 60_000, where: { kind: i % 2 ? 'ssh' : 'boat' } }))
  const t = statusText({
    box, server: { version: 'v0.11.0', pid: 42, startedAt: now - 3 * 3600_000 - 12 * 60_000 },
    leases: [{ id: 'L-1', repo: 'me/app', suite: 'lint', cpus: 2, since: now - 5 * 60_000, pid: 7, branch: 'fix-x' }],
    boat: { runs, boxes: BOXES.boxes },
  }, now, false)
  const L = t.split('\n')
  assert.equal(L[0], 'server: test-brokerd v0.11.0, up 3h 12m, pid 42')
  assert.equal(L[2], 'leases here (1):')
  assert.equal(L[3], '  L-1  me/app lint  2 CPU(s)  since 5m  pid 7  fix-x')
  assert.equal(L[4], 'runs (1 running, 11 done):')
  assert.equal(L[5], '  tb-0  me/app  unit  boat  running  1m')
  assert.equal(L[15], '  … and 2 more (status --json lists all)')
  assert.equal(L[16], 'boxes: 1 paused, 1 quarantined')
  assert.equal(L[17], '  tbx-a-large-aaaa  paused by you: bad disk')
  assert.equal(L[18], '  ssh-devops2  quarantined; down: no route')
  assert.ok(L.length <= 40)
})
