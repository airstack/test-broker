#!/usr/bin/env bash
# Print the hash of the server-side code in a release dir: the files ON DISK (no git: the same for a clone install and
# a tarball install), minus the client-only paths below. Two dirs with the same hash run the same test-brokerd.
#   scripts/server-tree.sh <dir>           the hash (sha256, hex)
#   scripts/server-tree.sh --files <dir>   the files it hashes, one per line (for the tests)
# For each regular file and symlink, sorted (LC_ALL=C): its path, its exec bit and its sha256 (a symlink: its target).
# The hash is the sha256 of that list. Exit non-zero (and print nothing) when the dir cannot be read.
# install.sh uses it to restart test-brokerd only when this hash changed, and writes it next to VERSION as
# SERVER_TREE (`server status` and `doctor` tell a client-only release from a server change by it).
set -euo pipefail
export LC_ALL=C
mode=hash
if [ "${1:-}" = --files ]; then mode=files; shift; fi
dir=${1:?usage: server-tree.sh [--files] <dir>}
[ -d "$dir" ] || { echo "server-tree: no dir $dir" >&2; exit 1; }
# THE list of client-only paths, anchored: a path ending in / is a dir (all under it), any other path is that file
# exactly (bin/test-broker, not bin/test-brokerd). test-brokerd never loads these: the client (the CLI and its
# commands), the web view (its own unit), the scripts, tests, examples, docs, and the files install.sh and pack.sh
# write. test/tb/install-cmd.test.ts checks that no file test-brokerd imports is on it. Keep DEVELOPMENT.md
# ("Installing without a restart") in step.
client_only=(
  src/tb/cli.ts src/tb/cmd/ src/core/clikit.ts src/core/completion.ts
  src/tb/web.ts src/tb/web/ bin/test-broker bin/test-broker-web
  scripts/install.sh scripts/release.sh scripts/pack.sh scripts/server-tree.sh scripts/test-broker-web.service
  scripts/test.sh scripts/test-files.sh .test-broker.json .test-broker/
  test/ docs/ examples/ .git/ .git
  VERSION RELEASE SERVER_TREE SHA256SUMS EXECUTABLES VERSION.tmp SERVER_TREE.tmp
)
skip() {
  local p
  # the top level's docs (README.md, DEVELOPMENT.md); a .md file deeper counts
  case "$1" in */*) ;; *.md) return 0 ;; esac
  for p in "${client_only[@]}"; do
    case "$p" in
      */) [[ $1 == "$p"* ]] && return 0 ;;
      *) [[ $1 == "$p" ]] && return 0 ;;
    esac
  done
  return 1
}
cd "$dir"
# the files kept, in order. Under pipefail and set -e: a find that fails (an unreadable dir) ends the script with no
# hash, never a hash of part of the tree
listing=$(find . \( -type f -o -type l \) -printf '%P\n' | sort)
mapfile -t all <<< "$listing"
kept=()
for f in "${all[@]}"; do
  [ -n "$f" ] || continue
  skip "$f" || kept+=("$f")
done
if [ "$mode" = files ]; then
  [ "${#kept[@]}" = 0 ] || printf '%s\n' "${kept[@]}"
  exit 0
fi
[ "${#kept[@]}" -gt 0 ] || { echo "server-tree: no server files in $dir" >&2; exit 1; }
# the regular files' sums in one sha256sum call; a symlink by its target
regs=()
for f in "${kept[@]}"; do [ -L "$f" ] || regs+=("$f"); done
declare -A sum=()
if [ "${#regs[@]}" -gt 0 ]; then
  while read -r h p; do sum[$p]=$h; done < <(printf '%s\0' "${regs[@]}" | xargs -0 sha256sum --)
fi
out=$(
  for f in "${kept[@]}"; do
    if [ -L "$f" ]; then
      printf '%s l %s\n' "$f" "$(readlink "$f")"
    else
      [ -n "${sum[$f]:-}" ] || { echo "server-tree: cannot hash $f" >&2; exit 1; }
      x=-
      [ -x "$f" ] && x=x
      printf '%s %s %s\n' "$f" "$x" "${sum[$f]}"
    fi
  done
)
printf '%s\n' "$out" | sha256sum | cut -d' ' -f1
