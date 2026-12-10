// The service half of the Server group (#79): `server install [--web] [--dry-run]` writes the systemd user unit(s)
// from the templates in scripts/ (the same ones scripts/install.sh renders, to the same text), pointing at this
// install's bin/, then runs daemon-reload and enable --now; `server uninstall` takes them out again. Also doctor's
// service check: the unit is there, runs a file that is there, and is enabled. No root: user units only.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

/** install.sh's base dir, as it names it (not resolved): `${XDG_DATA_HOME:-$HOME/.local/share}/test-broker` */
export function installBase(env = process.env): string {
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'test-broker')
}

/**
 * The dir the units run from. In scripts/install.sh's layout (`<base>/releases/<id>`, with `<base>/current` naming the
 * release in use) it is `<base>/current` when that names this code: an upgrade moves the link and the unit stays as
 * it is. The base as install.sh names it (`$HOME/.local/share/test-broker`, not resolved), so a home behind a symlink
 * gets the same unit text from both. Else this code's own dir.
 */
export function installRoot(root = CODE_ROOT, env = process.env): string {
  const bases = [installBase(env), ...(basename(dirname(root)) === 'releases' ? [dirname(dirname(root))] : [])]
  for (const b of bases) {
    const current = join(b, 'current')
    try {
      if (realpathSync(current) === root) return current
    } catch {}
  }
  return root
}

/** a path a unit cannot hold as is: systemd splits ExecStart= at spaces and expands % specifiers */
export const unsafeUnitPath = (p: string) => /[\s%]/.test(p)

/** a unit's ExecStart program, or null */
export function execStart(text: string): string | null {
  const m = /^ExecStart=(\S+)/m.exec(text)
  return m ? m[1] : null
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

/** `moves`: the ExecStart an existing unit has, when the new one differs (another install) */
export type UnitPlan = { unit: string; file: string; bin: string; text: string; old: string | null; changed: boolean; moves: string | null }

// a function, not a constant: server.ts may still be loading when this module is (setup.ts imports both)
const units = (): { unit: string; bin: string; template: string }[] => [
  { unit: UNIT, bin: 'test-brokerd', template: 'test-brokerd.service' },
  { unit: WEB_UNIT, bin: 'test-broker-web', template: 'test-broker-web.service' },
]

/** what `server install` writes: test-brokerd's unit, and the web view's with `web` */
export function planUnits(o: { web: boolean; env?: NodeJS.ProcessEnv; code?: string }): UnitPlan[] {
  const env = o.env ?? process.env
  const code = o.code ?? CODE_ROOT
  const root = installRoot(code, env)
  const path = unitEnvPath(env.PATH ?? '')
  if (unsafeUnitPath(root) || unsafeUnitPath(path))
    throw new CliError(`a path has a space or a % (${unsafeUnitPath(root) ? root : `the unit's PATH: ${path}`}): systemd units cannot hold it as is. Install to a path without them, or move node`, EXIT_FAILED)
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
    const was = old === null ? null : execStart(old)
    return { unit: u.unit, file, bin, text, old, changed: old !== text, moves: was && was !== bin ? was : null }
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

/** where a unit file is written: a symlinked one through its link (the link stays), else the file itself */
function writeTarget(file: string): string {
  try {
    if (lstatSync(file).isSymbolicLink()) return realpathSync(file)
  } catch {}
  return file
}

/** `server install [--web] [--force] [--dry-run] [--json]` */
export async function cmdServerInstall(ctx: Ctx): Promise<number> {
  const web = !!ctx.values.web
  const plans = planUnits({ web })
  const moves = plans.filter((p) => p.moves)
  const moveText = moves.map((p) => `${p.unit}: ExecStart moves from ${p.moves} to ${p.bin}`)
  const enableNow = (now: boolean) => [['daemon-reload'], ...plans.map((p) => ['enable', ...(now ? ['--now'] : []), p.unit])].map((a) => `systemctl --user ${a.join(' ')}`)
  if (ctx.values['dry-run']) {
    const commands = enableNow(true)
    if (ctx.json) ctx.out(`${JSON.stringify({ dryRun: true, units: plans.map((p) => ({ unit: p.unit, file: p.file, bin: p.bin, changed: p.changed, moves: p.moves, text: p.text })), commands })}\n`)
    else {
      for (const p of plans) ctx.out(`${p.changed ? (p.old === null ? 'would write' : 'would change') : 'unchanged:'} ${p.file}\n${p.changed ? p.text.replace(/^/gm, '  ') : ''}`)
      for (const m of moveText) ctx.out(`${m} (needs --force)\n`)
      ctx.out(`then: ${commands.join('; ')}\n(dry run: nothing written)\n`)
    }
    return 0
  }
  // another install's unit (a clone's, another release dir): say where it moves, and only with --force
  if (moves.length && !ctx.values.force)
    throw new CliError(`${moveText.join('; ')}. The service would run other code from now on: add --force to install it anyway (or run 'test-broker server install' from the install you want)`, EXIT_FAILED)
  if (CODE_ROOT.startsWith(`${realpathSync(tmpdir())}/`)) note(ctx, `this install is under ${tmpdir()}: the unit stops working when that dir is cleaned. Install it for good first (docs: Install).`)
  // was it running before? Then a changed unit is not applied until a restart (which cancels remote runs)
  const before = await query(['is-active', '--quiet', UNIT])
  const wasActive = before?.code === 0
  // a server that answers while the unit does not run: one in the foreground (`server run`); a second one would not
  // start (the socket is taken) and would fail in a loop: enable the unit only, for the next login
  const foreground = !wasActive ? await hello(1000) : null
  const commands = enableNow(!foreground)
  const L: string[] = []
  for (const p of plans) {
    if (!p.changed) {
      L.push(`unchanged: ${home(p.file)}`)
      continue
    }
    const target = writeTarget(p.file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(`${target}.tmp`, p.text)
    renameSync(`${target}.tmp`, target)
    L.push(`${p.old === null ? 'wrote' : 'changed'}: ${home(p.file)} (runs ${home(p.bin)})`)
  }
  L.push(...moveText)
  const madeToken = web && ensureWebToken()
  if (madeToken) L.push(`made the web view's token: ${home(join(configDir(), 'web-token'))}`)
  await systemctl('daemon-reload', null)
  for (const p of plans) await systemctlArgs(['enable', ...(foreground ? [] : ['--now']), p.unit])
  L.push(...commands.map((c) => `ran: ${c}`))
  const webPlan = plans.find((p) => p.unit === WEB_UNIT)
  if (!foreground && webPlan?.changed && webPlan.old !== null) {
    // the web view holds no runs: a restart costs nothing
    await systemctl('restart', WEB_UNIT)
    L.push(`ran: systemctl --user restart ${WEB_UNIT}`)
  }
  const tb = plans.find((p) => p.unit === UNIT)!
  const restartNeeded = wasActive && tb.changed
  // the server: wait (at most 15 s) for it to answer
  let h = foreground
  for (let i = 0; i < 30 && !h; i++) {
    h = await hello(1000)
    if (!h) await new Promise((r) => setTimeout(r, 500))
  }
  const facts = h && !('old' in h) ? (h as Record<string, unknown>) : null
  const linger = lingerOn()
  if (ctx.json) {
    ctx.out(`${JSON.stringify({ ok: true, units: plans.map((p) => ({ unit: p.unit, file: p.file, bin: p.bin, changed: p.changed, moves: p.moves })), commands, started: !foreground, answers: !!h, ...(facts ? { version: facts.version, pid: facts.pid } : {}), ...(h && 'old' in h ? { older: true } : {}), restartNeeded, linger, webToken: madeToken })}\n`)
  } else {
    ctx.out(`${L.join('\n')}\n`)
    ctx.out(facts ? `test-brokerd answers: ${String(facts.version ?? 'unknown').split(/\s+/)[0]}, pid ${facts.pid}, on ${socketPath()}\n` : h ? `test-brokerd answers on ${socketPath()}, but it is older than this client (no hello op)\n` : `test-brokerd does not answer on ${socketPath()} yet: see test-broker server logs\n`)
  }
  if (foreground) note(ctx, `a server already answers on ${socketPath()}${facts ? ` (pid ${facts.pid})` : ''}, not from the unit (a foreground 'test-broker server run'?): the unit is enabled for the next login but not started now. To move to the service: stop that server, then test-broker server start`)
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
