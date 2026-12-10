// Shell completion (#81): each script names every command of the table; the bash script completes commands, flags,
// choices, box names and suite names (through a fake test-broker on the PATH); zsh and fish parse when installed;
// `__complete box` asks the server briefly (a fake one), `__complete suite` reads this repo's .test-broker.json.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, COMMANDS } from '../../src/tb/cli.ts'
import { completable, completionScript, SHELLS } from '../../src/core/completion.ts'

const REPO = join(import.meta.dirname, '..', '..')
const BIN = join(REPO, 'bin', 'test-broker')

function cli(args: string[], o: { env?: Record<string, string>; cwd?: string } = {}): Promise<{ code: number; out: string; err: string; ms: number }> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const p = spawn(BIN, args, { cwd: o.cwd, env: { ...process.env, NO_COLOR: '1', ...o.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => resolve({ code: code ?? -1, out, err, ms: Date.now() - t0 }))
  })
}

const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0

test('each script names every command of the table (not the old names), and parses', () => {
  const cmds = COMMANDS.filter(completable)
  assert.ok(cmds.length >= 25, String(cmds.length))
  assert.ok(cmds.some((c) => c.path.join(' ') === 'completion') && cmds.some((c) => c.path.join(' ') === 'server install'))
  for (const shell of SHELLS) {
    const s = completionScript(app(), shell)
    // a command's key in the script's tables: bash ['box show']=, zsh 'box show' '…', fish case 'box show'
    const key = (p: string) => (shell === 'bash' ? `['${p}']=` : shell === 'zsh' ? `    '${p}' '` : `case '${p}'`)
    for (const c of cmds) assert.ok(s.includes(key(c.path.join(' '))), `${shell}: ${c.path.join(' ')}`)
    for (const c of COMMANDS.filter((x) => !completable(x))) assert.ok(!s.includes(key(c.path.join(' '))), `${shell}: not ${c.path.join(' ')}`)
    // every flag of every command
    for (const c of cmds) for (const f of (c.flags ?? []).filter((x) => !x.hidden)) assert.ok(s.includes(`--${f.name}`), `${shell}: ${c.path.join(' ')} --${f.name}`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'tb-compl-'))
  for (const [shell, sh] of [['bash', 'bash'], ['zsh', 'zsh'], ['fish', 'fish']] as const) {
    if (!has(sh)) continue
    const f = join(dir, `c.${shell}`)
    writeFileSync(f, completionScript(app(), shell))
    const r = spawnSync(sh, ['-n', f], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${shell} -n: ${r.stderr}`)
  }
})

test('the CLI prints each script; an unknown shell is exit 2', async () => {
  for (const shell of SHELLS) {
    const r = await cli(['completion', shell])
    assert.equal(r.code, 0, r.err)
    assert.equal(r.out, completionScript(app(), shell))
  }
  const r = await cli(['completion', 'tcsh'])
  assert.equal(r.code, 2)
  assert.match(r.err, /no completion for 'tcsh': give one of bash, zsh, fish/)
  assert.equal((await cli(['completion'])).code, 2)
})

test('bash: commands, subcommands, flags, a flag value, choices, help, box and suite names, files after --', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-compl-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  // the fake test-broker answers __complete only
  writeFileSync(join(bin, 'test-broker'), '#!/bin/sh\n[ "$1" = __complete ] && [ "$2" = box ] && printf "ssh-devops2\\ntbx-a\\n"\n[ "$1" = __complete ] && [ "$2" = suite ] && printf "unit\\ne2e\\n"\nexit 0\n')
  chmodSync(join(bin, 'test-broker'), 0o755)
  writeFileSync(join(dir, 'c.bash'), completionScript(app(), 'bash'))
  const cases: [string[], string][] = [
    [['bo'], 'box'],
    [['box', ''], 'list show pause resume reset probe add remove'],
    [['box', 'add', ''], 'ssh'],
    [['box', 'show', ''], 'ssh-devops2 tbx-a'],
    [['box', 'pause', '--for', '2h', 't'], 'tbx-a'],
    [['box', 'pause', 'x', '--r'], '--reason'],
    [['box', 'pause', '--for', ''], ''],
    [['box', 'pause', 'x', ''], ''],
    [['run', ''], 'unit e2e'],
    [['run', '--cpus', '2', 'e'], 'e2e'],
    [['ask', 'u'], 'unit'],
    [['run', 'unit', '--', 'x'], 'compopt -o default'],
    [['run', '--result-file', ''], 'compopt -o default'],
    [['help', 'box', 'p'], 'pause probe'],
    [['completion', ''], 'bash zsh fish'],
    [['server', 'in'], 'install'],
    [['server', 'install', '--'], '--web --force --dry-run --json --no-color --help'],
    [['--v'], '--version'],
    [['st'], 'status'],
  ]
  const script = [
    `source ${JSON.stringify(join(dir, 'c.bash'))}`,
    'compopt() { printf "compopt %s" "$*"; }',
    't() { COMP_WORDS=(test-broker "$@"); COMP_CWORD=$((${#COMP_WORDS[@]} - 1)); local o; o=$(_test_broker; printf "|%s" "${COMPREPLY[*]}"); echo "$o"; }',
    ...cases.map(([w]) => `t ${w.map((x) => `'${x}'`).join(' ')}`),
  ].join('\n')
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).trimEnd().split('\n')
  assert.equal(out.length, cases.length)
  cases.forEach(([w, want], i) => {
    const [opt, reply] = out[i].split('|')
    assert.equal(want.startsWith('compopt') ? opt : reply, want, `test-broker ${w.join(' ')}`)
  })
})

test('bash: a hostile box or suite name is a value, never code ($(…), backticks, globs, quotes)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-compl-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const pwned = join(dir, 'PWNED')
  const hostile = [`a$(touch ${pwned})b`, `a\`touch ${pwned}\`c`, 'a*', "a'q", 'b-other']
  writeFileSync(join(dir, 'values'), `${hostile.join('\n')}\n`)
  writeFileSync(join(bin, 'test-broker'), `#!/bin/sh\n[ "$1" = __complete ] && cat ${JSON.stringify(join(dir, 'values'))}\nexit 0\n`)
  chmodSync(join(bin, 'test-broker'), 0o755)
  writeFileSync(join(dir, 'c.bash'), completionScript(app(), 'bash'))
  const script = [
    `source ${JSON.stringify(join(dir, 'c.bash'))}`,
    `cd ${JSON.stringify(dir)}`,
    'for w in box run; do',
    '  if [ $w = box ]; then COMP_WORDS=(test-broker box show a); else COMP_WORDS=(test-broker run a); fi',
    '  COMP_CWORD=3; [ $w = run ] && COMP_CWORD=2',
    '  _test_broker',
    '  printf "%s\\n" "${COMPREPLY[@]}"',
    '  echo ---',
    'done',
  ].join('\n')
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
  const want = `${hostile.filter((v) => v.startsWith('a')).join('\n')}\n---\n`
  assert.equal(out, want + want, 'each value as it is, and only those that start with the word')
  assert.ok(!existsSync(pwned), 'nothing ran')
})

test('__complete: suite names from this repo; box names from a fast server; nothing (exit 0) when it is down or slow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-compl-'))
  const wt = join(root, 'repo')
  mkdirSync(wt)
  execFileSync('git', ['init', '-q', wt])
  writeFileSync(join(wt, '.test-broker.json'), JSON.stringify({ suites: { unit: { local: { cpus: 2 } }, lint: { local: { cpus: 1 } } } }))
  let r = await cli(['__complete', 'suite'], { cwd: wt })
  assert.deepEqual([r.code, r.out], [0, 'unit\nlint\n'])
  r = await cli(['__complete', 'suite'], { cwd: root })
  assert.deepEqual([r.code, r.out], [0, ''], 'no worktree: nothing')
  writeFileSync(join(wt, '.test-broker.json'), '{ nope')
  r = await cli(['__complete', 'suite'], { cwd: wt })
  assert.deepEqual([r.code, r.out, r.err], [0, '', ''], 'a bad config: nothing, quietly')
  const sock = join(root, 's.sock')
  const env = { TEST_BROKER_SOCKET: sock }
  r = await cli(['__complete', 'box'], { env })
  assert.deepEqual([r.code, r.out], [0, ''], 'no server: nothing')
  let answer = true
  const srv = createServer((c) => {
    c.on('error', () => {})
    c.on('data', () => {
      if (answer) c.write(`${JSON.stringify({ t: 'boxes', speed: {}, retiredToday: 0, boxes: [{ name: 'ssh-devops2' }, { name: 'tbx-h1-shared-large-ab12cd' }] })}\n`)
    })
  })
  await new Promise<void>((res) => srv.listen(sock, res))
  try {
    r = await cli(['__complete', 'box'], { env })
    assert.deepEqual([r.code, r.out], [0, 'ssh-devops2\ntbx-h1-shared-large-ab12cd\n'])
    answer = false
    r = await cli(['__complete', 'box'], { env })
    assert.deepEqual([r.code, r.out], [0, ''], 'a slow server: nothing')
    assert.ok(r.ms < 5000, `it gave up fast (${r.ms} ms)`)
    r = await cli(['__complete', 'other'], { env })
    assert.deepEqual([r.code, r.out], [0, ''])
  } finally {
    srv.close()
  }
})
