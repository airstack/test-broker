// The web view's runs table: the runs of a UTC day range, filtered by repo and result, sorted on any column, a page
// at a time. The sort and the filters work on every run in the range, not only on the page shown.
import type { RunsDb, UsageRun } from './runs-db.ts'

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
  suite: string; shape: string; argsN: number; where: string; boatWhy: string | null
  startedAt: string; secs: number | null; exitCode: number | null; endedHow: string | null; result: RunResult
  planHours: number | null
  /** the sum over its shards; null: no shard printed a test count (a local run, typecheck, lint) */
  tests: { passed: number; failed: number; skipped: number } | null
  boxes: string[]
}

export function runRow(r: UsageRun): RunRow {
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
    id: r.id, repo: r.repo, worktree: r.root, branch: r.branch, head: r.head, suite: r.suite, shape: r.shape, argsN: r.argsN, where: r.whereRan, boatWhy: r.boatWhy,
    startedAt: new Date(r.startedAt).toISOString(), secs: r.endedAt != null ? Math.round((r.endedAt - r.startedAt) / 1000) : null,
    exitCode: r.exitCode, endedHow: r.endedHow, result: runResult(r), planHours: r.planHours == null ? null : Math.round(r.planHours * 100) / 100,
    tests, boxes: (r.shards ?? []).map((s) => s.box),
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
  result: (r) => RESULT_RANK[r.result],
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

export function runsPage(db: RunsDb, q: RunsQuery, now = Date.now()): RunsPage {
  const lo = Date.parse(q.from)
  const hi = Date.parse(q.to) + DAY
  const repo = q.repo?.toLowerCase()
  const rows = db.runsBetween(lo, hi).filter((r) => !repo || r.repo.toLowerCase() === repo).map(runRow)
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
