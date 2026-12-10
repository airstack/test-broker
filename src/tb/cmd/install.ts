// The service half of the Server group (#79): `server install [--web] [--dry-run]` writes the systemd user unit(s)
// from the templates in scripts/ (the same ones scripts/install.sh renders, to the same text), pointing at this
// install's bin/, then runs daemon-reload and enable --now; `server uninstall` takes them out again. Also doctor's
// service check: the unit is there, runs a file that is there, and is enabled. No root: user units only.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Ctx } from '../../core/clikit.ts'
import { configDir, socketPath, stateDir } from '../machine-config.ts'
import type { Check } from './setup.ts'
import { confirmCancel, hello, systemctl, systemctlArgs, UNIT, unitPath, WEB_UNIT } from './server.ts'
import { CliError, EXIT_FAILED } from './common.ts'

/** this code's own dir (symlinks resolved): a release dir, a clone, or an unpacked tarball */
export const CODE_ROOT = realpathSync(fileURLToPath(new URL('../../..', import.meta.url)))

/**
 * The dir the units run from. In scripts/install.sh's layout (`<base>/releases/<id>`, with `<base>/current` naming the
 * release in use) it is `<base>/current` when that names this code: an upgrade moves the link and the unit stays as
 * it is. Else this code's own dir.
 */
export function installRoot(root = CODE_ROOT): string {
  if (basename(dirname(root)) !== 'releases') return root
  const current = join(dirname(dirname(root)), 'current')
  try {
    if (realpathSync(current) === root) return current
  } catch {}
  return root
}

/** the first `name` on `path` that is an executable file (not resolved: a link keeps its own path), else null */
export function which(name: string, path = process.env.PATH ?? ''): string | null {
  for (const d of path.split(delimiter)) {
    if (!d) continue
    const f = join(d, name)
    try {
      accessSync(f, constants.X_OK)
      return f
    } catch {}
  }
  return null
}

/** the unit's PATH, as scripts/install.sh makes it: node's dir, boat's and gh's when they are there, then the system dirs */
export function unitEnvPath(path = process.env.PATH ?? ''): string {
  const node = which('node', path) ?? process.execPath
  const boat = which('boat', path)
  const gh = which('gh', path)
  return [dirname(node), ...(boat ? [dirname(boat)] : []), ...(gh ? [dirname(gh)] : []), '/usr/local/bin', '/usr/bin', '/bin'].join(':')
}

/** a template from scripts/ with its @BIN@ and @PATH@ filled in (install.sh's sed) */
export function renderUnit(template: string, bin: string, path: string): string {
  return template.replaceAll('@BIN@', bin).replaceAll('@PATH@', path)
}

export type UnitPlan = { unit: string; file: string; bin: string; text: string; old: string | null; changed: boolean }

// a function, not a constant: server.ts may still be loading when this module is (setup.ts imports both)
const units = (): { unit: string; bin: string; template: string }[] => [
  { unit: UNIT, bin: 'test-brokerd', template: 'test-brokerd.service' },
  { unit: WEB_UNIT, bin: 'test-broker-web', template: 'test-broker-web.service' },
]

/** what `server install` writes: test-brokerd's unit, and the web view's with `web` */
export function planUnits(o: { web: boolean; env?: NodeJS.ProcessEnv; code?: string }): UnitPlan[] {
  const env = o.env ?? process.env
  const code = o.code ?? CODE_ROOT
  const root = installRoot(code)
  const path = unitEnvPath(env.PATH ?? '')
  return units().filter((u) => o.web || u.unit === UNIT).map((u) => {
    const bin = join(root, 'bin', u.bin)
    try {
      accessSync(join(code, 'bin', u.bin), constants.X_OK)
    } catch {
      throw new CliError(`${join(code, 'bin', u.bin)} is not there or not executable: this install is not complete`, EXIT_FAILED)
    }
    const tpl = join(code, 'scripts', u.template)
    if (!existsSync(tpl)) throw new CliError(`the unit template ${tpl} is not there: this install is not complete`, EXIT_FAILED)
    const text = renderUnit(readFileSync(tpl, 'utf8'), bin, path)
    const file = unitPath(env, u.unit)
    const old = existsSync(file) ? readFileSync(file, 'utf8') : null
    return { unit: u.unit, file, bin, text, old, changed: old !== text }
  })
}

/** lingering for `user`: on, off, or null when this system keeps no linger dir (not systemd-logind) */
export function lingerOn(user = userInfo().username, dir = '/var/lib/systemd/linger'): boolean | null {
  if (!existsSync(dir)) return null
  return existsSync(join(dir, user))
}

/** `systemctl --user <args…>`: its exit code and stdout (no throw); null: systemctl is not on the PATH */
function query(args: string[]): Promise<{ code: number; out: string; err: string } | null> {
  return new Promise((resolve) =>
    execFile('systemctl', ['--user', ...args], { timeout: 10_000 }, (e, out, err) => {
      if (e && (e as NodeJS.ErrnoException).code === 'ENOENT') return resolve(null)
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: String(out).trim(), err: String(err).trim() })
    }),
  )
}

const home = (p: string) => (p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p)
const note = (ctx: Ctx, m: string) => ctx.err(`${ctx.style('err', 'yellow', 'note:')} ${m}\n`)

/** the web view's token: made once (32 random bytes, hex, mode 0600), kept after; true when it was made now */
function ensureWebToken(): boolean {
  const f = join(configDir(), 'web-token')
  if (existsSync(f) && readFileSync(f, 'utf8').trim()) return false
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(`${f}.tmp`, randomBytes(32).toString('hex'), { mode: 0o600 })
  renameSync(`${f}.tmp`, f)
  return true
}

/** `server install [--web] [--dry-run] [--json]` */
export async function cmdServerInstall(ctx: Ctx): Promise<number> {
  const web = !!ctx.values.web
  const plans = planUnits({ web })
  const commands = [['daemon-reload'], ...plans.map((p) => ['enable', '--now', p.unit])].map((a) => `systemctl --user ${a.join(' ')}`)
  if (ctx.values['dry-run']) {
    if (ctx.json) ctx.out(`${JSON.stringify({ dryRun: true, units: plans.map((p) => ({ unit: p.unit, file: p.file, bin: p.bin, changed: p.changed, text: p.text })), commands })}\n`)
    else {
      for (const p of plans) ctx.out(`${p.changed ? (p.old === null ? 'would write' : 'would change') : 'unchanged:'} ${p.file}\n${p.changed ? p.text.replace(/^/gm, '  ') : ''}`)
      ctx.out(`then: ${commands.join('; ')}\n(dry run: nothing written)\n`)
    }
    return 0
  }
  if (CODE_ROOT.startsWith(`${realpathSync(tmpdir())}/`)) note(ctx, `this install is under ${tmpdir()}: the unit stops working when that dir is cleaned. Install it for good first (docs: Install).`)
  // was it running before? Then a changed unit is not applied until a restart (which cancels remote runs)
  const before = await query(['is-active', '--quiet', UNIT])
  const wasActive = before?.code === 0
  const L: string[] = []
  for (const p of plans) {
    if (!p.changed) {
      L.push(`unchanged: ${home(p.file)}`)
      continue
    }
    mkdirSync(dirname(p.file), { recursive: true })
    writeFileSync(`${p.file}.tmp`, p.text)
    renameSync(`${p.file}.tmp`, p.file)
    L.push(`${p.old === null ? 'wrote' : 'changed'}: ${home(p.file)} (runs ${home(p.bin)})`)
  }
  const madeToken = web && ensureWebToken()
  if (madeToken) L.push(`made the web view's token: ${home(join(configDir(), 'web-token'))}`)
  await systemctl('daemon-reload', null)
  for (const p of plans) await systemctlArgs(['enable', '--now', p.unit])
  L.push(...commands.map((c) => `ran: ${c}`))
  const webPlan = plans.find((p) => p.unit === WEB_UNIT)
  if (webPlan?.changed && webPlan.old !== null) {
    // the web view holds no runs: a restart costs nothing
    await systemctl('restart', WEB_UNIT)
    L.push(`ran: systemctl --user restart ${WEB_UNIT}`)
  }
  const tb = plans.find((p) => p.unit === UNIT)!
  const restartNeeded = wasActive && tb.changed
  // the server: wait (at most 15 s) for it to answer
  let h: Record<string, unknown> | null = null
  for (let i = 0; i < 30 && !h; i++) {
    h = await hello(1000)
    if (!h) await new Promise((r) => setTimeout(r, 500))
  }
  const linger = lingerOn()
  if (ctx.json) {
    ctx.out(`${JSON.stringify({ ok: true, units: plans.map((p) => ({ unit: p.unit, file: p.file, bin: p.bin, changed: p.changed })), commands, answers: !!h, ...(h ? { version: h.version, pid: h.pid } : {}), restartNeeded, linger, webToken: madeToken })}\n`)
  } else {
    ctx.out(`${L.join('\n')}\n`)
    ctx.out(h ? `test-brokerd answers: ${String(h.version ?? 'unknown').split(/\s+/)[0]}, pid ${h.pid}, on ${socketPath()}\n` : `test-brokerd does not answer on ${socketPath()} yet: see test-broker server logs\n`)
  }
  if (restartNeeded) note(ctx, `test-brokerd was running when its unit changed: it runs the old one until a restart (which cancels its remote runs): test-broker server restart`)
  if (linger === false) note(ctx, `lingering is off for ${userInfo().username}: the service stops when you log out and does not start at boot. To keep it running: loginctl enable-linger ${userInfo().username}`)
  if (web && !ctx.json) ctx.out(`web view: http://127.0.0.1:18100/ui/ (the token: ${home(join(configDir(), 'web-token'))})\n`)
  return 0
}

/** `server uninstall [--yes] [--dry-run] [--json]`: stop and disable the units, remove their files. Keeps the code,
 *  the config and the state. */
export async function cmdServerUninstall(ctx: Ctx): Promise<number> {
  const units = [UNIT, WEB_UNIT].map((u) => ({ unit: u, file: unitPath(process.env, u) })).filter((u) => existsSync(u.file))
  const commands = [...units.map((u) => `systemctl --user disable --now ${u.unit}`), ...(units.length ? ['systemctl --user daemon-reload'] : [])]
  const kept = [installRoot(), configDir(), stateDir()]
  if (!units.length) {
    if (ctx.json) ctx.out(`${JSON.stringify({ ok: true, removed: [], commands: [] })}\n`)
    else ctx.out(`nothing to remove: no unit in ${home(dirname(unitPath()))}\n`)
    return 0
  }
  if (ctx.values['dry-run']) {
    if (ctx.json) ctx.out(`${JSON.stringify({ dryRun: true, remove: units.map((u) => u.file), commands })}\n`)
    else ctx.out(`would run: ${commands.join('; ')}\nwould remove: ${units.map((u) => home(u.file)).join(', ')}\n(dry run: nothing changed)\n`)
    return 0
  }
  if (units.some((u) => u.unit === UNIT)) await confirmCancel(ctx, 'uninstall', 'uninstalled')
  for (const u of units) await systemctlArgs(['disable', '--now', u.unit])
  for (const u of units) rmSync(u.file, { force: true })
  await systemctl('daemon-reload', null)
  if (ctx.json) ctx.out(`${JSON.stringify({ ok: true, removed: units.map((u) => u.file), commands, kept })}\n`)
  else {
    ctx.out(`${commands.map((c) => `ran: ${c}`).join('\n')}\nremoved: ${units.map((u) => home(u.file)).join(', ')}\n`)
    ctx.out(`kept: the code (${home(kept[0])}), the config (${home(kept[1])}), the state and run history (${home(kept[2])}). Remove them by hand when you want.\n`)
  }
  return 0
}

/** the unit's ExecStart path, or null */
function execStart(text: string): string | null {
  const m = /^ExecStart=(\S+)/m.exec(text)
  return m ? m[1] : null
}

/** doctor's service check: the unit is there, runs a file that is there, and is enabled (with a note on lingering) */
export async function serviceCheck(env = process.env): Promise<Check> {
  const file = unitPath(env)
  const fix = 'test-broker server install'
  if (!existsSync(file))
    return { check: 'service', status: 'warn', detail: `no service unit (${file}): the server does not start by itself`, fix: `${fix} (or run it in the foreground: test-broker server run)` }
  const bin = execStart(readFileSync(file, 'utf8'))
  if (!bin || !existsSync(bin)) return { check: 'service', status: 'fail', detail: `${file} runs ${bin ?? 'nothing'}, which is not there (a removed install?)`, fix }
  const r = await query(['is-enabled', UNIT])
  if (!r) return { check: 'service', status: 'warn', detail: `${file} is there, but systemctl is not on the PATH`, fix: 'run the server in the foreground: test-broker server run' }
  if (/Failed to connect to (the )?bus/i.test(r.err)) return { check: 'service', status: 'warn', detail: `systemctl --user cannot reach your user's service manager (${r.err.split('\n')[0]})`, fix: 'log in to a session, or: loginctl enable-linger $USER' }
  if (r.out !== 'enabled') return { check: 'service', status: 'warn', detail: `${UNIT} is installed but ${r.out || 'not enabled'}: the server does not start at login`, fix: `${fix} (it enables the unit)` }
  const linger = lingerOn()
  return { check: 'service', status: 'ok', detail: `${UNIT} enabled, runs ${bin}${linger === false ? '; lingering is off: it stops when you log out (loginctl enable-linger $USER)' : ''}`, fix: null }
}
