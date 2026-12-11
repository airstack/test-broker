// The web view's runs table: the runs of a UTC day range, filtered by repo and result, sorted on any column, a page
// at a time. The sort and the filters work on every run in the range, not only on the page shown. Also the live
// runs card: this machine's live runs from the daemon's status (liveRuns).
import type { RunsDb, UsageRun } from './runs-db.ts'
import { MACHINE_DEFAULTS, type MachineConfig } from './machine-config.ts'
import { runView } from './usage.ts'

const DAY = 86_400_000
const DATE = /^\d{4}-\d{2}-\d{2}$/

export type RunResult = 'running' | 'passed' | 'failed' | 'advised' | 'other'
export const RESULTS: RunResult[] = ['failed', 'advised', 'passed', 'running', 'other']
export const SORTS = ['run', 'started', 'repo', 'suite', 'where', 'tests', 'time', 'planHours', 'result', 'branch', 'boxes'] as const
export type RunSort = (typeof SORTS)[number]

/** failed: the tests ran and failed. other: it ended with no test result (not started, a box fault, cut short, killed
 *  by a signal: exit above 128) */
export function runResult(r: Pick<UsageRun, 'whereRan' | 'exitCode' | 'endedAt' | 'endedHow'>): RunResult {
  if (r.whereRan === 'advised' || r.exitCode === 76) return 'advised'
  if (r.endedAt == null) return 'running'
  if (r.exitCode === 0) return 'passed'
  if (r.endedHow === 'done' && r.exitCode != null && r.exitCode !== 3 && r.exitCode <= 128) return 'failed'
  return 'other'
}

export type RunRow = {
  id: string; repo: string; worktree: string; branch: string | null; head: string | null
  /** where, whereReason, whereMessage and providers (ids) as in test-broker-usage/2 runs[] */
  suite: string; shape: string; argsN: number; where: string; whereReason: string | null; whereMessage: string | null; providers: string[]
  startedAt: string; secs: number | null; exitCode: number | null; endedHow: string | null; result: RunResult
  planHours: number | null
  /** the sum over its shards; null: no shard printed a test count (a local run, typecheck, lint) */
  tests: { passed: number; failed: number; skipped: number } | null
  boxes: string[]
  /** each shard's own exit code (its last try), in shard order: a run's exit can hide it (a shard killed with 137 makes
   *  the run exit 1). null: no code (lost, cut short) */
  shardCodes: { name: string; code: number | null }[]
}

export function runRow(r: UsageRun, cfg: MachineConfig = MACHINE_DEFAULTS): RunRow {
  const v = runView(r, cfg)
  let tests: RunRow['tests'] = null
  for (const s of r.shards ?? []) {
    const t = s.log?.tests
    if (t) {
      tests ??= { passed: 0, failed: 0, skipped: 0 }
      tests.passed += t.passed
      tests.failed += t.failed
      tests.skipped += t.skipped
    }
  }
  return {
    id: r.id, repo: r.repo, worktree: r.root, branch: r.branch, head: r.head, suite: r.suite, shape: r.shape, argsN: r.argsN, where: v.where, whereReason: v.whereReason, whereMessage: v.whereMessage, providers: v.providers.map((p) => p.id),
    startedAt: new Date(r.startedAt).toISOString(), secs: r.endedAt != null ? Math.round((r.endedAt - r.startedAt) / 1000) : null,
    exitCode: r.exitCode, endedHow: r.endedHow, result: runResult(r), planHours: r.planHours == null ? null : Math.round(r.planHours * 100) / 100,
    tests, boxes: (r.shards ?? []).map((s) => s.box), shardCodes: (r.shards ?? []).map((s) => ({ name: s.name, code: s.code ?? null })),
  }
}

export type RunsQuery = { from: string; to: string; repo?: string; result?: RunResult; sort: RunSort; dir: 'asc' | 'desc'; limit: number; offset: number }

/** parse the query string; a string is the error */
export function parseRunsQuery(q: URLSearchParams, now = Date.now()): RunsQuery | string {
  const today = new Date(now).toISOString().slice(0, 10)
  const from = q.get('from') || today
  const to = q.get('to') || from
  // a real day: Date.parse rolls 2026-02-31 over to March, so it must give the same day back
  const real = (d: string) => DATE.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d
  if (!real(from) || !real(to)) return 'from and to take YYYY-MM-DD'
  if (to < from) return 'to is before from'
  if ((Date.parse(to) - Date.parse(from)) / DAY + 1 > 366) return 'the range takes at most 366 days'
  const repo = q.get('repo') || undefined
  if (repo && !/^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) return 'repo must be owner/name'
  const result = (q.get('result') || undefined) as RunResult | undefined
  if (result && !RESULTS.includes(result)) return `result takes ${RESULTS.join(', ')}`
  const sort = (q.get('sort') || 'started') as RunSort
  if (!SORTS.includes(sort)) return `sort takes ${SORTS.join(', ')}`
  const dir = q.get('dir') || 'desc'
  if (dir !== 'asc' && dir !== 'desc') return 'dir takes asc or desc'
  const limit = q.has('limit') ? Number(q.get('limit')) : 300
  const offset = q.has('offset') ? Number(q.get('offset')) : 0
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000) return 'limit takes 1 to 2000'
  if (!Number.isInteger(offset) || offset < 0) return 'offset takes 0 or more'
  return { from, to, repo, result, sort, dir, limit, offset }
}

const RESULT_RANK: Record<RunResult, number> = { failed: 0, advised: 1, other: 2, running: 3, passed: 4 }
type Key = string | number | null
const KEY: Record<RunSort, (r: RunRow) => Key | Key[]> = {
  run: (r) => r.id,
  started: (r) => r.startedAt,
  repo: (r) => r.repo.toLowerCase(),
  suite: (r) => r.suite,
  where: (r) => r.where,
  // the failed count first, so a sort shows the runs with the most failures at one end
  tests: (r) => (r.tests ? [r.tests.failed, r.tests.passed] : null),
  time: (r) => r.secs,
  planHours: (r) => r.planHours,
  // the result, then the run's exit code, then its highest shard code: a 1 with a shard's 137 sorts apart from a plain 1
  result: (r) => [RESULT_RANK[r.result], r.exitCode ?? -1, Math.max(-1, ...r.shardCodes.map((x) => x.code ?? -1))],
  branch: (r) => r.branch,
  boxes: (r) => r.boxes[0] ?? null,
}
const cmp = (a: Key | Key[], b: Key | Key[]): number => {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < a.length; i++) if (cmp(a[i], b[i])) return cmp(a[i], b[i])
    return 0
  }
  return a! < b! ? -1 : a! > b! ? 1 : 0
}

export type RunsPage = {
  from: string; to: string; total: number; offset: number
  /** runs per result in the range (with the repo filter, not the result filter) */
  counts: Record<RunResult | 'all', number>
  runs: RunRow[]
  /** the repos with a run in the last 30 days, the most recent first */
  repos: string[]
}

export function runsPage(db: RunsDb, q: RunsQuery, now = Date.now(), cfg: MachineConfig = MACHINE_DEFAULTS): RunsPage {
  const lo = Date.parse(q.from)
  const hi = Date.parse(q.to) + DAY
  const repo = q.repo?.toLowerCase()
  const rows = db.runsBetween(lo, hi).filter((r) => !repo || r.repo.toLowerCase() === repo).map((r) => runRow(r, cfg))
  const counts = { all: rows.length, failed: 0, advised: 0, passed: 0, running: 0, other: 0 }
  for (const r of rows) counts[r.result]++
  const want = q.result ? rows.filter((r) => r.result === q.result) : rows
  const key = KEY[q.sort]
  const sign = q.dir === 'asc' ? 1 : -1
  // no value (null) goes last either way; ties: the newest first
  const keyed = want.map((r) => ({ r, k: key(r) }))
  keyed.sort((a, b) => (a.k == null ? (b.k == null ? 0 : 1) : b.k == null ? -1 : sign * cmp(a.k, b.k)) || cmp(b.r.startedAt, a.r.startedAt))
  return {
    from: q.from, to: q.to, total: want.length, offset: q.offset, counts,
    runs: keyed.slice(q.offset, q.offset + q.limit).map((x) => x.r),
    repos: db.reposSince(now - 30 * DAY),
  }
}

// ---- the live runs card: this machine's live runs (local leases and Boat runs, later ssh runs) in one list

/** where a run runs: `local` (a lease here), `boat` (boxes), or a later kind (ssh: a host). The page shows a kind it
 *  does not know by its name and host. */
export type LiveWhere = { kind: string; host?: string; boxes?: string[]; cpus?: number }
export type LiveState = 'starting' | 'waiting' | 'running' | 'fallback'
export type LiveShard = { name: string; box: string; state: Exclude<LiveState, 'fallback'>; etaSec?: number }
export type LiveRow = {
  id: string; repo: string; worktree: string; branch: string | null; suite: string; where: LiveWhere; state: LiveState
  /** seconds since it started; null: the daemon did not say (an older daemon) */
  sinceSec: number | null
  shards?: LiveShard[]
  detail: string
  /** what a click opens: the run's log (Boat runs), the run's row in runs.db (local runs), or nothing */
  open: { kind: 'log' | 'run'; run: string } | null
}
export type LiveSummary = {
  total: number
  /** live runs per where.kind */
  byKind: Record<string, number>
  /** boxes the live Boat runs use */
  boxes: number
  leasedCpus: number | null; nproc: number | null; load1: number | null
}

/** the parts of the daemon's status this reads; every field may be missing (an older daemon, Boat not set up) */
type StatusShard = { name: string; box: string; started?: boolean; waiting?: { etaSec: number; limitSec: number } }
type StatusRun = { id: string; repo: string; suite: string; done?: boolean; startedAt?: number; root?: string; branch?: string; where?: LiveWhere; shards?: StatusShard[] }
type StatusLease = { id: string; repo: string; root: string; suite: string; cpus: number; locks?: string[]; since: number; runId?: string; branch?: string; fallbackOf?: string; where?: LiveWhere }
export type LiveStatus = { box?: { nproc?: number; load1?: number; leasedCpus?: number } | null; leases?: StatusLease[] | null; boat?: { runs?: StatusRun[] | null } | null } | null

const shortTree = (root: string | undefined) => (root ?? '').split('/').filter(Boolean).slice(-1)[0] ?? ''
const since = (t: number | undefined, now: number) => (typeof t === 'number' ? Math.max(0, Math.round((now - t) / 1000)) : null)

function shardState(s: StatusShard): LiveShard {
  if (s.started) return { name: s.name, box: s.box, state: 'running' }
  if (s.waiting) return { name: s.name, box: s.box, state: 'waiting', etaSec: s.waiting.etaSec }
  return { name: s.name, box: s.box, state: 'starting' }
}

/** a run's state from its shards: running once one runs; else waiting while one waits for a busy box; else starting */
function boatRow(r: StatusRun, now: number): LiveRow {
  const shards = (r.shards ?? []).map(shardState)
  const running = shards.filter((s) => s.state === 'running').length
  const waiting = shards.filter((s) => s.state === 'waiting')
  const starting = shards.length - running - waiting.length
  const state: LiveState = running ? 'running' : waiting.length ? 'waiting' : 'starting'
  const where = r.where ?? { kind: 'boat', boxes: [...new Set(shards.map((s) => s.box))] }
  const parts: string[] = []
  if (shards.length > 1) parts.push(`${running} of ${shards.length} shards running`)
  if (waiting.length) parts.push(`${waiting.length} waiting for a busy box (about ${Math.max(...waiting.map((s) => s.etaSec ?? 0))}s)`)
  if (starting) parts.push(shards.length > 1 ? `${starting} starting` : where.kind === 'boat' ? 'its box starts' : '')
  return {
    id: r.id, repo: r.repo, worktree: shortTree(r.root), branch: r.branch ?? null, suite: r.suite, where, state, sinceSec: since(r.startedAt, now),
    shards, detail: parts.filter(Boolean).join(', '), open: { kind: 'log', run: r.id },
  }
}

function leaseRow(l: StatusLease, now: number): LiveRow {
  const where = { ...(l.where ?? { kind: 'local' }), cpus: l.cpus }
  const parts = [`${l.cpus} CPU${l.cpus === 1 ? '' : 's'}`]
  if (l.locks?.length) parts.push(`locks ${l.locks.join(', ')}`)
  if (l.fallbackOf) parts.push(`remote run ${l.fallbackOf} did not start: its result is LOCAL-PASS or LOCAL-FAIL`)
  return {
    id: l.runId ?? l.id, repo: l.repo, worktree: shortTree(l.root), branch: l.branch ?? null, suite: l.suite, where, state: l.fallbackOf ? 'fallback' : 'running',
    sinceSec: since(l.since, now), detail: parts.join('; '), open: l.runId ? { kind: 'run', run: l.runId } : null,
  }
}

/** this machine's live runs, newest first, and a summary. Finished runs are not here: the runs table has them. */
export function liveRuns(st: LiveStatus, now = Date.now()): { runs: LiveRow[]; summary: LiveSummary } {
  const runs = [...(st?.leases ?? []).map((l) => leaseRow(l, now)), ...(st?.boat?.runs ?? []).filter((r) => !r.done).map((r) => boatRow(r, now))]
  // newest first: the shortest time since its start; no start time goes last
  runs.sort((a, b) => (a.sinceSec ?? Infinity) - (b.sinceSec ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  // boat and local first, then other kinds by name
  const rank = (k: string) => (k === 'boat' ? '0' : k === 'local' ? '1' : `2${k}`)
  const byKind: Record<string, number> = {}
  for (const k of [...new Set(runs.map((r) => r.where.kind))].sort((a, b) => (rank(a) < rank(b) ? -1 : 1))) byKind[k] = runs.filter((r) => r.where.kind === k).length
  const boxes = new Set(runs.filter((r) => r.where.kind === 'boat').flatMap((r) => r.where.boxes ?? []))
  const b = st?.box
  return { runs, summary: { total: runs.length, byKind, boxes: boxes.size, leasedCpus: b?.leasedCpus ?? null, nproc: b?.nproc ?? null, load1: b?.load1 ?? null } }
}
