// .test-broker.json: `remote` (#68, spec §9), at the top level and in each suite. Its old name `boat` is gone since
// Release B (#69): a file that still has it fails with a message that names `remote`. The parsed RepoConfig keeps its
// field names (internal).
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmp } from '../harness.ts'
import { BOAT_KEY_REMOVED_IN, loadRepoConfig, parseRepoConfig, RepoConfigError } from '../../src/tb/repo-config.ts'

const top = { remoteScript: 'r.sh', passEnv: ['HUB_MODE'], infraExitCodes: [89, 90], ssh: false }
const shards = { shards: [{ name: 'a', size: 'large', args: ['x'] }], maxWaitSec: 30 }
const bad = (doc: unknown, re: RegExp) => assert.throws(() => parseRepoConfig(doc, '/r'), (e: Error) => e instanceof RepoConfigError && re.test(e.message), String(re))

test('remote: at the top level and in each suite; RepoConfig keeps its names', () => {
  const now = parseRepoConfig({ remote: top, suites: { s: { local: { cpus: 2 }, remote: shards }, l: { local: { cpus: 1 }, remote: false }, m: { local: { cpus: 1 } } } }, '/r')
  assert.equal(now.boat!.remoteScript, 'r.sh')
  assert.deepEqual(now.boat!.passEnv, ['HUB_MODE'])
  assert.deepEqual(now.boat!.infraExitCodes, [89, 90])
  assert.equal(now.boat!.ssh, false)
  assert.equal(now.suites.s.boat!.shards[0].size, 'large')
  assert.equal(now.suites.s.boat!.maxWaitSec, 30)
  assert.equal(now.suites.l.boat, null)
  assert.equal(now.suites.m.boat, null)
})

test('the example config uses remote and parses', () => {
  const doc = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'examples', '.test-broker.json'), 'utf8'))
  assert.ok('remote' in doc && !('boat' in doc))
  const c = parseRepoConfig(doc, '/r')
  assert.equal(c.boat!.remoteScript, '.test-broker/remote.sh')
  assert.equal(c.suites.e2e.boat!.shards.length, 2)
})

test('the old key boat (Release B, #69): at the top level or in a suite, a file with it fails with the rename message', () => {
  assert.equal(BOAT_KEY_REMOVED_IN, 'v0.12.0')
  const msg = (where: string) => new RegExp(`^${where.replace(/\./g, '\\.')}: "boat" is the old name of "remote" \\(test-broker v0\\.12\\.0\\): rename it$`)
  bad({ boat: top, suites: { s: { local: { cpus: 2 } } } }, msg('.test-broker.json'))
  // also with remote beside it, and before any other check of the object (an unknown key, a bad value)
  bad({ remote: top, boat: top, suites: { s: { local: { cpus: 2 } } } }, msg('.test-broker.json'))
  bad({ boat: { remoteScript: '../x' }, nope: 1, suites: { s: { local: { cpus: 2 } } } }, msg('.test-broker.json'))
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, boat: shards } } }, msg('.test-broker.json.suites.s'))
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, boat: false } } }, msg('.test-broker.json.suites.s'))
  bad({ suites: { s: { local: { cpus: 2 }, boat: shards } } }, msg('.test-broker.json.suites.s'))
  // loaded from a worktree: the message names the file's path
  const dir = tmp('tb-repo-cfg-')
  writeFileSync(join(dir, '.test-broker.json'), JSON.stringify({ boat: top, suites: { s: { local: { cpus: 2 } } } }))
  assert.throws(() => loadRepoConfig(dir), (e: Error) => e instanceof RepoConfigError && e.message === `${join(dir, '.test-broker.json')}: "boat" is the old name of "remote" (test-broker v0.12.0): rename it`)
})

test('remote: messages name the key', () => {
  bad({ remote: { remoteScript: '../x' }, suites: { s: { local: { cpus: 2 } } } }, /^\.test-broker\.json\.remote\.remoteScript: must be a path inside the repo$/)
  bad({ remote: { remoteScript: 'r.sh', passEnv: ['PATH'] }, suites: { s: { local: { cpus: 2 } } } }, /\.remote\.passEnv: PATH may not be passed/)
  bad({ remote: 'yes', suites: { s: { local: { cpus: 2 } } } }, /\.remote: must be an object with remoteScript/)
  bad({ remote: { remoteScript: 'r.sh', nope: 1 }, suites: { s: { local: { cpus: 2 } } } }, /\.remote: unknown key "nope"/)
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, remote: { shards: [] } } } }, /suites\.s\.remote\.shards: must be a non-empty list/)
  bad({ suites: { s: { local: { cpus: 2 }, remote: shards } } }, /suites\.s\.remote: needs the top-level remote/)
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, other: 1 } } }, /unknown key "other" \(allowed: local, remote, heavy, advice\)/)
  bad({ remote: top, other: 1, suites: { s: { local: { cpus: 2 } } } }, /^\.test-broker\.json: unknown key "other" \(allowed: remote, suites, advice\)$/)
})
