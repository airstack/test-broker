# test-broker remote providers: ssh hosts without Boat (#72)

Status: reviewed draft (rev 2, after a design review and the operator's decisions), 2026-12-10. Tracking: #72.
Before the public release; after Release A (CLI v1, v0.11.0, `docs/specs/2026-12-cli-v1.md`). Related: #70 (several
machines sharing boxes), #69 (Release B), #82-#85 (later work, section 8).

## 1. Goal and non-goals

Today the ssh hosts run inside the Boat side. `startBoat` (`src/tb/boat-side.ts`) returns null when `boat.maxBoxes`
is 0, or when the first `boat` call (`CliBoat.starts()`, which runs `boat limits --json`) fails for any reason other
than a 401. Then `main.ts` gives the broker no Boat side and the server no `Runs`: no `SshHosts` is made, the ssh
hosts are never used, and every remote op (`logs`, `cancel`, `boxes`, `pause`, `box`, …) answers `Boat is not set up
on this machine` (`server.ts`). Most public users will have no Boat CLI.

Goal: the remote side starts with **no providers, Boat only, ssh only, or both**. ssh only is a first-class setup:

- an ssh-only machine runs remote shards on its hosts, with the faults, quarantine, rechecks, pauses, probes and
  records that a machine with Boat has
- no Boat call ever happens while Boat is off, and no `gh` call for the repo gate (the gate is Boat's only)
- every box command works on an ssh-only machine
- `doctor` and `box add ssh` treat ssh only as a normal setup (the #72 refusals go)
- ssh host changes apply by `server reload` with Boat off, as they do with Boat on
- the repo gate (`boat.owners`, the private-repo check) applies to Boat placement only, never to ssh hosts (operator
  decision 1; on a Boat machine this is a change: section 5.2)

Not in scope:

- several machines sharing boxes or hosts (#70)
- a general provider plugin interface (section 2.1)
- the rename of `BoatRuns` and `boat-side.ts` (PR 4, after this work: section 7)
- a queue (waits) for busy ssh hosts (#82), ssh hosts as each other's speed peers (#83), time estimates from ssh
  shards (#84)
- turning Boat on or off without a restart (#85; section 4)
- new names: the `Boat run <id>` wording of the frozen lines and the shared settings under `boat.*` (Release B, #69: it renamed the wording, v0.13.0; the shared `boat.*` settings stay where they are for now)

## 2. The architecture change

### 2.1 Decision: one remote side, a Boat that is off, no provider interface yet

The remote side (`BoatRuns`) starts whenever a provider is or may become usable. Boat is a switch inside it, fixed
for the life of the process:

- `BoatDeps.boatOff?: string | null`: why Boat is off; null or absent: Boat is on. `BoatRuns.boatOn` is a getter.
- With Boat off, `BoatRuns` gets `offBoat(why)` as its Boat (new in `src/core/boat.ts`): every method of the `Boat`
  interface rejects with `BoatOffError` (`Boat is off on this machine: <why>`), and `plan` is absent. No `CliBoat` is
  made. `SshHosts.boat(inner)` still sends every `ssh:` id over ssh, so the shard path, probes, cleanups and
  rechecks on hosts work unchanged.
- `BoatAuth.wrap` is not applied when Boat is off (no call to watch).
- `BoatPool` gets a new optional hook, `PoolDeps.hidden?: (b: BoxRow) => boolean`: rows the pool neither lists nor
  touches. `boxes()` leaves them out, so `boatBoxes()`, `liveCount()`, `reset()` and every `this.pool.boxes()` in
  `BoatRuns` (`findBox`, `boxesView`, `status`, `takeOver`, `probeDue`, `dropDrained`, `endPauses`, `placeSsh`) see
  the ssh hosts only. test-broker sets `hidden: (b) => !isSshRow(b)` when Boat is off; ci-broker passes none. The
  Boat rows of an earlier Boat-on start stay in `boxes.db` as they were, for the next start with Boat on.
- Two readers must see **every** row, hidden or not, and read `d.db.boxes()`:
  - `refreshSpeed`'s `alive` set, which `BoxFlags.prune` keeps: built from the hidden rows' view, it would delete
    every Boat box's drain, pause, slow mark and `scoreFrom` from `box-flags.json` (data loss). `steal.keep`,
    `timeouts.keep` and the other in-memory prunes take the same set.
  - `BoatPool.reconcile`'s `known` set (it adopts unknown boxes of `boat list`): a hidden row is never "unknown".
    With Boat off, reconcile and `sweep` do not run at all (2.2); this keeps the hook safe on its own.

Three layers keep Boat calls out, each enough on its own:

1. **No CLI.** Boat off by config: `startBoat` makes no `CliBoat` and calls nothing (not even the start probe).
2. **A Boat that refuses.** `offBoat` rejects every call; nothing reaches a `boat` process.
3. **Gates.** Each Boat-only path checks `this.boatOn` (or the run's Boat-off reason, 2.3) first and does not try
   (table 2.2), so a missed path shows up as a test failure, not as a refused call that charges a box or logs an
   error each minute.

Why not a provider interface now: the ssh hosts already sit behind the `Boat` interface (`SshHosts.boat`) and share
the pool's rows, placement, faults, charges, quarantine, drains, probes and speed scores (#42). Splitting that into
providers is a refactor of about 3,300 lines with no user-visible gain for #72. A provider interface becomes worth it
with a third provider or with #70; this design does not block it.

Why not rename `BoatRuns` → `RemoteRuns` now: the rename touches every file and test that names it, and would make
the PRs below conflict. It comes as PR 4, a rename only (no behavior), after they merge. Until then `startBoat` keeps
its name; its doc comment says it starts the remote side.

### 2.2 Each Boat-only concern and its gate

| Concern | Where today | With Boat off |
|---|---|---|
| sign-in (#14) | `BoatAuth` (`boat-auth.ts`); `tryRun` calls `auth.check(this.d.boat)`; `startFailed`, `shardOn` read `auth.why()` | no `wrap`; `auth.check` never called; `auth.view()` stays `{ signedOut: false, since: null }` |
| outage pause | `OutagePause` (`outage.ts`); `tryRun` calls `outage.check()`; `startFailed`/`shardOn` call `failed`/`ok` for Boat boxes only | `check()` never called; `failed` and `ok` are never reached (no Boat box) |
| the repo gate | `gate()`: owner in `boat.owners`, and `gh api repos/<repo>` says private; checked for the whole run (`tryRun`, `peek`) | never called. With Boat on it becomes a Boat-placement check (2.3) |
| pool environments | `poolGate()`: `envInfo`, `envCreate`, `envMakeSafe`, `publicGate` (`list`) | never called: `reserveBoat`, `moveShard`, `waitForBox` return the run's Boat-off reason before it (2.3) |
| placement, resume, create | `reserveBoat` → `placeEach`/`pack` → `pool.place`; `replenish`, `makeRoom`; `startBox` → `pool.start` (`create`, `resume`, `extend`, `hydrated`) | `reserveBoat` returns `{ why }` at once (3.1); a shard placed again goes to another host or ends (`moveShard`, `startAgain`); `waitForBox` is unreachable (only Boat placement makes a wait) and returns the same reason |
| starts and budget | `pool.budget()` (`starts`); `pool.lastStarts`; the peek's `noStart` | never called; `lastStarts` stays null |
| plan snapshots, `boat limits` | `startTimers` → `snapPlan` every 15 min | `planTick` skips `snapPlan`; its `runs.db` prune still runs |
| reconcile with `boat list` | `startTimers` → `pool.reconcile()` every 5 min | `reconcileTick` skips it; `refreshSpeed` still runs every 5 min |
| idle stop, old boxes | `sweepWarm` → `pool.sweep` (`stop`, `delete`); `dropOffSizes` → `evict` | neither runs; `endPauses`, `dropDrained` (ssh rows are never evicted: `fixed`), `probeDue`, the ssh sweep and `tidy` still run |
| the warm pool | `sampleLoad`, `warmPlan`, `sweepWarm`; `hint` | `warmPlan()` returns `[]`; `sampleLoad` is not called; `hint` still answers and records in memory, with no effect while Boat is off (a later start with Boat on seeds its activity from `runs.db`, `seedActivity`, as any start does) |
| budget pressure | `pressure()` → `budgetView()` → `dayTarget` (plan snapshots) | `budgetView()` returns null; `pressure()` false |
| Boat sizes, environments | `boat.sizes`, `envOf` → `tbx-<hostId>-<pool>`, `dropOffSizes` | sizes unused (ssh placement goes by units and RAM); `envOf` is still a name for the warm activity keys, never sent to Boat |
| not-ready holds (#26) | `markNotReady`, `isNotReady` | only Boat errors set them: never set |
| quarantine stop | `pool.quarantine` stops a non-fixed box | ssh rows are `fixed`: never stopped |
| Boat-only flags | suite `avoidSlow`, `boat.packing`, `boat.sizes` | `avoidSlow` applies to ssh placement as today (`placeSsh(…, strict)`); `boat.packing` still sets a host's default `slots` (`hostCap`) and is restart-only; `boat.sizes` is Boat-only |
| usage of hidden rows | box events: an `idle` Boat box counts up-hours until its next event (`usage.ts`, `UP`, `eventStats`) | one end-of-tracking event per hidden row at `takeOver` (2.4) |
| receipts, records | `whereRan` `boat`/`ssh`, `planHours` 0 for ssh | unchanged: an ssh-only run is `ssh` |

The timer bodies in `startTimers` become methods, `reconcileTick()`, `sweepTick()` and `planTick()`, which
`startTimers` schedules. Tests call them directly (no sleeps).

### 2.3 The repo gate and the run's Boat-off reason (operator decision 1)

Today `tryRun` and `peek` check `gate()` for the whole run before any placement (`boat-side.ts`, `tryRun`, `peek`):
a repo outside `boat.owners`, or one GitHub does not call private, gets no remote run at all, ssh hosts included.
But a shard placed again does not look at the gate: `moveShard` (used by `shard()` after a box fault and by
`startAgain` after a box that did not start) falls through to `envOf`, `poolGate` and Boat placement when no other
ssh host is free. Making the gate Boat-only must not open that path to Boat.

New rule: **the gate is one of the reasons Boat is off for a run**, as sign-in and the outage pause are.

- At the ask (`tryRun`, step 3): `this.boatOff` when Boat is off; else `gate(repo)`, then `auth.check()`, then
  `outage.check()`; the first why, or null. On a retry, `runBoatOff(run): Promise<string | null>` (new): the run's
  stored why; when the gate was not checked for the run, `gate(repo)` now, stored on the run. Sign-in and the outage
  pause are not checked again there: a retry on Boat behaves as today. Both may call `gh api` (up to 20 s; cached
  30 min for ok, 5 min for no, as today), so they are **never called inside `serial()`**.
- `tryRun`:
  1. No provider: answer at once (2.5).
  2. `useSsh = this.sshAllowed(cfg, suite) && this.ssh.forRun()` (moved here from `reserve`, so a trial pick is made
     once per ask).
  3. Boat off: `boatOff = this.boatOff`. Boat on: when `useSsh` and a dry `placeSsh(all, …, dry = true)` places
     every shard, the run needs no Boat now and the gate is not checked (no `gh` call); else `boatOff` is the first
     why of the gate, sign-in and the outage pause (above).
  4. `boatOff` set and `useSsh` false: return `{ why: boatOff }` (as today for a signed-out or paused Boat).
  5. `serial(() => reserve({ …, useSsh, boatOff, gateChecked }))`. In `reserve`, shards left for Boat with
     `boatOff` set get it as the why (`reserveBoat` returns it first). Shards left for Boat when the gate was not
     checked (the hosts filled while the ask waited in the queue): `reserve` gives the picks back and answers `ssh
     hosts filled while the ask waited; ask again` (no `gh` call under `serial()`).
  6. On that answer, `tryRun` asks the gate, sign-in and the outage pause as in step 3, outside `serial()`, then calls
     `serial(() => reserve(…))` once more with that answer (one retry, no loop). So Boat takes the shards the hosts
     no longer hold, as before #72; a repo the gate refuses gets the gate's why, and the ask goes on to the local
     check.
- The run stores it: `Run.boatOff: string | null`, set at `reserve` (the reason, or null when the gate passed), and
  `Run.gateChecked: boolean`.
- `moveShard`, `startAgain` (through `moveShard`) and `waitForBox` (its give-up path), before `envOf` and
  `poolGate`: when `run.boatOff` is set, return it (no Boat placement). When the gate was not checked for the run,
  call `runBoatOff(run)` there (these paths already await outside `serial()`), store the result on the run, and
  return it when set. So a run of a repo that fails the gate never reaches Boat, also on a retry.
- `peek`: the same order, read-only. Boat off, or the gate fails: the Boat part is skipped (3.2, `ask`). The peek
  calls `gate()` only when not every shard fits on the hosts (mode `on`).

### 2.4 Start (`startBoat`, `main.ts`)

```ts
export async function startBoat(cfg, stateDir, log, usage): Promise<{ side; runs; boatRuns; stop; afterListen; providers: () => RemoteProviders }>
```

It never returns null now.

1. `boatSetting(cfg)` (new, `machine-config.ts`): `off` when `boat.enabled` is false or `boat.maxBoxes` is 0; `on`
   when `boat.enabled` is true; else `auto` (section 6).
2. `off`: `boatOff` is `boat.enabled is false` or `boat.maxBoxes is 0`; `cause: 'config'`. No `CliBoat`, no call.
3. `auto` or `on`: one `CliBoat.starts()`, as today. It works, or it fails with a 401: Boat is on (signed out is
   on, as today). Any other failure: Boat is off:
   - the binary is not there (ENOENT): `cause: 'missing'`, why `no boat CLI on the PATH (boatBin: <boatBin>)`, not
     the raw `spawn boat ENOENT`.
   - else: `cause: 'failed'`, why `the boat CLI (<boatBin>) failed: <first line>`.
   The log line is `boat off: <why>`, as today; with `setting: 'on'` it starts `FAIL: boat.enabled is true, but`.
4. `new BoatRuns({ …, boat: on ? cli : offBoat(why), boatOff })`. `afterListen` as today: `takeOver`, `startTimers`,
   `startSsh`.
5. `takeOver` with Boat off: for each hidden row in an up state (`creating`, `resuming`, `idle`, `busy`), one box
   event with the new state `untracked` (reason `boat off`). `usage.ts` counts no up-hours and no start for it, so a
   hidden box no longer adds up-hours until "now" for ever (S2). The next start with Boat on records every box's
   state again (`takeOver` today), and tracking goes on from there. Hours a box was up while untracked are not
   counted; the doctor warning (6.2) is the signal for them. (Chosen over a cut at `since + boat.ttlSec`: that would
   still count up to 7 days of guessed hours.)

`main.ts`: `broker.setBoat(remote.side)` and `new BrokerServer(broker, remote.runs, …)` always. `reload` always gets
`remote.boatRuns`. The listening line says `boat on|off (<why>), ssh on|off (<n> host(s))`. When hidden rows are in
up states, one more line: `boat off: <n> Boat box(es) may still be up (they were up when Boat turned off): they run
until their ttl; boat stop them, or start once with Boat on` (operator decision 2: a log line and a doctor warning,
no automatic stop).

### 2.5 No providers

The remote side exists but has nothing to place on: Boat off and `ssh.on` false. Then, for compatibility with
today's Boat-off server:

- `tryRun` and `peek` answer first, before anything else: `{ why: 'Boat is not set up on this machine' }`, the exact
  text the broker gives today (so `usage`'s `whereReason` stays `remoteNotSetUp`).
- The ops `logs`, `cancel`, `reset`, `boxes`, `drain`, `undrain`, `probe`, `pause`, `resume`, `resetBox`, `box`
  answer the old error `Boat is not set up on this machine`. `server.ts` asks a new `Runs.hasProviders()` (absent:
  true). A run that started before a reload took the last host away still answers `logs` and `cancel`.
- `status --json` keeps `boat: null`.

A reload that adds ssh hosts makes the side usable at once (section 4). The broker keeps its own `!this.d.boat`
branch for tests that build a `Broker` with no side.

### 2.6 The new fields: one type

`src/tb/providers.ts` (new; types and pure helpers only, so the client imports it with no server code):

```ts
export type BoatSetting = 'auto' | 'on' | 'off'
export type BoatState = { on: boolean; setting: BoatSetting; why: string | null; cause: 'config' | 'missing' | 'failed' | null; keptRows: number }
export type RemoteProviders = { boat: BoatState; ssh: { on: boolean; mode: SshMode; hosts: number } }
export function boatSetting(cfg: MachineConfig): BoatSetting
/** setting 'on' and Boat off: the state `status` and `doctor` show as a fail */
export const boatFail = (b: BoatState) => b.setting === 'on' && !b.on
```

`keptRows`: hidden Boat rows in an up state (they may still be up). The `status` reply's top-level `providers` (3.2),
`hello` (as fields `boat`, `boatWhy`, `boatSetting`, `boatCause`, `boatKeptRows`, `ssh`, `sshHosts`) and `doctor` all
use it.

### 2.7 How a test proves no Boat call

- `test/fail-boat.ts` (new): `failBoat()` returns `{ boat: Boat, calls: string[] }`, a `Proxy`. A property read
  returns a function that, **when called**, records the name and throws `assert.fail(\`Boat.${name} called with
  Boat off\`)`. Reads of `plan`, `then` and any symbol return undefined (so `if (inner.plan)`, `await` and
  inspection do not trip it). `writeFailBoatBin(dir)`: a `boat` script that appends its argv to
  `<dir>/boat-calls.log` and exits 1. `writeFailGhBin(dir)`: the same for `gh`. Both go first on a server
  process's `PATH`.
- `isPrivate` tripwire: every in-process test passes `isPrivate: (r) => { gateCalls.push(r); … }`. The real
  `ghIsPrivate` is never used in a test.
- Unit (`test/tb/ssh-only.test.ts`, in process): `BoatRuns` with `boat: failBoat().boat`, `boatOff: 'test'` and
  the `isPrivate` tripwire, the fake ssh (`test/fake-ssh.ts`), two hosts. It drives `takeOver()`, `startTimers()`
  (then the ticks directly) and `startSsh()`; asks that fit, that half fit and that do not fit; a host fault and a
  move to the other host; a hang; a host down and back; a quarantine and its recheck; a probe; `reconcileTick`,
  `sweepTick`, `planTick`; pause, resume, reset, `box show`, `boxes`; a reload that adds and removes a host; then
  `stop()`. After it, `calls` and `gateCalls` are empty.
- Hidden rows (S1, S2): before the start, `boxes.db` holds a Boat row (`idle`, a Boat id) and `box-flags.json` holds
  a drain, a pause, a slow mark and a `scoreFrom` for it. After the steps above: the row is unchanged, no box
  command finds it, its four flags are still in `box-flags.json` after `refreshSpeed`, and `runs.db` has one
  `untracked` event for it, after which `usage` counts no up-hours.
- B1, on a Boat-on machine (`FakeBoat`, `isPrivate` tripwire, two hosts):
  - a repo not in `boat.owners`: a run that fits runs on the hosts; `gateCalls` stays empty (the owners check needs
    no `gh`).
  - a private repo in `owners`, every shard on hosts: `gateCalls` empty. One shard too big for any host:
    `gateCalls` has the repo once, and the shard goes to Boat.
  - a repo the gate refuses, its run on hosts: a host fault on one shard with the other host busy: the shard is
    not moved to Boat (`FakeBoat` saw no `place`, `create` or `resume`); the shard ends with the gate's why.
  - a run whose gate was not checked (it fit on hosts): a host fault with no free host: the gate is checked then
    (`gateCalls` once); it passes, and the shard moves to Boat.
- Whole server: the e2e test (7.2) counts `boat-calls.log` and the `gh` log.

## 3. Behavior with ssh only

### 3.1 Placement (`reserve`, `reserveBoat`)

- The repo gate is Boat's only (2.3): with Boat off it is never called.
- `ssh.mode on`: every run puts its shards on the hosts first (`placeSsh`), as today. `trial`: only the picked share
  of the runs does; the others run here (there is no Boat to take them). `doctor` warns on `trial` with Boat off.
- Shards that do not fit: `reserveBoat` gets them and returns the run's Boat-off reason at once. The run takes no
  host (the ssh picks are undone, as today) and the ask goes on to the local check. The why names the cause:
  - a shard no host could ever hold: `ssh: no host holds <shard> (<units> unit(s), <MB> MB); Boat is off on this
    machine`
  - a run the hosts together can never hold at once (their slots, units or RAM in all, from the config, against the
    run's shards): `ssh: the hosts can never hold the <n> shard(s) of this run at once (<k> slot(s) in all; <u>
    unit(s) in all, the run needs <U>; <MB> MB in all, the run needs <M>): add a host[, or give one more slots
    (ssh.hosts[].slots)]; Boat is off on this machine` (only the parts that fall short)
  - else: `ssh: no room now for <k> of <n> shard(s) (<host> busy|down|paused|quarantined|…, from boxView); Boat is
    off on this machine`
- A repo or suite with `remote.ssh: false`: `Boat is off on this machine, and this suite does not use ssh hosts`.
- A run is all ssh or not remote at all. A shard placed again (a host fault, a hang, a host that did not take it)
  goes to another host, never Boat; with none free, `moveShard` returns `no other ssh host free now (Boat is off on
  this machine)`, and the shard ends as today when there is no other box.

### 3.2 Commands

New text appears only when Boat is off. With Boat on, every line below is as today (section 5).

| Command | ssh only |
|---|---|
| `ask` | The peek (`peek()`). A run is all ssh or not remote, so: every shard fits on a host (mode `on`): each `ssh` (`now on ssh host ssh-<name>`); else **every** shard `none` (`no box now (it would run here)`). `ssh.mode trial`: every shard `none`, and one more text line `ssh.mode trial: a share of the runs use the hosts (picked at the run)`. `pool` all zeros; `budget` null; new fields `boatOff: <why>` and `sshMode` (the server's `ssh.mode`: the client prefers it to its own config for the trial line). The text says `ssh hosts: <n> shard(s)` instead of `boat: …`, and has no `pool:` or `budget:` line. Exit code by `askExit`, unchanged. |
| `run` | Shards that fit go to the hosts; else the run goes here (a lease), or exit 75 busy, or 76 advised, as today. Every section 3.1 line of CLI v1 stayed byte-for-byte in this release (they said `Boat run <id>` also for a run on ssh hosts; Release B, v0.13.0, renamed them: CLI v1 spec §3.1, operator decision 6). The `boat` answer gets a new field `boatOff: true` **only from a server with Boat off**; then two warn lines that are not frozen say `running on ssh hosts: <id> (<n> shard(s)); Ctrl-C cancels it` and `the remote run did not start in time; asking again to run here`. Without the field (Boat on, or an older server) the lines were `running on Boat: …` and `Boat did not start in time; asking again without Boat` until Release B (v0.13.0), which names where the shards run (CLI v1 §3.1). |
| `status` | `--json`: `boat` is an object (it was null with Boat off; it stays null with no provider, 2.5): the same fields, `starts` null, `warm` `[]`, `outage` and `auth` at rest. `providers` (2.6) is a field at the **top level** of the `status` reply (`status.providers`, beside `box`, `leases` and `boat`), present whenever the server knows it, also when `boat` is null (no provider; the operator's decision at the PR 2 review). Text: the runs and boxes as with Boat; no `Boat paused` line; with ssh hosts on, one line `remote: ssh hosts only (Boat off: <why>)`. The `FAIL` and `warning` lines below print also with no provider (after `runs and boxes: <NOT_SET_UP>`, whose text Release B changed to `no remote boxes are set up on this machine (Boat is off, no ssh hosts)`). `boatFail`: a line `FAIL: boat.enabled is true, but Boat is off: <why> (test-broker doctor)`, red on a TTY. `keptRows` > 0: `warning: <n> Boat box(es) may still be up (they were up when Boat turned off)`. |
| `logs`, `cancel` | Work on ssh runs (the server now has `Runs` whenever a provider is on). |
| `box list` | The hosts, as today. The `boxes` reply gets a new field `hiddenBoatRows: number`, only from a server with Boat off (absent with Boat on: that reply is as before); the text adds `<n> Boat box row(s) not shown: Boat is off` when it is above 0. The old `boxes [--json]` alias strips `hiddenBoatRows` as it strips `view` (`cmd/box.ts`, `cmdBoxes`), so its output stays exact. |
| `box show`, `pause`, `resume`, `reset <box>` / `--all`, `probe` | Work on hosts, as today. A hidden Boat box: `no box <q> in the pool (Boat is off on this machine; its Boat boxes are not managed)`, exit 1. |
| `box add ssh` | Step 1 (the Boat refusal) goes. Against an older server (hello `ssh: needs-boat`), the reload's `restartNeeded` says so, as today. |
| `box remove` | Unchanged. |
| `usage` | Reads `runs.db` (no server). The `boat` provider stays in `providers` (schema unchanged) with `configured: false` when Boat is off by config, or when it is `auto` with no `boat limits` snapshot in `runs.db` in the last 30 days and no Boat box events in the window. The text leaves out the Boat provider line and the Boat pool lines when Boat is not configured and has no figures in the window. `untracked` events end an up stretch (2.4). |
| `hint` | Exit 0, as always (2.2). |
| `doctor` | Section 6.2. |
| `server status` / `hello` | `hello` adds `boatWhy`, `boatSetting`, `boatCause`, `boatKeptRows`, `sshHosts` (2.6). `boat: on\|off`; `ssh: on\|off` (a new server never says `needs-boat`; the client still reads it from v0.11). Text: `boat: off (<why>); ssh hosts: on (<n>)`, and the `FAIL` and `warning` lines of `status`. |
| `server reload` | Section 4. |

### 3.3 Steering

- `budget` reads Boat data only (`dayTarget` from `boat limits` snapshots, `repoBoxHours` from Boat box events).
  With Boat off the broker judges with `budget` off: `Broker.ask` passes `{ ...mc.steer, checks: { ...checks, budget:
  'off' } }` to `judge` and `heavyClass`. The side tells the broker through a new `BoatSide.boatOn?: boolean`
  (absent: on, for older test doubles). Old plan snapshots in `runs.db` never steer an ssh-only machine.
- `sameTree`, `sameCode`, `perWorktree` read `runs.db` runs, any `where`: unchanged.
- `BoatRuns.pressure()` is false (2.2): it only bounds Boat waits.

### 3.4 Web view

It reads `status` and `usage` (`web.ts`, `web/index.html`, `web-runs.ts`):

- live runs: unchanged (`boat.runs` with `where.kind` `ssh`, already drawn).
- pills: `Boat off` (muted) when `providers.boat.on` (the status' top-level `providers`) is false and ssh hosts are
  on; `Boat FAIL: enabled, but off` (`bad`) when `boatFail`; `<n> Boat box(es) may still be up` (`bad`) when
  `keptRows` > 0.
- the boxes page: the heading `Boat boxes (n)` becomes `Boxes (n)`.
- the run page: `The daemon keeps logs only for Boat runs` becomes `… only for remote runs`.
- the usage page: the Boat tile is already left out when `configured` is false.

## 4. Reload

| Change | Boat on | Boat off |
|---|---|---|
| Boat on ↔ off: `boat.enabled`, `boat.maxBoxes` 0 ↔ more | restart | restart |
| `boatBin`, `boat.hostId`, `boat.packing` | restart (as today) | restart |
| `ssh.sshBin`, `ssh.scpBin` | restart (as today) | restart |
| other `ssh.*`, `ssh.hosts` | applies (as today) | **applies** (new; was restart) |
| shared `boat.*` keys (6.3) | applies | applies (to the hosts) |
| Boat-only `boat.*` keys (6.3) | applies | kept in the config in use, with **no effect** until a start with Boat on (the change line ends `(no effect: Boat is off)`) |

Boat on ↔ off stays restart-only (operator decision 8; reload on is #85):

- **On → off** would leave Boat runs running, boxes up and billed, claims and the warm pool's boxes with no one to
  stop them; doing it safely is a drain, which a restart already is (it cancels the runs, `takeOver` sets the rows).
- **Off → on** needs the start path: the CLI probe, `BoatAuth.wrap`, the `CliBoat` inside `SshHosts.boat` and the
  pool, the Boat rows shown again and reconciled with `boat list`, the timers. Swapping the Boat object under a live
  pool and its in-flight calls is a new class of bug for a rare operator action.
- `auto` with a Boat CLI that failed at start: a reload does not retry it. When the new config changes a Boat-only
  key, `restartNeeded` lists `boat (off since the start: <why>)`, so the operator knows the change waits.

Code (`reload.ts`): `planReload(cur, next, boat: BoatState)` replaces the `boatSide` boolean. The branch that made
every `ssh` change restart-only when the side did not start goes. The on/off test uses `boatSetting()` on both
configs (`off` ≠ not `off`), and keeps `boat.enabled` and `boat.maxBoxes` as they are in `use`. `reload()` runs
inside `exclusive()` whenever the side exists. `RESTART_KEYS` gains `boat.enabled`. A reload from no provider to ssh
hosts needs no restart: `BoatRuns` exists with Boat off (2.1); `startBoat` makes it in every case, and
`hasProviders()` (2.5) turns true.

## 5. Compatibility

### 5.1 What does not change

- For a machine with Boat on (Boat only, or Boat and ssh hosts): placement on Boat, waits, the warm pool, the
  outage pause, sign-in, budget steering, records and receipts, and every line `run`, `ask`, `status` and
  `server status` print (new lines and wording appear only with Boat off, 3.2).
- Every CLI v1 section 3 rule: the `run` argv and exit codes, every frozen line byte-for-byte (on ssh-only machines
  too), `run --json` and `ask --json` (fields added only, and only with Boat off: `boat.boatOff`,
  `peek.boat.boatOff`), `usage` and `test-broker-usage/2` (no field removed or renamed; a new box event state
  inside `runs.db` only), `status --json` (fields added only), the old commands and their output (`boxes` strips the
  new field), the env vars, the remote script interface, `test-brokerd` running `main.ts`, the socket ops (no field
  added to an old op changes what it does; no new op), `.test-broker.json` with `boat` or `remote`, the exports of
  `cli.ts`.
- `boat.maxBoxes: 0` still means Boat off. A config with no `boat.enabled` behaves as today (`auto`).
- `boxes.db`: no schema change. Boat rows are left alone while Boat is off; their flags in `box-flags.json` too.
- `BoatPool` (`src/core/`, shared with ci-broker): one optional hook added; ci-broker passes none.

### 5.2 Changes for a machine with Boat on (release notes)

1. **The repo gate is Boat's only** (operator decision 1, 2.3). A repo outside `boat.owners`, or one GitHub does not
   call private, now runs on the ssh hosts when every shard fits there (before: it ran here). Such a run never moves
   to Boat, also on a retry; when its shards do not all fit on the hosts, it runs here, as before.
2. **Fewer `gh` calls.** A run that fits on the hosts entirely makes no `gh api repos/<repo>` call. The gate is
   checked when a shard needs Boat: at the ask, or at a retry that moves a shard to Boat. The same for the privacy
   check of `remote.extraRepos` (`extraBundle`): it guards code shipped to Boat, so a run on the hosts makes none (a
   public extra repo runs there). A shard on Boat still checks, also one that moves there later (a bundle built for
   the hosts is checked before it goes to Boat).
3. **Two asks racing for the last ssh slot.** An ask that fit on the hosts outside the queue but not inside it
   (its gate not checked yet) asks the gate then, outside the queue, and is placed once more (2.3, step 6). A repo
   the gate lets through goes to Boat, as before; one the gate refuses runs here with the gate's why.

`status --json` `boat` is an object on an ssh-only machine where it was null. A reader that took `boat: null` as
"Boat off" must read `providers.boat.on` (`install.sh` only waits for an answer; airship machines have Boat on).

### 5.3 Migration note

On a Boat machine, set `boat.enabled: true`. Then a `boat` CLI that fails at a start shows as a FAIL in `status`,
`server status`, `doctor` and the web view, not as a quiet switch to Boat off (`auto`, the default, stays quiet:
it is the right default for a machine that may or may not have Boat). README and `docs/test-broker.md` say this in
their Boat setup.

## 6. Config

### 6.1 `boat.enabled`

| Setting | Meaning |
|---|---|
| unset, or `"auto"` (default) | today's rule: on when the `boat` CLI answers at the start (a 401 too), else off |
| `true` | on; a CLI that fails at the start still starts the server with Boat off (ssh hosts and runs here go on), and `status`, `server status`, `doctor` and the web view show a FAIL (operator decision 7) |
| `false` | off: no `boat` call at all, from the server or from `doctor` |
| `boat.maxBoxes: 0` | off, as today (the same as `false`) |

- `boat.enabled: true` with `boat.maxBoxes: 0`: a config error (`boat.enabled is true, but boat.maxBoxes is 0`).
- No `boat` CLI and no setting: `auto` finds no CLI (ENOENT at the one start probe): Boat off, `no boat CLI on the
  PATH (boatBin: boat)`, ssh hosts on if listed. No error.
- With `auto`, a different program named `boat` on the PATH gets one call, `boat limits --json`, at each server
  start (and from `doctor` while the server is down). The docs say so; `boat.enabled: false` avoids it.
- `parseMachineConfig`: `enabled` is a special key in the `boat` object (true, false or `"auto"`).
  `MACHINE_DEFAULTS.boat.enabled = 'auto'`. `config show` shows it.

### 6.2 doctor (`cmd/setup.ts`)

`boatSide()` becomes `remoteSide(cfg, srv, cli)`, returning `RemoteProviders` (2.6): from `hello` when the server is
up; with the server down from the config and, unless Boat is off by config, one `boatCli()` call (as today; ENOENT
gives `cause: 'missing'`, any other error `failed`). `keptRows` is known only from the server (0 with it down).

Check 4 (`boat`), new rules, the first that matches:

| Case | Status |
|---|---|
| `boatFail` (`boat.enabled: true`, Boat off) | fail: `boat.enabled is true, but Boat is off: <why>`; fix: install the CLI or `boat login`, then `test-broker server restart`; or set `boat.enabled` to `auto` or `false` |
| Boat on, CLI signed in | ok (as today) |
| Boat on, signed out; or the CLI fails from this shell | warn (as today) |
| Boat off, `cause: 'failed'` (`auto`: the CLI is there but fails) | warn: `Boat is off: <why>`; fix: check the CLI (`boat limits --json`), or set `boat.enabled: false` |
| Boat off by config, no ssh hosts | ok: `Boat is off (<why>): local only` |
| Boat off by config or missing CLI, ssh hosts on | ok: `Boat is off (<why>); runs go to ssh hosts, then here` |
| Boat off, missing CLI (`auto`), no ssh hosts | warn: `no remote provider: every run is here`; fix: `test-broker box add ssh …`, or set `boat.enabled: false` |

Then, as extra lines of the same check (each its own `warn`):

- `keptRows` > 0: `<n> Boat box(es) may still be up (they were up when Boat turned off): they run until their ttl`;
  fix: `boat stop <id>` for each (`box list` with Boat on shows them), or start once with Boat on (operator
  decision 2).
- Boat off and `ssh.mode: trial`: `only <share> of the runs use the hosts, the rest run here`; fix: `ssh.mode on`.

The #72 fail goes. Checks 5 and 6 do not change.

### 6.3 Shared settings under `boat.*`

Some `boat.*` keys apply to ssh hosts too. The docs list them under "ssh hosts" with Boat off:

- shared: `startDeadlineSec`, `silentSec`, `artifactsMaxMb`, `infraExitCodes`, `infraFailWindowSec`, `speed.*`,
  `packing` (a host's default `slots`), `hostId` (the warm activity keys, and `machine.id` in `usage`)
- Boat only: `maxBoxes`, `startsReserve`, `idleStopMin`, `shortIdleMin`, `hintTtlMin`, `maxWaitSec`,
  `stoppedDeleteHours`, `ttlSec`, `sizes`, `outageFails`, `outageWindowMin`, `outagePauseMin`, `owners`

Moving the shared keys to a `remote` object was planned for Release B (#69); Release B (v0.13.0) left them under `boat.*`: later work.

### 6.4 The `gh` calls that stay

The "no `gh` call" goal is about the repo gate only. A suite with `remote.extraRepos` still fetches each extra repo
on this machine with `gh auth git-credential` as git's credential helper (`extraBundle`), with Boat on or off: a
private extra repo needs the `gh` login here. The e2e test (7.2) uses no extra repos.

## 7. Delivery

PRs into `main`, each reviewed by a subagent that did not write it. A minor release (`v0.12.0`) when PRs 1a, 1b, 2
and 3 are merged and the full suite passes. The release notes carry section 5.2.

### 7.1 PRs

1. **PR 1a, Boat off in the remote side.** `offBoat` and `BoatOffError` (`core/boat.ts`); `PoolDeps.hidden`
   (`core/boatpool.ts`, with reconcile's `known` from the DB); `boat.enabled` and `boatSetting()`
   (`machine-config.ts`, `providers.ts`); `BoatDeps.boatOff`, `boatOn`, every gate of 2.2, `refreshSpeed`'s `alive`
   from the DB, `reconcileTick`/`sweepTick`/`planTick`, the `untracked` events (and `usage.ts` reading them), the whys
   of 3.1, `peek` with Boat off (with `boatOff` and `sshMode`); B1 (2.3: `runBoatOff`, `Run.boatOff`, `gateChecked`,
   `moveShard`, `waitForBox`, the gate as a Boat-placement check with Boat on); `startBoat` never null
   (`boat-side.ts`, `main.ts`). Tests: `test/fail-boat.ts`, `test/tb/ssh-only.test.ts` (2.7, with S1, S2 and B1), a
   `core` test of `hidden`.
2. **PR 1b, what the server says.** `providers.ts` types in use; `providers` at the top level of the `status` reply
   (3.2), `hiddenBoatRows` in the `boxes` reply, `Runs.hasProviders()` and the no-provider answers (2.5); `hello`
   fields and the start log lines (`main.ts`); `planReload`/`reload` (`reload.ts`); `BoatSide.boatOn` and the budget
   gate (`broker.ts`); `boat.boatOff` on the answer. Tests: the reload cases in `test/tb/reload.test.ts`; `hello` in
   `test/tb/server-cmd.test.ts` (it expects `ssh: needs-boat` today); the budget check off with Boat off in
   `test/tb/broker.test.ts`. After PR 1a.
3. **PR 2, the client, reports and docs.** `doctor` (`remoteSide`, check 4), `box add ssh` step 1 removed
   (`cmd/setup.ts`, `cmd/box.ts`); `boxes` alias strips `hiddenBoatRows`; `server status` text (`cmd/server.ts`);
   `status` text, `ask` peek text, the two `run` warn lines (`cmd/runs.ts`, `cmd/run.ts`); `usage` `configured` and
   text (`usage.ts`); the web view (3.4); help texts in `cli.ts` that name #72; README ("Limit in this release" goes;
   an ssh-only quick start; the migration note 5.3), `docs/test-broker.md` (doctor check 4, `box add ssh` step 1,
   `server status`, Reload step 2, "ssh hosts": a "Without Boat" part with 3.1-3.3, 6.1, 6.3 and 6.4; the "Not ssh"
   bullet goes; the gate is Boat's only), DEVELOPMENT.md (the module map lines of `boat-side.ts`, `ssh-hosts.ts`,
   `boat.ts`, `boatpool.ts`, `providers.ts`; "The config in use": Boat on/off is restart-only; Testing:
   `fail-boat.ts`). Built in parallel with PR 1a against the fields of 2.6 (fake servers, as
   `test/tb/server-cmd.test.ts` does); merged after PR 1b.
4. **PR 3, the end-to-end test** (7.2). Written in parallel; it passes once PRs 1a, 1b and 2 are in.
5. **PR 4, the rename** (after v0.12.0): `BoatRuns` → `RemoteRuns`, `boat-side.ts` → `remote-side.ts`, `startBoat`
   → `startRemote`, `BoatSide` → `RemoteSide`, `BoatDeps` → `RemoteDeps`. No behavior change; `install.sh` restarts
   the server for it.

PR 1a and 1b change the server's files, PR 2 the client's, the reports and the docs (`usage.ts`: 1a adds the
`untracked` rule, 2 the `configured` rule, in different functions). PR 3 touches tests only.

### 7.2 The end-to-end test (`test/tb/ssh-only-server.test.ts`)

One machine, ssh only, a real server process, with the fake ssh and the Boat and `gh` tripwires:

1. Temp dirs as in `server-cmd.test.ts` (`machine()`). Fake ssh hosts `h1` (4 CPUs, 8 GB, 2 slots) and `h2` (2 CPUs,
   4 GB), with the `hostbin/git` that allows `file` only (as `ssh.test.ts`). `writeFailBoatBin(dir)` and
   `writeFailGhBin(dir)`, first on the server's `PATH`.
2. Machine config: `{ boatBin: <tripwire>, boat: { enabled: false }, ssh: { mode: 'on', minFreeGb: 0, sshBin,
   scpBin, hosts: [h1] } }` (speed probes at 1 MB, as `ssh.test.ts`). No `boat.owners`: the gate is not asked.
3. A repo from `makeOrigin` (`test/harness.ts`) with `.test-broker.json` using the `remote` key, no extra repos, a
   committed remote script (from a shared fixture made of the `REMOTE` scripts in `ssh.test.ts`), and a suite of two
   shards of 1 unit. The script has a `hold` mode: it waits until a file `<root>/release` exists (a loop on `[ -e ]`
   with a short `read -t`, no fixed sleep in the test; the test creates the file to end it).
4. Spawn `test-broker server run`; wait for `listening`. `server status --json`: `boat: off`, `boatSetting: off`,
   `boatCause: config`, `ssh: on`. `doctor --json`: check 4 is `ok`.
5. `box add ssh h2 --host h2 --cpus 2 --mem-gb 4`: exit 0, the reload adds it (no restart needed).
6. `run all -- …` in the worktree: exit 0, the receipt names `ssh:h1`/`ssh:h2`, `--result-file` says `pass`,
   `where: remote`; stderr has `running on ssh hosts:`. `ask all --json`: shards `ssh`, `boatOff` set. A suite with
   a shard bigger than any host: runs here, the why says `no host holds`.
7. Every box command on `ssh-h1`: `box list` (and `--json`, with `hiddenBoatRows: 0`), `box show`, `box probe`,
   `box pause --for 1h`, a `run` that avoids it, `box resume`, `box reset`, `box reset --all`; the old `boxes`
   (`--json` without `hiddenBoatRows`), `reset`, `box drain`, `box undrain`; `box remove h2` (the reload removes it).
8. A held run (`hold` mode, started with `run … &` as a child): `status` and `status --json` (`providers`, the run
   on `ssh`), `logs <run>`; `cancel <run>` ends it (its child exits with the frozen not-started path or 2, as the
   cancel gives). A second held run, ended by creating the release file: exit 0. `usage --json`: the `boat`
   provider `configured: false`, the ssh hosts with busy hours.
9. `server reload` with an `ssh.hosts[].cpus` change: in `changes`, not in `restartNeeded`.
10. SIGTERM. Then `boat-calls.log` and the `gh` log do not exist.

Two short cases on a fresh machine:

- `boat: {}` (auto) with the same tripwire: the server starts with Boat off, `boatCause: failed` (the script exits
  1), the log holds exactly one call, `limits --json`; `doctor` check 4 is `warn`; step 6 runs on the hosts.
- `boat: { enabled: true }` with the tripwire: the server starts with Boat off; `status` prints the `FAIL` line;
  `doctor` check 4 is `fail`; step 6 runs on the hosts.

The e2e test runs one server process and real bash. It is part of `npm test`.

## 8. Decisions (rev 2) and later work

The operator settled the open questions of rev 1:

1. The repo gate applies to Boat placement only, never to ssh hosts (2.3, 5.2).
2. Boat boxes still up when Boat turns off: a log line and a doctor warning (`keptRows`); no automatic stop (2.4,
   6.2).
3. A queue for busy ssh hosts: later, #82.
4. ssh hosts as each other's speed peers: later, #83. With no Boat, a host is never slow by score; steal and
   timeout failures still mark it.
5. Time estimates from ssh shards: later, #84. `ask` shows no run time for an ssh shard until then.
6. The `Boat run <id>` wording of the frozen lines waits for Release B (#69). Done in v0.13.0: `remote run <id>`, and the running line names where the shards started (CLI v1 spec §3.1).
7. `boat.enabled: true` with a failing CLI: the server starts with Boat off; `doctor`, `status`, `server status` and
   the web view show a FAIL (6.1, 6.2, 3.2, 3.4).
8. Turning Boat on by reload: later, #85. Boat on ↔ off stays restart-only (section 4).
