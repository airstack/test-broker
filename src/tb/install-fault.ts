// Incomplete installs (#20): a slot's checkout (~/cib/<slot>/<owner__name>) can hold a node_modules that is missing
// files, while the other slots of the box are fine. The shard then fails within seconds at setup, with Node's
// "Cannot find module" error, on every run in that slot:
//   Error: Cannot find module '/home/user/cib/1/o__n/packages/web/node_modules/vitest/vitest.mjs'
//   Error: Cannot find module '@typescript/native-preview-linux-x64/package.json'  (Require stack: - …/node_modules/…)
// It counts only when the install is what is broken, not the code under test:
// - the missing path is inside a node_modules directory (a file of an installed package is gone), or
// - the module was required or imported by a file inside node_modules (an installed package lacks its dependency).
// A relative import ('./x'), a path outside node_modules, or a package the repo's own source imports (a branch can add
// an import with no dependency) is not an install fault. TypeScript's "error TS2307: Cannot find module" is not Node's
// error and never matches. A failure after a test result is not an install fault (InstallLines).

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g
const MATCH_RE = /\bError(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (module|package) '([^'\n]+)'(?: imported from (\S+))?/g
/** a runner may put a prefix on every line (turbo's `web:test: `, pnpm -r's `packages/web test: `) */
const STACK_RE = /^[^\n]*Require stack:[ \t]*\n[^\n]*?- (\S+)/
/** a test result: vitest's `Tests`/`Test Files` totals, a pass or fail mark, pytest's and playwright's totals */
const RESULT_RE = /^\s*(?:Test Files|Tests)\s{2,}\d|^\s*(?:✓|✗|×|FAIL\s)|^=+ \d+ (?:passed|failed)\b|^\s+\d+ (?:passed|failed)\b/
const NM = /[\\/]node_modules[\\/]/

/** The first install fault in `out` (complete lines), as `<what> '<spec>' not found[ (from <file>)]`; null when none. */
export function findInstallFault(out: string): string | null {
  const t = out.replace(ANSI_RE, '')
  for (const m of t.matchAll(MATCH_RE)) {
    const [, kind, spec] = m
    let from: string | null = m[3] ?? null
    if (!from) {
      const rest = t.slice(m.index + m[0].length)
      const nl = rest.indexOf('\n')
      from = nl >= 0 ? (STACK_RE.exec(rest.slice(nl + 1, nl + 1 + 600))?.[1] ?? null) : null
    }
    if (NM.test(spec) || (from !== null && NM.test(from))) return `${kind} '${spec}' not found${from ? ` (from ${from})` : ''}`.slice(0, 400)
  }
  return null
}

/** Collects one attempt's "Cannot find module/package" lines and the few lines after each (whole lines only): s.log is
 *  a tail, and holds earlier attempts too. An attempt that reported a test result got through its setup: its
 *  failure is the tests' (a package can print a caught "Cannot find module" for an optional dependency). */
export class InstallLines {
  private buf = ''
  private after = 0
  private results = false
  feed(lines: string) {
    for (const raw of lines.split('\n')) {
      const l = raw.replace(ANSI_RE, '')
      if (!this.results && RESULT_RE.test(l)) this.results = true
      if (l.includes('Cannot find ')) this.after = 4
      else if (!this.after) continue
      else this.after--
      this.buf = (this.buf + l + '\n').slice(-8000)
    }
  }
  fault(): string | null {
    return this.buf && !this.results ? findInstallFault(this.buf) : null
  }
}
