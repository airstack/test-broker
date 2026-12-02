// Boat's sign-in on this host (#14). When the `boat` CLI's session ends, every call fails with a 401 ("not signed in,
// or your session expired. run `boat login`"). The broker then has no Boat at all, until the operator signs in again.
// BoatAuth watches every call: a 401 marks Boat signed out, any call that works marks it signed in again. While it is
// signed out, asks and peeks say so (and that an agent must not sign in itself) instead of a raw pool-check error, and
// at most one quick call per RECHECK_MS looks if the operator has signed in.
import { isUnauthorized, type Boat } from '../core/boat.ts'

const RECHECK_MS = 30_000
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16)

export { isUnauthorized }

export type AuthView = { signedOut: boolean; since: number | null }

export class BoatAuth {
  /** when the first 401 was seen; null: signed in */
  private since: number | null = null
  /** when a call last showed Boat signed in again */
  private clearedAt = 0
  private checkedAt = 0
  private now: () => number
  private log: (m: string) => void
  constructor(now: () => number, log: (m: string) => void) {
    this.now = now
    this.log = log
  }

  /**
   * A Boat call failed: a 401 marks Boat signed out. t0: when the call began; a call that began before the last sign-in
   * was seen working says nothing about now.
   */
  failed(e: unknown, t0 = this.now()) {
    if (!isUnauthorized(e) || this.since != null || t0 < this.clearedAt) return
    this.since = this.now()
    this.checkedAt = this.since
    this.log('boat: signed out on this host (401): runs go local until the operator runs `boat login`')
  }

  /**
   * A Boat call worked: Boat is signed in. t0: when the call began; one that began before the 401 (a long exec) may
   * have been authorised before the session ended, so it does not clear it.
   */
  ok(t0 = this.now()) {
    if (this.since == null || t0 < this.since) return
    this.log(`boat: signed in again (signed out since ${hhmm(this.since)} UTC)`)
    this.since = null
    this.clearedAt = this.now()
  }

  /** Why Boat is not used now (signed out), or null. Read only. */
  why(): string | null {
    if (this.since == null) return null
    return `Boat signed out on this host since ${hhmm(this.since)} UTC (401): the operator must run \`boat login\`; agents: do not run it, run here or wait (reason: boat-auth)`
  }

  /**
   * As why(), but while signed out, look again (one quick call, at most once per RECHECK_MS): the operator may have
   * signed in since.
   */
  async check(boat: Boat): Promise<string | null> {
    if (this.since != null && this.now() - this.checkedAt >= RECHECK_MS) {
      this.checkedAt = this.now()
      try {
        await boat.starts()
      } catch {}
    }
    return this.why()
  }

  view(): AuthView {
    return { signedOut: this.since != null, since: this.since }
  }

  /** The same Boat, each call watched: a 401 marks it signed out, a call that works marks it signed in. */
  wrap(boat: Boat): Boat {
    return new Proxy(boat, {
      get: (t, k, r) => {
        const v = Reflect.get(t, k, r)
        if (typeof v !== 'function') return v
        return (...args: unknown[]) => {
          const t0 = this.now()
          const p = v.apply(t, args)
          if (!(p instanceof Promise)) return p
          return p.then(
            (x) => {
              // exec gives a box's exit code, not Boat's: it says nothing about the sign-in unless the command ran
              // (no status: a lost or refused exec; 124: the call timed out)
              const r = k === 'exec' && x && typeof x === 'object' ? (x as { code: unknown; unauthorized?: boolean }) : null
              // a 401 error frame: exec does not throw, and its JSON is gone from the output
              if (r?.unauthorized) this.failed(new Error('boat exec: {"code":"unauthorized","status":401}'), t0)
              else if (!r || (r.code !== null && r.code !== 124)) this.ok(t0)
              return x
            },
            (e) => {
              this.failed(e, t0)
              throw e
            },
          )
        }
      },
    })
  }
}
