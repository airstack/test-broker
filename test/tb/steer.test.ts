import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RunsDb, RUNS_VERSION } from '../../src/tb/runs-db.ts'
import { argsKey } from '../../src/tb/eta.ts'
import { adviceNamesSuite, checkMode, heavyClass, judge, pickAdvice } from '../../src/tb/steer.ts'
import { Broker, worktreeTree } from '../../src/tb/broker.ts'
import { MACHINE_DEFAULTS, MachineConfigError, parseMachineConfig, type SteerConfig } from '../../src/tb/machine-config.ts'
import { parseRepoConfig, RepoConfigError } from '../../src/tb/repo-config.ts'
import { makeOrigin, tmp } from '../harness.ts'

const H = 3_600_000
const T0 = Date.UTC(2026, 10, 19, 0, 0, 0)
const cfgOf = (p: Partial<SteerConfig> = {}): SteerConfig => ({ ...structuredClone(MACHINE_DEFAULTS.steer), mode: 'advise', ...p })
const suiteOf = (heavy: boolean | null = null) => ({ name: 'test-all', local: { cpus: 2, minCpus: 1, memGb: 0, locks: [] }, boat: null, heavy })

/** a finished run */
function run(db: RunsDb, id: string, o: { repo?: string; root?: string; suite?: string; shape?: 'whole' | 'narrowed'; at: number; cpuMin: number; exit?: number; head?: string; tree?: string; heavy?: boolean; argsKey?: string | null; argsN?: number; whereRan?: 'boat' | 'local' | 'advised'; endedHow?: string }) {
  db.startRun({ id, repo: o.repo ?? 'o/a', root: o.root ?? '/w1', suite: o.suite ?? 'test-all', shape: o.shape ?? 'whole', argsN: o.argsN ?? 0, whereRan: o.whereRan ?? 'boat', boatWhy: null, startedAt: o.at, cpus: 8, shards: null, argsKey: o.argsKey === undefined ? '-' : o.argsKey })
  db.endRun(id, { endedAt: o.at + 60_000, exitCode: o.exit ?? 0, endedHow: o.endedHow ?? 'done', cpuMin: o.cpuMin, planHours: 0.5 })
  if (o.head || o.tree) db.setGit(id, { head: o.head ?? null, tree: o.tree ?? null })
  if (o.heavy != null) db.setSteer(id, o.heavy, null)
}

test('the heavy class is learned from the key\'s median cost; a hand override wins; a new key is not heavy', () => {
  const db = new RunsDb(':memory:')
  const c = cfgOf({ heavyCpuMin: 15 })
  assert.equal(heavyClass(db, c, { repo: 'o/a', suite: suiteOf(), shape: 'whole' }).heavy, false)
  run(db, 'r1', { at: T0, cpuMin: 40 })
  run(db, 'r2', { at: T0 + 1, cpuMin: 5 })
  run(db, 'r3', { at: T0 + 2, cpuMin: 30 })
  assert.deepEqual(heavyClass(db, c, { repo: 'o/a', suite: suiteOf(), shape: 'whole' }), { heavy: true, medianCpuMin: 30 })
  // narrowed runs of the same suite are their own key
  assert.equal(heavyClass(db, c, { repo: 'o/a', suite: suiteOf(), shape: 'narrowed' }).heavy, false)
  assert.equal(heavyClass(db, c, { repo: 'o/a', suite: suiteOf(false), shape: 'whole' }).heavy, false)
})

test('check modes: off beats all, log caps advise, a per-check mode applies under advise', () => {
  assert.equal(checkMode(cfgOf({ mode: 'off', checks: { sameTree: 'advise' } }), 'sameTree'), 'off')
  assert.equal(checkMode(cfgOf({ mode: 'log', checks: { sameTree: 'advise' } }), 'sameTree'), 'log')
  assert.equal(checkMode(cfgOf({ mode: 'advise', checks: { budget: 'log' } }), 'budget'), 'log')
  // perWorktree is log only, even when configured to advise
  assert.equal(checkMode(cfgOf({ mode: 'advise' }), 'perWorktree'), 'log')
  assert.equal(checkMode(cfgOf({ mode: 'advise', checks: { perWorktree: 'advise' } }), 'perWorktree'), 'log')
  // sameCode logs unless set to advise by name
  assert.equal(checkMode(cfgOf({ mode: 'advise' }), 'sameCode'), 'log')
  assert.equal(checkMode(cfgOf({ mode: 'advise', checks: { sameCode: 'advise' } }), 'sameCode'), 'advise')
  assert.equal(checkMode(cfgOf({ mode: 'log', checks: { sameCode: 'advise' } }), 'sameCode'), 'log')
  assert.equal(checkMode(cfgOf({ mode: 'off' }), 'sameCode'), 'off')
})

test('same tree: a heavy run of code that already passed is advised; another tree, or an old pass, is not', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'r1', { at: T0, cpuMin: 40, head: 'h1', tree: 't1' })
  const q = { repo: 'o/a', root: '/w2', suite: suiteOf(), shape: 'whole' as const, argsKey: '-', head: 'h1', now: T0 + H }
  const v = await judge(db, cfgOf(), q, async () => 't1')
  assert.equal(v.advised, true)
  assert.deepEqual(v.reasons.map((r) => r.check), ['sameTree'])
  assert.match(v.reasons[0].message, /already passed `test-all`.*r1.*from \/w1/)
  assert.equal((await judge(db, cfgOf(), q, async () => 't2')).reasons.length, 0)
  assert.equal((await judge(db, cfgOf({ sameTreeHours: 0.5 }), q, async () => 't1')).reasons.length, 0)
  // log mode: the same reason, recorded, not advised
  const l = await judge(db, cfgOf({ mode: 'log' }), q, async () => 't1')
  assert.equal(l.advised, false)
  assert.equal(l.reasons[0].mode, 'log')
  // a reason runs it anyway; a too-short one does not
  assert.equal((await judge(db, cfgOf(), { ...q, confirm: 'ok' }, async () => 't1')).advised, true)
  const c = await judge(db, cfgOf(), { ...q, confirm: 'the runner changed; verify on the merged head' }, async () => 't1')
  assert.equal(c.advised, false)
  assert.equal(c.confirm, 'the runner changed; verify on the merged head')
})

test('per worktree: the Nth heavy run in an hour from one worktree is logged (never advised)', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'r1', { at: T0, cpuMin: 40, heavy: true, root: '/w1' })
  run(db, 'r2', { at: T0 + 10 * 60_000, cpuMin: 40, heavy: true, root: '/w1' })
  const q = { repo: 'o/a', root: '/w1', suite: suiteOf(), shape: 'whole' as const, argsKey: '-', head: null, now: T0 + 30 * 60_000 }
  const v = await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), q, async () => null)
  assert.deepEqual(v.reasons.map((r) => r.check), ['perWorktree'])
  assert.equal((await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), { ...q, root: '/w9' }, async () => null)).reasons.length, 0)
  // log only: recorded, never advised, also when configured to advise
  const a = await judge(db, cfgOf({ heavyPerWorktreePerHour: 2, checks: { perWorktree: 'advise' } }), q, async () => null)
  assert.equal(a.reasons[0].mode, 'log')
  assert.equal(a.advised, false)
})

const sameCodeCfg = (p: Partial<SteerConfig> = {}) => cfgOf({ checks: { sameCode: 'advise' }, ...p })
const askOf = (p: Record<string, unknown> = {}) => ({ repo: 'o/a', root: '/w1', suite: suiteOf(), shape: 'whole' as 'whole' | 'narrowed', argsKey: '-', head: 'h1', now: T0 + 30 * 60_000, ...p })

test('same code: a fix loop (a new tree each run) is never caught', async () => {
  const db = new RunsDb(':memory:')
  for (let i = 1; i <= 4; i++) run(db, `r${i}`, { at: T0 + i * 60_000, cpuMin: 40, exit: 1, head: 'h1', tree: `t${i}` })
  const v = await judge(db, sameCodeCfg(), askOf(), async () => 't5')
  assert.equal(v.reasons.length, 0)
  assert.equal(v.advised, false)
})

test('same code: the third run of the same failing tree within the hour is advised, with the earlier runs', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'r1', { at: T0, cpuMin: 40, exit: 1, head: 'h1', tree: 't1' })
  run(db, 'r2', { at: T0 + 10 * 60_000, cpuMin: 40, exit: 1, head: 'h1', tree: 't1', whereRan: 'local' })
  const v = await judge(db, sameCodeCfg(), askOf(), async () => 't1')
  assert.equal(v.advised, true)
  assert.deepEqual(v.reasons.map((r) => r.check), ['sameCode'])
  assert.match(v.reasons[0].message, /already ran `test-all` 2 times in the last 1 h/)
  assert.match(v.reasons[0].message, /r1 at 00:00 UTC \(failed, exit 1, boat\); r2 at 00:10 UTC \(failed, exit 1, local\)/)
  assert.match(v.reasons[0].message, /unless the test is flaky/)
  // by default (no checks.sameCode) it only logs, also under mode advise
  const l = await judge(db, cfgOf(), askOf(), async () => 't1')
  assert.deepEqual(l.reasons.map((r) => [r.check, r.mode]), [['sameCode', 'log']])
  assert.equal(l.advised, false)
  // the second run is not caught; another tree is not
  assert.equal((await judge(db, sameCodeCfg({ sameCodeRuns: 3 }), askOf(), async () => 't1')).reasons.length, 0)
  assert.equal((await judge(db, sameCodeCfg(), askOf(), async () => 't2')).reasons.length, 0)
  // from another worktree at the same HEAD: the same code
  assert.equal((await judge(db, sameCodeCfg(), askOf({ root: '/w2' }), async () => 't1')).advised, true)
  // a reason runs it anyway
  assert.equal((await judge(db, sameCodeCfg(), askOf({ confirm: 'checking whether the failure is flaky' }), async () => 't1')).advised, false)
})

test('same code: runs outside the window, advised asks and runs with no result do not count', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'r1', { at: T0, cpuMin: 40, exit: 1, head: 'h1', tree: 't1' })
  run(db, 'r2', { at: T0 + 10 * 60_000, cpuMin: 40, exit: 1, head: 'h1', tree: 't1' })
  // an hour after the first: one run left in the window
  assert.equal((await judge(db, sameCodeCfg(), askOf({ now: T0 + H + 60_000 }), async () => 't1')).reasons.length, 0)
  assert.equal((await judge(db, sameCodeCfg({ sameCodeHours: 2 }), askOf({ now: T0 + H + 60_000 }), async () => 't1')).reasons.length, 1)
  const db2 = new RunsDb(':memory:')
  run(db2, 'r1', { at: T0, cpuMin: 40, exit: 1, head: 'h1', tree: 't1' })
  run(db2, 'a1', { at: T0 + 60_000, cpuMin: 0, exit: 76, head: 'h1', tree: 't1', whereRan: 'advised', endedHow: 'advised' })
  run(db2, 'n1', { at: T0 + 120_000, cpuMin: 0, exit: 3, head: 'h1', tree: 't1', endedHow: 'not started' })
  db2.startRun({ id: 'x1', repo: 'o/a', root: '/w1', suite: 'test-all', shape: 'whole', argsN: 0, whereRan: 'local', boatWhy: null, startedAt: T0 + 180_000, cpus: 8, shards: null, argsKey: '-' })
  db2.endRun('x1', { endedAt: T0 + 200_000, exitCode: null, endedHow: 'released', cpuMin: 1, planHours: 0 })
  db2.setGit('x1', { head: 'h1', tree: 't1' })
  assert.equal((await judge(db2, sameCodeCfg(), askOf(), async () => 't1')).reasons.length, 0)
  // a run still going does count
  db2.startRun({ id: 'o1', repo: 'o/a', root: '/w1', suite: 'test-all', shape: 'whole', argsN: 0, whereRan: 'boat', boatWhy: null, startedAt: T0 + 240_000, cpus: 8, shards: null, argsKey: '-' })
  db2.setGit('o1', { head: 'h1', tree: 't1' })
  const v = await judge(db2, sameCodeCfg(), askOf(), async () => 't1')
  assert.match(v.reasons[0].message, /o1 at 00:04 UTC \(still running, boat\)/)
})

test('same code: other args are other code; the tree is worked out only when enough runs are near', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'n1', { at: T0, cpuMin: 40, exit: 1, head: 'h1', tree: 't1', shape: 'narrowed', argsN: 1, argsKey: 'k1' })
  run(db, 'n2', { at: T0 + 60_000, cpuMin: 40, exit: 1, head: 'h1', tree: 't1', shape: 'narrowed', argsN: 1, argsKey: 'k1' })
  let asked = 0
  const tree = async () => (asked++, 't1')
  assert.equal((await judge(db, sameCodeCfg(), askOf({ shape: 'narrowed', argsKey: 'k2' }), tree)).reasons.length, 0)
  assert.equal(asked, 0)
  const v = await judge(db, sameCodeCfg(), askOf({ shape: 'narrowed', argsKey: 'k1' }), tree)
  assert.match(v.reasons[0].message, /This exact code with the same args already ran/)
  assert.equal(asked, 1)
  // another worktree at another HEAD: no cheap hint, so the tree is not worked out
  asked = 0
  assert.equal((await judge(db, sameCodeCfg(), askOf({ shape: 'narrowed', argsKey: 'k1', root: '/w9', head: 'h9' }), tree)).reasons.length, 0)
  assert.equal(asked, 0)
})

test('budget: past softAt, a repo above its fair share is advised only while others test; past the target, every heavy run', async () => {
  const mk = (aHours: number, bHours: number) => {
    const db = new RunsDb(':memory:')
    db.plan({ t: T0, hoursLeft: 100, periodEnd: T0 + 10 * 24 * H, last24hHours: null, startsUsed: null, active: null }) // target 10 h
    run(db, 'r1', { at: T0 + 2 * H, cpuMin: 40 })
    // box a: o/a, default box (1/h) from 1h for aHours; box b: o/b
    db.boxEvent({ t: T0 + 4 * H - aHours * H, box: 'a', size: 'default', state: 'busy', repo: 'o/a' })
    db.boxEvent({ t: T0 + 4 * H, box: 'a', size: 'default', state: 'stopped', repo: 'o/a' })
    if (bHours) {
      run(db, 'b1', { repo: 'o/b', at: T0 + 3 * H, cpuMin: 1 })
      db.boxEvent({ t: T0 + 4 * H - bHours * H, box: 'b', size: 'default', state: 'busy', repo: 'o/b' })
      db.boxEvent({ t: T0 + 4 * H, box: 'b', size: 'default', state: 'stopped', repo: 'o/b' })
    }
    return db
  }
  const q = { repo: 'o/a', root: '/w1', suite: suiteOf(), shape: 'whole' as const, argsKey: '-', head: null, now: T0 + 4 * H }
  // 3 + 1 = 4 of 10 h (40% ≥ softAt 30%), o/a has 75% of the window with 2 repos active: advised
  let v = await judge(mk(3, 1), cfgOf({ fairWindowHours: 3, softAt: 0.3 }), q, async () => null)
  assert.deepEqual(v.reasons.map((r) => r.check), ['budget'])
  assert.match(v.reasons[0].message, /2 repos are testing.*fair share is about 50%/)
  // alone on Boat at 35%: no advice
  v = await judge(mk(3.5, 0), cfgOf({ fairWindowHours: 3, softAt: 0.3 }), q, async () => null)
  assert.equal(v.reasons.length, 0)
  // over the target: advised, alone or not
  v = await judge(mk(3.9, 0), cfgOf({ fairWindowHours: 3, softAt: 0.1, reserveHours: 70 }), q, async () => null)
  assert.match(v.reasons[0].message, /budget is spent/)
})

test('config: steer parses with defaults and refuses bad keys; repo advice and heavy parse', () => {
  const c = parseMachineConfig({ steer: { mode: 'advise', checks: { budget: 'log' }, heavyCpuMin: 20 } })
  assert.equal(c.steer.mode, 'advise')
  assert.equal(c.steer.checks.budget, 'log')
  assert.equal(c.steer.heavyCpuMin, 20)
  assert.equal(parseMachineConfig({}).steer.mode, 'log')
  assert.throws(() => parseMachineConfig({ steer: { mode: 'loud' } }), MachineConfigError)
  assert.throws(() => parseMachineConfig({ steer: { checks: { nope: 'log' } } }), MachineConfigError)
  assert.throws(() => parseMachineConfig({ steer: { softAt: 0 } }), MachineConfigError)
  // the live config shape of 2026-12 still parses; perWorktree stays a key, sameCode has its own
  const live = parseMachineConfig({ steer: { mode: 'advise', checks: { perWorktree: 'log' }, heavyPerWorktreePerHour: 5 } })
  assert.equal(live.steer.heavyPerWorktreePerHour, 5)
  assert.equal(checkMode(live.steer, 'sameCode'), 'log')
  assert.equal(checkMode(live.steer, 'sameTree'), 'advise')
  const sc = parseMachineConfig({ steer: { mode: 'advise', checks: { sameCode: 'advise', perWorktree: 'advise' }, sameCodeRuns: 3, sameCodeHours: 2 } })
  assert.deepEqual([sc.steer.sameCodeRuns, sc.steer.sameCodeHours, checkMode(sc.steer, 'sameCode'), checkMode(sc.steer, 'perWorktree')], [3, 2, 'advise', 'log'])
  assert.deepEqual([parseMachineConfig({}).steer.sameCodeRuns, parseMachineConfig({}).steer.sameCodeHours], [2, 1])
  assert.throws(() => parseMachineConfig({ steer: { sameCodeRuns: 0 } }), MachineConfigError)
  const r = parseRepoConfig({ advice: 'CI runs the full suites at landing.', suites: { t: { local: { cpus: 1 }, heavy: true } } }, '/x')
  assert.equal(r.advice, 'CI runs the full suites at landing.')
  assert.equal(r.suites.t.heavy, true)
  assert.throws(() => parseRepoConfig({ advice: 3, suites: { t: { local: { cpus: 1 } } } }, '/x'), RepoConfigError)
  assert.throws(() => parseRepoConfig({ suites: { t: { local: { cpus: 1 }, heavy: 'yes' } } }, '/x'), RepoConfigError)
  const sa = parseRepoConfig({ suites: { t: { local: { cpus: 1 }, advice: '  Run `just t-fast` instead. ' }, u: { local: { cpus: 1 } } } }, '/x')
  assert.equal(sa.suites.t.advice, 'Run `just t-fast` instead.')
  assert.equal(sa.suites.u.advice, null)
  assert.throws(() => parseRepoConfig({ suites: { t: { local: { cpus: 1 }, advice: '' } } }, '/x'), RepoConfigError)
})

test('advice: text that tells the caller to run the refused suite is skipped (suite advice, then repo advice, then none)', () => {
  const repo = 'Else run `just test-changed` (plus `just test-int-pkg <dir>`).'
  assert.equal(adviceNamesSuite(repo, 'test-changed'), true)
  assert.equal(adviceNamesSuite(repo, 'test-int-pkg'), true)
  // a whole word in a code span only: `test-changed` does not name `test`, and plain words never count
  assert.equal(adviceNamesSuite(repo, 'test'), false)
  assert.equal(adviceNamesSuite('Run the changed test first.', 'test'), false)
  assert.equal(adviceNamesSuite('`pnpm test`', 'test'), true)
  assert.equal(adviceNamesSuite('`just test.all`', 'test'), false)
  assert.equal(adviceNamesSuite('`pnpm vitest unit/foo.test.ts`', 'unit'), false)
  assert.equal(pickAdvice(null, repo, 'test-changed'), null)
  assert.equal(pickAdvice(null, repo, 'test-all'), repo)
  assert.equal(pickAdvice('Run `just test-unit`.', repo, 'test-changed'), 'Run `just test-unit`.')
  assert.equal(pickAdvice('Run `just test-all` later.', repo, 'test-all'), repo)
})

test('broker: an advised ask runs nothing (exit-76 answer with the repo advice, recorded); log mode runs and records; a reason runs it', async () => {
  const root = tmp('tb-steer-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  const usage = new RunsDb(':memory:')
  const tree = (await worktreeTree(work))!
  const head = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const now = Date.now()
  usage.startRun({ id: 'old', repo: 'me/app', root: work, suite: 'unit', shape: 'whole', argsN: 0, whereRan: 'local', boatWhy: null, startedAt: now - H, cpus: 8, shards: null })
  usage.endRun('old', { endedAt: now - H + 60_000, exitCode: 0, endedHow: 'done', cpuMin: 60, planHours: 0 })
  usage.setGit('old', { head, tree })
  const repoCfg = parseRepoConfig({ advice: 'Run the changed tests; CI runs the rest.', suites: { unit: { local: { cpus: 2 } } } }, work)
  const mk = (mode: 'log' | 'advise') => {
    const cfg = structuredClone(MACHINE_DEFAULTS)
    cfg.steer.mode = mode
    return new Broker({ cfg, stateDir: join(root, `state-${mode}`), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', loadConfig: () => repoCfg, log: () => {}, usage })
  }
  const a = await mk('advise').ask({ root: work, suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  assert.equal(a.decision, 'advise')
  if (a.decision === 'advise') {
    assert.match(a.advise.message, /already passed `unit`/)
    assert.match(a.advise.message, /Run the changed tests; CI runs the rest\./)
    assert.match(a.advise.message, /TEST_BROKER_CONFIRM/)
  }
  assert.equal(usage.runsSince(0).filter((r) => r.whereRan === 'advised').length, 1)
  // an advised ask records its tree, so later data can show a caller asking again on the same code
  assert.equal(usage.runsSince(0).find((r) => r.whereRan === 'advised')!.tree, tree)
  // advice that names the refused suite is not printed: the generic text is
  const selfCfg = parseRepoConfig({ advice: 'Run `just unit` instead.', suites: { unit: { local: { cpus: 2 } } } }, work)
  const sc = structuredClone(MACHINE_DEFAULTS)
  sc.steer.mode = 'advise'
  const sb = new Broker({ cfg: sc, stateDir: join(root, 'state-self'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', loadConfig: () => selfCfg, log: () => {}, usage })
  const s1 = await sb.ask({ root: work, suite: 'unit', flags: {}, pid: 5, args: [] }, 'c5')
  assert.equal(s1.decision, 'advise')
  if (s1.decision === 'advise') {
    assert.doesNotMatch(s1.advise.message, /just unit/)
    assert.match(s1.advise.message, /Consider whether this full run is needed/)
  }
  const l = mk('log')
  const b = await l.ask({ root: work, suite: 'unit', flags: {}, pid: 2, args: [] }, 'c2')
  assert.equal(b.decision, 'local')
  const logged = usage.runsSince(0).find((r) => r.whereRan === 'local' && r.id !== 'old')!
  assert.equal(logged.heavy, true)
  assert.equal(logged.steer!.reasons[0].check, 'sameTree')
  assert.equal(logged.steer!.advised, false)
  l.release('c2')
  const c = await mk('advise').ask({ root: work, suite: 'unit', flags: { confirm: 'checking the release head before tagging' }, pid: 3, args: [] }, 'c3')
  assert.equal(c.decision, 'local')
  // a peek never steers
  const p = await mk('advise').ask({ root: work, suite: 'unit', flags: {}, pid: 4, args: [] }, 'c4', true)
  assert.notEqual(p.decision, 'advise')
})

test('same tree: a pass counts only with the same args; a row from before args were kept counts only for no args', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'n1', { at: T0, cpuMin: 40, head: 'h1', tree: 't1', shape: 'narrowed', argsN: 2, argsKey: 'k1' })
  const q = { repo: 'o/a', root: '/w2', suite: suiteOf(), shape: 'narrowed' as const, argsKey: 'k2', head: 'h1', now: T0 + H }
  // other specs on the same code: not "already passed"
  assert.equal((await judge(db, cfgOf(), q, async () => 't1')).reasons.length, 0)
  const same = await judge(db, cfgOf(), { ...q, argsKey: 'k1' }, async () => 't1')
  assert.deepEqual(same.reasons.map((r) => r.check), ['sameTree'])
  assert.match(same.reasons[0].message, /already passed `test-all` with the same args/)
  // the whole suite is not passed by a narrowed run
  assert.equal((await judge(db, cfgOf(), { ...q, shape: 'whole', argsKey: '-' }, async () => 't1')).reasons.length, 0)
  // legacy rows (no args_key): a whole run counts for a whole ask; a narrowed one never
  run(db, 'old', { at: T0, cpuMin: 40, head: 'h2', tree: 't2', argsKey: null })
  run(db, 'oldn', { at: T0, cpuMin: 40, head: 'h3', tree: 't3', shape: 'narrowed', argsN: 1, argsKey: null })
  assert.equal((await judge(db, cfgOf(), { ...q, head: 'h2', shape: 'whole', argsKey: '-' }, async () => 't2')).reasons.length, 1)
  assert.equal((await judge(db, cfgOf(), { ...q, head: 'h3', argsKey: 'k1' }, async () => 't3')).reasons.length, 0)
})

test('per worktree: an advised ask and a Boat run that never started (exit 3) are not heavy runs', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'r1', { at: T0, cpuMin: 40, heavy: true, root: '/w1' })
  run(db, 'a1', { at: T0 + 60_000, cpuMin: 0, heavy: true, root: '/w1', whereRan: 'advised', exit: 76, endedHow: 'advised' })
  run(db, 'n1', { at: T0 + 120_000, cpuMin: 0, heavy: true, root: '/w1', exit: 3, endedHow: 'not started' })
  run(db, 'n2', { at: T0 + 180_000, cpuMin: 0, heavy: true, root: '/w1', exit: 3, endedHow: 'not started' })
  const q = { repo: 'o/a', root: '/w1', suite: suiteOf(), shape: 'whole' as const, argsKey: '-', head: null, now: T0 + 30 * 60_000 }
  assert.equal((await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), q, async () => null)).reasons.length, 0)
  // nor a broker error (exit 2) or a run cut by a daemon restart
  run(db, 'e1', { at: T0 + 150_000, cpuMin: 1, heavy: true, root: '/w1', exit: 2, endedHow: 'error' })
  run(db, 'd1', { at: T0 + 160_000, cpuMin: 1, heavy: true, root: '/w1', exit: 1, endedHow: 'daemon restart' })
  assert.equal((await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), q, async () => null)).reasons.length, 0)
  // nor do they make the suite look light (they cost 0 CPU-minutes)
  assert.equal(heavyClass(db, cfgOf({ heavyCpuMin: 15 }), { repo: 'o/a', suite: suiteOf(), shape: 'whole' }).heavy, true)
  // the run it fell back to (here) does count
  run(db, 'l1', { at: T0 + 240_000, cpuMin: 40, heavy: true, root: '/w1', whereRan: 'local' })
  assert.deepEqual((await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), q, async () => null)).reasons.map((r) => r.check), ['perWorktree'])
})

test('per worktree: a run still going counts; at daemon start, runs left open are closed as a daemon restart and stop counting', async () => {
  const db = new RunsDb(':memory:')
  run(db, 'r1', { at: T0, cpuMin: 40, heavy: true, root: '/w1' })
  db.startRun({ id: 'open', repo: 'o/a', root: '/w1', suite: 'test-all', shape: 'whole', argsN: 0, whereRan: 'local', boatWhy: null, startedAt: T0 + 60_000, cpus: 8, shards: null, argsKey: '-' })
  db.setSteer('open', true, null)
  const q = { repo: 'o/a', root: '/w1', suite: suiteOf(), shape: 'whole' as const, argsKey: '-', head: null, now: T0 + 30 * 60_000 }
  assert.deepEqual((await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), q, async () => null)).reasons.map((r) => r.check), ['perWorktree'])
  assert.equal(db.closeOpen(T0 + 20 * 60_000), 1)
  assert.equal(db.runsSince(0).find((r) => r.id === 'open')!.endedHow, 'daemon restart')
  assert.equal((await judge(db, cfgOf({ heavyPerWorktreePerHour: 2 }), q, async () => null)).reasons.length, 0)
  assert.equal(db.closeOpen(T0 + 21 * 60_000), 0)
})

test('broker: a local run records the args key the ask was judged with, and (heavy) its tree before it starts', async () => {
  const root = tmp('tb-steer-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  const usage = new RunsDb(':memory:')
  const now = Date.now()
  // a heavy history for the narrowed shape, so the ask is heavy
  for (let i = 0; i < 3; i++) {
    usage.startRun({ id: `h${i}`, repo: 'me/app', root: '/elsewhere', suite: 'unit', shape: 'narrowed', argsN: 1, argsKey: 'x', whereRan: 'local', boatWhy: null, startedAt: now - 3 * H + i, cpus: 8, shards: null })
    usage.endRun(`h${i}`, { endedAt: now - 2 * H, exitCode: 1, endedHow: 'done', cpuMin: 60, planHours: 0 })
  }
  const repoCfg = parseRepoConfig({ suites: { unit: { local: { cpus: 2 } } } }, work)
  const cfg = structuredClone(MACHINE_DEFAULTS)
  cfg.steer.mode = 'log'
  const b = new Broker({ cfg, stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', loadConfig: () => repoCfg, log: () => {}, usage })
  const a = await b.ask({ root: work, suite: 'unit', flags: {}, pid: 1, args: ['a.test.ts', 'b.test.ts'] }, 'c1')
  assert.equal(a.decision, 'local')
  const r = usage.runsSince(0).find((x) => x.root === work)!
  assert.equal(r.argsKey, argsKey(['a.test.ts', 'b.test.ts']))
  assert.equal(r.heavy, true)
  // the tree is on the row as the ask returns (no wait for a background job)
  assert.equal(r.tree, await worktreeTree(work))
  b.release('c1')
})

test('runs.db from before args_key: the column is added, old rows read as null, the file moves to the current version', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const f = join(tmp('tb-runsdb-'), 'runs.db')
  const old = new DatabaseSync(f)
  old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, root TEXT NOT NULL, branch TEXT, head TEXT, tree TEXT, suite TEXT NOT NULL, shape TEXT NOT NULL, args_n INTEGER NOT NULL, where_ran TEXT NOT NULL, boat_why TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, exit_code INTEGER, ended_how TEXT, cpus INTEGER NOT NULL, cpu_min REAL, plan_hours REAL, shards TEXT, heavy INTEGER, steer TEXT);
    INSERT INTO runs (id, repo, root, suite, shape, args_n, where_ran, started_at, cpus) VALUES ('o1', 'o/a', '/w', 'test-all', 'whole', 0, 'boat', 1, 8);
    PRAGMA user_version = 4;`)
  old.close()
  const db = new RunsDb(f)
  assert.equal(db.runsSince(0)[0].argsKey, null)
  assert.equal((db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, RUNS_VERSION)
  db.close()
})

test('broker: same code: a third run of an unchanged failing worktree is advised (checks.sameCode advise), with the earlier runs', async () => {
  const root = tmp('tb-steer-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  const usage = new RunsDb(':memory:')
  const tree = (await worktreeTree(work))!
  const now = Date.now()
  for (const [i, ago] of [[1, 40], [2, 20]]) {
    usage.startRun({ id: `f${i}`, repo: 'me/app', root: work, suite: 'unit', shape: 'whole', argsN: 0, argsKey: '-', whereRan: 'local', boatWhy: null, startedAt: now - ago * 60_000, cpus: 8, shards: null })
    usage.endRun(`f${i}`, { endedAt: now - ago * 60_000 + 60_000, exitCode: 1, endedHow: 'done', cpuMin: 60, planHours: 0 })
    usage.setGit(`f${i}`, { tree })
  }
  const repoCfg = parseRepoConfig({ suites: { unit: { local: { cpus: 2 } } } }, work)
  const cfg = structuredClone(MACHINE_DEFAULTS)
  cfg.steer.mode = 'advise'
  cfg.steer.checks = { sameCode: 'advise' }
  const b = new Broker({ cfg, stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', loadConfig: () => repoCfg, log: () => {}, usage })
  const a = await b.ask({ root: work, suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  assert.equal(a.decision, 'advise')
  if (a.decision === 'advise') {
    assert.deepEqual(a.advise.checks, ['sameCode'])
    assert.match(a.advise.message, /f1 at .*failed, exit 1.*f2 at .*failed, exit 1/)
  }
  assert.equal(usage.runsSince(0).find((r) => r.whereRan === 'advised')!.tree, tree)
  // after an edit: a new tree, so it runs
  writeFileSync(join(work, 'fix.txt'), 'a fix\n')
  const c = await b.ask({ root: work, suite: 'unit', flags: {}, pid: 2, args: [] }, 'c2')
  assert.equal(c.decision, 'local')
  b.release('c2')
})

test('broker: earlierPass: an advise-mode same-tree hit names the earlier pass in the answer, not in runs.db; log mode and same code give none', async () => {
  const root = tmp('tb-steer-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  const usage = new RunsDb(':memory:')
  const tree = (await worktreeTree(work))!
  const head = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const now = Date.now()
  const end = now - H + 60_000
  usage.startRun({ id: 'old', repo: 'me/app', root: work, suite: 'unit', shape: 'whole', argsN: 0, whereRan: 'local', boatWhy: null, startedAt: now - H, cpus: 8, shards: null })
  usage.endRun('old', { endedAt: end, exitCode: 0, endedHow: 'done', cpuMin: 60, planHours: 0 })
  usage.setGit('old', { head, tree })
  const repoCfg = parseRepoConfig({ suites: { unit: { local: { cpus: 2 } } } }, work)
  const cfg = structuredClone(MACHINE_DEFAULTS)
  cfg.steer.mode = 'advise'
  const b = new Broker({ cfg, stateDir: join(root, 'state'), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', loadConfig: () => repoCfg, log: () => {}, usage })
  const a = await b.ask({ root: work, suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  assert.equal(a.decision, 'advise')
  if (a.decision === 'advise') assert.deepEqual(a.advise.earlierPass, { suite: 'unit', at: new Date(end).toISOString(), run: 'old' })
  const rec = usage.runsSince(0).find((r) => r.whereRan === 'advised')!
  assert.deepEqual(Object.keys(rec.steer!).sort(), ['advised', 'confirm', 'medianCpuMin', 'reasons'], 'not stored in runs.db')
  // the same tree in log mode: no earlierPass
  const q = { repo: 'me/app', root: work, suite: repoCfg.suites.unit, shape: 'whole' as const, argsKey: '-', head, now }
  const l = await judge(usage, cfgOf({ mode: 'log' }), q, async () => tree)
  assert.equal(l.reasons[0].check, 'sameTree')
  assert.equal(l.earlierPass, undefined)
  assert.equal((await judge(usage, cfgOf({ checks: { sameTree: 'log' } }), q, async () => tree)).earlierPass, undefined)
  // advised by same code only (failed runs, not a pass): none
  const f = new RunsDb(':memory:')
  for (const [i, ago] of [[1, 40], [2, 20]]) {
    f.startRun({ id: `f${i}`, repo: 'me/app', root: work, suite: 'unit', shape: 'whole', argsN: 0, argsKey: '-', whereRan: 'local', boatWhy: null, startedAt: now - ago * 60_000, cpus: 8, shards: null })
    f.endRun(`f${i}`, { endedAt: now - ago * 60_000 + 60_000, exitCode: 1, endedHow: 'done', cpuMin: 60, planHours: 0 })
    f.setGit(`f${i}`, { tree })
  }
  const sc = await judge(f, cfgOf({ checks: { sameCode: 'advise' } }), q, async () => tree)
  assert.equal(sc.advised, true)
  assert.equal(sc.earlierPass, undefined)
})

test('broker: a local answer carries runId, its runs.db row; none without runs.db, and none for a peek', async () => {
  const root = tmp('tb-runid-')
  const { work } = makeOrigin(join(root, 'origins'), 'me/app')
  const repoCfg = parseRepoConfig({ suites: { unit: { local: { cpus: 2 } } } }, work)
  const usage = new RunsDb(':memory:')
  const mk = (u: RunsDb | null, n: string) => new Broker({ cfg: structuredClone(MACHINE_DEFAULTS), stateDir: join(root, `state-${n}`), box: () => ({ nproc: 8, load1: 0, memAvailGb: 16 }), repoOf: async () => 'me/app', loadConfig: () => repoCfg, log: () => {}, usage: u })
  const b = mk(usage, 'u')
  const a = await b.ask({ root: work, suite: 'unit', flags: {}, pid: 1, args: [] }, 'c1')
  assert.equal(a.decision, 'local')
  if (a.decision === 'local') {
    assert.ok(a.local.runId?.startsWith(`${a.local.lease}-`), a.local.runId)
    assert.deepEqual(usage.runsSince(0).map((r) => r.id), [a.local.runId])
  }
  b.release('c1')
  const p = await b.ask({ root: work, suite: 'unit', flags: {}, pid: 2, args: [] }, 'c2', true)
  assert.ok(p.decision === 'local' && p.local.runId === undefined)
  const n = await mk(null, 'n').ask({ root: work, suite: 'unit', flags: {}, pid: 3, args: [] }, 'c3')
  assert.ok(n.decision === 'local' && !('runId' in n.local))
})
