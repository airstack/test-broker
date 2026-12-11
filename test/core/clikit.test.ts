// The CLI kit: parsing, suggestions, help (snapshots with color off), the color order, durations, --json errors.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CliError, distance, parseDuration, parseStandard, runCli, suggest, useColor, WIDTH, type App, type Command, type Ctx, type Io } from '../../src/core/clikit.ts'

const seen: Ctx[] = []
const handler = (ctx: Ctx) => {
  seen.push(ctx)
  return 0
}

function testApp(): App {
  const cmds: Command[] = [
    { path: ['run'], group: 'Run tests', usage: 'run <suite> -- <cmd>', summary: 'run a suite here or on remote boxes', parse: 'raw', handler },
    { path: ['status'], group: 'Runs', summary: 'runs, leases and boxes now', flags: [{ name: 'json', type: 'boolean', summary: 'print JSON' }], handler },
    {
      path: ['box', 'pause'], group: 'Boxes', usage: 'box pause <box>', summary: 'take it out of rotation (--for 2h, --reason)',
      args: [{ name: 'box', required: true }],
      flags: [
        { name: 'for', type: 'string', value: 'duration', summary: 'how long (90s, 30m, 2h, 1d)' },
        { name: 'reason', type: 'string', value: 'text', summary: 'why' },
        { name: 'tag', short: 't', type: 'string', value: 'tag', multiple: true, summary: 'a tag, again for more' },
      ],
      examples: [{ cmd: 'test-broker box pause devops2 --for 2h', what: 'two hours out' }],
      exits: [{ code: 0, what: 'done' }, { code: 1, what: 'no such box' }],
      handler,
    },
    { path: ['box', 'list'], group: 'Boxes', summary: 'every box: state, speed, and why it is out. A long summary that goes on and on so that it has to wrap under itself at one hundred columns', handler },
    { path: ['box', 'fail'], group: 'Boxes', summary: 'fails', handler: () => { throw new CliError('no box x') } },
    { path: ['boxes'], group: 'Boxes', hidden: true, aliasOf: 'box list', parse: 'raw', summary: 'old', handler },
  ]
  return { name: 'tb', version: 'v1.2.3', description: 'manage test runs', groups: ['Run tests', 'Runs', 'Boxes', 'Setup'], commands: cmds }
}

function io(env: NodeJS.ProcessEnv = {}, tty = false): Io & { o: string; e: string } {
  const r = { o: '', e: '', env, outTTY: tty, errTTY: tty, out: (s: string) => void (r.o += s), err: (s: string) => void (r.e += s) }
  return r
}

async function run(argv: string[], env: NodeJS.ProcessEnv = {}, tty = false) {
  const x = io(env, tty)
  seen.length = 0
  const code = await runCli(testApp(), argv, x)
  return { code, out: x.o, err: x.e, ctx: seen[0] }
}

test('durations: 90s, 30m, 2h, 1d, bare minutes; the cap', () => {
  assert.equal(parseDuration('90s'), 1.5)
  assert.equal(parseDuration('30m'), 30)
  assert.equal(parseDuration('2h'), 120)
  assert.equal(parseDuration('1d'), 1440)
  assert.equal(parseDuration('45'), 45)
  assert.equal(parseDuration('2d'), null)
  assert.equal(parseDuration('2d', 30 * 1440), 2880)
  for (const bad of ['', '0', '-5', '2w', 'h', '1.5.2m']) assert.equal(parseDuration(bad), null, bad)
})

test('Damerau-Levenshtein: a swap is one edit; suggestions within 2', () => {
  assert.equal(distance('stauts', 'status'), 1)
  assert.equal(distance('fro', 'for'), 1)
  assert.equal(distance('abc', 'abc'), 0)
  assert.equal(distance('', 'abc'), 3)
  assert.equal(suggest('stauts', ['run', 'status', 'usage']), 'status')
  assert.equal(suggest('--fro', ['--for', '--reason']), '--for')
  assert.equal(suggest('zzzzzz', ['run', 'status']), null)
})

test('color per stream, in order: --no-color, --json, NO_COLOR, FORCE_COLOR, TERM=dumb, TTY', () => {
  const c = (o: Partial<Parameters<typeof useColor>[0]>) => useColor({ noColor: false, json: false, env: {}, isTTY: false, ...o })
  assert.equal(c({ isTTY: true }), true)
  assert.equal(c({}), false)
  assert.equal(c({ isTTY: true, noColor: true, env: { FORCE_COLOR: '1' } }), false)
  assert.equal(c({ isTTY: true, json: true, env: { FORCE_COLOR: '1' } }), false)
  assert.equal(c({ isTTY: true, env: { NO_COLOR: '1', FORCE_COLOR: '1' } }), false, 'NO_COLOR wins over FORCE_COLOR')
  assert.equal(c({ isTTY: true, env: { NO_COLOR: '' } }), true, 'an empty NO_COLOR does not count')
  assert.equal(c({ env: { FORCE_COLOR: '1' } }), true)
  assert.equal(c({ env: { FORCE_COLOR: '' } }), true, 'FORCE_COLOR set and not 0')
  assert.equal(c({ isTTY: true, env: { FORCE_COLOR: '0' } }), true, 'FORCE_COLOR=0 leaves it to the TTY')
  assert.equal(c({ env: { FORCE_COLOR: '0' } }), false)
  assert.equal(c({ env: { FORCE_COLOR: '1', TERM: 'dumb' } }), true, 'FORCE_COLOR comes before TERM=dumb')
  assert.equal(c({ isTTY: true, env: { TERM: 'dumb' } }), false)
})

test('help with color off: top level (groups in order, hidden and empty ones left out), exit 2 with no command, 0 asked', async () => {
  const want = `tb v1.2.3 — manage test runs

Usage: tb <command> [options]

Run tests
  run <suite> -- <cmd>        run a suite here or on remote boxes

Runs
  status                      runs, leases and boxes now

Boxes
  box pause <box>             take it out of rotation (--for 2h, --reason)
  box list                    every box: state, speed, and why it is out. A long summary that goes
                              on and on so that it has to wrap under itself at one hundred columns
  box fail                    fails

Options: --json  --no-color  -h, --help  -V, --version
Run 'tb help <command>' for options and examples.
`
  const none = await run([])
  assert.equal(none.code, 2)
  assert.equal(none.out, want)
  for (const a of [['--help'], ['-h'], ['help']]) {
    const r = await run(a)
    assert.equal(r.code, 0, a.join(' '))
    assert.equal(r.out, want)
  }
  for (const l of want.split('\n')) assert.ok(l.length <= WIDTH, l)
})

test('help: a path inside a group (box add, for box add ssh) is a group too: its commands (exit 2 alone, 0 asked)', async () => {
  const app = testApp()
  app.commands.push({ path: ['box', 'add', 'ssh'], group: 'Boxes', usage: 'box add ssh <name>', summary: 'add an ssh host', args: [{ name: 'name', required: true }], handler })
  const go = async (argv: string[]) => {
    const x = io()
    const code = await runCli(app, argv, x)
    return [code, x.o, x.e]
  }
  const group = `Usage: tb box add <command> [options]

Boxes
  box add ssh <name>          add an ssh host

Run 'tb help box add <command>' for options and examples.
`
  assert.deepEqual(await go(['box', 'add']), [2, group, ''])
  assert.deepEqual(await go(['box', 'add', '--help']), [0, group, ''])
  assert.deepEqual(await go(['help', 'box', 'add']), [0, group, ''])
  // the command itself still runs, and an unknown word after the group is still unknown
  assert.equal((await go(['box', 'add', 'ssh', 'h1']))[0], 0)
  const r = await go(['box', 'add', 'nope'])
  assert.equal(r[0], 2)
  assert.match(String(r[2]), /unknown command/)
})

test('help: a group word alone is its help (exit 2); asked, exit 0; help <cmd> and <cmd> --help (exit 0)', async () => {
  const group = `Usage: tb box <command> [options]

Boxes
  box pause <box>             take it out of rotation (--for 2h, --reason)
  box list                    every box: state, speed, and why it is out. A long summary that goes
                              on and on so that it has to wrap under itself at one hundred columns
  box fail                    fails

Run 'tb help box <command>' for options and examples.
`
  assert.deepEqual(await run(['box']).then((r) => [r.code, r.out]), [2, group])
  assert.deepEqual(await run(['box', '--help']).then((r) => [r.code, r.out]), [0, group])
  assert.deepEqual(await run(['help', 'box']).then((r) => [r.code, r.out]), [0, group])
  const pause = `Usage: tb box pause <box> [options]

take it out of rotation (--for 2h, --reason)

Options:
      --for <duration>      how long (90s, 30m, 2h, 1d)
      --reason <text>       why
  -t, --tag <tag>           a tag, again for more
      --no-color            no color, also on a terminal
  -h, --help                this help

Examples:
  test-broker box pause devops2 --for 2h
      two hours out

Exit codes:
  0     done
  1     no such box
`
  for (const a of [['help', 'box', 'pause'], ['box', 'pause', '--help'], ['box', 'pause', 'x', '-h'], ['--help', 'box', 'pause']]) {
    const r = await run(a)
    assert.equal(r.code, 0, a.join(' '))
    assert.equal(r.out, pause, a.join(' '))
    assert.equal(r.ctx, undefined, 'the handler does not run')
  }
  const raw = await run(['run', '--help'])
  assert.equal(raw.code, 0)
  assert.match(raw.out, /^Usage: tb run <suite> -- <cmd>\n/)
})

test('-V, --version, version', async () => {
  for (const a of [['-V'], ['--version'], ['version']]) assert.deepEqual(await run(a).then((r) => [r.code, r.out]), [0, 'tb v1.2.3\n'])
})

test('unknown command: a suggestion within 2 edits (paths, group words, aliases), exit 2', async () => {
  const r = await run(['stauts'])
  assert.equal(r.code, 2)
  assert.equal(r.out, '')
  assert.equal(r.err, "tb: unknown command 'stauts'. Did you mean 'status'?\nRun 'tb --help' for the commands.\n")
  assert.match((await run(['box', 'paus', 'x'])).err, /^tb: unknown command 'box paus'. Did you mean 'box pause'\?/)
  assert.match((await run(['bxo'])).err, /Did you mean 'box'\?/)
  assert.match((await run(['boxs'])).err, /Did you mean 'box list'\?/, 'an old name suggests its new one')
  assert.equal((await run(['zzzzzzzz'])).err, "tb: unknown command 'zzzzzzzz'\nRun 'tb --help' for the commands.\n")
})

test('a removed name (App.renamed): an unknown command whose suggestion is its new name, exit 2; a near miss too', async () => {
  const app = { ...testApp(), renamed: { reset: 'box reset --all', 'box drain': 'box pause' } }
  const go = async (argv: string[]) => {
    const x = io()
    seen.length = 0
    return { code: await runCli(app, argv, x), out: x.o, err: x.e, ran: seen.length }
  }
  for (const [argv, err] of [
    [['reset'], "tb: unknown command 'reset'. Did you mean 'box reset --all'?\nRun 'tb --help' for the commands.\n"],
    [['reset', 'x'], "tb: unknown command 'reset'. Did you mean 'box reset --all'?\nRun 'tb --help' for the commands.\n"],
    [['box', 'drain', 'devops2', '--reason', 'r'], "tb: unknown command 'box drain'. Did you mean 'box pause'?\nRun 'tb --help' for the commands.\n"],
    [['help', 'box', 'drain'], "tb: unknown command 'box drain'. Did you mean 'box pause'?\nRun 'tb --help' for the commands.\n"],
    [['box', 'drian', 'x'], "tb: unknown command 'box drian'. Did you mean 'box pause'?\nRun 'tb --help' for the commands.\n"],
  ] as const) {
    const r = await go([...argv])
    assert.deepEqual([r.code, r.out, r.err, r.ran], [2, '', err, 0], argv.join(' '))
  }
  const j = await go(['--json', 'reset'])
  assert.deepEqual([j.code, JSON.parse(j.out)], [2, { error: "unknown command 'reset'. Did you mean 'box reset --all'?" }])
  // a renamed name is never a command, nor in the help
  const h = await go(['--help'])
  assert.doesNotMatch(h.out, /drain|reset/)
})

test('standard parsing: flags, values, multiple, positionals, --, and our own errors', async () => {
  const ok = await run(['box', 'pause', 'devops2', '--for', '2h', '--reason=OS updates', '-t', 'a', '--tag', 'b'])
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.ctx.args, ['devops2'])
  assert.deepEqual(ok.ctx.values, { for: '2h', reason: 'OS updates', tag: ['a', 'b'] })
  // global flags before the path count, and stay with the command
  const g = await run(['--no-color', 'box', 'pause', 'x'])
  assert.equal(g.ctx.noColor, true)
  assert.deepEqual(g.ctx.args, ['x'])
  // --no-color after a command's own flags turns color off too (FORCE_COLOR and a TTY would turn it on)
  const late = await run(['box', 'pause', 'x', '--for', '2h', '--no-color'], { FORCE_COLOR: '1' }, true)
  assert.equal(late.ctx.noColor, true)
  assert.deepEqual(late.ctx.color, { out: false, err: false })
  assert.deepEqual((await run(['box', 'pause', 'x', '--for', '2h'], { FORCE_COLOR: '1' }, true)).ctx.color, { out: true, err: true })
  const bad = async (argv: string[]) => {
    const r = await run(argv)
    assert.equal(r.code, 2, argv.join(' '))
    assert.equal(r.ctx, undefined)
    return r.err
  }
  assert.equal(await bad(['box', 'pause', 'x', '--fro', '2h']), 'tb box pause: unknown option --fro. Did you mean --for?\n')
  assert.equal(await bad(['box', 'pause', 'x', '--for']), 'tb box pause: --for needs a value: <duration>\n')
  assert.equal(await bad(['box', 'pause', 'x', '--for', '--reason', 'y']), 'tb box pause: --for needs a value: <duration>\n')
  assert.equal(await bad(['box', 'pause']), 'tb box pause: missing <box>\n')
  assert.equal(await bad(['box', 'pause', 'x', 'y']), "tb box pause: unexpected argument 'y'\n")
  assert.equal(await bad(['status', '--json=1']), 'tb status: --json takes no value\n')
  assert.equal(await bad(['status', '--', 'x']), 'tb status: unexpected argument after --: x\n')
  assert.equal(await bad(['--cpus', '2']), "tb: unknown option --cpus\nRun 'tb --help' for the commands.\n")
  const p = parseStandard({ path: ['x'], group: 'g', summary: '', rest: true, args: [{ name: 'a', variadic: true }], handler }, ['a', '--', '-b', '--c'])
  assert.deepEqual(p, { values: {}, args: ['a'], rest: ['-b', '--c'] })
})

test('raw commands get argv as is (after the path, global flags before it first); help and --no-color are the kit\'s', async () => {
  const r = await run(['--json', 'run', 'unit', '-x', '--cpus', '2', '--', 'sh', '-c', 'echo --help'])
  assert.deepEqual(r.ctx.argv, ['--json', 'unit', '-x', '--cpus', '2', '--', 'sh', '-c', 'echo --help'])
  const n = await run(['run', 'unit', '--no-color', '--', 'a', '--no-color'])
  assert.deepEqual(n.ctx.argv, ['unit', '--', 'a', '--no-color'])
  assert.equal(n.ctx.noColor, true)
  // the words after the path stay arguments, even when they name a command
  assert.deepEqual((await run(['run', 'box', 'list', '--', 'x'])).ctx.argv, ['box', 'list', '--', 'x'])
})

test('--json errors: {"error"} on stdout, the text on stderr, the same exit code', async () => {
  const a = await run(['box', 'fail', '--json'])
  assert.equal(a.code, 1)
  assert.equal(a.out, '{"error":"no box x"}\n')
  assert.equal(a.err, 'tb box fail: no box x\n')
  const b = await run(['box', 'fail'])
  assert.equal(b.code, 1)
  assert.equal(b.out, '')
  const u = await run(['--json', 'stauts'])
  assert.equal(u.code, 2)
  assert.deepEqual(JSON.parse(u.out), { error: "unknown command 'stauts'. Did you mean 'status'?" })
  const f = await run(['box', 'pause', 'x', '--fro', '--json'])
  assert.equal(f.code, 2)
  assert.deepEqual(JSON.parse(f.out), { error: 'unknown option --fro. Did you mean --for?' })
})

test('color: help is styled on a TTY or with FORCE_COLOR; never with NO_COLOR, --no-color or --json; per stream', async () => {
  const esc = /\x1b\[/
  assert.match((await run(['--help'], {}, true)).out, esc)
  assert.match((await run(['--help'], { FORCE_COLOR: '1' })).out, esc)
  assert.doesNotMatch((await run(['--help'], { FORCE_COLOR: '1', NO_COLOR: '1' })).out, esc)
  assert.doesNotMatch((await run(['--help', '--no-color'], {}, true)).out, esc)
  assert.doesNotMatch((await run(['--help'], {}, false)).out, esc)
  const styled = (await run(['--help'], { FORCE_COLOR: '1' })).out
  assert.equal(styled.replace(/\x1b\[\d+m/g, ''), (await run(['--help'])).out, 'the same text, only styled')
  // each stream decides for itself
  const x = io({}, false)
  x.outTTY = true
  seen.length = 0
  await runCli(testApp(), ['status'], x)
  assert.deepEqual(seen[0].color, { out: true, err: false })
  assert.equal(seen[0].style('err', 'red', 'e'), 'e')
  assert.match(seen[0].style('out', 'red', 'e'), esc)
})
