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

/** a host's room under a config (SshHosts.cap) */
export function hostCap(h: SshHostConfig, packing: boolean): SshCap {
  const units = Math.max(1, Math.floor(h.cpus / 2))
  return { units, memMb: Math.floor(h.memGb * 1024), slots: h.slots ?? (packing ? units : 1) }
}

/** may this host run the repo's suite (`hosts[].only`)? The repo's name in any case, as GitHub has it */
export function hostRuns(h: Pick<SshHostConfig, 'only'>, repo: string, suite: string): boolean {
  if (!h.only) return true
  const r = repo.toLowerCase()
  return h.only.some((x) => {
    const [name, s] = x.split(':')
    return name.toLowerCase() === r && (s === undefined || s === suite)
  })
}

/** `user@host`, or the host alone */
export const login = (h: Pick<SshHostConfig, 'host' | 'user'>) => `${h.user ? `${h.user}@` : ''}${h.host}`

/** drop an ssh host's row (usage hears it as deleted first) */
export function dropRow(pool: BoatPool, b: BoxRow) {
  try {
    pool.d.onState?.({ ...b, state: 'deleted' as BoxRow['state'] })
  } catch {}
  pool.d.db.deleteBox(b.name)
}

/** an ssh host on its way out (a reload took it out of the config, or changed its `host` or `user`): its old config
 *  and connection serve the shards of ours still on it; `next`: the config that replaces it once it is free (null: it
 *  goes) */
export type Removing = { old: SshHostConfig; conn: SshHost; next: SshHostConfig | null }

/** what a reload did to the hosts (reconfigure): added (a row and a connection now), removing (a removal or a change of
 *  host or user, done once the host is free), cancelled (re-added while removing: it stays as it was) */
export type SshReconfig = { added: string[]; removing: string[]; cancelled: string[] }

/** the hosts in use under a config: none with ssh.mode off */
const liveHosts = (c: SshConfig) => new Map(c.mode !== 'off' ? c.hosts.map((h) => [h.name, h] as const) : [])
/** the same machine and login: a change of either is a new host under the same name */
const sameLogin = (a: SshHostConfig, b: SshHostConfig) => a.host === b.host && (a.user ?? null) === (b.user ?? null)

export class SshHosts {
  /** the ssh config in use: the one field every reader goes through (a reload swaps it, reconfigure) */
  cfg: SshConfig
  private packing: boolean
  private log: (m: string) => void
  private conns = new Map<string, SshHost>()
  /** hosts on their way out, by name (reconfigure, finish) */
  private removing = new Map<string, Removing>()
  /** asks that could use the hosts (trial: every 1/trialShare-th of them does) */
  private asks = 0
  constructor(cfg: SshConfig, packing: boolean, log: (m: string) => void) {
    this.cfg = cfg
    this.packing = packing
    this.log = log
    for (const h of liveHosts(cfg).values()) this.conns.set(h.name, this.connect(h))
  }

  private connect(h: SshHostConfig): SshHost {
    // sshBin and scpBin are restart-only (reload.ts): a reload keeps the ones in use
    return new SshHost({ host: h.host, ...(h.user ? { user: h.user } : {}), sshBin: this.cfg.sshBin, scpBin: this.cfg.scpBin })
  }

  get on(): boolean {
    return this.cfg.mode !== 'off' && this.cfg.hosts.length > 0
  }
  /** the configured host of a box name, or null; a host on its way out answers with its old config (the shards still
   *  on it run with it) */
  host(box: string): SshHostConfig | null {
    const n = sshHostName(box)
    if (n === null) return null
    const r = this.removing.get(n)
    if (r) return r.old
    return (this.on && this.cfg.hosts.find((h) => h.name === n)) || null
  }
  /** a host on its way out: why, for its view (`removing`); undefined: it is not */
  removingWhy(box: string): { why: string } | undefined {
    const n = sshHostName(box)
    const r = n === null ? undefined : this.removing.get(n)
    if (!r) return undefined
    return { why: r.next ? `host changed to ${login(r.next)}: the new host is used once this one is free` : 'removed from the config: it goes once no shard of ours is on it' }
  }
  /** the names of the hosts on their way out */
  removingNames(): string[] {
    return [...this.removing.keys()]
  }

  /**
   * A reload's new ssh config (inside the Boat side's serial(), in one synchronous step). A host taken out (or every
   * host, with mode off) is removing: its old config and connection stay until finish(). A host whose host or user
   * changed is removing too, with the new config as `next`. A host added gets its connection now. One re-added while
   * removing with the same host and user stays as it was. Other fields (cpus, memGb, slots, fsync, pin, provider,
   * slowBy, only)
   * need nothing: cap() and host() read the config in use.
   */
  reconfigure(next: SshConfig, packing: boolean): SshReconfig {
    const was = liveHosts(this.cfg)
    const want = liveHosts(next)
    // sshBin and scpBin are restart-only: the caller keeps the old ones in `next`
    this.cfg = next
    this.packing = packing
    const out: SshReconfig = { added: [], removing: [], cancelled: [] }
    for (const [name, h] of was)
      if (!want.has(name)) {
        const r = this.removing.get(name)
        if (r) r.next = null
        else this.removing.set(name, { old: h, conn: this.conns.get(name) ?? this.connect(h), next: null })
        out.removing.push(name)
      }
    for (const [name, h] of want) {
      const r = this.removing.get(name)
      if (r) {
        if (sameLogin(r.old, h)) {
          this.removing.delete(name)
          this.conns.set(name, r.conn)
          out.cancelled.push(name)
        } else {
          r.next = h
          out.removing.push(name)
        }
      } else if (!was.has(name)) {
        this.conns.set(name, this.connect(h))
        out.added.push(name)
      } else if (!sameLogin(was.get(name)!, h)) {
        this.removing.set(name, { old: was.get(name)!, conn: this.conns.get(name) ?? this.connect(was.get(name)!), next: h })
        out.removing.push(name)
      }
    }
    return out
  }

  /** A host on its way out is free (no shard of ours, no check on it): it goes (`removed`: drop its row), or its new
   *  config takes over with a new connection (`replaced`: a new row, cleaned before its first shard). */
  finish(name: string): 'removed' | 'replaced' | null {
    const r = this.removing.get(name)
    if (!r) return null
    this.removing.delete(name)
    if (r.next) {
      this.conns.set(name, this.connect(r.next))
      return 'replaced'
    }
    this.conns.delete(name)
    return 'removed'
  }

  /** a host's room: units from its CPUs, RAM from memGb; slots: its own, else as many as fit with boat.packing on
   *  (a remote script that keeps its slots apart), else 1 */
  cap(box: string): SshCap | null {
    const h = this.host(box)
    if (!h) return null
    return hostCap(h, this.packing)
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
        dropRow(pool, b)
        this.log(`box ${b.name}: removed (no such ssh host in the config${this.on ? '' : ': ssh.mode is off'})`)
      }
    if (!this.on) return
    for (const h of this.cfg.hosts) this.addRow(pool, h.name, now)
  }

  /** a host's row (idle), when it has none */
  addRow(pool: BoatPool, name: string, now: number) {
    const h = this.cfg.hosts.find((x) => x.name === name)
    const box = sshBoxName(name)
    if (!h || pool.d.db.box(box)) return
    pool.d.db.insertBox({ name: box, boatId: sshBoatId(h.name), env: SSH_ENV, size: SSH_SIZE, state: 'idle', since: now, lastRepo: null, lastUsed: now, infraFails: 0, reason: null, createdAt: now, pubRepo: null })
    const c = hostCap(h, this.packing)
    this.log(`box ${box}: ssh host ${login(h)} (${h.cpus} CPUs: ${c.units} units, ${h.memGb} GB, ${c.slots} slot(s)), ssh.mode ${this.cfg.mode}`)
  }

  private conn(id: string): SshHost | null {
    if (!id.startsWith('ssh:')) return null
    const n = id.slice(4)
    // a host on its way out: its old connection, until it is free
    const c = this.removing.get(n)?.conn ?? this.conns.get(n)
    if (!c) throw new Error(`no ssh host ${n} in the config`)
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
