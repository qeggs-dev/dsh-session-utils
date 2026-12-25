/**
 * Pure result and error formatting for manual Session compaction.
 * @module @qeggs-dev/dsh-session-utils/compaction
 */

/** Expected manual-compaction failure codes from DSH's CompactionEngine. */
export const MANUAL_COMPACTION_ERROR_CODES = Object.freeze(['busy', 'cancelled', 'changed', 'summary', 'commit', 'persistence'])

/**
 * Convert one CompactionResult (or null no-op) into a compact lossless tool result.
 * The full summary blocks stay in the Session event log; this only reports the
 * durable identity, bookkeeping seqs, and token/shadowed counts.
 * @param {string} sessionId - target Session id.
 * @param {object | null} result - DSH CompactionResult or null.
 * @returns {object} lossless JSON tool output without undefined values.
 */
export function summarizeCompaction(sessionId, result) {
  if (result === null || result === undefined) {
    return { ok: true, sessionId, compacted: false, shadowedCount: 0, shadowedTokenCount: 0 }
  }
  if (typeof result !== 'object') throw new Error('Compaction returned an invalid result.')
  const shadowed = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs : []
  const tokens = typeof result.shadowedTokenCount === 'number' && Number.isFinite(result.shadowedTokenCount)
    ? result.shadowedTokenCount : 0
  const range = result.shadowedRange !== null && typeof result.shadowedRange === 'object' ? result.shadowedRange : undefined
  return {
    ok: true,
    sessionId,
    compacted: true,
    ...(typeof result.compactionId === 'string' && result.compactionId.length > 0 ? { compactionId: result.compactionId } : {}),
    ...(Number.isInteger(result.startSeq) ? { startSeq: result.startSeq } : {}),
    ...(Number.isInteger(result.summarySeq) ? { summarySeq: result.summarySeq } : {}),
    ...(Number.isInteger(result.endSeq) ? { endSeq: result.endSeq } : {}),
    shadowedCount: shadowed.length,
    shadowedTokenCount: tokens,
    ...(range !== undefined && Number.isInteger(range.start) && Number.isInteger(range.end)
      ? { shadowedStartSeq: range.start, shadowedEndSeq: range.end } : {})
  }
}

/**
 * Turn a failed manual compaction into a concise model-facing error.
 * @param {unknown} error - thrown value, possibly DSH ManualCompactionError.
 * @param {boolean} aborted - whether the caller's request signal is aborted.
 * @returns {string} stable readable error message.
 */
export function compactionErrorMessage(error, aborted = false) {
  if (aborted) return 'Compaction was cancelled.'
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined
  switch (code) {
    case 'busy':
      return 'Compaction requires the target Session to be idle with no waking queued work. Wait for its current turn and queued work to finish, then retry.'
    case 'cancelled':
      return 'Compaction was cancelled.'
    case 'changed':
      return 'The history selected for compaction changed before it could be replaced. The attempt is recorded in the Session log.'
    case 'summary':
      return 'Compaction could not produce a useful summary. The attempt is recorded in the Session log.'
    case 'commit':
      return 'Compaction did not finish cleanly; some Session history may have changed. Inspect the Session state before retrying.'
    case 'persistence':
      return 'Compaction finished, but the Session could not be saved.'
    default: {
      const message = error instanceof Error && error.message.length > 0 ? error.message : String(error)
      return `Compaction failed: ${message}`
    }
  }
}
