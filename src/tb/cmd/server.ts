// The "Server" group (spec §7.1): server run (the server in this process), start, stop, restart (the user unit through
// systemctl), status (the new `hello` op), reload (the new `reload` op) and logs (the log file; works with the server
// down).
import { execFile } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Ctx } from '../../core/clikit.ts'
import { configDir, socketPath, stateDir } from '../machine-config.ts'
import type { BoatSetting, BoatState } from '../providers.ts'
import { cliVersion, serverTree, versionMatch, type VersionMatch } from '../version.ts'
import { boatOffLines, providersOf, statusText, type StatusView } from './runs.ts'
import { ago, CliError, Conn, EXIT_FAILED, request, UsageError, within } from './common.ts'

export const UNIT = 'test-brokerd.service'
export const WEB_UNIT = 'test-broker-web.service'

/** the user unit `server install` (or scripts/install.sh) writes */
export function unitPath(env = process.env, unit = UNIT): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', unit)
}

export const serverLogPath = (env = process.env) => join(stateDir(env), 'test-brokerd.log')

/** `server run`: the server in this process, in the foreground (bin/test-brokerd runs the same code). Ctrl-C stops it. */
export async function cmdServerRun(ctx: Ctx): Promise<number> {
  // in the foreground, stdout and stderr are a terminal or a pipe that can close under it: a failed write is an
  // 'error' event (EIO, EPIPE), and with no handler it would crash the server (the log file keeps every line)
  for (const st of [process.stdout, process.stderr]) st.on('error', () => {})
  // the server's modules only here: the other commands never load them
  const { runServer } = await import('../main.ts')
  try {
    await runServer()
  } catch (e) {
    throw new CliError((e as Error).message, EXIT_FAILED)
  }
  if (!ctx.json) ctx.err(`test-brokerd running in the foreground on ${socketPath()} (pid ${process.pid}); Ctrl-C stops it${process.stdout.isTTY || process.stderr.isTTY ? ', and so does closing this terminal' : ''}\n`)
  // the server ends the process (SIGTERM, SIGINT; SIGHUP in a terminal)
  return new Promise<number>(() => {})
}

/** how long `server status`, `reload` and the run check of `stop`/`restart` wait for an answer: 15 s, or
 *  TEST_BROKER_ANSWER_MS (the same variable as run's ask timeout) */
const answerMs = () => Number(process.env.TEST_BROKER_ANSWER_MS) || 15_000

/** active work a stop cancels: leases here and remote runs not done; null: no server on the socket; unknown: it took
 *  the connection but did not say (no answer in time, or an answer that is not a status) */
export async function activeWork(): Promise<{ n: number; what: string[] } | { unknown: true } | null> {
  const c = await Conn.open()
  if (!c) return null
  c.send({ op: 'status' })
  const m = await within(c.next(), answerMs())
  c.close()
  if (!m || m.t !== 'status') return { unknown: true }
  const s = m as unknown as StatusView
  const what = [...s.leases.map((l) => `${l.id} (${l.repo} ${l.suite}, here)`), ...(s.boat?.runs ?? []).filter((r) => !r.done).map((r) => `${r.id} (${r.repo} ${r.suite}, remote)`)]
  return { n: what.length, what }
}

/** y or yes on a terminal */
export async function confirm(q: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const a = await new Promise<string>((r) => rl.question(q, r))
  rl.close()
  return /^y(es)?$/i.test(a.trim())
}

/** `systemctl --user <verb> [<unit>]` (default test-brokerd.service; null: none, as for daemon-reload) */
export function systemctl(verb: string, unit: string | null = UNIT): Promise<void> {
  return systemctlArgs([verb, ...(unit ? [unit] : [])])
}

/** `systemctl --user <args…>`; its failures as CliErrors (no user bus: what to do) */
export function systemctlArgs(args: string[]): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile('systemctl', ['--user', ...args], { timeout: 120_000 }, (e, _out, err) => {
      if (!e) return resolve()
      const text = String(err || e.message).trim()
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return reject(new CliError(`systemctl is not on the PATH: run the server in the foreground with 'test-broker server run'`, EXIT_FAILED))
      if (/Failed to connect to (the )?bus/i.test(text))
        return reject(new CliError(`systemctl --user cannot reach your user's service manager (${text.split('\n')[0]}). It needs a login session, or lingering for your user: loginctl enable-linger $USER. Or run the server in the foreground: test-broker server run`, EXIT_FAILED))
      reject(new CliError(`systemctl --user ${args.join(' ')} failed: ${text.split('\n').slice(0, 3).join(' ')}`, EXIT_FAILED))
    }),
  )
}

/** the server's hello within `ms`; `old`: it answers, but has no hello op (a server older than this client); null:
 *  no answer */
export async function hello(ms: number): Promise<Record<string, unknown> | { old: string } | null> {
  const c = await Conn.open()
  if (!c) return null
  c.send({ op: 'hello' })
  const m = await within(c.next(), ms)
  c.close()
  if (m && m.t === 'error' && m.error.startsWith('unknown op ')) return { old: m.error }
  return m && m.t === 'hello' ? (m as Record<string, unknown>) : null
}

/** before a stop (stop, restart, uninstall): warn about the runs it cancels; with runs active, ask on a terminal, else
 *  need --yes. Throws `not <done>` when it may not go on. */
export async function confirmCancel(ctx: Ctx, verb: string, done: string): Promise<void> {
  const w = await activeWork()
  // a server that does not say what runs: it may have some
  if (w && 'unknown' in w) ctx.err(`${ctx.style('err', 'yellow', 'warning:')} the server did not say which runs are active (no status answer in time): any run(s) it has will be cancelled\n`)
  else if (w?.n) ctx.err(`${ctx.style('err', 'yellow', 'warning:')} ${w.n} run(s) will be cancelled: ${w.what.slice(0, 5).join(', ')}${w.n > 5 ? `, … ${w.n - 5} more` : ''}\n`)
  if (w && ('unknown' in w || w.n)) {
    if (!ctx.values.yes) {
      if (!process.stdin.isTTY) throw new CliError(`not ${done}: runs ${'unknown' in w ? 'may be' : 'are'} active; add --yes to ${verb} anyway`, EXIT_FAILED)
      if (!(await confirm(`${verb} test-brokerd and cancel them? [y/N] `))) throw new CliError(`not ${done}`, EXIT_FAILED)
    }
  }
}

/** `server start`, `server stop`, `server restart [--yes]` */
export async function cmdServerCtl(verb: 'start' | 'stop' | 'restart', ctx: Ctx): Promise<number> {
  const unit = unitPath()
  if (!existsSync(unit)) throw new CliError(`no service unit (${unit}); run 'test-broker server install', or 'test-broker server run'`, EXIT_FAILED, { plain: true })
  if (verb !== 'start') await confirmCancel(ctx, verb, verb === 'stop' ? 'stopped' : 'restarted')
  await systemctl(verb)
  if (verb === 'stop') {
    if (ctx.json) ctx.out(`${JSON.stringify({ verb, ok: true })}\n`)
    else ctx.out(`test-brokerd stopped\n`)
    return 0
  }
  // started: wait (at most 15 s) for it to answer
  let h: Record<string, unknown> | { old: string } | null = null
  for (let i = 0; i < 30 && !h; i++) {
    h = await hello(1000)
    if (!h) await new Promise((r) => setTimeout(r, 500))
  }
  if (h && 'old' in h) {
    // it answers, with no hello op: an older server (`start` of a unit that was running, or a unit that runs an older
    // release); the other ops still work, but the new commands need a newer server
    if (ctx.json) ctx.out(`${JSON.stringify({ verb, ok: true, answers: true, older: true })}\n`)
    else ctx.out(`test-brokerd ${verb === 'start' ? 'runs' : 'restarted'}, but it is older than this client (it has no hello op), on ${socketPath()}${verb === 'start' ? ': it was running already; test-broker server restart runs the installed version' : ': the unit runs an older release; run scripts/install.sh'}\n`)
    return 0
  }
  if (ctx.json) ctx.out(`${JSON.stringify({ verb, ok: true, answers: !!h, ...(h ? { version: h.version, pid: h.pid } : {}) })}\n`)
  else if (h) ctx.out(`test-brokerd ${verb === 'start' ? 'started' : 'restarted'}: ${String(h.version ?? 'unknown').split(/\s+/)[0]}, pid ${h.pid}, on ${socketPath()}\n`)
  else ctx.out(`test-brokerd ${verb === 'start' ? 'started' : 'restarted'}, but it does not answer on ${socketPath()} yet: see test-broker server logs\n`)
  return 0
}

/** the `hello` answer. boat: on | off; ssh: on | off (needs-boat: a v0.11 server with hosts listed and Boat off). The
 *  boat* fields and sshHosts are new with #72 (spec 2026-12-remote-providers §2.6); an older server sends none */
export type Hello = {
  t: 'hello'; version: string | null; serverTree?: string | null; pid: number; startedAt: number; socket?: string; configPath?: string; stateDir?: string; boat?: string; ssh?: string
  boatWhy?: string | null; boatSetting?: BoatSetting; boatCause?: BoatState['cause']; boatKeptRows?: number; sshHosts?: number
}

/** what the server line adds about the client's version */
export function versionNote(match: VersionMatch, client: string): string {
  return match === 'same' ? '' : match === 'client-only' ? ` (this client: ${client}, a client-only change: no restart needed)` : ` (this client: ${client})`
}

/** Boat's state from a hello, or null from an older server (one without `boatSetting`, #72) */
export function helloBoat(h: Hello): BoatState | null {
  if (!h.boatSetting || (h.boat !== 'on' && h.boat !== 'off')) return null
  return { on: h.boat === 'on', setting: h.boatSetting, why: h.boatWhy ?? null, cause: h.boatCause ?? null, keptRows: h.boatKeptRows ?? 0 }
}

/** `server status [--json]`: is it up, its version, uptime, socket, config; then leases, runs and boxes by state */
export async function cmdServerStatus(ctx: Ctx): Promise<number> {
  const h = (await request({ op: 'hello' }, { timeoutMs: answerMs() })) as unknown as Hello
  if ((h as { t: string }).t !== 'hello') throw new CliError('an unexpected reply from the server')
  const st = await request({ op: 'status' }, { timeoutMs: answerMs() })
  const s = st.t === 'status' ? (st as unknown as StatusView) : null
  const server = String(h.version ?? 'unknown').split(/\s+/)[0]
  const client = cliVersion()
  const match = versionMatch(h, { version: client, serverTree: serverTree() })
  if (match === 'differs') ctx.err(`${ctx.style('err', 'yellow', 'warning:')} the server runs ${server}, this client is ${client}; restart it to run this version: test-broker server restart\n`)
  const now = Date.now()
  if (ctx.json) {
    const { t: _t, ...rest } = h
    const shown = new Map<string, number>()
    if (s?.boat) {
      const { viewOf } = await import('./box.ts')
      for (const b of s.boat.boxes) {
        const v = viewOf(b, now).shown
        shown.set(v, (shown.get(v) ?? 0) + 1)
      }
    }
    ctx.out(`${JSON.stringify({ ...rest, clientVersion: client, versionMatch: match, leases: s?.leases.length ?? 0, runs: (s?.boat?.runs ?? []).filter((r) => !r.done).length, boxes: Object.fromEntries(shown) })}\n`)
    return 0
  }
  const bold = (t: string) => ctx.style('out', 'bold', t)
  // Boat off on a server that says why (#72): the new wording; else (Boat on, or an older server) today's
  const off = helloBoat(h)?.on === false ? helloBoat(h) : null
  const L = [
    `${bold('server:')} test-brokerd ${server}, up ${ago(now - h.startedAt)}, pid ${h.pid}${versionNote(match, client)}`,
    `${bold('socket:')} ${h.socket ?? socketPath()}`,
    `${bold('config:')} ${h.configPath ?? join(configDir(), 'config.json')}`,
    `${bold('state:')} ${h.stateDir ?? stateDir()}`,
    off
      ? `${bold('boat:')} off (${off.why ?? 'unknown'}); ${bold('ssh hosts:')} ${h.ssh === 'on' ? `on (${h.sshHosts ?? 0})` : (h.ssh ?? 'unknown')}`
      : `${bold('boat:')} ${h.boat ?? 'unknown'}; ${bold('ssh hosts:')} ${h.ssh === 'needs-boat' ? 'listed, but off: they need the Boat side in that release (#72)' : (h.ssh ?? 'unknown')}`,
  ]
  // statusText's own server line is the one above; it has the FAIL and warning lines when the status names the
  // providers, else they come from the hello. No remote: line: the boat: line above says the why
  if (off && !(s && providersOf(s))) L.push(...boatOffLines(off, ctx.color.out))
  if (s) L.push(...statusText(s, now, ctx.color.out, { remoteLine: false }).replace(/\n$/, '').split('\n').slice(1))
  ctx.out(`${L.join('\n')}\n`)
  return 0
}

/** `server reload [--json]`: apply config changes without stopping runs */
export async function cmdServerReload(ctx: Ctx): Promise<number> {
  // a reload waits for a placement under way to finish: one that answers late may still apply
  const m = await request({ op: 'reload' }, { timeoutMs: answerMs(), late: 'it may still apply the config: see test-broker server logs' })
  if (m.t === 'error') throw new CliError(m.error)
  if (m.t !== 'reload') throw new CliError('an unexpected reply from the server')
  const r = m as unknown as { ok: boolean; changes: string[]; restartNeeded: string[]; errors: string[] }
  if (ctx.json) {
    const { t: _t, ...rest } = m as Record<string, unknown>
    ctx.out(`${JSON.stringify(rest)}\n`)
    return r.ok ? 0 : EXIT_FAILED
  }
  if (!r.ok) {
    for (const e of r.errors) ctx.err(`${ctx.style('err', 'red', 'error:')} ${e}\n`)
    ctx.err('test-broker: nothing changed: the server keeps the config it had\n')
    return EXIT_FAILED
  }
  ctx.out(r.changes.length ? `reloaded: ${r.changes.length} change(s)\n${r.changes.map((c) => `  ${c}\n`).join('')}` : 'reloaded: no changes\n')
  if (r.restartNeeded.length) ctx.err(`${ctx.style('err', 'yellow', 'warning:')} restart needed for: ${r.restartNeeded.join(', ')} (kept as they were; test-broker server restart applies them)\n`)
  return 0
}

/** the last `n` lines of a file (read from its end, in chunks, decoded once) */
export function tailLines(file: string, n: number): string {
  if (n <= 0) return ''
  const size = statSync(file).size
  const fd = openSync(file, 'r')
  try {
    let pos = size
    const bufs: Buffer[] = []
    let newlines = 0
    const chunk = 64 * 1024
    // n lines need n + 1 newlines before them (the file's last one ends the last line)
    while (pos > 0 && newlines <= n) {
      const len = Math.min(chunk, pos)
      pos -= len
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, pos)
      bufs.unshift(buf)
      for (const b of buf) if (b === 10) newlines++
    }
    const lines = Buffer.concat(bufs).toString('utf8').split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    const out = lines.slice(-n)
    return out.length ? `${out.join('\n')}\n` : ''
  } finally {
    closeSync(fd)
  }
}

/** `server logs [-f] [-n N]`: the server log (the file: works with the server down); -f follows it, across rotation */
export async function cmdServerLogs(ctx: Ctx): Promise<number> {
  const raw = ctx.values.lines
  const n = raw === undefined ? 50 : Number(raw)
  if (!Number.isInteger(n) || n < 0) throw new UsageError('--lines needs a whole number ≥ 0')
  const file = serverLogPath()
  if (!existsSync(file) && !ctx.values.follow) throw new CliError(`no server log at ${file} (the server has not run with this state dir)`, EXIT_FAILED)
  let pos = 0
  if (existsSync(file)) {
    ctx.out(tailLines(file, n))
    pos = statSync(file).size
  }
  if (!ctx.values.follow) return 0
  // follow: read what was added every 500 ms; a file that got smaller (rotated) is read again from its start
  return new Promise<number>(() => {
    setInterval(() => {
      if (!existsSync(file)) return
      const size = statSync(file).size
      if (size < pos) pos = 0
      if (size === pos) return
      const fd = openSync(file, 'r')
      try {
        const buf = Buffer.alloc(size - pos)
        readSync(fd, buf, 0, buf.length, pos)
        pos = size
        ctx.out(buf.toString('utf8'))
      } finally {
        closeSync(fd)
      }
    }, 500)
  })
}
