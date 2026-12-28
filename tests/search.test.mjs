import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SEARCH_MODES,
  collectChunks,
  compileLiteralPattern,
  compileMatcher,
  compilePattern,
  findAll,
  isSearchMode,
  iterateChunks,
  resolveSlice
} from '../search.js'

/** Events covering every bucket the tool maps. */
const EVENTS = [
  {
    type: 'user/message',
    seq: 1,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'please fix the build' }] }
  },
  {
    type: 'user/message',
    seq: 2,
    data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'cwd is D:\\work' }] }
  },
  {
    type: 'user/message',
    seq: 3,
    data: { source: { kind: 'agent-message', senderSessionId: 'session-x' }, content: [{ type: 'text', text: 'peer says hello' }] }
  },
  {
    type: 'assistant/message',
    seq: 4,
    data: {
      message: {
        content: [
          { type: 'reasoning', text: 'maybe the cache is stale' },
          { type: 'text', text: 'rebuilding now' },
          { type: 'tool-call', name: 'pwsh', arguments: '{"command":"pnpm build"}' }
        ]
      }
    }
  },
  { type: 'tool/call', seq: 5, data: { callId: 'c1', name: 'job_output', arguments: '{"job_id":"j1"}' } },
  { type: 'tool/result', seq: 6, data: { message: { content: [{ type: 'text', text: 'exit code 0' }] } } },
  { type: 'session/title', seq: 7, data: { title: 'Build repair session' } }
]

test('collectChunks covers every documented mode', () => {
  for (const mode of SEARCH_MODES) {
    assert.equal(isSearchMode(mode), true)
    assert.ok(Array.isArray(collectChunks(EVENTS, mode)), `${mode} must return chunks`)
  }
  assert.equal(isSearchMode('nope'), false)
  assert.throws(() => collectChunks(EVENTS, 'nope'), /Unknown search mode/)
})

test('title searches only session titles', () => {
  const texts = collectChunks(EVENTS, 'title').map((chunk) => chunk.text)
  assert.deepEqual(texts, ['Build repair session'])
})

test('context covers assistant text and tool results', () => {
  const texts = collectChunks(EVENTS, 'context').map((chunk) => chunk.text)
  assert.deepEqual(texts, ['rebuilding now', 'exit code 0'])
})

test('thinking covers only reasoning blocks', () => {
  const texts = collectChunks(EVENTS, 'thinking').map((chunk) => chunk.text)
  assert.deepEqual(texts, ['maybe the cache is stale'])
})

test('tool_calls covers tool call events and tool-use blocks', () => {
  const texts = collectChunks(EVENTS, 'tool_calls').map((chunk) => chunk.text)
  assert.deepEqual(texts, ['pwsh {"command":"pnpm build"}', 'job_output {"job_id":"j1"}'])
})

test('user_input, context_inject and non_user_input split user messages by source', () => {
  assert.deepEqual(collectChunks(EVENTS, 'user_input').map((chunk) => chunk.text), ['please fix the build'])
  assert.deepEqual(collectChunks(EVENTS, 'context_inject').map((chunk) => chunk.text), ['cwd is D:\\work'])
  assert.deepEqual(collectChunks(EVENTS, 'non_user_input').map((chunk) => chunk.text), ['peer says hello'])
})

test('session_log carries the event type and the raw data JSON', () => {
  const chunks = collectChunks(EVENTS, 'session_log')
  assert.equal(chunks.length, EVENTS.length)
  assert.match(chunks[0].text, /^user\/message \{/)
  assert.match(chunks[0].text, /please fix the build/)
  assert.equal(chunks[6].seq, 7)
})

test('findAll returns every match with a bounded snippet', () => {
  const regex = compilePattern('ll', false)
  const hits = findAll(regex, 'hello ' + 'x'.repeat(200) + ' hello')
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map((hit) => hit.match), ['ll', 'll'])
  assert.ok(hits[0].snippet.length < 160)
})

test('findAll survives zero-length matches', () => {
  const hits = findAll(compilePattern('a*', false), 'ba')
  assert.ok(hits.length >= 1)
  assert.equal(hits[0].index, 0)
})

test('compilePattern validates and honours case sensitivity', () => {
  assert.throws(() => compilePattern('', false), /non-empty regular expression/)
  assert.throws(() => compilePattern('([', false), /Invalid regular expression/)
  const insensitive = compilePattern('HELLO', false)
  assert.equal(insensitive.test('hello'), true)
  const sensitive = compilePattern('HELLO', true)
  assert.equal(sensitive.test('hello'), false)
})

test('compilePattern compiles one global expression reused per chunk', () => {
  const regex = compilePattern('a', false)
  assert.equal(regex.global, true, 'the compiled form is global')
  assert.equal(regex.ignoreCase, true)
  const first = findAll(regex, 'a-a')
  const second = findAll(regex, 'a-a')
  assert.deepEqual(second.map((hit) => hit.index), first.map((hit) => hit.index), 'lastIndex is reset per chunk')
  assert.equal(second.length, 2)
  assert.equal(compilePattern('a', true).ignoreCase, false)
})

test('resolveSlice implements inclusive, python-like windows', () => {
  assert.deepEqual(resolveSlice(2, 5), { start: 0, end: 1 }, 'a number takes the first N')
  assert.deepEqual(resolveSlice(0, 5), { start: 0, end: -1 }, 'zero takes nothing')
  assert.deepEqual(resolveSlice({ s: 0, e: -1 }, 5), { start: 0, end: 4 }, 'everything')
  assert.deepEqual(resolveSlice({}, 5), { start: 0, end: 4 }, 'empty object is everything')
  assert.deepEqual(resolveSlice({ s: 1 }, 5), { start: 1, end: 4 }, 'missing s starts at 0')
  assert.deepEqual(resolveSlice({ e: 2 }, 5), { start: 0, end: 2 }, 'missing e runs to the end')
  assert.deepEqual(resolveSlice({ s: -2 }, 5), { start: 3, end: 4 }, 'negative s counts from the end')
  assert.deepEqual(resolveSlice({ s: 0, e: -2 }, 5), { start: 0, end: 3 }, 'negative e is inclusive')
  assert.deepEqual(resolveSlice(10, 5), { start: 0, end: 4 }, 'an oversized N clamps')
  assert.deepEqual(resolveSlice({ s: 9 }, 5), { start: 5, end: 4 }, 'start past the end is empty')
  assert.deepEqual(resolveSlice(undefined, 0), { start: 0, end: -1 }, 'an empty result set')
})


test('findAll stops at the requested limit and restarts for the next chunk', () => {
  const regex = compilePattern('.', false)
  const limited = findAll(regex, 'abcdef', { limit: 3 })
  assert.deepEqual(limited.map((hit) => hit.index), [0, 1, 2])
  assert.deepEqual(findAll(regex, 'abcdef', { limit: 0 }), [])
  assert.equal(findAll(regex, 'abcdef').length, 6)
  assert.deepEqual(findAll(regex, 'xyz', { limit: 2 }).map((hit) => hit.index), [0, 1])
})

test('iterateChunks lazily yields the same chunks as collectChunks', () => {
  for (const mode of SEARCH_MODES) {
    assert.deepEqual([...iterateChunks(EVENTS, mode)], collectChunks(EVENTS, mode), mode)
  }
  assert.throws(() => iterateChunks(EVENTS, 'nope'), /Unknown search mode/)
})

test('iterateChunks stops projecting once the consumer breaks', () => {
  let laterReads = 0
  const events = [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'first answer' }] } } },
    {
      get type() {
        laterReads += 1
        throw new Error('a lazy consumer must not touch later events')
      }
    }
  ]
  const iterator = iterateChunks(events, 'context')
  assert.equal(iterator.next().value.text, 'first answer')
  iterator.return()
  assert.equal(laterReads, 0)
})

test('compileLiteralPattern matches metacharacters as ordinary text', () => {
  const literal = compileLiteralPattern('a.b', false)
  assert.deepEqual(findAll(literal, 'a.b axb A.B').map((hit) => hit.match), ['a.b', 'A.B'])
  const sensitive = compileLiteralPattern('a.b', true)
  assert.deepEqual(findAll(sensitive, 'a.b A.B').map((hit) => hit.match), ['a.b'])
  assert.equal(findAll(compileLiteralPattern('.*', false), 'x.*y').length, 1)
  assert.throws(() => compileLiteralPattern('', false), /non-empty search text/)
})

test('compileMatcher defaults to literal text and only compiles regex when asked', () => {
  const literal = compileMatcher('x.y')
  assert.equal(literal.regexMode, false)
  assert.deepEqual(literal.literal, { needle: 'x.y', caseSensitive: false })
  assert.deepEqual(findAll(literal.regex, 'x.y xzy').map((hit) => hit.match), ['x.y'])

  assert.doesNotThrow(() => compileMatcher('(['))
  const regex = compileMatcher('x.y', { regex: true })
  assert.equal(regex.regexMode, true)
  assert.equal(regex.literal, null)
  assert.deepEqual(findAll(regex.regex, 'x.y xzy').map((hit) => hit.match), ['x.y', 'xzy'])
  assert.throws(() => compileMatcher('([', { regex: true }), /Invalid regular expression/)
})
