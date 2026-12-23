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
// While a shard runs on a Boat box its steal is read too (#99, StealWatch): high in 2 checks in a row early in the
// shard, and an ssh host free, it is stopped and runs again there.

/** the wrapper's steal line (the last one in the output); not anchored at the start: a background process may have
 *  left a partial line before it */
const WRAP_RE = /cib-wrap: cpu steal ([\d.]+)% of the CPU time the box wanted over (\d+)s \(steal (\d+) of (\d+) ticks\)\s*$/gm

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

/** Prints the box's CPU ticks so far, `cib-ticks <busy> <steal>` (busy as in cib-wrap.sh's cpu_ticks). */
export const TICKS_COMMAND = `awk '$1 == "cpu" { printf "cib-ticks %.0f %.0f\\n", $2 + $3 + $4 + $7 + $8, $9; exit }' /proc/stat`

export type Ticks = { busy: number; steal: number }
export function parseTicks(out: string): Ticks | null {
  const m = /^cib-ticks (\d+) (\d+)$/m.exec(out)
  return m ? { busy: Number(m[1]), steal: Number(m[2]) } : null
}

/**
 * Steal while a shard runs (#99): each reading is compared with the one before it. `high` counts the checks in a row
 * at or above `pct`; a check with fewer than `minTicks` ticks, or a failed reading, starts the count again.
 */
export class StealWatch {
  private last: Ticks | null = null
  /** the steal (%) of each check in the present row of high ones, oldest first */
  high: number[] = []
  /** the newest check's ticks */
  ticks = 0

  feed(t: Ticks | null, pct: number, minTicks: number): void {
    const was = this.last
    this.last = t
    const busy = t && was ? t.busy - was.busy : -1
    const steal = t && was ? t.steal - was.steal : -1
    this.ticks = busy + steal
    if (busy < 0 || steal < 0 || this.ticks < Math.max(1, minTicks) || (100 * steal) / this.ticks < pct) this.high = []
    else this.high.push(Math.round((1000 * steal) / this.ticks) / 10)
  }
}

/** A timeout in test output: a hook or test that ran out of time ("Hook timed out in 10000ms", "Timeout of 2000ms",
 *  "exceeded timeout", pytest-timeout's "Timeout >10.0s"). */
export const TIMEOUT_RE = /\btimed out\b|\btimeout of \d|\bexceeded (the )?timeout\b|\btimeout exceeded\b|\bETIMEDOUT\b|\bTimeout >\d/i
/** a line that reports a test that passed (its name may say "timed out") */
const PASSED_RE = /^\s*(✓|✔|√|PASS\b|ok \d|\[ *OK *\])|\bPASSED\b/

/** colour codes: test runners colour their output under CI=1 too (`✓` arrives as `\x1b[32m✓\x1b[39m`) */
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g

/** The first line of `text` with a timeout that is not a passing test's name, plain and trimmed; or null. */
export function timeoutLine(text: string): string | null {
  for (const raw of text.split('\n')) {
    const l = raw.replace(ANSI_RE, '')
    if (TIMEOUT_RE.test(l) && !PASSED_RE.test(l)) return l.trim().slice(0, 300)
  }
  return null
}

export type StealCfg = { stealSlowPct: number; stealClearPct: number; stealAgeMin: number; stealMinTicks: number }

export class StealTracker {
  private last = new Map<string, StealSample>()
  /** boxes that steal itself made slow: they clear below stealClearPct (another signal's slow does not lower the bar) */
  private slow = new Set<string>()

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

  /** At or above stealSlowPct, or at or above stealClearPct once steal made the box slow. */
  high(box: string, now: number, c: StealCfg): boolean {
    const s = this.latest(box, now, c)
    const h = !!s && s.pct >= (this.slow.has(box) ? c.stealClearPct : c.stealSlowPct)
    if (h) this.slow.add(box)
    else this.slow.delete(box)
    return h
  }

  /** forget a box: an ssh host back from an automatic drain, or replaced by another machine under its name */
  forget(box: string) {
    this.last.delete(box)
    this.slow.delete(box)
  }

  /** forget boxes that are gone */
  keep(alive: Set<string>) {
    for (const b of this.last.keys()) if (!alive.has(b)) this.last.delete(b)
    for (const b of this.slow) if (!alive.has(b)) this.slow.delete(b)
  }
}
