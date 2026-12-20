/**
 * Event-driven composer state tests: source subscriptions, per-Session
 * snapshots, coalesced pushes, deduplication, heartbeat and teardown.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { createPauseGate } from '../pause.js'
import { createWaitHub } from '../wait-hub.js'
import { createToolShell } from '../tool-shell.js'
import {
  LIVE_HEARTBEAT_MS,
  LIVE_RETRY_MS,
  createSessionLiveUpdates,
  openSessionEventStream,
  sessionLiveState
} from '../live-updates.js'

/** ServerResponse-like recorder used by the SSE tests. */
class FakeResponse extends EventEmitter {
  constructor() {
    super()
    this.status = undefined
    this.headers = undefined
    this.chunks = []
    this.flushed = false
    this.writableEnded = false
    this.destroyed = false
  }
  writeHead(status, headers) {
    this.status = status
    this.headers = headers
  }
  flushHeaders() {
    this.flushed = true
  }
  write(chunk) {
    this.chunks.push(String(chunk))
    return true
  }
  end() {
    this.writableEnded = true
    this.emit('finish')
    this.emit('close')
  }
}

/** Parse every complete state event in the recorded chunks. */
function statesOf(response) {
  return response.chunks
    .filter((chunk) => chunk.startsWith('event: state\ndata: '))
    .map((chunk) => JSON.parse(chunk.slice('event: state\ndata: '.length).trim()))
}

/** Flush queued microtasks and one macrotask turn. */
async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('sessionLiveState projects one Session and filters waits and tools', async () => {
  const pauseGate = createPauseGate()
  const waitHub = createWaitHub()
  waitHub.register({
    kind: 'demo',
    list: () => [
      { id: 'wait-a', sessionId: 'session-a', kind: 'demo' },
      { id: 'wait-b', sessionId: 'session-b', kind: 'demo' }
    ],
    cancel: () => true
  })
  const shell = createToolShell({ isEnabled: () => true, deliver: async () => {} })
  let releaseTool
  const toolBody = new Promise((resolve) => { releaseTool = resolve })
  const pending = shell.run(
    { agent: { session: { id: 'session-a' } }, callId: 'call-a', name: 'demo_tool' },
    () => toolBody
  )
  pauseGate.pause('session-a')
  const parked = pauseGate.wait('session-a')

  const a = sessionLiveState({ sessionId: 'session-a', pauseGate, waitHub, toolShell: shell, shellEnabled: true })
  const b = sessionLiveState({ sessionId: 'session-b', pauseGate, waitHub, toolShell: shell, shellEnabled: false })
  assert.equal(a.sessionId, 'session-a')
  assert.equal(a.paused, true)
  assert.equal(a.held, 1)
  assert.deepEqual(a.waits.map((entry) => entry.id), ['wait-a'])
  assert.deepEqual(a.providers, ['demo'])
  assert.equal(a.shellEnabled, true)
  assert.equal(a.runningTool.callId, 'call-a')
  assert.equal(a.runningTool.toolName, 'demo_tool')
  assert.deepEqual(a.runningTools.map((entry) => entry.callId), ['call-a'])
  assert.equal(b.paused, false)
  assert.equal(b.held, 0)
  assert.deepEqual(b.waits.map((entry) => entry.id), ['wait-b'])
  assert.equal(b.shellEnabled, false)
  assert.equal(b.runningTool, null)
  assert.deepEqual(b.runningTools, [])

  releaseTool({ content: [] })
  await pending
  pauseGate.resume('session-a')
  await parked
})

test('createSessionLiveUpdates fans out only real source changes and disposes cleanly', async () => {
  const pauseGate = createPauseGate()
  const waitHub = createWaitHub()
  const shell = createToolShell({ isEnabled: () => true, deliver: async () => {} })
  let shellEnabled = true
  const live = createSessionLiveUpdates({
    pauseGate, waitHub, toolShell: shell, isShellEnabled: () => shellEnabled
  })
  let notifications = 0
  const off = live.subscribe(() => { notifications += 1 })
  // A broken observer must not stop the remaining observers or sources.
  live.subscribe(() => { throw new Error('broken observer') })

  assert.equal(shellEnabled, true)
  live.refresh()
  assert.ok(notifications >= 1)
  shellEnabled = false
  live.refresh()
  assert.equal(live.snapshot('session-a').shellEnabled, false)

  let before = notifications
  pauseGate.pause('session-a')
  assert.equal(notifications, before + 1)
  assert.equal(live.snapshot('session-a').paused, true)
  // Pausing again is a no-op and does not notify.
  before = notifications
  pauseGate.pause('session-a')
  assert.equal(notifications, before)
  const parked = pauseGate.wait('session-a')
  assert.equal(notifications, before + 1)
  assert.equal(live.snapshot('session-a').held, 1)
  before = notifications
  pauseGate.resume('session-a')
  await parked
  assert.equal(live.snapshot('session-a').paused, false)
  assert.equal(live.snapshot('session-a').held, 0)
  assert.ok(notifications > before)

  before = notifications
  let releaseTool
  const body = new Promise((resolve) => { releaseTool = resolve })
  const pending = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'call-1', name: 'demo' }, () => body)
  assert.ok(notifications > before)
  assert.equal(live.snapshot('session-a').runningTool.callId, 'call-1')
  before = notifications
  releaseTool({ content: [] })
  await pending
  assert.ok(notifications > before)
  assert.equal(live.snapshot('session-a').runningTool, null)

  before = notifications
  const records = []
  const unregister = waitHub.register({ kind: 'demo', list: () => records, cancel: () => true })
  assert.ok(notifications > before)
  assert.deepEqual(live.snapshot('session-a').providers, ['demo'])
  before = notifications
  records.push({ id: 'wait-1', sessionId: 'session-a' })
  waitHub.background({ sessionId: 'session-a' }, 'background')
  assert.ok(notifications > before)
  assert.equal(live.snapshot('session-a').waits.length, 1)
  before = notifications
  waitHub.cancel({ sessionId: 'session-a' }, 'stop')
  assert.ok(notifications > before)
  before = notifications
  unregister()
  assert.equal(notifications, before + 1)
  assert.deepEqual(live.snapshot('session-a').providers, [])
  // Unregistering a second time is a no-op.
  unregister()
  assert.equal(notifications, before + 1)

  off()
  before = notifications
  live.dispose()
  live.dispose()
  pauseGate.pause('session-a')
  pauseGate.resume('session-a')
  assert.equal(notifications, before)
  live.refresh()
  assert.equal(notifications, before)
})

test('openSessionEventStream sends an initial snapshot, coalesces changes and deduplicates', async () => {
  let state = { ok: true, sessionId: 'session-a', paused: false, held: 0 }
  const subscribers = new Set()
  const getSnapshot = (sessionId) => ({ ...state, sessionId })
  const subscribe = (listener) => {
    subscribers.add(listener)
    return () => subscribers.delete(listener)
  }
  const change = (next) => {
    state = { ...state, ...next }
    for (const listener of [...subscribers]) listener()
  }
  const response = new FakeResponse()
  const request = { signal: new AbortController().signal }
  openSessionEventStream({ request, response, sessionId: 'session-a', getSnapshot, subscribe, retryMs: 1500 })

  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'text/event-stream; charset=utf-8')
  assert.match(response.headers['cache-control'], /no-cache/)
  assert.equal(response.headers['x-accel-buffering'], 'no')
  assert.equal(response.flushed, true)
  assert.equal(response.chunks[0], 'retry: 1500\n\n')
  assert.deepEqual(statesOf(response), [{ ok: true, sessionId: 'session-a', paused: false, held: 0 }])

  // Two synchronous changes coalesce into one push carrying the latest state.
  change({ paused: true, held: 1 })
  change({ held: 2 })
  assert.equal(response.chunks.length, 2, 'no push before the queued microtask')
  await settle()
  assert.equal(response.chunks.length, 3)
  assert.deepEqual(statesOf(response).at(-1), { ok: true, sessionId: 'session-a', paused: true, held: 2 })

  // A notification whose snapshot equals the last payload writes nothing.
  for (const listener of [...subscribers]) listener()
  await settle()
  assert.equal(response.chunks.length, 3)

  response.end()
  assert.equal(subscribers.size, 0, 'finish/close removes the source subscription')
  change({ held: 3 })
  await settle()
  assert.equal(response.chunks.length, 3, 'closed stream ignores later changes')
})

test('openSessionEventStream keeps an idle stream alive with a heartbeat and stops on close', async () => {
  const subscribers = new Set()
  const response = new FakeResponse()
  const request = { signal: new AbortController().signal }
  openSessionEventStream({
    request,
    response,
    sessionId: 'session-a',
    getSnapshot: () => ({ ok: true, sessionId: 'session-a' }),
    subscribe: (listener) => {
      subscribers.add(listener)
      return () => subscribers.delete(listener)
    },
    heartbeatMs: 25
  })
  assert.equal(response.chunks[0], `retry: ${LIVE_RETRY_MS}\n\n`)
  assert.equal(statesOf(response).length, 1)
  await new Promise((resolve) => setTimeout(resolve, 70))
  const beats = response.chunks.filter((chunk) => chunk === ': keep-alive\n\n').length
  assert.ok(beats >= 2, `expected heartbeat comments, saw ${beats}`)
  response.emit('close')
  assert.equal(subscribers.size, 0)
  const frozen = response.chunks.length
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(response.chunks.length, frozen, 'heartbeat stops after close')
  assert.equal(LIVE_HEARTBEAT_MS, 25_000)
})

test('openSessionEventStream aborts on request signal and notifies nobody afterwards', async () => {
  const controller = new AbortController()
  const subscribers = new Set()
  const response = new FakeResponse()
  openSessionEventStream({
    request: { signal: controller.signal },
    response,
    sessionId: 'session-a',
    getSnapshot: () => ({ ok: true, sessionId: 'session-a' }),
    subscribe: (listener) => {
      subscribers.add(listener)
      return () => subscribers.delete(listener)
    },
    heartbeatMs: 20
  })
  assert.equal(subscribers.size, 1)
  controller.abort()
  assert.equal(subscribers.size, 0)
  assert.equal(response.chunks.length, 2)
  for (const listener of [...subscribers]) listener()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(response.chunks.length, 2, 'aborted stream writes no more snapshots or heartbeats')
})

test('openSessionEventStream tolerates a throwing snapshot and a pre-aborted request', async () => {
  const response = new FakeResponse()
  let listeners = 0
  const cleanup = openSessionEventStream({
    request: { signal: new AbortController().signal },
    response,
    sessionId: 'session-a',
    getSnapshot: () => { throw new Error('snapshot unavailable') },
    subscribe: (listener) => {
      listeners += 1
      return () => { listeners -= 1 }
    },
    heartbeatMs: 20
  })
  assert.equal(statesOf(response).length, 0)
  assert.equal(listeners, 1)
  // The heartbeat still runs, so a later good snapshot can still be published.
  response.emit('close')
  assert.equal(listeners, 0)
  cleanup()

  const controller = new AbortController()
  controller.abort()
  const dead = new FakeResponse()
  openSessionEventStream({
    request: { signal: controller.signal },
    response: dead,
    sessionId: 'session-a',
    getSnapshot: () => ({ ok: true }),
    subscribe: () => { throw new Error('must not subscribe after abort') }
  })
  assert.equal(dead.status, undefined)
  assert.equal(dead.chunks.length, 0)
})
