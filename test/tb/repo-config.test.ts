// .test-broker.json: `remote` (#68, spec §9) wherever `boat` is read; both in one object is an error; messages name
// the key the file used; the parsed RepoConfig keeps its field names.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseRepoConfig, RepoConfigError } from '../../src/tb/repo-config.ts'

const top = { remoteScript: 'r.sh', passEnv: ['HUB_MODE'], infraExitCodes: [89, 90], ssh: false }
const shards = { shards: [{ name: 'a', size: 'large', args: ['x'] }], maxWaitSec: 30 }
const bad = (doc: unknown, re: RegExp) => assert.throws(() => parseRepoConfig(doc, '/r'), (e: Error) => e instanceof RepoConfigError && re.test(e.message), String(re))

test('remote: the same config as boat, at the top level and in each suite; RepoConfig keeps its names', () => {
  const old = parseRepoConfig({ boat: top, suites: { s: { local: { cpus: 2 }, boat: shards }, l: { local: { cpus: 1 }, boat: false } } }, '/r')
  const now = parseRepoConfig({ remote: top, suites: { s: { local: { cpus: 2 }, remote: shards }, l: { local: { cpus: 1 }, remote: false } } }, '/r')
  assert.deepEqual(now, old)
  assert.equal(now.boat!.remoteScript, 'r.sh')
  assert.equal(now.suites.s.boat!.shards[0].size, 'large')
  assert.equal(now.suites.l.boat, null)
  // mixed: the new name at the top, the old one in a suite, and the other way
  assert.deepEqual(parseRepoConfig({ remote: top, suites: { s: { local: { cpus: 2 }, boat: shards }, l: { local: { cpus: 1 } } } }, '/r'), old)
  assert.deepEqual(parseRepoConfig({ boat: top, suites: { s: { local: { cpus: 2 }, remote: shards }, l: { local: { cpus: 1 } } } }, '/r'), old)
})

test('the example config uses remote and parses', () => {
  const doc = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'examples', '.test-broker.json'), 'utf8'))
  assert.ok('remote' in doc && !('boat' in doc))
  const c = parseRepoConfig(doc, '/r')
  assert.equal(c.boat!.remoteScript, '.test-broker/remote.sh')
  assert.equal(c.suites.e2e.boat!.shards.length, 2)
})

test('remote: both keys in one object are an error; messages name the key the file used', () => {
  bad({ remote: top, boat: top, suites: { s: { local: { cpus: 2 } } } }, /^\.test-broker\.json: set remote or boat, not both; boat is the old name$/)
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, remote: shards, boat: shards } } }, /^\.test-broker\.json\.suites\.s: set remote or boat, not both; boat is the old name$/)
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, remote: false, boat: false } } }, /suites\.s: set remote or boat, not both/)
  bad({ remote: { remoteScript: '../x' }, suites: { s: { local: { cpus: 2 } } } }, /^\.test-broker\.json\.remote\.remoteScript: must be a path inside the repo$/)
  bad({ boat: { remoteScript: '../x' }, suites: { s: { local: { cpus: 2 } } } }, /^\.test-broker\.json\.boat\.remoteScript: must be a path inside the repo$/)
  bad({ remote: { remoteScript: 'r.sh', passEnv: ['PATH'] }, suites: { s: { local: { cpus: 2 } } } }, /\.remote\.passEnv: PATH may not be passed/)
  bad({ remote: 'yes', suites: { s: { local: { cpus: 2 } } } }, /\.remote: must be an object with remoteScript/)
  bad({ remote: { remoteScript: 'r.sh', nope: 1 }, suites: { s: { local: { cpus: 2 } } } }, /\.remote: unknown key "nope"/)
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, remote: { shards: [] } } } }, /suites\.s\.remote\.shards: must be a non-empty list/)
  bad({ boat: top, suites: { s: { local: { cpus: 2 }, boat: { shards: [] } } } }, /suites\.s\.boat\.shards: must be a non-empty list/)
  bad({ suites: { s: { local: { cpus: 2 }, remote: shards } } }, /suites\.s\.remote: needs the top-level remote/)
  bad({ suites: { s: { local: { cpus: 2 }, boat: shards } } }, /suites\.s\.boat: needs the top-level boat/)
  bad({ remote: top, suites: { s: { local: { cpus: 2 }, other: 1 } } }, /unknown key "other" \(allowed: local, remote, boat, heavy, advice\)/)
})
