// The "Runs" group: status, logs, cancel, usage. status, logs and cancel keep the lenient parser they had (spec §3.2);
// usage keeps every flag and its output (never styled).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { paint, type Ctx } from '../../core/clikit.ts'
import { loadMachineConfig, MACHINE_DEFAULTS, stateDir, type MachineConfig } from '../machine-config.ts'
import { boatFail, NOT_SET_UP, type BoatState, type RemoteProviders } from '../providers.ts'
import { RunsDb } from '../runs-db.ts'
import { formatRuns, formatUsage, usageReport } from '../usage.ts'
import { stateColor, viewOf, type WireBox } from './box.ts'
import { ago, Conn, oldNotRunning, parseFlags, UsageError, warn } from './common.ts'

export async function cmdSimple(op: 'status' | 'logs' | 'cancel', ctx: Ctx): Promise<number> {
  const { flags, rest } = parseFlags(ctx.argv)
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  if (op === 'status') {
    c.send({ op })
    const m = await c.next()
    c.close()
    if (!m || m.t !== 'status') return 2
    const { t: _t, ...s } = m
    if (flags.json) process.stdout.write(`${JSON.stringify(s)}\n`)
    else process.stdout.write(statusText(s as unknown as StatusView, Date.now(), ctx.color.out && !ctx.noColor))
    return 0
  }
  if (rest.length !== 1) throw new UsageError(`usage: test-broker ${op} <run>${op === 'logs' ? ' [-f]' : ''}`)
  if (op === 'cancel') {
    c.send({ op, run: rest[0] })
    const m = await c.next()
    c.close()
    if (m?.t === 'error') warn(m.error)
    return m?.t === 'ok' ? 0 : 1
  }
  c.send({ op, run: rest[0], follow: !!flags.follow })
  for (;;) {
    const m = await c.next()
    if (!m || m.t === 'end') break
    if (m.t === 'error') {
      warn(m.error)
      c.close()
      return 1
    }
    if (m.t !== 'run') continue
    const e = m.event
    if (e.t === 'log') process.stdout.write(e.data)
    else if (e.t === 'state') process.stderr.write(`[${e.shard ?? 'run'}] ${e.state}${e.message ? `: ${e.message}` : ''}\n`)
    else if (e.t === 'done') {
      if (e.receipt) process.stdout.write(`\n${e.receipt}\n`)
      break
    }
  }
  c.close()
  return 0
}

export const USAGE_HELP = `test-broker usage [--days N] [--repo owner/name] [--runs] [--json]

What tests cost on this machine and on each provider (Boat, ssh hosts), from ~/.local/state/test-broker/runs.db
(read directly: works with the daemon down) and the machine config. Times are UTC; days are UTC days.

  --days N     the last N days, today included (default 7, at most 366)
  --repo R     only owner/name R (days, suites, checks, runs; providers and pools are this machine's whole state)
  --runs       also list every run, newest first
  --json       one JSON object instead of the tables: test-broker-usage/2, the interface for agents and scripts

Units: Boat bills plan hours (1 = 4 CPUs for an hour: a default box; a large box costs 2 an hour; idle up time
counts). busyHours are wall-clock hours a box or host ran tests, the same for every provider. billedUnits are in
the provider's billing.unit; null for a flat price.

JSON (schema "test-broker-usage/2"; read this, not runs.db). Rules: later versions only add fields; ignore fields
you do not know; every enum is open (accept values you do not know); a documented field is always present (null =
unknown or not applicable), except runs[] without --runs; arrays are never null; instants are ISO UTC ("Z"); from
and to are inclusive UTC days, a window's end is exclusive; details objects are free-form and unstable (display only).

  schema, generatedAt, brokerVersion (the installed release or null), machine { id }, dayBoundary ("UTC"), from, to
  providers[]   the state now, one per bill:
    id, kind (boat | ssh), account (a label from the machine config's providers.<id>.account, else "default"),
    configured (false: only in history), at (the provider snapshot it is from, or null)
    billing { model (plan | flat | hourly | metered), unit (planHour | hour | null), billsIdle, period { start, end } or
      null, price { amount, currency, per (unit | month) } or null }
    funds[] { kind (plan | wallet), unit, left, total, expiresAt }
    meters[] one per metric, window and scope:
      metric (billedUnits | busyHours | upHours | starts | cost), unit (planHour | hour | start | a currency),
      scope (account: the provider's figure for the whole account, the same on every machine; machine: this
      machine's own use), window { size (minute | hour | day | month | period), rolling, start, end },
      used, left (room before policy.cap, else providerLimit), providerLimit,
      policy { target, cap, overCap (refuse | allow), reserve, enforced (test-broker acts on all of it) } or null,
      state (ok | overTarget | overCap, or null with no target or cap), source (provider | computed | config), at
      Boat: starts per minute, hour and day (account; the day keeps boat.startsReserve), starts per day (machine),
      billedUnits per period and the last 24 h (account), billedUnits per day (machine; target: today's plan
      hours, the hours left at the day's first Boat snapshot over the days left), busyHours per day (machine).
      ssh: busyHours per day (machine). Each configured limit adds or sets a machine meter.
    hosts[] { id }, details {}
  days[]        { day, totals { busyHours, cost[] { currency, amount } },
                  providers[] { id, runs, shards, busyHours, upHours, billedUnits, starts, cost },
                  repos[] { repo, runs, failed, cpuMin, where { remote, local, advised },
                            providers[] { id, runs, busyHours, billedUnits } } }
                hours from box and host state changes; a box's hours go to the repo it last ran
  suites[]      { repo, suite, shape, runs, medianCpuMin, heavy, where {...}, providers[] { id, runs, billedUnits } },
                costliest first (billedUnits here: the plan hours the shards held, idle time not included)
  checks[]      { repo, name, advised, wouldAdvise, confirmed } per steering check (sameTree, sameCode, perWorktree
                (log only), budget): advised = not run (exit 76); wouldAdvise = log mode, ran; confirmed = ran on a
                TEST_BROKER_CONFIRM reason
  pools[]       per provider pool and day: { provider, day, waits, waitMedianSec, startsAvoided, gaveUp,
                notStartedAfterGiveUp, starts, hours { busy, gap, tail, earlyTail, starting, idleShare }, earlyStops,
                earlyStopsThenStart } (plan hours; earlyTail and earlyStops: the warm pool stopped an idle box past
                its target early; ThenStart: a box start of that size followed within 10 min)
  runs[] (with --runs) one per run test-broker admitted (or advised):
    machine, id, repo, worktree (the caller's worktree root: match it to an agent's session), branch, head, tree
    suite, shape (whole | narrowed: suite args were given), argsN
    where (remote | local | advised), whereReason (suiteLocalOnly | remoteOff | remoteNotStarted | remoteNotSetUp |
      remoteUnavailable | remoteError | notTried | steered; null on a remote run), whereMessage (the text)
    startedAt, endedAt, secs, exitCode (75 busy and 76 advised never reach here as runs; 3 = the remote run did not
      start in time, or no test failed and only provider or box faults ended it: the caller then usually ran it
      local, as the next run), endedHow (done | released | not started | infra | error | advised)
    cpus, cpuMin (CPUs x minutes), heavy (the learned class at the ask)
    checks[] { name, mode (log | advise), message }, advised, confirm
    providers[] { id, shards, busyHours, billedUnits } (a run split over providers lists each)
    shards[] { name, code, provider, host, box, size, units, memMb, secs, peakRamMb, cpuMean, cpuP95, how (reused |
      shared | resumed | created | ssh | wait), waitSecs (it waited for a busy box), waitGaveUp,
      cpuSteal (% of the CPU time the box wanted that its VM host gave to others while the shard ran; null: not
      measured), rerun, log }
      rerun: null, or the first try of a shard that ran again on another box after a box fault: { box, provider, host,
        how, secs (on that box, uploads included), cpuSteal, reason }. The shard's box, how, code, secs and
        cpuSteal, and the run's cpuMin and busyHours, are the last try's only; log covers both tries
      log: its output in short, kept after the log file is compressed or deleted: { bytes, lines, phases[] { name,
        secs } (the remote script's timed steps), tests { passed, failed, skipped } or null, failing[] (test
        names, at most 20), sources[] { source, bytes } (vitest console blocks by file, biggest first, and "(rest)") }

Not recorded: runs that bypass test-broker (TEST_BROKER_OFF, *-direct recipes, a bare pytest or vitest), and the
client's own direct runs when the daemon is down or does not answer.
`

/** `usage`: read runs.db directly (works with the daemon down; read-only) */
export function cmdUsage(ctx: Ctx): number {
  const argv = ctx.argv
  let days = 7
  let repo: string | undefined
  let json = false
  let runs = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') json = true
    else if (a === '--days') days = Number(argv[++i])
    else if (a === '--repo') repo = argv[++i]
    else if (a === '--runs') runs = true
    else if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE_HELP)
      return 0
    } else throw new UsageError(`usage: test-broker usage [--days N] [--repo owner/name] [--runs] [--json] (--help for more)`)
  }
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new UsageError('--days takes 1 to 366')
  const file = join(stateDir(), 'runs.db')
  if (!existsSync(file)) {
    warn(`no usage recorded yet (${file} does not exist)`)
    return 1
  }
  let cfg: MachineConfig
  try {
    cfg = loadMachineConfig()
  } catch (e) {
    warn(`${(e as Error).message}; using the defaults`)
    cfg = structuredClone(MACHINE_DEFAULTS)
  }
  const db = new RunsDb(file, { readOnly: true })
  try {
    const u = usageReport(db, { days, repo, runs, cfg })
    process.stdout.write(json ? `${JSON.stringify(u)}\n` : `${formatUsage(u)}${runs ? `\n\n${formatRuns(u.runs ?? [])}` : ''}\n`)
  } finally {
    db.close()
  }
  return 0
}

type StatusRun = { id: string; repo: string; suite: string; done: boolean; startedAt: number; branch?: string; where?: { kind: string } }
type StatusLease = { id: string; repo: string; suite: string; cpus: number; since: number; pid: number | null; branch?: string; locks?: string[]; fallbackOf?: string }
export type StatusView = {
  box: { nproc: number; load1: number; leasedCpus: number; freeCpus: number; memAvailGb: number }
  leases: StatusLease[]
  /** `providers` in it: read only when the top level has none (an early build of #72) */
  boat: { boxes: WireBox[]; runs: StatusRun[]; outage?: { paused?: boolean; until?: number | null; last?: string | null }; providers?: RemoteProviders } | null
  /** the remote providers (#72): at the top level, also when `boat` is null (no provider) */
  providers?: RemoteProviders
  server?: { version: string | null; pid: number; startedAt: number }
}

/** the providers a status names (#72), or null (an older server). The top level is the place; `boat.providers` is
 *  a harmless fallback (the same object) */
export const providersOf = (s: StatusView): RemoteProviders | null => s.providers ?? s.boat?.providers ?? null

/** the lines `status` and `server status` add when Boat is off (#72): `boat.enabled` true with Boat off (FAIL), and
 *  Boat boxes that were up when Boat turned off. None with Boat on. */
export function boatOffLines(b: BoatState, color: boolean): string[] {
  if (b.on) return []
  const L: string[] = []
  if (boatFail(b)) L.push(paint(color, 'red', `FAIL: boat.enabled is true, but Boat is off: ${b.why ?? 'unknown'} (test-broker doctor)`))
  if (b.keptRows > 0) L.push(`${paint(color, 'yellow', 'warning:')} ${b.keptRows} Boat box(es) may still be up (they were up when Boat turned off)`)
  return L
}

const MAX_ROWS = 10
const SHOWN_ORDER = ['idle', 'busy', 'starting', 'stopped', 'paused', 'removing', 'down', 'quarantined', 'retired']

/** at most MAX_ROWS lines, then one that says how many more */
function capped(lines: string[]): string[] {
  return lines.length > MAX_ROWS ? [...lines.slice(0, MAX_ROWS), `  … and ${lines.length - MAX_ROWS} more (status --json lists all)`] : lines
}

/** `status` without --json: the server, leases here, runs, and boxes by state (about 40 lines at most). remoteLine
 *  false: no `remote:` line (`server status` says Boat's why on its own `boat:` line) */
export function statusText(s: StatusView, now: number, color: boolean, opt: { remoteLine?: boolean } = {}): string {
  const bold = (t: string) => paint(color, 'bold', t)
  const L: string[] = []
  const sv = s.server
  L.push(sv ? `${bold('server:')} test-brokerd ${sv.version?.split(/\s+/)[0] ?? 'unknown'}, up ${ago(now - sv.startedAt)}, pid ${sv.pid}` : `${bold('server:')} up (an older server: no version)`)
  const b = s.box
  L.push(`${bold('here:')} ${b.nproc} CPUs, load ${b.load1}, ${b.leasedCpus} leased, ${b.freeCpus} free, ${b.memAvailGb} GB mem available`)
  L.push(s.leases.length ? bold(`leases here (${s.leases.length}):`) : `${bold('leases here:')} none`)
  L.push(...capped(s.leases.map((l) => `  ${l.id}  ${l.repo} ${l.suite}  ${l.cpus} CPU(s)  since ${ago(now - l.since)}${l.pid != null ? `  pid ${l.pid}` : ''}${l.branch ? `  ${l.branch}` : ''}${l.fallbackOf ? `  (for ${l.fallbackOf})` : ''}`)))
  // Boat off (#72): read before the no-provider answer, so its FAIL and warning lines print there too
  const pv = providersOf(s)
  const boatOff = pv && !pv.boat.on ? pv.boat : null
  if (!s.boat) {
    L.push(`${bold('runs and boxes:')} ${NOT_SET_UP}`, ...(boatOff ? boatOffLines(boatOff, color) : []))
    return `${L.join('\n')}\n`
  }
  if (boatOff) {
    if (opt.remoteLine !== false && pv!.ssh.on) L.push(`${bold('remote:')} ssh hosts only (Boat off: ${boatOff.why ?? 'unknown'})`)
    L.push(...boatOffLines(boatOff, color))
  }
  const runs = [...s.boat.runs].sort((x, y) => +x.done - +y.done || y.startedAt - x.startedAt)
  const live = runs.filter((r) => !r.done).length
  L.push(runs.length ? bold(`runs (${live} running, ${runs.length - live} done):`) : `${bold('runs:')} none`)
  L.push(...capped(runs.map((r) => `  ${r.id}  ${r.repo}  ${r.suite}  ${r.where?.kind === 'ssh' ? 'ssh' : 'boat'}  ${r.done ? 'done' : 'running'}  ${ago(now - r.startedAt)}`)))
  const views = s.boat.boxes.map((x) => ({ b: x, v: viewOf(x, now) }))
  const n = new Map<string, number>()
  for (const { v } of views) n.set(v.shown, (n.get(v.shown) ?? 0) + 1)
  const counts = SHOWN_ORDER.filter((k) => n.has(k)).map((k) => `${n.get(k)} ${paint(color, stateColor(k), k)}`)
  L.push(views.length ? `${bold('boxes:')} ${counts.join(', ')}` : `${bold('boxes:')} none`)
  const out = views.filter(({ v }) => v.out.length)
  L.push(...capped(out.map(({ b: x, v }) => `  ${x.name}  ${v.out.map((o) => `${paint(color, stateColor(o.kind === 'drained' ? 'paused' : o.kind), o.kind === 'drained' ? 'paused' : o.kind)}${o.by === 'you' ? ' by you' : ''}${o.until != null && o.kind === 'paused' ? ` (${ago(o.until - now)} left)` : ''}${o.why ? `: ${o.why}` : ''}`).join('; ')}`)))
  const o = s.boat.outage
  if (o?.paused && !boatOff) L.push(`${bold('Boat paused')}${o.until ? ` until ${new Date(o.until).toISOString().slice(11, 16)} UTC` : ''}: box starts kept failing${o.last ? ` (last: ${o.last})` : ''}`)
  return `${L.join('\n')}\n`
}
