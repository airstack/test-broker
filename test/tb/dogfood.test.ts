// This repo runs its own tests through test-broker: .test-broker.json parses with the repo config rules; the full
// suite's remote shards cover every test file exactly once (scripts/test-files.sh, as .test-broker/remote.sh expands
// them); .test-broker/remote.sh works on a fake box (checkout, tree check, the release tag, node --test over the
// shard's files, the reserved exit codes); scripts/test.sh goes through test-broker or runs the direct command.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRepoConfig } from '../../src/tb/repo-config.ts'
import { adviceNamesSuite } from '../../src/tb/steer.ts'

const REPO = join(import.meta.dirname, '..', '..')
const REMOTE = join(REPO, '.test-broker', 'remote.sh')
const WRAPPER = join(REPO, 'scripts', 'test.sh')
const FILES = join(REPO, 'scripts', 'test-files.sh')
const cfg = () => parseRepoConfig(JSON.parse(readFileSync(join(REPO, '.test-broker.json'), 'utf8')), REPO)
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', env: gitEnv }).trim()
/** a fake command: logs `<name> <args> | <env vars named in show>` to log, then exits $<NAME>_RC (0) */
function fake(bin: string, name: string, log: string, show: string[], extra = '') {
  const vars = show.map((v) => `${v}=\${${v}-unset}`).join(' ')
  const rc = `${name.toUpperCase().replace(/-/g, '_')}_RC`
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${extra}\necho "${name} $* | ${vars}" >> ${JSON.stringify(log)}\nexit "\${${rc}:-0}"\n`)
  chmodSync(join(bin, name), 0o755)
}

test('.test-broker.json: test (heavy, 2 remote shards), test-file and typecheck here only; infra codes are remote.sh\'s; the advice does not send a refused run round again', () => {
  const c = cfg()
  assert.deepEqual(Object.keys(c.suites), ['test', 'test-file', 'typecheck'])
  assert.equal(c.suites.test.heavy, true)
  assert.deepEqual(c.suites.test.boat!.shards.map((s) => [s.name, s.units, s.args[0], s.passArgs]), [['boat-side', 1, 'files', false], ['rest', 2, 'files', false]])
  for (const s of ['test-file', 'typecheck']) assert.deepEqual([c.suites[s].boat, c.suites[s].heavy], [null, false], `${s} runs here only`)
  assert.equal(c.boat!.remoteScript, '.test-broker/remote.sh')
  assert.deepEqual(c.boat!.passEnv, ['TB_RELEASE_TAG'])
  const script = readFileSync(REMOTE, 'utf8')
  for (const code of c.boat!.infraExitCodes!) assert.match(script, new RegExp(`exit ${code}\\b`), `remote.sh exits ${code}`)
  assert.match(script, new RegExp(`INFRA_CODES=" ${c.boat!.infraExitCodes!.join(' ')} "`), 'remote.sh maps a test exit in the infra list to 1')
  assert.ok(c.advice)
  // only a heavy suite is ever advised against: its advice must not tell the caller to run it again
  for (const s of Object.keys(c.suites).filter((n) => c.suites[n].heavy)) assert.ok(!adviceNamesSuite(c.advice!, s), `the advice names ${s}`)
  assert.match(c.advice!, /`scripts\/test\.sh test-file <files>`/)
})

test('the remote shards of `test` cover every test file exactly once (the root tests are never in the broker)', () => {
  const want = globSync('test/**/*.test.ts', { cwd: REPO }).filter((f) => !f.startsWith('test/ci/docker-root/')).sort()
  assert.ok(want.length > 50, `${want.length} test files`)
  assert.ok(want.includes('test/tb/dogfood.test.ts'))
  const seen = new Map<string, string[]>()
  for (const s of cfg().suites.test.boat!.shards) {
    assert.equal(s.args[0], 'files', s.name)
    const files = execFileSync('bash', [FILES, ...s.args.slice(1)], { cwd: REPO, encoding: 'utf8' }).trim().split('\n')
    assert.ok(files.length > 0, s.name)
    for (const f of files) seen.set(f, [...(seen.get(f) ?? []), s.name])
  }
  const twice = [...seen].filter(([, v]) => v.length > 1).map(([f, v]) => `${f}: ${v.join(', ')}`)
  assert.deepEqual(twice, [], 'in more than one shard')
  assert.deepEqual([...seen.keys()].sort(), want)
})

test('scripts/test-files.sh: dirs, files and !exclusions; a spec that names nothing, or nothing left, exits 2', () => {
  const run = (...a: string[]) => spawnSync('bash', [FILES, ...a], { cwd: REPO, encoding: 'utf8' })
  let r = run('./test/core/', 'test/core/frames.test.ts', '!test/core/layout.test.ts')
  assert.equal(r.status, 0, r.stderr)
  const files = r.stdout.trim().split('\n')
  assert.ok(files.includes('test/core/frames.test.ts') && !files.includes('test/core/layout.test.ts'))
  assert.equal(new Set(files).size, files.length, 'each once')
  assert.deepEqual(files, [...files].sort())
  for (const a of [['test/nope'], ['test/core', '!test/nope'], ['test/core', '!test/core'], []]) {
    r = run(...a)
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stdout}`)
  }
})

test('the scripts: bash -n, executable; none of them is server code (server-tree.sh)', () => {
  for (const f of [REMOTE, WRAPPER, FILES]) {
    const r = spawnSync('bash', ['-n', f], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${f}: ${r.stderr}`)
    assert.ok(statSync(f).mode & 0o100, `${f} is executable`)
  }
  // the repo's own test setup is client-only: a change to it never restarts test-brokerd on install
  const served = execFileSync(join(REPO, 'scripts', 'server-tree.sh'), ['--files', REPO], { encoding: 'utf8' }).trim().split('\n')
  assert.deepEqual(served.filter((f) => /^(\.test-broker|scripts\/test(-files)?\.sh$)/.test(f)), [])
})

test('.test-broker/remote.sh on a fake box: bundle, tree check, the release tag, node --test over the shard\'s files with CIB_CPUS, no CIB_* for the tests, the exit codes', () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-dog-'))
  // the dev box's repo: a base commit tagged v1.2.3 (the box has the commit, not the tag), then the commit under test
  const dev = join(root, 'dev')
  mkdirSync(join(dev, 'scripts'), { recursive: true })
  mkdirSync(join(dev, 'test', 'a'), { recursive: true })
  mkdirSync(join(dev, 'test', 'b'), { recursive: true })
  git(root, 'init', '-q', '-b', 'main', dev)
  copyFileSync(FILES, join(dev, 'scripts', 'test-files.sh'))
  for (const f of ['test/a/x.test.ts', 'test/a/y.test.ts', 'test/b/z.test.ts', 'test/b/helper.ts']) writeFileSync(join(dev, f), '\n')
  git(dev, 'add', '-A')
  git(dev, 'commit', '-qm', 'base')
  const base = git(dev, 'rev-parse', 'HEAD')
  git(dev, 'tag', '-a', 'v1.2.3', '-m', 'v1.2.3')
  const home = join(root, 'home')
  const name = 'me__tb'
  mkdirSync(join(home, 'cib', 'repos'), { recursive: true })
  git(root, 'clone', '-q', '--no-tags', dev, join(home, 'cib', 'repos', name))
  writeFileSync(join(dev, 'test', 'a', 'x.test.ts'), 'under test\n')
  git(dev, 'commit', '-qam', 'change')
  const sha = git(dev, 'rev-parse', 'HEAD')
  git(dev, 'update-ref', 'refs/cib/snap', sha)
  const bundle = join(root, 'snapshot.bundle')
  git(dev, 'bundle', 'create', '-q', bundle, 'refs/cib/snap')
  const slot = join(home, 'cib', '0')
  mkdirSync(slot)
  copyFileSync(join(REPO, 'src', 'core', 'wrap', 'cib-wrap.sh'), join(slot, 'cib-wrap.sh'))
  copyFileSync(REMOTE, join(slot, 'remote.sh'))
  // a fake node: `node -v` prints $NODE_VER; else it logs its args, the env the tests would see, and the tag
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'node.log')
  fake(bin, 'node', log, ['CI', 'TEST_BROKER_CPUS', 'TB_RELEASE_TAG'], `[ "$1" = -v ] && { echo "\${NODE_VER:-v24.1.0}"; exit 0; }\necho "cib: $(env | grep -c '^CIB_') | x: $(cat test/a/x.test.ts) | tmp: $TMPDIR | describe: $(git describe --tags --match 'v*' --abbrev=0 2>&1)" >> ${JSON.stringify(log)}`)
  const env = { ...gitEnv, HOME: home, PATH: `${bin}:${process.env.PATH}`, CIB_REPO: 'me/tb', CIB_SHA: sha, CIB_SLOT: '0', CIB_BUNDLE: bundle, CIB_DIRTY: '0', CIB_MIN_FREE_GB: '0', CIB_SHM_DIR: join(root, 'shm') } as NodeJS.ProcessEnv
  delete env.TEST_BROKER_CPUS
  // run on a box, this test itself runs under a shard whose CIB_RUN its fake box must not see (the case below sets it)
  for (const k of Object.keys(env)) if (k.startsWith('CIB_') && !['CIB_REPO', 'CIB_SHA', 'CIB_SLOT', 'CIB_BUNDLE', 'CIB_DIRTY', 'CIB_MIN_FREE_GB', 'CIB_SHM_DIR'].includes(k)) delete env[k]
  const run = (args: string[], more: Record<string, string> = {}) => spawnSync('bash', [join(slot, 'remote.sh'), sha, ...args], { encoding: 'utf8', env: { ...env, ...more } })
  const lines = () => readFileSync(log, 'utf8').trim().split('\n')

  let r = run(['files', 'test/a', 'test/b', '!test/a/y.test.ts'], { CIB_CPUS: '3', TB_RELEASE_TAG: `v1.2.3 ${base}` })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /=== \[\d+s\] checkout [0-9a-f]{12}\n/)
  assert.match(r.stdout, new RegExp(`tag v1\\.2\\.3 added at ${base.slice(0, 12)}`))
  assert.match(r.stdout, /cib-wrap: tree verified: HEAD [0-9a-f]{12}/)
  assert.match(r.stdout, /=== \[\d+s\] node --test --test-concurrency=3 \(2 files: test\/a test\/b !test\/a\/y\.test\.ts\)/)
  assert.match(r.stdout, /=== \[\d+s\] done: mode files, exit 0/)
  let l = lines()
  assert.equal(l.length, 2)
  assert.match(l[0], /^cib: 0 \| x: under test \| tmp: .*\/shm\/cib-me__tb-0 \| describe: v1\.2\.3$/)
  // CIB_RUN stays for the tests (the wrapper's kill sweep finds what they started in their own sessions): one CIB_ var
  r = run(['files', 'test/a'], { CIB_RUN: 'run-token-1', TB_RELEASE_TAG: `v1.2.3 ${base}` })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(lines().at(-2)!, /^cib: 1 \|/)
  assert.equal(l[1], 'node --test --test-concurrency=3 test/a/x.test.ts test/b/z.test.ts | CI=1 TEST_BROKER_CPUS=unset TB_RELEASE_TAG=unset')

  // a reused slot: a leftover file goes; no CIB_CPUS: the box's nproc; the tag is there already; a bad tag value is said
  const wt = join(slot, name)
  writeFileSync(join(wt, 'leftover.txt'), 'x')
  r = run(['files', 'test/b'], { TB_RELEASE_TAG: 'main; rm -rf /' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(!existsSync(join(wt, 'leftover.txt')))
  assert.match(r.stdout, /TB_RELEASE_TAG is not "<v tag> <sha>": main; rm -rf \/ \(ignored\)/)
  const nproc = execFileSync('nproc', { encoding: 'utf8' }).trim()
  assert.match(lines().at(-1)!, new RegExp(`^node --test --test-concurrency=${nproc} test/b/z\\.test\\.ts \\|`))

  // the tests' failure is the exit code; test-broker's own codes and the infra codes become 1
  assert.equal(run(['files', 'test/a'], { NODE_RC: '1' }).status, 1)
  for (const rc of ['97', '98', '255', '89', '91', '96']) {
    r = run(['files', 'test/a'], { NODE_RC: rc })
    assert.equal(r.status, 1, `${rc}: ${r.stdout}`)
    assert.match(r.stdout, new RegExp(`the tests exited ${rc}, `))
  }
  assert.equal(run(['files', 'test/a'], { NODE_RC: '7' }).status, 7)
  // setup: the checkout only
  const before = lines().length
  r = run(['setup'])
  assert.equal(r.status, 0, r.stdout)
  assert.equal(lines().length, before, 'setup runs no tests')
  // a spec that names nothing, an unknown mode: 2 (the branch's fault, not the box's)
  r = run(['files', 'test/nope'])
  assert.equal(r.status, 2, r.stdout)
  assert.match(r.stdout, /the specs name no test file: test\/nope/)
  r = run(['nope'])
  assert.equal(r.status, 2)
  assert.match(r.stdout, /unknown mode: nope/)
  // the box's faults: no clone 90, an old node 89
  r = run(['files', 'test/a'], { HOME: join(root, 'empty') })
  assert.equal(r.status, 90, r.stdout)
  r = run(['files', 'test/a'], { NODE_VER: 'v22.9.0' })
  assert.equal(r.status, 89, r.stdout)
  assert.match(r.stdout, /node 24 or later must be on the PATH \(found: v22\.9\.0\)/)
  l = lines()
  assert.equal(l.length, before, 'nothing ran after a fault')
})

test('scripts/test.sh: test-broker run with the direct command after --; the direct command with TEST_BROKER_CPUS (default 4); CI and TEST_BROKER_OFF go direct', () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-dogw-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const log = join(root, 'calls.log')
  fake(bin, 'node', log, ['TEST_BROKER_CPUS'])
  fake(bin, 'test-broker', log, ['TB_RELEASE_TAG'])
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` } as NodeJS.ProcessEnv
  for (const k of ['CI', 'TEST_BROKER_OFF', 'TEST_BROKER_CPUS', 'TB_RELEASE_TAG']) delete env[k]
  const run = (args: string[], more: Record<string, string> = {}) => spawnSync('bash', [WRAPPER, ...args], { cwd: REPO, encoding: 'utf8', env: { ...env, ...more } })
  const last = () => readFileSync(log, 'utf8').trim().split('\n').at(-1)!

  let r = run(['test'])
  assert.equal(r.status, 0, r.stderr)
  const tag = spawnSync('git', ['-C', REPO, 'describe', '--tags', '--match', 'v*', '--abbrev=0', 'HEAD'], { encoding: 'utf8' })
  const tagEnv = tag.status === 0 ? `${tag.stdout.trim()} ${git(REPO, 'rev-parse', `${tag.stdout.trim()}^{commit}`)}` : 'unset'
  assert.equal(last(), `test-broker run test -- ${WRAPPER} --direct test | TB_RELEASE_TAG=${tagEnv}`)
  r = run(['test-file', 'test/tb/eta.test.ts', 'test/tb/warm.test.ts'], { TEST_BROKER_RC: '75' })
  assert.equal(r.status, 75, 'the broker\'s answer is the exit code')
  assert.equal(last(), `test-broker run test-file test/tb/eta.test.ts test/tb/warm.test.ts -- ${WRAPPER} --direct test-file test/tb/eta.test.ts test/tb/warm.test.ts | TB_RELEASE_TAG=unset`)
  r = run(['typecheck'])
  assert.equal(last(), `test-broker run typecheck -- ${WRAPPER} --direct typecheck | TB_RELEASE_TAG=unset`)

  // the direct command (as test-broker runs it here, or with CI / TEST_BROKER_OFF)
  r = run(['--direct', 'test'], { TEST_BROKER_CPUS: '3' })
  assert.equal(r.status, 0, r.stderr)
  // the lease's TEST_BROKER_CPUS sets the worker count, and the tests do not inherit it
  assert.equal(last(), 'node --test --test-concurrency=3 test/**/*.test.ts | TEST_BROKER_CPUS=unset')
  r = run(['test'], { CI: '1', NODE_RC: '1' })
  assert.equal(r.status, 1)
  assert.equal(last(), 'node --test --test-concurrency=4 test/**/*.test.ts | TEST_BROKER_CPUS=unset')
  r = run(['test-file', 'test/tb/eta.test.ts'], { TEST_BROKER_OFF: '1', TEST_BROKER_CPUS: 'x' })
  assert.equal(last(), 'node --test --test-concurrency=4 test/tb/eta.test.ts | TEST_BROKER_CPUS=unset')

  // bad calls: 2, nothing run
  const n = readFileSync(log, 'utf8').split('\n').length
  for (const a of [[], ['nope'], ['test', 'test/tb/eta.test.ts'], ['test-file'], ['typecheck', 'x'], ['test-file', '--test-name-pattern=foo']]) assert.equal(run(a).status, 2, a.join(' '))
  assert.equal(readFileSync(log, 'utf8').split('\n').length, n)
})
