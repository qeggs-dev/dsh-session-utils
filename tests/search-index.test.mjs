/**
 * Lightweight session-search query index tests: build/read/validate, exact
 * parity with the original scanner across modes/case/regex/budgets and
 * cross-frame lines, incremental append + tail reindex, stale/corrupt
 * detection, cache pruning, and the background builder worker.
 */

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { scanLogFile } from '../search-log.js'
import { SEARCH_MODES, compileMatcher } from '../search.js'
import {
  awaitBackgroundIndexBuilds,
  buildLogIndex,
  checkIndexFreshness,
  indexFilePath,
  readIndexFile,
  requestBackgroundIndexBuild,
  selectCandidateBlocks
} from '../search-index.js'

const line = (event) => JSON.stringify(event) + '\n'
const z = (text) => zstdCompressSync(Buffer.from(text, 'utf8'))
const plain = (value) => JSON.parse(JSON.stringify(value))

const EVENTS = [
  { type: 'session/title', seq: 0, data: { title: 'Old needle title' } },
  { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'needle in human 搜索 工作区 ſ Σ µ É σ ς' }] } },
  { type: 'user/message', seq: 2, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'needle in injected context' }] } },
  { type: 'user/message', seq: 3, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'needle from peer' }] } },
  {
    type: 'assistant/message',
    seq: 4,
    data: {
      message: {
        content: [
          { type: 'reasoning', text: 'needle in thoughts' },
          { type: 'text', text: 'needle in answer É' },
          { type: 'tool-call', name: 'needle_tool', arguments: '{"q":"needle"}' }
        ]
      }
    }
  },
  { type: 'tool/call', seq: 5, data: { callId: 'c1', name: 'needle_call', arguments: '{"x":"needle"}' } },
  { type: 'tool/result', seq: 6, data: { message: { content: [{ type: 'text', text: 'needle in tool result' }] } } },
  { type: 'session/title', seq: 7, data: { title: 'Final title without keyword' } }
]

function makeFrames() {
  const lines = EVENTS.map(line)
  const split = lines[4]
  const cut = Math.floor(split.length / 2)
  return [
    z(lines[0] + lines[1]),
    z(lines[2] + lines[3]),
    z(split.slice(0, cut)),
    z(split.slice(cut) + lines[5] + lines[6] + lines[7])
  ]
}

test('indexed scans match raw scans for every mode, regex/case switch, budget and Unicode folding', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-index-'))
  try {
    const logPath = join(directory, 'all.jsonl.zstd')
    const indexDir = join(directory, 'index')
    writeFileSync(logPath, Buffer.concat(makeFrames()))
    const built = buildLogIndex(logPath, { indexDir, blockBytes: 64, maxCacheBytes: 1024 * 1024 })
    assert.equal(built.status, 'built')
    assert.ok(built.blockCount > 1, 'small block target forces multiple blocks and cross-block lines')
    const loaded = readIndexFile(logPath, indexDir)
    assert.equal(loaded.ok, true)
    assert.equal(checkIndexFreshness(logPath, loaded.index), 'fresh')
    assert.equal(loaded.index.header.covered, statSync(logPath).size)
    assert.deepEqual(plain(loaded.index.header.titles), [[0, 'Old needle title'], [loaded.index.blockCount - 1, 'Final title without keyword']])

    const patterns = ['needle', 'NEEDLE', '搜索', 'title', 'é', 'σ', 'µ', 'ſ', 'zzzNoMatch', 'answer needle', 'tool_calls']
    for (const mode of SEARCH_MODES) {
      for (const pattern of patterns) {
        for (const regex of [false, true]) {
          for (const caseSensitive of [false, true]) {
            for (const maxMatches of [1, 3, 100]) {
              const request = { mode, pattern, regex, caseSensitive, maxMatches }
              const raw = scanLogFile(logPath, request)
              const indexed = scanLogFile(logPath, { ...request, indexDir, indexBuild: 'never', indexMinBytes: 0 })
              assert.deepEqual(plain(indexed), plain(raw), JSON.stringify(request))
            }
          }
        }
      }
    }
    // The index is actually selective: a rare literal only selects title/context
    // blocks that pass the mode mask + bloom, and regex mode uses only the mask.
    const rare = selectCandidateBlocks(loaded.index, 'title', compileMatcher('zzzNoMatch', { regex: false }))
    assert.ok(rare.length < loaded.index.blockCount)
    const regexCandidates = selectCandidateBlocks(loaded.index, 'title', compileMatcher('Old.*title', { regex: true }))
    assert.ok(regexCandidates.length >= 1 && regexCandidates.length <= loaded.index.blockCount)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('index incrementally appends frames and reindexes an unterminated tail line', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-index-'))
  try {
    const logPath = join(directory, 'append.jsonl.zstd')
    const indexDir = join(directory, 'index')
    const first = { type: 'session/title', seq: 0, data: { title: 'First title' } }
    const second = { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'initial needle line' }] } }
    writeFileSync(logPath, Buffer.concat([z(line(first)), z(line(second))]))
    assert.equal(buildLogIndex(logPath, { indexDir, blockBytes: 96 }).status, 'built')
    const before = readIndexFile(logPath, indexDir).index
    assert.equal(before.header.covered, statSync(logPath).size)

    const third = { type: 'session/title', seq: 2, data: { title: 'Appended title' } }
    const fourth = { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'appended needle two' }] } }
    appendFileSync(logPath, Buffer.concat([z(line(third)), z(line(fourth))]))
    const updated = buildLogIndex(logPath, { indexDir, blockBytes: 96 })
    assert.equal(updated.status, 'updated')
    assert.equal(updated.covered, statSync(logPath).size)
    const after = readIndexFile(logPath, indexDir).index
    assert.equal(after.header.covered, statSync(logPath).size)
    assert.equal(checkIndexFreshness(logPath, after), 'fresh')
    const request = { mode: 'user_input', pattern: 'needle', maxMatches: 10 }
    const raw = scanLogFile(logPath, request)
    const indexed = scanLogFile(logPath, { ...request, indexDir, indexBuild: 'never', indexMinBytes: 0 })
    assert.deepEqual(plain(indexed), plain(raw))
    assert.equal(indexed.title, 'Appended title')
    assert.equal(indexed.count, 2)

    // Now build an index from a log whose last JSONL line is unterminated,
    // append the rest of that line plus a new event, and verify the tail was
    // re-indexed incrementally with the same results as a raw scan.
    const tailPath = join(directory, 'tail.jsonl.zstd')
    const title = { type: 'session/title', seq: 10, data: { title: 'Tail title' } }
    const fullLine = JSON.stringify({ type: 'user/message', seq: 11, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'split needle line' }] } }) + '\n'
    const cut = Math.floor(fullLine.length / 2)
    writeFileSync(tailPath, z(line(title) + fullLine.slice(0, cut)))
    const partial = buildLogIndex(tailPath, { indexDir, blockBytes: 80 })
    assert.equal(partial.status, 'built')
    const partialIndex = readIndexFile(tailPath, indexDir).index
    assert.equal(partialIndex.header.endsWithNewline, false)
    assert.equal(partialIndex.header.blocks > 0, true)
    const partialRaw = scanLogFile(tailPath, { mode: 'user_input', pattern: 'needle', maxMatches: 10 })
    const partialIndexed = scanLogFile(tailPath, { mode: 'user_input', pattern: 'needle', maxMatches: 10, indexDir, indexBuild: 'never', indexMinBytes: 0 })
    assert.deepEqual(plain(partialIndexed), plain(partialRaw))

    const extra = { type: 'user/message', seq: 12, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'after tail needle' }] } }
    appendFileSync(tailPath, z(fullLine.slice(cut) + line(extra)))
    const tailUpdate = buildLogIndex(tailPath, { indexDir, blockBytes: 80 })
    assert.equal(tailUpdate.status, 'updated')
    const tailRaw = scanLogFile(tailPath, { mode: 'user_input', pattern: 'needle', maxMatches: 10 })
    const tailIndexed = scanLogFile(tailPath, { mode: 'user_input', pattern: 'needle', maxMatches: 10, indexDir, indexBuild: 'never', indexMinBytes: 0 })
    assert.deepEqual(plain(tailIndexed), plain(tailRaw))
    assert.equal(tailIndexed.count, 2)
    assert.equal(readIndexFile(tailPath, indexDir).index.header.endsWithNewline, true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rewrite and truncation rebuild; corrupt or unwritable index falls back to raw scanning', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-index-'))
  try {
    const logPath = join(directory, 'rewrite.jsonl.zstd')
    const indexDir = join(directory, 'index')
    const oldEvents = [
      { type: 'session/title', seq: 0, data: { title: 'Old title' } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'old needle content' }] } }
    ]
    writeFileSync(logPath, Buffer.concat(oldEvents.map((event) => z(line(event)))))
    buildLogIndex(logPath, { indexDir, blockBytes: 96 })
    assert.equal(checkIndexFreshness(logPath, readIndexFile(logPath, indexDir).index), 'fresh')

    // Same path, different content and size: probes/size invalidate the index.
    const newEvents = [
      { type: 'session/title', seq: 0, data: { title: 'New title' } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'rewritten content with newTarget' }] } }
    ]
    writeFileSync(logPath, Buffer.concat(newEvents.map((event) => z(line(event)))))
    assert.equal(checkIndexFreshness(logPath, readIndexFile(logPath, indexDir).index), 'stale')
    const request = { mode: 'user_input', pattern: 'newTarget', maxMatches: 10 }
    const raw = scanLogFile(logPath, request)
    const rebuilt = scanLogFile(logPath, { ...request, indexDir, indexBuild: 'sync', indexMinBytes: 0 })
    assert.deepEqual(plain(rebuilt), plain(raw))
    assert.equal(rebuilt.count, 1)
    const fresh = readIndexFile(logPath, indexDir)
    assert.equal(fresh.ok, true)
    assert.equal(fresh.index.header.covered, statSync(logPath).size)
    assert.equal(checkIndexFreshness(logPath, fresh.index), 'fresh')

    // Corrupt the sidecar: read-only mode falls back to raw; sync mode repairs.
    writeFileSync(indexFilePath(indexDir, logPath), Buffer.from('not an index'))
    const corruptRead = scanLogFile(logPath, { ...request, indexDir, indexBuild: 'never', indexMinBytes: 0 })
    assert.deepEqual(plain(corruptRead), plain(raw))
    const repaired = scanLogFile(logPath, { ...request, indexDir, indexBuild: 'sync', indexMinBytes: 0 })
    assert.deepEqual(plain(repaired), plain(raw))
    assert.equal(readIndexFile(logPath, indexDir).ok, true)

    // Truncation invalidates and rebuilds against the shorter log.
    writeFileSync(logPath, z(line(newEvents[0])))
    const truncatedRaw = scanLogFile(logPath, { mode: 'title', pattern: 'New', maxMatches: 10 })
    const truncated = scanLogFile(logPath, { mode: 'title', pattern: 'New', maxMatches: 10, indexDir, indexBuild: 'sync', indexMinBytes: 0 })
    assert.deepEqual(plain(truncated), plain(truncatedRaw))
    assert.equal(truncated.count, 1)

    // An index directory that cannot be created falls back cleanly.
    const blockingFile = join(directory, 'not-a-directory')
    writeFileSync(blockingFile, 'x')
    const fallback = scanLogFile(logPath, { mode: 'title', pattern: 'New', maxMatches: 10, indexDir: blockingFile, indexBuild: 'sync', indexMinBytes: 0 })
    assert.deepEqual(plain(fallback), plain(truncatedRaw))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('cache pruning removes the oldest index files to respect the byte budget', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-index-'))
  try {
    const indexDir = join(directory, 'index')
    const paths = []
    for (const name of ['one', 'two']) {
      const logPath = join(directory, name + '.jsonl.zstd')
      writeFileSync(logPath, z(line({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'cache needle ' + name }] } })))
      paths.push(logPath)
    }
    const first = buildLogIndex(paths[0], { indexDir, maxCacheBytes: 1024 * 1024 })
    const second = buildLogIndex(paths[1], { indexDir, maxCacheBytes: 1024 * 1024 })
    const firstFile = indexFilePath(indexDir, paths[0])
    const secondFile = indexFilePath(indexDir, paths[1])
    assert.equal(existsSync(firstFile), true)
    assert.equal(existsSync(secondFile), true)
    const pruned = buildLogIndex(paths[0], { indexDir, force: true, maxCacheBytes: second.indexBytes })
    assert.ok(pruned.indexBytes > 0)
    assert.equal(existsSync(firstFile), true)
    assert.equal(existsSync(secondFile), false, 'the older second index is evicted to honor the budget')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('background builder creates an index and resolves idle waiters', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-index-'))
  try {
    const logPath = join(directory, 'background.jsonl.zstd')
    const indexDir = join(directory, 'index')
    const events = [
      { type: 'session/title', seq: 0, data: { title: 'Background title' } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'background indexed needle' }] } }
    ]
    writeFileSync(logPath, Buffer.concat(events.map((event) => z(line(event)))))
    assert.equal(requestBackgroundIndexBuild([logPath], { indexDir }), true)
    assert.equal(requestBackgroundIndexBuild([logPath], { indexDir }), false, 'duplicate requests are deduplicated')
    await awaitBackgroundIndexBuilds()
    const loaded = readIndexFile(logPath, indexDir)
    assert.equal(loaded.ok, true)
    assert.equal(checkIndexFreshness(logPath, loaded.index), 'fresh')
    const raw = scanLogFile(logPath, { mode: 'user_input', pattern: 'indexed', maxMatches: 10 })
    const indexed = scanLogFile(logPath, { mode: 'user_input', pattern: 'indexed', maxMatches: 10, indexDir, indexBuild: 'never', indexMinBytes: 0 })
    assert.deepEqual(plain(indexed), plain(raw))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
