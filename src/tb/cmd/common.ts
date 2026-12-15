// What the test-broker commands share: the socket connection, the lenient flag parser of the old commands, the
// "server is not running" answers, and small helpers.
import { execFileSync } from 'node:child_process'
import { createConnection, type Socket } from 'node:net'
import type { BusyReason } from '../admit.ts'
import type { Answer } from '../broker.ts'
import { socketPath } from '../machine-config.ts'
import type { RunEvent } from '../server.ts'
import { CliError, UsageError } from '../../core/clikit.ts'

export { CliError, UsageError }

export type Group = 'Run tests' | 'Runs' | 'Boxes' | 'Setup' | 'Server'
export const GROUPS: Group[] = ['Run tests', 'Runs', 'Boxes', 'Setup', 'Server']

/** exit codes of the new commands (spec §4.5) */
export const EXIT_FAILED = 1
export const EXIT_UNAVAILABLE = 69
export const EXIT_OLD_SERVER = 70

export type Msg = { t: 'answer'; answer: Answer } | { t: 'run'; run: string; event: RunEvent } | { t: 'status'; [k: string]: unknown } | { t: 'ok' } | { t: 'reset'; boxes: number } | { t: 'boxes'; [k: string]: unknown } | { t: 'probe'; [k: string]: unknown } | { t: 'pause' | 'resume' | 'resetBox' | 'resetDrain' | 'box'; [k: string]: unknown } | { t: 'end' } | { t: 'error'; error: string } | { t: 'hello'; [k: string]: unknown } | { t: 'reload'; ok: boolean; changes: string[]; restartNeeded: string[]; errors: string[] }

export class Conn {
  private buf = ''
  private waiters: ((m: Msg | null) => void)[] = []
  private queue: (Msg | null)[] = []
  readonly s: Socket
  private constructor(s: Socket) {
    this.s = s
    s.setEncoding('utf8')
    s.on('data', (d: string) => {
      this.buf += d
      let i: number
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i)
        this.buf = this.buf.slice(i + 1)
        try {
          this.push(JSON.parse(line))
        } catch {}
      }
    })
    s.on('close', () => this.push(null))
    s.on('error', () => {})
  }
  private push(m: Msg | null) {
    const w = this.waiters.shift()
    if (w) w(m)
    else this.queue.push(m)
  }
  static open(path = socketPath()): Promise<Conn | null> {
    return new Promise((resolve) => {
      const s = createConnection(path)
      s.once('connect', () => resolve(new Conn(s)))
      s.once('error', () => resolve(null))
    })
  }
  send(o: unknown) {
    this.s.write(`${JSON.stringify(o)}\n`)
  }
  /** the next message; null = the daemon closed the connection */
  next(): Promise<Msg | null> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!)
    if (this.queue.length === 0 && this.s.destroyed) return Promise.resolve(null)
    return new Promise((resolve) => this.waiters.push(resolve))
  }
  close() {
    this.s.end()
    this.s.destroy()
  }
}

/** here: --here, before the suite name */
export type Flags = { cpus?: number; here?: boolean; forceLoad?: boolean; json?: boolean; follow?: boolean }

/** The lenient parser of run, ask, status, logs and cancel (spec §3.2): our flags anywhere before `--`; before the
 *  suite name an unknown flag is an error, after it anything else is a suite arg. */
export function parseFlags(argv: string[]): { flags: Flags; rest: string[]; cmd: string[] } {
  const flags: Flags = {}
  const rest: string[] = []
  let cmd: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      cmd = argv.slice(i + 1)
      break
    }
    if (a === '--cpus') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1) throw new UsageError('--cpus needs a whole number ≥ 1')
      flags.cpus = n
    } else if (a === '--here' && !rest.length) flags.here = true
    // the old name of --here, removed in v0.13.4 (#102): an error that names the new one, also after the suite name
    else if (a === '--no-boat') throw new UsageError('--no-boat was removed in v0.13.4: use --here (before the suite name)')
    else if (a === '--force-load') flags.forceLoad = true
    else if (a === '--json') flags.json = true
    else if (a === '-f' || a === '--follow') flags.follow = true
    else if (a.startsWith('-') && !rest.length) throw new UsageError(`unknown option ${a}`)
    // after the suite name, anything that isn't one of our flags is a suite arg (for Boat shards with passArgs)
    else rest.push(a)
  }
  return { flags, rest, cmd }
}

export function worktreeRoot(): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    throw new UsageError('not inside a git worktree')
  }
}

/** one line on stderr, `test-broker: <m>` (never styled: run's lines are read by scripts) */
export const warn = (m: string) => process.stderr.write(`test-broker: ${m}\n`)

/** the old commands' answer when the socket does not answer: the line, exit 2 */
export function oldNotRunning(): number {
  warn(`test-brokerd is not running (no answer on ${socketPath()})`)
  return 2
}

/** the new commands' answer when the socket does not answer (spec §5): exit 69 */
export function notRunning(): never {
  throw new CliError(`the server is not running (no answer on ${socketPath()}). Start it with 'test-broker server start'.`, EXIT_UNAVAILABLE, { plain: true })
}

/** one request, one reply; null: the server did not answer (the new commands' rules: down 69, an older server 70) */
export async function request(op: object, o: { timeoutMs?: number; late?: string } = {}): Promise<Msg> {
  const c = await Conn.open()
  if (!c) notRunning()
  c.send(op)
  // timeoutMs: a server that takes the connection but does not answer counts as not running (69)
  const m = o.timeoutMs ? await within(c.next(), o.timeoutMs) : await c.next()
  c.close()
  if (m === undefined) throw new CliError(`the server did not answer within ${Math.round(o.timeoutMs! / 100) / 10}s (on ${socketPath()})${o.late ? `; ${o.late}` : ''}`, EXIT_UNAVAILABLE, { plain: true })
  if (!m) throw new CliError('the server closed the connection without an answer', EXIT_FAILED)
  if (m.t === 'error' && m.error.startsWith('unknown op ')) throw new CliError(`the server is older than this client (${m.error}); restart it: test-broker server restart`, EXIT_OLD_SERVER, { plain: true })
  return m
}

export function describeReason(r: BusyReason): string {
  switch (r.kind) {
    case 'lock':
      return `lock ${r.key} held by ${r.holder} since ${r.since}${r.etaSec != null ? ` (about ${r.etaSec}s left)` : ''}`
    case 'load':
      return `load: ${r.freeCpus} CPU(s) free, the suite needs at least ${r.needCpus}`
    case 'memory':
      return `memory: ${r.memAvailGb} GB available, the suite needs ${r.needGb} GB`
  }
}

export function boxLine(a: Extract<Answer, { box: unknown }>): string {
  const b = a.box
  return `box: ${b.nproc} CPUs, load ${b.load1}, ${b.leasedCpus} leased, ${b.freeCpus} free, ${b.memAvailGb} GB mem available`
}

/** `p`'s value within `ms`, else undefined (`p` stays pending: wait on it again rather than asking for another) */
export async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let t: NodeJS.Timeout | undefined
  const v = await Promise.race([p, new Promise<undefined>((r) => (t = setTimeout(() => r(undefined), ms)))])
  clearTimeout(t)
  return v
}

/** minutes as `1h 40m`, `12m`, `45s` */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`
  return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ''}`
}
