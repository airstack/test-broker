// test-brokerd: the machine config, the broker, the socket. Runs as the dev user (a user systemd unit, through
// bin/test-brokerd), or in the foreground with `test-broker server run` (the same code, in that process).
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Broker } from './broker.ts'
import { configDir, loadMachineConfig, socketPath, stateDir } from './machine-config.ts'
import { BrokerServer, serverLog, setServerLogFile, type ServerCtl } from './server.ts'
import { startBoat } from './boat-side.ts'
import { reload } from './reload.ts'
import { RunsDb } from './runs-db.ts'

/** Start the server: listen on the socket, then run until SIGTERM or SIGINT (which exit the process). SIGHUP reloads
 *  the machine config (spec §7.2), except in a terminal (`hangupStops`, default: stdout or stderr is a TTY): there it
 *  means the terminal closed, so the server stops, as on Ctrl-C (a server left running would write to a closed
 *  terminal). Resolves once it listens. */
export async function runServer(o: { hangupStops?: boolean } = {}): Promise<void> {
  const hangupStops = o.hangupStops ?? !!(process.stdout.isTTY || process.stderr.isTTY)
  // in a terminal: a write to it once it closed fails with an 'error' event (EIO, EPIPE), which would crash the
  // server; the log file still gets every line
  if (hangupStops) for (const st of [process.stdout, process.stderr]) st.on('error', () => {})
  const cfg = loadMachineConfig()
  const dir = stateDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  setServerLogFile(join(dir, 'test-brokerd.log'))
  // usage accounting: a runs.db that won't open costs the accounting, never the daemon
  let usage: RunsDb | null = null
  try {
    usage = new RunsDb(join(dir, 'runs.db'))
  } catch (e) {
    serverLog(`usage off: ${(e as Error).message}`)
  }
  const broker = new Broker({ cfg, stateDir: dir, log: serverLog, usage })
  // the remote side always starts, also with Boat off (#72): Boat off (by the config, or no CLI), the ssh hosts
  // still place shards; with neither, it answers as no Boat side did (Runs.hasProviders)
  const remote = await startBoat(cfg, dir, serverLog, usage)
  broker.setBoat(remote.side)
  const sock = socketPath()
  const configPath = join(configDir(), 'config.json')
  const doReload = (via?: string) => reload({ broker, boat: remote.boatRuns, load: loadMachineConfig, log: serverLog, ...(via ? { via } : {}) })
  const ctl: ServerCtl = {
    hello: () => {
      const p = remote.providers()
      return {
        socket: sock, configPath, stateDir: dir, boat: p.boat.on ? 'on' : 'off', ssh: p.ssh.on ? 'on' : 'off',
        // #72 (spec 2026-12-remote-providers §2.6): why Boat is off, the setting, the cause, Boat boxes that may still be up
        boatWhy: p.boat.why, boatSetting: p.boat.setting, boatCause: p.boat.cause, boatKeptRows: p.boat.keptRows, sshHosts: p.ssh.hosts,
      }
    },
    reload: () => doReload(),
  }
  const server = new BrokerServer(broker, remote.runs, serverLog, ctl)
  await server.listen(sock)
  // runs left open by the last daemon (a restart cut them): closed, so steering does not count them. Only once
  // the socket is ours: a second daemon started by mistake exits at listen() before it touches the live daemon's runs
  if (usage)
    try {
      const n = usage.closeOpen(Date.now())
      if (n) serverLog(`usage: ${n} run(s) left open by the last daemon closed as 'daemon restart'`)
    } catch (e) {
      serverLog(`usage: closing open runs: ${(e as Error).message}`)
    }
  // the ssh hosts only now: a second daemon started by mistake exits at listen() before it touches them (#42)
  remote.afterListen()
  const p = remote.providers()
  if (p.boat.keptRows) serverLog(`boat off: ${p.boat.keptRows} Boat box(es) may still be up (they were up when Boat turned off): they run until their ttl; boat stop them, or start once with Boat on`)
  const stop = async (sig: string) => {
    serverLog(`${sig}: stopping`)
    await remote.stop()
    await server.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop('SIGTERM'))
  process.on('SIGINT', () => void stop('SIGINT'))
  // new in Release A (an older server dies on SIGHUP, so the CLI never sends it): the same as `server reload`. In a
  // terminal (`server run`) a SIGHUP is the terminal going away: stop, as on Ctrl-C
  process.on('SIGHUP', () => {
    if (hangupStops) return void stop('SIGHUP (the terminal closed)')
    serverLog('SIGHUP: reloading the machine config')
    void doReload('SIGHUP').catch((e) => serverLog(`reload (SIGHUP): ${(e as Error).message}`))
  })
  // the "listening" line last: a caller that waits for it (a test, a script) may signal at once, so every handler is in
  // place before it is said
  serverLog(`test-brokerd listening on ${sock} (budget ${cfg.budgetFactor} × nproc; boat ${p.boat.on ? 'on' : `off (${p.boat.why})`}, ssh ${p.ssh.on ? 'on' : 'off'} (${p.ssh.hosts} host(s))${hangupStops ? '; in a terminal: SIGHUP stops it, test-broker server reload reloads' : ''})`)
}

/** this file is the program (bin/test-brokerd runs it), not a module `server run` imports */
function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain())
  runServer().catch((e) => {
    serverLog(`test-brokerd: ${(e as Error).stack ?? e}`)
    process.exit(1)
  })
