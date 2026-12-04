/**
 * Workspace-level team task board for `@qeggs-dev/dsh-session-utils`.
 *
 * A board is keyed by the canonical workspace path, not by a DSH workspace id:
 * removing and recreating a workspace registration keeps its tasks, and every
 * Session whose cwd resolves to that path shares the same board. Records live
 * in the mounted storage domain (`session_utils_workspace_tasks`) as one
 * per-record domain table, never in the user's repository.
 *
 * Non-YAML JavaScript module; no imports so it can be unit-tested with a fake
 * in-memory domain.
 *
 * @module @qeggs-dev/dsh-session-utils/workspace-tasks
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

/** Error prefix used by every task failure; callers match on the code word. */
export function taskError(code, message) {
  return new Error(`${code} ${message}`)
}

/**
 * Canonicalize one workspace directory and derive its board key.
 *
 * @param {string} directory - workspace directory (may be relative).
 * @returns {{ path: string, key: string }} canonical path and 16-hex board key.
 */
export function boardKeyOf(directory) {
  let canonical
  try {
    canonical = realpathSync.native(directory)
  } catch {
    canonical = resolvePath(directory)
  }
  if (process.platform === 'win32') canonical = canonical.toLowerCase()
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  return { path: canonical, key }
}

/** One task key inside the domain table (`<boardKey>_<taskId>`). */
function recordKey(board, id) {
  return `${board.key}_${id}`
}

/** Normalize one write scope: forward slashes, no leading `./`. */
export function normalizeScope(scope) {
  return String(scope).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
}

/** ISO timestamp from the injected clock (defaults to now). */
function nowIso(now) {
  return (now ?? new Date()).toISOString()
}

/**
 * Build the task-board service over one opened storage domain.
 *
 * The caller owns the domain lifetime; this object only reads and writes its
 * tables. `resolveSession` is the host seam used by `reassign` to validate the
 * target Session and its cwd.
 *
 * @param {object} options - board options.
 * @param {object} options.domain - opened storage domain with `tasks`/`meta`.
 * @param {number} [options.maxTasksPerBoard=500] - per-board task cap.
 * @param {(sessionId: string) => { cwd?: string, title?: string } | undefined} [options.resolveSession] - session lookup.
 * @param {() => Date} [options.now] - clock for tests.
 * @returns {object} the task board API.
 */
export function createWorkspaceTaskBoard({ domain, maxTasksPerBoard = 500, resolveSession, now }) {
  const tasks = domain.table('tasks')
  const meta = domain.table('meta')

  /** mape a stored record to its model-facing view. */
  function view(record, all, options = {}) {
    const blockers = record.blockedBy.map((id) => all.get(id) ?? null).filter(Boolean)
    const missing = record.blockedBy.filter((id) => !all.has(id)).length
    const unfinished = blockers.filter((task) => task.status !== 'completed' || task.deletedAt !== null)
    const ready = record.status === 'pending' && record.deletedAt === null && missing === 0 && unfinished.length === 0
    const blockedReason = record.deletedAt !== null
      ? 'deleted'
      : record.status === 'completed'
        ? 'completed'
        : record.status === 'in_progress'
          ? 'in_progress'
          : missing > 0
            ? `missing blocker${missing === 1 ? '' : 's'}: ${record.blockedBy.filter((id) => !all.has(id)).join(', ')}`
            : unfinished.length > 0
              ? `blocked by ${unfinished.map((task) => task.id).join(', ')}`
              : undefined
    const scopeWarnings = []
    if (options.scopeWarnings === true && record.status === 'in_progress' && record.writeScopes.length > 0) {
      for (const other of all.values()) {
        if (other.id === record.id || other.status !== 'in_progress' || other.deletedAt !== null) continue
        const overlap = record.writeScopes.filter((scope) => other.writeScopes.some(
          (candidate) => candidate === scope || candidate.startsWith(`${scope}/`) || scope.startsWith(`${candidate}/`)
        ))
        if (overlap.length > 0) scopeWarnings.push({ taskId: other.id, scopes: overlap })
      }
    }
    return {
      id: record.id,
      subject: record.subject,
      details: record.details,
      status: record.status,
      owner: record.ownerId === null ? null : { sessionId: record.ownerId, title: record.ownerTitle ?? '' },
      blockedBy: [...record.blockedBy],
      ready,
      ...(blockedReason === undefined ? {} : { blockedReason }),
      writeScopes: [...record.writeScopes],
      revision: record.revision,
      archived: record.archivedAt !== null && record.archivedAt !== undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      createdBy: record.createdBy,
      updatedBy: record.updatedBy,
      ...(scopeWarnings.length === 0 ? {} : { scopeWarnings })
    }
  }

  /** Every record on one board, keyed by task id. */
  function boardTasks(board) {
    const found = new Map()
    for (const [key, record] of tasks.entries()) {
      if (record.boardKey !== board.key) continue
      found.set(record.id, record)
    }
    return found
  }

  /** Allocate the next task id through the atomic meta row. */
  async function allocateId() {
    let state = meta.get('meta')
    if (state === undefined) {
      await meta.put('meta', { nextId: 1 })
      state = meta.get('meta')
    }
    const next = await meta.update('meta', (current) => ({ nextId: current.nextId + 1 }))
    return `wt-${String(next.nextId - 1).padStart(6, '0')}`
  }

  /** Validate one dependency list against a board. */
  function validateDependencies(board, ids, all, selfId) {
    const seen = new Set()
    for (const id of ids) {
      if (typeof id !== 'string' || !/^wt-\d{6}$/.test(id)) {
        throw taskError('TASK_INVALID_DEPENDENCY', `"${String(id)}" is not a task id.`)
      }
      if (id === selfId) throw taskError('TASK_CYCLE', 'a task cannot block itself.')
      const task = all.get(id)
      if (task === undefined || task.deletedAt !== null) {
        throw taskError('TASK_INVALID_DEPENDENCY', `task ${id} does not exist on this board.`)
      }
      seen.add(id)
    }
    return [...seen]
  }

  /** Cycle check: does adding `selfId -> blockedBy` reach `selfId`? */
  function assertNoCycle(all, selfId, blockedBy) {
    if (selfId === undefined) return
    const stack = [...blockedBy]
    const seen = new Set()
    while (stack.length > 0) {
      const id = stack.pop()
      if (id === selfId) throw taskError('TASK_CYCLE', `depending on ${blockedBy.join(', ')} would create a cycle.`)
      if (seen.has(id)) continue
      seen.add(id)
      const task = all.get(id)
      if (task !== undefined) stack.push(...task.blockedBy)
    }
  }

  /**
   * Create one pending task on a board.
   *
   * @param {{ path: string, key: string, title?: string }} board - resolved board.
   * @param {string} callerId - creating Session id.
   * @param {object} input - `subject`, `details`, optional `blocked_by`, `write_scopes`.
   * @returns {Promise<object>} the task view.
   */
  async function create(board, callerId, input) {
    const all = boardTasks(board)
    if (all.size >= maxTasksPerBoard) {
      throw taskError('TASK_LIMIT_REACHED', `this board already has ${all.size} tasks (limit ${maxTasksPerBoard}).`)
    }
    const blockedBy = validateDependencies(board, input.blocked_by ?? [], all, undefined)
    assertNoCycle(all, undefined, blockedBy)
    const id = await allocateId()
    const time = nowIso(now?.())
    const record = {
      id,
      boardKey: board.key,
      boardPath: board.path,
      subject: input.subject,
      details: input.details,
      status: 'pending',
      ownerId: null,
      ownerTitle: null,
      blockedBy,
      writeScopes: (input.write_scopes ?? []).map(normalizeScope),
      revision: 1,
      createdAt: time,
      updatedAt: time,
      createdBy: callerId,
      updatedBy: callerId,
      deletedAt: null,
      deletedBy: null,
      archivedAt: null,
      archivedBy: null
    }
    await tasks.put(recordKey(board, id), record)
    return view(record, all)
  }

  /** Read one live task view by id. */
  function get(board, id) {
    const record = tasks.get(recordKey(board, id))
    if (record === undefined || record.boardKey !== board.key || record.deletedAt !== null) {
      throw taskError('TASK_NOT_FOUND', `task ${id} does not exist on this board.`)
    }
    const all = boardTasks(board)
    return view(record, all)
  }

  /**
   * List one board's live tasks in id order.
   *
   * @param {{ path: string, key: string, title?: string }} board - board.
   * @param {object} input - filters (`status`, `owner`, `unowned`, `ready`, `include_deleted`, `cursor`, `limit`).
   * @returns {{ tasks: object[], total: number, limit: number, nextCursor: string | null }}
   */
  function list(board, input) {
    const limit = Math.min(100, Math.max(1, Number(input.limit) || 20))
    const all = boardTasks(board)
    const rows = [...all.values()]
      .filter((record) => (input.include_archived === true ? true : record.archivedAt === null || record.archivedAt === undefined))
      .filter((record) => (input.include_deleted === true ? true : record.deletedAt === null))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .filter((record) => (input.status === undefined || record.status === input.status))
      .filter((record) => {
        if (input.owner !== undefined) return record.ownerId === input.owner
        if (input.unowned === true) return record.ownerId === null
        return true
      })
    const withViews = rows.map((record) => view(record, all, { scopeWarnings: true }))
    const filtered = input.ready === true ? withViews.filter((task) => task.ready) : withViews
    const start = input.cursor === undefined || input.cursor === null
      ? 0
      : Math.max(0, filtered.findIndex((task) => task.id === input.cursor) + 1)
    const page = filtered.slice(start, start + limit)
    return {
      tasks: page,
      total: filtered.length,
      limit,
      nextCursor: start + limit < filtered.length ? (page[page.length - 1]?.id ?? null) : null
    }
  }

  /**
   * Compare-and-set one task action.
   *
   * @param {{ path: string, key: string, title?: string }} board - board.
   * @param {string} callerId - acting Session id.
   * @param {object} input - `task_id`, `expected_revision`, `action`, plus action fields.
   * @returns {Promise<object>} the updated task view.
   */
  async function update(board, callerId, input) {
    const id = input.task_id
    const key = recordKey(board, id)
    const all = boardTasks(board)
    const current = all.get(id)
    if (current === undefined || current.deletedAt !== null) {
      throw taskError('TASK_NOT_FOUND', `task ${id} does not exist on this board.`)
    }
    const action = input.action
    const isOwner = current.ownerId === callerId
    const isCreator = current.createdBy === callerId
    if (action === 'reassign') {
      if (!isOwner && !isCreator) throw taskError('TASK_FORBIDDEN', 'only the owner or creator may reassign this task.')
      const target = typeof input.owner === 'string' ? await resolveSession?.(input.owner) : undefined
      if (input.owner !== undefined && target === undefined) {
        throw taskError('TASK_FORBIDDEN', `session ${String(input.owner)} does not exist.`)
      }
      if (target !== undefined) {
        const normalized = boardKeyOf(target.cwd ?? '').path
        if (normalized !== board.path) {
          throw taskError('TASK_FORBIDDEN', `session ${String(input.owner)} is not in this workspace.`)
        }
      }
    }
    if (action === 'complete' && !isOwner && !isCreator) {
      throw taskError('TASK_FORBIDDEN', 'only the owner or creator may complete this task.')
    }
    const nextBlockedBy = input.blocked_by === undefined
      ? current.blockedBy
      : validateDependencies(board, input.blocked_by, all, id)
    if (input.blocked_by !== undefined) assertNoCycle(all, id, nextBlockedBy)
    if (action === 'claim') {
      const readyView = view(current, all)
      if (!readyView.ready) {
        throw taskError('TASK_NOT_READY', `task ${id} is not ready: ${readyView.blockedReason ?? 'unknown reason'}.`)
      }
      if (current.ownerId !== null) throw taskError('TASK_NOT_READY', `task ${id} is already owned.`)
    }
    if (action === 'reassign' && input.owner !== undefined && typeof input.owner !== 'string') {
      throw taskError('TASK_FORBIDDEN', 'owner must be a Session id.')
    }
    const callerTitle = (await resolveSession?.(callerId))?.title ?? null
    const ownerTitle = typeof input.owner === 'string' ? ((await resolveSession?.(input.owner))?.title ?? null) : null
    const time = nowIso(now?.())
    const next = await tasks.update(key, (record) => {
      if (record.revision !== input.expected_revision) {
        throw taskError('TASK_STALE_REVISION', `task ${id} is at revision ${record.revision}, not ${input.expected_revision}.`)
      }
      if (record.deletedAt !== null) throw taskError('TASK_NOT_FOUND', `task ${id} was deleted.`)
      const base = { ...record, revision: record.revision + 1, updatedAt: time, updatedBy: callerId }
      switch (action) {
        case 'claim':
          return { ...base, ownerId: callerId, ownerTitle: callerTitle, status: 'in_progress' }
        case 'release':
          return { ...base, ownerId: null, ownerTitle: null, status: 'pending' }
        case 'complete':
          return { ...base, status: 'completed' }
        case 'reopen':
          return { ...base, status: record.ownerId === null ? 'pending' : 'in_progress' }
        case 'edit':
          return {
            ...base,
            subject: input.subject ?? record.subject,
            details: input.details ?? record.details,
            writeScopes: input.write_scopes === undefined ? record.writeScopes : input.write_scopes.map(normalizeScope)
          }
        case 'set_dependencies':
          return { ...base, blockedBy: nextBlockedBy }
        case 'reassign': {
          const ownerId = typeof input.owner === 'string' ? input.owner : null
          return { ...base, ownerId, ownerTitle: ownerId === null ? null : ownerTitle, status: ownerId === null ? 'pending' : 'in_progress' }
        }
        case 'delete':
          return { ...base, status: 'completed', deletedAt: time, deletedBy: callerId }
        default:
          throw taskError('TASK_INVALID_ACTION', `unknown action "${String(action)}".`)
      }
    })
    return view(next, all)
  }

  /**
   * Archive one task: keep the record, hide it from the default list.
   *
   * @param {{ path: string, key: string, title?: string }} board - board.
   * @param {string} callerId - acting Session id.
   * @param {string} id - task id.
   * @returns {Promise<{ alreadyArchived: boolean, task: object }>} the outcome.
   */
  async function archive(board, callerId, id) {
    const key = recordKey(board, id)
    const all = boardTasks(board)
    const current = all.get(id)
    if (current === undefined || current.deletedAt !== null) {
      throw taskError('TASK_NOT_FOUND', `task ${id} does not exist on this board.`)
    }
    if (current.archivedAt !== null && current.archivedAt !== undefined) {
      return { alreadyArchived: true, task: view(current, all) }
    }
    const time = nowIso(now?.())
    const next = await tasks.update(key, (record) => ({
      ...record,
      archivedAt: time,
      archivedBy: callerId,
      revision: record.revision + 1,
      updatedAt: time,
      updatedBy: callerId
    }))
    return { alreadyArchived: false, task: view(next, all) }
  }

  return { create, get, list, update, archive }
}
