// Box speed: some Boat boxes run the same shards much slower than their peers for hours at a time (a
// slow or crowded host under the VM; a resume does not move it). Each box gets a score from runs.db: the median, over
// its recent passing shards, of the shard's time ÷ the median time of the same shard (repo, suite, shape, shard,
// args) on the OTHER boxes near that time. 1.0 = as fast as its peers; 1.5 = half again as slow. A box at or above
// speed.slowAt is `slow` (and stays slow until it falls below speed.clearAt): placement uses it only when no other box is free, a suite with `avoidSlow` never; with
// speed.mode `retire` a box slow for retireAfterMin, that ran again since it turned slow and is still slow, is drained (deleted once free, and replaced when needed).
// Drains (by the operator or by retire) live in <state>/box-flags.json.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { UsageRun, UsageShard } from './runs-db.ts'

export type SpeedMode = 'off' | 'avoid' | 'retire'
export type SpeedConfig = {
  /** off: no scores used; avoid: slow boxes go last; retire: and a box slow for retireAfterMin is drained */
  mode: SpeedMode
  /** the score at or above which a box turns slow */
  slowAt: number
  /** a slow box is normal again only below this (at most slowAt): a score near slowAt does not flip it back and forth */
  clearAt: number
  /** the fewest scored shards that make a score */
  minSamples: number
  /** a box's newest scored shards counted */
  window: number
  /** only shards from the last ageHours count */
  ageHours: number
  /** a shard is compared with other boxes' runs of its key within this many hours of it */
  nearHours: number
  /** shards shorter than this are not scored (start-up noise) */
  minSecs: number
  /** retire: a box slow this long is drained, if it ran a scored shard after it turned slow (a box that does not run
   *  is not judged on old shards: they age out and it is measured again) */
  retireAfterMin: number
  /** retire: at most this many boxes drained by retire per day (a fleet-wide slowdown must not empty the pool) */
  maxRetirePerDay: number
  /** probes (probe.ts): an idle running box is probed after each start and then at most once per probeEveryMin (0: no probes) */
  probeEveryMin: number
  /** a box is probed only once it has been idle this long (a box about to be reused is left alone) */
  probeIdleSec: number
  /** the probe's work: MB hashed per core, MB written and read back */
  probeCpuMb: number
  probeDiskMb: number
  probeTimeoutSec: number
  /** a probe finding less free disk than this charges the box */
  probeMinFreeGb: number
  /** CPU steal (steal.ts, #13): the newest steal sample at or above this % makes a box slow */
  stealSlowPct: number
  /** a box slow for steal is normal again only below this % (at most stealSlowPct) */
  stealClearPct: number
  /** a steal sample counts for this many minutes */
  stealAgeMin: number
  /** the fewest busy + steal ticks (1/100 s of one CPU) that make a sample: an idle box shows no steal */
  stealMinTicks: number
  /** a shard on a Boat box with CPU steal at or above this % in 2 checks in a row moves to a free ssh host (#99); 0: never */
  stealMovePct: number
  /** only in the shard's first minutes: later, starting again costs more than it saves */
  stealMoveWithinMin: number
  /** seconds between two checks */
  stealCheckSec: number
  /** slow disk (#53): a probe disk score at or above this (the median of the box's last 3 probes ÷ its peers'), over 2
   *  probes or more, with IO pressure at or above diskIoPct, makes a box slow */
  diskSlowAt: number
  /** a box slow for its disk is normal again only below this disk score (at most diskSlowAt) */
  diskClearAt: number
  /** the IO pressure (the probe's /proc/pressure/io some avg10, the median of the last 3 probes) a slow disk needs too:
   *  a disk that is slow only after a resume (it loads from remote storage) is not under pressure */
  diskIoPct: number
  /** timeouts (#53): a box with this many failed shards with a timeout in their output, from 2 worktrees or more,
   *  within timeoutWindowMin is slow. A busy box is not probed, so this finds a slow box that probes miss */
  timeoutFails: number
  timeoutWindowMin: number
}
export const SPEED_DEFAULTS: SpeedConfig = { mode: 'retire', slowAt: 1.4, clearAt: 1.25, minSamples: 10, window: 40, ageHours: 24, nearHours: 12, minSecs: 20, retireAfterMin: 120, maxRetirePerDay: 2, probeEveryMin: 30, probeIdleSec: 60, probeCpuMb: 2048, probeDiskMb: 256, probeTimeoutSec: 90, probeMinFreeGb: 3, stealSlowPct: 15, stealClearPct: 8, stealAgeMin: 60, stealMinTicks: 300, stealMovePct: 40, stealMoveWithinMin: 10, stealCheckSec: 60, diskSlowAt: 2, diskClearAt: 1.5, diskIoPct: 5, timeoutFails: 3, timeoutWindowMin: 120 }

/** last: the start time of its newest scored shard */
export type BoxScore = { score: number; samples: number; last: number }

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y)
  const n = s.length
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
}

/**
 * Every box's score at `now` from the runs (Boat runs with their shards). A box with fewer than minSamples scored
 * shards in the window has no score (it is treated as normal). A shard is scored only when its key has runs on at
 * least 2 other boxes (3 runs or more) within nearHours of it.
 */
export function boxScores(runs: UsageRun[], now: number, c: SpeedConfig, fromOf: (box: string) => number | null = () => null): Map<string, BoxScore> {
  const from = now - c.ageHours * 3_600_000
  const near = c.nearHours * 3_600_000
  /** ssh: a shard on an ssh host (#42): scored against Boat boxes, never a peer of one */
  type S = { box: string; secs: number; t: number; ssh: boolean }
  const byKey = new Map<string, S[]>()
  for (const r of runs) {
    if ((r.whereRan !== 'boat' && r.whereRan !== 'ssh') || !r.shards || r.startedAt < from - near || r.startedAt > now) continue
    for (const s of r.shards as (UsageShard & { argsKey?: string })[]) {
      if (s.code !== 0 || s.secs == null || s.secs < c.minSecs || s.argsKey == null || !s.box) continue
      const k = `${r.repo}|${r.suite}|${r.shape}|${s.name}|${s.argsKey}`
      let a = byKey.get(k)
      if (!a) byKey.set(k, (a = []))
      a.push({ box: s.box, secs: s.secs, t: r.startedAt, ssh: s.kind === 'ssh' })
    }
  }
  const ratios = new Map<string, { t: number; r: number }[]>()
  for (const a of byKey.values()) {
    if (new Set(a.map((x) => x.box)).size < 3) continue
    for (const s of a) {
      // a box back from an automatic drain (scoreFrom) is scored only on its shards after it
      if (s.t < from || s.t <= (fromOf(s.box) ?? -Infinity)) continue
      // the peers are Boat boxes only: a Boat box against Boat boxes, an ssh host against Boat boxes
      const others = a.filter((x) => !x.ssh && x.box !== s.box && Math.abs(x.t - s.t) <= near)
      if (others.length < 3 || new Set(others.map((x) => x.box)).size < 2) continue
      let l = ratios.get(s.box)
      if (!l) ratios.set(s.box, (l = []))
      l.push({ t: s.t, r: s.secs / median(others.map((x) => x.secs)) })
    }
  }
  const out = new Map<string, BoxScore>()
  for (const [box, l] of ratios) {
    const w = l.sort((x, y) => x.t - y.t).slice(-c.window)
    if (w.length < c.minSamples) continue
    out.set(box, { score: Math.round(median(w.map((x) => x.r)) * 100) / 100, samples: w.length, last: w[w.length - 1].t })
  }
  return out
}

/**
 * Failed shards with a timeout in their output, per box (#53), kept in memory (a restart forgets them: they age out in
 * timeoutWindowMin anyway). One worktree that fails its own timing-out test again and again on a reused slot does not
 * make the box slow: the failures must come from 2 worktrees or more.
 */
export class TimeoutFails {
  private m = new Map<string, { t: number; root: string }[]>()
  record(box: string, root: string, t: number, c: Pick<SpeedConfig, 'timeoutWindowMin'>) {
    const l = (this.m.get(box) ?? []).filter((x) => t - x.t < c.timeoutWindowMin * 60_000)
    l.push({ t, root })
    this.m.set(box, l)
  }
  /** the box's failures within the window at `now`, and from how many worktrees */
  count(box: string, now: number, c: Pick<SpeedConfig, 'timeoutWindowMin'>): { n: number; roots: number; last: number | null } {
    const l = (this.m.get(box) ?? []).filter((x) => x.t <= now && now - x.t < c.timeoutWindowMin * 60_000)
    return { n: l.length, roots: new Set(l.map((x) => x.root)).size, last: l.length ? l[l.length - 1].t : null }
  }
  high(box: string, now: number, c: Pick<SpeedConfig, 'timeoutWindowMin' | 'timeoutFails'>): boolean {
    const k = this.count(box, now, c)
    return k.n >= c.timeoutFails && k.roots >= 2
  }
  /** forget a box: an ssh host back from an automatic drain, or replaced by another machine under its name */
  forget(box: string) {
    this.m.delete(box)
  }
  /** forget boxes that are gone */
  keep(alive: Set<string>) {
    for (const b of this.m.keys()) if (!alive.has(b)) this.m.delete(b)
  }
}

/** repo: an `install` drain's repo (the recheck of an ssh host resets that repo's installs; none: every repo) */
export type Drain = { at: number; reason: string; by: 'operator' | 'retire' | 'install' | 'hang'; repo?: string }
/** an operator's pause (`box pause`): no new shards, probes or rechecks until `until` (null: until `box resume`) */
export type Pause = { at: number; until: number | null; reason: string | null }
/**
 * One repo's infra exit codes on one box (#100), counted apart from the box's own fails: a pass of that repo there
 * clears it, a pass of another repo does not. blockedAt: the box takes no more shards of the repo (an ssh host at
 * infraFailLimit in a row; other repos still use it), until REPO_BLOCK_MS later or a `box reset`.
 */
export type RepoMark = { fails: number; at: number; reason: string; blockedAt?: number }
/** a block of a box for one repo ends after this long: the host or the repo may be fixed by then */
export const REPO_BLOCK_MS = 24 * 3_600_000
/** scoreFrom: the speed score counts only shards and probes from this time (an ssh host back from an automatic drain);
 *  repos: repo infra fails and blocks, by repo (lower case) */
type FlagsEntry = { drain?: Drain; slowSince?: number; pause?: Pause; scoreFrom?: number; repos?: Record<string, RepoMark> }
type FlagsDoc = { boxes: Record<string, FlagsEntry>; retired: number[] }

/** test-broker's own marks on boxes (boxes.db is shared with ci-brokerd): drains, pauses and when each box turned slow */
export class BoxFlags {
  private doc: FlagsDoc = { boxes: {}, retired: [] }
  private file: string | null
  private log: (m: string) => void
  constructor(file: string | null, log: (m: string) => void = () => {}) {
    this.file = file
    this.log = log
    if (file && existsSync(file))
      try {
        const d = JSON.parse(readFileSync(file, 'utf8')) as Partial<FlagsDoc>
        this.doc = { boxes: d.boxes && typeof d.boxes === 'object' ? d.boxes : {}, retired: Array.isArray(d.retired) ? d.retired.filter((x) => typeof x === 'number') : [] }
      } catch (e) {
        log(`box flags: ${file} could not be read (${(e as Error).message}); starting empty`)
      }
  }
  private save() {
    if (!this.file) return
    try {
      writeFileSync(`${this.file}.tmp`, `${JSON.stringify(this.doc, null, 1)}\n`, { mode: 0o600 })
      renameSync(`${this.file}.tmp`, this.file)
    } catch (e) {
      this.log(`box flags: could not write ${this.file}: ${(e as Error).message}`)
    }
  }
  drain(box: string): Drain | null {
    return this.doc.boxes[box]?.drain ?? null
  }
  /** count: false: a retire that does not count in speed.maxRetirePerDay (an ssh host's: it is never deleted) */
  setDrain(box: string, d: Drain, o: { count?: boolean } = {}) {
    this.doc.boxes[box] = { ...this.doc.boxes[box], drain: d }
    if (d.by === 'retire' && o.count !== false) this.doc.retired.push(d.at)
    this.save()
  }
  pause(box: string): Pause | null {
    return this.doc.boxes[box]?.pause ?? null
  }
  /** pause a box, or update a pause (its until and reason) */
  setPause(box: string, p: Pause) {
    this.doc.boxes[box] = { ...this.doc.boxes[box], pause: p }
    this.save()
  }
  /** end a pause; the pause it was, or null */
  unpause(box: string): Pause | null {
    const e = this.doc.boxes[box]
    const p = e?.pause ?? null
    if (!p) return null
    delete e.pause
    this.save()
    return p
  }
  /** the box's speed counts only shards and probes from this time on; null: all in the window */
  scoreFrom(box: string): number | null {
    return this.doc.boxes[box]?.scoreFrom ?? null
  }
  setScoreFrom(box: string, t: number) {
    this.doc.boxes[box] = { ...this.doc.boxes[box], scoreFrom: t }
    this.save()
  }
  /** the box's repo marks (#100), by repo in lower case */
  repoMarks(box: string): Record<string, RepoMark> {
    return { ...(this.doc.boxes[box]?.repos ?? {}) }
  }
  repoMark(box: string, repo: string): RepoMark | null {
    return this.doc.boxes[box]?.repos?.[repo.toLowerCase()] ?? null
  }
  /** set one repo's mark on a box; null removes it */
  setRepoMark(box: string, repo: string, m: RepoMark | null) {
    const key = repo.toLowerCase()
    const e = this.doc.boxes[box] ?? {}
    const repos = { ...(e.repos ?? {}) }
    if (m) repos[key] = m
    else if (key in repos) delete repos[key]
    else return
    if (Object.keys(repos).length) e.repos = repos
    else delete e.repos
    this.doc.boxes[box] = e
    this.save()
  }
  /** remove every repo mark of a box; the marks it had */
  clearRepos(box: string): Record<string, RepoMark> {
    const e = this.doc.boxes[box]
    const had = e?.repos ?? {}
    if (!e?.repos) return {}
    delete e.repos
    this.save()
    return had
  }
  undrain(box: string): boolean {
    const e = this.doc.boxes[box]
    if (!e?.drain) return false
    delete e.drain
    // an undrained box starts its slow clock again (else retire drains it again at once)
    delete e.slowSince
    this.save()
    return true
  }
  slowSince(box: string): number | null {
    return this.doc.boxes[box]?.slowSince ?? null
  }
  /** set or clear when a box turned slow; true when it changed */
  setSlow(box: string, since: number | null): boolean {
    const e = this.doc.boxes[box] ?? {}
    if ((e.slowSince ?? null) === since) return false
    if (since == null) delete e.slowSince
    else e.slowSince = since
    this.doc.boxes[box] = e
    this.save()
    return true
  }
  /** retire drains in the last 24 h */
  retiredSince(t: number): number {
    return this.doc.retired.filter((x) => x >= t).length
  }
  /** forget boxes that are gone, and retire marks older than 2 days */
  prune(alive: Set<string>, now: number) {
    let changed = false
    for (const b of Object.keys(this.doc.boxes))
      if (!alive.has(b) || (!this.doc.boxes[b].drain && this.doc.boxes[b].slowSince == null && !this.doc.boxes[b].pause && this.doc.boxes[b].scoreFrom == null && !this.doc.boxes[b].repos)) {
        delete this.doc.boxes[b]
        changed = true
      }
    const keep = this.doc.retired.filter((x) => now - x < 2 * 86_400_000)
    if (keep.length !== this.doc.retired.length) {
      this.doc.retired = keep
      changed = true
    }
    if (changed) this.save()
  }
}
