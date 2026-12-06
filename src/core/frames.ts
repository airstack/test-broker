// `boat exec --timeout 0` (and --json) prints one JSON frame per line. Turn the frames back into the command's output
// and remember its exit code. Lines that aren't JSON pass through unchanged.

/** unauthorized: Boat sent a 401 error frame (signed out on this host); the exec never ran. notReady: Boat's error
 *  that the sandbox is not running or not ready (for example `state: updating` while Boat updates it, #26) */
export type FrameState = { buf: string; exitCode?: number; unauthorized?: boolean; notReady?: string }

/** Boat's answer that a sandbox is not ready for a call (a 409 `machine_not_running`, or "not ready (state: …)" /
 *  "is updating"): the box is busy with Boat's own work, not broken (#26). Matches an error's text or its JSON. */
export const NOT_READY_RE = /"code"\s*:\s*"machine_not_running"|is not ready \(state: |\bis updating\b|\(state: updating\)/
export const isNotReadyText = (s: string) => NOT_READY_RE.test(s)

export const newFrameState = (): FrameState => ({ buf: '' })

function frame(line: string, s: FrameState): string {
  let f: Record<string, unknown>
  try {
    f = JSON.parse(line)
  } catch {
    return line + '\n'
  }
  if (f === null || typeof f !== 'object') return line + '\n'
  if (typeof f.data === 'string') return f.data
  if (f.type === 'exit' && typeof f.exitCode === 'number') {
    s.exitCode = f.exitCode
    return ''
  }
  if ('stdout' in f && typeof f.exitCode === 'number') {
    s.exitCode = f.exitCode
    return String(f.stdout ?? '') + String(f.stderr ?? '')
  }
  // a 401: not Boat's text, which tells whoever reads the log (an agent) to run `boat login`
  if (f.error !== undefined && (f.code === 'unauthorized' || f.status === 401)) {
    s.unauthorized = true
    return '[boat] 401: Boat is signed out on this host (the operator signs in again)\n'
  }
  if (f.error !== undefined) {
    const text = typeof f.error === 'string' ? f.error : JSON.stringify(f.error)
    if (f.code === 'machine_not_running' || isNotReadyText(text)) s.notReady = text.slice(0, 300)
    return `[boat] ${text}\n`
  }
  return ''
}

/** Feed a chunk; returns the decoded output. `flush` also decodes a trailing line with no newline. */
export function parseFrames(chunk: string, s: FrameState, flush = false): { out: string } {
  s.buf += chunk
  const lines = s.buf.split('\n')
  s.buf = lines.pop() ?? ''
  let out = ''
  for (const l of lines) if (l.length) out += frame(l, s)
  if (flush && s.buf.length) {
    const rest = s.buf
    s.buf = ''
    const decoded = frame(rest, s)
    // A non-JSON tail comes back with the newline frame() adds to whole lines; it never had one.
    out += decoded === rest + '\n' ? rest : decoded
  }
  return { out }
}
