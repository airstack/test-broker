# test-broker remote providers: ssh hosts without Boat (#72)

Status: draft (rev 1), 2026-12-10. Tracking: #72. Before the public release; after Release A (CLI v1, v0.11.0,
`docs/specs/2026-12-cli-v1.md`). Related: #70 (several machines sharing boxes), #69 (Release B).

## 1. Goal and non-goals

Today the ssh hosts run inside the Boat side. `startBoat` (`src/tb/boat-side.ts`) returns null when `boat.maxBoxes`
is 0, or when the first `boat` call (`CliBoat.starts()`, which runs `boat limits --json`) fails for any reason other
than a 401. Then `main.ts` gives the broker no Boat side and the server no `Runs`: no `SshHosts` is made, the ssh
hosts are never used, and every remote op (`logs`, `cancel`, `boxes`, `pause`, `box`, …) answers `Boat is not set up
on this machine` (`server.ts`). Most public users will have no Boat CLI.

Goal: the remote side starts with **no providers, Boat only, ssh only, or both**. ssh only is a first-class setup:

- an ssh-only machine runs remote shards on its hosts, with the faults, quarantine, rechecks, pauses, probes and
  records that a machine with Boat has
- no Boat call (and no `gh` call for the Boat repo gate) ever happens while Boat is off
- every box command works on an ssh-only machine
- `doctor` and `box add ssh` treat ssh only as a normal setup (the #72 refusals go)
- ssh host changes apply by `server reload` with Boat off, as they do with Boat on
- nothing changes for a machine with Boat, or with Boat and ssh hosts (section 5)

Not in scope:

- several machines sharing boxes or hosts (#70)
- a general provider plugin interface (section 2.1)
- the rename of `BoatRuns` and `boat-side.ts` (PR 4, after this work: section 7)
- new placement logic: a queue (waits) for busy ssh hosts, ssh hosts as each other's speed peers (section 8)
- turning Boat on or off without a restart (section 4)
- new names for the shared settings under `boat.*` (section 6.3; Release B)

## 2. The architecture change

### 2.1 Decision: one remote side, a Boat that is off, no provider interface yet

The remote side (`BoatRuns`) always starts. Boat is a switch inside it, fixed for the life of the process:

- `BoatDeps.boatOff?: string | null`: why Boat is off; null or absent: Boat is on. `BoatRuns.boatOn` is a getter.
- With Boat off, `BoatRuns` gets `offBoat(why)` as its Boat (new in `src/core/boat.ts`): every method of the `Boat`
  interface rejects with `BoatOffError` (`Boat is off on this machine: <why>`), and `plan` is absent. No `CliBoat` is
  made. `SshHosts.boat(inner)` still sends every `ssh:` id over ssh, so the shard path, probes, cleanups and
  rechecks on hosts work unchanged.
- `BoatAuth.wrap` is not applied when Boat is off (no call to watch).
- `BoatPool` gets a new optional hook, `PoolDeps.hidden?: (b: BoxRow) => boolean`: rows the pool neither lists nor
  touches. `boxes()` leaves them out, so `boatBoxes()`, `liveCount()`, `reset()`, `sweep()`, `reconcile()` and every
  `this.pool.boxes()` in `BoatRuns` (`findBox`, `boxesView`, `status`, `takeOver`, `probeDue`, `refreshSpeed`,
  `dropDrained`, `endPauses`, `placeSsh`) see the ssh hosts only. test-broker sets `hidden: (b) => !isSshRow(b)`
  when Boat is off; ci-broker passes none. The Boat rows of an earlier Boat-on start stay in `boxes.db` as they were,
  for the next start with Boat on (reconcile then brings them in line with `boat list`).

Three layers keep Boat calls out, each enough on its own:

1. **No CLI.** Boat off by config: `startBoat` makes no `CliBoat` and calls nothing (not even the start probe).
2. **A Boat that refuses.** `offBoat` rejects every call; nothing reaches a `boat` process.
3. **Gates.** Each Boat-only path checks `this.boatOn` first and does not try (table 2.2), so a missed path shows up
   as a test failure, not as a refused call that charges a box or logs an error each minute.

Why not a provider interface now: the ssh hosts already sit behind the `Boat` interface (`SshHosts.boat`) and share
the pool's rows, placement, faults, charges, quarantine, drains, probes and speed scores (#42). Splitting that into
providers is a refactor of about 3,300 lines with no user-visible gain for #72. A provider interface becomes worth it
with a third provider or with #70; this design does not block it.

Why not rename `BoatRuns` → `RemoteRuns` now: the rename touches every file and test that names it, and would make
PRs 1-3 below conflict. It comes as PR 4, a rename only (no behavior), after they merge. Until then `startBoat` keeps
its name; its doc comment says it starts the remote side.

### 2.2 Each Boat-only concern and its gate

| Concern | Where today | With Boat off |
|---|---|---|
| sign-in (#14) | `BoatAuth` (`boat-auth.ts`); `tryRun` calls `auth.check(this.d.boat)`; `startFailed`, `shardOn` read `auth.why()` | no `wrap`; `tryRun` skips `auth.check`; `auth.view()` stays `{ signedOut: false, since: null }` |
| outage pause | `OutagePause` (`outage.ts`); `tryRun` calls `outage.check()`; `startFailed`/`shardOn` call `failed`/`ok` for Boat boxes only | `tryRun` skips `check()`; `failed` and `ok` are never reached (no Boat box) |
| the repo gate | `gate()`: owner in `boat.owners`, and `gh api repos/<repo>` says private | skipped (section 3.1): no `gh` call |
| pool environments | `poolGate()`: `envInfo`, `envCreate`, `envMakeSafe`, `publicGate` (`list`) | never called: `reserveBoat`, `moveShard`, `waitForBox` return before it |
| placement, resume, create | `reserveBoat` → `placeEach`/`pack` → `pool.place`; `replenish`, `makeRoom`; `startBox` → `pool.start` (`create`, `resume`, `extend`, `hydrated`) | `reserveBoat` returns `{ why }` at once (3.1); `moveShard` returns its why before `envOf`/`poolGate` when the ssh retry finds no host; `waitForBox` is unreachable (only Boat placement makes a wait) and gets the same early return |
| starts and budget | `pool.budget()` (`starts`); `pool.lastStarts`; the peek's `noStart` | never called; `lastStarts` stays null |
| plan snapshots, `boat limits` | `startTimers` → `snapPlan` every 15 min | `planTick` skips `snapPlan`; its `runs.db` prune still runs |
| reconcile with `boat list` | `startTimers` → `pool.reconcile()` every 5 min | not scheduled; `refreshSpeed` still runs every 5 min |
| idle stop, old boxes | `sweepWarm` → `pool.sweep` (`stop`, `delete`); `dropOffSizes` → `evict` | neither runs; `endPauses`, `dropDrained` (ssh rows are never evicted: `fixed`), `probeDue`, the ssh sweep and `tidy` still run |
| the warm pool | `sampleLoad`, `warmPlan`, `sweepWarm`; `hint` | `warmPlan()` returns `[]`; `sampleLoad` is not called; `hint` still records activity (memory only), so turning Boat on later starts with it |
| budget pressure | `pressure()` → `budgetView()` → `dayTarget` (plan snapshots) | `budgetView()` returns null; `pressure()` false |
| Boat sizes, environments | `boat.sizes`, `envOf` → `tbx-<hostId>-<pool>`, `dropOffSizes` | sizes unused (ssh placement goes by units and RAM); `envOf` is still a name for the warm activity keys, never sent to Boat |
| not-ready holds (#26) | `markNotReady`, `isNotReady` | only Boat errors set them: never set |
| quarantine stop | `pool.quarantine` stops a non-fixed box | ssh rows are `fixed`: never stopped |
| Boat-only flags | suite `avoidSlow`, `boat.packing`, `boat.sizes` | `avoidSlow` applies to ssh placement as today (`placeSsh(…, strict)`); `boat.packing` still sets a host's default `slots` (`hostCap`) and is restart-only; `boat.sizes` is Boat-only |
| receipts, records | `whereRan` `boat`/`ssh`, `planHours` 0 for ssh | unchanged: an ssh-only run is `ssh` |

The timer bodies in `startTimers` become methods, `reconcileTick()`, `sweepTick()` and `planTick()`, which
`startTimers` schedules. Tests call them directly (no sleeps).

### 2.3 Start (`startBoat`, `main.ts`)

```ts
export async function startBoat(cfg, stateDir, log, usage): Promise<{ side; runs; boatRuns; stop; afterListen; boat: { on: boolean; why: string | null } }>
```

It never returns null now.

1. `boatSetting(cfg)` (new, `machine-config.ts`): `off` when `boat.enabled` is false or `boat.maxBoxes` is 0;
   else `auto` or `on` (section 6).
2. `off`: `boatOff` is `boat.enabled is false` or `boat.maxBoxes is 0`. No `CliBoat`, no call.
3. `auto` or `on`: one `CliBoat.starts()`, as today. It works, or it fails with a 401: Boat is on (signed out is
   on, as today). Any other failure: Boat is off, `boatOff` is the error's first line (`boat off: …` in the log, as
   today). With `enabled: true` the log line also says `boat.enabled is true` (doctor fails on it, 6.2).
4. `new BoatRuns({ …, boat: on ? cli : offBoat(why), boatOff })`. `afterListen` as today: `takeOver`, `startTimers`,
   `startSsh`.

`main.ts`: `broker.setBoat(remote.side)` and `new BrokerServer(broker, remote.runs, …)` always. `reload` always gets
`remote.boatRuns`. The listening line says `boat on|off (<why>), ssh on|off (<n> host(s))`. With Boat off and Boat
rows hidden in `boxes.db`, one more line: `boat off: <n> Boat box row(s) kept as they are in boxes.db (not managed
while Boat is off; a box that was up stays up until its ttl: boat stop, or start once with Boat on)`.

### 2.4 No providers

The remote side exists but has nothing to place on: Boat off and `ssh.on` false. `tryRun` and `peek` answer first,
before the gate and the activity record: `{ why: 'Boat is not set up on this machine' }`, the exact text the broker
gives today (so `usage`'s `whereReason` stays `remoteNotSetUp`). The broker keeps its own `!this.d.boat` branch for
tests that build a `Broker` with no side. A reload that adds ssh hosts makes the side usable at once (section 4).

### 2.5 How a test proves no Boat call

- `test/fail-boat.ts` (new): `failBoat()` returns `{ boat: Boat, calls: string[] }`. Every method records its name
  and throws `assert.fail(\`Boat.${name} called with Boat off\`)` (a `Proxy`, so a method added to `Boat` later is
  covered). `writeFailBoatBin(dir)`: a `boat` script that appends its argv to `<dir>/boat-calls.log` and exits 1,
  for tests of a whole server process. A `gh` script that does the same, put first on the server's `PATH`.
- Unit (`test/tb/ssh-only.test.ts`, in process): `BoatRuns` with `boat: failBoat().boat` and `boatOff: 'test'`,
  the fake ssh (`test/fake-ssh.ts`), two hosts. It drives: `startSsh`; asks that fit, that half fit and that do not
  fit; a host fault and a move to the other host; a hang; a host down and back; a quarantine and its recheck; a
  probe; `reconcileTick`, `sweepTick`, `planTick`; pause, resume, reset, `box show`, `boxes`; a reload that adds and
  removes a host; `stop()`. Then `calls` is empty.
- A Boat row in `boxes.db` before the start (state `idle`, a Boat id): after the same steps it is unchanged
  (`hidden`), and no box command finds it.
- `boat.enabled: false` and `auto` with a failing `boatBin`: the e2e test (7.2) counts the lines in
  `boat-calls.log`: 0 with `enabled: false`; exactly 1 (`limits --json`, the start probe) with `auto`.

## 3. Behavior with ssh only

### 3.1 Placement (`reserve`, `reserveBoat`)

- `gate()` (the `boat.owners` and private-repo check) is skipped when Boat is off. It guards what goes to Boat, a
  third party's sandboxes, and costs a `gh api` call; an ssh host is the operator's own machine. With Boat on it runs
  as today, for ssh runs too (section 5; open question 8.1).
- `ssh.mode on`: every run puts its shards on the hosts first (`placeSsh`), as today. `trial`: only the picked share
  of the runs does; the others run here (there is no Boat to take them). `doctor` warns on `trial` with Boat off.
- Shards that do not fit: `reserveBoat` gets them and, with Boat off, returns at once. The run takes no host (the
  ssh picks are undone, as today) and the ask goes on to the local check. The why names the cause:
  - a shard no host could ever hold: `ssh: no host holds <shard> (<units> unit(s), <MB> MB); Boat is off on this
    machine`
  - else: `ssh: no room now for <k> of <n> shard(s) (<host> busy|down|paused|quarantined|…, from boxView); Boat is
    off on this machine`
- A repo or suite with `remote.ssh: false`: `Boat is off on this machine, and this suite does not use ssh hosts`.
- A run is all ssh or not remote at all. A shard placed again (a host fault, a hang, a host that did not take it)
  goes to another host, never Boat; with none free, `moveShard` returns `no other ssh host free now (Boat is off on
  this machine)`, and the shard ends as today when there is no other box.

### 3.2 Commands

| Command | ssh only |
|---|---|
| `ask` | The peek (`peek()`): each shard `ssh` (`now on ssh host ssh-<name>`, mode `on`) or `none` (`no box now (it would run here)`); `pool` all zeros; `budget` null; a new field `boatOff: <why>`. The text says `ssh hosts: <n> shard(s)` instead of `boat: …`, and has no `pool:` or `budget:` line. Exit code by `askExit`, unchanged. |
| `run` | Shards that fit go to the hosts; else the run goes here (a lease), or exit 75 busy, or 76 advised, as today. Every section 3.1 line of CLI v1 stays byte-for-byte (they say `Boat run <id>` also for a run on ssh hosts; Release B renames). Two warn lines that are not frozen name the hosts for a run with every shard on ssh: `running on ssh hosts: <id> (<n> shard(s)); Ctrl-C cancels it` and `the remote run did not start in time; asking again to run here`. A Boat or mixed run keeps today's lines. The `boat` answer gets a new field `where: 'boat' \| 'ssh'` (added, as `runId` was in Release A). |
| `status` | `--json`: `boat` is always an object now (it was null with Boat off): the same fields, `starts` null, `warm` `[]`, `outage` and `auth` at rest, plus a new `providers: { boat: { on, why }, ssh: { on, mode, hosts } }`. Text: the runs and boxes as with Boat; no `Boat paused` line; one line `remote: ssh hosts only (Boat off: <why>)`. With no providers: `runs and boxes: no remote provider on this machine (Boat off: <why>; ssh.mode off)`. An older server's `boat: null` still prints `Boat is not set up on this machine`. |
| `logs`, `cancel` | Work on ssh runs (the server now always has `Runs`). |
| `box list` | The hosts, as today. A note when Boat rows are hidden: `<n> Boat box row(s) not shown: Boat is off`. `boxes` (alias) prints its old text with the hosts. |
| `box show`, `pause`, `resume`, `reset <box>` / `--all`, `probe` | Work on hosts, as today. A hidden Boat box: `no box <q> in the pool (Boat is off on this machine; its Boat boxes are not managed)`, exit 1. |
| `box add ssh` | Step 1 (the Boat refusal) goes. Against an older server (hello `ssh: needs-boat`), the reload's `restartNeeded` says so, as today. |
| `box remove` | Unchanged. |
| `usage` | Reads `runs.db` (no server). The `boat` provider stays in `providers` (schema unchanged) with `configured: false` when Boat is off by config, or when it is `auto` with no `boat limits` snapshot in `runs.db` in the last 30 days and no Boat box events in the window. The text leaves out the Boat provider line and the Boat pool lines when Boat is not configured and has no figures in the window. |
| `hint` | Exit 0, as always; recorded in memory only. |
| `doctor` | Section 6.2. |
| `server status` / `hello` | `hello` adds `boatWhy: string \| null` and `sshHosts: number`. `boat: on\|off`; `ssh: on\|off` (a new server never says `needs-boat`; the client still reads it from v0.11). Text: `boat: off (<why>); ssh hosts: on (<n>)`. |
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
- pills: a `Boat off` pill (muted, not `bad`) when `providers.boat.on` is false and ssh hosts are on.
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
| Boat-only `boat.*` keys (6.3) | applies | kept in the config in use; no effect until a start with Boat on |

Boat on ↔ off stays restart-only:

- **On → off** would leave Boat runs running, boxes up and billed, claims and the warm pool's boxes with no one to
  stop them; doing it safely is a drain, which a restart already is (it cancels the runs, `takeOver` sets the rows).
- **Off → on** needs the start path: the CLI probe, `BoatAuth.wrap`, the `CliBoat` inside `SshHosts.boat` and the
  pool, the Boat rows shown again and reconciled with `boat list`, the timers. Swapping the Boat object under a live
  pool and its in-flight calls is a new class of bug for a rare operator action.
- `auto` with a Boat CLI that failed at start: a reload does not retry it. `restartNeeded` lists `boat (off since
  the start: <why>)` when the new config changes any Boat-only key, so the operator knows the change waits.

Code (`reload.ts`): `planReload(cur, next, boat: { on: boolean; why: string | null })` replaces the `boatSide`
boolean. The branch that made every `ssh` change restart-only when the side did not start goes. The on/off test
uses `boatSetting()` on both configs (`off` ≠ not `off`), and keeps `boat.enabled` and `boat.maxBoxes` as they are
in `use`. `reload()` always runs inside `exclusive()`: the remote side always exists. `RESTART_KEYS` gains
`boat.enabled`.

## 5. Compatibility

For a machine with Boat on (Boat only, or Boat and ssh hosts), nothing a user or airship sees changes:

- placement, waits, the warm pool, the outage pause, sign-in, budget steering, the repo gate (also for ssh runs),
  records and receipts: the same code paths, gated by `boatOn` true.
- every CLI v1 section 3 rule holds: the `run` argv and exit codes, every frozen line byte-for-byte (on ssh-only
  machines too), `run --json` and `ask --json` (fields added only: `boat.where`, `peek.boat.boatOff`), `usage` and
  `test-broker-usage/2` (no field removed or renamed), `status --json` (fields added only), the old commands and
  their output, the env vars, the remote script interface, `test-brokerd` running `main.ts`, the socket ops (no new
  field changes an old op; no new op is needed), `.test-broker.json` with `boat` or `remote`, the exports of
  `cli.ts`.
- `boat.maxBoxes: 0` still means Boat off. A config with no `boat.enabled` behaves as today (`auto`).
- `status --json` `boat` is an object where it was null with Boat off. A reader that took `boat: null` as "Boat
  off" must read `providers.boat.on` (`install.sh` only waits for an answer; airship machines have Boat on).
- `boxes.db`: no schema change. Boat rows are left alone while Boat is off.
- `BoatPool` (`src/core/`, shared with ci-broker): one optional hook added; ci-broker passes none.
- The changes in behavior are all on a machine where Boat is off: ssh hosts run, box commands work, ssh reloads
  apply, `doctor` and `box add ssh` accept ssh only, the budget check is off, the repo gate is skipped.

## 6. Config

### 6.1 `boat.enabled`

| Setting | Meaning |
|---|---|
| unset, or `"auto"` (default) | today's rule: on when the `boat` CLI answers at the start (a 401 too), else off |
| `true` | on; a CLI that fails at the start still starts the server with Boat off (ssh hosts and runs here go on), the log says so, and `doctor` fails |
| `false` | off: no `boat` call at all, from the server or from `doctor` |
| `boat.maxBoxes: 0` | off, as today (the same as `false`) |

- `boat.enabled: true` with `boat.maxBoxes: 0`: a config error (`boat.enabled is true, but boat.maxBoxes is 0`).
- No `boat` CLI and no setting: `auto` finds no CLI (ENOENT at the one start probe): Boat off, ssh hosts on if
  listed. No error; `doctor` says `ok` when ssh hosts are on (6.2).
- `parseMachineConfig`: `enabled` is a special key in the `boat` object (true, false or `"auto"`).
  `MACHINE_DEFAULTS.boat.enabled = 'auto'`. `config show` shows it.

### 6.2 doctor (`cmd/setup.ts`)

`boatSide()` becomes `remoteSide(cfg, srv, cli)`: `{ boat: { on, why }, ssh: { on, mode, hosts } }`, from `hello`
(`boat`, `boatWhy`, `ssh`) when the server is up; with the server down from the config and, unless Boat is off by
config, one `boatCli()` call (as today).

Check 4 (`boat`), new rules:

| Case | Status |
|---|---|
| Boat on, CLI signed in | ok (as today) |
| Boat on, signed out; or the CLI fails from this shell | warn (as today) |
| Boat off by config (`enabled: false` or `maxBoxes: 0`), ssh hosts on | ok: `Boat is off (<why>); runs go to ssh hosts, then here` |
| Boat off (`auto`, no CLI or it failed), ssh hosts on | ok, same text |
| Boat off, no ssh hosts | warn: `no remote provider: every run is here` (as today's off warn) |
| `boat.enabled: true`, Boat off | fail: `boat.enabled is true, but <why>`, fix: install or sign in to the CLI, or set it to auto or false |
| Boat off, `ssh.mode: trial` | warn: `ssh.mode is trial and Boat is off: only <share> of the runs use the hosts, the rest run here`, fix: `ssh.mode on` |

The `#72` fail goes. Checks 5 and 6 do not change.

### 6.3 Shared settings under `boat.*`

Some `boat.*` keys apply to ssh hosts too. The docs list them under "ssh hosts" with Boat off:

- shared: `startDeadlineSec`, `silentSec`, `artifactsMaxMb`, `infraExitCodes`, `infraFailWindowSec`, `speed.*`,
  `packing` (a host's default `slots`), `hostId` (the warm activity keys, and `machine.id` in `usage`)
- Boat only: `maxBoxes`, `startsReserve`, `idleStopMin`, `shortIdleMin`, `hintTtlMin`, `maxWaitSec`,
  `stoppedDeleteHours`, `ttlSec`, `sizes`, `outageFails`, `outageWindowMin`, `outagePauseMin`, `owners`

Moving the shared keys to a `remote` object is Release B work (8.6).

## 7. Delivery

PRs into `main`, each reviewed by a subagent that did not write it. A minor release (`v0.12.0`) when PRs 1-3 are
merged and the full suite passes.

### 7.1 PRs

1. **PR 1, the server (core).** `offBoat` and `BoatOffError` (`core/boat.ts`); `PoolDeps.hidden` (`core/boatpool.ts`);
   `boat.enabled` and `boatSetting()` (`machine-config.ts`); `BoatDeps.boatOff`, `boatOn`, every gate of 2.2,
   `reconcileTick`/`sweepTick`/`planTick`, the no-provider answer (2.4), the whys of 3.1, `peek` with Boat off,
   `status().providers` (`boat-side.ts`); `startBoat` never null, the hidden-rows log line (`boat-side.ts`,
   `main.ts`); `hello` fields (`main.ts`); `planReload`/`reload` (`reload.ts`); `BoatSide.boatOn` and the budget
   gate (`broker.ts`); `boat.where` on the answer. Tests: `test/fail-boat.ts`, `test/tb/ssh-only.test.ts`, the
   reload cases in `test/tb/reload.test.ts`, a `core` test of `hidden`.
2. **PR 2, the client, reports and docs.** `doctor` (`remoteSide`, check 4), `box add ssh` step 1 removed
   (`cmd/setup.ts`, `cmd/box.ts`); `server status` text (`cmd/server.ts`); `status` text, `ask` peek text, the two
   `run` warn lines (`cmd/runs.ts`, `cmd/run.ts`); `usage` `configured` and text (`usage.ts`); the web view (3.4);
   help texts in `cli.ts` that name #72; README ("Limit in this release" goes; an ssh-only quick start),
   `docs/test-broker.md` (doctor check 4, `box add ssh` step 1, `server status`, Reload step 2, "ssh hosts": a
   "Without Boat" part with 3.1-3.3 and 6.3, the "Not ssh" bullet goes), DEVELOPMENT.md (the module map lines of
   `boat-side.ts`, `ssh-hosts.ts`, `boat.ts`, `boatpool.ts`; "The config in use" table: Boat on/off is
   restart-only; Testing: `fail-boat.ts`). Built in parallel with PR 1 against the fields this spec names (fake
   servers, as `test/tb/server-cmd.test.ts` does); merged after PR 1.
3. **PR 3, the end-to-end test** (7.2). Written in parallel; it passes once PR 1 and PR 2 are in.
4. **PR 4, the rename** (after v0.12.0): `BoatRuns` → `RemoteRuns`, `boat-side.ts` → `remote-side.ts`, `startBoat`
   → `startRemote`, `BoatSide` → `RemoteSide`, `BoatDeps` → `RemoteDeps`. No behavior change; `install.sh` restarts
   the server for it.

PR 1 changes the server's files only, PR 2 the client's, the reports and the docs, so they do not conflict. PR 1
also updates the `hello` test in `test/tb/server-cmd.test.ts` (it expects `ssh: needs-boat` today). PR 3 touches
tests only.

### 7.2 The end-to-end test (`test/tb/ssh-only-e2e.test.ts`)

One machine, ssh only, a real server process, with the fake ssh and Boat and `gh` tripwires:

1. Temp dirs as in `server-cmd.test.ts` (`machine()`). Fake ssh hosts `h1` (4 CPUs, 8 GB, 2 slots) and `h2` (2 CPUs,
   4 GB), with the `hostbin/git` that allows `file` only (as `ssh.test.ts`). `writeFailBoatBin(dir)` and the `gh`
   tripwire, first on the server's `PATH`.
2. Machine config: `{ boatBin: <tripwire>, boat: { enabled: false }, ssh: { mode: 'on', minFreeGb: 0, sshBin,
   scpBin, hosts: [h1] } }` (speed probes at 1 MB, as `ssh.test.ts`).
3. A repo from `makeOrigin` (`test/harness.ts`) with `.test-broker.json` using the `remote` key, a committed remote
   script (`REMOTE` from `ssh.test.ts`, moved to a shared fixture), and a suite of two shards of 1 unit.
4. Spawn `test-broker server run`; wait for `listening`. `server status --json`: `boat: off`, `ssh: on`,
   `boatWhy` set. `doctor --json`: check 4 is `ok`.
5. `box add ssh h2 --host h2 --cpus 2 --mem-gb 4`: exit 0, the reload adds it (no restart needed).
6. `run all -- …` in the worktree: exit 0, the receipt names `ssh:h1`/`ssh:h2`, `--result-file` says `pass`,
   `where: remote`. `ask all --json`: shards `ssh`. A suite with a shard bigger than any host: runs here, the why
   says `no host holds`.
7. Every box command on `ssh-h1`: `box list` (and `--json`), `box show`, `box probe`, `box pause --for 1h`, a `run`
   that avoids it, `box resume`, `box reset`, `box reset --all`; the old `boxes`, `reset`, `box drain`, `box
   undrain`; `box remove h2` (the reload removes it).
8. `status` and `status --json` (`providers`), `logs <run>`, `cancel` of a held run, `usage --json` (`boat`
   provider `configured: false`, ssh hosts with busy hours).
9. `server reload` with an `ssh.hosts[].cpus` change: in `changes`, not in `restartNeeded`.
10. SIGTERM. Then `boat-calls.log` and the `gh` log do not exist.

A second, short case: `boat: {}` (auto) with the same tripwire: the server starts with Boat off (`boatWhy` from the
script's exit), the log holds exactly one call, `limits --json`, and step 6 runs on the hosts.

The e2e test runs one server process and real bash. It is part of `npm test`.

## 8. Open questions

1. **The repo gate on a machine with Boat on.** Today `boat.owners` and the private-repo check also keep repos off
   the ssh hosts. This spec keeps that with Boat on (no change for a Boat user) and drops it with Boat off. So
   turning Boat on can take ssh hosts away from a repo. Should the gate apply to Boat placement only, everywhere?
2. **Boat boxes left up when Boat turns off.** A Boat box that was idle at the restart stays up (and billed) until
   its ttl (7 days by default). This spec logs it and notes it in `box list`. Should `doctor` warn too, or should a
   start with Boat off by config stop known running Boat boxes once (one Boat call, against "no call")?
3. **A queue for ssh hosts.** With Boat there is a wait for a busy box (`waitPlan`); ssh placement takes free room
   only. On an ssh-only machine a second run often goes here while a host frees in a minute. A wait for hosts is new
   placement logic: a separate issue?
4. **Speed on ssh only.** Run and probe scores compare an ssh host with Boat boxes only (`boxspeed.ts`, `probe.ts`).
   With no Boat, a host is never slow by score; only steal and timeout failures mark it. Make hosts each other's
   peers when Boat is off?
5. **Time estimates.** `eta.add` learns from Boat shards only, so `ask` shows no run time for ssh shards. Learn from
   ssh shards when Boat is off (they are the only remote times)?
6. **Names.** The frozen lines say `Boat run <id>` for ssh runs, and the shared settings live under `boat.*`. Both
   wait for Release B (#69): confirm that is acceptable for the public release.
7. **`boat.enabled: true` with a failing CLI.** This spec starts with Boat off and fails `doctor`. Refusing to start
   is the other choice: louder, but it stops ssh hosts and the local leases too.
8. **Turn Boat on by reload.** Restart-only here (section 4). Worth it later, for an operator who installs the CLI
   on a busy machine?
