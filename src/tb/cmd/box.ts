// The "Boxes" group: box list, box reset --all, box probe; and the old names (boxes, reset, box drain, box undrain)
// as hidden aliases with their old output, exactly, after one note on stderr (spec §4.6).
import { paint, type Ctx } from '../../core/clikit.ts'
import { boxView, type BoxView } from '../boxstate.ts'
import { CliError, Conn, oldNotRunning, request, UsageError, warn } from './common.ts'

/** the one stderr line an old name prints first */
export function noteText(old: string, now: string, more = ''): string {
  return `test-broker: note: '${old}' is now '${now}'${more}; the old name goes in a later release.\n`
}
const note = (old: string, now: string, more = '') => process.stderr.write(noteText(old, now, more))

/** a box state's color: idle green, busy blue, paused yellow, down and quarantined red, retired magenta, the rest dim */
export function stateColor(s: string): 'green' | 'blue' | 'yellow' | 'red' | 'magenta' | 'dim' {
  return s === 'idle' ? 'green' : s === 'busy' ? 'blue' : s === 'paused' ? 'yellow' : s === 'down' || s === 'quarantined' ? 'red' : s === 'retired' ? 'magenta' : 'dim'
}

/** a box as `boxes` and `status` send it */
export type WireBox = { name: string; size: string; state: string; reason?: string | null; drain?: { by: string; reason: string } | null; drained?: string | null; down?: { min: number; why: string } | null; view?: BoxView }

/** a box's view: the server's, else worked out here from the fields an older server sends */
export function viewOf(b: WireBox, now: number): BoxView {
  if (b.view) return b.view
  const drain = b.drain ?? (b.drained ? { by: b.drained, reason: '' } : null)
  return boxView({ name: b.name, size: b.size, state: b.state as BoxView['db'], reason: b.reason ?? null }, {
    flags: { drain: () => (drain ? { at: 0, by: drain.by as 'operator', reason: drain.reason } : null) },
    down: { get: () => (b.down ? { since: now - b.down.min * 60_000, why: b.down.why } : undefined) },
    now,
  })
}

/** the old `reset` (an alias of `box reset --all`): the old text */
export async function cmdReset(ctx: Ctx): Promise<number> {
  const argv = ctx.argv
  note('reset', 'box reset --all')
  if (argv.length) throw new UsageError('usage: test-broker reset')
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  c.send({ op: 'reset' })
  const m = await c.next()
  c.close()
  if (m?.t === 'error') warn(m.error)
  if (m?.t !== 'reset') return 1
  process.stdout.write(`${m.boxes} quarantined box(es) back as stopped\n`)
  return 0
}

export type BoxesView = {
  speed: { mode: string; slowAt: number; clearAt: number; retireAfterMin: number; maxRetirePerDay: number; minSamples: number; stealSlowPct?: number }
  retiredToday: number
  boxes: { name: string; size: string; state: string; score: number | null; samples: number; slow: boolean; slowMin: number | null; drain: { by: string; reason: string } | null; infraFails: number; probe?: { score: number; disk: number; probes: number } | null; probedMin?: number | null; probing?: boolean; steal?: { pct: number; src: string; min: number } | null; kind?: 'ssh'; host?: string; unitsUsed?: number; units?: number; down?: { min: number; why: string } | null; recheck?: { inMin: number } | { stopped: true } | null }[]
}

export function boxesText(v: BoxesView): string {
  const s = v.speed
  const L = [`speed: mode ${s.mode}, slow at ${s.slowAt}x (${s.minSamples}+ shards), normal again below ${s.clearAt}x${s.mode === 'retire' ? `, retired after ${s.retireAfterMin} min slow if it ran again (${v.retiredToday} of ${s.maxRetirePerDay} in the last 24 h)` : ''}${s.stealSlowPct != null ? `; CPU steal at or above ${s.stealSlowPct}% is slow` : ''}`]
  const w = Math.max(4, ...v.boxes.map((b) => b.name.length))
  L.push(`${'box'.padEnd(w)}  ${'state'.padEnd(11)}  score  shards  probe  disk  probed  steal  note`)
  for (const b of v.boxes) {
    const note = [
      b.kind === 'ssh' ? `ssh host ${b.host} (${b.unitsUsed ?? 0}/${b.units ?? 0} units in use)` : '',
      b.slow ? `slow${b.slowMin != null ? ` for ${b.slowMin} min` : ''}` : '',
      b.drain ? `drained (${b.drain.by}: ${b.drain.reason})` : '',
      b.infraFails ? `${b.infraFails} infra fail(s)` : '',
      b.down ? `down for ${b.down.min} min (no answer over ssh; checked every minute)` : '',
      b.recheck ? ('stopped' in b.recheck ? 'no more automatic rechecks (test-broker reset)' : b.recheck.inMin ? `recheck in ${b.recheck.inMin} min` : 'recheck due') : '',
      b.probing ? 'probing now' : '',
    ].filter(Boolean).join('; ')
    const p = b.probe
    const ago = b.probedMin != null ? `${b.probedMin}m ago` : '-'
    const steal = b.steal ? `${Math.round(b.steal.pct)}%` : '-'
    L.push(`${b.name.padEnd(w)}  ${b.state.padEnd(11)}  ${(b.score != null ? b.score.toFixed(2) : '-').padStart(5)}  ${String(b.samples).padStart(6)}  ${(p ? p.score.toFixed(2) : '-').padStart(5)}  ${(p ? p.disk.toFixed(2) : '-').padStart(4)}  ${ago.padStart(6)}  ${steal.padStart(5)}  ${note}`)
  }
  return `${L.join('\n')}\n`
}

/** the old `boxes` (an alias of `box list`): the old text and JSON, exactly */
export async function cmdBoxes(ctx: Ctx): Promise<number> {
  const argv = ctx.argv
  note('boxes', 'box list')
  const json = argv.includes('--json')
  if (argv.some((a) => a !== '--json')) throw new UsageError('usage: test-broker boxes [--json]')
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  c.send({ op: 'boxes' })
  const m = await c.next()
  c.close()
  if (m?.t === 'error') warn(m.error)
  if (m?.t !== 'boxes') return 1
  // the old JSON: without the view a newer server adds to each box
  const { t: _t, ...v } = m
  if (Array.isArray(v.boxes)) v.boxes = v.boxes.map(({ view: _v, ...b }: Record<string, unknown>) => b)
  process.stdout.write(json ? `${JSON.stringify(v)}\n` : boxesText(v as unknown as BoxesView))
  return 0
}

/** the old `box drain` and `box undrain` (aliases of box pause and box resume), and the old `box probe` path */
export async function cmdBox(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv
  const usage = 'usage: test-broker box drain <box> [--reason "<why>"] | test-broker box undrain <box> | test-broker box probe <box>'
  if (verb !== 'drain' && verb !== 'undrain' && verb !== 'probe') throw new UsageError(usage)
  let box: string | null = null
  let reason: string | null = null
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--reason' && verb === 'drain') reason = rest[++i] ?? null
    else if (!box && !rest[i].startsWith('-')) box = rest[i]
    else throw new UsageError(usage)
  }
  if (!box) throw new UsageError(usage)
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  c.send({ op: verb, box, ...(reason ? { reason } : {}) })
  const m = await c.next()
  c.close()
  if (m?.t === 'error') {
    warn(m.error)
    return 1
  }
  if (m?.t === 'probe') {
    const x = m as unknown as { box: string; aborted: boolean; faults: string[]; secs: number; result: Record<string, unknown> | null; score: { score: number; cpu: number; disk: number; probes: number } | null }
    if (x.aborted) process.stdout.write(`${x.box}: probe stopped: a shard took the box\n`)
    else {
      const r = x.result ?? {}
      process.stdout.write(`${x.box}: ${x.faults.length ? `FAULT: ${x.faults.join('; ')}` : 'healthy'} (${x.secs}s)\n`)
      process.stdout.write(`  cpu ${r.cpu1}s one core, ${r.cpuN}s all ${r.nproc}; disk write ${r.write}s, read ${r.read}s; repo ${r.repoMb ?? '-'} MB in ${r.repoSecs ?? '-'}s; ${r.freeGb} GB free, ${r.memMb} MB RAM free, IO pressure ${r.ioSome ?? '-'}\n`)
      process.stdout.write(x.score ? `  probe score ${x.score.score}x the other boxes (disk ${x.score.disk}x) over ${x.score.probes} probe(s)\n` : '  no probe score yet (needs probes of 2 other boxes of its size)\n')
    }
    return x.faults.length ? 1 : 0
  }
  if (m?.t === 'drain') process.stdout.write(`${m.box}: drained; ${m.kept ? 'an ssh host: no new shards until `test-broker box undrain`' : m.deleted ? 'it was free: deleted now' : `it is ${m.state}: deleted once free`}\n`)
  else if (m?.t === 'undrain') process.stdout.write(`${m.box}: undrained (was drained by ${m.was.by}: ${m.was.reason})\n`)
  else return 1
  return 0
}

/** what an out reason says in `box list`'s note */
function outNote(o: BoxView['out'][number], b: BoxesView['boxes'][number]): string {
  if (o.kind === 'drained' || o.kind === 'paused') return `paused by ${o.by}${o.why ? `: ${o.why}` : ''}`
  if (o.kind === 'down') return b.down ? `down for ${b.down.min} min (no answer over ssh; checked every minute)` : `down${o.why ? `: ${o.why}` : ''}`
  return `${o.kind}${o.why ? `: ${o.why}` : ''}`
}

/** `box list`: today's `boxes` columns with the state a person sees first (colored), and why each box is out */
export function boxListText(v: BoxesView, now: number, color: boolean): string {
  const s = v.speed
  const L = [`speed: mode ${s.mode}, slow at ${s.slowAt}x (${s.minSamples}+ shards), normal again below ${s.clearAt}x${s.mode === 'retire' ? `, retired after ${s.retireAfterMin} min slow if it ran again (${v.retiredToday} of ${s.maxRetirePerDay} in the last 24 h)` : ''}${s.stealSlowPct != null ? `; CPU steal at or above ${s.stealSlowPct}% is slow` : ''}`]
  const w = Math.max(4, ...v.boxes.map((b) => b.name.length))
  L.push(paint(color, 'bold', `${'state'.padEnd(11)}  ${'box'.padEnd(w)}  ${'db'.padEnd(11)}  score  shards  probe  disk  probed  steal  note`))
  for (const b of v.boxes) {
    const view = viewOf(b as WireBox, now)
    const note = [
      b.kind === 'ssh' ? `ssh host ${b.host} (${b.unitsUsed ?? 0}/${b.units ?? 0} units in use)` : '',
      ...view.out.map((o) => outNote(o, b)),
      b.slow ? `slow${b.slowMin != null ? ` for ${b.slowMin} min` : ''}` : '',
      b.infraFails ? `${b.infraFails} infra fail(s)` : '',
      b.recheck ? ('stopped' in b.recheck ? 'no more automatic rechecks (test-broker box reset --all)' : b.recheck.inMin ? `recheck in ${b.recheck.inMin} min` : 'recheck due') : '',
      b.probing ? 'probing now' : '',
    ].filter(Boolean).join('; ')
    const p = b.probe
    const ago = b.probedMin != null ? `${b.probedMin}m ago` : '-'
    const steal = b.steal ? `${Math.round(b.steal.pct)}%` : '-'
    const st = `${paint(color, stateColor(view.shown), view.shown)}${' '.repeat(Math.max(0, 11 - view.shown.length))}`
    L.push(`${st}  ${b.name.padEnd(w)}  ${b.state.padEnd(11)}  ${(b.score != null ? b.score.toFixed(2) : '-').padStart(5)}  ${String(b.samples).padStart(6)}  ${(p ? p.score.toFixed(2) : '-').padStart(5)}  ${(p ? p.disk.toFixed(2) : '-').padStart(4)}  ${ago.padStart(6)}  ${steal.padStart(5)}  ${note}`.trimEnd())
  }
  return `${L.join('\n')}\n`
}

/** `box list [--json]` */
export async function cmdBoxList(ctx: Ctx): Promise<number> {
  const m = await request({ op: 'boxes' })
  if (m.t === 'error') throw new CliError(m.error)
  if (m.t !== 'boxes') throw new CliError('an unexpected reply from the server')
  const { t: _t, ...v } = m
  const now = Date.now()
  const view = v as unknown as BoxesView
  // each box with its view (worked out here when an older server sent none)
  for (const b of view.boxes) (b as WireBox).view = viewOf(b as WireBox, now)
  ctx.out(ctx.json ? `${JSON.stringify(view)}\n` : boxListText(view, now, ctx.color.out))
  return 0
}

/** `box reset --all`: every quarantined box back (today's reset). One box (`box reset <box>`) comes later. */
export async function cmdBoxReset(ctx: Ctx): Promise<number> {
  if (ctx.args.length) throw new UsageError(`reset of one box is not supported yet; use --all`)
  if (!ctx.values.all) throw new UsageError('say which: --all (every quarantined box)')
  const m = await request({ op: 'reset' })
  if (m.t === 'error') throw new CliError(m.error)
  if (m.t !== 'reset') throw new CliError('an unexpected reply from the server')
  if (ctx.json) ctx.out(`${JSON.stringify({ boxes: m.boxes })}\n`)
  else if (m.boxes) ctx.out(`${m.boxes} quarantined box(es) back as stopped\n`)
  else ctx.out(`${ctx.style('out', 'yellow', 'note:')} nothing to reset: no box is quarantined\n`)
  return 0
}

/** `box probe <box> [--json]`: today's probe (an old command: the old answers when the server is down) */
export async function cmdBoxProbe(ctx: Ctx): Promise<number> {
  if (!ctx.json) return cmdBox(['probe', ctx.args[0]])
  const c = await Conn.open()
  if (!c) return oldNotRunning()
  c.send({ op: 'probe', box: ctx.args[0] })
  const m = await c.next()
  c.close()
  if (!m) throw new CliError('the server closed the connection without an answer')
  if (m.t === 'error') throw new CliError(m.error)
  const { t: _t, ...x } = m as { t: string; faults?: string[] }
  ctx.out(`${JSON.stringify(x)}\n`)
  return x.faults?.length ? 1 : 0
}

/** `box drain` (old): note, then the old behavior exactly */
export function cmdDrainAlias(ctx: Ctx): Promise<number> {
  note('box drain', 'box pause', ' (a pause never deletes a box)')
  return cmdBox(['drain', ...ctx.argv])
}

/** `box undrain` (old): note, then the old behavior exactly */
export function cmdUndrainAlias(ctx: Ctx): Promise<number> {
  note('box undrain', 'box resume')
  return cmdBox(['undrain', ...ctx.argv])
}
