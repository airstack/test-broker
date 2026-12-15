// The "Run tests" group: run, ask, hint. `run`'s output and exit codes are a contract (spec §3.1): airship reads
// them, so nothing here is styled and every line stays as it is.
import type { BoatPeek } from '../boat-side.ts'
import type { Answer, PeekInfo } from '../broker.ts'
import { execFileSync, spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { randomBytes } from 'node:crypto'
import { closeSync, fchmodSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { EarlierPass } from '../steer.ts'
import { brokerVersion } from '../version.ts'
import { loadMachineConfig, socketPath } from '../machine-config.ts'
import { BOAT_KEY_REMOVED_IN, loadRepoConfig, pickPassEnv } from '../repo-config.ts'
import { CliError, parseDuration, type Ctx } from '../../core/clikit.ts'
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

/** `run`'s look at the flags before the suite name: the argv for parseFlags (null: help), the result file */
export type RunPrescan = { argv: string[] | null; resultFile?: string; error?: string }

/**
 * `run`'s own look at the flags before the suite name (new in v1): `-h`/`--help` prints the help, `--no-color` is
 * taken out, `--here` stays (parseFlags takes it before the suite name), `--result-file <path>` is taken out. After the suite name they all stay suite
 * args, as before. `error`: a `--result-file` with no value (the run then exits 2).
 */
export function runPrescanAll(argv: string[]): RunPrescan {
  const out: string[] = []
  const r: RunPrescan = { argv: out }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--' || !a.startsWith('-')) {
      r.argv = [...out, ...argv.slice(i)]
      return r
    }
    if (a === '-h' || a === '--help') return { ...r, argv: null }
    if (a === '--no-color') continue
    if (a === '--result-file' || a.startsWith('--result-file=')) {
      const inline = a.startsWith('--result-file=')
      const v = inline ? a.slice('--result-file='.length) : argv[i + 1]
      const bad = v === undefined || v === '' || (!inline && v.startsWith('--'))
      if (!inline && !bad) i++
      if (bad) {
        r.error = '--result-file needs a value: <path>'
        delete r.resultFile
      } else if (!r.error) r.resultFile = v
      continue
    }
    out.push(a)
    if (a === '--cpus' && i + 1 < argv.length) out.push(argv[++i])
  }
  return r
}

/** the argv for parseFlags, or null for help (throws for a bad --result-file) */
export function runPrescan(argv: string[]): string[] | null {
  const p = runPrescanAll(argv)
  if (p.argv && p.error) throw new UsageError(p.error)
  return p.argv
}

export const RESULT_SCHEMA = 'test-broker-result/1'
export type RunOutcome = 'pass' | 'fail' | 'local-pass' | 'local-fail' | 'busy' | 'no-result' | 'refused' | 'direct' | 'error' | 'interrupted'
/** the result file (spec §5.1.1): every field is always present, null when it does not apply */
export type RunResult = {
  schema: typeof RESULT_SCHEMA; outcome: RunOutcome; exitCode: number; suite: string | null; run: string | null
  remoteRun: string | null; where: 'here' | 'remote' | null; retrySec: number | null; earlierPass: EarlierPass | null
  leaseLost: boolean; reason: string | null; brokerVersion: string | null
}

/** Write `r` to `path` (absolute): a temp file in the same dir, mode 0600, then a rename. A failure is one warning. */
export function writeResultFile(path: string, r: RunResult): boolean {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', 0o600)
    fchmodSync(fd, 0o600)
    writeSync(fd, `${JSON.stringify(r)}\n`)
    closeSync(fd)
    fd = null
    renameSync(tmp, path)
    return true
  } catch (e) {
    if (fd != null)
      try {
        closeSync(fd)
      } catch {}
    try {
      unlinkSync(tmp)
    } catch {}
    warn(`warning: cannot write the result file ${path}: ${(e as Error).message}`)
    return false
  }
}

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const
type Sig = keyof typeof SIGNALS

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
 * line (the run here gives the RESULT; #3). `stopped`: a signal closed the connection (no "lost" line then).
 * `receipt`: the done event's receipt; none: the connection was lost first.
 */
async function followRun(c: Conn, run: string, fallback = false, stopped = () => false): Promise<{ code: number; notStarted: boolean; receipt?: string }> {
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
      if (!stopped()) warn(`lost the daemon while following ${run}`)
      return { code: 2, notStarted: false }
    }
    if (m.t !== 'run') continue
    const e = m.event
    if (e.t === 'log') out(e.shard, e.data)
    else if (e.t === 'state') process.stderr.write(`test-broker: ${e.shard ? `[${e.shard}] ` : ''}${e.state}${e.message ? `: ${e.message}` : ''}\n`)
    else if (e.t === 'done') {
      for (const [shard, rest] of partial) if (rest) process.stdout.write(`[${shard}] ${rest}\n`)
      const notStarted = !!(e as { notStarted?: boolean }).notStarted
      const receipt = notStarted && fallback ? e.receipt?.replace(/^RESULT: .*$/m, `remote run ${run} not started: asking again to run here`) : e.receipt
      if (receipt) process.stdout.write(`\n${receipt}\n`)
      return { code: e.code, notStarted, receipt: e.receipt ?? '' }
    }
  }
}

/**
 * The line a remote run starts with: where its shards run (v0.13.0, #69). `sshShards` says how many started on ssh
 * hosts (the rest on Boat); a server with Boat off sends `boatOff` (#72), and an older server neither: then the line
 * says only `remote boxes`.
 */
export function runningLine(b: { run: string; shards: number; sshShards?: number; boatOff?: true }): string {
  const ssh = b.boatOff ? b.shards : b.sshShards
  const where =
    ssh == null ? 'remote boxes'
    : ssh >= b.shards ? 'ssh hosts'
    : ssh <= 0 ? 'Boat'
    : 'ssh hosts and Boat'
  const split = ssh != null && ssh > 0 && ssh < b.shards ? `: ${ssh} on ssh hosts, ${b.shards - ssh} on Boat` : ''
  return `running on ${where}: ${b.run} (${b.shards} shard(s)${split}); Ctrl-C cancels it`
}

/** the first advise check's message, from the advice text (its `  - <message>` lines), else the check's name */
function firstAdvice(a: { message: string; checks?: string[] }): string | null {
  const m = /^ {2}- (.+)$/m.exec(a.message)
  return m ? m[1] : a.checks?.[0] ?? null
}

type RunState = { here: boolean; sig: number | null; conn: Conn | null }

/**
 * `run`: ask, then run here, follow the remote run, or exit 75/76 (spec §3.1). With `--result-file` or
 * TEST_BROKER_RESULT_FILE it writes `test-broker-result/1` when it ends, by any path (spec §5.1.1).
 */
export async function cmdRun(ctx: Ctx): Promise<number> {
  const pre = runPrescanAll(ctx.argv)
  if (!pre.argv) {
    process.stdout.write(ctx.help())
    return 0
  }
  // the flag wins; a bad flag value: the env var's path, else nowhere. Relative: against the current dir
  const file = pre.resultFile ?? (process.env.TEST_BROKER_RESULT_FILE || undefined)
  const path = file ? resolve(file) : null
  // the command never sees it: a nested `test-broker run` must not write over this one's file
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.TEST_BROKER_RESULT_FILE
  const r: RunResult = {
    schema: RESULT_SCHEMA, outcome: 'error', exitCode: 2, suite: null, run: null, remoteRun: null, where: null,
    retrySec: null, earlierPass: null, leaseLost: false, reason: null, brokerVersion: brokerVersion()?.split(/\s+/)[0] || null,
  }
  // SIGINT, SIGTERM and SIGHUP for run's whole life: while the command runs here they go to it (runHere); while run
  // waits for an answer or follows a remote run, the connection closes (the server cancels the run) and run exits
  // 128 + n, `interrupted`
  const st: RunState = { here: false, sig: null, conn: null }
  const onSig = (s: Sig) => () => {
    if (st.here || st.sig != null) return
    st.sig = SIGNALS[s]
    st.conn?.close()
  }
  const handlers = (Object.keys(SIGNALS) as Sig[]).map((s) => [s, onSig(s)] as const)
  for (const [s, h] of handlers) process.on(s, h)
  try {
    if (pre.error) throw new UsageError(pre.error)
    const code = await runInner(pre.argv, env, r, st)
    r.exitCode = code
    return code
  } catch (e) {
    // the file's exitCode is the process's: a CliError exits with its code; anything else is an uncaught error (exit 1)
    Object.assign(r, { outcome: 'error', exitCode: e instanceof CliError ? e.code : 1, where: null, run: null, remoteRun: null, reason: (e as Error).message })
    throw e
  } finally {
    for (const [s, h] of handlers) process.off(s, h)
    if (path) writeResultFile(path, r)
  }
}

/** cmdRun's paths; each sets the result's outcome (spec §5.1.1) and returns the exit code */
async function runInner(argv: string[], baseEnv: NodeJS.ProcessEnv, r: RunResult, st: RunState): Promise<number> {
  const { flags, rest, cmd } = parseFlags(argv)
  if (!rest.length || !cmd.length) throw new UsageError('usage: test-broker run [flags] <suite> [suite args…] -- <command…>')
  const [suite, ...args] = rest
  r.suite = suite
  const set = (o: Partial<RunResult>) => Object.assign(r, o)
  const interrupted = (where: RunResult['where'], run: string | null = null) => {
    set({ outcome: 'interrupted', where, run })
    return 128 + st.sig!
  }
  // a Boat run that did not start: the run here gives the RESULT line, and names it (#3)
  let notStartedRun: string | null = null
  /** a run here ended: pass/fail, or local-pass/local-fail after a remote run that did not start (else `o.outcome`) */
  const here = (code: number, o: Partial<RunResult> = {}) => {
    set({ where: 'here', ...o })
    if (notStartedRun) set({ outcome: code === 0 ? 'local-pass' : 'local-fail', remoteRun: notStartedRun, reason: null })
    else if (!o.outcome) set({ outcome: code === 0 ? 'pass' : 'fail' })
    return code
  }
  const direct = async (why: string) => {
    warn(`${why}; running the command directly`)
    st.here = true
    return here(await runHere(cmd, baseEnv), { outcome: 'direct', reason: why })
  }
  // the daemon is up but gave no usable answer: run here, at a capped CPU share (the daemon can't count this run)
  const capped = async (why: string) => {
    const cpus = fallbackCpus(availableParallelism())
    warn(`${why}; running the command directly with TEST_BROKER_CPUS=${cpus}`)
    st.here = true
    return here(await runHere(cmd, { ...baseEnv, TEST_BROKER_CPUS: String(cpus) }), { outcome: 'direct', reason: why })
  }
  let root: string
  try {
    root = worktreeRoot()
  } catch (e) {
    return direct((e as Error).message)
  }
  const c = await Conn.open()
  if (st.sig != null) {
    c?.close()
    return interrupted(null)
  }
  if (!c) return direct(`test-brokerd is not running (no answer on ${socketPath()})`)
  st.conn = c
  let onlyHere = !!flags.here
  // the caller's values of the repo's remote.passEnv names go to a remote run (#8); an unreadable config passes none (the
  // daemon reads it too, and says why)
  let env: Record<string, string> = {}
  try {
    env = pickPassEnv(loadRepoConfig(root), process.env)
  } catch {}
  const result = (code: number) => {
    // LOCAL-PASS / LOCAL-FAIL: a script that reads `RESULT: PASS|FAIL` as a gate result does not take this one (#31)
    if (notStartedRun) process.stdout.write(`\nRESULT: LOCAL-${code === 0 ? 'PASS' : 'FAIL'} (local fallback; remote run ${notStartedRun} not started)\n`)
    return code
  }
  for (;;) {
    const confirm = process.env.TEST_BROKER_CONFIRM?.trim() || undefined
    // `noBoat`: the same as `here`, for a server before v0.13.4 not restarted yet (#102); drop it in a later release
    c.send({ op: 'ask', root, suite, args, env, flags: { cpus: flags.cpus, here: onlyHere, ...(onlyHere ? { noBoat: true } : {}), forceLoad: flags.forceLoad, ...(confirm ? { confirm } : {}), ...(notStartedRun ? { fallbackOf: notStartedRun } : {}), ...(process.env.TEST_BROKER_LOCAL_FALLBACK === '1' ? { allowLocal: true } : {}) }, pid: process.pid, hold: true })
    // the daemon answers in about a second; a slow one must not hold the dev up (closing drops what it would grant)
    const answer = c.next()
    let m = await within(answer, SLOW_ANSWER_MS)
    if (st.sig != null) return interrupted(null)
    if (m === undefined && ANSWER_TIMEOUT_MS > SLOW_ANSWER_MS) {
      warn(`test-brokerd has not answered in ${SLOW_ANSWER_MS / 1000}s; waiting up to ${ANSWER_TIMEOUT_MS / 1000}s`)
      m = await within(answer, ANSWER_TIMEOUT_MS - SLOW_ANSWER_MS)
      if (st.sig != null) return interrupted(null)
    }
    if (!m || m.t !== 'answer') {
      c.close()
      return result(await capped(m?.t === 'error' ? `daemon error: ${m.error}` : m ? 'unexpected reply from the daemon' : m === null ? 'test-brokerd closed the connection' : `no answer from test-brokerd within ${ANSWER_TIMEOUT_MS / 1000}s`))
    }
    const a = m.answer
    if (flags.json) process.stdout.write(`${JSON.stringify(a)}\n`)
    if (a.decision === 'error') {
      c.close()
      // a tree older than the rename of boat to remote (#69): nothing runs, exit 2 (the result file says error)
      if (a.fatal) throw new CliError(`${a.error}. Nothing ran: this tree is older than test-broker ${BOAT_KEY_REMOVED_IN}; update it (merge the default branch) and run again`, 2, { plain: true })
      return result(await capped(a.error))
    }
    if (a.decision === 'advise') {
      c.close()
      process.stderr.write(`${a.advise.message}\n`)
      set({ outcome: 'refused', where: null, earlierPass: a.advise.earlierPass ?? null, reason: firstAdvice(a.advise) })
      return EXIT_ADVISED
    }
    if (a.decision === 'busy') {
      c.close()
      if (a.busy.noFallback) warn(`remote run ${notStartedRun} gave no test result (not started, or box faults only), and this heavy suite does not run here instead: not run. Ask again in about ${a.busy.retryAfterSec}s.`)
      else warn(`busy — not started. Retry in about ${a.busy.retryAfterSec}s, ask with fewer --cpus, or run the direct command.`)
      for (const r of a.busy.reasons) warn(`  ${describeReason(r)}`)
      if (a.busy.boatWhy) warn(`  remote: ${a.busy.boatWhy}`)
      warn(`  ${boxLine(a)}`)
      if (a.busy.noFallback) set({ outcome: 'no-result', where: 'remote', run: notStartedRun, retrySec: a.busy.retryAfterSec, reason: a.busy.boatWhy ?? `remote run ${notStartedRun} gave no test result, and this heavy suite does not run here instead` })
      else set({ outcome: 'busy', where: null, remoteRun: notStartedRun, retrySec: a.busy.retryAfterSec })
      return EXIT_BUSY
    }
    if (a.decision === 'local') {
      st.here = true
      warn(`running here with ${a.local.cpus} CPU(s) (lease ${a.local.lease}${a.local.locks.length ? `, locks ${a.local.locks.join(', ')}` : ''})${a.boatWhy ? `; remote: ${a.boatWhy}` : ''}`)
      let lost = false
      c.s.once('close', () => (lost = true))
      const code = await runHere(cmd, { ...baseEnv, TEST_BROKER_CPUS: String(a.local.cpus), TEST_BROKER_LEASE: a.local.lease })
      if (lost) warn('the daemon went away during the run; the lease was lost')
      else {
        c.send({ op: 'done', lease: a.local.lease, code })
        await c.next()
      }
      c.close()
      return here(result(code), { run: a.local.runId ?? null, leaseLost: lost })
    }
    warn(runningLine(a.boat))
    const f = await followRun(c, a.boat.run, !onlyHere, () => st.sig != null)
    if (st.sig != null) return interrupted('remote', a.boat.run)
    if (f.notStarted && !onlyHere) {
      warn('the remote run did not start in time; asking again to run here')
      onlyHere = true
      notStartedRun = a.boat.run
      continue
    }
    c.close()
    set({ where: 'remote', run: a.boat.run })
    if (f.receipt === undefined) set({ outcome: 'error', reason: `lost the daemon while following ${a.boat.run}` })
    else if (f.code === 0) set({ outcome: 'pass' })
    else if (f.code === 2) set({ outcome: 'error', reason: /test-broker error: (.*)/.exec(f.receipt)?.[1] ?? 'the remote run ended in a test-broker error' })
    else set({ outcome: 'fail' })
    return f.code
  }
}

/** `ask`'s argv for parseFlags: as given (parseFlags takes `--here` before the suite name, as for run; after it, a
 *  suite arg, so parseFlags' usage error). Before v0.13.4 it rewrote `--here`; the export stays for the tests */
export function askArgv(argv: string[]): string[] {
  return [...argv]
}

export async function cmdAsk(ctx: Ctx): Promise<number> {
  const { flags, rest } = parseFlags(askArgv(ctx.argv))
  if (rest.length !== 1) throw new UsageError('usage: test-broker ask <suite> [flags]')
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  c.send({ op: 'ask', root: worktreeRoot(), suite: rest[0], flags: { cpus: flags.cpus, here: flags.here, ...(flags.here ? { noBoat: true } : {}), forceLoad: flags.forceLoad }, pid: process.pid, hold: false })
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
  } else if (a.decision === 'local') process.stdout.write(`local: ${a.local.cpus} CPU(s)${a.boatWhy ? ` (remote: ${a.boatWhy})` : ''}\n  ${boxLine(a)}\n`)
  const off = a.decision === 'local' || a.decision === 'busy' ? peekBoatOff(a.peek) : null
  if (!flags.json && a.decision === 'busy' && askExit(a) === 0) process.stdout.write(off != null ? '  (busy here, but the ssh hosts would run it now: a run goes to them)\n' : '  (busy here, but the remote boxes would run it now: a run goes to them)\n')
  if (!flags.json && (a.decision === 'local' || a.decision === 'busy') && a.peek) process.stdout.write(peekText(a.peek, off != null ? { trial: sshTrial(a.peek) } : {}))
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

/** the peek's Boat part with the fields a server with Boat off adds (#72, spec §3.2): why Boat is off, and the
 *  server's ssh.mode */
type PeekBoatOff = BoatPeek & { boatOff?: string | null; sshMode?: string }

/** why Boat is off, from a peek of a server with Boat off (#72); null: Boat on, or an older server */
export function peekBoatOff(p: PeekInfo | undefined): string | null {
  const b = p?.boat as PeekBoatOff | null | undefined
  return typeof b?.boatOff === 'string' ? b.boatOff : null
}

/** ssh.mode trial: the peek's sshMode first. A server without it (a build before #72 was done): best effort, this
 *  machine's config as this shell reads it, which may not be the file the server reads, or may have changed since */
function sshTrial(p: PeekInfo | undefined): boolean {
  const m = (p?.boat as PeekBoatOff | null | undefined)?.sshMode
  if (m) return m === 'trial'
  try {
    return loadMachineConfig().ssh.mode === 'trial'
  } catch {
    return false
  }
}

/** a peek's Boat part and steering, for people and agents deciding whether to run now. With Boat off (the peek's
 *  boatOff, #72) the part is the ssh hosts: no pool or budget line */
export function peekText(p: PeekInfo, o: { trial?: boolean } = {}): string {
  const L: string[] = []
  const b = p.boat
  if (b && peekBoatOff(p) != null) {
    L.push(`ssh hosts: ${b.shards.length} shard(s)`)
    for (const s of b.shards) L.push(`  ${s.name}: ${s.how === 'ssh' ? `now on ssh host ${s.box}` : 'no box now (it would run here)'}${s.runSec != null ? `, then about ${s.runSec}s` : ''}`)
    if (o.trial) L.push('ssh.mode trial: a share of the runs use the hosts (picked at the run)')
  } else if (b) {
    const what = (s: BoatPeek['shards'][number]) =>
      s.how === 'shared' || s.how === 'reused' ? `now on ${s.box} (${s.how})`
      : s.how === 'ssh' ? `now on ssh host ${s.box}`
      : s.how === 'wait' ? `waits about ${s.startSec}s for ${s.box}`
      : s.how === 'resume' ? `resumes ${s.box} (about ${s.startSec}s)`
      : s.how === 'create' ? `creates a box (about ${s.startSec}s)`
      : 'no box now (it would run here)'
    L.push(`remote: ${b.shards.length} shard(s)`)
    for (const s of b.shards) L.push(`  ${s.name}: ${what(s)}${s.runSec != null ? `, then about ${s.runSec}s` : ''}`)
    const q = b.pool
    L.push(`  Boat pool: ${q.busy} busy, ${q.idle} idle, ${q.starting} starting, ${q.stopped} stopped${q.quarantined ? `, ${q.quarantined} quarantined` : ''}; ${q.waiting} shard(s) waiting`)
    if (b.budget) {
      const g = b.budget
      L.push(`  Boat budget: ${g.todayHours} of ${g.targetHours} plan hours today (pressure ${Number.isFinite(g.pressure) ? g.pressure : 'over'})${g.walletHours != null ? `; wallet ${Math.round(g.walletHours)} h` : ''}`)
    }
  }
  for (const r of p.steer) L.push(`steer ${r.check} (${r.mode}): ${r.message}`)
  return L.length ? `${L.join('\n')}\n` : ''
}
