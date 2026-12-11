// The "Setup" group (spec §8): config path, config show, config check, doctor. Also what `box add ssh` and `box
// remove` (cmd/box.ts) share with them: the ssh host check (the same ssh options as test-brokerd's SshHost), and the
// safe write of the machine config (a symlink to its target, a backup, a temp file and a rename, nothing written when
// the file changed meanwhile), then a reload.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isUnauthorized, CliBoat } from '../../core/boat.ts'
import type { Ctx } from '../../core/clikit.ts'
import { SshHost } from '../../core/ssh.ts'
import { configDir, loadMachineConfig, parseMachineConfig, socketPath, stateDir, type MachineConfig, type SshConfig, type SshHostConfig } from '../machine-config.ts'
import { boatFail, boatSetting, type BoatState, type RemoteProviders } from '../providers.ts'
import { loadRepoConfig, REPO_CONFIG_FILE } from '../repo-config.ts'
import { login } from '../ssh-hosts.ts'
import { cliVersion, serverTree, versionMatch } from '../version.ts'
import { CliError, Conn, EXIT_FAILED, request, within } from './common.ts'
import { helloBoat, type Hello } from './server.ts'
import { serviceCheck } from './install.ts'

/** the machine config file (the server reads `<configDir>/config.json`, machine-config.ts) */
export const machineConfigPath = (env = process.env) => join(configDir(env), 'config.json')

/** the oldest Node test-broker runs on (here and on an ssh host) */
export const MIN_NODE = 24
/** the ssh host check: the connection, then the facts */
export const SSH_CONNECT_SEC = 20
export const SSH_FACTS_SEC = 30
/** backups of the machine config kept next to it */
export const KEEP_BACKUPS = 5

// ---------------------------------------------------------------------------------------------------------------------
// the server, if it answers

export type ServerState = { state: 'down' } | { state: 'no-answer' } | { state: 'old'; error: string } | { state: 'up'; hello: Hello }

/** the server's hello within `ms`: down (no socket answers), no answer, older (no hello op), or up */
export async function serverHello(ms = 5000): Promise<ServerState> {
  const c = await Conn.open()
  if (!c) return { state: 'down' }
  c.send({ op: 'hello' })
  const m = await within(c.next(), ms)
  c.close()
  if (!m) return { state: 'no-answer' }
  if (m.t === 'error' && m.error.startsWith('unknown op ')) return { state: 'old', error: m.error }
  if (m.t !== 'hello') return { state: 'no-answer' }
  return { state: 'up', hello: m as unknown as Hello }
}

/** the same file: the same path, or both resolve to one file */
export function samePath(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

/** the worktree root of the current directory, or null */
export function worktreeOrNull(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

const warnLine = (ctx: Ctx, m: string) => ctx.err(`${ctx.style('err', 'yellow', 'warning:')} ${m}\n`)

// ---------------------------------------------------------------------------------------------------------------------
// config path, show, check

/** `config path [--json]`: where each file is; a warning when the server reads another config file */
export async function cmdConfigPath(ctx: Ctx): Promise<number> {
  const cfg = machineConfigPath()
  const dir = stateDir()
  const wt = worktreeOrNull()
  const repo = wt ? join(wt, REPO_CONFIG_FILE) : null
  const srv = await serverHello(2000)
  const serverCfg = srv.state === 'up' ? (srv.hello.configPath ?? null) : null
  const o = {
    machineConfig: { path: cfg, exists: existsSync(cfg) },
    stateDir: dir,
    socket: socketPath(),
    serverLog: join(dir, 'test-brokerd.log'),
    runsDb: join(dir, 'runs.db'),
    boxesDb: join(dir, 'boxes.db'),
    boxFlags: join(dir, 'box-flags.json'),
    repoConfig: repo ? { path: repo, exists: existsSync(repo) } : null,
    serverConfigPath: serverCfg,
  }
  if (serverCfg && !samePath(serverCfg, cfg)) warnLine(ctx, `the server reads another config file: ${serverCfg} (its XDG_CONFIG_HOME differs from this shell's)`)
  if (ctx.json) {
    ctx.out(`${JSON.stringify(o)}\n`)
    return 0
  }
  const rows: [string, string][] = [
    ['machine config', `${cfg}${o.machineConfig.exists ? '' : ' (not there: the defaults apply)'}`],
    ['state dir', dir],
    ['socket', o.socket],
    ['server log', o.serverLog],
    ['runs.db', o.runsDb],
    ['boxes.db', o.boxesDb],
    ['box-flags.json', o.boxFlags],
  ]
  if (repo) rows.push(['repo config', `${repo}${o.repoConfig!.exists ? '' : ' (not there)'}`])
  for (const [k, v] of rows) ctx.out(`${ctx.style('out', 'bold', k.padEnd(16))} ${v}\n`)
  return 0
}

function repoRootOrFail(): string {
  const wt = worktreeOrNull()
  if (!wt) throw new CliError('not inside a git worktree (--repo reads its .test-broker.json)', EXIT_FAILED)
  return wt
}

/** `config show [--repo] [--json]`: the machine config in effect (defaults filled in), or this repo's parsed config */
export function cmdConfigShow(ctx: Ctx): number {
  let v: unknown
  try {
    if (ctx.values.repo) {
      const { root: _root, ...rest } = loadRepoConfig(repoRootOrFail())
      v = rest
    } else v = loadMachineConfig()
  } catch (e) {
    if (e instanceof CliError) throw e
    throw new CliError((e as Error).message, EXIT_FAILED)
  }
  ctx.out(`${JSON.stringify(v, null, ctx.json ? undefined : 2)}\n`)
  return 0
}

type FileCheck = { what: 'machine config' | 'repo config'; path: string; ok: boolean; note: string | null; error: string | null }

/** `config check [--repo]`: parse the machine config and this repo's (or the repo's only); exit 1 with each error */
export function cmdConfigCheck(ctx: Ctx): number {
  const L: FileCheck[] = []
  if (!ctx.values.repo) {
    const p = machineConfigPath()
    try {
      loadMachineConfig()
      L.push({ what: 'machine config', path: p, ok: true, note: existsSync(p) ? null : 'not there: the defaults apply', error: null })
    } catch (e) {
      L.push({ what: 'machine config', path: p, ok: false, note: null, error: (e as Error).message })
    }
  }
  const wt = ctx.values.repo ? repoRootOrFail() : worktreeOrNull()
  if (wt) {
    const p = join(wt, REPO_CONFIG_FILE)
    if (!existsSync(p) && !ctx.values.repo) L.push({ what: 'repo config', path: p, ok: true, note: 'not there: test-broker runs this repo\'s commands directly', error: null })
    else
      try {
        loadRepoConfig(wt)
        L.push({ what: 'repo config', path: p, ok: true, note: null, error: null })
      } catch (e) {
        L.push({ what: 'repo config', path: p, ok: false, note: null, error: (e as Error).message })
      }
  }
  const ok = L.every((x) => x.ok)
  if (ctx.json) ctx.out(`${JSON.stringify({ ok, files: L })}\n`)
  else
    for (const x of L) {
      if (x.ok) ctx.out(`${ctx.style('out', 'green', 'ok')}     ${x.what}: ${x.path}${x.note ? ` (${x.note})` : ''}\n`)
      else ctx.err(`${ctx.style('err', 'red', 'error:')} ${x.what}: ${x.error}\n`)
    }
  return ok ? 0 : EXIT_FAILED
}

// ---------------------------------------------------------------------------------------------------------------------
// the checks (doctor; box add ssh)

export type Status = 'ok' | 'warn' | 'fail'
export type Check = { check: string; status: Status; detail: string; fix: string | null }

/** the boat CLI from this client: signed in, signed out, not on the PATH, or failing */
export type BoatCli = { kind: 'ok' | 'signed-out' | 'missing' | 'failed'; detail: string }

export async function boatCli(bin: string, timeoutSec = 20): Promise<BoatCli> {
  try {
    const s = await new CliBoat(bin, timeoutSec).starts()
    return { kind: 'ok', detail: `signed in; ${s.day} start(s) left today` }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', detail: `the boat CLI (${bin}) is not on the PATH` }
    if (isUnauthorized(e)) return { kind: 'signed-out', detail: 'the boat CLI is signed out' }
    return { kind: 'failed', detail: `the boat CLI (${bin}) failed: ${(e as Error).message.split('\n')[0].slice(0, 200)}` }
  }
}

/** the remote side as doctor sees it: the providers (spec 2026-12-remote-providers §2.6), and the boat CLI from this
 *  shell when it was asked (null: not asked) */
export type RemoteSide = RemoteProviders & {
  cli: BoatCli | null
  /** the machine config turns Boat on or off at the next restart (the server runs as it started) */
  note?: string
  /** an older server (v0.11) with ssh hosts listed and Boat off (hello `ssh: needs-boat`): it uses no host */
  needsBoat?: boolean
}

/** Boat off by config: the why the server gives */
const configOffWhy = (cfg: MachineConfig) => (cfg.boat.enabled === false ? 'boat.enabled is false' : 'boat.maxBoxes is 0')

/**
 * Boat and the ssh hosts (#72). With the server up, from its `hello`; the boat CLI is then asked only to check it from
 * this shell when the server runs Boat. With the server down (or an older one), from the config and, unless Boat is
 * off by config, one call of the boat CLI, as the server's start makes it: on when it answers (also signed out), off
 * when it is not there (`missing`) or fails (`failed`). `keptRows` is known only from the server.
 */
export async function remoteSide(cfg: MachineConfig, srv: ServerState, cli: () => Promise<BoatCli> = () => boatCli(cfg.boatBin)): Promise<RemoteSide> {
  const setting = boatSetting(cfg)
  const hostsListed = cfg.ssh.mode !== 'off' ? cfg.ssh.hosts.length : 0
  if (srv.state === 'up' && (srv.hello.boat === 'on' || srv.hello.boat === 'off')) {
    const h = srv.hello
    const on = h.boat === 'on'
    // an older server says no why: Boat off by its config, or no boat CLI (or it failed) at its start
    const boat: BoatState = helloBoat(h) ?? { on, setting, why: on ? null : setting === 'off' ? configOffWhy(cfg) : 'the server runs with Boat off (no boat CLI, or it failed when the server started: test-broker server logs)', cause: on ? null : setting === 'off' ? 'config' : 'failed', keptRows: 0 }
    const ssh = { on: h.ssh === 'on', mode: cfg.ssh.mode, hosts: h.sshHosts ?? (h.ssh === 'on' ? hostsListed : 0) }
    const more = h.ssh === 'needs-boat' ? { needsBoat: true } : {}
    // Boat off in the config while the server runs it: a restart turns it off; no boat call for a Boat turned off
    if (on && setting === 'off') return { boat, ssh, cli: null, ...more, note: `${configOffWhy(cfg)} in the machine config: Boat is off from the next restart (test-broker server restart)` }
    // Boat off by the server's config, on (or auto) in the config now: a restart applies it; no boat call
    if (!on && boat.setting === 'off' && setting !== 'off') return { boat, ssh, cli: null, ...more, note: `the machine config now has boat.enabled ${JSON.stringify(cfg.boat.enabled)}: Boat ${setting === 'on' ? 'is on' : 'may be on'} from the next restart (test-broker server restart)` }
    return { boat, ssh, cli: on ? await cli() : null, ...more }
  }
  const ssh = { on: hostsListed > 0, mode: cfg.ssh.mode, hosts: hostsListed }
  if (setting === 'off') return { boat: { on: false, setting, why: configOffWhy(cfg), cause: 'config', keptRows: 0 }, ssh, cli: null }
  const c = await cli()
  if (c.kind === 'ok' || c.kind === 'signed-out') return { boat: { on: true, setting, why: null, cause: null, keptRows: 0 }, ssh, cli: c }
  const why = c.kind === 'missing' ? `no boat CLI on the PATH (boatBin: ${cfg.boatBin})` : c.detail
  return { boat: { on: false, setting, why, cause: c.kind, keptRows: 0 }, ssh, cli: c }
}

/** doctor check 4 (spec 2026-12-remote-providers §6.2): Boat, the first rule that matches; then a warn for Boat boxes
 *  that may still be up, and one for ssh.mode trial with Boat off */
export function boatChecks(cfg: MachineConfig, r: RemoteSide): Check[] {
  const b = r.boat
  const C: Check[] = []
  const why = b.why ?? 'unknown'
  if (boatFail(b))
    C.push({ check: 'boat', status: 'fail', detail: `boat.enabled is true, but Boat is off: ${why}`, fix: 'install the boat CLI or boat login, then test-broker server restart; or set boat.enabled to "auto" or false' })
  else if (b.on) {
    if (r.cli?.kind === 'signed-out') C.push({ check: 'boat', status: 'warn', detail: 'Boat is on, but the boat CLI is signed out: runs go here (or to ssh hosts)', fix: 'boat login' })
    else if (r.cli && r.cli.kind !== 'ok') C.push({ check: 'boat', status: 'warn', detail: `the server runs its Boat side, but from this shell: ${r.cli.detail}`, fix: 'check the boat CLI: boat limits --json' })
    else C.push({ check: 'boat', status: 'ok', detail: `Boat is on${r.cli ? `: ${r.cli.detail}` : ''}`, fix: null })
  } else if (b.cause === 'failed') C.push({ check: 'boat', status: 'warn', detail: `Boat is off: ${why}`, fix: 'check the CLI (boat limits --json), or set boat.enabled: false' })
  else if (b.cause === 'missing' && !r.ssh.on) C.push({ check: 'boat', status: 'warn', detail: 'no remote provider: every run is here', fix: 'test-broker box add ssh …, or set boat.enabled: false' })
  else if (!r.ssh.on) C.push({ check: 'boat', status: 'ok', detail: `Boat is off (${why}): local only`, fix: null })
  else C.push({ check: 'boat', status: 'ok', detail: `Boat is off (${why}); runs go to ssh hosts, then here`, fix: null })
  if (r.note) C[0].detail += `; ${r.note}`
  if (r.needsBoat)
    C.push({ check: 'boat', status: 'fail', detail: 'ssh hosts are listed, but this server is an older release that uses no ssh host while Boat is off: no shard goes to them (check 5 checks the hosts only)', fix: 'restart the server on this release: test-broker server restart' })
  if (b.keptRows > 0)
    C.push({ check: 'boat', status: 'warn', detail: `${b.keptRows} Boat box(es) may still be up (they were up when Boat turned off): they run until their ttl`, fix: 'boat stop <id> for each (box list with Boat on shows them), or start once with Boat on' })
  if (!b.on && r.ssh.on && r.ssh.mode === 'trial')
    C.push({ check: 'boat', status: 'warn', detail: `only ${Math.round(cfg.ssh.trialShare * 100)}% of the runs use the hosts, the rest run here`, fix: 'ssh.mode on' })
  return C
}

/** the facts doctor reads on an ssh host (in one call, after the connection check) */
const FACTS = [
  'echo "node=$(node -v 2>/dev/null)"',
  'echo "git=$(git --version 2>/dev/null)"',
  'echo "nproc=$(nproc 2>/dev/null)"',
  `df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 { printf "free_gb=%.1f\\n", $4 / 1048576 }'`,
  't="$HOME/cib/.tb-doctor-$$"; if mkdir -p "$HOME/cib" 2>/dev/null && : > "$t" 2>/dev/null; then rm -f "$t"; echo cib=ok; else echo cib=no; fi',
].join('\n')

/**
 * doctor check 5 for one host: `true` over ssh (the options test-brokerd uses: SshHost) within SSH_CONNECT_SEC, then
 * node, git, nproc, the home's free GB and a writable ~/cib within SSH_FACTS_SEC. A fail: no connection, or ~/cib not
 * writable; a warn: node older than MIN_NODE (or none), no git, fewer CPUs than `cpus`, less free disk than minFreeGb.
 */
export async function sshHostCheck(h: SshHostConfig, ssh: Pick<SshConfig, 'sshBin' | 'scpBin' | 'minFreeGb'>, o: { connectSec?: number; factsSec?: number } = {}): Promise<Check> {
  const connectSec = o.connectSec ?? SSH_CONNECT_SEC
  const conn = new SshHost({ host: h.host, ...(h.user ? { user: h.user } : {}), sshBin: ssh.sshBin, scpBin: ssh.scpBin, connectTimeoutSec: connectSec })
  const target = login(h)
  const name = `ssh ${h.name}`
  const sshCmd = `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes ${target} true`
  const up = await conn.exec('true', { timeoutSec: connectSec })
  if (up.code !== 0) {
    const last = up.out.trim().split('\n').pop() ?? ''
    const why = up.code === 124 ? `no answer within ${connectSec}s` : up.code === 255 ? 'the connection failed' : `exit ${up.code}`
    return {
      check: name, status: 'fail', detail: `${target}: ${why}${last ? `: ${last.slice(0, 200)}` : ''}`,
      fix: `make '${sshCmd}' work with no prompt: the host up and reachable, your key in its authorized_keys, its host key in known_hosts (ssh ${target} once by hand to accept it)`,
    }
  }
  const r = await conn.exec(FACTS, { timeoutSec: o.factsSec ?? SSH_FACTS_SEC })
  if (r.code !== 0) return { check: name, status: 'fail', detail: `${target}: the checks did not finish (${r.code === 124 ? `no answer within ${o.factsSec ?? SSH_FACTS_SEC}s` : `exit ${r.code}`})`, fix: `try: ssh ${target} 'bash -lc "node -v; git --version; nproc; df -h ~"'` }
  const f = new Map<string, string>()
  for (const l of r.out.split('\n')) {
    const i = l.indexOf('=')
    if (i > 0) f.set(l.slice(0, i).trim(), l.slice(i + 1).trim())
  }
  const node = f.get('node') ?? ''
  const nodeMajor = Number(/^v(\d+)/.exec(node)?.[1] ?? NaN)
  const git = f.get('git') ?? ''
  const nproc = Number(f.get('nproc') || NaN)
  const free = Number(f.get('free_gb') || NaN)
  const fails: string[] = []
  const warns: string[] = []
  const fixes: string[] = []
  if (f.get('cib') !== 'ok') {
    fails.push('~/cib is not writable')
    fixes.push(`give ${target} a writable ~/cib (the slots, clones and caches live there)`)
  }
  if (!node) {
    warns.push('no node on the PATH of bash -lc')
    fixes.push(`install Node ${MIN_NODE} or later where bash -lc finds it`)
  } else if (!(nodeMajor >= MIN_NODE)) {
    warns.push(`node ${node} is older than ${MIN_NODE}`)
    fixes.push(`install Node ${MIN_NODE} or later`)
  }
  if (!git) {
    warns.push('no git')
    fixes.push('install git')
  }
  if (Number.isFinite(nproc) && nproc < h.cpus) {
    warns.push(`${nproc} CPUs, fewer than cpus ${h.cpus}`)
    fixes.push(`set cpus to ${nproc} or less`)
  }
  if (Number.isFinite(free) && free < ssh.minFreeGb) {
    warns.push(`${free} GB free in the home, below ssh.minFreeGb ${ssh.minFreeGb}`)
    fixes.push('free disk in the home (the host takes no shard below minFreeGb)')
  }
  const facts = [node ? `node ${node}` : null, git ? git.replace(/^git version /, 'git ') : null, Number.isFinite(nproc) ? `${nproc} CPUs` : null, Number.isFinite(free) ? `${free} GB free` : null].filter(Boolean).join(', ')
  const status: Status = fails.length ? 'fail' : warns.length ? 'warn' : 'ok'
  return { check: name, status, detail: `${target}: ${[...fails, ...warns].join('; ') || 'ok'}${facts ? ` (${facts})` : ''}`, fix: fixes.length ? fixes.join('; ') : null }
}

/** doctor check 6: this repo's config parses; its remote script exists and is executable */
export function repoCheck(wt: string | null): Check {
  if (!wt) return { check: 'repo', status: 'ok', detail: 'not inside a git worktree: no repo to check', fix: null }
  const p = join(wt, REPO_CONFIG_FILE)
  if (!existsSync(p)) return { check: 'repo', status: 'ok', detail: `no ${REPO_CONFIG_FILE} in ${wt}: test-broker runs this repo's commands directly`, fix: null }
  let rc
  try {
    rc = loadRepoConfig(wt)
  } catch (e) {
    return { check: 'repo', status: 'fail', detail: (e as Error).message, fix: `fix ${REPO_CONFIG_FILE}: test-broker config check --repo` }
  }
  const suites = Object.keys(rc.suites).length
  if (rc.boat) {
    const script = join(wt, rc.boat.remoteScript)
    let mode = 0
    try {
      const st = statSync(script)
      mode = st.isFile() ? st.mode : 0
    } catch {}
    if (!mode) return { check: 'repo', status: 'fail', detail: `the remote script ${rc.boat.remoteScript} is not there`, fix: `add ${rc.boat.remoteScript}, or fix remote.remoteScript in ${REPO_CONFIG_FILE}` }
    if (!(mode & 0o111)) return { check: 'repo', status: 'fail', detail: `the remote script ${rc.boat.remoteScript} is not executable`, fix: `chmod +x ${rc.boat.remoteScript} (and commit the mode)` }
  }
  return { check: 'repo', status: 'ok', detail: `${p}: ${suites} suite(s)${rc.boat ? `, remote script ${rc.boat.remoteScript}` : ''}`, fix: null }
}

/** every doctor check, in order */
export async function doctorChecks(): Promise<Check[]> {
  const C: Check[] = []
  // 1. Node
  const major = Number(process.versions.node.split('.')[0])
  C.push(major >= MIN_NODE ? { check: 'node', status: 'ok', detail: `node v${process.versions.node}`, fix: null } : { check: 'node', status: 'fail', detail: `node v${process.versions.node} is older than ${MIN_NODE}`, fix: `install Node ${MIN_NODE} or later` })
  // 2. the machine config (its path against the server's, after 3)
  const path = machineConfigPath()
  let cfg: MachineConfig | null = null
  try {
    cfg = loadMachineConfig()
    C.push({ check: 'config', status: 'ok', detail: existsSync(path) ? path : `${path} is not there: the defaults apply`, fix: null })
  } catch (e) {
    C.push({ check: 'config', status: 'fail', detail: (e as Error).message, fix: 'fix the file: test-broker config check' })
  }
  // 3. the server
  const srv = await serverHello(5000)
  const client = cliVersion()
  if (srv.state === 'down') C.push({ check: 'server', status: 'fail', detail: `the server is not running (no answer on ${socketPath()})`, fix: 'test-broker server start (or test-broker server run)' })
  else if (srv.state === 'no-answer') C.push({ check: 'server', status: 'fail', detail: `the server does not answer on ${socketPath()} within 5s`, fix: 'test-broker server logs; then test-broker server restart' })
  else if (srv.state === 'old') C.push({ check: 'server', status: 'warn', detail: 'the server is older than this client (it has no hello op)', fix: 'test-broker server restart' })
  else {
    const v = String(srv.hello.version ?? 'unknown').split(/\s+/)[0]
    const match = versionMatch(srv.hello, { version: client, serverTree: serverTree() })
    if (match === 'differs') C.push({ check: 'server', status: 'warn', detail: `the server runs ${v}, this client is ${client}`, fix: 'test-broker server restart (runs the installed version)' })
    else C.push({ check: 'server', status: 'ok', detail: `test-brokerd ${v}, pid ${srv.hello.pid}, on ${srv.hello.socket ?? socketPath()}${match === 'client-only' ? ` (this client: ${client}, a client-only change: no restart needed)` : ''}`, fix: null })
    const sp = srv.hello.configPath
    if (sp && !samePath(sp, path)) {
      const i = C.findIndex((c) => c.check === 'config')
      C.splice(i + 1, 0, { check: 'config path', status: 'warn', detail: `the server reads ${sp}, this shell ${path} (another XDG_CONFIG_HOME)`, fix: 'run the CLI with the server\'s XDG_CONFIG_HOME, or fix the unit\'s environment' })
    }
  }
  // 3b. the service: its unit is installed and enabled (#79)
  C.push(await serviceCheck())
  if (cfg) {
    // 4. Boat
    C.push(...boatChecks(cfg, await remoteSide(cfg, srv)))
    // 5. each ssh host
    if (cfg.ssh.mode !== 'off') {
      const hs = await Promise.all(cfg.ssh.hosts.map((h) => sshHostCheck(h, cfg.ssh)))
      C.push(...hs)
    }
  }
  // 6. this repo
  C.push(repoCheck(worktreeOrNull()))
  return C
}

/** a check as text lines: `ok    node: …`, then `      fix: …` */
export function checkText(c: Check, style: (fmt: 'green' | 'yellow' | 'red' | 'dim', t: string) => string): string {
  const s = style(c.status === 'ok' ? 'green' : c.status === 'warn' ? 'yellow' : 'red', c.status.padEnd(5))
  return `${s} ${c.check}: ${c.detail}\n${c.fix && c.status !== 'ok' ? `      fix: ${c.fix}\n` : ''}`
}

/** `doctor [--json]`: one line per check; exit 1 with a fail */
export async function cmdDoctor(ctx: Ctx): Promise<number> {
  const C = await doctorChecks()
  if (ctx.json) ctx.out(`${JSON.stringify(C)}\n`)
  else {
    for (const c of C) ctx.out(checkText(c, (f, t) => ctx.style('out', f, t)))
    const n = (s: Status) => C.filter((c) => c.status === s).length
    ctx.out(`\n${n('fail')} fail, ${n('warn')} warn, ${n('ok')} ok\n`)
  }
  return C.some((c) => c.status === 'fail') ? EXIT_FAILED : 0
}

// ---------------------------------------------------------------------------------------------------------------------
// the machine config file: read, change, write (spec §8.3 steps 4-7)

/** the machine config file as read: `file` the path asked for, `target` the file it is (a symlink resolved) */
export type ConfigFile = { file: string; target: string; exists: boolean; doc: Record<string, unknown>; mtimeMs: number; size: number; mode: number }

/** a symlink's final target (also a dangling one), else the path itself */
function resolveLink(file: string): string {
  try {
    return realpathSync(file)
  } catch {}
  let p = resolve(file)
  for (let i = 0; i < 40; i++) {
    try {
      if (!lstatSync(p).isSymbolicLink()) return p
    } catch {
      return p
    }
    p = resolve(dirname(p), readlinkSync(p))
  }
  throw new CliError(`${file}: too many symlinks`, EXIT_FAILED)
}

/** Read the config file for a change (not there: `{}`). Its mtime and size are kept to see a change before the write. */
export function readConfigFile(file: string): ConfigFile {
  const target = resolveLink(file)
  let fd: number
  try {
    fd = openSync(target, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { file, target, exists: false, doc: {}, mtimeMs: 0, size: 0, mode: 0o600 }
    throw new CliError(`${target}: ${(e as Error).message}`, EXIT_FAILED)
  }
  let text: string
  let st
  try {
    st = fstatSync(fd)
    if (!st.isFile()) throw new CliError(`${target}: not a regular file; nothing written`, EXIT_FAILED)
    text = readFileSync(fd, 'utf8')
  } catch (e) {
    if (e instanceof CliError) throw e
    throw new CliError(`reading ${target} failed: ${(e as Error).message}; nothing written`, EXIT_FAILED)
  } finally {
    closeSync(fd)
  }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (e) {
    throw new CliError(`${target}: not valid JSON: ${(e as Error).message}; fix it first (nothing written)`, EXIT_FAILED)
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new CliError(`${target}: must be a JSON object; fix it first (nothing written)`, EXIT_FAILED)
  return { file, target, exists: true, doc: doc as Record<string, unknown>, mtimeMs: st.mtimeMs, size: st.size, mode: st.mode & 0o7777 }
}

/** `20261210T101112` (UTC) */
export const backupStamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '')

/** the backups of `target` next to it, oldest first */
export function backupsOf(target: string): string[] {
  const base = basename(target)
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.bak-\\d{8}T\\d{6}(-\\d+)?$`)
  return readdirSync(dirname(target)).filter((n) => re.test(n)).sort((a, b) => {
    // `-2` after the plain stamp of the same second
    const [sa, na] = a.slice(base.length + 5).split('-')
    const [sb, nb] = b.slice(base.length + 5).split('-')
    return sa !== sb ? (sa < sb ? -1 : 1) : Number(na ?? 1) - Number(nb ?? 1)
  }).map((n) => join(dirname(target), n))
}

const changedError = (cf: ConfigFile) => new CliError(`${cf.target} changed since it was read (another edit?): nothing written. Run the command again.`, EXIT_FAILED)

function unchanged(cf: ConfigFile): boolean {
  try {
    const st = statSync(cf.target)
    return cf.exists && st.mtimeMs === cf.mtimeMs && st.size === cf.size
  } catch (e) {
    return !cf.exists && (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * Write `doc` to the config file: 2-space JSON (the key order as it is), to a temp file with the old file's mode (a
 * new file: 0600, its dir made 0700), then a rename over the target (a symlink stays a symlink). A backup
 * `<name>.bak-<UTC yyyymmddThhmmss>` next to it first; the newest KEEP_BACKUPS kept. A file changed since it was read
 * (mtime or size): nothing written. Returns the backup's path (none for a new file).
 */
export function writeConfigFile(cf: ConfigFile, doc: Record<string, unknown>, now = new Date()): { backup: string | null; warnings: string[] } {
  const dir = dirname(cf.target)
  /** a file system error at one step: which file, which step; the config as it was */
  const fsError = (step: string, file: string, e: unknown) =>
    e instanceof CliError ? e : new CliError(`${step} ${file} failed: ${(e as Error).message.replace(/^[A-Z]+: /, '')}. Nothing written: ${cf.target} is as it was.`, EXIT_FAILED)
  if (!cf.exists)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (e) {
      throw fsError('making the dir', dir, e)
    }
  if (!unchanged(cf)) throw changedError(cf)
  const tmp = join(dir, `.${basename(cf.target)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  const mode = cf.exists ? cf.mode : 0o600
  let backup: string | null = null
  let step = 'writing the temp file'
  let at = tmp
  try {
    const fd = openSync(tmp, 'wx', mode)
    try {
      fchmodSync(fd, mode)
      // writeFileSync on an fd writes it all (it loops on short writes)
      writeFileSync(fd, `${JSON.stringify(doc, null, 2)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // the last look, right before the backup and the rename
    if (!unchanged(cf)) throw changedError(cf)
    if (cf.exists) {
      const stem = join(dir, `${basename(cf.target)}.bak-${backupStamp(now)}`)
      let b = stem
      for (let n = 2; existsSync(b); n++) b = `${stem}-${n}`
      step = 'the backup'
      at = b
      copyFileSync(cf.target, b, constants.COPYFILE_EXCL)
      backup = b
    }
    step = 'renaming the temp file over'
    at = cf.target
    renameSync(tmp, cf.target)
  } catch (e) {
    rmSync(tmp, { force: true })
    // a backup made for a write that did not happen goes too
    if (backup) rmSync(backup, { force: true })
    throw fsError(step, at, e)
  }
  // the write is done: pruning old backups is best effort (a warning only)
  const warnings: string[] = []
  if (cf.exists)
    try {
      const all = backupsOf(cf.target)
      for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS)))
        try {
          unlinkSync(old)
        } catch (e) {
          warnings.push(`could not remove the old backup ${old}: ${(e as Error).message}`)
        }
    } catch (e) {
      warnings.push(`could not list the old backups next to ${cf.target}: ${(e as Error).message}`)
    }
  return { backup, warnings }
}

/** what a change to the config file did, for the text and JSON output */
export type ConfigChange = { file: string; backup: string | null; notes: string[]; reload: { changes: string[]; restartNeeded: string[] } | null; notReloaded: string | null }

/**
 * Steps 5-7 of a config change: check the new document with parseMachineConfig; --dry-run: print the new `ssh` part
 * and stop; write it; then reload the server when it reads this file. Prints the result; returns the exit code.
 */
export async function applyConfigChange(ctx: Ctx, cf: ConfigFile, doc: Record<string, unknown>, o: { done: string; notes: string[]; json: Record<string, unknown> }): Promise<number> {
  try {
    parseMachineConfig(doc, cf.target)
  } catch (e) {
    throw new CliError(`the changed config would not parse: ${(e as Error).message}; nothing written`, EXIT_FAILED)
  }
  if (ctx.values['dry-run']) {
    if (ctx.json) ctx.out(`${JSON.stringify({ ...o.json, dryRun: true, file: cf.target, notes: o.notes, ssh: doc.ssh })}\n`)
    else {
      for (const n of o.notes) ctx.err(`test-broker: note: ${n}\n`)
      ctx.out(`dry run: nothing written to ${cf.target}. The new ssh part:\n${JSON.stringify({ ssh: doc.ssh }, null, 2)}\n`)
    }
    return 0
  }
  const { backup, warnings } = writeConfigFile(cf, doc)
  const out: ConfigChange = { file: cf.target, backup, notes: [...o.notes, ...warnings], reload: null, notReloaded: null }
  const say: string[] = [`${o.done} in ${cf.target}${backup ? ` (backup: ${basename(backup)})` : ' (a new file)'}`]
  let code = 0
  const srv = await serverHello(5000)
  if (srv.state === 'down' || srv.state === 'no-answer') {
    out.notReloaded = srv.state === 'down' ? 'the server is not running: the change applies when it starts' : 'the server does not answer: not reloaded; test-broker server reload applies it'
  } else if (srv.state === 'old') {
    out.notReloaded = 'the server is older than this client (no reload): test-broker server restart applies it'
  } else if (srv.hello.configPath && !samePath(srv.hello.configPath, cf.target)) {
    out.notReloaded = `the server reads another config file (${srv.hello.configPath}): not reloaded`
  } else {
    // the file is written whatever the reload does: a failure says so (and the backup), exit 1
    let m: Awaited<ReturnType<typeof request>> | null = null
    let why: string | null = null
    try {
      m = await request({ op: 'reload' })
    } catch (e) {
      why = (e as Error).message
    }
    if (m && m.t === 'reload' && m.ok) out.reload = { changes: m.changes, restartNeeded: m.restartNeeded }
    else {
      code = EXIT_FAILED
      const detail = why ?? (m?.t === 'reload' ? m.errors.join('; ') : m?.t === 'error' ? m.error : 'an unexpected reply')
      out.notReloaded = `the file is written${backup ? ` (backup: ${backup})` : ''}, but the server's reload failed: ${detail}`
    }
  }
  if (ctx.json) {
    ctx.out(`${JSON.stringify({ ok: code === 0, ...o.json, ...out })}\n`)
    return code
  }
  for (const n of o.notes) ctx.err(`test-broker: note: ${n}\n`)
  for (const w of warnings) warnLine(ctx, w)
  ctx.out(`${say.join('\n')}\n`)
  if (out.reload) {
    ctx.out(out.reload.changes.length ? `reloaded: ${out.reload.changes.length} change(s)\n${out.reload.changes.map((c) => `  ${c}\n`).join('')}` : 'reloaded: no changes\n')
    if (out.reload.restartNeeded.length) warnLine(ctx, `restart needed for: ${out.reload.restartNeeded.join(', ')} (test-broker server restart applies them)`)
  } else if (out.notReloaded) {
    if (code) ctx.err(`${ctx.style('err', 'red', 'error:')} ${out.notReloaded}\n`)
    // the server down is no fault: it reads the file when it starts
    else if (srv.state === 'down') ctx.out(`${out.notReloaded}\n`)
    else warnLine(ctx, out.notReloaded)
  }
  return code
}
