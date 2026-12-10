// The "Run tests" group: run, ask, hint. `run`'s output and exit codes are a contract (spec §3.1): airship reads
// them, so nothing here is styled and every line stays as it is.
import type { BoatPeek } from '../boat-side.ts'
import type { Answer, PeekInfo } from '../broker.ts'
import { execFileSync, spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { socketPath } from '../machine-config.ts'
import { loadRepoConfig, pickPassEnv } from '../repo-config.ts'
import { parseDuration, type Ctx } from '../../core/clikit.ts'
import { boxLine, Conn, describeReason, oldNotRunning, parseFlags, UsageError, warn, within, worktreeRoot } from './common.ts'

export const EXIT_BUSY = 75
/** a heavy run steered off: nothing ran; the message says why and how to run it anyway */
export const EXIT_ADVISED = 76
// how long `run` waits for the daemon's answer before it runs the command here. A Boat placement can be slow under load,
// and a run that gives up too soon runs the whole suite here with no lease, so wait well past a normal answer (about
// a second); say so after SLOW_ANSWER_MS.
const ANSWER_TIMEOUT_MS = Number(process.env.TEST_BROKER_ANSWER_MS) || 60_000
const SLOW_ANSWER_MS = Math.min(Number(process.env.TEST_BROKER_SLOW_MS) || 10_000, ANSWER_TIMEOUT_MS)
/** TEST_BROKER_CPUS for a run that goes direct while the daemon is up (slow or erroring): a quarter of the machine,
 *  so a fallback run can't swamp the box the daemon is sharing out */
export const fallbackCpus = (nproc: number) => Math.max(1, Math.floor(nproc / 4))

/** '60m', '2h', '90s', '1d' or a bare number of minutes → minutes, up to `maxMin` (default 24 h); null: not a duration */
export function parseTtl(v: string, maxMin = 1440): number | null {
  return parseDuration(v, maxMin)
}

/**
 * `run`'s own look at the flags before the suite name (new in v1): `-h`/`--help` prints the help, `--no-color` is
 * taken out. After the suite name both stay suite args, as before. Returns null for help.
 */
export function runPrescan(argv: string[]): string[] | null {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--' || !a.startsWith('-')) return [...out, ...argv.slice(i)]
    if (a === '-h' || a === '--help') return null
    if (a === '--no-color') continue
    out.push(a)
    if (a === '--cpus' && i + 1 < argv.length) out.push(argv[++i])
  }
  return out
}

/** Run `cmd` here and return its exit code (128+n for a signal). Signals to us go to it; we wait for it. */
function runHere(cmd: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env })
    const fwd = (sig: NodeJS.Signals) => () => p.kill(sig)
    const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => [s, fwd(s)] as const)
    for (const [s, h] of handlers) process.on(s, h)
    p.on('error', (e) => {
      warn(`cannot run ${cmd[0]}: ${e.message}`)
      resolve(127)
    })
    p.on('exit', (code, sig) => {
      for (const [s, h] of handlers) process.off(s, h)
      resolve(code ?? 128 + (sig ? (({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1, SIGKILL: 9 }) as Record<string, number>)[sig] ?? 1 : 1))
    })
  })
}

/**
 * Follow a Boat run to its end. `fallback`: a run that ends not started goes on here, so its receipt has no RESULT
 * line (the run here gives the RESULT; #3).
 */
async function followRun(c: Conn, run: string, fallback = false): Promise<{ code: number; notStarted: boolean }> {
  const partial = new Map<string, string>()
  const out = (shard: string, data: string) => {
    const s = (partial.get(shard) ?? '') + data
    const lines = s.split('\n')
    partial.set(shard, lines.pop()!)
    for (const l of lines) process.stdout.write(`[${shard}] ${l}\n`)
  }
  for (;;) {
    const m = await c.next()
    if (!m) {
      warn(`lost the daemon while following ${run}`)
      return { code: 2, notStarted: false }
    }
    if (m.t !== 'run') continue
    const e = m.event
    if (e.t === 'log') out(e.shard, e.data)
    else if (e.t === 'state') process.stderr.write(`test-broker: ${e.shard ? `[${e.shard}] ` : ''}${e.state}${e.message ? `: ${e.message}` : ''}\n`)
    else if (e.t === 'done') {
      for (const [shard, rest] of partial) if (rest) process.stdout.write(`[${shard}] ${rest}\n`)
      const notStarted = !!(e as { notStarted?: boolean }).notStarted
      const receipt = notStarted && fallback ? e.receipt?.replace(/^RESULT: .*$/m, `Boat run ${run} not started: asking again without Boat`) : e.receipt
      if (receipt) process.stdout.write(`\n${receipt}\n`)
      return { code: e.code, notStarted }
    }
  }
}

export async function cmdRun(ctx: Ctx): Promise<number> {
  const argv = runPrescan(ctx.argv)
  if (!argv) {
    process.stdout.write(ctx.help())
    return 0
  }
  const { flags, rest, cmd } = parseFlags(argv)
  if (!rest.length || !cmd.length) throw new UsageError('usage: test-broker run [flags] <suite> [suite args…] -- <command…>')
  const [suite, ...args] = rest
  const direct = (why: string) => {
    warn(`${why}; running the command directly`)
    return runHere(cmd, process.env)
  }
  // the daemon is up but gave no usable answer: run here, at a capped CPU share (the daemon can't count this run)
  const capped = (why: string) => {
    const cpus = fallbackCpus(availableParallelism())
    warn(`${why}; running the command directly with TEST_BROKER_CPUS=${cpus}`)
    return runHere(cmd, { ...process.env, TEST_BROKER_CPUS: String(cpus) })
  }
  let root: string
  try {
    root = worktreeRoot()
  } catch (e) {
    return direct((e as Error).message)
  }
  const c = await Conn.open()
  if (!c) return direct(`test-brokerd is not running (no answer on ${socketPath()})`)
  let noBoat = !!flags.noBoat
  // the caller's values of the repo's boat.passEnv names go to a Boat run (#8); an unreadable config passes none (the
  // daemon reads it too, and says why)
  let env: Record<string, string> = {}
  try {
    env = pickPassEnv(loadRepoConfig(root), process.env)
  } catch {}
  // a Boat run that did not start: the run here gives the RESULT line, and names it (#3)
  let notStartedRun: string | null = null
  const result = (code: number) => {
    // LOCAL-PASS / LOCAL-FAIL: a script that reads `RESULT: PASS|FAIL` as a gate result does not take this one (#31)
    if (notStartedRun) process.stdout.write(`\nRESULT: LOCAL-${code === 0 ? 'PASS' : 'FAIL'} (local fallback; Boat run ${notStartedRun} not started)\n`)
    return code
  }
  for (;;) {
    const confirm = process.env.TEST_BROKER_CONFIRM?.trim() || undefined
    c.send({ op: 'ask', root, suite, args, env, flags: { cpus: flags.cpus, noBoat, forceLoad: flags.forceLoad, ...(confirm ? { confirm } : {}), ...(notStartedRun ? { fallbackOf: notStartedRun } : {}), ...(process.env.TEST_BROKER_LOCAL_FALLBACK === '1' ? { allowLocal: true } : {}) }, pid: process.pid, hold: true })
    // the daemon answers in about a second; a slow one must not hold the dev up (closing drops what it would grant)
    const answer = c.next()
    let m = await within(answer, SLOW_ANSWER_MS)
    if (m === undefined && ANSWER_TIMEOUT_MS > SLOW_ANSWER_MS) {
      warn(`test-brokerd has not answered in ${SLOW_ANSWER_MS / 1000}s; waiting up to ${ANSWER_TIMEOUT_MS / 1000}s`)
      m = await within(answer, ANSWER_TIMEOUT_MS - SLOW_ANSWER_MS)
    }
    if (!m || m.t !== 'answer') {
      c.close()
      return result(await capped(m?.t === 'error' ? `daemon error: ${m.error}` : m ? 'unexpected reply from the daemon' : m === null ? 'test-brokerd closed the connection' : `no answer from test-brokerd within ${ANSWER_TIMEOUT_MS / 1000}s`))
    }
    const a = m.answer
    if (flags.json) process.stdout.write(`${JSON.stringify(a)}\n`)
    if (a.decision === 'error') {
      c.close()
      return result(await capped(a.error))
    }
    if (a.decision === 'advise') {
      c.close()
      process.stderr.write(`${a.advise.message}\n`)
      return EXIT_ADVISED
    }
    if (a.decision === 'busy') {
      c.close()
      if (a.busy.noFallback) warn(`Boat run ${notStartedRun} gave no test result (not started, or box faults only), and this heavy suite does not run here instead: not run. Ask again in about ${a.busy.retryAfterSec}s.`)
      else warn(`busy — not started. Retry in about ${a.busy.retryAfterSec}s, ask with fewer --cpus, or run the direct command.`)
      for (const r of a.busy.reasons) warn(`  ${describeReason(r)}`)
      if (a.busy.boatWhy) warn(`  boat: ${a.busy.boatWhy}`)
      warn(`  ${boxLine(a)}`)
      return EXIT_BUSY
    }
    if (a.decision === 'local') {
      warn(`running here with ${a.local.cpus} CPU(s) (lease ${a.local.lease}${a.local.locks.length ? `, locks ${a.local.locks.join(', ')}` : ''})${a.boatWhy ? `; boat: ${a.boatWhy}` : ''}`)
      let lost = false
      c.s.once('close', () => (lost = true))
      const code = await runHere(cmd, { ...process.env, TEST_BROKER_CPUS: String(a.local.cpus), TEST_BROKER_LEASE: a.local.lease })
      if (lost) warn('the daemon went away during the run; the lease was lost')
      else {
        c.send({ op: 'done', lease: a.local.lease, code })
        await c.next()
      }
      c.close()
      return result(code)
    }
    warn(`running on Boat: ${a.boat.run} (${a.boat.shards} shard(s)); Ctrl-C cancels it`)
    const r = await followRun(c, a.boat.run, !noBoat)
    if (r.notStarted && !noBoat) {
      warn('Boat did not start in time; asking again without Boat')
      noBoat = true
      notStartedRun = a.boat.run
      continue
    }
    c.close()
    return r.code
  }
}

export async function cmdAsk(ctx: Ctx): Promise<number> {
  const { flags, rest } = parseFlags(ctx.argv)
  if (rest.length !== 1) throw new UsageError('usage: test-broker ask <suite> [flags]')
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  c.send({ op: 'ask', root: worktreeRoot(), suite: rest[0], flags: { cpus: flags.cpus, noBoat: flags.noBoat, forceLoad: flags.forceLoad }, pid: process.pid, hold: false })
  const m = await c.next()
  c.close()
  if (!m || m.t !== 'answer') {
    warn(m?.t === 'error' ? m.error : 'no answer')
    return 2
  }
  const a = m.answer
  if (flags.json) process.stdout.write(`${JSON.stringify(a)}\n`)
  else if (a.decision === 'error') warn(a.error)
  else if (a.decision === 'busy') {
    process.stdout.write(`busy (retry in about ${a.busy.retryAfterSec}s)\n`)
    for (const r of a.busy.reasons) process.stdout.write(`  ${describeReason(r)}\n`)
    process.stdout.write(`  ${boxLine(a)}\n`)
  } else if (a.decision === 'local') process.stdout.write(`local: ${a.local.cpus} CPU(s)${a.boatWhy ? ` (boat: ${a.boatWhy})` : ''}\n  ${boxLine(a)}\n`)
  if (!flags.json && a.decision === 'busy' && askExit(a) === 0) process.stdout.write('  (busy here, but Boat would run it now: a run goes to Boat)\n')
  if (!flags.json && (a.decision === 'local' || a.decision === 'busy') && a.peek) process.stdout.write(peekText(a.peek))
  return askExit(a)
}

/** `ask`'s exit code: a suite Boat would run now is not busy, however busy this machine is */
export function askExit(a: Answer): number {
  if (a.decision === 'error') return 2
  if (a.decision !== 'busy') return 0
  const b = a.peek?.boat
  return b && b.shards.length && b.shards.every((s) => s.how !== 'none') ? 0 : EXIT_BUSY
}

/** `hint`: one line to the daemon, no wait for anything but its ok (1 s at most); always exit 0 unless misused */
export async function cmdHint(ctx: Ctx): Promise<number> {
  const argv = ctx.argv
  let worktree: string | null = null
  let ttlMin: number | null = null
  let gone = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--worktree') worktree = argv[++i] ?? null
    else if (a === '--ttl') {
      ttlMin = parseTtl(argv[++i] ?? '')
      if (ttlMin == null) throw new UsageError('--ttl takes a duration up to 24h: 30m, 2h, 90s or minutes')
    } else if (a === '--gone') gone = true
    else throw new UsageError('usage: test-broker hint --worktree <path> [--ttl 60m] [--gone]')
  }
  if (!worktree) throw new UsageError('usage: test-broker hint --worktree <path> [--ttl 60m] [--gone]')
  // the worktree's top level, as a run's ask names it; a gone worktree no longer there: the path as given
  let root = resolve(worktree)
  try {
    root = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() || root
  } catch {
    if (!gone) return 0
  }
  const c = await Conn.open()
  if (!c) return 0
  c.send({ op: 'hint', root, gone, ...(ttlMin != null ? { ttlMin } : {}) })
  await within(c.next(), 1000)
  c.close()
  return 0
}

/** a peek's Boat part and steering, for people and agents deciding whether to run now */
export function peekText(p: PeekInfo): string {
  const L: string[] = []
  const b = p.boat
  if (b) {
    const what = (s: BoatPeek['shards'][number]) =>
      s.how === 'shared' || s.how === 'reused' ? `now on ${s.box} (${s.how})`
      : s.how === 'ssh' ? `now on ssh host ${s.box}`
      : s.how === 'wait' ? `waits about ${s.startSec}s for ${s.box}`
      : s.how === 'resume' ? `resumes ${s.box} (about ${s.startSec}s)`
      : s.how === 'create' ? `creates a box (about ${s.startSec}s)`
      : 'no box now (it would run here)'
    L.push(`boat: ${b.shards.length} shard(s)`)
    for (const s of b.shards) L.push(`  ${s.name}: ${what(s)}${s.runSec != null ? `, then about ${s.runSec}s` : ''}`)
    const q = b.pool
    L.push(`  pool: ${q.busy} busy, ${q.idle} idle, ${q.starting} starting, ${q.stopped} stopped${q.quarantined ? `, ${q.quarantined} quarantined` : ''}; ${q.waiting} shard(s) waiting`)
    if (b.budget) {
      const g = b.budget
      L.push(`  budget: ${g.todayHours} of ${g.targetHours} plan hours today (pressure ${Number.isFinite(g.pressure) ? g.pressure : 'over'})${g.walletHours != null ? `; wallet ${Math.round(g.walletHours)} h` : ''}`)
    }
  }
  for (const r of p.steer) L.push(`steer ${r.check} (${r.mode}): ${r.message}`)
  return L.length ? `${L.join('\n')}\n` : ''
}
