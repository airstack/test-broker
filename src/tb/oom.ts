// OOM kills (#18): when the box runs out of memory, the kernel's OOM killer stops a process, often a test worker. The
// test runner then reports a plain failure ("Worker exited unexpectedly"), names no test file, and the worker's files
// never run. The wrapper (cib-wrap.sh) reads the box's OOM kill counter before and after each shard and prints:
//   cib-wrap: oom kill: <n> process(es) killed by the kernel OOM killer over <secs>s; box memory <total> MB, lowest available <low> MB
//   cib-wrap: oom victim: pid <pid> (<name>), <rss> MB resident, <this shard|not this shard|owner unknown>
// A failed shard with an OOM kill on its box is a box fault: it runs again on another box. A kill of another slot's
// process counts too: memory is box-wide, and a killed service (a database container) fails the tests that use it.

/** "?" when the wrapper could not read the value */
const KILL_RE = /cib-wrap: oom kill: (\d+) process\(es\) killed by the kernel OOM killer over (\d+)s; box memory (\d+|\?) MB, lowest available (\d+|\?) MB\s*$/gm
const VICTIM_RE = /cib-wrap: oom victim: pid (\d+) \((.*)\), (\d+) MB resident, (this shard|not this shard|owner unknown)\s*$/gm

export type OomVictim = { pid: number; name: string; rssMb: number; who: 'this shard' | 'not this shard' | 'owner unknown' }
export type OomReport = { kills: number; secs: number; totalMb: number | null; lowMb: number | null; victims: OomVictim[] }

const num = (s: string) => (s === '?' ? null : Number(s))

/** The wrapper's OOM lines in `out` (complete lines); null when none. The last kill line wins; victims are the ones
 *  after it. */
export function parseOom(out: string): OomReport | null {
  let last: RegExpExecArray | null = null
  for (const m of out.matchAll(KILL_RE)) last = m
  if (!last) return null
  const victims: OomVictim[] = []
  for (const m of out.slice(last.index).matchAll(VICTIM_RE)) victims.push({ pid: Number(m[1]), name: m[2], rssMb: Number(m[3]), who: m[4] as OomVictim['who'] })
  return { kills: Number(last[1]), secs: Number(last[2]), totalMb: num(last[3]), lowMb: num(last[4]), victims }
}

/** Collects one attempt's OOM lines and vitest summaries as the output arrives (whole lines only): s.log is a tail,
 *  and holds earlier attempts too. */
export class OomLines {
  private oom = ''
  private files = ''
  feed(lines: string) {
    if (!lines.includes('cib-wrap: oom ') && !lines.includes('Test Files')) return
    for (const l of lines.split('\n')) {
      if (l.includes('cib-wrap: oom ')) this.oom = (this.oom + l + '\n').slice(-8000)
      else if (l.includes('Test Files')) this.files = (this.files + l + '\n').slice(-2000)
    }
  }
  report(): OomReport | null {
    return parseOom(this.oom)
  }
  unreported(): number {
    return unreportedFiles(this.files)
  }
}

/** vitest's summary: `Test Files  1 failed | 1002 passed (1004)`. The test files that never reported (a killed
 *  worker's), summed over every summary (a shard may run vitest more than once), or 0. */
export function unreportedFiles(out: string): number {
  let n = 0
  for (const m of out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').matchAll(/Test Files\s+([^\n(]*)\((\d+)\)/g)) {
    const seen = [...m[1].matchAll(/(\d+)\s+[a-z]+/g)].reduce((a, x) => a + Number(x[1]), 0)
    n += Math.max(0, Number(m[2]) - seen)
  }
  return n
}

/** The box fault text for a failed shard with an OOM kill on its box. */
export function oomFault(r: OomReport, unreported: number): string {
  const mem = `box memory ${r.totalMb ?? '?'} MB, lowest available ${r.lowMb ?? '?'} MB`
  const v = r.victims.length
    ? r.victims.map((x) => `${x.name} (pid ${x.pid}, ${x.rssMb} MB, ${x.who})`).join('; ')
    : `${r.kills} process(es); the kernel log was not readable`
  const files = unreported ? `; ${unreported} test file(s) never reported, so their tests did not run` : ''
  return `box out of memory: the kernel OOM killer stopped ${v}; ${mem}${files}`
}
