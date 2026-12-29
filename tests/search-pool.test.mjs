/**
 * Process-safe worker-pool tests for session_search.
 *
 * The worker side uses Node's synchronous zstd API. Terminating a worker while
 * it constructs a zstd handle can abort the whole Electron/Node process, so the
 * pool stops workers cooperatively through a SharedArrayBuffer flag and never
 * calls worker.terminate(). These tests pin that contract with real workers.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { zstdCompressSync } from 'node:zlib'

import { buildLogIndex, indexFilePath } from '../search-index.js'
import { scanInWorkers } from '../search-pool.js'

/** Write a concatenated-zstd JSONL log and return its scan job fields. */
function writeLog(directory, name, events) {
  const path = join(directory, name + '.jsonl.zstd')
  const frames = events.map((event) => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
  writeFileSync(path, Buffer.concat(frames))
  return { path, size: statSync(path).size }
}

function userEvent(text, seq) {
  return {
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] }
  }
}

function titleEvent(title, seq) {
  return { type: 'session/title', seq, time: 1000 + seq, data: { title } }
}

/** A real Worker factory that records any terminate() call. */
function trackedWorkerFactory(created, state) {
  return (url, options) => {
    const worker = new Worker(url, options)
    created.push(worker)
    const original = worker.terminate.bind(worker)
    worker.terminate = (...args) => {
      state.terminations += 1
      return original(...args)
    }
    return worker
  }
}

test('search pool scans zstd logs in real workers without terminate()', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    const jobs = [
      { index: 0, ...writeLog(directory, 'a', [titleEvent('alpha title', 0), userEvent('needle one', 1)]) },
      { index: 1, ...writeLog(directory, 'b', [titleEvent('beta title', 0), userEvent('needle two', 1), userEvent('needle three', 2)]) },
      { index: 2, ...writeLog(directory, 'c', [titleEvent('gamma title', 0), userEvent('unrelated text', 1)]) }
    ]
    const created = []
    const state = { terminations: 0 }
    const results = await scanInWorkers(jobs, {
      concurrency: 2,
      mode: 'user_input',
      pattern: 'needle',
      caseSensitive: false,
      maxMatches: 10,
      createWorker: trackedWorkerFactory(created, state)
    })
    assert.equal(created.length, 2)
    assert.equal(state.terminations, 0)
    assert.equal(results.size, 3)
    assert.equal(results.get(0).count, 1)
    assert.equal(results.get(0).title, 'alpha title')
    assert.deepEqual(results.get(1).matches.map((match) => match.match), ['needle', 'needle'])
    assert.equal(results.get(2).count, 0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('search pool stops other workers cooperatively when the match budget is reached', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    const jobs = []
    for (let index = 0; index < 4; index += 1) {
      const events = [titleEvent('heavy ' + index, 0)]
      for (let seq = 1; seq <= 250; seq += 1) events.push(userEvent('needle ' + 'x'.repeat(200), seq))
      jobs.push({ index, ...writeLog(directory, 'heavy-' + index, events) })
    }
    const created = []
    const state = { terminations: 0 }
    let resultsSeen = 0
    const results = await scanInWorkers(jobs, {
      concurrency: 4,
      mode: 'user_input',
      pattern: '.',
      regex: true,
      caseSensitive: false,
      maxMatches: 50,
      onResult: () => {
        resultsSeen += 1
      },
      shouldStop: () => resultsSeen >= 1,
      createWorker: trackedWorkerFactory(created, state)
    })
    assert.ok(resultsSeen >= 1)
    assert.ok(results.size >= 1 && results.size <= jobs.length)
    assert.equal(state.terminations, 0, 'workers must exit naturally, never via worker.terminate()')
    for (const result of results.values()) assert.ok(result.matches.length <= 50)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an aborted scan winds its workers down cooperatively', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    const jobs = []
    for (let index = 0; index < 3; index += 1) {
      const events = []
      for (let seq = 0; seq < 150; seq += 1) events.push(userEvent('abort probe ' + seq + ' ' + 'y'.repeat(100), seq))
      jobs.push({ index, ...writeLog(directory, 'abort-' + index, events) })
    }
    const created = []
    const state = { terminations: 0 }
    const controller = new AbortController()
    const scanning = scanInWorkers(jobs, {
      concurrency: 3,
      mode: 'user_input',
      pattern: 'abort',
      caseSensitive: false,
      maxMatches: 100,
      signal: controller.signal,
      createWorker: trackedWorkerFactory(created, state)
    })
    controller.abort()
    const results = await scanning
    assert.equal(state.terminations, 0)
    assert.ok(results.size <= jobs.length)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a failed worker job falls back without stopping the other jobs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    const jobs = [
      { index: 0, path: join(directory, 'missing.jsonl.zstd'), size: 10 },
      { index: 1, ...writeLog(directory, 'good', [userEvent('needle good', 0)]) }
    ]
    const created = []
    const state = { terminations: 0 }
    const results = await scanInWorkers(jobs, {
      concurrency: 2,
      mode: 'user_input',
      pattern: 'needle',
      caseSensitive: false,
      maxMatches: 10,
      createWorker: trackedWorkerFactory(created, state)
    })
    assert.equal(state.terminations, 0)
    assert.equal(results.has(0), false, 'the failed job is left for the main-thread fallback')
    assert.equal(results.get(1).count, 1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('search pool scans a large multi-frame log inside a 64 MB worker heap', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    // ~10 MB of low-compressibility text across 2500 append frames: the old
    // whole-log decode + event + chunk arrays did not fit a small worker heap,
    // while the streaming batched scanner must return every match.
    let seed = 0x9e3779b9
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/'
    const randomText = (length) => {
      let text = ''
      for (let index = 0; index < length; index += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        text += alphabet[seed >>> 26]
      }
      return text
    }
    const events = [titleEvent('old large title', 0)]
    for (let seq = 1; seq <= 2500; seq += 1) {
      const prefix = seq === 1 || seq === 2500 ? 'needleLarge ' : ''
      events.push(userEvent(prefix + randomText(4000), seq))
    }
    events.push(titleEvent('new large title', 2501))
    const job = { index: 0, ...writeLog(directory, 'large', events) }
    const created = []
    const state = { terminations: 0 }
    const results = await scanInWorkers([job], {
      concurrency: 1,
      mode: 'user_input',
      pattern: 'needleLarge',
      caseSensitive: false,
      maxMatches: 10,
      workerResourceLimits: { maxOldGenerationSizeMb: 64 },
      createWorker: trackedWorkerFactory(created, state)
    })
    assert.equal(created.length, 1)
    assert.equal(state.terminations, 0)
    const result = results.get(0)
    assert.ok(result, 'the degraded worker must still finish the job')
    assert.equal(result.error, undefined)
    assert.equal(result.title, 'new large title')
    assert.equal(result.count, 2)
    assert.deepEqual(result.matches.map((match) => match.seq), [1, 2500])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('search pool passes query-index options to workers and flags missing indexes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    const indexDir = join(directory, 'index')
    const indexedJob = { index: 0, ...writeLog(directory, 'indexed', [titleEvent('Indexed title', 0), userEvent('needle indexed', 1)]) }
    buildLogIndex(indexedJob.path, { indexDir, blockBytes: 128 })
    const created = []
    const state = { terminations: 0 }
    const results = await scanInWorkers([indexedJob], {
      concurrency: 1,
      mode: 'user_input',
      pattern: 'needle',
      caseSensitive: false,
      maxMatches: 10,
      indexDir,
      indexBuild: 'never',
      indexMinBytes: 0,
      createWorker: trackedWorkerFactory(created, state)
    })
    assert.equal(state.terminations, 0)
    assert.equal(results.get(0).count, 1)
    assert.equal(results.get(0).title, 'Indexed title')
    assert.equal(results.get(0).indexPending, undefined)

    const missingJob = { index: 0, ...writeLog(directory, 'missing-index', [userEvent('needle pending index', 0)]) }
    const pending = await scanInWorkers([missingJob], {
      concurrency: 1,
      mode: 'user_input',
      pattern: 'needle',
      caseSensitive: false,
      maxMatches: 10,
      indexDir,
      indexBuild: 'background',
      indexMinBytes: 0,
      createWorker: trackedWorkerFactory([], { terminations: 0 })
    })
    assert.equal(pending.get(0).count, 1)
    assert.equal(pending.get(0).indexPending, true, 'the worker asks the Host to build the missing index')
    assert.equal(existsSync(indexFilePath(indexDir, missingJob.path)), false, 'workers never write index files themselves')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('search pool scans with a fresh index inside a 64 MB worker heap', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-pool-'))
  try {
    let seed = 0x1234567
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/'
    const randomText = (length) => {
      let text = ''
      for (let index = 0; index < length; index += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        text += alphabet[seed >>> 26]
      }
      return text
    }
    const events = [titleEvent('old indexed title', 0)]
    for (let seq = 1; seq <= 300; seq += 1) {
      const prefix = seq === 1 || seq === 300 ? 'needleIndexedLarge ' : ''
      events.push(userEvent(prefix + randomText(1500), seq))
    }
    events.push(titleEvent('new indexed title', 301))
    const job = { index: 0, ...writeLog(directory, 'indexed-large', events) }
    const indexDir = join(directory, 'index')
    buildLogIndex(job.path, { indexDir })
    const results = await scanInWorkers([job], {
      concurrency: 1,
      mode: 'user_input',
      pattern: 'needleIndexedLarge',
      caseSensitive: false,
      maxMatches: 10,
      indexDir,
      indexBuild: 'never',
      indexMinBytes: 0,
      workerResourceLimits: { maxOldGenerationSizeMb: 64 },
      createWorker: trackedWorkerFactory([], { terminations: 0 })
    })
    const result = results.get(0)
    assert.ok(result)
    assert.equal(result.error, undefined)
    assert.equal(result.title, 'new indexed title')
    assert.equal(result.count, 2)
    assert.deepEqual(result.matches.map((match) => match.seq), [1, 300])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
