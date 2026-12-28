/**
 * Streaming search-log tests: the batched zstd scanner must return exactly the
 * matches `collectChunks` + `findAll` would, stay correct across frame/batch
 * boundaries, and honour the match budget before touching later frames.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { scanLogFile } from '../search-log.js'
import { SEARCH_MODES, collectChunks, compilePattern, findAll } from '../search.js'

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

function expectedMatches(events, mode, pattern, maxMatches) {
  const regex = compilePattern(pattern, false)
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
