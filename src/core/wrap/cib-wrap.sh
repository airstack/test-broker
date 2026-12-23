#!/usr/bin/env bash
# ci-broker's generic wrapper, uploaded with the profile script to ~/cib/<slot>/ on every run.
#   bash ~/cib/<slot>/cib-wrap.sh <sha> <args…>     env: CIB_REPO CIB_SHA CIB_SLOT CIB_BASE CIB_BUNDLE CIB_DIRTY CIB_TOKEN_LINE
#   bash ~/cib/<slot>/cib-wrap.sh --kill [--fence <attempt>]
#                                                   kill this slot's process group (cancel, timeout, lost connection);
#                                                   --fence: that attempt (CIB_ATTEMPT) never runs, even if its exec
#                                                   reaches the box later, and the kill stops only that attempt: a
#                                                   late kill never stops the next shard in the slot
#   bash ~/cib/<slot>/cib-wrap.sh --stop <attempt>  stop that attempt only while its script runs (#99): prints `cib-wrap:
#                                                   stopped`, its steal line, and kills it. Else (it did not start yet,
#                                                   or its script has ended) prints `cib-wrap: not running` and changes
#                                                   nothing: the attempt goes on, and its result and tree check count
# 1. CIB_TOKEN_LINE=1: read exactly one line from stdin into GITHUB_TOKEN; then stdin is closed in every case, so
#    nothing downstream can read the ssh stdin.
# 2. Kill the leftover process group recorded in run.pid (a run the broker lost), then start the profile script
#    (remote.sh, next to this file) in its own session, recording its pgid in run.pid. Slots never touch each
#    other's processes: each has its own run.pid.
# 3. When the script ends, kill what it left in its group; exit with the script's code.
# Every kill also ends the processes that left the group (setsid, a sandbox) by the CIB_RUN token in their environment.
# CIB_SEED (test-broker): a bundle with refs/cib/seed, the run's base and its history (or the part the box lacks). The
# wrapper puts it into ~/cib/repos/<owner__name> before the script runs, so the script finds its base without
# GitHub. No clone, or a partial one (it would fetch blobs from origin): a new full clone, and the slot's checkout of
# the old one goes too. CIB_DEFAULT_BRANCH + CIB_BASE: the default branch moves forward to the base (never back),
# so a script that diffs against it sees the same merge-base as the dev box.
# CIB_NOFSYNC=1 (Boat boxes): run the script under eatmydata, so fsync is a no-op. Boat disks are slow to flush: a
# runtime test shard took 389-447 s with fsync and 172 s without. Installed once per box when
# missing (passwordless sudo); without it the script runs as before.
# CIB_ATTEMPT (test-broker): this attempt's id. A fenced attempt exits 97 before it touches the slot: a Boat exec that
# came back with no status can still reach the box after the broker gave up on it, and must not run then. CIB_FENCE:
# attempts the broker lost on this slot before (space-separated), fenced first, so a fence never hangs on a kill exec
# reaching the box. slot.lock (fd 7) covers the fence check + start + run.pid, and every kill: a kill either fences an
# attempt before it starts or finds it in run.pid.
# CIB_CPUSET (test-broker, boat.packing): the script runs under `taskset -c $CIB_CPUSET`, so shards that share a box
# keep to their own CPUs (none: not pinned, as on an ssh host with pin: false). CIB_UNITS, CIB_CPUS and CIB_MEM_MB tell
# the script its share.
# A slot's RAM scratch: /dev/shm/cib-<name>-<slot> (any <name>; airship's remote.sh uses cib-<owner__repo>-<slot> as
# its TMPDIR). Every kill of the slot's group removes it (before a run, after it, and --kill): RAM a run left there
# is not held while the slot is idle, on a host that is always on.
# Stale tree check (#10): when the script ends with the slot's checkout (~/cib/<slot>/<owner__name>, the path the remote
# scripts use) at <sha>, every tracked regular file is hashed (0.3-2 s for 7,500 files on a Boat box) and compared with <sha>.
# A file that differs and that this run did not write (older than the run's start) is stale: git's checkout skipped
# it because its cached stat said it had not changed. Seen on a resumed Boat box: three typechecks of other branches
# compiled a file from an earlier run's tree. The wrapper names the files, rewrites them from <sha> for the next run,
# and exits 98 (whatever the script's code: a pass on a wrong tree is not a pass). test-broker treats 98 as a box
# fault: it charges the box and runs the shard again on another box.
# Tree check before the tests (#25): `cib-wrap.sh --verify-tree <dir> <sha>`, called by the remote script right after
# its checkout, hashes every tracked file (none exempt) and fails with 98 when the checkout is not <sha>'s tree. See
# verify_tree.
# CPU steal (#13): /proc/stat is read before and after the script. The wrapper prints one line, `cib-wrap: cpu steal
# <pct>% of the CPU time the box wanted over <secs>s (steal <ticks> of <ticks> ticks)`: the time the VM's host gave to
# others while this box had work to run (box-wide, every slot), as a share of busy + steal. test-broker reads it: a box
# with high steal is slow, and a shard that failed with timeouts there is a box fault. A run killed by --kill (a hang,
# #22) never reaches that line: the start's ticks are kept in run.ticks, and --kill prints the line over the run so far.
# OOM kills (#18): /proc/vmstat's oom_kill counter is read before and after the script. While it runs, a sampler
# (every second) keeps the box's lowest MemAvailable and the pids of the script's session. When the counter rose, the
# wrapper prints `cib-wrap: oom kill: <n> process(es) ... box memory <total> MB, lowest available <min> MB`, and one
# `cib-wrap: oom victim: pid <pid> (<name>), <rss> MB resident, <this shard|not this shard|owner unknown>` line for
# each kill it finds in the kernel log (dmesg, else sudo -n dmesg). test-broker reads them: a failed shard with an OOM
# kill on its box is a box fault. CIB_PROC_DIR (tests only) replaces /proc for vmstat and meminfo; CIB_SHM_DIR (tests
# only) replaces /dev/shm.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pidf="$here/run.pid"

tokf="$here/run.tok"
fencef="$here/fenced"
attf="$here/run.attempt"
lockf="$here/slot.lock"
# run.live.<attempt>: that attempt's script runs now, from its start until it ends (not the wrapper's work after it). A
# file per attempt: an old wrapper that ends late never removes the mark of the next run in the slot
live_file() {
  case "$1" in '' | *[!A-Za-z0-9._-]*) return 1 ;; esac
  echo "$here/run.live.$1"
}

# add attempt ids to the fence list (the newest 50 are kept)
fence_add() {
  local ids="" id
  for id in "$@"; do
    case "$id" in '' | *[!A-Za-z0-9._-]*) continue ;; esac
    ids="$ids$id"$'\n'
  done
  [ -n "$ids" ] || return 0
  { cat "$fencef" 2>/dev/null; printf '%s' "$ids"; } | tail -n 50 > "$fencef.new" && mv -f "$fencef.new" "$fencef"
}

fenced() {
  [ -n "${CIB_ATTEMPT:-}" ] && [ -f "$fencef" ] && grep -qxF "$CIB_ATTEMPT" "$fencef"
}

# pids (not this shell) whose environment carries the run's CIB_RUN token: what left the group (setsid, a sandbox)
tagged() {
  local tok="$1" e p
  for e in /proc/[0-9]*/environ; do
    p="${e#/proc/}"; p="${p%/environ}"
    [ "$p" = "$$" ] && continue
    grep -qzxF "CIB_RUN=$tok" "$e" 2>/dev/null && echo "$p"
  done
}

# "<busy> <steal>" ticks from /proc/stat's cpu line (busy: user nice system irq softirq; guest time is inside user)
cpu_ticks() {
  awk '$1 == "cpu" { printf "%.0f %.0f\n", $2 + $3 + $4 + $7 + $8, $9; exit }' /proc/stat 2>/dev/null
}

# the steal line between two cpu_ticks readings: steal_line "<ticks0>" "<ticks1>" <secs>
steal_line() {
  [ -n "$1" ] && [ -n "$2" ] || return 0
  awk -v a="$1" -v z="$2" -v secs="$3" 'BEGIN {
    split(a, x, " "); split(z, y, " ")
    b = y[1] - x[1]; s = y[2] - x[2]
    if (b >= 0 && s >= 0 && b + s > 0) printf "cib-wrap: cpu steal %.1f%% of the CPU time the box wanted over %ds (steal %.0f of %.0f ticks)\n", 100 * s / (b + s), secs, s, b + s
  }'
}

kill_group() {
  local rp tok
  rp=$(cat "$pidf" 2>/dev/null)
  tok=$(cat "$tokf" 2>/dev/null)
  case "$rp" in '' | *[!0-9]*) rp="" ;; esac
  case "$tok" in '' | *[!0-9a-f]*) tok="" ;; esac
  if [ -n "$rp" ]; then
    kill -TERM -- -"$rp" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do kill -0 -- -"$rp" 2>/dev/null || break; sleep 0.2; done
    kill -KILL -- -"$rp" 2>/dev/null
  fi
  # a process that left the group keeps the token: a retried shard never runs on top of the copy it replaces
  if [ -n "$tok" ]; then
    local left
    left=$(tagged "$tok")
    if [ -n "$left" ]; then
      kill -TERM $left 2>/dev/null
      sleep 1
      left=$(tagged "$tok")
      [ -z "$left" ] || kill -KILL $left 2>/dev/null
    fi
  fi
  # the run is gone: its start ticks too (--kill prints its steal line before this)
  rm -f "$pidf" "$tokf" "$attf" "$here/run.ticks" "$here"/run.live.*
  clear_scratch
}

# The slot's RAM scratch (/dev/shm/cib-*-<slot>, see the top): gone with the slot's processes. The slot is this
# script's dir name (~/cib/<slot>); `-<slot>` at the end, so slot 1 never matches slot 11's. Only the login's own
# entries (find -user): another login's never.
clear_scratch() {
  local s shm="${CIB_SHM_DIR:-/dev/shm}"
  s=$(basename "$here")
  case "$s" in '' | *[!0-9]*) return 0 ;; esac
  [ -d "$shm" ] || return 0
  find "$shm" -mindepth 1 -maxdepth 1 -user "$(id -u)" -name "cib-*-$s" -exec rm -rf {} + 2>/dev/null
  return 0
}

# The tracked regular files of checkout <dir> that differ from its HEAD, which must be <sha>, and are not newer than
# <mark> (the run wrote those: a test may change a tracked file); an empty <mark>: every tracked file, and a missing
# one counts too. One path a line. A file matches when its hash equals the blob with git's filters (eol, smudge/clean)
# or without them (a blob committed with CRLF before a `text=auto`: git checks it out as is). Prints nothing when <dir>
# is not a checkout at <sha>. When hashing fails it prints nothing and returns 2 (no answer is better than a wrong one).
stale_files() {
  local dir="$1" sha="$2" mark="$3" head want list hashes raw meta p n
  [ -n "$sha" ] && [ -e "$dir/.git" ] && { [ -z "$mark" ] || [ -e "$mark" ]; } || return 0
  head=$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null) || return 0
  want=$(git -C "$dir" rev-parse -q --verify "$sha^{commit}" 2>/dev/null) || return 0
  [ "$head" = "$want" ] || return 0
  list=$(mktemp) && hashes=$(mktemp) && raw=$(mktemp) || return 2
  (
    cd "$dir" || exit 1
    git -c core.quotePath=false ls-tree -r --full-tree HEAD | while IFS=$'\t' read -r meta p; do
      case "$meta" in "100644 blob "* | "100755 blob "*) ;; *) continue ;; esac
      # a quoted path (a tab, a newline or a quote in it) is skipped
      case "$p" in \"*) continue ;; esac
      if [ ! -f "$p" ] || [ -L "$p" ]; then
        # gone, or not a regular file: a run may delete a file; a fresh checkout may not
        [ -n "$mark" ] || printf '%s\n' "$p" >&3
        continue
      fi
      [ -z "$mark" ] || [ ! "$p" -nt "$mark" ] || continue
      printf '%s\t%s\n' "${meta##* }" "$p"
    done 3>&1 > "$list"
    cut -f2- "$list" | git hash-object --stdin-paths > "$hashes" 2>/dev/null || exit 1
    cut -f2- "$list" | git hash-object --no-filters --stdin-paths > "$raw" 2>/dev/null || exit 1
    n=$(wc -l < "$list")
    [ "$n" = "$(wc -l < "$hashes")" ] && [ "$n" = "$(wc -l < "$raw")" ] || exit 1
    paste "$hashes" "$raw" "$list" | awk -F'\t' '$1 != $3 && $2 != $3 { print $4 }'
  )
  local st=$?
  rm -f "$list" "$hashes" "$raw"
  [ "$st" = 0 ] || return 2
}

# rewrite <paths…> of checkout <dir> from its HEAD: removed first, so git cannot skip them on a stat match again
repair_files() {
  local dir="$1"
  shift
  (cd "$dir" && rm -f -- "$@" && git checkout -q HEAD -- "$@") 2>/dev/null
}

# --verify-tree <dir> <sha> (#25): the remote script calls it right after its checkout, before any test. Every tracked
# regular file of <dir> is hashed and compared with <sha> (git's own status trusts its cached stat, which can hide a
# stale file), and untracked files that are not ignored are listed. A file that differs is rewritten from <sha> and
# checked again; untracked ones are removed. Prints one `cib-wrap: tree verified` line with the commit and its tree.
# Exits 98 (a box fault: test-broker runs the shard on another box) when <dir> is not at <sha>, when hashing fails, or
# when a file still differs after the rewrite.
verify_tree() {
  local dir="$1" sha="$2" head want tree out st n
  local -a bad=() extra=()
  head=$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null)
  want=$(git -C "$dir" rev-parse -q --verify "$sha^{commit}" 2>/dev/null)
  if [ -z "$sha" ] || [ -z "$head" ] || [ "$head" != "$want" ]; then
    echo "cib-wrap: tree check: $dir is at ${head:-no commit}, not ${sha:-a given commit}: a box fault, not the code under test"
    return 98
  fi
  out=$(stale_files "$dir" "$sha" "")
  st=$?
  if [ "$st" != 0 ]; then echo "cib-wrap: tree check: could not hash the tracked files of $dir: a box fault, not the code under test"; return 98; fi
  [ -z "$out" ] || mapfile -t bad <<< "$out"
  mapfile -t extra < <(git -C "$dir" ls-files --others --exclude-standard 2>/dev/null)
  if [ "${#extra[@]}" -gt 0 ]; then
    echo "cib-wrap: tree check: ${#extra[@]} untracked file(s) in $dir after the checkout (removed): ${extra[*]:0:10}"
    git -C "$dir" clean -fdq 2>/dev/null
  fi
  if [ "${#bad[@]}" -gt 0 ]; then
    echo "cib-wrap: tree check: ${#bad[@]} tracked file(s) in $dir differed from ${sha:0:12} after the checkout (git kept them): ${bad[*]:0:10}"
    repair_files "$dir" "${bad[@]}"
    out=$(stale_files "$dir" "$sha" "")
    st=$?
    if [ "$st" != 0 ] || [ -n "$out" ]; then echo "cib-wrap: tree check: they still differ after a rewrite: a box fault, not the code under test"; return 98; fi
    echo "cib-wrap: tree check: rewrote them from ${sha:0:12}"
  fi
  tree=$(git -C "$dir" rev-parse -q --verify "HEAD^{tree}" 2>/dev/null)
  n=$(git -C "$dir" ls-files | wc -l)
  echo "cib-wrap: tree verified: HEAD ${head:0:12}, tree ${tree:0:12} ($n tracked files)"
  return 0
}

if [ "${1:-}" = --verify-tree ]; then
  verify_tree "${2:-}" "${3:-}"
  exit $?
fi

if [ "${1:-}" = --kill ]; then
  exec 7>"$lockf"
  flock -w 30 7
  if [ "${2:-}" = --fence ] && [ -n "${3:-}" ]; then
    fence_add "$3"
    # only the attempt it names: another attempt in the slot now is the next shard's
    cur=$(cat "$attf" 2>/dev/null)
    [ -z "$cur" ] || [ "$cur" = "$3" ] || exit 0
  fi
  # the run's steal so far (#22): a killed run never prints its own line
  if [ -f "$here/run.ticks" ] && read -r b0 s0 at0 < "$here/run.ticks"; then steal_line "$b0 $s0" "$(cpu_ticks)" $(($(date +%s) - at0)); fi
  kill_group
  exit 0
fi

if [ "${1:-}" = --stop ]; then
  exec 7>"$lockf"
  flock -w 30 7 || exit 1
  # run.attempt too: kill_group ends what run.pid names, which must be this attempt's
  if lf=$(live_file "${2:-}") && [ -e "$lf" ] && [ "$(cat "$attf" 2>/dev/null)" = "$2" ]; then
    echo "cib-wrap: stopped"
    if [ -f "$here/run.ticks" ] && read -r b0 s0 at0 < "$here/run.ticks"; then steal_line "$b0 $s0" "$(cpu_ticks)" $(($(date +%s) - at0)); fi
    fence_add "$2"
    kill_group
  else
    echo "cib-wrap: not running"
  fi
  exit 0
fi

exec 7>"$lockf"
flock -w 60 7
# shellcheck disable=SC2086
[ -z "${CIB_FENCE:-}" ] || fence_add $CIB_FENCE
if fenced; then
  echo "cib-wrap: attempt $CIB_ATTEMPT was given up by the broker; not running"
  exit 97
fi

if [ "${CIB_TOKEN_LINE:-0}" = 1 ]; then
  IFS= read -r GITHUB_TOKEN || true
  export GITHUB_TOKEN
fi
exec </dev/null

# eatmydata on PATH, installing it once per box when the caller asks for it and sudo needs no password
nofsync() {
  [ "${CIB_NOFSYNC:-0}" = 1 ] || return 1
  command -v eatmydata >/dev/null 2>&1 && return 0
  sudo -n true 2>/dev/null || return 1
  (
    flock 8
    command -v eatmydata >/dev/null 2>&1 && exit 0
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq eatmydata >/dev/null 2>&1 && exit 0
    sudo -n apt-get update -qq >/dev/null 2>&1
    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq eatmydata >/dev/null 2>&1
  ) 8>"$here/../.eatmydata.lock"
  command -v eatmydata >/dev/null 2>&1
}

# drop a clone and every slot's checkout of it (a worktree or a --shared clone would point at the old objects). A
# checkout may hold mounts (a tmpfs for a build cache): unmount them first, or rm fails and the next step trips on
# the leftover directory.
drop_clone() {
  local name="$1" d m p r
  # a packed box (a share: CIB_UNITS, with or without CIB_CPUSET): another slot may be running on that clone now
  if [ -n "${CIB_UNITS:-}" ] || [ -n "${CIB_CPUSET:-}" ]; then
    for p in "$HOME"/cib/[0-9]*/run.pid; do
      [ "$p" = "$pidf" ] && continue
      r=$(cat "$p" 2>/dev/null)
      case "$r" in '' | *[!0-9]*) continue ;; esac
      if kill -0 -- -"$r" 2>/dev/null; then echo "cib-wrap: the clone of $CIB_REPO must be replaced, but ${p%/run.pid} is running on it"; exit 90; fi
    done
  fi
  for d in "$HOME/cib/repos/$name" "$HOME"/cib/[0-9]*/"$name"; do
    [ -e "$d" ] || continue
    for m in $(findmnt -rn -o TARGET 2>/dev/null | grep -F "$d/" | sort -r); do sudo -n umount "$m" 2>/dev/null || umount "$m" 2>/dev/null; done
    rm -rf "$d" 2>/dev/null
    [ ! -e "$d" ] || { echo "cib-wrap: cannot remove $d"; exit 90; }
  done
}

seed_clone() {
  [ -n "${CIB_REPO:-}" ] || return 0
  local name="${CIB_REPO/\//__}" repos="$HOME/cib/repos" clone cur br="${CIB_DEFAULT_BRANCH:-main}" fresh=0
  clone="$repos/$name"
  [ -n "${CIB_SEED:-}" ] || [ -n "${CIB_DEFAULT_BRANCH:-}" ] || return 0
  mkdir -p "$repos"
  # the remote scripts take this lock (fd 8) around their clone work too
  exec 8>"$repos/$name.lock"
  flock 8
  if [ -n "${CIB_SEED:-}" ] && [ -s "$CIB_SEED" ]; then
    if [ -d "$clone/.git" ] && [ "$(git -C "$clone" config --get remote.origin.promisor)" = true ]; then
      echo "cib-wrap: replacing the partial clone of $CIB_REPO with a full one"
      drop_clone "$name"
    fi
    if [ ! -d "$clone/.git" ]; then
      drop_clone "$name"
      git init -q -b "$br" "$clone" && git -C "$clone" remote add origin "https://github.com/$CIB_REPO.git" \
        || { echo "cib-wrap: cannot create the clone of $CIB_REPO"; exit 90; }
      fresh=1
    fi
    git -C "$clone" fetch -q "$CIB_SEED" "+refs/cib/seed:refs/cib/seed" || { echo "cib-wrap: cannot fetch the seed bundle"; exit 91; }
    rm -f "$CIB_SEED"
    echo "cib-wrap: seeded $CIB_REPO up to ${CIB_BASE:0:12} from a bundle"
  fi
  if [ -n "${CIB_BASE:-}" ] && [ -d "$clone/.git" ] && git -C "$clone" cat-file -e "$CIB_BASE^{commit}" 2>/dev/null; then
    cur=$(git -C "$clone" rev-parse -q --verify "refs/heads/$br" 2>/dev/null)
    # a new clone's HEAD must resolve (worktree add needs it); else only forward, never back
    if [ "$fresh" = 1 ] || [ -z "$cur" ] || { [ "$cur" != "$CIB_BASE" ] && git -C "$clone" merge-base --is-ancestor "$cur" "$CIB_BASE" 2>/dev/null; }; then
      git -C "$clone" update-ref "refs/heads/$br" "$CIB_BASE" 2>/dev/null || true
      # a seeded clone fetched nothing from origin: give readers of origin/<branch> the same commit
      [ "$fresh" = 1 ] && git -C "$clone" update-ref "refs/remotes/origin/$br" "$CIB_BASE" 2>/dev/null
    fi
  fi
  flock -u 8
  exec 8>&-
  return 0
}

proc="${CIB_PROC_DIR:-/proc}"

# the box's OOM kill count so far (box-wide; a memory cgroup's kills count too)
oom_count() {
  awk '$1 == "oom_kill" { print $2; exit }' "$proc/vmstat" 2>/dev/null
}

# every second until <pid> ends: the lowest MemAvailable (MB) into <memf>, the pids of session <pid> into <pidsf>
mem_watch() {
  local sid="$1" memf="$2" pidsf="$3" low="" a p
  local -A seen=()
  # its sleep goes with it: nothing of the watcher outlives the shard
  trap 'kill $! 2>/dev/null; exit 0' TERM
  while kill -0 "$sid" 2>/dev/null; do
    a=$(awk '$1 == "MemAvailable:" { printf "%d", $2 / 1024; exit }' "$proc/meminfo" 2>/dev/null)
    if [ -n "$a" ] && { [ -z "$low" ] || [ "$a" -lt "$low" ]; }; then low=$a; echo "$low" > "$memf"; fi
    for p in $(ps -o pid= -s "$sid" 2>/dev/null); do
      [ -n "${seen[$p]:-}" ] && continue
      seen[$p]=1
      echo "$p" >> "$pidsf"
    done
    # in the background: a kill ends the watcher now, not after the sleep
    sleep 1 &
    wait $!
  done
}

# the newest <n> OOM kill records of the kernel log: "<pid>\t<name>\t<anon-rss kB>" a line (a name may hold spaces and parentheses)
oom_victims() {
  local n="$1" log
  log=$(dmesg 2>/dev/null) || log=""
  [ -n "$log" ] || log=$(sudo -n dmesg 2>/dev/null) || log=""
  printf '%s\n' "$log" | sed -nE 's/.*[Kk]illed process ([0-9]+) \((.*)\) total-vm:.*anon-rss:([0-9]+)kB.*/\1\t\2\t\3/p' | tail -n "$n"
}

kill_group
flock -u 7
seed_clone
pre=""
if nofsync; then pre="eatmydata"; echo "cib-wrap: fsync off (eatmydata)"
elif [ "${CIB_NOFSYNC:-0}" = 1 ]; then echo "cib-wrap: eatmydata unavailable, fsync stays on"
fi
if [ -n "${CIB_CPUSET:-}" ]; then
  case "$CIB_CPUSET" in *[!0-9,-]*) echo "cib-wrap: bad CIB_CPUSET"; exit 90 ;; esac
  if command -v taskset >/dev/null 2>&1; then pre="taskset -c $CIB_CPUSET $pre"; echo "cib-wrap: slot $CIB_SLOT on CPUs $CIB_CPUSET"
  else echo "cib-wrap: taskset unavailable; slot $CIB_SLOT is not pinned to CPUs $CIB_CPUSET"
  fi
fi
flock -w 60 7
# a kill may have fenced this attempt while it seeded
if fenced; then
  echo "cib-wrap: attempt $CIB_ATTEMPT was given up by the broker; not running"
  exit 97
fi
# an earlier run's start ticks (its wrapper died before it ended) never measure this one
rm -f "$here/run.ticks"
CIB_RUN=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
echo "$CIB_RUN" > "$tokf"
if [ -n "${CIB_ATTEMPT:-}" ]; then echo "$CIB_ATTEMPT" > "$attf"; else rm -f "$attf"; fi
if lf=$(live_file "${CIB_ATTEMPT:-}"); then : > "$lf"; fi
export CIB_RUN
# the run's start, for the stale tree check: a file newer than this, the run wrote
markf="$here/run.start"
touch "$markf"
ticks0=$(cpu_ticks)
[ -z "$ticks0" ] || echo "$ticks0 $(date +%s)" > "$here/run.ticks"
oom0=$(oom_count)
memf="$here/run.mem"
pidsf="$here/run.pids"
rm -f "$memf" "$pidsf"
t0=$SECONDS
# Not a process group leader (no job control in a script), so setsid execs in place: $! is the new session's leader
# and its pid is the group id.
# fd 7 (the slot lock) is not passed on: the run must not hold the lock
setsid bash -c 'echo $$ > "$0"; exec $1 bash "${@:2}"' "$pidf" "$pre" "$here/remote.sh" "$@" 7>&- &
child=$!
# the script has the token now; this wrapper's own commands (flock, sleep) must not: a new run's kill would end them
export -n CIB_RUN
# the new session writes run.pid: wait for it, so a kill (under the lock) always finds this run
for _ in $(seq 50); do [ -s "$pidf" ] && break; sleep 0.1; done
flock -u 7
exec 7>&-
# without the run token: kill_group must not find (and wait on) the watcher
(unset CIB_RUN; mem_watch "$child" "$memf" "$pidsf") </dev/null >/dev/null 2>&1 &
watcher=$!
wait "$child"
rc=$?
# first: from here the script's result counts, and --stop changes nothing
[ -z "$lf" ] || rm -f "$lf"
ticks1=$(cpu_ticks)
rm -f "$here/run.ticks"
oom1=$(oom_count)
kill "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
steal_line "$ticks0" "$ticks1" $((SECONDS - t0))
if [ -n "$oom0" ] && [ -n "$oom1" ] && [ "$oom1" -gt "$oom0" ]; then
  n=$((oom1 - oom0))
  total=$(awk '$1 == "MemTotal:" { printf "%d", $2 / 1024; exit }' "$proc/meminfo" 2>/dev/null)
  low=$(cat "$memf" 2>/dev/null)
  echo "cib-wrap: oom kill: $n process(es) killed by the kernel OOM killer over $((SECONDS - t0))s; box memory ${total:-?} MB, lowest available ${low:-?} MB"
  while IFS=$'\t' read -r vp vn vk; do
    [ -n "$vp" ] || continue
    if [ ! -s "$pidsf" ]; then who="owner unknown"
    elif grep -qxF "$vp" "$pidsf"; then who="this shard"
    else who="not this shard"
    fi
    echo "cib-wrap: oom victim: pid $vp ($vn), $((vk / 1024)) MB resident, $who"
  done < <(oom_victims "$n")
fi
rm -f "$memf" "$pidsf"
# A new run in this slot (the retry of a run the broker lost) kills this run's group first and then owns run.pid and
# run.tok. This wrapper then ends too. It must not kill the new run, remove its files or check its tree. Under the
# slot lock, the token says whose slot it is.
exec 7>"$lockf"
flock -w 60 7
own=0
[ "$(cat "$tokf" 2>/dev/null)" != "$CIB_RUN" ] || own=1
# whatever the script left running in its group (a dev stack, a watcher) goes with it
[ "$own" = 0 ] || kill_group
exec 7>&-
if [ "$own" = 1 ] && [ -n "${CIB_REPO:-}" ] && [ "$rc" != 97 ]; then
  co="$here/${CIB_REPO/\//__}"
  out=$(stale_files "$co" "${1:-}" "$markf") || echo "cib-wrap: tree check after the run: could not hash the tracked files of $co"
  stale=()
  [ -z "$out" ] || mapfile -t stale <<< "$out"
  if [ "${#stale[@]}" -gt 0 ]; then
    shown="${stale[*]:0:10}"
    [ "${#stale[@]}" -le 10 ] || shown="$shown …"
    echo "cib-wrap: box tree mismatch: ${#stale[@]} tracked file(s) in $co differ from ${1:0:12}, and this run did not write them (a stale checkout; the script exited $rc): $shown"
    if repair_files "$co" "${stale[@]}"; then echo "cib-wrap: rewrote them from ${1:0:12} for the next run"
    else echo "cib-wrap: could not rewrite them"
    fi
    rc=98
  fi
fi
[ "$own" = 0 ] || rm -f "$markf"
exit "$rc"
