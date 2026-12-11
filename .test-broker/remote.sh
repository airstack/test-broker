#!/usr/bin/env bash
# test-broker's own remote script: it runs ONE shard of this repo's tests on a remote box (an ssh host, or a Boat box
# later). .test-broker.json names it ("remote.remoteScript"). It follows examples/remote.sh and the contract in
# DEVELOPMENT.md, "The remote script contract":
#
#   remote.sh <sha> <mode> [args...]
#   mode: files <spec>...   node --test over the files the specs name (scripts/test-files.sh: a dir, a file, !<dir or
#                           file> to leave out), CIB_CPUS files at a time (else the box's nproc)
#         setup             the checkout only
#   env:  CIB_REPO CIB_SHA CIB_SLOT CIB_BUNDLE CIB_BASE CIB_DIRTY CIB_CPUS CIB_MEM_MB (test-broker sets them)
#         TB_RELEASE_TAG    "<tag> <sha>": the release tag the commit under test is on top of (scripts/test.sh sends
#                           it, through remote.passEnv). A box's clone has no tags (code comes only as bundles), and
#                           test/tb/install-cmd.test.ts needs `git describe --tags`: the script adds the tag to the
#                           clone when it lacks it.
#
# The tests need no npm packages (node runs the .ts files directly; only the typecheck needs typescript), so there is
# no install step. Node 24 or later and git must be on the box.
#
# Exit codes: the tests' own (0: passed). These mean "the box failed, not the code", and .test-broker.json lists them
# in remote.infraExitCodes, so test-broker runs the shard on another box:
#   89 no node 24+ or no git    90 no clone or worktree    91 the bundle does not fetch
#   92 the checkout fails       96 not enough free disk
# A test exit of 97, 98 or 255 (test-broker's own codes) or of an infra code above exits 1 instead.
# Exit 2: a bad mode or a spec that names no file (a config fault in the branch, not the box's).
# Lines `=== [<n>s] <step>` give the time of each step (test-broker reads them for its run report).
set -uo pipefail
SHA=${1:?usage: remote.sh <sha> <mode> [args...]}
MODE=${2:-files}
shift 2 || shift $#
: "${CIB_REPO:?CIB_REPO (owner/name) must be set}"
SLOT=${CIB_SLOT:-0}
NAME=${CIB_REPO/\//__}
CIB=$HOME/cib
CLONE=$CIB/repos/$NAME
WT=$CIB/$SLOT/$NAME
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MIN_FREE_GB=${CIB_MIN_FREE_GB:-15}
MIN_NODE=24
INFRA_CODES=" 89 90 91 92 96 "
T0=$(date +%s)
phase() { echo "=== [$(($(date +%s) - T0))s] $*"; }

mkdir -p "$CIB/repos" "$CIB/$SLOT"
echo "$NAME" > "$CIB/$SLOT/current"

# --- disk: below MIN_FREE_GB, remove the least recently used OTHER repos (not one a slot runs now)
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
  [ "$(free_gb)" -ge "$MIN_FREE_GB" ] || { echo "not enough disk: $(free_gb) GB free, $MIN_FREE_GB GB needed"; exit 96; }
fi

# --- tools: node 24+ (type stripping) and git; the box brings them
NODE_V=$(node -v 2>/dev/null) || NODE_V=
NODE_MAJOR=${NODE_V#v}
NODE_MAJOR=${NODE_MAJOR%%.*}
[[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] && [ "$NODE_MAJOR" -ge "$MIN_NODE" ] || { echo "node $MIN_NODE or later must be on the PATH (found: ${NODE_V:-none})"; exit 89; }
command -v git >/dev/null || { echo "git must be on the PATH"; exit 89; }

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
# the release tag (TB_RELEASE_TAG), when the clone lacks it and has its commit; a bad value is ignored (said once)
if [ -n "${TB_RELEASE_TAG:-}" ]; then
  read -r TAG TAG_SHA _ <<< "$TB_RELEASE_TAG"
  if ! [[ "${TAG:-}" =~ ^v[0-9][0-9A-Za-z.+-]{0,63}$ && "${TAG_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "TB_RELEASE_TAG is not \"<v tag> <sha>\": $TB_RELEASE_TAG (ignored)"
  elif ! git -C "$CLONE" rev-parse --quiet --verify "refs/tags/$TAG" >/dev/null && git -C "$CLONE" cat-file -e "$TAG_SHA^{commit}" 2>/dev/null; then
    git -C "$CLONE" tag "$TAG" "$TAG_SHA" && echo "tag $TAG added at ${TAG_SHA:0:12}"
  fi
fi
flock -u 8
exec 8>&-
cd "$WT" || exit 90
git checkout --quiet --force --detach "$SHA" || exit 92
# drop what an earlier run left: tracked edits and untracked files (nothing here is ignored that a run needs)
git reset --quiet --hard
git clean -fdxq
echo "HEAD: $(git log --oneline -1)"
# every tracked file must be the commit's: git trusts its cached file times and can keep an earlier run's file
bash "$HERE/cib-wrap.sh" --verify-tree "$WT" "$SHA" || exit 98

# --- scratch per slot: temp files in RAM (the wrapper clears this dir when it kills the slot)
export TMPDIR="${CIB_SHM_DIR:-/dev/shm}/cib-$NAME-$SLOT"
rm -rf "$TMPDIR" && mkdir -p "$TMPDIR"
# the CPUs this shard may use (TEST_BROKER_CPUS is not set on a box)
CPUS=${CIB_CPUS:-$(nproc)}
[[ "$CPUS" =~ ^[1-9][0-9]*$ ]] || CPUS=$(nproc)
# the tests drive test-broker's own wrapper and fake boxes: none of the broker's variables for THIS run may reach
# them (CIB_SLOT, CIB_BUNDLE … would change what a test's wrapper does)
# CIB_RUN stays: the wrapper kills every process that carries it when the shard is killed, also ones a test started
# in its own session (the inner wrappers set their own CIB_RUN on their children)
cib_run=${CIB_RUN:-}
unset "${!CIB_@}" TB_RELEASE_TAG GITHUB_TOKEN TEST_BROKER_CPUS TEST_BROKER_LEASE
[ -n "$cib_run" ] && export CIB_RUN="$cib_run"
export CI=1 FORCE_COLOR=0 NO_COLOR=1

# --- the tests
case "$MODE" in
  setup) RC=0 ;;
  files)
    FILES=$(bash scripts/test-files.sh "$@") || { echo "files: the specs name no test file: $*"; exit 2; }
    mapfile -t LIST <<< "$FILES"
    phase "node --test --test-concurrency=$CPUS (${#LIST[@]} files: $*)"
    node --test --test-concurrency="$CPUS" "${LIST[@]}"
    RC=$?
    ;;
  *) echo "unknown mode: $MODE"; exit 2 ;;
esac
# 97, 98 and 255 are test-broker's own, and the infra codes say "the box failed": a test exit must not pass for one
case "$RC" in
  97 | 98 | 255) echo "the tests exited $RC, a code test-broker keeps for itself: exit 1 instead"; RC=1 ;;
  *) [[ "$INFRA_CODES" == *" $RC "* ]] && { echo "the tests exited $RC, an infra code of this script: exit 1 instead"; RC=1; } ;;
esac
phase "done: mode $MODE, exit $RC"
exit "$RC"
