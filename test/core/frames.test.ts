import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newFrameState, parseFrames } from '../../src/core/frames.ts'

test('data frames become output', () => {
  const s = newFrameState()
  assert.equal(parseFrames('{"data":"hello "}\n{"data":"world"}\n', s).out, 'hello world')
})

test('an exit frame sets the exit code', () => {
  const s = newFrameState()
  parseFrames('{"type":"exit","exitCode":3}\n', s)
  assert.equal(s.exitCode, 3)
})

test('a one-shot stdout+exitCode frame', () => {
  const s = newFrameState()
  assert.equal(parseFrames('{"stdout":"a","stderr":"b","exitCode":0}\n', s).out, 'ab')
  assert.equal(s.exitCode, 0)
})

test('a JSON line split across chunks parses once', () => {
  const s = newFrameState()
  const a = parseFrames('{"da', s).out
  const b = parseFrames('ta":"x"}\n', s).out
  assert.equal(a + b, 'x')
})

test('non-JSON lines pass through; error frames are reported', () => {
  const s = newFrameState()
  assert.equal(parseFrames('plain\n{"error":"boom"}\n', s).out, 'plain\n[boat] boom\n')
  assert.equal(s.exitCode, undefined)
})

test('flush returns a trailing partial line', () => {
  const s = newFrameState()
  parseFrames('tail-no-newline', s)
  assert.equal(parseFrames('', s, true).out, 'tail-no-newline')
})

test('a 401 error frame marks the state unauthorized (signed out); other errors do not', () => {
  const s = newFrameState()
  const r = parseFrames('{"code":"unauthorized","error":"not signed in, or your session expired. run `boat login`","event":"error","status":401}\n', s)
  assert.equal(s.unauthorized, true)
  assert.equal(s.exitCode, undefined)
  assert.equal(r.out, '[boat] 401: Boat is signed out on this host (the operator signs in again)\n', 'not Boat\'s text (it says to run `boat login`)')
  const s2 = newFrameState()
  parseFrames('{"error":"sandbox not found","status":404}\n', s2)
  assert.equal(s2.unauthorized, undefined)
})

test("Boat's not-ready error frames set notReady (#26); other errors do not", () => {
  const up = newFrameState()
  parseFrames('{"error":"Sandbox bx_1 is not ready (state: updating). Run `boat resume bx_1`, then retry.","event":"error"}\n', up)
  assert.match(up.notReady ?? '', /state: updating/)
  assert.equal(up.exitCode, undefined)
  const stopped = newFrameState()
  parseFrames('{"code":"machine_not_running","error":"Sandbox bx_1 is stopped.","event":"error","status":409}\n', stopped)
  assert.equal(stopped.notReady, 'Sandbox bx_1 is stopped.')
  const other = newFrameState()
  parseFrames('{"error":"boom"}\n', other)
  assert.equal(other.notReady, undefined)
})
