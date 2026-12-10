// One state model for a box (a Boat box or an ssh host), and one check of whether it may take new work. Every place
// that decides whether a box takes a shard, a probe or a recheck asks `usable` (or its recheck variant here), so the
// reasons a box is out are written once. The view (`boxView`) is what `box list` and `status` show.
import type { BoxRow } from '../core/boxes-db.ts'
import type { Drain, Pause } from './boxspeed.ts'
import { isSshRow } from './ssh-hosts.ts'

/** what a person sees: the first reason the box is out, else its DB state in plain words */
export type Shown = 'idle' | 'busy' | 'starting' | 'stopped' | 'paused' | 'removing' | 'down' | 'quarantined' | 'retired'
export type OutKind = 'paused' | 'drained' | 'removing' | 'quarantined' | 'down' | 'retired'
/** a reason the box is out: by you (an operator) or by the broker, why, and until when (null: until undone) */
export type Out = { kind: OutKind; by: 'you' | 'broker'; why: string | null; until: number | null }
/** out: every reason it is out, the first is `shown` */
export type BoxView = { shown: Shown; db: BoxRow['state']; out: Out[] }

/** what a box's view reads besides its row: the drains and pauses, the ssh hosts that do not answer, an ssh host's
 *  next recheck (at: when; stopped: no more automatic rechecks), the time; removing: the ssh hosts taken out of the
 *  config by a reload, kept until no shard of ours is on them (none: no host is) */
export type BoxCtx = {
  flags: { drain(box: string): Drain | null; pause?(box: string): Pause | null }
  down: { get(box: string): { since: number; why: string } | undefined }
  recheck?: { get(box: string): { at: number; stopped?: boolean } | null }
  now: number
  removing?: { get(box: string): { why: string } | undefined }
}

type Row = Pick<BoxRow, 'name' | 'size' | 'state' | 'reason'>

/** the order of `out` (and so of `shown`): a pause or an operator drain first, then removing, quarantined, down, retired */
const ORDER: OutKind[] = ['paused', 'drained', 'removing', 'quarantined', 'down', 'retired']

/** every reason the box is out, in the order of ORDER */
export function outOf(row: Row, ctx: BoxCtx): Out[] {
  const out: Out[] = []
  const p = ctx.flags.pause?.(row.name) ?? null
  if (p) out.push({ kind: 'paused', by: 'you', why: p.reason, until: p.until })
  const d = ctx.flags.drain(row.name)
  // an operator drain (the `box drain` alias) shows as paused, by you; the broker's own drains (retire, hang, an
  // incomplete install) as retired
  if (d?.by === 'operator') out.push({ kind: 'drained', by: 'you', why: d.reason, until: null })
  // taken out of the config (a reload): the operator's act
  const rm = ctx.removing?.get(row.name)
  if (rm) out.push({ kind: 'removing', by: 'you', why: rm.why, until: null })
  if (row.state === 'quarantined') out.push({ kind: 'quarantined', by: 'broker', why: row.reason ?? null, until: null })
  const down = isSshRow(row) ? ctx.down.get(row.name) : undefined
  if (down) out.push({ kind: 'down', by: 'broker', why: down.why, until: null })
  if (d && d.by !== 'operator') out.push({ kind: 'retired', by: 'broker', why: d.by === 'retire' ? d.reason : `${d.by}: ${d.reason}`, until: null })
  out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
  // an ssh host's quarantine and automatic drain last until its next recheck (§6.4), when nothing of the operator's
  // keeps it out (a pause or a drain is never rechecked)
  const r = isSshRow(row) && out.every((x) => x.kind !== 'paused' && x.kind !== 'drained' && x.kind !== 'removing') ? ctx.recheck?.get(row.name) : null
  if (r && !r.stopped) for (const x of out) if (x.kind === 'quarantined' || x.kind === 'retired') x.until = r.at
  return out
}

const SHOWN: Record<OutKind, Shown> = { paused: 'paused', drained: 'paused', removing: 'removing', quarantined: 'quarantined', down: 'down', retired: 'retired' }

/** the DB state in plain words: creating and resuming are starting, stopping is stopped */
export function shownState(state: BoxRow['state']): Shown {
  return state === 'creating' || state === 'resuming' ? 'starting' : state === 'stopping' ? 'stopped' : state === 'quarantined' ? 'quarantined' : state === 'busy' ? 'busy' : state === 'idle' ? 'idle' : 'stopped'
}

export function boxView(row: Row, ctx: BoxCtx): BoxView {
  const out = outOf(row, ctx)
  return { shown: out.length ? SHOWN[out[0].kind] : shownState(row.state), db: row.state, out }
}

/**
 * May the box take new work (a shard, a probe): nothing keeps it out. `byState: false`: the DB state is left to the
 * caller (the pool's place() picks by state, and a peek counts quarantined boxes), so a quarantine is not counted here.
 */
export function usable(row: Row, ctx: BoxCtx, o: { byState?: boolean } = {}): boolean {
  return outOf(row, ctx).every((x) => o.byState === false && x.kind === 'quarantined')
}

/** May a box get a recheck (a probe that may bring it back): it is quarantined, or an ssh host with an automatic drain
 *  (retire, hang, install: §6.4), and nothing else keeps it out (down may be too; a pause or an operator drain is
 *  never rechecked; a Boat box's automatic drain is not either: the box is deleted once free) */
export function recheckUsable(row: Row, ctx: BoxCtx): boolean {
  const out = outOf(row, ctx)
  const ssh = isSshRow(row)
  return out.some((x) => x.kind === 'quarantined' || (ssh && x.kind === 'retired')) && out.every((x) => x.kind === 'quarantined' || x.kind === 'down' || (ssh && x.kind === 'retired'))
}

/** May the operator's `box probe` run on it: nothing but a pause keeps it out (a check after updates, before `box
 *  resume`) */
export function probeUsable(row: Row, ctx: BoxCtx): boolean {
  return outOf(row, ctx).every((x) => x.kind === 'paused')
}

