# Airstack Test Broker

> **Beta.** test-broker works every day on the author's machines, but expect rough edges. Please report problems in
> [GitHub issues](https://github.com/airstack/test-broker/issues).

Many AI agents (or people) on one dev machine all want to run tests at the same time. Without a broker they overload
the CPUs, and every run gets slow. test-broker decides **where a test run may start, now**. It answers each ask in
under 2 seconds and never queues. The answer is one of:

- **run it here with N CPUs**: the command runs on this machine with `TEST_BROKER_CPUS=N`;
- **run it on remote boxes**: the suite's shards run on your own ssh hosts or in [Boat](https://boat.dev) cloud
  sandboxes (both optional, each works without the other), and the output streams back;
- **busy**: nothing ran (exit 75), and the message says why, so the caller can wait or do other work.

It runs as a small server for your user (`test-brokerd`, a systemd user service). No root is needed.

The repo also holds **ci-broker**, an opt-in and experimental broker for GitHub Actions self-hosted runners. It is
not installed by default. See [ci/README.md](ci/README.md).

## Requirements

- Linux with systemd (a user session; `loginctl enable-linger` keeps it up after you log out)
- Node.js 24 or later on `PATH` (test-broker uses Node's built-in TypeScript support and `node:sqlite`; there is no
  build step and no npm dependency at run time)
- git, curl and tar
- Optional, for remote runs: your own ssh hosts, or the [Boat CLI](https://boat.dev) and the GitHub CLI `gh` (both
  logged in), or both. Each works without the other: ssh hosts need no Boat CLI and no `gh`. No repo runs remotely
  until you set it up (see [Boat](#boat-optional) and [ssh hosts only](#quick-start-ssh-hosts-only-no-boat)).

## Install

Each release has a tarball on its [GitHub release page](https://github.com/airstack/test-broker/releases). Install
from it (no git clone):

1. Download and unpack the release you want (here v0.12.0, the first release with a tarball):
   ```bash
   v=v0.12.0
   cd "$(mktemp -d)"
   curl -fsSL "https://github.com/airstack/test-broker/releases/download/$v/test-broker-$v.tar.gz" | tar -xz
   ```
2. Keep your user's services running after you log out. Do this before the install: on a headless VPS (no desktop
   session) the systemd user services need it to start and to stay up:
   ```bash
   loginctl enable-linger "$USER"
   ```
3. Install the command and the service. This copies the code to
   `~/.local/share/test-broker/releases/<sha>/`, links `~/.local/bin/test-broker`, and starts the services
   `test-brokerd` and `test-broker-web`:
   ```bash
   "./test-broker-$v/scripts/install.sh"
   ```
   The unpacked dir is not needed after this.
4. Check it:
   ```bash
   test-broker doctor
   ```

**From a git clone** (to follow `main`, or to change the code): `git clone
https://github.com/airstack/test-broker.git ~/test-broker`, then `~/test-broker/scripts/install.sh`. It installs the
checkout's `HEAD` and refuses a checkout with uncommitted changes.

**Upgrade.**

- Tarball: do steps 1 and 3 again with the new version. To roll back, install an older version the same way. v0.12.0
  is the first release with a tarball: to roll back to an older one, install it from a clone (below).
- Clone: `git checkout main && git pull`, then `scripts/install.sh`. For a given release, check out its tag first
  (`git checkout v0.12.0`; the list: `git tag -l 'v*'`).

The install prints the version it installed and writes it to `~/.local/share/test-broker/current/VERSION`. The
daemon restarts only when a file it runs changed. A restart cancels running remote runs; local commands go on,
without a lease.

**The service only.** `test-broker server install [--web]` writes the systemd user unit(s) for the code it runs from,
then runs `daemon-reload` and `enable --now`. It says when lingering is off. Run it again after you install `boat` or
`gh`, or after you move Node (the unit's `PATH` names them). `--dry-run` shows the units first.

**Uninstall:**

```bash
test-broker server uninstall               # stops the service, removes its units
rm -f ~/.local/bin/test-broker
rm -rf ~/.local/share/test-broker          # the releases
rm -rf ~/.config/test-broker               # optional: the config
rm -rf ~/.local/state/test-broker          # optional: run history and logs
```

**Shell completion** (commands, flags, box names and suite names):

```bash
test-broker completion bash > ~/.local/share/bash-completion/completions/test-broker   # bash
test-broker completion zsh > "${fpath[1]}/_test-broker"                                # zsh: a dir on $fpath
test-broker completion fish > ~/.config/fish/completions/test-broker.fish              # fish
```

Open a new shell after. Make the script again after an upgrade. The tests run the bash script; the zsh and fish
scripts are only checked for syntax where those shells are installed (please report problems).

## Quick start

1. Install (above). The server runs as a systemd user service. With no user service, run it in a terminal instead:
   `test-broker server run` (it runs in the foreground only: Ctrl-C or closing that terminal stops it).
2. Check the setup. Each check prints `ok`, `warn` or `fail`, and a fix for each warn and fail:
   ```bash
   test-broker doctor
   ```
3. In a repo, add a `.test-broker.json` (next section), then run a first suite through the broker:
   ```bash
   test-broker run unit -- npm test
   ```
4. See what ran: `test-broker status`, and `test-broker usage`.

The [getting-started guide](docs/getting-started.md) goes from here to a first remote run on an ssh host. The short
version with no Boat: [Quick start: ssh hosts only](#quick-start-ssh-hosts-only-no-boat). A machine that uses Boat
should set `boat.enabled: true` (see [Boat](#boat-optional)).

## Docs

| doc | what |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | from zero to a first remote run: install, an ssh host, `.test-broker.json`, `remote.sh` |
| [examples/](examples/) | an example `.test-broker.json` and a working `remote.sh` for a Node repo |
| [docs/test-broker.md](docs/test-broker.md) | the full reference: every command, Boat pools, packing, ssh hosts, steering, usage reports |
| [DEVELOPMENT.md](DEVELOPMENT.md) | for changing the code: layout, tests, releases, the remote script contract |
| [ci/README.md](ci/README.md) | ci-broker (opt-in, experimental) |

## Use it in a repo

1. Add `.test-broker.json` at the repo root. It names your test **suites** and what each one needs. A small one:
   ```json
   {
     "suites": {
       "unit": { "local": { "cpus": 4, "minCpus": 2, "memGb": 4 } },
       "e2e": { "local": { "cpus": 8, "minCpus": 4, "memGb": 8, "locks": ["port:3000"] } }
     }
   }
   ```
   - `cpus`: what the suite wants. `minCpus`: the least it can run with. `memGb`: the RAM it needs.
   - `locks`: names that only one run may hold at a time (for example a fixed port).

   A fuller example with remote shards (`remote`) is in [examples/.test-broker.json](examples/.test-broker.json).
2. Run tests through the broker. Put the real command after `--`:
   ```bash
   test-broker run unit -- npm test
   ```
   Use `$TEST_BROKER_CPUS` in the command (or your test runner's config) to size the worker pool:
   ```bash
   test-broker run unit -- sh -c 'npx vitest run --maxWorkers="$TEST_BROKER_CPUS"'
   ```
3. Tell your agents to run tests only through `test-broker run`. A short rule in your `AGENTS.md` or `CLAUDE.md` is
   enough. For example: "Run tests with `test-broker run <suite> -- <command>`. Exit 75 means busy: do other work and
   try again later."

### Exit codes

| code | meaning |
|---|---|
| the command's code | the command ran (here or on remote boxes) and ended with this code |
| 75 | busy: nothing ran; the message says why |
| 76 | steered off: a heavy run that the repo's policy advises against now (Boat budget). Set `TEST_BROKER_CONFIRM="<why>"` to run it anyway |

A script or agent should not parse the output: its text may change in any release. Ask for a result file instead:

```bash
test-broker run --result-file /tmp/unit.json unit -- npm test
```

It is one JSON object (`test-broker-result/1`) with the `outcome` (`pass`, `fail`, `busy`, `refused`, …), the
`exitCode` and the run's id. See [the result file](docs/test-broker.md#cli). `TEST_BROKER_RESULT_FILE=<path>` does
the same. `--here` runs the suite on this machine only, never on remote boxes.

If a remote run cannot start (for example during a Boat outage, or with every ssh host busy), `run` asks again to
run the suite here, and ends with `RESULT: LOCAL-PASS` or `LOCAL-FAIL` (the result file: `local-pass`,
`local-fail`). A heavy suite does not run here then: it exits 75 (`no-result`). If the daemon is down, `run` runs the command directly, with a warning. If the daemon does not answer in 60 seconds,
`run` runs the command with `TEST_BROKER_CPUS` at a quarter of the machine.

## Commands

```
Run tests
  run <suite> -- <cmd>        run a suite here or on remote boxes (exit 75 busy, 76 advised against)
  ask <suite>                 what a run would get now; takes nothing
  hint                        tell the warm pool that tests are coming

Runs
  status                      runs, leases and boxes now
  logs <run> [-f]             a remote run's output
  cancel <run>                stop a remote run
  usage                       test use per day, repo and provider

Boxes
  box list                    every box: state, speed, and why it is out
  box show <box>              one box in detail, with its recent events
  box pause <box>             take it out of rotation (--for 2h, --reason)
  box resume <box>            put it back in rotation
  box reset <box> | --all     clear a quarantine, fail counts and repo blocks (--drain: an automatic drain)
  box probe <box>             run a speed and health check now
  box add ssh <name>          add an ssh host (--host, --cpus, --mem-gb)
  box remove <box>            take an ssh host out of the config

Setup
  config path                 where each config file is
  config show [--repo]        the config in effect, with defaults filled in
  config check                validate the machine config and this repo's config
  doctor                      check the server, Boat, each ssh host and this repo
  completion <shell>          print a shell completion script (bash, zsh, fish)

Server
  server run                  run the server in the foreground
  server start|stop|restart   control the background service
  server status               is it up, its version, uptime, socket
  server reload               apply config changes without stopping runs
  server logs [-f]            the server log
  server install [--web]      install the service: the systemd user unit, started at login
  server uninstall            stop the service and remove its unit(s)

Options: --json  --no-color  -h, --help  -V, --version
```

`test-broker help <command>` (or `<command> --help`) prints its options, examples and exit codes. `test-broker
--version` prints the installed release. The old names `boxes`, `reset`, `box drain` and `box undrain` are gone
since v0.13.0: each is an unknown command (exit 2) that names its new one (`box list`, `box reset --all`, `box pause`,
`box resume`). For an automatic drain (retire, hang, install), use `box reset <box> --drain`.

## Boat (optional)

Boat runs a suite's shards in cloud sandboxes ("boxes"), so a big suite does not load your machine. test-broker
keeps a small pool of boxes, reuses them across runs and repos, and stops idle ones.

By default (`boat.enabled` unset: `"auto"`), Boat is on when the `boat` CLI answers at the server's start, and off
when there is no `boat` CLI or it fails. Even then no repo goes to Boat until you name its owner in `boat.owners`. To
use Boat:

1. Install the Boat CLI and log in. Log in to `gh` too: test-broker sends only **private** GitHub repos to Boat, and
   it asks GitHub (with your `gh` login) whether a repo is private.
2. Turn Boat on, and name the GitHub owners whose private repos may use Boat, in
   `~/.config/test-broker/config.json`:
   ```json
   { "boat": { "enabled": true, "owners": ["your-github-name"], "maxBoxes": 4 } }
   ```
   **A Boat machine should set `boat.enabled: true`.** Then a `boat` CLI that fails at a server start shows as a
   FAIL in `status`, `server status`, `doctor` and the web view, not as a quiet switch to Boat off. The default,
   `"auto"`, stays quiet: Boat is on when the `boat` CLI answers at the start, else off. `false` turns Boat off with
   no `boat` call at all.
3. In the repo, add a `remote` block to `.test-broker.json` (at the top level, and in each suite that runs on
   boxes) and a remote script that runs one shard on a box. (`boat`, the old name of `remote`, is an error since v0.13.0:
   rename it.) See
   [examples/.test-broker.json](examples/.test-broker.json) and the remote script contract in
   [DEVELOPMENT.md](DEVELOPMENT.md#the-remote-script-contract).
4. Run `test-broker server install` again (it puts `boat` and `gh` on the service's `PATH`), then
   `test-broker server restart`, then try `test-broker ask <suite>`.

Code goes to a box as a git bundle of your working tree (a snapshot), never from GitHub. The boxes' Boat environment
injects no secrets.

**Another program named `boat`.** With `boat.enabled` unset (`"auto"`), the server calls `boat limits --json` once
at each start to see whether Boat is there (and `doctor` does too while the server is down). When a different program
named `boat` is on your `PATH`, set `"boat": { "enabled": false }` so it is never called.

### ssh hosts

An ssh host is an always-on machine (a VPS) that runs shards over ssh, before Boat. ssh hosts work with Boat on or
off. Add one with `test-broker box add ssh <name> --host <alias> --cpus N --mem-gb N --slots N`: it checks the host,
writes the machine config and reloads the server. `test-broker doctor` checks each host. A slot is room for one
shard; `--slots` is the most shards the host runs at once (default 1, unless `boat.packing` is on). A run goes to the
hosts only when all its shards fit at once, so a 2-shard suite needs 2 slots in all. Give a host more than 1 slot
only when the remote script keeps its slots apart, as [examples/remote.sh](examples/remote.sh) does. Setup and details:
[docs/test-broker.md](docs/test-broker.md#ssh-hosts-42).

### Quick start: ssh hosts only (no Boat)

1. On the host: a user with no sudo, Node 24 or later, git, and your dev machine's ssh key in its
   `authorized_keys` (full steps: [Host setup](docs/test-broker.md#host-setup)).
2. On this machine, add an alias in `~/.ssh/config`, and connect once by hand to accept the host key:
   ```bash
   ssh myhost true
   ```
3. Turn Boat off, so test-broker never calls a `boat` program. In `~/.config/test-broker/config.json`:
   ```json
   { "boat": { "enabled": false } }
   ```
   Then restart the server (Boat on or off needs a restart):
   ```bash
   test-broker server restart
   ```
4. Add the host. It checks the host, writes the config and reloads the server. `--slots 2` lets it run two shards
   at once (see [ssh hosts](#ssh-hosts) above):
   ```bash
   test-broker box add ssh myhost --host myhost --cpus 8 --mem-gb 16 --slots 2
   ```
5. Check the setup. The `boat` check says `Boat is off (boat.enabled is false); runs go to ssh hosts, then here`:
   ```bash
   test-broker doctor
   ```
6. In the repo, add a `remote` block and a remote script to `.test-broker.json` (as for Boat, step 3 above). Then run
   a suite. Its shards go to the host when they all fit, else the suite runs here:
   ```bash
   test-broker run all -- npm test
   ```

With Boat off, `status` says `remote: ssh hosts only (Boat off: <why>)`, and `ask` shows `ssh hosts: <n> shard(s)`.
The repo gate (`boat.owners`, private repos only) is Boat's only: it never applies to ssh hosts. Details: "Without
Boat" in [docs/test-broker.md](docs/test-broker.md#without-boat-72).

## Web view (read-only)

`scripts/install.sh` (and `test-broker server install --web`) also runs `test-broker-web`, a read-only web page of
the daemon: live and recent runs, a run's log (it refreshes while the run goes on), the boxes (ssh hosts and Boat
boxes) and usage. Its top line says when Boat is off, when `boat.enabled` is true but Boat is off (a FAIL), and when
Boat boxes may still be up. It is its own service, so a fault in it never touches the daemon or its runs. It has no
route that changes anything.

- Open `http://127.0.0.1:18100/ui/` and enter the token from `~/.config/test-broker/web-token` (made at install).
  The browser keeps it.
- To listen on more addresses (for example your Tailscale address), set them in `~/.config/test-broker/web.json`,
  then run `systemctl --user restart test-broker-web`:
  ```json
  { "listen": ["127.0.0.1:18100", "100.64.0.1:18100"] }
  ```
  An address that is not up yet (Tailscale not started) is tried again every 30 s.
- Behind a proxy panel bridge (for example the CLIProxyAPI usage-server plugin), the bridge sends the token as
  `X-Bridge-Token`. The page finds its data path from its own URL, or from `"bridgeApi": "/v0/management/..."` in
  `web.json`.
- The Live runs card shows this machine's live runs: local runs (leases) and Boat runs, newest first. Each row
  has where it runs (`local · <host> (N CPUs)`, or `boat · <box>`; a Boat run with many shards expands to shard →
  box), how long it has run, and its state: starting (a box starts), waiting (for a busy box), running, or
  fallback (a local run after its remote run did not start: its result is LOCAL-PASS or LOCAL-FAIL). A click on a
  Boat run opens its log; a click on a local run opens the run. The line above the table counts the runs and
  shows the CPUs leased and the load here: a high load with few leased CPUs comes from outside test-broker.
  Finished runs are in the runs table below.
- The runs table shows a range of UTC days, with a repo and a result filter (failed, advised, passed, running,
  other). A click on a column header sorts every run in the range and filter, not only the rows shown; the page
  shows 300 at a time. Tests are passed / failed / skipped summed over the run's shards (hover for the total;
  the run page lists the failing tests). Plan h is the Boat quota the run used (1 = 4 CPUs for an hour).
  Result shows the run's exit code (`FAIL · exit 1`), then each shard that ended with another code
  (`FAIL · exit 1 · int 137`: the run failed, and shard `int` was killed by SIGKILL, often out of memory). Hover it
  for every shard's code. Its sort goes by result, then by exit code.
- Inside a proxy panel, the page follows the panel's light or dark theme (it reads the page around its frame);
  opened directly, it follows the system setting.
- `journalctl --user -u test-broker-web` is its log.

## Where things are

| path | what |
|---|---|
| `~/.config/test-broker/config.json` | machine settings (optional; defaults in `src/tb/machine-config.ts`) |
| `~/.local/state/test-broker/` | state: `runs.db` (run history), `boxes.db`, run logs, `test-brokerd.log` |
| `$XDG_RUNTIME_DIR/test-broker.sock` | the daemon's socket |
| `journalctl --user -u test-brokerd` | the service log |
| `~/.config/test-broker/web.json`, `web-token` | the web view's addresses and token |

The full reference (Boat pools, packing, the warm pool, steering, slow boxes, usage reports) is in
[docs/test-broker.md](docs/test-broker.md).

## The code

```
src/core/   shared by both brokers: the Boat CLI wrapper, the box pool, the on-box wrapper, snapshots, receipts
src/tb/     test-broker (the CLI and test-brokerd)
src/ci/     ci-broker (opt-in; test-broker never imports it)
ci/         ci-broker's scripts, workflow templates and example profile
scripts/    the test-broker install, its systemd unit templates, the release and its tarball, this repo's test wrapper
.test-broker/ this repo's own remote.sh (with .test-broker.json: it runs its own tests through test-broker)
examples/   an example .test-broker.json and remote.sh
test/       node:test suites (test/core, test/tb, test/ci)
```

Development: this repo runs its own tests through test-broker. Run `npm run test:broker` (the full suite),
`npm run test:file -- <file>...` (a few files) and `npm run typecheck:broker`. Exit 75 means busy: try again later.
Exit 76 means advised against: read the advice. `npm test` is the plain run, for CI. See
[DEVELOPMENT.md, "Running tests"](DEVELOPMENT.md#running-tests).

## License

MIT. See [LICENSE](LICENSE).
