#!/usr/bin/env bash
# Install test-broker for the current user from this checkout's HEAD, then (re)start its user unit. No root.
#   ~/.local/share/test-broker/releases/<sha>/   the code (git archive of HEAD); VERSION: its release tag;
#                                                SERVER_TREE: the hash of its server-side code (scripts/server-tree.sh)
#   ~/.local/share/test-broker/current           -> the release in use
#   ~/.local/bin/test-broker                     -> current/bin/test-broker
#   ~/.config/systemd/user/test-brokerd.service  runs current/bin/test-brokerd
#   ~/.config/systemd/user/test-broker-web.service  runs current/bin/test-broker-web (read-only web view)
#   ~/.config/test-broker/web-token               the web view's token (made once)
# A restart drops every lease (running local commands go on, unleased) and cancels running Boat runs.
set -euo pipefail
src=$(cd "$(dirname "$0")/.." && pwd)
[ -z "$(git -C "$src" status --porcelain --untracked-files=no)" ] || { echo "install: $src has uncommitted changes" >&2; exit 1; }
sha=$(git -C "$src" rev-parse HEAD)
# the version: the release tag at HEAD (scripts/release.sh), else where HEAD is after the last tag (v0.2.0-3-gabc1234)
version=$(git -C "$src" describe --tags --match 'v*' 2>/dev/null || echo "${sha:0:7} (no release tag)")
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
  git -C "$src" archive HEAD | tar -x -C "$tmp"
  echo "$sha" > "$tmp/RELEASE"
  mv "$tmp" "$dest"
fi
touch "$dest"
# every install: the sha may have got its tag since its folder was made (install, then release.sh, then install)
echo "$version" > "$dest/VERSION.tmp" && mv -f "$dest/VERSION.tmp" "$dest/VERSION"
# the server-side code's hash (the client-only files left out: scripts/server-tree.sh has the list). The server
# reports its own release's in `hello` and `status`; the client compares it with its own, so a client-only release
# (no restart below) is not a version to restart for
tree=$("$src/scripts/server-tree.sh" "$src" "$sha")
echo "$tree" > "$dest/SERVER_TREE.tmp" && mv -f "$dest/SERVER_TREE.tmp" "$dest/SERVER_TREE"
# the release the running daemon was started from (a skipped restart, a crash restart or a reboot can leave it on
# another release than `current`; it reads files from it at run time)
run_dir=
pid=$(systemctl --user show -p MainPID --value test-brokerd.service 2>/dev/null || echo 0)
if [ -n "$pid" ] && [ "$pid" != 0 ] && [ -r "/proc/$pid/cmdline" ]; then
  run_dir=$(tr '\0' '\n' < "/proc/$pid/cmdline" | grep -o "$base/releases/[^/]*" | head -1 || true)
fi
# the daemon restarts (and cancels its Boat runs) only when the server-side code changed since the release it runs now
prev=$(cat "${run_dir:-$base/current}/RELEASE" 2>/dev/null || true)
restart_daemon=1
if [ -n "$prev" ] && [ "$prev" != "$sha" ] && git -C "$src" cat-file -e "$prev^{commit}" 2>/dev/null \
  && systemctl --user is-active --quiet test-brokerd.service \
  && [ "$("$src/scripts/server-tree.sh" "$src" "$prev")" = "$tree" ]; then
  restart_daemon=0
  # the running daemon's release says the same hash (one installed before SERVER_TREE was written has none)
  if [ -n "$run_dir" ] && [ -d "$run_dir" ]; then
    echo "$tree" > "$run_dir/SERVER_TREE.tmp" && mv -f "$run_dir/SERVER_TREE.tmp" "$run_dir/SERVER_TREE"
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
