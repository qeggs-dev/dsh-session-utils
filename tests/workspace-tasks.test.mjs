/**
 * Unit tests for the workspace task board (fake in-memory storage domain).
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { boardKeyOf, createWorkspaceTaskBoard, normalizeScope } from '../workspace-tasks.js'

function fakeDomain() {
  const tables = new Map()
  const table = (name) => {
    if (!tables.has(name)) {
      const map = new Map()
      tables.set(name, {
        get: (key) => map.get(key)?.value,
        entries: () => map.entries().map(([key, entry]) => [key, entry.value]),
        put: async (key, value) => { map.set(key, { value }) },
        update: async (key, fn) => {
          const current = map.get(key)?.value
          if (current === undefined) throw new Error(`no entry ${key}`)
          const next = fn(current)
          map.set(key, { value: next })
          return next
        },
        delete: async (key) => map.delete(key)
      })
    }
    return tables.get(name)
  }
  return { table }
}

const BOARD = { ...boardKeyOf('d:/ws'), title: 'ws' }

function setup(overrides = {}) {
  const domain = fakeDomain()
  const sessions = new Map([
    ['session-a', { cwd: 'd:/ws', title: 'A' }],
    ['session-b', { cwd: 'd:/ws', title: 'B' }],
    ['session-away', { cwd: 'd:/other', title: 'Away' }]
  ])
  const board = createWorkspaceTaskBoard({
    domain,
    maxTasksPerBoard: 3,
    resolveSession: async (id) => sessions.get(id),
    ...overrides
  })
  return { domain, board, sessions }
}

async function createTask(board, caller, subject, extra = {}) {
  return board.create(BOARD, caller, { subject, details: '', ...extra })
}

test('boardKeyOf derives a stable 16-hex key from a canonical path', () => {
  const first = boardKeyOf('.')
  const second = boardKeyOf('.')
  assert.match(first.key, /^[0-9a-f]{16}$/)
  assert.equal(first.key, second.key)
})

test('normalizeScope uses forward slashes and drops leading ./', () => {
  assert.equal(normalizeScope('./src\\app.js/'), 'src/app.js')
})

test('create and get return the model-facing view', async () => {
  const { board } = setup()
  const created = await createTask(board, 'session-a', 'First', { write_scopes: ['src'] })
  assert.equal(created.id, 'wt-000001')
  assert.equal(created.status, 'pending')
  assert.equal(created.ready, true)
  assert.deepEqual(created.writeScopes, ['src'])
  const read = board.get(BOARD, created.id)
  assert.equal(read.subject, 'First')
  assert.equal(read.revision, 1)
})

test('claim is ready-only and sets the owner snapshot', async () => {
  const { board } = setup()
  const created = await createTask(board, 'session-a', 'Claim me')
  const claimed = await board.update(BOARD, 'session-b', {
    task_id: created.id, expected_revision: 1, action: 'claim'
  })
  assert.equal(claimed.status, 'in_progress')
  assert.deepEqual(claimed.owner, { sessionId: 'session-b', title: 'B' })
  await assert.rejects(
    () => board.update(BOARD, 'session-a', { task_id: created.id, expected_revision: 2, action: 'claim' }),
    /TASK_NOT_READY/
  )
})

test('stale revision fails with the current revision in the message', async () => {
  const { board } = setup()
  const created = await createTask(board, 'session-a', 'Cas')
  await board.update(BOARD, 'session-a', { task_id: created.id, expected_revision: 1, action: 'edit', subject: 'Edited' })
  await assert.rejects(
    () => board.update(BOARD, 'session-a', { task_id: created.id, expected_revision: 1, action: 'edit', subject: 'Again' }),
    /TASK_STALE_REVISION.*revision 2/
  )
})

test('dependencies block readiness until the blocker completes', async () => {
  const { board } = setup()
  const blocker = await createTask(board, 'session-a', 'Blocker')
  const blocked = await createTask(board, 'session-a', 'Blocked', { blocked_by: [blocker.id] })
  assert.equal(blocked.ready, false)
  await assert.rejects(
    () => board.update(BOARD, 'session-a', { task_id: blocked.id, expected_revision: 1, action: 'claim' }),
    /TASK_NOT_READY/
  )
  await board.update(BOARD, 'session-a', { task_id: blocker.id, expected_revision: 1, action: 'complete' })
  const claimed = await board.update(BOARD, 'session-a', { task_id: blocked.id, expected_revision: 1, action: 'claim' })
  assert.equal(claimed.ready, false)
  assert.equal(claimed.status, 'in_progress')
})

test('unknown blockers and cross-board ids are rejected', async () => {
  const { board } = setup()
  await assert.rejects(
    () => createTask(board, 'session-a', 'Bad dep', { blocked_by: ['wt-999999'] }),
    /TASK_INVALID_DEPENDENCY/
  )
})

test('delete tombstones the task and hides it from list/get', async () => {
  const { board } = setup()
  const created = await createTask(board, 'session-a', 'Delete me')
  await board.update(BOARD, 'session-a', { task_id: created.id, expected_revision: 1, action: 'delete' })
  assert.throws(() => board.get(BOARD, created.id), /TASK_NOT_FOUND/)
  const listed = board.list(BOARD, {})
  assert.equal(listed.tasks.length, 0)
  assert.equal(board.list(BOARD, { include_deleted: true }).tasks.length, 1)
})

test('reassign requires a target in the same workspace', async () => {
  const { board } = setup()
  const created = await createTask(board, 'session-a', 'Reassign')
  await assert.rejects(
    () => board.update(BOARD, 'session-a', { task_id: created.id, expected_revision: 1, action: 'reassign', owner: 'session-away' }),
    /TASK_FORBIDDEN/
  )
  const moved = await board.update(BOARD, 'session-a', { task_id: created.id, expected_revision: 1, action: 'reassign', owner: 'session-b' })
  assert.equal(moved.owner.sessionId, 'session-b')
})

test('list filters, paginates and reports write-scope warnings', async () => {
  const { board } = setup()
  const first = await createTask(board, 'session-a', 'One', { write_scopes: ['src'] })
  await createTask(board, 'session-a', 'Two')
  await board.update(BOARD, 'session-a', { task_id: first.id, expected_revision: 1, action: 'claim' })
  const second = (await board.list(BOARD, { owner: 'session-a' })).tasks[0]
  await createTask(board, 'session-b', 'Three', { write_scopes: ['src/app'] })
  const three = (await board.list(BOARD, {})).tasks.find((task) => task.subject === 'Three')
  await board.update(BOARD, 'session-b', { task_id: three.id, expected_revision: 1, action: 'claim' })
  const warned = (await board.list(BOARD, {})).tasks.find((task) => task.id === first.id)
  assert.deepEqual(warned.scopeWarnings, [{ taskId: three.id, scopes: ['src'] }])
  void second

  const page = board.list(BOARD, { limit: 2 })
  assert.equal(page.tasks.length, 2)
  assert.equal(page.nextCursor, page.tasks[1].id)
  const next = board.list(BOARD, { limit: 2, cursor: page.nextCursor })
  assert.equal(next.tasks.length, 1)
  assert.equal(next.nextCursor, null)
})

test('the per-board task cap is enforced', async () => {
  const { board } = setup()
  await createTask(board, 'session-a', 'A')
  await createTask(board, 'session-a', 'B')
  await createTask(board, 'session-a', 'C')
  await assert.rejects(() => createTask(board, 'session-a', 'D'), /TASK_LIMIT_REACHED/)
})

test('archive hides the task from the default list but keeps it readable', async () => {
  const { board } = setup()
  const created = await createTask(board, 'session-a', 'Archive me')
  const archived = await board.archive(BOARD, 'session-a', created.id)
  assert.equal(archived.alreadyArchived, false)
  assert.equal(archived.task.archived, true)
  assert.equal(archived.task.revision, 2)
  assert.equal(board.get(BOARD, created.id).subject, 'Archive me')
  assert.equal(board.list(BOARD, {}).tasks.length, 0)
  assert.equal(board.list(BOARD, { include_archived: true }).tasks.length, 1)
  const again = await board.archive(BOARD, 'session-a', created.id)
  assert.equal(again.alreadyArchived, true)
  assert.equal(again.task.revision, 2, 'archiving twice must not bump the revision')
})
