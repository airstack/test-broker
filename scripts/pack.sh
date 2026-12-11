#!/usr/bin/env bash
# Make the release tarball of a tag (or any commit): test-broker-<version>.tar.gz, one dir test-broker-<version>/ with
# the code (git archive, without test/), VERSION (the version, as install.sh writes it), RELEASE (the commit) and
# SHA256SUMS (every other file's sha256) and EXECUTABLES (the files with an exec bit); install.sh checks both before
# it copies anything. It
# installs with no git clone: unpack it, run its scripts/install.sh. scripts/release.sh attaches it to the GitHub
# release. Prints the tarball's path.
#   scripts/pack.sh v0.12.0 [<out dir>]
set -euo pipefail
export LC_ALL=C
# SHA256SUMS of a dir: `<sha256>  ./<path>` for each regular file but SHA256SUMS, sorted. install.sh checks it with
# the same listing (keep the two alike).
sha256sums() {
  (cd "$1" && find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 -r sha256sum > SHA256SUMS)
}
# EXECUTABLES: `./<path>` of each file with its exec bit (sha256sum -c does not see modes); written before SHA256SUMS,
# so it is summed too. install.sh compares it with the unpack.
executables() {
  (cd "$1" && find . -type f -perm -u+x | sort > EXECUTABLES)
}
ref=${1:-}
[ -n "$ref" ] || { echo "usage: scripts/pack.sh <tag or commit> [out dir]" >&2; exit 2; }
out=${2:-.}
src=$(cd "$(dirname "$0")/.." && pwd)
sha=$(git -C "$src" rev-parse --verify --quiet "$ref^{commit}") || { echo "pack: $ref is not a commit" >&2; exit 1; }
version=$(git -C "$src" describe --tags --match 'v*' "$sha" 2>/dev/null || echo "${sha:0:7} (no release tag)")
name="test-broker-${version%% *}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git -C "$src" archive --prefix="$name/" "$sha" -- . ':(exclude)test' | tar -x -C "$tmp"
echo "$version" > "$tmp/$name/VERSION"
echo "$sha" > "$tmp/$name/RELEASE"
# SHA256SUMS: every file of the dir but itself; install.sh refuses an unpack that is partial, edited or has more
executables "$tmp/$name"
sha256sums "$tmp/$name"
mkdir -p "$out"
tar -C "$tmp" --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name"
echo "$out/$name.tar.gz"
