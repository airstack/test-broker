// ssh hosts, shared by both brokers: run a command with `spawnRun`, and `SshHost`, one host reached over
// `ssh -o BatchMode=yes` with the box calls a run needs (exec, upload, download). ci-brokerd's ssh executor and
// test-broker's ssh boxes both use it. No password prompt ever: BatchMode fails at once without a working key.
import { spawn } from 'node:child_process'
import type { ExecOpts, ExecResult } from './boat.ts'
import { q } from './shell.ts'

export type RunResult = { code: number; out: string }

/**
 * Run a command; resolves with its exit code (null exit → 255 for ssh-like "no status", 124 on timeout). Output goes to
 * `onData` and is kept (capped) in `out`: the first `keep` chars, or with `tail` the last ones. `stdin` is written
 * then closed; without it stdin is closed at once.
 */
export function spawnRun(bin: string, args: string[], o: { stdin?: string; onData?: (s: string) => void; signal?: AbortSignal; timeoutSec?: number; keep?: number; tail?: boolean } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = ''
    const keep = o.keep ?? 1 << 20
    let p: ReturnType<typeof spawn>
    try {
      p = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve({ code: 127, out: (e as Error).message })
    }
    const on = (d: Buffer) => {
      const s = d.toString()
      if (o.tail) {
        out += s
        if (out.length > 2 * keep) out = out.slice(-keep)
      } else if (out.length < keep) out += s
      o.onData?.(s)
    }
    p.stdout!.on('data', on)
    p.stderr!.on('data', on)
    p.stdin!.on('error', () => {})
    p.stdin!.end(o.stdin ?? '')
    let timedOut = false
    const t = o.timeoutSec ? setTimeout(() => ((timedOut = true), p.kill('SIGKILL')), o.timeoutSec * 1000) : null
    const abort = () => p.kill('SIGTERM')
    if (o.signal?.aborted) abort()
    o.signal?.addEventListener('abort', abort, { once: true })
    p.on('error', (e) => on(Buffer.from(`${bin}: ${e.message}\n`)))
    p.on('close', (code) => {
      if (t) clearTimeout(t)
      o.signal?.removeEventListener('abort', abort)
      resolve({ code: timedOut ? 124 : (code ?? 255), out: o.tail && out.length > keep ? out.slice(-keep) : out })
    })
  })
}

/** every ssh call: never a prompt; a dead connection is found within about 45 s; only a known host key (never one
 *  accepted on first sight, whatever ~/.ssh/config says); no agent, X11 or port forwarding; no local command */
export const SSH_OPTS = [
  '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15',
  '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
]

/** ssh's own exit code for a connection that failed or was lost (a remote command can exit 255 too) */
export const SSH_LOST = 255

export type SshHostOpts = {
  /** an ssh alias or a host name (a Tailscale name) */
  host: string
  /** the login; none: the alias's or the local user's */
  user?: string
  sshBin?: string
  scpBin?: string
  /** a connection that is not up within this long fails (exit 255) */
  connectTimeoutSec?: number
  /** short calls (mkdir, a kill, the artifacts tar) give up after this long (exit 124) */
  callTimeoutSec?: number
  /** uploads and downloads give up after this long */
  copyTimeoutSec?: number
}

/**
 * One host over ssh, with the shape of a Boat box's calls. Remote paths of uploads and downloads are relative to the
 * login's home (`cib/0/remote.sh`); commands run in `bash -lc`, as on a Boat box.
 */
export class SshHost {
  readonly o: Required<Omit<SshHostOpts, 'user'>> & { user?: string }
  constructor(o: SshHostOpts) {
    this.o = { sshBin: 'ssh', scpBin: 'scp', connectTimeoutSec: 20, callTimeoutSec: 120, copyTimeoutSec: 600, ...o }
  }
  /** `user@host`, or the host */
  get target(): string {
    return this.o.user ? `${this.o.user}@${this.o.host}` : this.o.host
  }
  private opts(): string[] {
    return [...SSH_OPTS, '-o', `ConnectTimeout=${this.o.connectTimeoutSec}`]
  }

  /** Run `bash -lc <cmd>` on the host. code 255: the connection failed or was lost (or the command exited 255). With
   *  no timeoutSec the call gets callTimeoutSec; `timeoutSec: 0` waits for ever (a shard run: its own limits kill it). */
  async exec(cmd: string, o: ExecOpts = {}): Promise<ExecResult> {
    const timeoutSec = o.timeoutSec === undefined ? this.o.callTimeoutSec : o.timeoutSec
    const r = await spawnRun(this.o.sshBin, [...this.opts(), this.target, `bash -lc ${q(cmd)}`], {
      ...(o.onData ? { onData: o.onData } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(timeoutSec ? { timeoutSec } : {}), tail: true,
    })
    return { code: r.code, out: r.out }
  }

  /** Copy a local file to `remote` (relative to the home). Throws on failure. */
  async upload(local: string, remote: string, o: { timeoutSec?: number; signal?: AbortSignal } = {}): Promise<void> {
    const r = await spawnRun(this.o.scpBin, ['-q', ...this.opts(), local, `${this.target}:${remote}`], { timeoutSec: o.timeoutSec ?? this.o.copyTimeoutSec, ...(o.signal ? { signal: o.signal } : {}), keep: 4096 })
    if (o.signal?.aborted) throw new Error(`scp to ${this.o.host} aborted`)
    if (r.code !== 0) throw new Error(`scp to ${this.o.host} failed (${r.code}): ${r.out.trim().slice(-300)}`)
  }

  /** Copy `remote` (relative to the home) to a local file. Throws on failure. */
  async download(remote: string, local: string, o: { timeoutSec?: number } = {}): Promise<void> {
    const r = await spawnRun(this.o.scpBin, ['-q', ...this.opts(), `${this.target}:${remote}`, local], { timeoutSec: o.timeoutSec ?? this.o.copyTimeoutSec, keep: 4096 })
    if (r.code !== 0) throw new Error(`scp from ${this.o.host} failed (${r.code}): ${r.out.trim().slice(-300)}`)
  }
}
