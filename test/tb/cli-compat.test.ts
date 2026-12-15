// The compatibility contract of CLI v1, Release B (spec §3): run's argv and its lines (exact text and stream, never
// styled, also with FORCE_COLOR=1), the old names as unknown commands that name the new ones, the old ops against the
// new server (old clients still send them), and the exports of cli.ts. A fake server speaks the socket protocol, so
// each answer is exact.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { makeOrigin, tmp } from '../harness.ts'
import * as cli from '../../src/tb/cli.ts'
import { parseFlags } from '../../src/tb/cmd/common.ts'
import { askArgv, runningLine, runPrescan } from '../../src/tb/cmd/run.ts'
import { NOT_SET_UP } from '../../src/tb/providers.ts'
import { adviceText } from '../../src/tb/steer.ts'
import { BrokerServer, type Runs } from '../../src/tb/server.ts'
import { Broker } from '../../src/tb/broker.ts'
import { MACHINE_DEFAULTS } from '../../src/tb/machine-config.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')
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
  assert.deepEqual(p(['--cpus', '2', '--here', 'unit', '--', 'x']), { flags: { cpus: 2, here: true }, rest: ['unit'], cmd: ['x'] })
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
      'test-broker:   remote: no box',
      'test-broker:   box: 8 CPUs, load 7, 0 leased, 1 free, 10 GB mem available',
      '',
    ].join('\n'))
    assert.deepEqual(s.reqs[0].flags, { here: false })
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

/** a remote run's answer and events; `where`: fields of the answer's boat part (sshShards, boatOff) */
const runEvents = (run: string, send: (o: unknown) => void, done: { code: number; receipt: string; notStarted?: boolean }, where: object = {}) => {
  send({ t: 'answer', answer: { decision: 'boat', boat: { run, shards: 2, ...where, follow: `test-broker logs ${run} -f` }, box } })
  send({ t: 'run', run, event: { t: 'state', shard: 'a', state: 'running' } })
  send({ t: 'run', run, event: { t: 'log', shard: 'a', data: 'one\n\x1b[32mgreen\x1b[0m\ntwo' } })
  send({ t: 'run', run, event: { t: 'log', shard: 'b', data: 'b1\n' } })
  send({ t: 'run', run, event: { t: 'log', shard: 'a', data: ' parts\nlast-no-newline' } })
  send({ t: 'run', run, event: { t: 'done', ...done } })
}

test('run frozen lines: remote output prefixed [<shard>], unchanged; the receipt; the run\'s exit code', async () => {
  const receipt = 'PASS a default 12s ssh-devops2\nFAIL b default 3s tbx-1\nRESULT: FAIL'
  const s = await fakeServer((r, send) => r.op === 'ask' && runEvents('tb-1-abc', send, { code: 1, receipt }, { sshShards: 1 }))
  try {
    const r = await cliRun(['run', 'all', '--', 'true'], { sock: s.sock })
    assert.equal(r.code, 1)
    assert.equal(r.out, `[a] one\n[a] \x1b[32mgreen\x1b[0m\n[b] b1\n[a] two parts\n[a] last-no-newline\n\n${receipt}\n`)
    assert.equal(r.err, 'test-broker: running on ssh hosts and Boat: tb-1-abc (2 shard(s): 1 on ssh hosts, 1 on Boat); Ctrl-C cancels it\ntest-broker: [a] running\n')
  } finally {
    await s.close()
  }
})

test('run: the running line names where the shards run (v0.13.0, #69): Boat, ssh hosts, both, or remote boxes (an older server)', () => {
  const line = (o: object) => runningLine({ run: 'tb-1', shards: 3, ...o })
  assert.equal(line({ sshShards: 0 }), 'running on Boat: tb-1 (3 shard(s)); Ctrl-C cancels it')
  assert.equal(line({ sshShards: 3 }), 'running on ssh hosts: tb-1 (3 shard(s)); Ctrl-C cancels it')
  assert.equal(line({ sshShards: 2 }), 'running on ssh hosts and Boat: tb-1 (3 shard(s): 2 on ssh hosts, 1 on Boat); Ctrl-C cancels it')
  assert.equal(line({ boatOff: true }), 'running on ssh hosts: tb-1 (3 shard(s)); Ctrl-C cancels it')
  assert.equal(line({}), 'running on remote boxes: tb-1 (3 shard(s)); Ctrl-C cancels it')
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
      assert.equal(r.out, `[a] one\n[a] \x1b[32mgreen\x1b[0m\n[b] b1\n[a] two parts\n[a] last-no-newline\n\nFAIL a default 0s -\nremote run tb-2-xyz not started: asking again to run here\nhere cpus=2 lease=L-1\n\nRESULT: LOCAL-${word} (local fallback; remote run tb-2-xyz not started)\n`)
      assert.equal(r.err, 'test-broker: running on remote boxes: tb-2-xyz (2 shard(s)); Ctrl-C cancels it\ntest-broker: [a] running\ntest-broker: the remote run did not start in time; asking again to run here\ntest-broker: running here with 2 CPU(s) (lease L-1)\n')
      assert.deepEqual(s.reqs[1].flags, { here: true, noBoat: true, fallbackOf: 'tb-2-xyz' })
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
    assert.ok(r.err.includes('\ntest-broker: remote run tb-3-q gave no test result (not started, or box faults only), and this heavy suite does not run here instead: not run. Ask again in about 60s.\n'), r.err)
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
    assert.match(t.out, /runs and boxes: no remote boxes are set up on this machine \(Boat is off, no ssh hosts\)\n$/)
    const bad = await cliRun(['ask', '--bogus', 'unit'], { sock: s.sock })
    assert.deepEqual([bad.code, bad.err], [2, 'test-broker: unknown option --bogus\n'])
  } finally {
    await s.close()
  }
})

test('ask --here (#78): before the suite name it is the flag, as for run; after it, a suite arg (ask takes one suite: exit 2); the help shows --here, not --no-boat', async () => {
  assert.deepEqual(askArgv(['--cpus', '2', '--here', 'unit', '--json']), ['--cpus', '2', '--here', 'unit', '--json'])
  const answer = { decision: 'local', local: { lease: 'peek', cpus: 2, locks: [] }, box }
  const s = await fakeServer((r, send) => r.op === 'ask' && send({ t: 'answer', answer }))
  try {
    const r = await cliRun(['ask', '--here', 'unit', '--json'], { sock: s.sock })
    assert.deepEqual([r.code, r.out], [0, `${JSON.stringify(answer)}\n`])
    assert.deepEqual(s.reqs.at(-1)!.flags, { here: true, noBoat: true })
    const after = await cliRun(['ask', 'unit', '--here'], { sock: s.sock })
    assert.deepEqual([after.code, after.err], [2, 'test-broker: usage: test-broker ask <suite> [flags]\n'])
  } finally {
    await s.close()
  }
  const h = await cliRun(['help', 'ask'], { sock: '/nonexistent', env: { FORCE_COLOR: '', NO_COLOR: '1' } })
  assert.equal(h.code, 0)
  assert.match(h.out, /^Usage: test-broker ask \[options\] <suite>$/m)
  assert.match(h.out, /^ {6}--here +what a run on this machine only would get/m)
  assert.doesNotMatch(h.out, /--no-boat/)
})

test('run\'s help lists -f/--follow (#78), and no --no-boat', async () => {
  const h = await cliRun(['help', 'run'], { sock: '/nonexistent', env: { FORCE_COLOR: '', NO_COLOR: '1' } })
  assert.equal(h.code, 0)
  assert.match(h.out, /^ {2}-f, --follow +accepted for old callers/m)
  assert.match(h.out, /-f\/--follow work before or after the suite name/)
  assert.doesNotMatch(h.out, /--no-boat/)
})

// ---- the boxes group; the old names are gone (Release B, #69)

const BOXES = {
  speed: { mode: 'retire', slowAt: 1.4, clearAt: 1.25, retireAfterMin: 120, maxRetirePerDay: 2, minSamples: 10, stealSlowPct: 15 },
  retiredToday: 1,
  boxes: [
    { name: 'tbx-a-large-aaaa', env: 'e', size: 'large', state: 'stopped', lastRepo: 'me/app', score: 1.5, samples: 12, slow: true, probe: { score: 1.2, disk: 1.1, probes: 3 }, probedMin: 30, probing: false, slowMin: 40, drain: { at: 1, by: 'operator', reason: 'bad disk' }, infraFails: 1, steal: { pct: 3.4, src: 'probe', min: 2 } },
    { name: 'ssh-devops2', env: 'ssh', size: 'ssh', state: 'quarantined', lastRepo: null, score: null, samples: 0, slow: false, probe: null, probedMin: null, probing: true, slowMin: null, drain: null, infraFails: 3, steal: null, kind: 'ssh', host: 'devops2', units: 4, unitsUsed: 0, memMb: 8192, memUsedMb: 0, slots: 2, down: { min: 4, why: 'no route' }, recheck: { inMin: 7 } },
  ],
}
/** a server's replies to the box ops (an older server: no view on each box) */
const replies = (): Reply => (r, send) => {
  if (r.op === 'boxes') send({ t: 'boxes', ...BOXES })
  else if (r.op === 'reset') send({ t: 'reset', boxes: 2 })
  else send({ t: 'error', error: `unknown op ${r.op}` })
}

test('the old names (Release B, #69): an unknown command that names the new one, exit 2, nothing sent; also with --json, help or the server down', async () => {
  const s = await fakeServer(replies())
  const down = join(tmp('tb-none-'), 'none.sock')
  const more = "Run 'test-broker --help' for the commands.\n"
  try {
    const cases: [string[], string, string][] = [
      [['boxes'], 'boxes', 'box list'], [['boxes', '--json'], 'boxes', 'box list'], [['reset'], 'reset', 'box reset --all'], [['reset', 'x'], 'reset', 'box reset --all'],
      [['box', 'drain', 'aaaa', '--reason', 'bad disk'], 'box drain', 'box pause'], [['box', 'drain'], 'box drain', 'box pause'],
      [['box', 'undrain', 'aaaa'], 'box undrain', 'box resume'], [['help', 'boxes'], 'boxes', 'box list'], [['box', 'undrain', '--help'], 'box undrain', 'box resume'],
    ]
    for (const [args, old, now] of cases) {
      const text = `unknown command '${old}'. Did you mean '${now}'?`
      for (const sock of [s.sock, down]) {
        const r = await cliRun(args, { sock })
        assert.equal(r.code, 2, args.join(' '))
        assert.equal(r.out, args.includes('--json') ? `${JSON.stringify({ error: text })}\n` : '', args.join(' '))
        assert.equal(r.err, `test-broker: ${text}\n${more}`, args.join(' '))
        assert.ok(!r.err.includes(ESC), args.join(' '))
      }
    }
    assert.deepEqual(s.reqs, [], 'an old name sends nothing')
    // a near miss of an old name: its new name too
    assert.match((await cliRun(['boxs'], { sock: s.sock })).err, /^test-broker: unknown command 'boxs'\. Did you mean 'box list'\?\n/)
    // the help lists none of them
    const h = await cliRun(['--help'], { sock: down, env: { FORCE_COLOR: '', NO_COLOR: '1' } })
    assert.doesNotMatch(h.out, /^ {2}(boxes|reset|box drain|box undrain)\b/m)
    // box probe without --json keeps its old answer with the server down: the line, exit 2
    const p = await cliRun(['box', 'probe', 'x'], { sock: down })
    assert.deepEqual([p.code, p.err], [2, `test-broker: test-brokerd is not running (no answer on ${down})\n`])
  } finally {
    await s.close()
  }
})

test('box list: a state column first; --json is the old object plus a view per box (worked out for an older server)', async () => {
  const s = await fakeServer(replies())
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

test('box reset --all: today\'s reset op; box reset <box>: the new resetBox op; both or neither: exit 2', async () => {
  const s = await fakeServer((r, send) => {
    if (r.op === 'reset') send({ t: 'reset', boxes: 2 })
    else if (r.op === 'resetDrain') send({ t: 'resetDrain', box: 'ssh-devops2', cleared: ['fail counts', 'retire drain'], drain: { at: 1, by: 'retire', reason: 'slow' } })
    else if (r.op === 'resetBox') send(r.box === 'nope' ? { t: 'error', error: 'no box nope in the pool (test-broker boxes lists them)' } : r.box === 'clean' ? { t: 'resetBox', box: 'ssh-clean', cleared: [] } : { t: 'resetBox', box: 'ssh-devops2', cleared: ['quarantine', 'fail counts', 'down mark'] })
  })
  const env = { FORCE_COLOR: '', NO_COLOR: '1' }
  try {
    const r = await cliRun(['box', 'reset', '--all'], { sock: s.sock })
    assert.deepEqual([r.code, r.out], [0, '2 quarantined box(es) back as stopped\n'])
    assert.deepEqual(s.reqs.at(-1), { op: 'reset' })
    const j = await cliRun(['box', 'reset', '--all', '--json'], { sock: s.sock })
    assert.deepEqual(JSON.parse(j.out), { boxes: 2 })
    const one = await cliRun(['box', 'reset', 'devops2'], { sock: s.sock, env })
    assert.deepEqual([one.code, one.out], [0, 'ssh-devops2: cleared its quarantine, fail counts, down mark\n'])
    assert.deepEqual(s.reqs.at(-1), { op: 'resetBox', box: 'devops2' })
    const none = await cliRun(['box', 'reset', 'clean'], { sock: s.sock, env })
    assert.deepEqual([none.code, none.out], [0, 'note: nothing to reset on ssh-clean\n'])
    const oj = await cliRun(['box', 'reset', 'devops2', '--json'], { sock: s.sock })
    assert.deepEqual(JSON.parse(oj.out), { box: 'ssh-devops2', cleared: ['quarantine', 'fail counts', 'down mark'] })
    const bad = await cliRun(['box', 'reset', 'nope'], { sock: s.sock })
    assert.deepEqual([bad.code, bad.err], [1, 'test-broker box reset: no box nope in the pool (test-broker boxes lists them)\n'])
    const n = s.reqs.length
    for (const args of [['box', 'reset', 'devops2', '--all'], ['box', 'reset']]) {
      const x = await cliRun(args, { sock: s.sock })
      assert.equal(x.code, 2, args.join(' '))
    }
    assert.equal(s.reqs.length, n, 'nothing sent for a bad call')
    // --drain (#78): the new op resetDrain, never a field on resetBox; it needs one box
    const dr = await cliRun(['box', 'reset', 'devops2', '--drain'], { sock: s.sock, env })
    assert.deepEqual([dr.code, dr.out], [0, 'ssh-devops2: cleared its fail counts, retire drain\n'])
    assert.deepEqual(s.reqs.at(-1), { op: 'resetDrain', box: 'devops2' })
    const dj = await cliRun(['box', 'reset', '--drain', 'devops2', '--json'], { sock: s.sock })
    assert.deepEqual(JSON.parse(dj.out), { box: 'ssh-devops2', cleared: ['fail counts', 'retire drain'], drain: { at: 1, by: 'retire', reason: 'slow' } })
    const m = s.reqs.length
    for (const args of [['box', 'reset', '--all', '--drain'], ['box', 'reset', '--drain']]) {
      const x = await cliRun(args, { sock: s.sock, env })
      assert.equal(x.code, 2, args.join(' '))
      assert.match(x.err, /--drain needs a box|give a box or --all/)
    }
    assert.equal(s.reqs.length, m, 'nothing sent for a bad call')
  } finally {
    await s.close()
  }
  // an older server does not know resetDrain: exit 70, nothing changed; --all with no box quarantined says what it did
  const old = await fakeServer((r, send) => (r.op === 'reset' ? send({ t: 'reset', boxes: 0 }) : send({ t: 'error', error: `unknown op ${r.op}` })))
  try {
    const o = await cliRun(['box', 'reset', 'devops2', '--drain'], { sock: old.sock, env: { FORCE_COLOR: '', NO_COLOR: '1' } })
    assert.deepEqual([o.code, o.err], [70, 'test-broker: the server is older than this client (unknown op resetDrain); restart it: test-broker server restart\n'])
    const z = await cliRun(['box', 'reset', '--all'], { sock: old.sock, env: { FORCE_COLOR: '', NO_COLOR: '1' } })
    assert.deepEqual([z.code, z.out], [0, 'note: no box is quarantined; fail counts and recheck counts cleared\n'])
  } finally {
    await old.close()
  }
})

test('box pause, resume, show: the new ops, their text and JSON; errors exit 1, bad arguments 2, an older server 70', async () => {
  const now = Date.now()
  const view = { shown: 'paused', db: 'idle', out: [{ kind: 'paused', by: 'you', why: 'OS updates', until: now + 7_200_000 }] }
  const detail = {
    box: 'ssh-devops2', view,
    row: { env: 'ssh', size: 'ssh', state: 'idle', since: now - 600_000, lastRepo: 'me/app', lastUsed: now - 600_000, createdAt: 1, kind: 'ssh', host: 'devops2', slots: 2, units: 4, unitsUsed: 0, memMb: 8192, memUsedMb: 0, holdUntil: null },
    speed: { score: 1.1, samples: 12, slow: false, slowMin: null, scoreFrom: null }, probe: { score: 0.9, cpu: 0.9, disk: 1, diskLast: 1, io: 0, probes: 3, last: now }, probedMin: 5, probing: false,
    steal: null, infraFails: 0, reason: null, drain: null, pause: { at: now - 600_000, until: now + 7_200_000, reason: 'OS updates' }, down: null, recheck: null,
    events: [{ t: now - 60_000, kind: 'probe', ok: true, secs: 7.1, faults: [] }, { t: now - 600_000, kind: 'state', state: 'idle', repo: 'me/app', reason: null }],
  }
  const s = await fakeServer((r, send) => {
    if (r.box === 'nope') return send({ t: 'error', error: 'no box nope in the pool (test-broker boxes lists them)' })
    if (r.op === 'pause') send({ t: 'pause', box: 'ssh-devops2', until: r.untilMs ?? null, view })
    else if (r.op === 'resume') send({ t: 'resume', box: 'ssh-devops2', was: r.box === 'idle' ? null : { at: now - 3_600_000, until: null, reason: 'OS updates' } })
    else if (r.op === 'box') send({ t: 'box', ...detail })
  })
  const env = { FORCE_COLOR: '', NO_COLOR: '1' }
  try {
    const p = await cliRun(['box', 'pause', 'devops2', '--for', '2h', '--reason', 'OS updates'], { sock: s.sock, env })
    assert.equal(p.code, 0, p.err)
    const req = s.reqs.at(-1)!
    assert.deepEqual([req.op, req.box, req.reason], ['pause', 'devops2', 'OS updates'])
    assert.ok(Math.abs((req.untilMs as number) - (Date.now() + 7_200_000)) < 60_000, String(req.untilMs))
    assert.match(p.out, /^ssh-devops2: paused until \d{4}-\d\d-\d\d \d\d:\d\d UTC \((2h|1h 59m)\); shards on it finish, it takes no new ones\n$/)
    const forever = await cliRun(['box', 'pause', 'devops2'], { sock: s.sock, env })
    assert.equal(forever.out, 'ssh-devops2: paused until you resume it (test-broker box resume ssh-devops2); shards on it finish, it takes no new ones\n')
    assert.deepEqual(s.reqs.at(-1), { op: 'pause', box: 'devops2', untilMs: null })
    const pj = await cliRun(['box', 'pause', 'devops2', '--json'], { sock: s.sock })
    assert.deepEqual(JSON.parse(pj.out), { box: 'ssh-devops2', until: null, view })
    // --for up to 30 days; a bad one, an unknown flag (with a suggestion), no box: exit 2, nothing sent
    const n = s.reqs.length
    const bad = await cliRun(['box', 'pause', 'devops2', '--for', '31d'], { sock: s.sock })
    assert.equal(bad.code, 2)
    assert.match(bad.err, /--for takes a duration up to 30d/)
    const typo = await cliRun(['box', 'pause', 'devops2', '--fro', '2h'], { sock: s.sock })
    assert.deepEqual([typo.code, typo.err], [2, 'test-broker box pause: unknown option --fro. Did you mean --for?\n'])
    assert.equal((await cliRun(['box', 'pause'], { sock: s.sock })).code, 2)
    assert.equal(s.reqs.length, n)
    const thirty = await cliRun(['box', 'pause', 'devops2', '--for', '30d'], { sock: s.sock })
    assert.equal(thirty.code, 0, thirty.err)
    // resume
    const r = await cliRun(['box', 'resume', 'devops2'], { sock: s.sock, env })
    assert.deepEqual([r.code, r.out], [0, 'ssh-devops2: resumed (paused for 1h: OS updates)\n'])
    const r0 = await cliRun(['box', 'resume', 'idle'], { sock: s.sock, env })
    assert.deepEqual([r0.code, r0.out], [0, 'note: ssh-devops2 was not paused\n'])
    // show
    const sh = await cliRun(['box', 'show', 'devops2'], { sock: s.sock, env })
    assert.equal(sh.code, 0, sh.err)
    const L = sh.out.split('\n')
    assert.equal(L[0], 'ssh-devops2  paused (db: idle), since 10m')
    assert.match(L[1], /^  out:      paused (2h|1h 59m) left: OS updates$/)
    assert.equal(L[2], '  where:    ssh host devops2, 2 slot(s)')
    assert.match(sh.out, /\n  pause:    since .* UTC, until .* UTC \((2h|1h 59m) left\): OS updates\n/)
    assert.match(sh.out, /\nevents \(2, newest first\):\n  .* UTC  probe ok in 7\.1s\n  .* UTC  idle \(me\/app\)\n$/)
    const sj = await cliRun(['box', 'show', 'devops2', '--json'], { sock: s.sock })
    assert.deepEqual(JSON.parse(sj.out), detail)
    // the server's error: exit 1, also as JSON
    for (const v of ['show', 'pause', 'resume']) {
      const e = await cliRun(['box', v, 'nope'], { sock: s.sock })
      assert.deepEqual([e.code, e.err], [1, `test-broker box ${v}: no box nope in the pool (test-broker boxes lists them)\n`], v)
    }
    const ej = await cliRun(['box', 'show', 'nope', '--json'], { sock: s.sock })
    assert.deepEqual([ej.code, JSON.parse(ej.out)], [1, { error: 'no box nope in the pool (test-broker boxes lists them)' }])
  } finally {
    await s.close()
  }
  // an older server: unknown op, exit 70; no server: 69
  const older = await fakeServer((r, send) => send({ t: 'error', error: `unknown op ${r.op}` }))
  try {
    for (const args of [['box', 'pause', 'x'], ['box', 'resume', 'x'], ['box', 'reset', 'x'], ['box', 'show', 'x']]) {
      const o = await cliRun(args, { sock: older.sock })
      assert.equal(o.code, 70, args.join(' '))
      assert.match(o.err, /^test-broker: the server is older than this client \(unknown op (pause|resume|resetBox|box)\); restart it: test-broker server restart\n$/)
    }
  } finally {
    await older.close()
  }
  const down = await cliRun(['box', 'pause', 'x'], { sock: join(tmp('tb-none-'), 'none.sock') })
  assert.equal(down.code, 69)
})

test('the new ops on the server: pause, resume, resetBox, box reach the Boat side; a bad request or no Boat side is an error', async () => {
  const calls: unknown[][] = []
  const runs = {
    follow: () => null, cancel: () => false, resetQuarantine: () => 0, ownerGone: () => {}, status: () => ({}),
    pauseBox: (box: string, until: number | null, reason: string | null) => (calls.push(['pause', box, until, reason]), box === 'nope' ? { error: 'no box nope' } : { box: `ssh-${box}`, until, view: { shown: 'paused' } }),
    resumeBox: (box: string) => (calls.push(['resume', box]), { box: `ssh-${box}`, was: null }),
    resetBox: (box: string) => (calls.push(['resetBox', box]), { box: `ssh-${box}`, cleared: [] }),
    resetDrain: (box: string) => (calls.push(['resetDrain', box]), { box: `ssh-${box}`, cleared: ['hang drain'], drain: { at: 1, by: 'hang', reason: 'hung' } }),
    boxDetail: (box: string) => (calls.push(['box', box]), { box: `ssh-${box}`, events: [] }),
  } as unknown as Runs
  const mk = async (r: Runs | null) => {
    const broker = new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(tmp('tb-st-'), 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', log: () => {} })
    const server = new BrokerServer(broker, r, () => {})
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
    return { server, ask }
  }
  const { server, ask } = await mk(runs)
  try {
    assert.deepEqual(await ask({ op: 'pause', box: 'd2', untilMs: 5000, reason: 'r' }), { t: 'pause', box: 'ssh-d2', until: 5000, view: { shown: 'paused' } })
    assert.deepEqual(await ask({ op: 'pause', box: 'd2' }), { t: 'pause', box: 'ssh-d2', until: null, view: { shown: 'paused' } })
    assert.deepEqual(await ask({ op: 'pause', box: 'nope' }), { t: 'error', error: 'no box nope' })
    assert.deepEqual(await ask({ op: 'pause', box: 'd2', untilMs: 'soon' }), { t: 'error', error: 'pause: untilMs must be a time in ms' })
    assert.deepEqual(await ask({ op: 'resume', box: 'd2' }), { t: 'resume', box: 'ssh-d2', was: null })
    assert.deepEqual(await ask({ op: 'resetBox', box: 'd2' }), { t: 'resetBox', box: 'ssh-d2', cleared: [] })
    assert.deepEqual(await ask({ op: 'resetDrain', box: 'd2' }), { t: 'resetDrain', box: 'ssh-d2', cleared: ['hang drain'], drain: { at: 1, by: 'hang', reason: 'hung' } })
    assert.deepEqual(await ask({ op: 'resetDrain' }), { t: 'error', error: 'resetDrain needs a box' })
    assert.deepEqual(await ask({ op: 'box', box: 'd2' }), { t: 'box', box: 'ssh-d2', events: [] })
    assert.deepEqual(await ask({ op: 'box' }), { t: 'error', error: 'box needs a box' })
    assert.deepEqual(calls, [['pause', 'd2', 5000, 'r'], ['pause', 'd2', null, null], ['pause', 'nope', null, null], ['resume', 'd2'], ['resetBox', 'd2'], ['resetDrain', 'd2'], ['box', 'd2']])
  } finally {
    await server.close()
  }
  const none = await mk(null)
  try {
    for (const op of ['pause', 'resume', 'resetBox', 'resetDrain', 'box']) assert.deepEqual(await none.ask({ op, box: 'x' }), { t: 'error', error: NOT_SET_UP })
  } finally {
    await none.server.close()
  }
})

test('old ops against the new server: {op:boxes}, {op:reset}, {op:drain} and {op:undrain} keep their reply shape (old clients send them)', async () => {
  const calls: unknown[][] = []
  const runs = {
    follow: () => null, cancel: () => false, resetQuarantine: () => 3, ownerGone: () => {}, status: () => ({}), boxesView: () => ({ speed: {}, retiredToday: 0, boxes: [] }),
    drainBox: (box: string, reason: string | null) => (calls.push(['drain', box, reason]), box === 'nope' ? { error: 'no box nope' } : { box: 'tbx-a', state: 'busy', deleted: false, kept: false }),
    undrainBox: (box: string) => (calls.push(['undrain', box]), { box: 'tbx-a', was: { at: 1, by: 'operator', reason: 'bad disk' } }),
  } as Runs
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
    // drain and undrain: no client sends them since Release B (#69); the server still answers an old one
    assert.deepEqual(await ask({ op: 'drain', box: 'a', reason: 'bad disk' }), { t: 'drain', box: 'tbx-a', state: 'busy', deleted: false, kept: false })
    assert.deepEqual(await ask({ op: 'drain', box: 'nope' }), { t: 'error', error: 'no box nope' })
    assert.deepEqual(await ask({ op: 'drain' }), { t: 'error', error: 'drain needs a box' })
    assert.deepEqual(await ask({ op: 'undrain', box: 'a' }), { t: 'undrain', box: 'tbx-a', was: { at: 1, by: 'operator', reason: 'bad disk' } })
    assert.deepEqual(calls, [['drain', 'a', 'bad disk'], ['drain', 'nope', null], ['undrain', 'a']])
    const st = (await ask({ op: 'status' })) as Record<string, unknown>
    assert.deepEqual(Object.keys(st), ['t', 'box', 'leases', 'boat', 'server'], 'status: fields only added')
  } finally {
    await server.close()
  }
})

test('the exports of cli.ts stay (spec §3.2)', () => {
  for (const name of ['main', 'askExit', 'EXIT_BUSY', 'EXIT_ADVISED', 'parseTtl', 'Conn', 'describeReason', 'peekText', 'fallbackCpus']) assert.ok(name in cli, name)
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

test('--no-boat was removed (#102): run and ask exit 2 with an error that names --here, before or after the suite name; nothing is asked', async () => {
  const s = await fakeServer((_r, send) => send({ t: 'ok' }))
  try {
    for (const argv of [['run', '--no-boat', 'unit', '--', 'true'], ['run', 'unit', '--no-boat', '--', 'true'], ['ask', '--no-boat', 'unit'], ['ask', 'unit', '--no-boat']]) {
      const r = await cliRun(argv, { sock: s.sock })
      assert.deepEqual([r.code, r.err], [2, 'test-broker: --no-boat was removed in v0.13.4: use --here (before the suite name)\n'], argv.join(' '))
    }
    assert.deepEqual(s.reqs.filter((r) => r.op === 'ask'), [])
  } finally {
    await s.close()
  }
})
