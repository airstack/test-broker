// The artifacts tar command the Boat and ssh executors run on a reused slot: it must never hand back an earlier job's
// tarball.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { remoteCommand, artifactsCommand } from '../../src/core/boat-commands.ts'
import { tmp } from '../harness.ts'

function slot() {
  const home = tmp('cib-art-')
  const wt = join(home, 'cib', '0', 'me__app')
  mkdirSync(wt, { recursive: true })
  const tgz = join(home, 'cib', '0', 'artifacts.tgz')
  writeFileSync(tgz, 'an earlier job\n')
  const run = () => spawnSync('bash', ['-c', artifactsCommand(0, 'me/app', ['out', 'logs'])], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  return { home, wt, tgz, run }
}

test('no artifact path exists: exit 3, and an earlier job\'s tarball is removed, not left for download', () => {
  const s = slot()
  const r = s.run()
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.equal(existsSync(s.tgz), false)
})

test('no worktree: exit 3, and the earlier tarball is gone too', () => {
  const s = slot()
  spawnSync('rm', ['-rf', s.wt])
  assert.equal(s.run().status, 3)
  assert.equal(existsSync(s.tgz), false)
})

test('artifacts exist: a fresh tarball of only those paths, its size printed', () => {
  const s = slot()
  mkdirSync(join(s.wt, 'out'))
  writeFileSync(join(s.wt, 'out', 'a.txt'), 'new\n')
  const r = s.run()
  assert.equal(r.status, 0, r.stderr)
  const list = spawnSync('tar', ['tzf', s.tgz], { encoding: 'utf8' }).stdout
  assert.match(list, /^out\/a\.txt$/m)
  assert.match(r.stdout.trim(), /^\d+$/)
})

test('remoteCommand: Boat runs turn fsync off (CIB_NOFSYNC=1, ); ssh runs do not', () => {
  const o = { slot: 0, repo: 'o/r', sha: 'abc', base: null, bundle: false, args: ['test'] }
  assert.match(remoteCommand(o), /\bCIB_NOFSYNC=0 bash/)
  const c = remoteCommand({ ...o, noFsync: true })
  assert.match(c, /\bCIB_NOFSYNC=1 bash "\$HOME\/cib\/0\/cib-wrap\.sh" 'abc' 'test'$/)
})

test('remoteCommand: a share with an empty cpuset (not pinned) sends no CIB_CPUSET; a pinned one does', () => {
  const o = { slot: 2, repo: 'o/r', sha: 'abc', base: null, bundle: false, args: ['test'] }
  const pinned = remoteCommand({ ...o, share: { units: 2, cpus: 4, cpuset: '4-7', memMb: 5120 } })
  assert.match(pinned, /\bCIB_UNITS=2 CIB_CPUS=4 CIB_CPUSET='4-7' CIB_MEM_MB=5120\b/)
  const free = remoteCommand({ ...o, share: { units: 2, cpus: 4, cpuset: '', memMb: 5120 } })
  assert.match(free, /\bCIB_UNITS=2 CIB_CPUS=4 CIB_MEM_MB=5120\b/)
  assert.doesNotMatch(free, /CIB_CPUSET/)
})

test('remoteCommand: CIB_DIRTY only when the caller knows (test-broker), so ci-broker scripts keep their bundle rule', () => {
  const o = { slot: 0, repo: 'o/r', sha: 'abc', base: 'b', bundle: true, args: ['test'] }
  assert.doesNotMatch(remoteCommand(o), /CIB_DIRTY/)
  assert.match(remoteCommand({ ...o, dirty: false }), /\bCIB_DIRTY=0\b/)
  assert.match(remoteCommand({ ...o, dirty: true }), /\bCIB_DIRTY=1\b/)
})

test('remoteCommand: passed env vars come first, quoted; a CIB_ name or a bad name is refused (#8)', () => {
  const o = { slot: 0, repo: 'o/r', sha: 'abc', base: null, bundle: false, args: ['test'] }
  const c = remoteCommand({ ...o, env: { HUB_MODE: "sharded'; rm -rf /", EMPTY: '' } })
  assert.match(c, /^HUB_MODE='sharded'\\''; rm -rf \/' EMPTY='' /)
  const r = spawnSync('bash', ['-c', `${c.replace(/ bash "\$HOME.*$/, '')} bash -c 'printf %s "$HUB_MODE"'`], { encoding: 'utf8' })
  assert.equal(r.stdout, "sharded'; rm -rf /")
  assert.throws(() => remoteCommand({ ...o, env: { CIB_SHA: 'x' } }), /CIB_SHA/)
  assert.throws(() => remoteCommand({ ...o, env: { 'A;B': 'x' } }), /A;B/)
})
