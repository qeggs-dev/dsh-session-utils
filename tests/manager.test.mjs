/** Pure adapter tests for DSH 0.3 Session-manager state. */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  activeScheduleSummaries,
  movedWorkspaceOrder,
  pendingInteractionKind,
  readingFlags,
  reusableBlankId
} from '../manager.js'

test('readingFlags mirrors the manager unread and failed completion status', () => {
  assert.deepEqual(readingFlags(undefined), { unread: false, failed: false })
  assert.deepEqual(readingFlags({ completedTurn: 4, failed: false, readTurn: 4, manualUnread: false }), { unread: false, failed: false })
  assert.deepEqual(readingFlags({ completedTurn: 4, failed: true, readTurn: 4, manualUnread: false }), { unread: false, failed: false })
  assert.deepEqual(readingFlags({ completedTurn: 4, failed: true, readTurn: 2, manualUnread: false }), { unread: true, failed: true })
  assert.deepEqual(readingFlags({ completedTurn: 4, failed: false, readTurn: 4, manualUnread: true }), { unread: true, failed: false })
  assert.deepEqual(readingFlags({ completedTurn: 0, failed: true, readTurn: 0, manualUnread: true }), { unread: true, failed: true })
})

test('pendingInteractionKind follows approval, plan review, and question precedence', () => {
  assert.equal(pendingInteractionKind({}), undefined)
  assert.equal(pendingInteractionKind({ approvalPending: true }), 'approval')
  assert.equal(pendingInteractionKind({ approvalPending: true, activeQuestions: [{ questions: [{ intent: { kind: 'plan-review' } }] }] }), 'approval')
  assert.equal(pendingInteractionKind({ activeQuestions: [{ questions: [{ intent: { kind: 'plan-review' } }] }] }), 'plan-review')
  assert.equal(pendingInteractionKind({ activeQuestions: [{ questions: [{ intent: { kind: 'approval' } }] }] }), 'question')
  assert.equal(pendingInteractionKind({ activeQuestions: [{ questions: [{ question: 'Pick one' }] }] }), 'question')
  assert.equal(pendingInteractionKind({ questionRequestPending: true }), 'question')
})

test('activeScheduleSummaries keeps only active fixed-target tasks for this Session', () => {
  const catalog = [
    {
      id: 'sch-1', title: 'Morning', kind: 'cron', status: 'active',
      target: { kind: 'session', sessionId: 'session-source' },
      scheduledAt: '2026-12-16T01:00:00.000Z', deliveryFloorEndsAt: '2026-12-16T01:01:00.000Z', executionActive: true
    },
    {
      id: 'sch-2', title: 'Paused', kind: 'daily', status: 'paused',
      target: { kind: 'session', sessionId: 'session-source' }, scheduledAt: '2026-12-16T02:00:00.000Z'
    },
    {
      id: 'sch-3', title: 'Fresh each run', kind: 'every', status: 'active',
      target: { kind: 'new', create: {} }, scheduledAt: '2026-12-16T03:00:00.000Z'
    },
    {
      id: 'sch-4', title: 'Other Session', kind: 'at', status: 'active',
      target: { kind: 'session', sessionId: 'session-other' }, scheduledAt: '2026-12-16T04:00:00.000Z'
    },
    {
      id: 'sch-5', title: 'Reserved first run', kind: 'after', status: 'active',
      target: { kind: 'new_once', sessionId: 'session-source', create: {} }, scheduledAt: '2026-12-16T05:00:00.000Z'
    }
  ]
  const summaries = activeScheduleSummaries(catalog, 'session-source')
  assert.deepEqual(summaries.map((entry) => entry.id), ['sch-1', 'sch-5'])
  assert.equal(summaries[0].nextRunAt, '2026-12-16T01:01:00.000Z')
  assert.equal(summaries[0].deliveryFloorEndsAt, '2026-12-16T01:01:00.000Z')
  assert.equal(summaries[0].executionActive, true)
  assert.equal(summaries[1].nextRunAt, '2026-12-16T05:00:00.000Z')
  assert.equal(Object.hasOwn(summaries[1], 'deliveryFloorEndsAt'), false)
  assert.deepEqual(activeScheduleSummaries(undefined, 'session-source'), [])
})

test('reusableBlankId picks the first compatible blank Workspace member', () => {
  const summaries = [
    { sessionId: 'blank-nonmember', blank: true, cwd: 'D:\\Projects\\demo', projections: { values: {} } },
    { sessionId: 'blank-archived', blank: true, cwd: 'D:\\Projects\\demo', projections: { values: {} } },
    { sessionId: 'blank-other-preset', blank: true, cwd: 'D:\\Projects\\demo', projections: { values: { agentPreset: 'other' } } },
    { sessionId: 'blank-other-dir', blank: true, cwd: 'D:\\Projects\\other', projections: { values: {} } },
    { sessionId: 'started-member', blank: false, cwd: 'D:\\Projects\\demo', projections: { values: {} } },
    { sessionId: 'blank-match', blank: true, cwd: 'D:\\Projects\\demo\\', projections: { values: { agentPreset: 'standard' } } }
  ]
  const options = {
    workspacePath: 'D:\\Projects\\demo',
    workspaceSessionIds: ['blank-archived', 'blank-other-preset', 'blank-other-dir', 'started-member', 'blank-match'],
    archivedIds: ['blank-archived'],
    agentPreset: 'standard'
  }
  assert.equal(reusableBlankId(summaries, options), 'blank-match')
  assert.equal(reusableBlankId(summaries, { ...options, agentPreset: 'unrecorded-preset' }), undefined, 'listed preset mismatches skip the blank')
  assert.equal(reusableBlankId(summaries, { ...options, agentPreset: 'other' }), 'blank-other-preset')
  assert.equal(reusableBlankId(summaries, { ...options, agentPreset: undefined }), 'blank-other-preset', 'no requested preset accepts any listed preset')
  assert.equal(reusableBlankId(summaries, { ...options, agentPreset: 'standard' }), 'blank-match')
  assert.equal(reusableBlankId(summaries, { ...options, workspaceSessionIds: ['blank-no-preset'] }), undefined)
  assert.equal(reusableBlankId([{ sessionId: 'blank-no-preset', blank: true, cwd: 'D:\\Projects\\demo', projections: { values: {} } }], { ...options, workspaceSessionIds: ['blank-no-preset'], agentPreset: 'standard' }), 'blank-no-preset')
})

test('movedWorkspaceOrder applies DOM-insertBefore semantics', () => {
  const order = ['a', 'b', 'c']
  assert.deepEqual(movedWorkspaceOrder(order, 'c', 'a'), ['c', 'a', 'b'])
  assert.deepEqual(movedWorkspaceOrder(order, 'a', undefined), ['b', 'c', 'a'])
  assert.deepEqual(movedWorkspaceOrder(order, 'b', 'b'), order)
  assert.deepEqual(movedWorkspaceOrder(order, 'b', 'c'), order)
  assert.equal(movedWorkspaceOrder(order, 'missing', 'a'), undefined)
  assert.equal(movedWorkspaceOrder(order, 'a', 'missing'), undefined)
})
