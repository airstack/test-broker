// How long a Boat shard takes, learned from its passing runs.
// The queue asks it two things: when will a busy box's holder be done, and what does a box start (resume or create)
// cost a shard, against a warm box.
import { createHash } from 'node:crypto'
import type { RunsDb, UsageShard } from './runs-db.ts'

/** a shard's key: what its time depends on */
export type EtaKey = { repo: string; suite: string; shape: string; shard: string; argsKey: string }

/** the args that reach a shard, as a short hash; '-' for none */
export function argsKey(args: string[]): string {
  return args.length ? createHash('sha1').update(JSON.stringify(args)).digest('hex').slice(0, 10) : '-'
}

/** samples kept per key and per shard; the fewest warm ones that tell a start's cost */
const KEEP = 20
const KEEP_ALL = 60
const MIN_SAMPLES = 5
/** the fewest args keys that ran on both sides for a speed ratio (ratioTo) */
const MIN_RATIO_KEYS = 3
/** all args of a shard are a guide for any of them when their p90 is at most this many times their p25 (known) */
const TIGHT = 2
export type Estimate = { p75: number; p90: number }
/** what a box start costs a shard with no history (measured 2026-11-19: about 40 s) */
export const DEFAULT_START_COST_SEC = 40
const WARM = new Set(['reused', 'shared'])
const COLD = new Set(['resumed', 'created'])

const q = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y)
  return s[Math.min(s.length - 1, Math.floor(s.length * p))]
}

export class EtaModel {
  /** full key → secs (newest last) */
  private byKey = new Map<string, number[]>()
  /** key without args → secs over every args */
  private byShard = new Map<string, number[]>()
  /** key without args → secs on a warm box / on a box that had to start */
  private warm = new Map<string, number[]>()
  private cold = new Map<string, number[]>()

  private static full(k: EtaKey) {
    return `${k.repo}|${k.suite}|${k.shape}|${k.shard}|${k.argsKey}`
  }
  private static shardOf(k: Omit<EtaKey, 'argsKey'>) {
    return `${k.repo}|${k.suite}|${k.shape}|${k.shard}`
  }
  private static push(m: Map<string, number[]>, k: string, v: number, keep: number) {
    const a = m.get(k) ?? []
    a.push(v)
    if (a.length > keep) a.splice(0, a.length - keep)
    m.set(k, a)
  }

  /** a passing shard's time. `argsKey` null (a row from before keys were kept) counts toward the per-shard figures only */
  add(k: Omit<EtaKey, 'argsKey'> & { argsKey: string | null }, secs: number, how: string) {
    if (!(secs > 0)) return
    const sk = EtaModel.shardOf(k)
    if (k.argsKey != null) EtaModel.push(this.byKey, EtaModel.full(k as EtaKey), secs, KEEP)
    EtaModel.push(this.byShard, sk, secs, KEEP_ALL)
    if (WARM.has(how)) EtaModel.push(this.warm, sk, secs, KEEP)
    else if (COLD.has(how)) EtaModel.push(this.cold, sk, secs, KEEP)
  }

  /** p75 and p90 of the passing times with the key's own args; null: none */
  own(k: EtaKey): Estimate | null {
    const a = this.byKey.get(EtaModel.full(k))
    return a?.length ? { p75: q(a, 0.75), p90: q(a, 0.9) } : null
  }

  /**
   * A time good enough to decide a wait on: the key's own args, else all args of the shard when their times are close
   * together (5 passes or more, p90 at most TIGHT x p25); null: not known. airship's test-changed gets new args in
   * almost every run and takes about as long each time; test-int-pkg takes 13 s or 500 s by its args.
   */
  known(k: EtaKey): Estimate | null {
    const own = this.own(k)
    if (own) return own
    const a = this.byShard.get(EtaModel.shardOf(k))
    if (!a || a.length < MIN_SAMPLES || q(a, 0.9) > TIGHT * q(a, 0.25)) return null
    return { p75: q(a, 0.75), p90: q(a, 0.9) }
  }

  /**
   * The key's own args if they passed even once, else all args of the shard; null: no history. One run with the same
   * args says more than many with others: a narrowed suite takes 13 s or 500 s by its args. Over a week of runs
   * (2026-12-23) 1-4 own samples were within 2x of the real time for 85% of Boat shards and 100% of ssh shards; all
   * args, for 72% and 73%.
   */
  estimate(k: EtaKey): Estimate | null {
    const own = this.own(k)
    if (own) return own
    const a = this.byShard.get(EtaModel.shardOf(k))
    return a?.length ? { p75: q(a, 0.75), p90: q(a, 0.9) } : null
  }

  /** this model's time over the other's for the shard: the median over the args that passed on both; null: too few */
  ratioTo(other: EtaModel, k: Omit<EtaKey, 'argsKey'>): number | null {
    const at = `${EtaModel.shardOf(k)}|`
    const r: number[] = []
    for (const [key, a] of this.byKey) {
      const b = key.startsWith(at) ? other.byKey.get(key) : undefined
      if (b?.length) r.push(q(a, 0.5) / q(b, 0.5))
    }
    return r.length >= MIN_RATIO_KEYS ? q(r, 0.5) : null
  }

  /**
   * Seconds until a holder that started `elapsed` s ago is done: its p75 less the time it ran (at least 5 s). Past its
   * p90 it may be stuck: 1.5 × p75 less elapsed, at least 15 s. Null: no history (do not wait for it).
   */
  remaining(k: EtaKey, elapsed: number, e: Estimate | null = this.estimate(k)): number | null {
    if (!e) return null
    if (elapsed > e.p90) return Math.max(15, e.p75 * 1.5 - elapsed)
    return Math.max(5, e.p75 - elapsed)
  }

  /** what a box start adds to this shard: p50 on a started box less p50 on a warm one (default 40 s) */
  startCost(k: Omit<EtaKey, 'argsKey'>): number {
    const sk = EtaModel.shardOf(k)
    const w = this.warm.get(sk)
    const c = this.cold.get(sk)
    if (!w || w.length < MIN_SAMPLES || !c || c.length < 3) return DEFAULT_START_COST_SEC
    return Math.max(10, q(c, 0.5) - q(w, 0.5))
  }

  /** learn from runs.db: the passing Boat shards since `t` (not an ssh host's: its times are not a Boat box's, #42) */
  load(db: RunsDb, t: number) {
    for (const r of db.runsSince(t)) {
      if (r.whereRan !== 'boat' || !r.shards) continue
      for (const s of r.shards as (UsageShard & { argsKey?: string })[]) {
        if (s.code !== 0 || !s.secs || s.kind === 'ssh') continue
        this.add({ repo: r.repo, suite: r.suite, shape: r.shape, shard: s.name, argsKey: s.argsKey ?? (r.argsN ? null : '-') }, s.secs, s.how)
      }
    }
  }
}
