/**
 * Contract tests for the pause gate.
 *
 * These pin the semantics a Host relies on: per-Session latches, live hold
 * accounting, release on resume / releaseAll, and the promise a step boundary
 * awaits — including the reject a cancelled turn observes. No Cordis, no Host.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { createPauseGate } from '../pause.js'

test('a fresh gate is idle and pause reports only real state changes', () => {
  const gate = createPauseGate()
  assert.equal(gate.isPaused('session-a'), false)
  assert.equal(gate.heldCount('session-a'), 0)
  assert.deepEqual(gate.pausedSessions(), [])

  assert.equal(gate.pause('session-a'), true)
  assert.equal(gate.pause('session-a'), false)
  assert.equal(gate.isPaused('session-a'), true)
  assert.deepEqual(gate.pausedSessions(), ['session-a'])

  assert.equal(gate.pause('session-b'), true)
  assert.deepEqual(gate.pausedSessions(), ['session-a', 'session-b'])
})

test('resume clears the latch and reports the holds it released', () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  // No boundary has parked yet, so there is nothing to release.
  assert.equal(gate.resume('session-a'), 0)
  assert.equal(gate.isPaused('session-a'), false)
  // Resuming an idle Session is a no-op, not an error.
  assert.equal(gate.resume('session-a'), 0)
  assert.equal(gate.resume('session-never-paused'), 0)
})

test('pause and resume validate their Session key', () => {
  const gate = createPauseGate()
  const message = 'agent-stop: sessionId must be a non-empty string'
  assert.throws(() => gate.pause(''), { name: 'TypeError', message })
  assert.throws(() => gate.pause(undefined), { name: 'TypeError', message })
  assert.throws(() => gate.pause(42), { name: 'TypeError', message })
  assert.throws(() => gate.resume(''), { name: 'TypeError', message })
  assert.throws(() => gate.resume(null), { name: 'TypeError', message })
  assert.deepEqual(gate.pausedSessions(), [])
})

test('wait does not park an unpaused Session', async () => {
  const gate = createPauseGate()
  assert.equal(await gate.wait('session-a'), false)
  assert.equal(await gate.wait('session-a', new AbortController().signal), false)
  assert.equal(gate.heldCount('session-a'), 0)
})

test('a paused Session parks until resume releases its hold', async () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  const parked = gate.wait('session-a')
  assert.equal(gate.heldCount('session-a'), 1)

  assert.equal(gate.resume('session-a'), 1)
  assert.equal(await parked, true)
  assert.equal(gate.heldCount('session-a'), 0)
  assert.equal(gate.isPaused('session-a'), false)
})

test('every parked boundary of a Session is released by one resume', async () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  const first = gate.wait('session-a')
  const second = gate.wait('session-a')
  assert.equal(gate.heldCount('session-a'), 2)

  assert.equal(gate.resume('session-a'), 2)
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(gate.heldCount('session-a'), 0)
})

test('releaseAll clears every latch and releases every hold', async () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  gate.pause('session-b')
  const a = gate.wait('session-a')
  const b1 = gate.wait('session-b')
  const b2 = gate.wait('session-b')

  assert.equal(gate.releaseAll(), 3)
  assert.deepEqual(await Promise.all([a, b1, b2]), [true, true, true])
  assert.deepEqual(gate.pausedSessions(), [])
  assert.equal(gate.isPaused('session-a'), false)
  assert.equal(gate.isPaused('session-b'), false)
  assert.equal(gate.heldCount('session-b'), 0)
  // A second unload pass releases nothing.
  assert.equal(gate.releaseAll(), 0)
})

test('an aborted turn rejects out of the hold and leaves the latch alone', async () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  const controller = new AbortController()
  const parked = gate.wait('session-a', controller.signal)
  assert.equal(gate.heldCount('session-a'), 1)

  const cause = new Error('user pressed stop')
  controller.abort(cause)
  await assert.rejects(parked, (error) => {
    assert.equal(error.name, 'AbortError')
    assert.equal(error.message, 'agent-stop: the turn was cancelled while the loop was paused')
    assert.equal(error.cause, cause)
    return true
  })
  // The hold is gone, but the latch is still on: the user never resumed.
  assert.equal(gate.heldCount('session-a'), 0)
  assert.equal(gate.isPaused('session-a'), true)
})

test('wait rejects immediately when the signal is already aborted', async () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(gate.wait('session-a', controller.signal), { name: 'AbortError' })
  assert.equal(gate.heldCount('session-a'), 0)
})

test('a released hold ignores a later abort', async () => {
  const gate = createPauseGate()
  gate.pause('session-a')
  const controller = new AbortController()
  const parked = gate.wait('session-a', controller.signal)

  assert.equal(gate.resume('session-a'), 1)
  assert.equal(await parked, true)

  // The abort listener was detached with the hold, so this settles nothing.
  controller.abort()
  assert.equal(await parked, true)
  assert.equal(gate.heldCount('session-a'), 0)
})

test('subscribe announces latch and hold changes once per real change', async () => {
  const gate = createPauseGate()
  let events = 0
  const off = gate.subscribe(() => { events += 1 })
  // A throwing observer must not block later observers or the gate itself.
  gate.subscribe(() => { throw new Error('broken observer') })

  gate.pause('session-a')
  assert.equal(events, 1)
  gate.pause('session-a')
  assert.equal(events, 1, 're-pausing is a no-op')
  const parked = gate.wait('session-a')
  assert.equal(events, 2)
  assert.equal(gate.resume('session-a'), 1)
  await parked
  assert.equal(events, 3, 'resume announces once when it clears both latch and hold')

  gate.pause('session-b')
  gate.pause('session-c')
  assert.equal(events, 5)
  assert.equal(gate.releaseAll(), 0)
  assert.equal(events, 6, 'releaseAll announces clearing idle latches')

  gate.pause('session-d')
  const controller = new AbortController()
  const aborted = gate.wait('session-d', controller.signal)
  assert.equal(events, 8)
  controller.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  assert.equal(events, 9, 'abort removes the hold and announces it')

  off()
  gate.pause('session-e')
  gate.resume('session-e')
  assert.equal(events, 9, 'unsubscribed observers hear nothing')
})
