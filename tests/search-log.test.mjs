/**
 * Streaming search-log tests: the batched zstd scanner must return exactly the
 * matches `collectChunks` + `findAll` would, stay correct across frame/batch
 * boundaries, and honour the match budget before touching later frames.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { buildLogIndex } from '../search-index.js'
import { createLiteralLinePrefilter, scanLogFile } from '../search-log.js'
import { SEARCH_MODES, collectChunks, compileMatcher, compilePattern, findAll } from '../search.js'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const line = (event) => JSON.stringify(event) + '\n'
const frame = (text) => zstdCompressSync(Buffer.from(text, 'utf8'))

function writeFrames(directory, name, frames) {
  const path = join(directory, name + '.jsonl.zstd')
  writeFileSync(path, Buffer.concat(frames))
  return path
}

const EVENTS = [
  { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'needle in human input' }] } },
  { type: 'user/message', seq: 2, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'needle in injected context' }] } },
  { type: 'user/message', seq: 3, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'needle from peer' }] } },
  {
    type: 'assistant/message',
    seq: 4,
    data: {
      message: {
        content: [
          { type: 'reasoning', text: 'needle in thoughts' },
          { type: 'text', text: 'needle in answer' },
          { type: 'tool-call', name: 'needle_tool', arguments: '{"q":"needle"}' }
        ]
      }
    }
  },
  { type: 'tool/call', seq: 5, data: { callId: 'c1', name: 'needle_call', arguments: '{"x":"needle"}' } },
  { type: 'tool/result', seq: 6, data: { message: { content: [{ type: 'text', text: 'needle in tool result' }] } } },
  { type: 'session/title', seq: 7, data: { title: 'Old needle title' } },
  { type: 'session/title', seq: 8, data: { title: 'Final title without keyword' } }
]

function expectedMatches(events, mode, pattern, maxMatches, options = {}) {
  const regex = options.regex === true
    ? compilePattern(pattern, false)
    : compileMatcher(pattern, { regex: false, caseSensitive: options.caseSensitive === true }).regex
  const output = []
  for (const chunk of collectChunks(events, mode)) {
    if (output.length >= maxMatches) break
    for (const hit of findAll(regex, chunk.text, { limit: maxMatches - output.length })) {
      if (output.length >= maxMatches) break
      output.push({
        ...(chunk.seq === undefined ? {} : { seq: chunk.seq }),
        type: chunk.type,
        ...(chunk.role === undefined ? {} : { role: chunk.role }),
        match: hit.match,
        snippet: hit.snippet
      })
    }
  }
  return output
}

test('scanLogFile returns the same matches as collectChunks and findAll for every mode', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  try {
    // Mix one event per frame and a frame holding two events.
    const frames = [frame(line(EVENTS[0]) + line(EVENTS[1]))]
    for (const event of EVENTS.slice(2)) frames.push(frame(line(event)))
    const path = writeFrames(directory, 'all-modes', frames)
    for (const mode of SEARCH_MODES) {
      for (const pattern of ['needle', 'title']) {
        for (const maxMatches of [1, 3, 100]) {
          const result = scanLogFile(path, { mode, pattern, caseSensitive: false, maxMatches })
          assert.equal(result.aborted, false)
          assert.equal(result.title, 'Final title without keyword', 'the newest title is returned regardless of mode')
          assert.deepEqual(
            JSON.parse(JSON.stringify(result.matches)),
            expectedMatches(EVENTS, mode, pattern, maxMatches),
            `${mode} / ${pattern} / ${maxMatches}`
          )
          assert.equal(result.count, result.matches.length)
          assert.ok(result.count <= maxMatches)
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('scanLogFile carries an unterminated JSONL line across a batch boundary', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  try {
    const filler = []
    for (let seq = 0; seq < 2047; seq += 1) {
      filler.push(frame(line({
        type: 'user/message',
        seq,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'filler ' + seq }] }
      })))
    }
    const target = JSON.stringify({
      type: 'user/message',
      seq: 2048,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'needleCrossBatch in a split line' }] }
    })
    const title = JSON.stringify({ type: 'session/title', seq: 2049, data: { title: 'Late title' } })
    const cut = Math.floor(target.length / 2)
    // 2047 filler frames + first half = the 2048-frame first batch; the second
    // batch starts with the remainder of the same JSONL line.
    const frames = [
      ...filler,
      frame(target.slice(0, cut)),
      frame(target.slice(cut) + '\n' + title + '\n')
    ]
    const path = writeFrames(directory, 'split-line', frames)
    const result = scanLogFile(path, { mode: 'user_input', pattern: 'needleCrossBatch', maxMatches: 10 })
    assert.equal(result.aborted, false)
    assert.equal(result.count, 1)
    assert.equal(result.matches[0].seq, 2048)
    assert.equal(result.matches[0].type, 'user/message')
    assert.equal(result.title, 'Late title', 'the title frame after the split line is parsed too')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('scanLogFile stops at its match budget before a later corrupt frame', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  try {
    const valid = [
      frame(line({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'needle one' }] } })),
      frame(line({ type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'needle two' }] } }))
    ]
    const corrupt = Buffer.concat([ZSTD_MAGIC, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])])
    const path = join(directory, 'corrupt-tail.jsonl.zstd')
    writeFileSync(path, Buffer.concat([...valid, corrupt]))

    const capped = scanLogFile(path, { mode: 'user_input', pattern: 'needle', maxMatches: 1 })
    assert.equal(capped.count, 1)
    assert.equal(capped.matches.length, 1)
    assert.equal(capped.matches[0].seq, 1)

    assert.throws(() => scanLogFile(path, { mode: 'user_input', pattern: 'needle', maxMatches: 10 }))
    const stopped = scanLogFile(path, { mode: 'user_input', pattern: 'needle', maxMatches: 10, shouldStop: () => true })
    assert.deepEqual(stopped, { count: 0, matches: [], aborted: true })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('scanLogFile throws for a missing log path', () => {
  assert.throws(() => scanLogFile(join(tmpdir(), 'dsh-search-log-missing-' + process.pid + '.zstd'), {
    mode: 'title',
    pattern: 'x',
    maxMatches: 1
  }), /ENOENT/)
})

test('scanLogFile applies the regex switch and literal matching default', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  try {
    const events = [
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'literal a.b marker' }] } },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'regex axb marker' }] } },
      { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'meta a.*b marker' }] } }
    ]
    const path = writeFrames(directory, 'literal', events.map((event) => frame(line(event))))

    const literalDot = scanLogFile(path, { mode: 'user_input', pattern: 'a.b', maxMatches: 10 })
    assert.deepEqual(JSON.parse(JSON.stringify(literalDot.matches)), expectedMatches(events, 'user_input', 'a.b', 10))
    assert.equal(literalDot.count, 1)

    const regexDot = scanLogFile(path, { mode: 'user_input', pattern: 'a.b', regex: true, maxMatches: 10 })
    assert.deepEqual(JSON.parse(JSON.stringify(regexDot.matches)), expectedMatches(events, 'user_input', 'a.b', 10, { regex: true }))
    assert.equal(regexDot.count, 2)

    const literalStar = scanLogFile(path, { mode: 'user_input', pattern: 'a.*b', maxMatches: 10 })
    assert.equal(literalStar.count, 1, 'literal mode does not treat .* as a wildcard')
    assert.equal(literalStar.matches[0].match, 'a.*b')

    const regexStar = scanLogFile(path, { mode: 'user_input', pattern: 'a.*b', regex: true, maxMatches: 10 })
    assert.ok(regexStar.count >= 3)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('literal prefilter preserves escaped characters, phrases and cross-field matches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  try {
    const events = [
      { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'say "hello" and path C:\\temp\nnext line' }] } } },
      { type: 'tool/call', seq: 2, data: { callId: 'c1', name: 'demo', arguments: 'alpha beta' } },
      { type: 'custom/event', seq: 3, data: { value: 1 } }
    ]
    const path = writeFrames(directory, 'tricky', events.map((event) => frame(line(event))))
    const cases = [
      ['context', '"hello"'],
      ['context', 'C:\\temp'],
      ['context', 'say "hello" and path'],
      ['tool_calls', 'demo alpha beta'],
      ['session_log', 'custom/event {'],
      ['session_log', '"value":1'],
      ['context', 'HELLO']
    ]
    for (const [mode, pattern] of cases) {
      const result = scanLogFile(path, { mode, pattern, maxMatches: 20 })
      assert.deepEqual(
        JSON.parse(JSON.stringify(result.matches)),
        expectedMatches(events, mode, pattern, 20),
        mode + ' / ' + pattern
      )
    }
    assert.equal(createLiteralLinePrefilter('context', 'say "hello"', false), null)
    assert.equal(createLiteralLinePrefilter('context', 'line\nnext', false), null)
    assert.equal(createLiteralLinePrefilter('tool_calls', 'demo alpha', false), null)
    assert.equal(createLiteralLinePrefilter('session_log', 'custom/event {', false), null)
    assert.notEqual(createLiteralLinePrefilter('context', 'hello world', false), null)
    assert.notEqual(createLiteralLinePrefilter('tool_calls', 'demo', false), null)
    assert.notEqual(createLiteralLinePrefilter('session_log', 'custom/event', false), null)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('literal raw-line prefilter skips JSON.parse for non-matching lines', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  const originalParse = JSON.parse
  try {
    const events = [{ type: 'session/title', seq: 0, data: { title: 'Prefilter title' } }]
    for (let seq = 1; seq <= 20; seq += 1) {
      events.push({ type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text: 'ordinary padding line ' + seq }] } } })
    }
    const path = writeFrames(directory, 'prefilter', events.map((event) => frame(line(event))))
    let parses = 0
    JSON.parse = (...args) => {
      if (typeof args[0] === 'string' && args[0].includes('"seq"')) parses += 1
      return originalParse(...args)
    }
    const literal = scanLogFile(path, { mode: 'context', pattern: 'zzzNoMatch', maxMatches: 5 })
    const literalParses = parses
    assert.equal(literal.count, 0)
    assert.equal(literalParses, 1, 'only the session/title line is parsed; non-matching assistant lines are skipped')

    parses = 0
    const regex = scanLogFile(path, { mode: 'context', pattern: 'zzzNoMatch', regex: true, maxMatches: 5 })
    assert.equal(regex.count, 0)
    assert.equal(parses, events.length, 'regex mode parses every type-matching line because the pattern is arbitrary')
  } finally {
    JSON.parse = originalParse
    rmSync(directory, { recursive: true, force: true })
  }
})

test('scanLogFile uses index candidate blocks and falls back on abort or index failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-log-'))
  try {
    const events = [{ type: 'session/title', seq: 0, data: { title: 'Indexed title' } }]
    for (let seq = 1; seq <= 30; seq += 1) {
      events.push({
        type: 'assistant/message',
        seq,
        data: { message: { content: [{ type: 'text', text: 'ordinary indexed padding ' + seq }] } }
      })
    }
    const frames = events.map((event) => frame(line(event)))
    // Split one message line across two frames to exercise line carries.
    const splitEvent = { type: 'user/message', seq: 31, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'needleAcrossIndexedFrames' }] } }
    const splitLine = line(splitEvent)
    const cut = Math.floor(splitLine.length / 2)
    frames.push(frame(splitLine.slice(0, cut)), frame(splitLine.slice(cut)))
    const path = writeFrames(directory, 'indexed', frames)
    const indexDir = join(directory, 'index')
    buildLogIndex(path, { indexDir, blockBytes: 128 })

    const request = { mode: 'context', pattern: 'zzzNoMatch', maxMatches: 5 }
    const raw = scanLogFile(path, request)
    const originalParse = JSON.parse
    let parses = 0
    JSON.parse = (...args) => {
      if (typeof args[0] === 'string' && args[0].includes('"seq"')) parses += 1
      return originalParse(...args)
    }
    let indexed
    let indexedParses
    try {
      indexed = scanLogFile(path, { ...request, indexDir, indexBuild: 'never', indexMinBytes: 0 })
      indexedParses = parses
    } finally {
      JSON.parse = originalParse
    }
    assert.deepEqual(JSON.parse(JSON.stringify(indexed)), JSON.parse(JSON.stringify(raw)))
    assert.equal(indexed.count, 0)
    assert.equal(indexed.title, 'Indexed title')
    assert.equal(indexedParses, 0, 'a literal miss with no candidate blocks parses nothing')

    const cross = { mode: 'user_input', pattern: 'needleAcrossIndexedFrames', maxMatches: 10 }
    assert.deepEqual(
      JSON.parse(JSON.stringify(scanLogFile(path, { ...cross, indexDir, indexBuild: 'never', indexMinBytes: 0 }))),
      JSON.parse(JSON.stringify(scanLogFile(path, cross)))
    )

    const stopped = scanLogFile(path, { mode: 'user_input', pattern: 'needle', maxMatches: 10, indexDir, indexBuild: 'never', indexMinBytes: 0, shouldStop: () => true })
    assert.deepEqual(stopped, { count: 0, matches: [], aborted: true })

    // Corrupt index in never mode silently falls back to the raw scan.
    writeFileSync(join(indexDir, readdirSync(indexDir)[0]), Buffer.from('broken'))
    const corrupt = scanLogFile(path, { ...cross, indexDir, indexBuild: 'never', indexMinBytes: 0 })
    assert.deepEqual(JSON.parse(JSON.stringify(corrupt)), JSON.parse(JSON.stringify(scanLogFile(path, cross))))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
