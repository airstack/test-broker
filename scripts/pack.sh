#!/usr/bin/env bash
# Make the release tarball of a tag (or any commit): test-broker-<version>.tar.gz, one dir test-broker-<version>/ with
# the code (git archive, without test/), VERSION (the version, as install.sh writes it) and RELEASE (the commit). It
# installs with no git clone: unpack it, run its scripts/install.sh. scripts/release.sh attaches it to the GitHub
# release. Prints the tarball's path.
#   scripts/pack.sh v0.12.0 [<out dir>]
set -euo pipefail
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
mkdir -p "$out"
tar -C "$tmp" --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name"
echo "$out/$name.tar.gz"
