// The examples the getting-started guide points at (#80): examples/.test-broker.json parses with the repo config
// rules and lists the remote script's infra codes; examples/remote.sh passes `bash -n`, is executable, and works: on a
// fake box (a temp HOME with the seeded clone, the run's bundle, the real wrapper next to it and a fake npm) it checks
// out the commit, verifies the tree, installs, runs the shard's mode with its args, and exits with the tests' code.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRepoConfig } from '../../src/tb/repo-config.ts'

const REPO = join(import.meta.dirname, '..', '..')
const EX = join(REPO, 'examples')
const SCRIPT = join(EX, 'remote.sh')

test('examples/.test-broker.json parses: a local-only suite, one remote shard, two shards with passArgs; its infra codes are the script\'s', () => {
  const cfg = parseRepoConfig(JSON.parse(readFileSync(join(EX, '.test-broker.json'), 'utf8')), '/repo')
  assert.deepEqual(Object.keys(cfg.suites), ['lint', 'unit', 'e2e'])
  assert.equal(cfg.suites.lint.boat, null, 'lint runs here only')
  assert.equal(cfg.suites.unit.boat!.shards.length, 1)
  assert.deepEqual(cfg.suites.e2e.boat!.shards.map((s) => [s.name, s.args, s.passArgs]), [['e2e-1', ['e2e', '--shard=1/2'], true], ['e2e-2', ['e2e', '--shard=2/2'], true]])
  assert.equal(cfg.boat!.remoteScript, '.test-broker/remote.sh')
  const script = readFileSync(SCRIPT, 'utf8')
  for (const c of cfg.boat!.infraExitCodes!) assert.match(script, new RegExp(`exit ${c}\\b`), `remote.sh exits ${c}`)
  assert.ok(!cfg.boat!.infraExitCodes!.includes(93), 'a failed install is not infra: a branch can cause it')
  // every mode a shard names is one the script runs
  for (const s of Object.values(cfg.suites)) for (const sh of s.boat?.shards ?? []) assert.match(script, new RegExp(`^  ${sh.args[0]}\\) `, 'm'))
})

test('examples/remote.sh: bash -n, executable', () => {
  const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(statSync(SCRIPT).mode & 0o100, 'executable')
})

test('examples/remote.sh works on a fake box: bundle, worktree, tree check, npm ci, the mode with its args, the exit code', () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-ex-'))
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()
  // the dev box's repo: a base commit (on the box already, as the seed leaves it) and the commit under test
  const dev = join(root, 'dev')
  mkdirSync(dev)
  git(dev, 'init', '-q', '-b', 'main')
  writeFileSync(join(dev, 'package.json'), '{"name":"app"}\n')
  writeFileSync(join(dev, '.gitignore'), 'node_modules/\ntest-results/\n')
  writeFileSync(join(dev, 'a.txt'), 'base\n')
  git(dev, 'add', '-A')
  git(dev, 'commit', '-qm', 'base')
  const home = join(root, 'home')
  const name = 'me__app'
  mkdirSync(join(home, 'cib', 'repos'), { recursive: true })
  git(root, 'clone', '-q', dev, join(home, 'cib', 'repos', name))
  writeFileSync(join(dev, 'a.txt'), 'under test\n')
  git(dev, 'commit', '-qam', 'change')
  const sha = git(dev, 'rev-parse', 'HEAD')
  git(dev, 'update-ref', 'refs/cib/snap', sha)
  const bundle = join(root, 'snapshot.bundle')
  git(dev, 'bundle', 'create', '-q', bundle, 'refs/cib/snap')
  // the slot dir as test-broker fills it: the wrapper and the script
  const slot = join(home, 'cib', '0')
  mkdirSync(slot)
  copyFileSync(join(REPO, 'src', 'core', 'wrap', 'cib-wrap.sh'), join(slot, 'cib-wrap.sh'))
  copyFileSync(SCRIPT, join(slot, 'remote.sh'))
  // a fake npm: logs its args and the checkout's a.txt; `npm test` exits $NPM_RC
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'npm.log')
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env bash\necho "npm $* | $(cat a.txt) | tmp=$TMPDIR | cpus=$CPUS | tbcpus=\${TEST_BROKER_CPUS:-unset}" >> ${JSON.stringify(log)}\n[ "$1" = test ] && exit "\${NPM_RC:-0}"\nexit 0\n`)
  chmodSync(join(bin, 'npm'), 0o755)
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CIB_REPO: 'me/app', CIB_SHA: sha, CIB_SLOT: '0', CIB_BUNDLE: bundle, CIB_DIRTY: '1', CIB_MIN_FREE_GB: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } as NodeJS.ProcessEnv
  // a box never has it (this test may itself run under test-broker run)
  delete env.TEST_BROKER_CPUS
  const run = (args: string[], more: Record<string, string> = {}) => spawnSync('bash', [join(slot, 'remote.sh'), sha, ...args], { encoding: 'utf8', env: { ...env, ...more } })
  let r = run(['unit', '--grep', 'x y'], { CIB_CPUS: '3' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /=== \[\d+s\] checkout [0-9a-f]{12} \(uncommitted changes\)/)
  assert.match(r.stdout, /cib-wrap: tree verified: HEAD [0-9a-f]{12}/)
  assert.match(r.stdout, /=== \[\d+s\] done: mode unit, exit 0/)
  const wt = join(slot, name)
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'under test\n')
  let calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(calls.length, 2)
  assert.match(calls[0], /^npm ci --no-audit --no-fund \| under test \| tmp=.*cib-me__app-0 \| cpus=3 \| tbcpus=unset$/)
  assert.match(calls[1], /^npm run test:unit -- --grep x y \| under test/)
  // again in the same slot (a reused box): the tests' failure is the exit code; a leftover file is gone
  writeFileSync(join(wt, 'leftover.txt'), 'x')
  mkdirSync(join(wt, 'test-results'))
  r = run(['test'], { NPM_RC: '3' })
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.ok(!existsSync(join(wt, 'leftover.txt')) && !existsSync(join(wt, 'test-results')))
  calls = readFileSync(log, 'utf8').trim().split('\n')
  assert.match(calls[calls.length - 1], /^npm test -- \| under test/)
  // no CIB_CPUS (a Boat box without packing): CPUS is the box's nproc
  const nproc = execFileSync('nproc', { encoding: 'utf8' }).trim()
  assert.match(calls[calls.length - 1], new RegExp(`\\| cpus=${nproc} \\| tbcpus=unset$`))
  // a test exit test-broker keeps for itself (97, 98, 255) becomes 1
  for (const rc of ['97', '98', '255']) {
    r = run(['test'], { NPM_RC: rc })
    assert.equal(r.status, 1, `${rc}: ${r.stdout}`)
    assert.match(r.stdout, new RegExp(`the tests exited ${rc}, a code test-broker keeps for itself: exit 1 instead`))
  }
  // a box with no clone: infra exit 90; no node: 89; an unknown mode: 2
  r = run(['test'], { HOME: join(root, 'empty') })
  assert.equal(r.status, 90, r.stdout)
  assert.match(r.stdout, /no clone at/)
  r = run(['nope'])
  assert.equal(r.status, 2)
  assert.match(r.stdout, /unknown mode: nope/)
  const nonode = join(root, 'nonode')
  mkdirSync(nonode)
  for (const t of ['bash', 'git', 'df', 'awk', 'date', 'mkdir', 'cat', 'dirname', 'flock', 'stat', 'sort', 'basename']) {
    const p = execFileSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).trim()
    execFileSync('ln', ['-s', p, join(nonode, t)])
  }
  r = run(['test'], { PATH: nonode })
  assert.equal(r.status, 89, r.stdout + r.stderr)
})
