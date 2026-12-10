#!/usr/bin/env bash
# Install test-broker for the current user, then (re)start its user units. No root. From either:
#   - a git checkout: its HEAD (git archive); it refuses uncommitted changes; or
#   - an unpacked release tarball (test-broker-vX.Y.Z.tar.gz on the GitHub release, made by scripts/pack.sh): no git
#     needed; its VERSION and RELEASE files name it.
#   ~/.local/share/test-broker/releases/<sha>/   the code; VERSION: its release tag; RELEASE: its commit
#   ~/.local/share/test-broker/current           -> the release in use
#   ~/.local/bin/test-broker                     -> current/bin/test-broker
#   ~/.config/systemd/user/test-brokerd.service  runs current/bin/test-brokerd
#   ~/.config/systemd/user/test-broker-web.service  runs current/bin/test-broker-web (read-only web view)
#   ~/.config/test-broker/web-token               the web view's token (made once)
# The units come from scripts/*.service with the same text `test-broker server install` writes.
# A restart drops every lease (running local commands go on, unleased) and cancels running Boat runs.
set -euo pipefail
src=$(cd "$(dirname "$0")/.." && pwd)
if [ -e "$src/.git" ]; then
  from=git
  [ -z "$(git -C "$src" status --porcelain --untracked-files=no)" ] || { echo "install: $src has uncommitted changes" >&2; exit 1; }
  sha=$(git -C "$src" rev-parse HEAD)
  # the version: the release tag at HEAD (scripts/release.sh), else where HEAD is after the last tag (v0.2.0-3-gabc1234)
  version=$(git -C "$src" describe --tags --match 'v*' 2>/dev/null || echo "${sha:0:7} (no release tag)")
elif [ -s "$src/RELEASE" ] && [ -s "$src/VERSION" ]; then
  from=tarball
  sha=$(cat "$src/RELEASE")
  version=$(cat "$src/VERSION")
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "install: $src/RELEASE is not a commit sha" >&2; exit 1; }
else
  echo "install: $src is neither a git checkout nor an unpacked release tarball (no RELEASE and VERSION files)" >&2
  exit 1
fi
node=$(command -v node) || { echo "install: node is not on PATH" >&2; exit 1; }
boat=$(command -v boat || true)
# the Boat repo gate asks GitHub through gh (its own login): without gh on the unit's PATH no repo goes to Boat
gh=$(command -v gh || true)
[ -n "$gh" ] || echo "install: WARNING: gh is not on PATH; the Boat repo gate will refuse every repo" >&2
base=${XDG_DATA_HOME:-$HOME/.local/share}/test-broker
dest=$base/releases/$sha
if [ ! -d "$dest" ]; then
  tmp=$base/releases/.tmp-$sha
  rm -rf "$tmp" && mkdir -p "$tmp"
  if [ "$from" = git ]; then git -C "$src" archive HEAD | tar -x -C "$tmp"; else cp -a "$src/." "$tmp/"; fi
  echo "$sha" > "$tmp/RELEASE"
  mv "$tmp" "$dest"
fi
touch "$dest"
# every install: the sha may have got its tag since its folder was made (install, then release.sh, then install)
echo "$version" > "$dest/VERSION.tmp" && mv -f "$dest/VERSION.tmp" "$dest/VERSION"
# The daemon restarts (and cancels its Boat runs) only when a file it runs changed since the release it runs now.
# These do not count: the client, the web view, the scripts, tests, examples and docs. Keep the two lists alike: the
# pathspecs (a checkout: git diff) and client_only (a tarball: the two release dirs compared file by file).
client_only='^\./(src/tb/web\.ts|src/tb/web/|src/tb/cli\.ts|src/tb/cmd/|src/core/clikit\.ts|src/core/completion\.ts|bin/test-broker-web|scripts/(test-broker-web\.service|install\.sh|release\.sh|pack\.sh)$|test/|docs/|examples/|VERSION$|RELEASE$)|\.md$'
daemon_files_differ() {
  { (cd "$1" && find . -type f); (cd "$2" && find . -type f); } | sort -u | { grep -vE "$client_only" || true; } | while IFS= read -r f; do
    cmp -s "$1/$f" "$2/$f" || { echo "$f"; break; }
  done
}
prev=$(cat "$base/current/RELEASE" 2>/dev/null || true)
restart_daemon=1
if [ -n "$prev" ] && [ "$prev" != "$sha" ] && systemctl --user is-active --quiet test-brokerd.service; then
  if [ "$from" = git ] && git -C "$src" cat-file -e "$prev^{commit}" 2>/dev/null; then
    [ -n "$(git -C "$src" diff --name-only "$prev" "$sha" -- . ':!src/tb/web.ts' ':!src/tb/web' ':!src/tb/cli.ts' ':!src/tb/cmd' ':!src/core/clikit.ts' ':!src/core/completion.ts' \
         ':!bin/test-broker-web' ':!scripts/test-broker-web.service' ':!scripts/install.sh' ':!scripts/release.sh' ':!scripts/pack.sh' ':!test' ':!docs' ':!examples' ':!*.md')" ] || restart_daemon=0
  elif [ "$from" = tarball ] && [ -d "$base/releases/$prev" ]; then
    [ -n "$(daemon_files_differ "$base/releases/$prev" "$dest")" ] || restart_daemon=0
  fi
fi
ln -sfn "$dest" "$base/current"
mkdir -p "$HOME/.local/bin"
ln -sfn "$base/current/bin/test-broker" "$HOME/.local/bin/test-broker"
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unit_dir"
path="$(dirname "$node")${boat:+:$(dirname "$boat")}${gh:+:$(dirname "$gh")}:/usr/local/bin:/usr/bin:/bin"
unit_old=$(cat "$unit_dir/test-brokerd.service" 2>/dev/null || true)
sed -e "s|@BIN@|$base/current/bin/test-brokerd|" -e "s|@PATH@|$path|" "$src/scripts/test-brokerd.service" > "$unit_dir/test-brokerd.service"
[ "$unit_old" = "$(cat "$unit_dir/test-brokerd.service")" ] || restart_daemon=1
systemctl --user daemon-reload
systemctl --user enable test-brokerd.service >/dev/null
if [ "$restart_daemon" = 1 ]; then
  systemctl --user restart test-brokerd.service
else
  echo "install: only the web view or the client changed since ${prev:0:7}: test-brokerd keeps running (no run cancelled)"
fi
for _ in $(seq 50); do "$HOME/.local/bin/test-broker" status --json >/dev/null 2>&1 && break; sleep 0.2; done
# the read-only web view (its own unit: a restart of it never touches runs). Its token is made once, kept after.
cfg=${XDG_CONFIG_HOME:-$HOME/.config}/test-broker
mkdir -p "$cfg"
if [ ! -s "$cfg/web-token" ]; then
  (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$cfg/web-token")
fi
sed -e "s|@BIN@|$base/current/bin/test-broker-web|" -e "s|@PATH@|$path|" "$src/scripts/test-broker-web.service" > "$unit_dir/test-broker-web.service"
systemctl --user daemon-reload
systemctl --user enable test-broker-web.service >/dev/null
systemctl --user restart test-broker-web.service
echo "test-broker $version (${sha:0:7}) installed; daemon: $(systemctl --user is-active test-brokerd.service); web: $(systemctl --user is-active test-broker-web.service)"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "install: ~/.local/bin is not on your PATH: add it (for example in ~/.profile) to run test-broker" ;; esac
# old releases: keep the newest 3, the one `current` names, and the one the running daemon was started from (a
# skipped restart, a crash restart or a reboot can leave it on another release; it reads files from it at run time)
keep=" $(readlink -f "$base/current") "
pid=$(systemctl --user show -p MainPID --value test-brokerd.service 2>/dev/null || echo 0)
if [ -n "$pid" ] && [ "$pid" != 0 ] && [ -r "/proc/$pid/cmdline" ]; then
  keep="$keep$(tr '\0' '\n' < "/proc/$pid/cmdline" | grep -o "$base/releases/[^/]*" | head -1 || true) "
fi
ls -1dt "$base"/releases/*/ 2>/dev/null | tail -n +4 | while IFS= read -r d; do
  d=${d%/}
  case "$keep" in *" $d "*) continue ;; esac
  rm -rf "$d"
done
