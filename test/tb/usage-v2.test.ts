// test-broker-usage/2 (#60): the field names are the interface. These tests pin every object's key set, the meters,
// the provider config and the whereReason codes. A change here is a schema change: add fields, never rename.
import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RunsDb, type UsageShard } from '../../src/tb/runs-db.ts'
import { formatRuns, formatUsage, runView, usageReport, whereReason, type UsageReport } from '../../src/tb/usage.ts'
import { MachineConfigError, parseMachineConfig } from '../../src/tb/machine-config.ts'

const H = 3_600_000
const T0 = Date.UTC(2026, 11, 10, 0, 0, 0)
const keys = (o: object) => Object.keys(o).sort()

const config = () =>
  parseMachineConfig({
    boat: { hostId: 'devops1', startsReserve: 20 },
    ssh: { mode: 'on', hosts: [{ name: 'h1', host: 'h1', cpus: 4, memGb: 8, provider: 'vps1' }] },
    providers: {
      boat: { account: 'simple10', limits: [{ metric: 'starts', window: 'day', target: 1, cap: 2, overCap: 'refuse' }] },
      vps1: {
        account: 'acme',
        billing: { model: 'hourly', unit: 'hour', price: { amount: 0.5, currency: 'USD', per: 'unit' } },
        limits: [{ metric: 'busyHours', window: 'month', cap: 100 }],
      },
    },
  })

const shard = (o: Partial<UsageShard> & Pick<UsageShard, 'name' | 'box'>): UsageShard => ({
  size: 'large', slot: 0, how: 'reused', units: 4, memMb: 16000, secs: 1800, code: 0, started: true, ...o,
})

/** a day with a Boat run, an ssh run, a split run, a local fallback and an advised ask */
function fixture(): RunsDb {
  const db = new RunsDb(':memory:')
  db.plan({
    t: T0 + H, hoursLeft: 100, periodEnd: T0 + 20 * 24 * H, last24hHours: 4, startsUsed: 80, active: 2, walletHours: 50, planHours: 555.56,
    starts: { day: { used: 80, remaining: 120, limit: 200 }, hour: { used: 1, remaining: 59, limit: 60 }, minute: { used: 0, remaining: 12, limit: 12 } },
  })
  const ev = (t: number, box: string, size: string, state: string) => db.boxEvent({ t: T0 + t * H, box, size, state, repo: 'o/a' })
  ev(2, 'b1', 'large', 'resuming'); ev(2.1, 'b1', 'large', 'busy'); ev(3, 'b1', 'large', 'idle'); ev(3.5, 'b1', 'large', 'stopped')
  ev(4, 'b2', 'large', 'creating'); ev(4.1, 'b2', 'large', 'busy'); ev(4.5, 'b2', 'large', 'stopped')
  ev(4.6, 'b3', 'default', 'resuming'); ev(4.7, 'b3', 'default', 'stopped')
  ev(5, 'ssh-h1', 'ssh', 'busy'); ev(6, 'ssh-h1', 'ssh', 'idle')
  const run = (id: string, t: number, whereRan: 'boat' | 'ssh' | 'local' | 'advised', boatWhy: string | null, shards: UsageShard[] | null, exitCode: number | null) => {
    db.startRun({ id, repo: 'o/a', root: '/w/a', suite: 'test-all', shape: 'whole', argsN: 0, whereRan, boatWhy, startedAt: T0 + t * H, cpus: 8, shards: null })
    db.endRun(id, { endedAt: T0 + (t + 0.5) * H, exitCode, endedHow: whereRan === 'advised' ? 'advised' : 'done', cpuMin: 60, planHours: whereRan === 'boat' ? 1 : 0, ...(shards ? { shards } : {}) })
  }
  run('r1', 2.1, 'boat', null, [shard({ name: 'a', box: 'b1', log: { bytes: 10, lines: 1, phases: [], tests: { passed: 3, failed: 0, skipped: 0 }, failing: [], sources: [] } })], 0)
  run('r2', 5, 'ssh', null, [shard({ name: 'a', box: 'ssh-h1', size: 'ssh', how: 'ssh', kind: 'ssh', host: 'h1', units: 2 })], 0)
  run('r3', 4.1, 'boat', null, [shard({ name: 'a', box: 'b2' }), shard({ name: 'g', box: 'ssh-h1', size: 'ssh', how: 'ssh', kind: 'ssh', host: 'h1', units: 2, code: 1, waitSecs: 5 })], 1)
  run('r4', 7, 'local', 'Boat run r9 not started', null, 1)
  run('r5', 8, 'advised', null, null, null)
  db.setSteer('r5', true, { reasons: [{ check: 'sameTree', mode: 'advise', message: 'this tree already passed' }], advised: true, confirm: null, medianCpuMin: 30 })
  return db
}

const report = (o: { runs?: boolean } = {}): UsageReport => usageReport(fixture(), { days: 1, now: T0 + 10 * H, runs: o.runs ?? true, cfg: config(), brokerVersion: 'v9.9.9' })

test('usage v2: every object keeps its exact key set (the stable interface)', () => {
  const u = report()
  assert.deepEqual(keys(u), ['brokerVersion', 'checks', 'dayBoundary', 'days', 'from', 'generatedAt', 'machine', 'pools', 'providers', 'runs', 'schema', 'suites', 'to'])
  assert.equal(u.schema, 'test-broker-usage/2')
  assert.deepEqual([u.brokerVersion, u.machine, u.dayBoundary, u.from, u.to], ['v9.9.9', { id: 'devops1' }, 'UTC', '2026-12-10', '2026-12-10'])
  for (const p of u.providers) {
    assert.deepEqual(keys(p), ['account', 'at', 'billing', 'configured', 'details', 'funds', 'hosts', 'id', 'kind', 'meters'])
    assert.deepEqual(keys(p.billing), ['billsIdle', 'model', 'period', 'price', 'unit'])
    for (const f of p.funds) assert.deepEqual(keys(f), ['expiresAt', 'kind', 'left', 'total', 'unit'])
    for (const h of p.hosts) assert.deepEqual(keys(h), ['id'])
    for (const m of p.meters) {
      assert.deepEqual(keys(m), ['at', 'left', 'metric', 'policy', 'providerLimit', 'scope', 'source', 'state', 'unit', 'used', 'window'])
      assert.deepEqual(keys(m.window), ['end', 'rolling', 'size', 'start'])
      if (m.policy) assert.deepEqual(keys(m.policy), ['cap', 'enforced', 'overCap', 'reserve', 'target'])
    }
  }
  for (const d of u.days) {
    assert.deepEqual(keys(d), ['day', 'providers', 'repos', 'totals'])
    assert.deepEqual(keys(d.totals), ['busyHours', 'cost'])
    for (const c of d.totals.cost) assert.deepEqual(keys(c), ['amount', 'currency'])
    for (const p of d.providers) assert.deepEqual(keys(p), ['billedUnits', 'busyHours', 'cost', 'id', 'runs', 'shards', 'starts', 'upHours'])
    for (const r of d.repos) {
      assert.deepEqual(keys(r), ['cpuMin', 'failed', 'providers', 'repo', 'runs', 'where'])
      assert.deepEqual(keys(r.where), ['advised', 'local', 'remote'])
      for (const p of r.providers) assert.deepEqual(keys(p), ['billedUnits', 'busyHours', 'id', 'runs'])
    }
  }
  for (const s of u.suites) {
    assert.deepEqual(keys(s), ['heavy', 'medianCpuMin', 'providers', 'repo', 'runs', 'shape', 'suite', 'where'])
    for (const p of s.providers) assert.deepEqual(keys(p), ['billedUnits', 'id', 'runs'])
  }
  for (const c of u.checks) assert.deepEqual(keys(c), ['advised', 'confirmed', 'name', 'repo', 'wouldAdvise'])
  for (const p of u.pools) {
    assert.deepEqual(keys(p), ['day', 'earlyStops', 'earlyStopsThenStart', 'gaveUp', 'hours', 'notStartedAfterGiveUp', 'provider', 'starts', 'startsAvoided', 'waitMedianSec', 'waits'])
    assert.deepEqual(keys(p.hours), ['busy', 'earlyTail', 'gap', 'idleShare', 'starting', 'tail'])
  }
  assert.equal(u.runs!.length, 5)
  for (const r of u.runs!) {
    assert.deepEqual(keys(r), ['advised', 'argsN', 'branch', 'checks', 'confirm', 'cpuMin', 'cpus', 'endedAt', 'endedHow', 'exitCode', 'head', 'heavy', 'id', 'machine', 'providers', 'repo', 'secs', 'shape', 'shards', 'startedAt', 'suite', 'tree', 'where', 'whereMessage', 'whereReason', 'worktree'])
    for (const c of r.checks) assert.deepEqual(keys(c), ['message', 'mode', 'name'])
    for (const p of r.providers) assert.deepEqual(keys(p), ['billedUnits', 'busyHours', 'id', 'shards'])
    for (const s of r.shards) assert.deepEqual(keys(s), ['box', 'code', 'cpuMean', 'cpuP95', 'cpuSteal', 'host', 'how', 'log', 'memMb', 'name', 'peakRamMb', 'provider', 'rerun', 'secs', 'size', 'units', 'waitGaveUp', 'waitSecs'])
  }
  // without --runs: no runs key (the one documented exception)
  assert.equal('runs' in report({ runs: false }), false)
})

test('usage v2: no array is null, and every instant is ISO UTC', () => {
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`))
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`)
    else if (typeof v === 'string' && /At$|\.(start|end|at|expiresAt)$/.test(path)) assert.match(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, path)
  }
  const u = report()
  walk(u, '$')
  for (const r of u.runs!) assert.ok(Array.isArray(r.shards) && Array.isArray(r.checks) && Array.isArray(r.providers))
})

test('usage v2: runs say remote with their providers, a split run lists both, and a reason code', () => {
  const u = report()
  const by = Object.fromEntries(u.runs!.map((r) => [r.id, r]))
  assert.deepEqual([by.r1.where, by.r1.providers], ['remote', [{ id: 'boat', shards: 1, busyHours: 0.5, billedUnits: 1 }]])
  assert.deepEqual([by.r2.where, by.r2.providers.map((p) => [p.id, p.billedUnits])], ['remote', [['vps1', null]]])
  assert.deepEqual(by.r3.providers.map((p) => p.id), ['boat', 'vps1'], 'a split run lists each provider')
  assert.deepEqual(by.r3.shards.map((s) => [s.name, s.provider, s.host, s.box, s.code, s.waitSecs]), [['a', 'boat', 'b2', 'b2', 0, null], ['g', 'vps1', 'h1', 'ssh-h1', 1, 5]])
  assert.deepEqual([by.r4.where, by.r4.whereReason, by.r4.whereMessage], ['local', 'remoteNotStarted', 'Boat run r9 not started'])
  assert.deepEqual([by.r5.where, by.r5.whereReason, by.r5.whereMessage, by.r5.advised], ['advised', 'steered', 'this tree already passed', true])
  assert.deepEqual(by.r5.checks, [{ name: 'sameTree', mode: 'advise', message: 'this tree already passed' }])
  assert.equal(by.r1.machine, 'devops1')
  assert.match(formatRuns(u.runs!), /remote \(boat\+vps1\)/)
})

test('usage v2: whereReason codes from the recorded text', () => {
  assert.equal(whereReason('boat', null), null)
  assert.equal(whereReason('ssh', null), null)
  assert.equal(whereReason('advised', null), 'steered')
  assert.equal(whereReason('local', null), null)
  assert.equal(whereReason('local', 'suite runs local only'), 'suiteLocalOnly')
  assert.equal(whereReason('local', '--here'), 'remoteOff')
  // runs.db rows before v0.13.4 (#102)
  assert.equal(whereReason('local', '--no-boat'), 'remoteOff')
  // the texts of v0.13.0 (#69), and the old ones that runs.db rows of earlier versions hold
  assert.equal(whereReason('local', 'remote run 1234-ab not started'), 'remoteNotStarted')
  assert.equal(whereReason('local', 'Boat run 1234-ab not started'), 'remoteNotStarted')
  assert.equal(whereReason('local', 'no remote boxes are set up on this machine (Boat is off, no ssh hosts)'), 'remoteNotSetUp')
  assert.equal(whereReason('local', 'Boat is not set up on this machine'), 'remoteNotSetUp')
  assert.equal(whereReason('local', 'remote error: boom'), 'remoteError')
  assert.equal(whereReason('local', 'Boat error: boom'), 'remoteError')
  assert.equal(whereReason('local', 'peek: remote boxes not tried'), 'notTried')
  assert.equal(whereReason('local', 'peek: Boat not tried'), 'notTried')
  assert.equal(whereReason('local', 'Boat: no box now for shard a (2 unit(s)): busy'), 'remoteUnavailable')
})

test('usage v2: providers carry the account label, billing, funds and meters', () => {
  const u = report()
  const boat = u.providers.find((p) => p.id === 'boat')!
  const vps = u.providers.find((p) => p.id === 'vps1')!
  assert.deepEqual(u.providers.map((p) => [p.id, p.kind, p.account, p.configured]), [['boat', 'boat', 'simple10', true], ['vps1', 'ssh', 'acme', true]])
  assert.deepEqual(vps.hosts, [{ id: 'h1' }])
  assert.deepEqual(boat.billing, { model: 'plan', unit: 'planHour', billsIdle: true, period: { start: '2026-11-30T00:00:00.000Z', end: '2026-12-30T00:00:00.000Z' }, price: null })
  assert.deepEqual(vps.billing.price, { amount: 0.5, currency: 'USD', per: 'unit' })
  assert.deepEqual(boat.funds, [
    { kind: 'plan', unit: 'planHour', left: 100, total: 555.56, expiresAt: new Date(T0 + 20 * 24 * H).toISOString() },
    { kind: 'wallet', unit: 'planHour', left: 50, total: null, expiresAt: null },
  ])
  const m = (p: typeof boat, metric: string, scope: string, size: string, rolling = false) =>
    p.meters.find((x) => x.metric === metric && x.scope === scope && x.window.size === size && !!x.window.rolling === rolling)!
  // Boat's account starts: the snapshot's windows; the day keeps the reserve, which test-broker enforces
  assert.deepEqual([m(boat, 'starts', 'account', 'minute').left, m(boat, 'starts', 'account', 'hour').providerLimit], [12, 60])
  const day = m(boat, 'starts', 'account', 'day')
  assert.deepEqual([day.used, day.left, day.providerLimit, day.policy, day.state, day.source], [80, 120, 200, { target: null, cap: null, overCap: null, reserve: 20, enforced: true }, null, 'provider'])
  // this machine's starts today: b1, b2, b3 (3) over the configured cap of 2; the cap is reported, not enforced yet (#61)
  const mine = m(boat, 'starts', 'machine', 'day')
  assert.deepEqual([mine.used, mine.left, mine.state, mine.source, mine.policy], [3, 0, 'overCap', 'computed', { target: 1, cap: 2, overCap: 'refuse', reserve: null, enforced: false }])
  // the plan: used = total - left; the last 24 h from Boat
  const period = m(boat, 'billedUnits', 'account', 'period')
  assert.deepEqual([period.used, period.left, period.providerLimit], [455.56, 100, 555.56])
  assert.equal(m(boat, 'billedUnits', 'account', 'day', true).used, 4)
  // billed today on this machine: b1 up 1.5 h large (3), b2 0.5 h large (1), b3 0.1 h default (0.1); target from the plan
  const billed = m(boat, 'billedUnits', 'machine', 'day')
  assert.equal(billed.used, 4.1)
  assert.equal(billed.policy!.enforced, false, 'the budget check logs by default')
  assert.equal(m(boat, 'busyHours', 'machine', 'day').used, 1.3)
  // the ssh provider: busy hours, billed in hours at a price; a configured monthly cap
  assert.equal(m(vps, 'busyHours', 'machine', 'day').used, 1)
  const month = m(vps, 'busyHours', 'machine', 'month')
  assert.deepEqual([month.used, month.left, month.policy?.cap, month.policy?.overCap, month.state], [1, 99, 100, 'allow', 'ok'])
})

test('usage v2: days per provider and repo, with cost from a configured price', () => {
  const [d] = report().days
  assert.deepEqual(d.providers.map((p) => [p.id, p.runs, p.shards, p.busyHours, p.upHours, p.billedUnits, p.starts, p.cost]), [
    ['boat', 2, 2, 1.3, 2.1, 4.1, 3, null],
    ['vps1', 2, 2, 1, null, 1, null, { currency: 'USD', amount: 0.5 }],
  ])
  assert.deepEqual(d.totals, { busyHours: 2.3, cost: [{ currency: 'USD', amount: 0.5 }] })
  assert.deepEqual(d.repos[0].where, { remote: 3, local: 1, advised: 1 })
})

test('usage v2: a provider only in history is listed as not configured; --repo narrows days, not providers', () => {
  const db = fixture()
  const cfg = config()
  cfg.ssh.hosts = []
  cfg.providers = {}
  const u = usageReport(db, { days: 1, now: T0 + 10 * H, cfg, brokerVersion: null })
  assert.deepEqual(u.providers.map((p) => [p.id, p.configured, p.account]), [['boat', true, 'default'], ['h1', false, 'default']])
  const other = usageReport(db, { days: 1, now: T0 + 10 * H, cfg, repo: 'o/none', brokerVersion: null })
  assert.equal(other.days.length, 0)
  assert.equal(other.providers.length, 2)
  assert.match(formatUsage(u), /providers now:/)
})

test('runView: a v2 run with the default config', () => {
  const db = fixture()
  const v = runView(db.run('r2')!)
  assert.deepEqual([v.where, v.providers[0].id, v.shards[0].provider, v.machine.length > 0], ['remote', 'h1', 'h1', true])
})

test('machine config: providers, account labels, billing and limits', () => {
  const c = config()
  assert.equal(c.providers.boat.account, 'simple10')
  assert.equal(c.ssh.hosts[0].provider, 'vps1')
  assert.deepEqual(c.providers.vps1.limits, [{ metric: 'busyHours', window: 'month', target: null, cap: 100, overCap: 'allow' }])
  const bad = (doc: unknown, re: RegExp) => assert.throws(() => parseMachineConfig(doc), (e: Error) => e instanceof MachineConfigError && re.test(e.message))
  bad({ providers: { nope: {} } }, /providers\.nope: no such provider/)
  bad({ providers: { boat: { account: 'me@example.com' } } }, /account: .*no email/)
  bad({ providers: { boat: { limits: [{ metric: 'starts', window: 'day' }] } } }, /needs a target or a cap/)
  bad({ providers: { boat: { limits: [{ metric: 'starts', window: 'day', target: 5, cap: 2 }] } } }, /target: must not be more than cap/)
  bad({ providers: { boat: { limits: [{ metric: 'starts', window: 'day', target: 5, overCap: 'refuse' }] } } }, /overCap: needs a cap/)
  bad({ providers: { boat: { limits: [{ metric: 'starts', window: 'week', cap: 5 }] } } }, /window: must be one of/)
  bad({ providers: { boat: { limits: [{ metric: 'starts', window: 'day', cap: 5 }, { metric: 'starts', window: 'day', cap: 6 }] } } }, /starts per day is set twice/)
  bad({ providers: { boat: { billing: { price: { amount: 1, currency: 'usd', per: 'unit' } } } } }, /ISO 4217/)
  bad({ ssh: { hosts: [{ name: 'h', host: 'h', cpus: 2, memGb: 1, provider: 'boat' }] } }, /provider: .*not boat/)
  bad({ ssh: { hosts: [{ name: 'boat', host: 'h', cpus: 2, memGb: 1 }] } }, /host boat would be on the provider "boat"/)
  bad({ ssh: { hosts: [{ name: 'h', host: 'h', cpus: 2, memGb: 1 }] }, providers: { h: { billing: { unit: 'hour', billsIdle: true } } } }, /billsIdle: true with a unit is not supported/)
  assert.equal(parseMachineConfig({ ssh: { hosts: [{ name: 'boat', host: 'h', cpus: 2, memGb: 1, provider: 'vps' }] } }).ssh.hosts[0].provider, 'vps')
  // an ssh host's own name is its provider when it names none
  assert.equal(parseMachineConfig({ ssh: { hosts: [{ name: 'h2', host: 'h2', cpus: 2, memGb: 1 }] }, providers: { h2: { account: 'x' } } }).providers.h2.account, 'x')
})

test('usage v2: a billing period that ends on a month\'s 31st starts on the last day of the month before', () => {
  const db = new RunsDb(':memory:')
  db.plan({ t: Date.UTC(2027, 2, 10), hoursLeft: 10, periodEnd: Date.UTC(2027, 2, 31, 19), last24hHours: null, startsUsed: null, active: null })
  const u = usageReport(db, { days: 1, now: Date.UTC(2027, 2, 10, 1), cfg: config(), brokerVersion: null })
  assert.deepEqual(u.providers[0].billing.period, { start: '2027-02-28T19:00:00.000Z', end: '2027-03-31T19:00:00.000Z' })
  assert.equal(u.providers.find((p) => p.id === 'vps1')!.billing.period, null, 'an ssh provider states no period')
  // a start window Boat left out is no row
  assert.equal(u.providers[0].meters.filter((m) => m.metric === 'starts' && m.scope === 'account').length, 0)
})

test('usage v2: two repos busy back to back on one host each keep their own hours', () => {
  const db = new RunsDb(':memory:')
  db.boxEvent({ t: T0 + H, box: 'ssh-h1', size: 'ssh', state: 'busy', repo: 'o/a' })
  db.boxEvent({ t: T0 + 2 * H, box: 'ssh-h1', size: 'ssh', state: 'busy', repo: 'o/b' })
  db.boxEvent({ t: T0 + 3 * H, box: 'ssh-h1', size: 'ssh', state: 'idle', repo: 'o/b' })
  const u = usageReport(db, { days: 1, now: T0 + 4 * H, cfg: config(), brokerVersion: null })
  assert.deepEqual(u.days[0].repos.map((r) => [r.repo, r.providers[0].busyHours]), [['o/a', 1], ['o/b', 1]])
})

test('usage v2: a shard gives its CPU steal, and its first try when it ran again; null on rows without them', () => {
  const db = new RunsDb(':memory:')
  const run = (id: string, s: UsageShard) => {
    db.startRun({ id, repo: 'o/a', root: '/w/a', suite: 't', shape: 'whole', argsN: 0, whereRan: 'boat', boatWhy: null, startedAt: T0 + H, cpus: 4, shards: null })
    db.endRun(id, { endedAt: T0 + 2 * H, exitCode: 0, endedHow: 'done', cpuMin: 1, planHours: 0, shards: [s] })
  }
  run('old', shard({ name: 'a', box: 'b1' }))
  run('toSsh', shard({ name: 'a', box: 'ssh-h1', kind: 'ssh', host: 'h1', steal: 0, rerun: { box: 'b1', how: 'resumed', secs: 852, steal: 48.2, reason: 'box under CPU steal' } }))
  run('fromSsh', shard({ name: 'a', box: 'b1', rerun: { box: 'ssh-h1', how: 'reused', secs: null, reason: 'connection lost', kind: 'ssh', host: 'h1' } }))
  const got = Object.fromEntries(usageReport(db, { days: 1, now: T0 + 10 * H, runs: true, cfg: config(), brokerVersion: null }).runs!.map((r) => [r.id, r.shards[0]]))
  assert.deepEqual([got.old.cpuSteal, got.old.rerun], [null, null])
  assert.equal(got.toSsh.cpuSteal, 0, 'a measured 0 is not null')
  assert.deepEqual(got.toSsh.rerun, { box: 'b1', provider: 'boat', host: 'b1', how: 'resumed', secs: 852, cpuSteal: 48.2, reason: 'box under CPU steal' })
  assert.deepEqual(got.fromSsh.rerun, { box: 'ssh-h1', provider: 'vps1', host: 'h1', how: 'reused', secs: null, cpuSteal: null, reason: 'connection lost' })
})
