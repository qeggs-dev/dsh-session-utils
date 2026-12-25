/** Pure rules for the generic session_model tool. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { copyModelSelection, normalizeModelRequest, planModelSelection, sameModelSelection } from '../model-settings.js'

function info(defaultEffort = 'high') {
  return { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], ...(defaultEffort === undefined ? {} : { defaultEffort }) } }
}

test('an absent setting item means get; present items are trimmed and null clears effort', () => {
  assert.deepEqual(normalizeModelRequest({}), { mode: 'get', fields: [] })
  assert.deepEqual(normalizeModelRequest(null), { mode: 'get', fields: [] })
  assert.deepEqual(normalizeModelRequest({ provider: undefined, model: undefined, reasoning_effort: undefined }), { mode: 'get', fields: [] })
  assert.deepEqual(normalizeModelRequest({ provider: ' other-provider ', model: ' pro ', reasoning_effort: ' max ', workspace_id: 'ws' }), {
    mode: 'set', fields: ['provider', 'model', 'reasoning_effort'], provider: 'other-provider', model: 'pro', reasoningEffort: 'max'
  })
  assert.deepEqual(normalizeModelRequest({ reasoning_effort: null }), { mode: 'set', fields: ['reasoning_effort'], reasoningEffort: null })
})

test('malformed provider, model, or effort values are rejected before any selection plan', () => {
  assert.throws(() => normalizeModelRequest({ provider: 3 }), /provider must be a string/)
  assert.throws(() => normalizeModelRequest({ model: '   ' }), /model must not be empty/)
  assert.throws(() => normalizeModelRequest({ model: 'bad\nmodel' }), /model must not contain control characters/)
  assert.throws(() => normalizeModelRequest({ reasoning_effort: '' }), /reasoning_effort must not be empty/)
  assert.throws(() => normalizeModelRequest({ reasoning_effort: 5 }), /reasoning_effort must be a string/)
  assert.throws(() => normalizeModelRequest({ reasoning_effort: null, provider: null }), /provider must be a string/)
})

test('same-route effort set matches the old tool: already effective default is a no-op', () => {
  const current = { provider: 'p', model: 'm' }
  const noop = planModelSelection(current, normalizeModelRequest({ reasoning_effort: 'high' }), info())
  assert.equal(noop.changed, false)
  assert.equal(noop.routeChanged, false)
  assert.deepEqual(noop.selection, current)
  const raised = planModelSelection(current, normalizeModelRequest({ reasoning_effort: 'max' }), info())
  assert.equal(raised.changed, true)
  assert.deepEqual(raised.selection, { provider: 'p', model: 'm', reasoningEffort: 'max' })
  const selected = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const pinnedDefault = planModelSelection(selected, normalizeModelRequest({ reasoning_effort: 'high' }), info())
  assert.equal(pinnedDefault.changed, true)
  assert.deepEqual(pinnedDefault.selection, { provider: 'p', model: 'm', reasoningEffort: 'high' })
})

test('null explicitly clears an effort override while the same route is kept', () => {
  const selected = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const cleared = planModelSelection(selected, normalizeModelRequest({ reasoning_effort: null }), info())
  assert.equal(cleared.changed, true)
  assert.deepEqual(cleared.selection, { provider: 'p', model: 'm' })
  const alreadyDefault = planModelSelection({ provider: 'p', model: 'm' }, normalizeModelRequest({ reasoning_effort: null }), info())
  assert.equal(alreadyDefault.changed, false)
})

test('route fields are a partial patch; changing the route clears an unspecified effort override', () => {
  const selected = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const same = planModelSelection(selected, normalizeModelRequest({ provider: 'p', model: 'm' }), info())
  assert.equal(same.changed, false)
  assert.deepEqual(same.selection, selected)
  const switchProvider = planModelSelection(selected, normalizeModelRequest({ provider: 'q' }), info())
  assert.equal(switchProvider.changed, true)
  assert.equal(switchProvider.routeChanged, true)
  assert.deepEqual(switchProvider.selection, { provider: 'q', model: 'm' })
  const switchModel = planModelSelection(selected, normalizeModelRequest({ model: 'next' }), info())
  assert.deepEqual(switchModel.selection, { provider: 'p', model: 'next' })
  const switchBoth = planModelSelection(selected, normalizeModelRequest({ provider: 'q', model: 'next', reasoning_effort: 'max' }), info())
  assert.deepEqual(switchBoth.selection, { provider: 'q', model: 'next', reasoningEffort: 'max' })
})

test('an explicitly requested effort on a new route is validated against the new model', () => {
  const current = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  assert.throws(() => planModelSelection(current, normalizeModelRequest({ provider: 'q', model: 'plain', reasoning_effort: 'max' }), { id: 'plain' }), /does not support reasoning effort/)
  assert.throws(() => planModelSelection(current, normalizeModelRequest({ model: 'next', reasoning_effort: 'ultra' }), info()), /unsupported reasoning effort "ultra"/)
  assert.deepEqual(planModelSelection(current, normalizeModelRequest({ model: 'next', reasoning_effort: 'max' }), info()).selection, {
    provider: 'p', model: 'next', reasoningEffort: 'max'
  })
})

test('copies and equality compare the complete durable selection only', () => {
  const current = { provider: 'p', model: 'm', reasoningEffort: 'low', extra: 'drop' }
  assert.deepEqual(copyModelSelection(current), { provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.equal(sameModelSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm', reasoningEffort: undefined }), true)
  assert.equal(sameModelSelection({ provider: 'p', model: 'm', reasoningEffort: 'high' }, { provider: 'p', model: 'm' }), false)
})
