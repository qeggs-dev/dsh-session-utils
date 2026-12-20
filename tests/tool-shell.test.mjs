/**
 * Unit tests for the generic tool shell.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { createToolShell } from '../tool-shell.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeShell(overrides = {}) {
  const delivered = []
  const shell = createToolShell({
    isEnabled: () => true,
    deliver: async (sessionId, text) => { delivered.push({ sessionId, text }) },
    ...overrides
  })
  return { shell, delivered }
}

test('an unbackgrounded call passes its real result through', async () => {
  const { shell } = makeShell()
  const result = await shell.run({ agent: { session: { id: 'session-a' } }, callId: 'c1', name: 'demo' }, async () => ({ content: [] }))
  assert.deepEqual(result, { content: [] })
  assert.equal(shell.activeOf('session-a'), undefined)
})

test('requesting background returns a synthetic result and delivers the real one later', async () => {
  const { shell, delivered } = makeShell()
  const body = deferred()
  const running = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'c1', name: 'session_wait' }, () => body.promise)
  await new Promise((resolve) => setTimeout(resolve, 10))
  const active = shell.activeOf('session-a')
  assert.equal(active.toolName, 'session_wait')
  const asked = shell.requestBackground('session-a')
  assert.equal(asked.found, true)
  const result = await running
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Moved to background as bg-/)
  assert.equal(result.error.info.code, 'TOOL_BACKGROUNDED')
  assert.equal(shell.activeOf('session-a'), undefined)
  body.resolve({ content: [{ type: 'text', text: 'the eventual answer' }] })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].sessionId, 'session-a')
  assert.match(delivered[0].text, /session_wait finished/)
  assert.match(delivered[0].text, /the eventual answer/)
})

test('a failed detached body is delivered as a failure message', async () => {
  const { shell, delivered } = makeShell()
  const body = deferred()
  const running = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'c2', name: 'demo' }, () => body.promise)
  await new Promise((resolve) => setTimeout(resolve, 10))
  shell.requestBackground('session-a')
  await running
  body.reject(new Error('boom'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].text, /failed: boom/)
})

test('the shell is transparent when disabled', async () => {
  const { shell } = makeShell({ isEnabled: () => false })
  const result = await shell.run({ agent: { session: { id: 'session-a' } }, callId: 'c3', name: 'demo' }, async () => ({ content: [] }))
  assert.deepEqual(result, { content: [] })
  assert.equal(shell.activeOf('session-a'), undefined)
})

test('requesting background without an active call reports not found', () => {
  const { shell } = makeShell()
  assert.deepEqual(shell.requestBackground('session-a'), { found: false })
  assert.equal(shell.activeOf('session-a'), undefined)
})

test('two calls on the same Session background the latest and report it', async () => {
  const { shell } = makeShell()
  const first = deferred()
  const second = deferred()
  const runA = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'a', name: 'one' }, () => first.promise)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const runB = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'b', name: 'two' }, () => second.promise)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const asked = shell.requestBackground('session-a')
  assert.equal(asked.call.toolName, 'two')
  await runB
  first.resolve({ content: [] })
  await runA
  assert.deepEqual(await shell.run({ agent: { session: { id: 'session-a' } }, callId: 'c', name: 'three' }, async () => ({ content: [] })), { content: [] })
})

test('PTC-style nested calls background the outer root call, not the inner tool', async () => {
  const { shell } = makeShell()
  const outer = deferred()
  const inner = deferred()
  const runOuter = shell.run({ agent: { session: { id: 's-ptc' } }, callId: 'outer', name: 'run_code' }, () => outer.promise)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const runInner = shell.run({ agent: { session: { id: 's-ptc' } }, callId: 'inner', name: 'sleep', parent: { callId: 'outer' } }, () => inner.promise)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const asked = shell.requestBackground('s-ptc')
  assert.equal(asked.call.callId, 'outer')
  await runOuter
  inner.resolve({ content: [] })
  await runInner
})

test('subscribe announces active calls entering and leaving, and unsubscribes', async () => {
  const { shell } = makeShell()
  const seen = []
  const off = shell.subscribe(() => seen.push(shell.listActive('session-a').map((entry) => entry.callId)))
  // A throwing observer must not alter the tool result.
  shell.subscribe(() => { throw new Error('broken observer') })

  const body = deferred()
  const pending = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'a', name: 'demo' }, () => body.promise)
  assert.deepEqual(seen, [['a']])
  body.resolve({ content: [{ type: 'text', text: 'ok' }] })
  assert.deepEqual(await pending, { content: [{ type: 'text', text: 'ok' }] })
  assert.deepEqual(seen.at(-1), [])

  const detached = deferred()
  const running = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'b', name: 'demo' }, () => detached.promise)
  assert.equal(shell.requestBackground('session-a').found, true)
  await running
  assert.deepEqual(seen.at(-1), [], 'a detached call leaves the active set')
  detached.resolve({ content: [] })

  // Disabled calls are transparent and do not announce an active entry.
  const count = seen.length
  const disabled = makeShell({ isEnabled: () => false })
  let disabledEvents = 0
  disabled.shell.subscribe(() => { disabledEvents += 1 })
  await disabled.shell.run({ agent: { session: { id: 'session-a' } }, callId: 'c', name: 'demo' }, async () => ({ content: [] }))
  assert.equal(disabledEvents, 0)
  assert.equal(seen.length, count)

  off()
  const later = deferred()
  const quiet = shell.run({ agent: { session: { id: 'session-a' } }, callId: 'd', name: 'demo' }, () => later.promise)
  later.resolve({ content: [] })
  await quiet
  assert.equal(seen.length, count, 'unsubscribed observers hear nothing after setup change')
})
