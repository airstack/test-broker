// test-broker's machine settings: ~/.config/test-broker/config.json over defaults. Paths for its state and socket.
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { SPEED_DEFAULTS, type SpeedConfig } from './boxspeed.ts'

export const BOX_SIZES = ['small', 'default', 'large', 'xlarge'] as const
export type BoxSize = (typeof BOX_SIZES)[number]

export type MachineConfig = {
  /** the share of nproc test-broker grants to local runs */
  budgetFactor: number
  boatBin: string
  boat: {
    /** Boat on or off (#72): 'auto' (default): on when the boat CLI answers at the start; true: on, and a CLI that
     *  fails at the start shows as a FAIL; false: off, no boat call at all (as maxBoxes 0) */
    enabled: BoatEnabled
    maxBoxes: number
    /** Boat starts per day kept back for the operator */
    startsReserve: number
    /** every shard must be running within this long of the answer, else the run is cancelled */
    startDeadlineSec: number
    /** default no-output limit per shard (a suite may set its own) */
    silentSec: number
    /** an idle running box is stopped after this long */
    idleStopMin: number
    /** an idle box past its pool's warm target is stopped after this long (the warm pool; at idleStopMin or more: off) */
    shortIdleMin: number
    /** an agent's hint (`test-broker hint`) counts this long with no test run */
    hintTtlMin: number
    /** the most a shard waits for a busy box (caps the repos' and suites' maxWaitSec; 0: no shard waits) */
    maxWaitSec: number
    /** a stopped box is deleted after this long unused */
    stoppedDeleteHours: number
    /**
     * Boat outage pause: this many box starts that fail (a create, resume or upload) within outageWindowMin, on at
     * least 2 boxes, pause Boat for outagePauseMin. Runs go local meanwhile; then one ask tries Boat again, and a
     * failure there pauses it again at once. 0: never pause.
     */
    outageFails: number
    outageWindowMin: number
    outagePauseMin: number
    /** infra failures of one box within this many seconds of its last counted one count as one (one Boat event fails
     *  every shard on a box at once, #38); 0: each counts */
    infraFailWindowSec: number
    /** box TTL given to `boat new` / extended on use */
    ttlSec: number
    /** a failed shard's artifacts larger than this (compressed) are not brought back */
    artifactsMaxMb: number
    /** the box sizes this machine may use; a suite with a shard of another size runs locally */
    sizes: BoxSize[]
    /** GitHub owners whose private repos may run on Boat; [] = none */
    owners: string[]
    /** names this dev box's pools on the Boat account (`tbx-<hostId>-<pool>…`): unique per dev box */
    hostId: string
    /** per repo (owner/name): its remote script's infra exit codes, for a repo whose .test-broker.json sets none */
    infraExitCodes: Record<string, number[]>
    /**
     * Shards share boxes by units (1 unit = 2 CPUs + 4 GB; small 1, default 2, large 4) and RAM (a shard's memGb, else 4 GB a unit): each shard gets its own slot
     * on the box, its own CPUs (taskset) and CIB_SLOT/CIB_UNITS/CIB_CPUS/CIB_CPUSET/CIB_MEM_MB. Off: one shard per box,
     * as before. Turn it on only when every repo's remote script keeps its slots apart (ports, dirs).
     */
    packing: boolean
    /** box speed: slow boxes go last, or are retired; see boxspeed.ts */
    speed: SpeedConfig
  }
  /** run logs and artifacts in the state dir are deleted after this many days */
  keepDays: number
  /** run logs (and big text artifacts) older than this are compressed */
  compressAfterHours: number
  /** steering of heavy test runs, from runs.db */
  steer: SteerConfig
  /** always-on hosts reached over ssh, used beside the Boat pool (#42); off by default */
  ssh: SshConfig
  /** per provider (`boat`, or an ssh host's provider): the account label, billing and limits the usage report shows (#60) */
  providers: Record<string, ProviderConfig>
}

/** usage limit metrics and windows (#60); a limit is this machine's own (scope machine) */
export const LIMIT_METRICS = ['billedUnits', 'busyHours', 'upHours', 'starts', 'cost'] as const
export const LIMIT_WINDOWS = ['hour', 'day', 'month', 'period'] as const
export type LimitConfig = {
  metric: (typeof LIMIT_METRICS)[number]; window: (typeof LIMIT_WINDOWS)[number]
  target: number | null; cap: number | null; overCap: 'refuse' | 'allow' | null
}
export type PriceConfig = { amount: number; currency: string; per: 'unit' | 'month' }
/** what a provider bills: model (plan, flat, hourly, metered, or another), unit (planHour, hour, or null for a flat
 *  price), billsIdle (idle up time is billed), price (null: unknown). Unset keys take the provider kind's defaults. */
export type BillingConfig = { model?: string; unit?: string | null; billsIdle?: boolean; price?: PriceConfig | null }
/** account: a label for the provider account (never a login or email; several machines on one account use the same
 *  label); limits: targets and caps on this machine's use (reported; #61 enforces caps) */
export type ProviderConfig = { account?: string; billing?: BillingConfig; limits: LimitConfig[] }

/**
 * ssh hosts (#42). `off`: none is used (the default). `trial`: only a share of the runs (trialShare) puts its shards on
 * them first, so their shard times can be compared with Boat's; the rest run on Boat as before. `on`: every run puts
 * its shards on them first, then on Boat.
 */
export type SshMode = 'off' | 'trial' | 'on'
/** `boat.enabled` (#72) */
export type BoatEnabled = 'auto' | boolean
/** One host. name: its box name is `ssh-<name>`; host: an ssh alias or host name (a Tailscale name); user: the login
 *  (else the alias's); cpus and memGb: what shards may use there (units: 2 CPUs each); slots: the most shards at once
 *  (default: as many as fit with boat.packing on, else 1); fsync: false runs shards with fsync off (CIB_NOFSYNC=1,
 *  eatmydata), for a host whose disk flushes slowly (default true: fsync on); pin: false lets a slot's shard use every
 *  CPU of the host (no taskset; units still count for placement), for shards that wait more than they compute
 *  (default true: each slot on its own CPUs); provider: the bill it is on, for the usage report (default: its name);
 *  slowBy: how long a shard is expected to take there against a Boat box (default 1; 1.5: half as long again): hosts
 *  with a lower one are used first, and above 1 the host is judged slow only past that; only: the repos
 *  (`owner/name`) and suites (`owner/name:suite`) it runs (default: all) */
export type SshHostConfig = { name: string; host: string; user?: string; cpus: number; memGb: number; slots?: number; fsync?: boolean; pin?: boolean; provider?: string; slowBy?: number; only?: string[] }
export type SshConfig = {
  mode: SshMode
  /** trial: the share of runs (0-1) that use the hosts */
  trialShare: number
  /** a shard does not start on a host with less free disk than this (GB): it goes to another host or Boat */
  minFreeGb: number
  /** a shard with no room on the hosts waits up to this long for one, when the host should still end it before Boat
   *  would (#82); 0: it goes to Boat at once */
  maxWaitSec: number
  /** a host quarantined by its infra failures, or with an automatic drain (retire, hang, install; never a pause or an
   *  operator drain), is rechecked this many minutes after it, then after twice as long each time, up to
   *  recheckMaxMin, then every recheckMaxMin; a recheck that passes brings it back. 0: no recheck (only
   *  `test-broker box reset <box>`, with --drain for an automatic drain) */
  recheckFirstMin: number
  recheckMaxMin: number
  /** a host brought back this many times in 24 h is rechecked no more (it keeps failing): `test-broker box reset` only.
   *  0: no limit */
  recheckMaxReturns: number
  sshBin: string
  scpBin: string
  hosts: SshHostConfig[]
}

/**
 * Steering: when to answer a heavy run with the repo's advice (exit 76) instead of running it. `log` records the advice
 * it would give (test-broker usage shows it) and runs everything; `advise` answers with it; per check, `checks` may
 * hold some at `log` while others advise.
 */
export type SteerMode = 'off' | 'log' | 'advise'
export type SteerConfig = {
  mode: SteerMode
  /** per check, a mode below `mode` (e.g. budget: 'log' while same-tree advises) */
  checks: Partial<Record<SteerCheck, SteerMode>>
  /** a run is heavy when the median CPU-minutes of its key's last `heavyRuns` runs is at least this */
  heavyCpuMin: number
  heavyRuns: number
  /** a heavy run whose tree already passed this suite within this many hours */
  sameTreeHours: number
  /** heavy runs per worktree per hour before perWorktree logs (perWorktree never advises: a usage number only) */
  heavyPerWorktreePerHour: number
  /** sameCode: a heavy run whose code (tree + args) already ran this many times within `sameCodeHours` */
  sameCodeRuns: number
  sameCodeHours: number
  /** today's box hours ÷ the daily target at which a repo above its fair share is advised (above 1: every heavy run) */
  softAt: number
  /** the window for fair share and for "other repos are active" */
  fairWindowHours: number
  /** plan hours kept back from the daily target (for the period's last days) */
  reserveHours: number
}
export const STEER_CHECKS = ['sameTree', 'sameCode', 'perWorktree', 'budget'] as const
export type SteerCheck = (typeof STEER_CHECKS)[number]
/** a check's mode when `checks` does not name it, capped by `mode` (the others take `mode`): sameCode is new, so it
 *  only logs until it is set to `advise` by name */
export const STEER_CHECK_DEFAULTS: Partial<Record<SteerCheck, SteerMode>> = { sameCode: 'log' }
/** checks that never advise (a configured `advise` acts as `log`): perWorktree counted runs, not waste (#37) */
export const STEER_LOG_ONLY: readonly SteerCheck[] = ['perWorktree']

export const MACHINE_DEFAULTS: MachineConfig = {
  budgetFactor: 1,
  boatBin: 'boat',
  boat: { enabled: 'auto', maxBoxes: 12, startsReserve: 20, startDeadlineSec: 90, silentSec: 600, idleStopMin: 15, shortIdleMin: 2, hintTtlMin: 60, maxWaitSec: 180, stoppedDeleteHours: 48, outageFails: 3, outageWindowMin: 5, outagePauseMin: 5, infraFailWindowSec: 30, ttlSec: 7 * 24 * 3600, artifactsMaxMb: 200, sizes: [...BOX_SIZES], owners: [], hostId: defaultHostId(), packing: false, infraExitCodes: {}, speed: { ...SPEED_DEFAULTS } },
  keepDays: 14,
  compressAfterHours: 24,
  steer: { mode: 'log', checks: {}, heavyCpuMin: 15, heavyRuns: 8, sameTreeHours: 12, heavyPerWorktreePerHour: 2, sameCodeRuns: 2, sameCodeHours: 1, softAt: 0.7, fairWindowHours: 3, reserveHours: 0 },
  ssh: { mode: 'off', trialShare: 0.2, minFreeGb: 10, maxWaitSec: 0, recheckFirstMin: 2, recheckMaxMin: 30, recheckMaxReturns: 3, sshBin: 'ssh', scpBin: 'scp', hosts: [] },
  providers: {},
}

export class MachineConfigError extends Error {}

/**
 * The short hostname (lowercased, only [a-z0-9], at most 11 characters) and 4 hex digits of /etc/machine-id: two dev
 * boxes with the same hostname on one Boat account still get different pool names. '' when neither is there
 * (pools then refuse: set boat.hostId).
 */
export function defaultHostId(h = hostname(), machineId = readMachineId()): string {
  const host = h.split('.')[0].toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 11)
  const id = machineId ? createHash('sha256').update(machineId.trim()).digest('hex').slice(0, 4) : ''
  return host && id ? host + id : host
}
function readMachineId(): string {
  try {
    return readFileSync('/etc/machine-id', 'utf8')
  } catch {
    return ''
  }
}

export function configDir(env = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'test-broker')
}
export function stateDir(env = process.env): string {
  return env.TEST_BROKER_STATE || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'test-broker')
}
export function socketPath(env = process.env): string {
  if (env.TEST_BROKER_SOCKET) return env.TEST_BROKER_SOCKET
  return env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'test-broker.sock') : join(stateDir(env), 'test-broker.sock')
}

const num = (v: unknown, where: string, min: number, max: number): number => {
  if (typeof v !== 'number' || !(v >= min && v <= max)) throw new MachineConfigError(`${where}: must be a number from ${min} to ${max}`)
  return v
}

export function parseMachineConfig(doc: unknown, where = 'config.json'): MachineConfig {
  if (doc === undefined) return structuredClone(MACHINE_DEFAULTS)
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new MachineConfigError(`${where}: must be a JSON object`)
  const d = doc as Record<string, any>
  for (const k of Object.keys(d)) if (!['budgetFactor', 'boatBin', 'boat', 'keepDays', 'compressAfterHours', 'steer', 'ssh', 'providers'].includes(k)) throw new MachineConfigError(`${where}: unknown key "${k}"`)
  const c = structuredClone(MACHINE_DEFAULTS)
  if (d.budgetFactor !== undefined) c.budgetFactor = num(d.budgetFactor, `${where}.budgetFactor`, 0.1, 4)
  if (d.keepDays !== undefined) c.keepDays = num(d.keepDays, `${where}.keepDays`, 1, 365)
  if (d.compressAfterHours !== undefined) c.compressAfterHours = num(d.compressAfterHours, `${where}.compressAfterHours`, 1, 24 * 365)
  if (d.boatBin !== undefined) {
    if (typeof d.boatBin !== 'string' || !d.boatBin) throw new MachineConfigError(`${where}.boatBin: must be a path or command name`)
    c.boatBin = d.boatBin
  }
  if (d.boat !== undefined) {
    if (!d.boat || typeof d.boat !== 'object') throw new MachineConfigError(`${where}.boat: must be an object`)
    const lim: Record<Exclude<keyof MachineConfig['boat'], 'enabled' | 'sizes' | 'owners' | 'hostId' | 'packing' | 'infraExitCodes' | 'speed'>, [number, number]> = {
      maxBoxes: [0, 20], startsReserve: [0, 10000], startDeadlineSec: [5, 600], silentSec: [30, 86400],
      idleStopMin: [1, 1440], shortIdleMin: [1, 1440], hintTtlMin: [1, 1440], maxWaitSec: [0, 900], stoppedDeleteHours: [1, 24 * 30], outageFails: [0, 100], outageWindowMin: [1, 120], outagePauseMin: [1, 120], infraFailWindowSec: [0, 3600], ttlSec: [3600, 30 * 86400], artifactsMaxMb: [1, 2048],
    }
    for (const [k, v] of Object.entries(d.boat)) {
      if (k === 'enabled') {
        if (v !== true && v !== false && v !== 'auto') throw new MachineConfigError(`${where}.boat.enabled: must be true, false or "auto"`)
        c.boat.enabled = v
        continue
      }
      if (k === 'sizes') {
        if (!Array.isArray(v) || !v.every((x) => (BOX_SIZES as readonly unknown[]).includes(x))) throw new MachineConfigError(`${where}.boat.sizes: must be a list of ${BOX_SIZES.join(', ')}`)
        c.boat.sizes = [...new Set(v as BoxSize[])]
        continue
      }
      if (k === 'infraExitCodes') {
        const ok = v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([r, c]) => /^[\w.-]+\/[\w.-]+$/.test(r) && Array.isArray(c) && c.every((x) => Number.isInteger(x) && x >= 2 && x <= 254))
        if (!ok) throw new MachineConfigError(`${where}.boat.infraExitCodes: must map owner/name to a list of exit codes from 2 to 254`)
        c.boat.infraExitCodes = Object.fromEntries(Object.entries(v as Record<string, number[]>).map(([r, x]) => [r.toLowerCase(), [...new Set(x)]]))
        continue
      }
      if (k === 'speed') {
        c.boat.speed = parseSpeed(v, `${where}.boat.speed`)
        continue
      }
      if (k === 'packing') {
        if (typeof v !== 'boolean') throw new MachineConfigError(`${where}.boat.packing: must be true or false`)
        c.boat.packing = v
        continue
      }
      if (k === 'hostId') {
        if (typeof v !== 'string' || !/^[a-z0-9]{1,16}$/.test(v)) throw new MachineConfigError(`${where}.boat.hostId: must be 1-16 lowercase letters or digits`)
        c.boat.hostId = v
        continue
      }
      if (k === 'owners') {
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(x))) throw new MachineConfigError(`${where}.boat.owners: must be a list of GitHub owner names`)
        c.boat.owners = [...new Set((v as string[]).map((x) => x.toLowerCase()))]
        continue
      }
      if (!(k in lim)) throw new MachineConfigError(`${where}.boat: unknown key "${k}"`)
      const [lo, hi] = lim[k as keyof typeof lim]
      c.boat[k as keyof typeof lim] = num(v, `${where}.boat.${k}`, lo, hi)
    }
    if (c.boat.enabled === true && c.boat.maxBoxes === 0) throw new MachineConfigError(`${where}.boat: boat.enabled is true, but boat.maxBoxes is 0`)
  }
  if (d.steer !== undefined) {
    if (!d.steer || typeof d.steer !== 'object' || Array.isArray(d.steer)) throw new MachineConfigError(`${where}.steer: must be an object`)
    const modes = ['off', 'log', 'advise']
    const lim: Record<Exclude<keyof SteerConfig, 'mode' | 'checks'>, [number, number]> = {
      heavyCpuMin: [0, 10000], heavyRuns: [1, 100], sameTreeHours: [0, 24 * 14], heavyPerWorktreePerHour: [1, 100], sameCodeRuns: [1, 100], sameCodeHours: [0.1, 24 * 14], softAt: [0.05, 10], fairWindowHours: [0.5, 48], reserveHours: [0, 10000],
    }
    for (const [k, v] of Object.entries(d.steer as Record<string, unknown>)) {
      if (k === 'mode') {
        if (!modes.includes(v as string)) throw new MachineConfigError(`${where}.steer.mode: must be one of ${modes.join(', ')}`)
        c.steer.mode = v as SteerMode
        continue
      }
      if (k === 'checks') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MachineConfigError(`${where}.steer.checks: must be an object`)
        for (const [ck, cv] of Object.entries(v)) {
          if (!(STEER_CHECKS as readonly string[]).includes(ck)) throw new MachineConfigError(`${where}.steer.checks: unknown check "${ck}" (${STEER_CHECKS.join(', ')})`)
          if (!modes.includes(cv as string)) throw new MachineConfigError(`${where}.steer.checks.${ck}: must be one of ${modes.join(', ')}`)
          c.steer.checks[ck as SteerCheck] = cv as SteerMode
        }
        continue
      }
      if (!(k in lim)) throw new MachineConfigError(`${where}.steer: unknown key "${k}"`)
      const [lo, hi] = lim[k as keyof typeof lim]
      c.steer[k as keyof typeof lim] = num(v, `${where}.steer.${k}`, lo, hi)
    }
  }
  if (d.ssh !== undefined) c.ssh = parseSsh(d.ssh, `${where}.ssh`)
  const bad = c.ssh.hosts.find((h) => sshProviderId(h) === 'boat')
  if (bad) throw new MachineConfigError(`${where}.ssh.hosts: host ${bad.name} would be on the provider "boat": give it another provider`)
  if (d.providers !== undefined) c.providers = parseProviders(d.providers, `${where}.providers`, new Set(['boat', ...c.ssh.hosts.map(sshProviderId)]))
  return c
}

/** the provider an ssh host bills to: its `provider`, else its name */
export const sshProviderId = (h: Pick<SshHostConfig, 'name' | 'provider'>) => h.provider ?? h.name

const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BILLING_WORD_RE = /^[a-z][A-Za-z0-9-]{0,31}$/

function parseProviders(v: unknown, where: string, known: Set<string>): Record<string, ProviderConfig> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MachineConfigError(`${where}: must be an object`)
  const out: Record<string, ProviderConfig> = {}
  for (const [id, x] of Object.entries(v as Record<string, unknown>)) {
    const w = `${where}.${id}`
    if (!known.has(id)) throw new MachineConfigError(`${w}: no such provider (boat, or an ssh host's provider: ${[...known].join(', ')})`)
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new MachineConfigError(`${w}: must be an object`)
    const o = x as Record<string, unknown>
    const p: ProviderConfig = { limits: [] }
    for (const [k, y] of Object.entries(o)) {
      if (k === 'account') {
        if (typeof y !== 'string' || !ACCOUNT_RE.test(y)) throw new MachineConfigError(`${w}.account: must be a label of 1-64 letters, digits, ., _ or - (no email or login)`)
        p.account = y
      } else if (k === 'billing') {
        p.billing = parseBilling(y, `${w}.billing`)
        // an ssh host is always up: billing its idle time needs wall-clock hours the report does not count yet
        if (id !== 'boat' && p.billing.billsIdle && p.billing.unit) throw new MachineConfigError(`${w}.billing.billsIdle: true with a unit is not supported for an ssh provider yet (only busy hours are billed)`)
      }
      else if (k === 'limits') {
        if (!Array.isArray(y) || y.length > 32) throw new MachineConfigError(`${w}.limits: must be a list of at most 32 limits`)
        p.limits = y.map((l, i) => parseLimit(l, `${w}.limits[${i}]`))
        const keys = p.limits.map((l) => `${l.metric}/${l.window}`)
        const dup = keys.find((k2, i) => keys.indexOf(k2) !== i)
        if (dup) throw new MachineConfigError(`${w}.limits: ${dup.replace('/', ' per ')} is set twice`)
      } else throw new MachineConfigError(`${w}: unknown key "${k}"`)
    }
    out[id] = p
  }
  return out
}

function parseBilling(v: unknown, where: string): BillingConfig {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MachineConfigError(`${where}: must be an object`)
  const b: BillingConfig = {}
  for (const [k, y] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'model') {
      if (typeof y !== 'string' || !BILLING_WORD_RE.test(y)) throw new MachineConfigError(`${where}.model: must be a word such as plan, flat, hourly, metered`)
      b.model = y
    } else if (k === 'unit') {
      if (y !== null && (typeof y !== 'string' || !BILLING_WORD_RE.test(y))) throw new MachineConfigError(`${where}.unit: must be a word such as hour or planHour, or null`)
      b.unit = y as string | null
    } else if (k === 'billsIdle') {
      if (typeof y !== 'boolean') throw new MachineConfigError(`${where}.billsIdle: must be true or false`)
      b.billsIdle = y
    } else if (k === 'price') {
      if (y === null) b.price = null
      else {
        if (!y || typeof y !== 'object' || Array.isArray(y)) throw new MachineConfigError(`${where}.price: must be { amount, currency, per } or null`)
        const pr = y as Record<string, unknown>
        for (const pk of Object.keys(pr)) if (!['amount', 'currency', 'per'].includes(pk)) throw new MachineConfigError(`${where}.price: unknown key "${pk}"`)
        const amount = num(pr.amount, `${where}.price.amount`, 0, 1e9)
        if (typeof pr.currency !== 'string' || !/^[A-Z]{3}$/.test(pr.currency)) throw new MachineConfigError(`${where}.price.currency: must be an ISO 4217 code such as USD`)
        if (pr.per !== 'unit' && pr.per !== 'month') throw new MachineConfigError(`${where}.price.per: must be unit or month`)
        b.price = { amount, currency: pr.currency, per: pr.per }
      }
    } else throw new MachineConfigError(`${where}: unknown key "${k}"`)
  }
  return b
}

function parseLimit(v: unknown, where: string): LimitConfig {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MachineConfigError(`${where}: must be { metric, window, target?, cap?, overCap? }`)
  const o = v as Record<string, unknown>
  for (const k of Object.keys(o)) if (!['metric', 'window', 'target', 'cap', 'overCap'].includes(k)) throw new MachineConfigError(`${where}: unknown key "${k}"`)
  if (!(LIMIT_METRICS as readonly unknown[]).includes(o.metric)) throw new MachineConfigError(`${where}.metric: must be one of ${LIMIT_METRICS.join(', ')}`)
  if (!(LIMIT_WINDOWS as readonly unknown[]).includes(o.window)) throw new MachineConfigError(`${where}.window: must be one of ${LIMIT_WINDOWS.join(', ')}`)
  const target = o.target === undefined ? null : num(o.target, `${where}.target`, 0, 1e9)
  const cap = o.cap === undefined ? null : num(o.cap, `${where}.cap`, 0, 1e9)
  if (target == null && cap == null) throw new MachineConfigError(`${where}: needs a target or a cap`)
  if (target != null && cap != null && target > cap) throw new MachineConfigError(`${where}.target: must not be more than cap (${cap})`)
  if (o.overCap !== undefined && o.overCap !== 'refuse' && o.overCap !== 'allow') throw new MachineConfigError(`${where}.overCap: must be refuse or allow`)
  if (o.overCap !== undefined && cap == null) throw new MachineConfigError(`${where}.overCap: needs a cap`)
  return { metric: o.metric as LimitConfig['metric'], window: o.window as LimitConfig['window'], target, cap, overCap: cap == null ? null : ((o.overCap as 'refuse' | 'allow' | undefined) ?? 'allow') }
}

const SSH_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/
/** an ssh alias or host name: never a leading dash (it would be an ssh option) */
const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/
const SSH_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/

function parseSsh(v: unknown, where: string): SshConfig {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MachineConfigError(`${where}: must be an object`)
  const c = structuredClone(MACHINE_DEFAULTS.ssh)
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'mode') {
      if (!['off', 'trial', 'on'].includes(x as string)) throw new MachineConfigError(`${where}.mode: must be one of off, trial, on`)
      c.mode = x as SshMode
    } else if (k === 'trialShare') c.trialShare = num(x, `${where}.trialShare`, 0, 1)
    else if (k === 'minFreeGb') c.minFreeGb = num(x, `${where}.minFreeGb`, 0, 10000)
    else if (k === 'maxWaitSec') c.maxWaitSec = num(x, `${where}.maxWaitSec`, 0, 3600)
    else if (k === 'recheckFirstMin' || k === 'recheckMaxMin') c[k] = num(x, `${where}.${k}`, 0, 24 * 60)
    else if (k === 'recheckMaxReturns') {
      c[k] = num(x, `${where}.${k}`, 0, 1000)
      if (!Number.isInteger(c[k])) throw new MachineConfigError(`${where}.${k}: must be a whole number`)
    }
    else if (k === 'sshBin' || k === 'scpBin') {
      if (typeof x !== 'string' || !x || x.startsWith('-')) throw new MachineConfigError(`${where}.${k}: must be a path or command name`)
      c[k] = x
    } else if (k === 'hosts') {
      if (!Array.isArray(x) || x.length > 32) throw new MachineConfigError(`${where}.hosts: must be a list of at most 32 hosts`)
      const names = new Set<string>()
      /** user@host → the host's name: one machine and login listed twice would let one host's slot cleanup kill the
       *  other's shards */
      const logins = new Map<string, string>()
      c.hosts = x.map((h, i) => {
        const w = `${where}.hosts[${i}]`
        if (!h || typeof h !== 'object' || Array.isArray(h)) throw new MachineConfigError(`${w}: must be an object with name, host, cpus, memGb`)
        const o = h as Record<string, unknown>
        for (const hk of Object.keys(o)) if (!['name', 'host', 'user', 'cpus', 'memGb', 'slots', 'fsync', 'pin', 'provider', 'slowBy', 'only'].includes(hk)) throw new MachineConfigError(`${w}: unknown key "${hk}"`)
        if (typeof o.name !== 'string' || !SSH_NAME_RE.test(o.name)) throw new MachineConfigError(`${w}.name: must be 1-31 lowercase letters, digits or -`)
        if (names.has(o.name)) throw new MachineConfigError(`${w}.name: ${o.name} is named twice`)
        names.add(o.name)
        if (typeof o.host !== 'string' || !SSH_HOST_RE.test(o.host)) throw new MachineConfigError(`${w}.host: must be an ssh alias or host name`)
        if (o.user !== undefined && (typeof o.user !== 'string' || !SSH_USER_RE.test(o.user))) throw new MachineConfigError(`${w}.user: must be a login name`)
        const cpus = num(o.cpus, `${w}.cpus`, 2, 256)
        if (!Number.isInteger(cpus)) throw new MachineConfigError(`${w}.cpus: must be a whole number`)
        const memGb = num(o.memGb, `${w}.memGb`, 1, 4096)
        const out: SshHostConfig = { name: o.name, host: o.host, cpus, memGb }
        if (o.user !== undefined) out.user = o.user as string
        const login = `${out.user ? `${out.user}@` : ''}${out.host}`
        const twin = logins.get(login)
        if (twin) throw new MachineConfigError(`${w}: ${o.name} and ${twin} are the same host and user (${login}): list a machine once`)
        logins.set(login, o.name)
        if (o.provider !== undefined) {
          if (typeof o.provider !== 'string' || !SSH_NAME_RE.test(o.provider) || o.provider === 'boat') throw new MachineConfigError(`${w}.provider: must be 1-31 lowercase letters, digits or -, not boat`)
          out.provider = o.provider
        }
        for (const bk of ['fsync', 'pin'] as const) {
          if (o[bk] === undefined) continue
          if (typeof o[bk] !== 'boolean') throw new MachineConfigError(`${w}.${bk}: must be true or false`)
          out[bk] = o[bk] as boolean
        }
        if (o.slots !== undefined) {
          const n = num(o.slots, `${w}.slots`, 1, 64)
          if (!Number.isInteger(n)) throw new MachineConfigError(`${w}.slots: must be a whole number`)
          out.slots = n
        }
        if (o.slowBy !== undefined) out.slowBy = num(o.slowBy, `${w}.slowBy`, 0.1, 10)
        if (o.only !== undefined) {
          if (!Array.isArray(o.only) || !o.only.length || !o.only.every((x) => typeof x === 'string' && /^[\w.-]+\/[\w.-]+(:[\w.-]+)?$/.test(x))) throw new MachineConfigError(`${w}.only: must be a list of owner/name or owner/name:suite`)
          out.only = [...o.only] as string[]
        }
        return out
      })
    } else throw new MachineConfigError(`${where}: unknown key "${k}"`)
  }
  if (c.recheckFirstMin > 0 && c.recheckMaxMin < c.recheckFirstMin) {
    // only recheckFirstMin set: the cap rises to it
    if ((v as Record<string, unknown>).recheckMaxMin !== undefined) throw new MachineConfigError(`${where}.recheckMaxMin: must be at least recheckFirstMin (${c.recheckFirstMin})`)
    c.recheckMaxMin = c.recheckFirstMin
  }
  if (c.mode !== 'off' && !c.hosts.length) throw new MachineConfigError(`${where}.mode: ${c.mode} needs at least one host in ${where}.hosts`)
  return c
}

function parseSpeed(v: unknown, where: string): SpeedConfig {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MachineConfigError(`${where}: must be an object`)
  const c = { ...SPEED_DEFAULTS }
  const lim: Record<Exclude<keyof SpeedConfig, 'mode'>, [number, number]> = {
    slowAt: [1.05, 10], clearAt: [1, 10], minSamples: [3, 1000], window: [3, 1000], ageHours: [1, 24 * 14], nearHours: [0.5, 24 * 7], minSecs: [0, 3600], retireAfterMin: [5, 24 * 60 * 7], maxRetirePerDay: [0, 100],
    probeEveryMin: [0, 24 * 60], probeIdleSec: [0, 3600], probeCpuMb: [1, 8192], probeDiskMb: [1, 4096], probeTimeoutSec: [10, 600], probeMinFreeGb: [0, 1000],
    stealSlowPct: [1, 100], stealClearPct: [0, 100], stealAgeMin: [5, 24 * 60], stealMinTicks: [0, 10_000_000], stealMovePct: [0, 100], stealMoveWithinMin: [1, 24 * 60], stealCheckSec: [10, 3600],
    diskSlowAt: [1.1, 100], diskClearAt: [1, 100], diskIoPct: [0, 100], timeoutFails: [1, 1000], timeoutWindowMin: [5, 24 * 60],
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === 'mode') {
      if (!['off', 'avoid', 'retire'].includes(x as string)) throw new MachineConfigError(`${where}.mode: must be one of off, avoid, retire`)
      c.mode = x as SpeedConfig['mode']
      continue
    }
    if (!(k in lim)) throw new MachineConfigError(`${where}: unknown key "${k}"`)
    const [lo, hi] = lim[k as keyof typeof lim]
    c[k as keyof typeof lim] = num(x, `${where}.${k}`, lo, hi)
  }
  if ((v as Record<string, unknown>).clearAt === undefined) c.clearAt = Math.min(c.clearAt, c.slowAt)
  else if (c.clearAt > c.slowAt) throw new MachineConfigError(`${where}.clearAt: must not be more than slowAt (${c.slowAt})`)
  if ((v as Record<string, unknown>).stealClearPct === undefined) c.stealClearPct = Math.min(c.stealClearPct, c.stealSlowPct)
  else if (c.stealClearPct > c.stealSlowPct) throw new MachineConfigError(`${where}.stealClearPct: must not be more than stealSlowPct (${c.stealSlowPct})`)
  if ((v as Record<string, unknown>).diskClearAt === undefined) c.diskClearAt = Math.min(c.diskClearAt, c.diskSlowAt)
  else if (c.diskClearAt > c.diskSlowAt) throw new MachineConfigError(`${where}.diskClearAt: must not be more than diskSlowAt (${c.diskSlowAt})`)
  if (c.minSamples > c.window) throw new MachineConfigError(`${where}.minSamples: must not be more than window (${c.window})`)
  return c
}

export function loadMachineConfig(env = process.env): MachineConfig {
  const f = join(configDir(env), 'config.json')
  if (!existsSync(f)) return structuredClone(MACHINE_DEFAULTS)
  let doc: unknown
  try {
    doc = JSON.parse(readFileSync(f, 'utf8'))
  } catch (e) {
    throw new MachineConfigError(`${f}: not valid JSON: ${(e as Error).message}`)
  }
  return parseMachineConfig(doc, f)
}
