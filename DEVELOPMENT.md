# Developing test-broker

For someone changing the code. What it does and how to use it: [README.md](README.md) and
[docs/test-broker.md](docs/test-broker.md). The opt-in ci-broker: [ci/README.md](ci/README.md).

## Basics

- Node 24 or later runs the `.ts` files directly (type stripping). There is no build step and there are **no
  runtime dependencies**. `npm install` (or `pnpm install`) only adds `typescript` and `@types/node` for the
  typecheck.
- Use only erasable TypeScript: no enums, namespaces or parameter properties. Imports use `.ts` extensions.
- Run the tests through test-broker: see [Running tests](#running-tests). `npm test` is the plain run (`node --test`
  over `test/**/*.test.ts`), for CI. `npm run typecheck` runs `tsc --noEmit`.
- `npm run test:root` runs ci-broker's root install scripts as root in a throwaway docker container
  (`test/ci/docker-root/`; needs the docker group, not sudo). Not part of `npm test`. Run it after any change under
  `ci/scripts/`, `bin/ci-*` or the units.
- A few ci-broker tests need Docker (local container runs); they fail on a machine without it or with a different
  user-namespace setup.

## Running tests

This repo runs its own tests through test-broker. The dev box is shared: parallel test runs from agents overload
it. test-broker admits a run by load, and sends the full suite to remote boxes when one is free.

| command | what |
|---|---|
| `npm run test:broker` (`scripts/test.sh test`) | the full suite: on remote boxes, else here with a lease |
| `npm run test:file -- <file>...` (`scripts/test.sh test-file <file>...`) | one or more test files, here |
| `npm run typecheck:broker` (`scripts/test.sh typecheck`) | `tsc --noEmit`, here (needs `npm install`) |

- Give file paths from the repo root. `node --test` flags may come before the files, for example
  `npm run test:file -- --test-name-pattern=reload test/tb/reload.test.ts`.
- **Exit 75** means busy: nothing ran. Do other work, then try again later (the message says when).
- **Exit 76** means advised against: nothing ran. Read the advice it prints. It usually names an earlier pass of the
  same code, or tells you to run only the files you changed.
- Never pass `--here` (or `--no-boat`) to get past a busy answer. Never use `TEST_BROKER_OFF` for it either.
- Any other code is the tests' own: 0 passed.
- Run `npm test` (or `node --test` directly) only in CI, or when the broker is down. `scripts/test.sh` runs the
  direct command by itself when `test-broker` is not on the `PATH`, or when `CI` or `TEST_BROKER_OFF` is set.
- `npm run test:root` never goes through the broker (it needs Docker as root; see above).

How it works:

- `.test-broker.json` has three suites. `test` is heavy (steering judges it, and it does not fall back to a run here
  when its remote run does not start). Its two remote shards: `boat-side` (`test/tb/boat-side.test.ts` alone, 1
  unit) and `rest` (every other file, 2 units). One file runs its tests one after another, and `boat-side` takes
  about as long as all the other files together (250 to 500 s), so a split by directory does not make it faster.
  `test-file` and `typecheck` run here only.
- `scripts/test.sh <suite> [args]` runs `test-broker run <suite> [args] -- scripts/test.sh --direct <suite> [args]`.
  The direct command runs `TEST_BROKER_CPUS` files at a time (test-broker sets it for a run here; default 4).
- `.test-broker/remote.sh` runs one shard on a remote box: the checkout from the run's bundle, no install (there are
  no runtime dependencies), then `node --test --test-concurrency=$CIB_CPUS` over the shard's files.
  `scripts/test-files.sh` turns the shard's specs (a dir, a file, `!<path>` to leave out) into the file list. The box
  needs Node 24 or later and git. Its exit codes: 89 to 92 and 96 are the box's faults (`infraExitCodes`); a test exit
  of 97, 98, 255 or an infra code becomes 1.
- A box's clone has no tags, and `test/tb/install-cmd.test.ts` needs `git describe --tags`. So `scripts/test.sh`
  sends the release tag below HEAD as `TB_RELEASE_TAG` (`remote.passEnv`), and `remote.sh` adds it to the box's clone.
- A new test file needs no config change: the `rest` shard takes every file but `boat-side`.
  `test/tb/dogfood.test.ts` checks that the shards cover each test file exactly once.
- This repo is public, so the repo gate keeps it off Boat (Boat takes only private repos whose owner is in
  `boat.owners`). Since #72 the gate is Boat's only: the shards go to the ssh hosts. With no ssh host free, a light
  suite runs here with a lease; a heavy one (`test`) whose remote run does not start exits 75 (busy: try again later).

## Releases

- The git tag is the version: `vX.Y.Z` (semver), an annotated tag on a commit of `main`. `package.json` has no
  version, so a release needs no version-bump PR.
- Cut one from `main` at `origin/main`, after the PRs it holds are merged:
  ```bash
  git checkout main && git pull
  scripts/release.sh v0.3.0
  scripts/install.sh
  ```
  `release.sh` checks the tag is above the last one, pushes it, and makes a GitHub release whose notes list the
  PRs merged since the last tag. `install.sh` prints the version (`git describe`; a commit after the last tag
  shows as `v0.2.0-3-gabc1234`).
- `release.sh` also attaches the release tarball, `test-broker-vX.Y.Z.tar.gz`, made by `scripts/pack.sh vX.Y.Z`:
  `git archive` of the tag without `test/`, plus `VERSION` (the tag), `RELEASE` (the commit) and `SHA256SUMS` (every
  other file; `install.sh` refuses an unpack that does not match it). It is the install with no clone (README,
  Install): unpack it and run its `scripts/install.sh`. Make one by hand with `scripts/pack.sh <tag or commit> <out
  dir>`. The order in `release.sh`: the local tag, then the pack (a failure deletes the local tag; nothing is
  public), then the push, then a **draft** release with the tarball in one step, then publish. So a public release
  always has its tarball; a failure says what to run next.
- Why not `npm install -g`: Node does not strip types from `.ts` files under `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), and test-broker has no build step. npm would also need a version
  in `package.json` (a version bump per release) and, with a system Node, root for its global prefix. The tarball
  keeps the tag as the only version and installs into `~/.local/share/test-broker`, as a clone does.
- Bump: patch for fixes, minor for new features or behavior changes, major once there is a stable interface to
  break (`test-broker usage --json`, schema `test-broker-usage/2`: only add fields to it; the CLI's exit codes).

## Layout

| dir | what | may import |
|---|---|---|
| `src/core/` | shared by both brokers | only `src/core/` |
| `src/tb/` | test-broker | `src/core/`, `src/tb/` |
| `src/ci/` | ci-broker (opt-in, experimental) | anything |

`test/core/layout.test.ts` checks these rules. Tests mirror the layout: `test/core/`, `test/tb/`, `test/ci/`; fakes
and shared fixtures are in `test/` and `test/fixtures/`.

## Module map

Core (`src/core/`):

| file | does |
|---|---|
| `boat.ts` | the `Boat` interface and the Boat CLI wrapper (`CliBoat`); `offBoat(why)`: a Boat that rejects every call with `BoatOffError` (Boat off, #72) |
| `frames.ts` | turns `boat exec` JSON frames back into output and an exit code |
| `boatpool.ts` | a broker's own Boat pool: `setState`, `place`, budget, reconcile, idle stop, quarantine, `resetBox`; reads `PoolCfg`; hooks `fixed` (not Boat's boxes), `keep` (never deleted) and `hidden` (rows the pool neither lists nor touches: the Boat rows while Boat is off, #72) |
| `boxes-db.ts` | the boxes table: `BoxTable` (on any open SQLite file), `BoxesDb` (a file with just that table), `BoxStore` |
| `clikit.ts` | the CLI kit: a command table, the pre-scan for the command path, standard parsing (`util.parseArgs`, our own checks, "Did you mean"; `renamed`: removed names that suggest their new one), raw commands, grouped help for 100 columns, color per stream, `--json` errors |
| `completion.ts` | shell completion scripts (bash, zsh, fish) made from a kit command table: commands, flags, an arg's `choices`, and an arg's `complete` kind listed at completion time by `<app> __complete <kind>` |
| `boat-commands.ts` | the shell commands run on a box: run a shard through the wrapper, kill a slot, the seed probe, artifacts |
| `mirror.ts` | one bare mirror per repo (URL passed on every fetch, hooks/fsmonitor off); by-sha fetch; bundles; `cloneForRun`; gated gc; `isMerged`; per-repo mutex; `repoDir` |
| `snapshot.ts` | the working tree as a commit (temp index), head candidates, the bundle stream |
| `summary.ts` | shard results → the receipt (text, markdown, JSON) |
| `shell.ts` | `q`: shell single-quoting |
| `ssh.ts` | `spawnRun`; `SshHost`: one host over `ssh -o BatchMode=yes` with a box's calls (exec, upload, download) |
| `wrap/cib-wrap.sh` | the generic wrapper uploaded to every remote run |

test-broker (`src/tb/`):

| file | does |
|---|---|
| `cli.ts` | the `test-broker` client's entry point: the command table (from `cmd/*.ts`), handed to the kit; re-exports what other modules and tests import |
| `cmd/run.ts` | the Run tests group: `run` (ask, then run here, follow the remote run, or exit 75; signals; the result file `test-broker-result/1`, one outcome per exit path), `ask`, `hint` |
| `cmd/runs.ts` | the Runs group: `status` (text and `--json`), `logs`, `cancel`, `usage` |
| `cmd/box.ts` | the Boxes group: `box list`, `box show`, `box pause`, `box resume`, `box reset <box>` (`--drain`: the `resetDrain` op) / `--all`, `box probe`, `box add ssh` and `box remove` (the machine config changed through `cmd/setup.ts`). The old names are gone (`RENAMED` in `cli.ts`, #69) |
| `cmd/setup.ts` | the Setup group: `config path`, `config show`, `config check`, `doctor` (its checks: `remoteSide` from the server's `hello`, or the config and the `boat` CLI, then `boatChecks`, #72; `sshHostCheck` through `SshHost`). The safe write of the machine config (`readConfigFile`, `writeConfigFile`: the symlink's target, a backup with the newest 5 kept, a temp file and a rename, nothing written when it changed meanwhile) and `applyConfigChange` (parse, `--dry-run`, write, reload when the server reads that file) |
| `cmd/server.ts` | the Server group: `server run` (imports `main.ts` only then), `start`/`stop`/`restart` (`systemctl --user`, the no-unit and no-bus answers, `--yes`), `status` (the `hello` op), `reload`, `logs` (the file) |
| `cmd/install.ts` | `server install` / `server uninstall` (the user units from `scripts/*.service`, the same text as `install.sh`; `installRoot`: the `current` link of a release) and doctor's `serviceCheck` |
| `cmd/complete.ts` | `completion <shell>` and the hidden `__complete <kind>`, kind `box` or `suite` (box names only from a server that answers within 0.5 s) |
| `cmd/common.ts` | shared by the commands: `Conn` (the socket), the lenient `parseFlags`, the server-down answers, `request` |
| `boxstate.ts` | one state model for a box (`boxView`: the state shown and every reason it is out, with until when) and `usable` / `recheckUsable` / `probeUsable`, which every placement, probe and recheck asks |
| `version.ts` | the installed release (`VERSION`), its server code's hash (`SERVER_TREE`), `versionMatch` |
| `main.ts` | test-brokerd: the machine config, the broker, the socket, SIGHUP; `runServer()` (run when it is the program, as `bin/test-brokerd` runs it, or by `server run`) |
| `server.ts` | the unix socket: newline-delimited JSON; a connection holds its lease until it closes; `hello` and `reload` through `ServerCtl` |
| `reload.ts` | `server reload` and SIGHUP: `planReload` (the change lines, the restart-only keys kept) and the swap inside the Boat side's queue |
| `broker.ts` | answers asks, keeps the leases, hands Boat runs to the Boat side |
| `admit.ts` | the local half of an ask: locks, then load |
| `boat-side.ts` | the remote side (Boat and the ssh hosts; PR 4 renames it `remote-side.ts`): reserve boxes, run shards, the queue, faults and re-runs. It starts in every case; Boat is a switch inside it (`boatOff`), fixed for the life of the process, and each Boat-only path checks it first (#72) |
| `repo-config.ts` | `.test-broker.json` (key `remote`; the old key `boat` is an error naming `remote`, #69; the parsed `RepoConfig` keeps its internal field names) |
| `machine-config.ts` | `~/.config/test-broker/config.json` over defaults (`boat.enabled`: `"auto"`, true or false); state and socket paths |
| `providers.ts` | the remote providers as the server reports them (`BoatState`, `RemoteProviders`, `boatSetting`, `boatFail`, #72), and `NOT_SET_UP`, the one text for no provider (the ops, the broker, `status`, `usage`): types and pure helpers only, so the client imports it with no server code |
| `runs-db.ts` | `runs.db`: every run, box state changes, `boat limits` snapshots, probes |
| `usage.ts` | the `usage` report |
| `steer.ts` | steering heavy runs (sameTree, sameCode, perWorktree (log only), budget) |
| `eta.ts` | how long a shard takes (the queue's waits, the start cost) |
| `warm.ts` | the warm pool's target |
| `boxspeed.ts`, `probe.ts` | box speed scores, idle-box probes, box flags (drains, pauses, `scoreFrom`) |
| `ssh-hosts.ts` | ssh hosts (#42): their rows in the pool (`ssh-<name>`, never started, stopped or deleted), their room, trial picks, the Boat interface that sends `ssh:` ids over ssh (with Boat off its inner Boat is `offBoat`, #72), and a reload's hosts (`reconfigure`: added, removing, replaced once free) |
| `outage.ts` | the Boat outage pause |
| `housekeep.ts` | the state dir's disk use (compress, delete, seeds) |
| `logsum.ts` | a shard's output in short |
| `history.ts` | past run durations per repo + suite + where |
| `paths.ts` | the wrapper's path |

ci-broker shared (`src/ci/`):

| file | does |
|---|---|
| `cli.ts` | the `ci-broker` client: argument parsing, usage text, dispatch to the commands |
| `config.ts` | the two layouts: single's file, split's root `config.json` + the operator's `tuning.json` (allowlist, no path keys); trust validation; `reloadLive` at every submit; `resolveResources`, `serves` |
| `install-conf.ts` | the strict `install.conf` reader (same fixtures as the bash one), `derivePaths` (every split path) |
| `credentials.ts` | the daemon's GitHub token (file / `tokenCmd`), the env of each `gh`/`git`/`boat` child, job secrets, the secret ≠ credential check |
| `db.ts` | ci-brokerd's SQLite schema and every query (the boxes table through `core/boxes-db.ts`) |
| `profile.ts` | profiles (validation of every key; split: operator files read with O_NOFOLLOW into a daemon-owned snapshot), shard plans, `localCommand` (the `{cmd}` rule), the job key (lane, env class) and profile hash |
| `local.ts` | flocks (the local slot, the one-daemon lock), `dockerArgs` per lane, `nonoArgv`, container and host runs |
| `runner.ts` | `runner add/rm/ls/migrate` over `sudo -n ci-broker-runnerctl`, `update`, `switch-to-split`, `drain --wait`, single's `install` |

ci-broker daemon (`src/ci/daemon/`):

| file | does |
|---|---|
| `main.ts` | entry: the one-daemon flock, start refusals, the local socket (split: dir check), the GitHub door, recovery, timers, `--warm-mirrors` |
| `daemon.ts` | wires the parts together from `DaemonDeps` (incl. the trust parts); `status()`, `drain()`, `unblock()` |
| `github-api.ts` | `gh api -i` calls, the parser, strict readers (a missing field is `Missing`), rate limits, 5xx retries |
| `trust.ts` | the admission checks of both doors, the tier cache and offline rule, limits, the per-run cache, tickets |
| `local-door.ts` | the local door's admission and routes: `/hello`, `/trust*`, `/doctor`, `/daemon-log`, `/admin/seed`, the banner |
| `gh-door.ts` | the GitHub door: its socket, its route table, forced job fields, `run_uses`, tickets on reads |
| `watchdog.ts` | the tick (tiers, blocks, watch errors), the door re-check, the public-network probe, `unblock` under its mutex |
| `files-tar.ts` | `files.tar`: a regular-files-only walk of a job dir, streamed through `tar --no-recursion` |
| `ctx.ts` | `Ctx`: what the parts share (config, DB, injected clock, load, git, gh, lock) |
| `server.ts` | HTTP/1.1 + JSON over the unix socket; NDJSON streams |
| `jobs.ts` | submit (reuse / join / new), bundles, interests and pins, cancel, shard end (retry and attribution), job end, timeouts, retention |
| `scheduler.ts` | the scheduler loop: placement mode, fair turns, candidates per resource kind |
| `shard.ts` | runs a placed shard in the background; scrubbed output to the log and stream; abort |
| `resources.ts` | `Placement`, `Outcome`, the `Executor` interface, the kind order |
| `exec-local.ts` | a whole mode on this machine: a `--shared` clone, container or host, job secrets by name, regular-only artifacts, `removeTree` |
| `exec-boat.ts` | a shard on a Boat box: start, upload, run, kill, artifacts (the commands: `src/core/boat-commands.ts`) |
| `exec-ssh.ts` | a shard on an ssh host slot; the token line on stdin (`spawnRun` is in `src/core/ssh.ts`) |
| `exec-github.ts` | a whole mode on GitHub-hosted CI: dispatch, find, poll, log, download, cancel |
| `checks.ts` | `ci-broker check`: the profile's check shard on one resource; health updates |
| `recovery.ts` | daemon start: re-queue running shards, kill leftovers, free slots |
| `statuses.ts` | commit statuses: rules, descriptions, posting with `gh api` |
| `stream.ts` | `stream.ndjson` per job: numbered events, replay, live subscribers |
| `scrub.ts` | token scrubbing, line by line |
| `timers.ts` | the tick, Boat reconcile + sweep, pruning |

ci-broker client (`src/ci/client/`):

| file | does |
|---|---|
| `http.ts` | transport over the socket: JSON requests, NDJSON streams, streamed upload, `files.tar` download; `PROTOCOL`; `TrustRefused` (exit 77); `pickClient` (split's socket, then single's); `GhDoorClient` (`/gh/*` with the run's claims and the ticket) |
| `admit.ts` | `ci-broker admit`: the pre-job hook's client (0 / 77 / 2) |
| `dispatch.ts` | `ci-broker dispatch`, `argsDigest` (shared with the daemon) |
| `submit.ts` | `ci-broker submit`: ask (waiting out a switch drain), bundle, follow with an interest (one re-submit when the daemon changed), receipt, `files.tar` for a split daemon, signals |
| `receipt.ts` | the receipt text and the exit code |
| `github.ts` | `--github` mode: stop-commands, groups, annotations, step summary, artifacts dir |
| `annotations.ts` | parses vitest and Playwright failures; escapes workflow command values |
| `commands.ts` | `status`, `jobs`, `show`, `logs`, `cancel`, `resources`, `check`, `gc`, `drain`, `doctor` |

## The config in use, and reload

The server reads the machine config at start; `server reload` (and SIGHUP) swaps a new one in (`reload.ts`). For
that to be safe, every component reads the config through one field, and the swap sets all of them in one
synchronous step inside `BoatRuns`' `serial()` queue (`exclusive()`), so no placement sees half of it:

| component | its field |
|---|---|
| `Broker` | `cfg` (a getter over one private field; `setConfig`). An ask reads it once at its start (`const mc = this.cfg`) |
| `BoatRuns` | `d.cfg` (`reconfigure`). `OutagePause` reads it through a closure; `poolConfig(this.d.cfg)` is worked out at each use |
| `BoatPool` | `d.cfg` and `d.resource.maxBoxes`, from `poolConfig(next)` |
| `SshHosts` | `cfg` (`reconfigure(next.ssh, packing)`); `BoatRuns` reads ssh settings only through it |
| a run | `run.cfg`: the config when it started; its deadlines, waits, limits and infra codes come from there |

A new component that keeps config: give it one field, set it in `BoatRuns.reconfigure` (or `reload()`), and add a
test in `test/tb/reload.test.ts`. A key that cannot change while the server runs goes in `RESTART_KEYS` there.

Boat on or off (`boat.enabled`, `boat.maxBoxes` 0 or more) is restart-only: the Boat object, its sign-in watch and
the timers are set at the start and never swapped under a live pool (#72; turning Boat on by reload is #85). With Boat
off, the Boat-only `boat.*` keys are kept in the config in use with no effect until a start with Boat on.

## Adding a test-broker command

1. Write its handler in the group's file, `src/tb/cmd/<group>.ts` (`(ctx: Ctx) => number | Promise<number>`). With
   standard parsing (the default) the kit has parsed `ctx.values` (flags by name), `ctx.args` and `ctx.rest`.
   Throw `CliError(message, code)` or `UsageError(message)` (exit 2); the kit prints it (and `{"error"}` with
   `--json`). Use `request(op)` from `cmd/common.ts`: it exits 69 when the server is down and 70 when it is older.
2. Add its entry to `COMMANDS` in `src/tb/cli.ts`: `path`, `group`, `summary` (one short line for the list),
   `usage` (its label in the list), `description`, `args`, `flags`, `examples`, `exits`. Table order is help order.
3. A new socket op gets a new name: an older server answers `unknown op <op>` (exit 70). Never add a field to an
   old op that changes what it does.
4. Never style `run`'s output, `usage` or anything under `--json`.
5. Add it to the CLI section of `docs/test-broker.md`, and a test.
6. To rename a command: give the new one its entry, and put the old path in `RENAMED` (`src/tb/cli.ts`, the kit's
   `App.renamed`): the old name is then an unknown command (exit 2) that names the new one. Keep the old socket op
   answering on the server for old clients. Removing a name is a minor release (0.x).
7. Shell completion picks it up from the table. Give a positional arg `choices` (fixed values) or `complete: '<kind>'`
   (values `__complete <kind>` lists: `box`, `suite`). A flag whose `value` is `path` completes as a file.

`parse: 'raw'` hands the handler argv as is (after the path): `run` and the lenient commands (`ask`, `status`,
`logs`, `cancel`) use it to keep their old parsing.

## Installing without a restart

`scripts/install.sh` restarts test-brokerd (and cancels its remote runs) only when a file the server runs changed.
`scripts/server-tree.sh <dir>` hashes the files on disk of a release dir (no git: the same for a clone and a
tarball install): each regular file and symlink, minus one anchored list of client-only paths, sorted, as path, exec
bit and sha256 (a symlink: its target). The list: `src/tb/cli.ts`, `src/tb/cmd/`, `src/core/clikit.ts`,
`src/core/completion.ts`, `bin/test-broker` (exactly; not `bin/test-brokerd`), the web view, the scripts that are not
the server's, this repo's own test setup (`scripts/test.sh`, `scripts/test-files.sh`, `.test-broker.json`,
`.test-broker/`), tests, examples, `docs/` and the top level's `*.md` (a `.md` deeper down counts), and the files the
install and the pack write (`VERSION`, `RELEASE`, `SERVER_TREE`, `SHA256SUMS`, `EXECUTABLES`). A `find` that fails
ends it with no hash. A file the server imports (`boxstate.ts`, `version.ts`, anything else in
`src/tb/` or `src/core/`) restarts it. Keep the client's modules out of the server's imports, or add them to the list.

`install.sh` hashes the new release and the dir the running daemon was started from (from `/proc/<MainPID>/cmdline`),
both fresh, and skips the restart only when the daemon is active, that dir is known, both hashes are equal (a hash
that fails, for an unreadable dir, is no hash), the daemon runs with the unit's `PATH` (`/proc/<MainPID>/environ`),
and the unit did not change. With no user bus while a server answers it changes nothing and exits 1. It writes the new release's hash next to `VERSION` as `SERVER_TREE`. The server reports its
release's `version` and `serverTree` in `hello` and `status`; `versionMatch` (`version.ts`) compares them with the
client's, so `server status` and `doctor` ask for a restart only when the server code differs, not after a
client-only release. `cmd/server.ts` imports `main.ts` only inside `server run` (a dynamic import), so the other commands
never load the server.

## The scheduler loop (ci-broker)

- `Scheduler.wake()` asks for a pass. Passes never overlap. A wake during a pass runs one more pass after it.
- Wakes come from a submit, a shard end, a cancel, a resource change, and the 15 s tick.
- A pass decides only from DB state. It runs rounds until a round places nothing. Each round walks repos in turn, then
  each repo's jobs in turn, then each job's shards, and places at most one shard per repo.
- A job with no placement yet is one item. `tryJob` tries local whole, then each queued shard (ssh, then boat), then
  github whole.
- After every `await`, a `try*` method reads the job and shard again before it starts anything. The job may have been
  cancelled meanwhile.
- `start()` marks the shard `running`, writes a `place` event with its reason, and hands it to `ShardRunner`.
- When a shard ends, `Jobs.shardEnded` frees the box or slot, applies the retry and attribution rules, and wakes the
  scheduler.
- A job that can't be placed gets a `waitWhy`. `status` shows it.

## Box states and the one rule

Box states: `creating`, `resuming`, `idle`, `busy`, `stopping`, `stopped`, `quarantined`.

```
creating ──(boat new ok)──► busy ──(shard ends)──► idle ──(idle > idleStopSec)──► stopping ──► stopped
resuming ──(resume ok)────► busy                    idle ◄──(picked)── stopped ──(picked)──► resuming
any ──(infraFailLimit attributed failures; a busy box once its shard ends)──► quarantined ──(resources reset boat)──► stopped
```

**The rule:** every state change goes through `BoatPool.setState()`. It writes the DB **synchronously, before any
await**. So a box picked by one scheduler step is never picked by the next, and a pending start counts against the
budget at once. A create inserts its row (`creating`, name chosen up front) before `boat new` runs.

More invariants:

- Any missing or unknown result is a fail (`code: null` plus a reason). The receipt never says PASS on ambiguity.
- A failed shard with no reason from the daemon gets one from its log (`failReason` in `summary.ts`): a dev stack that
  never became healthy (and where its collected log is), the failing Playwright tests, the failing vitest packages or
  Tests line, else the last phase and its last output line.
- A shard's artifacts are only its own: the example remote script clears the slot's artifact paths before it runs,
  `artifactsCommand` removes an old tarball first, and each executor clears `artifacts/<shard>/` before it collects.
- The daemon never touches a box whose name does not parse with its own `daemonId` (`parseBoxName`). The one
  exception: it renames v0.1 boxes of known profiles once.
- Output is scrubbed line by line (`scrub.ts`) before it is written or streamed.
- Check a signal that may already be aborted before you start work. An `abort` listener added to an aborted signal
  never fires.
- Reconcile leaves a row alone if it changed while `boat list` ran. Transitional rows older than 10 min are re-read.

## Trust invariants

Keep these true; the tests pin each one.

- **The GitHub door trusts no field.** Every field of a `/gh/*` request is a claim that checks 1–15 verify with the
  daemon's own token. The daemon sets the job's source, label, lane, env class, door and status itself.
- **No git in a job dir.** The daemon runs git in a run's clone only while it is fresh; afterwards only `chmod -R`
  and `rm -rf` (also at recovery).
- **A job never writes a mirror.** Containers get their clone (rw) and the mirror's objects (ro), never the work root.
  Every mirror call runs with `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `gc.auto=0` and an explicit URL.
- **trust.db is never reset.** Its changes are additive under its own `user_version`; a newer file refuses to start.
- **runnerctl takes no path, hash or text from its caller.** Every argument is checked against a fixed rule; the
  runner tarball hashes are inside it.
- **No name or path outside install.conf** (split). Config files have no path keys; root scripts read only
  `/etc/ci-broker/install.conf` (or its `.pending` while an install runs), never an env override.
- **In split the client and the daemon share no file but the sockets and the local lock.** Artifacts and logs cross
  as `files.tar`; receipts never print the job dir.
- **No job gets a daemon credential.** Credentials (GitHub token, Boat login) stay in the daemon's env and argv-free
  children; jobs get job secrets only, by name, only in the full lane (GitHub door: only with `envForGithubDoor`).
- **Root never runs operator code or follows a daemon-owned link.** install.sh runs from a root-owned copy, checks
  every path in a daemon- or operator-owned tree with `-L`, uses `chown -h`, and runs the tools and the release step
  as the daemon user.
- **Operator files never print their content.** Profiles and `tuning.json` are opened with O_NOFOLLOW, must be
  regular files the operator owns, and their errors name the file and key only. Every profile field that reaches a
  path or a `docker`/`boat` argument is checked (shard names, image, tmpfs, sizes, environment).
- **Tests never call real GitHub.** Under `node --test` the real `gh api` refuses to run; inject
  `DaemonDeps.ghApi` (the harness gives every daemon `FakeGithubApi`).

## The remote script contract

For each remote shard, the daemon uploads two files to `~/cib/<slot>/`: `cib-wrap.sh` (ours) and the profile's remote
script (as `remote.sh`). For a snapshot it also uploads `snapshot.bundle`. Then it runs:

```
CIB_REPO=… CIB_SHA=… CIB_SLOT=… CIB_BASE=… CIB_BUNDLE=… CIB_TOKEN_LINE=0|1 bash ~/cib/<slot>/cib-wrap.sh <sha> <args…>
```

| variable | meaning |
|---|---|
| `CIB_REPO` | `owner/name` |
| `CIB_SHA` | the commit to check out |
| `CIB_SLOT` | the slot number (always 0 on Boat) |
| `CIB_BASE` | snapshot only: a commit on origin the bundle is built against (may be empty) |
| `CIB_BUNDLE` | snapshot only: the path of `snapshot.bundle`; its one ref is `refs/cib/snap` |
| `CIB_TOKEN_LINE` | `1`: the first stdin line is a GitHub token (ssh with `githubTokenCmd`) |

The wrapper:

1. With `CIB_TOKEN_LINE=1`, reads one line into `GITHUB_TOKEN`. Then it closes stdin in every case.
2. Kills the leftover process group in `~/cib/<slot>/run.pid`.
3. Starts `remote.sh` with `setsid` and writes its process group id to `run.pid`.
4. When the script ends, kills what is left in its group and exits with the script's code.
5. Then, when the checkout `~/cib/<slot>/<owner__name>` is at `<sha>`, it checks that tracked files match `<sha>`. A
   stale file (it differs, and the run did not write it) is rewritten, and the wrapper exits 98: test-broker counts
   that as a box fault (docs/test-broker.md, "Stale tree check"). The ci lane sees 98 as a failure.

`cib-wrap.sh --kill` kills the slot's group. The daemon uses it on cancel, timeout and a lost connection.

The profile script must:

- keep one clone per repo at `~/cib/repos/<owner>__<name>` and one `git worktree` per slot at
  `~/cib/<slot>/<owner>__<name>`;
- check out by sha. For a snapshot: fetch `CIB_BASE` from origin when it is set, then
  `git fetch "$CIB_BUNDLE" "+refs/cib/snap:refs/cib/slot-$CIB_SLOT"` (a ref per slot), then check out `CIB_SHA`;
- be idempotent: boxes are reused across repos and commits;
- check free disk before setup. Below `CIB_MIN_FREE_GB` (default 15), evict the least-recently-used other repos, then
  the package cache. Still below → exit 96;
- keep scratch per slot (the example: a per-slot `TMPDIR` and `TEST_PORT_BASE`);
- take `flock ~/cib/bootstrap.lock` around one-time system installs;
- write artifacts only under the checkout.

How the daemon reads the result:

| result | meaning |
|---|---|
| `0` | passed |
| any code in the profile's `infraExitCodes` | infra failure: retry once elsewhere |
| `96` | disk: infra failure, charged to the box or host at once |
| `255` from `ssh` or `boat exec`, or no exit status | the connection was lost: infra failure |
| anything else | failed |

The example's infra codes: 89 bootstrap, 90 no repo, 91 fetch, 92 checkout, 93 install, 96 disk
(`ci/profiles/example/remote-run.sh`). It is also a starting point for a test-broker `remote.remoteScript`. A remote script calls
`cib-wrap.sh --verify-tree <checkout> <sha>` right after its checkout (#25; see docs/test-broker.md).

## Writing a profile

`profiles/<name>/profile.json`:

| key | required | meaning |
|---|---|---|
| `name` | yes | the profile name (the directory name) |
| `repo` | yes | `owner/name` |
| `remoteScript` | yes | the script file in the profile dir |
| `modes` | yes | mode → a list of shards, or a string `"a + b"` that combines other modes |
| `boatEnvironment` | no | default: the boat resource's `environment` |
| `artifacts` | no | checkout-relative paths collected after each run if they exist (regular files inside the checkout only) |
| `github` | no | `{ "prMode": "<mode>" }`: the mode a PR run runs at the GitHub door (none: PR runs refused) |
| `infraExitCodes` | no | exit codes that mean "the environment failed" |
| `check` | no | shard args for `ci-broker check` (should still run the full setup path) |
| `status` | no | `false` turns off commit statuses |
| `local` | no | how to run a whole mode on this machine (below) |

A shard is `{ name, size, args, passArgs?, requireArgs? }`. The name follows the name rule
(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`; `local` and `hosted` are the daemon's):

- `size` is a Boat size (`small`, `default`, `large`, `xlarge`). ssh hosts filter on it with `sizes`.
- The shard runs `remote.sh <sha> <args…>`.
- `passArgs: true` appends the user's args.
- `requireArgs` is a usage line. A submit of the mode with no args is refused with it, so `int` and `cmd` never pass
  with nothing run.

`local`:

| key | meaning |
|---|---|
| `where` | `container` or `host` (`host` is refused in `split` and in the public lane) |
| `image` | container: the Docker image (a reference, never a flag) |
| `nono` | host: extra `nono run` args, or `false` for no sandbox |
| `nonoProfile` | `single`, host: `nono run -s --profile <p>` (a convenience, not a boundary) |
| `dockerRelax` | full lane: `["caps"]` drops `--cap-drop ALL` |
| `setup` | runs first in the fresh worktree |
| `commands` | mode → shell command; `{args}` = the user args quoted; `{cmd}` = one arg as is (a shell command on purpose), several args each quoted |
| `env` | variable → a job secret's name (e.g. `"GITHUB_TOKEN": "fetchToken"`); read at run time, handed to the container by name, never on a command line; never in the public lane |
| `tmpfs` | container: worktree-relative dirs mounted as tmpfs (e.g. `.wrangler`) |

A mode with no local command never runs locally.

Full-lane container runs share two Docker volumes: `ci-broker-pnpm-store` and `ci-broker-ms-playwright` (Playwright
browsers). The public lane gets per-repo ones (`ci-broker-pub-<owner>__<name>-pnpm`, `…-ms-playwright`).
The image seeds the browser volume the first time. A repo on a newer Playwright tops it up with
`playwright install chromium`.

The **profile hash** covers every file in the profile dir and is part of the job key. Any edit there makes old passes
not reusable.

## Testing

- Tests never touch real Boat, ssh or GitHub. They never touch `~/.config/test-broker`, `~/.config/ci-broker`, the real state dirs or running
  systemd units.
- `test/harness.ts` builds a daemon in a temp dir: test clock, local bare "origins", fake local slot and load,
  `FakeBoat`, fake `gh`. Tests drive the scheduler (`h.pass()`), the timers and the clock (`h.advance()`) directly.
- `test/fake-boat.ts`: an in-memory Boat. Each box has its own temp HOME, and `exec` runs real bash there (the real
  `cib-wrap.sh` and profile script). Its `scp` is strict like real `boat scp`: the destination directory must exist.
  `ShardControl` holds shard runs until the test ends them. `gate` holds create, resume and stop (transitional
  states). `budget`, `failStarts`, `failCreate` and `unreachable` inject the rest.
- `test/fake-ssh.ts`: real bash `ssh` and `scp` scripts. Each host is a directory used as HOME. A `<host>.down` file
  makes it unreachable (exit 255). Every call's argv is logged, so tests can assert no token is in argv. Both
  brokers' ssh tests use it (`test/ci/ssh.test.ts`, `test/tb/ssh.test.ts`).
- `test/fail-boat.ts` (#72): `failBoat()`, a `Boat` that fails the test on any call (reads of `plan`, `then` and
  symbols return undefined), and `writeFailBoatBin(dir)` / `writeFailGhBin(dir)`, `boat` and `gh` scripts that log
  their argv and exit 1, for a server process's `PATH`. Tests of Boat off use them to prove no Boat or `gh` call.
- `test/fake-gh.ts`: an in-process `gh` behind the daemon's injected runner: statuses, `repo view`, `workflow run`,
  `run list/view/download/cancel`.
- `test/fake-github-api.ts`: the trust layer's `gh api -i`, built from the answers recorded from the real API in
  `test/ci/fixtures/github/` (the real parser reads them). Knobs: `offline`, `timeout`, `failNext`, `rateLimited`,
  `mutate` (null a field), `gate` (hold a call), `setRepo` (flip a repo at any moment). The harness answers every
  repo as private with push and pins `simple10` and `octo-other`.
- `test/ci/docker-root/`: the root tests. `all.sh` runs as root in the container (fakes for systemctl, curl, docker,
  gh, boat and the runner tarball) and prints `ok`/`FAIL` lines that `root-tests.ts` turns into tests.
- No sleeps and no bumped timeouts. Await the promise that resolves when the state is reached, or inject the wait.
- Tests that create git repos isolate git config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`; the
  harness sets both). (Global hooks on a dev machine may refuse commits with an overridden author.)
- Never run `pkill -f "node --test"`. It also kills the shell that runs it.

## A scratch daemon

Run a second daemon against temp dirs to try a change by hand. Give it its own `daemonId`, or it would manage the
real daemon's boxes.

1. Make a temp dir:
   ```bash
   S=$(mktemp -d)
   ```
2. Write a config that uses only the local resource:
   ```bash
   cat > "$S/config.json" <<EOF
   { "daemonId": "scratch", "stateDir": "$S/state",
     "resources": [{ "id": "local", "kind": "local", "profiles": ["*"] }] }
   EOF
   ```
3. Start the daemon:
   ```bash
   CI_BROKER_CONFIG="$S/config.json" node src/ci/daemon/main.ts
   ```
4. In another shell, use the client with the same config:
   ```bash
   CI_BROKER_CONFIG="$S/config.json" node src/cli.ts status
   ```
5. Stop it with Ctrl-C. Remove `$S` when done.

Its local slot is a different flock (`$S/state/local.lock`), so it does not wait for the real daemon's local runs.
On a machine with a `split` install, also set `CI_BROKER_INSTALL_CONF=/nonexistent` and give it its own
`daemonLockPath` in the config (a single daemon refuses to start while `install.conf` exists, and both layouts flock
`/run/lock/ci-brokerd.lock`). It asks GitHub for tiers with the operator's `gh` token (`tokenCmd`).
Add a boat resource only on purpose: it spends real Boat starts.

## Consumer workflows

Lint `ci/workflows/*.yml` after you edit them. GitHub reports a broken workflow only as a failed run with no jobs.

```bash
actionlint -config-file <(printf 'self-hosted-runner:\n  labels: [ci-broker]\n') ci/workflows/broker.yml ci/workflows/ci-broker-hosted.yml
```

## A Bun port

Three modules import `node:sqlite`: `src/core/boxes-db.ts`, `src/tb/runs-db.ts` and `src/ci/db.ts`. A Bun port swaps
those files (to `bun:sqlite`) and the test runner. Keep every query behind them.
