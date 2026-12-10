#!/usr/bin/env bash
# Print the hash of the server-side code at a commit: every file test-brokerd may run, and none of the client-only
# files (the CLI, the web view, the scripts, tests and docs). Two commits with the same hash run the same server.
#   scripts/server-tree.sh <repo dir> [<commit>]      (default: HEAD)
# install.sh uses it twice: to restart test-brokerd only when this hash changed, and to write SERVER_TREE next to
# VERSION, so `server status` and `doctor` can tell a client-only release (no restart needed) from a server change.
# Keep this list in step with DEVELOPMENT.md ("Installing without a restart").
set -euo pipefail
src=${1:?usage: server-tree.sh <repo dir> [<commit>]}
rev=${2:-HEAD}
client_only=(
  ':!src/tb/web.ts' ':!src/tb/web' ':!src/tb/cli.ts' ':!src/tb/cmd' ':!src/core/clikit.ts'
  ':!bin/test-broker' ':!bin/test-broker-web' ':!scripts/test-broker-web.service'
  ':!scripts/install.sh' ':!scripts/release.sh' ':!scripts/server-tree.sh'
  ':!test' ':!docs' ':!*.md'
)
# every server-side file with its blob id: a diff against the empty tree (ls-tree has no exclude pathspecs)
empty=$(git -C "$src" hash-object -t tree /dev/null)
git -C "$src" diff --raw --no-abbrev --no-renames "$empty" "$rev^{commit}" -- . "${client_only[@]}" | git -C "$src" hash-object --stdin
