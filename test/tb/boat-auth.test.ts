import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoatAuth } from '../../src/tb/boat-auth.ts'
import type { Boat } from '../../src/core/boat.ts'

const E401 = new Error('boat x failed (1): {"code":"unauthorized","error":"not signed in, or your session expired. run `boat login`","event":"error","status":401}')

test('BoatAuth: a 401 marks signed out; a call that began before it does not clear it; one that began after does', () => {
  let now = 1000
  const a = new BoatAuth(() => now, () => {})
  a.failed(new Error('boat list failed (1): 500'))
  assert.equal(a.view().signedOut, false, 'other errors are not a sign-out')
  now = 2000
  a.failed(E401, 1990)
  assert.equal(a.view().signedOut, true)
  // a long exec that began at 1500 ends well: it was authorised before the session ended
  now = 2500
  a.ok(1500)
  assert.equal(a.view().signedOut, true)
  a.ok(2400)
  assert.equal(a.view().signedOut, false)
  // a 401 from a call that began before the sign-in was seen working says nothing about now
  now = 2600
  a.failed(E401, 2300)
  assert.equal(a.view().signedOut, false)
  a.failed(E401, 2550)
  assert.equal(a.view().signedOut, true)
})

test('BoatAuth.wrap: an exec with no status or a timeout (124) says nothing; one with a code clears', async () => {
  let now = 0
  const a = new BoatAuth(() => now, () => {})
  let code: number | null = null
  const boat = { exec: async () => ({ code, out: '' }), list: async () => { throw E401 } } as unknown as Boat
  const w = a.wrap(boat)
  await assert.rejects(w.list())
  assert.equal(a.view().signedOut, true)
  now = 10
  await w.exec('id', 'true')
  code = 124
  await w.exec('id', 'true')
  assert.equal(a.view().signedOut, true)
  code = 1
  await w.exec('id', 'true')
  assert.equal(a.view().signedOut, false)
})

test('BoatAuth.wrap: an exec that got a 401 error frame (no throw, no status) marks signed out', async () => {
  let now = 0
  const a = new BoatAuth(() => now, () => {})
  const boat = { exec: async () => ({ code: null, out: '[boat] not signed in', unauthorized: true }) } as unknown as Boat
  now = 5
  await a.wrap(boat).exec('id', 'true')
  assert.equal(a.view().signedOut, true)
})
