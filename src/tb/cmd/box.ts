// The "Boxes" group: box list, box show, box pause, box resume, box reset, box probe, box add ssh, box remove; and the
// old names (boxes, reset, box drain, box undrain) as hidden aliases with their old output, exactly, after one note on
// stderr (spec §4.6).
import { paint, parseDuration, type Ctx } from '../../core/clikit.ts'
import { boxView, type BoxView } from '../boxstate.ts'
import { ago, CliError, Conn, oldNotRunning, request, UsageError, warn, within } from './common.ts'
import { parseMachineConfig, type MachineConfig, type SshHostConfig } from '../machine-config.ts'
import { login } from '../ssh-hosts.ts'
import { applyConfigChange, machineConfigPath, readConfigFile, sshHostCheck, type ConfigFile } from './setup.ts'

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
  /** Boat rows the server does not show while Boat is off (#72); absent from an older server */
  hiddenBoatRows?: number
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
  // the old JSON: without the view a newer server adds to each box, and without its hiddenBoatRows (#72)
  const { t: _t, hiddenBoatRows: _h, ...v } = m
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

/** what an out reason says in `box list`'s note: `paused 1h 40m left: OS updates` */
export function outNote(o: BoxView['out'][number], b: Pick<BoxesView['boxes'][number], 'down'>, now: number): string {
  if (o.kind === 'paused') return `paused${o.until != null ? ` ${ago(o.until - now)} left` : ''}${o.why ? `: ${o.why}` : ''}`
  if (o.kind === 'drained') return `paused by ${o.by}${o.why ? `: ${o.why}` : ''}`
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
      ...view.out.map((o) => outNote(o, b, now)),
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
  if (v.hiddenBoatRows) L.push(`${v.hiddenBoatRows} Boat box row(s) not shown: Boat is off`)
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

/** `box reset <box>` (one box: cmdBoxResetOne; with --drain, also its automatic drain), `box reset --all` (every
 *  quarantined box back, every box's fail counts and the ssh hosts' recheck counts cleared: today's reset op) */
export async function cmdBoxReset(ctx: Ctx): Promise<number> {
  if (ctx.args.length && ctx.values.all) throw new UsageError('give a box or --all, not both')
  if (ctx.values.drain && !ctx.args.length) throw new UsageError('--drain needs a box: box reset <box> --drain')
  if (ctx.args.length) return cmdBoxResetOne(ctx, ctx.args[0], !!ctx.values.drain)
  if (!ctx.values.all) throw new UsageError('say which: <box>, or --all (every quarantined box)')
  const m = await request({ op: 'reset' })
  if (m.t === 'error') throw new CliError(m.error)
  if (m.t !== 'reset') throw new CliError('an unexpected reply from the server')
  if (ctx.json) ctx.out(`${JSON.stringify({ boxes: m.boxes })}\n`)
  else if (m.boxes) ctx.out(`${m.boxes} quarantined box(es) back as stopped\n`)
  else ctx.out(`${ctx.style('out', 'yellow', 'note:')} no box is quarantined; fail counts and recheck counts cleared\n`)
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
  note('box drain', 'box pause', ' (a pause by itself never deletes a box)')
  return cmdBox(['drain', ...ctx.argv])
}

/** `box undrain` (old): note, then the old behavior exactly */
export function cmdUndrainAlias(ctx: Ctx): Promise<number> {
  note('box undrain', 'box resume')
  return cmdBox(['undrain', ...ctx.argv])
}

/** a time as `2026-12-10 14:30 UTC` */
const utc = (t: number) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/** a new op's reply, or a CliError: the server's error (exit 1), or a reply of another kind */
async function ask(op: { op: string; box: string; [k: string]: unknown }): Promise<Record<string, unknown>> {
  const m = await request(op)
  if (m.t === 'error') throw new CliError(m.error)
  if (m.t !== op.op) throw new CliError('an unexpected reply from the server')
  const { t: _t, ...x } = m as Record<string, unknown>
  return x
}

/** `box pause <box> [--for D] [--reason R]` (§6.2) */
export async function cmdBoxPause(ctx: Ctx): Promise<number> {
  const f = ctx.values.for as string | undefined
  let untilMs: number | null = null
  if (f !== undefined) {
    const min = parseDuration(f, 30 * 1440)
    if (min == null) throw new UsageError(`--for takes a duration up to 30d: 90s, 30m, 2h, 1d, or minutes (got '${f}')`)
    untilMs = Date.now() + Math.round(min * 60_000)
  }
  const reason = ctx.values.reason as string | undefined
  const x = await ask({ op: 'pause', box: ctx.args[0], untilMs, ...(reason !== undefined ? { reason } : {}) })
  if (ctx.json) return (ctx.out(`${JSON.stringify(x)}\n`), 0)
  const until = x.until as number | null
  ctx.out(`${x.box}: ${ctx.style('out', 'yellow', 'paused')} ${until != null ? `until ${utc(until)} (${ago(until - Date.now())})` : `until you resume it (test-broker box resume ${x.box})`}; shards on it finish, it takes no new ones\n`)
  return 0
}

/** `box resume <box>` (§6.2): was null: not paused, a note, exit 0 */
export async function cmdBoxResume(ctx: Ctx): Promise<number> {
  const x = await ask({ op: 'resume', box: ctx.args[0] })
  if (ctx.json) return (ctx.out(`${JSON.stringify(x)}\n`), 0)
  const was = x.was as { at: number; reason: string | null; drain?: boolean } | null
  if (!was) ctx.out(`${ctx.style('out', 'yellow', 'note:')} ${x.box} was not paused\n`)
  else ctx.out(`${x.box}: resumed (paused for ${ago(Date.now() - was.at)}${was.drain ? ' by box drain' : ''}${was.reason ? `: ${was.reason}` : ''})\n`)
  return 0
}

/** `box reset <box>` (§6.3): its quarantine, fail counts, hold; an ssh host's down mark and recheck counts. --drain
 *  (#78; the new op resetDrain, so an older server says it does not know it): also its automatic drain */
async function cmdBoxResetOne(ctx: Ctx, box: string, drain: boolean): Promise<number> {
  const x = await ask({ op: drain ? 'resetDrain' : 'resetBox', box })
  if (ctx.json) return (ctx.out(`${JSON.stringify(x)}\n`), 0)
  const cleared = x.cleared as string[]
  if (!cleared.length) ctx.out(`${ctx.style('out', 'yellow', 'note:')} nothing to reset on ${x.box}\n`)
  else ctx.out(`${x.box}: cleared its ${cleared.join(', ')}\n`)
  return 0
}

/** what `box show` gets (§6.5) */
export type BoxDetail = {
  box: string
  view: BoxView
  row: { env: string; size: string; state: string; since: number; lastRepo: string | null; lastUsed: number; kind: 'boat' | 'ssh'; boatId?: string | null; host?: string; slots?: number | null; units: number; unitsUsed: number; memMb: number; memUsedMb: number; holdUntil: number | null }
  speed: { score: number | null; samples: number; slow: boolean; slowMin: number | null; scoreFrom: number | null }
  probe: { score: number; disk: number; io: number; probes: number } | null
  probedMin: number | null
  probing: boolean
  steal: { pct: number; src: string; min: number } | null
  infraFails: number
  reason: string | null
  drain: { at: number; by: string; reason: string; repo?: string } | null
  pause: { at: number; until: number | null; reason: string | null } | null
  down: { min: number; why: string } | null
  recheck: { at: number; inMin: number; stepMin: number } | { stopped: true } | null
  events: ({ t: number; kind: 'state'; state: string; repo: string | null; reason: string | null } | { t: number; kind: 'probe'; ok: boolean; secs: number | null; faults: string[] })[]
}

/** `box show`'s text */
export function boxShowText(d: BoxDetail, now: number, color: boolean): string {
  const r = d.row
  const st = paint(color, stateColor(d.view.shown), d.view.shown)
  const L = [`${paint(color, 'bold', d.box)}  ${st}${d.view.shown !== r.state ? ` (db: ${r.state})` : ''}, since ${ago(now - r.since)}`]
  const kv = (k: string, v: string) => L.push(`  ${`${k}:`.padEnd(9)} ${v}`)
  if (d.view.out.length) kv('out', d.view.out.map((o) => outNote(o, d, now)).join('; '))
  kv('where', r.kind === 'ssh' ? `ssh host ${r.host}, ${r.slots ?? '-'} slot(s)` : `Boat box ${r.boatId ?? '(no Boat id yet)'}, environment ${r.env}, size ${r.size}`)
  const gb = (mb: number) => Math.round((mb / 1024) * 10) / 10
  kv('use', `${r.unitsUsed}/${r.units} units, ${gb(r.memUsedMb)}/${gb(r.memMb)} GB RAM${r.lastRepo ? `; last ran ${r.lastRepo} ${ago(now - r.lastUsed)} ago` : ''}`)
  const s = d.speed
  kv('speed', `${s.score != null ? `${s.score.toFixed(2)}x over ${s.samples} shard(s)` : `no score (${s.samples} shard(s))`}${s.slow ? `; slow${s.slowMin != null ? ` for ${s.slowMin} min` : ''}` : ''}${s.scoreFrom != null ? `; counted from ${utc(s.scoreFrom)}` : ''}`)
  kv('probe', `${d.probe ? `${d.probe.score.toFixed(2)}x (disk ${d.probe.disk.toFixed(2)}x, IO pressure ${d.probe.io}%) over ${d.probe.probes} probe(s)` : 'no probe score'}${d.probedMin != null ? `; last ${d.probedMin} min ago` : ''}${d.probing ? '; probing now' : ''}`)
  kv('steal', d.steal ? `${Math.round(d.steal.pct)}% (${d.steal.src}, ${d.steal.min} min ago)` : '-')
  kv('fails', `${d.infraFails} infra fail(s) in a row${d.reason ? `; last: ${d.reason}` : ''}${r.holdUntil != null && r.holdUntil > now ? `; no resume for ${ago(r.holdUntil - now)}` : ''}`)
  if (d.pause) kv('pause', `since ${utc(d.pause.at)}, ${d.pause.until != null ? `until ${utc(d.pause.until)} (${ago(d.pause.until - now)} left)` : 'until resumed'}${d.pause.reason ? `: ${d.pause.reason}` : ''}`)
  if (d.drain) kv('drain', `${d.drain.by === 'operator' ? 'by you (box drain)' : `${d.drain.by} (automatic)`} since ${utc(d.drain.at)}: ${d.drain.reason}${d.drain.repo ? ` [${d.drain.repo}]` : ''}`)
  if (d.down) kv('down', `for ${d.down.min} min: ${d.down.why}`)
  if (d.recheck) kv('recheck', 'stopped' in d.recheck ? 'no more automatic rechecks (test-broker box reset <box>)' : `${d.recheck.inMin ? `in ${d.recheck.inMin} min` : 'due'} (the wait doubles after each one that fails)`)
  L.push(paint(color, 'bold', `events (${d.events.length}, newest first):`))
  if (!d.events.length) L.push('  none recorded')
  for (const e of d.events) L.push(`  ${utc(e.t)}  ${e.kind === 'state' ? `${e.state}${e.repo ? ` (${e.repo})` : ''}${e.reason ? `: ${e.reason}` : ''}` : `probe ${e.ok ? 'ok' : `FAULT: ${e.faults.join('; ')}`}${e.secs != null ? ` in ${e.secs}s` : ''}`}`)
  return `${L.join('\n')}\n`
}

/** `box show <box> [--json]` (§6.5) */
export async function cmdBoxShow(ctx: Ctx): Promise<number> {
  const x = await ask({ op: 'box', box: ctx.args[0] })
  ctx.out(ctx.json ? `${JSON.stringify(x)}\n` : boxShowText(x as unknown as BoxDetail, Date.now(), ctx.color.out))
  return 0
}

// ---------------------------------------------------------------------------------------------------------------------
// box add ssh, box remove (spec §8.3): change the machine config file, then reload the server when it reads that file

/** an error about the new host (parsed alone, as `new`), said with the flag it came from */
function flagError(msg: string): string {
  const flags: Record<string, string> = { name: '<name>', host: '--host', user: '--user', cpus: '--cpus', memGb: '--mem-gb', slots: '--slots', provider: '--provider' }
  return msg.replace(/^new\.ssh\.hosts(?:\[0\]\.(\w+))?/, (_m, k?: string) => (k ? (flags[k] ?? k) : '<name>'))
}

/** the config as it is now; a file that does not parse: fix it first. `adding`: a host about to be added, so a file
 *  that fails only for want of it (`ssh.mode` trial with no host yet, set by hand for the first host) is accepted */
function currentConfig(cf: ConfigFile, adding?: Record<string, unknown>): MachineConfig {
  try {
    return parseMachineConfig(cf.exists ? cf.doc : undefined, cf.target)
  } catch (e) {
    // only the "mode needs a host" error, and only with ssh a plain object whose hosts is absent or a list: any other
    // shape (hosts as an object, say) would be dropped by the write
    const raw = cf.doc.ssh as Record<string, unknown> | undefined
    const needsHost = /\.ssh\.mode: (on|trial) needs at least one host in /.test((e as Error).message)
    if (adding && cf.exists && needsHost && raw && typeof raw === 'object' && !Array.isArray(raw) && (raw.hosts === undefined || Array.isArray(raw.hosts)))
      try {
        return parseMachineConfig({ ...cf.doc, ssh: { ...raw, hosts: [...((raw.hosts as unknown[] | undefined) ?? []), adding] } }, cf.target)
      } catch {}
    throw new CliError(`${(e as Error).message}; fix the config first (test-broker config check): nothing written`)
  }
}

/** the raw `ssh` object and its hosts, as in the file (the key order kept) */
function rawSsh(doc: Record<string, unknown>): { ssh: Record<string, unknown>; hosts: Record<string, unknown>[] } {
  const ssh = (doc.ssh && typeof doc.ssh === 'object' ? doc.ssh : {}) as Record<string, unknown>
  const hosts = (Array.isArray(ssh.hosts) ? ssh.hosts : []) as Record<string, unknown>[]
  return { ssh, hosts }
}

/** `ssh` with its mode set: an existing key keeps its place, a new one goes first */
const withMode = (ssh: Record<string, unknown>, mode: string) => ('mode' in ssh ? { ...ssh, mode } : { mode, ...ssh })

/** `box add ssh <name> --host H --cpus N --mem-gb N [...]` */
export async function cmdBoxAddSsh(ctx: Ctx): Promise<number> {
  const v = ctx.values
  const name = ctx.args[0]
  for (const f of ['host', 'cpus', 'mem-gb']) if (v[f] === undefined) throw new UsageError(`missing --${f}`)
  const entry: Record<string, unknown> = { name, host: v.host }
  if (v.user !== undefined) entry.user = v.user
  entry.cpus = Number(v.cpus)
  entry.memGb = Number(v['mem-gb'])
  if (v.slots !== undefined) entry.slots = Number(v.slots)
  if (v['no-fsync']) entry.fsync = false
  if (v['no-pin']) entry.pin = false
  if (v.provider !== undefined) entry.provider = v.provider
  const cf = readConfigFile(machineConfigPath())
  const cfg = currentConfig(cf, entry)
  // (step 1, the Boat side check, went with #72: ssh hosts run with Boat off)
  // 2. the values, by the config's own rules (the host alone in a config)
  let host: SshHostConfig
  try {
    host = parseMachineConfig({ ssh: { hosts: [entry] } }, 'new').ssh.hosts[0]
  } catch (e) {
    throw new UsageError(flagError((e as Error).message))
  }
  // 4, before the check (no ssh call for a host refused anyway): a name or host already listed; ssh.mode off
  const { ssh, hosts } = rawSsh(cf.doc)
  if (hosts.some((h) => h.name === host.name)) throw new CliError(`ssh host ${host.name} is already listed in ${cf.target}`)
  const same = hosts.find((h) => h.host === host.host)
  if (same) throw new CliError(`host ${host.host} is already listed in ${cf.target}, as ${String(same.name)}`)
  const notes: string[] = []
  let next: Record<string, unknown> = { ...ssh, hosts: [...hosts, entry] }
  const mode = typeof ssh.mode === 'string' ? ssh.mode : 'off'
  if (mode === 'off') {
    const others = hosts.map((h) => String(h.name))
    if (others.length && !v.enable) throw new CliError(`ssh.mode is off, and ${others.length} other host(s) are listed (${others.join(', ')}): --enable turns ssh on, and brings them back too`)
    next = withMode(next, 'on')
    notes.push(others.length ? `ssh.mode was off: set to on; this also brings back ${others.join(', ')}` : 'ssh.mode was off: set to on')
  }
  // 3. the host, as doctor checks it (a fail stops here)
  if (!v['no-check']) {
    const c = await sshHostCheck(host, cfg.ssh)
    if (c.status === 'fail') throw new CliError(`${c.detail}\nfix: ${c.fix}\n(--no-check adds it anyway)`)
    if (c.status === 'warn') ctx.err(`${ctx.style('err', 'yellow', 'warning:')} ${c.detail}${c.fix ? `\n  fix: ${c.fix}` : ''}\n`)
    else if (!ctx.json) ctx.err(`test-broker: checked ${c.detail}\n`)
  }
  // 5-7
  return applyConfigChange(ctx, cf, { ...cf.doc, ssh: next }, { done: `added ssh host ${host.name} (${login(host)}, ${host.cpus} CPUs, ${host.memGb} GB)`, notes, json: { added: host.name } })
}

/** a box name as an ssh host's name: `ssh-<name>`, `ssh:<name>` or `<name>` */
const hostNameOf = (box: string) => box.replace(/^ssh[-:]/, '')

/** `box remove <box>`: an ssh host out of the config (a Boat box: the pool manages it) */
export async function cmdBoxRemove(ctx: Ctx): Promise<number> {
  const box = ctx.args[0]
  const cf = readConfigFile(machineConfigPath())
  currentConfig(cf)
  const { ssh, hosts } = rawSsh(cf.doc)
  const want = hostNameOf(box)
  let i = hosts.findIndex((h) => h.name === want || h.name === box)
  if (i < 0) {
    // a unique end of a name (`devops2` for `prod-devops2`)
    const m = hosts.flatMap((h, j) => (typeof h.name === 'string' && h.name.endsWith(`-${want}`) ? [j] : []))
    if (m.length > 1) throw new CliError(`${box} matches ${m.map((j) => String(hosts[j].name)).join(', ')}: say which`)
    if (m.length === 1) i = m[0]
  }
  if (i < 0) {
    if (await isBoatBox(box)) throw new CliError(`${box} is a Boat box: the pool manages Boat boxes; use 'box pause' to keep it out`)
    throw new CliError(`no ssh host ${box} in ${cf.target}${hosts.length ? ` (listed: ${hosts.map((h) => String(h.name)).join(', ')})` : ''}`)
  }
  const gone = String(hosts[i].name)
  const rest = hosts.filter((_, j) => j !== i)
  // its provider's entry (usage billing) would name no host once it is gone: never dropped silently
  const pid = (h: Record<string, unknown>) => String(h.provider ?? h.name)
  const provs = cf.doc.providers && typeof cf.doc.providers === 'object' ? (cf.doc.providers as Record<string, unknown>) : {}
  const id = pid(hosts[i])
  if (id in provs && !rest.some((h) => pid(h) === id))
    throw new CliError(`ssh host ${gone} is the last host on the provider "${id}", and providers.${id} is set in ${cf.target} (its billing and limits): remove that entry, or move it to another provider id, first`)
  let next: Record<string, unknown> = { ...ssh, hosts: rest }
  const notes: string[] = []
  if (!rest.length && ssh.mode !== undefined && ssh.mode !== 'off') {
    next = withMode(next, 'off')
    notes.push(`${gone} was the last ssh host: ssh.mode set to off`)
  }
  return applyConfigChange(ctx, cf, { ...cf.doc, ssh: next }, { done: `removed ssh host ${gone}`, notes, json: { removed: gone } })
}

/** a Boat box the server knows by this name, its Boat id or the end of its name (no server: false) */
async function isBoatBox(box: string): Promise<boolean> {
  const c = await Conn.open()
  if (!c) return false
  c.send({ op: 'boxes' })
  const m = await within(c.next(), 5000)
  c.close()
  if (!m || m.t !== 'boxes' || !Array.isArray(m.boxes)) return false
  return (m.boxes as { name: string; size: string; boatId?: string }[]).some((b) => b.size !== 'ssh' && (b.name === box || b.boatId === box || b.name.endsWith(`-${box}`)))
}
