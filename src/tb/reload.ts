// `test-broker server reload` and SIGHUP (spec §7.2): read the machine config again and apply what changed, with no
// restart (a restart cancels every run). The config lives in one field per component (Broker.cfg, BoatRuns.d.cfg,
// BoatPool.d.cfg and resource.maxBoxes, SshHosts.cfg; OutagePause reads BoatRuns'); the swap of all of them runs
// inside the Boat side's serial() queue in one synchronous step, so no placement sees half of it. Some keys need a
// restart: they are reported and left as they are, the rest still applies.
import type { Broker } from './broker.ts'
import type { MachineConfig, SshConfig, SshHostConfig } from './machine-config.ts'
import { boatSetting, type BoatState } from './providers.ts'
import { hostCap, login } from './ssh-hosts.ts'

export type ReloadResult = { ok: boolean; changes: string[]; restartNeeded: string[]; errors: string[] }

/** the Boat side as a reload sees it (BoatRuns) */
export interface ReloadTarget {
  exclusive<T>(fn: () => T): Promise<T>
  reconfigure(next: MachineConfig): unknown
  /** Boat on or off for the life of the process (#72): Boat-only keys have no effect while it is off */
  boatState?(): BoatState
}

/** keys a reload never changes: the restart applies them */
const RESTART_KEYS = ['boat.enabled', 'boat.hostId', 'boatBin', 'boat.packing', 'ssh.sshBin', 'ssh.scpBin'] as const
/** `boat.*` keys only Boat reads (spec 2026-12-remote-providers §6.3): with Boat off a reload keeps them in the config in
 *  use, with no effect until a start with Boat on */
const BOAT_ONLY = ['maxBoxes', 'startsReserve', 'idleStopMin', 'shortIdleMin', 'hintTtlMin', 'maxWaitSec', 'stoppedDeleteHours', 'ttlSec', 'sizes', 'outageFails', 'outageWindowMin', 'outagePauseMin', 'owners'].map((k) => `boat.${k}`)
/** Boat on, as a reload with no remote side reads it (tests that reload a broker alone) */
const BOAT_ON: BoatState = { on: true, setting: 'auto', why: null, cause: null, keptRows: 0 }

const get = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o)
function set(o: Record<string, unknown>, key: string, v: unknown) {
  const ks = key.split('.')
  let x = o
  for (const k of ks.slice(0, -1)) x = x[k] as Record<string, unknown>
  x[ks[ks.length - 1]] = structuredClone(v)
}
const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v) ?? 'unset')
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** every leaf key of a config whose values differ (objects are walked; arrays and records of arrays compared whole),
 *  but not ssh.hosts (sshHostChanges says those) */
function leafDiff(a: unknown, b: unknown, at = ''): string[] {
  if (at === 'ssh.hosts') return []
  const obj = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
  if (obj(a) && obj(b)) {
    const keys = [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])]
    // a record (infraExitCodes, providers, steer.checks): one line for the whole key
    if (at && ['boat.infraExitCodes', 'providers', 'steer.checks'].includes(at)) return same(a, b) ? [] : [at]
    return keys.flatMap((k) => leafDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], at ? `${at}.${k}` : k))
  }
  return same(a, b) ? [] : [at]
}

/** the hosts in use under a config: none with ssh.mode off */
const live = (c: SshConfig) => new Map(c.mode !== 'off' ? c.hosts.map((h) => [h.name, h] as const) : [])

/** one line per ssh host that changes (added, removed, a new host or user, other fields) */
function sshHostChanges(a: SshConfig, b: SshConfig, packing: boolean): string[] {
  const was = live(a)
  const now = live(b)
  const out: string[] = []
  for (const [name, h] of now) {
    const o = was.get(name)
    const c = hostCap(h, packing)
    if (!o) out.push(`ssh host ${name} added (${login(h)}, ${h.cpus} CPUs, ${h.memGb} GB, ${c.slots} slot(s))`)
    else if (o.host !== h.host || (o.user ?? null) !== (h.user ?? null)) out.push(`ssh host ${name}: ${login(o)} → ${login(h)} (the new host takes shards once the old one is free)`)
    else {
      const keys = ['cpus', 'memGb', 'slots', 'fsync', 'pin', 'provider', 'slowBy', 'only'] as (keyof SshHostConfig)[]
      for (const k of keys) if (!same(o[k], h[k])) out.push(`ssh host ${name}: ${k} ${show(o[k])} → ${show(h[k])}`)
    }
  }
  for (const [name] of was) if (!now.has(name)) out.push(`ssh host ${name} removed (it goes once no shard of ours is on it)`)
  return out
}

/**
 * Compare the config in use with the new one. Returns the config to use (the new one, with every restart-only key
 * kept as it is), the changes it makes (one line each) and the restart-only keys that differ. `boat`: Boat's state for
 * the life of the process (#72): on or off is restart-only; with Boat off the ssh hosts still change, and a Boat-only
 * key's change line says it has no effect.
 */
export function planReload(cur: MachineConfig, next: MachineConfig, boat: BoatState): { use: MachineConfig; changes: string[]; restartNeeded: string[] } {
  const use = structuredClone(next) as unknown as Record<string, unknown>
  const restartNeeded: string[] = []
  for (const k of RESTART_KEYS)
    if (!same(get(cur, k), get(next, k))) {
      restartNeeded.push(k)
      set(use, k, get(cur, k))
    }
  // Boat on or off (boat.enabled, maxBoxes 0 or more): a restart; both keys stay as they are in use
  if ((boatSetting(cur) === 'off') !== (boatSetting(next) === 'off')) {
    for (const k of ['boat.enabled', 'boat.maxBoxes'])
      if (!same(get(cur, k), get(next, k))) {
        restartNeeded.push(k)
        set(use, k, get(cur, k))
      }
  }
  const u = use as unknown as MachineConfig
  const diff = leafDiff(cur, u)
  const noEffect = (k: string) => !boat.on && BOAT_ONLY.some((b) => k === b || k.startsWith(`${b}.`))
  const changes = [
    ...diff.map((k) => `${k} ${show(get(cur, k))} → ${show(get(u, k))}${noEffect(k) ? ' (no effect: Boat is off)' : ''}`),
    ...sshHostChanges(cur.ssh, u.ssh, u.boat.packing),
  ]
  // Boat off since the start, not by the config (no CLI, or it failed): a reload does not try it again
  if (!boat.on && boat.cause !== 'config' && diff.some(noEffect)) restartNeeded.push(`boat (off since the start: ${boat.why ?? 'unknown'})`)
  return { use: u, changes, restartNeeded: [...new Set(restartNeeded)] }
}

/**
 * Reload: read the config (an error: nothing changes), compare, and swap it in everywhere at once (inside the Boat
 * side's queue when there is one). One log line per change, then `reload: done (…)`.
 */
export async function reload(o: { broker: Broker; boat: ReloadTarget | null; load: () => MachineConfig; log: (m: string) => void; via?: string }): Promise<ReloadResult> {
  const apply = (): ReloadResult => {
    let next: MachineConfig
    try {
      next = o.load()
    } catch (e) {
      const msg = (e as Error).message
      o.log(`reload${o.via ? ` (${o.via})` : ''}: failed: ${msg}; nothing changed`)
      return { ok: false, changes: [], restartNeeded: [], errors: [msg] }
    }
    const prev = o.broker.cfg
    const p = planReload(prev, next, o.boat?.boatState?.() ?? BOAT_ON)
    // one synchronous step: the broker and the Boat side (its pool and its ssh hosts) see the new config together.
    // The Boat side first: a throw there (#78) puts it back on the config in use, and the broker never saw the new one
    try {
      o.boat?.reconfigure(p.use)
    } catch (e) {
      const msg = (e as Error).message
      let back = ''
      try {
        o.boat?.reconfigure(prev)
      } catch (e2) {
        back = `; putting the old config back failed too (${(e2 as Error).message}): restart the server`
      }
      o.log(`reload${o.via ? ` (${o.via})` : ''}: failed while applying it: ${msg}; the config in use stays${back}`)
      return { ok: false, changes: [], restartNeeded: [], errors: [`applying the config failed: ${msg}${back}`] }
    }
    o.broker.setConfig(p.use)
    for (const c of p.changes) o.log(`reload: ${c}`)
    o.log(`reload${o.via ? ` (${o.via})` : ''}: done (${p.changes.length} change(s)${p.restartNeeded.length ? `; restart needed for: ${p.restartNeeded.join(', ')}` : ''})`)
    return { ok: true, changes: p.changes, restartNeeded: p.restartNeeded, errors: [] }
  }
  // the reads, the compare and the swap all inside the queue: two reloads never interleave
  return o.boat ? o.boat.exclusive(apply) : apply()
}
