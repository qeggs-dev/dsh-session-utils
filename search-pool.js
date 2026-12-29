/**
 * Worker-pool scan for `session_search`.
 *
 * Worker threads keep CPU-heavy decompression and matching off the Host event
 * loop. Cancellation is cooperative: a SharedArrayBuffer flag tells workers to
 * stop at the next zstd frame or job boundary, and workers exit naturally after
 * their script ends. Never call `worker.terminate()` while a worker may be
 * constructing Node's synchronous zstd handle: Node/Electron 24 can abort the
 * whole process with `init_done_ && "close before init"` (exit 134) during
 * zlib teardown.
 *
 * @module @qeggs-dev/dsh-session-utils/search-pool
 */

import { Worker } from 'node:worker_threads'

/**
 * Default old-generation heap cap per search worker. A streaming scan fits well
 * below this in practice (it holds one compressed log and a bounded batch); the
 * cap turns a pathological log into a recoverable worker error instead of
 * letting several workers exhaust memory and abort the whole Host process.
 */
export const SEARCH_WORKER_MAX_OLD_GEN_MB = 128

/**
 * Scan cold log files in parallel worker threads.
 *
 * @param {{ index: number, path: string, size?: number }[]} jobs - files to scan.
 * @param {{
 *   concurrency: number,
 *   mode: string,
 *   pattern: string,
 *   regex?: boolean,
 *   caseSensitive: boolean,
 *   maxMatches: number,
 *   signal?: AbortSignal,
 *   onResult?: (result: object) => void,
 *   shouldStop?: () => boolean,
 *   workerUrl?: URL,
 *   createWorker?: (url: URL, options: object) => Worker,
 *   workerResourceLimits?: object,
 *   indexDir?: string,
 *   indexBuild?: 'background' | 'sync' | 'never',
 *   indexMinBytes?: number,
 *   indexMaxLogBytes?: number,
 *   indexBlockBytes?: number,
 *   indexMaxCacheBytes?: number
 * }} options - scan settings, optional query-index options, and optional factories for tests.
 * @returns {Promise<Map<number, object>>} results keyed by scan index.
 */
export async function scanInWorkers(jobs, options) {
  const results = new Map()
  if (jobs.length === 0) return results
  const workerCount = Math.max(1, Math.min(options.concurrency, jobs.length))
  // Balance by log size: a few huge Sessions would otherwise pin one worker.
  const ordered = jobs.slice().sort((left, right) => (right.size ?? 0) - (left.size ?? 0))
  const slices = Array.from({ length: workerCount }, () => ({ size: 0, jobs: [] }))
  for (const job of ordered) {
    let target = slices[0]
    for (const slice of slices) {
      if (slice.size < target.size) target = slice
    }
    target.jobs.push(job)
    target.size += job.size ?? 0
  }
  const workerUrl = options.workerUrl ?? new URL('./search-worker.js', import.meta.url)
  const createWorker = options.createWorker ?? ((url, workerOptions) => new Worker(url, workerOptions))
  const resourceLimits = options.workerResourceLimits ?? { maxOldGenerationSizeMb: SEARCH_WORKER_MAX_OLD_GEN_MB }
  const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const stopView = new Int32Array(control)
  let stopped = false
  const requestStop = () => {
    if (stopped) return
    stopped = true
    Atomics.store(stopView, 0, 1)
  }
  const onAbort = () => requestStop()
  if (options.signal?.aborted === true) requestStop()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const pending = slices.filter((slice) => slice.jobs.length > 0).map((slice) => new Promise((resolve) => {
      const worker = createWorker(workerUrl, {
        resourceLimits,
        workerData: {
          jobs: slice.jobs,
          mode: options.mode,
          pattern: options.pattern,
          regex: options.regex === true,
          caseSensitive: options.caseSensitive,
          maxMatches: options.maxMatches,
          indexDir: options.indexDir,
          indexBuild: options.indexBuild,
          indexMinBytes: options.indexMinBytes,
          indexMaxLogBytes: options.indexMaxLogBytes,
          indexBlockBytes: options.indexBlockBytes,
          indexMaxCacheBytes: options.indexMaxCacheBytes,
          control
        }
      })
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      worker.on('message', (message) => {
        if (message === null || typeof message !== 'object') return
        if (message.type === 'session') {
          const result = message.result
          if (result !== null && typeof result === 'object' && typeof result.index === 'number' && result.error !== true) {
            results.set(result.index, result)
            options.onResult?.(result)
            if (options.shouldStop?.() === true) requestStop()
          }
          return
        }
        // A `done` message needs no termination: the worker exits naturally when its script ends.
      })
      worker.on('error', () => {
        requestStop()
        finish()
      })
      worker.on('exit', () => finish())
    }))
    await Promise.all(pending)
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    requestStop()
  }
  return results
}
