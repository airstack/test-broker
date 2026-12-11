// Tripwires that prove no Boat call and no repo-gate `gh` call happens while Boat is off (#72, spec §2.7).
// failBoat(): an in-process Boat whose every method, when called, records its name and fails the test.
// writeFailBoatBin / writeFailGhBin: a `boat` and a `gh` script for a server process's PATH that log their argv and
// exit 1.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Boat } from '../src/core/boat.ts'

/**
 * A Boat that must never be called. A property read returns a function that, when called, records the name in `calls`
 * and throws. Reads of `plan`, `then` and any symbol give undefined (so `if (inner.plan)`, `await` and inspection do not
 * trip it).
 */
export function failBoat(): { boat: Boat; calls: string[] } {
  const calls: string[] = []
  const boat = new Proxy({} as Boat, {
    get: (_t, k) => {
      if (typeof k === 'symbol' || k === 'plan' || k === 'then') return undefined
      return (..._args: unknown[]) => {
        calls.push(k)
        assert.fail(`Boat.${k} called with Boat off`)
      }
    },
  })
  return { boat, calls }
}

function writeFailBin(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, name)
  writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(join(dir, `${name}-calls.log`))}\nexit 1\n`)
  chmodSync(bin, 0o755)
  return bin
}

/** A `boat` in `dir` that appends its argv to `<dir>/boat-calls.log` and exits 1. Returns its path. */
export const writeFailBoatBin = (dir: string) => writeFailBin(dir, 'boat')
/** A `gh` in `dir` that appends its argv to `<dir>/gh-calls.log` and exits 1. Returns its path. */
export const writeFailGhBin = (dir: string) => writeFailBin(dir, 'gh')
