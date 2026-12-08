// ssh hosts (#42): always-on VPS hosts reached over ssh, used before the Boat pool. Each host is one row in the pool's
// boxes table (`ssh-<name>`, env and size `ssh`, Boat id `ssh:<name>`), so placement, faults, charges, quarantine,
// drains, probes and speed scores work on it as on a Boat box. The pool never starts, stops or deletes it
// (PoolDeps.fixed). `boat()` puts the hosts behind the Boat interface: a call on an `ssh:` id goes over ssh, any
// other to Boat.
import type { Boat, ExecOpts, ExecResult } from '../core/boat.ts'
import type { BoatPool } from '../core/boatpool.ts'
import type { BoxRow } from '../core/boxes-db.ts'
import { SshHost } from '../core/ssh.ts'
import type { SshConfig, SshHostConfig } from './machine-config.ts'
import { SIZE_UNITS } from './repo-config.ts'

/** the env and size of an ssh host's row: no Boat environment or size is called that */
export const SSH_ENV = 'ssh'
export const SSH_SIZE = 'ssh'
export const sshBoxName = (name: string) => `ssh-${name}`
export const sshBoatId = (name: string) => `ssh:${name}`
/** a row (or a box event) of an ssh host */
export const isSshRow = (b: { size: string }) => b.size === SSH_SIZE
/** an ssh host's name from its box name, or null */
export const sshHostName = (box: string) => (box.startsWith('ssh-') ? box.slice(4) : null)

/** Boat's box paths are under /home/user; on an ssh host the same files are under the login's home */
const relHome = (remote: string) => remote.replace(/^\/home\/user\//, '')

/** What an ssh host holds: its units (2 CPUs each), its RAM, and the most shards at once. */
export type SshCap = { units: number; memMb: number; slots: number }

export class SshHosts {
  readonly cfg: SshConfig
  private packing: boolean
  private log: (m: string) => void
  private conns = new Map<string, SshHost>()
  /** asks that could use the hosts (trial: every 1/trialShare-th of them does) */
  private asks = 0
  constructor(cfg: SshConfig, packing: boolean, log: (m: string) => void) {
    this.cfg = cfg
    this.packing = packing
    this.log = log
    if (cfg.mode !== 'off')
      for (const h of cfg.hosts) this.conns.set(h.name, new SshHost({ host: h.host, ...(h.user ? { user: h.user } : {}), sshBin: cfg.sshBin, scpBin: cfg.scpBin }))
  }

  get on(): boolean {
    return this.cfg.mode !== 'off' && this.cfg.hosts.length > 0
  }
  /** the configured host of a box name, or null */
  host(box: string): SshHostConfig | null {
    const n = sshHostName(box)
    return (this.on && n !== null && this.cfg.hosts.find((h) => h.name === n)) || null
  }
  /** a host's room: units from its CPUs, RAM from memGb; slots: its own, else as many as fit with boat.packing on
   *  (a remote script that keeps its slots apart), else 1 */
  cap(box: string): SshCap | null {
    const h = this.host(box)
    if (!h) return null
    const units = Math.max(1, Math.floor(h.cpus / 2))
    return { units, memMb: Math.floor(h.memGb * 1024), slots: h.slots ?? (this.packing ? units : 1) }
  }
  /** the Boat size a host's probes are scored against: the one with as many CPUs, else the nearest bigger one */
  peerSize(box: string): string {
    const units = this.cap(box)?.units ?? 0
    const sizes = Object.keys(SIZE_UNITS).sort((a, b) => SIZE_UNITS[a] - SIZE_UNITS[b])
    return sizes.find((z) => SIZE_UNITS[z] >= units) ?? sizes[sizes.length - 1]
  }
  /** does this run put its shards on the hosts first? `on`: yes; `trial`: a share of the runs, spread evenly */
  forRun(): boolean {
    if (!this.on) return false
    if (this.cfg.mode === 'on') return true
    const n = ++this.asks
    const s = this.cfg.trialShare
    return Math.floor(n * s) > Math.floor((n - 1) * s)
  }

  /**
   * The pool's rows as the config says: a row per host (new ones idle), none for a host that is gone (mode off: none
   * at all). A quarantined host stays quarantined. Call it before any run (at start).
   */
  sync(pool: BoatPool, now: number) {
    const want = new Set(this.on ? this.cfg.hosts.map((h) => sshBoxName(h.name)) : [])
    for (const b of pool.boxes())
      if (isSshRow(b) && !want.has(b.name)) {
        try {
          pool.d.onState?.({ ...b, state: 'deleted' as BoxRow['state'] })
        } catch {}
        pool.d.db.deleteBox(b.name)
        this.log(`box ${b.name}: removed (no such ssh host in the config${this.on ? '' : ': ssh.mode is off'})`)
      }
    if (!this.on) return
    for (const h of this.cfg.hosts) {
      const name = sshBoxName(h.name)
      if (pool.d.db.box(name)) continue
      pool.d.db.insertBox({ name, boatId: sshBoatId(h.name), env: SSH_ENV, size: SSH_SIZE, state: 'idle', since: now, lastRepo: null, lastUsed: now, infraFails: 0, reason: null, createdAt: now, pubRepo: null })
      const c = this.cap(name)!
      this.log(`box ${name}: ssh host ${h.user ? `${h.user}@` : ''}${h.host} (${h.cpus} CPUs: ${c.units} units, ${h.memGb} GB, ${c.slots} slot(s)), ssh.mode ${this.cfg.mode}`)
    }
  }

  private conn(id: string): SshHost | null {
    if (!id.startsWith('ssh:')) return null
    const c = this.conns.get(id.slice(4))
    if (!c) throw new Error(`no ssh host ${id.slice(4)} in the config`)
    return c
  }

  /** `inner` with the hosts behind it: a call on an `ssh:<name>` id goes to that host. A host is never started,
   *  stopped or deleted (the pool does not ask). */
  boat(inner: Boat): Boat {
    const no = (what: string) => async (id: string) => {
      if (this.conn(id)) throw new Error(`${what}: ${id} is an ssh host, not a Boat box`)
    }
    const b: Boat = {
      list: () => inner.list(),
      envInfo: (n) => inner.envInfo(n),
      envCreate: (n) => inner.envCreate(n),
      envMakeSafe: (n) => inner.envMakeSafe(n),
      starts: () => inner.starts(),
      create: (o) => inner.create(o),
      rename: (id, n) => inner.rename(id, n),
      resume: async (id) => (await no('resume')(id), inner.resume(id)),
      stop: async (id) => (await no('stop')(id), inner.stop(id)),
      delete: async (id) => (await no('delete')(id), inner.delete(id)),
      hydrated: async (id) => (this.conn(id) ? true : inner.hydrated(id)),
      extend: async (id, ttl) => (this.conn(id) ? undefined : inner.extend(id, ttl)),
      scp: async (local, id, remote, o) => {
        const c = this.conn(id)
        return c ? c.upload(local, relHome(remote), o) : inner.scp(local, id, remote, o)
      },
      download: async (id, remote, local) => {
        const c = this.conn(id)
        return c ? c.download(relHome(remote), local) : inner.download(id, remote, local)
      },
      exec: async (id: string, cmd: string, o?: ExecOpts): Promise<ExecResult> => {
        const c = this.conn(id)
        return c ? c.exec(cmd, o) : inner.exec(id, cmd, o)
      },
    }
    if (inner.plan) b.plan = () => inner.plan!()
    return b
  }
}

/**
 * The command run on an ssh host's slot before a shard: the slot dir and the extra dir exist, what an earlier run left
 * in the slot's process group is killed (the wrapper of that run, when there is one), and its bundles and artifacts
 * tarball are gone. The clones, checkouts and caches stay (warm on purpose). Prints `free_gb=<n>` (the home's
 * filesystem).
 */
export function sshSlotPrepCommand(slot: number): string {
  const d = `"$HOME/cib/${slot}"`
  return [
    `mkdir -p ${d} "$HOME/cib/extra" || exit 1`,
    `[ -f ${d}/cib-wrap.sh ] && bash ${d}/cib-wrap.sh --kill >/dev/null 2>&1`,
    `rm -f ${d}/snapshot.bundle ${d}/seed.bundle ${d}/artifacts.tgz`,
    `df -Pk "$HOME" | awk 'NR == 2 { print "free_gb=" int($4 / 1048576) }'`,
  ].join('\n')
}

/** Kill what is left in every slot of a host (`cib-wrap.sh --kill` per slot dir). Run at daemon start only: a slot of
 *  a running shard would lose it. */
export const sshKillAllCommand = () => 'for d in "$HOME"/cib/[0-9]*; do [ -f "$d/cib-wrap.sh" ] && bash "$d/cib-wrap.sh" --kill >/dev/null 2>&1; done; true'
