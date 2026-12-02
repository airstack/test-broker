// CPU steal (#13): the CPU time a Boat box's VM host gave to other VMs while the box had work to run. A box can run
// with high steal for hours (17-56% seen over 1.5 h) and still pass the speed checks: run scores need many shards,
// probe scores need 2 probes, and both compare against peers that may share the crowded host. Its shards then fail on
// setup or hook timeouts, not assertions. Steal is measured directly, box-wide, as a share of busy + steal ticks:
//   - by the wrapper (cib-wrap.sh) over each shard: `cib-wrap: cpu steal <pct>% ... (steal <s> of <n> ticks)`
//   - by each probe, over its CPU work: `probe.steal <pct>` and `probe.stealTicks <n>`
// The newest sample with enough ticks (speed.stealMinTicks) and at most speed.stealAgeMin old counts. At or above
// speed.stealSlowPct the box is slow (placement takes it last; retire may drain it); once slow, it clears below
// speed.stealClearPct. A shard that failed with a timeout in its output while its own steal was at or above
// stealSlowPct is a box fault: the box is charged and the shard runs again on another box.

/** the wrapper's steal line (the last one in the output) */
const WRAP_RE = /^cib-wrap: cpu steal ([\d.]+)% of the CPU time the box wanted over (\d+)s \(steal (\d+) of (\d+) ticks\)\s*$/gm

export type StealSample = { pct: number; ticks: number; t: number; src: 'shard' | 'probe' }

/** The wrapper's steal line in a shard's output, or null. */
export function parseStealLine(out: string): { pct: number; ticks: number; secs: number } | null {
  let last: RegExpExecArray | null = null
  for (const m of out.matchAll(WRAP_RE)) last = m
  if (!last) return null
  const pct = Number(last[1])
  const ticks = Number(last[4])
  if (!Number.isFinite(pct) || !Number.isFinite(ticks)) return null
  return { pct, ticks, secs: Number(last[2]) }
}

/** A timeout in test output: a hook or test that ran out of time ("Hook timed out in 10000ms", "Timeout of 2000ms",
 *  "exceeded timeout"). */
export const TIMEOUT_RE = /\btimed out\b|\btimeout of \d|\bexceeded (the )?timeout\b|\btimeout exceeded\b|\bETIMEDOUT\b/i

export type StealCfg = { stealSlowPct: number; stealClearPct: number; stealAgeMin: number; stealMinTicks: number }

export class StealTracker {
  private last = new Map<string, StealSample>()

  /** Keep a sample; one with too few ticks says nothing (an idle box has no steal to show). True when kept. */
  record(box: string, s: StealSample, c: StealCfg): boolean {
    if (s.ticks < c.stealMinTicks) return false
    const was = this.last.get(box)
    if (!was || s.t >= was.t) this.last.set(box, s)
    return true
  }

  /** The newest sample that still counts, or null. */
  latest(box: string, now: number, c: StealCfg): StealSample | null {
    const s = this.last.get(box)
    return s && now - s.t <= c.stealAgeMin * 60_000 ? s : null
  }

  /** At or above stealSlowPct (stealClearPct when the box is already slow). */
  high(box: string, now: number, c: StealCfg, wasSlow: boolean): boolean {
    const s = this.latest(box, now, c)
    return !!s && s.pct >= (wasSlow ? c.stealClearPct : c.stealSlowPct)
  }

  /** forget boxes that are gone */
  keep(alive: Set<string>) {
    for (const b of this.last.keys()) if (!alive.has(b)) this.last.delete(b)
  }
}
