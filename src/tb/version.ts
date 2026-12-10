// The installed release: the VERSION file scripts/install.sh writes next to the code.
import { readFileSync } from 'node:fs'

/** the installed release (VERSION, written by scripts/install.sh next to the code), else null */
export function brokerVersion(): string | null {
  try {
    return readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').trim() || null
  } catch {
    return null
  }
}

/** the version the CLI shows: the first word of VERSION (`v0.11.0`, or a sha with no release tag), else `unknown` */
export function cliVersion(): string {
  return brokerVersion()?.split(/\s+/)[0] || 'unknown'
}
