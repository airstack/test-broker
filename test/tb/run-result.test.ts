// `run`'s result file, test-broker-result/1 (spec §5.1, §5.1.1): every outcome row, the second-ask paths, signals,
// the atomic write, the env var kept from the command, a write that fails; `--here` and `--result-file` before vs
// after the suite name. A fake server speaks the socket protocol, so each answer is exact.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { makeOrigin, tmp } from '../harness.ts'
import { parseFlags } from '../../src/tb/cmd/common.ts'
import { RESULT_SCHEMA, runPrescan, runPrescanAll, writeResultFile, type RunResult } from '../../src/tb/cmd/run.ts'

const BIN = join(import.meta.dirname, '..', '..', 'bin', 'test-broker')
const box = { nproc: 8, load1: 7, leasedCpus: 0, freeCpus: 1, memAvailGb: 10 }
const KEYS = ['schema', 'outcome', 'exitCode', 'suite', 'run', 'remoteRun', 'where', 'retrySec', 'earlierPass', 'leaseLost', 'reason', 'brokerVersion']

type Reply = (req: Record<string, unknown>, send: (o: unknown) => void, n: number, c: Socket) => unknown

async function fakeServer(reply: Reply): Promise<{ sock: string; reqs: Record<string, unknown>[]; closed: Promise<void>; seen: (n: number) => Promise<void>; close: () => Promise<void> }> {
  const sock = join(tmp('tb-fake-'), 's.sock')
  const reqs: Record<string, unknown>[] = []
  const waits: { n: number; r: () => void }[] = []
  let onClose: () => void
  const closed = new Promise<void>((r) => (onClose = r))
  const conns = new Set<Socket>()
  const srv: Server = createServer((c) => {
    conns.add(c)
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        reqs.push(r)
        void reply(r, (o) => c.write(`${JSON.stringify(o)}\n`), reqs.length - 1, c)
        for (const w of waits.filter((x) => reqs.length >= x.n)) w.r()
      }
    })
    c.on('close', () => onClose())
    c.on('error', () => {})
  })
  await new Promise<void>((r) => srv.listen(sock, r))
  return {
    sock, reqs, closed,
    seen: (n) => (reqs.length >= n ? Promise.resolve() : new Promise<void>((r) => waits.push({ n, r }))),
    close: () => new Promise<void>((r) => {
      for (const c of conns) c.destroy()
      srv.close(() => r())
    }),
  }
}

let work: string | null = null
const worktree = () => (work ??= makeOrigin(join(tmp('tb-res-'), 'o'), 'me/app').work)

function start(args: string[], o: { sock: string; env?: Record<string, string>; cwd?: string }): { p: ChildProcess; out: () => string; done: Promise<{ code: number; out: string; err: string }> } {
  const env: Record<string, string | undefined> = { ...process.env, TEST_BROKER_SOCKET: o.sock, FORCE_COLOR: '1', NO_COLOR: '', ...o.env }
  delete env.TEST_BROKER_RESULT_FILE
  if (o.env?.TEST_BROKER_RESULT_FILE) env.TEST_BROKER_RESULT_FILE = o.env.TEST_BROKER_RESULT_FILE
  const p = spawn(BIN, args, { cwd: o.cwd ?? worktree(), env })
  let out = ''
  let err = ''
  p.stdout!.on('data', (d) => (out += d))
  p.stderr!.on('data', (d) => (err += d))
  return { p, out: () => out, done: new Promise((resolve) => p.on('close', (code, sig) => resolve({ code: code ?? (sig ? -1 : -2), out, err }))) }
}
const cliRun = (args: string[], o: { sock: string; env?: Record<string, string>; cwd?: string }) => start(args, o).done

const resultPath = () => join(tmp('tb-rf-'), 'result.json')
const read = (f: string): RunResult => {
  const r = JSON.parse(readFileSync(f, 'utf8'))
  assert.deepEqual(Object.keys(r), KEYS, 'every field, always present')
  assert.equal(r.schema, RESULT_SCHEMA)
  return r
}
/** the fields that vary by row (schema and brokerVersion are checked by `read`) */
const pick = (r: RunResult) => {
  const { schema: _s, brokerVersion: _v, ...rest } = r
  return rest
}
const base = { suite: 'unit', run: null, remoteRun: null, where: null, retrySec: null, earlierPass: null, leaseLost: false, reason: null }

const local = (runId?: string) => ({ t: 'answer', answer: { decision: 'local', local: { lease: 'L-1', cpus: 2, locks: [], ...(runId ? { runId } : {}) }, box } })
const boat = (run: string) => ({ t: 'answer', answer: { decision: 'boat', boat: { run, shards: 1, follow: `test-broker logs ${run} -f` }, box } })
const done = (run: string, code: number, receipt: string, notStarted = false) => ({ t: 'run', run, event: { t: 'done', code, receipt, ...(notStarted ? { notStarted: true } : {}) } })

test('prescan: --here is taken as the flag and --result-file is taken out, before the suite name only; after it, suite args', () => {
  const p = (argv: string[]) => parseFlags(runPrescan(argv)!)
  assert.deepEqual(p(['--here', 'unit', '--', 'x']), { flags: { here: true }, rest: ['unit'], cmd: ['x'] })
  assert.deepEqual(p(['unit', '--here', '--', 'x']), { flags: {}, rest: ['unit', '--here'], cmd: ['x'] })
  assert.deepEqual(runPrescanAll(['--result-file', 'r.json', '--cpus', '2', 'unit', '--', 'x']), { argv: ['--cpus', '2', 'unit', '--', 'x'], resultFile: 'r.json' })
  assert.deepEqual(runPrescanAll(['--result-file=r.json', 'unit', '--', 'x']), { argv: ['unit', '--', 'x'], resultFile: 'r.json' })
  assert.deepEqual(p(['unit', '--result-file', 'r.json', '--', 'x']), { flags: {}, rest: ['unit', '--result-file', 'r.json'], cmd: ['x'] })
  assert.deepEqual(runPrescanAll(['unit', '--result-file', 'r.json', '--', 'x']).resultFile, undefined)
  // a missing value: an error (exit 2), and no path from the flag
  assert.equal(runPrescanAll(['--result-file']).error, '--result-file needs a value: <path>')
  assert.equal(runPrescanAll(['--result-file', '--here', 'unit']).error, '--result-file needs a value: <path>')
  assert.equal(runPrescanAll(['--result-file=', 'unit']).resultFile, undefined)
  assert.throws(() => runPrescan(['--result-file']), /--result-file needs a value/)
  // help still wins
  assert.equal(runPrescanAll(['--result-file', '--help']).argv, null)
})

test('run --help: --here and --result-file shown, no --no-boat (removed, #102); the result file and signals', async () => {
  const h = await cliRun(['run', '--help'], { sock: '/nonexistent', env: { FORCE_COLOR: '', NO_COLOR: '1' } })
  assert.equal(h.code, 0)
  assert.match(h.out, /^ {6}--here {16}run on this machine only/m)
  assert.match(h.out, /^ {6}--result-file <path> {2}write the result/m)
  assert.doesNotMatch(h.out, /--no-boat/)
  assert.match(h.out, /test-broker-result\/1/)
  assert.match(h.out, /128 \+ n: a signal/)
})

test('--here before the suite asks with here; after it, it is a suite arg', async () => {
  const s = await fakeServer((r, send) => (r.op === 'ask' ? send(local()) : send({ t: 'ok' })))
  try {
    const a = await cliRun(['run', '--here', 'unit', '--', 'true'], { sock: s.sock })
    assert.equal(a.code, 0, a.err)
    assert.deepEqual([s.reqs[0].flags, s.reqs[0].args], [{ here: true, noBoat: true }, []])
    const b = await cliRun(['run', 'unit', '--here', '--', 'true'], { sock: s.sock })
    assert.equal(b.code, 0, b.err)
    assert.deepEqual([s.reqs[2].flags, s.reqs[2].args], [{ here: false }, ['--here']])
  } finally {
    await s.close()
  }
})

test('pass and fail here: the runs.db id as run; 127 when the command cannot start; the env var is not in the command\'s env', async () => {
  const s = await fakeServer((r, send) => (r.op === 'ask' ? send(local('L-1-abc')) : send({ t: 'ok' })))
  try {
    const f = resultPath()
    const a = await cliRun(['run', '--result-file', f, 'unit', '--', 'sh', '-c', 'echo "rf=${TEST_BROKER_RESULT_FILE-unset}"'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: join(tmp('tb-x-'), 'other.json') } })
    assert.deepEqual([a.code, a.out], [0, 'rf=unset\n'])
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'pass', exitCode: 0, run: 'L-1-abc', where: 'here' })
    assert.equal(statSync(f).mode & 0o777, 0o600)
    const b = await cliRun(['run', 'unit', '--', 'sh', '-c', 'echo "rf=${TEST_BROKER_RESULT_FILE-unset}"; exit 3'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.deepEqual([b.code, b.out], [3, 'rf=unset\n'])
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'fail', exitCode: 3, run: 'L-1-abc', where: 'here' })
    const c = await cliRun(['run', 'unit', '--', join(tmp('tb-x-'), 'no-such-command')], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(c.code, 127)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'fail', exitCode: 127, run: 'L-1-abc', where: 'here' })
  } finally {
    await s.close()
  }
})

test('pass, fail and error remote; the server lost while following', async () => {
  const cases: [number, string, Partial<RunResult>][] = [
    [0, 'PASS a default 3s tbx-1\nRESULT: PASS', { outcome: 'pass' }],
    [1, 'FAIL a default 3s tbx-1\nRESULT: FAIL', { outcome: 'fail' }],
    [2, '  test-broker error: no snapshot\n\nRESULT: FAIL', { outcome: 'error', reason: 'no snapshot' }],
  ]
  for (const [code, receipt, want] of cases) {
    const s = await fakeServer((r, send) => {
      send(boat('tb-9-r'))
      send({ t: 'run', run: 'tb-9-r', event: { t: 'log', shard: 'a', data: 'hi\n' } })
      send(done('tb-9-r', code, receipt))
    })
    try {
      const f = resultPath()
      const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
      assert.equal(r.code, code)
      assert.deepEqual(pick(read(f)), { ...base, exitCode: code, run: 'tb-9-r', where: 'remote', ...want })
    } finally {
      await s.close()
    }
  }
  const s = await fakeServer((_r, send, _n, c) => {
    send(boat('tb-9-l'))
    setImmediate(() => c.destroy())
  })
  try {
    const f = resultPath()
    const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(r.code, 2)
    assert.match(r.err, /lost the daemon while following tb-9-l/)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'error', exitCode: 2, run: 'tb-9-l', where: 'remote', reason: 'lost the daemon while following tb-9-l' })
  } finally {
    await s.close()
  }
})

test('local-pass and local-fail: a remote run that did not start, then the run here (remoteRun names it)', async () => {
  for (const code of [0, 4]) {
    const s = await fakeServer((r, send, n) => {
      if (r.op === 'ask' && n === 0) {
        send(boat('tb-2-x'))
        send(done('tb-2-x', 3, 'RESULT: FAIL', true))
      } else if (r.op === 'ask') send(local('L-1-def'))
      else send({ t: 'ok' })
    })
    try {
      const f = resultPath()
      const r = await cliRun(['run', 'unit', '--', 'sh', '-c', `exit ${code}`], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
      assert.equal(r.code, code)
      assert.match(r.out, /RESULT: LOCAL-(PASS|FAIL) \(local fallback; remote run tb-2-x not started\)\n$/)
      assert.deepEqual(pick(read(f)), { ...base, outcome: code ? 'local-fail' : 'local-pass', exitCode: code, run: 'L-1-def', remoteRun: 'tb-2-x', where: 'here' })
    } finally {
      await s.close()
    }
  }
})

test('the second ask fails, closes or times out: the command runs directly, RESULT: LOCAL-…, local-pass / local-fail', async () => {
  const second: [string, (send: (o: unknown) => void, c: Socket) => void, Record<string, string>][] = [
    ['error', (send) => send({ t: 'error', error: 'boom' }), {}],
    ['answer error', (send) => send({ t: 'answer', answer: { decision: 'error', error: 'bad config' } }), {}],
    ['closed', (_send, c) => c.destroy(), {}],
    ['timeout', () => {}, { TEST_BROKER_ANSWER_MS: '400', TEST_BROKER_SLOW_MS: '200' }],
  ]
  for (const [what, reply, env] of second) {
    for (const code of [0, 5]) {
      const s = await fakeServer((r, send, n, c) => {
        if (n === 0) {
          send(boat('tb-4-y'))
          send(done('tb-4-y', 3, 'RESULT: FAIL', true))
        } else reply(send, c)
      })
      try {
        const f = resultPath()
        const r = await cliRun(['run', 'unit', '--', 'sh', '-c', `exit ${code}`], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f, ...env } })
        assert.equal(r.code, code, `${what}: ${r.err}`)
        assert.match(r.err, /running the command directly with TEST_BROKER_CPUS=/, what)
        assert.match(r.out, /RESULT: LOCAL-(PASS|FAIL) \(local fallback; remote run tb-4-y not started\)\n$/, what)
        assert.deepEqual(pick(read(f)), { ...base, outcome: code ? 'local-fail' : 'local-pass', exitCode: code, remoteRun: 'tb-4-y', where: 'here' }, what)
      } finally {
        await s.close()
      }
    }
  }
})

test('busy (75): retrySec; after a remote run that did not start, remoteRun names it', async () => {
  const busy = { t: 'answer', answer: { decision: 'busy', busy: { reasons: [{ kind: 'load', freeCpus: 1, needCpus: 2 }], retryAfterSec: 30 }, box } }
  const s = await fakeServer((_r, send) => send(busy))
  try {
    const f = resultPath()
    const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(r.code, 75)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'busy', exitCode: 75, retrySec: 30 })
  } finally {
    await s.close()
  }
  const s2 = await fakeServer((_r, send, n) => {
    if (n === 0) {
      send(boat('tb-5-z'))
      send(done('tb-5-z', 3, 'RESULT: FAIL', true))
    } else send(busy)
  })
  try {
    const f = resultPath()
    const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s2.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(r.code, 75)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'busy', exitCode: 75, retrySec: 30, remoteRun: 'tb-5-z' })
  } finally {
    await s2.close()
  }
})

test('no-result (75): a heavy suite whose remote run did not start; where remote, retrySec, reason', async () => {
  const boatWhy = 'remote run tb-3-q not started, and `unit` is a heavy suite: it does not fall back to this machine'
  const s = await fakeServer((_r, send, n) => {
    if (n === 0) {
      send(boat('tb-3-q'))
      send(done('tb-3-q', 3, 'RESULT: FAIL', true))
    } else send({ t: 'answer', answer: { decision: 'busy', busy: { reasons: [], retryAfterSec: 60, boatWhy, noFallback: true }, box } })
  })
  try {
    const f = resultPath()
    const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(r.code, 75)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'no-result', exitCode: 75, run: 'tb-3-q', where: 'remote', retrySec: 60, reason: boatWhy })
  } finally {
    await s.close()
  }
})

test('refused (76): the first advise check as reason; earlierPass from the answer, else null', async () => {
  const message = 'test-broker: `unit` was not run. It is a heavy suite, and:\n  - This exact code already passed `unit` at 10:00 UTC (L-3-x, local).\n  - Today\'s budget is spent.\n\nadvice'
  const earlierPass = { suite: 'unit', at: '2026-12-10T10:00:00.000Z', run: 'L-3-x' }
  for (const ep of [earlierPass, undefined]) {
    const s = await fakeServer((_r, send) => send({ t: 'answer', answer: { decision: 'advise', advise: { message, checks: ['sameTree', 'budget'], ...(ep ? { earlierPass: ep } : {}) } } }))
    try {
      const f = resultPath()
      const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
      assert.deepEqual([r.code, r.err], [76, `${message}\n`])
      assert.deepEqual(pick(read(f)), { ...base, outcome: 'refused', exitCode: 76, earlierPass: ep ?? null, reason: 'This exact code already passed `unit` at 10:00 UTC (L-3-x, local).' })
    } finally {
      await s.close()
    }
  }
})

test('direct: the server down, not in a worktree, a first ask that errors or times out', async () => {
  const f = resultPath()
  const none = join(tmp('tb-none-'), 'none.sock')
  const a = await cliRun(['run', 'unit', '--', 'sh', '-c', 'echo "rf=${TEST_BROKER_RESULT_FILE-unset}"; exit 6'], { sock: none, env: { TEST_BROKER_RESULT_FILE: f } })
  assert.deepEqual([a.code, a.out], [6, 'rf=unset\n'])
  assert.deepEqual(pick(read(f)), { ...base, outcome: 'direct', exitCode: 6, where: 'here', reason: `test-brokerd is not running (no answer on ${none})` })
  const b = await cliRun(['run', 'unit', '--', 'true'], { sock: none, env: { TEST_BROKER_RESULT_FILE: f }, cwd: tmp('tb-nogit-') })
  assert.equal(b.code, 0)
  assert.deepEqual(pick(read(f)), { ...base, outcome: 'direct', exitCode: 0, where: 'here', reason: 'not inside a git worktree' })
  for (const [what, reply, env, reason] of [
    ['error', (send: (o: unknown) => void) => send({ t: 'error', error: 'boom' }), {}, 'daemon error: boom'],
    ['answer error', (send: (o: unknown) => void) => send({ t: 'answer', answer: { decision: 'error', error: 'no suite "unit"' } }), {}, 'no suite "unit"'],
    ['timeout', () => {}, { TEST_BROKER_ANSWER_MS: '400', TEST_BROKER_SLOW_MS: '200' }, 'no answer from test-brokerd within 0.4s'],
  ] as const) {
    const s = await fakeServer((_r, send) => reply(send))
    try {
      const r = await cliRun(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f, ...env } })
      assert.equal(r.code, 0, what)
      assert.deepEqual(pick(read(f)), { ...base, outcome: 'direct', exitCode: 0, where: 'here', reason }, what)
    } finally {
      await s.close()
    }
  }
})

test('error (2): a tree with the old key boat (#69) runs nothing: exit 2, the rename message, the result file says error', async () => {
  const f = resultPath()
  const msg = '.test-broker.json: "boat" is the old name of "remote" (test-broker v0.13.0): rename it'
  const s = await fakeServer((_r, send) => send({ t: 'answer', answer: { decision: 'error', error: msg, fatal: true } }))
  try {
    const marker = join(tmp('tb-ran-'), 'ran')
    const r = await cliRun(['run', 'unit', '--', 'sh', '-c', `touch ${marker}`], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(r.code, 2, r.out + r.err)
    assert.ok(!existsSync(marker), 'the command never ran')
    assert.match(r.err, /"boat" is the old name of "remote".*Nothing ran: this tree is older than test-broker v0\.13\.0; update it/)
    const res = read(f)
    assert.deepEqual([res.outcome, res.exitCode], ['error', 2])
  } finally {
    await s.close()
  }
})

test('error (2): bad arguments; a bad --result-file value writes to the env var\'s path, else nowhere', async () => {
  const none = join(tmp('tb-none-'), 'none.sock')
  const f = resultPath()
  const a = await cliRun(['run', '--bogus', 'unit', '--', 'true'], { sock: none, env: { TEST_BROKER_RESULT_FILE: f } })
  assert.deepEqual([a.code, a.err], [2, 'test-broker: unknown option --bogus\n'])
  assert.deepEqual(pick(read(f)), { ...base, suite: null, outcome: 'error', exitCode: 2, reason: 'unknown option --bogus' })
  const b = await cliRun(['run', '--result-file', f, 'unit'], { sock: none })
  assert.equal(b.code, 2)
  assert.deepEqual(pick(read(f)), { ...base, suite: null, outcome: 'error', exitCode: 2, reason: 'usage: test-broker run [flags] <suite> [suite args…] -- <command…>' })
  const g = resultPath()
  const c = await cliRun(['run', '--result-file', '--cpus', '2', 'unit', '--', 'true'], { sock: none, env: { TEST_BROKER_RESULT_FILE: g } })
  assert.deepEqual([c.code, c.err], [2, 'test-broker: --result-file needs a value: <path>\n'])
  assert.deepEqual(pick(read(g)), { ...base, suite: null, outcome: 'error', exitCode: 2, reason: '--result-file needs a value: <path>' })
  const dir = tmp('tb-rf-')
  const d = await cliRun(['run', '--result-file'], { sock: none, cwd: dir })
  assert.equal(d.code, 2)
  assert.deepEqual(readdirSync(dir), [])
  // help writes nothing
  const h = resultPath()
  const e = await cliRun(['run', '--result-file', h, '--help'], { sock: none })
  assert.equal(e.code, 0)
  assert.equal(existsSync(h), false)
})

test('interrupted: a signal while waiting for the answer, or while following, closes the connection; exit 128 + n', async () => {
  const s = await fakeServer(() => {})
  try {
    const f = resultPath()
    const r = start(['run', 'unit', '--', 'true'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    await s.seen(1)
    r.p.kill('SIGINT')
    const x = await r.done
    await s.closed
    assert.equal(x.code, 130)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'interrupted', exitCode: 130 })
  } finally {
    await s.close()
  }
  const s2 = await fakeServer((_r, send) => {
    send(boat('tb-6-w'))
    send({ t: 'run', run: 'tb-6-w', event: { t: 'log', shard: 'a', data: 'started\n' } })
  })
  try {
    const f = resultPath()
    const r = start(['run', 'unit', '--', 'true'], { sock: s2.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    await new Promise<void>((ok) => r.p.stdout!.on('data', () => r.out().includes('[a] started\n') && ok()))
    r.p.kill('SIGTERM')
    const x = await r.done
    await s2.closed
    assert.equal(x.code, 143)
    assert.doesNotMatch(x.err, /lost the daemon/)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'interrupted', exitCode: 143, run: 'tb-6-w', where: 'remote' })
  } finally {
    await s2.close()
  }
  // the second ask, after a remote run that did not start: SIGHUP
  const s3 = await fakeServer((_r, send, n) => {
    if (n === 0) {
      send(boat('tb-7-v'))
      send(done('tb-7-v', 3, 'RESULT: FAIL', true))
    }
  })
  try {
    const f = resultPath()
    const r = start(['run', 'unit', '--', 'true'], { sock: s3.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    await s3.seen(2)
    r.p.kill('SIGHUP')
    const x = await r.done
    assert.equal(x.code, 129)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'interrupted', exitCode: 129 })
  } finally {
    await s3.close()
  }
})

test('a signal while the command runs here goes to the command, as before (its code, pass/fail)', async () => {
  const s = await fakeServer((r, send) => (r.op === 'ask' ? send(local('L-1-sig')) : send({ t: 'ok' })))
  try {
    const f = resultPath()
    const r = start(['run', 'unit', '--', 'sh', '-c', 'trap "exit 9" TERM; echo ready; while :; do sleep 0.05; done'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    await new Promise<void>((ok) => r.p.stdout!.on('data', () => r.out().includes('ready') && ok()))
    r.p.kill('SIGTERM')
    const x = await r.done
    assert.equal(x.code, 9)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'fail', exitCode: 9, run: 'L-1-sig', where: 'here' })
  } finally {
    await s.close()
  }
})

test('the lease lost during a run here: leaseLost', async () => {
  const s = await fakeServer((_r, send, _n, c) => {
    send(local('L-1-gone'))
    setTimeout(() => c.destroy(), 50)
  })
  try {
    const f = resultPath()
    const r = await cliRun(['run', 'unit', '--', 'sh', '-c', 'sleep 0.5'], { sock: s.sock, env: { TEST_BROKER_RESULT_FILE: f } })
    assert.equal(r.code, 0)
    assert.match(r.err, /the lease was lost/)
    assert.deepEqual(pick(read(f)), { ...base, outcome: 'pass', exitCode: 0, run: 'L-1-gone', where: 'here', leaseLost: true })
  } finally {
    await s.close()
  }
})

test('the file: relative to the current dir, the flag over the env var, written by rename (0600, a new inode, no temp left)', async () => {
  const none = join(tmp('tb-none-'), 'none.sock')
  const dir = tmp('tb-rel-')
  // an old file, 0644: replaced, not written in place
  writeFileSync(join(dir, 'r.json'), 'old', { mode: 0o644 })
  const ino = statSync(join(dir, 'r.json')).ino
  const envFile = join(tmp('tb-env-'), 'env.json')
  const r = await cliRun(['run', '--result-file', 'r.json', 'unit', '--', 'true'], { sock: none, cwd: dir, env: { TEST_BROKER_RESULT_FILE: envFile } })
  assert.equal(r.code, 0)
  const st = statSync(join(dir, 'r.json'))
  assert.equal(st.mode & 0o777, 0o600)
  assert.notEqual(st.ino, ino)
  assert.equal(read(join(dir, 'r.json')).outcome, 'direct')
  assert.equal(existsSync(envFile), false, 'the flag wins')
  assert.deepEqual(readdirSync(dir), ['r.json'])
  // the env var's relative path, against the current dir too
  const e = await cliRun(['run', 'unit', '--', 'true'], { sock: none, cwd: dir, env: { TEST_BROKER_RESULT_FILE: 'e.json' } })
  assert.equal(e.code, 0)
  assert.equal(read(join(dir, 'e.json')).outcome, 'direct')
})

test('a write that fails: one warning, the exit code unchanged, no temp file left', async () => {
  const none = join(tmp('tb-none-'), 'none.sock')
  const bad = join(tmp('tb-gone-'), 'no-such-dir', 'r.json')
  const r = await cliRun(['run', 'unit', '--', 'sh', '-c', 'exit 4'], { sock: none, env: { TEST_BROKER_RESULT_FILE: bad } })
  assert.equal(r.code, 4)
  const warnings = r.err.split('\n').filter((l) => l.includes('result file'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^test-broker: warning: cannot write the result file .*no-such-dir\/r\.json: ENOENT/)
  // a dir as the path: the rename fails; the temp file is removed
  const dir = tmp('tb-isdir-')
  const target = join(dir, 'taken')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(target)
  writeFileSync(join(target, 'x'), '')
  const ok = writeResultFile(target, { schema: RESULT_SCHEMA, outcome: 'pass', exitCode: 0, suite: 's', run: null, remoteRun: null, where: 'here', retrySec: null, earlierPass: null, leaseLost: false, reason: null, brokerVersion: null })
  assert.equal(ok, false)
  assert.deepEqual(readdirSync(dir), ['taken'])
})
