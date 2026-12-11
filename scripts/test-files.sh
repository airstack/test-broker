#!/usr/bin/env bash
# The test files a list of specs names, one per line, sorted (LC_ALL=C), each once. Run from the repo root.
#   scripts/test-files.sh <spec>...
#   spec: a dir (every *.test.ts under it), a file, or !<dir or file> (leave those out)
# The remote shards of .test-broker.json name their files with these specs (.test-broker/remote.sh, mode `files`),
# and test/tb/dogfood.test.ts checks with this script that the shards cover every test file exactly once.
# Exit 2: no spec, a spec that names nothing, or no file left.
set -euo pipefail
export LC_ALL=C
[ $# -gt 0 ] || { echo "usage: scripts/test-files.sh <dir | file | !dir | !file>..." >&2; exit 2; }
list() {
  if [ -d "$1" ]; then find "$1" -type f -name '*.test.ts'
  elif [ -f "$1" ]; then printf '%s\n' "$1"
  else echo "test-files: $1 is not a file or dir" >&2; return 2
  fi
}
inc=() exc=()
for s in "$@"; do
  if [ "${s:0:1}" = '!' ]; then exc+=("${s:1}"); else inc+=("$s"); fi
done
# paths as `find` prints them: no ./ in front, no / at the end
norm() { local p=${1#./}; printf '%s' "${p%/}"; }
files=$(for s in "${inc[@]}"; do list "$(norm "$s")" || exit 2; done | sort -u)
for s in "${exc[@]}"; do
  drop=$(list "$(norm "$s")") || exit 2
  files=$(comm -23 <(printf '%s\n' "$files") <(printf '%s\n' "$drop" | sort -u))
done
files=$(printf '%s\n' "$files" | sed '/^$/d')
[ -n "$files" ] || { echo "test-files: no test file left for: $*" >&2; exit 2; }
printf '%s\n' "$files"
