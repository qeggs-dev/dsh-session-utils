/** Pure result and error formatting for session_compact. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { compactionErrorMessage, summarizeCompaction } from '../compaction.js'

test('summarizeCompaction keeps a no-op lossless and minimal', () => {
  assert.deepEqual(summarizeCompaction('s1', null), { ok: true, sessionId: 's1', compacted: false, shadowedCount: 0, shadowedTokenCount: 0 })
})

test('summarizeCompaction projects durable ids, seqs, range and counts without summary bodies', () => {
  const result = {
    compactionId: 'cmp-7', startSeq: 10, summarySeq: 11, endSeq: 12,
    summary: [{ type: 'text', text: 'private summary body' }],
    shadowedRange: { start: 3, end: 9 }, shadowedSeqs: [3, 4, 5, 6, 7, 8, 9], shadowedTokenCount: 321
  }
  assert.deepEqual(summarizeCompaction('s1', result), {
    ok: true, sessionId: 's1', compacted: true, compactionId: 'cmp-7',
    startSeq: 10, summarySeq: 11, endSeq: 12,
    shadowedCount: 7, shadowedTokenCount: 321, shadowedStartSeq: 3, shadowedEndSeq: 9
  })
  const sparse = summarizeCompaction('s1', {})
  assert.deepEqual(sparse, { ok: true, sessionId: 's1', compacted: true, shadowedCount: 0, shadowedTokenCount: 0 })
})

test('ManualCompactionError codes map to stable readable messages', () => {
  assert.match(compactionErrorMessage({ code: 'busy' }), /idle with no waking queued work/)
  assert.equal(compactionErrorMessage({ code: 'cancelled' }), 'Compaction was cancelled.')
  assert.match(compactionErrorMessage({ code: 'changed' }), /recorded in the Session log/)
  assert.match(compactionErrorMessage({ code: 'summary' }), /could not produce a useful summary/)
  assert.match(compactionErrorMessage({ code: 'commit' }), /may have changed/)
  assert.match(compactionErrorMessage({ code: 'persistence' }), /could not be saved/)
  assert.equal(compactionErrorMessage({ code: 'cancelled' }, true), 'Compaction was cancelled.')
})

test('unknown failures and aborts use a concise fallback', () => {
  assert.equal(compactionErrorMessage(new Error('provider exploded')), 'Compaction failed: provider exploded')
  assert.equal(compactionErrorMessage(new Error('provider exploded'), true), 'Compaction was cancelled.')
  assert.equal(compactionErrorMessage('odd'), 'Compaction failed: odd')
})
