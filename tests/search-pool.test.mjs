/**
 * Process-safe worker-pool tests for session_search.
 *
 * The worker side uses Node's synchronous zstd API. Terminating a worker while
 * it constructs a zstd handle can abort the whole Electron/Node process, so the
 * pool stops workers cooperatively through a SharedArrayBuffer flag and never
 * calls worker.terminate(). These tests pin that contract with real workers.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { zstdCompressSync } from 'node:zlib'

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
