// test-brokerd's unix socket: newline-delimited JSON, one request at a time per connection. A connection that got a
// lease (or started a Boat run) holds it until it closes; that is how a crashed caller frees what it held.
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import type { Broker } from './broker.ts'
import { NOT_SET_UP, type RemoteProviders } from './providers.ts'
import { brokerVersion, serverTree } from './version.ts'

/** Boat runs as the server sees them (Release 2 fills this in). */
export interface Runs {
  /** a run's events: everything so far, synchronously, then live ones; returns an unsubscribe (null: no such run) */
  follow(run: string, fn: (e: RunEvent) => void): (() => void) | null
  cancel(run: string, why: string): boolean
  /** quarantined boxes become usable again (as stopped); returns how many */
  resetQuarantine(): number
  /** the connection that started these runs closed */
  ownerGone(owner: string): void
  status(): unknown
  /** a done run's log from its file (compressed or not), once the run left memory; null: none */
  readLog?(run: string): string | null
  /** the pool's boxes with their speed and drains */
  boxesView?(): unknown
  /** no new shards on a box; deleted once free */
  drainBox?(box: string, reason: string | null): { box: string; state: string; deleted: boolean } | { error: string }
  undrainBox?(box: string): { box: string; was: unknown } | { error: string }
  /** a speed and health probe of an idle running box, now */
  probeBox?(box: string): Promise<object | { error: string }>
  /** CLI v1 (#65): pause a box (no new shards; until: ms since the epoch, null: until resumed), resume it, reset one
   *  box, one box in detail */
  pauseBox?(box: string, until: number | null, reason: string | null): object | { error: string }
  resumeBox?(box: string): object | { error: string }
  resetBox?(box: string): object | { error: string }
  /** #78: `box reset <box> --drain`: resetBox, and the box's automatic drain (retire, hang, install) */
  resetDrain?(box: string): object | { error: string }
  boxDetail?(box: string): object | { error: string }
  /** #72: a provider to place on (Boat, or ssh hosts). false: the ops answer as on a machine with no Boat side (absent:
   *  true) */
  hasProviders?(): boolean
  /** #72: Boat and the ssh hosts (the `status` reply's top-level `providers`) */
  providers?(): RemoteProviders
}
/** what the server says about itself and does to itself (main.ts): `hello` and `reload` (new ops, spec §7.3) */
export interface ServerCtl {
  /** the server's facts for `server status` (no `t`) */
  hello(): Record<string, unknown>
  /** read the machine config again and apply it (reload.ts) */
  reload(): Promise<{ ok: boolean; changes: string[]; restartNeeded: string[]; errors: string[] }>
}

export type RunEvent = { t: 'log'; shard: string; data: string } | { t: 'state'; shard?: string; state: string; message?: string } | { t: 'done'; code: number; receipt: string; notStarted?: boolean }

export type Req =
  | { op: 'ask'; root: string; suite: string; flags?: { cpus?: number; here?: boolean; noBoat?: boolean; forceLoad?: boolean; confirm?: string; fallbackOf?: string; allowLocal?: boolean }; pid?: number; args?: string[]; env?: Record<string, string>; hold?: boolean }
  | { op: 'done'; lease: string; code: number }
  | { op: 'status' }
  | { op: 'logs'; run: string; follow?: boolean }
  | { op: 'cancel'; run: string }
  | { op: 'reset' }
  | { op: 'hint'; root: string; ttlMin?: number; gone?: boolean }
  | { op: 'boxes' }
  // drain and undrain: no client of v0.13.0 (Release B, #69) sends them; kept for old clients (their box drain and
  // box undrain), with the old replies
  | { op: 'drain'; box: string; reason?: string }
  | { op: 'undrain'; box: string }
  | { op: 'probe'; box: string }
  // new ops (CLI v1): an older server answers `unknown op <op>`
  | { op: 'pause'; box: string; untilMs?: number | null; reason?: string }
  | { op: 'resume'; box: string }
  | { op: 'resetBox'; box: string }
  // #78: a new op, not a field on resetBox (an older server would ignore the field and leave the drain)
  | { op: 'resetDrain'; box: string }
  | { op: 'box'; box: string }
  | { op: 'hello' }
  | { op: 'reload' }

const MAX_LINE = 1 << 20

export class BrokerServer {
  private server: Server | null = null
  private n = 0
  private conns = new Set<Socket>()
  private broker: Broker
  private runs: Runs | null
  private log: (m: string) => void
  private ctl: ServerCtl | null
  /** when this server started (status: its uptime) */
  readonly startedAt = Date.now()
  constructor(broker: Broker, runs: Runs | null, log: (m: string) => void = (m) => console.error(m), ctl: ServerCtl | null = null) {
    this.broker = broker
    this.runs = runs
    this.log = log
    this.ctl = ctl
  }

  /** Listen at `path` (0600). A socket file nobody answers on is removed first; one that answers means another daemon. */
  async listen(path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path)) {
      const alive = await new Promise<boolean>((resolve) => {
        const c = createConnection(path)
        c.once('connect', () => (c.destroy(), resolve(true)))
        c.once('error', () => resolve(false))
      })
      if (alive) throw new Error(`another test-brokerd answers on ${path}`)
      rmSync(path, { force: true })
    }
    const s = createServer((c) => this.onConn(c))
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject)
      s.listen(path, () => resolve())
    })
    chmodSync(path, 0o600)
    this.server = s
  }

  close(): Promise<void> {
    for (const c of this.conns) c.destroy()
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()))
  }

  private onConn(c: Socket) {
    const owner = `c${++this.n}`
    this.conns.add(c)
    let buf = ''
    let busy: Promise<void> = Promise.resolve()
    const unsubs: (() => void)[] = []
    const send = (o: unknown) => {
      if (!c.destroyed) c.write(`${JSON.stringify(o)}\n`)
    }
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      if (buf.length > MAX_LINE) return void c.destroy()
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!line.trim()) continue
        busy = busy.then(() => this.handle(line, owner, send, unsubs, c)).catch((e) => send({ t: 'error', error: (e as Error).message }))
      }
    })
    const gone = () => {
      if (!this.conns.delete(c)) return
      for (const u of unsubs) u()
      this.broker.release(owner)
      this.runs?.ownerGone(owner)
    }
    c.on('close', gone)
    c.on('error', gone)
  }

  /** the remote side, when it has a provider to place on (#72); null: the ops answer NOT_SET_UP */
  private remote(): Runs | null {
    return this.runs && this.runs.hasProviders?.() !== false ? this.runs : null
  }

  private async handle(line: string, owner: string, send: (o: unknown) => void, unsubs: (() => void)[], c: Socket) {
    let r: Req
    try {
      r = JSON.parse(line)
    } catch {
      return send({ t: 'error', error: 'not JSON' })
    }
    switch (r.op) {
      case 'ask': {
        if (typeof r.root !== 'string' || typeof r.suite !== 'string') return send({ t: 'error', error: 'ask needs root and suite' })
        const a = await this.broker.ask({ root: r.root, suite: r.suite, flags: r.flags ?? {}, pid: r.pid ?? null, args: r.args ?? [], env: strEnv(r.env) }, owner, !r.hold)
        if (c.destroyed || !this.conns.has(c)) {
          // the caller went away while the ask ran: what it got (a lease, a Boat run) goes with it
          this.broker.release(owner)
          this.runs?.ownerGone(owner)
          return
        }
        send({ t: 'answer', answer: a })
        if (a.decision === 'boat' && this.runs) {
          const u = this.runs.follow(a.boat.run, (e) => send({ t: 'run', run: a.boat.run, event: e }))
          if (u) unsubs.push(u)
        }
        return
      }
      case 'done':
        this.broker.done(String(r.lease), Number(r.code))
        return send({ t: 'ok' })
      case 'status': {
        // boat: null with no provider, as with no Boat side; providers (#72): at the top level, also then
        const providers = this.runs?.providers?.()
        return send({ t: 'status', box: this.broker.boxView(), leases: this.broker.leaseViews(), boat: this.remote()?.status() ?? null, server: { version: brokerVersion(), serverTree: serverTree(), pid: process.pid, startedAt: this.startedAt }, ...(providers ? { providers } : {}) })
      }
      case 'logs': {
        // with no provider, a run that started before a reload took the last host away still answers (#72)
        if (!this.runs) return send({ t: 'error', error: NOT_SET_UP })
        // follow() replays what the run printed so far synchronously, then live events
        let ended = false
        const u = this.runs.follow(String(r.run), (e) => {
          if (ended) return
          send({ t: 'run', run: r.run, event: e })
          if (e.t === 'done') ended = true
        })
        if (!u) {
          // gone from memory (done runs are kept 2 h): its log file, compressed or not
          const text = this.runs.readLog?.(String(r.run)) ?? null
          if (text == null) return send({ t: 'error', error: this.remote() ? `no run ${r.run}` : NOT_SET_UP })
          for (let i = 0; i < text.length; i += 65536) send({ t: 'run', run: r.run, event: { t: 'log', shard: '', data: text.slice(i, i + 65536) } })
          return send({ t: 'end' })
        }
        if (r.follow) return void unsubs.push(u)
        u()
        if (!ended) send({ t: 'end' })
        return
      }
      case 'cancel':
        if (!this.runs) return send({ t: 'error', error: NOT_SET_UP })
        return send(this.runs.cancel(String(r.run), 'cancelled') ? { t: 'ok' } : { t: 'error', error: this.remote() ? `no running run ${r.run}` : NOT_SET_UP })
      case 'hint': {
        if (typeof r.root !== 'string' || !r.root.startsWith('/')) return send({ t: 'error', error: 'hint needs an absolute root' })
        const ttl = Number(r.ttlMin)
        // answered at once: the hint is worked out after (a hint never holds up the caller)
        void this.broker.hint(r.root, { gone: !!r.gone, ...(ttl > 0 ? { ttlMs: Math.min(ttl, 1440) * 60_000 } : {}) }).catch(() => {})
        return send({ t: 'ok' })
      }
      case 'reset': {
        const rs = this.remote()
        if (!rs) return send({ t: 'error', error: NOT_SET_UP })
        return send({ t: 'reset', boxes: rs.resetQuarantine() })
      }
      case 'boxes': {
        const rs = this.remote()
        if (!rs?.boxesView) return send({ t: 'error', error: NOT_SET_UP })
        return send({ t: 'boxes', ...(rs.boxesView() as object) })
      }
      case 'drain':
      case 'undrain': {
        const rs = this.remote()
        if (!rs?.drainBox || !rs.undrainBox) return send({ t: 'error', error: NOT_SET_UP })
        if (typeof r.box !== 'string' || !r.box) return send({ t: 'error', error: `${r.op} needs a box` })
        const x = r.op === 'drain' ? rs.drainBox(r.box, typeof r.reason === 'string' ? r.reason : null) : rs.undrainBox(r.box)
        return send('error' in x ? { t: 'error', error: x.error } : { t: r.op, ...x })
      }
      case 'probe': {
        const rs = this.remote()
        if (!rs?.probeBox) return send({ t: 'error', error: NOT_SET_UP })
        if (typeof r.box !== 'string' || !r.box) return send({ t: 'error', error: 'probe needs a box' })
        const x = await rs.probeBox(r.box)
        return send('error' in x ? { t: 'error', error: x.error } : { t: 'probe', ...x })
      }
      case 'pause':
      case 'resume':
      case 'resetBox':
      case 'resetDrain':
      case 'box': {
        const rs = this.remote()
        const one = r.op === 'resume' ? rs?.resumeBox : r.op === 'resetBox' ? rs?.resetBox : r.op === 'resetDrain' ? rs?.resetDrain : r.op === 'box' ? rs?.boxDetail : undefined
        if (!rs || (r.op === 'pause' ? !rs.pauseBox : !one)) return send({ t: 'error', error: NOT_SET_UP })
        if (typeof r.box !== 'string' || !r.box) return send({ t: 'error', error: `${r.op} needs a box` })
        let x: object | { error: string }
        if (r.op === 'pause') {
          const until = r.untilMs == null ? null : Number(r.untilMs)
          if (until != null && !Number.isFinite(until)) return send({ t: 'error', error: 'pause: untilMs must be a time in ms' })
          x = rs.pauseBox!(r.box, until, typeof r.reason === 'string' ? r.reason : null)
        } else x = one!.call(rs, r.box)
        return send('error' in x ? { t: 'error', error: x.error } : { t: r.op, ...x })
      }
      case 'hello':
        // version: the release the server started from; serverTree: the hash of its server-side code (a client-only
        // release after it has another version but the same hash: the client then asks for no restart)
        return send({ t: 'hello', version: brokerVersion(), serverTree: serverTree(), pid: process.pid, startedAt: this.startedAt, ...(this.ctl?.hello() ?? {}) })
      case 'reload': {
        if (!this.ctl) return send({ t: 'error', error: 'reload is not set up on this server' })
        return send({ t: 'reload', ...(await this.ctl.reload()) })
      }
      default:
        return send({ t: 'error', error: `unknown op ${(r as { op?: unknown }).op}` })
    }
  }
}

/** the daemon's own log file (`<state>/test-brokerd.log`): the journal may not keep a user's lines (journald on
 *  volatile storage after a flush failure, or a user who may not read it) */
let logFile: string | null = null
const LOG_MAX_BYTES = 10 * 1024 * 1024
const LOG_KEEP = 3
let logBytes = -1
export function setServerLogFile(f: string | null) {
  logFile = f
  logBytes = -1
}

export function serverLog(m: string) {
  const line = `${new Date().toISOString()} ${m}\n`
  // a write that throws at once must not cost the log file the line (a failed write to a closed terminal is an
  // 'error' event instead: `server run` and runServer handle those)
  try {
    process.stderr.write(line)
  } catch {}
  if (!logFile) return
  try {
    if (logBytes < 0) logBytes = existsSync(logFile) ? statSync(logFile).size : 0
    // rotate at 10 MB: test-brokerd.log.1 … .3 (40 MB at most)
    if (logBytes > LOG_MAX_BYTES) {
      for (let i = LOG_KEEP - 1; i >= 1; i--) if (existsSync(`${logFile}.${i}`)) renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`)
      renameSync(logFile, `${logFile}.1`)
      logBytes = 0
    }
    appendFileSync(logFile, line, { mode: 0o600 })
    logBytes += Buffer.byteLength(line)
  } catch {}
}

/** an ask's env: string values only (the broker keeps just the repo's passEnv names) */
function strEnv(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'))
}
