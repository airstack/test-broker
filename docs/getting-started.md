# Getting started

This guide goes from nothing to a first remote run: a test suite that runs on another machine (an ssh host) while
you work. Do the steps in order. The [README](../README.md) is the short version; the
[reference](test-broker.md) has every detail.

What you need:

- a Linux dev machine with systemd, Node.js 24 or later, git, curl and tar;
- a GitHub repo with tests you run with npm (other tools work too: change the example script);
- for remote runs: a second Linux machine you can reach over ssh (a VPS), with Node.js and git.

## 1. Install

First keep your user's services running after you log out. Do this before the install: on a headless VPS (no
desktop session) the systemd user services need it to start and to stay up:

```bash
loginctl enable-linger "$USER"
```

Then install from the release tarball. No git clone is needed. Pick the newest version on the
[releases page](https://github.com/airstack/test-broker/releases) (here v0.12.0):

```bash
v=v0.12.0
cd "$(mktemp -d)"
curl -fsSL "https://github.com/airstack/test-broker/releases/download/$v/test-broker-$v.tar.gz" | tar -xz
"./test-broker-$v/scripts/install.sh"
```

The install script:

1. copies the code to `~/.local/share/test-broker/releases/<sha>/` and points `~/.local/share/test-broker/current`
   at it;
2. links the command `~/.local/bin/test-broker`;
3. writes and starts two systemd user services: `test-brokerd` (the server) and `test-broker-web` (a read-only web
   page).

If your shell does not find `test-broker`, add `~/.local/bin` to your `PATH` (for example in `~/.profile`).

To upgrade later, do the same with the new version. To install from a git clone instead, see the README.

## 2. Start the server and check it

The install started the server (step 1 turned on lingering, so it keeps running after you log out). Check the
setup:

```bash
test-broker doctor
```

Each line is `ok`, `warn` or `fail`. Each warn and fail has a `fix:` line under it. For example:

```
ok    node: node v24.11.0
ok    config: ~/.config/test-broker/config.json is not there: the defaults apply
ok    server: test-brokerd v0.12.0, pid 4242, on /run/user/1000/test-broker.sock
ok    service: test-brokerd.service enabled, runs ~/.local/share/test-broker/current/bin/test-brokerd
warn  boat: no remote provider: every run is here
      fix: test-broker box add ssh …, or set boat.enabled: false
ok    repo: not inside a git worktree: no repo to check

0 fail, 1 warn, 5 ok
```

If the `service` check warns that there is no unit, write it: `test-broker server install`. It writes
`~/.config/systemd/user/test-brokerd.service`, then runs `systemctl --user daemon-reload` and `enable --now`. With no
systemd user session (a container, for example), run the server in a terminal instead: `test-broker server run`.

The `boat` warn above means: no `boat` CLI, and no ssh host yet. Step 3 adds an ssh host. If you will not use Boat,
turn it off, so test-broker never calls a `boat` program: put `{ "boat": { "enabled": false } }` in
`~/.config/test-broker/config.json`, then run `test-broker server restart` (Boat on or off needs a restart). Then
the `boat` line is ok.

## 3. Add an ssh host

An ssh host is an always-on machine that runs test shards over ssh. test-broker uses it before Boat.

ssh hosts work with Boat on or off. With no Boat, no `boat` or `gh` login is needed, and any repo (public or
private) may use the hosts: the repo check (`boat.owners`, private repos only) is Boat's only.

On the host, as root, once:

1. Make a user with no sudo: `adduser --disabled-password tb`.
2. Put your dev machine's public ssh key in `/home/tb/.ssh/authorized_keys` (mode 600, dir 700).
3. Optional, but good: join the host to your Tailscale tailnet (`tailscale up`), and let sshd take keys only, from the
   tailnet only (`PasswordAuthentication no`; the firewall opens port 22 on `tailscale0` only).
4. Install Node.js 24 or later system-wide (so `bash -lc node` finds it), `git`, `curl` and `taskset` (util-linux).
   Do not put a GitHub token or login on the host: test-broker sends the code as git bundles.
5. Give it disk: clones and checkouts live in `/home/tb/cib`. 50 GB or more is good.

On the dev machine:

6. Add an alias in `~/.ssh/config`:
   ```
   Host myvps
     HostName myvps.tailnet-name.ts.net
     User tb
   ```
7. Connect once by hand to accept the host key: `ssh myvps true`. test-broker never accepts a new host key itself.
8. Add the host. Give the CPUs and the RAM shards may use there (leave some for the system), and its slots:
   ```bash
   test-broker box add ssh myvps --host myvps --cpus 8 --mem-gb 14 --slots 2 --dry-run   # see the change first
   test-broker box add ssh myvps --host myvps --cpus 8 --mem-gb 14 --slots 2
   ```
   It checks the host as the server will (ssh, then node, git, CPUs, free disk, a writable `~/cib`), writes the
   machine config and reloads the server. No restart is needed.

   A **slot** is room for one shard. `--slots` is the most shards the host runs at once. Without it the host gets 1
   slot (unless `boat.packing` is on). A run goes to the ssh hosts only when all its shards fit there at once, so a
   suite with 2 shards (such as `e2e` in the example below) needs 2 slots in all, on one host or on two. Give a host
   more than 1 slot only when your remote script keeps its slots apart: the example `remote.sh` does (a dir, a
   `TMPDIR` and a port range per slot). Each shard also needs its CPUs (`units`: 2 CPUs each) and RAM on the host.
9. Check it: `test-broker box list` shows `ssh-myvps`, and `test-broker doctor` has an `ssh myvps` line.

More: [ssh hosts](test-broker.md#ssh-hosts-42) in the reference (slots, a trial mode, swap and disk settings).

## 4. A repo's `.test-broker.json`

Put `.test-broker.json` at the root of the repo. It names your test **suites** and what each one needs. Start small.

**A suite that runs here only:**

```json
{
  "suites": {
    "lint": { "local": { "cpus": 2, "minCpus": 1 } }
  }
}
```

- `cpus`: what the suite wants. `minCpus`: the least it can run with. A run gets between the two, or waits (busy).
- `memGb` (optional): the RAM it needs. `locks` (optional): names only one run may hold at a time, for example
  `["port:3000"]` for a fixed port.

**A suite with one remote shard.** A shard is one part of a suite that runs on one remote box. Add a `remote` block
at the top level (the script that runs a shard) and one in the suite (its shards):

```json
{
  "remote": {
    "remoteScript": ".test-broker/remote.sh",
    "infraExitCodes": [89, 90, 91, 92, 96]
  },
  "suites": {
    "unit": {
      "local": { "cpus": 4, "minCpus": 2, "memGb": 4 },
      "remote": {
        "shards": [{ "name": "unit", "units": 2, "args": ["unit"] }],
        "maxSec": 900
      }
    }
  }
}
```

- `units`: the share of a box the shard needs. 1 unit = 2 CPUs and 4 GB of RAM.
- `args`: what the remote script gets after the commit: here `remote.sh <sha> unit`.
- `maxSec`: the run's time limit.
- `infraExitCodes`: the script's exit codes that mean "the box failed, not the tests". Then the shard runs again on
  another box.
- The suite keeps its `local` block: when no remote box is free, it runs here.

**A suite with 2 shards and `passArgs`.** With `"passArgs": true`, the suite args you give to `test-broker run` go to
the shard too:

```json
"e2e": {
  "local": { "cpus": 8, "minCpus": 4, "memGb": 8, "locks": ["port:3000"] },
  "remote": {
    "shards": [
      { "name": "e2e-1", "units": 2, "memGb": 6, "args": ["e2e", "--shard=1/2"], "passArgs": true },
      { "name": "e2e-2", "units": 2, "memGb": 6, "args": ["e2e", "--shard=2/2"], "passArgs": true }
    ],
    "maxSec": 1800
  }
}
```

`test-broker run e2e --grep login -- npx playwright test --grep login` runs `remote.sh <sha> e2e --shard=1/2 --grep
login` on one box and `… --shard=2/2 --grep login` on another. The command after `--` is what runs here when the
suite runs here.

The full example with all three suites: [examples/.test-broker.json](../examples/.test-broker.json). Check your file:
`test-broker config check --repo`.

## 5. A `remote.sh` that works

The remote script runs one shard on a box. Copy the example and change its modes to your test commands:

```bash
mkdir -p .test-broker
cp ~/.local/share/test-broker/current/examples/remote.sh .test-broker/remote.sh
chmod +x .test-broker/remote.sh
git add .test-broker.json .test-broker/remote.sh && git commit -m "test-broker config"
```

How test-broker calls it:

```
remote.sh <sha> <mode> [args…]
```

| part | what |
|---|---|
| `<sha>` | the commit to test. With uncommitted changes, a snapshot commit made for this run |
| `<mode> [args…]` | the shard's `args`; with `passArgs`, then your suite args |
| `CIB_REPO` | `owner/name` |
| `CIB_SLOT` | the slot: this shard's own dir is `~/cib/<slot>` (shards can share a box) |
| `CIB_BUNDLE` | the run's code as a git bundle; its one ref is `refs/cib/snap` |
| `CIB_BASE`, `CIB_DIRTY` | the commit the bundle builds on; `1` when the code has uncommitted changes |
| `CIB_CPUS`, `CIB_MEM_MB` | the CPUs and RAM (MB) the shard may use. Always set on an ssh host; on a Boat box only with `boat.packing` (else the shard has the whole box) |

`TEST_BROKER_CPUS` is **not** set on a remote box: the client sets it only for a run here. The example sets `CPUS`
to `CIB_CPUS` when it is set, else to the box's `nproc`: size your test workers with it.

What the example does, in order (each step is safe to run again: boxes are reused):

1. Checks free disk. Below 15 GB it removes other repos' clones, oldest first; else it exits 96.
2. Checks that `node` and `npm` are there; else it exits 89.
3. Uses the clone `~/cib/repos/<owner>__<name>` (the wrapper put the history there) and a git worktree per slot;
   else it exits 90. It fetches the run's bundle (else 91) and checks out `<sha>` (else 92).
4. Runs the tree check (`cib-wrap.sh --verify-tree`): every tracked file must be the commit's (else 98).
5. Sets a temp dir and a port range per slot (`TMPDIR`, `TEST_PORT_BASE`), and `CPUS`.
6. Runs `npm ci` (a failure exits 93: a branch can break its own install, so that is a test failure).
7. Runs the mode: `npm test`, `npm run test:unit` or `npm run test:e2e`, with the args. Its exit code is the shard's,
   except 97, 98 and 255: test-broker keeps those for itself (a run it gave up on, a stale tree, a lost ssh
   connection), so the script exits 1 for them.

The script prints lines like `=== [12s] npm ci`: test-broker shows the time of each step from them. The full
contract: [DEVELOPMENT.md, "The remote script contract"](../DEVELOPMENT.md#the-remote-script-contract).

Check the repo: `test-broker doctor` (the `repo` line checks the config and that the script is executable).

## 6. A first run, and what it prints

Run every test through the broker. Put the command that runs the suite here after `--`:

```bash
test-broker run unit -- npm run test:unit
```

When a remote box is free, the shard runs there. stderr says where it runs, and stdout has each output line of the
shard with its name in front, then a receipt (about like this; the first line names where the shards run: `ssh
hosts`, `Boat`, or `ssh hosts and Boat`):

```
test-broker: running on ssh hosts: tb-812-k3x9q (1 shard(s)); Ctrl-C cancels it
[unit] === [0s] checkout 4f2a9c81d0e3 (uncommitted changes)
[unit] === [6s] npm ci
[unit] === [31s] npm run test:unit
[unit]  Tests  212 passed (212)

  PASS unit       default    48s  ssh-myvps  212 passed
  HEAD: 4f2a9c8 add login form
  tree: 4f2a9c81d0e3 + uncommitted changes (snapshot 9b0d7e1a22c4)

RESULT: PASS
```

The exit code is the tests' code: 0 passed. When nothing remote is free, the command runs here with
`TEST_BROKER_CPUS` set (use it to size your test workers). When this machine is busy too, nothing runs: exit 75, and
the message says why and when to try again.

Other commands for a first look:

| command | what it shows |
|---|---|
| `test-broker ask unit` | what a run would get now (here, or which box), without starting anything |
| `test-broker status` | the server, the runs here (leases), the remote runs, the boxes |
| `test-broker logs <run> [-f]` | a remote run's output (`<run>` is the id in the first line, `tb-812-k3x9q`) |
| `test-broker usage` | test use per day, repo and provider (`--runs` lists each run) |
| `test-broker box list` | each box: its state, its speed score, and why it is out |

The web view shows the same: `http://127.0.0.1:18100/ui/`, with the token from `~/.config/test-broker/web-token`.

## 7. Boat (optional)

[Boat](https://boat.dev) runs shards in cloud sandboxes. test-broker keeps a small pool of boxes, reuses them, and
stops idle ones. It uses ssh hosts first, then Boat. To turn it on:

1. Install the Boat CLI and log in (`boat login`). Log in to `gh` too.
2. In `~/.config/test-broker/config.json`, turn Boat on, and name the GitHub owners whose **private** repos may use
   Boat, and the most boxes at once:
   ```json
   { "boat": { "enabled": true, "owners": ["your-github-name"], "maxBoxes": 4 } }
   ```
   With `enabled: true`, a `boat` CLI that fails at a server start is a FAIL in `status` and `doctor`, not a quiet
   switch to Boat off. (If you set `"enabled": false` in step 2, this replaces it.)
3. Run `test-broker server install` (it puts `boat` and `gh` on the service's `PATH`), then
   `test-broker server restart`.
4. Check: `test-broker doctor` (the `boat` line), then `test-broker ask unit`.

The same `.test-broker.json` and `remote.sh` work on Boat boxes. A Boat box starts from a plain image: install what
your tests need in the remote script, once per box (see "Box dependencies" in the [reference](test-broker.md)).

## For scripts and agents

- Run tests only through `test-broker run <suite> -- <command>`. A short rule in your `AGENTS.md` or `CLAUDE.md` is
  enough: "Run tests with `test-broker run <suite> -- <command>`. Exit 75 means busy: do other work, then try again."
- Exit codes of `run`:

  | code | meaning |
  |---|---|
  | the command's code | the tests ran (here or remote) and ended with it; 0 passed |
  | 2 | a test-broker error: bad arguments, the server lost while following |
  | 75 | busy: nothing ran; try again later (the message says when) |
  | 76 | advised against: a heavy run the repo's policy steers off now; `TEST_BROKER_CONFIRM="<why>"` runs it anyway |

- Do not parse the output. Ask for a result file, one JSON object (`test-broker-result/1`) written when `run` ends:
  ```bash
  test-broker run --result-file /tmp/unit.json unit -- npm run test:unit
  ```
  Read its `outcome` (`pass`, `fail`, `local-pass`, `local-fail`, `busy`, `no-result`, `refused`, `direct`, `error`,
  `interrupted`) and `exitCode`. `TEST_BROKER_RESULT_FILE=<path>` does the same.
- `--here` keeps a run on this machine. `test-broker ask <suite> --json` tells, without starting anything, what a run
  would get.
- Other commands take `--json` for one JSON object on stdout. Their exit codes: 0 done, 1 failed, 2 bad arguments,
  69 the server is not running, 70 the server is older than the client (`test-broker server restart`).
