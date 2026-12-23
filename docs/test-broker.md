# test-broker reference

The full behaviour of test-broker, for operators and agents. Start with the [README](../README.md).

## CLI

`test-broker <command> [options]`. `test-broker help` lists the commands by group; `test-broker help <command>` (or
`<command> --help`) gives its options, examples and exit codes. Global options: `--json` (stdout holds only JSON; an
error is `{"error": "<text>"}` on stdout, the text on stderr), `--no-color`, `-h`/`--help`, `-V`/`--version`.

Color: `--no-color` or `--json` turns it off; then `NO_COLOR` (set and not empty) off; `FORCE_COLOR` (set and not
`0`) on; `TERM=dumb` off; a terminal on. `run`'s output, the remote output it relays and `usage` are never styled.

**Run tests**

```
test-broker run [--here] [--result-file <path>] [--cpus N] [--force-load] [--json] [-f] <suite> [suite args…] -- <direct command…>
test-broker ask [--here] [--cpus N] [--force-load] [--json] <suite>   # a peek: what a run would get, here and on remote boxes; no lease, claim or start
test-broker hint --worktree <path> [--ttl 60m] [--gone]   # optional: an agent works here, tests are likely soon
```

`run`'s `--cpus`, `--force-load`, `--json` and `-f`/`--follow` work before or after the suite name (`-f` is accepted
for old callers: `run` always follows a remote run to its end); after it, any other argument is a suite arg. `--here`, `--result-file`, `-h` and `--no-color` work before the suite name only (after it they are suite
args). Its exit codes are stable. Its message text is not: since v0.13.0 the lines say `remote run <id>`, not `Boat
run <id>` (see "Messages" below). A script reads the result file, not the text.

**Messages** (stderr unless said; each a line of its own, never styled):

- busy: `test-broker: busy — not started. Retry in about <n>s, ask with fewer --cpus, or run the direct command.`
- advised against: the advice text, first line `` test-broker: `<suite>` was not run. It is a heavy suite, and: ``
- a remote run starts: `test-broker: running on <where>: <id> (<n> shard(s)); Ctrl-C cancels it`. `<where>`:
  `Boat`, `ssh hosts`, or `ssh hosts and Boat` (then `(<n> shard(s): <s> on ssh hosts, <b> on Boat)`), where its
  shards started; `remote boxes` from a server older than v0.13.0.
- a remote run that did not start: `test-broker: the remote run did not start in time; asking again to run here`;
  its receipt (stdout) ends with `remote run <id> not started: asking again to run here` in place of its RESULT line.
- the run here then (stdout): `RESULT: LOCAL-PASS (local fallback; remote run <id> not started)` (or `LOCAL-FAIL`).
- a heavy suite does not run here then: `test-broker: remote run <id> gave no test result (not started, or box faults
  only), and this heavy suite does not run here instead: not run. Ask again in about <n>s.` (exit 75).
- a run here: `test-broker: running here with <n> CPU(s) (lease <id>)`, then `; remote: <why>` when the server says
  why it is not remote (`suite runs local only`, `--here`, `remote run <id> not started`, no box now, …). A busy
  answer has a line `  remote: <why>` too. `ask` says `(remote: <why>)`.
- the server down: `test-brokerd is not running (no answer on <socket>); running the command directly`.

Here or remote: a suite with remote shards (`remote` in `.test-broker.json`) runs on remote boxes (Boat sandboxes or
ssh hosts) when one can take it, else here. `--here` keeps it on this machine (off Boat and off the ssh hosts). `ask`
takes `--here` the same way (before the suite name): what a run on this machine only would get.

`--no-boat`, the old name of `--here`, was removed in v0.13.4 (#102): it is a usage error (exit 2) that names
`--here`. A run here records the reason `--here` (runs.db rows before v0.13.4 say `--no-boat`; `usage` reads both as
`remoteOff`). The server still reads the wire flag `noBoat` that clients before v0.13.4 send for their `--here` and
their local fallback, so such a client's run stays here.

Signals: while the command runs here, SIGINT, SIGTERM and SIGHUP go to it, and `run` exits with its code. While `run`
waits for an answer or follows a remote run, a signal closes the connection (the server cancels the remote run), and
`run` exits 128 + the signal number (SIGINT 130, SIGTERM 143, SIGHUP 129).

**The result file.** `--result-file <path>` (or `TEST_BROKER_RESULT_FILE=<path>`; the flag wins) makes `run` write one
JSON object there when it ends, by any path. A relative path is against the current directory. It writes a temp file
in the same directory, then renames it, so a reader never sees half a file; the mode is 0600. The command does not
get `TEST_BROKER_RESULT_FILE` (a nested `test-broker run` does not write over it). A write that fails prints one
warning and does not change the exit code. A bad `--result-file` value (exit 2) writes to the variable's path, if set.
Read the outcome from this file, not from the output text:

```json
{ "schema": "test-broker-result/1", "outcome": "pass", "exitCode": 0, "suite": "test-changed",
  "run": "tb-724-x1y2z", "remoteRun": null, "where": "remote", "retrySec": null, "earlierPass": null,
  "leaseLost": false, "reason": null, "brokerVersion": "v0.11.0" }
```

| outcome | when | exitCode | where |
|---|---|---|---|
| `pass` | here or remote, ended 0 | 0 | `here` / `remote` |
| `fail` | here or remote, ended non-zero (127: the command could not start) | its code | `here` / `remote` |
| `local-pass` / `local-fail` | the remote run did not start, and the run here gave the result (`RESULT: LOCAL-…`); also when the second ask then failed, timed out or closed and the command ran directly | its code | `here` |
| `busy` | exit 75, busy (after a remote run that did not start, `remoteRun` names it) | 75 | null |
| `no-result` | exit 75: a heavy suite whose remote run did not start (`run` names it) | 75 | `remote` |
| `refused` | exit 76: advised against | 76 | null |
| `direct` | no lease: not in a git worktree, the server down, no answer in time, a server error (first ask) | its code | `here` |
| `error` | exit 2 from test-broker: bad arguments, the server lost while following, a remote run that ended in a test-broker error | 2 | null / `remote` |
| `interrupted` | a signal while waiting or following | 128 + n | null / `remote` |

Fields: `run` is the run's id as `usage --runs` lists it (the remote run, or the runs.db id of a run here; null when
no run was recorded). `remoteRun`: the remote run that did not start (`local-*`, and `busy` after it). `retrySec`:
`busy` and `no-result`. `earlierPass`: `refused` only, when the same-tree check (in advise mode) names an earlier
pass of this exact code: `{ suite, at, run }` (`at`: its end, ISO UTC). `leaseLost`: the server went away during a
run here. `reason`: one line for `direct`, `error`, `refused` (the first check that advised against it) and
`no-result`. `brokerVersion`: the client's release (null when unknown). Later versions only add fields and
outcomes; every field is always present (null when it does not apply); read `exitCode` for an outcome you do not
know.

**Runs**

```
test-broker status [--json]             # the server, leases here, runs, boxes by state; --json: the whole object
test-broker logs <run> [-f]             # a remote run's output
test-broker cancel <run>                # stop a remote run
test-broker usage [--days N] [--repo owner/name] [--runs] [--json]
```

**Boxes**

```
test-broker box list [--json]           # every box: the state you see, speed, and why it is out
test-broker box show <box> [--json]     # one box in detail, with its last 20 events
test-broker box pause <box> [--for 2h] [--reason "<why>"] [--json]   # no new shards until resumed (or --for ends)
test-broker box resume <box> [--json]   # back in rotation
test-broker box reset <box> [--json]    # one box: its quarantine, fail counts, repo blocks, hold (ssh: down mark, recheck counts)
test-broker box reset <box> --drain     # the same, and its automatic drain (retire, hang, install)
test-broker box reset --all [--json]    # every quarantined box back, fail counts, repo blocks and recheck counts cleared
test-broker box probe <box> [--json]    # a speed and health check of an idle box now (also a paused one)
test-broker box add ssh <name> --host <alias> --cpus N --mem-gb N [--user U] [--slots N] [--provider P]
                    [--no-fsync] [--no-pin] [--enable] [--dry-run] [--no-check] [--json]
test-broker box remove <box> [--dry-run] [--json]   # an ssh host out of the config
```

`box add ssh` and `box remove` change the machine config file, then reload the server. See "Setup" below.

`<box>` is a box's name, its Boat id, or the end of its name after a dash (`devops2` finds `ssh-devops2`). A name
that matches more than one box lists them (exit 1).

`box list` shows a state per box: `idle`, `busy`, `starting`, `stopped`, `paused` (by you: `box pause`, or an
operator drain made with `box drain` before v0.13.0), `quarantined`, `down` (an ssh host that does not answer), `retired` (an automatic drain: retire, hang,
install), `removing` (an ssh host a reload took out of the config, kept until no shard of ours is on it). The note says until when: `paused 1h 40m left: OS updates`, `recheck in 4 min`. `--json` adds a `view` to
each box: `{ shown, db, out: [{ kind, by, why, until }] }`, every reason it is out (`until`: ms since the epoch, the
end of a pause or an ssh host's next recheck; null: until undone).

**Pause.** `box pause` takes a box out of rotation: it takes no new shards, the sweep does not probe it, and a
quarantined or retired ssh host is not rechecked. Shards on it finish. A shard waiting for it is placed elsewhere at
once. `box probe` still works on a paused idle box: check a host after OS updates, then `box resume`. A pause never
deletes a box: a paused Boat box keeps its place under `boat.maxBoxes` (the pool's cost stays bounded), is not deleted
to make room or after `stoppedDeleteHours`, is not in the warm target, and stops when idle as usual (a drain, an
old operator drain or an automatic one, still deletes it once free). `--for` ends it on its own (log: `box <name>:
pause ended (paused for <n> min: <reason>)`); pausing a paused box sets its end and reason again. `box resume` of a
box that is not paused says so and exits 0. Pauses are in `state/box-flags.json` and survive a restart. `box resume` also ends an operator drain (made with `box drain` before v0.13.0); it never removes an automatic drain.

**Reset.** `box reset <box>` clears one box's quarantine (a Boat box comes back as stopped, an ssh host as idle), its
fail counts, its repo fail counts and repo blocks (#100), and a resume hold; for an ssh host also its down mark and its recheck counts (so automatic rechecks start
again). Nothing to clear: a note, exit 0. It does not end a pause; without `--drain` it does not remove an automatic
drain. `box reset --all` is today's reset of every quarantined box.

**End an automatic drain.** `box reset <box> --drain` does what `box reset <box>` does, and also removes the box's
automatic drain (retire, hang or install). Its slow mark goes, its speed counts only shards and probes from now on
(`scoreFrom`), and its timeout, CPU-steal, slow-disk, hang and install-fault counts are cleared, so old samples or
one more fault do not drain it again at once. It runs no probe: unlike a recheck, it does not check that the box is
healthy or fast. An ssh host is then cleaned before its next shard, as at a server start: what is left in its slots
is killed, and after an install drain the installs (`node_modules`) of the drain's repo are reset in each slot
(every repo's, for a drain that names none). This never runs while a shard of ours is on the host, and the host
takes no shard until it passes (a failure is logged and tried again by the sweep each minute). A Boat box gets no
cleanup. It only helps a Boat box that still has work: a Boat box with an automatic drain is deleted as soon as it
is free, so `--drain` keeps it only when it runs before that. An operator drain (made with `box drain` before
v0.13.0) shows as a pause: `box resume` ends it. The reply's `drain` is the drain it removed (null: none). It is
a new socket op (`resetDrain`), so an older server answers that it is older than the client (exit 70) and changes
nothing.

**Old names.** `boxes`, `reset`, `box drain` and `box undrain` are gone since v0.13.0 (Release B, #69). Each is an
unknown command (exit 2) whose suggestion is the new name: `test-broker: unknown command 'boxes'. Did you mean 'box
list'?` (`reset`: `box reset --all`; `box drain`: `box pause`; `box undrain`: `box resume`, or `box reset <box>
--drain` for an automatic drain). The server still answers the old socket ops (`boxes`, `reset`, `drain`,
`undrain`) for an older client.

**Setup**

```
test-broker config path [--json]          # where each file is: the machine config, state dir, socket, logs, DBs
test-broker config show [--repo] [--json] # the machine config with every default filled in; --repo: this repo's
test-broker config check [--repo] [--json] # parse the machine config and this repo's .test-broker.json
test-broker doctor [--json]               # check the server, Boat, each ssh host and this repo
test-broker completion bash|zsh|fish      # print a shell completion script
```

These work with the server down.

- `config path`: the machine config (`$XDG_CONFIG_HOME/test-broker/config.json`, default
  `~/.config/test-broker/config.json`) and whether it is there; the state dir, the socket, the server log, `runs.db`,
  `boxes.db`, `box-flags.json`; in a git worktree, its `.test-broker.json`. When the server runs and reads another
  config file (its unit has another `XDG_CONFIG_HOME`), a warning says so.
- `config check`: one line per file. Exit 0 when all parse, 1 with each error on a line. Outside a worktree only the
  machine config is checked; a repo with no `.test-broker.json` is fine (its commands run directly). `--repo`
  checks only this repo's file (it must be there).
- `doctor`: one line per check, `ok`, `warn` or `fail`, and a fix under each warn and fail. Exit 0 with no fail, 1
  with a fail. `--json`: `[{ "check", "status", "detail", "fix" }]`. The checks:
  1. `node`: Node 24 or later.
  2. `config`: the machine config parses. `config path` (a warn): the server reads another file.
  3. `server`: the server answers (a fail when it does not); a warn when it runs another version than this client,
     or an older one with no `hello`.
  3b. `service`: the user unit `~/.config/systemd/user/test-brokerd.service`. Not there: a warn (the server does not
     start by itself; `test-broker server install`). Its `ExecStart` names a file that is not there (a removed
     install): a fail. `systemctl --user is-enabled` says anything but `enabled`: a warn. Enabled: ok, with a note
     when lingering is off (the service stops when you log out). With no unit, systemctl is not asked.
  4. `boat`: Boat and the ssh hosts. With the server up, its `hello` says whether Boat is on, and why not; with the
     server down, doctor reads the machine config and, unless Boat is off by config, asks the `boat` CLI once
     (`boat limits --json`, 20 s) as the server's start does. The first rule that matches:
     - `boat.enabled` is `true`, and Boat is off: a **fail** (`boat.enabled is true, but Boat is off: <why>`). Fix:
       install the CLI or `boat login`, then `test-broker server restart`; or set `boat.enabled` to `"auto"` or
       `false`.
     - Boat on, the CLI signed in: ok. Signed out, or the CLI fails from this shell while the server runs Boat: a
       warn.
     - Boat off, and the `boat` CLI is there but fails (`auto`): a warn (`Boat is off: <why>`).
     - Boat off by config (`boat.enabled: false`, or `boat.maxBoxes` 0), no ssh hosts: ok (`local only`).
     - Boat off by config, or no `boat` CLI, with ssh hosts on: ok (`runs go to ssh hosts, then here`).
     - No `boat` CLI (`auto`) and no ssh hosts: a warn (`no remote provider: every run is here`).

     When the machine config now turns Boat on or off but the server still runs as it started, the line adds a note:
     a restart applies it (`test-broker server restart`; no `boat` call for it). Then, each on its own line: an
     older server (v0.11, its `hello` says `ssh: needs-boat`) with ssh hosts listed and Boat off uses no host: a
     **fail**, fixed by a restart on this release (check 5 checks the hosts, not that the server uses them); Boat
     boxes that may still be up (a warn: they were up when Boat turned off; they run until their ttl: `boat stop`
     them, or start once with Boat on); Boat off with `ssh.mode` `trial` (a warn: only that share of the runs uses
     the hosts).
  5. `ssh <name>`, for each host while `ssh.mode` is not `off`: `true` over ssh within 20 s, with the options
     test-brokerd uses (`BatchMode=yes`, `StrictHostKeyChecking=yes`, …); then within 30 s `node -v`, `git
     --version`, `nproc`, the free GB in the home and a writable `~/cib`. No connection or no writable `~/cib`: a
     fail. Node older than 24 (or none), no git, `nproc` below the host's `cpus`, free disk below `ssh.minFreeGb`: a
     warn.
  6. `repo`, in a git worktree: its `.test-broker.json` parses, and its remote script is there and executable.
- `box add ssh <name>` (with Boat on or off):
  1. (Before #72: a refusal when Boat was off. It went: ssh hosts run with Boat off.)
  2. The values follow the config's rules (`--cpus` 2-256, a whole number; `--mem-gb` 1-4096; a name of lowercase
     letters, digits and `-`; …). A bad value: exit 2.
  3. A name or a `host` already listed: exit 1. `ssh.mode` `off` (or unset) with no other host: set to `on`, and
     said. With other hosts listed: refused unless `--enable`, which says which hosts it brings back. A mode of
     `trial` or `on` set by hand before the first host is kept (the host makes the config valid).
  4. Unless `--no-check`: doctor check 5 for the host. A fail stops it (exit 1) with the fix; a warn is printed.
  5. The new config must parse. `--dry-run` prints the new `ssh` part and writes nothing.
  6. The write: a symlink is followed to its target (the link stays); a backup `config.json.bak-<UTC
     yyyymmddThhmmss>` goes next to the target (the newest 5 are kept); a temp file with the old file's mode, then a
     rename. The JSON has 2-space indents and keeps the key order. A file that changed since it was read (its mtime
     or size): nothing is written, exit 1; run the command again. No file yet: it is made (`{}` plus the host; its
     dir 0700, the file 0600).
  7. The server up and reading this file: `server reload`, and its changes are printed. It reads another file: said,
     and not reloaded. The server down: the change applies when it starts.
- `box remove <box>` (`ssh-<name>` or `<name>`): steps 5-7 with the host taken out. The last host: `ssh.mode` is set
  to `off`, and said. The last host on a provider id that has a `providers.<id>` entry is refused (exit 1): remove
  or move that entry first (its billing is never dropped silently). A Boat box is refused (exit 1): the pool manages Boat boxes; `box pause` keeps one out. The
  host takes no new shard and goes once no shard of ours is on it (see "Reload").
- `completion <shell>` prints a completion script for `bash`, `zsh` or `fish`, made from the command table: the
  commands and subcommands, each command's flags, the values of `completion`'s argument, box
  names for the `box` commands and suite names for `run` and `ask`. A value of a `<path>` flag (`--result-file`) and
  the command after `run … --` complete as files. Box names come from the server (the `boxes` op) only when it
  answers within 0.5 s; suite names from the `.test-broker.json` of the worktree you are in. Both come through the
  hidden `test-broker __complete box|suite`, which prints one value per line and never fails (no values instead).
  Install:
  ```bash
  test-broker completion bash > ~/.local/share/bash-completion/completions/test-broker   # or: source <(test-broker completion bash) in ~/.bashrc
  test-broker completion zsh > "${fpath[1]}/_test-broker"                                # a dir on $fpath; or: source <(test-broker completion zsh) after compinit
  test-broker completion fish > ~/.config/fish/completions/test-broker.fish
  ```
  Make the script again after an upgrade (a new command or flag). Values from the server or a repo's config are
  never evaluated: bash compares them by prefix in plain bash (no `compgen -W`), zsh adds them with `compadd`, fish
  prints them. Tested: the bash script is run by the tests (also with hostile values); the zsh and fish scripts are
  only checked with `zsh -n` / `fish -n` where those shells are installed.

**Server**

```
test-broker server run                  # the server in the foreground, in this process (Ctrl-C or closing the terminal stops it)
test-broker server start                # systemctl --user start test-brokerd.service, then wait for it to answer
test-broker server stop [--yes]         # stop it: cancels its remote runs, drops its leases
test-broker server restart [--yes]      # stop, then start (a new release, or a restart-only key)
test-broker server status [--json]      # up?, version, uptime, pid, socket, config file, state dir; leases, runs, boxes
test-broker server reload [--json]      # read the machine config again and apply it; no run stops
test-broker server logs [-f] [-n N]     # the last N lines (default 50) of test-brokerd.log; -f follows it
test-broker server install [--web] [--force] [--dry-run] [--json] # write the user unit(s), daemon-reload, enable --now
test-broker server uninstall [--yes] [--dry-run] [--json] # disable --now, remove the unit(s), daemon-reload
```

- `server install` writes `~/.config/systemd/user/test-brokerd.service` (and with `--web` `test-broker-web.service`,
  plus the web view's token `~/.config/test-broker/web-token` when there is none) from the templates in `scripts/`,
  with the same text `scripts/install.sh` writes. `ExecStart` is the `bin/test-brokerd` of the code the command
  runs from; in the install layout (`~/.local/share/test-broker/releases/<sha>`) that is `current/bin/test-brokerd`,
  so an upgrade (which moves `current`) needs no new unit. The unit's `PATH`: the dirs of `node`, `boat` and `gh` as
  found on your `PATH` now, then `/usr/local/bin:/usr/bin:/bin`. Then `systemctl --user daemon-reload` and `enable
  --now` for each unit, and it waits up to 15 s for the server to answer. A test-brokerd unit that changed while the
  server ran is not applied until `server restart` (a restart cancels remote runs; it says so); a changed web unit
  restarts the web view. It prints a note when lingering is off for your user (`/var/lib/systemd/linger/<user>` is
  not there): the service then stops when you log out and does not start at boot; `loginctl enable-linger $USER`
  fixes that. `--dry-run` prints the unit(s) and the commands and changes nothing.
  - The base is named as `install.sh` names it (`${XDG_DATA_HOME:-$HOME/.local/share}/test-broker/current`, not
    resolved), so both write the same text, also with a home behind a symlink.
  - A unit whose `ExecStart` names another program (a clone's `bin/`, another install) is not replaced silently: it
    prints `ExecStart moves from <old> to <new>` and exits 1; `--force` replaces it.
  - A server that already answers on the socket while the unit is not active (a foreground `server run`): the unit is
    written and enabled for the next login, not started (a second server would fail on the taken socket); it says so.
  - A path with a space or a `%` (systemd splits `ExecStart=` at spaces and expands `%`) is refused, by
    `install.sh` too.
  - A unit file that is a symlink is written through the link (the link stays).

- `server uninstall` runs `systemctl --user disable --now` for each unit that is there, removes the unit files and
  runs `daemon-reload`. Like `stop`, it warns about the runs it cancels and needs `--yes` when stdin is not a
  terminal. It keeps the code, the config and the state, and says where they are.

- `server run` runs `src/tb/main.ts` in the CLI's own process: the same code the unit runs (`bin/test-brokerd` calls
  `main.ts` directly). Use it where there is no systemd user service, or to watch the server. A second server on the
  same socket exits 1 and leaves the first alone. It is for the foreground only: Ctrl-C stops it (and cancels its
  remote runs), and so does closing its terminal. In a terminal (stdout or stderr is a TTY) SIGHUP means the terminal
  closed, so it stops the server, as Ctrl-C does; without a terminal (the unit) SIGHUP reloads the config. Use
  `test-broker server reload` to reload it either way. To keep a server running after you log out, use the service
  (`server start`), not `server run` in the background.
- `server start`, `stop` and `restart` need the unit `server install` (or `scripts/install.sh`) writes
  (`~/.config/systemd/user/test-brokerd.service`); without it they say so and exit 1. `systemctl --user` needs your
  user's service manager: with no login session (a cron job, an ssh command with no session) it fails with "Failed
  to connect to bus"; then they say so and exit 1. `loginctl enable-linger $USER` keeps the manager up with no
  session.
- `stop` and `restart` cancel every remote run and drop every lease here. With any of them active they print `<n>
  run(s) will be cancelled` and ask; when stdin is not a terminal (a script, an agent) they need `--yes`, else exit 1.
- `server status` (and `doctor`) warns when the server runs other server code than the client's release
  (`test-broker server restart` runs the installed one). A client-only release (only the CLI, the web view, scripts,
  tests or docs changed: `install.sh` does not restart the server for it) is not a reason to restart: the server line
  says `a client-only change: no restart needed`, and there is no warning. They tell the two apart by `SERVER_TREE`:
  `install.sh` writes, next to `VERSION`, the hash of the release's server-side files (`scripts/server-tree.sh`), and
  the server reports its own release's hash in `hello` and `status` (`serverTree`). Same hash: the same server code.
  `server status --json` has `versionMatch`: `same`, `client-only` or `differs`.
- `server status` with Boat off says `boat: off (<why>); ssh hosts: on (<n>)` (with Boat on: `boat: on; ssh hosts:
  on`, as before), and the `FAIL` and `warning` lines of `status`. `--json` has the `hello` fields: `boat` (`on` |
  `off`), `boatWhy`, `boatSetting` (`auto` | `on` | `off`), `boatCause` (`config` | `missing` | `failed`, null with
  Boat on), `boatKeptRows`, `ssh` (`on` | `off`), `sshHosts`. An older server (v0.11) may say `ssh: needs-boat`: ssh
  hosts listed with Boat off, which it could not use.
- `server start` against a server that answers but is older than the client (no `hello` op) says so at once and
  exits 0: `server restart` runs the installed version.
- `server logs` reads the file in the state dir: it works with the server down.

### Reload

`test-broker server reload` (or SIGHUP to test-brokerd; the CLI never sends it, an older server dies on it) reads
`~/.config/test-broker/config.json` again and applies what changed. A restart would cancel every run; a reload stops
none.

1. A config that does not parse (or a value out of range) changes nothing: exit 1 with the error.
2. Keys that need a restart are listed (`restartNeeded`, a warning) and left as they are; the rest still applies:
   Boat on or off (`boat.enabled`, `boat.maxBoxes` between 0 and more), `boat.hostId`, `boatBin`, `boat.packing`,
   `ssh.sshBin`, `ssh.scpBin`. ssh host changes apply with Boat on or off. With Boat off, the Boat-only `boat.*` keys
   are kept with no effect until a start with Boat on; when Boat was to be on (`auto`) but its CLI failed at the
   start, `restartNeeded` names `boat (off since the start: <why>)` for them (a reload does not try the CLI again).
3. Every other key applies at once, everywhere together: the server swaps the config while no placement is half way.
   A run that started keeps the values it started with (its start deadline, waits, limits, infra codes); an ask
   reads the config once at its start.
4. ssh hosts:
   - **added**: a row (idle) and a connection. Its slots are cleaned before its first shard, as at a start.
   - **removed**: `removing` in `box list`: no new shards; a claim waiting for it gives up at once (its shard is
     placed elsewhere); its config and connection serve the shards of ours still on it. Once none is (the sweep
     looks every minute), its row goes. Listed again before that, with the same `host` and `user`: the removal is
     cancelled. Once it goes, its pause and any drain go with it.
   - **`host` or `user` changed**: as removed plus added under the same name. The old connection serves the running
     shards; the new host is connected, cleaned and used only once the old one is free. Its speed starts again: the
     old machine's steal, timeouts, scores and probes do not count (`scoreFrom` in `box-flags.json`). The old
     machine's automatic drain (retire, hang, install) and slow mark go. What you set on the name stays: a pause, and
     an operator drain (made with `box drain` before v0.13.0), so a host you paused to move it stays out until
     `box resume`.
   - **other fields** (`cpus`, `memGb`, `slots`, `fsync`, `pin`, `provider`): the next placement uses them. A host
     that shrank below the units in use takes no new shard until its use fits.
   - `ssh.mode` `off` → `on` or `trial`: every listed host is added; → `off`: every host is removed.
   - The cleanup that kills what is left in a host's slots never runs on a host with a shard of ours, nor while
     another row on the same machine and login (`host` and `user`) is busy or removing: a host renamed by a reload is
     cleaned under its new name only once the old row is free.
5. The log has one line per change and a summary: `reload: ssh host devops3 added (devops3, 8 CPUs, 14 GB, 2
   slot(s))`, `reload: boat.maxBoxes 12 → 16`, `reload: done (2 change(s); restart needed for: boat.packing)`.

`--json`: `{ "ok", "changes": [], "restartNeeded": [], "errors": [] }`.

A command that needs the server exits 69 when it does not answer, and 70 when the server is older than the client
(new commands; the old ones exit 2, as before).

## Reference


- `status --json` lists the live runs. Each lease has `runId` (its runs.db row), `branch` (once git answers),
  `fallbackOf` (the Boat run that did not start, for a fallback run) and `where` (`{ "kind": "local", "host" }`).
  Each Boat run has `startedAt`, `root` (the worktree), `branch` and `where` (`{ "kind": "boat", "boxes" }`). Other
  kinds of `where` can come later (ssh). The web view's Live runs card shows them.
- A repo opts in with `.test-broker.json` at its root (suites: `local` cpus/minCpus/memGb/locks, `remote` shards) and,
  for Boat, a remote script in the repo (`remote.remoteScript`).
- `remote` in `.test-broker.json` is the key at the top level and in each suite. Its old name `boat` (read until
  v0.13.0) is an error now, at the top level or in a suite: `.test-broker.json: "boat" is the old name of "remote"
  (test-broker v0.13.0): rename it` (in a suite, the message names `.test-broker.json.suites.<suite>`). Rename the
  key; the shape and the keys inside it are the same.
- Box dependencies: test-broker installs nothing for the code under test. A pool box starts from Boat's plain image
  (it has Docker; sudo needs no password), and the repo's remote script installs what its tests need (apt packages,
  a browser, `just`, `uv`) in a bootstrap step. Boxes are reused, stopped, resumed, and shared by the repos of a pool,
  so the bootstrap must be idempotent, run one slot at a time (a `flock` on `~/cib/bootstrap.lock`), and decide
  from a check of each tool whether to run. **To add a dependency, add both its install and its check**: with the
  install only, the boxes that already ran the bootstrap never get it. A failed install exits with a code in the
  repo's `remote.infraExitCodes` (the box failed); a failure that a branch can cause (a bad version pin) exits with a
  code that is not in that list. Examples: airship's `.test-broker/remote.sh` (`pw_install`: Playwright's Chromium,
  apt only when its OS libraries are missing) and llm-wiki-plugins' (`need_bootstrap`). A pinned tool that the
  repo's own setup installs (llm-wiki-plugins' nono, through `just setup-ci`) needs no bootstrap change: the setup
  checks the version on each run and installs the pin when it differs. Pool boxes never start from a saved Boat image
  (`boat snapshot`, `boat new --from`): to change what a box has, change the repo's remote script, never an image. A
  repo's own saved image does not reach a pool box. Issue 5 tracks a future pool image; until it lands, the remote
  script is the only way.
- Pools: `remote.pool` (default `"shared"`) names the group of boxes a repo shares with the other repos of that pool on
  this dev box. Its Boat environment is `tbx-<hostId>-<pool>`: made on first use to inject nothing (no GitHub token,
  secrets, agent or Boat credentials), and checked before every run; a pool that injects anything is refused. Boxes
  are `tbx-<hostId>-<pool>-<size>-<rand6>`; a daemon touches only its own host's. `boat.hostId` (machine config)
  defaults to the short hostname: set it by hand when two dev boxes share one. The old key `remote.environment` is read and
  ignored: such a repo runs in the `shared` pool.
- Extra repos: `remote.extraRepos: [{ "name", "repo", "ref" }]` names another repo the remote script needs (for example a pinned
  helper service). `ref` is a commit sha, or `<file>#<dotted.key>`: a JSON file in the commit under test and the
  key holding the sha (`services/helper-service/package.json#helperSource.commit`). test-brokerd fetches that commit
  on this dev box (gh's login, through a credential helper), bundles its history once
  (`~/.local/state/test-broker/extra/`), and sends it only to a box that lacks it: `~/cib/extra/<name>.bundle`
  (`refs/cib/extra`), passed to the script as `CIB_EXTRA_<NAME>` (`CIB_EXTRA_HELPER_SERVICE`). Only a private repo is
  sent; its owner need not be in `boat.owners` (the approved repo's own config names it).
- Env vars: a Boat run does not get the caller's environment (it may hold secrets). `remote.passEnv` lists the env var
  names whose values the caller's run passes to the remote script, for example `["HUB_MODE"]` when the test config
  reads `HUB_MODE` to pick a mode. Only listed names that are set go (an empty value goes too; an unset one does not).
  The receipt names them: `env: HUB_MODE="sharded" unset: OTHER`. Do not list a secret: its value is in the receipt.
  Names the broker or the box sets (`CIB_*`, `TEST_BROKER_*`, `PATH`, `HOME`, `LD_*`, `GIT_*`, `BASH_*` and others)
  are refused. A run here (local) has the whole environment, as before.
- Artifacts: `remote.artifacts` lists checkout-relative paths (e.g. `["e2e/test-results", "ci-broker-logs"]`). When a
  Boat shard fails or is killed (not cancelled), they are brought back to
  `~/.local/state/test-broker/runs/<run>.artifacts/<shard>/`, and the receipt prints that path. Over
  `boat.artifactsMaxMb` (200, compressed) they stay on the box.
- The daemon's log: `~/.local/state/test-broker/test-brokerd.log` (rotated at 10 MB, 3 kept), also on stderr (the
  journal). The file does not need journald: a user journal can be unreadable (journald on volatile storage).
- State dir disk use (`~/.local/state/test-broker/`): `runs/<run>.log` (a Boat run's output, every line prefixed
  `[shard]`) is compressed after `compressAfterHours` (24) to `<run>.log.zst` (zstd; `.gz` on a Node without it), and
  the big `.log` and `.txt` files (64 KB or more) of `runs/<run>.artifacts/` to `.gz`, except inside a dir named like
  `*report*` (a Playwright report links its files, so it still opens). Run logs and artifacts are deleted
  after `keepDays` (14). `test-broker logs <run>` reads a done run's log from its file (compressed or not) once the
  run has left the daemon's memory (2 h); else `zstdcat` it. The seeds (`seeds/`) keep the newest 3 per repo (a use
  refreshes a seed) and any seed an upload reads now. A pass runs at start and then at most every 10 min, async and
  in small steps. Before each log is compressed or deleted, runs.db already holds its summary (below).
- `run` exits with the command's (or the Boat run's) code; **75** = busy (nothing ran). The command gets
  `TEST_BROKER_CPUS`. Daemon down: the command runs directly, with a warning. Daemon up but no answer in 60 s (it
  says so after 10 s), or a config error: it runs directly with `TEST_BROKER_CPUS` at a quarter of nproc.
- Usage: `~/.local/state/test-broker/runs.db` (SQLite, kept a year) records every admitted run (repo,
  worktree, branch, HEAD, the tree (a Boat run's snapshot; with steering on, the working copy for a local run or an
  advised ask), suite, shape `whole`/`narrowed`, where it ran and why, exit code, CPUs × time, and per Boat shard its
  box, units, seconds and the `resources:` line), each pool box's
  state changes, and a `boat limits` snapshot every 15 min. Plan hours: 1 = 4 CPUs for an hour (a default box; a
  large one costs 2 an hour). `test-broker usage` prints per day and repo: runs, where they went (remote, local,
  advised), CPU-minutes and each provider's hours; the costliest suites; steering; the Boat pool; and each provider's
  state now (funds, meters, limits). It reads the file directly (daemon down too). Direct runs the client makes on its
  own (daemon down or no answer) are not recorded. `--runs` adds every run (newest first).
- `--json` (and the web view's `/api/usage`) is **`test-broker-usage/2`**, the stable interface for agents and
  scripts (#60). `test-broker usage --help` lists every field. Rules: later versions only add fields; readers ignore
  fields they do not know; every enum is open; a documented field is always present (`null` = unknown), except
  `runs[]` without `--runs`; arrays are never `null`; instants are ISO UTC; days are UTC days; `details` objects are
  display only. Read it rather than runs.db, whose schema may change.
  - `providers[]`: one per bill (`boat`, each ssh provider), with `account` (a label from the machine config, never a
    login or email), `billing`, `funds` (Boat: plan and wallet) and `meters`: one row per metric (`billedUnits`,
    `busyHours`, `upHours`, `starts`, `cost`), window (`minute`, `hour`, `day`, `month`, `period`, or a rolling 24 h)
    and scope (`account`: the provider's figure for the whole account, the same on every machine that shares it;
    `machine`: this machine's use). A row holds the facts (`used`, `left`, `providerLimit`) apart from the operator's
    `policy` (`target`, `cap`, `overCap`, `reserve`, `enforced`) and a `state` (`ok`, `overTarget`, `overCap`).
  - `days[]`, `suites[]`: counts by `where` and use per provider. `billedUnits` are in the provider's `billing.unit`
    (Boat: plan hours, idle up time included; `null` for a flat price); `busyHours` are wall-clock hours a box or host
    ran tests, the same for every provider.
  - `runs[]`: `where` (`remote`, `local`, `advised`), `whereReason` (a code) and `whereMessage`, `providers[]` (a run
    split over Boat and an ssh host lists both), `checks[]`, and `shards[]` with `provider`, `host`, `box`, `code`,
    the `resources:` numbers, `how` (reused, shared, resumed, created, ssh), `waitSecs`, `waitGaveUp`,
    `cpuSteal` (% over the shard, a cancelled one too; `null`: not measured, or the run missed its start deadline), `rerun` (`null`, or the first try of a
    shard that ran again after a box fault: `box`, `provider`, `host`, `how`, `secs`, `cpuSteal`, `reason`; the
    shard's `box`, `how`, `code`, `secs` and `cpuSteal`, and the run's `cpuMin` and `busyHours`, are the last try's
    only; `log` covers both tries) and `log`: its output in short, built as it streams in and kept after the log file is gone: `bytes`, `lines`, `phases` (the
    remote script's `=== [Ns] <step>` lines: each step's seconds), `tests` (the last count line of vitest, pytest or
    Playwright), `failing` (up to 20 test names) and `sources` (bytes per vitest console block file, the 5 biggest
    and the rest: a noisy test file shows here).
  - `pools[]` (the whole pool: `--repo` does not narrow it) gives per day the queue (waits, median wait, starts
    avoided, gave up), box starts, and the box plan hours split into busy, idle gaps, idle tails and early tails (the
    warm pool's), with the idle share and the early stops that drew a box start within 10 min.
- Providers, machine config `providers` (#60): per provider id (`boat`, or an ssh host's `provider`, which defaults
  to the host's name), an `account` label, `billing` (`model`, `unit`, `billsIdle`, `price` `{ amount, currency,
  per: unit | month }`; unset keys take the kind's defaults: Boat a plan in plan hours, ssh a flat price) and
  `limits[]` (`metric`, `window` `hour | day | month | period`, `target` and/or `cap`, `overCap` `refuse | allow`).
  Limits are this machine's own and show as machine meters. A cap is reported only (`enforced: false`) until #61: `run` on such a tree fails closed: exit 2 and nothing runs (other repo config errors run the command directly, so
  a dev is never blocked; an old tree's gate must not run a whole suite here with no lease).

  ```json
  { "providers": { "boat": { "account": "simple10", "limits": [{ "metric": "starts", "window": "day", "cap": 100, "overCap": "refuse" }] } } }
  ```
- Steering, machine config `steer`. A run is **heavy** when the median CPU-minutes of its key's last
  `heavyRuns` (8) finished runs (repo + suite + shape) is at least `heavyCpuMin` (15). It is learned, so it follows a
  suite as it grows or shrinks; a suite's `"heavy": true|false` in `.test-broker.json` overrides it. A new key is not
  heavy until it has a cost. Only heavy runs are judged, by four checks:
  - `sameTree`: this exact tree (tracked and untracked files, as a Boat snapshot sees them) passed this suite with
    the same args (none, or the same narrowed args) within `sameTreeHours` (12), from any worktree;
  - `sameCode`: this exact tree (with uncommitted changes) already ran this suite with the same args
    `sameCodeRuns` (2) times in the last `sameCodeHours` (1), pass or fail, from any worktree. It catches a rerun of
    unchanged code (an agent loop, a retry of a failure); a fix loop (run, fail, fix, run) has a new tree each run and
    is never caught. The message names the earlier runs, their times and results. Runs that ran or still run count;
    an advised ask, a run with no result (released, cut, not started) does not. The tree is worked out (about 0.1 s)
    only when enough runs from this worktree or at this HEAD are in the window. **It only logs** unless
    `steer.checks.sameCode` is `advise` (a new check starts in log mode, also under `steer.mode: "advise"`);
  - `perWorktree`: this worktree started `heavyPerWorktreePerHour` (2) heavy runs in the last hour (an advised ask
    and a Boat run that never started, exit 3, do not count; neither counts toward a suite's heavy class). **Log
    only**: it counted runs, not waste (a fix loop hit it on the third run), so it never advises; a configured
    `advise` acts as `log`. It stays as a number in `test-broker usage`;
  - `budget`: today's box plan hours ÷ the daily target (the plan's hours left at the day's first snapshot, less
    `reserveHours`, over the days left) is at least `softAt` (0.7) **and** this repo used more than its fair share
    (1 ÷ the repos that ran tests) of the last `fairWindowHours` (3) **while other repos are testing**; or the pressure
    is at least 1 (every heavy run). A repo alone on Boat may use the budget.

  `steer.mode` is `off`, `log` (the default: the verdict is recorded on the run, `test-broker usage` counts what it
  would advise, nothing is blocked) or `advise`; `steer.checks` sets a check's own mode (`{"budget": "log"}`,
  `{"sameCode": "advise"}`), never above `steer.mode`.
  An advised run does not run: `run` exits **76** and prints the reasons, the advice (a suite's own `advice`, else
  the top-level `advice` in `.test-broker.json`: the repo's testing policy) and how to run it anyway. Advice that
  names the refused suite in a `code span` (e.g. "run `just test-changed`" when `test-changed` was refused) is
  skipped, as it would only send the caller round again; with none left, a generic line is printed. To run it
  anyway: `TEST_BROKER_CONFIRM="<why>"` (at least 15 characters; recorded on the run). A peek (`ask`) never steers: it shows the checks as they would judge.
- Budget: the daily target counts the plan's hours left **and** the wallet's (`boat limits` `packBalanceHours`), at
  the day's first snapshot, over the days left in the period. With the plan used up, the wallet still pays. Hours
  bought during the day count at once: a snapshot whose hours left (plan + wallet) rose since the one before computes
  the target again from there (it never falls on usage).
- The queue (packing on). A shard that finds no free units and no idle box may **wait** for a busy box about to free,
  rather than resume or create one: when the box will have room within `min(maxWaitSec, startCost)` (with budget
  pressure, `steer.softAt` or more: within `maxWaitSec`). `startCost` is learned: what a box start adds to that
  shard, about 40 s. A holder's time left is its key's p75 (repo, suite, shape, shard and a hash of its args) less the
  time it ran; with no history it is never waited for. One claim per box. When a holder leaves, the claim takes the
  units before the box can go back to the pool. A claim not served by its limit (the time left + max(15 s, 50%), at
  most `maxWaitSec`) gives up, and the shard is placed again with no wait. The start deadline of a shard that waited
  counts from when it got its box. `maxWaitSec`: `.test-broker.json` `remote.maxWaitSec` (default 60), a suite's
  `remote.maxWaitSec`, capped by the machine config `boat.maxWaitSec` (default 180); 0 turns it off. The stream shows
  `waiting for box`; `status` shows each waiting shard; runs.db keeps `waitSecs` and `argsKey` per shard.
- `ask` on Boat: per shard `shared` / `reused` (now), `wait` (about N s for that box), `resume` / `create` (about the
  start cost), or `none` (it would run here), with its usual time (p75); the pool (busy, idle, starting, stopped,
  quarantined, waiting); today's budget (hours, target, pressure, wallet); the steering checks. Nothing is taken or
  started. An agent uses it to decide whether to run a heavy suite now or batch more changes first. It exits 0 when
  a run would start now, on Boat or here: busy CPUs here do not make it 75 when Boat would take every shard.
- The warm pool. Every minute the sweep keeps each pool's **warm target** up on the long idle stop (`idleStopMin`) and
  stops the idle boxes past it after `shortIdleMin` (machine config, default 2). The target, in units, is the larger
  of the p90 of the units busy or claimed over the last 20 min (sampled each minute) and the active agents × units
  per agent; at least one box while any repo of the pool ran a test in the last 30 min, else 0. The boxes in use
  count first, then the idle ones used most recently. Active agents: worktrees with a test run in the last 30 min,
  plus hinted ones. Units per agent is learned per repo from runs.db (last 24 h; 1 with no history). The starts guard:
  when today's Boat starts left (less `startsReserve`) are 25% of the day's limit (less `startsReserve`) or less, every box keeps
  `idleStopMin`. `shortIdleMin` at `idleStopMin` or more turns it off. `status --json` shows `agents` (repo,
  worktree, source `runs` or `hint`) and `warm` per pool (target, D_recent, D_agents, the boxes past it).
- Hints: `test-broker hint --worktree <path> [--ttl 60m]` tells the daemon an agent works there and tests are likely
  soon (a worktree hook calls it); `--gone` says the worktree is gone. The hint counts for `--ttl` (machine config
  `boat.hintTtlMin`, 60), and a test run from the worktree refreshes it. Optional information: kept in memory (lost on
  restart), a worktree with no `.test-broker.json` Boat config is ignored, and the command exits 0, also with the
  daemon down or outside a worktree (2 only for bad arguments).
- Machine settings: `~/.config/test-broker/config.json` (`budgetFactor`, `boat.enabled` (Boat on or off: "Without
  Boat" under ssh hosts), `boat.maxBoxes`, …; defaults in `src/tb/machine-config.ts`). `boat.sizes` (default all four)
  lists the box sizes this machine may use: a suite with a shard of another size runs locally, and idle or stopped
  boxes of that size are deleted within a minute.
- **Boat setup: a Boat machine sets `boat.enabled: true`** (#72). Then a `boat` CLI that fails at a server start
  shows as a FAIL in `status`, `server status`, `doctor` and the web view, not as a quiet switch to Boat off. The
  default, `"auto"`, stays quiet: it is right for a machine that may or may not have Boat. Details: "Without Boat"
  under ssh hosts.
- Units: a shard may give `units` (1-4) instead of `size`. 1 unit = 2 CPUs + 4 GB; a small box holds 1, default 2,
  large 4. Without `units`, the size gives them; with only `units`, the box is the smallest size on this machine that
  holds them. `boat.packing` (machine config, default **off**): shards share boxes by units. A shard takes free units
  on a box already running shards (the best fit), then an idle box, a stopped one, a new one (sized to what the run
  still has to place). Each gets its own slot dir (`~/cib/<slot>`, slot = its first unit), its own CPUs
  (`taskset -c`), and `CIB_SLOT`, `CIB_UNITS`, `CIB_CPUS`, `CIB_CPUSET`, `CIB_MEM_MB`: a remote script must keep
  its slots apart (ports, scratch dirs) before packing goes on. The box goes back to the pool when its last shard
  ends. A shard may also give `memGb` (0.5-16): its RAM, apart from its units (else 4 GB a unit). Packing then
  fits both: e2e at `units: 2, memGb: 11` leaves its large box's other 4 CPUs to a shard of `memGb` 5 or less.
  The box size must hold both (11 GB needs a large box). RAM is not capped on the box: set `memGb` from a measured
  peak.
- Infra exit codes: `.test-broker.json` `remote.infraExitCodes` (else the machine config's `boat.infraExitCodes`, a map
  of `owner/name` to codes) lists the remote script's exit codes that mean the box failed, not the code under test
  (for example 89 bootstrap, 90 no repo, 91 fetch, 92 checkout, 96 disk; not a code that a branch can cause, such as a failed install).
  Before this, a box with `git` gone failed 153 of its 156 shards with exit 91 and was never quarantined (2026-11-20).
- **Infra exit codes count per repo (#100).** Such an exit is counted for **that repo on that box**, not in the box's
  own fail count. A pass of the same repo there (setup got through: the tests passed or failed) clears it; a pass of
  another repo does not. Failures within `infraFailWindowSec` of the last one counted count as one (#38). After
  `infraFailLimit` (3) in a row:
  - an **ssh host is blocked for that repo**: it takes no more of the repo's shards (they go to another host or to
    Boat) and stays in use for every other repo. `box show` has a `blocked:` line, `box list` a `blocked for <repo>`
    note, and the ssh "no room" reason says `blocked for this repo`. The block ends after 24 h, at a pass of the repo
    there, or with `box reset`. A host blocked for **2 repos** is quarantined once nothing of ours runs on it (the
    host, not the repos); a recheck that brings it back clears its blocks. A count with no new failure for 24 h
    starts again from 0.
  - a **Boat box is quarantined**, as before: it comes from a plain image with sudo, and a new box takes its place.

  Seen 2026-12-14: llm-wiki-plugins' remote script exited 89 on the ssh host devops2 (its bootstrap's `sudo apt-get`
  for `git-lfs` and `rg`; the host has no sudo). The host was quarantined 4 times in 2 h and lost to airship too,
  which had run 3,128 shards there without a fault. A remote script should install with tools that need no root on
  an ssh host (Homebrew owned by the run user) and use `sudo -n` only where it must.
- **A repo at fault (#100):** when a repo's infra exit codes fail on 2 different **Boat** boxes in a row with no pass
  of the repo on any box, the fault is the repo's setup (its remote script), not the boxes: Boat boxes all start from
  one image. ssh hosts do not count here (one may lack a tool another has; a block there costs only that repo). From then on until the repo
  passes on a box, no box is charged for it and the shard does not run again: it fails with the code, its output
  says `… the repo's setup (its remote script), not the boxes; no box charged`, and the log says `repo <repo>: infra
  exit codes on 2 Boat boxes in a row with no pass`. The repo's counts on Boat boxes are cleared. So a broken remote
  script cannot quarantine Boat boxes one after another; on ssh hosts it blocks them for itself only.
- **Slow boxes**: a Boat box can run the same shards much slower than its peers for hours (a slow
  or crowded host under the VM; a resume does not move it; `tbx-…-4h8wm3` ran typecheck at about 1.6x its peers
  from 2026-11-26 20:40 UTC). Each box gets a **speed score** from `runs.db`: the median, over its newest 40 passing
  shards of the last 24 h (20 s or longer), of the shard's time ÷ the median of the same shard (repo, suite, shape,
  shard, args) on the other boxes within 12 h of it. 1.0 = as fast as its peers. At `boat.speed.slowAt` (1.4) with
  10 or more scored shards a box is **slow**, until its score falls below `clearAt` (1.25), so a score near 1.4
  does not flip it back and forth. Packing gives a slow box no new shards beside others, no shard waits for it, and
  placement takes, in order, an idle box that is not slow, a stopped one (a resume), then the slow one. A suite
  with `boat.avoidSlow: true` never takes a slow box (a box start instead). With `boat.speed.mode` `retire`
  (default; `avoid`: only last; `off`) a box slow for `retireAfterMin` (120) is drained if it ran a scored shard
  after it turned slow and is still slow; at most `maxRetirePerDay` (2) a day, so a fleet-wide slowdown cannot empty
  the pool (an ssh host's retire does not count: it is kept and rechecked, see ssh hosts). A slow box that gets no
  work is not drained on old shards: they age out of the 24 h window, it has no
  score, and it is used and measured again. Scores are refreshed every 5 min.
- **Probes:** test-brokerd checks idle running boxes itself (never a stopped one: that would cost a start). A box is
  probed once it has been idle `boat.speed.probeIdleSec` (60), after each start and then at most every
  `probeEveryMin` (30; 0 turns probes off), 2 boxes at a time. The probe (`src/tb/probe.ts`, about 7 s) is fixed
  work: sha256 of `probeCpuMb` (2048) MB of zeros on one core, then on every core; `probeDiskMb` (256) MB written and
  read back; each pack file of the box's repo clones read once; free disk and RAM, IO pressure, `git`. A shard
  placed on the box stops the probe at once (it is killed on the box). Results go to `runs.db` (`box_probes`). The
  **probe score** is the box's CPU time (median of its last 3 probes) ÷ the median of the other boxes of its size
  (2 or more); disk times are not in it (on Boat they follow how far a resumed disk has hydrated), but a slow disk
  under IO pressure makes a box slow on its own (below). Either
  score can make a box slow (probes: 2 or more); when they disagree the newer one wins, so a fresh normal probe
  clears a box judged on old shards. A **fault** (an I/O error, a write that fails, under `probeMinFreeGb` (3) GB
  free, `git` gone, a probe that fails or times out) charges the box: `infraFailLimit` (3) in a row quarantines it.
  `test-broker box probe <box>` probes an idle box now; `test-broker box list` shows each box's probe score, disk ratio
  and last probe.
- **CPU steal** (issue 13, `src/tb/steal.ts`): the CPU time the VM's host gives to other VMs while the box has work
  to run. A box ran at 17-56% steal for about 1.5 h and passed both scores (they need many shards or 2 probes, and
  peers may share the crowded host); its shards failed on `beforeAll` hook timeouts. Steal is measured directly,
  box-wide, as steal ÷ (busy + steal) ticks of `/proc/stat`: by the wrapper over every shard (its last line:
  `cib-wrap: cpu steal <pct>% of the CPU time the box wanted over <secs>s (steal <s> of <n> ticks)`) and by every
  probe over its CPU work (`probe.steal`). The newest sample with `boat.speed.stealMinTicks` (300) ticks or more
  counts for `stealAgeMin` (60) min. At `stealSlowPct` (15) or more the box is **slow** and gets **no new shards**
  (issue 22: placing it last was not enough), until a newer sample is below `stealClearPct` (8) or the sample is
  older than `stealAgeMin`; an idle box's probes give the newer sample, and `retire` may drain it. A box slow for
  another reason (run or probe score) is slow for steal only at `stealSlowPct`. A shard that is killed (time limit,
  a lost connection) gives no sample; a shard killed for silence gives one from the kill (below).
  A shard that **failed with a timeout in its output** (a line with `timed out`, `Timeout of <n>`, `exceeded
  timeout`, `ETIMEDOUT` or `Timeout >`, not a passing test's line such as `✓ … timed out`) while its own steal was
  at `stealSlowPct` or more is a **box fault**: the box is charged, the output says `box under CPU steal: <pct>%
  over the shard, and a timeout in its output (<line>)`, and the shard runs again on another box (the receipt names
  it). Packed shards that fail this way within `boat.infraFailWindowSec` (30 s) count as one charge (#38). A
  failure with no timeout, or a timeout at low steal, stays the tests'. `test-broker box list` shows each box's newest
  steal.
  **While a shard runs on a Boat box** (issue 99) the broker reads the box's ticks every `stealCheckSec` (60) s, with
  an exec of its own (the shard's output and its hang timer are not touched). At `stealMovePct` (40) % or more in 2
  checks in a row, in the shard's first `stealMoveWithinMin` (10) min, and with room for it on an ssh host that is not
  slow, the broker claims that place, stops the shard and runs it again there. A shard whose script had already ended
  when the stop reached the box keeps its result. It never starts or uses a Boat box for
  this, moves a shard at most once (not one that already ran again), and gives the time on the first box back to the
  suite's `maxSec`. With no room it checks again until the time is over. The box is not charged, but gets no new
  shards while its steal is high. The receipt and `usage --runs --json` (`rerun`) say why. `stealMovePct` `0` turns
  it off. Seen 2026-12-22: shards at 48% steal ran 850-880 s to a timeout, then passed on an ssh host in 200 s.
  `speed.mode` `off` ignores steal. Samples live in memory: a daemon restart forgets them.
- **Slow disk and repeated timeouts** (issue 53): a box's disk got slow under load for hours (disk 3-6× its peers,
  IO pressure 9-37%). Its whole-tree scan tests timed out on 4 runs in a row, and the run score stayed normal: it
  counts only passing shards. Two more signals make a box **slow** (placement takes it last; `avoidSlow` suites never
  use it; `retire` may drain it):
  - **Slow disk:** the probe's disk ratio (write + read, median of the last 3 probes ÷ its peers') at
    `boat.speed.diskSlowAt` (2) or more, over 2 probes or more, with IO pressure (the probes' median `some avg10`) at
    `diskIoPct` (5) % or more, and the newest probe's own ratio at that level too (one fresh normal probe clears
    it). In 7 days of probes, a disk slow only while a resumed box loads it almost never showed this pressure. Once
    slow for its disk, a box clears below `diskClearAt` (1.5).
  - **Repeated timeouts:** `timeoutFails` (3) failed shards with a timeout in their output (the same lines as for
    steal), from 2 worktrees or more, within `timeoutWindowMin` (120) min. One worktree that fails its own test
    again and again does not count. A busy box is not probed, so this finds what probes miss. In memory only.
  A shard that **failed with a timeout** on a box slow for its disk is a **box fault**: the box is charged, the
  output says `slow disk on the box: <x>x its peers at IO pressure <p>%, and a timeout in this shard's output
  (<line>)`, and the shard runs again on another box. On a box slow only for repeated timeouts, the output gets a
  note (`test-broker: note: box <name> had <n> failed shards with timeouts …`), with no charge and no rerun: a real
  test timeout in a commit that 2 worktrees share fails on every box, and must not quarantine them. `retire`
  does not drain a box for repeated timeouts alone. The daemon log's `box <name>: slow (…)` line gives the disk ratio, the IO pressure and the
  timeout count.
  A shard that **failed with a timeout on a Boat box woken up for it** (resumed from stopped) gets a note (#95):
  `test-broker: note: box <name> was woken up for this shard (resumed from stopped), so its disk was still loading
  and tests ran slower; the timeout in its output (<line>) may be the cold box, not the code under test`. Its reason
  ends with `box <name> was woken up for this shard (cold disk): the timeout may be the box`. It stays a test
  failure: no charge and no rerun. Seen 2026-12-12: tests near a 5 s timeout ran 2.6x–3.7x slower on a just-woken
  box and failed there only.
- **OOM kills** (issue 18, `src/tb/oom.ts`): when a box runs out of memory, the kernel's OOM killer stops a process,
  often a test worker. vitest then reports a plain failure (`Worker exited unexpectedly`) that names no test file,
  and that worker's files never run. The wrapper reads the box's `oom_kill` count (`/proc/vmstat`) before and after
  the script; while it runs, it keeps the box's lowest `MemAvailable` and the pids of the script's session (each
  second). When the count rose, it prints `cib-wrap: oom kill: <n> process(es) … box memory <total> MB, lowest
  available <low> MB`, and for each kill in the kernel log (`dmesg`, else `sudo -n dmesg`) `cib-wrap: oom victim:
  pid <pid> (<name>), <rss> MB resident, <this shard|not this shard|owner unknown>`. A **failed** shard with an OOM
  kill on its box is a **box fault**, whoever the victim was (memory is box-wide; a killed database container fails
  the tests that use it): the output says `box out of memory: the kernel OOM killer stopped <victims>; box memory …`,
  adds `<n> test file(s) never reported` when vitest's `Test Files` summary is short, and the shard runs again on
  another box. The box is **not charged**: it is not broken, its memory was full. An OOM kill on the second box too
  ends with `it may be the tests, not the boxes`. A passing shard is left as it is (the daemon log notes the kill).
  The killed worker's test file is not named: vitest's output does not say which file a worker ran.
  **Killed with its wrapper** (issue 51): when the kill also stops the wrapper, the shard ends with exit 137
  (SIGKILL) and the wrapper prints no end lines, so no OOM report. Seen as pairs of packed shards on a 16 GB box,
  killed in the same second. Exit 137 with no `cib-wrap: cpu steal` line from the attempt is a **box fault**, not
  charged: the output says `killed (SIGKILL, exit 137) together with its wrapper, so no memory report: likely out of
  memory`. The slot is killed (`cib-wrap.sh --kill`, the attempt's own processes only), because what the wrapper
  started may still run, and the shard runs again on another box. Exit 137 with the wrapper alive and no OOM kill is
  named in the output only (`the shard's script was killed … with no OOM kill reported`), as a test failure. To stop these kills, a repo sets
  a shard's `memGb` to its real peak, so the broker does not pack shards that do not fit together.
- **Incomplete installs** (issue 20, `src/tb/install-fault.ts`): one slot's checkout can hold a `node_modules` with
  files missing while the box's other slots are fine; every shard in that slot then fails within seconds with Node's
  `Error: Cannot find module …` (`MODULE_NOT_FOUND`, `ERR_MODULE_NOT_FOUND`). A **failed** shard with that error and
  **no test result** in its output (no vitest `Tests`/`Test Files` total, no pass or fail mark, no pytest or
  playwright total) is a **box fault** when the missing path is inside a `node_modules` directory, or the file that
  required or imported it is (from the `Require stack:` or `imported from`; a runner's prefix on each line is fine).
  Not an install fault: a relative import, a path outside `node_modules`, a package the repo's own source imports (a
  branch can add the import with no dependency), TypeScript's `error TS2307`, and a failure after test results (a
  package can print a caught `Cannot find module` for an optional dependency). The broker removes the `node_modules`
  directories of the slot's checkout (`~/cib/<slot>/<owner__name>`; not one that holds tracked files, and not across
  a mount) while the shard still holds the slot, and the shard runs again on another box; the output says
  `incomplete install in slot <n> of box <box> (<module> not found …)`. The box is **not charged**. A second one in a
  row in the same slot for the same repo (removing `node_modules` did not help; a clean result in the slot resets the
  count) **drains** the box (`drained (install: …)`): it gets no new shards and is deleted once free (an ssh host is
  kept and rechecked). The same fault
  on the second box too ends with `it may be the tests, not the boxes`. Known cost: a tool in `node_modules` that
  loads what a branch's config names (a vitest `environment`, a babel or eslint plugin) with the package not
  installed looks the same; it runs once more on another box (after a fresh install in the slot), then says
  `it may be the tests`. **The remote script must decide from `node_modules` itself whether to install** (pnpm and
  npm do): a stamp file kept outside it would skip the install the broker asks for. A remote script can also check
  its own install (the bins and entry points it needs resolve) and exit with an infra code.
- **Hangs** (issue 22): a shard with no output for `silentSec` is killed, and that is a **box fault**: the output
  says `no output for <n>s (a hang)` with the box's newest steal sample when there is one (`; the box's newest CPU
  steal: <pct>% (<shard|probe>, <m> min ago)`), and the shard runs again on another box. The verdict waits for that
  second run. It **hangs there too**: the tests, and no box is charged (`it may be the tests, not the boxes`). It
  **ends there** (pass or fail): the first box hung where another did not; it is **drained** (`drained (hang: …)`)
  when it was under high steal or had such a hang in the last 24 h, else charged once. The kill prints the
  run's steal so far (`cib-wrap.sh --kill`), so the hang itself gives a steal sample. Any other end (maxSec, a cancel, no
  other box free) charges the first box once. A cancel or a run-wide kill (start deadline, maxSec) never runs a
  killed shard again. Seen 2026-12-04: a box at 25% steal hung the same shard for 600 s in two runs in a row, and the
  operator drained it by hand. Known cost: a run with a hang takes longer (the silence, then the whole shard again).
  A shard run again after any box fault (a hang too) gets its time on the faulted box back (#94): the run's `maxSec`
  deadline moves on by that time, and the output says `(its <n>s on <box> do not count toward the suite's maxSec)`.
  Before, the rerun ended at `maxSec` counted from the run's start, and a slow rerun was cut with no result. A cut
  then says `over the suite's maxSec (<n>s, plus <m>s given back for the time on a faulted box)`.
- **A shard cut by a run-wide kill** (maxSec, the start deadline) never prints its runner's totals line. The broker
  prints the totals of the test files that finished in that try, in the output and in the shard's reason (#94):
  `<k> test file(s) finished before the cut: <f> failed, <p> passed, <s> skipped; failed in: <files>`. It reads
  vitest's line per file (` ✓ |project| src/a.test.ts (12 tests | 1 skipped) 345ms`); other runners give no such line.
  To say how many files did **not** run, the repo's remote script prints the shard's number of test files on a line of
  its own before the tests start (#97): `cib: test files: <n>`. The text is then `<k> test file(s) finished before the
  cut (of <n>; <n-k> not run): …`. A test file that runs in two vitest projects is
  two files in `<n>` (`vitest list --filesOnly` lists it once per project). The newest such line counts. With no line, or a total under `<k>`, that part is left
  out.
- **Pauses and drains:** to keep a box out, pause it: `test-broker box pause <box> [--for 2h] [--reason "<why>"]`
  (see CLI, Pause); `test-broker box resume <box>` puts it back. A pause never deletes a box. The automatic drains
  (retire's, an install's and a hang's) take a Boat box out for good: no new shards, deleted once free (at once when
  it is free), and the pool makes a new one when it needs one; an ssh host is kept and rechecked (ssh hosts,
  Recheck). `test-broker box reset <box> --drain` ends an automatic drain by hand (see CLI, End an automatic drain).
  On a Boat box it helps only while the box still has work: a drained Boat box is deleted as soon as it is free,
  so once it is gone there is nothing to keep. An operator drain made with `box drain` before v0.13.0 shows as a
  pause; `box resume` ends it. Pauses and drains are in `state/box-flags.json`. `test-broker box list` lists every box
  with its score, shards scored, slow time and why it is out, slowest first; `test-broker box show <box>` gives one box
  in detail; `status` shows each box's `speed`, `slow`, `drained` and `view`. No verb pins a suite to a box: boxes come
  and go, and speed ranking already prefers the fast ones.
- **Stale tree check** (issue 10): when the remote script ends with the slot's checkout (`~/cib/<slot>/<owner__name>`,
  the path both example scripts use) at the commit under test, the wrapper hashes every tracked file (0.3-2 s
  for 7,500 files) and compares it with that commit. A file that differs and that the run did not write (older than
  the run's start) is stale: git's checkout skipped it because its cached size and times said it had not changed.
  The wrapper names the files (`cib-wrap: box tree mismatch: …`), rewrites them from the commit for the next run, and
  exits **98**, whatever the script's code: a pass on the wrong tree is not a pass. test-brokerd treats 98 as a box
  fault in every repo (it charges the box and runs the shard once more on another box, below), and the receipt says
  `box tree mismatch`. Seen 2026-12-01 on a resumed box: three typechecks of other branches compiled `mint-vault.ts`
  from an earlier run's snapshot. A checkout at another commit (the script did not check out) is not checked.
- **Tree check before the tests (#25):** the check above runs after the script, and it trusts every file the run
  wrote, the checkout's own writes too. A remote script calls `bash "$(dirname "$0")/cib-wrap.sh" --verify-tree
  <checkout> <sha>` right after its checkout. It hashes every tracked regular file (none exempt) and compares it with
  the commit, and it lists untracked files that are not ignored. A file that differs is rewritten from the commit and
  checked again; an untracked one is removed; the log names them (`tree check: … differed … (git kept them)`). The
  run log gets `cib-wrap: tree verified: HEAD <sha>, tree <tree> (<n> tracked files)`. It exits 98 (a box fault: the
  shard runs on another box) when the checkout is not at the commit, when hashing fails, or when a file still differs.
  Seen 2026-12-05 (tb-775): a typecheck on a box seeded from a bundle passed a commit with a compile error; the same
  tree failed on another box and locally. The slot's run before had tested a commit with the old file.
- **Box faults in a run**: a shard that fails with an I/O fault in its output (`Input/output error`, `EIO`,
  `Read-only file system`, `No space left on device`; a passing shard's output never counts) or with one of the
  repo's infra exit codes ran on a box that failed under it. An I/O fault quarantines the box at once (once its other
  shards end); an infra code is counted for the repo on the box (above). The shard then runs once more on another box (no wait; idle,
  stopped or new), and its time counts from there. The receipt names the cause: `ran again on <box> after a box fault
  on <box>: …` on a pass; `box fault on <box>: …; no other box to run it again` when none was free; and when the
  second box fails the same way, `… it may be the tests, not the boxes`.
- **A box that does not start (#31 part 2):** when a shard's box start fails (a create or resume error, or a resume
  that times out), only that shard is **placed again**: an idle or stopped box, a wait for a busy box (with
  `boat.packing`), or a new box. It never goes to a box that did not start for this run. The run's other shards go
  on, and shards already running are not touched. The output and the log say `box <box> did not start (<why>);
  <shard> placed again on <box> (<how>)`; a pass says `placed again: box <box> did not start (<why>)` in the receipt.
  The shard placed again has its **own start deadline** (`startDeadlineSec`) from then (a wait: from the end of its
  wait); the run-wide deadline no longer judges it. The run ends as **not started** (exit 3) only when the shard has
  no other box, or its second box does not start, or does not start in time. Each failed start still counts toward
  the outage pause; a pause stops new asks, not the placing again of a shard in a run already under way (once per
  shard). Seen 2026-12-07 08:56 UTC: one resume timed out after 120 s and run `tb-438` ended as not started
  (a heavy suite: exit 75), while its other shards had boxes. Note: with the default `startDeadlineSec` (90) a
  resume that times out (120 s) misses the run's deadline first; the shard is placed again only when the start
  fails before the deadline (this host sets 180).
- A start that fails ends the run as **not started** (exit 3), not as a failure: `test-broker run` asks again without
  Boat (a light suite runs here). Before, it ended as a failure (exit 1), so callers saw failing tests during a Boat
  outage (2026-11-23, 06:10-06:27 UTC) and wrote `--no-boat` (now `--here`) into briefs. An upload to the box that fails still ends
  the run as not started at once. A failed resume charges the box like a failed upload: after `infraFailLimit` (3)
  in a row it is quarantined, and the next shard gets another box.
- **A resume that times out, or that Boat answers "not ready" (#31, #38),** is not a hard failure: Boat may still
  bring the box up. The box goes back to `stopped` and is **not resumed again for 10 min**. Reconcile (every 5 min)
  takes it as `idle` as soon as `boat list` shows it running. A timeout is counted against the box once; when the
  box comes up, that count is taken back (also when it comes up after the 10 min). A "not ready (state: updating)"
  answer is Boat's state and is never counted. The hold is kept in `boxes.db`, so it holds across a restart of
  test-brokerd. A held box keeps its place under `maxBoxes`: it is not deleted to make room, as Boat may still be
  starting it. A shard placed again through a wait for a busy box gets that wait on top of the suite's `maxSec`, as
  a wait at the start does.
- **One Boat event counts once (#38):** infra failures of one box within `boat.infraFailWindowSec` (machine config,
  default 30; 0 turns it off) of its last counted one count as **one**. Seen 2026-12-05 21:40 and 2026-12-06 00:17
  UTC: Boat updated the sandboxes, every packed shard on a box failed within about 3 s (`no exit status`, `upload
  failed: mkdir exited null`), and healthy boxes were quarantined until a manual reset. The log says `infra failure
  within 30s of the last one counted: one failure with it`. An I/O fault (a box's own fault) counts at once. No
  automatic recheck of a quarantined Boat box (a recheck would cost a resume): `test-broker box reset --all` still clears
  quarantine. A quarantined ssh host is rechecked on its own (see ssh hosts, Recheck).
- The output of such a fallback has one `RESULT:` line, from the run here: `RESULT: LOCAL-PASS (local fallback; remote
  run <run> not started)` (or `LOCAL-FAIL`), and the exit code is the run's. `LOCAL-` keeps a script that reads
  `RESULT: PASS|FAIL` as a gate result from taking a local fallback for one (#31); the result file says
  `local-pass` or `local-fail`. The not-started receipt says `remote run <run> not started: asking again to run here`
  in place of its `RESULT: FAIL`, after its `not started: <why>` line. (Before v0.13.0 these lines said `Boat run`.)
- **A heavy suite does not fall back (#31).** When the suite is heavy (the steering class: `heavy` in the suite, else
  learned from its past runs), the ask again to run here answers busy: the client prints `remote run <run> gave no
  test result (not started, or box faults only), and this heavy suite does not run here instead: not run` and exits 75, with no `RESULT:` line. A heavy suite run
  here while the machine is busy gave test timeouts, and a false red on a gate run. `TEST_BROKER_LOCAL_FALLBACK=1`
  allows the fallback for one call.
- **Outage pause:** `boat.outageFails` (3) failed box starts within `boat.outageWindowMin` (5), on at least 2 boxes,
  pause Boat for `boat.outagePauseMin` (5): asks get "Boat paused until HH:MM UTC" and run here. Then the next ask
  tries Boat; if that start fails, the pause starts again at once; a start that works clears it. `test-broker status`
  shows it (`boat.outage`). `outageFails: 0` turns it off. Never pass `--here` for an outage: it outlives the
  outage in agents' briefs.
- **Signed out (#14):** when the `boat` CLI's session on this host ends, every Boat call gets a 401. The first 401
  marks Boat signed out: asks and peeks (`test-broker ask`) get "Boat signed out on this host since HH:MM UTC (401):
  the operator must run `boat login`; agents: do not run it, run here or wait (reason: boat-auth)", and run here.
  While signed out, an ask makes one quick Boat call (`boat limits`) at most every 30 s; any Boat call that works
  clears it. No restart is needed after `boat login`. `test-broker status` shows it (`boat.auth`). A daemon that
  starts signed out keeps Boat on in this state (other start errors still turn Boat off). A 401 on a box start or
  upload in a run already placed ends it as not started with the same reason; it does not count toward the outage
  pause and does not charge the box. While signed out no box is charged at all (probes and execs fail with no exit
  status then), except for an I/O fault in a box's own output; a 401 on a box create sets no create backoff. A
  `boat exec` that gets a 401 error frame counts as a 401. A call that began before the state last changed (a long
  exec) does not change it back.
- A lost Boat exec: each attempt has an id (`CIB_ATTEMPT`); the kill after a lost connection fences it, so an exec
  that reaches the box later exits 97 before it touches the slot.
- **A sandbox Boat is updating (#26):** Boat sometimes updates sandboxes while they run. An exec on such a box loses
  its exit status, and every later call gets Boat's error `Sandbox <id> is not ready (state: updating)` (or a 409
  `machine_not_running`). test-brokerd reads that error in the shard's exec, in the kill after a lost exec, in an
  upload or in a probe. Then the box is **not charged** (it is not broken), it gets no new shards for 10 min, and the
  shard runs once more on another box at once (not again on the same box). A box that is not ready again after its
  hold (within 2 h) is charged each time, so a sandbox Boat leaves stopped or stuck is quarantined in the end. A shard
  that lost its exit status twice is a Boat or box fault too; exit 255 twice is not (a test command can exit 255).
  Before, the retry went to the same box,
  failed at once, and the box was quarantined; on 2026-12-05 this quarantined healthy boxes and failed runs.
- **No test failed:** a run whose only failed shards lost their box (to a box Boat was updating, or a connection lost
  twice) ends as **not started** (exit 3), not as a failure. Its receipt says `RESULT: FAIL (no test failed: Boat or
  box faults only; ask again)`, and `test-broker run` asks again, as for any run that did not start. runs.db records
  it as ended `infra`; like a not-started run, it does not count as a heavy run.
- Repo gate: only repos whose owner is in `boat.owners` (default `[]`: none) **and** that GitHub says are private
  (`gh api repos/<repo>` with the dev user's login; cached 30 min, a "no" or a failed check 5 min) go to Boat. The
  gate is Boat's only (#72): it never applies to ssh hosts. A run whose shards all fit on the hosts runs there with no
  gate check (no `gh` call). The gate is checked when a shard needs Boat: at the ask (also when another ask took the
  last host slot meanwhile: the ask then checks the gate and is placed once more, so Boat can take it), or at a retry
  that moves a shard to Boat. A run of a repo that fails the gate never moves to Boat, also on a retry; when its shards do not all
  fit on the hosts, it runs locally, and the ask says why. The why names both parts (#93), so a full host is not
  read as a setup problem: `ssh: no room now for 1 of 1 shard(s) (devops2 busy); Boat: owner airstack is not in
  boat.owners on this machine` (the same forms as with Boat off, below, with Boat's reason at the end).
- Code reaches a Boat box by bundle, never from GitHub: the run bundle (the snapshot; the whole history when there is
  no base). A clean commit that is not on origin also comes as a bundle, so a bundle does not mean uncommitted
  changes: `CIB_DIRTY` (1 = a snapshot of uncommitted changes, 0 = a clean commit) tells the remote script, and
  each receipt names its tree (`tree: <head> (HEAD, no uncommitted changes)` or `tree: <head> + uncommitted
  changes (snapshot <sha>)`). A **seed** goes too when the box's clone (`~/cib/repos/<owner__name>`) lacks the base. The seed is the part
  the box lacks, or the base's whole history for a box with no clone or a partial one (cached in
  `state/seeds/`, the newest 3 per repo are kept). The wrapper puts it in the clone and moves the default branch forward to
  the base. The start deadline covers only placing and starting the boxes, and is held while a box hydrates (Boat's
  hydrate wait, up to 120 s, can be longer than the deadline; the shard then has 20 s more); a seed upload may take
  600 s. When a remote run does not start in time, `test-broker run` runs the command here; runs.db records that
  run's reason as `remote run <id> not started` (`Boat run <id> not started` before v0.13.0; `usage` reads both as
  `remoteNotStarted`), not `--here` (that reason is only the caller's flag).
  State: `~/.local/state/test-broker/`. Socket: `$XDG_RUNTIME_DIR/test-broker.sock`.
- Install or update: `scripts/install.sh` from an unpacked release tarball (`test-broker-vX.Y.Z.tar.gz` on the
  GitHub release; no git clone) or from a clean checkout (no root; a user systemd unit). From a tarball it first
  checks the unpack against its `SHA256SUMS` (each file's sum, and no file more or less) and refuses a partial or
  edited one. The release dir is made `go-w`. Both ways, test-brokerd restarts unless it is active, the release it
  was started from is known (from `/proc/<MainPID>/cmdline`, under the resolved base) and there, its server code hash
  (`scripts/server-tree.sh`, computed now from the files on disk of both dirs; a hash that fails counts as
  different) equals the new release's, it runs with the unit's `PATH` (`/proc/<MainPID>/environ`; unreadable counts
  as different), and its unit did not change. The new release's hash is written as `SERVER_TREE`. A tarball's
  `EXECUTABLES` must match the unpack's exec bits too. One install runs at a time (a `flock` on
  `~/.local/share/test-broker/.install.lock`); a `.tmp-<sha>` dir a killed install left is removed. With no user
  service manager in reach (it also tries `XDG_RUNTIME_DIR=/run/user/<uid>`, for a shell from `sudo -u`, `su`, cron
  or ssh): when a server answers anyway (a lingering manager runs it), it changes nothing and exits 1 with an error
  (it could not restart it; run it again from a login session); with no server, it installs the code and the
  command, skips the units and says so (use `test-broker server run`, or `server install` later). `test-broker
  server install` writes only the units. Logs:
  `test-broker server logs` (the file in the state dir), or `journalctl --user -u test-brokerd`.
- Code: `src/tb/`, on top of the shared `src/core/` (the Boat CLI wrapper, the box pool, the remote wrapper,
  snapshots and receipts). It never imports `src/ci/`.


## ssh hosts (#42)

An ssh host is an always-on machine (a VPS) that runs shards over ssh, beside the Boat pool. It costs a fixed monthly
price and needs no box start, so test-broker uses it **before** Boat. It is **off** unless the machine config names
hosts and sets a mode.

### Config

Machine config (`~/.config/test-broker/config.json`), key `ssh`:

```json
{
  "ssh": {
    "mode": "trial",
    "trialShare": 0.2,
    "hosts": [{ "name": "godlike", "host": "godlike-ny", "user": "tb", "cpus": 8, "memGb": 14, "slots": 1 }]
  }
}
```

| key | meaning |
|---|---|
| `mode` | `off` (default): no host is used. `trial`: only a share of the runs puts its shards on the hosts first; the rest run on Boat as before. `on`: every run puts its shards on the hosts first, then on Boat. |
| `trialShare` | `trial`: the share of runs (0-1, default 0.2) that use the hosts, spread evenly (0.2: every 5th run). |
| `minFreeGb` | a shard does not start on a host with less free disk in the home (default 10). It goes to another host or Boat. |
| `maxWaitSec` | a shard with no room on the hosts waits up to this long for a busy one (default 0: no wait, it goes to Boat at once). See "Wait for a busy host" below. |
| `recheckFirstMin`, `recheckMaxMin` | a host quarantined for its infra failures, or with an automatic drain (retire, hang, install), is rechecked `recheckFirstMin` (default 2) minutes after its quarantine or drain, then after twice as long each time, up to `recheckMaxMin` (default 30), then every `recheckMaxMin`. `recheckFirstMin` 0: no recheck (only `test-broker box reset <host>` for a quarantine, `box reset <host> --drain` for a drain). |
| `recheckMaxReturns` | a host brought back by a recheck this many times in 24 h (default 3) and out again is not rechecked any more: `test-broker box reset <host>` (or `--all`) only. 0: no limit. |
| `sshBin`, `scpBin` | the `ssh` and `scp` commands (default `ssh`, `scp`). |
| `hosts[].name` | 1-31 lowercase letters, digits or `-`. The host's box is `ssh-<name>`. |
| `hosts[].host` | an ssh alias (`~/.ssh/config`) or a host name, such as a Tailscale name. One machine and login (`host` and `user`) may be listed once only. |
| `hosts[].user` | the login. Default: the alias's, else the local user. |
| `hosts[].cpus`, `hosts[].memGb` | what shards may use there. Units are 2 CPUs each, as on Boat (8 CPUs = 4 units). Leave some RAM for the system (16 GB host: `memGb` 14). |
| `hosts[].slots` | the most shards at once. Default: as many as fit with `boat.packing` on, else 1. |
| `hosts[].fsync` | `false`: shards run with fsync off (`CIB_NOFSYNC=1`: the wrapper runs the script under `eatmydata` when it is on the host's PATH), as on Boat. For a host whose disk flushes slowly. Default `true` (fsync on). |
| `hosts[].provider` | the bill the host is on, for the usage report (`providers.<id>` in the machine config). Default: its name. Several hosts on one bill share one provider. |
| `hosts[].slowBy` | how long a shard is expected to take there against a Boat box (default 1; `1.5`: half as long again; 0.1-10). Hosts with a lower one are used first. Above 1, the host is judged slow (and drained by `retire`) only past `speed.slowAt` × `slowBy`, and a shard stopped for CPU steal never moves to it. |
| `hosts[].only` | the repos (`owner/name`) and suites (`owner/name:suite`) the host runs. Default: all. For a slow host: leave out suites whose tests have tight time limits. |
| `hosts[].pin` | `false`: a shard is not pinned to its slot's CPUs (no `taskset`, no `CIB_CPUSET`) and may use every CPU of the host; units still count for placement. For shards that wait more than they compute. Default `true`. |

A repo opts out with `.test-broker.json` `remote.ssh: false`; a suite with its own `remote.ssh: false`. Both then run on
Boat only. After a change, `test-broker server reload` applies it with no restart (see "Reload" above; `ssh.sshBin`
and `ssh.scpBin` need a restart).

### What happens

- **Placement.** At an ask, the run's shards go to the hosts first: biggest first, each to the host where it leaves
  the fewest units spare (a host that is not slow first, then the lowest `slowBy`). A host takes a shard while it has the shard's units in a
  row, its RAM (`memGb`), and a free slot. The shards that do not fit go to Boat as before (packing, waits, starts).
  With `slots: 2`, 8 CPUs / 14 GB takes 2 shards of `units: 2, memGb: 5` (but see the RAM note in host setup), or one
  e2e shard of `memGb` 11. A shard bigger than every host goes to Boat.
- **Wait for a busy host** (#82, `ssh.maxWaitSec`, needs `boat.packing`). A shard with no room on the hosts waits for
  one only when that host should still end it before Boat would: the time until the host has room, plus the shard's
  time there, against its time on Boat, plus a box start when no Boat box is idle. The times are the p75 of runs that
  passed with the same args, kept per host (`runs.db`, 7 days). A time known on one side only gives the other's by the
  host's usual speed ratio to Boat for that shard (the median over the args that passed on both, at least 3 of them).
  Args that never passed go by all args of the shard, when those times are close together (5 passes or more, p90 at
  most 2× p25). A time that is not known either way: no wait. One shard waits per host.
  Another shard may still start there when the waiting one gets its place as soon. A wait that takes 1.5× its estimate
  (at least 15 s more), or `maxWaitSec`, gives up, and the shard goes to Boat. A replay of a week of runs
  (2026-12-23): a wait with no such rule made the mean shard slower; with it, 300 s saved about 10% of the Boat hours at
  about the same speed.
- **Slots.** Each shard on a host gets its own slot dir (`~/cib/<slot>`, slot = its first unit), its own CPUs
  (`taskset`, `CIB_CPUSET`; none with `pin: false`) and `CIB_SLOT`, `CIB_UNITS`, `CIB_CPUS`, `CIB_MEM_MB`, as with
  `boat.packing`, also when the host runs one shard at a time. More than one slot needs a remote script that keeps its
  slots apart (ports, scratch dirs, containers): the same rule as `boat.packing`. fsync stays on unless the host has
  `fsync: false` (Boat always turns it off: its disks flush slowly).
- **Code.** The same path as Boat: the seed bundle (the base, or the part the host's clone lacks), the run's snapshot
  bundle, and each extra repo's bundle (`remote.extraRepos`). A host needs **no GitHub login**, and test-broker never
  clones from GitHub there. A remote script that fetches from `origin` fails on a host as it fails on a Boat box.
- **Start.** The daemon touches the hosts only after it owns its socket: a second test-brokerd started by mistake
  exits at `listen()` before it can kill the live daemon's shards or change its host rows. Then it brings the rows in
  line with the config (a row left busy by the last daemon is idle again), and kills what is left in every slot of
  every host (`cib-wrap.sh --kill` per `~/cib/<slot>`: the last daemon's shards run in their own sessions and outlive
  it). A host takes no shard, and `ask` does not show it, until its cleanup is done. A host that does not answer then
  stays out of use; the sweep tries its cleanup again every minute.
- **One login, one broker.** A host ignores the Boat pools' bounds: every repo of this daemon shares the host's login
  and its `~/cib/repos` clones. Never share a host login with a ci-brokerd (or a second test-brokerd): each kills and
  cleans the other's slots.
- **Clean state.** A host is not fresh like a new Boat box. Before each shard, test-broker runs a slot prep over ssh:
  it makes the slot dir, kills what an earlier run left in the slot's process group (`cib-wrap.sh --kill`), removes
  the slot's old bundles and artifacts tarball, and reads the free disk (no `free_gb` line, or too little: no shard
  there). The clones (`~/cib/repos`), the slot
  checkouts and the package caches stay: warm on purpose. The wrapper kills the slot's group again when the script
  ends. Every kill of a slot's group also removes the slot's RAM scratch, `/dev/shm/cib-<name>-<slot>` (airship's
  remote script keeps its `TMPDIR` there), so an idle slot holds no RAM. Containers a suite starts are the remote script's to remove (test-broker does not touch Docker).
- **Faults.** A lost connection while a shard runs (ssh exits 255, or no exit status) is a **host fault**: the host
  is charged, the slot's group is killed, and the shard runs again on another host or on Boat (the box-fault path). A
  host with too little free disk, or another slot prep fault, before the shard runs: charged, and the shard is placed
  again on another host, then Boat; the run is not failed for it.
- **Down.** A host that does not answer the slot prep or a probe (ssh exits 255: a reboot, a network fault) is
  **down**, not bad: it is **not charged**, the shard is placed again as above, and the host takes no shard and no
  probe until it answers. The sweep tries it every minute: with nothing of ours on it, the call also kills what is
  left in its slots (it may have rebooted, or kept a shard running while it could not be reached). The log says `box
  ssh-<name>: ssh host down, not charged (…)` and then `ssh host answers again after <n> min`. `test-broker box list`
  shows `down for <n> min`. A host down 3 times in 60 min accepts a login but fails the work (dropped sessions, a
  broken login): it is quarantined, and the recheck below takes over. Seen 2026-12-10 14:06 UTC: the provider powered devops2 off and on (about 7 min); 3
  shards failed their slot prep over ssh within 65 s, and the host stayed quarantined until a manual reset. I/O faults, OOM kills, hangs, stale trees and
  incomplete installs work as on a Boat box. A repo's infra exit codes **block the host for that repo only** (#100:
  "Infra exit codes count per repo" above); a host blocked for 2 repos is quarantined. Charges follow the same rules (`infraFailLimit` 3 in a row,
  `boat.infraFailWindowSec`). A test command that exits 255 itself looks like a lost connection: it runs once more
  elsewhere, then the receipt says `it may be the tests, not the boxes`.
- **Quarantine** takes a host out of use. It is never stopped or deleted. `test-broker box reset ssh-<name>` (or
  `box reset --all`) brings it back (as idle). A host is quarantined only for its infra failures; an operator takes a
  host out with a **pause** (`test-broker box pause <name> --for 2h --reason "OS updates"`).
- **Recheck.** A quarantined host comes back on its own, and so does a host with an **automatic drain** (retire,
  hang, install: a host is never deleted, so without a recheck the drain would keep it out for good).
  `ssh.recheckFirstMin` (2) minutes after the quarantine or the drain the sweep probes it (CPU, disk, free space,
  `git`, the ssh call itself) and kills what is left in its slots. After a retire the probe must also not be slow
  (its probe score below `speed.clearAt`, its disk ratio below `diskClearAt`, steal below `stealClearPct`; a probe with
  no Boat peers to score it against counts as not slow); after an install drain the sweep also removes the
  `node_modules` of the drain's repo in every slot (a drain from before v0.11 names no repo: every repo's). All pass:
  the host is idle again, its fail counts cleared, the drain removed (log: `back from quarantine: a recheck passed <n>
  min after it (was: …)`, `back from retire: a recheck passed <n> min after it (was: …)`). After a drain its slow mark
  is cleared and its speed score counts only shards and probes from its return on (`scoreFrom` in
  `box-flags.json`), so old samples do not retire it again at once. Else it stays out, nothing is charged, and the
  next recheck waits twice as long, up to `recheckMaxMin` (30), then every 30 min: 2, 4, 8, 16, 30, 30, … A host back
  `recheckMaxReturns` (3) times in 24 h and out again is rechecked no more (log: `no more automatic rechecks`) until
  `test-broker box reset <host>` (or `--all`), which also starts its count again. `test-broker box list` shows
  `recheck in <n> min`. The count of returns is kept in memory: a restart of test-brokerd starts it again. A pause or
  an operator drain (made with `box drain` before v0.13.0) is never rechecked.
- **Retire.** A retire for speed drains a host as it does a Boat box, but it does not count in
  `speed.maxRetirePerDay` (that limit protects the Boat pool), and the recheck above brings the host back.
- **Old drains.** An operator drain made with `box drain` before v0.13.0 (that command is gone): no new shards; the
  host is kept (never deleted) until `test-broker box resume`.
- **Probes and speed.** An idle host is probed over ssh like an idle Boat box (after `probeIdleSec`, then every
  `probeEveryMin`). Its probe score is against the Boat boxes with as many CPUs (8 CPUs: `large`; runs.db stores the
  probe's size as `ssh:large`). Its run score compares its shard times with the same shards on Boat boxes. Peers are
  Boat boxes only: a host's times never move a Boat box's run or probe score, and never enter the queue's time
  estimates (waits, start costs). `test-broker box list` shows both scores.
- **ssh options.** Every call uses `BatchMode=yes`, `StrictHostKeyChecking=yes` (only a host key already in
  `known_hosts`), `ForwardAgent=no`, `ForwardX11=no`, `ClearAllForwardings=yes` and `PermitLocalCommand=no`, whatever
  `~/.ssh/config` says. ci-broker's ssh runner uses the same options.
- **Boat down.** When Boat is signed out or paused, a run whose shards all fit on hosts still runs there. One that
  needs Boat gets the Boat reason, as before.
- **Records.** runs.db: a run with every shard on hosts has `where` `ssh` (else `boat`); each such shard has
  `kind: "ssh"` and `host`, and its box is `ssh-<name>`. A host costs **no Boat plan hours**: its shards add none,
  and its busy time is not in the box hours or the Boat pool. `test-broker usage` shows ssh runs and the hosts' busy
  hours apart (`ssh`, `ssh-h`, and `ssh hosts busy … h` today). `test-broker status` has `ssh` (mode and hosts), each
  host in `boxes` (`kind`, `host`, units and RAM used), and `kind`/`host` on each run's shards on a host. `test-broker
  ask` shows a shard that fits on a host now as `now on ssh host ssh-<name>` (mode `on` only: a trial run is picked
  at the ask).

### Without Boat (#72)

ssh hosts work with Boat off: a machine may have Boat only, ssh hosts only, both, or neither. Boat off by config
(`boat.enabled: false`, or `boat.maxBoxes` 0): no `boat` call at all. With `"auto"` (the default) the server calls
`boat limits --json` once at its start; when that fails, Boat is off, and no other `boat` call happens until the next
start. While Boat is off, no `gh` call is made for the repo gate.

**Boat on or off** (`boat.enabled` in the machine config; Boat on or off needs a restart):

| Setting | Meaning |
|---|---|
| unset, or `"auto"` (the default) | on when the `boat` CLI answers at the server's start (signed out too), else off |
| `true` | on. A CLI that fails at the start still starts the server, with Boat off (ssh hosts and runs here go on); `status`, `server status`, `doctor` and the web view show a FAIL |
| `false` | off: no `boat` call at all, from the server or from `doctor` |
| `boat.maxBoxes: 0` | off, the same as `false` |

- `boat.enabled: true` with `boat.maxBoxes: 0` is a config error.
- No `boat` CLI and no setting: Boat off (`no boat CLI on the PATH (boatBin: boat)`), ssh hosts on if listed. No
  error.
- **Another program named `boat`.** With `auto`, a program named `boat` on the PATH that is not the Boat CLI gets one
  call, `boat limits --json`, at each server start (and from `doctor` while the server is down). Set
  `boat.enabled: false` to avoid it.
- **A Boat machine** should set `boat.enabled: true`. Then a `boat` CLI that fails at a start shows as a FAIL in
  `status`, `server status`, `doctor` and the web view, not as a quiet switch to Boat off.

**Placement.**

- `ssh.mode` `on`: every run puts its shards on the hosts first, as with Boat. `trial`: only the picked share of the
  runs does; the others run here (there is no Boat to take them). `doctor` warns on `trial` with Boat off.
- A run is all on ssh hosts, or not remote at all. Shards that do not fit: the run takes no host and goes on to the
  local check. The why names the cause: `ssh: no host holds <shard> (<units> unit(s), <MB> MB); Boat is off on this
  machine`; `ssh: the hosts can never hold the <n> shard(s) of this run at once (<k> slot(s) in all; …): add a host,
  or give one more slots (ssh.hosts[].slots); Boat is off on this machine` (the hosts' slots, units or RAM in all fall
  short of the run's shards); or `ssh: no room now for <k> of <n> shard(s) (<host> busy|down|paused|…); Boat is off
  on this machine`.
- A repo or suite with `remote.ssh: false`: `Boat is off on this machine, and this suite does not use ssh hosts`.
- A shard placed again (a host fault, a hang, a host that did not take it) goes to another host, never Boat; with
  none free it ends (`no other ssh host free now (Boat is off on this machine)`).
- Steering: the `budget` check reads Boat data only, so it is off while Boat is off. `sameTree`, `sameCode` and
  `perWorktree` work as with Boat.

**Commands.** Some text differs with Boat off.

- `ask`: `ssh hosts: <n> shard(s)` instead of `remote: …`, each shard `now on ssh host ssh-<name>` (every shard fits)
  or `no box now (it would run here)`; no `Boat pool:` or `Boat budget:` line. With `ssh.mode` `trial`: `ssh.mode trial: a
  share of the runs use the hosts (picked at the run)`. `--json`: the peek's `boat` has `boatOff: <why>` and
  `sshMode`.
- `run`: the lines are the same with Boat on or off (`remote run <id>`, see CLI, Messages). The running line says
  `running on ssh hosts: …` (the server's `boatOff: true`, or its `sshShards`).
- `status`: with ssh hosts on, one line `remote: ssh hosts only (Boat off: <why>)`; no `Boat paused` line.
  `boat.enabled: true` with Boat off: `FAIL: boat.enabled is true, but Boat is off: <why> (test-broker doctor)` (red
  on a terminal). Boat boxes that were up when Boat turned off: `warning: <n> Boat box(es) may still be up (they were
  up when Boat turned off)`. Both lines print also with no provider at all. `--json`: `boat` is an object (null only
  with no provider at all); `providers` is at the top level, also when `boat` is null (`boat`: `on`, `setting`,
  `why`, `cause`, `keptRows`; `ssh`: `on`, `mode`, `hosts`). Read `providers.boat.on`, not `boat: null`, to know
  whether Boat is on.
- `box list`: the hosts. Boat rows kept from a start with Boat on are not shown: `<n> Boat box row(s) not shown: Boat
  is off` (`--json`: `hiddenBoatRows`). They stay in `boxes.db`, with their pauses,
  drains and speed marks, for the next start with Boat on. `box show`, `pause`, `resume`, `reset` and `probe` on one
  of them: `no box <q> in the pool (Boat is off on this machine; its Boat boxes are not managed)`, exit 1.
- **Boat boxes still up.** A Boat box that was up when Boat turned off runs until its ttl (Boat bills it). The server
  log, `status`, `server status`, `doctor` and the web view say how many. Stop them with `boat stop <id>`, or start
  once with Boat on (`box list` then shows them). Their up-hours after Boat turned off are not in `usage`.
- `server status`, `doctor`: see the CLI section. `usage`: the `boat` provider is listed with `configured: false`
  when Boat is off by config, or with `auto` when `runs.db` has no `boat limits` snapshot from the last 30 days
  **and** no Boat box event in the report's window (`--days`); with `boat.enabled: true` it is always configured.
  Its text line goes when it is not configured and has no figures in the window (no Boat pool row, no Boat hours
  in a day).
- `server reload`: ssh host changes apply with Boat off, as with Boat on.

**Shared `boat.*` keys.** Some keys under `boat` apply to ssh hosts too: `startDeadlineSec`, `silentSec`,
`artifactsMaxMb`, `infraExitCodes`, `infraFailWindowSec`, `speed.*`, `packing` (a host's default `slots`) and `hostId`.
The rest are Boat only: `maxBoxes`, `startsReserve`, `idleStopMin`, `shortIdleMin`, `hintTtlMin`, `maxWaitSec`,
`stoppedDeleteHours`, `ttlSec`, `sizes`, `outageFails`, `outageWindowMin`, `outagePauseMin`, `owners`.

**The `gh` calls that stay.** A suite with `remote.extraRepos` still fetches each extra repo on this machine with `gh
auth git-credential`, with Boat on or off: a private extra repo needs the `gh` login here.

### Host setup

On the VPS, as root, once:

1. Make a user with no sudo: `adduser --disabled-password tb`.
2. Put the dev box's public key in `/home/tb/.ssh/authorized_keys` (mode 600, dir 700).
3. Join the host to the tailnet (`tailscale up`). Let sshd take keys only, from the tailnet only: in
   `/etc/ssh/sshd_config` set `PasswordAuthentication no`, `PermitRootLogin no` (or `prohibit-password`),
   `AllowUsers tb` (plus your admin user), and firewall port 22 to `tailscale0` (`ufw allow in on tailscale0 to any
   port 22`, `ufw deny 22`). Restart sshd.
4. Install Node 24 system-wide (NodeSource apt, so it is on the PATH of `bash -lc`), pnpm (`corepack enable`, or
   `npm i -g pnpm`), `git`, `curl` and `taskset` (util-linux). No GitHub token or login on the host (`remote.passEnv`
   refuses `GITHUB_TOKEN` and `GH_TOKEN`). Docker only if a suite needs it (then `usermod -aG docker tb`, and the
   remote script removes its containers). Or, with no root at run time, Homebrew owned by the run user (`brew install
   node pnpm just`): then put `eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv bash)"` at the **top** of the
   user's `~/.bashrc`, above Ubuntu's "not running interactively" return, so `bash -lc` finds brew's tools.
   `~/.config` must belong to the run user (wrangler writes `~/.config/.wrangler`; a root-owned one fails airship's
   `bundle-deps` guard).
5. What the repos' remote scripts install themselves. airship's `.test-broker/remote.sh`:
   - installs `just` with `curl` from `https://just.systems` into `~/.local/bin` (the host needs that https access,
     and `~/.local/bin` on the PATH of a login shell: Ubuntu's `~/.profile` adds it);
   - runs `sudo apt-get update` and `sudo apt-get install` (e2e: `expect`, `ansifilter`, Playwright's browser libraries
     through `playwright install --with-deps`);
   - runs `sudo mount -t tmpfs -o size=6g,… tmpfs .wrangler` in each slot's checkout (else a warning, and disk);
   - and the wrapper may `sudo -n umount` such mounts when it replaces a clone.
   Either install those packages beforehand (`just`, `expect`, `ansifilter`, and once, as root,
   `npx playwright install-deps chromium`) so the script finds them and never calls `apt-get`, or give `tb` a narrow
   sudoers rule (`/etc/sudoers.d/tb`), for example:
   ```
   tb ALL=(root) NOPASSWD: /usr/bin/apt-get update *, /usr/bin/apt-get install *, /usr/bin/mount -t tmpfs *, /usr/bin/umount *
   ```
   Never a general `NOPASSWD: ALL`: a test run must not be root on the host. On a 16 GB host, leave out the `mount`
   rule: the `.wrangler` tmpfs uses RAM, the scarce resource there, and the disk is fast enough with eatmydata (step 8).
6. Disk: the clones, slot checkouts and caches live in `/home/tb/cib`. Give it 50 GB or more; below `minFreeGb` the
   host takes no shard.
7. RAM: tmpfs counts as RAM. airship puts each slot's `.wrangler` on a tmpfs of up to 6 GB, and its `TMPDIR` on
   `/dev/shm`. Two slots of a 5 GB shard plus a full 6 GB tmpfs each need about 22 GB: more than a 16 GB host. Start the
   trial with `slots: 1`, or make the script's tmpfs smaller on the host, and set `memGb` from the measured peak (the
   `resources:` line of each shard). On the Godlike host (16 GB, `slots: 2`), 54 of 478 shards saw the box at 13 GB or
   more, and it wrote about 3 GB to swap. With no swap, a host that runs out of RAM stalls and the OOM killer ends
   shards. Set up 2 levels of swap:
   - zram first (swap in compressed RAM; Node heaps compress 2-3 times): `apt-get install zram-tools`. Its defaults
     (`/etc/default/zramswap`: `PERCENT=50`, `ALGO=lz4`, `PRIORITY=100`) are right. Check that the `zramswap` service
     is enabled.
   - A swap file as the fallback, used only when zram is full (priority -1):
     ```
     fallocate -l 8G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
     echo '/swapfile none swap sw 0 0' >> /etc/fstab
     ```
   - Kernel settings for zram: swap to zram readily (keep the file cache of sources and `node_modules`), and read
     swap back one page at a time:
     ```
     printf 'vm.swappiness=100\nvm.page-cluster=0\n' > /etc/sysctl.d/99-zram.conf && sysctl --system
     ```
   Check: `swapon --show` gives `/dev/zram0` at priority 100 and `/swapfile` at -1.
8. Disk flush: check how long an fsync takes (`dd if=/dev/zero of=f bs=4k count=500 oflag=dsync`). A VPS can take
   several ms each (the Godlike box: about 5.7 ms; 500 took 2.4 s), and a dev stack's SQLite (airship's e2e, on disk
   when its tmpfs cannot be mounted) then crawls. Set the host's `fsync: false` and put `eatmydata` on the PATH
   (`apt-get install eatmydata`, or `brew install libeatmydata`): the airship e2e set then ran in 579 s there. Each
   shard's output then says `cib-wrap: fsync off (eatmydata)`. workerd links libc dynamically, so eatmydata covers
   its `fsync` too. Also mount `/` with `noatime` (no write for each file read): add it to the `/` options in
   `/etc/fstab` (for example `discard,noatime,commit=30,errors=remount-ro`), then `mount -o remount,noatime /`.

On the dev box:

9. Add an alias in `~/.ssh/config` (`Host godlike-ny`, `HostName <tailscale name>`, `User tb`).
10. Connect once by hand (`ssh godlike-ny true`) to accept the host key. test-broker uses `BatchMode=yes` and
   `StrictHostKeyChecking=yes`: an unknown or changed host key fails, it never prompts or accepts.
11. Add the host. `box add ssh` checks it as test-brokerd will (ssh with the same options, then node, git, CPUs, free
   disk, a writable `~/cib`), writes the machine config and reloads the server:
   ```bash
   test-broker box add ssh godlike --host godlike-ny --cpus 8 --mem-gb 14 --dry-run   # see the change
   test-broker box add ssh godlike --host godlike-ny --cpus 8 --mem-gb 14
   ```
   Boat may be on or off. With `ssh.mode` off and no other host, it sets the mode to `on`; for a trial, set
   `ssh.mode` to `trial` by hand first (below).
12. Check every host at any time: `test-broker doctor`.

### Rollout

1. Add the host with `mode: "trial"` (`trialShare` 0.2, `slots: 1`): set `ssh.mode` to `trial` in the machine
   config, then `test-broker box add ssh godlike --host godlike-ny --cpus 8 --mem-gb 14` (it reloads the server).
   The log says `reload: ssh host godlike added …`. `test-broker box list` lists it.
2. Probe it: `test-broker box probe ssh-godlike`. Look at the probe score against the Boat boxes of its size.
3. Let trial runs go for a day. Compare the shard times: `test-broker box list` (run score: 1.0 = as fast as its peers)
   and `test-broker usage --runs --json` (shards with the ssh `provider` against the same shards on Boat).
4. The pilot rule: keep the host only if it is at least as fast as a Boat large box per CPU (run and probe scores 1.0
   or less).
5. Then set `mode: "on"` and `test-broker server reload`: ssh slots first for every run, Boat for the rest.
6. To stop at any time: `mode: "off"` and `test-broker server reload` (or `test-broker box remove godlike`: the last
   host removed sets `mode` to `off`). The host takes no new shard; its row goes once
   no shard of ours is on it. Boat runs everything as before.
