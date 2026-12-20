/**
 * Live, event-driven composer state: push pause-gate, wait-hub and active
 * tool-shell changes to each subscribed Session over a single SSE stream.
 *
 * The existing JSON GET routes remain as the one-shot compatibility surface;
 * this module adds the push channel the pause switch and interrupt-wait toolbar
 * use so neither control needs a periodic timer.
 *
 * @module @qeggs-dev/dsh-session-utils/live-updates
 */

/** Heartbeat comment cadence for an idle SSE connection (ms). */
export const LIVE_HEARTBEAT_MS = 25_000

/** Reconnect delay advertised to EventSource (ms). */
export const LIVE_RETRY_MS = 3_000

/** Headers that keep the event stream unbuffered and uncompressed. */
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no'
}

/**
 * Read the current live state of one Session.
 *
 * @param {object} options - state sources.
 * @param {string} options.sessionId - Session to project.
 * @param {object} [options.pauseGate] - pause gate service.
 * @param {object} [options.waitHub] - wait hub service.
 * @param {object} [options.toolShell] - generic tool-call shell.
 * @param {boolean} [options.shellEnabled] - whether the tool shell is on.
 * @returns {object} one immutable snapshot for the Session.
 */
export function sessionLiveState({ sessionId, pauseGate, waitHub, toolShell, shellEnabled }) {
  let waits = []
  try {
    waits = waitHub?.active?.().filter((entry) => entry?.sessionId === sessionId) ?? []
  } catch {
    waits = []
  }
  let providers = []
  try {
    providers = [...(waitHub?.providers ?? [])]
  } catch {
    providers = []
  }
  return {
    ok: true,
    sessionId,
    paused: pauseGate?.isPaused?.(sessionId) === true,
    held: Math.max(0, Number(pauseGate?.heldCount?.(sessionId)) || 0),
    providers,
    agentWaitHooked: waitHub?.agentWaitHooked === true,
    shellEnabled: shellEnabled === true,
    runningTool: toolShell?.activeOf?.(sessionId) ?? null,
    runningTools: toolShell?.listActive?.(sessionId) ?? [],
    waits
  }
}

/**
 * Create the shared live-state broadcaster for one Host plugin instance.
 *
 * Sources only notify on real changes; this object fans those notifications to
 * each open SSE stream. No timer is installed here.
 *
 * @param {object} options - the Host's live state sources.
 * @param {object} options.pauseGate - pause gate service.
 * @param {object} options.waitHub - wait hub service.
 * @param {object} options.toolShell - generic tool-call shell.
 * @param {() => boolean} options.isShellEnabled - live settings read.
 * @returns {{ snapshot: Function, subscribe: Function, refresh: Function, dispose: Function }} broadcaster.
 */
export function createSessionLiveUpdates({ pauseGate, waitHub, toolShell, isShellEnabled }) {
  /** SSE streams (or other observers) awaiting the next live snapshot. */
  const listeners = new Set()
  /** Unsubscribes of all state sources. */
  const detach = []
  let disposed = false

  /** Fan one coalesced change notification out to open streams. */
  function notify() {
    if (disposed) return
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One closed or broken stream must not disturb the others.
      }
    }
  }

  for (const source of [pauseGate, waitHub, toolShell]) {
    if (typeof source?.subscribe !== 'function') continue
    const off = source.subscribe(notify)
    if (typeof off === 'function') detach.push(off)
  }

  /** Read a fresh snapshot for one Session. */
  function snapshot(sessionId) {
    return sessionLiveState({
      sessionId,
      pauseGate,
      waitHub,
      toolShell,
      shellEnabled: isShellEnabled?.() === true
    })
  }

  /**
   * Observe state changes. Callbacks receive no payload: streams read a fresh
   * snapshot when flushed, coalescing bursts of synchronous changes.
   * @param listener - called after a source change.
   * @returns unsubscribe function.
   */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('session-live.subscribe expects a function')
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /** Announce a setting change that affects a pushed field (tool shell). */
  function refresh() {
    notify()
  }

  /** Detach from every state source and drop open stream listeners. */
  function dispose() {
    if (disposed) return
    disposed = true
    for (const off of detach.splice(0)) {
      try {
        off()
      } catch {
        // Source cleanup is best effort during unload.
      }
    }
    listeners.clear()
  }

  return { snapshot, subscribe, refresh, dispose }
}

/**
 * Serve one SSE connection for a Session.
 *
 * Sends an initial snapshot immediately, then a snapshot after each coalesced
 * Host change. Only changed payloads are written; unchanged pushes are dropped,
 * and a comment heartbeat keeps an idle stream alive. The stream, heartbeat and
 * source subscription are all torn down when the response closes or aborts.
 *
 * @param {object} options - stream wiring.
 * @param {object} options.request - incoming request (may carry AbortSignal).
 * @param {object} options.response - ServerResponse-like stream.
 * @param {string} options.sessionId - Session whose state to push.
 * @param {(sessionId: string) => object} options.getSnapshot - fresh snapshot reader.
 * @param {(listener: () => void) => () => void} options.subscribe - change source.
 * @param {number} [options.heartbeatMs] - heartbeat cadence.
 * @param {number} [options.retryMs] - reconnect delay advertised to EventSource.
 * @returns {() => void} idempotent cleanup function.
 */
export function openSessionEventStream({
  request,
  response,
  sessionId,
  getSnapshot,
  subscribe,
  heartbeatMs = LIVE_HEARTBEAT_MS,
  retryMs = LIVE_RETRY_MS
}) {
  let closed = false
  let lastPayload = ''
  let scheduled = false
  let heartbeat
  let unsubscribe = () => {}

  /** Idempotently release the timer, source subscription and listeners. */
  function cleanup() {
    if (closed) return
    closed = true
    if (heartbeat !== undefined) clearInterval(heartbeat)
    heartbeat = undefined
    unsubscribe()
    request?.signal?.removeEventListener?.('abort', cleanup)
    response.off?.('close', cleanup)
    response.off?.('finish', cleanup)
  }

  /** Write one raw chunk, closing the stream if the peer went away. */
  function writeChunk(chunk) {
    if (closed || response.writableEnded === true || response.destroyed === true) {
      cleanup()
      return false
    }
    try {
      response.write(chunk)
      return true
    } catch {
      cleanup()
      return false
    }
  }

  /** Push a fresh snapshot only when its serialized form changed. */
  function publish() {
    if (closed) return
    let payload
    try {
      payload = JSON.stringify(getSnapshot(sessionId))
    } catch {
      return
    }
    if (payload === lastPayload) return
    if (!writeChunk(`event: state\ndata: ${payload}\n\n`)) return
    lastPayload = payload
  }

  /** Coalesce several synchronous Host changes into one stream push. */
  function schedule() {
    if (closed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      publish()
    })
  }

  response.once('close', cleanup)
  response.once('finish', cleanup)
  request?.signal?.addEventListener?.('abort', cleanup, { once: true })
  if (request?.signal?.aborted === true) {
    cleanup()
    return cleanup
  }
  try {
    response.writeHead(200, SSE_HEADERS)
  } catch {
    cleanup()
    return cleanup
  }
  response.flushHeaders?.()
  if (!writeChunk(`retry: ${retryMs}\n\n`)) return cleanup
  unsubscribe = subscribe(schedule)
  publish()
  heartbeat = setInterval(() => {
    writeChunk(': keep-alive\n\n')
  }, heartbeatMs)
  heartbeat.unref?.()
  return cleanup
}
