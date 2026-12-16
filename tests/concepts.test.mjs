/**
 * Contract tests for the concept docs exposed as runtime skills and by
 * session_utils_docs. No Harness or profile is involved.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { CONCEPT_SKILLS, INITIAL_PROMPT, conceptSkillIndex } from '../concepts.js'

test('concept skills are separate, uniquely named, and ready for runtime registration', () => {
  assert.ok(Array.isArray(CONCEPT_SKILLS))
  assert.ok(CONCEPT_SKILLS.length >= 3)
  const names = new Set()
  for (const skill of CONCEPT_SKILLS) {
    assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    assert.equal(names.has(skill.name), false, skill.name + ' must be unique')
    names.add(skill.name)
    assert.ok(typeof skill.description === 'string' && skill.description.length > 0)
    assert.ok(typeof skill.content === 'string' && skill.content.length > 100)
    if (skill.whenToUse !== undefined) assert.equal(typeof skill.whenToUse, 'string')
  }
  assert.ok(names.has('session-utils-references'))
  assert.ok(names.has('session-utils-subagents'))
})

test('concept docs cover the caller, parent, sibling, and readable-name reference model', () => {
  assert.equal(typeof INITIAL_PROMPT, 'string')
  assert.ok(INITIAL_PROMPT.includes('local:parent'))
  assert.ok(INITIAL_PROMPT.includes('session_utils_docs'))
  const references = CONCEPT_SKILLS.find((skill) => skill.name === 'session-utils-references')
  for (const term of ['local:self', 'local:parent', 'local:parent/<sibling>', 'lead', 'top-level Session', 'readable']) {
    assert.ok(references.content.includes(term), 'references skill should describe ' + term)
  }
  const subagents = CONCEPT_SKILLS.find((skill) => skill.name === 'session-utils-subagents')
  for (const term of ['session_subagent_list', 'local:parent', 'local:parent/<sibling>', 'readable']) {
    assert.ok(subagents.content.includes(term), 'subagents skill should describe ' + term)
  }
})

test('the docs index exposes routing metadata only and never the full bodies', () => {
  const index = conceptSkillIndex()
  assert.equal(index.length, CONCEPT_SKILLS.length)
  assert.deepEqual(index.map((entry) => entry.name), CONCEPT_SKILLS.map((skill) => skill.name))
  for (let position = 0; position < index.length; position += 1) {
    const entry = index[position]
    const skill = CONCEPT_SKILLS[position]
    assert.equal(entry.description, skill.description)
    assert.equal(entry.whenToUse, skill.whenToUse)
    assert.equal('content' in entry, false)
  }
})
