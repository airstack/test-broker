// The installed release: the VERSION and SERVER_TREE files scripts/install.sh writes next to the code.
import { readFileSync } from 'node:fs'

/** a file next to the code (in the release dir), trimmed; null: none, or empty */
function releaseFile(name: string): string | null {
  try {
    return readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8').trim() || null
  } catch {
    return null
  }
}

/** the installed release (VERSION, written by scripts/install.sh next to the code), else null */
export function brokerVersion(): string | null {
  return releaseFile('VERSION')
}

/** the hash of this release's server-side code (SERVER_TREE, written by scripts/install.sh from
 *  scripts/server-tree.sh), else null. Two releases with the same hash run the same server. */
export function serverTree(): string | null {
  return releaseFile('SERVER_TREE')
}

/** the version the CLI shows: the first word of VERSION (`v0.11.0`, or a sha with no release tag), else `unknown` */
export function cliVersion(): string {
  return brokerVersion()?.split(/\s+/)[0] || 'unknown'
}

/** how the server's version stands to the client's: `same`; `client-only` (another release, but the same
 *  server-side code: a client-only release that install.sh did not restart for; no restart needed); `differs` (the
 *  server runs other server code, or one side cannot say: a restart runs the installed one) */
export type VersionMatch = 'same' | 'client-only' | 'differs'

export function versionMatch(server: { version: string | null; serverTree?: string | null }, client: { version: string; serverTree: string | null }): VersionMatch {
  const sv = server.version?.split(/\s+/)[0] || 'unknown'
  if (sv === client.version) return 'same'
  return server.serverTree && client.serverTree && server.serverTree === client.serverTree ? 'client-only' : 'differs'
}
