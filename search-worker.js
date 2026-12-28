/**
 * Worker side of `session_search`'s parallel scan.
 *
 * The main thread hands this worker a slice of `{ index, path }` jobs. Each job
 * is scanned by `scanLogFile()`, which decompresses the concatenated-zstd log
 * in bounded batches and releases every batch before reading the next, so a
 * worker's memory no longer scales with the whole decompressed log. A reached
 * match budget stops the job mid-file.
 *
 * Any failure is reported as `{ index, error: true }` so the caller can fall
 * back to its own streaming scan. The main thread never calls
 * `worker.terminate()`: it sets a shared stop flag that the scanner checks
 * between batches and chunks, and workers exit naturally after posting `done`.
 * Terminating a worker while Node is constructing a zstd context trips a native
 * assertion (`init_done_ && "close before init"`) and aborts the whole Host
 * process.
 *
 * Messages: `{ type: 'session', result }` per job, then `{ type: 'done' }`.
 *
 * @module @qeggs-dev/dsh-session-utils/search-worker
 */

import { parentPort, workerData } from 'node:worker_threads'

import { scanLogFile } from './search-log.js'
import { compilePattern } from './search.js'

const { jobs, mode, pattern, caseSensitive, maxMatches, control } = workerData
const stopView = control instanceof SharedArrayBuffer ? new Int32Array(control) : undefined
const stopRequested = () => stopView !== undefined && Atomics.load(stopView, 0) !== 0
const regex = compilePattern(pattern, caseSensitive === true)

let aborted = false
for (const job of jobs) {
  if (stopRequested()) {
    aborted = true
    break
  }
  try {
    const result = scanLogFile(job.path, {
      mode,
      regex,
      maxMatches,
      shouldStop: stopRequested
    })
    if (result.aborted) {
      aborted = true
      break
    }
    parentPort?.postMessage({
      type: 'session',
      result: {
        index: job.index,
        ...(result.title === undefined ? {} : { title: result.title }),
        count: result.count,
        matches: result.matches
      }
    })
  } catch {
    if (stopRequested()) {
      aborted = true
      break
    }
    parentPort?.postMessage({ type: 'session', result: { index: job.index, error: true } })
  }
}

if (!aborted && !stopRequested()) parentPort?.postMessage({ type: 'done' })
