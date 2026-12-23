// The Boat half of test-brokerd: reserve a box for every shard now (idle or stopped boxes only: a create is too slow
// to count as "now"), or say why not and create the missing boxes in the background for the next ask. A run snapshots
// the caller's working tree, starts the boxes, and runs each shard through ci-broker's wrapper and the repo's remote
// script. Kills: the start deadline, the suite's maxSec, a shard silent for silentSec, the caller's connection closing.
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CliBoat, isNotReady, offBoat, type Boat } from '../core/boat.ts'
import { BoxesDb } from '../core/boxes-db.ts'
import { BoatPool, INFRA_FAIL_WINDOW_SEC, type BoxFilter, type Placed, type PoolCfg, type PoolResource } from '../core/boatpool.ts'
import type { BoxRow } from '../core/boxes-db.ts'
import { allSlotsInstallResetCommand, artifactsCommand, killCommand, stopCommand, remoteCommand, seedProbeCommand, slotInstallResetCommand, type SlotShare } from '../core/boat-commands.ts'
import { repoDir } from '../core/mirror.ts'
import { failReason, summarize, type ShardResult } from '../core/summary.ts'
import type { RunsDb, UsageRun, ShardRerun, UsageShard } from './runs-db.ts'
import { parseResources, shardPlanHours } from './usage.ts'
import { gitInfo } from './broker.ts'
import { WRAP_SCRIPT_PATH } from './paths.ts'
import { buildSnapshot, git } from '../core/snapshot.ts'
import type { BoatSide, BoatTry } from './broker.ts'
import type { MachineConfig, SshMode } from './machine-config.ts'
import { SIZE_UNITS, UNIT_MEM_MB, boxUnits, loadRepoConfig, type BoatShard, type ExtraRepo, type RepoConfig, type Suite } from './repo-config.ts'
import { argsKey, EtaModel, type Estimate, type EtaKey } from './eta.ts'
import { dayTarget, repoBoxHours } from './usage.ts'
import type { RunEvent, Runs } from './server.ts'
import { boxView, probeUsable, recheckUsable, usable, type BoxCtx, type BoxView } from './boxstate.ts'
import { Activity, EARLY_STOP_REASON, RECENT_MS, p90, pastTarget, startsGuard, unitsPerAgent, warmUnits } from './warm.ts'
import { LogSummer } from './logsum.ts'
import { pruneSeeds, readRunLog, tidyRuns } from './housekeep.ts'
import { OutagePause } from './outage.ts'
import { BoatAuth, isUnauthorized } from './boat-auth.ts'
import { StealTracker, StealWatch, TICKS_COMMAND, parseStealLine, parseTicks, timeoutLine as findTimeout } from './steal.ts'
import { OomLines, oomFault } from './oom.ts'
import { InstallLines } from './install-fault.ts'
import { FileTotals } from './file-totals.ts'
import { BoxFlags, boxScores, REPO_BLOCK_MS, TimeoutFails, type BoxScore, type Drain, type Pause, type RepoMark } from './boxspeed.ts'
import { parseProbe, probeCommand, probeFaults, probeKillCommand, probeScores, type ProbeResult, type ProbeScore } from './probe.ts'
import { boatSetting, NOT_SET_UP, type BoatSetting, type BoatState, type RemoteProviders } from './providers.ts'
import { SSH_SIZE, SshHosts, dropRow, hostRuns, login, isSshRow, sshBoxName, sshHostName, sshKillAllCommand, sshSlotPrepCommand, type SshReconfig } from './ssh-hosts.ts'

const slotDir = (slot: number) => `/home/user/cib/${slot}`
/** one unit of a box: 2 CPUs + 4 GB (small = 1 unit, default 2, large 4) */
const UNIT_CPUS = 2
/** a seed bundle (a repo's whole history) may be 100 MB or more */
const SEED_UPLOAD_SEC = 600

/** a seed bundle could not be built on this machine (not the box's fault) */
class LocalSeedError extends Error {}
const execFileP = promisify(execFile)
/** what a run keeps of each shard's output for the receipt (the full output is in the run's log file) */
const LOG_TAIL = 2_000_000
/** done runs are forgotten (their events, not their log files) after this long */
const KEEP_DONE_MS = 2 * 3600_000
const MAX_SNAPSHOT_FILE_MB = 50
/** after a box's hydrate wait ends, a late shard has this long more to be running (startDeadline) */
export const HYDRATE_GRACE_MS = 20_000
const MAX_REPLAY = 8_000_000

/** a box's units (occ) at `cap` units: a missing one empty; one that grew padded; one that shrank cut after its last
 *  unit in use */
function fitUnits(u: (string | null)[] | undefined, cap: number): (string | null)[] {
  if (!u) return new Array<string | null>(cap).fill(null)
  if (u.length === cap) return u
  if (u.length < cap) return [...u, ...new Array<string | null>(cap - u.length).fill(null)]
  let end = u.length
  while (end > cap && u[end - 1] === null) end--
  return u.slice(0, end)
}

/** The few settings BoatPool reads, mapped from test-broker's machine config. */
export function poolConfig(cfg: MachineConfig): { cfg: PoolCfg; resource: PoolResource } {
  const c: PoolCfg = {
    daemonId: 'tb',
    // adopt this host's pool boxes (tbx-<host>-…) too
    poolHost: cfg.boat.hostId,
    infraFailLimit: 3,
    infraFailWindowSec: cfg.boat.infraFailWindowSec,
    startsReserve: cfg.boat.startsReserve,
    pool: { ttlSec: cfg.boat.ttlSec, idleStopSec: cfg.boat.idleStopMin * 60, warmHours: null, deleteAfterDays: cfg.boat.stoppedDeleteHours / 24 },
  }
  return { cfg: c, resource: { id: 'boat', maxBoxes: cfg.boat.maxBoxes } }
}

/**
 * fetch: aborted by a cancel, which must not wait on an artifacts fetch (a kill by deadline or silence does).
 * size: the box's size; slot: the shard's slot on it (0 unless boat.packing), its first unit; how 'shared': the box was
 * already running another shard. left: the shard gave its units back.
 */
type ShardRun = {
  shard: BoatShard; box: string; size: string; slot: number; how: Placed['how'] | 'shared' | 'wait'; ac: AbortController; fetch: AbortController; why: string | null; ready: boolean; started: boolean; t0: number; log: string; artifacts: string | null; left: boolean
  /** its time estimate's key */
  etaKey: EtaKey
  /** the queue: its claim on a busy box while it waits (slot -1 until the claim is served) */
  wait: Waiter | null
  /** seconds it waited, once it has a box (null: it never waited) */
  waitedSecs: number | null
  /** its wait gave up: it was placed again, with no wait */
  waitGaveUp: boolean
  /** its output in short, built as it streams in (runs.db keeps it) */
  sum: LogSummer
  /** the box failed under it (an I/O error in its output, or an infra exit code): it runs again on another box */
  boxFault: string | null
  /** killed for silentSec with no output (a hang, #22): with no stop, it runs again on another box */
  hung: boolean
  /** a cancel or a run-wide kill (start deadline, maxSec, an error): set even when the shard was already killed, so a
   *  hung shard never runs again after one */
  stop: string | null
  /** a run-wide kill (maxSec, the start deadline) ended it, not a cancel: a cut shard prints its finished files (#94) */
  cut?: boolean
  /** its box failed under it for a reason of Boat's (its sandbox was not ready: Boat was updating it, #26): it runs
   *  again on another box, and the box is not charged */
  notReady?: boolean
  /** its box did not start (a resume or create that failed or timed out, #31): it is placed again, once */
  startFault?: string | null
  /** how many times it was placed again (a box fault, or a box that did not start); a start deadline armed for one
   *  placement does not judge the next */
  moves: number
  /** CPU steal (%) on its box while it ran there: the wrapper's line, or the kill's over the run so far; null: none */
  steal: number | null
  /** its try on a box that failed under it, once it was placed on another box (runs.db and `usage --runs` keep it) */
  rerun: ShardRerun | null
  /** stopped for CPU steal while it ran (#99): the place on an ssh host already claimed for it. shard() uses it or gives
   *  it back */
  stealMove: Pick | null
}

/** a running shard's steal watch: `settled` is set while (and after) it stops the shard, `pct` its steal (%) */
type StealStop = { end: () => void; settled: Promise<void> | null; pct: number | null }

/** how long a killed shard waits for its first kill's output (the steal line), once the second kill has answered */
const KILL_OUT_MS = 5_000

/** how long a box Boat said was not ready (updating, #26) gets no new shards */
export const NOT_READY_HOLD_MS = 10 * 60_000
/** a second not-ready hold of a box within this long charges it (Boat's updates are rare and short) */
export const NOT_READY_REPEAT_MS = 2 * 60 * 60_000

/** what in a failed shard's output means the box's disk or filesystem failed, not the code under test */
/** the key of a slot's incomplete installs in a row (#20): each repo has its own checkout in the slot */
const installKey = (box: string, slot: number, repo: string) => `${box}#${slot}#${repo.toLowerCase()}`

/** cib-wrap.sh's exit code when the checkout held stale files of an earlier run's tree (#10): a box fault */
export const STALE_TREE_EXIT = 98
/** 128 + 9: SIGKILL (the kernel OOM killer's signal) */
export const SIGKILL_EXIT = 137
export const IO_FAULT_RE = /Input\/output error|\bEIO\b|Read-only file system|\bEROFS\b|No space left on device|\bENOSPC\b/

/**
 * The queue: a shard's claim on a busy box whose holders
 * are about to be done. One claim per box. leave() serves it (the units go to it before the box can go back to the
 * pool); its timer gives it up (resolve null: the shard is placed again, with no wait).
 */
type Waiter = {
  box: string; units: number; memMb: number; holder: string; etaSec: number; startCost: number; limitSec: number
  /** the claim's repo: a box one failure short of a quarantine for it is not served (#100) */
  repo: string
  /** the pool's box filter when the claim was made: the box must still pass it to be served */
  only: BoxFilter
  slot: number | null; done: boolean; timer: NodeJS.Timeout | null
  promise: Promise<number | null>; resolve: (slot: number | null) => void
}
/** what a run's placement may wait on: null = no shard waits */
type WaitCtx = { maxWait: (s: BoatShard) => number; key: (s: BoatShard) => EtaKey; pressure: boolean }

/** a shard's log summary; a parser error leaves it out (bookkeeping never fails a run) */
function summary(s: LogSummer): ReturnType<LogSummer['result']> | undefined {
  try {
    return s.result()
  } catch {
    return undefined
  }
}

/** The smallest size on this machine whose box holds `units`, or null. */
export function sizeFor(units: number, sizes: readonly string[]): string | null {
  return [...sizes].filter((z) => (SIZE_UNITS[z] ?? 0) >= units).sort((a, b) => SIZE_UNITS[a] - SIZE_UNITS[b])[0] ?? null
}

/** The first slot (unit index) with `units` free units in a row, or -1. */
export function freeSlot(units: (string | null)[], want: number): number {
  for (let i = 0; i + want <= units.length; i++) if (units.slice(i, i + want).every((u) => u === null)) return i
  return -1
}

/** freeSlot on a box of `cap` units; none while a holder is past its end (a host that shrank under its shards) */
function slotIn(units: (string | null)[], want: number, cap: number): number {
  return units.slice(cap).some((u) => u !== null) ? -1 : freeSlot(units.slice(0, cap), want)
}

/** A slot's share: its CPUs (`2*slot`…), memory (the shard's memMb, else 4 GB a unit) and units. */
export function shareOf(slot: number, units: number, memMb = units * UNIT_MEM_MB): SlotShare {
  return { units, cpus: units * UNIT_CPUS, cpuset: `${slot * UNIT_CPUS}-${(slot + units) * UNIT_CPUS - 1}`, memMb }
}
type Run = {
  id: string
  repo: string
  suite: string
  /** the caller's worktree, when the run started, and its branch once known (for `status`) */
  root: string
  startedAt: number
  branch?: string
  owner: string
  events: RunEvent[]
  subs: Set<(e: RunEvent) => void>
  shards: ShardRun[]
  done: boolean
  doneAt: number
  logFile: string
  timers: NodeJS.Timeout[]
  logBytes: number
  /** end the run as not started (exit 3: the caller runs here); set while it runs */
  notStart: ((why: string) => void) | null
  /** boxes that did not start for this run: none of its shards is placed on them again */
  badStarts: Set<string>
  /** when the suite's maxSec kills the run (Date.now() time); a shard placed again through a wait moves it on, and so
   *  does a shard run again after a box fault (by its time on the faulted box, #94) */
  maxEnd: number
  /** seconds added to maxEnd for shards run again after a box fault (#94; the largest rerun's time on its faulted box):
   *  the maxSec cut names them */
  givenBackSecs: number
  /** the tree the run tests, once the snapshot is made: HEAD, and the snapshot commit when the worktree had changes */
  tree?: { head: string; commit: string; dirty: boolean }
  /** the run puts its shards on ssh hosts first (#42): at the ask, and when a shard is placed again */
  ssh: boolean
  /** why the run may not use Boat (B1, #72): Boat is off on this machine, or the repo gate refused the repo; null: the
   *  gate passed, or it was not checked (gateChecked). A shard placed again never goes to Boat while it is set */
  boatOff: string | null
  /** the repo gate was asked for this run (at the ask, or when a shard needed Boat later); false: every shard fit on
   *  the ssh hosts at the ask, and the gate (a `gh` call) was left for when a shard needs Boat */
  gateChecked: boolean
  /** the machine config when the run started: a reload does not change a run that started (its deadlines, waits,
   *  limits and infra codes) */
  cfg: MachineConfig
}

/** reserve's answer when the hosts filled while the ask waited in the queue and the gate was not asked: tryRun asks the
 *  gate (outside serial()) and places once more */
export const SSH_FILLED_WHY = 'ssh hosts filled while the ask waited; ask again'
/** a box event state (runs.db only, never a row's state): from here on the box is not tracked (Boat turned off while
 *  it was up); usage counts no up-hours for it until its next event (#72) */
export const UNTRACKED = 'untracked'
/** the box states in which a Boat box may be up (and billed) */
const UP_STATES = ['creating', 'resuming', 'idle', 'busy']

/** the receipt line that names the tree a run tested: a clean HEAD is never shown as a snapshot (#2) */
export function treeLine(t: { head: string; commit: string; dirty: boolean }): string {
  return t.dirty
    ? `  tree: ${t.head.slice(0, 12)} + uncommitted changes (snapshot ${t.commit.slice(0, 12)})`
    : `  tree: ${t.head.slice(0, 12)} (HEAD, no uncommitted changes)`
}

/** the receipt line that names the env a run passed to the box (boat.passEnv): set ones with their values, and the
 *  ones the caller left unset, so a run in a non-default mode says so (#8) */
export function envLine(names: string[], env: Record<string, string>): string {
  const set = names.filter((n) => n in env).map((n) => `${n}=${JSON.stringify(env[n].length > 80 ? `${env[n].slice(0, 80)}…` : env[n])}`)
  const unset = names.filter((n) => !(n in env))
  return `  env: ${[...set, ...(unset.length ? [`unset: ${unset.join(' ')}`] : [])].join(' ')}`
}

export type BoatDeps = {
  cfg: MachineConfig
  stateDir: string
  boat: Boat
  log: (m: string) => void
  now?: () => number
  /** the repo's base commit for a bundle (default: merge-base HEAD with origin's default branch) */
  baseOf?: (root: string) => Promise<string | null>
  wrapScript?: string
  /** does GitHub say this repo is private? (default: `gh api repos/<repo>` with the dev user's own login) */
  isPrivate?: (repo: string) => Promise<boolean>
  /** where an extra repo is fetched from on this dev box (default: GitHub over https, with gh's login) */
  extraUrl?: (repo: string) => string
  /** usage accounting (runs.db); none: nothing recorded */
  usage?: RunsDb | null
  /** why Boat is off on this machine (#72), fixed for the life of the process; null or absent: Boat is on. Off: `boat`
   *  is offBoat(), no Boat call is made, and the Boat rows of boxes.db are hidden from the pool */
  boatOff?: string | null
  /** what the start made of `boat.enabled` and why Boat is off (startBoat): for boatState(). Absent: the setting from
   *  the config, the cause `config` when Boat is off */
  boatSetting?: BoatSetting
  boatCause?: BoatState['cause']
}

/** An extra repo resolved for one run: its commit and the bundle that holds it. */
type Extra = { name: string; repo: string; sha: string; file: string }
const EXTRA_DIR = '/home/user/cib/extra'

/** `gh api repos/<repo> --jq .private`: true only on a clear "true". No token reaches argv: gh reads its own login. */
export function ghIsPrivate(repo: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', `repos/${repo}`, '--jq', '.private'], { encoding: 'utf8', timeout: 20_000 }, (e, out) => {
      if (e) return reject(new Error(`gh api repos/${repo}: ${String(e.message).split('\n')[0]}`))
      resolve(String(out).trim() === 'true')
    })
  })
}

export type BudgetView = { todayHours: number; targetHours: number; pressure: number; walletHours: number | null }
/** `test-broker ask` on Boat: per shard what it would get now (startSec: until it runs; runSec: its usual time, p75) */
export type BoatPeek = {
  shards: { name: string; how: 'ssh' | 'shared' | 'reused' | 'wait' | 'resume' | 'create' | 'none'; box: string | null; startSec: number | null; runSec: number | null }[]
  pool: { busy: number; idle: number; starting: number; stopped: number; quarantined: number; waiting: number }
  budget: BudgetView | null
  /** why Boat is off on this machine, and the ssh mode (the text tells a trial run): only on a server with Boat off
   *  (#72) */
  boatOff?: string | null
  sshMode?: SshMode
}

/** a shard's placement: its box, the box's size, its slot there */
type Pick = { shard: BoatShard; box: string; size: string; slot: number; how: Placed['how'] | 'shared' | 'wait'; wait?: Waiter }

/** an ask's Boat part this slow is logged with where the time went */
const SLOW_ASK_MS = 3_000
const GATE_OK_MS = 30 * 60_000
const GATE_NO_MS = 5 * 60_000
/** the state dir's housekeeping (compress and prune run logs, prune seeds): at most this often */
const TIDY_EVERY_MS = 10 * 60_000
/** a repo's units per agent is learned again from runs.db this often */
const UPA_TTL_MS = 3600_000

/** the warm pool's view of one pool (`status --json`) */
export type WarmView = { env: string; targetUnits: number; dRecent: number | null; dAgents: number; agents: number; startsGuard: boolean; pastTarget: string[] }

/**
 * The bundle the remote script fetches: `refs/cib/snap` = the snapshot commit, minus `base`. Built in a throwaway bare
 * repo that borrows the worktree's objects (alternates), so the caller's repo gets no ref and two runs never clash.
 */
export async function snapshotBundle(root: string, commit: string, base: string | null, file: string, tmpRepo: string): Promise<void> {
  await refBundle(root, 'refs/cib/snap', commit, base ? [base] : [], file, tmpRepo)
}

/** A bundle of `ref` = `commit`, minus `not` (none: the whole history), in a throwaway bare repo (alternates). */
export async function refBundle(root: string, ref: string, commit: string, not: string[], file: string, tmpRepo: string): Promise<void> {
  const objects = (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim() + '/objects'
  mkdirSync(tmpRepo, { recursive: true })
  try {
    await git(tmpRepo, ['init', '-q', '--bare'])
    writeFileSync(join(tmpRepo, 'objects', 'info', 'alternates'), `${objects}\n`)
    await git(tmpRepo, ['update-ref', ref, commit])
    await git(tmpRepo, ['bundle', 'create', '--quiet', file, ref, ...(not.length ? ['--not', ...not] : [])])
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }
}

/** The origin default branch's name (`main`), or null. */
export async function defaultBranch(root: string): Promise<string | null> {
  const def = await defaultRef(root)
  return def ? def.replace(/^refs\/remotes\/origin\//, '') : null
}

async function defaultRef(root: string): Promise<string | null> {
  let def = (await git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).catch(() => '')).trim()
  if (!def) for (const b of ['refs/remotes/origin/main', 'refs/remotes/origin/master']) if (await git(root, ['rev-parse', '--verify', '--quiet', b]).then(() => true, () => false)) {
    def = b
    break
  }
  return def || null
}

export async function defaultBase(root: string): Promise<string | null> {
  const def = await defaultRef(root)
  if (!def) return null
  return (await git(root, ['merge-base', 'HEAD', def]).catch(() => '')).trim() || null
}

/** Of `tips`, the commits the dev box's repo has. */
async function knownCommits(root: string, tips: string[]): Promise<string[]> {
  const out: string[] = []
  for (const t of tips) if (/^[0-9a-f]{40}$/.test(t) && (await git(root, ['cat-file', '-e', `${t}^{commit}`]).then(() => true, () => false))) out.push(t)
  return out
}

export class BoatRuns implements BoatSide, Runs {
  readonly pool: BoatPool
  private d: Required<BoatDeps>
  private runs = new Map<string, Run>()
  private lock: Promise<unknown> = Promise.resolve()
  private n = 0
  private packs = 0
  private pending = new Set<Promise<unknown>>()
  /** box starts failing on several boxes: skip Boat for a while (outage.ts) */
  readonly outage: OutagePause
  /** Boat's sign-in on this host: a 401 on any call marks it signed out (boat-auth.ts, #14) */
  readonly auth: BoatAuth
  /** drains and slow clocks, in <state>/box-flags.json */
  readonly flags: BoxFlags
  /** box name → its speed score, from runs.db (refreshSpeed) */
  private scores = new Map<string, BoxScore>()
  /** box name → its probe score, from runs.db's box_probes (refreshSpeed) */
  private probeScores = new Map<string, ProbeScore>()
  /** box name → its newest CPU steal sample, from shards and probes (steal.ts, #13) */
  readonly steal = new StealTracker()
  /** failed shards with a timeout, per box (#53) */
  readonly timeouts = new TimeoutFails()
  /** the boxes slow for their disk at the last refresh: only they clear at diskClearAt, not diskSlowAt (#53) */
  private diskSlowBoxes = new Set<string>()
  /** the ssh hosts (#42): rows in the pool, reached over ssh behind this.d.boat */
  readonly ssh: SshHosts
  /** the probes running now: box → its abort */
  private probing = new Map<string, AbortController>()
  /** box → when it was last probed, and when it last started (a resume or a create): a start earns a new probe */
  private probedAt = new Map<string, number>()
  private startedAt = new Map<string, number>()

  constructor(d: BoatDeps) {
    this.d = { now: Date.now, baseOf: defaultBase, wrapScript: WRAP_SCRIPT_PATH, isPrivate: ghIsPrivate, extraUrl: (r) => `https://github.com/${r}.git`, usage: null, ...d, boatOff: d.boatOff ?? null, boatSetting: d.boatSetting ?? boatSetting(d.cfg), boatCause: d.boatCause ?? (d.boatOff == null ? null : 'config') }
    this.outage = new OutagePause(() => this.d.cfg.boat, this.d.now, d.log)
    this.auth = new BoatAuth(this.d.now, d.log)
    // ssh hosts go around the sign-in check: their calls are not Boat's. Boat off: no sign-in to watch (#72)
    this.ssh = new SshHosts(d.cfg.ssh, d.cfg.boat.packing, d.log)
    this.d.boat = this.ssh.boat(this.boatOn ? this.auth.wrap(d.boat) : d.boat)
    const db = new BoxesDb(join(d.stateDir, 'boxes.db'))
    const pc = poolConfig(d.cfg)
    this.pool = new BoatPool({
      db, boat: this.d.boat, cfg: pc.cfg, resource: pc.resource, now: this.d.now, log: d.log, legacyEnv: () => null, track: (p) => this.track(p),
      // signed out: every Boat call fails, none is the box's fault (#14)
      noCharge: () => (this.auth.why() ? 'Boat signed out on this host' : null),
      fixed: isSshRow,
      // Boat off: the Boat rows of an earlier start are neither listed nor touched (kept for a start with Boat on)
      ...(this.boatOn ? {} : { hidden: (b: BoxRow) => !isSshRow(b) }),
      // a paused box keeps its place: never deleted to make room or for its time stopped (§6.2). A drained one is not
      // kept: a drain (the old box drain, or an automatic one) still deletes a Boat box once free
      keep: (name) => !!this.flags?.pause(name) && !this.flags.drain(name),
      onState: (b) => {
        // a box leaving idle (placed, stopped, quarantined, deleted) stops its probe at once
        if (b.state !== 'idle') this.probing.get(b.name)?.abort()
        if (b.state === 'resuming' || b.state === 'creating') this.startedAt.set(b.name, this.d.now())
        this.record(() => this.d.usage!.boxEvent({ t: this.d.now(), box: b.name, size: b.size, state: b.state, repo: b.lastRepo ?? null, reason: b.state === 'stopping' ? b.reason : null }))
      },
    })
    mkdirSync(join(d.stateDir, 'runs'), { recursive: true, mode: 0o700 })
    this.flags = new BoxFlags(join(d.stateDir, 'box-flags.json'), d.log)
    if (this.d.usage)
      try {
        this.eta.load(this.d.usage, this.d.now() - 7 * 86_400_000)
        this.loadSshEta(this.d.usage, this.d.now() - 7 * 86_400_000)
      } catch (e) {
        d.log(`eta: could not read runs.db: ${(e as Error).message}`)
      }
    this.seedActivity()
    if (this.d.usage)
      try {
        for (const p of this.d.usage.boxProbesSince(this.d.now() - 24 * 3_600_000)) this.probedAt.set(p.box, Math.max(p.t, this.probedAt.get(p.box) ?? 0))
      } catch {}
    // no refreshSpeed() here: it writes (slow and drain flags, deletes drained boxes). startTimers() runs it first thing
  }

  /** Boat is on on this machine (BoatDeps.boatOff), for the life of the process */
  get boatOn(): boolean {
    return this.d.boatOff == null
  }
  /** why Boat is off on this machine; null: it is on */
  get boatOff(): string | null {
    return this.d.boatOff
  }
  /** a provider to place on: Boat, or ssh hosts in the config (a reload may add or take away the hosts) */
  hasProviders(): boolean {
    return this.boatOn || this.ssh.on
  }

  /** Boat's state for the life of the process (#72, spec §2.6): `hello`, `status().providers`, reload */
  boatState(): BoatState {
    return { on: this.boatOn, setting: this.d.boatSetting, why: this.d.boatOff, cause: this.boatOn ? null : this.d.boatCause, keptRows: this.keptRows() }
  }
  /** Boat and the ssh hosts as they are now (#72): the `status` reply's top-level `providers` */
  providers(): RemoteProviders {
    const c = this.ssh.cfg
    return { boat: this.boatState(), ssh: { on: this.ssh.on, mode: c.mode, hosts: this.ssh.on ? c.hosts.length : 0 } }
  }

  /** Boat rows the pool hides (Boat off) that were in an up state: they may still be up, and run until their ttl */
  keptRows(): number {
    if (this.boatOn) return 0
    return this.pool.d.db.boxes().filter((b) => !isSshRow(b) && UP_STATES.includes(b.state)).length
  }

  /**
   * Once the socket is this daemon's (main.ts, after listen(); #50): a second daemon started by mistake exits at
   * listen() and must not change the live one's boxes, files or usage. Until then the constructor only reads.
   */
  takeOver() {
    this.track(this.tidy())
    // a daemon that died mid-run left its boxes busy (or mid-resume): no run of this process uses them. The next run's
    // wrapper kills whatever the old one left on a box; reconcile corrects the states against `boat list`. The ssh
    // hosts' rows wait for startSsh()
    for (const b of this.pool.boxes()) {
      if (isSshRow(b)) continue
      if (b.state === 'busy') this.pool.setState(b.name, 'idle', { reason: 'busy when test-brokerd started' })
      else if (b.state === 'resuming') this.pool.setState(b.name, 'stopped', { reason: 'resuming when test-brokerd started' })
    }
    // usage: every box's state as of now, so a box already up at start counts from here (its next change ends it)
    for (const b of this.pool.boxes()) this.record(() => this.d.usage!.boxEvent({ t: this.d.now(), box: b.name, size: b.size, state: b.state, repo: b.lastRepo ?? null }))
    // Boat off: a Boat box that was up is no longer tracked; its up-hours end here (the next start with Boat on records
    // its state again). Its row stays as it is (#72)
    if (!this.boatOn)
      for (const b of this.pool.d.db.boxes())
        if (!isSshRow(b) && UP_STATES.includes(b.state)) this.record(() => this.d.usage!.boxEvent({ t: this.d.now(), box: b.name, size: b.size, state: UNTRACKED, repo: b.lastRepo ?? null, reason: 'boat off' }))
  }

  private track(p: Promise<unknown>) {
    this.pending.add(p)
    p.finally(() => this.pending.delete(p)).catch(() => {})
  }
  /** wait for background work (tests) */
  async idle() {
    while (this.pending.size) await Promise.allSettled([...this.pending])
  }

  /** one ask at a time through the reservation, so two asks never count the same box */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.lock.then(fn, fn)
    this.lock = p.catch(() => {})
    return p
  }

  /**
   * `fn` (synchronous) inside the reservation queue: no placement is halfway while it runs. A reload swaps the config
   * here (reload.ts).
   */
  exclusive<T>(fn: () => T): Promise<T> {
    return this.serial(async () => fn())
  }

  /**
   * A reload's new config, in one synchronous step: call it only inside exclusive(). Every reader of the config here
   * goes through this.d.cfg, the pool through its d.cfg and resource.maxBoxes, the ssh hosts through their cfg; runs
   * that started keep theirs (run.cfg). A claim on a box that may no longer take a shard (a host removing) gives up at
   * once, and the hosts that are free now finish their removal.
   */
  reconfigure(next: MachineConfig): SshReconfig {
    this.d.cfg = next
    const pc = poolConfig(next)
    this.pool.d.cfg = pc.cfg
    this.pool.d.resource.maxBoxes = pc.resource.maxBoxes
    const r = this.ssh.reconfigure(next.ssh, next.boat.packing)
    // before startSsh, its sync() makes the rows
    if (this.sshStarted) for (const n of r.added) this.ssh.addRow(this.pool, n, this.d.now())
    const ctx = this.boxCtx()
    for (const w of [...this.claims.values()]) {
      const b = this.pool.d.db.box(w.box)
      if (b && !usable(b, ctx, { byState: false })) this.giveUp(w, `box ${w.box} is ${boxView(b, ctx).shown}`)
    }
    this.sshFinish()
    if (this.sshStarted && r.added.length) this.track(this.sshCleanup())
    return r
  }

  async tryRun(o: { repo: string; cfg: RepoConfig; suite: Suite; args: string[]; env?: Record<string, string>; owner: string }): Promise<BoatTry> {
    // no provider at all (Boat off, no ssh host): the broker's answer for no Boat side (#72)
    if (!this.hasProviders()) return { why: NOT_SET_UP }
    // an agent tests in this worktree: the warm pool counts it (and refreshes its hint)
    this.activity.run(o.cfg.root, o.repo, this.envOf(o.cfg), this.d.now())
    // a slow ask makes the caller wait (and, past its timeout, run here with no lease): log where the time went
    const t0 = Date.now()
    // a trial pick is made once per ask, here (#42)
    const sshOk = this.sshAllowed(o.cfg, o.suite)
    const useSsh = sshOk && this.ssh.forRun()
    // why Boat may not take a shard of this run (B1, #72). The repo gate is Boat's only: a run whose every shard fits
    // on the ssh hosts now needs no Boat, and the gate (a `gh` call) is not asked; it is asked when a shard needs Boat
    let gateWhy: string | null = null
    let boatOff: string | null = null
    let gateChecked = true
    // the gate (may call `gh`), then sign-in (signed out: no Boat call works, and the caller is told why, not to sign
    // in itself), then the outage pause. Never inside serial()
    const askGate = async () => {
      gateWhy = await this.gate(o.repo)
      boatOff = gateWhy ?? (await this.auth.check(this.d.boat)) ?? this.outage.check()
      gateChecked = true
    }
    if (!this.boatOn) gateWhy = boatOff = this.boatOffWhy(sshOk, useSsh)
    else if (useSsh && this.placeSsh(o.repo, o.suite, o.suite.boat!.shards, o.suite.boat!.avoidSlow, new Set(), { dry: true }).length === o.suite.boat!.shards.length) gateChecked = false
    else await askGate()
    // no shard may go to Boat, and none to the ssh hosts: the run goes here
    if (boatOff && !useSsh) {
      this.slowAsk(o, t0, `gate ${Date.now() - t0}ms`)
      return { why: boatOff }
    }
    const t1 = Date.now()
    let t2 = t1
    let t3 = t1
    try {
      const place = () => {
        const p = this.serial(() => {
          t2 = Date.now()
          return this.reserve({ ...o, useSsh, boatOff, gateWhy, gateChecked })
        })
        // stop() waits for it: a placement under way gives its boxes back
        this.track(p.then(() => {}, () => {}))
        return p
      }
      let t = await place()
      // the hosts filled while the ask waited in the queue (another ask took the slot), and the gate was not asked:
      // ask it now, outside serial(), and place once more, so Boat may take the shards the hosts no longer hold. One
      // retry: the second reserve has the gate's answer and never sends the ask back for it
      if ('why' in t && t.why === SSH_FILLED_WHY) {
        t3 = Date.now()
        await askGate()
        t = await place()
      }
      // a 401 during the pool check: say that, not the raw error (which tells the caller to run `boat login`)
      const now = 'why' in t ? this.auth.why() : null
      return now ? { why: now } : t
    } finally {
      this.slowAsk(o, t0, `gate ${t1 - t0}ms, queue ${t2 - t1}ms, reserve ${Date.now() - t2}ms${t3 > t1 ? `, filled (gate again) at ${t3 - t0}ms` : ''}`)
    }
  }

  /** the why of a run on a machine with Boat off that cannot use the ssh hosts (#72) */
  private boatOffWhy(sshOk: boolean, useSsh: boolean): string {
    if (!sshOk) return this.ssh.on ? 'Boat is off on this machine, and this suite does not use ssh hosts' : `Boat is off on this machine: ${this.d.boatOff}`
    if (!useSsh) return 'Boat is off on this machine, and this run was not picked for the ssh hosts (ssh.mode trial)'
    return `Boat is off on this machine: ${this.d.boatOff}`
  }

  /**
   * Why Boat may not take a shard of this run now (B1, #72), asked when a shard placed again needs Boat: the run's
   * stored reason, else (the gate was not asked at the ask) the repo gate now, stored on the run. May call `gh`: never
   * inside serial().
   */
  private async runBoatOff(run: Run): Promise<string | null> {
    if (!this.boatOn) return run.boatOff ?? `Boat is off on this machine: ${this.d.boatOff}`
    if (run.boatOff || run.gateChecked) return run.boatOff
    run.boatOff = await this.gate(run.repo)
    run.gateChecked = true
    return run.boatOff
  }

  private slowAsk(o: { repo: string; suite: Suite }, t0: number, parts: string) {
    if (Date.now() - t0 >= SLOW_ASK_MS) this.d.log(`ask ${o.repo} ${o.suite.name}: Boat took ${Date.now() - t0}ms (${parts})`)
  }

  private gateCache = new Map<string, { ok: boolean; why: string; at: number }>()

  /** Only private repos of an owner in `boat.owners` may run on Boat. Null = allowed; else why not. */
  async gate(repo: string): Promise<string | null> {
    const owner = repo.split('/')[0].toLowerCase()
    if (!this.d.cfg.boat.owners.includes(owner)) return `Boat: owner ${owner} is not in boat.owners on this machine`
    const now = this.d.now()
    const c = this.gateCache.get(repo)
    if (c && now - c.at < (c.ok ? GATE_OK_MS : GATE_NO_MS)) return c.ok ? null : c.why
    let ok = false
    let why = `Boat: ${repo} is not private`
    try {
      ok = await this.d.isPrivate(repo)
    } catch (e) {
      why = `Boat: cannot tell if ${repo} is private (${(e as Error).message})`
    }
    this.gateCache.set(repo, { ok, why, at: now })
    if (!ok) this.d.log(why)
    return ok ? null : why
  }

  /** The Boat environment a repo runs in: its pool's, `tbx-<host>-<pool>`. */
  envOf(cfg: RepoConfig): string {
    return `tbx-${this.d.cfg.boat.hostId}-${cfg.boat!.pool}`
  }

  private envReady = new Set<string>()

  /**
   * A pool's environment: made on first use to inject nothing, then checked on every ask (Boat's answer is reused for
   * 30 s) with the public lane's gate. Boxes are fit when made by the pool at the checked environment version; others
   * are deleted when free. Returns the box filter, or why the pool can't be used now.
   */
  private repaired = new Map<string, number>()
  /** the last filter poolGate gave per environment (what a peek uses) */
  private lastGate = new Map<string, BoxFilter>()

  private async poolGate(env: string): Promise<BoxFilter | { none: string }> {
    if (!this.d.cfg.boat.hostId) return { none: 'Boat: pools need boat.hostId (no hostname or machine id here): set it in the machine config' }
    if (!this.envReady.has(env)) {
      try {
        await this.d.boat.envInfo(env)
      } catch (e) {
        if (!/no environment named/.test((e as Error).message)) return { none: `Boat: pool environment ${env} could not be read: ${(e as Error).message.slice(0, 200)}` }
        try {
          await this.d.boat.envCreate(env)
          this.d.log(`pool environment ${env}: created (injects nothing)`)
        } catch (e2) {
          return { none: `Boat: pool environment ${env} could not be created: ${(e2 as Error).message.slice(0, 200)}` }
        }
      }
      this.envReady.add(env)
    }
    const max = poolConfig(this.d.cfg).resource.maxBoxes ?? 0
    // a box made since the last check has no version yet: look now, so it can be reused at once (else each ask in
    // the next 30 s would make another box)
    const unversioned = this.pool.boxes().some((b) => b.env === env && b.boatId && b.envVersion == null && (b.state === 'idle' || b.state === 'stopped'))
    let g = await this.pool.publicGate(env, `pool:${env}`, { envs: new Set([env]), max, fresh: unversioned })
    // our own pool environment, not marked safe (a create that stopped half way, or a hand edit): mark it again, at
    // most once per 10 min, and look again
    if ('none' in g && / injects /.test(g.none) && this.d.now() - (this.repaired.get(env) ?? 0) > 600_000) {
      this.repaired.set(env, this.d.now())
      try {
        await this.d.boat.envMakeSafe(env)
        this.d.log(`pool environment ${env}: marked safe again (it injected something)`)
        g = await this.pool.publicGate(env, `pool:${env}`, { envs: new Set([env]), max, fresh: true })
      } catch (e) {
        this.d.log(`pool environment ${env}: env set failed: ${(e as Error).message.slice(0, 200)}`)
      }
    }
    if ('none' in g) return { none: g.none.replace(/^boat: public environment/, 'Boat: pool environment').replace('--safe-for-third-parties true', '--safe-for-third-parties true --proxy-ai-credentials false') }
    // a box Boat said was not ready (updating, #26) gets no new shards for a while (peeks see the same filter)
    const allow = g.allow
    const gate: BoxFilter = { ...g, allow: (b) => !this.isNotReady(b.name) && allow(b) }
    this.lastGate.set(env, gate)
    return gate
  }

  /** Boat said this box's sandbox was not ready (updating) in the last NOT_READY_HOLD_MS (#26). */
  isNotReady(name: string): boolean {
    const until = this.notReadyUntil.get(name)
    if (until == null) return false
    if (this.d.now() < until) return true
    this.notReadyUntil.delete(name)
    return false
  }

  /** Boat said the box's sandbox is not ready (it is updating it): not a box fault, and the box is not charged. It gets
   *  no new shards for NOT_READY_HOLD_MS (#26). */
  private markNotReady(name: string, why: string) {
    const now = this.d.now()
    const held = this.isNotReady(name)
    if (!held) this.d.log(`box ${name}: Boat says its sandbox is not ready (${why.slice(0, 200)}): no new shards for ${NOT_READY_HOLD_MS / 60_000} min; not a box fault`)
    this.notReadyUntil.set(name, now + NOT_READY_HOLD_MS)
    // a sandbox that is still not ready after its hold (Boat left it stopped, or stuck updating) is the box's fault
    // after all: each such hold charges it, so infraFailLimit of them in a row quarantine it
    if (held) return
    const seen = (this.notReadySeen.get(name) ?? []).filter((t) => now - t < NOT_READY_REPEAT_MS)
    seen.push(now)
    this.notReadySeen.set(name, seen)
    if (seen.length > 1) this.pool.charge(name, `Boat said its sandbox was not ready ${seen.length} times in ${NOT_READY_REPEAT_MS / 60_000} min: ${why.slice(0, 150)}`)
  }

  /**
   * The run's boxes, inside serial(). useSsh: the run puts its shards on the ssh hosts first (tryRun made the trial
   * pick); boatOff: why no shard may go to Boat (Boat off, the repo gate, signed out, the outage pause); gateWhy: the
   * gate's part of it (Boat off: the same), stored on the run; gateChecked: the gate was asked (else a shard left for
   * Boat sends the ask back: no `gh` call here).
   */
  private async reserve(o: { repo: string; cfg: RepoConfig; suite: Suite; args: string[]; env?: Record<string, string>; owner: string; useSsh: boolean; boatOff: string | null; gateWhy: string | null; gateChecked: boolean }): Promise<BoatTry> {
    if (this.stopping) return { why: 'test-brokerd is stopping' }
    const shape = o.args.length ? 'narrowed' : 'whole'
    const key = (s: BoatShard): EtaKey => ({ repo: o.repo, suite: o.suite.name, shape, shard: s.name, argsKey: s.passArgs ? argsKey(o.args) : '-' })
    // ssh hosts first (#42): the shards that fit there; the rest go to Boat
    const all = o.suite.boat!.shards
    const useSsh = o.useSsh
    const sshPicks = useSsh ? this.placeSsh(o.repo, o.suite, all, o.suite.boat!.avoidSlow, new Set()) : []
    const rest = all.filter((s) => !sshPicks.some((p) => p.shard === s))
    // Boat off: a run is all on ssh hosts or not remote at all (#72); the why names what kept the rest off them
    if (rest.length && !this.boatOn) {
      // the hosts as this run's picks left them (busy), before the picks go back
      const why = this.noSshRoom(o.repo, o.suite.name, rest, all)
      this.undoSsh(sshPicks, o.repo)
      return { why }
    }
    // the hosts filled while the ask waited in the queue, and the gate was not asked: no `gh` call under serial()
    if (rest.length && !o.gateChecked) {
      this.undoSsh(sshPicks, o.repo)
      return { why: SSH_FILLED_WHY }
    }
    // Boat refuses the run (the repo gate, sign-in, the outage pause) and the hosts have no room for the rest: the why
    // names both, so a full host is not read as a setup problem (#93)
    if (rest.length && useSsh && o.boatOff) {
      const why = this.noSshRoom(o.repo, o.suite.name, rest, all, o.boatOff)
      this.undoSsh(sshPicks, o.repo)
      return { why }
    }
    // no room on the hosts now, but one frees soon enough to end the shard before Boat would: it waits there (#82)
    const sshWaits = useSsh ? rest.map((s) => this.waitSsh(o.repo, o.suite, s, key(s), this.envOf(o.cfg))).filter((p) => p !== null) : []
    const forBoat = rest.filter((s) => !sshWaits.some((p) => p.shard === s))
    const placed = forBoat.length ? await this.reserveBoat(o, forBoat, key) : { picks: [] as Pick[] }
    if ('why' in placed) {
      for (const p of sshWaits) this.dropWait(p.wait!, o.repo)
      this.undoSsh(sshPicks, o.repo)
      return { why: sshPicks.length ? `${placed.why} (${sshPicks.length} of ${all.length} shard(s) had an ssh slot)` : placed.why }
    }
    // the daemon began to stop while Boat placed it, and stop() did not see this run: nothing starts
    if (this.stopping) {
      this.undoPlaced(placed.picks, o.repo)
      for (const p of sshWaits) this.dropWait(p.wait!, o.repo)
      this.undoSsh(sshPicks, o.repo)
      return { why: 'test-brokerd is stopping' }
    }
    const shards = all.map((s) => sshPicks.find((p) => p.shard === s) ?? sshWaits.find((p) => p.shard === s) ?? placed.picks.find((p) => p.shard === s)!)
    const id =`tb-${(++this.n).toString().padStart(3, '0')}-${this.d.now().toString(36).slice(-5)}`
    const run: Run = {
      id, repo: o.repo, suite: o.suite.name, root: o.cfg.root, startedAt: this.d.now(), owner: o.owner, events: [], subs: new Set(), done: false, doneAt: 0,
      logFile: join(this.d.stateDir, 'runs', `${id}.log`), timers: [], logBytes: 0,
      notStart: null,
      badStarts: new Set(),
      ssh: useSsh,
      boatOff: o.gateWhy,
      gateChecked: o.gateChecked,
      cfg: this.d.cfg,
      maxEnd: 0,
      givenBackSecs: 0,
      shards: shards.map((x) => ({
        shard: x.shard, box: x.box, size: x.size, slot: x.slot, how: x.how, ac: new AbortController(), fetch: new AbortController(), why: null, ready: false, started: false, t0: this.d.now(), log: '', artifacts: null, left: false,
        etaKey: key(x.shard), wait: x.wait ?? null, waitedSecs: null, waitGaveUp: false, sum: new LogSummer(), boxFault: null, hung: false, stop: null, moves: 0, steal: null, rerun: null, stealMove: null,
      })),
    }
    // the units are the run's from now on (a claim served while the run was placed holds its units under the pending name)
    for (const s of run.shards)
      if (this.packed(s.box)) {
        if (s.wait) {
          s.wait.holder = `${id}/${s.shard.name}`
          if (s.wait.slot != null) this.occupy(s.box, s.wait.slot, s.shard.units, s.wait.holder, s.shard.memMb)
        } else this.occupy(s.box, s.slot, s.shard.units, `${id}/${s.shard.name}`, s.shard.memMb)
      }
    this.runs.set(id, run)
    this.d.log(`run ${id}: ${o.repo} ${o.suite.name} on ${shards.map((x) => (x.wait ? `${x.box} (wait, about ${Math.round(x.wait.etaSec)}s)` : `${x.box}${this.packed(x.box) ? ` slot ${x.slot}` : ''} (${x.how})`)).join(', ')}`)
    this.record(() =>
      this.d.usage!.startRun({
        id, repo: o.repo, root: o.cfg.root, suite: o.suite.name, shape: o.args.length ? 'narrowed' : 'whole', argsN: o.args.length, argsKey: argsKey(o.args), whereRan: this.whereRan(run), boatWhy: null, startedAt: this.d.now(),
        cpus: run.shards.reduce((n, s) => n + s.shard.units * 2, 0), shards: run.shards.map((s) => this.usageShard(s, null)),
      }),
    )
    void gitInfo(o.cfg.root).then((g) => {
      if (g.branch) run.branch = g.branch
      this.record(() => this.d.usage!.setGit(id, g))
    })
    this.track(this.execute(run, o))
    return { run: id, shards: shards.length, sshShards: sshPicks.length + sshWaits.length }
  }

  /** The Boat part of an ask: the box sizes, the pool's gate, then packing or a box per shard. */
  private async reserveBoat(o: { repo: string; cfg: RepoConfig; suite: Suite; boatOff?: string | null }, shards: BoatShard[], key: (s: BoatShard) => EtaKey): Promise<{ picks: Pick[] } | { why: string }> {
    // signed out or paused: only ssh hosts could take the run
    if (o.boatOff) return { why: o.boatOff }
    const env = this.envOf(o.cfg)
    const sizes = this.d.cfg.boat.sizes as string[]
    const packing = this.d.cfg.boat.packing
    // the box size per shard: packing goes by units (CPUs and RAM) only; else the shard's size, or the smallest one
    // holding its units
    const sized = shards.map((s) => ({ shard: s, size: packing ? sizeFor(boxUnits(s), sizes) : (s.size ?? sizeFor(boxUnits(s), sizes)) }))
    const noFit = sized.filter((x) => !x.size).map((x) => `${x.shard.name} (${x.shard.units} unit(s), ${x.shard.memMb} MB)`)
    if (noFit.length) return { why: `Boat: no box size on this machine (boat.sizes) holds ${noFit.join(', ')}` }
    const off = [...new Set(sized.map((x) => x.size!).filter((z) => !sizes.includes(z)))]
    if (off.length) return { why: `Boat: size ${off.join(', ')} is off on this machine (boat.sizes)` }
    const gate = await this.poolGate(env)
    if ('none' in gate) return { why: gate.none }
    const only = this.boxRules(gate, o.suite)
    const wait: WaitCtx = { maxWait: () => Math.min(this.d.cfg.boat.maxWaitSec, o.suite.boat!.maxWaitSec ?? o.cfg.boat!.maxWaitSec), key, pressure: this.pressure() }
    return packing ? await this.pack(env, o.repo, sized.map((x) => x.shard), only, wait) : await this.placeEach(env, o.repo, sized as { shard: BoatShard; size: string }[], only)
  }

  // ---- ssh hosts (#42)

  /** a box that is an ssh host */
  isSsh(box: string): boolean {
    const b = this.pool.d.db.box(box)
    return !!b && isSshRow(b)
  }
  /** shards on this box share it by units and RAM: with boat.packing, and always on an ssh host (up to its slots) */
  private packed(box: string): boolean {
    return this.d.cfg.boat.packing || this.isSsh(box)
  }
  /** a box's units and RAM (MB): its size's on Boat, the config's on an ssh host */
  private capOf(box: string): { units: number; memMb: number } {
    const c = this.ssh.cap(box)
    if (c) return c
    const units = SIZE_UNITS[this.pool.d.db.box(box)?.size ?? ''] ?? 1
    return { units, memMb: units * UNIT_MEM_MB }
  }
  /** may this suite use ssh hosts? ssh.mode is not off, and neither the repo (`boat.ssh: false`) nor the suite opts out */
  sshAllowed(cfg: RepoConfig, suite: Suite): boolean {
    return this.ssh.on && cfg.boat?.ssh !== false && suite.boat?.ssh !== false
  }

  /**
   * Place what fits on ssh hosts now (#42): the biggest shards first, each on the host where it leaves the fewest
   * units spare (a host that is not slow first). A host takes a shard while it has the shard's units in a row, its RAM
   * and a free slot (`slots`). Never a drained host, one under high CPU steal, a slow one for an avoidSlow suite, one
   * in `exclude`, a busy one failing for another shard, or one blocked for the repo (#100; a busy one one failure short
   * of it too). Synchronous: the units are claimed and an idle host is busy before it returns. Shards that fit nowhere
   * are left out (Boat takes them). A host a shard waits for (#82) takes another only when the waiting one gets its
   * place as soon. Of two hosts that are not slow, the one with the lower slowBy first. `dry` (a peek): nothing is
   * claimed. `noSlower`: no host expected to be slower than a Boat box (slowBy above 1).
   */
  private placeSsh(repo: string, suite: Suite, shards: BoatShard[], strict: boolean, exclude: Set<string>, opt: { dry?: boolean; noSlower?: boolean } = {}): Pick[] {
    const dry = !!opt.dry
    const picks: Pick[] = []
    const pending = dry ? 'peek' : `pending-ssh-${++this.packs}`
    // a peek marks its picks in a copy
    const occ = dry ? new Map([...this.occ].map(([k, v]) => [k, [...v]])) : this.occ
    const memTaken = new Map<string, number>()
    for (const s of [...shards].sort((a, b) => boxUnits(b) - boxUnits(a) || b.units - a.units)) {
      let best: { box: string; slot: number; slow: boolean; slowBy: number; spare: number; spareMem: number } | null = null
      for (const b of this.pool.boxes()) {
        if (!isSshRow(b) || !this.sshClean.has(b.name) || exclude.has(b.name) || (b.state !== 'idle' && b.state !== 'busy')) continue
        if (this.repoBlocks(b.name).length >= 2) {
          // blocked for 2 repos and left idle (a restart, or picks given back): quarantined now
          if (!dry) this.quarantineIfBlocked(b.name)
          continue
        }
        if (!this.sshTakes(b, repo, suite.name, strict) || (opt.noSlower && this.slowBy(b.name) > 1)) continue
        const cap = this.ssh.cap(b.name)
        if (!cap || s.units > cap.units || s.memMb > cap.memMb) continue
        // a host that shrank (a reload) below the units in use takes no shard until its use fits
        const cur = occ.get(b.name)
        if (cur && cur.slice(cap.units).some((x) => x !== null)) continue
        const units = fitUnits(cur, cap.units)
        if (new Set(units.filter((x) => x !== null)).size >= cap.slots) continue
        const slot = freeSlot(units, s.units)
        const spareMem = this.memFree(b.name) - (memTaken.get(b.name) ?? 0) - s.memMb
        if (slot < 0 || spareMem < 0) continue
        if (!this.claimKept(b.name, s)) continue
        const spare = units.filter((x) => x === null).length - s.units
        const slow = this.isSlow(b.name)
        const slowBy = this.slowBy(b.name)
        const better = !best || (slow !== best.slow ? !slow : slowBy !== best.slowBy ? slowBy < best.slowBy : spare < best.spare || (spare === best.spare && spareMem < best.spareMem))
        if (better) best = { box: b.name, slot, slow, slowBy, spare, spareMem }
      }
      if (!best) continue
      const row = this.pool.d.db.box(best.box)!
      const mine = picks.find((x) => x.box === best!.box)
      if (dry) {
        const u = fitUnits(occ.get(best.box), this.ssh.cap(best.box)!.units)
        for (let i = best.slot; i < best.slot + s.units; i++) u[i] = `${pending}/${s.name}`
        occ.set(best.box, u)
        memTaken.set(best.box, (memTaken.get(best.box) ?? 0) + s.memMb)
      } else {
        if (row.state === 'idle') this.pool.setState(best.box, 'busy')
        this.occupy(best.box, best.slot, s.units, `${pending}/${s.name}`, s.memMb)
      }
      picks.push({ shard: s, box: best.box, size: SSH_SIZE, slot: best.slot, how: mine ? mine.how : row.state === 'idle' ? 'reused' : 'shared' })
    }
    return picks
  }

  /** may an ssh host get a shard of this repo's suite now, room apart (placeSsh, waitSsh)? */
  private sshTakes(b: BoxRow, repo: string, suite: string, strict: boolean): boolean {
    const h = this.ssh.host(b.name)
    // cleaned, and not blocked for 2 repos (the host is at fault then: it is quarantined once free, #100)
    if (!h || !hostRuns(h, repo, suite) || !this.sshClean.has(b.name) || this.repoBlocks(b.name).length >= 2) return false
    if (!usable(b, this.boxCtx()) || this.stealHigh(b.name) || (strict && this.isSlow(b.name)) || this.repoBlock(b.name, repo)) return false
    const most = Math.max(1, poolConfig(this.d.cfg).cfg.infraFailLimit - 1)
    return b.state !== 'busy' || (b.infraFails < most && this.repoFails(b.name, repo) < most)
  }

  /** how long a shard is expected to take on a box against a Boat box (`hosts[].slowBy`); 1 for a Boat box */
  private slowBy(box: string): number {
    return this.ssh.host(box)?.slowBy ?? 1
  }

  /** shard times per ssh host, by box name: the hosts differ, so each has its own (#82) */
  private sshEta = new Map<string, EtaModel>()
  private etaOf(box: string): EtaModel {
    return this.isSsh(box) ? this.sshEtaOf(box) : this.eta
  }
  private sshEtaOf(box: string): EtaModel {
    let m = this.sshEta.get(box)
    if (!m) this.sshEta.set(box, (m = new EtaModel()))
    return m
  }
  /**
   * A shard's time on an ssh host and its p75 on Boat; null: not known. What says most comes first: passes with its own
   * args on that side, else on the other side by the host's usual ratio to Boat; then the same with all args of the
   * shard, when their times are close together (EtaModel.known).
   */
  private hostTime(box: string, k: EtaKey): Estimate | null {
    const m = this.sshEtaOf(box)
    const r = m.ratioTo(this.eta, k)
    const scaled = (e: Estimate | null) => (e && r ? { p75: e.p75 * r, p90: e.p90 * r } : null)
    return m.own(k) ?? scaled(this.eta.own(k)) ?? m.known(k) ?? scaled(this.eta.known(k))
  }
  private boatTime(box: string, k: EtaKey): number | null {
    const m = this.sshEtaOf(box)
    const r = m.ratioTo(this.eta, k)
    const scaled = (e: Estimate | null) => (e && r ? e.p75 / r : null)
    return this.eta.own(k)?.p75 ?? scaled(m.own(k)) ?? this.eta.known(k)?.p75 ?? scaled(m.known(k))
  }
  /** learn the hosts' times from runs.db */
  private loadSshEta(db: RunsDb, since: number) {
    for (const r of db.runsSince(since))
      for (const s of r.shards ?? [])
        // not from before scoreFrom: another machine under the host's name, or the host before its drain
        if (s.kind === 'ssh' && s.code === 0 && s.secs && r.startedAt > (this.flags.scoreFrom(s.box) ?? 0)) this.sshEtaOf(s.box).add({ repo: r.repo, suite: r.suite, shape: r.shape, shard: s.name, argsKey: s.argsKey ?? (r.argsN ? null : '-') }, s.secs, s.how)
  }

  /** would the shard that waits for this host get its place as soon with `s` on it too? True when none waits. */
  private claimKept(box: string, s: BoatShard): boolean {
    const w = this.claims.get(box)
    if (!w) return true
    const now = this.freeAt(box, w)
    const then = this.freeAt(box, w, s)
    return now != null && then != null && then <= now
  }

  /**
   * The ssh host to wait for (#82), no claim taken: with ssh.maxWaitSec, the busy host that should end `s` first, when
   * that is no later than Boat would (its own time there, and a box start when no box is idle). Both times come from
   * passes of the shard (hostTime, boatTime): not known on either side, there is no wait. One shard waits per
   * host. Null: no wait.
   */
  private bestSshWait(repo: string, suite: Suite, s: BoatShard, key: EtaKey, env: string, taken: Set<string> = new Set()): { box: string; t: number; boatSecs: number; runSecs: number } | null {
    const max = this.ssh.cfg.maxWaitSec
    // a wait that gives up is placed by pack(): boat.packing only
    if (max <= 0 || !this.boatOn || !this.d.cfg.boat.packing) return null
    const sizes = this.d.cfg.boat.sizes as string[]
    if (!sizeFor(boxUnits(s), sizes)) return null
    // an idle box Boat could really use for it (the pool's filter as the last ask got it)
    const gate = this.lastGate.get(env)
    const idle = this.pool.boxes().some((b) => b.env === env && b.state === 'idle' && sizes.includes(b.size) && (!gate || gate.allow(b)) && (SIZE_UNITS[b.size] ?? 0) >= boxUnits(s) && usable(b, this.boxCtx()) && !this.isNotReady(b.name) && !this.stealHigh(b.name) && !this.isSlow(b.name))
    const start = idle ? 0 : this.eta.startCost(key)
    let best: { box: string; t: number; end: number; boatSecs: number; runSecs: number } | null = null
    for (const b of this.pool.boxes()) {
      if (!isSshRow(b) || b.state !== 'busy' || !this.occ.has(b.name) || this.claims.has(b.name) || taken.has(b.name)) continue
      // a slow host is no host to wait for
      if (!this.sshTakes(b, repo, suite.name, true)) continue
      const est = this.hostTime(b.name, key)
      const boat = this.boatTime(b.name, key)
      const t = this.freeAt(b.name, s)
      if (!est || boat == null || t == null || t > max) continue
      const end = t + est.p75
      if (end <= boat + start && (!best || end < best.end)) best = { box: b.name, t, end, boatSecs: boat + start, runSecs: est.p75 }
    }
    return best && { box: best.box, t: best.t, boatSecs: best.boatSecs, runSecs: best.runSecs }
  }

  /** A pick that waits for an ssh host, with a claim on it (bestSshWait); null: no wait. */
  private waitSsh(repo: string, suite: Suite, s: BoatShard, key: EtaKey, env: string): Pick | null {
    const w = this.bestSshWait(repo, suite, s, key, env)
    if (!w) return null
    const only: BoxFilter = { repo, allow: (b) => this.sshTakes(b, repo, suite.name, true), envs: new Set(), max: 0 }
    const wait = this.claimBox({ box: w.box, t: w.t, startCost: w.boatSecs, max: this.ssh.cfg.maxWaitSec }, s, only, repo)
    return { shard: s, box: w.box, size: SSH_SIZE, slot: -1, how: 'wait', wait }
  }

  /**
   * Why the run's `rest` shards (of `all`) have no ssh host (#72, spec 3.1), ending with why Boat cannot take them (`boat`: Boat off, or the gate, #93): a shard no host could ever
   * hold; else a run the hosts together can never hold at once (their slots, units or RAM in all, against the run's
   * shards: a run is all on ssh hosts or not remote); else the hosts as they are now (boxView).
   */
  private noSshRoom(repo: string, suite: string, rest: BoatShard[], all: BoatShard[], boat = 'Boat is off on this machine'): string {
    const why = this.noSshRoomWhy(repo, suite, rest, all, boat)
    const blocked = this.pool.boxes().filter((b) => isSshRow(b) && this.repoBlock(b.name, repo)).map((b) => sshHostName(b.name))
    return blocked.length && !/blocked for this repo/.test(why) ? `${why} (blocked for this repo: ${blocked.join(', ')})` : why
  }
  private noSshRoomWhy(repo: string, suite: string, rest: BoatShard[], all: BoatShard[], boat: string): string {
    const runs = this.ssh.cfg.hosts.filter((h) => hostRuns(h, repo, suite))
    if (!runs.length) return `ssh: no host runs ${repo} ${suite} (ssh.hosts[].only); ${boat}`
    const caps = runs.map((h) => this.ssh.cap(sshBoxName(h.name))).filter((c) => c != null)
    const never = rest.find((s) => !caps.some((c) => s.units <= c.units && s.memMb <= c.memMb))
    if (never) return `ssh: no host holds ${never.name} (${never.units} unit(s), ${never.memMb} MB); ${boat}`
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
    const has = { slots: sum(caps.map((c) => c.slots)), units: sum(caps.map((c) => c.units)), memMb: sum(caps.map((c) => c.memMb)) }
    const needs = { units: sum(all.map((s) => s.units)), memMb: sum(all.map((s) => s.memMb)) }
    const short = [
      ...(has.slots < all.length ? [`${has.slots} slot(s) in all`] : []),
      ...(has.units < needs.units ? [`${has.units} unit(s) in all, the run needs ${needs.units}`] : []),
      ...(has.memMb < needs.memMb ? [`${has.memMb} MB in all, the run needs ${needs.memMb}`] : []),
    ]
    const slotsShort = has.slots < all.length
    if (short.length) return `ssh: the hosts can never hold the ${all.length} shard(s) of this run at once (${short.join('; ')}): add a host${slotsShort ? ', or give one more slots (ssh.hosts[].slots)' : ''}; ${boat}`
    const ctx = this.boxCtx()
    const hosts = this.pool.boxes().filter(isSshRow).map((b) => `${sshHostName(b.name)} ${boxView(b, ctx).shown}${this.repoBlock(b.name, repo) ? ', blocked for this repo' : ''}`)
    return `ssh: no room now for ${rest.length} of ${all.length} shard(s)${hosts.length ? ` (${hosts.join(', ')})` : ''}; ${boat}`
  }

  /** Give back ssh picks no shard started on: their units, and the host when nothing else holds it. */
  private undoSsh(picks: Pick[], repo: string) {
    for (const p of picks) this.occupy(p.box, p.slot, p.shard.units, null)
    for (const box of new Set(picks.map((p) => p.box))) {
      // a shard that waits for the host takes the units first
      this.serveClaim(box)
      if (!this.occ.has(box) && this.pool.d.db.box(box)?.state === 'busy') this.pool.release(box, repo)
      this.quarantineIfBlocked(box)
    }
  }

  /** where a run runs, for `status` (#41): `ssh` with its hosts when every shard is on an ssh host, else `boat` with
   *  its boxes (ssh hosts among them by their box names) */
  private runWhere(run: Run): { kind: 'boat'; boxes: string[] } | { kind: 'ssh'; host: string; boxes: string[] } {
    const boxes = [...new Set(run.shards.map((s) => s.box))]
    return this.whereRan(run) === 'ssh' ? { kind: 'ssh', host: boxes.map(sshHostName).join(', '), boxes } : { kind: 'boat', boxes }
  }

  /** where a run ran, for runs.db: `ssh` when every shard is on an ssh host, else `boat` */
  private whereRan(run: Run): 'boat' | 'ssh' {
    return run.shards.length > 0 && run.shards.every((s) => this.isSsh(s.box)) ? 'ssh' : 'boat'
  }

  /** units in use per busy box (boat.packing): one entry per unit, the run/shard holding it or null */
  private occ = new Map<string, (string | null)[]>()
  /** per box slot and repo (installKey): incomplete installs in a row (#20); a second one drains the box */
  private installFaults = new Map<string, number>()
  /** box → when its hangs that ended on another box were (#22): a second in 24 h drains it */
  private hangs = new Map<string, number[]>()
  /** per box slot (`<box>#<slot>`): attempts whose exec ended with no status (or was killed), fenced by the next */
  private lost = new Map<string, string[]>()
  /** box → until when it gets no new shards: Boat said its sandbox was not ready (updating, #26) */
  private notReadyUntil = new Map<string, number>()
  /** box → when its not-ready holds began (the last NOT_READY_REPEAT_MS): a second one charges the box (#26) */
  private notReadySeen = new Map<string, number[]>()
  /** box starts in flight: shards that share a box wait on one start */
  private starting = new Map<string, Promise<void>>()

  /** RAM held per busy box (boat.packing): per holder in `occ`, its memMb */
  private mem = new Map<string, Map<string, number>>()

  /** Set units slot…slot+units to `who` (null frees them), with `who`'s RAM; a holder left with no unit drops its RAM. */
  private occupy(box: string, slot: number, units: number, who: string | null, memMb = 0) {
    const cap = this.capOf(box).units
    // a host resized by a reload: as many units as it has now (units in use past its end are kept until they are freed)
    const u = fitUnits(this.occ.get(box), cap)
    const was = new Set(u.slice(slot, slot + units).filter((x): x is string => x !== null && x !== who))
    for (let i = slot; i < slot + units; i++) u[i] = who
    const m = this.mem.get(box) ?? new Map<string, number>()
    for (const w of was) if (!u.includes(w)) m.delete(w)
    if (who !== null) m.set(who, memMb)
    if (u.every((x) => x === null)) {
      this.occ.delete(box)
      this.mem.delete(box)
    } else {
      this.occ.set(box, u)
      this.mem.set(box, m)
    }
  }

  /** RAM free on a box: its size's (4 GB a unit) less what its holders need */
  private memFree(box: string): number {
    const cap = this.capOf(box).memMb
    let used = 0
    for (const v of this.mem.get(box)?.values() ?? []) used += v
    return cap - used
  }

  /** the queue: the claim on each busy box (one per box) */
  private claims = new Map<string, Waiter>()
  /** shard times, from runs.db and from each shard that passes */
  readonly eta = new EtaModel()

  /** Seconds until a holder (`<run>/<shard>`) in `occ` is done; null: unknown (a pending pick, or no history). */
  private holderRemaining(holder: string): number | null {
    const i = holder.indexOf('/')
    const run = this.runs.get(holder.slice(0, i))
    const s = run?.shards.find((x) => x.shard.name === holder.slice(i + 1))
    if (!s || s.left) return null
    const ran = (this.d.now() - s.t0) / 1000
    return this.isSsh(s.box) ? this.sshEtaOf(s.box).remaining(s.etaKey, ran, this.hostTime(s.box, s.etaKey)) : this.eta.remaining(s.etaKey, ran)
  }

  /**
   * Seconds until `box` has room for `s` (its units in a row and its RAM), its holders leaving soonest first; null:
   * it never does by a holder with a known time. An ssh host: a free slot too (`slots`). `plus`: with this shard on the
   * box as well, for a time not known.
   */
  freeAt(box: string, s: { units: number; memMb: number }, plus?: { units: number; memMb: number }): number | null {
    const { units: cap, memMb: capMem } = this.capOf(box)
    const slots = this.ssh.cap(box)?.slots ?? Infinity
    if (s.units > cap || s.memMb > capMem) return null
    // a host that shrank (a reload) below the units in use keeps the holders past its end here: no room until they left
    const units = [...fitUnits(this.occ.get(box), cap)]
    const mem = new Map(this.mem.get(box) ?? [])
    if (plus) {
      const at = slotIn(units, plus.units, cap)
      if (at < 0) return null
      units.fill('+', at, at + plus.units)
      mem.set('+', plus.memMb)
    }
    const memFree = () => capMem - [...mem.values()].reduce((a, b) => a + b, 0)
    const fits = () => slotIn(units, s.units, cap) >= 0 && memFree() >= s.memMb && new Set(units.filter((x) => x !== null)).size < slots
    if (fits()) return 0
    const holders = [...new Set(units.filter((x): x is string => x !== null))].map((h) => ({ h, t: this.holderRemaining(h) }))
    holders.sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity))
    for (const { h, t } of holders) {
      if (t == null) return null
      for (let i = 0; i < units.length; i++) if (units[i] === h) units[i] = null
      mem.delete(h)
      if (fits()) return t
    }
    return null
  }

  /** The busy box `s` would wait on (no claim taken): the one free soonest, within the bound; null: none. */
  private bestWait(env: string, s: BoatShard, only: BoxFilter, sizes: string[], w: WaitCtx): { box: string; t: number; startCost: number; max: number } | null {
    const max = w.maxWait(s)
    if (max <= 0) return null
    const startCost = this.eta.startCost(w.key(s))
    // with budget pressure a wait up to maxWaitSec is cheaper than a box start; else only one no slower than a start
    const bound = w.pressure ? max : Math.min(max, startCost)
    const failLimit = poolConfig(this.d.cfg).cfg.infraFailLimit
    let best: { box: string; t: number } | null = null
    for (const b of this.pool.boxes()) {
      if (b.env !== env || b.state !== 'busy' || !this.occ.has(b.name) || this.claims.has(b.name)) continue
      if (!only.allow(b) || !sizes.includes(b.size) || b.infraFails >= Math.max(1, failLimit - 1) || this.repoFails(b.name, w.key(s).repo) >= Math.max(1, failLimit - 1)) continue
      // a slow box is no box to wait for: a start (or a slow idle box) is placed instead
      if (this.isSlow(b.name)) continue
      const t = this.freeAt(b.name, s)
      if (t != null && t <= bound && (!best || t < best.t)) best = { box: b.name, t }
    }
    return best && { ...best, startCost, max }
  }

  /** The busy box to wait on for `s`, with a claim on it, or null (no wait: the caller starts a box). */
  private waitPlan(env: string, s: BoatShard, only: BoxFilter, sizes: string[], w: WaitCtx): Waiter | null {
    const best = this.bestWait(env, s, only, sizes, w)
    return best && this.claimBox(best, s, only, w.key(s).repo)
  }

  /** claim the next room for `s` on a busy box: served when a holder leaves it, given up past its limit */
  private claimBox(best: { box: string; t: number; startCost: number; max: number }, s: BoatShard, only: BoxFilter, repo: string): Waiter {
    const { startCost, max } = best
    let resolve!: (slot: number | null) => void
    const promise = new Promise<number | null>((r) => (resolve = r))
    const limitSec = Math.min(max, best.t + Math.max(15, best.t * 0.5))
    const wt: Waiter = { only, repo, box: best.box, units: s.units, memMb: s.memMb, holder: `pending-wait-${++this.packs}/${s.name}`, etaSec: best.t, startCost, limitSec, slot: null, done: false, timer: null, promise, resolve }
    wt.timer = setTimeout(() => this.giveUp(wt, `not free within ${Math.round(limitSec)}s`), limitSec * 1000)
    wt.timer.unref?.()
    this.claims.set(best.box, wt)
    return wt
  }

  /** a claim ends unserved: the shard is placed again (no wait) */
  private giveUp(w: Waiter, why: string) {
    if (w.done) return
    w.done = true
    if (w.timer) clearTimeout(w.timer)
    if (this.claims.get(w.box) === w) this.claims.delete(w.box)
    this.d.log(`wait ${w.holder} on ${w.box}: gave up (${why})`)
    w.resolve(null)
  }

  /** Drop a claim (a cancel, or the run's placement failed): served units go back, and the box if nothing else holds it. */
  private dropWait(w: Waiter, repo: string) {
    const served = w.slot
    this.giveUp(w, 'dropped')
    if (served == null) return
    this.occupy(w.box, served, w.units, null)
    w.slot = null
    if (!this.occ.has(w.box) && this.pool.d.db.box(w.box)?.state === 'busy') this.pool.release(w.box, repo)
  }

  /** A holder left `box`: its claim takes the units it needs, if they are free now (before the box can go back). */
  private serveClaim(box: string) {
    const w = this.claims.get(box)
    if (!w || w.done) return
    const b = this.pool.d.db.box(box)
    const failLimit = poolConfig(this.d.cfg).cfg.infraFailLimit
    // fit: the claim's own filter (the suite's box rules) and nothing keeps the box out (usable)
    const fit = (x: BoxRow) => w.only.allow(x) && usable(x, this.boxCtx(), { byState: false })
    if (!b || b.state !== 'busy' || b.infraFails >= Math.max(1, failLimit - 1) || this.repoFails(box, w.repo) >= Math.max(1, failLimit - 1) || !fit(b)) return this.giveUp(w, `box ${box} is ${b ? (b.state !== 'busy' ? b.state : !fit(b) ? 'no longer fit for the pool' : 'failing') : 'gone'}`)
    const cap = this.capOf(box)
    if (w.units > cap.units || w.memMb > cap.memMb) return this.giveUp(w, `box ${box} is too small for it now`)
    // the daemon is stopping: nothing new starts
    if (this.stopping) return this.giveUp(w, 'test-brokerd is stopping')
    const units = fitUnits(this.occ.get(box), cap.units)
    const slot = slotIn(units, w.units, cap.units)
    if (slot < 0 || this.memFree(box) < w.memMb || new Set(units.filter((x) => x !== null)).size >= (this.ssh.cap(box)?.slots ?? Infinity)) return
    this.occupy(box, slot, w.units, w.holder, w.memMb)
    w.slot = slot
    w.done = true
    if (w.timer) clearTimeout(w.timer)
    this.claims.delete(box)
    w.resolve(slot)
  }

  private pressureAt = 0
  private pressureNow = false
  /** budget pressure (steer.softAt or more of today's target used); read at most once a minute */
  private pressure(): boolean {
    const now = this.d.now()
    if (now - this.pressureAt < 60_000) return this.pressureNow
    this.pressureAt = now
    const b = this.budgetView()
    this.pressureNow = !!b && b.pressure >= this.d.cfg.steer.softAt
    return this.pressureNow
  }

  /** today's plan hours against the daily target (plan and wallet hours left over the days left); null: not known */
  budgetView(): BudgetView | null {
    const db = this.d.usage
    // Boat off: no plan to judge against (old plan snapshots never steer an ssh-only machine)
    if (!db || !this.boatOn) return null
    try {
      const now = this.d.now()
      const target = dayTarget(db, now, this.d.cfg.steer.reserveHours)
      if (target == null) return null
      const dayStart = Math.floor(now / 86_400_000) * 86_400_000
      const today = [...repoBoxHours(db, dayStart, now).values()].reduce((a, b) => a + b, 0)
      const r2 = (x: number) => Math.round(x * 100) / 100
      return { todayHours: r2(today), targetHours: r2(target), pressure: target > 0 ? r2(today / target) : today > 0 ? Infinity : 0, walletHours: db.lastPlan()?.walletHours ?? null }
    } catch (e) {
      this.d.log(`budget: ${(e as Error).message}`)
      return null
    }
  }

  /**
   * What a run of this suite would get on Boat now, with no claim and no start (`test-broker ask`). Each shard is
   * judged on its own: two shards may name the same box.
   */
  async peek(o: { repo: string; cfg: RepoConfig; suite: Suite; args: string[] }): Promise<BoatPeek | { why: string }> {
    if (!this.hasProviders()) return { why: NOT_SET_UP }
    // ssh hosts first (#42): with ssh.mode on (a trial run is picked only at the ask), the shards that fit there now
    const viaSsh = this.ssh.cfg.mode === 'on' && this.sshAllowed(o.cfg, o.suite) ? this.placeSsh(o.repo, o.suite, o.suite.boat!.shards, o.suite.boat!.avoidSlow, new Set(), { dry: true }) : []
    const key = (s: BoatShard): EtaKey => ({ repo: o.repo, suite: o.suite.name, shape: o.args.length ? 'narrowed' : 'whole', shard: s.name, argsKey: s.passArgs ? argsKey(o.args) : '-' })
    const p75Of = (s: BoatShard) => ((e) => (e ? Math.round(e.p75) : null))(this.eta.estimate(key(s)))
    if (viaSsh.length && viaSsh.length === o.suite.boat!.shards.length) {
      const boat = this.pool.boxes().filter((b) => b.env === this.envOf(o.cfg))
      const n = (st: string) => boat.filter((b) => b.state === st).length
      return {
        shards: o.suite.boat!.shards.map((s) => ({ name: s.name, how: 'ssh' as const, box: viaSsh.find((p) => p.shard === s)!.box, startSec: 0, runSec: p75Of(s) })),
        pool: { busy: n('busy'), idle: n('idle'), starting: n('resuming') + n('creating'), stopped: n('stopped'), quarantined: n('quarantined'), waiting: this.claims.size },
        budget: this.budgetView(),
        ...(this.boatOn ? {} : { boatOff: this.d.boatOff, sshMode: this.ssh.cfg.mode }),
      }
    }
    // Boat off: a run is all on ssh hosts or not remote, so every shard is none (#72)
    if (!this.boatOn)
      return {
        shards: o.suite.boat!.shards.map((s) => ({ name: s.name, how: 'none' as const, box: null, startSec: null, runSec: p75Of(s) })),
        pool: { busy: 0, idle: 0, starting: 0, stopped: 0, quarantined: 0, waiting: 0 },
        budget: null,
        boatOff: this.d.boatOff,
        sshMode: this.ssh.cfg.mode,
      }
    // the repo gate is Boat's only: asked only when not every shard fits on the hosts (B1, #72)
    const why = await this.gate(o.repo)
    // the hosts are in use for this suite but have no room for every shard now: name both (#93)
    const sshOn = this.ssh.cfg.mode === 'on' && this.sshAllowed(o.cfg, o.suite)
    const both = (w: string) => ({ why: sshOn ? this.noSshRoom(o.repo, o.suite.name, o.suite.boat!.shards.filter((s) => !viaSsh.some((p) => p.shard === s)), o.suite.boat!.shards, w) : w })
    if (why) return both(why)
    // read only: a peek makes no Boat call, so it reports the sign-in as the last call found it
    const signedOut = this.auth.why()
    if (signedOut) return both(signedOut)
    // read only: a peek never ends the pause (check() would, once it ran out)
    const out = this.outage.view()
    if (out.paused) return both(`Boat paused until ${new Date(out.until!).toISOString().slice(11, 16)} UTC: box starts kept failing (last: ${out.last})`)
    const env = this.envOf(o.cfg)
    // read only: the pool's filter as the last real ask got it (poolGate may create or mark the environment and
    // delete unfit boxes, so a peek never calls it)
    const gate = this.lastGate.get(env)
    if (!gate) return { why: 'Boat: no run in this pool since test-brokerd started (a peek does not check the pool environment)' }
    const only = this.boxRules(gate, o.suite)
    const sizes = (this.d.cfg.boat.sizes as string[]).filter((z) => SIZE_UNITS[z])
    const shape = o.args.length ? 'narrowed' : 'whole'
    const w: WaitCtx = {
      maxWait: () => (this.d.cfg.boat.packing ? Math.min(this.d.cfg.boat.maxWaitSec, o.suite.boat!.maxWaitSec ?? o.cfg.boat!.maxWaitSec) : 0),
      key: (s) => ({ repo: o.repo, suite: o.suite.name, shape, shard: s.name, argsKey: s.passArgs ? argsKey(o.args) : '-' }),
      pressure: this.pressure(),
    }
    // slow boxes last, as placement takes them
    const boxes = this.pool.boxes().filter((b) => b.env === env && only.allow(b)).sort((x, y) => +this.isSlow(x.name) - +this.isSlow(y.name))
    const taken = new Set<string>()
    /** the ssh hosts this peek's shards wait for, or start on: when those shards end is not known, so none waits there */
    const waitsOn = new Set<string>(viaSsh.map((p) => p.box))
    const shards: BoatPeek['shards'] = []
    // the units and RAM this peek gives its own shards, so two shards are not both told the same free units
    const units = new Map([...this.occ].map(([k, v]) => [k, [...v]]))
    const memUsed = new Map<string, number>()
    // a box start the pool would refuse (today's starts left, less the pending ones and this peek's, at the reserve);
    // the minute's limit passes in a minute, so it is not a refusal
    const st = this.pool.lastStarts
    const pending = this.pool.pendingStarts()
    let newStarts = 0
    // a stopped box already counts toward maxBoxes; a new one adds to it
    let creates = 0
    const noStart = () => !!st && this.d.now() - st.at < 15 * 60_000 && st.day - pending - newStarts <= this.d.cfg.boat.startsReserve
    for (const s of o.suite.boat!.shards) {
      const need = boxUnits(s)
      const fit = sizes.filter((z) => SIZE_UNITS[z] >= need)
      const est = this.eta.estimate(w.key(s))
      const runSec = est ? Math.round(est.p75) : null
      const onSsh = viaSsh.find((p) => p.shard === s)
      if (onSsh) {
        shards.push({ name: s.name, how: 'ssh', box: onSsh.box, startSec: 0, runSec })
        continue
      }
      const sw = sshOn ? this.bestSshWait(o.repo, o.suite, s, w.key(s), env, waitsOn) : null
      if (sw) {
        waitsOn.add(sw.box)
        shards.push({ name: s.name, how: 'wait', box: sw.box, startSec: Math.round(sw.t), runSec: Math.round(sw.runSecs) })
        continue
      }
      const shared = this.d.cfg.boat.packing && boxes.find((b) => b.state === 'busy' && !this.isSlow(b.name) && units.has(b.name) && !this.claims.has(b.name) && fit.includes(b.size) && freeSlot(units.get(b.name)!, s.units) >= 0 && this.memFree(b.name) - (memUsed.get(b.name) ?? 0) >= s.memMb)
      if (shared) {
        const u = units.get(shared.name)!
        const at = freeSlot(u, s.units)
        for (let i = at; i < at + s.units; i++) u[i] = `peek/${s.name}`
        memUsed.set(shared.name, (memUsed.get(shared.name) ?? 0) + s.memMb)
        shards.push({ name: s.name, how: 'shared', box: shared.name, startSec: 0, runSec })
        continue
      }
      const idle = boxes.find((b) => b.state === 'idle' && fit.includes(b.size) && !taken.has(b.name))
      if (idle) {
        taken.add(idle.name)
        shards.push({ name: s.name, how: 'reused', box: idle.name, startSec: 0, runSec })
        continue
      }
      const bw = this.bestWait(env, s, only, fit, w)
      if (bw) {
        shards.push({ name: s.name, how: 'wait', box: bw.box, startSec: Math.round(bw.t), runSec })
        continue
      }
      const cost = Math.round(this.eta.startCost(w.key(s)))
      const stopped = boxes.find((b) => b.state === 'stopped' && !this.pool.resumeHeld(b.name) && fit.includes(b.size) && !taken.has(b.name))
      if (noStart()) shards.push({ name: s.name, how: 'none', box: null, startSec: null, runSec })
      else if (stopped) {
        taken.add(stopped.name)
        newStarts++
        shards.push({ name: s.name, how: 'resume', box: stopped.name, startSec: cost, runSec })
      } else if (this.pool.liveCount() + creates < (poolConfig(this.d.cfg).resource.maxBoxes ?? 0)) {
        newStarts++
        creates++
        shards.push({ name: s.name, how: 'create', box: null, startSec: cost, runSec })
      } else shards.push({ name: s.name, how: 'none', box: null, startSec: null, runSec })
    }
    const n = (st: string) => boxes.filter((b) => b.state === st).length
    return {
      shards,
      pool: { busy: n('busy'), idle: n('idle'), starting: n('resuming') + n('creating'), stopped: n('stopped'), quarantined: n('quarantined'), waiting: this.claims.size },
      budget: this.budgetView(),
    }
  }

  /** Undo picks no shard has started on: units back, boxes back to the state they were taken from. */
  private undoPicks(picks: { box: string; how: Pick['how'] }[]) {
    for (const x of picks) {
      if (x.how === 'shared' || x.how === 'wait') continue
      if (x.how === 'created') this.pool.d.db.deleteBox(x.box)
      else this.pool.setState(x.box, x.how === 'resumed' ? 'stopped' : 'idle')
    }
  }

  /** Give back Boat picks (pack, placeEach) no shard started on: claims, units, then the boxes nothing else holds. */
  private undoPlaced(picks: Pick[], repo: string) {
    for (const p of picks) if (p.wait) this.dropWait(p.wait, repo)
    const mine = picks.filter((p) => !p.wait)
    if (this.d.cfg.boat.packing) for (const p of mine) this.occupy(p.box, p.slot, p.shard.units, null)
    for (const box of new Set(mine.map((p) => p.box))) {
      if (this.occ.has(box)) continue
      const own = mine.find((p) => p.box === box && p.how !== 'shared')
      if (own) this.undoPicks([own])
      else if (this.pool.d.db.box(box)?.state === 'busy') this.pool.release(box, repo)
    }
  }

  /** One box per shard (boat.packing off). */
  private async placeEach(env: string, repo: string, shards: { shard: BoatShard; size: string }[], only: BoxFilter): Promise<{ picks: Pick[] } | { why: string }> {
    const fit = (b: BoxRow) => only.allow(b)
    // enough idle + stopped boxes of each size? (counted before any start is placed)
    const want = new Map<string, number>()
    for (const s of shards) want.set(s.size, (want.get(s.size) ?? 0) + 1)
    const missing: string[] = []
    for (const [size, n] of want) {
      const have = this.pool.boxes().filter((b) => b.env === env && b.size === size && fit(b) && (b.state === 'idle' || (b.state === 'stopped' && !this.pool.resumeHeld(b.name)))).length
      for (let i = have; i < n; i++) missing.push(size)
    }
    // a missing box is created as part of the run (a create takes about 10 s); the start deadline still holds, so a
    // slow create ends the run as not started and the caller runs here
    if (missing.length) this.makeRoom(env, missing)
    const picks: Pick[] = []
    for (const s of shards) {
      const p = await this.pool.place({ env, size: s.size, repo, avoid: this.slowAvoid(env, s.size, only), only })
      if ('none' in p) {
        // undo every pick: nothing was started yet
        this.undoPicks(picks)
        if (missing.length) this.replenish(env, repo, want, only)
        return { why: missing.length ? `Boat: no free box now for ${missing.length} of ${shards.length} shard(s) (${p.none}); creating them for the next ask` : p.none }
      }
      picks.push({ shard: s.shard, box: p.box, size: s.size, slot: 0, how: p.how })
    }
    return { picks }
  }

  /**
   * boat.packing: place shards by units, biggest first. Each takes, in order: free units on a box already running
   * shards (the best fit: the fewest units left over) that has RAM left for it, an idle box, a stopped box (resumed),
   * a new box. A box taken from the pool is the size closest to what the run still has to place (so the rest of the
   * run can share it). A shard's CPUs are its units; its RAM is its memMb, and a box size must hold both (boxUnits).
   */
  private async pack(env: string, repo: string, shards: BoatShard[], only: BoxFilter, wait: WaitCtx | null = null): Promise<{ picks: Pick[] } | { why: string }> {
    const sizes = (this.d.cfg.boat.sizes as string[]).filter((z) => SIZE_UNITS[z]).sort((a, b) => SIZE_UNITS[a] - SIZE_UNITS[b])
    // checked here too, inside serial(): a shard that waited for an ssh host was never checked, and a reload may have
    // changed the sizes since
    const noFit = shards.find((s) => !sizeFor(boxUnits(s), sizes))
    if (noFit) return { why: `Boat: no box size on this machine (boat.sizes) holds ${noFit.name}` }
    const maxCap = SIZE_UNITS[sizes[sizes.length - 1]]
    // units are claimed in this.occ as each pick is made (a pending holder), so no other run's leave() can hand a box
    // back to the pool while place() awaits; the undo frees them
    const pending = `pending-${++this.packs}`
    const claimed: { box: string; slot: number; units: number }[] = []
    const claim = (box: string, slot: number, units: number, name: string, memMb: number) => {
      this.occupy(box, slot, units, `${pending}/${name}`, memMb)
      claimed.push({ box, slot, units })
    }
    const unitsOf = (box: string) => this.occ.get(box) ?? new Array<string | null>(SIZE_UNITS[this.pool.d.db.box(box)!.size] ?? 1).fill(null)
    const failLimit = poolConfig(this.d.cfg).cfg.infraFailLimit
    const picks: Pick[] = []
    // what the run still has to place, in units of box: its CPU units or its RAM (4 GB a unit), whichever is more
    let cpuLeft = shards.reduce((n, s) => n + s.units, 0)
    let memLeft = shards.reduce((n, s) => n + s.memMb, 0)
    const left = () => Math.max(cpuLeft, Math.ceil(memLeft / UNIT_MEM_MB))
    for (const s of [...shards].sort((a, b) => boxUnits(b) - boxUnits(a) || b.units - a.units)) {
      const u = s.units
      const need = boxUnits(s)
      // 1. units free on a box in use (other runs' boxes, or one this run took already)
      let best: { box: string; slot: number; spare: number; spareMem: number } | null = null
      for (const b of this.pool.boxes()) {
        if (b.env !== env || !this.occ.has(b.name)) continue
        if (!only.allow(b) && !picks.some((x) => x.box === b.name)) continue
        if (!['busy', 'resuming', 'creating'].includes(b.state)) continue
        // a box with a claim on it: its next free units are the claim's
        if (this.claims.has(b.name)) continue
        // a box failing for one shard gets no new ones (it is quarantined when its last shard ends); nor one a failure
        // short of it for this repo (#100)
        if (b.infraFails >= Math.max(1, failLimit - 1) || this.repoFails(b.name, repo) >= Math.max(1, failLimit - 1)) continue
        // a slow box gets new shards only as the last choice (step 2)
        if (this.isSlow(b.name)) continue
        const units = unitsOf(b.name)
        const slot = freeSlot(units, u)
        if (slot < 0 || this.memFree(b.name) < s.memMb) continue
        // best fit: the fewest units left over, then the least RAM left over
        const spare = units.filter((x) => x === null).length - u
        const spareMem = this.memFree(b.name) - s.memMb
        if (!best || spare < best.spare || (spare === best.spare && spareMem < best.spareMem)) best = { box: b.name, slot, spare, spareMem }
      }
      if (best) {
        claim(best.box, best.slot, u, s.name, s.memMb)
        const taken = picks.find((x) => x.box === best!.box)
        picks.push({ shard: s, box: best.box, size: this.pool.d.db.box(best.box)!.size, slot: best.slot, how: taken && taken.how !== 'wait' ? taken.how : 'shared' })
        cpuLeft -= u
        memLeft -= s.memMb
        continue
      }
      // 2. a box from the pool: idle, else stopped, else new; sizes nearest the units still to place come first
      const target = Math.max(need, Math.min(left(), maxCap))
      const pref = sizes.filter((z) => SIZE_UNITS[z] >= need).sort((a, b) => {
        const ka = SIZE_UNITS[a] >= target ? SIZE_UNITS[a] - target : 100 + target - SIZE_UNITS[a]
        const kb = SIZE_UNITS[b] >= target ? SIZE_UNITS[b] - target : 100 + target - SIZE_UNITS[b]
        return ka - kb
      })
      const free = (size: string, state: string) => this.pool.boxes().filter((b) => b.env === env && b.size === size && b.state === state && !(state === 'stopped' && this.pool.resumeHeld(b.name)) && only.allow(b) && !this.occ.has(b.name))
      let size = pref[0]
      let avoid: string[] = []
      // a box that is not slow first (idle, then stopped: a resume beats a slow box), then a slow one
      const hide = (z: string, ok: BoxRow[]) => {
        const keep = new Set(ok.map((b) => b.name))
        return this.pool.boxes().filter((b) => b.size === z && !keep.has(b.name)).map((b) => b.name)
      }
      // when the pick is a resume the budget may refuse: the slow idle box to take then
      let slowIdle: { size: string; avoid: string[] } | null = null
      found: for (const tier of ['normal', 'any'])
        for (const state of ['idle', 'stopped'])
          for (const z of pref) {
            const ok = free(z, state).filter((b) => tier === 'any' || !this.isSlow(b.name))
            if (!ok.length) continue
            size = z
            // steer place() to those boxes: hide the others of the size
            avoid = hide(z, ok)
            if (tier === 'normal' && state === 'stopped') {
              const zi = pref.find((x) => free(x, 'idle').length)
              if (zi) slowIdle = { size: zi, avoid: hide(zi, free(zi, 'idle')) }
            }
            break found
          }
      // 3. no idle box (that is not slow): wait for a busy one about to free, when that is no slower than a box start
      if (wait && !pref.some((z) => free(z, 'idle').some((b) => !this.isSlow(b.name)))) {
        const w = this.waitPlan(env, s, only, pref, wait)
        if (w) {
          picks.push({ shard: s, box: w.box, size: this.pool.d.db.box(w.box)!.size, slot: -1, how: 'wait', wait: w })
          cpuLeft -= u
          memLeft -= s.memMb
          continue
        }
      }
      if (!avoid.length && !free(size, 'idle').length && !free(size, 'stopped').length) {
        avoid = this.pool.boxes().filter((b) => b.size === size).map((b) => b.name)
        this.makeRoom(env, [size])
      }
      let p = await this.pool.place({ env, size, repo, avoid, only })
      if ('none' in p && slowIdle) {
        // no start for the resume: the slow idle box is better than no box
        size = slowIdle.size
        p = await this.pool.place({ env, size, repo, avoid: slowIdle.avoid, only })
      }
      if ('none' in p) {
        for (const x of picks) if (x.wait) this.dropWait(x.wait, repo)
        for (const c of claimed) this.occupy(c.box, c.slot, c.units, null)
        this.undoPicks(picks.filter((x, i) => picks.findIndex((y) => y.box === x.box) === i))
        // a shared box whose own shards all left while place() awaited (our claim kept leave() from releasing it):
        // nothing holds it now, so it goes back to the pool here
        for (const x of picks) if (x.how === 'shared' && !this.occ.has(x.box) && this.pool.d.db.box(x.box)?.state === 'busy') this.pool.release(x.box, repo)
        return { why: `Boat: no box now for shard ${s.name} (${u} unit(s)): ${p.none}` }
      }
      claim(p.box, 0, u, s.name, s.memMb)
      picks.push({ shard: s, box: p.box, size, slot: 0, how: p.how })
      cpuLeft -= u
      memLeft -= s.memMb
    }
    // back in the shards' own order
    return { picks: shards.map((s) => picks.find((x) => x.shard === s)!) }
  }

  /**
   * Create the boxes an ask missed, so each size has as many free (idle, stopped or creating) boxes as the suite
   * wants; they wait idle for the next ask. At maxBoxes it deletes the least-recently-used free box of another
   * environment or size (stopped before idle) to make room.
   */
  private replenish(env: string, repo: string, want: Map<string, number>, only?: BoxFilter) {
    // a pool box made in the last half minute is not fit until the next gate check lists its version: count it free
    const fit = (b: BoxRow) => (only ? only.allow(b) || (b.pubRepo === only.repo && b.envVersion == null) : !b.pubRepo)
    const free = (size: string, states: string[]) => this.pool.boxes().filter((b) => b.env === env && b.size === size && fit(b) && states.includes(b.state)).length
    for (const [size, n] of want) {
      for (let i = free(size, ['idle', 'stopped', 'creating']); i < n; i++) {
        this.track(
          this.serial(async () => {
            // the daemon is stopping: no box starts
            if (this.stopping) return
            // another ask may have queued the same creates, or boxes freed up: only fill what is still missing
            if (free(size, ['idle', 'stopped', 'creating']) >= n) return
            if (!this.makeRoom(env, [size])) return void this.d.log(`replenish ${env} ${size}: at maxBoxes (${poolConfig(this.d.cfg).resource.maxBoxes ?? 0}) and every other box is busy`)
            // skip the free boxes it has, so place() creates a new one
            const avoid = this.pool.boxes().filter((b) => b.env === env && b.size === size).map((b) => b.name)
            const p = await this.pool.place({ env, size, repo, avoid, ...(only ? { only } : {}) })
            if ('none' in p) return void this.d.log(`replenish ${env} ${size}: ${p.none}`)
            if (p.how !== 'created') {
              this.pool.setState(p.box, p.how === 'resumed' ? 'stopped' : 'idle')
              return
            }
            if (this.stopping) return void this.undoPicks([p])
            this.track(this.pool.start(p.box).then(() => this.pool.release(p.box, repo), (e) => this.d.log(`replenish ${p.box}: ${(e as Error).message}`)))
          }),
        )
      }
    }
  }

  /** Room for `sizes.length` new boxes of `env`: at maxBoxes, delete the least-recently-used free boxes of another
   *  env or size (stopped before idle). False when there is still not enough room (every other box is busy). */
  private makeRoom(env: string, sizes: string[]): boolean {
    const max = poolConfig(this.d.cfg).resource.maxBoxes ?? 0
    const rank = (s: string) => (s === 'stopped' ? 0 : 1)
    this.pool.trimQuarantined(sizes.length)
    // quarantined boxes do not count (BoatPool.liveCount): another box takes the place of one
    while (this.pool.liveCount() + sizes.length > max) {
      const victim = this.pool
        .boxes()
        // a held box is not free: Boat may still be starting it (BoatPool.evict); an ssh host is never deleted
        .filter((b) => (b.state === 'idle' || (b.state === 'stopped' && !this.pool.resumeHeld(b.name))) && !this.pool.isFixed(b) && !this.pool.isKept(b) && !(b.env === env && sizes.includes(b.size)))
        .sort((x, y) => rank(x.state) - rank(y.state) || x.lastUsed - y.lastUsed)[0]
      if (!victim || !this.pool.evict(victim.name, `make room for ${env} ${sizes.join(', ')} box(es)`)) return false
    }
    return true
  }

  private emit(run: Run, e: RunEvent) {
    if (run.done) return
    run.events.push(e)
    if (e.t === 'log') {
      // replay keeps the newest ~MAX_REPLAY bytes of output (the run's log file has all of it)
      run.logBytes += e.data.length
      while (run.logBytes > MAX_REPLAY) {
        const i = run.events.findIndex((x) => x.t === 'log')
        if (i < 0) break
        run.logBytes -= (run.events[i] as { data: string }).data.length
        run.events.splice(i, 1)
      }
    }
    if (e.t === 'log') {
      try {
        appendFileSync(run.logFile, e.data.replace(/^/gm, `[${e.shard}] `).replace(/\[[^\]]+\] $/, ''))
      } catch {}
    }
    for (const fn of run.subs) fn(e)
  }

  private async execute(run: Run, o: { repo: string; cfg: RepoConfig; suite: Suite; args: string[]; env?: Record<string, string> }) {
    try {
      await this.executeRun(run, o)
    } catch (e) {
      // a bug or a disk error: the run must still end and its boxes go back
      this.d.log(`run ${run.id}: ${(e as Error).stack ?? e}`)
      for (const s of run.shards) {
        s.stop ??= 'test-broker error'
        this.dropStealMove(run, s, 'test-broker error')
        if (!s.ac.signal.aborted) s.ac.abort()
        this.leave(s, o.repo, false)
      }
      if (!run.done) {
        this.finish(run, 2, `  test-broker error: ${(e as Error).message}\n\nRESULT: FAIL`, false)
        this.endUsage(run, 2, 'error', null)
      }
    }
  }

  private async executeRun(run: Run, o: { repo: string; cfg: RepoConfig; suite: Suite; args: string[]; env?: Record<string, string> }) {
    const cfg = run.cfg.boat
    const sb = o.suite.boat!
    const dir = join(this.d.stateDir, 'runs', run.id)
    mkdirSync(dir, { recursive: true })
    const abortAll = (why: string) => {
      for (const s of run.shards) {
        s.cut = !s.stop
        s.stop ??= why
        this.dropStealMove(run, s, why)
        if (!s.ac.signal.aborted) {
          s.why = why
          s.ac.abort()
        }
      }
    }
    let notStarted = false
    let deadline!: () => void
    const missed = new Promise<'missed'>((resolve) => (deadline = () => resolve('missed')))
    let notStartWhy = `not every shard was running within ${cfg.startDeadlineSec}s`
    run.notStart = (why: string) => {
      if (notStarted || run.done) return
      notStarted = true
      notStartWhy = why
      this.emit(run, { t: 'state', state: 'start-deadline', message: why })
      abortAll(why)
      deadline()
    }
    // the deadline covers placing and starting the boxes, and is held while a box hydrates; uploads (a seed can be
    // 100 MB) have their own limit. A shard that waited for a box has its own, from when it got the box (waitForBox)
    // a shard placed again (its box did not start) has its own deadline, from then
    this.startDeadline(run, cfg.startDeadlineSec, () => run.shards.filter((s) => !(s.ready || s.wait || s.waitedSecs != null || s.moves > 0)),
      () => run.notStart!(`not every shard was running within ${cfg.startDeadlineSec}s (plus any wait for a box to hydrate)`))
    // a shard's wait for a box does not come out of the suite's maxSec
    // (nor does the wait of a shard placed again: startAgain moves run.maxEnd on)
    const waitMax = Math.max(0, ...run.shards.map((s) => (s.wait ? s.wait.limitSec + cfg.startDeadlineSec : 0)))
    run.maxEnd = Date.now() + (sb.maxSec + waitMax) * 1000
    const overMax = () => {
      if (run.done) return
      const left = run.maxEnd - Date.now()
      if (left <= 0) return abortAll(`over the suite's maxSec (${sb.maxSec}s${run.givenBackSecs ? `, plus ${run.givenBackSecs}s given back for the time on a faulted box` : ''})`)
      const t = setTimeout(overMax, left)
      t.unref?.()
      run.timers.push(t)
    }
    run.timers.push(setTimeout(overMax, (sb.maxSec + waitMax) * 1000))
    for (const t of run.timers) t.unref?.()
    // the snapshot and the box starts go on together
    const snap = (async () => {
      const s = await buildSnapshot(o.cfg.root, { maxFileMb: MAX_SNAPSHOT_FILE_MB })
      run.tree = { head: s.head, commit: s.commit, dirty: s.dirty }
      this.record(() => this.d.usage!.setGit(run.id, { tree: s.tree }))
      const base = await this.d.baseOf(o.cfg.root)
      const branch = await defaultBranch(o.cfg.root).catch(() => null)
      // the privacy check of the extra repos guards code shipped to Boat only: asked when a shard is on Boat now (as
      // before #72); a shard that moves to Boat later is checked before its extras ship (extraPrivate)
      const boatNow = this.boatOn && run.shards.some((x) => !this.isSsh(x.box))
      const extras = await this.extras(o.cfg.root, s.commit, o.cfg.boat!.extraRepos, boatNow)
      // the commit is the base: the seed brings it (cached), and no snapshot bundle is needed
      if (base === s.commit) return { sha: s.commit, base, bundle: null as string | null, branch, extras, dirty: s.dirty }
      // no base at all: the bundle holds the commit's whole history, so the box still needs no GitHub
      const file = join(dir, 'snapshot.bundle')
      await snapshotBundle(o.cfg.root, s.commit, base, file, join(dir, 'bundle-repo'))
      return { sha: s.commit, base, bundle: file as string | null, branch, extras, dirty: s.dirty }
    })()
    snap.catch(() => {})
    const all = Promise.all(run.shards.map((s) => this.shard(run, s, { ...o, maxSec: sb.maxSec }, snap, sb.silentSec ?? cfg.silentSec)))
    // a missed start deadline answers the caller now: a box start (resume) can't be interrupted and may take minutes
    // to fail; the shards clean up (release their boxes) in the background
    const first = await Promise.race([all, missed])
    for (const t of run.timers) clearTimeout(t)
    if (first === 'missed') {
      this.finish(run, 3, `  not started: ${notStartWhy}\n\nRESULT: FAIL`, true)
      this.endUsage(run, 3, 'not started', null)
      // the answer is out: no shard waits on an artifacts fetch no one will see
      for (const s of run.shards) s.fetch.abort()
      await all
      rmSync(dir, { recursive: true, force: true })
      return
    }
    const sum = summarize(first)
    const head = [...(run.tree ? [treeLine(run.tree)] : []), ...(o.cfg.boat!.passEnv.length ? [envLine(o.cfg.boat!.passEnv, o.env ?? {})] : [])]
    // no test failed: every shard that did not pass lost its box to Boat or a lost connection (#26). Not a FAIL of the
    // code: the run ends as not started (exit 3), so the client asks again and runs it (here, or on Boat)
    const failed = first.filter((r) => r.code !== 0)
    const infraOnly = !notStarted && failed.length > 0 && failed.every((r) => r.infra)
    if (infraOnly) {
      const text = sum.text.replace(/RESULT: FAIL$/, 'RESULT: FAIL (no test failed: Boat or box faults only; ask again)')
      this.d.log(`run ${run.id}: Boat or box faults only (${failed.map((r) => r.name).join(', ')}): ends as not started`)
      this.finish(run, 3, [...head, text].join('\n'), true)
      this.endUsage(run, 3, 'infra', first)
    } else {
      this.finish(run, notStarted ? 3 : sum.pass ? 0 : 1, [...head, sum.text].join('\n'), notStarted)
      this.endUsage(run, notStarted ? 3 : sum.pass ? 0 : 1, notStarted ? 'not started' : 'done', first)
    }
    rmSync(dir, { recursive: true, force: true })
  }

  /** a shard as runs.db stores it; `r` (its result) once it ended */
  private usageShard(s: ShardRun, r: ShardResult | null): UsageShard {
    return {
      name: s.shard.name, box: s.box, size: s.size, slot: s.slot, how: s.how, units: s.shard.units, memMb: s.shard.memMb,
      secs: r ? r.secs : null, code: r ? r.code : null, started: s.started, ...(r ? parseResources(r.log) : {}),
      argsKey: s.etaKey.argsKey, ...(s.waitedSecs != null ? { waitSecs: s.waitedSecs } : {}), ...(s.waitGaveUp ? { waitGaveUp: true } : {}),
      ...(r && s.started ? { log: summary(s.sum) } : {}),
      ...(s.steal != null ? { steal: s.steal } : {}), ...(s.rerun ? { rerun: s.rerun } : {}),
      // by the size: the row of a host taken out of the config may be gone by now
      ...(s.size === SSH_SIZE ? { kind: 'ssh' as const, host: sshHostName(s.box)! } : {}),
    }
  }
  /** the run's cost: each shard that started, its CPUs for its seconds (a shard that never started costs its box's up
   *  time only, which the box events record) */
  private endUsage(run: Run, code: number, how: string, results: ShardResult[] | null) {
    // the time estimates learn from every shard that passed (runs.db or not)
    run.shards.forEach((s, i) => {
      const r = results?.[i]
      // each ssh host has its own times (#82): Boat's estimates and start costs learn from Boat only (#42)
      if (r?.code !== 0 || !s.started) return
      // by the shard's size: the row of a host taken out of the config may be gone by now
      if (s.size !== SSH_SIZE) this.eta.add(s.etaKey, r.secs, s.how)
      else if (run.startedAt > (this.flags.scoreFrom(s.box) ?? 0)) this.sshEtaOf(s.box).add(s.etaKey, r.secs, s.how)
    })
    this.record(() => {
      const now = this.d.now()
      const shards = run.shards.map((s, i) => this.usageShard(s, results?.[i] ?? (s.started ? ({ secs: Math.round((now - s.t0) / 1000), code: null, log: s.log } as ShardResult) : null)))
      const ran = shards.filter((x) => x.started && x.secs != null)
      this.d.usage!.endRun(run.id, {
        endedAt: now, exitCode: code, endedHow: this.stopping ? 'daemon restart' : how, shards, whereRan: this.whereRan(run),
        cpuMin: ran.reduce((n, x) => n + (x.units * 2 * x.secs!) / 60, 0),
        // an ssh host costs no Boat plan hours (#42)
        planHours: ran.reduce((n, x) => n + (x.kind === 'ssh' ? 0 : shardPlanHours(x.units, x.secs!)), 0),
      })
    })
  }
  /** usage accounting is best effort: a runs.db error never fails a run */
  private record(fn: () => void) {
    if (!this.d.usage) return
    try {
      fn()
    } catch (e) {
      this.d.log(`usage: ${(e as Error).message}`)
    }
  }
  /** a `boat limits` snapshot into runs.db (the plan's hours left: the daily target and a check on our accounting) */
  private async snapPlan() {
    if (!this.d.usage || !this.d.boat.plan) return
    try {
      const p = await this.d.boat.plan()
      this.record(() => this.d.usage!.plan({ t: this.d.now(), ...p }))
    } catch (e) {
      this.d.log(`usage: plan snapshot: ${(e as Error).message.slice(0, 200)}`)
    }
  }

  private finish(run: Run, code: number, receipt: string, notStarted: boolean) {
    this.emit(run, { t: 'done', code, receipt, ...(notStarted ? { notStarted: true } : {}) })
    run.done = true
    run.doneAt = this.d.now()
    run.subs.clear()
    this.d.log(`run ${run.id}: done, exit ${code}${notStarted ? ' (not started in time)' : ''}`)
    this.prune()
  }

  private tidyAt = 0
  /** a pass is running: the next one waits for its turn (two passes would compress one file twice) */
  private tidying = false
  /** files a seed upload reads now (pruneSeeds keeps them) */
  private seedUse = new Map<string, number>()

  /**
   * The state dir's disk use (at most every TIDY_EVERY_MS): run logs and artifacts compressed after
   * compressAfterHours and deleted after keepDays; seeds cut to the newest few per repo. Async, in small steps.
   */
  private async tidy(force = false) {
    const now = this.d.now()
    if (this.tidying || (!force && now - this.tidyAt < TIDY_EVERY_MS)) return
    this.tidying = true
    this.tidyAt = now
    try {
      await this.tidyPass(now)
    } finally {
      this.tidying = false
    }
  }
  private async tidyPass(now: number) {
    const live = new Set([...this.runs.values()].filter((r) => !r.done).map((r) => r.id))
    const r = await tidyRuns(join(this.d.stateDir, 'runs'), { now, keepDays: this.d.cfg.keepDays, compressAfterMs: this.d.cfg.compressAfterHours * 3_600_000, live })
    for (const e of r.errors.slice(0, 3)) this.d.log(`tidy: ${e}`)
    const seeds = await pruneSeeds(join(this.d.stateDir, 'seeds'), { now, inUse: (f) => this.seedUse.has(f) })
    if (r.compressed || r.deleted || seeds.length) this.d.log(`tidy: ${r.compressed} compressed, ${r.deleted} deleted in runs/; ${seeds.length} seed file(s) removed`)
  }

  /** a done run's log, from its file (compressed or not): `test-broker logs` after the run left memory */
  readLog(id: string): string | null {
    try {
      return readRunLog(join(this.d.stateDir, 'runs'), id)
    } catch (e) {
      this.d.log(`logs ${id}: ${(e as Error).message}`)
      return null
    }
  }

  /**
   * A failed shard: bring the repo's artifacts back from the box into runs/<run>.artifacts/<shard>/ (the next run on the
   * box would wipe them). Best effort: a failure here is a note in the shard's log, never a different result.
   */
  private async fetchArtifacts(run: Run, s: ShardRun, id: string, cfg: RepoConfig) {
    const paths = cfg.boat?.artifacts ?? []
    // a run that already answered (start deadline) has no one to tell; a cancel does not wait
    if (!paths.length || run.done || s.fetch.signal.aborted) return
    const signal = s.fetch.signal
    const note = (m: string) => {
      const line = `test-broker: artifacts: ${m}\n`
      s.log = (s.log + line).slice(-LOG_TAIL)
      this.emit(run, { t: 'log', shard: s.shard.name, data: line })
    }
    const top = join(this.d.stateDir, 'runs', `${run.id}.artifacts`)
    const dest = join(top, s.shard.name)
    const tgz = join(top, `${s.shard.name}.tgz`)
    try {
      const r = await this.d.boat.exec(id, artifactsCommand(s.slot, run.repo, paths), { timeoutSec: 60, signal })
      if (r.code === 3) return note(`none of ${paths.join(', ')} exist on the box`)
      const size = Number(r.out.trim().split('\n').pop())
      if (r.code !== 0 || !Number.isFinite(size)) return note(`tar failed (${r.code}): ${r.out.trim().slice(-200)}`)
      const max = run.cfg.boat.artifactsMaxMb
      if (size > max * 1048576) return note(`skipped: ${(size / 1048576).toFixed(0)} MB is over artifactsMaxMb (${max})`)
      if (signal.aborted) return
      mkdirSync(top, { recursive: true, mode: 0o700 })
      await this.d.boat.download(id, `${slotDir(s.slot)}/artifacts.tgz`, tgz)
      if (!existsSync(tgz) || statSync(tgz).size === 0) return note('download produced no file')
      // the compressed cap says little about a log of repeated lines: check what it unpacks to first
      const list = await execFileP('tar', ['tzvf', tgz], { timeout: 120_000, signal, maxBuffer: 256 << 20 })
      const bytes = list.stdout.split('\n').reduce((n, l) => n + (Number(l.trim().split(/\s+/)[2]) || 0), 0)
      const maxUnpacked = max * 10 * 1048576
      if (bytes > maxUnpacked) return note(`skipped: it unpacks to ${(bytes / 1048576).toFixed(0)} MB, over 10 × artifactsMaxMb`)
      mkdirSync(dest, { recursive: true, mode: 0o700 })
      await execFileP('tar', ['xzf', tgz, '-C', dest, '--no-same-owner'], { timeout: 120_000, signal })
      // a read-only dir from the archive would block the prune later
      await execFileP('chmod', ['-R', 'u+rwX', dest], { timeout: 60_000 }).catch(() => {})
      s.artifacts = dest
      note(dest)
    } catch (e) {
      if (!signal.aborted) note(`failed: ${(e as Error).message}`)
    } finally {
      rmSync(tgz, { force: true })
    }
  }

  private seeds = new Map<string, Promise<string>>()

  /**
   * Give the box's clone the run's base: probe it, then upload a seed bundle (`refs/cib/seed` = base) of what it lacks.
   * The whole history when the box has no (full) clone or none of its tips is known here; else the part after them.
   * A whole-history seed is cached in the state dir per base. True when a seed was uploaded.
   */
  private async seed(run: Run, id: string, slot: number, o: { repo: string; cfg: RepoConfig }, base: string, signal: AbortSignal): Promise<boolean> {
    const pr = await this.d.boat.exec(id, seedProbeCommand(o.repo, base), { timeoutSec: 60 })
    const line = pr.out.trim().split('\n').pop() ?? ''
    if (pr.code !== 0) throw new Error(`seed probe exited ${pr.code}: ${line.slice(-200)}`)
    if (line === 'has') return false
    let file: string
    let tips: string[] = []
    try {
      tips = line.startsWith('need ') ? await knownCommits(o.cfg.root, line.slice(5).trim().split(/\s+/)) : []
      if (tips.length) {
        file = join(this.d.stateDir, 'runs', run.id, `seed-${id}-${slot}.bundle`)
        await refBundle(o.cfg.root, 'refs/cib/seed', base, tips, file, join(this.d.stateDir, 'runs', run.id, `seed-${id}-${slot}-repo`))
      } else {
        // shards of one run share a build in flight; the file itself is the cache (fullSeed checks it is there)
        const key = `${o.repo}@${base}`
        let p = this.seeds.get(key)
        if (!p) {
          p = this.fullSeed(o.repo, o.cfg.root, base)
          this.seeds.set(key, p)
          p.finally(() => this.seeds.delete(key)).catch(() => {})
        }
        file = await p
      }
    } catch (e) {
      throw new LocalSeedError((e as Error).message)
    }
    this.seedUse.set(file, (this.seedUse.get(file) ?? 0) + 1)
    try {
      await this.d.boat.scp(file, id, `${slotDir(slot)}/seed.bundle`, { timeoutSec: SEED_UPLOAD_SEC, signal })
    } finally {
      const n = (this.seedUse.get(file) ?? 1) - 1
      if (n > 0) this.seedUse.set(file, n)
      else this.seedUse.delete(file)
    }
    if (tips.length) rmSync(file, { force: true })
    return true
  }

  /** Each extra repo's commit for this run (a sha, or read from a JSON file in the commit under test) and its bundle. */
  private async extras(root: string, commit: string, list: ExtraRepo[], check: boolean): Promise<Extra[]> {
    const out: Extra[] = []
    for (const x of list) {
      let sha: unknown
      if ('sha' in x.ref) sha = x.ref.sha
      else {
        const where = `extra repo ${x.name}: ${x.ref.file}#${x.ref.key.join('.')}`
        let doc: unknown
        try {
          doc = JSON.parse(await git(root, ['show', `${commit}:${x.ref.file}`]))
        } catch (e) {
          throw new Error(`${where}: cannot read it in the commit (${(e as Error).message.split('\n')[0]})`)
        }
        sha = x.ref.key.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), doc)
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${where}: not a 40-hex commit sha`)
      }
      const key = `${x.repo}@${sha}`
      let p = this.extraBuilds.get(key)
      if (!p) {
        p = this.extraBundle(x.repo, sha as string, check)
        this.extraBuilds.set(key, p)
        p.finally(() => this.extraBuilds.delete(key)).catch(() => {})
      }
      const file = await p
      // a build in flight for an ssh run was not checked: checked now
      if (check) await this.extraPrivate(x.repo, file)
      out.push({ name: x.name, repo: x.repo, sha: sha as string, file })
    }
    return out
  }

  private extraBuilds = new Map<string, Promise<string>>()

  /**
   * `state/extra/<owner__name>-<sha12>.bundle`: the commit's whole history (`refs/cib/extra`). The commit is fetched
   * once into a bare cache repo here, over gh's own login (a credential helper: no token in argv or on disk). Only a
   * private repo is shipped to Boat: `check` (a shard on Boat) asks before the fetch. Built with no check (every shard
   * on ssh hosts, #72): `<bundle>.unchecked` says so, and extraPrivate asks before it goes to Boat. Bundles unused for
   * 7 days are removed when a new one is built.
   */
  private async extraBundle(repo: string, sha: string, check: boolean): Promise<string> {
    const dir = join(this.d.stateDir, 'extra')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `${repoDir(repo)}-${sha.slice(0, 12)}.bundle`)
    if (existsSync(file)) {
      utimesSync(file, new Date(), new Date())
      return file
    }
    if (check) {
      await this.privateOrThrow(repo)
      rmSync(`${file}.unchecked`, { force: true })
    } else writeFileSync(`${file}.unchecked`, '')
    const bare = join(dir, `${repoDir(repo)}.git`)
    if (!existsSync(join(bare, 'HEAD'))) {
      mkdirSync(bare, { recursive: true })
      await git(bare, ['init', '-q', '--bare'])
    }
    if (!(await git(bare, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false))) {
      await execFileP('git', ['-C', bare, '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'fetch', '--quiet', '--no-tags', this.d.extraUrl(repo), `${sha}:refs/cib/extra`], {
        timeout: 600_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }).catch((e) => {
        throw new Error(`extra repo ${repo}: fetch of ${sha.slice(0, 12)} failed: ${String((e as Error).message).split('\n').slice(-2).join(' ').slice(0, 300)}`)
      })
    }
    await git(bare, ['update-ref', 'refs/cib/extra', sha])
    const tmp = `${file}.tmp`
    await git(bare, ['bundle', 'create', '--quiet', tmp, 'refs/cib/extra'])
    renameSync(tmp, file)
    const now = this.d.now()
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (p !== file && f.endsWith('.bundle') && now - statSync(p).mtimeMs > 7 * 86_400_000) {
        rmSync(p, { force: true })
        rmSync(`${p}.unchecked`, { force: true })
      }
    }
    return file
  }

  /** an extra repo GitHub calls private, or the error that keeps it off Boat */
  private async privateOrThrow(repo: string) {
    let priv: boolean
    try {
      priv = await this.d.isPrivate(repo)
    } catch (e) {
      throw new Error(`extra repo ${repo}: cannot tell if it is private (${(e as Error).message})`)
    }
    if (!priv) throw new Error(`extra repo ${repo} is not private: test-broker ships only private repos to Boat`)
  }

  /** before an extra repo's bundle goes to Boat: one built with no check (for ssh hosts, #72) is checked now, once */
  private async extraPrivate(repo: string, file: string) {
    if (!existsSync(`${file}.unchecked`)) return
    await this.privateOrThrow(repo)
    rmSync(`${file}.unchecked`, { force: true })
  }

  /** Send an extra repo's bundle unless the box already holds that commit's (`~/cib/extra/<name>.sha`). */
  private async shipExtra(id: string, x: Extra, slot: number, signal: AbortSignal) {
    const at = `"$HOME/cib/extra/${x.name}`
    const pr = await this.d.boat.exec(id, `cat ${at}.sha" 2>/dev/null; true`, { timeoutSec: 60 })
    if (pr.out.trim() === x.sha) return
    // a part file per slot: two slots of one box may ship the same repo at once; each mv is whole
    await this.d.boat.scp(x.file, id, `${EXTRA_DIR}/${x.name}.bundle.part${slot}`, { timeoutSec: SEED_UPLOAD_SEC, signal })
    const mv = await this.d.boat.exec(id, `mv -f ${at}.bundle.part${slot}" ${at}.bundle" && echo ${x.sha} > ${at}.sha"`, { timeoutSec: 60 })
    if (mv.code !== 0) throw new Error(`extra repo ${x.name}: moving its bundle in place exited ${mv.code}`)
  }

  /** `state/seeds/<owner__name>-<base12>.bundle`: the base's whole history, one file per base. Only the newest few per
   *  repo are kept (pruneSeeds, when a new one is built and in tidy). */
  private async fullSeed(repo: string, root: string, base: string): Promise<string> {
    const dir = join(this.d.stateDir, 'seeds')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `${repoDir(repo)}-${base.slice(0, 12)}.bundle`)
    if (existsSync(file)) {
      utimesSync(file, new Date(), new Date())
      return file
    }
    const tmp = `${file}.tmp`
    await refBundle(root, 'refs/cib/seed', base, [], tmp, `${file}.repo`)
    renameSync(tmp, file)
    this.track(pruneSeeds(dir, { now: this.d.now(), inUse: (f) => f === file || this.seedUse.has(f) }).catch((e) => this.d.log(`seeds: ${(e as Error).message}`)))
    return file
  }

  /**
   * A shard on its box; when the box fails under it (s.boxFault: an I/O error in its output, or an infra exit code of
   * the repo), once more on another box. The receipt says why.
   */
  private async shard(run: Run, s: ShardRun, o: { repo: string; cfg: RepoConfig; args: string[]; env?: Record<string, string>; maxSec: number }, snap: Promise<{ sha: string; base: string | null; bundle: string | null; branch: string | null; extras: Extra[]; dirty: boolean }>, silentSec: number): Promise<ShardResult> {
    let first = await this.shardOn(run, s, o, snap, silentSec)
    // its box did not start: placed again, and the try there is its first (#31)
    let startNote: string | null = null
    if (s.startFault) {
      const moved = await this.startAgain(run, s, o, first)
      if (typeof moved !== 'string') return moved
      startNote = moved
      first = await this.shardOn(run, s, o, snap, silentSec)
    }
    const fault = s.boxFault
    if (!fault) return startNote && first.code === 0 && !first.reason ? { ...first, reason: startNote } : first
    const hung = s.hung
    if (s.ac.signal.aborted) {
      // a hang, or a stop for CPU steal, is a killed shard that runs again: a new signal for the new box (a cancel or a
      // run-wide kill sets s.stop, here or later, and ends it)
      if (!(hung || s.stealMove) || s.stop) return first
      s.ac = new AbortController()
      s.why = null
      s.hung = false
      // the hung try's files stay on disk; the result names only the rerun's
      s.artifacts = null
    }
    const from = s.box
    const name = s.shard.name
    const tried: ShardRerun = {
      box: from, how: s.how, secs: first.secs ?? null, reason: fault, ...(s.steal != null ? { steal: s.steal } : {}),
      ...(this.isSsh(from) ? { kind: 'ssh' as const, host: sshHostName(from)! } : {}),
    }
    const why = await this.moveShard(run, s, o, from)
    if (why) {
      // a cancel or a run-wide kill while it was placed again says nothing about the box
      if (hung && !s.stop) this.pool.charge(from, `no output for ${silentSec}s (a hang)`)
      return { ...first, reason: `box fault on ${from}: ${fault}; no other box to run it again (${why}): run it again` }
    }
    // its time on the faulted box does not come out of the suite's maxSec (#94): the rerun gets that time back. The
    // deadline is the run's: two reruns at once get the larger time back, not the sum
    const back = Math.max(0, first.secs ?? 0)
    if (back > run.givenBackSecs) {
      run.maxEnd += (back - run.givenBackSecs) * 1000
      run.givenBackSecs = back
    }
    const say = `box fault on ${from} (${fault}); running the shard again on ${s.box}${back ? ` (its ${back}s on ${from} do not count toward the suite's maxSec)` : ''}`
    this.d.log(`run ${run.id}: ${name}: ${say}`)
    this.emit(run, { t: 'state', shard: name, state: 'retrying', message: say })
    s.log += `\ntest-broker: ${say}\n`
    this.emit(run, { t: 'log', shard: name, data: `test-broker: ${say}\n` })
    s.boxFault = null
    s.notReady = false
    s.rerun = tried
    const second = await this.shardOn(run, s, o, snap, silentSec)
    if (hung) this.hangVerdict(run, from, name, silentSec, second.code !== null && !s.boxFault, !!s.boxFault && s.hung)
    if (s.boxFault) return { ...second, reason: `box fault on ${from} (${fault}), and again on ${s.box} (${s.boxFault})${second.infra ? '' : ': it may be the tests, not the boxes'}` }
    return second.code === 0 ? { ...second, reason: `ran again on ${s.box} after a box fault on ${from}: ${fault}` } : second
  }

  /**
   * The shard's box did not start (#31): place the shard again (an idle or stopped box, a wait for a busy one, or a
   * new box; never a box that did not start for this run), with its own start deadline from now. The run's other
   * shards go on. With no box for it, the run ends as not started, as before. Returns the note for its receipt, or
   * the shard's result when it was not placed.
   */
  private async startAgain(run: Run, s: ShardRun, o: { repo: string; cfg: RepoConfig }, first: ShardResult): Promise<string | ShardResult> {
    const from = s.box
    const fault = s.startFault!
    const name = s.shard.name
    s.startFault = null
    s.boxFault = null
    run.badStarts.add(from)
    if (s.ac.signal.aborted) return first
    const sb = o.cfg.suites[run.suite]?.boat
    const wait: WaitCtx | undefined = sb && this.d.cfg.boat.packing ? { maxWait: () => Math.min(run.cfg.boat.maxWaitSec, sb.maxWaitSec ?? o.cfg.boat!.maxWaitSec), key: () => s.etaKey, pressure: this.pressure() } : undefined
    const why = await this.moveShard(run, s, o, from, wait)
    if (why) {
      if (!s.ac.signal.aborted) run.notStart?.(`box ${from} did not start (${fault}), and ${name} has no other box: ${why}`)
      return { ...first, reason: `box ${from} did not start (${fault}); no other box for ${name} (${why})` }
    }
    // its own start deadline from now (a wait arms one at its end instead)
    const sec = run.cfg.boat.startDeadlineSec
    const n = s.moves
    // its wait does not come out of the suite's maxSec (as for a wait at the start)
    if (s.wait) run.maxEnd += (s.wait.limitSec + sec) * 1000
    else
      this.startDeadline(run, sec, () => (!s.ready && !s.left && s.moves === n ? [s] : []),
        () => run.notStart?.(`${name} was not running within ${sec}s of being placed again on ${s.box} (box ${from} did not start: ${fault})`))
    const at = s.wait ? `${s.box} (wait, about ${Math.round(s.wait.etaSec)}s)` : `${s.box}${this.packed(s.box) ? ` slot ${s.slot}` : ''} (${s.how})`
    const say = `box ${from} did not start (${fault}); ${name} placed again on ${at}`
    this.d.log(`run ${run.id}: ${say}`)
    this.emit(run, { t: 'state', shard: name, state: 'retrying', message: say })
    s.log += `\ntest-broker: ${say}\n`
    this.emit(run, { t: 'log', shard: name, data: `test-broker: ${say}\n` })
    return `placed again: box ${from} did not start (${fault})`
  }

  /** a repo whose infra exit codes failed on this many Boat boxes in a row, with no pass of it on any box, is at fault
   *  (#100). Boat boxes only: they all start from one image, so two that fail the same way point at the repo. ssh hosts
   *  differ (one may lack a tool another has), and a block there costs only the repo itself */
  static readonly REPO_FAULT_BOXES = 2
  /** per repo (lower case): the Boat boxes its infra exit codes failed on since it last got through its setup anywhere */
  private repoFaults = new Map<string, Set<string>>()

  /**
   * A repo's infra exit code on a box (#100): the number of boxes it failed on in a row when that reaches
   * REPO_FAULT_BOXES (the repo's setup is the fault: no box is charged, and the repo's counts on its boxes go; a
   * block stays), else null.
   */
  private repoFault(repo: string, box: string): number | null {
    const key = repo.toLowerCase()
    const boxes = this.repoFaults.get(key) ?? new Set<string>()
    boxes.add(box)
    this.repoFaults.set(key, boxes)
    if (boxes.size < BoatRuns.REPO_FAULT_BOXES) return null
    for (const b of this.pool.boxes()) {
      const m = this.flags.repoMark(b.name, key)
      if (m && m.blockedAt == null && !isSshRow(b)) this.flags.setRepoMark(b.name, key, null)
    }
    return boxes.size
  }

  /** the repo got through its setup on the box (a pass or a test failure): its count and block there go, and its
   *  streak of infra faults (#100) */
  private repoPass(box: string, repo: string) {
    this.repoFaults.delete(repo.toLowerCase())
    const m = this.flags.repoMark(box, repo)
    if (!m) return
    this.flags.setRepoMark(box, repo, null)
    if (m.blockedAt != null) this.d.log(`box ${box}: no longer blocked for ${repo}: it got through its setup there`)
  }

  /** the box's block for the repo (#100), or null; one older than REPO_BLOCK_MS ends here */
  repoBlock(box: string, repo: string): RepoMark | null {
    const m = this.flags.repoMark(box, repo)
    if (!m || m.blockedAt == null) return null
    if (this.d.now() - m.blockedAt < REPO_BLOCK_MS) return m
    this.flags.setRepoMark(box, repo, null)
    this.d.log(`box ${box}: no longer blocked for ${repo}: the block ended after ${REPO_BLOCK_MS / 3_600_000} h (it gets the repo's shards again)`)
    return null
  }

  /** the repo's infra fails in a row on the box (#100); a count whose last failure is older than REPO_BLOCK_MS is 0 */
  private repoFails(box: string, repo: string): number {
    const m = this.flags.repoMark(box, repo)
    if (!m) return 0
    if (m.blockedAt == null && this.d.now() - m.at >= REPO_BLOCK_MS) return 0
    return m.fails
  }

  /** an ssh host blocked for 2 repos or more is at fault, not the repos (#100): quarantined once nothing of ours runs
   *  on it (charge-and-release would lose it when another repo's shard passes there first) */
  private quarantineIfBlocked(box: string) {
    const b = this.pool.d.db.box(box)
    if (!b || !isSshRow(b) || b.state === 'quarantined' || this.occ.has(box) || b.state === 'busy') return
    const blocked = this.repoBlocks(box)
    if (blocked.length < 2) return
    this.pool.quarantine(box, `blocked for ${blocked.length} repos (${blocked.map(([r]) => r).join(', ')}): the host, not the repos`)
  }

  /** the repos a box is blocked for now (#100), with their marks */
  private repoBlocks(box: string): [string, RepoMark][] {
    return Object.keys(this.flags.repoMarks(box)).map((r) => [r, this.repoBlock(box, r)] as const).filter((x): x is [string, RepoMark] => x[1] != null)
  }

  /**
   * One repo's infra exit code charged to a box (#100): counted for that repo on that box only (a pass of the repo
   * there clears it, a pass of another repo does not), never in the box's own fails. Failures within
   * infraFailWindowSec of the last one counted count as one (#38). At infraFailLimit in a row an ssh host is blocked
   * for the repo and stays in use for the others (blocked for 2 repos: the host is at fault, it is quarantined); a
   * Boat box is quarantined, as before (it comes from a plain image with sudo, and a new one takes its place).
   */
  private repoCharge(box: string, repo: string, why: string) {
    const pc = poolConfig(this.d.cfg).cfg
    const lim = pc.infraFailLimit
    const win = (pc.infraFailWindowSec ?? INFRA_FAIL_WINDOW_SEC) * 1000
    const now = this.d.now()
    // a late shard on a box already blocked for the repo: nothing more to count
    if (this.repoBlock(box, repo)) return
    const row = this.pool.d.db.box(box)
    if (!row) return
    // a Boat box is not charged while Boat is signed out (as BoatPool.charge)
    const off = isSshRow(row) ? null : this.pool.d.noCharge?.()
    if (off) {
      this.d.log(`box ${box}: not charged (${off.slice(0, 80)}): ${why.slice(0, 200)}`)
      return
    }
    const m = this.flags.repoMark(box, repo)
    if (m && m.fails > 0 && now - m.at < win) {
      this.d.log(`box ${box}: infra failure of ${repo} within ${win / 1000}s of the last one counted: one failure with it (${why.slice(0, 200)})`)
      return
    }
    const n = this.repoFails(box, repo) + 1
    if (n < lim) {
      this.flags.setRepoMark(box, repo, { fails: n, at: now, reason: why })
      this.d.log(`box ${box}: infra failure ${n}/${lim} for ${repo} (${why}); other repos are not affected`)
      return
    }
    if (!isSshRow(row)) {
      this.flags.setRepoMark(box, repo, null)
      this.pool.chargeHard(box, why)
      return
    }
    this.flags.setRepoMark(box, repo, { fails: n, at: now, reason: why, blockedAt: now })
    this.d.log(`box ${box}: blocked for ${repo}: ${n} infra failures in a row; last: ${why}. Other repos still use it; the block ends in ${REPO_BLOCK_MS / 3_600_000} h or with test-broker box reset ${box}`)
    if (this.repoBlocks(box).length >= 2) this.d.log(`box ${box}: blocked for 2 repos or more: quarantined once nothing of ours runs on it`)
    this.quarantineIfBlocked(box)
  }

  /**
   * A hang's verdict (#22), once the shard ran again on another box. It hung there too: the tests, and neither box is
   * charged. It ended there with an exit code: the first box hung where another did not. That box is drained (no new
   * shards, deleted once free) when it was under high CPU steal or had such a hang in the last 24 h; else it is charged. Any other
   * end (killed by maxSec, a cancel, another fault) says nothing about the hang: the first box is charged.
   */
  private hangVerdict(run: Run, from: string, name: string, silentSec: number, endedThere: boolean, hungThere: boolean) {
    if (hungThere) {
      this.d.log(`run ${run.id}: ${name} hung on ${from} and again on another box: likely the tests; no box charged`)
      return
    }
    const c = this.d.cfg.boat.speed
    const steal = c.mode !== 'off' && this.steal.high(from, this.d.now(), c)
    // hangs of the last 24 h: two far apart are not a pattern
    const now = this.d.now()
    const recent = [...(this.hangs.get(from) ?? []).filter((t) => now - t < 86_400_000), ...(endedThere ? [now] : [])]
    this.hangs.set(from, recent)
    const n = recent.length
    if (endedThere && (steal || n >= 2) && !this.flags.drain(from)) {
      const reason = `${name} of run ${run.id} hung (no output for ${silentSec}s) and ended on another box${steal ? `, under CPU steal${this.stealNote(from)}` : `; ${n} such hangs on this box in 24 h`}`.slice(0, 300)
      this.flags.setDrain(from, { at: this.d.now(), by: 'hang', reason })
      this.d.log(`box ${from}: drained (${reason}); ${this.isSsh(from) ? this.sshDrainNote() : 'it is deleted once free'}`)
      return
    }
    this.pool.charge(from, `no output for ${silentSec}s (a hang)`)
  }

  /** the box's newest CPU steal sample, as a clause for a fault's text; empty when there is none */
  private stealNote(box: string): string {
    const c = this.d.cfg.boat.speed
    const st = c.mode === 'off' ? null : this.steal.latest(box, this.d.now(), c)
    return st ? `; the box's newest CPU steal: ${st.pct}% (${st.src}, ${Math.round((this.d.now() - st.t) / 60_000)} min ago)` : ''
  }

  /** A run ends (a cancel, a run-wide kill) while a shard is being stopped for steal: the place claimed for it goes
   *  back now, not when its kill returns (the daemon may be gone by then), and the shard ends for the run's reason. */
  private dropStealMove(run: Run, s: ShardRun, why: string) {
    const p = s.stealMove
    if (!p) return
    s.stealMove = null
    s.why = why
    this.undoSsh([p], run.repo)
  }

  /**
   * CPU steal while a shard runs on a Boat box (#99): judged only at its end, a shard stayed on a bad box until its
   * tests timed out (852 s, then 198 s on another box). The box's ticks are read every stealCheckSec with an exec of
   * its own, so the shard's output, and with it the hang timer, is not touched. Two checks in a row at or above
   * stealMovePct in the shard's first stealMoveWithinMin: its place on an ssh host is claimed, then the shard is
   * stopped and runs again there (shard()). The stop is the wrapper's --stop, with the exec left open: it stops
   * only a script that runs now, and says so. One that has ended keeps its result (a test failure is never thrown away),
   * one that did not start yet goes on; the place goes back, and the checks go on. With no free host that is not slow it stays, and is checked again. Never a
   * Boat box: that could start one. Once per shard: not one that already ran again.
   * t0: when the shard began on this box (a retry after a lost connection does not start the time again). Returns the end of the watch.
   */
  private watchSteal(run: Run, s: ShardRun, o: { repo: string; cfg: RepoConfig }, id: string, t0: number, stopCmd: string): StealStop {
    const suite = o.cfg.suites[run.suite]
    const on = () => {
      const c = this.d.cfg.boat.speed
      return c.mode !== 'off' && c.stealMovePct > 0
    }
    if (!on() || this.isSsh(s.box) || s.rerun || !run.ssh || !suite || !this.sshAllowed(o.cfg, suite)) return { end: () => {}, settled: null, pct: null }
    const from = s.box
    const w = new StealWatch()
    let timer: NodeJS.Timeout | null = null
    let ended = false
    const stop: StealStop = {
      end: () => {
        ended = true
        if (timer) clearTimeout(timer)
      },
      settled: null, pct: null,
    }
    const over = () => ended || s.ac.signal.aborted || !on() || Date.now() - t0 > this.d.cfg.boat.speed.stealMoveWithinMin * 60_000
    const check = async () => {
      if (over()) return
      const r = await this.d.boat.exec(id, TICKS_COMMAND, { timeoutSec: 20 }).catch(() => null)
      if (over()) return
      const c = this.d.cfg.boat.speed
      w.feed(r?.code === 0 ? parseTicks(r.out) : null, c.stealMovePct, c.stealMinTicks)
      if (w.high.length >= 2) {
        const [p] = this.placeSsh(o.repo, suite, [s.shard], true, new Set([from, ...run.badStarts]), { noSlower: true })
        if (p) {
          const pct = w.high.at(-1)!
          s.stealMove = p
          // the box gets no new shards until a newer sample clears it
          this.steal.record(from, { pct, ticks: w.ticks, t: this.d.now(), src: 'shard' }, c)
          const why = `CPU steal ${w.high.slice(-2).map((x) => `${x}%`).join(' and ')} in 2 checks in a row while the shard ran (${c.stealMovePct}% or more), and ${sshHostName(p.box)} was free`
          stop.settled = this.d.boat.exec(id, stopCmd, { timeoutSec: 60 }).catch(() => null).then((k) => {
            // a cancel meanwhile gave the place back
            if (s.stealMove !== p) return
            stop.pct = parseStealLine(k?.out ?? '')?.pct ?? null
            if (/^cib-wrap: not running$/m.test(k?.out ?? '')) {
              s.stealMove = null
              this.undoSsh([p], o.repo)
              return
            }
            // stopped, or no answer: the box may have stopped it, so its result would say nothing
            s.why = why
            s.ac.abort()
          })
          await stop.settled
          if (s.ac.signal.aborted) return
        }
      }
      next()
    }
    const next = () => {
      timer = setTimeout(() => void check().catch((e) => this.d.log(`run ${run.id}: ${s.shard.name}: steal check: ${(e as Error).message}`)), this.d.cfg.boat.speed.stealCheckSec * 1000)
      timer.unref?.()
    }
    void check().catch((e) => this.d.log(`run ${run.id}: ${s.shard.name}: steal check: ${(e as Error).message}`))
    return stop
  }

  /** Place a shard again on a box other than `from` (and none that did not start for this run); with `wait` (packing),
   *  a wait for a busy box may be its place (s.wait). Null when it has one, else why not. */
  private async moveShard(run: Run, s: ShardRun, o: { repo: string; cfg: RepoConfig }, from: string, wait?: WaitCtx): Promise<string | null> {
    const suite = o.cfg.suites[run.suite]
    // stopped for CPU steal (#99): the place claimed before the stop
    const got = s.stealMove
    if (got) {
      s.stealMove = null
      Object.assign(s, { box: got.box, size: got.size, slot: got.slot, how: got.how, left: false, t0: this.d.now(), moves: s.moves + 1 })
      this.occupy(got.box, got.slot, s.shard.units, `${run.id}/${s.shard.name}`, s.shard.memMb)
      return null
    }
    // a run on ssh hosts: another host first (#42), then Boat
    if (run.ssh && suite && this.sshAllowed(o.cfg, suite)) {
      const [p] = this.placeSsh(o.repo, suite, [s.shard], !!suite.boat?.avoidSlow, new Set([from, ...run.badStarts]))
      if (p && s.ac.signal.aborted) {
        this.undoSsh([p], o.repo)
        return s.why ?? 'cancelled'
      }
      if (p) {
        Object.assign(s, { box: p.box, size: p.size, slot: p.slot, how: p.how, left: false, t0: this.d.now(), moves: s.moves + 1 })
        this.occupy(p.box, p.slot, s.shard.units, `${run.id}/${s.shard.name}`, s.shard.memMb)
        return null
      }
    }
    // Boat off, or the repo gate refused the repo: never Boat, also on a retry (B1, #72)
    const off = await this.runBoatOff(run)
    if (off) return this.boatOn ? off : 'no other ssh host free now (Boat is off on this machine)'
    const env = this.envOf(o.cfg)
    const gate = await this.poolGate(env)
    if ('none' in gate) return gate.none
    // the suite's box rules, as in waitForBox: usable (never a paused or drained box) also when the suite is gone
    const rules = this.boxRules(gate, suite ?? ({} as Suite))
    const only: BoxFilter = { ...rules, allow: (b) => b.name !== from && !run.badStarts.has(b.name) && rules.allow(b) }
    const sizes = this.d.cfg.boat.sizes as string[]
    // from an ssh host: the Boat size the shard asks for
    const size = s.size === SSH_SIZE ? (s.shard.size ?? sizeFor(boxUnits(s.shard), sizes)) : s.size
    if (!size) return `Boat: no box size on this machine (boat.sizes) holds ${s.shard.name}`
    const r = await this.serial(() => (this.d.cfg.boat.packing ? this.pack(env, o.repo, [s.shard], only, wait ?? null) : this.placeEach(env, o.repo, [{ shard: s.shard, size }], only)))
    if ('why' in r) return r.why
    const p = r.picks[0]
    if (p.wait) {
      if (s.ac.signal.aborted) {
        this.dropWait(p.wait, o.repo)
        return s.why ?? 'cancelled'
      }
      // the claim is the run's from now on (as reserve makes it); its start deadline counts from the end of the wait
      p.wait.holder = `${run.id}/${s.shard.name}`
      if (p.wait.slot != null) this.occupy(p.box, p.wait.slot, s.shard.units, p.wait.holder, s.shard.memMb)
      Object.assign(s, { box: p.box, size: p.size, slot: -1, how: 'wait', left: false, t0: this.d.now(), wait: p.wait, moves: s.moves + 1 })
      return null
    }
    if (s.ac.signal.aborted) {
      if (this.d.cfg.boat.packing) this.occupy(p.box, p.slot, s.shard.units, null)
      if (p.how !== 'shared' && !this.occ.has(p.box)) this.undoPicks([p])
      else if (p.how === 'shared' && !this.occ.has(p.box) && this.pool.d.db.box(p.box)?.state === 'busy') this.pool.release(p.box, o.repo)
      return s.why ?? 'cancelled'
    }
    // its time counts from the new box (the failed try is not this box's, nor the shard's estimate's)
    Object.assign(s, { box: p.box, size: p.size, slot: p.slot, how: p.how, left: false, t0: this.d.now(), moves: s.moves + 1 })
    if (this.d.cfg.boat.packing) this.occupy(p.box, p.slot, s.shard.units, `${run.id}/${s.shard.name}`, s.shard.memMb)
    return null
  }

  /**
   * An incomplete install in the shard's slot (#20): a box fault for the shard (it runs again on another box), and the
   * slot's node_modules is removed while the shard still holds the slot, so its next run installs again. The box is not
   * charged. A second one in a row in the same slot and repo (removing node_modules did not help) drains the box: it
   * gets no new shards and is deleted once free.
   */
  private async installFault(run: Run, s: ShardRun, id: string, repo: string, missing: string) {
    const n = (this.installFaults.get(installKey(s.box, s.slot, repo)) ?? 0) + 1
    this.installFaults.set(installKey(s.box, s.slot, repo), n)
    let reset: string
    try {
      const r = await this.d.boat.exec(id, slotInstallResetCommand(s.slot, repo), { timeoutSec: 300 })
      const gone = Number(/removed (\d+)/.exec(r.out)?.[1] ?? 0)
      reset = r.code === 0 ? `removed its node_modules (${gone} dir(s)), so the next run there installs again` : `could not remove all of its node_modules (exit ${r.code}, removed ${gone})`
    } catch (e) {
      reset = `could not remove its node_modules (${(e as Error).message})`
    }
    if (n >= 2 && !this.flags.drain(s.box)) {
      const reason = `incomplete install in slot ${s.slot} for ${repo} ${n} times in a row, removing node_modules did not help: ${missing}`.slice(0, 300)
      // the repo: an ssh host's recheck resets that repo's installs in each slot (§6.4)
      this.flags.setDrain(s.box, { at: this.d.now(), by: 'install', reason, repo })
      const ssh = this.isSsh(s.box)
      reset += `; it failed so before too: the box is drained (${ssh ? 'an ssh host: rechecked later' : 'deleted once free'})`
      this.d.log(`box ${s.box}: drained (${reason}); ${ssh ? this.sshDrainNote() : 'it is deleted once free'}`)
    }
    this.d.log(`box ${s.box} slot ${s.slot}: incomplete install (${n} in a row) in ${s.shard.name} of run ${run.id}: ${missing}; ${reset}`)
    s.boxFault = `incomplete install in slot ${s.slot}: ${missing}`
    const say = `test-broker: incomplete install in slot ${s.slot} of box ${s.box} (${missing}): the slot's install failed, not the code under test; ${reset}\n`
    s.log += `\n${say}`
    this.emit(run, { t: 'log', shard: s.shard.name, data: say })
  }

  private async shardOn(run: Run, s: ShardRun, o: { repo: string; cfg: RepoConfig; args: string[]; env?: Record<string, string>; maxSec: number }, snap: Promise<{ sha: string; base: string | null; bundle: string | null; branch: string | null; extras: Extra[]; dirty: boolean }>, silentSec: number): Promise<ShardResult> {
    const name = s.shard.name
    const result = (code: number | null, reason?: string, infra = false): ShardResult => ({
      name, size: s.size, where: this.isSsh(s.box) ? `ssh:${sshHostName(s.box)} slot ${s.slot} (${s.how})` : `boat:${s.box}${this.d.cfg.boat.packing ? ` slot ${s.slot}` : ''} (${s.how})`, code, secs: Math.round((this.d.now() - s.t0) / 1000), log: s.log, ...(reason ? { reason } : {}), ...(infra ? { infra: true } : {}),
      ...(s.artifacts ? { artifacts: s.artifacts } : {}),
    })
    const state = (st: string, message?: string) => this.emit(run, { t: 'state', shard: name, state: st, ...(message ? { message } : {}) })
    // Boat said the box's sandbox is not ready (it is updating it, #26): not a box fault and not the tests. The box is
    // not charged and gets no new shards for a while; the shard runs again on another box (shard())
    const notReady = (why: string) => {
      this.markNotReady(s.box, why)
      s.notReady = true
      s.boxFault = `Boat: sandbox not ready (${why.replace(/\s+/g, ' ').slice(0, 160)})`
      const say = `test-broker: ${s.boxFault} on box ${s.box}: Boat's own work on the box, not the code under test\n`
      s.log += `\n${say}`
      this.emit(run, { t: 'log', shard: name, data: say })
      return result(null, s.boxFault, true)
    }
    const sig = s.ac.signal
    let id: string | null = null
    let ran = false
    let seeded = false
    // this box's own: never the steal of the box it ran on before
    s.steal = null
    try {
      if (s.wait) {
        const got = await this.waitForBox(run, s, o)
        if (got) return result(null, got)
      }
      state(s.how === 'resumed' ? 'resuming box' : s.how === 'created' ? 'creating box' : 'box ready', s.box)
      try {
        // an ssh host is always on: nothing to start (#42)
        if (!this.isSsh(s.box)) await this.startBox(s.box)
      } catch (e) {
        const why = `box ${s.box} did not start: ${(e as Error).message}`
        // the first box that does not start for this shard: it is placed again (shard()) and the run goes on (#31); a
        // second one ends the run as not started. A 401 is not the box's: no other box would start either
        if (s.moves === 0 && !sig.aborted && !isUnauthorized(e) && !this.auth.why()) {
          this.outage.failed(s.box, why)
          s.startFault = (e as Error).message.split('\n')[0].slice(0, 200)
          s.boxFault = `did not start: ${s.startFault}`
          return result(null, why, true)
        }
        return this.startFailed(run, s, why, result)
      }
      id = this.pool.d.db.box(s.box)?.boatId ?? null
      if (!id) return this.startFailed(run, s, `box ${s.box} has no Boat id`, result)
      if (sig.aborted) return result(null, s.why ?? 'cancelled')
      let sn: Awaited<typeof snap>
      try {
        sn = await snap
      } catch (e) {
        return result(null, `snapshot failed: ${(e as Error).message}`)
      }
      // the box is up and the snapshot made: the start deadline is met; uploads have their own limits
      s.ready = true
      const ssh = this.isSsh(s.box)
      // a Boat box gets private extra repos only: a bundle built for ssh hosts was not checked (#72)
      if (!ssh)
        try {
          for (const x of sn.extras) await this.extraPrivate(x.repo, x.file)
        } catch (e) {
          return result(null, `snapshot failed: ${(e as Error).message}`)
        }
      // the slot prep could not reach the host (ssh exit 255): it is down, not bad
      let unreachable = false
      try {
        const dir = slotDir(s.slot)
        if (ssh) {
          // an ssh host is not fresh like a new Boat box: the slot's leftovers go first (#42); a full disk is the host's
          const pr = await this.d.boat.exec(id, sshSlotPrepCommand(s.slot), { timeoutSec: 60 })
          unreachable = pr.code === 255
          if (pr.code !== 0) throw new Error(`slot prep exited ${pr.code}${pr.code === 255 ? ' (ssh: connection failed)' : ''}: ${pr.out.trim().slice(-200)}`)
          const m = /free_gb=(\d+)/.exec(pr.out)
          if (!m) throw new Error(`slot prep printed no free_gb line (df failed?): ${pr.out.trim().slice(-200)}`)
          const free = Number(m[1])
          if (free < run.cfg.ssh.minFreeGb) throw new Error(`${free} GB free on the host, under ssh.minFreeGb (${run.cfg.ssh.minFreeGb})`)
        } else {
          const mk = await this.d.boat.exec(id, `mkdir -p "$HOME/cib/${s.slot}" "$HOME/cib/extra"`, { timeoutSec: 60 })
          if (mk.code !== 0) throw new Error(mk.notReady ? `mkdir: ${mk.notReady}` : `mkdir exited ${mk.code}`)
        }
        await this.d.boat.scp(this.d.wrapScript, id, `${dir}/cib-wrap.sh`)
        await this.d.boat.scp(join(o.cfg.root, o.cfg.boat!.remoteScript), id, `${dir}/remote.sh`)
        if (sn.bundle) await this.d.boat.scp(sn.bundle, id, `${dir}/snapshot.bundle`, { timeoutSec: SEED_UPLOAD_SEC, signal: sig })
        if (sn.base && !sig.aborted) seeded = await this.seed(run, id, s.slot, o, sn.base, sig)
        for (const x of sn.extras) if (!sig.aborted) await this.shipExtra(id, x, s.slot, sig)
      } catch (e) {
        if (sig.aborted) return result(null, s.why ?? 'cancelled')
        // a seed that could not be built here is this machine's fault, not the box's
        if (e instanceof LocalSeedError) return result(null, `seed bundle failed: ${e.message}`)
        if (ssh) {
          // an ssh host that cannot take the shard (down, lost, disk full): charged, and the shard is placed again on
          // another host or on Boat, as for a Boat box that did not start (#42). Never the run's end by itself: the
          // first time it is placed again as a start fault, the second as a box fault (shard()), each time on a box
          // it did not use yet
          const msg = (e as Error).message.split('\n')[0].slice(0, 200)
          // a host that does not answer (a reboot, a network fault) is down: no charge, no shards until it answers
          // again (sshDownCheck, every minute). Any other fault here charges it
          if (unreachable) this.sshMarkDown(s.box, msg)
          else this.pool.charge(s.box, `ssh upload failed: ${msg}`)
          s.startFault = `ssh host ${sshHostName(s.box)}: ${msg}`
          s.boxFault = `did not start: ${s.startFault}`
          return result(null, `ssh host ${sshHostName(s.box)} could not take the shard: ${msg}`, true)
        }
        if (isNotReady(e) || (e as Error).message.startsWith('mkdir: ')) return notReady(`upload: ${(e as Error).message}`)
        if (!isUnauthorized(e)) this.pool.charge(s.box, `upload failed: ${(e as Error).message}`)
        return this.startFailed(run, s, `upload to ${s.box} failed: ${(e as Error).message}`, result)
      }
      if (sig.aborted) return result(null, s.why ?? 'cancelled')
      // an ssh host working says nothing about Boat
      if (!ssh) this.outage.ok()
      s.started = true
      ran = true
      state('running')
      const ranFrom = Date.now()
      for (let attempt = 1; ; attempt++) {
        let silent: NodeJS.Timeout | null = null
        const arm = () => {
          if (silent) clearTimeout(silent)
          const fire = () => {
            // already killed (a cancel): not a hang
            if (sig.aborted) return
            // being stopped for steal: looked at again, as the stop may change nothing
            if (s.stealMove) {
              silent = setTimeout(fire, 1000)
              silent.unref?.()
              return
            }
            s.why = `no output for ${silentSec}s`
            s.hung = true
            s.ac.abort()
          }
          silent = setTimeout(fire, silentSec * 1000)
          silent.unref?.()
        }
        arm()
        const args = s.shard.passArgs ? [...s.shard.args, ...o.args] : s.shard.args
        // fenced by every kill of this attempt: an exec that reaches the box after the broker gave up never runs
        const attemptId = `${run.id}.${name}.${attempt}`
        // an ssh host's slot always gets its share (its own CPUs), also when it runs one shard at a time; a host with
        // pin: false gives the share without CPUs of its own (the shard may use every CPU of the host)
        const host = ssh ? this.ssh.host(s.box) : null
        const share0 = this.packed(s.box) ? shareOf(s.slot, s.shard.units, s.shard.memMb) : undefined
        const share = share0 && host?.pin === false ? { ...share0, cpuset: '' } : share0
        const slotKey = `${s.box}#${s.slot}`
        const fence = this.lost.get(slotKey) ?? []
        // fsync off on Boat (its disks flush slowly); an ssh host keeps it on unless its config says fsync: false
        const cmd = remoteCommand({ slot: s.slot, repo: o.repo, sha: sn.sha, base: sn.base, bundle: !!sn.bundle, dirty: sn.dirty, args, noFsync: ssh ? host?.fsync === false : true, seed: seeded, extras: sn.extras.map((x) => x.name), env: o.env, attempt: attemptId, fence, ...(share ? { share } : {}), ...(sn.branch ? { defaultBranch: sn.branch } : {}) })
        // on any kill (deadline, maxSec, silence, cancel) stop the remote process group now, not after exec returns
        const boxId = id
        const kill = killCommand(s.slot, attemptId)
        // its output has the run's steal so far (cib-wrap.sh --kill, #22): a killed run never prints its own line
        let killOut: Promise<string> | null = null
        const onAbort = () => void (killOut = this.d.boat.exec(boxId, kill, { timeoutSec: 60 }).then((r) => r.out, () => ''))
        sig.addEventListener('abort', onAbort, { once: true })
        let code: number | null
        // an I/O fault in this attempt's output (the line it was on); a 200-char carry joins a phrase split across chunks
        let ioLine: string | null = null
        // a timeout in this attempt's output (steal.ts: with high steal on the box, a box fault)
        let timeoutLine: string | null = null
        // this attempt's steal line, found as the output arrives (s.log also holds earlier attempts, on other boxes too)
        let st: ReturnType<typeof parseStealLine> = null
        // this attempt's OOM lines (oom.ts, #18) and vitest summaries
        const oomLines = new OomLines()
        // this attempt's "Cannot find module" lines (install-fault.ts, #20)
        const installLines = new InstallLines()
        // this attempt's finished test files (#94): a shard cut at maxSec says what passed and failed before the cut
        const fileTotals = new FileTotals()
        let partial = ''
        let carry = ''
        // Boat answered 401 (signed out on this host): the shard never ran, and running it again cannot help
        let signedOut = false
        // Boat's error that the sandbox is not ready (updating, #26)
        let unready: string | undefined
        const watch = this.watchSteal(run, s, o, boxId, ranFrom, stopCommand(s.slot, attemptId))
        try {
          const ex = await this.d.boat.exec(id, cmd, {
            signal: sig,
            // a backstop past maxSec: the CLI is killed for good even if a kill signal did not end it
            timeoutSec: o.maxSec + 120,
            onData: (d) => {
              arm()
              // bookkeeping: it never fails the shard
              try {
                s.sum.feed(d)
                fileTotals.feed(d)
              } catch {}
              s.log = (s.log + d).slice(-LOG_TAIL)
              this.emit(run, { t: 'log', shard: name, data: d })
              if (!ioLine) {
                const t = carry + d
                const m = IO_FAULT_RE.exec(t)
                if (m) ioLine = t.slice(t.lastIndexOf('\n', m.index) + 1, (t.indexOf('\n', m.index) + 1 || t.length + 1) - 1).trim().slice(0, 300)
                carry = t.slice(-200)
              }
              // whole lines only: a line split across chunks is checked once it ends
              const buf = partial + d
              const end = buf.lastIndexOf('\n')
              if (end >= 0) {
                const lines = buf.slice(0, end)
                timeoutLine ??= findTimeout(lines)
                st = parseStealLine(lines) ?? st
                // the wrapper's line: the script has ended, and its result counts (no stop while the wrapper cleans up)
                if (st) watch.end()
                oomLines.feed(lines)
                installLines.feed(lines)
              }
              partial = buf.slice(end + 1).slice(-1000)
            },
          })
          code = ex.code
          unready = ex.notReady
          if (ex.unauthorized) {
            signedOut = true
            s.why ??= this.auth.why() ?? 'Boat answered 401 (signed out on this host?): the operator must run `boat login`; agents: do not run it, run here or wait (reason: boat-auth)'
          }
        } catch (e) {
          code = null
          s.why ??= `exec failed: ${(e as Error).message}`
        } finally {
          watch.end()
          if (silent) clearTimeout(silent)
          sig.removeEventListener('abort', onAbort)
        }
        // a stop for steal under way: whether it stopped the script or came too late, before the result is read
        if (!sig.aborted && watch.settled) await watch.settled
        if (sig.aborted || code === null || code === 255) {
          // its exec may still reach the box: every later attempt on this slot fences it first (the kill below may be
          // lost too)
          this.lost.set(slotKey, [...fence, attemptId].slice(-20))
          const killed = await this.d.boat.exec(id, kill, { timeoutSec: 60 }).catch(() => null)
          // the exec, or the kill after it, found the sandbox not ready (Boat updates it, #26): a retry on this box fails
          // at once, so not on this box, and the box is not charged
          unready ??= killed?.notReady
          // a killed shard's steal (a cancel, maxSec, a hang) over the run so far: the kill that got the slot's lock
          // first printed it. That kill is done by now, or its answer is stuck: a short wait only
          let seen = parseStealLine(killed?.out ?? '')
          if (!seen && sig.aborted && killOut) seen = parseStealLine(await Promise.race([killOut as Promise<string>, new Promise<string>((r) => setTimeout(r, KILL_OUT_MS, '').unref())]))
          seen ??= st as ReturnType<typeof parseStealLine>
          s.steal = seen?.pct ?? watch.pct
          if (!sig.aborted && !signedOut && unready) return notReady(unready)
          if (!sig.aborted) this.pool.charge(s.box, code === 255 ? 'connection lost (exit 255)' : 'no exit status')
          // an ssh host's connection went (ssh's exit 255): a box fault, so the shard runs again on another host or on
          // Boat (shard()), not on a host that may be down (#42)
          if (!sig.aborted && ssh) {
            s.boxFault = `connection to ssh host ${sshHostName(s.box)} lost (${code === 255 ? 'ssh exit 255' : 'no exit status'})`
            const say = `test-broker: ${s.boxFault}: the host failed, not the code under test\n`
            s.log += `\n${say}`
            this.emit(run, { t: 'log', shard: name, data: say })
            return result(null, s.boxFault, true)
          }
          // a lost connection (Boat drops an exec now and then): once more on the same box; the wrapper kills what is left
          if (!sig.aborted && attempt === 1 && !signedOut) {
            const why = (code === 255 ? 'connection to the box lost (exit 255)' : 'no exit status from boat exec')
            state('retrying', `${why}; running the shard again on the same box`)
            s.log += `\ntest-broker: ${why}; running the shard again\n`
            continue
          }
          // a hang (#22): killed for silence, not by a cancel or a run-wide kill. It runs again on another box (shard()),
          // which tells a box that hangs from tests that hang. The kill's steal line (the run so far) is a sample
          if (sig.aborted && s.hung && !s.stop) {
            const sc = this.d.cfg.boat.speed
            if (seen && sc.mode !== 'off') this.steal.record(s.box, { pct: seen.pct, ticks: seen.ticks, t: this.d.now(), src: 'shard' }, sc)
            s.boxFault = `no output for ${silentSec}s (a hang)${this.stealNote(s.box)}`
            const say = `test-broker: ${s.boxFault} on box ${s.box}: the shard runs again on another box, to tell the box from the tests\n`
            s.log += `\n${say}`
            this.emit(run, { t: 'log', shard: name, data: say })
          }
          // stopped for CPU steal (#99): it runs again on the ssh host claimed for it (shard()). The box is not charged:
          // no test failed for it, and it gets no new shards while its steal is high. (A cancel meanwhile: dropStealMove)
          if (s.stealMove) {
            s.boxFault = s.why!
            const say = `test-broker: stopped on box ${s.box}: ${s.boxFault}: the shard runs again there\n`
            s.log += `\n${say}`
            this.emit(run, { t: 'log', shard: name, data: say })
            return result(null, s.boxFault)
          }
          // a killed shard (deadline, silence, maxSec) still left its files; a lost box answers nothing, so don't wait on it
          // (a cancel aborts s.fetch: no one is left to read them)
          if (sig.aborted && code !== 255) await this.fetchArtifacts(run, s, id, o.cfg)
          // a run-wide kill (maxSec, the start deadline) ends the tests before their totals line (#94): the files that
          // finished, from this attempt's output
          const cut = sig.aborted && s.cut && !s.hung ? (() => {
            try {
              return fileTotals.summary()
            } catch {
              return null
            }
          })() : null
          if (cut) {
            const say = `test-broker: ${s.why ?? s.stop}: ${cut}\n`
            s.log += `\n${say}`
            this.emit(run, { t: 'log', shard: name, data: say })
            return result(null, `${s.why ?? s.stop}; ${cut}`)
          }
          // no exit status twice (not a kill of ours): Boat or the box, not the tests (#26). Not exit 255: a test command
          // can exit 255 itself
          return result(null, s.why ?? (code === 255 ? 'connection to the box lost (exit 255)' : 'no exit status from boat exec'), !sig.aborted && !signedOut && code === null)
        }
        // an infra code of the repo's remote script: the box failed, not the code under test. Charge it, so a broken
        // box (git gone, a full disk) is quarantined after infraFailLimit in a row and gets no more shards
        const infra = o.cfg.boat!.infraExitCodes ?? run.cfg.boat.infraExitCodes[o.repo.toLowerCase()] ?? []
        // the wrapper's stale tree check (cib-wrap.sh, #10): the checkout held files of an earlier run's tree. A box
        // fault in every repo: the result (pass or fail) is of the wrong tree
        const staleTree = code === STALE_TREE_EXIT
        const boxFailed = code !== 0 && !staleTree && infra.includes(code)
        const ioFault = code !== 0 && !boxFailed && !staleTree ? ioLine : null
        // CPU steal over this shard (the wrapper's line, #13): a high one makes the box slow; with a timeout in a failed
        // shard's output it is the likely cause, so a box fault
        const sc = this.d.cfg.boat.speed
        timeoutLine ??= findTimeout(partial)
        st = parseStealLine(partial) ?? st
        s.steal = st?.pct ?? null
        const stealKept = !!st && sc.mode !== 'off' && this.steal.record(s.box, { pct: st.pct, ticks: st.ticks, t: this.d.now(), src: 'shard' }, sc)
        const stealHigh = stealKept && st!.pct >= sc.stealSlowPct
        if (stealHigh && this.flags.slowSince(s.box) == null) this.d.log(`box ${s.box}: CPU steal ${st!.pct}% over ${name} of run ${run.id} (the VM's host took that share of the CPU time the box wanted)`)
        const stealFault = code !== 0 && !boxFailed && !staleTree && !ioFault && stealHigh && timeoutLine ? `box under CPU steal: ${st!.pct}% over the shard, and a timeout in its output (${timeoutLine})` : null
        // a failed shard with a timeout (#53): counted per box (repeated ones make the box slow: placed last). On a box
        // slow for its disk (measured by probes), it is a box fault: the box is charged and the shard runs again on
        // another box. Repeated timeouts alone are only a note: a real test timeout fails on every box
        const timedOut = code !== 0 && !boxFailed && !staleTree && !ioFault && !!timeoutLine && sc.mode !== 'off'
        if (timedOut) this.timeouts.record(s.box, run.root, this.d.now(), sc)
        const dj = timedOut && !stealFault ? this.slowJudge(s.box) : null
        const diskFault = dj?.diskSlow ? ((p) => `slow disk on the box: ${p.disk}x its peers at IO pressure ${p.io}%, and a timeout in this shard's output (${timeoutLine})`)(this.probeScores.get(s.box)!) : null
        if (dj?.timeoutSlow && !diskFault) {
          const k = this.timeouts.count(s.box, this.d.now(), sc)
          const say = `test-broker: note: box ${s.box} had ${k.n} failed shards with timeouts in ${sc.timeoutWindowMin} min, from ${k.roots} worktrees: it may be slow (placement takes it last); the failure may be the box, not the code under test\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        }
        // an OOM kill on the box while the shard ran (the wrapper's lines, #18): a failed shard is a box fault. The box is
        // not charged: it is not broken, its memory was full (often by the shards packed on it)
        oomLines.feed(partial)
        const oom = oomLines.report()
        if (oom) this.d.log(`box ${s.box}: OOM kill during ${name} of run ${run.id}: ${oomFault(oom, 0)}`)
        const oomBoxFault = code !== 0 && !boxFailed && !staleTree && !ioFault && !stealFault && !diskFault && oom ? oomFault(oom, oomLines.unreported()) : null
        // the shard killed together with its wrapper (#51): SIGKILL (exit 137), and the wrapper printed no steal line, so
        // it printed no OOM report either. Seen as pairs of packed shards killed in the same second: the box's memory ran
        // out. A box fault, not charged (as an OOM kill). The wrapper's group may still run on the box: killed now
        const wrapKilled = code === SIGKILL_EXIT && !st && !boxFailed && !ioFault && !stealFault && !diskFault && !oomBoxFault
          ? 'killed (SIGKILL, exit 137) together with its wrapper, so no memory report: likely out of memory (the shards packed on the box)'
          : null
        if (wrapKilled) {
          this.d.log(`box ${s.box}: ${name} of run ${run.id} ${wrapKilled}`)
          await this.d.boat.exec(id, kill, { timeoutSec: 60 }).catch(() => null)
        }
        // an incomplete install in this slot's checkout (#20): Node's "Cannot find module" for a file of node_modules. Its
        // other slots are fine: the slot's node_modules is removed, so the remote script installs again
        installLines.feed(partial)
        const missing = code !== 0 && !boxFailed && !staleTree && !ioFault && !stealFault && !diskFault && !oomBoxFault && !wrapKilled ? installLines.fault() : null
        if (staleTree) {
          this.pool.charge(s.box, 'box tree mismatch (exit 98): stale files in the checkout')
          s.boxFault = 'box tree mismatch: the checkout held files of an earlier run (exit 98)'
          const say = `test-broker: box tree mismatch on box ${s.box}: the box tested files of an earlier run's tree, not this tree; the box failed, not the code under test\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        }
        // a run that got through the remote script's setup (pass or test failure) clears the box's failures, only when
        // no other shard shares it (theirs may be failing there)
        // the repo got through its setup here: its count on this box, any block of it here, and its streak of repo
        // faults go (#100)
        if (!boxFailed && !ioFault && !staleTree && !stealFault && !diskFault && !oomBoxFault && !wrapKilled && !missing) this.repoPass(s.box, o.repo)
        if (!boxFailed && !ioFault && !staleTree && !stealFault && !diskFault && !oomBoxFault && !wrapKilled && !missing && (!this.packed(s.box) || (this.occ.get(s.box) ?? []).every((x) => x === null || x === `${run.id}/${name}`))) this.pool.resetFails(s.box)
        // a repo's infra code is counted for that repo on the box, never against the box for every repo (#100); one
        // that failed on REPO_FAULT_BOXES boxes with no pass of the repo between is the repo's setup: no charge, no rerun
        const repoFault = boxFailed && !ssh ? this.repoFault(o.repo, s.box) : null
        if (boxFailed && repoFault) {
          const say = `test-broker: exit ${code} is an infra code of this repo, but it failed with one on ${repoFault} Boat boxes in a row and passed on none: the repo's setup (its remote script), not the boxes; no box charged, and the shard does not run again\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
          if (repoFault === BoatRuns.REPO_FAULT_BOXES) this.d.log(`repo ${o.repo}: infra exit codes on ${repoFault} Boat boxes in a row with no pass: the repo's setup, not the boxes; its Boat boxes are not charged until it passes on one`)
          // its files help with the remote script
          await this.fetchArtifacts(run, s, id, o.cfg)
          return result(code, `exit ${code}, an infra code of ${o.repo}, on ${repoFault} Boat boxes in a row: the repo's setup (its remote script), not the boxes`)
        }
        if (boxFailed) {
          this.repoCharge(s.box, o.repo, `exit ${code} (an infra code of ${o.repo})`)
          s.boxFault = `exit ${code}, an infra code of ${o.repo}`
          s.log += `\ntest-broker: exit ${code} is an infra code of this repo: the box failed for this repo, not the code under test\n`
          this.emit(run, { t: 'log', shard: name, data: `test-broker: exit ${code} is an infra code of this repo: the box failed for this repo, not the code under test\n` })
        }
        if (ioFault) {
          // the box's disk or filesystem failed: one is enough to quarantine it (once its other shards end)
          this.pool.chargeHard(s.box, `I/O fault in a shard's output: ${ioFault}`)
          s.boxFault = `I/O fault: ${ioFault}`
          s.log += `\ntest-broker: an I/O fault on box ${s.box} (${ioFault}): the box failed, not the code under test\n`
          this.emit(run, { t: 'log', shard: name, data: `test-broker: an I/O fault on box ${s.box} (${ioFault}): the box failed, not the code under test\n` })
        }
        if (stealFault) {
          this.pool.charge(s.box, `CPU steal ${st!.pct}% and a timeout`)
          s.boxFault = stealFault
          const say = `test-broker: ${stealFault} on box ${s.box}: likely the box, not the code under test\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        }
        if (diskFault) {
          this.pool.charge(s.box, 'slow disk and a timeout')
          s.boxFault = diskFault
          const say = `test-broker: ${diskFault} on box ${s.box}: likely the box, not the code under test\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        }
        if (oomBoxFault) {
          s.boxFault = oomBoxFault
          const say = `test-broker: ${oomBoxFault} on box ${s.box}: the box ran out of memory; a test failure here may not be the code under test\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        }
        if (wrapKilled) {
          s.boxFault = wrapKilled
          const say = `test-broker: ${wrapKilled} on box ${s.box}: the box, not the code under test\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        } else if (code === SIGKILL_EXIT && !s.boxFault) {
          // the wrapper lived: the script itself was killed, and the wrapper reported no OOM kill. Named, not a box fault
          const say = `test-broker: the shard's script was killed (SIGKILL, exit 137) with no OOM kill reported: something on the box, or the tests, killed it\n`
          s.log += `\n${say}`
          this.emit(run, { t: 'log', shard: name, data: say })
        }
        if (missing) await this.installFault(run, s, id, o.repo, missing)
        else if (!boxFailed && !ioFault && !staleTree && !stealFault && !diskFault && !oomBoxFault && !wrapKilled) this.installFaults.delete(installKey(s.box, s.slot, o.repo))
        if (code !== 0 && !s.boxFault) await this.fetchArtifacts(run, s, id, o.cfg)
        // a Boat box woken up for this shard loads its disk on first use, so tests run slower there for a while (#95):
        // a failure with a timeout may be the cold box. A note only: it stays a test failure
        if (code !== 0 && !s.boxFault && timeoutLine && s.how === 'resumed' && !ssh) {
          const note = `note: box ${s.box} was woken up for this shard (resumed from stopped), so its disk was still loading and tests ran slower; the timeout in its output (${timeoutLine}) may be the cold box, not the code under test`
          this.d.log(`run ${run.id}: ${name}: ${note}`)
          s.log += `\ntest-broker: ${note}\n`
          this.emit(run, { t: 'log', shard: name, data: `test-broker: ${note}\n` })
          const why = failReason({ name, code, log: s.log.replace(/\ntest-broker: note: box \S+ was woken up[^\n]*\n$/, '') })
          return result(code, `${why ? `${why}; ` : ''}box ${s.box} was woken up for this shard (cold disk): the timeout may be the box`)
        }
        return result(code)
      }
    } finally {
      state('ended')
      this.leave(s, o.repo, ran)
    }
  }

  /**
   * A start deadline that is held while a late shard's box hydrates: Boat's hydrate wait (up to hydrateMaxMs) can be
   * longer than startDeadlineSec, and then every run that resumed a box missed it and ran locally. When the wait
   * ends, the shard gets HYDRATE_GRACE_MS more to be running.
   */
  private startDeadline(run: Run, sec: number, late: () => ShardRun[], miss: () => void) {
    const arm = (ms: number) => {
      const t = setTimeout(check, ms)
      t.unref?.()
      run.timers.push(t)
    }
    const check = () => {
      if (run.done) return
      const ls = late()
      if (!ls.length) return
      const until = Math.max(0, ...ls.map((s) => this.pool.hydratingUntil(s.box) ?? 0))
      if (until > Date.now()) return arm(until - Date.now() + HYDRATE_GRACE_MS)
      miss()
    }
    arm(sec * 1000)
  }

  /**
   * The queue: wait for the claim, then the shard has its units on that box; or, given up, place it again with no wait.
   * Its own start deadline counts from then. Returns why it has no box (the run then ends as not started), or null.
   */
  private async waitForBox(run: Run, s: ShardRun, o: { repo: string; cfg: RepoConfig }): Promise<string | null> {
    const w = s.wait!
    const sig = s.ac.signal
    this.emit(run, { t: 'state', shard: s.shard.name, state: 'waiting for box', message: `${w.box} (about ${Math.round(w.etaSec)}s; ${this.isSsh(w.box) ? 'Boat would take' : 'a box start would take'} about ${Math.round(w.startCost)}s${this.isSsh(w.box) ? ' for the shard' : ''})` })
    const aborted = new Promise<'aborted'>((r) => (sig.aborted ? r('aborted') : sig.addEventListener('abort', () => r('aborted'), { once: true })))
    const slot = await Promise.race([w.promise, aborted])
    if (slot === 'aborted') return s.why ?? 'cancelled'
    s.waitedSecs = Math.round((this.d.now() - s.t0) / 1000)
    s.wait = null
    // its own start deadline, from now (it covers a placing again too; not a later one after its box did not start)
    const n = s.moves
    this.startDeadline(run, run.cfg.boat.startDeadlineSec, () => (!s.ready && !s.left && s.moves === n ? [s] : []),
      () => run.notStart?.(`${s.shard.name} was not running within ${run.cfg.boat.startDeadlineSec}s of the end of its wait (plus any wait for its box to hydrate)`))
    if (slot != null) {
      s.slot = slot
      s.how = 'shared'
      this.d.log(`run ${run.id}: ${s.shard.name} on ${s.box} slot ${slot} after a ${s.waitedSecs}s wait`)
    } else {
      s.waitGaveUp = true
      // only Boat placement makes a wait; still, a run that may not use Boat never reaches it (B1, #72)
      const off = await this.runBoatOff(run)
      if (off) {
        run.notStart?.(`${s.shard.name} has no box after its wait`)
        return `no box after the wait: ${off}`
      }
      // placed again as any shard is, with no wait: idle, stopped, new
      const gate = await this.poolGate(this.envOf(o.cfg))
      if ('none' in gate) {
        run.notStart?.(`${s.shard.name} has no box after its wait`)
        return `no box after the wait: ${gate.none}`
      }
      // the suite's box rules too (usable: never a paused or drained box)
      const suite = o.cfg.suites[run.suite]
      const rules = this.boxRules(gate, suite ?? ({} as Suite))
      const only: BoxFilter = { ...rules, allow: (b) => !run.badStarts.has(b.name) && rules.allow(b) }
      const r = await this.serial(() => this.pack(this.envOf(o.cfg), o.repo, [s.shard], only))
      if ('why' in r) {
        run.notStart?.(`${s.shard.name} has no box after its wait`)
        return `no box after the wait: ${r.why}`
      }
      const p = r.picks[0]
      if (sig.aborted) {
        // nothing will start the box: give the pick back as reserve's failure path does
        this.occupy(p.box, p.slot, s.shard.units, null)
        if (p.how !== 'shared' && !this.occ.has(p.box)) this.undoPicks([p])
        else if (p.how === 'shared' && !this.occ.has(p.box) && this.pool.d.db.box(p.box)?.state === 'busy') this.pool.release(p.box, o.repo)
        return s.why ?? 'cancelled'
      }
      Object.assign(s, { box: p.box, size: p.size, slot: p.slot, how: p.how })
      this.occupy(p.box, p.slot, s.shard.units, `${run.id}/${s.shard.name}`, s.shard.memMb)
      this.d.log(`run ${run.id}: ${s.shard.name} on ${p.box} slot ${p.slot} (${p.how}) after a ${s.waitedSecs}s wait`)
    }
    s.t0 = this.d.now()
    if (sig.aborted) return s.why ?? 'cancelled'
    return null
  }

  /**
   * A shard's box did not start, or the upload to it failed, before any test ran there: the code under test is not at
   * fault. The run ends as not started (exit 3), so the CLI runs it here at once, as for a missed start deadline;
   * before, it ended as a failure (exit 1) and the caller saw failing tests. It counts toward the outage pause.
   */
  private startFailed(run: Run, s: ShardRun, why: string, result: (code: number | null, reason?: string) => ShardResult): ShardResult {
    // signed out (a 401): not an outage, and the caller gets the signed-out reason, not the raw error (#14)
    const signedOut = this.auth.why()
    // (a stale 401, from a call that began before the last sign-in: not the raw text, which says to run `boat login`)
    if (isUnauthorized(why) || signedOut) why = signedOut ?? 'Boat answered 401 (signed out on this host?): the operator must run `boat login`; agents: do not run it, run here or wait (reason: boat-auth)'
    // a box start can't be interrupted: one that fails after the run was stopped (another shard's start failed first)
    // still failed, so it counts toward the outage pause (not an ssh host's: it says nothing about Boat)
    else if (!this.isSsh(s.box)) this.outage.failed(s.box, why)
    if (s.ac.signal.aborted) return result(null, s.why ?? 'cancelled')
    run.notStart?.(why)
    return result(null, why)
  }

  /** Start a placed box once, however many of its shards ask (they share the start). */
  private startBox(name: string): Promise<void> {
    let p = this.starting.get(name)
    if (!p) {
      p = this.pool.start(name)
      this.starting.set(name, p)
      p.finally(() => this.starting.delete(name)).catch(() => {})
    }
    return p
  }

  /** A shard gives its units back; the last shard on a box gives the box back to the pool. */
  private leave(s: ShardRun, repo: string, ran: boolean) {
    if (s.left) return
    s.left = true
    // a shard still waiting holds no units: only its claim goes
    if (s.wait) {
      this.dropWait(s.wait, repo)
      s.wait = null
    }
    // no slot: it waited and never got a box (it holds nothing)
    if (s.slot < 0) return
    if (this.packed(s.box)) {
      this.occupy(s.box, s.slot, s.shard.units, null)
      // a claim on the box takes the units first: the box stays busy for it
      this.serveClaim(s.box)
      if (this.occ.has(s.box)) return
    }
    const st = this.pool.d.db.box(s.box)?.state
    if (st === 'busy') this.pool.release(s.box, repo)
    else if (st === 'resuming' && !ran) this.pool.setState(s.box, 'stopped')
    this.quarantineIfBlocked(s.box)
  }

  follow(id: string, fn: (e: RunEvent) => void): (() => void) | null {
    const run = this.runs.get(id)
    if (!run) return null
    for (const e of run.events) fn(e)
    if (run.done) return () => {}
    run.subs.add(fn)
    return () => run.subs.delete(fn)
  }

  cancel(id: string, why: string): boolean {
    const run = this.runs.get(id)
    if (!run || run.done) return false
    this.d.log(`run ${id}: ${why}`)
    for (const s of run.shards) {
      s.fetch.abort()
      s.stop ??= why
      this.dropStealMove(run, s, why)
      if (!s.ac.signal.aborted) {
        s.why = why
        s.ac.abort()
      }
    }
    return true
  }

  resetQuarantine(): number {
    const n = this.pool.reset()
    // every box's repo blocks and counts (#100), and the repos' fault streaks
    for (const b of this.pool.boxes()) this.flags.clearRepos(b.name)
    this.repoFaults.clear()
    // the operator's call: a host's automatic returns start again from none
    this.sshRecheck.clear()
    this.sshReturns.clear()
    if (n) this.d.log(`reset: ${n} quarantined box(es) back as stopped`)
    return n
  }

  // ---- box speed and drains (boxspeed.ts)

  /** a box placement takes last (and an avoidSlow suite never): its score is at or above speed.slowAt, or (once slow)
   *  at or above speed.clearAt */
  isSlow(name: string): boolean {
    return this.slowJudge(name).slow
  }

  /**
   * The two speed signals: the run score (its shards against the same shards on other boxes) and the probe score (fixed
   * work, 2 probes or more to call a box slow). Either can make a box slow; the newer one wins when they disagree, so a
   * fresh normal probe clears a box judged on old shards, and fresh normal shards clear a stale slow probe. Three more
   * make a box slow on their own: high CPU steal, a slow disk under IO pressure (probes), and repeated timeout
   * failures (#53; the run score counts only passing shards, so a box whose slowness fails tests never scores slow).
   */
  private slowJudge(name: string): { slow: boolean; runSlow: boolean; probeSlow: boolean; stealSlow: boolean; diskSlow: boolean; timeoutSlow: boolean } {
    const c = this.d.cfg.boat.speed
    if (c.mode === 'off') return { slow: false, runSlow: false, probeSlow: false, stealSlow: false, diskSlow: false, timeoutSlow: false }
    // high CPU steal (#13): measured directly, so it needs no peers and no second sample
    const stealSlow = this.steal.high(name, this.d.now(), c)
    // a host expected to be slower than a Boat box is slow only past that (hosts[].slowBy)
    const thr = (this.flags.slowSince(name) != null ? c.clearAt : c.slowAt) * Math.max(1, this.slowBy(name))
    const run = this.scores.get(name)
    const pr = this.probeScores.get(name)
    const runSlow = !!run && run.score >= thr
    const probeSlow = !!pr && pr.probes >= 2 && pr.score >= thr
    const probeClears = !!pr && pr.score < thr && pr.last > (run?.last ?? 0)
    const runClears = !!run && run.score < thr && run.last > (pr?.last ?? 0)
    // the median of the last 3 probes and the newest one too: one fresh normal probe clears it
    const dthr = this.diskSlowBoxes.has(name) ? c.diskClearAt : c.diskSlowAt
    const diskSlow = !!pr && pr.probes >= 2 && pr.disk >= dthr && pr.diskLast >= dthr && pr.io >= c.diskIoPct
    const timeoutSlow = this.timeouts.high(name, this.d.now(), c)
    return { slow: (runSlow && !probeClears) || (probeSlow && !runClears) || stealSlow || diskSlow || timeoutSlow, runSlow, probeSlow, stealSlow, diskSlow, timeoutSlow }
  }

  /** the pool's filter for a suite: a usable box (not drained; boxstate.ts), no box under high CPU steal (#22), and no
   *  slow box for an avoidSlow suite. The DB state is the pool's (place() picks by state; a peek counts quarantined) */
  private boxRules(g: BoxFilter, suite: Suite): BoxFilter {
    const strict = !!suite.boat?.avoidSlow
    return { ...g, allow: (b) => g.allow(b) && usable(b, this.boxCtx(), { byState: false }) && !this.stealHigh(b.name) && !(strict && this.isSlow(b.name)) }
  }

  /** what boxView and usable read besides a box's row */
  private boxCtx(): BoxCtx {
    return {
      flags: this.flags, down: this.sshDown, now: this.d.now(),
      recheck: { get: (name) => {
        const b = this.pool.d.db.box(name)
        return b ? this.recheckPlan(b) : null
      } },
      removing: { get: (box) => this.ssh.removingWhy(box) },
    }
  }

  /** high CPU steal now (steal.ts): such a box gets no new shards until a newer sample clears it, or its sample ages out */
  stealHigh(name: string): boolean {
    const c = this.d.cfg.boat.speed
    return c.mode !== 'off' && this.steal.high(name, this.d.now(), c)
  }

  /** packing off: the slow free boxes of a size to hide from place(), when one that is not slow is free */
  private slowAvoid(env: string, size: string, only: BoxFilter): string[] {
    const fit = this.pool.boxes().filter((b) => b.env === env && b.size === size && (b.state === 'idle' || b.state === 'stopped') && only.allow(b))
    return fit.some((b) => !this.isSlow(b.name)) ? fit.filter((b) => this.isSlow(b.name)).map((b) => b.name) : []
  }

  /**
   * Score every box from runs.db, start or stop each box's slow clock, and (speed.mode retire) drain a box slow for
   * retireAfterMin, at most maxRetirePerDay a day. Then delete the drained boxes that are free.
   */

  refreshSpeed() {
    const c = this.d.cfg.boat.speed
    const now = this.d.now()
    let scores = new Map<string, BoxScore>()
    if (this.d.usage && c.mode !== 'off')
      try {
        scores = boxScores(this.d.usage.runsSince(now - (c.ageHours + c.nearHours) * 3_600_000), now, c, (b) => this.flags.scoreFrom(b))
      } catch (e) {
        this.d.log(`speed: could not read runs.db: ${(e as Error).message}`)
        scores = this.scores
      }
    this.scores = scores
    let pscores = new Map<string, ProbeScore>()
    if (this.d.usage && c.mode !== 'off')
      try {
        pscores = probeScores(this.d.usage.boxProbesSince(now - c.ageHours * 3_600_000), now, c.ageHours, (b) => this.flags.scoreFrom(b))
      } catch (e) {
        this.d.log(`speed: could not read the probes in runs.db: ${(e as Error).message}`)
        pscores = this.probeScores
      }
    this.probeScores = pscores
    // every row of boxes.db, hidden ones too (Boat off): the flags of a hidden Boat box (its drain, pause, slow mark,
    // scoreFrom) are kept for a later start with Boat on (S1, #72)
    const alive = new Set(this.pool.d.db.boxes().map((b) => b.name))
    for (const b of this.pool.boxes()) {
      const sc = this.scores.get(b.name)
      const ps = this.probeScores.get(b.name)
      const j = this.slowJudge(b.name)
      const slow = j.slow
      if (j.diskSlow) this.diskSlowBoxes.add(b.name)
      else this.diskSlowBoxes.delete(b.name)
      const was = this.flags.slowSince(b.name)
      const st = this.steal.latest(b.name, now, c)
      const to = this.timeouts.count(b.name, now, c)
      const said = `runs ${sc ? `${sc.score}x over ${sc.samples} shards` : '-'}, probes ${ps ? `${ps.score}x over ${ps.probes}` : '-'}, disk ${ps ? `${ps.disk}x at IO pressure ${ps.io}%` : '-'}, steal ${st ? `${st.pct}% (${st.src})` : '-'}${to.n ? `, ${to.n} timeout failure(s) from ${to.roots} worktree(s) in ${c.timeoutWindowMin} min` : ''}`
      if (slow && was == null) {
        this.flags.setSlow(b.name, now)
        this.d.log(`box ${b.name}: slow (${said}); placement takes it last`)
      } else if (!slow && was != null) {
        this.flags.setSlow(b.name, null)
        this.d.log(`box ${b.name}: no longer slow (${said})`)
      }
      const since = this.flags.slowSince(b.name)
      if (c.mode !== 'retire' || !slow || since == null || this.flags.drain(b.name) || now - since < c.retireAfterMin * 60_000) continue
      // judged on evidence from after it turned slow (a shard it ran, or a probe), not only on what made it slow
      const fresh = (j.runSlow && !!sc && sc.last > since) || ((j.probeSlow || j.diskSlow) && !!ps && ps.last > since) || (j.stealSlow && !!st && st.t > since)
      if (!fresh) continue
      // an ssh host is never deleted (it comes back by a recheck, §6.4): its retire does not count in maxRetirePerDay,
      // which keeps a fleet-wide slowdown from emptying the Boat pool
      const ssh = isSshRow(b)
      if (!ssh && this.flags.retiredSince(now - 86_400_000) >= c.maxRetirePerDay) continue
      const reason = `slow (${said}) for ${Math.round((now - since) / 60_000)} min`
      this.flags.setDrain(b.name, { at: now, by: 'retire', reason }, { count: !ssh })
      this.d.log(`box ${b.name}: drained (${reason}); ${ssh ? this.sshDrainNote() : 'it is deleted once free'}`)
    }
    this.flags.prune(alive, now)
    this.steal.keep(alive)
    this.timeouts.keep(alive)
    for (const b of this.diskSlowBoxes) if (!alive.has(b)) this.diskSlowBoxes.delete(b)
    for (const k of this.installFaults.keys()) if (!alive.has(k.slice(0, k.indexOf('#')))) this.installFaults.delete(k)
    for (const k of this.hangs.keys()) if (!alive.has(k)) this.hangs.delete(k)
    this.dropDrained()
  }

  /** delete the drained boxes that are free (idle or stopped, no shard on them and none waiting for them) */
  dropDrained(): string[] {
    const out: string[] = []
    for (const b of this.pool.boxes()) {
      const d = this.flags.drain(b.name)
      if (!d || this.occ.has(b.name) || this.claims.has(b.name)) continue
      if (this.pool.evict(b.name, `drained by ${d.by === 'operator' ? 'the operator' : d.by === 'install' ? 'an incomplete install' : d.by === 'hang' ? 'a hang' : 'retire'}: ${d.reason}`)) out.push(b.name)
    }
    return out
  }

  /** a box by its name, its Boat id, or the last 6 characters of its name */
  private findBox(q: string): BoxRow | { error: string } {
    const all = this.pool.boxes()
    const hit = all.find((b) => b.name === q || b.boatId === q)
    if (hit) return hit
    const m = all.filter((b) => b.name.endsWith(`-${q}`))
    if (m.length === 1) return m[0]
    if (!m.length && !this.boatOn) {
      // a Boat box of an earlier start with Boat on: hidden, not managed now (#72)
      const hidden = this.pool.d.db.boxes().filter((b) => !isSshRow(b))
      if (hidden.some((b) => b.name === q || b.boatId === q || b.name.endsWith(`-${q}`))) return { error: `no box ${q} in the pool (Boat is off on this machine; its Boat boxes are not managed)` }
    }
    return { error: m.length ? `${q} matches ${m.length} boxes: ${m.map((b) => b.name).join(', ')}` : `no box ${q} in the pool (test-broker box list lists them)` }
  }

  /** the operator drains a box: no new shards; it is deleted once free (now, when it is free already). An ssh host is
   *  never deleted: it gets no new shards until it is undrained (`kept`) */
  drainBox(q: string, reason: string | null): { box: string; state: string; deleted: boolean; kept?: boolean } | { error: string } {
    const b = this.findBox(q)
    if ('error' in b) return b
    const why = reason?.trim().slice(0, 300) || 'no reason given'
    this.flags.setDrain(b.name, { at: this.d.now(), by: 'operator', reason: why })
    const kept = isSshRow(b)
    this.d.log(`box ${b.name}: drained by the operator (${why}); ${kept ? 'an ssh host: no new shards until it is undrained' : 'it is deleted once free'}`)
    return { box: b.name, state: b.state, deleted: this.dropDrained().includes(b.name), ...(kept ? { kept: true } : {}) }
  }

  /** undo a drain (the operator's or retire's) of a box not deleted yet */
  undrainBox(q: string): { box: string; was: Drain } | { error: string } {
    const b = this.findBox(q)
    if ('error' in b) return b
    const was = this.flags.drain(b.name)
    if (!was || !this.flags.undrain(b.name)) return { error: `box ${b.name} is not drained` }
    this.d.log(`box ${b.name}: undrained by the operator (was: ${was.by}: ${was.reason})`)
    return { box: b.name, was }
  }

  /** what a log line says of an ssh host's automatic drain: it is kept and rechecked (§6.4) */
  private sshDrainNote(): string {
    const c = this.d.cfg.ssh
    return c.recheckFirstMin > 0 ? `an ssh host: kept, and rechecked from ${c.recheckFirstMin} min on` : 'an ssh host: kept (no rechecks: ssh.recheckFirstMin is 0)'
  }

  /**
   * `box pause`: no new shards, no probes on the sweep and no rechecks until `until` (null: until `box resume`). Shards
   * on it finish; a claim waiting for it gives up at once (and is placed elsewhere). A Boat box is never deleted for a
   * pause and keeps its place under maxBoxes (PoolDeps.keep). Pausing a paused box updates its until, and its reason
   * when one is given.
   */
  pauseBox(q: string, until: number | null, reason: string | null): { box: string; until: number | null; view: BoxView } | { error: string } {
    const b = this.findBox(q)
    if ('error' in b) return b
    const now = this.d.now()
    if (until != null && (!Number.isFinite(until) || until <= now)) return { error: `the pause of ${b.name} would end in the past` }
    const was = this.flags.pause(b.name)
    // a pause again with no --reason keeps the reason it had (`box pause X --for 4h` to extend it)
    const why = reason?.trim().slice(0, 300) || was?.reason || null
    this.flags.setPause(b.name, { at: was?.at ?? now, until, reason: why })
    const w = this.claims.get(b.name)
    if (w) this.giveUp(w, `box ${b.name} is paused`)
    this.d.log(`box ${b.name}: ${was ? 'pause updated' : 'paused'} by the operator (${until != null ? `until ${new Date(until).toISOString()}` : 'until resumed'}${why ? `: ${why}` : ''}); no new shards${this.occ.has(b.name) ? ', its shards finish' : ''}`)
    return { box: b.name, until, view: boxView(b, this.boxCtx()) }
  }

  /** `box resume`: end a pause (and an operator drain of the `box drain` alias, which shows as paused); was: the pause,
   *  or null when the box was not paused. An automatic drain stays. */
  resumeBox(q: string): { box: string; was: (Pause & { drain?: true }) | null } | { error: string } {
    const b = this.findBox(q)
    if ('error' in b) return b
    const p = this.flags.unpause(b.name)
    const d = this.flags.drain(b.name)
    const op = d?.by === 'operator' && this.flags.undrain(b.name) ? d : null
    const was = p ?? (op ? { at: op.at, until: null, reason: op.reason, drain: true as const } : null)
    if (was) this.d.log(`box ${b.name}: resumed by the operator (paused for ${Math.round((this.d.now() - was.at) / 60_000)} min${was.reason ? `: ${was.reason}` : ''})`)
    return { box: b.name, was }
  }

  /** the sweep: end each pause whose until passed */
  endPauses(): string[] {
    const now = this.d.now()
    const out: string[] = []
    for (const b of this.pool.boxes()) {
      const p = this.flags.pause(b.name)
      if (!p || p.until == null || p.until > now) continue
      this.flags.unpause(b.name)
      out.push(b.name)
      this.d.log(`box ${b.name}: pause ended (paused for ${Math.round((now - p.at) / 60_000)} min: ${p.reason ?? 'no reason given'})`)
    }
    return out
  }

  /** `box reset <box>`: its quarantine, fail counts and hold; for an ssh host also its down mark and recheck counts.
   *  Not a pause, nor an automatic drain. cleared: what it cleared (empty: nothing to reset). */
  resetBox(q: string): { box: string; cleared: string[] } | { error: string } {
    const b = this.findBox(q)
    if ('error' in b) return b
    const cleared = this.resetOne(b)
    if (cleared.length) this.d.log(`box ${b.name}: reset by the operator (${cleared.join(', ')} cleared)`)
    return { box: b.name, cleared }
  }

  /**
   * `box reset <box> --drain` (the op `resetDrain`, #78): what `box reset <box>` clears, and the box's automatic drain
   * (retire, hang, install). What follows is what a passing recheck (§6.4) leaves: the slow mark goes, its speed
   * counts only shards and probes from now on, and its timeout, steal, slow-disk, hang and install-fault counts are
   * cleared (else old samples or one more fault would drain it again at once). An ssh host is also cleaned before its
   * next shard, as at a start: what is left in its slots is killed, and after an install drain the installs of the
   * drain's repo (every repo, with none) are reset in each slot (sshCleanup; never while a shard of ours is on it;
   * until then it takes no shard). A Boat box is then kept while it still has work (a drained one is deleted once
   * free, so there is no recheck to do). An operator drain (the old `box drain`) shows as a pause and stays: `box
   * resume` ends it. drain: the automatic drain it removed, or null.
   */
  resetDrain(q: string): { box: string; cleared: string[]; drain: Drain | null } | { error: string } {
    const b = this.findBox(q)
    if ('error' in b) return b
    const cleared = this.resetOne(b)
    const d = this.flags.drain(b.name)
    const drain = d && d.by !== 'operator' ? d : null
    if (drain) {
      const now = this.d.now()
      this.flags.undrain(b.name)
      this.flags.setScoreFrom(b.name, now)
      this.timeouts.forget(b.name)
      this.steal.forget(b.name)
      this.diskSlowBoxes.delete(b.name)
      this.hangs.delete(b.name)
      for (const k of [...this.installFaults.keys()]) if (k.startsWith(`${b.name}#`)) this.installFaults.delete(k)
      this.sshRecheck.delete(b.name)
      if (isSshRow(b)) {
        this.sshClean.delete(b.name)
        if (drain.by === 'install') this.sshInstallReset.set(b.name, drain.repo ?? null)
      }
      cleared.push(`${drain.by} drain`)
    }
    if (cleared.length) this.d.log(`box ${b.name}: reset by the operator (${cleared.join(', ')} cleared)${drain ? ` (the drain was: ${drain.reason})` : ''}`)
    if (drain) this.refreshSpeed()
    if (drain && isSshRow(b) && this.sshStarted) this.track(this.sshCleanup())
    return { box: b.name, cleared, drain }
  }

  /** what `box reset <box>` clears on one box; returns what it cleared */
  private resetOne(b: BoxRow): string[] {
    const cleared = this.pool.resetBox(b.name)
    const marks = Object.values(this.flags.clearRepos(b.name))
    for (const boxes of this.repoFaults.values()) boxes.delete(b.name)
    if (marks.some((m) => m.blockedAt != null)) cleared.push('repo blocks')
    if (marks.some((m) => m.blockedAt == null)) cleared.push('repo fail counts')
    if (isSshRow(b)) {
      if (this.sshDown.delete(b.name)) cleared.push('down mark')
      this.sshDownTimes.delete(b.name)
      const r = this.sshRecheck.get(b.name)
      if (this.sshReturns.get(b.name)?.length || r?.stopped) cleared.push('recheck counts')
      this.sshReturns.delete(b.name)
      if (r?.stopped) this.sshRecheck.delete(b.name)
    }
    return cleared
  }

  /** `box show`: one box in detail, with its last 20 events from runs.db (state changes and probes, newest first) */
  boxDetail(q: string): Record<string, unknown> | { error: string } {
    const found = this.findBox(q)
    if ('error' in found) return found
    const b = found
    const now = this.d.now()
    const c = this.d.cfg.boat.speed
    const ssh = isSshRow(b)
    const sc = this.scores.get(b.name)
    const since = this.flags.slowSince(b.name)
    const units = ssh ? (this.ssh.cap(b.name)?.units ?? 0) : (SIZE_UNITS[b.size] ?? 1)
    const memMb = ssh ? (this.ssh.cap(b.name)?.memMb ?? 0) : units * UNIT_MEM_MB
    const r = recheckUsable(b, this.boxCtx()) ? this.recheckPlan(b) : null
    let events: unknown[] = []
    try {
      events = this.d.usage?.boxHistory(b.name, 20) ?? []
    } catch (e) {
      this.d.log(`box show: could not read runs.db: ${(e as Error).message}`)
    }
    return {
      box: b.name, view: boxView(b, this.boxCtx()),
      row: {
        env: b.env, size: b.size, state: b.state, since: b.since, lastRepo: b.lastRepo, lastUsed: b.lastUsed, createdAt: b.createdAt,
        ...(ssh ? { kind: 'ssh', host: sshHostName(b.name), slots: this.ssh.cap(b.name)?.slots ?? null } : { kind: 'boat', boatId: b.boatId }),
        units, unitsUsed: (this.occ.get(b.name) ?? []).filter((x) => x !== null).length, memMb, memUsedMb: memMb - this.memFree(b.name),
        holdUntil: b.holdUntil ?? null,
      },
      speed: { score: sc?.score ?? null, samples: sc?.samples ?? 0, slow: this.isSlow(b.name), slowMin: since != null ? Math.round((now - since) / 60_000) : null, scoreFrom: this.flags.scoreFrom(b.name) },
      probe: this.probeScores.get(b.name) ?? null,
      probedMin: this.probedAt.has(b.name) ? Math.round((now - this.probedAt.get(b.name)!) / 60_000) : null,
      probing: this.probing.has(b.name),
      steal: ((st) => (st ? { pct: st.pct, src: st.src, min: Math.round((now - st.t) / 60_000) } : null))(this.steal.latest(b.name, now, c)),
      infraFails: b.infraFails, reason: b.reason,
      repos: this.repoView(b.name),
      drain: this.flags.drain(b.name), pause: this.flags.pause(b.name),
      down: ((d) => (d ? { min: Math.round((now - d.since) / 60_000), why: d.why } : null))(this.sshDown.get(b.name)),
      recheck: r ? (r.stopped ? { stopped: true } : { at: r.at, inMin: Math.max(0, Math.ceil((r.at - now) / 60_000)), stepMin: r.stepMin }) : null,
      events,
    }
  }

  /** a box's repo marks for `box show` (#100): each repo's infra fails in a row there, and its block (endsMin: when it ends) */
  private repoView(box: string): { repo: string; fails: number; reason: string; at: number; blockedAt: number | null; endsMin: number | null }[] {
    const now = this.d.now()
    return Object.keys(this.flags.repoMarks(box)).flatMap((r) => {
      // a block that ended goes here (repoBlock)
      this.repoBlock(box, r)
      const m = this.flags.repoMark(box, r)
      // a count with no failure for 24 h counts as 0 (repoFails): not shown
      if (!m || (m.blockedAt == null && this.repoFails(box, r) === 0)) return []
      const end = m.blockedAt != null ? m.blockedAt + REPO_BLOCK_MS : null
      return [{ repo: r, fails: m.fails, reason: m.reason, at: m.at, blockedAt: m.blockedAt ?? null, endsMin: end != null ? Math.max(0, Math.ceil((end - now) / 60_000)) : null }]
    })
  }

  /** every box with its speed and drain, slowest first (test-broker boxes) */
  boxesView() {
    const c = this.d.cfg.boat.speed
    const now = this.d.now()
    const ctx = this.boxCtx()
    const boxes = this.pool.boxes().map((b) => {
      const sc = this.scores.get(b.name)
      const since = this.flags.slowSince(b.name)
      return {
        name: b.name, env: b.env, size: b.size, state: b.state, lastRepo: b.lastRepo,
        score: sc?.score ?? null, samples: sc?.samples ?? 0, slow: this.isSlow(b.name),
        probe: this.probeScores.get(b.name) ?? null, probedMin: this.probedAt.has(b.name) ? Math.round((now - this.probedAt.get(b.name)!) / 60_000) : null, probing: this.probing.has(b.name),
        slowMin: since != null ? Math.round((now - since) / 60_000) : null, drain: this.flags.drain(b.name), infraFails: b.infraFails,
        blocked: this.repoBlocks(b.name).map(([r]) => r),
        steal: ((st) => (st ? { pct: st.pct, src: st.src, min: Math.round((now - st.t) / 60_000) } : null))(this.steal.latest(b.name, now, c)),
        ...this.sshView(b),
        view: boxView(b, ctx),
      }
    })
    boxes.sort((x, y) => Math.max(y.score ?? 0, y.probe?.score ?? 0) - Math.max(x.score ?? 0, x.probe?.score ?? 0) || x.name.localeCompare(y.name))
    // Boat off: how many Boat rows of an earlier start the pool hides (#72). Only then: with Boat on the reply is as before
    const hidden = this.boatOn ? {} : { hiddenBoatRows: this.pool.d.db.boxes().filter((b) => !isSshRow(b)).length }
    return { speed: c, retiredToday: this.flags.retiredSince(now - 86_400_000), boxes, ...hidden }
  }

  // ---- probes (probe.ts): a fixed speed and health check on idle running boxes

  /** probes at most this many boxes at once */
  static readonly PROBES_AT_ONCE = 2

  /** start the probes due now (the sweep, every minute): idle running boxes, after each start, then every probeEveryMin */
  probeDue(): string[] {
    const c = this.d.cfg.boat.speed
    if (c.mode === 'off' || c.probeEveryMin <= 0) return []
    const now = this.d.now()
    const out: string[] = []
    for (const b of this.pool.boxes()) {
      if (this.probing.size >= BoatRuns.PROBES_AT_ONCE) break
      if (!this.probeable(b) || now - b.lastUsed < c.probeIdleSec * 1000 || now - b.since < c.probeIdleSec * 1000) continue
      const last = this.probedAt.get(b.name) ?? 0
      if (now - last < c.probeEveryMin * 60_000 && (this.startedAt.get(b.name) ?? 0) <= last) continue
      out.push(b.name)
      this.track(this.probe(b.name))
    }
    return out
  }

  /** a box a probe may run on now: idle and running, no shard on it or waiting for it, usable (not drained or paused),
   *  not probing; an ssh host only once its startup cleanup is done (an earlier daemon's shards may still run there).
   *  `request`: the operator's `box probe`, which a pause does not stop (probeUsable) */
  private probeable(b: BoxRow, request = false): boolean {
    return b.state === 'idle' && (request ? probeUsable(b, this.boxCtx()) : usable(b, this.boxCtx())) && !!b.boatId && !this.occ.has(b.name) && !this.claims.has(b.name) && !this.probing.has(b.name) && !(isSshRow(b) && !this.sshClean.has(b.name))
  }
  /** an ssh host a recheck probe may run on (quarantined, or an automatic drain): nothing of ours on it, not paused
   *  or drained by the operator, not probing */
  private recheckable(b: BoxRow): boolean {
    return recheckUsable(b, this.boxCtx()) && isSshRow(b) && !!b.boatId && !this.occ.has(b.name) && !this.probing.has(b.name)
  }

  /**
   * Probe one box. A fault (an I/O error, a full disk, git gone, an exec that failed or timed out) charges the box
   * (infraFailLimit in a row quarantines it); an ssh host the probe cannot reach (exit 255) is down instead (no charge).
   * Aborted when the box leaves idle (a shard took it): then nothing is recorded and the probe is killed on the box.
   * `recheck`: a quarantined ssh host's recheck (sshRecheckDue): a fault charges nothing, it only keeps the host out.
   */
  async probe(name: string, o: { recheck?: boolean; request?: boolean } = {}): Promise<{ box: string; aborted: boolean; result: ProbeResult | null; faults: string[]; secs: number; t?: number }> {
    const b = this.pool.d.db.box(name)
    if (!b || !(o.recheck ? this.recheckable(b) : this.probeable(b, o.request))) return { box: name, aborted: true, result: null, faults: [], secs: 0 }
    const c = this.d.cfg.boat.speed
    const ac = new AbortController()
    this.probing.set(name, ac)
    const t0 = this.d.now()
    const w0 = Date.now()
    this.probedAt.set(name, t0)
    try {
      const r = await this.d.boat.exec(b.boatId!, probeCommand(c.probeCpuMb, c.probeDiskMb), { timeoutSec: c.probeTimeoutSec, signal: ac.signal })
      const secs = Math.round((Date.now() - w0) / 100) / 10
      if (ac.signal.aborted) {
        const id = b.boatId!
        this.track(this.d.boat.exec(id, probeKillCommand(), { timeoutSec: 30 }).catch(() => {}))
        this.d.log(`box ${name}: probe stopped (the box left idle)`)
        return { box: name, aborted: true, result: null, faults: [], secs }
      }
      // Boat is updating the sandbox (#26): no probe result, and not a box fault
      if (r.notReady) {
        this.markNotReady(name, `probe: ${r.notReady}`)
        return { box: name, aborted: false, result: null, faults: [], secs }
      }
      const res = parseProbe(r.out)
      const faults = r.code === 124 ? [`the probe timed out after ${c.probeTimeoutSec}s`] : r.code !== 0 ? [`the probe exec failed (${r.code == null ? 'no exit status' : `exit ${r.code}`})`] : probeFaults(res, c.probeMinFreeGb)
      // an ssh host is scored against the Boat size with as many CPUs, and is never a peer of those boxes (#42)
      const size = isSshRow(b) ? `ssh:${this.ssh.peerSize(name)}` : b.size
      this.record(() => this.d.usage!.boxProbe({ t: t0, box: name, size, secs, cpu1: res.cpu1, cpuN: res.cpuN, write: res.write, read: res.read, repoSecs: res.repoSecs, repoMb: res.repoMb, freeGb: res.freeGb, memMb: res.memMb, ioSome: res.ioSome, load1: res.load1, ok: !faults.length, faults }))
      this.d.log(`box ${name}: probe ${faults.length ? `FAULT (${faults.join('; ')})` : 'ok'} in ${secs}s: cpu ${res.cpu1}s/${res.cpuN}s, disk ${res.write}s/${res.read}s${res.repoMb != null ? `, repo ${res.repoMb} MB in ${res.repoSecs}s` : ''}, ${res.freeGb} GB free`)
      if (faults.length && !o.recheck) {
        if (isSshRow(b) && r.code === 255) this.sshMarkDown(name, `probe: ${faults.join('; ')}: ${r.out.trim().slice(-200)}`.slice(0, 400))
        else this.pool.charge(name, `probe: ${faults.join('; ')}`.slice(0, 400))
      }
      if (res.steal != null && res.stealTicks != null && this.steal.record(name, { pct: res.steal, ticks: res.stealTicks, t: this.d.now(), src: 'probe' }, c) && res.steal >= c.stealSlowPct)
        this.d.log(`box ${name}: probe saw CPU steal ${res.steal}% (the VM's host took that share of the CPU time the box wanted)`)
      this.refreshSpeed()
      return { box: name, aborted: false, result: res, faults, secs, t: t0 }
    } finally {
      this.probing.delete(name)
    }
  }

  /** `test-broker box probe <box>`: probe an idle running box now (a stopped box is not started for it) */
  async probeBox(q: string): Promise<{ box: string; aborted: boolean; faults: string[]; secs: number; result: ProbeResult | null; score: ProbeScore | null } | { error: string }> {
    const b = this.findBox(q)
    if ('error' in b) return b
    // a paused box is probed on request (a check after updates, before `box resume`)
    if (!this.probeable(b, true)) return { error: `box ${b.name} is ${this.probing.has(b.name) ? 'being probed now' : this.flags.drain(b.name) ? 'drained' : b.state === 'idle' ? 'held for a shard' : b.state}: only an idle running box is probed (a stopped one would cost a start)` }
    const { t: _t, ...r } = await this.probe(b.name, { request: true })
    return { ...r, score: this.probeScores.get(b.name) ?? null }
  }

  ownerGone(owner: string) {
    for (const r of this.runs.values()) if (r.owner === owner && !r.done) this.cancel(r.id, 'cancelled: the caller went away')
  }

  // ---- the warm pool (Part B of the spec): keep warm only what the load needs

  /** who tests where: runs and hints (`test-broker hint`) */
  readonly activity = new Activity()
  /** per pool: the units busy or claimed, once a minute over the last RECENT_MS */
  private load = new Map<string, { t: number; units: number }[]>()
  /** per repo: units per active agent, learned from runs.db */
  private upa = new Map<string, { v: number | null; at: number }>()

  /** an agent's hint: it works in `root`, tests are likely soon; `gone`: the worktree is gone. Never fails. */
  hint(o: { root: string; repo?: string; cfg?: RepoConfig; ttlMs?: number; gone?: boolean }) {
    if (o.gone) {
      if (this.activity.gone(o.root)) this.d.log(`hint: ${o.root} is gone`)
      return
    }
    if (!o.repo || !o.cfg?.boat) return
    this.activity.hint(o.root, o.repo, this.envOf(o.cfg), o.ttlMs ?? this.d.cfg.boat.hintTtlMin * 60_000, this.d.now())
  }

  /** after a restart: the worktrees that ran a test in the last 30 min count as active again (their config names the pool) */
  private seedActivity() {
    if (!this.d.usage) return
    try {
      const now = this.d.now()
      const seen = new Set<string>()
      for (const r of this.d.usage.runsSince(now - 30 * 60_000).reverse()) {
        if (seen.has(r.root)) continue
        seen.add(r.root)
        try {
          const cfg = loadRepoConfig(r.root)
          if (cfg.boat) this.activity.run(r.root, r.repo, this.envOf(cfg), r.startedAt)
        } catch {}
      }
    } catch (e) {
      this.d.log(`warm: could not read runs.db: ${(e as Error).message}`)
    }
  }

  /** one sample per pool: the units its shards hold or wait for now */
  sampleLoad() {
    const now = this.d.now()
    const per = new Map<string, number>()
    for (const b of this.pool.boxes()) {
      // the warm pool is Boat's: ssh hosts are always on
      if (isSshRow(b)) continue
      if (!per.has(b.env)) per.set(b.env, 0)
      const used = this.d.cfg.boat.packing ? (this.occ.get(b.name) ?? []).filter((x) => x !== null).length : ['busy', 'resuming', 'creating'].includes(b.state) ? (SIZE_UNITS[b.size] ?? 1) : 0
      per.set(b.env, per.get(b.env)! + used)
    }
    for (const w of this.claims.values()) {
      const env = this.pool.d.db.box(w.box)?.env
      if (env) per.set(env, (per.get(env) ?? 0) + w.units)
    }
    for (const [env, units] of per) {
      const a = (this.load.get(env) ?? []).filter((x) => now - x.t < RECENT_MS)
      a.push({ t: now, units })
      this.load.set(env, a)
    }
  }

  private unitsPerAgent(repo: string): number {
    const now = this.d.now()
    let c = this.upa.get(repo)
    if (!c || now - c.at > UPA_TTL_MS) {
      let v: number | null = null
      if (this.d.usage)
        try {
          v = unitsPerAgent(this.d.usage, repo, now)
        } catch (e) {
          this.d.log(`warm: units per agent of ${repo}: ${(e as Error).message}`)
        }
      c = { v, at: now }
      this.upa.set(repo, c)
    }
    return c.v ?? 1
  }

  /** The warm target of every pool now, and the idle boxes past it (they stop after shortIdleMin). */
  warmPlan(): WarmView[] {
    // the warm pool is Boat's
    if (!this.boatOn) return []
    const now = this.d.now()
    // a paused box is not in the warm target: it serves no shard (its idle stop is the usual one)
    const boxes = this.pool.boxes().filter((b) => b.state !== 'quarantined' && !isSshRow(b) && !this.flags.pause(b.name))
    const agents = this.activity.active(now)
    const envs = new Set([...boxes.map((b) => b.env), ...agents.map((a) => a.env)])
    const s = this.pool.lastStarts
    const guard = startsGuard(s && Math.floor(s.at / 86_400_000) === Math.floor(now / 86_400_000) ? s : null, this.d.cfg.boat.startsReserve)
    const out: WarmView[] = []
    for (const env of envs) {
      const mine = boxes.filter((b) => b.env === env)
      const dRecent = p90((this.load.get(env) ?? []).filter((x) => now - x.t < RECENT_MS).map((x) => x.units))
      const byRepo = new Map<string, number>()
      for (const a of agents) if (a.env === env) byRepo.set(a.repo, (byRepo.get(a.repo) ?? 0) + 1)
      let dAgents = 0
      for (const [repo, n] of byRepo) dAgents += n * this.unitsPerAgent(repo)
      dAgents = Math.round(dAgents * 100) / 100
      const boxUnits = Math.max(1, ...mine.map((b) => SIZE_UNITS[b.size] ?? 1))
      const targetUnits = warmUnits({ dRecent, dAgents, active: this.activity.ranRecently(env, now), boxUnits })
      const past = guard ? [] : pastTarget(mine, targetUnits, (z) => SIZE_UNITS[z] ?? 1)
      out.push({ env, targetUnits, dRecent, dAgents, agents: [...byRepo.values()].reduce((a, b) => a + b, 0), startsGuard: guard, pastTarget: past })
    }
    return out
  }

  /** the sweep with the warm pool: an idle box past its pool's warm target stops after shortIdleMin, not idleStopMin */
  private async sweepWarm() {
    this.sampleLoad()
    const past = new Set(this.warmPlan().flatMap((w) => w.pastTarget))
    const short = Math.min(this.d.cfg.boat.shortIdleMin, this.d.cfg.boat.idleStopMin) * 60
    return this.pool.sweep((b) => (past.has(b.name) ? { sec: short, reason: EARLY_STOP_REASON } : null))
  }

  /** an ssh host's own fields for status and boxes (#42): kind, host, its units and RAM, used and free */
  /** down: since when (min) and why it did not answer; recheck: a quarantined host's next recheck (min from now, 0:
   *  due), or stopped */
  private sshView(b: BoxRow): { kind?: 'ssh'; host?: string; units?: number; unitsUsed?: number; memMb?: number; memUsedMb?: number; slots?: number; down?: { min: number; why: string } | null; recheck?: { inMin: number } | { stopped: true } | null } {
    const c = isSshRow(b) ? this.ssh.cap(b.name) : null
    if (!c) return {}
    const now = this.d.now()
    const d = this.sshDown.get(b.name)
    const r = recheckUsable(b, this.boxCtx()) ? this.recheckPlan(b) : null
    return {
      kind: 'ssh', host: sshHostName(b.name)!, units: c.units, unitsUsed: (this.occ.get(b.name) ?? []).filter((x) => x !== null).length, memMb: c.memMb, memUsedMb: c.memMb - this.memFree(b.name), slots: c.slots,
      down: d ? { min: Math.round((now - d.since) / 60_000), why: d.why } : null,
      recheck: r ? (r.stopped ? { stopped: true } : { inMin: Math.max(0, Math.ceil((r.at - now) / 60_000)) }) : null,
    }
  }

  status() {
    const now = this.d.now()
    return {
      ssh: { mode: this.ssh.cfg.mode, ...(this.ssh.cfg.mode === 'trial' ? { trialShare: this.ssh.cfg.trialShare } : {}), hosts: this.ssh.on ? this.ssh.cfg.hosts.map((h) => h.name) : [] },
      agents: this.activity.active(now).map((a) => ({ repo: a.repo, worktree: a.root, source: a.source })),
      warm: this.warmPlan(),
      boxes: this.pool.boxes().map((b) => ({ name: b.name, env: b.env, size: b.size, state: b.state, lastRepo: b.lastRepo, reason: b.reason, speed: this.scores.get(b.name)?.score ?? null, slow: this.isSlow(b.name), drained: this.flags.drain(b.name)?.by ?? null, view: boxView(b, this.boxCtx()), ...(isSshRow(b) ? this.sshView(b) : this.d.cfg.boat.packing ? { units: SIZE_UNITS[b.size] ?? 1, unitsUsed: (this.occ.get(b.name) ?? []).filter((x) => x !== null).length, memMb: (SIZE_UNITS[b.size] ?? 1) * UNIT_MEM_MB, memUsedMb: (SIZE_UNITS[b.size] ?? 1) * UNIT_MEM_MB - this.memFree(b.name) } : {}) })),
      runs: [...this.runs.values()].map((r) => ({ id: r.id, repo: r.repo, suite: r.suite, done: r.done, startedAt: r.startedAt, root: r.root, ...(r.branch ? { branch: r.branch } : {}), where: this.runWhere(r), shards: r.shards.map((s) => ({ name: s.shard.name, box: s.box, ...(this.isSsh(s.box) ? { kind: 'ssh', host: sshHostName(s.box) } : {}), slot: s.slot, units: s.shard.units, memMb: s.shard.memMb, started: s.started, ...(s.wait ? { waiting: { etaSec: Math.round(s.wait.etaSec), limitSec: Math.round(s.wait.limitSec) } } : s.waitedSecs != null ? { waitedSecs: s.waitedSecs } : {}) })) })),
      packing: this.d.cfg.boat.packing,
      starts: this.pool.lastStarts,
      outage: this.outage.view(),
      auth: this.auth.view(),
    }
  }

  private prune() {
    const now = this.d.now()
    for (const [id, r] of this.runs) if (r.done && now - r.doneAt > KEEP_DONE_MS) this.runs.delete(id)
  }

  /** Delete free (idle or stopped) boxes of a size this machine no longer uses. A busy one goes at its next sweep. */
  dropOffSizes(): string[] {
    const on = this.d.cfg.boat.sizes as string[]
    return this.pool.boxes().filter((b) => !on.includes(b.size) && this.pool.evict(b.name, `size ${b.size} is off (boat.sizes)`)).map((b) => b.name)
  }

  /** every 5 min: reconcile with `boat list` (Boat on only), and the speed scores */
  reconcileTick() {
    if (this.boatOn) this.track(this.pool.reconcile().catch((e) => this.d.log(`reconcile: ${(e as Error).message}`)))
    this.refreshSpeed()
  }

  /** every minute: the ssh hosts' upkeep, pauses, drains, probes; Boat's idle stop and old boxes (Boat on only); tidy */
  sweepTick() {
    // an ssh host whose cleanup failed at start (down then): tried again
    if (this.sshStarted) {
      // hosts a reload took out (or changed) that are free now
      this.sshFinish()
      this.track(this.sshCleanup())
      this.track(this.sshDownCheck())
      this.sshRecheckDue()
    }
    this.endPauses()
    if (this.boatOn) this.dropOffSizes()
    this.dropDrained()
    this.probeDue()
    if (this.boatOn) this.track(this.sweepWarm().catch((e) => this.d.log(`sweep: ${(e as Error).message}`)))
    this.track(this.tidy().catch((e) => this.d.log(`tidy: ${(e as Error).message}`)))
  }

  /** every 15 min: a `boat limits` snapshot (Boat on only), and runs.db's prune */
  planTick() {
    if (this.boatOn) this.track(this.snapPlan())
    // runs.db keeps a year
    this.record(() => this.d.usage!.prune(this.d.now() - 365 * 86_400_000))
  }

  /** reconcile with `boat list` now and every 5 min; sweep idle and old boxes every minute */
  startTimers(): () => void {
    this.reconcileTick()
    this.planTick()
    const a = setInterval(() => this.reconcileTick(), 5 * 60_000)
    const b = setInterval(() => this.sweepTick(), 60_000)
    const c = setInterval(() => this.planTick(), 15 * 60_000)
    return () => {
      clearInterval(a)
      clearInterval(b)
      clearInterval(c)
    }
  }

  /** ssh hosts whose cleanup is done: only these take shards (placeSsh, peeks) */
  private sshClean = new Set<string>()
  /** ssh hosts whose install drain was ended by hand (resetDrain): the cleanup also resets that repo's installs (null:
   *  every repo) */
  private sshInstallReset = new Map<string, string | null>()
  private sshCleaning = new Set<string>()
  private sshStarted = false

  /**
   * The ssh hosts, once this daemon owns the socket (main.ts calls it after listen(): a second daemon started by
   * mistake must not touch the live one's hosts): their rows as the config says, a row left busy by the last daemon
   * idle again, then every slot of every host cleaned (sshCleanup). A host takes no shard until its cleanup is done.
   */
  async startSsh() {
    this.sshStarted = true
    this.ssh.sync(this.pool, this.d.now())
    for (const b of this.pool.boxes()) if (isSshRow(b) && b.state === 'busy') this.pool.setState(b.name, 'idle', { reason: 'busy when test-brokerd started' })
    // a reload before this point: nothing of ours is on a host yet
    this.sshFinish()
    await this.sshCleanup()
  }

  /** something of ours on an ssh host: a shard (its units), a claim, a probe, a cleanup, a down check or a recheck */
  private sshBusy(box: string): boolean {
    return this.occ.has(box) || this.claims.has(box) || this.probing.has(box) || this.sshCleaning.has(box) || this.sshDownChecking.has(box) || this.sshRechecking.has(box)
  }

  /**
   * Another host row on the same machine and login (by `host` and `user`, not the name: a host renamed by a reload is
   * the old row removing and a new row added) that is on its way out or has anything of ours on it. A slot cleanup
   * (kill-all) on this row would kill that row's shards: none runs while this is true.
   */
  private sshTwinBusy(box: string): boolean {
    const h = this.ssh.host(box)
    if (!h) return false
    const me = login(h)
    for (const b of this.pool.boxes()) {
      if (b.name === box || !isSshRow(b)) continue
      const o = this.ssh.host(b.name)
      if (o && login(o) === me && (this.sshBusy(b.name) || this.ssh.removingWhy(b.name))) return true
    }
    return false
  }

  /**
   * The hosts on their way out (a reload, ssh-hosts.ts) that are free now: one removed loses its row, its connection,
   * its down and recheck state; one whose host or user changed gets a new row under its name and its new connection,
   * cleaned (sshCleanup) before its first shard. A host with anything of ours on it waits: the sweep calls this every
   * minute, a reload at once. Returns the boxes done.
   */
  sshFinish(): string[] {
    if (!this.sshStarted) return []
    const done: string[] = []
    let replaced = false
    for (const name of this.ssh.removingNames()) {
      const box = sshBoxName(name)
      if (this.sshBusy(box)) continue
      const old = this.ssh.host(box)
      const how = this.ssh.finish(name)
      const row = this.pool.d.db.box(box)
      if (row) dropRow(this.pool, row)
      for (const m of [this.sshDown, this.sshDownTimes, this.sshRecheck, this.sshReturns, this.probedAt, this.startedAt, this.sshInstallReset]) m.delete(box)
      this.sshClean.delete(box)
      // the old machine's marks go: an automatic drain (retire, hang, install) and the slow mark. The operator's marks
      // (a pause, an operator drain of the old `box drain`) are about the name: a replaced host keeps them (`box
      // resume` ends both), a removed one loses them (#78)
      const d = this.flags.drain(box)
      if (how !== 'replaced' || (d && d.by !== 'operator')) this.flags.undrain(box)
      if (how !== 'replaced') this.flags.unpause(box)
      this.flags.setSlow(box, null)
      // nor its speed: shard times, steal, timeouts, scores, probes and the box's own faults are the old machine's
      this.sshEta.delete(box)
      this.steal.forget(box)
      this.timeouts.forget(box)
      this.scores.delete(box)
      this.probeScores.delete(box)
      this.diskSlowBoxes.delete(box)
      this.hangs.delete(box)
      this.notReadyUntil.delete(box)
      this.notReadySeen.delete(box)
      for (const m of [this.installFaults, this.lost]) for (const k of [...m.keys()]) if (k.startsWith(`${box}#`)) m.delete(k)
      if (how === 'replaced') {
        replaced = true
        // runs.db keeps the old machine's shards and probes under this name: the speed counts only newer ones
        this.flags.setScoreFrom(box, this.d.now())
        const kept = this.flags.pause(box) || this.flags.drain(box)?.by === 'operator'
        this.d.log(`box ${box}: ssh host ${old ? login(old) : name} is free: replaced by the new one (cleaned before its first shard)${kept ? '; still paused: test-broker box resume puts it in rotation' : ''}`)
        this.ssh.addRow(this.pool, name, this.d.now())
      } else this.d.log(`box ${box}: removed (no shard of ours on it; taken out of the config by a reload)`)
      done.push(box)
    }
    // a host replaced, or one waiting for its twin (a renamed host) to be free: cleaned now
    if (replaced || done.length) this.track(this.sshCleanup())
    return done
  }

  /** Kill what is left in every slot of each ssh host not cleaned yet (an earlier daemon's shards). Only before the
   *  host's first shard of this daemon: nothing of ours runs there. A host that fails stays out of use; the sweep
   *  tries it again. */
  async sshCleanup() {
    await Promise.all(
      // never on a host with a shard of ours, nor one on its way out (it goes), nor a machine another row still uses
      // (a host renamed by a reload: the old row's shards run there)
      this.pool.boxes().filter((b) => isSshRow(b) && b.boatId && !this.sshClean.has(b.name) && !this.sshCleaning.has(b.name) && !this.occ.has(b.name) && !this.ssh.removingWhy(b.name) && !this.sshTwinBusy(b.name)).map(async (b) => {
        this.sshCleaning.add(b.name)
        try {
          const r = await this.d.boat.exec(b.boatId!, sshKillAllCommand(), { timeoutSec: 60 }).catch((e) => ({ code: null, out: (e as Error).message }))
          if (r.code === 0) {
            // an install drain ended by hand (resetDrain): the installs are reset too, as its recheck would
            const repo = this.sshInstallReset.get(b.name)
            if (repo !== undefined) {
              const x = await this.d.boat.exec(b.boatId!, allSlotsInstallResetCommand(repo), { timeoutSec: 300 }).catch((e) => ({ code: null, out: (e as Error).message }))
              if (x.code !== 0) return void this.d.log(`box ${b.name}: install reset failed (${x.code}): ${x.out.trim().slice(-200)}; no shards until it works`)
              this.sshInstallReset.delete(b.name)
              this.d.log(`box ${b.name}: install reset of ${repo ?? 'every repo'} in each slot: ${x.out.trim().split('\n').at(-1)}`)
            }
            this.sshClean.add(b.name)
          } else this.d.log(`box ${b.name}: cleanup at start failed (${r.code}): ${r.out.trim().slice(-200)}; no shards until it works`)
        } finally {
          this.sshCleaning.delete(b.name)
        }
      }),
    )
  }

  // ---- ssh hosts that are down or quarantined come back on their own

  /** ssh hosts that did not answer (ssh exit 255 at a slot prep or a probe): no shards, no probes until they answer */
  private sshDown = new Map<string, { since: number; why: string }>()
  private sshDownChecking = new Set<string>()
  /** per ssh host: when it went down (the last hour) */
  private sshDownTimes = new Map<string, number[]>()
  static readonly DOWN_LIMIT = 3
  static readonly DOWN_WINDOW_MS = 60 * 60_000

  /** A host that does not answer over ssh is down, not bad (a reboot, a network fault): it is not charged, and it
   *  takes no shard until sshDownCheck reaches it. A host down DOWN_LIMIT times in DOWN_WINDOW_MS answers a login but
   *  fails the work (dropped sessions, a broken login): quarantined, and the rechecks (backing off) take over. */
  sshMarkDown(box: string, why: string) {
    if (this.sshDown.has(box)) return
    const now = this.d.now()
    const times = [...(this.sshDownTimes.get(box) ?? []).filter((t) => now - t < BoatRuns.DOWN_WINDOW_MS), now]
    this.sshDownTimes.set(box, times)
    if (times.length >= BoatRuns.DOWN_LIMIT) {
      this.sshDownTimes.delete(box)
      this.pool.chargeHard(box, `ssh host down ${times.length} times in ${BoatRuns.DOWN_WINDOW_MS / 60_000} min; last: ${why.slice(0, 300)}`)
      return
    }
    this.sshDown.set(box, { since: now, why })
    this.d.log(`box ${box}: ssh host down, not charged (${why.slice(0, 300)}); no shards until it answers (checked every minute)`)
  }

  /** Each down host (the sweep, every minute): one ssh call. With nothing of ours on it, the call kills what an
   *  earlier shard left in its slots (the host may have rebooted, or kept a shard running while it could not be
   *  reached); else it only checks the host answers. When it answers, it takes shards again. */
  async sshDownCheck() {
    await Promise.all(
      [...this.sshDown].filter(([n]) => !this.sshDownChecking.has(n)).map(async ([name, d]) => {
        const b = this.pool.d.db.box(name)
        if (!b || !b.boatId || !isSshRow(b)) {
          this.sshDown.delete(name)
          return
        }
        this.sshDownChecking.add(name)
        try {
          const r = await this.d.boat.exec(b.boatId, this.occ.has(name) || this.sshTwinBusy(name) ? 'true' : sshKillAllCommand(), { timeoutSec: 60 }).catch((e) => ({ code: null, out: (e as Error).message }))
          if (r.code !== 0 || this.sshDown.get(name) !== d) return
          this.sshDown.delete(name)
          this.d.log(`box ${name}: ssh host answers again after ${Math.round((this.d.now() - d.since) / 60_000)} min; it takes shards again`)
        } finally {
          this.sshDownChecking.delete(name)
        }
      }),
    )
  }

  /** per ssh host out for a quarantine or an automatic drain: what it is out for (key), since when (from), the next
   *  recheck, the wait before it (min); stopped: rechecks stopped (recheckMaxReturns) */
  private sshRecheck = new Map<string, RecheckPlan>()
  /** per ssh host: when a recheck brought it back (the last 24 h) */
  private sshReturns = new Map<string, number[]>()
  private sshRechecking = new Set<string>()

  /** what an ssh host is out for that a recheck may end: its quarantine (the row's since) and its automatic drain
   *  (retire, hang, install: §6.4); null: neither. The key changes when either does (a new schedule). */
  private recheckKey(b: BoxRow): { key: string; from: number; q: number | null; drain: Drain | null } | null {
    if (!isSshRow(b)) return null
    const d = this.flags.drain(b.name)
    const drain = d && d.by !== 'operator' ? d : null
    const q = b.state === 'quarantined' ? b.since : null
    if (q == null && !drain) return null
    return { key: `${q ?? '-'}/${drain?.at ?? '-'}`, from: Math.max(q ?? 0, drain?.at ?? 0), q, drain }
  }

  /** an ssh host's recheck schedule (made on first sight), or null (nothing to recheck, rechecks off) */
  private recheckPlan(b: BoxRow): RecheckPlan | null {
    const c = this.ssh.cfg
    const k = c.recheckFirstMin > 0 ? this.recheckKey(b) : null
    if (!k) return null
    let r = this.sshRecheck.get(b.name)
    if (!r || r.key !== k.key) {
      r = { key: k.key, from: k.from, at: k.from + c.recheckFirstMin * 60_000, stepMin: c.recheckFirstMin }
      this.sshRecheck.set(b.name, r)
    }
    return r
  }

  /**
   * Recheck the ssh hosts that are due (the sweep, every minute): a quarantined host (quarantine comes only from infra
   * failures), and a host with an automatic drain (retire, hang, install: an ssh host is never deleted, so the drain
   * would keep it out for good; §6.4). A pause or an operator drain is never rechecked. The first recheck is
   * ssh.recheckFirstMin after the quarantine or the drain, then each wait doubles up to recheckMaxMin and stays there.
   * A recheck is a probe (CPU, disk, free space, git, the ssh call itself), then a kill of what is left in the host's
   * slots; after a retire also a probe that is not slow, after an install drain the install reset of every slot. All
   * pass: the host is back (idle, fail counts cleared, the drain removed). A host back recheckMaxReturns times in 24 h
   * is not rechecked again until `test-broker box reset`.
   */
  sshRecheckDue(): string[] {
    const c = this.ssh.cfg
    const now = this.d.now()
    const out: string[] = []
    for (const b of this.pool.boxes()) {
      const r = this.recheckPlan(b)
      if (!r) {
        this.sshRecheck.delete(b.name)
        continue
      }
      if (r.stopped || now < r.at || this.sshRechecking.has(b.name) || !this.recheckable(b)) continue
      const back = (this.sshReturns.get(b.name) ?? []).filter((t) => now - t < 86_400_000)
      this.sshReturns.set(b.name, back)
      if (c.recheckMaxReturns > 0 && back.length >= c.recheckMaxReturns) {
        r.stopped = true
        const q = b.state === 'quarantined'
        this.d.log(`box ${b.name}: no more automatic rechecks: back from ${q ? 'quarantine' : 'a drain'} ${back.length} time(s) in 24 h and ${q ? 'quarantined' : `drained (${this.flags.drain(b.name)?.by})`} again; test-broker box reset brings it back`)
        continue
      }
      out.push(b.name)
      this.track(this.sshRecheckOne(b.name, r))
    }
    return out
  }

  /** why a recheck probe of a retired host is slow (§6.4: its probe score at or above speed.clearAt, its disk ratio at
   *  or above diskClearAt, or the newest steal sample, the probe's own when it gave one, at or above stealClearPct),
   *  or null. Scored on this probe alone; a probe with no peers to score it against is not slow. */
  private recheckSlow(name: string, p: { t?: number; result: ProbeResult | null }): string | null {
    const c = this.d.cfg.boat.speed
    if (c.mode === 'off') return null
    const now = this.d.now()
    const st = this.steal.latest(name, now, c)
    if (st && st.pct >= c.stealClearPct) return `CPU steal ${st.pct}% (${st.src}, ${Math.round((now - st.t) / 60_000)} min ago; needs below ${c.stealClearPct}%)`
    if (!this.d.usage || p.t == null) return null
    const t = p.t
    let ps: ProbeScore | undefined
    try {
      ps = probeScores(this.d.usage.boxProbesSince(now - c.ageHours * 3_600_000), now, c.ageHours, (b) => (b === name ? t - 1 : this.flags.scoreFrom(b))).get(name)
    } catch {
      return null
    }
    const clearAt = c.clearAt * Math.max(1, this.slowBy(name))
    if (ps && ps.score >= clearAt) return `probe score ${ps.score}x (needs below ${clearAt}x)`
    if (ps && ps.disk >= c.diskClearAt) return `disk ${ps.disk}x (needs below ${c.diskClearAt}x)`
    return null
  }

  private async sshRecheckOne(name: string, r: RecheckPlan) {
    this.sshRechecking.add(name)
    try {
      const p = await this.probe(name, { recheck: true })
      let why: string | null = p.aborted ? 'the probe did not run' : p.faults.length ? p.faults.join('; ') : null
      const b = this.pool.d.db.box(name)
      // the kill-all only for the same quarantine or drain with nothing of ours on the host (a reset meanwhile may
      // have placed a shard there)
      const k = b ? this.recheckKey(b) : null
      if (!b || !k || k.key !== r.key) return
      if (!why && k.drain?.by === 'retire') why = this.recheckSlow(name, p)
      if (!why && this.occ.has(name)) why = 'a shard of ours is on the host'
      if (!why && this.sshTwinBusy(name)) why = 'another host row on the same machine and login is in use or on its way out'
      if (!why && b.boatId) {
        const x = await this.d.boat.exec(b.boatId, sshKillAllCommand(), { timeoutSec: 60 }).catch((e) => ({ code: null, out: (e as Error).message }))
        if (x.code !== 0) why = `the slot cleanup failed (${x.code == null ? 'no exit status' : `exit ${x.code}`})`
      }
      if (!why && k.drain?.by === 'install' && b.boatId) {
        const x = await this.d.boat.exec(b.boatId, allSlotsInstallResetCommand(k.drain.repo ?? null), { timeoutSec: 300 }).catch((e) => ({ code: null, out: (e as Error).message }))
        if (x.code !== 0) why = `the install reset failed (${x.code == null ? 'no exit status' : `exit ${x.code}`}: ${x.out.trim().slice(-200)})`
        else this.d.log(`box ${name}: recheck: install reset of ${k.drain.repo ?? 'every repo'} in each slot: ${x.out.trim().split('\n').at(-1)}`)
      }
      const now = this.d.now()
      const cur = this.pool.d.db.box(name)
      // still the same quarantine or drain, and still nothing of ours on it nor a pause or an operator drain
      if (!cur || this.recheckKey(cur)?.key !== r.key) return
      if (!why && recheckUsable(cur, this.boxCtx()) && !this.occ.has(name)) {
        const was = cur.reason
        if (k.q != null) this.pool.unquarantine(name)
        this.sshRecheck.delete(name)
        this.sshDown.delete(name)
        this.sshReturns.set(name, [...(this.sshReturns.get(name) ?? []), now])
        if (k.q != null) this.d.log(`box ${name}: back from quarantine: a recheck passed ${Math.round((now - k.q) / 60_000)} min after it (was: ${was ?? 'infra failures'})`)
        // its repo blocks go too (#100): each repo gets infraFailLimit more tries there (else 2 blocks quarantine it again)
        if (k.q != null && Object.keys(this.flags.clearRepos(name)).length) this.d.log(`box ${name}: recheck: its repo blocks and repo fail counts cleared`)
        if (k.drain) {
          // the drain goes, the slow mark with it (undrain), and its speed counts only what it does from now on: old
          // samples would retire it again at once
          this.flags.undrain(name)
          this.flags.setScoreFrom(name, now)
          this.timeouts.forget(name)
          this.steal.forget(name)
          this.diskSlowBoxes.delete(name)
          this.d.log(`box ${name}: back from ${k.drain.by}: a recheck passed ${Math.round((now - k.drain.at) / 60_000)} min after it (was: ${k.drain.reason})`)
          this.refreshSpeed()
        }
        return
      }
      r.stepMin = Math.min(r.stepMin * 2, this.ssh.cfg.recheckMaxMin)
      r.at = now + r.stepMin * 60_000
      const still = [k.q != null ? 'quarantined' : '', k.drain ? `drained (${k.drain.by})` : ''].filter(Boolean).join(' and ')
      this.d.log(`box ${name}: still ${still}: the recheck failed (${(why ?? 'paused, drained or in use').slice(0, 300)}); next one in ${r.stepMin} min`)
    } finally {
      this.sshRechecking.delete(name)
    }
  }

  /** cancel every run and wait (at most 30 s: systemd's stop timeout is 90 s) for the boxes to go back */
  /** the daemon is stopping: runs it cancels end as 'daemon restart' (steering does not count them) */
  private stopping = false
  async stop() {
    this.stopping = true
    for (const r of this.runs.values()) if (!r.done) this.cancel(r.id, 'cancelled: test-brokerd is stopping')
    await Promise.race([this.idle(), new Promise((r) => setTimeout(r, 30_000).unref())])
  }
}

/** an ssh host's recheck schedule: what it is for (BoatRuns.recheckKey), since when, the next one, the wait (min) */
type RecheckPlan = { key: string; from: number; at: number; stepMin: number; stopped?: boolean }

/** what startBoat gives main.ts: the remote side, always (#72) */
export type RemoteSide = { side: BoatSide; runs: Runs; boatRuns: BoatRuns; stop: () => Promise<void>; afterListen: () => void; providers: () => RemoteProviders }

/**
 * Start the remote side (Boat and the ssh hosts; #72), always, also with Boat off. Boat is on when the setting allows
 * it (boatSetting) and the `boat` CLI answers its one start call (a 401 too: signed out is on); off by the config, with
 * no CLI on the PATH, or when the CLI fails. Off: no CliBoat is made, and every Boat call is refused (offBoat).
 * afterListen: call once the socket is this daemon's: box states, timers and the ssh hosts start then (#50).
 */
export async function startBoat(cfg: MachineConfig, stateDir: string, log: (m: string) => void, usage: RunsDb | null = null): Promise<RemoteSide> {
  const setting = boatSetting(cfg)
  let boat: Boat | null = null
  let off: { why: string; cause: NonNullable<BoatState['cause']> } | null = null
  let signedOut: unknown = null
  if (setting === 'off') off = { why: cfg.boat.enabled === false ? 'boat.enabled is false' : 'boat.maxBoxes is 0', cause: 'config' }
  else {
    const cli = new CliBoat(cfg.boatBin)
    try {
      await cli.starts()
      boat = cli
    } catch (e) {
      // signed out: Boat is set up, the operator signs in again (asks say so meanwhile; #14)
      if (isUnauthorized(e)) {
        boat = cli
        signedOut = e
      } else if ((e as NodeJS.ErrnoException).code === 'ENOENT') off = { why: `no boat CLI on the PATH (boatBin: ${cfg.boatBin})`, cause: 'missing' }
      else off = { why: `the boat CLI (${cfg.boatBin}) failed: ${(e as Error).message.split('\n')[0]}`, cause: 'failed' }
    }
  }
  if (off) log(`${setting === 'on' ? 'FAIL: boat.enabled is true, but ' : ''}boat off: ${off.why}`)
  const r = new BoatRuns({ cfg, stateDir, boat: boat ?? offBoat(off!.why), log, usage, boatOff: off ? off.why : null, boatSetting: setting, boatCause: off?.cause ?? null })
  if (signedOut) r.auth.failed(signedOut)
  // nothing that writes (box states, timers, the ssh hosts) before the socket is ours (#50)
  let stopTimers = () => {}
  const afterListen = () => {
    r.takeOver()
    stopTimers = r.startTimers()
    void r.startSsh().catch((e) => log(`ssh hosts: ${(e as Error).message}`))
  }
  return { side: r, runs: r, boatRuns: r, stop: async () => (stopTimers(), await r.stop()), afterListen, providers: () => r.providers() }
}
