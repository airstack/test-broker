// The remote providers (#72, spec docs/specs/2026-12-remote-providers.md §2.6): what the server says about Boat and
// the ssh hosts (`status().providers`, `hello`, `doctor`). Types and pure helpers only: the client imports this file
// with no server code.
import type { MachineConfig, SshMode } from './machine-config.ts'

/** `boat.enabled` as the start reads it: off by config (`false`, or `boat.maxBoxes` 0), on (`true`), else auto */
export type BoatSetting = 'auto' | 'on' | 'off'
/** Boat's state for the life of the server process. cause: why it is off (null: on); keptRows: hidden Boat rows in
 *  an up state (they may still be up) */
export type BoatState = { on: boolean; setting: BoatSetting; why: string | null; cause: 'config' | 'missing' | 'failed' | null; keptRows: number }
export type RemoteProviders = { boat: BoatState; ssh: { on: boolean; mode: SshMode; hosts: number } }

export function boatSetting(cfg: MachineConfig): BoatSetting {
  if (cfg.boat.enabled === false || cfg.boat.maxBoxes === 0) return 'off'
  return cfg.boat.enabled === true ? 'on' : 'auto'
}

/** the answer when there is no remote provider at all (Boat off, no ssh host on): an ask's why, the remote ops' error,
 *  `status`'s line. Before v0.13.0 (Release B, #69) it was OLD_NOT_SET_UP, which runs.db may still hold */
export const NOT_SET_UP = 'no remote boxes are set up on this machine (Boat is off, no ssh hosts)'
export const OLD_NOT_SET_UP = 'Boat is not set up on this machine'

/** setting 'on' and Boat off: the state `status` and `doctor` show as a fail */
export const boatFail = (b: BoatState) => b.setting === 'on' && !b.on
