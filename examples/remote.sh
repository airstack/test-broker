#!/usr/bin/env bash
# An example remote script for a Node repo tested with npm. test-broker runs it on a remote box (a Boat box or an ssh
# host) to run ONE shard of a suite. To use it: copy it to .test-broker/remote.sh in your repo, make it executable
# (chmod +x, and commit the mode), and name it in .test-broker.json: "remote": { "remoteScript": ".test-broker/remote.sh" }.
# Then change the modes at the bottom to your own test commands.
#
# How test-broker calls it (the full contract: DEVELOPMENT.md, "The remote script contract"):
#
#   remote.sh <sha> <mode> [args...]
#
#   <sha>     the commit to test (with uncommitted changes, a snapshot commit made for this run)
#   <mode>    the first word of the shard's "args" in .test-broker.json; [args...] the rest of them, then (with
#             "passArgs": true) the suite args of `test-broker run <suite> [suite args...] -- <command>`
#
#   env: CIB_REPO     owner/name of the repo
#        CIB_SHA      the same as <sha>
#        CIB_SLOT     the slot number: this shard's own dir is ~/cib/<slot> (more than one shard can share a box)
#        CIB_BUNDLE   the run's code as a git bundle; its one ref is refs/cib/snap (always set by test-broker)
#        CIB_BASE     a commit the bundle is built against (it is in the clone already); may be empty
#        CIB_DIRTY    1: the code has uncommitted changes; 0: a clean commit
#        CIB_CPUS, CIB_MEM_MB    the CPUs and RAM (MB) this shard may use: always set on an ssh host, on a Boat box
#                     only with boat.packing (else the shard has the whole box). TEST_BROKER_CPUS is NOT set on a
#                     box (the client sets it only for a run here): this script sets CPUS (CIB_CPUS, else nproc) for
#                     the test command to size its workers with.
#
# Before this script runs, the wrapper (cib-wrap.sh, in the same dir) puts the repo's history into the clone
# ~/cib/repos/<owner>__<name> when the box lacks it (the "seed"). Code reaches a box ONLY as bundles: the box needs no
# GitHub login, and this script never fetches from GitHub.
#
# Exit codes: the tests' own code (0: passed). These codes mean "the box failed, not the code under test"; list them
# in .test-broker.json as "remote": { "infraExitCodes": [89, 90, 91, 92, 96] }. Then test-broker counts the fault
# against the box and runs the shard on another one:
#   89 no node or npm on the box     90 no clone or worktree     91 the bundle does not fetch
#   92 the checkout fails            96 not enough free disk
# Reserved: test-broker gives 97 (a run it gave up on), 98 (the wrapper: a stale file in the checkout) and 255 (ssh
# lost the connection) their own meaning, so this script never exits with them for a test result: a test command
# that ends with one of them exits 1 instead. A failed `npm ci` exits 93, which is NOT in the infra list: a branch can
# break its own install (a bad version pin), and that is a test failure, not a box fault.
#
# Boxes are reused across runs, commits and repos: every step here is idempotent. Lines `=== [<n>s] <step>` give the
# time of each step; test-broker reads them for its run report.
set -uo pipefail
SHA=${1:?usage: remote.sh <sha> <mode> [args...]}
MODE=${2:-test}
shift 2 || shift $#
: "${CIB_REPO:?CIB_REPO (owner/name) must be set}"
SLOT=${CIB_SLOT:-0}
NAME=${CIB_REPO/\//__}
CIB=$HOME/cib
CLONE=$CIB/repos/$NAME
WT=$CIB/$SLOT/$NAME
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MIN_FREE_GB=${CIB_MIN_FREE_GB:-15}
export CI=1 FORCE_COLOR=0 NO_COLOR=1
T0=$(date +%s)
phase() { echo "=== [$(($(date +%s) - T0))s] $*"; }

mkdir -p "$CIB/repos" "$CIB/$SLOT"
echo "$NAME" > "$CIB/$SLOT/current"

# --- disk: below MIN_FREE_GB, remove the least recently used OTHER repos (not one a slot runs now), then npm's cache.
free_gb() { df -Pk "$HOME" | awk 'NR == 2 { print int($4 / 1048576) }'; }
repo_busy() {
  local d pg
  for d in "$CIB"/[0-9]*; do
    [ "$d" = "$CIB/$SLOT" ] && continue
    [ "$(cat "$d/current" 2>/dev/null)" = "$1" ] || continue
    pg=$(cat "$d/run.pid" 2>/dev/null)
    [ -n "$pg" ] && kill -0 -- -"$pg" 2>/dev/null && return 0
  done
  return 1
}
if [ "$(free_gb)" -lt "$MIN_FREE_GB" ]; then
  phase "disk: $(free_gb) GB free, below $MIN_FREE_GB GB: removing other repos"
  for r in $(for d in "$CIB/repos"/*/; do [ -d "$d" ] || continue; r=$(basename "$d"); echo "$(stat -c %Y "$CIB/repos/$r.used" 2>/dev/null || echo 0) $r"; done | sort -n | awk '{ print $2 }'); do
    [ "$r" = "$NAME" ] && continue
    repo_busy "$r" && continue
    echo "remove $r"
    rm -rf "$CIB"/[0-9]*/"$r" "${CIB:?}/repos/$r" "$CIB/repos/$r.used"
    [ "$(free_gb)" -ge "$MIN_FREE_GB" ] && break
  done
  [ "$(free_gb)" -ge "$MIN_FREE_GB" ] || npm cache clean --force >/dev/null 2>&1
  [ "$(free_gb)" -ge "$MIN_FREE_GB" ] || { echo "not enough disk: $(free_gb) GB free, $MIN_FREE_GB GB needed"; exit 96; }
fi

# --- tools: the box must bring them (install them here once, under `flock ~/cib/bootstrap.lock`, if yours do not)
command -v node >/dev/null && command -v npm >/dev/null || { echo "node and npm must be on the PATH"; exit 89; }

# --- the code: one clone per repo, one git worktree per slot; the run's bundle into a ref of this slot
phase "checkout ${SHA:0:12}$([ "${CIB_DIRTY:-0}" = 1 ] && echo ' (uncommitted changes)')"
exec 8>"$CIB/repos/$NAME.lock"
flock 8 # the clone and its worktree list are shared by the slots: change them one slot at a time
[ -d "$CLONE/.git" ] || { echo "no clone at $CLONE (the seed did not arrive)"; exit 90; }
touch "$CIB/repos/$NAME.used"
if [ ! -e "$WT/.git" ]; then
  rm -rf "$WT"
  git -C "$CLONE" worktree prune
  git -C "$CLONE" worktree add --quiet --detach --no-checkout "$WT" || { echo "cannot add a worktree at $WT"; exit 90; }
fi
if [ -n "${CIB_BUNDLE:-}" ]; then
  git -C "$CLONE" fetch --quiet "$CIB_BUNDLE" "+refs/cib/snap:refs/cib/slot-$SLOT" || { echo "cannot fetch the bundle"; exit 91; }
fi
git -C "$CLONE" cat-file -e "$SHA^{commit}" 2>/dev/null || { echo "$SHA is not in the clone"; exit 91; }
flock -u 8
cd "$WT" || exit 90
git checkout --quiet --force --detach "$SHA" || exit 92
# drop what an earlier run left: tracked edits and untracked files; keep ignored ones (node_modules), but not the
# artifacts dir, so the artifacts test-broker brings back are this run's own
git reset --quiet --hard
git clean -fdq
rm -rf test-results
echo "HEAD: $(git log --oneline -1)"
# every tracked file must be the commit's: git trusts its cached file times and can keep an earlier run's file
bash "$HERE/cib-wrap.sh" --verify-tree "$WT" "$SHA" || exit 98

# --- scratch per slot: temp files in RAM (the wrapper clears this dir when it kills the slot), a port range
export TMPDIR="${CIB_SHM_DIR:-/dev/shm}/cib-$NAME-$SLOT"
rm -rf "$TMPDIR" && mkdir -p "$TMPDIR"
export TEST_PORT_BASE=$((8700 + 20 * SLOT))
# the CPUs to size the test workers with (TEST_BROKER_CPUS is not set on a box); use it in your test config, for
# example vitest's --maxWorkers="$CPUS"
export CPUS=${CIB_CPUS:-$(nproc)}

# --- install: npm ci decides from package-lock.json, not from a stamp file (test-broker may remove node_modules
# after an incomplete install, and then expects a full one)
phase "npm ci"
npm ci --no-audit --no-fund || { echo "npm ci failed"; exit 93; }

# --- the tests: one mode per kind of shard (the shard's "args" in .test-broker.json)
case "$MODE" in
  setup) RC=0 ;;                                                 # checkout and install only
  test) phase "npm test $*"; npm test -- "$@"; RC=$? ;;
  unit) phase "npm run test:unit $*"; npm run test:unit -- "$@"; RC=$? ;;
  e2e) phase "npm run test:e2e $*"; npm run test:e2e -- "$@"; RC=$? ;;
  *) echo "unknown mode: $MODE"; RC=2 ;;
esac
# 97, 98 and 255 are test-broker's own (see the top): a test command's must not pass for one of them
case "$RC" in 97 | 98 | 255) echo "the tests exited $RC, a code test-broker keeps for itself: exit 1 instead"; RC=1 ;; esac
phase "done: mode $MODE, exit $RC"
exit "$RC"
