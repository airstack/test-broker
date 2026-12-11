// A small CLI kit: a command table, a pre-scan for the command path, standard parsing (util.parseArgs, then our own
// checks with "Did you mean" suggestions), raw commands that parse their own argv, grouped help laid out for 100
// columns, and color decided per stream. Node built-ins only, and no test-broker knowledge (ci-broker can use it).
import { parseArgs, styleText } from 'node:util'

export type Flag = {
  name: string
  short?: string
  type: 'boolean' | 'string'
  /** the value's name in the help (`--for <duration>`) */
  value?: string
  summary: string
  multiple?: boolean
  hidden?: boolean
}
export type Arg = {
  name: string
  required?: boolean
  variadic?: boolean
  /** shell completion: the values it takes (the handler still checks them) */
  choices?: string[]
  /** shell completion: a kind of value the app lists at completion time (`<app> __complete <kind>`) */
  complete?: string
}
export type Values = Record<string, string | boolean | string[] | undefined>

export type Command = {
  path: string[]
  group: string
  summary: string
  /** the label in the command lists (`logs <run> [-f]`); default: the path */
  usage?: string
  /** the usage line of the command's own help (after the app name); default: the label, plus ` [options]` */
  synopsis?: string
  description?: string
  args?: Arg[]
  flags?: Flag[]
  examples?: { cmd: string; what: string }[]
  exits?: { code: number; what: string }[]
  /** more text at the end of the command's help */
  docs?: string
  hidden?: boolean
  /** an old name: the path of the command it is now */
  aliasOf?: string
  /** raw: the handler gets argv as is (after the command path) */
  parse?: 'standard' | 'raw'
  /** raw commands: who handles `-h`/`--help` and `--no-color`: the kit (anywhere before `--`), or the handler */
  rawGlobals?: 'kit' | 'self'
  /** standard commands: arguments after `--` are allowed (ctx.rest) */
  rest?: boolean
  handler: (ctx: Ctx) => Promise<number> | number
}

export type App = {
  name: string
  version: string
  description: string
  groups: string[]
  commands: Command[]
  /** removed names: an old command path (`box drain`) → what to use now (`box pause`). An old name is an unknown
   *  command whose suggestion is its new name */
  renamed?: Record<string, string>
}

export type Io = { env: NodeJS.ProcessEnv; out: (s: string) => void; err: (s: string) => void; outTTY: boolean; errTTY: boolean }

export type Stream = 'out' | 'err'
type Fmt = Parameters<typeof styleText>[0]

export type Ctx = {
  app: App
  cmd: Command
  /** the arguments after the command path (raw commands: as given, global flags before the path first) */
  argv: string[]
  /** standard commands: the flag values, by name */
  values: Values
  /** standard commands: the positional arguments */
  args: string[]
  /** standard commands: what came after `--` */
  rest: string[]
  json: boolean
  noColor: boolean
  color: Record<Stream, boolean>
  env: NodeJS.ProcessEnv
  out: (s: string) => void
  err: (s: string) => void
  style: (stream: Stream, fmt: Fmt, text: string) => string
  /** the command's help text, styled for stdout */
  help: () => string
}

/** a failure with an exit code; the kit prints the message */
export class CliError extends Error {
  readonly code: number
  /** say it as `<app>: <message>`, not `<app> <command>: <message>` (a message about the app, not the command) */
  readonly plain: boolean
  constructor(message: string, code = 1, o: { plain?: boolean } = {}) {
    super(message)
    this.code = code
    this.plain = !!o.plain
  }
}
/** bad arguments: exit 2 */
export class UsageError extends CliError {
  constructor(message: string) {
    super(message, 2)
  }
}

export const WIDTH = 100
const LABEL_COL = 28

/**
 * Color for one stream, in this order: --no-color off; --json off; NO_COLOR set and not empty off; FORCE_COLOR set and
 * not 0 on; TERM=dumb off; a TTY on; else off. (NO_COLOR wins over FORCE_COLOR, as no-color.org asks.)
 */
export function useColor(o: { noColor: boolean; json: boolean; env: NodeJS.ProcessEnv; isTTY: boolean }): boolean {
  if (o.noColor || o.json) return false
  if (o.env.NO_COLOR) return false
  if (o.env.FORCE_COLOR !== undefined && o.env.FORCE_COLOR !== '0') return true
  if (o.env.TERM === 'dumb') return false
  return o.isTTY
}

export const paint = (on: boolean, fmt: Fmt, text: string) => (on && text ? styleText(fmt, text, { validateStream: false }) : text)

/** Damerau-Levenshtein distance (optimal string alignment: an adjacent swap is one edit) */
export function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  return d[a.length][b.length]
}

/** the nearest candidate within `max` edits (the first of equals), else null */
export function suggest(word: string, candidates: string[], max = 2): string | null {
  let best: string | null = null
  let bestD = max + 1
  for (const c of candidates) {
    const n = distance(word, c)
    if (n < bestD) {
      best = c
      bestD = n
    }
  }
  return best
}

/** '90s', '30m', '2h', '1d' or a bare number of minutes → minutes; null: not a duration, or above `maxMin` */
export function parseDuration(v: string, maxMin = 1440): number | null {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(v.trim())
  if (!m) return null
  const n = Number(m[1]) * (m[2] === 's' ? 1 / 60 : m[2] === 'h' ? 60 : m[2] === 'd' ? 1440 : 1)
  return n > 0 && n <= maxMin ? n : null
}

/** words of `text` in lines of at most `width` columns (a longer word gets a line of its own) */
export function wrap(text: string, width: number): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const w of para.split(/ +/)) {
      if (!w) continue
      if (line && line.length + 1 + w.length > width) {
        out.push(line)
        line = w
      } else line = line ? `${line} ${w}` : w
    }
    out.push(line)
  }
  return out
}

/** a label and a text in two columns; the text wraps under itself */
function row(label: string, styled: string, text: string, col = LABEL_COL): string[] {
  const lines = wrap(text, WIDTH - 2 - col)
  const ind = ' '.repeat(2 + col)
  // a label too long for its column: the text starts on the next line
  if (label.length + 2 > col) return [`  ${styled}`, ...lines.map((l) => `${ind}${l}`)]
  return lines.map((l, i) => (i === 0 ? `  ${styled}${' '.repeat(col - label.length)}${l}` : `${ind}${l}`).trimEnd())
}

const GLOBAL_FLAGS: Flag[] = [
  { name: 'json', type: 'boolean', summary: 'print JSON' },
  { name: 'no-color', type: 'boolean', summary: 'no color, also on a terminal' },
  { name: 'help', short: 'h', type: 'boolean', summary: 'this help' },
]

const visible = (app: App) => app.commands.filter((c) => !c.hidden && !c.aliasOf)
const label = (c: Command) => c.usage ?? c.path.join(' ')

function cmdLabel(c: Command, on: boolean): { plain: string; styled: string } {
  const plain = label(c)
  const p = c.path.join(' ')
  const styled = plain.startsWith(p) ? `${paint(on, 'cyan', p)}${dimValues(plain.slice(p.length), on)}` : dimValues(plain, on)
  return { plain, styled }
}
/** `<name>` parts dim */
const dimValues = (s: string, on: boolean) => (on ? s.replace(/<[^>]+>/g, (m) => paint(true, 'dim', m)) : s)

/** the top-level help: the app, the usage line, each group's commands, the global options */
export function topHelp(app: App, on: boolean): string {
  const L = [paint(on, 'bold', `${app.name} ${app.version} — ${app.description}`), '', paint(on, 'bold', `Usage: ${app.name} <command> [options]`)]
  for (const g of app.groups) {
    const cs = visible(app).filter((c) => c.group === g)
    if (!cs.length) continue
    L.push('', paint(on, 'bold', g))
    for (const c of cs) {
      const l = cmdLabel(c, on)
      L.push(...row(l.plain, l.styled, c.summary))
    }
  }
  L.push('', `Options: --json  --no-color  -h, --help  -V, --version`, `Run '${app.name} help <command>' for options and examples.`)
  return `${L.join('\n')}\n`
}

/** the help of a group (`box`, or a path inside one: `box add`): its commands */
export function groupHelp(app: App, words: string | string[], on: boolean): string {
  const ws = typeof words === 'string' ? [words] : words
  const word = ws.join(' ')
  const cs = visible(app).filter((c) => c.path.length > ws.length && ws.every((w, i) => c.path[i] === w))
  const L = [paint(on, 'bold', `Usage: ${app.name} ${word} <command> [options]`), '']
  const groups = [...new Set(cs.map((c) => c.group))]
  for (const g of groups) {
    L.push(paint(on, 'bold', g))
    for (const c of cs.filter((x) => x.group === g)) {
      const l = cmdLabel(c, on)
      L.push(...row(l.plain, l.styled, c.summary))
    }
  }
  L.push('', `Run '${app.name} help ${word} <command>' for options and examples.`)
  return `${L.join('\n')}\n`
}

function flagLabel(f: Flag, on: boolean): { plain: string; styled: string } {
  const head = `${f.short ? `-${f.short}, ` : '    '}--${f.name}`
  const v = f.type === 'string' ? ` <${f.value ?? 'value'}>` : ''
  return { plain: `${head}${v}`, styled: `${head}${paint(on, 'dim', v)}` }
}

/** the help of one command: usage, what it does, options, examples, exit codes, more */
export function commandHelp(app: App, c: Command, on: boolean): string {
  const syn = c.synopsis ?? `${label(c)}${c.flags?.some((f) => !f.hidden) ? ' [options]' : ''}`
  const L = [paint(on, 'bold', `Usage: ${app.name} ${syn}`), '', ...wrap(c.summary, WIDTH)]
  if (c.description) L.push('', ...wrap(c.description, WIDTH))
  const own = (c.flags ?? []).filter((f) => !f.hidden)
  const names = new Set(own.map((f) => f.name))
  const flags = [...own, ...GLOBAL_FLAGS.filter((f) => !names.has(f.name) && f.name !== 'json')]
  L.push('', paint(on, 'bold', 'Options:'))
  for (const f of flags) {
    const l = flagLabel(f, on)
    L.push(...row(l.plain, l.styled, f.summary, 26))
  }
  if (c.examples?.length) {
    L.push('', paint(on, 'bold', 'Examples:'))
    for (const e of c.examples) L.push(`  ${paint(on, 'cyan', e.cmd)}`, ...wrap(e.what, WIDTH - 6).map((x) => `      ${x}`))
  }
  if (c.exits?.length) {
    L.push('', paint(on, 'bold', 'Exit codes:'))
    for (const x of c.exits) L.push(...row(String(x.code), String(x.code), x.what, 6))
  }
  if (c.docs) L.push('', ...c.docs.replace(/\n$/, '').split('\n'))
  return `${L.join('\n')}\n`
}

/** the command path at the start of `words`: the longest prefix that names a command */
function findCommand(app: App, words: string[]): Command | null {
  for (let n = words.length; n > 0; n--) {
    const p = words.slice(0, n).join(' ')
    const c = app.commands.find((x) => x.path.join(' ') === p)
    if (c) return c
  }
  return null
}

const groupWords = (app: App) => new Set(app.commands.filter((c) => c.path.length > 1).map((c) => c.path[0]))
/** `words` name a group, not a command: a group word (`box`), or a path that only longer visible commands start with
 *  (`box add`, for `box add ssh`) */
const isGroup = (app: App, words: string[]) =>
  words.length === 1 ? groupWords(app).has(words[0]) : words.length > 1 && visible(app).some((c) => c.path.length > words.length && words.every((w, i) => c.path[i] === w))

/** `unknown command 'stauts'. Did you mean 'status'?` */
function unknownCommand(app: App, words: string[]): string {
  const gw = groupWords(app)
  const shown = gw.has(words[0]) && words.length > 1 ? words.slice(0, 2).join(' ') : words[0]
  // a group word itself is a candidate only for a word that is not one (`bxo` → `box`; `box lst` → `box list`)
  const renamed = app.renamed ?? {}
  // a removed name, exactly: its new name (`boxes` → `box list`, `box drain x` → `box pause`)
  for (const k of [2, 1]) {
    const old = words.slice(0, k).join(' ')
    if (words.length >= k && Object.hasOwn(renamed, old)) return `unknown command '${old}'. Did you mean '${renamed[old]}'?`
  }
  const cands = [...app.commands.filter((c) => !c.hidden || c.aliasOf).map((c) => c.path.join(' ')), ...Object.keys(renamed), ...(gw.has(words[0]) ? [] : gw)]
  let best: string | null = null
  let bestD = 3
  for (const c of cands) {
    const k = c.split(' ').length
    const d = distance(words.slice(0, k).join(' '), c)
    if (d < bestD) {
      best = c
      bestD = d
    }
  }
  // an old name: suggest its new one, when that exists
  const to = best ? ((Object.hasOwn(renamed, best) ? renamed[best] : undefined) ?? app.commands.find((c) => c.path.join(' ') === best)?.aliasOf) : undefined
  if (to && app.commands.some((c) => !c.aliasOf && (to === c.path.join(' ') || to.startsWith(`${c.path.join(' ')} `)))) best = to
  return `unknown command '${shown}'${best ? `. Did you mean '${best}'?` : ''}`
}

/** standard parsing: util.parseArgs (not strict), then our own checks against the command's flags and args */
export function parseStandard(c: Command, argv: string[]): { values: Values; args: string[]; rest: string[] } {
  const flags = [...(c.flags ?? [])]
  for (const g of GLOBAL_FLAGS) if (!flags.some((f) => f.name === g.name)) flags.push(g)
  const options: Record<string, { type: 'boolean' | 'string'; short?: string; multiple?: boolean }> = {}
  for (const f of flags) options[f.name] = { type: f.type, ...(f.short ? { short: f.short } : {}), ...(f.multiple ? { multiple: true } : {}) }
  const { tokens } = parseArgs({ args: argv, options, strict: false, tokens: true, allowPositionals: true })
  const values: Values = {}
  const args: string[] = []
  const rest: string[] = []
  let ended = false
  for (const t of tokens) {
    if (t.kind === 'option-terminator') {
      ended = true
      continue
    }
    if (t.kind === 'positional') {
      ;(ended ? rest : args).push(t.value)
      continue
    }
    const f = flags.find((x) => x.name === t.name || (t.rawName.length === 2 && x.short === t.name))
    if (!f) {
      const s = suggest(t.rawName, flags.filter((x) => !x.hidden).map((x) => `--${x.name}`))
      throw new UsageError(`unknown option ${t.rawName}${s ? `. Did you mean ${s}?` : ''}`)
    }
    if (f.type === 'boolean') {
      if (t.inlineValue) throw new UsageError(`--${f.name} takes no value`)
      values[f.name] = true
      continue
    }
    if (t.value === undefined || (!t.inlineValue && t.value.startsWith('--'))) throw new UsageError(`--${f.name} needs a value: <${f.value ?? 'value'}>`)
    if (f.multiple) values[f.name] = [...((values[f.name] as string[] | undefined) ?? []), t.value]
    else values[f.name] = t.value
  }
  if (rest.length && !c.rest) throw new UsageError(`unexpected argument after --: ${rest[0]}`)
  const want = c.args ?? []
  const variadic = want.some((a) => a.variadic)
  if (!variadic && args.length > want.length) throw new UsageError(`unexpected argument '${args[want.length]}'`)
  const missing = want.filter((a, i) => a.required && args.length <= i)
  if (missing.length) throw new UsageError(`missing <${missing[0].name}>`)
  return { values, args, rest }
}

const defaultIo = (): Io => ({
  env: process.env,
  out: (s) => void process.stdout.write(s),
  err: (s) => void process.stderr.write(s),
  outTTY: !!process.stdout.isTTY,
  errTTY: !!process.stderr.isTTY,
})

/**
 * Run the app on argv. The pre-scan finds the command path (the longest prefix of the leading words, skipping the
 * global flags, that names a command); help, version and group words are answered here; else the command's handler.
 * Returns the exit code.
 */
export async function runCli(app: App, argv: string[], io: Io = defaultIo()): Promise<number> {
  const globals = new Set(['--json', '--no-color', '-h', '--help', '-V', '--version'])
  const words: { w: string; i: number }[] = []
  const seen = new Set<string>()
  let firstOther: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') break
    if (a.startsWith('-') && a !== '-') {
      if (globals.has(a)) {
        seen.add(a)
        continue
      }
      firstOther = a
      break
    }
    words.push({ w: a, i })
  }
  // global flags anywhere before `--` count for errors and help; they are parsed again by the command
  const head = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length)
  const json = head.includes('--json')
  // --no-color counts anywhere before `--`, also after a command's own flags (`box reset --all --no-color`)
  const noColor = head.includes('--no-color')
  const color = { out: useColor({ noColor, json, env: io.env, isTTY: io.outTTY }), err: useColor({ noColor, json, env: io.env, isTTY: io.errTTY }) }
  const fail = (prefix: string, msg: string, code: number, more?: string) => {
    if (json) io.out(`${JSON.stringify({ error: msg })}\n`)
    io.err(`${prefix}: ${msg}\n${more ? `${more}\n` : ''}`)
    return code
  }
  const help = seen.has('-h') || seen.has('--help')
  let ws = words.map((x) => x.w)
  // `help [<command…>]`
  if (ws[0] === 'help' && !findCommand(app, ['help'])) {
    ws = ws.slice(1)
    if (!ws.length) {
      io.out(topHelp(app, color.out))
      return 0
    }
    const c = findCommand(app, ws)
    if (c && c.path.length === ws.length) {
      io.out(commandHelp(app, c, color.out))
      return 0
    }
    if (isGroup(app, ws)) {
      io.out(groupHelp(app, ws, color.out))
      return 0
    }
    return fail(app.name, unknownCommand(app, ws), 2, `Run '${app.name} --help' for the commands.`)
  }
  if (!ws.length) {
    if (seen.has('-V') || seen.has('--version')) {
      io.out(`${app.name} ${app.version}\n`)
      return 0
    }
    if (firstOther) return fail(app.name, `unknown option ${firstOther}`, 2, `Run '${app.name} --help' for the commands.`)
    io.out(topHelp(app, color.out))
    return help ? 0 : 2
  }
  const c = findCommand(app, ws)
  if (!c) {
    if (ws[0] === 'version' && ws.length === 1) {
      io.out(`${app.name} ${app.version}\n`)
      return 0
    }
    if (isGroup(app, ws)) {
      io.out(groupHelp(app, ws, color.out))
      return help ? 0 : 2
    }
    return fail(app.name, unknownCommand(app, ws), 2, `Run '${app.name} --help' for the commands.`)
  }
  // the arguments after the path: argv without the path's words (global flags before it stay, in order)
  const pathIdx = new Set(words.slice(0, c.path.length).map((x) => x.i))
  let rest = argv.filter((_, i) => !pathIdx.has(i))
  const name = `${app.name} ${c.path.join(' ')}`
  const ctx: Ctx = {
    app, cmd: c, argv: rest, values: {}, args: [], rest: [], json, noColor, color, env: io.env, out: io.out, err: io.err,
    style: (s, fmt, text) => paint(color[s], fmt, text),
    help: () => commandHelp(app, c, color.out),
  }
  try {
    if (c.parse === 'raw') {
      if (c.rawGlobals !== 'self') {
        const end = rest.includes('--') ? rest.indexOf('--') : rest.length
        const before = rest.slice(0, end)
        if (before.includes('-h') || before.includes('--help')) {
          io.out(ctx.help())
          return 0
        }
        ctx.noColor = before.includes('--no-color')
        rest = [...before.filter((a) => a !== '--no-color'), ...rest.slice(end)]
        ctx.argv = rest
      }
      return await c.handler(ctx)
    }
    // help wins over any other argument (a missing one, an unknown flag)
    const opts = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
    if (opts.includes('-h') || opts.includes('--help')) {
      io.out(ctx.help())
      return 0
    }
    const p = parseStandard(c, rest)
    Object.assign(ctx, p)
    return await c.handler(ctx)
  } catch (e) {
    if (!(e instanceof CliError)) throw e
    // raw commands keep their old messages: `test-broker: <msg>`; JSON errors only for standard commands
    if (c.parse === 'raw') {
      io.err(`${app.name}: ${e.message}\n`)
      return e.code
    }
    return fail(e.plain ? app.name : name, e.message, e.code)
  }
}
