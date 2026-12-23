// Test-run usage: what each run cost, and the report `test-broker usage` prints. The data is runs.db
// (src/db.ts RunsDb); this module only does the arithmetic, so the report and (later) steering read the same numbers.
import { brokerVersion } from './version.ts'
import type { BoxEventRow, LogSummary, PlanRow, RunsDb, UsageRun, UsageShard } from './runs-db.ts'
import { EARLY_STOP_REASON, EARLY_STOP_WINDOW_MS } from './warm.ts'
import { isSshRow, sshHostName } from './ssh-hosts.ts'
import { MACHINE_DEFAULTS, STEER_CHECK_DEFAULTS, sshProviderId, type BillingConfig, type LimitConfig, type MachineConfig, type PriceConfig, type ProviderConfig } from './machine-config.ts'
import { boatSetting, NOT_SET_UP, OLD_NOT_SET_UP } from './providers.ts'

/** Boat bills a default box (4 CPUs) 1 plan hour an hour, a large one (8 CPUs) 2: one plan hour is 4 CPUs for an hour */
export const CPUS_PER_PLAN_HOUR = 4
/** plan hours an hour a box of each size costs while it is up */
export const SIZE_RATE: Record<string, number> = { small: 0.5, default: 1, large: 2, xlarge: 4 }
const DAY = 86_400_000
/** box states Boat bills (the box is up). Not `untracked` (a box event of a start with Boat off, #72): it ends the up
 *  stretch before it, with no up-hours and no start, until the box's next event (a start with Boat on records it) */
const UP = new Set(['creating', 'resuming', 'idle', 'busy'])

/** a shard's plan hours: its CPUs (2 a unit) for its seconds */
export const shardPlanHours = (units: number, secs: number) => (units * 2 * secs) / 3600 / CPUS_PER_PLAN_HOUR

/** `resources: peak RAM 8408 MB of 15991 MB (box), CPU busy mean 94% p95 100% of 4 CPU(s), 41 samples` → numbers */
export function parseResources(log: string): Pick<UsageShard, 'peakRamMb' | 'cpuMean' | 'cpuP95' | 'cpus'> {
  const all = [...log.matchAll(/resources: peak RAM (\d+) MB of \d+ MB \(box\), CPU busy mean (\d+)% p95 (\d+)% of (\d+) CPU/g)]
  const m = all.at(-1)
  return m ? { peakRamMb: +m[1], cpuMean: +m[2], cpuP95: +m[3], cpus: +m[4] } : {}
}

/** UTC day of a time, `2026-11-18` */
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10)

/** ssh: runs only on ssh hosts; sshHours: the hours the ssh hosts were busy (no Boat cost: a fixed monthly price, #42) */
type Bucket = { runs: number; boat: number; ssh: number; local: number; failed: number; cpuMin: number; shardHours: number; boxHours: number; sshHours: number }
const bucket = (): Bucket => ({ runs: 0, boat: 0, ssh: 0, local: 0, failed: 0, cpuMin: 0, shardHours: 0, boxHours: 0, sshHours: 0 })

/**
 * Box hours per day and repo from the state changes: a box costs its size's rate while up; each up stretch goes to
 * the repo the box last ran (so the idle time before a stop counts against that repo, as Boat bills it). Boat boxes
 * only; `ssh`: the ssh hosts' busy hours instead (an hour an hour, whatever the host's size: Boat bills nothing).
 */
export function boxHours(events: BoxEventRow[], from: number, to: number, ssh = false): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>() // day → repo → hours
  const add = (a: number, b: number, size: string, repo: string) => {
    a = Math.max(a, from)
    b = Math.min(b, to)
    while (a < b) {
      const end = Math.min(b, (Math.floor(a / DAY) + 1) * DAY)
      const d = out.get(dayOf(a)) ?? new Map<string, number>()
      d.set(repo, (d.get(repo) ?? 0) + ((end - a) / 3_600_000) * (ssh ? 1 : (SIZE_RATE[size] ?? 1)))
      out.set(dayOf(a), d)
      a = end
    }
  }
  const byBox = new Map<string, BoxEventRow[]>()
  for (const e of events) if (isSshRow(e) === ssh) byBox.set(e.box, [...(byBox.get(e.box) ?? []), e])
  for (const evs of byBox.values()) {
    evs.sort((x, y) => x.t - y.t || x.id - y.id)
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i]
      if (ssh ? e.state !== 'busy' : !UP.has(e.state)) continue
      add(e.t, i + 1 < evs.length ? evs[i + 1].t : to, e.size, e.repo ?? '(none)')
    }
  }
  return out
}

/** hours a top-up must add (between two snapshots) to count as one, not noise in Boat's figures */
export const TOPUP_MIN_HOURS = 0.5

/** today's target in plan hours: the hours left at the day's first snapshot (minus the reserve), over the days left
 *  in the period from then. Fixed for the day, unless hours are bought: a snapshot whose hours left (plan + wallet)
 *  rose since the one before computes it again from there (never lower). null: no snapshot yet. */
export function dayTarget(db: RunsDb, now: number, reserveHours: number): number | null {
  const dayStart = Math.floor(now / DAY) * DAY
  const today = db.plansSince(dayStart).filter((p) => p.t <= now)
  const first = today[0] ?? db.lastPlan()
  if (!first?.periodEnd) return null
  // the wallet pays once the plan's hours are used up: both count toward what is left
  const left = (p: PlanRow) => p.hoursLeft + (p.walletHours ?? 0)
  const at = (p: PlanRow) => (p.periodEnd ? Math.max(0, left(p) - reserveHours) / Math.max(0.5, (p.periodEnd - Math.min(p.t, now)) / DAY) : 0)
  let target = at(first)
  for (let i = 1; i < today.length; i++) if (left(today[i]) - left(today[i - 1]) >= TOPUP_MIN_HOURS) target = Math.max(target, at(today[i]))
  return target
}

/** plan hours per repo in [from, to) from box up time */
export function repoBoxHours(db: RunsDb, from: number, to: number): Map<string, number> {
  const out = new Map<string, number>()
  for (const repos of boxHours(db.boxEventsSince(from), from, to).values()) for (const [r, h] of repos) out.set(r, (out.get(r) ?? 0) + h)
  return out
}

/**
 * One day of the Boat pool (all repos). Hours are plan hours (a large box costs 2 an hour), each stretch counted on the
 * day it began. waits: shards that waited for a busy box; startsAvoided: those that got it (no box start); gaveUp:
 * those placed again; notStartedAfterGiveUp: their runs that then ended as not started. idle: gap = idle, then busy
 * again; tail = idle, then stopped; earlyTail = the tails of boxes stopped early by the warm pool. earlyStops: those
 * stops; earlyStopsThenStart: those followed by a box start of the same size within 10 min (a stop too early).
 */
export type PoolDay = {
  day: string
  waits: number; waitMedianSec: number | null; startsAvoided: number; gaveUp: number; notStartedAfterGiveUp: number
  starts: number
  hours: { busy: number; gap: number; tail: number; earlyTail: number; starting: number; idleShare: number | null }
  earlyStops: number; earlyStopsThenStart: number
}

/** the pool's days from the runs (waits) and the box events (starts, idle stretches, early stops) */
export function poolDays(runs: UsageRun[], events: BoxEventRow[], from: number, to: number): PoolDay[] {
  const days = new Map<string, PoolDay & { w: number[] }>()
  const at = (t: number) => {
    const d = dayOf(t)
    let x = days.get(d)
    if (!x) days.set(d, (x = { day: d, waits: 0, waitMedianSec: null, startsAvoided: 0, gaveUp: 0, notStartedAfterGiveUp: 0, starts: 0, hours: { busy: 0, gap: 0, tail: 0, earlyTail: 0, starting: 0, idleShare: null }, earlyStops: 0, earlyStopsThenStart: 0, w: [] }))
    return x
  }
  for (const r of runs) {
    if (r.whereRan !== 'boat' || !r.shards) continue
    for (const s of r.shards) {
      if (s.waitSecs == null && !s.waitGaveUp) continue
      const d = at(r.startedAt)
      d.waits++
      if (s.waitSecs != null) d.w.push(s.waitSecs)
      if (s.waitGaveUp) {
        d.gaveUp++
        if (r.endedHow === 'not started') d.notStartedAfterGiveUp++
      } else d.startsAvoided++
    }
  }
  // the Boat pool only: ssh hosts are always on and start nothing
  events = events.filter((e) => !isSshRow(e))
  const byBox = new Map<string, BoxEventRow[]>()
  for (const e of events) byBox.set(e.box, [...(byBox.get(e.box) ?? []), e])
  // a restart records every box's state again: the same state twice in a row is one stretch
  for (const [k, evs] of byBox) byBox.set(k, evs.sort((x, y) => x.t - y.t || x.id - y.id).filter((e, i, a) => i === 0 || a[i - 1].state !== e.state))
  // `<env>-<size>-<rand6>`: the pool a box is in
  const envOf = (box: string) => box.split('-').slice(0, -2).join('-')
  const starts = events.filter((e) => (e.state === 'resuming' || e.state === 'creating') && e.t >= from && e.t < to)
  for (const e of starts) at(e.t).starts++
  for (const evs of byBox.values()) {
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i]
      const next = evs[i + 1]
      if (e.state === 'stopping' && e.reason === EARLY_STOP_REASON && e.t >= from && e.t < to) {
        const d = at(e.t)
        d.earlyStops++
        if (starts.some((x) => x.size === e.size && envOf(x.box) === envOf(e.box) && x.t > e.t && x.t - e.t <= EARLY_STOP_WINDOW_MS)) d.earlyStopsThenStart++
      }
      const a = Math.max(e.t, from)
      const b = Math.min(next ? next.t : to, to)
      if (b <= a) continue
      const h = ((b - a) / 3_600_000) * (SIZE_RATE[e.size] ?? 1)
      const d = at(a)
      if (e.state === 'busy') d.hours.busy += h
      else if (e.state === 'resuming' || e.state === 'creating') d.hours.starting += h
      else if (e.state === 'idle') {
        if (next?.state === 'busy') d.hours.gap += h
        else if (next?.state === 'stopping' && next.reason === EARLY_STOP_REASON) d.hours.earlyTail += h
        else if (next) d.hours.tail += h
        // still idle now: neither yet
        else d.hours.gap += h
      }
    }
  }
  return [...days.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(({ w, ...d }) => {
      const H = d.hours
      const idle = H.gap + H.tail + H.earlyTail
      const all = idle + H.busy + H.starting
      return { ...d, waitMedianSec: median(w), hours: { busy: r2(H.busy), gap: r2(H.gap), tail: r2(H.tail), earlyTail: r2(H.earlyTail), starting: r2(H.starting), idleShare: all > 0 ? r2(idle / all) : null } }
    })
}


// ---- the v2 report: `test-broker usage --json` (test-broker-usage/2, #60) ----
//
// The interface scripts and agents read. Stable: after v2 only fields are added; readers ignore fields they do not
// know; every enum is open; a documented field is always present (null = unknown); arrays are never null; instants
// are ISO UTC; days are UTC days. `details` objects are free-form and unstable (display only).

export const USAGE_SCHEMA = 'test-broker-usage/2'

export type Money = { currency: string; amount: number }
/** a meter's window: size minute | hour | day | month | period (open); start/end null when the provider does not say */
export type MeterWindow = { size: string; rolling: boolean | null; start: string | null; end: string | null }
/** the operator's policy on a meter; enforced: test-broker acts on every part of it (#61 enforces configured caps) */
export type MeterPolicy = { target: number | null; cap: number | null; overCap: string | null; reserve: number | null; enforced: boolean }
/** one row per (metric, window, scope); scope account: the provider's figure for the whole account, machine: this machine's use */
export type Meter = {
  metric: string; unit: string; scope: 'account' | 'machine'; window: MeterWindow
  used: number | null; left: number | null; providerLimit: number | null
  policy: MeterPolicy | null; state: string | null; source: string; at: string | null
}
export type Fund = { kind: string; unit: string; left: number | null; total: number | null; expiresAt: string | null }
export type Billing = { model: string; unit: string | null; billsIdle: boolean; period: { start: string; end: string } | null; price: PriceConfig | null }
export type ProviderView = {
  id: string; kind: string; account: string; configured: boolean; at: string | null
  billing: Billing; funds: Fund[]; meters: Meter[]; hosts: { id: string }[]; details: Record<string, unknown>
}
export type WhereCounts = { remote: number; local: number; advised: number }
export type DayProvider = { id: string; runs: number; shards: number; busyHours: number; upHours: number | null; billedUnits: number | null; starts: number | null; cost: Money | null }
export type DayRepo = { repo: string; runs: number; failed: number; cpuMin: number; where: WhereCounts; providers: { id: string; runs: number; busyHours: number; billedUnits: number | null }[] }
export type UsageDay = { day: string; totals: { busyHours: number; cost: Money[] }; providers: DayProvider[]; repos: DayRepo[] }
export type UsageSuite = { repo: string; suite: string; shape: string; runs: number; medianCpuMin: number | null; heavy: boolean | null; where: WhereCounts; providers: { id: string; runs: number; billedUnits: number | null }[] }
export type UsageCheck = { repo: string; name: string; advised: number; wouldAdvise: number; confirmed: number }
export type UsagePool = { provider: string } & PoolDay

export type UsageReport = {
  schema: string; generatedAt: string; brokerVersion: string | null; machine: { id: string }; dayBoundary: 'UTC'
  from: string; to: string
  providers: ProviderView[]
  days: UsageDay[]
  suites: UsageSuite[]
  checks: UsageCheck[]
  pools: UsagePool[]
  /** with `runs` only: every run in the window, newest first */
  runs?: UsageRunView[]
}

export type ShardView = {
  name: string; code: number | null; provider: string; host: string | null; box: string; size: string; units: number; memMb: number
  secs: number | null; peakRamMb: number | null; cpuMean: number | null; cpuP95: number | null; how: string | null
  waitSecs: number | null; waitGaveUp: boolean
  /** CPU steal (%) on `box` while the shard ran there; null: not measured */
  cpuSteal: number | null
  /** the shard ran again after a box fault: its first try; null: it did not. The other fields are the last try's */
  rerun: { box: string; provider: string; host: string; how: string; secs: number | null; cpuSteal: number | null; reason: string } | null
  log: LogSummary | null
}
/** one run as `test-broker usage --runs --json` gives it */
export type UsageRunView = {
  machine: string; id: string; repo: string; worktree: string; branch: string | null; head: string | null; tree: string | null
  suite: string; shape: string; argsN: number
  where: string; whereReason: string | null; whereMessage: string | null
  startedAt: string; endedAt: string | null; secs: number | null; exitCode: number | null; endedHow: string | null
  cpus: number; cpuMin: number | null; heavy: boolean | null
  checks: { name: string; mode: string; message: string }[]; advised: boolean; confirm: string | null
  providers: { id: string; shards: number; busyHours: number; billedUnits: number | null }[]
  shards: ShardView[]
}

const iso = (t: number | null) => (t == null ? null : new Date(t).toISOString())
const median = (a: number[]) => {
  if (!a.length) return null
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}
const r2 = (n: number) => Math.round(n * 100) / 100
const r4 = (n: number) => Math.round(n * 10000) / 10000
const r2n = (n: number | null) => (n == null ? null : r2(n))

export { brokerVersion }

/** the provider an ssh host bills to: its configured provider, else its name (a host no longer configured too) */
function hostProvider(cfg: MachineConfig, host: string): string {
  const h = cfg.ssh.hosts.find((x) => x.name === host)
  return h ? sshProviderId(h) : host
}
const shardHost = (s: Pick<UsageShard, 'box' | 'kind' | 'host'>) => (s.kind === 'ssh' ? (s.host ?? sshHostName(s.box) ?? s.box) : null)
const shardProvider = (cfg: MachineConfig, s: Pick<UsageShard, 'box' | 'kind' | 'host'>) => (s.kind === 'ssh' ? hostProvider(cfg, shardHost(s)!) : 'boat')
const eventProvider = (cfg: MachineConfig, e: BoxEventRow) => (isSshRow(e) ? hostProvider(cfg, sshHostName(e.box) ?? e.box) : 'boat')

/** why a run went where it did, as a code (open enum); null on a remote run */
export function whereReason(whereRan: string, why: string | null): string | null {
  if (whereRan === 'advised') return 'steered'
  if (whereRan !== 'local' || !why) return null
  if (why === 'suite runs local only') return 'suiteLocalOnly'
  // --no-boat: the text of runs.db rows before v0.13.4 (#102)
  if (why === '--here' || why === '--no-boat') return 'remoteOff'
  // the texts of v0.13.0 (#69), and the old ones (Boat …) that runs.db rows of earlier versions hold
  if (/^(?:remote|Boat) run \S+ not started/.test(why)) return 'remoteNotStarted'
  if (why === NOT_SET_UP || why === OLD_NOT_SET_UP) return 'remoteNotSetUp'
  if (why.startsWith('remote error:') || why.startsWith('Boat error:')) return 'remoteError'
  if (why === 'peek: remote boxes not tried' || why === 'peek: Boat not tried') return 'notTried'
  return 'remoteUnavailable'
}
const whereOf = (whereRan: string) => (whereRan === 'boat' || whereRan === 'ssh' ? 'remote' : whereRan)

/** a run's use per provider: its shards, their busy hours and (Boat) the plan hours they held */
function runProviders(cfg: MachineConfig, r: UsageRun): UsageRunView['providers'] {
  const m = new Map<string, { id: string; shards: number; busyHours: number; billedUnits: number | null }>()
  for (const s of r.shards ?? []) {
    const id = shardProvider(cfg, s)
    const p = m.get(id) ?? { id, shards: 0, busyHours: 0, billedUnits: id === 'boat' ? 0 : null }
    p.shards++
    p.busyHours += (s.secs ?? 0) / 3600
    if (p.billedUnits != null) p.billedUnits += shardPlanHours(s.units, s.secs ?? 0)
    m.set(id, p)
  }
  return [...m.values()].map((p) => ({ ...p, busyHours: r2(p.busyHours), billedUnits: r2n(p.billedUnits) }))
}

export function runView(r: UsageRun, cfg: MachineConfig = MACHINE_DEFAULTS): UsageRunView {
  const checks = (r.steer?.reasons ?? []).map((x) => ({ name: x.check, mode: x.mode, message: x.message }))
  return {
    machine: cfg.boat.hostId, id: r.id, repo: r.repo, worktree: r.root, branch: r.branch, head: r.head, tree: r.tree,
    suite: r.suite, shape: r.shape, argsN: r.argsN,
    where: whereOf(r.whereRan), whereReason: whereReason(r.whereRan, r.boatWhy),
    whereMessage: r.boatWhy ?? (r.whereRan === 'advised' && checks.length ? checks.map((c) => c.message).join('; ') : null),
    startedAt: iso(r.startedAt)!, endedAt: iso(r.endedAt), secs: r.endedAt != null ? Math.round((r.endedAt - r.startedAt) / 1000) : null, exitCode: r.exitCode, endedHow: r.endedHow,
    cpus: r.cpus, cpuMin: r2n(r.cpuMin), heavy: r.heavy,
    checks, advised: r.steer?.advised ?? false, confirm: r.steer?.confirm ?? null,
    providers: runProviders(cfg, r),
    shards: (r.shards ?? []).map((x) => ({
      name: x.name, code: x.code, provider: shardProvider(cfg, x), host: shardHost(x) ?? x.box, box: x.box, size: x.size, units: x.units, memMb: x.memMb,
      secs: x.secs, peakRamMb: x.peakRamMb ?? null, cpuMean: x.cpuMean ?? null, cpuP95: x.cpuP95 ?? null, how: x.how ?? null,
      waitSecs: x.waitSecs ?? null, waitGaveUp: !!x.waitGaveUp, cpuSteal: x.steal ?? null,
      rerun: x.rerun ? { box: x.rerun.box, provider: shardProvider(cfg, x.rerun), host: shardHost(x.rerun) ?? x.rerun.box, how: x.rerun.how, secs: x.rerun.secs, cpuSteal: x.rerun.steal ?? null, reason: x.rerun.reason } : null,
      log: x.log ?? null,
    })),
  }
}

/** hours and starts from the box events, per provider, UTC day and repo */
type Acc = { billed: number; up: number; busy: number; starts: number }
const acc = (): Acc => ({ billed: 0, up: 0, busy: 0, starts: 0 })
const START_STATES = new Set(['creating', 'resuming'])
function eventStats(cfg: MachineConfig, events: BoxEventRow[], from: number, to: number): Map<string, Map<string, Map<string, Acc>>> {
  const out = new Map<string, Map<string, Map<string, Acc>>>()
  const at = (prov: string, day: string, repo: string) => {
    const d = out.get(prov) ?? new Map<string, Map<string, Acc>>()
    out.set(prov, d)
    const r = d.get(day) ?? new Map<string, Acc>()
    d.set(day, r)
    const a = r.get(repo) ?? acc()
    r.set(repo, a)
    return a
  }
  const byBox = new Map<string, BoxEventRow[]>()
  for (const e of events) byBox.set(e.box, [...(byBox.get(e.box) ?? []), e])
  for (const raw of byBox.values()) {
    // a restart records every box's state again: the same state twice in a row is one stretch
    const evs = raw.sort((x, y) => x.t - y.t || x.id - y.id).filter((e, i, a) => i === 0 || a[i - 1].state !== e.state || a[i - 1].repo !== e.repo)
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i]
      const prov = eventProvider(cfg, e)
      const ssh = isSshRow(e)
      const repo = e.repo ?? '(none)'
      if (!ssh && START_STATES.has(e.state) && e.t >= from && e.t < to) at(prov, dayOf(e.t), repo).starts++
      const up = !ssh && UP.has(e.state)
      const busy = e.state === 'busy'
      if (!up && !busy) continue
      let a = Math.max(e.t, from)
      const b = Math.min(i + 1 < evs.length ? evs[i + 1].t : to, to)
      while (a < b) {
        const end = Math.min(b, (Math.floor(a / DAY) + 1) * DAY)
        const h = (end - a) / 3_600_000
        const x = at(prov, dayOf(a), repo)
        if (up) {
          x.up += h
          x.billed += h * (SIZE_RATE[e.size] ?? 1)
        }
        if (busy) x.busy += h
        a = end
      }
    }
  }
  return out
}
const sumAcc = (xs: Iterable<Acc>): Acc => {
  const s = acc()
  for (const x of xs) {
    s.billed += x.billed
    s.up += x.up
    s.busy += x.busy
    s.starts += x.starts
  }
  return s
}

type ProvInfo = { id: string; kind: string; billing: Billing; conf: ProviderConfig | undefined }

function billingOf(kind: string, conf: BillingConfig | undefined, period: Billing['period']): Billing {
  const def = kind === 'boat' ? { model: 'plan', unit: 'planHour', billsIdle: true } : { model: 'flat', unit: null, billsIdle: false }
  return { model: conf?.model ?? def.model, unit: conf?.unit !== undefined ? conf.unit : def.unit, billsIdle: conf?.billsIdle ?? def.billsIdle, period, price: conf?.price ?? null }
}
/** a provider's figures from its stats: Boat bills plan hours of up time; another provider bills its busy hours only
 *  when its billing has a unit (null: a flat price) */
function figures(p: ProvInfo, a: Acc): { billed: number | null; up: number | null; starts: number | null; cost: Money | null } {
  const billed = p.kind === 'boat' ? a.billed : p.billing.unit ? a.busy : null
  const price = p.billing.price
  return {
    billed, up: p.kind === 'boat' ? a.up : null, starts: p.kind === 'boat' ? a.starts : null,
    cost: price && price.per === 'unit' && billed != null ? { currency: price.currency, amount: r4(billed * price.amount) } : null,
  }
}

const monthStart = (t: number) => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}
const nextMonth = (t: number) => {
  const d = new Date(monthStart(t))
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
}
/** the same time one month before, the day clamped to that month's last (Mar 31 → Feb 28) */
const monthBefore = (t: number) => {
  const d = new Date(t)
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).getUTCDate()
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())
}

/** the budget steer check's effective mode: the check's own (or its default), at most steer.mode */
function budgetMode(cfg: MachineConfig): string {
  const rank = { off: 0, log: 1, advise: 2 } as Record<string, number>
  const own = cfg.steer.checks.budget ?? STEER_CHECK_DEFAULTS.budget ?? cfg.steer.mode
  return rank[own] <= rank[cfg.steer.mode] ? own : cfg.steer.mode
}

function meterState(used: number | null, p: MeterPolicy | null): string | null {
  if (!p || used == null || (p.target == null && p.cap == null)) return null
  if (p.cap != null && used > p.cap) return 'overCap'
  if (p.target != null && used > p.target) return 'overTarget'
  return 'ok'
}
function mkMeter(o: Omit<Meter, 'left' | 'state' | 'providerLimit' | 'policy'> & { left?: number | null; providerLimit?: number | null; policy?: MeterPolicy | null }): Meter {
  const policy = o.policy ?? null
  const providerLimit = o.providerLimit ?? null
  const used = o.used == null ? null : o.unit === 'start' ? o.used : o.metric === 'cost' ? r4(o.used) : r2(o.used)
  const ceiling = policy?.cap ?? providerLimit
  const left = o.left !== undefined ? o.left : ceiling != null && used != null ? r2(Math.max(0, ceiling - used)) : null
  return { metric: o.metric, unit: o.unit, scope: o.scope, window: o.window, used, left, providerLimit, policy, state: meterState(used, policy), source: o.source, at: o.at }
}
const configPolicy = (l: LimitConfig): MeterPolicy => ({ target: l.target, cap: l.cap, overCap: l.overCap, reserve: null, enforced: false })

export function usageReport(db: RunsDb, o: { days: number; repo?: string; now?: number; runs?: boolean; cfg?: MachineConfig; brokerVersion?: string | null }): UsageReport {
  const cfg = o.cfg ?? MACHINE_DEFAULTS
  const now = o.now ?? Date.now()
  const at = iso(now)!
  const from = (Math.floor(now / DAY) - (o.days - 1)) * DAY
  const dayStart = Math.floor(now / DAY) * DAY
  const want = (repo: string) => !o.repo || repo.toLowerCase() === o.repo.toLowerCase()
  const allRuns = db.runsSince(from)
  const runs = allRuns.filter((r) => want(r.repo))
  const plan = db.lastPlan()

  // the providers: Boat, the configured ssh providers, and any other seen in the window
  const boatPeriod = plan?.periodEnd ? { start: iso(monthBefore(plan.periodEnd))!, end: iso(plan.periodEnd)! } : null
  // ssh providers: no billing period is known (null); a 'period' limit there reads null
  const calPeriod = null
  const provs = new Map<string, ProvInfo>()
  const hosts = new Map<string, Set<string>>()
  const addProv = (id: string, kind: string) => {
    if (!provs.has(id)) provs.set(id, { id, kind, conf: cfg.providers[id], billing: billingOf(kind, cfg.providers[id]?.billing, kind === 'boat' ? boatPeriod : calPeriod) })
    if (!hosts.has(id)) hosts.set(id, new Set())
  }
  addProv('boat', 'boat')
  for (const h of cfg.ssh.hosts) {
    addProv(sshProviderId(h), 'ssh')
    hosts.get(sshProviderId(h))!.add(h.name)
  }
  const configured = new Set(provs.keys())

  const periodStart = (p: ProvInfo) => (p.billing.period ? Date.parse(p.billing.period.start) : null)
  const earliest = Math.min(from, monthStart(now), ...[...provs.values()].map((p) => periodStart(p) ?? from))
  const events = db.boxEventsSince(earliest)
  // Boat not configured (#72): off by config; or auto with no `boat limits` snapshot in the last 30 days and no Boat
  // box event in the window (a machine with no Boat CLI)
  const setting = boatSetting(cfg)
  if (setting === 'off' || (setting === 'auto' && !(plan && plan.t >= now - 30 * DAY) && !events.some((e) => !isSshRow(e) && e.t >= from))) configured.delete('boat')
  for (const e of events)
    if (isSshRow(e) && e.t >= from) {
      const id = eventProvider(cfg, e)
      addProv(id, 'ssh')
      hosts.get(id)!.add(sshHostName(e.box) ?? e.box)
    }
  for (const r of allRuns)
    for (const s of r.shards ?? [])
      if (s.kind === 'ssh') {
        const id = shardProvider(cfg, s)
        addProv(id, 'ssh')
        hosts.get(id)!.add(shardHost(s)!)
      }

  // window use from the box events (machine meters)
  const windowAcc = (id: string, a: number, b: number) => sumAcc([...(eventStats(cfg, events, a, b).get(id)?.values() ?? [])].flatMap((d) => [...d.values()]))
  const usedOf = (p: ProvInfo, metric: string, a: number, b: number): number | null => {
    const w = windowAcc(p.id, a, b)
    const f = figures(p, w)
    if (metric === 'billedUnits') return f.billed
    if (metric === 'busyHours') return w.busy
    if (metric === 'upHours') return f.up
    if (metric === 'starts') return f.starts
    if (metric === 'cost') return f.cost?.amount ?? null
    return null
  }
  const unitOf = (p: ProvInfo, metric: string) =>
    metric === 'billedUnits' ? (p.billing.unit ?? 'hour') : metric === 'starts' ? 'start' : metric === 'cost' ? (p.billing.price?.currency ?? 'XXX') : 'hour'
  const windowOf = (p: ProvInfo, size: string): [number, number] | null => {
    if (size === 'hour') return [Math.floor(now / 3_600_000) * 3_600_000, (Math.floor(now / 3_600_000) + 1) * 3_600_000]
    if (size === 'day') return [dayStart, dayStart + DAY]
    if (size === 'month') return [monthStart(now), nextMonth(now)]
    if (size === 'period') return p.billing.period ? [Date.parse(p.billing.period.start), Date.parse(p.billing.period.end)] : null
    return null
  }
  /** a machine meter for this machine's use in a window, with a configured limit's policy (or `policy`) */
  const machineMeter = (p: ProvInfo, metric: string, size: string, policy: MeterPolicy | null): Meter => {
    const w = windowOf(p, size)
    return mkMeter({
      metric, unit: unitOf(p, metric), scope: 'machine', window: { size, rolling: false, start: w ? iso(w[0]) : null, end: w ? iso(w[1]) : null },
      used: w ? usedOf(p, metric, w[0], Math.min(w[1], now)) : null, policy, source: 'computed', at,
    })
  }

  const providers: ProviderView[] = [...provs.values()].map((p) => {
    const limits = [...(p.conf?.limits ?? [])]
    const take = (metric: string, size: string) => {
      const i = limits.findIndex((l) => l.metric === metric && l.window === size)
      return i < 0 ? null : limits.splice(i, 1)[0]
    }
    const meters: Meter[] = []
    const funds: Fund[] = []
    let pAt: string | null = null
    const details: Record<string, unknown> = {}
    if (p.kind === 'boat') {
      if (plan) {
        pAt = iso(plan.t)
        details.activeBoxes = plan.active
        funds.push({ kind: 'plan', unit: 'planHour', left: r2(plan.hoursLeft), total: r2n(plan.planHours ?? null), expiresAt: iso(plan.periodEnd) })
        if (plan.walletHours != null) funds.push({ kind: 'wallet', unit: 'planHour', left: r2(plan.walletHours), total: null, expiresAt: null })
        const st = plan.starts
        const reserve: MeterPolicy = { target: null, cap: null, overCap: null, reserve: cfg.boat.startsReserve, enforced: true }
        for (const size of ['minute', 'hour', 'day'] as const) {
          const w0 = st?.[size]
          // a window Boat left out (all null) is not a row
          const w = w0 && (w0.used != null || w0.remaining != null || w0.limit != null) ? w0 : null
          if (!w && !(size === 'day' && plan.startsUsed != null)) continue
          meters.push(mkMeter({
            metric: 'starts', unit: 'start', scope: 'account', window: { size, rolling: null, start: null, end: null },
            used: w ? w.used : plan.startsUsed, left: w ? w.remaining : null, providerLimit: w ? w.limit : null,
            policy: size === 'day' ? reserve : null, source: 'provider', at: pAt,
          }))
        }
      }
      const sc = take('starts', 'day')
      meters.push(machineMeter(p, 'starts', 'day', sc ? configPolicy(sc) : null))
      if (plan) {
        const total = plan.planHours ?? null
        meters.push(mkMeter({
          metric: 'billedUnits', unit: 'planHour', scope: 'account', window: { size: 'period', rolling: false, start: boatPeriod?.start ?? null, end: boatPeriod?.end ?? null },
          used: total != null ? Math.max(0, total - plan.hoursLeft) : null, left: r2(plan.hoursLeft), providerLimit: r2n(total), source: 'provider', at: pAt,
        }))
        if (plan.last24hHours != null)
          meters.push(mkMeter({
            metric: 'billedUnits', unit: 'planHour', scope: 'account', window: { size: 'day', rolling: true, start: iso(plan.t - DAY), end: pAt },
            used: plan.last24hHours, source: 'provider', at: pAt,
          }))
      }
      // the day target (steer's budget check) is the day row's target; a configured limit's target replaces it
      const target = dayTarget(db, now, cfg.steer.reserveHours)
      const bc = take('billedUnits', 'day')
      const bp: MeterPolicy | null =
        bc ? { ...configPolicy(bc), target: bc.target ?? r2n(target) } : target != null ? { target: r2(target), cap: null, overCap: null, reserve: null, enforced: budgetMode(cfg) === 'advise' } : null
      meters.push(machineMeter(p, 'billedUnits', 'day', bp))
    }
    const bh = take('busyHours', 'day')
    meters.push(machineMeter(p, 'busyHours', 'day', bh ? configPolicy(bh) : null))
    for (const l of limits) meters.push(machineMeter(p, l.metric, l.window, configPolicy(l)))
    return {
      id: p.id, kind: p.kind, account: p.conf?.account ?? 'default', configured: configured.has(p.id), at: pAt,
      billing: p.billing, funds, meters, hosts: [...(hosts.get(p.id) ?? [])].sort().map((id) => ({ id })), details,
    }
  })

  // days: runs and box events per UTC day, provider and repo (narrowed by --repo)
  const stats = eventStats(cfg, events, from, now)
  type DP = { runs: number; shards: number; acc: Acc }
  type DR = { runs: number; failed: number; cpuMin: number; where: WhereCounts; prov: Map<string, { runs: number; acc: Acc; runBilled: number }> }
  const days = new Map<string, { prov: Map<string, DP>; repos: Map<string, DR> }>()
  const dayAt = (day: string) => {
    const d = days.get(day) ?? { prov: new Map(), repos: new Map() }
    days.set(day, d)
    return d
  }
  const dp = (day: string, id: string) => {
    const d = dayAt(day)
    const x = d.prov.get(id) ?? { runs: 0, shards: 0, acc: acc() }
    d.prov.set(id, x)
    return x
  }
  const dr = (day: string, repo: string) => {
    const d = dayAt(day)
    const x = d.repos.get(repo) ?? { runs: 0, failed: 0, cpuMin: 0, where: { remote: 0, local: 0, advised: 0 }, prov: new Map() }
    d.repos.set(repo, x)
    return x
  }
  const drp = (x: DR, id: string) => {
    const y = x.prov.get(id) ?? { runs: 0, acc: acc(), runBilled: 0 }
    x.prov.set(id, y)
    return y
  }
  for (const r of runs) {
    const day = dayOf(r.startedAt)
    const x = dr(day, r.repo)
    x.runs++
    const w = whereOf(r.whereRan)
    if (w === 'remote' || w === 'local' || w === 'advised') x.where[w]++
    if (r.exitCode != null && r.exitCode !== 0) x.failed++
    x.cpuMin += r.cpuMin ?? 0
    for (const rp of runProviders(cfg, r)) {
      const y = dp(day, rp.id)
      y.runs++
      y.shards += rp.shards
      drp(x, rp.id).runs++
    }
  }
  for (const [id, byDay] of stats)
    for (const [day, repos] of byDay)
      for (const [repo, a] of repos) {
        if (!want(repo)) continue
        const s = sumAcc([dp(day, id).acc, a])
        dp(day, id).acc = s
        const y = drp(dr(day, repo), id)
        y.acc = sumAcc([y.acc, a])
      }
  const provInfo = (id: string) => provs.get(id) ?? { id, kind: 'ssh', conf: undefined, billing: billingOf('ssh', undefined, calPeriod) }
  const usageDays: UsageDay[] = [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, d]) => {
      const dps: DayProvider[] = [...d.prov.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, x]) => {
        const f = figures(provInfo(id), x.acc)
        return { id, runs: x.runs, shards: x.shards, busyHours: r2(x.acc.busy), upHours: r2n(f.up), billedUnits: r2n(f.billed), starts: f.starts, cost: f.cost }
      })
      const cost = new Map<string, number>()
      for (const x of dps) if (x.cost) cost.set(x.cost.currency, (cost.get(x.cost.currency) ?? 0) + x.cost.amount)
      return {
        day,
        totals: { busyHours: r2(dps.reduce((n, x) => n + x.busyHours, 0)), cost: [...cost].map(([currency, amount]) => ({ currency, amount: r4(amount) })) },
        providers: dps,
        repos: [...d.repos.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([repo, x]) => ({
          repo, runs: x.runs, failed: x.failed, cpuMin: r2(x.cpuMin), where: x.where,
          providers: [...x.prov.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, y]) => ({ id, runs: y.runs, busyHours: r2(y.acc.busy), billedUnits: r2n(figures(provInfo(id), y.acc).billed) })),
        })),
      }
    })

  // suites: cost per repo, suite and shape, costliest first
  const keys = new Map<string, UsageRun[]>()
  for (const r of runs) {
    const k = `${r.repo}\u0000${r.suite}\u0000${r.shape}`
    keys.set(k, [...(keys.get(k) ?? []), r])
  }
  const suites = [...keys.entries()].map(([k, rs]) => {
    const [repo, suite, shape] = k.split('\u0000')
    const where: WhereCounts = { remote: 0, local: 0, advised: 0 }
    const prov = new Map<string, { id: string; runs: number; billedUnits: number | null }>()
    for (const r of rs) {
      const w = whereOf(r.whereRan)
      if (w === 'remote' || w === 'local' || w === 'advised') where[w]++
      for (const rp of runProviders(cfg, r)) {
        const y = prov.get(rp.id) ?? { id: rp.id, runs: 0, billedUnits: rp.billedUnits == null ? null : 0 }
        y.runs++
        if (y.billedUnits != null) y.billedUnits = r2(y.billedUnits + (rp.billedUnits ?? 0))
        prov.set(rp.id, y)
      }
    }
    const done = rs.filter((r) => r.cpuMin != null)
    return {
      repo, suite, shape, runs: rs.length, medianCpuMin: median(done.map((r) => r.cpuMin!)), heavy: rs.find((r) => r.heavy != null)?.heavy ?? null,
      where, providers: [...prov.values()].sort((a, b) => a.id.localeCompare(b.id)),
    }
  })
  const billedSum = (s: UsageSuite) => s.providers.reduce((n, p) => n + (p.billedUnits ?? 0), 0)
  suites.sort((a, b) => billedSum(b) - billedSum(a) || (b.medianCpuMin ?? 0) - (a.medianCpuMin ?? 0))

  const st = new Map<string, UsageCheck>()
  for (const r of runs)
    for (const x of r.steer?.reasons ?? []) {
      const k = `${r.repo}\u0000${x.check}`
      const e = st.get(k) ?? { repo: r.repo, name: x.check, advised: 0, wouldAdvise: 0, confirmed: 0 }
      if (r.whereRan === 'advised') e.advised++
      else if (r.steer!.confirm) e.confirmed++
      else e.wouldAdvise++
      st.set(k, e)
    }

  return {
    schema: USAGE_SCHEMA, generatedAt: at, brokerVersion: o.brokerVersion !== undefined ? o.brokerVersion : brokerVersion(),
    machine: { id: cfg.boat.hostId }, dayBoundary: 'UTC', from: dayOf(from), to: dayOf(now),
    providers,
    days: usageDays,
    suites,
    checks: [...st.values()],
    // the pool is shared: every repo's runs and boxes (--repo does not narrow it)
    pools: poolDays(o.repo ? allRuns : runs, events, from, now).map((d) => ({ provider: 'boat', ...d })),
    ...(o.runs ? { runs: [...runs].reverse().map((r) => runView(r, cfg)) } : {}),
  }
}

const fmt = (n: number | null, d = 1) => (n == null ? '-' : n.toFixed(d))

export function formatUsage(u: UsageReport): string {
  const L: string[] = []
  L.push(`test-broker usage ${u.from} .. ${u.to} (UTC days; machine ${u.machine.id})`)
  L.push('')
  const ids = [...new Set(u.days.flatMap((d) => d.providers.map((p) => p.id)))].sort()
  const unitOf = (id: string) => u.providers.find((p) => p.id === id)?.billing.unit ?? null
  const col = (id: string) => `${id} ${unitOf(id) === 'planHour' ? 'plan-h' : unitOf(id) ? `${unitOf(id)}s` : 'busy-h'}`
  L.push(`day         repo                               runs remote local fail  cpu-min${ids.map((id) => `  ${col(id).padStart(Math.max(10, col(id).length))}`).join('')}`)
  for (const d of u.days)
    for (const r of d.repos) {
      const cell = (id: string) => {
        const p = r.providers.find((x) => x.id === id)
        const v = p ? (p.billedUnits ?? p.busyHours) : null
        return `  ${fmt(v).padStart(Math.max(10, col(id).length))}`
      }
      L.push(`${d.day}  ${r.repo.padEnd(34)} ${String(r.runs).padStart(4)} ${String(r.where.remote).padStart(6)} ${String(r.where.local).padStart(5)} ${String(r.failed).padStart(4)} ${r.cpuMin.toFixed(0).padStart(8)}${ids.map(cell).join('')}`)
    }
  L.push('')
  L.push('costliest suites (repo, suite, shape): runs, median cpu-min, billed per provider (shards only)')
  for (const s of u.suites.slice(0, 15))
    L.push(`  ${`${s.repo} ${s.suite} (${s.shape})${s.heavy ? ' heavy' : ''}`.padEnd(58)} ${String(s.runs).padStart(4)}  ${s.medianCpuMin == null ? '     -' : s.medianCpuMin.toFixed(1).padStart(6)}  ${s.providers.map((p) => `${p.id} ${fmt(p.billedUnits)}`).join(', ') || '-'}`)
  if (u.checks.length) {
    L.push('')
    L.push('steering: advised (not run) / would advise (log mode, ran) / confirmed (ran on a reason)')
    for (const x of u.checks) L.push(`  ${`${x.repo} ${x.name}`.padEnd(48)} ${String(x.advised).padStart(4)} ${String(x.wouldAdvise).padStart(4)} ${String(x.confirmed).padStart(4)}`)
  }
  if (u.pools.length) {
    L.push('')
    L.push('pools (plan hours): starts, waits (median s, gave up), busy, idle gap / tail / early tail, idle share, early stops (then a start in 10 min)')
    for (const p of u.pools) {
      const h = p.hours
      L.push(`  ${p.provider} ${p.day}  starts ${String(p.starts).padStart(4)}  waits ${String(p.waits).padStart(4)} (${p.waitMedianSec ?? '-'} s, ${p.gaveUp} gave up)  busy ${h.busy.toFixed(1).padStart(6)}  idle ${h.gap.toFixed(1)} / ${h.tail.toFixed(1)} / ${h.earlyTail.toFixed(1)}  ${h.idleShare == null ? '-' : `${Math.round(h.idleShare * 100)}%`}  early stops ${p.earlyStops} (${p.earlyStopsThenStart})`)
    }
  }
  L.push('')
  L.push('providers now:')
  // Boat not configured and with no figures in the window (#72): no line
  const boatFigures = u.pools.length > 0 || u.days.some((d) => d.providers.some((p) => p.id === 'boat'))
  for (const p of u.providers) {
    if (p.kind === 'boat' && !p.configured && !boatFigures) continue
    L.push(`  ${p.id} (${p.kind}, account ${p.account}${p.configured ? '' : ', not configured'}; billing ${p.billing.model}${p.billing.unit ? ` in ${p.billing.unit}s` : ''}${p.at ? `; as of ${p.at.slice(0, 16).replace('T', ' ')} UTC` : ''})`)
    for (const f of p.funds) L.push(`    ${f.kind}: ${fmt(f.left)} ${f.unit} left${f.total != null ? ` of ${fmt(f.total)}` : ''}${f.expiresAt ? ` until ${f.expiresAt.slice(0, 10)}` : ''}`)
    for (const m of p.meters) {
      const pol = m.policy
      const parts = [
        m.used != null ? `${m.unit === 'start' ? m.used : fmt(m.used, 2)} used` : null,
        m.left != null ? `${m.unit === 'start' ? m.left : fmt(m.left, 2)} left` : null,
        m.providerLimit != null ? `limit ${m.providerLimit}` : null,
        pol?.target != null ? `target ${pol.target}` : null,
        pol?.cap != null ? `cap ${pol.cap} (${pol.overCap}${pol.enforced ? '' : ', not enforced'})` : null,
        pol?.reserve != null ? `reserve ${pol.reserve}` : null,
        m.state && m.state !== 'ok' ? m.state : null,
      ].filter(Boolean)
      L.push(`    ${m.metric} ${m.window.rolling ? 'last 24 h' : `per ${m.window.size}`} (${m.scope}, ${m.unit}): ${parts.join(', ') || '-'}`)
    }
  }
  return L.join('\n')
}

export function formatRuns(runs: UsageRunView[]): string {
  const L = ['runs, newest first: started (UTC), repo, suite (shape), where (providers), exit, secs, cpu-min, steering, worktree']
  for (const r of runs) {
    const where = r.providers.length ? `${r.where} (${r.providers.map((p) => p.id).join('+')})` : r.where
    L.push(
      `  ${r.startedAt.slice(5, 16).replace('T', ' ')}  ${r.repo.padEnd(28)} ${`${r.suite} (${r.shape})${r.heavy ? ' heavy' : ''}`.padEnd(36)} ${where.padEnd(16)} ${String(r.exitCode ?? '-').padStart(3)} ${String(r.secs ?? '-').padStart(5)} ${(r.cpuMin == null ? '-' : r.cpuMin.toFixed(1)).padStart(7)}  ${r.checks.length ? `${r.advised ? 'advised' : r.confirm ? 'confirmed' : 'would advise'}:${r.checks.map((c) => c.name).join(',')}` : '-'}  ${r.worktree}`,
    )
  }
  return L.join('\n')
}
