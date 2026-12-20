/**
 * Client-half live-state tests: shared EventSource per Session, snapshot
 * replay, removal cleanup, fatal-error backoff and absence of periodic polling.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)

/** Controllable EventSource stand-in. */
class FakeEventSource {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.closed = false
    this.listeners = new Map()
    FakeEventSource.instances.push(this)
  }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(callback)
  }
  emit(type, event = {}) {
    for (const callback of [...(this.listeners.get(type) ?? [])]) callback(event)
  }
  close() {
    this.closed = true
    this.readyState = 2
  }
}

/** Controllable one-shot timers for reconnect backoff tests. */
function makeTimers() {
  const pending = new Map()
  let nextId = 0
  return {
    pending,
    setTimeout(callback, delay) {
      const id = ++nextId
      pending.set(id, { callback, delay })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    delays() {
      return [...pending.values()].map((timer) => timer.delay)
    },
    fireFirst() {
      const [id, timer] = pending.entries().next().value
      pending.delete(id)
      timer.callback()
    }
  }
}

/** Evaluate client.js in a VM and return the hidden live-state test surface. */
async function loadClient({ EventSource = FakeEventSource, timers = makeTimers() } = {}) {
  return loadClientWith({ EventSource, timers })
}

async function loadClientWith({ EventSource, timers }) {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let registration
  const window = { __ModuleLoader__: { load(value) { registration = value } } }
  vm.runInNewContext(source, {
    window,
    console,
    document: undefined,
    navigator: undefined,
    EventSource,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  }, { filename: 'client.js' })
  const React = { createElement() { return null }, Fragment: 'Fragment' }
  const plugin = registration.factory((id) => (id === 'react' ? React : {}))
  assert.ok(plugin.__sessionUtilsLiveTest, 'client exposes its hidden live-state test surface')
  return { source, live: plugin.__sessionUtilsLiveTest, timers }
}

test('one EventSource is shared per Session and fans snapshots out to every subscriber', async () => {
  FakeEventSource.instances = []
  const { live } = await loadClient()
  const first = []
  const second = []
  const other = []
  const plain = (payload) => JSON.parse(JSON.stringify(payload))
  const offFirst = live.subscribeSessionLive('session/a b', (payload) => first.push(plain(payload)))
  assert.equal(FakeEventSource.instances.length, 1)
  assert.equal(FakeEventSource.instances[0].url, '/session-utils/api/events?session=session%2Fa%20b')
  assert.equal(live.liveSessionFeeds.size, 1)

  const offSecond = live.subscribeSessionLive('session/a b', (payload) => second.push(plain(payload)))
  const offOther = live.subscribeSessionLive('session-other', (payload) => other.push(plain(payload)))
  assert.equal(FakeEventSource.instances.length, 2, 'same Session reuses its feed; another Session gets one')
  assert.equal(FakeEventSource.instances[1].url, '/session-utils/api/events?session=session-other')

  const source = FakeEventSource.instances[0]
  const snapshot = { ok: true, sessionId: 'session/a b', paused: true, held: 1 }
  source.emit('state', { data: JSON.stringify(snapshot) })
  assert.deepEqual(first, [snapshot])
  assert.deepEqual(second, [snapshot])
  assert.deepEqual(other, [], 'other Sessions do not receive this snapshot')

  // Malformed or non-object payloads are ignored without disturbing the last state.
  source.emit('state', { data: '{broken' })
  source.emit('state', { data: 'null' })
  assert.equal(first.length, 1)
  const late = []
  const offLate = live.subscribeSessionLive('session/a b', (payload) => late.push(plain(payload)))
  assert.deepEqual(late, [snapshot], 'a late subscriber receives the latest snapshot immediately')
  assert.equal(FakeEventSource.instances.length, 2)

  offFirst()
  offFirst()
  assert.equal(source.closed, false, 'remaining subscribers keep the feed open')
  source.emit('state', { data: JSON.stringify({ ...snapshot, held: 2 }) })
  assert.deepEqual(first, [snapshot])
  assert.equal(second.length, 2)
  assert.equal(late.length, 2)

  offSecond()
  offLate()
  assert.equal(source.closed, true, 'disposing the last subscriber closes the EventSource')
  assert.equal(live.liveSessionFeeds.has('session/a b'), false)
  source.emit('state', { data: JSON.stringify({ ...snapshot, held: 3 }) })
  assert.equal(second.length, 2, 'closed sources reach no listener')

  const fresh = []
  const offFresh = live.subscribeSessionLive('session/a b', (payload) => fresh.push(plain(payload)))
  assert.equal(FakeEventSource.instances.length, 3, 'a later subscriber opens a fresh EventSource')
  assert.deepEqual(fresh, [], 'no snapshot from the closed previous feed is replayed')
  offFresh()
  offOther()
  assert.equal(live.liveSessionFeeds.size, 0)
  assert.equal(FakeEventSource.instances[1].closed, true)
})

test('native reconnect is left alone; fatal EventSource errors retry with capped backoff and clean up', async () => {
  FakeEventSource.instances = []
  const timers = makeTimers()
  const { live } = await loadClient({ timers })
  const seen = []
  const off = live.subscribeSessionLive('session-a', (payload) => seen.push(JSON.parse(JSON.stringify(payload))))
  assert.equal(live.LIVE_RECONNECT_MIN_MS, 2000)
  assert.equal(live.LIVE_RECONNECT_MAX_MS, 30000)

  const first = FakeEventSource.instances[0]
  // CONNECTING: the browser's own EventSource retry is in charge, no timer.
  first.readyState = 0
  first.emit('error')
  assert.equal(timers.pending.size, 0)

  // CLOSED: fatal error; schedule one backoff timer and ignore duplicate errors.
  first.readyState = 2
  first.emit('error')
  first.emit('error')
  assert.deepEqual(timers.delays(), [2000])
  timers.fireFirst()
  assert.equal(first.closed, true)
  assert.equal(FakeEventSource.instances.length, 2)
  const second = FakeEventSource.instances[1]
  assert.equal(second.url, '/session-utils/api/events?session=session-a')

  // Consecutive fatal failures without a good open/state event double the delay.
  second.readyState = 2
  second.emit('error')
  assert.deepEqual(timers.delays(), [4000])
  timers.fireFirst()
  const third = FakeEventSource.instances[2]
  third.emit('open')
  third.readyState = 2
  third.emit('error')
  assert.deepEqual(timers.delays(), [2000], 'open resets the backoff')
  timers.fireFirst()
  const fourth = FakeEventSource.instances[3]
  fourth.emit('state', { data: JSON.stringify({ ok: true, sessionId: 'session-a', paused: true }) })
  assert.deepEqual(seen, [{ ok: true, sessionId: 'session-a', paused: true }])
  fourth.readyState = 2
  fourth.emit('error')
  assert.deepEqual(timers.delays(), [2000], 'a good snapshot resets the backoff')

  // A healthy event cancels a pending scheduled reconnect without reopening.
  fourth.emit('state', { data: JSON.stringify({ ok: true, sessionId: 'session-a', paused: false }) })
  assert.equal(timers.pending.size, 0)
  assert.equal(FakeEventSource.instances.length, 4)

  // Unsubscribing during backoff clears the timer and closes the source.
  fourth.readyState = 2
  fourth.emit('error')
  assert.equal(timers.pending.size, 1)
  off()
  assert.equal(timers.pending.size, 0)
  assert.equal(fourth.closed, true)
  assert.equal(live.liveSessionFeeds.size, 0)
})

test('both composer controls subscribe to pushed state and keep no polling loop', async () => {
  FakeEventSource.instances = []
  const { source } = await loadClient()
  assert.doesNotMatch(source, /PAUSE_POLL_MS|WAIT_POLL_MS/)
  assert.doesNotMatch(source, /PAUSE_STATE_URL|WAIT_STATE_URL/)
  assert.equal(source.includes('setInterval('), false, 'client installs no interval timer')

  const pauseStart = source.indexOf('function PauseSwitch(')
  const pauseEnd = source.indexOf('/* --- Continue / acquiesce', pauseStart)
  assert.ok(pauseStart > 0 && pauseEnd > pauseStart)
  const pause = source.slice(pauseStart, pauseEnd)
  assert.match(pause, /subscribeSessionLive\(sessionId,/)
  assert.doesNotMatch(pause, /apiGet\(|apiPost\([^P]|setInterval\(/)
  // Only the one-shot failure-label reset remains; there is no recursive tick.
  assert.equal((pause.match(/setTimeout\(/g) ?? []).length, 1)
  assert.match(pause, /setTimeout\(\(\) => setPhase\('idle'\), PAUSE_FAILURE_MS\)/)

  const waitStart = source.indexOf('function InterruptWaitButton(')
  const waitEnd = source.indexOf('/* --- Grand token total', waitStart)
  assert.ok(waitStart > 0 && waitEnd > waitStart)
  const wait = source.slice(waitStart, waitEnd)
  assert.match(wait, /subscribeSessionLive\(sessionId,/)
  assert.doesNotMatch(wait, /apiGet\(|setInterval\(/)
  // The two timeout uses are the one-shot error-label resets after failed POSTs.
  const resets = wait.match(/setTimeout\([^\n]+/g) ?? []
  assert.equal(resets.length, 2)
  for (const line of resets) assert.match(line, /setTimeout\(\(\) => setPhase\('idle'\), WAIT_FAILURE_MS\)/)
})

test('missing EventSource degrades to no feed without throwing or starting a polling fallback', async () => {
  const timers = makeTimers()
  const { live } = await loadClientWith({ EventSource: undefined, timers })
  const seen = []
  const off = live.subscribeSessionLive('session-a', (payload) => seen.push(payload))
  assert.equal(live.liveSessionFeeds.size, 1)
  assert.equal(live.liveSessionFeeds.get('session-a').source, null)
  assert.equal(timers.pending.size, 0)
  off()
  assert.equal(live.liveSessionFeeds.size, 0)
  assert.deepEqual(seen, [])
})
