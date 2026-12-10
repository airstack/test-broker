// test-broker-web: a read-only web view of test-brokerd (runs, logs, boxes, usage). It is its own process: a fault
// here never stops the daemon or its runs. It only reads: the daemon socket (status, boxes, logs) and runs.db
// (usage). It has no route that changes anything.
//
//   GET /ui/            the page (holds no data; no token needed)
//   GET /healthz        {"ok":true} (no data; no token needed)
//   GET /api/status     the daemon's status, plus `live`: its live runs for the page (liveRuns in web-runs.ts)
//   GET /api/boxes      the pool's boxes with speed and drains
//   GET /api/usage      ?days=1..366 &repo=owner/name &runs=1: the same JSON as `test-broker usage --json` (test-broker-usage/2)
//   GET /api/log        ?run=<id>: the run's log so far, the last 2 MB
//   GET /api/runs       ?from=&to= (UTC days, YYYY-MM-DD) &repo= &result= &sort= &dir= &limit= &offset=: the runs
//                       table, sorted and filtered over the whole range (src/tb/web-runs.ts)
//   GET /api/run        ?run=<id>: one run as `test-broker usage --runs --json` gives it
//
// Every /api/ request needs the token in ~/.config/test-broker/web-token, as `X-Bridge-Token: <t>` (from a proxy
// bridge) or `Authorization: Bearer <t>` (a browser that reaches this process directly).
// Config: ~/.config/test-broker/web.json { "listen": ["127.0.0.1:18100", ...], "bridgeApi"?: "/v0/management/..." }
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Conn, type Msg } from './cli.ts'
import { configDir, loadMachineConfig, MACHINE_DEFAULTS, socketPath, stateDir, type MachineConfig } from './machine-config.ts'
import { RunsDb } from './runs-db.ts'
import { runView, usageReport } from './usage.ts'
import { liveRuns, parseRunsQuery, runsPage, type LiveStatus } from './web-runs.ts'

export const DEFAULT_LISTEN = '127.0.0.1:18100'
const LOG_CAP = 2 << 20
const RUN_ID = /^[A-Za-z0-9._-]{1,80}$/
const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/

export type WebConfig = { listen: string[]; bridgeApi: string | null }

export function parseWebConfig(doc: unknown): WebConfig {
  const o = (doc ?? {}) as Record<string, unknown>
  if (typeof o !== 'object' || Array.isArray(o)) throw new Error('web.json: must be an object')
  const listen = o.listen ?? [DEFAULT_LISTEN]
  if (!Array.isArray(listen) || !listen.length || !listen.every((a) => typeof a === 'string' && parseAddr(a))) throw new Error('web.json: listen must be a list of "host:port"')
  const bridgeApi = o.bridgeApi ?? null
  if (bridgeApi !== null && (typeof bridgeApi !== 'string' || !/^\/v0\/management\/[A-Za-z0-9/_.-]+$/.test(bridgeApi))) throw new Error('web.json: bridgeApi must be a /v0/management/... path')
  return { listen: listen as string[], bridgeApi: bridgeApi as string | null }
}

export function parseAddr(a: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(a)
  if (!m) return null
  const port = Number(m[2])
  if (port < 1 || port > 65535) return null
  return { host: m[1].replace(/^\[|\]$/g, ''), port }
}

export function loadWebConfig(env = process.env): WebConfig {
  const f = join(configDir(env), 'web.json')
  return parseWebConfig(existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {})
}

export function loadToken(env = process.env): string {
  const f = join(configDir(env), 'web-token')
  const t = existsSync(f) ? readFileSync(f, 'utf8').trim() : ''
  if (t.length < 16) throw new Error(`${f}: missing or shorter than 16 characters (scripts/install.sh makes one)`)
  return t
}

const digest = (s: string) => createHash('sha256').update(s).digest()
export function tokenOk(want: string, req: IncomingMessage): boolean {
  const h = req.headers
  const bridge = typeof h['x-bridge-token'] === 'string' ? h['x-bridge-token'] : null
  const bearer = typeof h.authorization === 'string' ? /^Bearer (.+)$/.exec(h.authorization)?.[1] ?? null : null
  const w = digest(want)
  return [bridge, bearer].some((g) => g != null && timingSafeEqual(w, digest(g.trim())))
}

/** one request to the daemon: the messages up to the answer (or `end`, or `done` for a log) */
async function ask(sock: string, req: object, until: (m: Msg) => boolean, ms: number): Promise<Msg[] | null> {
  const c = await Conn.open(sock)
  if (!c) return null
  const out: Msg[] = []
  const timer = setTimeout(() => c.close(), ms)
  try {
    c.send(req)
    for (;;) {
      const m = await c.next()
      if (!m) return out.length ? out : null
      out.push(m)
      if (until(m)) return out
    }
  } finally {
    clearTimeout(timer)
    c.close()
  }
}

export type LogView = { run: string; text: string; truncated: boolean; done: { code: number; receipt: string; notStarted?: boolean } | null }

export function logView(run: string, msgs: Msg[]): LogView {
  const parts: string[] = []
  let done: LogView['done'] = null
  for (const m of msgs) {
    if (m.t !== 'run') continue
    const e = m.event
    if (e.t === 'log') parts.push(e.data)
    else if (e.t === 'state') parts.push(`\n[${e.shard ?? 'run'}] ${e.state}${e.message ? `: ${e.message}` : ''}\n`)
    else if (e.t === 'done') done = { code: e.code, receipt: e.receipt, ...(e.notStarted ? { notStarted: true } : {}) }
  }
  let text = parts.join('')
  const truncated = text.length > LOG_CAP
  if (truncated) text = text.slice(text.length - LOG_CAP)
  return { run, text, truncated, done }
}

/** machineConfig: read on each usage request (the config can change while this runs); a bad config gives the defaults */
export type WebDeps = { token: string; socket: string; runsDb: string; html: string; log?: (m: string) => void; machineConfig?: () => MachineConfig }

export function webHandler(d: WebDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const base = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }
  const machineConfig = () => {
    try {
      return d.machineConfig ? d.machineConfig() : structuredClone(MACHINE_DEFAULTS)
    } catch (e) {
      d.log?.(`test-broker-web: machine config: ${(e as Error).message}; using the defaults`)
      return structuredClone(MACHINE_DEFAULTS)
    }
  }
  const json = (res: ServerResponse, code: number, v: unknown) => {
    res.writeHead(code, { ...base, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(v))
  }
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://x')
    const p = u.pathname
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...base, Allow: 'GET, HEAD' })
      return res.end()
    }
    if (p === '/' || p === '/ui') {
      res.writeHead(302, { ...base, Location: '/ui/' })
      return res.end()
    }
    if (p === '/ui/') {
      res.writeHead(200, {
        ...base,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      })
      return res.end(d.html)
    }
    if (p === '/healthz') return json(res, 200, { ok: true })
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'not found' })
    if (!tokenOk(d.token, req)) return json(res, 401, { error: 'unauthorized' })
    const q = u.searchParams
    if (p === '/api/status' || p === '/api/boxes') {
      const op = p === '/api/status' ? 'status' : 'boxes'
      const m = await ask(d.socket, { op }, () => true, 5000)
      const a = m?.[0]
      if (!a) return json(res, 503, { error: 'test-brokerd does not answer' })
      if (a.t === 'error') return json(res, 502, { error: a.error })
      const { t: _t, ...v } = a as Record<string, unknown>
      return json(res, 200, op === 'status' ? { ...v, live: liveRuns(v as LiveStatus) } : v)
    }
    if (p === '/api/log') {
      const run = q.get('run') ?? ''
      if (!RUN_ID.test(run)) return json(res, 400, { error: 'run must be a run id' })
      const m = await ask(d.socket, { op: 'logs', run, follow: false }, (x) => x.t === 'end' || x.t === 'error' || (x.t === 'run' && x.event.t === 'done'), 15000)
      if (!m) return json(res, 503, { error: 'test-brokerd does not answer' })
      const err = m.find((x) => x.t === 'error')
      if (err && err.t === 'error') return json(res, /^no run /.test(err.error) ? 404 : 502, { error: err.error })
      return json(res, 200, logView(run, m))
    }
    if (p === '/api/runs' || p === '/api/run') {
      const rq = p === '/api/runs' ? parseRunsQuery(q) : null
      if (typeof rq === 'string') return json(res, 400, { error: rq })
      const run = q.get('run') ?? ''
      if (!rq && !RUN_ID.test(run)) return json(res, 400, { error: 'run must be a run id' })
      if (!existsSync(d.runsDb)) return json(res, 404, { error: 'no usage recorded yet' })
      const db = new RunsDb(d.runsDb, { readOnly: true })
      try {
        if (rq) return json(res, 200, runsPage(db, rq, Date.now(), machineConfig()))
        const r = db.run(run)
        return r ? json(res, 200, runView(r, machineConfig())) : json(res, 404, { error: `no run ${run} in runs.db` })
      } finally {
        db.close()
      }
    }
    if (p === '/api/usage') {
      const days = q.has('days') ? Number(q.get('days')) : 7
      if (!Number.isInteger(days) || days < 1 || days > 366) return json(res, 400, { error: 'days takes 1 to 366' })
      const repo = q.get('repo') || undefined
      if (repo && !REPO.test(repo)) return json(res, 400, { error: 'repo must be owner/name' })
      if (!existsSync(d.runsDb)) return json(res, 404, { error: 'no usage recorded yet' })
      const db = new RunsDb(d.runsDb, { readOnly: true })
      try {
        return json(res, 200, usageReport(db, { days, repo, runs: q.get('runs') === '1', cfg: machineConfig() }))
      } finally {
        db.close()
      }
    }
    return json(res, 404, { error: 'not found' })
  }
  return (req, res) => {
    handle(req, res).catch((e) => {
      d.log?.(`test-broker-web: ${req.method} ${req.url}: ${(e as Error).stack ?? e}`)
      if (!res.headersSent) json(res, 500, { error: 'internal error' })
      else res.destroy()
    })
  }
}

export function pageHtml(bridgeApi: string | null): string {
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'web', 'index.html'), 'utf8')
  const attr = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  return html.replace('<!--BRIDGE_API-->', bridgeApi ? `<meta name="tb-bridge-api" content="${attr(bridgeApi)}">` : '')
}

/** listen on each address; an address that fails (say, Tailscale is not up yet) is tried again every 30 s */
export function listenAll(handler: ReturnType<typeof webHandler>, addrs: string[], log: (m: string) => void): Server[] {
  return addrs.map((a) => {
    const { host, port } = parseAddr(a)!
    const s = createServer(handler)
    s.headersTimeout = 20000
    s.requestTimeout = 30000
    const tryListen = () => s.listen(port, host)
    s.on('listening', () => log(`test-broker-web: listening on http://${a}/ui/`))
    s.on('error', (e) => {
      if (s.listening) return log(`test-broker-web: ${a}: ${(e as Error).message}`)
      log(`test-broker-web: cannot listen on ${a}: ${(e as Error).message}; trying again in 30 s`)
      // not unref'd: with every address failing, this timer is what keeps the process up to try again
      setTimeout(tryListen, 30000)
    })
    tryListen()
    return s
  })
}

export function main(): void {
  const log = (m: string) => console.error(m)
  const cfg = loadWebConfig()
  const handler = webHandler({ token: loadToken(), socket: socketPath(), runsDb: join(stateDir(), 'runs.db'), html: pageHtml(cfg.bridgeApi), log, machineConfig: () => loadMachineConfig() })
  listenAll(handler, cfg.listen, log)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
