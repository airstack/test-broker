#!/usr/bin/env bash
# Install test-broker for the current user, then (re)start its user units. No root. From either:
#   - a git checkout: its HEAD (git archive); it refuses uncommitted changes; or
#   - an unpacked release tarball (test-broker-vX.Y.Z.tar.gz on the GitHub release, made by scripts/pack.sh): no git
#     needed; its VERSION and RELEASE files name it, and its SHA256SUMS must match every file (nothing more, nothing
#     less) before anything is copied.
#   ~/.local/share/test-broker/releases/<sha>/   the code; VERSION: its release tag; RELEASE: its commit;
#                                                SERVER_TREE: the hash of its server-side code (scripts/server-tree.sh)
#   ~/.local/share/test-broker/current           -> the release in use
#   ~/.local/bin/test-broker                     -> current/bin/test-broker
#   ~/.config/systemd/user/test-brokerd.service  runs current/bin/test-brokerd
#   ~/.config/systemd/user/test-broker-web.service  runs current/bin/test-broker-web (read-only web view)
#   ~/.config/test-broker/web-token               the web view's token (made once)
# The units come from scripts/*.service with the same text `test-broker server install` writes. With no user service
# manager (no login session, no lingering) the code is installed and the units are skipped: run `test-broker server run`.
# test-brokerd restarts only when the server code it runs differs from the new release's (scripts/server-tree.sh,
# on the files on disk) or its unit changed. A restart drops every lease (running local commands go on, unleased)
# and cancels running remote runs.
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
  # the unpack is the tarball's, whole: each file's sum, and the same file list (pack.sh's listing)
  bad() { echo "install: $src is not the release tarball as packed ($1): download and unpack it again" >&2; exit 1; }
  [ -s "$src/SHA256SUMS" ] || bad "no SHA256SUMS"
  (cd "$src" && LC_ALL=C sha256sum --quiet --strict -c SHA256SUMS >/dev/null 2>&1) || bad "a file is missing or changed"
  [ "$(cd "$src" && LC_ALL=C find . -type f ! -path ./SHA256SUMS | LC_ALL=C sort)" = "$(sed 's/^[0-9a-f]\{64\}  //' "$src/SHA256SUMS" | LC_ALL=C sort)" ] \
    || bad "it has files the tarball does not"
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
path="$(dirname "$node")${boat:+:$(dirname "$boat")}${gh:+:$(dirname "$gh")}:/usr/local/bin:/usr/bin:/bin"
# a systemd unit splits ExecStart= at spaces and expands %: such a path would run something else
case "$base$path" in
  *[[:space:]%]*) echo "install: a path has a space or a % ($base; the unit's PATH: $path): systemd units cannot hold it as is. Install with another XDG_DATA_HOME, or move node" >&2; exit 1 ;;
esac
dest=$base/releases/$sha
if [ ! -d "$dest" ]; then
  tmp=$base/releases/.tmp-$sha
  rm -rf "$tmp" && mkdir -p "$tmp"
  if [ "$from" = git ]; then git -C "$src" archive HEAD | tar -x -C "$tmp"; else cp -a "$src/." "$tmp/"; fi
  echo "$sha" > "$tmp/RELEASE"
  chmod -R go-w "$tmp"
  mv "$tmp" "$dest"
fi
touch "$dest"
# every install: the sha may have got its tag since its folder was made (install, then release.sh, then install)
echo "$version" > "$dest/VERSION.tmp" && mv -f "$dest/VERSION.tmp" "$dest/VERSION"
# the server-side code's hash, from the files on disk (the client-only files left out: scripts/server-tree.sh has the
# one list). The server reports its release's in `hello`; the client compares it with its own, so a client-only
# release (no restart below) is not a version to restart for
tree=$("$dest/scripts/server-tree.sh" "$dest" 2>/dev/null) || tree=
if [ -n "$tree" ]; then echo "$tree" > "$dest/SERVER_TREE.tmp" && mv -f "$dest/SERVER_TREE.tmp" "$dest/SERVER_TREE"; fi
ln -sfn "$dest" "$base/current"
mkdir -p "$HOME/.local/bin"
ln -sfn "$base/current/bin/test-broker" "$HOME/.local/bin/test-broker"
on_path() { case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "install: ~/.local/bin is not on your PATH: add it (for example in ~/.profile) to run test-broker" ;; esac; }

# no user service manager: the code is in place; the units need one
if ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "test-broker $version (${sha:0:7}) installed, but not its services: systemctl --user cannot reach your user's service manager (no login session?)."
  echo "install: run the server in a terminal: test-broker server run. Or enable lingering (loginctl enable-linger \$USER) or log in, then: test-broker server install --web"
  on_path
  exit 0
fi

# The release the running daemon was started from: its node runs <the real base>/releases/<id>/src/tb/main.ts (bin/
# test-brokerd resolves links). `current` is not it: it moved already, and an install that failed half-way, a skipped
# restart, a crash restart or a reboot can leave the daemon on another release.
rbase=$(readlink -f "$base")
run_dir=
pid=$(systemctl --user show -p MainPID --value test-brokerd.service 2>/dev/null || echo 0)
if [ -n "$pid" ] && [ "$pid" != 0 ] && [ -r "/proc/$pid/cmdline" ]; then
  while IFS= read -r -d '' a; do
    case "$a" in
      "$rbase"/releases/*) r=${a#"$rbase"/releases/}; run_dir=$rbase/releases/${r%%/*}; break ;;
    esac
  done < "/proc/$pid/cmdline"
fi
# Restart unless all of these hold: it runs, from a known release dir that is there, whose server code (hashed now,
# not read from a file) is the new release's; and (below) its unit did not change.
restart_daemon=1
why="test-brokerd is not running"
if systemctl --user is-active --quiet test-brokerd.service; then
  why="the release test-brokerd runs from is not known"
  if [ -n "$run_dir" ] && [ -d "$run_dir" ]; then
    old_tree=$("$dest/scripts/server-tree.sh" "$run_dir" 2>/dev/null) || old_tree=
    why="the server code changed (since ${run_dir##*/})"
    if [ -n "$tree" ] && [ -n "$old_tree" ] && [ "$tree" = "$old_tree" ]; then restart_daemon=0; fi
  fi
fi
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unit_dir"
unit_old=$(cat "$unit_dir/test-brokerd.service" 2>/dev/null || true)
# `>` writes through a symlinked unit file (the link stays)
sed -e "s|@BIN@|$base/current/bin/test-brokerd|" -e "s|@PATH@|$path|" "$src/scripts/test-brokerd.service" > "$unit_dir/test-brokerd.service"
if [ "$unit_old" != "$(cat "$unit_dir/test-brokerd.service")" ] && [ "$restart_daemon" = 0 ]; then restart_daemon=1; why="its unit changed"; fi
systemctl --user daemon-reload
systemctl --user enable test-brokerd.service >/dev/null
if [ "$restart_daemon" = 1 ]; then
  echo "install: restarting test-brokerd: $why"
  systemctl --user restart test-brokerd.service
else
  echo "install: test-brokerd runs the same server code (from ${run_dir##*/}): it keeps running (no run cancelled)"
  # its release says the same hash now (one installed before SERVER_TREE was written has none)
  echo "$tree" > "$run_dir/SERVER_TREE.tmp" && mv -f "$run_dir/SERVER_TREE.tmp" "$run_dir/SERVER_TREE"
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
on_path
# old releases: keep the newest 3, the one `current` names, and the one the daemon runs from now
keep=" $(readlink -f "$base/current") "
pid=$(systemctl --user show -p MainPID --value test-brokerd.service 2>/dev/null || echo 0)
if [ -n "$pid" ] && [ "$pid" != 0 ] && [ -r "/proc/$pid/cmdline" ]; then
  while IFS= read -r -d '' a; do
    case "$a" in "$rbase"/releases/*) r=${a#"$rbase"/releases/}; keep="$keep$rbase/releases/${r%%/*} "; break ;; esac
  done < "/proc/$pid/cmdline"
fi
ls -1dt "$base"/releases/*/ 2>/dev/null | tail -n +4 | while IFS= read -r d; do
  d=$(readlink -f "${d%/}")
  case "$keep" in *" $d "*) continue ;; esac
  rm -rf "$d"
done
