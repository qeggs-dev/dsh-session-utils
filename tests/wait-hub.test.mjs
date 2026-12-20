/**
 * Contract tests for the wait hub and its two official adapters.
 *
 * These pin the registry semantics (`register`, `active`, `cancel`), the cancel
 * selector rules and the result shape a Host splices into `session_cancel_wait`,
 * plus the injected `jobs.wait` / `wait_agent` adapters. Everything runs against
 * fake providers, a fake jobs registry and fake Agents — no Cordis, no Host.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { attachAgentWaitProvider, attachJobProvider, createWaitHub } from '../wait-hub.js'

/**
 * Build a provider whose cancel records what it was asked to end.
 * @param kind - provider kind.
 * @param entries - entries the provider lists.
 * @param matches - ids that cancel reports as actually ended.
 * @returns the provider plus the cancel-call log.
 */
function makeProvider(kind, entries, matches = (id) => entries.some((entry) => entry.id === id)) {
  const calls = []
  return {
    calls,
    provider: {
      kind,
      list: () => entries,
      cancel: (id, reason) => {
        calls.push({ id, reason })
        return matches(id, reason)
      }
    }
  }
}

test('register validates the provider contract and rejects a duplicate kind', () => {
  const hub = createWaitHub()
  const good = { kind: 'demo', list: () => [], cancel: () => true }

  assert.throws(() => hub.register(null), {
    name: 'TypeError',
    message: 'waitControl.register: provider must be an object'
  })
  assert.throws(() => hub.register('demo'), /provider must be an object/)
  assert.throws(() => hub.register({ kind: '' }), /provider.kind must be a non-empty string/)
  assert.throws(() => hub.register({ kind: 'demo', list: 1, cancel() {} }), /provider.list must be a function/)
  assert.throws(() => hub.register({ kind: 'demo', list() {}, cancel: 'no' }), /provider.cancel must be a function/)

  hub.register(good)
  assert.throws(() => hub.register({ kind: 'demo', list() {}, cancel() {} }), /kind "demo" is already registered/)
  assert.deepEqual(hub.providers, ['demo'])
  assert.equal(hub.agentWaitHooked, false)
})

test('the unsubscribe function only removes its own provider', () => {
  const hub = createWaitHub()
  const first = { kind: 'demo', list: () => [{ id: 'a' }], cancel: () => true }
  const second = { kind: 'demo', list: () => [{ id: 'b' }], cancel: () => true }

  const stopFirst = hub.register(first)
  stopFirst()
  assert.deepEqual(hub.providers, [])

  hub.register(second)
  // A stale disposer must not remove the replacement.
  stopFirst()
  assert.deepEqual(hub.providers, ['demo'])
  assert.deepEqual(hub.active(), [{ id: 'b', kind: 'demo' }])
})

test('active tags every entry with its kind and skips broken providers', () => {
  const hub = createWaitHub()
  hub.register({ kind: 'demo', list: () => [{ id: 'a', sessionId: 's1' }], cancel: () => false })
  hub.register({ kind: 'job', list: () => [{ id: 'b', jobId: 'j1' }], cancel: () => false })
  hub.register({ kind: 'broken', list: () => { throw new Error('nope') }, cancel: () => false })
  hub.register({ kind: 'weird', list: () => 'not an array', cancel: () => false })
  hub.register({ kind: 'nullish', list: () => [null, 42, { id: 'c' }], cancel: () => false })

  assert.deepEqual(hub.active(), [
    { id: 'a', sessionId: 's1', kind: 'demo' },
    { id: 'b', jobId: 'j1', kind: 'job' },
    { id: 'c', kind: 'nullish' }
  ])
})

test('cancel ends one wait by id and reports the matched entry', () => {
  const hub = createWaitHub()
  const demo = makeProvider('demo', [
    { id: 'w1', sessionId: 's1' },
    { id: 'w2', sessionId: 's1' }
  ], (id) => id === 'w1')
  hub.register(demo.provider)

  const result = hub.cancel({ id: 'w1' }, 'stop now')
  assert.deepEqual(demo.calls, [{ id: 'w1', reason: 'stop now' }])
  assert.deepEqual(result, {
    cancelled: true,
    cancelledCount: 1,
    waits: [{ id: 'w1', sessionId: 's1', kind: 'demo' }]
  })
  assert.deepEqual(Object.keys(result).sort(), ['cancelled', 'cancelledCount', 'waits'])
})

test('cancel matches jobId, sessionId and all without touching other waits', () => {
  const hub = createWaitHub()
  const demo = makeProvider('demo', [
    { id: 'w1', jobId: 'job-1', sessionId: 's1' },
    { id: 'w2', jobId: 'job-2', sessionId: 's2' },
    { id: 'w3', sessionId: 's3' }
  ])
  hub.register(demo.provider)

  const byJob = hub.cancel({ jobId: 'job-2' }, 'job')
  assert.equal(byJob.cancelledCount, 1)
  assert.deepEqual(byJob.waits.map((wait) => wait.id), ['w2'])

  const bySession = hub.cancel({ sessionId: 's3' }, 'session')
  assert.equal(bySession.cancelledCount, 1)
  assert.deepEqual(bySession.waits.map((wait) => wait.id), ['w3'])

  const all = hub.cancel({ all: true }, 'everything')
  assert.equal(all.cancelled, true)
  assert.equal(all.cancelledCount, 3)
  assert.deepEqual(all.waits.map((wait) => wait.id), ['w1', 'w2', 'w3'])
})

test('a kind selector limits cancellation to one provider', () => {
  const hub = createWaitHub()
  const job = makeProvider('job', [{ id: 'j1' }, { id: 'j2' }])
  const sleep = makeProvider('sleep', [{ id: 's1' }])
  hub.register(job.provider)
  hub.register(sleep.provider)

  const result = hub.cancel({ all: true, kind: 'sleep' }, 'only sleeps')
  assert.equal(result.cancelled, true)
  assert.equal(result.cancelledCount, 1)
  assert.deepEqual(result.waits, [{ id: 's1', kind: 'sleep' }])
  assert.deepEqual(job.calls, [])
  assert.deepEqual(sleep.calls, [{ id: 's1', reason: 'only sleeps' }])
})

test('cancel reports a false result when nothing matches', () => {
  const hub = createWaitHub()
  hub.register({ kind: 'demo', list: () => [{ id: 'w1', sessionId: 's1' }], cancel: () => true })
  const empty = { cancelled: false, cancelledCount: 0, waits: [] }

  assert.deepEqual(hub.cancel({ id: 'missing' }, 'x'), empty)
  assert.deepEqual(hub.cancel(null), empty)
  assert.deepEqual(hub.cancel({}), empty)
  assert.deepEqual(hub.cancel({ unknownField: 'x' }), empty)
  assert.deepEqual(hub.cancel({ id: 'w1', kind: 'sleep' }), empty)
  // The provider was never asked to cancel anything.
  assert.equal(hub.active().length, 1)
})

test('cancel normalizes the reason and never counts a refused cancellation', () => {
  const hub = createWaitHub()
  const reasons = []
  hub.register({
    kind: 'demo',
    list: () => [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }],
    cancel: (id, reason) => {
      reasons.push(reason)
      if (id === 'w1') return true
      if (id === 'w2') throw new Error('broken provider')
      return undefined
    }
  })

  // w1 ends, w2 throws, w3 refuses: one cancellation counted, all three matched.
  const all = hub.cancel({ all: true }, '  spaced  ')
  assert.equal(all.cancelledCount, 1)
  assert.equal(all.waits.length, 3)

  assert.equal(hub.cancel({ id: 'w2' }).cancelledCount, 0)
  assert.equal(hub.cancel({ id: 'w3' }).cancelledCount, 0)
  // A blank reason falls back to the default; an Error contributes its message.
  assert.equal(hub.cancel({ id: 'w1' }, new Error('plugin unloading')).cancelledCount, 1)

  assert.deepEqual(reasons, [
    'spaced', 'spaced', 'spaced',
    'interrupted by the user',
    'interrupted by the user',
    'plugin unloading'
  ])
})

// ── official adapter: jobs.wait ────────────────────────────────────────────

test('the job adapter publishes waits and turns a hub cancellation into an early return', async () => {
  const hub = createWaitHub()
  const jobs = {
    async wait(id, timeoutMs, caller, signal) {
      return new Promise((resolve, reject) => {
        signal?.addEventListener?.('abort', () => reject(new Error('job wait aborted')), { once: true })
      })
    },
    get(id, caller) {
      return { id, status: 'running', caller }
    }
  }
  const originalWait = jobs.wait
  const detach = attachJobProvider({ jobs }, hub)

  assert.equal(typeof detach, 'function')
  assert.deepEqual(hub.providers, ['job'])
  assert.deepEqual(hub.active(), [])

  const parked = jobs.wait('job-1', 60_000, 'session-a')
  const active = hub.active()
  assert.equal(active.length, 1)
  assert.equal(active[0].kind, 'job')
  assert.equal(active[0].jobId, 'job-1')
  assert.equal(active[0].sessionId, 'session-a')
  assert.equal(active[0].requestedMs, 60_000)
  assert.equal(typeof active[0].elapsedMs, 'number')

  const result = hub.cancel({ jobId: 'job-1' }, 'stop it')
  assert.equal(result.cancelled, true)
  assert.equal(result.cancelledCount, 1)
  assert.deepEqual(result.waits.map((wait) => wait.id), [active[0].id])
  assert.deepEqual(await parked, { id: 'job-1', status: 'running', caller: 'session-a' })
  assert.deepEqual(hub.active(), [])

  detach()
  assert.equal(jobs.wait, originalWait)
  assert.deepEqual(hub.providers, [])
})

test('detaching the job adapter releases a parked job wait', async () => {
  const hub = createWaitHub()
  let aborted = false
  const jobs = {
    async wait(id, timeoutMs, caller, signal) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          reject(new Error('job wait aborted'))
        }, { once: true })
      })
    },
    get(id) {
      return { id, status: 'running' }
    }
  }
  const detach = attachJobProvider({ jobs }, hub)
  const parked = jobs.wait('job-1', 1000, 'session-a')

  detach()
  assert.deepEqual(await parked, { id: 'job-1', status: 'running' })
  assert.equal(aborted, true)
  assert.deepEqual(hub.active(), [])
})

test("the job adapter rethrows the caller's own abort", async () => {
  const hub = createWaitHub()
  const jobs = {
    async wait(id, timeoutMs, caller, signal) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('caller aborted')), { once: true })
      })
    },
    get() {
      throw new Error('jobs.get must not be reached')
    }
  }
  const detach = attachJobProvider({ jobs }, hub)
  const controller = new AbortController()
  const parked = jobs.wait('job-1', 10_000, 'session-a', controller.signal)
  controller.abort()

  await assert.rejects(parked, /caller aborted/)
  // The wait record is gone either way.
  assert.deepEqual(hub.active(), [])
  detach()
})

test('the job adapter passes an unrelated wait failure through', async () => {
  const hub = createWaitHub()
  const jobs = {
    async wait() {
      throw new Error('boom')
    },
    get() {
      return {}
    }
  }
  const detach = attachJobProvider({ jobs }, hub)
  await assert.rejects(jobs.wait('job-1', 10, 'session-a'), /boom/)
  detach()
})

test('the job adapter skips a missing or misshapen jobs service', () => {
  const hub = createWaitHub()

  const detachMissing = attachJobProvider({}, hub)
  assert.equal(typeof detachMissing, 'function')
  assert.deepEqual(hub.providers, [])
  detachMissing()

  const jobs = { get() {} }
  const detachShape = attachJobProvider({ jobs }, hub)
  assert.deepEqual(hub.providers, [])
  assert.equal('wait' in jobs, false)
  detachShape()

  // A non-object context is skipped too, without throwing.
  const detachNull = attachJobProvider(null, hub)
  assert.equal(typeof detachNull, 'function')
  detachNull()
  assert.deepEqual(hub.providers, [])
})

test('the job adapter uses ctx.inject when the context exposes it', () => {
  const hub = createWaitHub()
  const jobs = {
    async wait() {
      return { id: 'job-1' }
    },
    get() {
      return { id: 'job-1' }
    }
  }
  const originalWait = jobs.wait
  const injected = []
  const ctx = {
    inject(deps, callback) {
      injected.push([...deps])
      callback({ jobs, effect: (execute) => execute(), logger: { warn() {} } })
      return {
        dispose() {
          injected.push('fiber-disposed')
        }
      }
    }
  }

  const detach = attachJobProvider(ctx, hub)
  assert.deepEqual(injected[0], ['jobs'])
  assert.notEqual(jobs.wait, originalWait)
  assert.deepEqual(hub.providers, ['job'])

  detach()
  assert.equal(jobs.wait, originalWait)
  assert.equal(injected.includes('fiber-disposed'), true)
  assert.deepEqual(hub.providers, [])
})

// ── official adapter: wait_agent ───────────────────────────────────────────

/**
 * Build a fake `wait_agent` definition whose calls park until resolved.
 * @returns the definition and the parked calls.
 */
function makeAgentDefinition() {
  const pending = []
  const definition = {
    execute: async function originalWaitAgent(args, exec) {
      return new Promise((resolve) => {
        pending.push({ args, exec, resolve })
      })
    }
  }
  return { definition, pending }
}

/**
 * Build a fake Host context for the agent adapter.
 * @param definition - the definition `ctx.tools.get('wait_agent', agent)` returns.
 * @param agents - Agents that already exist.
 * @returns the context and the recorded event listeners.
 */
function makeAgentCtx(definition, agents = []) {
  const listeners = []
  const ctx = {
    tools: {
      get(name, agent) {
        return name === 'wait_agent' && agent !== undefined ? definition : undefined
      }
    },
    agents: { list: () => [...agents] },
    on(name, listener) {
      listeners.push([name, listener])
      return () => {
        listeners.length = 0
      }
    },
    effect(execute) {
      return execute()
    }
  }
  return { ctx, listeners }
}

/**
 * Build a fake Agent that records the notes injected into it.
 * @param id - Session id.
 * @returns the Agent.
 */
function makeAgent(id) {
  return {
    id,
    injected: [],
    inject(entry) {
      this.injected.push(entry)
      return true
    }
  }
}

test('the agent adapter hooks wait_agent per Agent and ends it by injecting input', async () => {
  const hub = createWaitHub()
  const { definition, pending } = makeAgentDefinition()
  const originalExecute = definition.execute
  const agent = makeAgent('session-a')
  const { ctx, listeners } = makeAgentCtx(definition)
  const detach = attachAgentWaitProvider(ctx, hub)

  assert.deepEqual(hub.providers, ['agent-wait'])
  assert.equal(hub.agentWaitHooked, false)
  assert.deepEqual(listeners.map(([name]) => name), ['agent/created'])

  // Without a hooked definition there is nothing to interrupt.
  assert.equal(hub.cancel({ all: true }).cancelledCount, 0)

  listeners[0][1]({ agent })
  assert.equal(hub.agentWaitHooked, true)
  assert.notEqual(definition.execute, originalExecute)

  const parked = definition.execute({ timeout_ms: 5000 }, { agent })
  const active = hub.active()
  assert.equal(active.length, 1)
  assert.equal(active[0].kind, 'agent-wait')
  assert.equal(active[0].sessionId, 'session-a')
  assert.equal(active[0].requestedMs, 5000)

  const result = hub.cancel({ sessionId: 'session-a' }, 'user pressed stop')
  assert.equal(result.cancelled, true)
  assert.equal(result.cancelledCount, 1)
  assert.deepEqual(result.waits.map((wait) => wait.id), [active[0].id])

  assert.equal(agent.injected.length, 1)
  const note = agent.injected[0]
  assert.equal(note.role, 'user')
  assert.equal(note.source.kind, 'cordis-host-runner')
  assert.match(note.content[0].text, /<wait_interrupted>/)
  assert.match(note.content[0].text, /user pressed stop/)

  // The tool owns the wait; the injected note is what wakes it.
  pending[0].resolve({ produced: true })
  assert.deepEqual(await parked, { produced: true })
  assert.deepEqual(hub.active(), [])

  detach()
  assert.equal(definition.execute, originalExecute)
  assert.equal(hub.agentWaitHooked, false)
  assert.deepEqual(hub.providers, [])
})

test('the agent adapter hooks Agents that already exist', () => {
  const hub = createWaitHub()
  const { definition } = makeAgentDefinition()
  const originalExecute = definition.execute
  const agent = makeAgent('session-a')
  const { ctx } = makeAgentCtx(definition, [agent])

  const detach = attachAgentWaitProvider(ctx, hub)
  assert.equal(hub.agentWaitHooked, true)
  assert.notEqual(definition.execute, originalExecute)

  detach()
  assert.equal(definition.execute, originalExecute)
  assert.equal(hub.agentWaitHooked, false)
})

test('one wait_agent definition is wrapped once for several Agents', () => {
  const hub = createWaitHub()
  const { definition } = makeAgentDefinition()
  const originalExecute = definition.execute
  const first = makeAgent('session-a')
  const second = makeAgent('session-b')
  const { ctx, listeners } = makeAgentCtx(definition, [first])
  const detach = attachAgentWaitProvider(ctx, hub)

  const patched = definition.execute
  assert.notEqual(patched, originalExecute)
  listeners[0][1]({ agent: second })
  assert.equal(definition.execute, patched)

  detach()
  assert.equal(definition.execute, originalExecute)
})

test('the agent adapter skips a context without the tools service', () => {
  const hub = createWaitHub()

  const detachMissing = attachAgentWaitProvider({}, hub)
  assert.equal(typeof detachMissing, 'function')
  assert.deepEqual(hub.providers, [])
  assert.equal(hub.agentWaitHooked, false)
  detachMissing()

  // A tools service without `get` is skipped too.
  const detachShape = attachAgentWaitProvider({ tools: {} }, hub)
  assert.deepEqual(hub.providers, [])
  detachShape()

  const detachNull = attachAgentWaitProvider(null, hub)
  assert.equal(typeof detachNull, 'function')
  detachNull()
})

test('the agent adapter uses ctx.inject when the context exposes it', () => {
  const hub = createWaitHub()
  const { definition } = makeAgentDefinition()
  const originalExecute = definition.execute
  const agent = makeAgent('session-a')
  const injected = []
  const ctx = {
    inject(deps, callback) {
      injected.push([...deps])
      callback({
        tools: { get: (name, target) => (name === 'wait_agent' && target !== undefined ? definition : undefined) },
        agents: { list: () => [agent] },
        on: () => () => {},
        effect: (execute) => execute(),
        logger: { warn() {} }
      })
      return { dispose() {} }
    }
  }

  const detach = attachAgentWaitProvider(ctx, hub)
  assert.deepEqual(injected[0], ['tools'])
  assert.equal(hub.agentWaitHooked, true)
  assert.notEqual(definition.execute, originalExecute)

  detach()
  assert.equal(definition.execute, originalExecute)
  assert.equal(hub.agentWaitHooked, false)
})

test('background detaches matching waits and falls back to cancel', () => {
  const hub = createWaitHub()
  const detached = []
  hub.register({
    kind: 'session-wait',
    list: () => [{ id: 'w1', sessionId: 's1' }],
    cancel: () => { throw new Error('must not cancel when background exists') },
    background: (id, reason) => { detached.push({ id, reason }); return true }
  })
  const fallbackCalls = []
  hub.register({
    kind: 'job',
    list: () => [{ id: 'j1', sessionId: 's1', jobId: 'bg-1' }],
    cancel: (id, reason) => { fallbackCalls.push({ id, reason }); return true }
  })
  const outcome = hub.background({ sessionId: 's1' }, '  move  ')
  assert.equal(outcome.backgrounded, true)
  assert.equal(outcome.backgroundedCount, 2)
  assert.equal(outcome.waits.length, 2)
  assert.deepEqual(detached, [{ id: 'w1', reason: 'move' }])
  assert.deepEqual(fallbackCalls, [{ id: 'j1', reason: 'move' }])
  assert.deepEqual(hub.background({ id: 'missing' }, 'x'), { backgrounded: false, backgroundedCount: 0, waits: [] })
})

test('subscribe reports provider registration, cancel/background and unregister', () => {
  const hub = createWaitHub()
  let events = 0
  const off = hub.subscribe(() => { events += 1 })
  hub.subscribe(() => { throw new Error('broken observer') })
  const active = [{ id: 'w1', sessionId: 'session-a' }]
  const unregister = hub.register({
    kind: 'demo',
    list: () => active,
    cancel: () => true,
    background: () => false
  })
  assert.equal(events, 1)
  hub.cancel({ id: 'w1' }, 'stop')
  assert.equal(events, 2)
  hub.background({ id: 'w1' }, 'later')
  assert.equal(events, 3)
  unregister()
  assert.equal(events, 4)
  unregister()
  assert.equal(events, 4, 'unregistering twice is a no-op')
  off()
  hub.register({ kind: 'quiet', list: () => [], cancel: () => false })
  assert.equal(events, 4, 'unsubscribed observers hear nothing')
})

test('job adapter wait records announce entering and leaving the hub', async () => {
  const hub = createWaitHub()
  const events = []
  hub.subscribe(() => events.push(hub.active().length))
  const jobs = {
    async wait(id, timeoutMs, caller, signal) {
      return new Promise((resolve, reject) => {
        signal?.addEventListener?.('abort', () => reject(new Error('job wait aborted')), { once: true })
      })
    },
    get(id) {
      return { id, status: 'running' }
    }
  }
  const detach = attachJobProvider({ jobs }, hub)
  const parked = jobs.wait('job-1', 60_000, 'session-a')
  assert.deepEqual(events, [0, 1], 'registration then wait entry')
  hub.cancel({ jobId: 'job-1' }, 'stop it')
  await parked
  assert.equal(events.at(-1), 0, 'the settled wait leaves the hub')
  detach()
  assert.equal(events.at(-1), 0)
})

test('provider.subscribe hooks feed the hub and are disposed with the registration', () => {
  const hub = createWaitHub()
  const events = []
  let onChange
  let disposed = 0
  hub.subscribe(() => events.push(hub.active().map((entry) => entry.id)))
  assert.equal(typeof hub.onChange, 'function', 'the original change-hook API stays available')
  const records = []
  const unregister = hub.register({
    kind: 'sleep',
    list: () => records,
    cancel: () => true,
    subscribe(callback) {
      onChange = callback
      return () => {
        disposed += 1
        onChange = undefined
      }
    }
  })
  assert.equal(events.length, 1)
  records.push({ id: 'sleep-1', sessionId: 'session-a' })
  onChange()
  assert.deepEqual(events.at(-1), ['sleep-1'])
  unregister()
  assert.equal(disposed, 1)
  assert.equal(onChange, undefined)
  assert.deepEqual(events.at(-1), [])
  unregister()
  assert.equal(disposed, 1, 'double unregister disposes once')

  // A provider whose subscribe hook throws still registers and lists on demand.
  const other = createWaitHub()
  other.register({ kind: 'broken-signal', list: () => [], cancel: () => true, subscribe() { throw new Error('no signal') } })
  assert.deepEqual(other.providers, ['broken-signal'])
})
