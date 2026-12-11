#!/usr/bin/env bash
# Run this repo's tests through test-broker (it dogfoods itself: .test-broker.json, .test-broker/remote.sh).
#   scripts/test.sh test                  the full suite (remote shards when a box is free, else here)
#   scripts/test.sh test-file <file>...   one or more test files, here (node --test flags may come first)
#   scripts/test.sh typecheck             tsc --noEmit, here (needs `npm install`)
# It runs `test-broker run <suite> [args] -- scripts/test.sh --direct <suite> [args]` when test-broker is on the PATH
# and neither CI nor TEST_BROKER_OFF is set; else the direct command. The direct command runs
# TEST_BROKER_CPUS test files at a time (test-broker sets it for a run here; default 4).
# Exit codes through test-broker: the tests' own; 75 busy (nothing ran: try again later); 76 advised against (nothing
# ran: read the advice). Never pass --here to get past a busy answer. DEVELOPMENT.md, "Running tests".
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SELF=$ROOT/scripts/test.sh
usage() {
  echo "usage: scripts/test.sh test | test-file <file>... | typecheck" >&2
  exit 2
}

direct() {
  local suite=${1:-}
  shift || true
  local n=${TEST_BROKER_CPUS:-4}
  [[ "$n" =~ ^[1-9][0-9]*$ ]] || n=4
  # the lease's variables are for this script only: this repo's tests spawn the CLI and the server, and an inherited
  # TEST_BROKER_CPUS or TEST_BROKER_LEASE changes what they check (remote.sh clears them on a box the same way)
  unset TEST_BROKER_CPUS TEST_BROKER_LEASE TEST_BROKER_RESULT_FILE
  cd "$ROOT" || exit 2
  case "$suite" in
    test) exec node --test --test-concurrency="$n" 'test/**/*.test.ts' ;;
    test-file) exec node --test --test-concurrency="$n" "$@" ;;
    typecheck)
      [ -x node_modules/.bin/tsc ] || { echo "scripts/test.sh: no node_modules/.bin/tsc: run npm install (or pnpm install) first" >&2; exit 2; }
      exec node_modules/.bin/tsc --noEmit
      ;;
    *) usage ;;
  esac
}

[ "${1:-}" = --direct ] && { shift; direct "$@"; }
SUITE=${1:-}
case "$SUITE" in
  test | typecheck) [ $# -eq 1 ] || { echo "scripts/test.sh: $SUITE takes no args (one file: scripts/test.sh test-file <file>...)" >&2; exit 2; } ;;
  test-file)
    # at least one file: node --test with flags only would run its default globs, most of the full suite, as a light suite
    files=0; for a in "${@:2}"; do case "$a" in -*) ;; *) files=$((files + 1)) ;; esac; done
    [ "$files" -ge 1 ] || { echo "scripts/test.sh: test-file needs at least one test file" >&2; exit 2; } ;;
  *) usage ;;
esac
if [ -z "${CI:-}" ] && [ -z "${TEST_BROKER_OFF:-}" ] && command -v test-broker >/dev/null 2>&1; then
  # a remote box's clone has no tags; test/tb/install-cmd.test.ts needs the release tag HEAD is on top of
  # (.test-broker/remote.sh adds it there)
  if [ "$SUITE" = test ] && [ -z "${TB_RELEASE_TAG:-}" ]; then
    tag=$(git -C "$ROOT" describe --tags --match 'v*' --abbrev=0 HEAD 2>/dev/null) &&
      tag_sha=$(git -C "$ROOT" rev-parse --verify --quiet "$tag^{commit}") &&
      export TB_RELEASE_TAG="$tag $tag_sha"
  fi
  cd "$ROOT" || exit 2
  exec test-broker run "$@" -- "$SELF" --direct "$@"
fi
direct "$@"
