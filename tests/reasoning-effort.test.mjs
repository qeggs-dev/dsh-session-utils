/**
 * Pure reasoning-effort rules: argument normalization, catalogue folding and
 * enum validation. No Host, Agent or profile is involved.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  effortState,
  nextEffortSelection,
  normalizeRequestedEffort,
  validateRequestedEffort
} from '../reasoning-effort.js'

const INFO = {
  reasoning: {
    efforts: [
      { id: 'off', name: 'Off' },
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max', description: 'Hardest tasks.' }
    ],
    defaultEffort: 'high'
  }
}

test('normalizeRequestedEffort treats omission as a read and trims supplied ids', () => {
  assert.equal(normalizeRequestedEffort(undefined), undefined)
  assert.equal(normalizeRequestedEffort(null), undefined)
  assert.equal(normalizeRequestedEffort('  low  '), 'low')
  assert.throws(() => normalizeRequestedEffort(3), /effort must be a string.*omit it to read/)
  assert.throws(() => normalizeRequestedEffort('   '), /effort must not be empty.*omit it to read/)
  assert.throws(() => normalizeRequestedEffort('lo\nw'), /control characters/)
})

test('effortState reports the explicit choice first, then the model default', () => {
  const selected = effortState({ provider: 'p', model: 'm', reasoningEffort: 'low' }, INFO)
  assert.equal(selected.currentEffort, 'low')
  assert.equal(selected.source, 'selected')
  assert.equal(selected.defaultEffort, 'high')
  assert.equal(selected.reasoningSupported, true)
  assert.equal(selected.supported.length, 4)
  assert.equal(selected.supported.find((entry) => entry.id === 'low').current, true)
  assert.equal(selected.supported.filter((entry) => entry.current).length, 1)
  assert.equal(selected.supported.find((entry) => entry.id === 'max').description, 'Hardest tasks.')

  const byDefault = effortState({ provider: 'p', model: 'm' }, INFO)
  assert.equal(byDefault.currentEffort, 'high')
  assert.equal(byDefault.source, 'default')
  assert.equal(byDefault.supported.find((entry) => entry.id === 'high').current, true)
})

test('a model without reasoning metadata is readable as unsupported with a null effort', () => {
  const state = effortState({ provider: 'p', model: 'plain' }, { id: 'plain' })
  assert.equal(state.currentEffort, null)
  assert.equal(state.source, 'none')
  assert.equal(state.defaultEffort, null)
  assert.equal(state.reasoningSupported, false)
  assert.deepEqual(state.supported, [])
  assert.throws(() => validateRequestedEffort(state, 'high'), /"p\/plain" does not support reasoning effort/)
})

test('validateRequestedEffort accepts only advertised ids and lists every supported value on rejection', () => {
  const state = effortState({ provider: 'p', model: 'm' }, INFO)
  assert.equal(validateRequestedEffort(state, 'max').id, 'max')
  assert.throws(() => validateRequestedEffort(state, 'ultra'), (error) => {
    assert.match(error.message, /unsupported reasoning effort "ultra" for model "p\/m"/)
    for (const id of ['off', 'low', 'high', 'max']) assert.ok(error.message.includes(id), id)
    return true
  })
  assert.throws(() => validateRequestedEffort(state, 'HIGH'), /supported values: off, low, high, max/)
})

test('nextEffortSelection keeps the target route and replaces only the effort', () => {
  assert.deepEqual(nextEffortSelection({ provider: 'p', model: 'm', reasoningEffort: 'low' }, 'max'), {
    provider: 'p', model: 'm', reasoningEffort: 'max'
  })
  assert.deepEqual(nextEffortSelection({ provider: 'p', model: 'm' }, 'off'), {
    provider: 'p', model: 'm', reasoningEffort: 'off'
  })
})
