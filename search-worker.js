/**
 * Worker side of `session_search`'s parallel scan.
 *
 * A session log is a concatenated Zstandard frame container holding JSONL
 * events. The main thread hands this worker a slice of `{ index, path }` jobs;
 * the worker decompresses, parses, projects the requested `mode`, matches the
 * pattern, and posts **one message per session** so the main thread can stop
 * the whole search as soon as its match budget is reached. Any failure is
 * reported as `{ index, error: true }` so the caller can fall back to the
 * persistence-backed read on the main thread.
 *
 * The main thread never calls `worker.terminate()`: it sets a shared stop flag
 * that this worker checks between zstd frames and jobs. Workers exit naturally
 * after posting `done`. Terminating a worker while Node is constructing a zstd
 * context trips a native assertion (`init_done_ && "close before init"`) and
 * aborts the whole Host process.
 *
 * Messages: `{ type: 'session', result }` per job, then `{ type: 'done' }`.
 *
 * @module @qeggs-dev/dsh-session-utils/search-worker
 */

import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'

import { collectChunks, compilePattern, findAll } from './search.js'

/** Zstandard frame magic number (little-endian). */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Decompress every Zstandard frame in one container file.
 *
 * @param {Buffer} buffer - raw file bytes.
 * @param {() => boolean} shouldStop - cooperative cancellation check.
 * @returns {string | undefined} the JSONL text, or undefined when stopped early.
 */
function decompressFrames(buffer, shouldStop) {
  const starts = []
  let at = buffer.indexOf(ZSTD_MAGIC)
  while (at !== -1) {
    starts.push(at)
    at = buffer.indexOf(ZSTD_MAGIC, at + ZSTD_MAGIC.length)
  }
  const parts = []
  for (let index = 0; index < starts.length; index += 1) {
    if (shouldStop()) return undefined
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    parts.push(zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'))
  }
  return parts.join('')
}

/**
 * Parse one decompressed JSONL log into events.
 *
 * @param {string} text - concatenated JSONL lines.
 * @returns {object[]} parsed events, malformed lines skipped.
 */
function parseEvents(text) {
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // A torn tail is never part of a valid prefix; skip it.
    }
  }
  return events
}

/** The newest `session/title` value in parsed events. */
function titleOf(events) {
  let title
  for (const event of events) {
    if (event !== null && typeof event === 'object' && event.type === 'session/title' && typeof event.data?.title === 'string') {
      title = event.data.title
    }
  }
  return title
}

const { jobs, mode, pattern, caseSensitive, maxMatches, control } = workerData
const stopView = control instanceof SharedArrayBuffer ? new Int32Array(control) : undefined
const stopRequested = () => stopView !== undefined && Atomics.load(stopView, 0) !== 0
const regex = compilePattern(pattern, caseSensitive === true)

let aborted = false
outer: for (const job of jobs) {
  if (stopRequested()) {
    aborted = true
    break
  }
  try {
    const buffer = readFileSync(job.path)
    if (stopRequested()) {
      aborted = true
      break
    }
    const text = decompressFrames(buffer, stopRequested)
    if (text === undefined || stopRequested()) {
      aborted = true
      break
    }
    const events = parseEvents(text)
    const chunks = collectChunks(events, mode)
    const matches = []
    let count = 0
    let full = false
    for (const chunk of chunks) {
      if (stopRequested()) {
        aborted = true
        break outer
      }
      if (full) break
      const remaining = maxMatches - count
      if (remaining <= 0) {
        full = true
        break
      }
      for (const hit of findAll(regex, chunk.text, { limit: remaining })) {
        if (count >= maxMatches) {
          full = true
          break
        }
        count += 1
        matches.push({
          ...(chunk.seq === undefined ? {} : { seq: chunk.seq }),
          type: chunk.type,
          ...(chunk.role === undefined ? {} : { role: chunk.role }),
          match: hit.match,
          snippet: hit.snippet
        })
      }
    }
    parentPort?.postMessage({ type: 'session', result: { index: job.index, title: titleOf(events), count, matches } })
  } catch {
    if (stopRequested()) {
      aborted = true
      break
    }
    parentPort?.postMessage({ type: 'session', result: { index: job.index, error: true } })
  }
}

if (!aborted && !stopRequested()) parentPort?.postMessage({ type: 'done' })
