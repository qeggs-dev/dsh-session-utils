/**
 * Contract tests for the Session provider registry.
 *
 * These pin namespace parsing, registration validation and the capability
 * report a provider receives, without any Harness or provider backend.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  LOCAL_NAMESPACE,
  PROVIDER_OPERATIONS,
  CALLER_SESSION_ALIAS,
  createSessionProviderRegistry,
  expandCallerSessionRefs,
  splitNamespacedRef
} from '../providers.js'

test('splitNamespacedRef defaults to the local namespace', () => {
  assert.deepEqual(splitNamespacedRef('session-a'), { namespace: 'local', ref: 'session-a' })
  assert.deepEqual(splitNamespacedRef('local:session-a/b'), { namespace: 'local', ref: 'session-a/b' })
  assert.deepEqual(splitNamespacedRef('Remote:abc'), { namespace: 'remote', ref: 'abc' })
  assert.deepEqual(splitNamespacedRef(''), { namespace: 'local', ref: '' })
  assert.deepEqual(splitNamespacedRef(undefined), { namespace: 'local', ref: '' })
})

test('register validates the namespace and reports capabilities', () => {
  const registry = createSessionProviderRegistry()
  const provider = {
    async resolve(ref) {
      return { sessionId: ref }
    },
    async info() {
      return {}
    },
    async send() {
      return {}
    }
  }
  const report = registry.register('demo', provider, { title: 'Demo backend' })
  assert.deepEqual(report, {
    namespace: 'demo',
    title: 'Demo backend',
    capabilities: ['info', 'send']
  })
  assert.deepEqual(registry.namespaces(), ['demo'])
  assert.equal(registry.get('DEMO').title, 'Demo backend')
  assert.equal(registry.has('demo'), true)
  assert.equal(registry.has('other'), false)
})

test('register rejects malformed input and duplicate namespaces', () => {
  const registry = createSessionProviderRegistry()
  assert.throws(() => registry.register('1demo', { resolve() {} }), /lowercase letters/)
  assert.throws(() => registry.register('demo space', { resolve() {} }), /lowercase letters/)
  assert.throws(() => registry.register('', { resolve() {} }), /lowercase letters/)
  assert.throws(() => registry.register('demo', null), /must be an object/)
  assert.throws(() => registry.register('demo', {}), /must implement resolve/)
  registry.register('Demo', { resolve() {} })
  assert.deepEqual(registry.namespaces(), ['demo'])
  assert.throws(() => registry.register('demo', { resolve() {} }), /already registered/)
  assert.equal(registry.unregister('DEMO'), true)
  assert.equal(registry.unregister('demo'), false)
})

test('list exposes metadata without the backend object', () => {
  const registry = createSessionProviderRegistry()
  registry.register('demo', { resolve() {}, wait() {} })
  const listed = registry.list()
  assert.equal(listed.length, 1)
  assert.equal('provider' in listed[0], false)
  assert.deepEqual(listed[0].capabilities, ['wait'])
  assert.equal(LOCAL_NAMESPACE, 'local')
  assert.ok(PROVIDER_OPERATIONS.includes('cancelWait'))
  assert.ok(PROVIDER_OPERATIONS.includes('subagents'))
  for (const operation of ['remove', 'reorder', 'ungroup', 'history', 'state', 'projections', 'queue', 'queueUpdate', 'commandList', 'commandRun', 'attachment']) {
    assert.ok(PROVIDER_OPERATIONS.includes(operation), 'new provider operation: ' + operation)
  }
})

test('a duplicate registration fails without replacing the first provider', () => {
  const registry = createSessionProviderRegistry()
  const first = { async resolve(ref) { return { sessionId: ref } } }
  registry.register('demo', first, { title: 'First backend' })

  const second = { async resolve(ref) { return { sessionId: ref } } }
  assert.throws(() => registry.register('demo', second, { title: 'Second backend' }), /already registered.*"First backend"/)
  // Case differences do not create a second entry.
  assert.throws(() => registry.register('Demo', second), /already registered/)
  assert.equal(registry.get('demo').provider, first)
  assert.equal(registry.get('demo').title, 'First backend')
  assert.deepEqual(registry.namespaces(), ['demo'])

  // The same rule protects the built-in local namespace.
  const local = { async resolve(ref) { return { sessionId: ref } } }
  registry.register('local', local, { title: 'This machine' })
  assert.throws(() => registry.register('local', second), /already registered/)
  assert.equal(registry.get('local').provider, local)
  assert.equal(registry.get('local').title, 'This machine')
})

test('expandCallerSessionRefs expands only the exact local:self alias', () => {
  assert.equal(CALLER_SESSION_ALIAS, 'local:self')
  const original = { session_id: 'local:self', text: 'hello', description: 'test' }
  const expanded = expandCallerSessionRefs(original, 'session-self')
  assert.deepEqual(expanded, { session_id: 'session-self', text: 'hello', description: 'test' })
  assert.equal(original.session_id, 'local:self', 'the caller input object is not mutated')
  assert.deepEqual(expandCallerSessionRefs({ session_id: '  local:self  ' }, 'session-self'), { session_id: 'session-self' })
  assert.deepEqual(expandCallerSessionRefs({ parent_session_id: 'local:self', text: 'child' }, 'session-self'), { parent_session_id: 'session-self', text: 'child' })
  const both = { session_id: 'local:self', parent_session_id: 'local:self' }
  assert.deepEqual(expandCallerSessionRefs(both, 'session-self'), { session_id: 'session-self', parent_session_id: 'session-self' })
  assert.equal(both.session_id, 'local:self')
  for (const value of ['self', 'local:seself', 'local:self/child', 'remote:self', 'local:session-a', 'local:SELF', 'local:selfx']) {
    const input = { session_id: value }
    assert.equal(expandCallerSessionRefs(input, 'session-self'), input, value + ' is not the alias')
  }
  const unchanged = { session_id: 'session-a' }
  assert.equal(expandCallerSessionRefs(unchanged, 'session-self'), unchanged)
  assert.deepEqual(expandCallerSessionRefs({ session_id: 'local:self' }, ''), { session_id: 'local:self' })
  assert.deepEqual(expandCallerSessionRefs({ session_id: 'local:self' }, undefined), { session_id: 'local:self' })
  assert.equal(expandCallerSessionRefs(null, 'session-self'), null)
  assert.deepEqual(expandCallerSessionRefs(['local:self'], 'session-self'), ['local:self'])
})
