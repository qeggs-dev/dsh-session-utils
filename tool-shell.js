/**
 * Generic tool-call shell for session-utils.
 *
 * Wraps every tool execution through the `tools/execute` waterfall: the real
 * body starts immediately, and the wrapper races it against a "move to
 * background" signal raised by the toolbar. Losing the race returns a synthetic
 * tool result to the agent (which keeps the turn running), while the real body
 * continues detached and its final output is delivered later as a plugin
 * message — a simulated background task.
 *
 * Pure logic; the Host supplies the enable flag and the delivery function, so
 * this file is unit-testable without DSH.
 *
 * @module @qeggs-dev/dsh-session-utils/tool-shell
 */

/** Fake task id counter. */
let sequence = 0

/**
 * Build the tool shell.
 *
 * @param {object} options - shell options.
 * @param {() => boolean} options.isEnabled - whether the shell wraps calls now.
 * @param {(sessionId: string, text: string) => Promise<unknown>} options.deliver - push a message into a Session.
 * @param {() => number} [options.now] - clock for ids.
 * @returns {{ run: Function, requestBackground: Function, activeOf: Function }} the shell.
 */
export function createToolShell({ isEnabled, deliver, now }) {
  /** callId -> entry, while the body is parked or running unbackgrounded. */
  const active = new Map()
  /** Observers told when the set of active tool calls changes. */
  const listeners = new Set()

  /** Notify observers after a committed active-set change. */
  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Observability must not alter a tool's result or detach path.
      }
    }
  }

  /**
   * Observe changes to the active tool-call set.
   * @param listener - called after each change.
   * @returns unsubscribe function.
   */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('toolShell.subscribe expects a function')
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /** One task summary for the toolbar. */
  function view(entry) {
    if (entry === undefined) return undefined
    return {
      callId: entry.callId,
      toolName: entry.toolName,
      taskId: entry.taskId,
      startedAt: entry.startedAt,
      root: entry.root === true,
      backgrounded: entry.backgrounded === true
    }
  }

  /** Every still-running tool call of one Session. */
  function listActive(sessionId) {
    const rows = []
    for (const entry of active.values()) {
      if (entry.sessionId === sessionId) rows.push(view(entry))
    }
    return rows.sort((left, right) => left.startedAt - right.startedAt)
  }

  /** Latest still-running tool call of one Session. */
  function activeOf(sessionId) {
    let latest
    for (const entry of active.values()) {
      if (entry.sessionId !== sessionId) continue
      if (latest === undefined || entry.startedAt >= latest.startedAt) latest = entry
    }
    return view(latest)
  }

  /** Extract readable text from a tool result's content blocks. */
  function textOfResult(result) {
    const blocks = result !== null && typeof result === 'object' && Array.isArray(result.content) ? result.content : []
    const text = blocks
      .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text.length > 0) return text.length > 4000 ? text.slice(0, 3997) + '…' : text
    return '(the tool produced no textual output)'
  }

  /** Deliver one settled background body to its Session. */
  async function finish(entry, outcome) {
    try {
      const text = outcome.error === undefined
        ? '[Background task ' + entry.taskId + '] ' + entry.toolName + ' finished.\n\n' + textOfResult(outcome.value)
        : '[Background task ' + entry.taskId + '] ' + entry.toolName + ' failed: ' + String(outcome.error && outcome.error.message ? outcome.error.message : outcome.error)
      await deliver(entry.sessionId, text)
    } catch {
      // The Session may be gone; nothing else to do.
    }
  }

  /** Synthetic tool result that hands the turn back. */
  function backgroundResult(entry) {
    const message = 'Moved to background as ' + entry.taskId + '. This call returns now; the real output arrives later as a message. Do not repeat it.'
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      error: { message, info: { name: 'ToolBackgrounded', code: 'TOOL_BACKGROUNDED', taskId: entry.taskId } }
    }
  }

  /**
   * Wrap one tool execution.
   *
   * @param {object} exec - executing call (has agent, callId, name).
   * @param {() => Promise<object>} next - the real body.
   * @returns {Promise<object>} the chosen result.
   */
  async function run(exec, next) {
    if (isEnabled() !== true || exec === null || typeof exec !== 'object' || typeof next !== 'function') return next()
    const agent = exec.agent
    const session = agent !== null && agent !== undefined ? agent.session : undefined
    const sessionId = typeof session?.id === 'string' ? session.id : (typeof agent?.id === 'string' ? agent.id : undefined)
    if (typeof sessionId !== 'string' || sessionId.length === 0) return next()
    sequence += 1
    const entry = {
      callId: typeof exec.callId === 'string' ? exec.callId : 'call-' + sequence,
      sessionId,
      toolName: typeof exec.name === 'string' ? exec.name : 'tool',
      taskId: 'bg-' + (now?.() ?? Date.now()) + '-' + sequence,
      startedAt: now?.() ?? Date.now(),
      root: exec.parent === undefined,
      backgrounded: false,
      signalBackground: undefined
    }
    const backgroundSignal = new Promise((resolve) => { entry.signalBackground = resolve })
    active.set(entry.callId, entry)
    notify()
    let body
    try {
      // The pipeline freezes the execution object when the synthetic result commits.
      // Turn `signal` into an accessor so the still-running body's timeout wrapper
      // can restore its own signal after that freeze instead of throwing.
      try {
        let stored = exec.signal
        Object.defineProperty(exec, 'signal', {
          configurable: true,
          enumerable: true,
          get: () => stored,
          set: (value) => { stored = value }
        })
      } catch {
        // A non-configurable execution keeps its original data property.
      }
      body = Promise.resolve(next())
    } catch (error) {
      active.delete(entry.callId)
      notify()
      throw error
    }
    const winner = await Promise.race([
      body.then((value) => ({ kind: 'done', value }), (error) => ({ kind: 'failed', error })),
      backgroundSignal.then(() => ({ kind: 'background' }))
    ])
    active.delete(entry.callId)
    notify()
    if (winner.kind !== 'background') {
      if (winner.kind === 'failed') throw winner.error
      return winner.value
    }
    entry.backgrounded = true
    body.then(
      (value) => { void finish(entry, { value }) },
      (error) => { void finish(entry, { error }) }
    )
    return backgroundResult(entry)
  }

  /**
   * Ask the running call of one Session to move to the background.
   *
   * @param {string} sessionId - owning Session.
   * @param {string} [callId] - exact call; defaults to the latest.
   * @returns {{ found: boolean, call?: object }} whether one was asked.
   */
  function requestBackground(sessionId, callId) {
    const target = callId === undefined ? undefined : active.get(callId)
    const entry = target !== undefined && target.sessionId === sessionId && target.backgrounded !== true
      ? target
      : activeOfEntry(sessionId)
    if (entry === undefined) return { found: false }
    if (entry.backgrounded === true) return { found: true, alreadyBackgrounded: true, call: view(entry) }
    entry.backgrounded = true
    try {
      entry.signalBackground()
    } catch {
      // A settled entry cannot be signalled; treat it as gone.
      return { found: false }
    }
    return { found: true, call: view(entry) }
  }

  /** Internal latest entry of one Session. */
  function activeOfEntry(sessionId) {
    let root
    let any
    for (const entry of active.values()) {
      if (entry.sessionId !== sessionId || entry.backgrounded === true) continue
      if (any === undefined || entry.startedAt >= any.startedAt) any = entry
      if (entry.root === true && (root === undefined || entry.startedAt >= root.startedAt)) root = entry
    }
    return root ?? any
  }

  return { subscribe, run, requestBackground, activeOf, listActive }
}
