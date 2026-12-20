/**
 * The pause gate: one boolean per Session, plus the step boundaries currently
 * held by it.
 *
 * A pause is only ever observed at a step boundary. Holding does not abort
 * anything, cancel anything, or append anything: the turn stays open and the
 * driver is parked inside its own `agent/pre-step` waterfall, so releasing the
 * gate continues exactly where the loop stopped.
 *
 * This module is the pure-logic port of `@local/dsh-agent-stop/gate.js`; the
 * method set, the return values, the comments and the English error strings are
 * kept verbatim so a Host can switch to it without changing its wiring. A Host
 * that owns the plugin context mounts it as:
 *
 * - `ctx.on('agent/pre-step', async (payload, next) => { await gate.wait(sessionId, payload.signal); return next() })`
 *   — before `next()`, so no inner pre-step listener runs while paused.
 * - `ctx.provide('agentStop', gate)` — the programmatic control surface.
 * - `ctx.effect(() => () => gate.releaseAll(), 'release held steps on unload')`.
 *
 * The gate is deliberately unaware of Cordis, agents, and HTTP so that its
 * blocking semantics can be tested in plain Node.
 *
 * @module @qeggs-dev/dsh-session-utils/pause
 */

/** Error name used for a hold released by cancellation. */
const ABORT_NAME = 'AbortError'

/**
 * Build the rejection a cancelled hold observes.
 *
 * The loop classifies the ending from the turn signal, not from this value, so
 * an ordinary Error is enough; the abort cause rides along for diagnostics.
 * @param signal - the turn signal that aborted.
 * @returns the rejection value.
 */
function abortReason(signal) {
  const error = new Error('agent-stop: the turn was cancelled while the loop was paused')
  error.name = ABORT_NAME
  if (signal?.reason !== undefined) error.cause = signal.reason
  return error
}

/**
 * Validate a Session id used as a gate key.
 * @param sessionId - candidate key.
 * @returns the same id.
 * @throws {TypeError} when the id is not a non-empty string.
 */
function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('agent-stop: sessionId must be a non-empty string')
  }
  return sessionId
}

/**
 * Create one pause gate.
 *
 * @returns the gate: per-Session pause state, held-boundary accounting, and the
 *   blocking `wait()` a step boundary awaits.
 */
export function createPauseGate() {
  /** Sessions whose loop must stop at the next step boundary. */
  const paused = new Set()
  /** Live holds, keyed by Session id, so resume releases exactly those. */
  const holds = new Map()
  /** Observers told after a pause flag or live hold changes. */
  const listeners = new Set()

  /** Notify observers after a committed state change. */
  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Observability must never interfere with a held step or its release.
      }
    }
  }

  /**
   * Observe pause state changes (flags and live step-boundary holds).
   * @param listener - called after each committed change.
   * @returns unsubscribe function.
   */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('agent-stop: subscribe expects a function')
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /**
   * Whether this Session is paused right now.
   * @param sessionId - Session key.
   * @returns whether paused.
   */
  function isPaused(sessionId) {
    return paused.has(sessionId)
  }

  /**
   * How many step boundaries this Session is holding right now.
   * @param sessionId - Session key.
   * @returns the live hold count.
   */
  function heldCount(sessionId) {
    return holds.get(sessionId)?.size ?? 0
  }

  /**
   * Pause one Session.
   * @param sessionId - Session key.
   * @returns whether the state changed.
   */
  function pause(sessionId) {
    requireSessionId(sessionId)
    const changed = !paused.has(sessionId)
    paused.add(sessionId)
    if (changed) notify()
    return changed
  }

  /**
   * Release every hold of one Session.
   * @param sessionId - Session key.
   * @returns how many held step boundaries were released.
   */
  function resume(sessionId) {
    requireSessionId(sessionId)
    const wasPaused = paused.has(sessionId)
    paused.delete(sessionId)
    const released = releaseHolds(sessionId)
    if (wasPaused && released === 0) notify()
    return released
  }

  /**
   * Release one Session's holds without changing its pause flag.
   * @param sessionId - Session key.
   * @returns how many held step boundaries were released.
   */
  function releaseHolds(sessionId) {
    const set = holds.get(sessionId)
    if (set === undefined) return 0
    holds.delete(sessionId)
    const entries = [...set]
    for (const entry of entries) entry.release()
    notify()
    return entries.length
  }

  /**
   * Pause every Session and release every hold; used when the plugin unloads so
   * no turn is left parked on a gate nobody can switch off.
   * @returns how many held step boundaries were released.
   */
  function releaseAll() {
    let released = 0
    let wasPaused = false
    for (const sessionId of [...paused]) {
      wasPaused = true
      paused.delete(sessionId)
      released += releaseHolds(sessionId)
    }
    for (const sessionId of [...holds.keys()]) released += releaseHolds(sessionId)
    if (wasPaused && released === 0) notify()
    return released
  }

  /**
   * Wait at one step boundary while this Session is paused.
   *
   * Returns immediately when the Session is not paused. Otherwise it parks
   * until {@link resume} (or {@link releaseAll}) releases the hold, or until the
   * turn signal aborts — a cancelled turn must never stay parked.
   *
   * @param sessionId - Session key.
   * @param signal - the turn's abort signal, when the caller has one.
   * @returns whether this call actually parked.
   */
  function wait(sessionId, signal) {
    if (!paused.has(sessionId)) return Promise.resolve(false)
    if (signal?.aborted === true) return Promise.reject(abortReason(signal))

    return new Promise((resolve, reject) => {
      let settled = false

      const detach = (announce = true) => {
        const set = holds.get(sessionId)
        let removed = false
        if (set !== undefined) {
          removed = set.delete(entry)
          if (set.size === 0) holds.delete(sessionId)
        }
        signal?.removeEventListener?.('abort', onAbort)
        if (announce && removed) notify()
      }

      const entry = {
        release() {
          if (settled) return
          settled = true
          detach(false)
          resolve(true)
        }
      }

      const onAbort = () => {
        if (settled) return
        settled = true
        detach()
        reject(abortReason(signal))
      }

      let set = holds.get(sessionId)
      if (set === undefined) {
        set = new Set()
        holds.set(sessionId, set)
      }
      set.add(entry)
      notify()
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  return {
    subscribe,
    isPaused,
    heldCount,
    pause,
    resume,
    releaseAll,
    wait,
    /** Sessions paused right now, for diagnostics. */
    pausedSessions: () => [...paused]
  }
}
