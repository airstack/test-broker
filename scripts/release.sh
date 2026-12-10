#!/usr/bin/env bash
# Cut a release: tag origin/main's HEAD as vX.Y.Z (annotated), push the tag, and make a GitHub release whose notes
# list the PRs merged since the last tag, with the release tarball attached (scripts/pack.sh: the install with no
# clone). The tag is the version (package.json has none; the tarball's VERSION file carries it). Install it after with
# scripts/install.sh from a checkout at that tag (or at main, when main is still at it), or from the tarball.
#   scripts/release.sh v0.3.0
set -euo pipefail
v=${1:-}
[[ $v =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: scripts/release.sh vX.Y.Z" >&2; exit 2; }
src=$(cd "$(dirname "$0")/.." && pwd)
cd "$src"
command -v gh >/dev/null || { echo "release: gh is not on PATH" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "release: check out main first" >&2; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "release: uncommitted changes" >&2; exit 1; }
git fetch -q --tags origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "release: main is not at origin/main (pull or push first)" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/$v" >/dev/null && { echo "release: $v exists" >&2; exit 1; }
last=$(git tag -l 'v*' --sort=-v:refname | head -1)
if [ -n "$last" ]; then
  [ "$(printf '%s\n%s\n' "$last" "$v" | sort -V | tail -1)" = "$v" ] || { echo "release: $v is not above the last tag $last" >&2; exit 1; }
  [ "$(git rev-list -n1 "$last")" != "$(git rev-parse HEAD)" ] || { echo "release: HEAD is already $last" >&2; exit 1; }
fi
git tag -a "$v" -m "test-broker $v"
git push -q origin "refs/tags/$v" || { echo "release: the push failed; the tag is local only. Fix it, then: git push origin $v, or git tag -d $v and run again" >&2; exit 1; }
gh release create "$v" --verify-tag --title "$v" --generate-notes ${last:+--notes-start-tag "$last"} \
  || { echo "release: $v is pushed but has no GitHub release; make it with: gh release create $v --verify-tag --title $v --generate-notes${last:+ --notes-start-tag $last}" >&2; exit 1; }
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
tarball=$(scripts/pack.sh "$v" "$out")
gh release upload "$v" "$tarball" \
  || { echo "release: $v has no tarball; attach it with: scripts/pack.sh $v /tmp && gh release upload $v /tmp/test-broker-$v.tar.gz" >&2; exit 1; }
echo "release: $v is $(git rev-parse --short HEAD)${last:+ (since $last)}; install it with scripts/install.sh"
