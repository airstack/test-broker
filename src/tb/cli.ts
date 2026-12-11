// test-broker, the client: the entry point. It builds the command table from src/tb/cmd/*.ts and hands argv to the
// CLI kit (src/core/clikit.ts). `run` is the normal path: ask, then run here with the granted CPUs, follow the remote
// run, or exit 75 with the busy reasons. It never blocks a dev: when the server can't be reached (or can't read the
// repo's config) it runs the command directly with a one-line warning.
import { runCli, type App, type Command } from '../core/clikit.ts'
import { cliVersion } from './version.ts'
import { cmdBoxAddSsh, cmdBoxes, cmdBoxList, cmdBoxPause, cmdBoxProbe, cmdBoxRemove, cmdBoxReset, cmdBoxResume, cmdBoxShow, cmdDrainAlias, cmdReset, cmdUndrainAlias } from './cmd/box.ts'
import { cmdConfigCheck, cmdConfigPath, cmdConfigShow, cmdDoctor, MIN_NODE, SSH_CONNECT_SEC } from './cmd/setup.ts'
import { GROUPS } from './cmd/common.ts'
import { cmdAsk, cmdHint, cmdRun, EXIT_ADVISED, EXIT_BUSY } from './cmd/run.ts'
import { cmdSimple, cmdUsage, USAGE_HELP } from './cmd/runs.ts'
import { cmdServerCtl, cmdServerLogs, cmdServerReload, cmdServerRun, cmdServerStatus } from './cmd/server.ts'
import { cmdServerInstall, cmdServerUninstall } from './cmd/install.ts'
import { cmdComplete, cmdCompletion } from './cmd/complete.ts'

// what other modules and the tests import from here (spec §3.2)
export { askExit, EXIT_ADVISED, EXIT_BUSY, fallbackCpus, parseTtl, peekText } from './cmd/run.ts'
export { Conn, describeReason, type Msg } from './cmd/common.ts'
export { boxesText } from './cmd/box.ts'

const json = { name: 'json', type: 'boolean', summary: 'print JSON (one object on stdout)' } as const
const cpus = { name: 'cpus', type: 'string', value: 'n', summary: 'ask for N CPUs here (default: the suite\'s cpus)' } as const
const noBoat = { name: 'no-boat', type: 'boolean', summary: 'run here only: no remote boxes' } as const
const forceLoad = { name: 'force-load', type: 'boolean', summary: 'skip the load check (never a lock)' } as const

/** usage's help: the standard part, then the schema text it had */
const usageDescription = USAGE_HELP.slice(USAGE_HELP.indexOf('What tests cost'), USAGE_HELP.indexOf('\n\n  --days')).replace(/\n/g, ' ')
const usageDocs = USAGE_HELP.slice(USAGE_HELP.indexOf('Units:'))

export const COMMANDS: Command[] = [
  {
    path: ['run'], group: 'Run tests', usage: 'run <suite> -- <cmd>', parse: 'raw', rawGlobals: 'self', args: [{ name: 'suite', complete: 'suite' }], rest: true,
    summary: `run a suite here or on remote boxes (exit ${EXIT_BUSY} busy, ${EXIT_ADVISED} advised against)`,
    synopsis: 'run [options] <suite> [suite args…] -- <command…>',
    description: `Asks test-brokerd, then: runs <command> here with TEST_BROKER_CPUS set (holding the lease until it exits), or follows the remote run (suite args go to its passArgs shards), or exits ${EXIT_BUSY} with why (busy), or exits ${EXIT_ADVISED} with the repo's advice (a heavy run steered off; TEST_BROKER_CONFIRM="<why>" runs it anyway). Here or remote: a suite with remote shards runs on remote boxes (Boat sandboxes or ssh hosts) when one is free, else here; --here keeps it on this machine. Server down: runs <command> directly; server up but no answer in 60s (or an error): runs it directly with TEST_BROKER_CPUS at a quarter of the machine. A remote run that does not start runs here instead and prints RESULT: LOCAL-PASS|LOCAL-FAIL; a heavy suite does not: it exits ${EXIT_BUSY} (TEST_BROKER_LOCAL_FALLBACK=1 lets it run here). --cpus, --force-load, --json and -f/--follow work before or after the suite name; after it, any other argument is a suite arg. --here, --result-file, --no-color and -h work before the suite name only.`,
    flags: [
      { name: 'here', type: 'boolean', summary: 'run on this machine only: no remote boxes' },
      cpus, forceLoad,
      { ...json, summary: 'print the answer as one JSON line on stdout first' },
      { name: 'result-file', type: 'string', value: 'path', summary: 'write the result there as JSON when run ends (test-broker-result/1); also TEST_BROKER_RESULT_FILE' },
      { name: 'follow', short: 'f', type: 'boolean', summary: 'accepted for old callers: run always follows a remote run to its end' },
      { ...noBoat, hidden: true },
    ],
    examples: [
      { cmd: 'test-broker run test-changed -- pnpm test:changed', what: 'run the suite, here or on remote boxes' },
      { cmd: 'test-broker run --here unit --cpus 2 -- pnpm vitest run', what: 'run it on this machine, with 2 CPUs' },
      { cmd: 'test-broker run --result-file /tmp/r.json test-all -- pnpm test', what: 'then read the outcome from /tmp/r.json' },
    ],
    exits: [
      { code: 0, what: 'the tests passed (here or remote)' },
      { code: 2, what: 'a test-broker error: bad arguments, the server lost while following, a remote run that ended in a test-broker error' },
      { code: EXIT_BUSY, what: 'busy: not started (or no result for a heavy suite); retry later' },
      { code: EXIT_ADVISED, what: 'advised against: a heavy suite steered off; nothing ran' },
    ],
    docs: [
      'Any other code is the command\'s own (the tests failed). 128 + n: a signal (SIGINT 130, SIGTERM 143,',
      'SIGHUP 129) while run waited for an answer or followed a remote run; the remote run is cancelled.',
      'While the command runs here, a signal goes to it and run exits with its code.',
      '',
      'Result file (--result-file <path> or TEST_BROKER_RESULT_FILE; the flag wins; the command does not',
      'get the variable): one JSON object, written when run ends by any path (a temp file, then a rename;',
      'mode 0600):',
      '  { "schema": "test-broker-result/1", "outcome", "exitCode", "suite", "run", "remoteRun", "where",',
      '    "retrySec", "earlierPass", "leaseLost", "reason", "brokerVersion" }',
      'outcome: pass, fail, local-pass, local-fail (a remote run did not start; the run here gave the',
      'result), busy, no-result, refused, direct (no lease: the command ran directly), error, interrupted.',
      'Read exitCode for an outcome you do not know. A write that fails is a warning; the exit code stays.',
    ].join('\n'),
    handler: cmdRun,
  },
  {
    path: ['ask'], group: 'Run tests', usage: 'ask <suite>', parse: 'raw', synopsis: 'ask [options] <suite>', args: [{ name: 'suite', complete: 'suite' }],
    summary: 'what a run would get now; takes nothing',
    description: 'A peek: what a run would get now, here and on the remote boxes (per shard: now, a wait for a busy box, a resume or a create, and its usual time), the pool, today\'s budget and the steering checks. Takes no lease, no claim and starts nothing: use it to decide whether to run a heavy suite now or batch more changes first. --cpus, --force-load and --json work before or after the suite name; --here before it only, as for run.',
    flags: [
      { name: 'here', type: 'boolean', summary: 'what a run on this machine only would get: no remote boxes' },
      cpus, forceLoad, json,
      { ...noBoat, hidden: true },
    ],
    exits: [
      { code: 0, what: 'the run would start now (remote, or here)' },
      { code: 2, what: 'an error, or the server is not running' },
      { code: EXIT_BUSY, what: 'it would be busy (here, and no remote box can take it now)' },
    ],
    handler: cmdAsk,
  },
  {
    path: ['hint'], group: 'Run tests', parse: 'raw', synopsis: 'hint --worktree <path> [--ttl 60m] [--gone]',
    summary: 'tell the warm pool that tests are coming',
    description: 'Optional information for the warm pool: an agent works in <path> and tests are likely soon (--ttl: how long that holds with no test run; 30m, 2h or minutes), or the worktree is gone. Exits 0 (also with the server down or outside a worktree), so a worktree hook can call it as is; 2 only for bad arguments.',
    flags: [
      { name: 'worktree', type: 'string', value: 'path', summary: 'the worktree an agent works in' },
      { name: 'ttl', type: 'string', value: 'duration', summary: 'how long the hint holds with no test run (default 60m, at most 24h)' },
      { name: 'gone', type: 'boolean', summary: 'the worktree is gone' },
    ],
    handler: cmdHint,
  },
  {
    path: ['status'], group: 'Runs', parse: 'raw',
    summary: 'runs, leases and boxes now',
    description: 'The server, the leases here, the remote runs, and the boxes by state (each box that is out, with why). --json: the whole object.',
    flags: [json],
    handler: (ctx) => cmdSimple('status', ctx),
  },
  {
    path: ['logs'], group: 'Runs', usage: 'logs <run> [-f]', parse: 'raw', synopsis: 'logs <run> [-f]',
    summary: "a remote run's output",
    description: 'The output of a remote run so far (a run here prints to its own terminal). -f follows it to its end.',
    flags: [{ name: 'follow', short: 'f', type: 'boolean', summary: 'follow the output to the end of the run' }],
    handler: (ctx) => cmdSimple('logs', ctx),
  },
  {
    path: ['cancel'], group: 'Runs', usage: 'cancel <run>', parse: 'raw', synopsis: 'cancel <run>',
    summary: 'stop a remote run',
    description: 'Stops a remote run and frees its boxes. A run here stops with Ctrl-C in its terminal.',
    handler: (ctx) => cmdSimple('cancel', ctx),
  },
  {
    path: ['usage'], group: 'Runs', parse: 'raw', synopsis: 'usage [--days N] [--repo owner/name] [--runs] [--json]',
    summary: 'test use per day, repo and provider',
    description: usageDescription,
    flags: [
      { name: 'days', type: 'string', value: 'n', summary: 'the last N days, today included (default 7, at most 366)' },
      { name: 'repo', type: 'string', value: 'owner/name', summary: 'only this repo (days, suites, checks, runs; providers and pools are this machine\'s whole state)' },
      { name: 'runs', type: 'boolean', summary: 'also list every run, newest first' },
      { ...json, summary: 'one JSON object instead of the tables: test-broker-usage/2, the interface for agents and scripts' },
    ],
    docs: usageDocs,
    handler: cmdUsage,
  },
  {
    path: ['box', 'list'], group: 'Boxes',
    summary: 'every box: state, speed, and why it is out',
    description: 'Each box (a Boat box or an ssh host, ssh-<name>), slowest first: the state you see (idle, busy, starting, stopped, paused, down, quarantined, retired), the state in the database, its speed score (a shard\'s time ÷ the same shard\'s on other boxes; 1.0 = as fast as its peers), its probe score, CPU steal, and why it is out.',
    flags: [{ ...json, summary: 'the whole view as JSON; each box has a view field (shown, db, out)' }],
    exits: [{ code: 0, what: 'done' }, { code: 1, what: 'it failed' }, { code: 2, what: 'bad arguments' }, { code: 69, what: 'the server is not running' }],
    handler: cmdBoxList,
  },
  {
    path: ['box', 'show'], group: 'Boxes', usage: 'box show <box>',
    summary: 'one box in detail, with its recent events',
    description: 'One box: the state you see and every reason it is out, where it is (its Boat id, or the ssh host and its slots), units and RAM in use, its speed and probe scores, CPU steal, fail counts and the last reason, a pause or a drain, the next recheck, and its last 20 events (state changes and probes, newest first). <box>: its name, its Boat id, or the end of its name (devops2 finds ssh-devops2).',
    args: [{ name: 'box', required: true, complete: 'box' }],
    flags: [{ ...json, summary: 'the whole object as JSON' }],
    examples: [{ cmd: 'test-broker box show devops2', what: 'the ssh host ssh-devops2 in detail' }],
    exits: [{ code: 0, what: 'done' }, { code: 1, what: 'no such box, or the name matches more than one' }, { code: 2, what: 'bad arguments' }, { code: 69, what: 'the server is not running' }, { code: 70, what: 'the server is older than this client (restart it)' }],
    handler: cmdBoxShow,
  },
  {
    path: ['box', 'pause'], group: 'Boxes', usage: 'box pause <box>',
    summary: 'take it out of rotation (--for 2h, --reason)',
    description: 'The box takes no new shards; shards on it finish. A shard waiting for it is placed elsewhere at once. The sweep does not probe it and a quarantined one is not rechecked; `box probe` still works on it (to check a host after updates). A pause by itself never deletes a box: a paused Boat box keeps its place under boat.maxBoxes and stops when idle as usual (a drain still deletes it once free). Without --for it lasts until `box resume`. Pausing a paused box sets its end again, and its reason when --reason is given.',
    args: [{ name: 'box', required: true, complete: 'box' }],
    flags: [
      { name: 'for', type: 'string', value: 'duration', summary: 'end the pause after this long: 90s, 30m, 2h, 1d or minutes (at most 30d)' },
      { name: 'reason', type: 'string', value: 'text', summary: 'why, for box list and the log' },
      { ...json, summary: 'the reply as JSON: box, until (ms, or null), view' },
    ],
    examples: [
      { cmd: "test-broker box pause devops2 --for 2h --reason 'OS updates'", what: 'keep the ssh host ssh-devops2 out for 2 hours' },
      { cmd: 'test-broker box pause tbx-h1-shared-large-ab12cd', what: 'keep a Boat box out until box resume' },
    ],
    exits: [{ code: 0, what: 'paused' }, { code: 1, what: 'no such box, or the name matches more than one' }, { code: 2, what: 'bad arguments (a bad --for)' }, { code: 69, what: 'the server is not running' }, { code: 70, what: 'the server is older than this client (restart it)' }],
    handler: cmdBoxPause,
  },
  {
    path: ['box', 'resume'], group: 'Boxes', usage: 'box resume <box>',
    summary: 'put it back in rotation',
    description: 'Ends a pause (also a drain made with the old `box drain`). The box takes shards again. An automatic drain (retire, hang, install) and a quarantine stay: see box reset.',
    args: [{ name: 'box', required: true, complete: 'box' }],
    flags: [{ ...json, summary: 'the reply as JSON: box, was (the pause, or null)' }],
    examples: [{ cmd: 'test-broker box resume devops2', what: 'put ssh-devops2 back' }],
    exits: [{ code: 0, what: 'resumed (also: it was not paused, with a note)' }, { code: 1, what: 'no such box, or the name matches more than one' }, { code: 2, what: 'bad arguments' }, { code: 69, what: 'the server is not running' }, { code: 70, what: 'the server is older than this client (restart it)' }],
    handler: cmdBoxResume,
  },
  {
    path: ['box', 'reset'], group: 'Boxes', usage: 'box reset <box> | --all', synopsis: 'box reset <box> [--drain] | --all [--json]',
    summary: 'clear a quarantine and fail counts (--drain: an automatic drain)',
    description: 'One box: its quarantine, its fail counts and a resume hold; for an ssh host also its down mark and its recheck counts (so automatic rechecks start again). With --drain, also its automatic drain (retire, hang, install), with no probe: its slow mark and its timeout, steal, hang and install-fault counts go, and its speed counts only shards and probes from now on; an ssh host is cleaned before its next shard (its slots killed; after an install drain, the installs of its repo reset); a Boat box is kept only if it still has work (a drained Boat box is deleted once free). --all: every quarantined box (a Boat box as stopped, an ssh host as idle), and every box\'s fail counts and recheck counts. It does not end a pause (box resume ends it, and a drain made with the old box drain). Without --drain an automatic drain stays (an ssh host\'s comes back by a recheck).',
    args: [{ name: 'box', complete: 'box' }],
    flags: [{ name: 'drain', type: 'boolean', summary: 'also remove its automatic drain (retire, hang, install)' }, { name: 'all', type: 'boolean', summary: 'every quarantined box' }, json],
    examples: [
      { cmd: 'test-broker box reset devops2', what: 'clear the quarantine of ssh-devops2' },
      { cmd: 'test-broker box reset devops2 --drain', what: 'also end its retire, hang or install drain: it takes shards again now' },
      { cmd: 'test-broker box reset --all', what: 'every quarantined box back' },
    ],
    exits: [{ code: 0, what: 'done (also: nothing to reset, with a note)' }, { code: 1, what: 'it failed, or no such box' }, { code: 2, what: 'bad arguments' }, { code: 69, what: 'the server is not running' }, { code: 70, what: 'the server is older than this client (box reset <box> and --drain only; restart it)' }],
    handler: cmdBoxReset,
  },
  {
    path: ['box', 'probe'], group: 'Boxes', usage: 'box probe <box>',
    summary: 'run a speed and health check now',
    description: 'A speed and health check of an idle running box now (about 15 s; a stopped box is not started for it). It works on a paused box too: check a host after updates, then box resume. <box>: its name, its Boat id, or the end of its name. test-brokerd probes idle boxes itself after each start and every 30 min.',
    args: [{ name: 'box', required: true, complete: 'box' }],
    flags: [json],
    exits: [{ code: 0, what: 'healthy' }, { code: 1, what: 'a fault, or no such box' }, { code: 2, what: 'bad arguments, or the server is not running' }],
    handler: cmdBoxProbe,
  },
  {
    path: ['box', 'add', 'ssh'], group: 'Boxes', usage: 'box add ssh <name>', synopsis: 'box add ssh <name> --host <alias> --cpus <n> --mem-gb <n> [options]',
    summary: 'add an ssh host (--host, --cpus, --mem-gb)',
    description: `Adds an ssh host to the machine config and reloads the server (no restart). First: the values must be valid (ssh hosts work with Boat on or off); the host must pass doctor's ssh check (ssh with BatchMode and a known host key within ${SSH_CONNECT_SEC}s, then node, git, CPUs, free disk, a writable ~/cib). ssh.mode off with no other host: set to on. ssh.mode off with other hosts listed: refused unless --enable (which brings them back too). The file is written safely: a backup next to it (the newest 5 kept), a temp file and a rename, nothing written when it changed meanwhile. When the server reads another config file it is not reloaded.`,
    args: [{ name: 'name', required: true }],
    flags: [
      { name: 'host', type: 'string', value: 'alias', summary: 'an ssh alias (~/.ssh/config) or a host name (a Tailscale name)' },
      { name: 'cpus', type: 'string', value: 'n', summary: 'the CPUs shards may use there (2 per unit)' },
      { name: 'mem-gb', type: 'string', value: 'n', summary: 'the RAM shards may use there (leave some for the system)' },
      { name: 'user', type: 'string', value: 'login', summary: 'the login (default: the alias\'s, else yours)' },
      { name: 'slots', type: 'string', value: 'n', summary: 'the most shards at once (default 1, or as many as fit with boat.packing)' },
      { name: 'provider', type: 'string', value: 'id', summary: 'the bill it is on, for the usage report (default: its name)' },
      { name: 'no-fsync', type: 'boolean', summary: 'run shards with fsync off (eatmydata), for a slow disk' },
      { name: 'no-pin', type: 'boolean', summary: 'do not pin a slot\'s shard to its CPUs' },
      { name: 'enable', type: 'boolean', summary: 'ssh.mode is off with other hosts listed: turn it on (brings them back too)' },
      { name: 'dry-run', type: 'boolean', summary: 'print the new ssh part of the config; write nothing' },
      { name: 'no-check', type: 'boolean', summary: 'skip the ssh check of the host' },
      json,
    ],
    examples: [
      { cmd: 'test-broker box add ssh devops3 --host devops3 --cpus 8 --mem-gb 14', what: 'check the host, add it, and reload' },
      { cmd: 'test-broker box add ssh devops3 --host devops3 --cpus 8 --mem-gb 14 --dry-run', what: 'show the change only' },
    ],
    exits: [{ code: 0, what: 'added (and reloaded, when the server reads this file)' }, { code: 1, what: 'refused: the check failed, already listed, ssh.mode off without --enable, the file changed meanwhile, or the reload failed' }, { code: 2, what: 'bad arguments or values' }],
    handler: cmdBoxAddSsh,
  },
  {
    path: ['box', 'remove'], group: 'Boxes', usage: 'box remove <box>',
    summary: 'take an ssh host out of the config',
    description: 'Removes an ssh host from the machine config and reloads the server: the host takes no new shard and goes once no shard of ours is on it. <box>: ssh-<name> or <name>. The last host: ssh.mode is set to off. A Boat box is refused (the pool manages Boat boxes: box pause keeps one out). The file is written as box add ssh writes it.',
    args: [{ name: 'box', required: true, complete: 'box' }],
    flags: [{ name: 'dry-run', type: 'boolean', summary: 'print the new ssh part of the config; write nothing' }, json],
    exits: [{ code: 0, what: 'removed (and reloaded, when the server reads this file)' }, { code: 1, what: 'no such ssh host, a Boat box, the file changed meanwhile, or the reload failed' }, { code: 2, what: 'bad arguments' }],
    handler: cmdBoxRemove,
  },
  {
    path: ['config', 'path'], group: 'Setup',
    summary: 'where each config file is',
    description: 'The machine config ($XDG_CONFIG_HOME/test-broker/config.json, default ~/.config/test-broker/config.json) and whether it is there; the state dir, the socket, the server log, runs.db, boxes.db, box-flags.json; in a git worktree, its .test-broker.json. A warning when the server reads another config file (its XDG_CONFIG_HOME differs). Works with the server down.',
    flags: [json],
    exits: [{ code: 0, what: 'done' }],
    handler: cmdConfigPath,
  },
  {
    path: ['config', 'show'], group: 'Setup', usage: 'config show [--repo]',
    summary: 'the config in effect, with defaults filled in',
    description: 'The machine config as the server reads it, with every default filled in, as JSON. --repo: this repo\'s .test-broker.json as parsed. Works with the server down.',
    flags: [{ name: 'repo', type: 'boolean', summary: 'this repo\'s .test-broker.json instead' }, { ...json, summary: 'one line of JSON' }],
    exits: [{ code: 0, what: 'done' }, { code: 1, what: 'the config does not parse, or --repo outside a worktree' }],
    handler: cmdConfigShow,
  },
  {
    path: ['config', 'check'], group: 'Setup',
    summary: 'validate the machine config and this repo\'s config',
    description: 'Parses the machine config and, in a git worktree, its .test-broker.json (with --repo: that one only). One line per file; each error on a line. Works with the server down.',
    flags: [{ name: 'repo', type: 'boolean', summary: 'this repo\'s .test-broker.json only' }, { ...json, summary: 'one JSON object: ok, files [{ what, path, ok, note, error }]' }],
    exits: [{ code: 0, what: 'valid' }, { code: 1, what: 'an error (each on a line)' }],
    handler: cmdConfigCheck,
  },
  {
    path: ['doctor'], group: 'Setup',
    summary: 'check the server, Boat, each ssh host and this repo',
    description: `One line per check (ok, warn, fail), with a fix for each warn and fail: Node ${MIN_NODE} or later; the machine config parses (and is the file the server reads); the server answers (and runs this version); Boat (on and signed in; off by config or with no boat CLI: ok, local only or ssh hosts then here; a boat CLI that fails: a warn; no remote provider at all: a warn; boat.enabled true with Boat off: a fail; Boat boxes that may still be up: a warn); each ssh host (ssh within ${SSH_CONNECT_SEC}s, then node, git, CPUs, free disk, a writable ~/cib); in a git worktree, its .test-broker.json and remote script. Also the service: its unit is installed (a warn when not), runs a file that is there, and is enabled.`,
    flags: [{ ...json, summary: 'a JSON list: [{ check, status, detail, fix }]' }],
    exits: [{ code: 0, what: 'no check failed (warns allowed)' }, { code: 1, what: 'a check failed' }],
    handler: cmdDoctor,
  },
  {
    path: ['completion'], group: 'Setup', usage: 'completion <shell>',
    summary: 'print a shell completion script (bash, zsh, fish)',
    description: 'Prints a completion script for bash, zsh or fish, made from this command table: the commands, their flags, box names (from the server, only when it answers within half a second) and suite names (from this repo\'s .test-broker.json). Make it again after an upgrade.',
    args: [{ name: 'shell', required: true, choices: ['bash', 'zsh', 'fish'] }],
    examples: [
      { cmd: 'test-broker completion bash > ~/.local/share/bash-completion/completions/test-broker', what: 'bash: loaded in each new shell' },
      { cmd: 'test-broker completion zsh > "${fpath[1]}/_test-broker"', what: 'zsh: a dir on $fpath (compinit loads it)' },
      { cmd: 'test-broker completion fish > ~/.config/fish/completions/test-broker.fish', what: 'fish' },
    ],
    exits: [{ code: 0, what: 'done' }, { code: 2, what: 'no such shell' }],
    handler: cmdCompletion,
  },
  {
    path: ['__complete'], group: 'Setup', hidden: true, summary: 'values for shell completion (box, suite)',
    args: [{ name: 'kind', required: true }],
    handler: cmdComplete,
  },
  {
    path: ['server', 'run'], group: 'Server',
    summary: 'run the server in the foreground',
    description: 'Runs test-brokerd in this process (the same code the service runs), with its log on stderr and in the server log. It runs in the foreground only: Ctrl-C (or SIGTERM) stops it and cancels its remote runs, and so does closing its terminal (SIGHUP in a terminal stops it; elsewhere SIGHUP reloads the config). test-broker server reload applies config changes either way. To keep a server running after you log out, use the service: test-broker server start. For a machine with no systemd user service, or to watch it.',
    exits: [{ code: 0, what: 'stopped' }, { code: 1, what: 'it could not start (another server answers on the socket, a bad config)' }],
    handler: cmdServerRun,
  },
  {
    path: ['server', 'start'], group: 'Server', usage: 'server start|stop|restart', synopsis: 'server start',
    summary: 'control the background service',
    description: `Starts the user service (systemctl --user start ${'test-brokerd.service'}) and waits for it to answer. 'server stop' and 'server restart' stop it too.`,
    flags: [json],
    exits: [{ code: 0, what: 'done' }, { code: 1, what: 'it failed: no service unit, no user bus (a login session or lingering is needed), systemctl failed' }],
    handler: (ctx) => cmdServerCtl('start', ctx),
  },
  {
    path: ['server', 'stop'], group: 'Server', hidden: true, synopsis: 'server stop [--yes]',
    summary: 'stop the background service',
    description: 'Stops the user service. A stop cancels every remote run and drops every lease here: with runs active it warns and asks; when stdin is not a terminal it needs --yes.',
    flags: [{ name: 'yes', short: 'y', type: 'boolean', summary: 'stop even with runs active (they are cancelled)' }, json],
    exits: [{ code: 0, what: 'stopped' }, { code: 1, what: 'it failed, or runs are active and there is no --yes' }],
    handler: (ctx) => cmdServerCtl('stop', ctx),
  },
  {
    path: ['server', 'restart'], group: 'Server', hidden: true, synopsis: 'server restart [--yes]',
    summary: 'restart the background service',
    description: "Restarts the user service, then waits for it to answer. A restart cancels every remote run and drops every lease here: with runs active it warns and asks; when stdin is not a terminal it needs --yes. A config change needs no restart: 'test-broker server reload'.",
    flags: [{ name: 'yes', short: 'y', type: 'boolean', summary: 'restart even with runs active (they are cancelled)' }, json],
    exits: [{ code: 0, what: 'restarted' }, { code: 1, what: 'it failed, or runs are active and there is no --yes' }],
    handler: (ctx) => cmdServerCtl('restart', ctx),
  },
  {
    path: ['server', 'status'], group: 'Server',
    summary: 'is it up, its version, uptime, socket',
    description: 'The server: its version (a warning when it differs from this client\'s), uptime, pid, socket, config file, state dir, whether Boat and the ssh hosts are on; then its leases, runs and boxes by state.',
    flags: [{ ...json, summary: 'one JSON object: the server\'s facts, clientVersion, and counts of leases, runs and boxes by state' }],
    exits: [{ code: 0, what: 'it is up' }, { code: 69, what: 'it is not running' }, { code: 70, what: 'it is older than this client' }],
    handler: cmdServerStatus,
  },
  {
    path: ['server', 'reload'], group: 'Server',
    summary: 'apply config changes without stopping runs',
    description: 'The server reads its machine config again and applies what changed, with no restart: runs keep going (a run that started keeps the values it started with). Some keys need a restart (Boat on or off: boat.enabled, boat.maxBoxes between 0 and more; boat.hostId, boatBin, boat.packing, ssh.sshBin, ssh.scpBin): they are listed and left as they are. An ssh host taken out of the config takes no new shard and goes once no shard of ours is on it. A config that does not parse changes nothing.',
    flags: [{ ...json, summary: 'one JSON object: ok, changes, restartNeeded, errors' }],
    exits: [{ code: 0, what: 'applied (see the changes, and any key that needs a restart)' }, { code: 1, what: 'the config has errors: nothing changed' }, { code: 69, what: 'the server is not running' }, { code: 70, what: 'the server is older than this client (restart it)' }],
    handler: cmdServerReload,
  },
  {
    path: ['server', 'logs'], group: 'Server', usage: 'server logs [-f]',
    summary: 'the server log',
    description: 'The last lines of the server log (test-brokerd.log in the state dir). Reads the file: works with the server down. -f follows it.',
    flags: [
      { name: 'follow', short: 'f', type: 'boolean', summary: 'follow the log as it grows (Ctrl-C ends it)' },
      { name: 'lines', short: 'n', type: 'string', value: 'n', summary: 'how many lines (default 50)' },
    ],
    exits: [{ code: 0, what: 'done' }, { code: 1, what: 'no server log yet' }, { code: 2, what: 'bad arguments' }],
    handler: cmdServerLogs,
  },
  {
    path: ['server', 'install'], group: 'Server', usage: 'server install [--web]',
    summary: 'install the service: the systemd user unit, started at login',
    description: 'Writes ~/.config/systemd/user/test-brokerd.service (and with --web test-broker-web.service, the read-only web view, and its token) from the templates in scripts/, running this install\'s bin/test-brokerd (in the layout of scripts/install.sh: the current link, so an upgrade needs no new unit). Then systemctl --user daemon-reload and enable --now: the server starts now and at each login. A unit that changed while the server ran is applied at the next restart (a restart cancels remote runs). A unit that runs another install (a clone, another dir) is replaced only with --force: it says where ExecStart moves from and to. A server that already answers but not from the unit (a foreground server run) is left alone: the unit is enabled for the next login, not started. Paths with a space or a % are refused. Says when lingering is off (then the service stops when you log out: loginctl enable-linger $USER). No root.',
    flags: [
      { name: 'web', type: 'boolean', summary: 'also the web view\'s unit (test-broker-web.service)' },
      { name: 'force', type: 'boolean', summary: 'replace a unit that runs another install (ExecStart moves)' },
      { name: 'dry-run', type: 'boolean', summary: 'print the unit(s) and the commands; write and run nothing' },
      json,
    ],
    examples: [
      { cmd: 'test-broker server install', what: 'install and start the service' },
      { cmd: 'test-broker server install --web --dry-run', what: 'show both units first' },
    ],
    exits: [{ code: 0, what: 'installed (see the notes)' }, { code: 1, what: 'it failed: an incomplete install, ExecStart moves without --force, a space or % in a path, no user bus, systemctl failed' }],
    handler: cmdServerInstall,
  },
  {
    path: ['server', 'uninstall'], group: 'Server',
    summary: 'stop the service and remove its unit(s)',
    description: 'Stops and disables test-brokerd.service (and test-broker-web.service when it is there), removes the unit files and runs daemon-reload. A stop cancels every remote run and drops every lease here: with runs active it warns and asks; when stdin is not a terminal it needs --yes. The code, the config and the state (run history) stay; it says where.',
    flags: [
      { name: 'yes', short: 'y', type: 'boolean', summary: 'uninstall even with runs active (they are cancelled)' },
      { name: 'dry-run', type: 'boolean', summary: 'print what it would do; change nothing' },
      json,
    ],
    exits: [{ code: 0, what: 'removed (or nothing to remove)' }, { code: 1, what: 'it failed, or runs are active and there is no --yes' }],
    handler: cmdServerUninstall,
  },
  // the old names (spec §4.6): hidden, the old output exactly, one note on stderr first
  { path: ['boxes'], group: 'Boxes', hidden: true, aliasOf: 'box list', parse: 'raw', summary: 'the old name of box list', synopsis: 'boxes [--json]', handler: cmdBoxes },
  { path: ['reset'], group: 'Boxes', hidden: true, aliasOf: 'box reset --all', parse: 'raw', summary: 'the old name of box reset --all', synopsis: 'reset', handler: cmdReset },
  { path: ['box', 'drain'], group: 'Boxes', hidden: true, aliasOf: 'box pause', parse: 'raw', summary: 'the old box drain: no new shards; a Boat box is deleted once free, an ssh host is kept', synopsis: 'box drain <box> [--reason "<why>"]', handler: cmdDrainAlias },
  { path: ['box', 'undrain'], group: 'Boxes', hidden: true, aliasOf: 'box resume', parse: 'raw', summary: 'the old box undrain: removes any drain', synopsis: 'box undrain <box>', handler: cmdUndrainAlias },
]

export function app(): App {
  return { name: 'test-broker', version: cliVersion(), description: 'manage distributed test runs, here and on remote boxes', groups: GROUPS, commands: COMMANDS }
}

export function main(argv: string[]): Promise<number> {
  return runCli(app(), argv)
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).then((c) => {
    // exit only after stdout drains: process.exit() can cut a pending write to a pipe (status was cut at 8 KB)
    process.exitCode = c
    process.stdout.write('', () => process.exit(c))
  })
