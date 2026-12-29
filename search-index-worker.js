/**
 * Background builder for the Session search query index.
 *
 * Receives a list of `{ path, indexDir, blockBytes?, maxCacheBytes? }` tasks
 * in `workerData` and builds/updates each index sequentially. Every failure is
 * swallowed: the next scan simply falls back to the original streaming scan
 * and a later query can retry. The Host worker is unref'd so it never keeps
 * the process alive on its own.
 *
 * @module @qeggs-dev/dsh-session-utils/search-index-worker
 */

import { parentPort, workerData } from 'node:worker_threads'

import { buildLogIndex } from './search-index.js'

const tasks = Array.isArray(workerData?.tasks) ? workerData.tasks : []
for (const task of tasks) {
  if (task === null || typeof task !== 'object' || typeof task.path !== 'string') continue
  try {
    buildLogIndex(task.path, {
      indexDir: task.indexDir,
      ...(Number.isFinite(task.blockBytes) ? { blockBytes: task.blockBytes } : {}),
      ...(Number.isFinite(task.maxCacheBytes) ? { maxCacheBytes: task.maxCacheBytes } : {})
    })
  } catch {
    // Leave the query path on its original streaming scan; retry later.
  }
}
parentPort?.postMessage({ type: 'done' })
