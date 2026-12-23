/**
 * Pure adapters over the DSH 0.3 / 0.4 Session-manager surfaces.
 *
 * The Host services expose richer manager state than the original Session Utils
 * wrappers did: reading records behind `sessionStatus`, the live pending
 * interaction facts, the active Schedule catalog, and the manager's rule for
 * reusing a blank Session. These functions keep the derivation testable without
 * starting a Host or a browser.
 *
 * @module @qeggs-dev/dsh-session-utils/manager
 */

/** Normalize a directory spelling the same way the Host tools compare cwds. */
function normalizedDir(directory) {
  return typeof directory === 'string' ? directory.replace(/[\\/]+$/, '').toLowerCase() : ''
}

/**
 * Derive the manager row's unread/failed flags from one Host reading record.
 *
 * Mirrors `completionUnread` / `completionFailed` in dsh-client-ui-session-status:
 * an unread state is a manual reminder or a completed turn beyond the read
 * turn; a failed state is an unread failure.
 *
 * @param {object | undefined} record - `sessionStatus` record (`completedTurn`, `failed`, `readTurn`, `manualUnread`).
 * @returns {{ unread: boolean, failed: boolean }} row flags.
 */
export function readingFlags(record) {
  if (record === null || typeof record !== 'object') return { unread: false, failed: false }
  const completedTurn = Number.isFinite(record.completedTurn) ? record.completedTurn : 0
  const readTurn = Number.isFinite(record.readTurn) ? record.readTurn : 0
  const unread = record.manualUnread === true || completedTurn > readTurn
  return { unread, failed: unread && record.failed === true }
}

/**
 * Classify a Session's pending interaction the way the manager sidebar does.
 *
 * `approval/request` frames are the UI approval waterfall. User questions and
 * plan reviews arrive through `userQuestions.active`; the client labels any
 * request with a `plan-review` intent as a plan review and all others as a
 * question. `questionRequestPending` is the fallback when a pending
 * `user-questions/request` frame exists but its projection is not readable.
 *
 * @param {{
 *   approvalPending?: boolean,
 *   questionRequestPending?: boolean,
 *   activeQuestions?: readonly object[]
 * }} [evidence] - pending facts for one Session.
 * @returns {'approval' | 'plan-review' | 'question' | undefined} manager status kind.
 */
export function pendingInteractionKind(evidence = {}) {
  const { approvalPending = false, questionRequestPending = false, activeQuestions = [] } = evidence
  if (approvalPending === true) return 'approval'
  const active = Array.isArray(activeQuestions) ? activeQuestions : []
  if (active.length > 0) {
    for (const pending of active) {
      const questions = Array.isArray(pending?.questions) ? pending.questions : []
      for (const question of questions) {
        if (question?.intent?.kind === 'plan-review') return 'plan-review'
      }
    }
    return 'question'
  }
  return questionRequestPending === true ? 'question' : undefined
}

/**
 * Project the active Host Schedule tasks that show a clock on one Session row.
 *
 * Mirrors `selectSessionScheduleFacts` in dsh-client-ui-schedule: only active
 * tasks whose next delivery is fixed to this Session count; `new` tasks (a
 * fresh Session per run) do not. The displayed next run is the later of the
 * stored occurrence and the delivery admission floor.
 *
 * @param {readonly object[] | undefined} catalog - `schedule.catalog()` entries.
 * @param {string} sessionId - Session whose row is described.
 * @returns {object[]} JSON-safe schedule summaries in catalog order.
 */
export function activeScheduleSummaries(catalog, sessionId) {
  if (!Array.isArray(catalog)) return []
  const summaries = []
  for (const entry of catalog) {
    if (entry === null || typeof entry !== 'object') continue
    if (entry.status !== 'active' || entry.target?.kind === 'new') continue
    if (String(entry.target?.sessionId ?? '') !== String(sessionId)) continue
    const scheduledAt = typeof entry.scheduledAt === 'string' ? entry.scheduledAt : ''
    const floor = typeof entry.deliveryFloorEndsAt === 'string' ? entry.deliveryFloorEndsAt : undefined
    const nextRunAt = scheduledAt.length > 0 && floor !== undefined && Date.parse(floor) > Date.parse(scheduledAt)
      ? floor
      : scheduledAt
    summaries.push({
      id: String(entry.id ?? ''),
      title: String(entry.title ?? ''),
      kind: String(entry.kind ?? ''),
      ...(scheduledAt.length === 0 ? {} : { scheduledAt }),
      ...(nextRunAt.length === 0 ? {} : { nextRunAt }),
      ...(floor === undefined ? {} : { deliveryFloorEndsAt: floor }),
      ...(entry.executionActive === true ? { executionActive: true } : {})
    })
  }
  return summaries
}

/**
 * Pick the first reusable blank Session for a new conversation in a Workspace.
 *
 * Mirrors the manager's `connectWorkspace` selection: listed in the Workspace,
 * not archived, blank, cwd equal to the Workspace's default environment main
 * directory on DSH 0.4 (the legacy Workspace path on 0.3), and — when a preset
 * is requested — either no recorded preset or the same one. Order follows the
 * Host's Session list (the manager's visible order).
 *
 * @param {readonly object[] | undefined} summaries - `sessionController.list()` items.
 * @param {{
 *   workspacePath: string, // the Workspace's default environment main directory
 *   workspaceSessionIds: readonly string[],
 *   archivedIds: readonly string[],
 *   agentPreset?: string
 * }} options - target Workspace, archive set, and effective preset.
 * @returns {string | undefined} the blank Session id to offer for reuse.
 */
export function reusableBlankId(summaries, options) {
  if (!Array.isArray(summaries) || options === null || typeof options !== 'object') return undefined
  const workspacePath = normalizedDir(options.workspacePath)
  const workspaceIds = new Set((Array.isArray(options.workspaceSessionIds) ? options.workspaceSessionIds : []).map(String))
  const archived = new Set((Array.isArray(options.archivedIds) ? options.archivedIds : []).map(String))
  for (const summary of summaries) {
    if (summary === null || typeof summary !== 'object' || summary.blank !== true) continue
    const id = String(summary.sessionId ?? '')
    if (id.length === 0 || archived.has(id) || !workspaceIds.has(id)) continue
    if (normalizedDir(summary.cwd) !== workspacePath) continue
    if (typeof options.agentPreset === 'string' && options.agentPreset.length > 0) {
      const listed = summary.projections?.values?.agentPreset
      if (typeof listed === 'string' && listed !== options.agentPreset) continue
    }
    return id
  }
  return undefined
}

/**
 * Compute the durable workspace order after a DOM-insertBefore-style move.
 *
 * @param {readonly string[]} order - current workspace ids.
 * @param {string} id - workspace to move.
 * @param {string | undefined} beforeId - anchor, or undefined to append.
 * @returns {string[] | undefined} the new order, or undefined for an invalid move.
 */
export function movedWorkspaceOrder(order, id, beforeId) {
  if (!Array.isArray(order) || !order.includes(id)) return undefined
  if (beforeId !== undefined && !order.includes(beforeId)) return undefined
  if (beforeId === id) return [...order]
  const without = order.filter((candidate) => candidate !== id)
  const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
  return [...without.slice(0, at), id, ...without.slice(at)]
}
