// Shell completion (#81): `completion bash|zsh|fish` prints a script made from the command table
// (src/core/completion.ts); the hidden `__complete <kind>` lists values at completion time: `box` (the boxes, only
// when the server answers fast) and `suite` (this repo's .test-broker.json). It never fails: no values is the answer.
import { execFileSync } from 'node:child_process'
import type { Ctx } from '../../core/clikit.ts'
import { completionScript, SHELLS, type Shell } from '../../core/completion.ts'
import { loadRepoConfig } from '../repo-config.ts'
import { Conn, UsageError, within } from './common.ts'

/** how long `__complete box` waits for the server: a shell waits on it while the user types */
export const COMPLETE_BOX_MS = 500

/** `completion <shell>`: the script on stdout */
export function cmdCompletion(ctx: Ctx): number {
  const shell = ctx.args[0]
  if (!(SHELLS as readonly string[]).includes(shell)) throw new UsageError(`no completion for '${shell}': give one of ${SHELLS.join(', ')}`)
  ctx.out(completionScript(ctx.app, shell as Shell))
  return 0
}

async function boxNames(): Promise<string[]> {
  const c = await Conn.open()
  if (!c) return []
  try {
    c.send({ op: 'boxes' })
    const m = await within(c.next(), COMPLETE_BOX_MS)
    if (!m || m.t !== 'boxes') return []
    return ((m as { boxes?: { name?: unknown }[] }).boxes ?? []).map((b) => b.name).filter((n): n is string => typeof n === 'string')
  } finally {
    c.close()
  }
}

function suiteNames(): string[] {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim()
    return Object.keys(loadRepoConfig(root).suites)
  } catch {
    return []
  }
}

/** `__complete <kind>`: one value per line; an unknown kind or any failure prints nothing (exit 0) */
export async function cmdComplete(ctx: Ctx): Promise<number> {
  const kind = ctx.args[0]
  const values = kind === 'box' ? await boxNames() : kind === 'suite' ? suiteNames() : []
  if (values.length) ctx.out(`${values.join('\n')}\n`)
  return 0
}
