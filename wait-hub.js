/**
 * Wait cancellation hub for `@qeggs-dev/dsh-session-utils`.
 *
 * The hub is the unified registry over every cancellable blocking wait in one
 * Host: background jobs, foreground `pwsh`/`bash` commands, `wait_agent`,
 * `sleep`, and any wait another plugin publishes. A controller (a toolbar
 * button, another Session calling `session_cancel_wait`) ends one Session's
 * blocking waits through `cancel()` while the jobs keep running and the turn
 * continues.
 *
 * This module is the pure-logic port of `@local/dsh-job-wait/index.js`: it keeps
 * the registry, the two official adapters, and the English error strings, and
 * drops the HTTP surface (the Host that owns the web server publishes those
 * routes itself) and the `waitControl` provision (the Host provides the hub).
 *
 * Official tools expose no single seam, so each adapter differs:
 *
 * - `job_output(wait: true)` and every foreground `pwsh`/`bash` command block on
 *   `ctx.jobs.wait(...)`. That registry is a plain class instance, so wrapping
 *   its `wait` lets one cancellation resolve early with the same view a timeout
 *   returns.
 * - `wait_agent` owns its wait privately (a module-local function and a lifetime
 *   controller). Its registered definition is wrapped instead, and cancelling
 *   delivers the input the tool is waiting for — the tool's own wake-up path.
 *
 * Everything else belongs to the plugin that owns the wait:
 * `ctx.waitControl.register(provider)` publishes waits from any other plugin,
 * and this module then only carries those two adapters plus the shared registry.
 *
 * A wait that started before this module mounted, or before a tool was wrapped,
 * is not interruptible.
 *
 * The hub itself is unaware of Cordis, HTTP, and tool registration, so its
 * semantics can be tested in plain Node. `attachJobProvider()` and
 * `attachAgentWaitProvider()` are the only Cordis-aware entry points, and each
 * quietly skips when its optional services are absent.
 *
 * @module @qeggs-dev/dsh-session-utils/wait-hub
 */

import { randomUUID } from 'node:crypto'

/** Reason recorded when the caller does not supply one. */
const DEFAULT_REASON = 'interrupted by the user'

/** Reason recorded when this module detaches while a job wait is still parked. */
const DETACH_REASON = 'job-wait plugin unloading'

/** Milliseconds clock used for elapsed reporting. */
const clock = () => performance.now()

/** A disposer that does nothing; returned when an adapter cannot attach. */
const NOOP = () => {}

/**
 * One wait as a provider publishes it.
 *
 * @typedef {object} WaitEntry
 * @property {string} id - provider-local id, the handle `cancel(id)` accepts.
 * @property {string} [sessionId] - Session whose tool call is blocked.
 * @property {string} [jobId] - background job id, when the wait watches a job.
 * @property {number} [requestedMs] - the caller's own budget.
 * @property {number} [elapsedMs] - time spent waiting so far.
 * @property {number} [remainingMs] - budget left, when the provider tracks one.
 */

/**
 * A plugin that publishes cancellable waits.
 *
 * `kind` is what entries report and what a cancel selector may target; it must
 * be unique within one Host. `cancel` returns whether it matched a live wait,
 * and must end the wait *without* failing the tool call where the tool allows
 * that — the hub reports the count, not the outcome.
 *
 * @typedef {object} WaitProvider
 * @property {string} kind - unique kind, for example `sleep`.
 * @property {() => WaitEntry[]} list - live waits right now.
 * @property {(id: string, reason: string) => boolean} cancel - end one wait.
 */

/**
 * Normalize a cancellation reason for reporting.
 * @param reason - caller-supplied reason.
 * @returns a non-empty string.
 */
function reasonText(reason) {
  if (typeof reason === 'string' && reason.trim().length > 0) return reason.trim()
  if (reason instanceof Error && reason.message.length > 0) return reason.message
  return DEFAULT_REASON
}

/**
 * Join the caller's signal with this module's own.
 * @param signal - the caller's signal, if any.
 * @param own - this module's controller signal.
 * @returns one signal that aborts for either reason.
 */
function combineSignals(signal, own) {
  if (signal === undefined || signal === null) return own
  return AbortSignal.any([signal, own])
}

/**
 * Project one internal wait record to the provider-facing entry.
 * @param entry - live wait record.
 * @returns the provider-facing entry.
 */
function projectEntry(entry) {
  const now = clock()
  return {
    id: entry.id,
    ...(entry.jobId === undefined ? {} : { jobId: entry.jobId }),
    ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
    requestedMs: entry.requestedMs,
    elapsedMs: Math.max(0, Math.round(now - entry.startedAt)),
    remainingMs: Math.max(0, Math.round(entry.timeoutMs - (now - entry.startedAt)))
  }
}

/**
 * Whether one entry matches a cancel selector.
 *
 * `id` is the provider-local wait id, `jobId` the background job, `sessionId`
 * the Session whose tool call is blocked; `all` matches every live wait. A
 * `kind` selector is applied by the hub before this runs.
 * @param entry - provider entry.
 * @param selector - selector supplied by the caller.
 * @returns whether the entry should be interrupted.
 */
function matches(entry, selector) {
  if (selector === null || typeof selector !== 'object') return false
  if (selector.all === true) return true
  if (typeof selector.id === 'string') return entry.id === selector.id
  if (typeof selector.jobId === 'string') return entry.jobId === selector.jobId
  if (typeof selector.sessionId === 'string') return entry.sessionId === selector.sessionId
  return false
}

/** @param value - candidate. @returns whether it is a non-null object. */
function isObject(value) {
  return value !== null && typeof value === 'object'
}

/**
 * Whether every named service is present on a context.
 * @param ctx - plugin context.
 * @param services - service names.
 * @returns whether all of them are live.
 */
function hasServices(ctx, services) {
  return services.every((name) => ctx[name] !== undefined && ctx[name] !== null)
}

/**
 * Log one attachment problem without letting observability break the Host.
 * @param scope - plugin context or scope.
 * @param message - one English line.
 */
function warn(scope, message) {
  try {
    scope?.logger?.warn?.(message)
  } catch {
    // Logging is best effort: a Host without a logger still gets the skip.
  }
}

/**
 * Adapter bookkeeping that is not part of the public service surface.
 * @type {WeakMap<object, { providers: Map<string, WaitProvider>, agentWaitHooked: boolean }>}
 */
const hubStates = new WeakMap()

/**
 * Create one wait hub.
 *
 * The returned object is exactly the `waitControl` service shape: a Host may
 * `ctx.provide('waitControl', hub)` without a wrapper. `providers` and
 * `agentWaitHooked` are getters, as in the original plugin.
 *
 * @returns the hub.
 */
export function createWaitHub() {
  /** Registered providers, keyed by their unique kind. */
  const state = { providers: new Map(), agentWaitHooked: false, listeners: new Set() }
  /** Unsubscribe functions handed back by provider `subscribe` hooks. */
  const providerUnsubscribes = new Map()

  /** Notify observers after a wait or provider-state change. */
  function notify() {
    for (const listener of [...state.listeners]) {
      try {
        listener()
      } catch {
        // A broken observer must not stop cancellation or provider cleanup.
      }
    }
  }

  /**
   * Observe changes to the set of live waits and providers.
   * @param listener - called after each change.
   * @returns unsubscribe function.
   */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('waitControl.subscribe: listener must be a function')
    state.listeners.add(listener)
    return () => {
      state.listeners.delete(listener)
    }
  }

  /**
   * Publish a plugin's cancellable waits.
   *
   * @param provider - the provider contract; see {@link WaitProvider}.
   * @returns unsubscribe function.
   */
  function register(provider) {
    if (provider === null || typeof provider !== 'object') {
      throw new TypeError('waitControl.register: provider must be an object')
    }
    if (typeof provider.kind !== 'string' || provider.kind.length === 0) {
      throw new TypeError('waitControl.register: provider.kind must be a non-empty string')
    }
    if (typeof provider.list !== 'function') {
      throw new TypeError('waitControl.register: provider.list must be a function')
    }
    if (typeof provider.cancel !== 'function') {
      throw new TypeError('waitControl.register: provider.cancel must be a function')
    }
    if (state.providers.has(provider.kind)) {
      throw new Error(`waitControl.register: kind "${provider.kind}" is already registered`)
    }
    state.providers.set(provider.kind, provider)
    if (typeof provider.subscribe === 'function') {
      try {
        const dispose = provider.subscribe(() => notify())
        if (typeof dispose === 'function') providerUnsubscribes.set(provider.kind, dispose)
      } catch {
        // A provider whose change signal fails still lists on demand.
      }
    }
    notify()
    return () => {
      if (state.providers.get(provider.kind) === provider) {
        state.providers.delete(provider.kind)
        const dispose = providerUnsubscribes.get(provider.kind)
        providerUnsubscribes.delete(provider.kind)
        if (typeof dispose === 'function') {
          try {
            dispose()
          } catch {
            // The provider is going away anyway.
          }
        }
        notify()
      }
    }
  }

  /**
   * Snapshot every wait every provider publishes.
   * @returns one entry per live wait, each tagged with its provider's kind.
   */
  function active() {
    const entries = []
    for (const [kind, provider] of state.providers) {
      let listed
      try {
        listed = provider.list()
      } catch {
        // A broken provider must not hide the others.
        continue
      }
      if (!Array.isArray(listed)) continue
      for (const entry of listed) {
        if (entry === null || typeof entry !== 'object') continue
        entries.push({ ...entry, kind })
      }
    }
    return entries
  }

  /**
   * Cancel through every provider and report the outcome.
   *
   * @param selector - `{ id | jobId | sessionId | all, kind? }`; see {@link matches}.
   * @param reason - why the waits are ending.
   * @returns `{ cancelled, cancelledCount, waits }`, where `waits` is the
   *   snapshot of the entries that matched (tagged with their kind).
   */
  function cancelByProvider(selector, text) {
    const waits = []
    let cancelledCount = 0
    for (const [kind, provider] of state.providers) {
      if (typeof selector?.kind === 'string' && selector.kind !== kind) continue
      let listed
      try {
        listed = provider.list()
      } catch {
        continue
      }
      if (!Array.isArray(listed)) continue
      for (const entry of listed) {
        if (entry === null || typeof entry !== 'object') continue
        const tagged = { ...entry, kind }
        if (!matches(tagged, selector)) continue
        waits.push(tagged)
        let cancelled = false
        try {
          cancelled = provider.cancel(entry.id, text) === true
        } catch {
          cancelled = false
        }
        if (!cancelled) continue
        cancelledCount += 1
      }
    }
    return { cancelled: cancelledCount > 0, cancelledCount, waits }
  }

  /**
   * End every matching wait.
   * @param selector - see {@link matches}; may also carry `kind`.
   * @param reason - why the waits are ending.
   * @returns `{ cancelled, cancelledCount, waits }`.
   */
  function cancel(selector, reason) {
    const result = cancelByProvider(selector, reasonText(reason))
    notify()
    return result
  }

  /**
   * Detach every matching wait so its tool returns and the turn continues.
   * Providers that know how to keep the work running implement background();
   * the rest fall back to cancel, which already lets their tool return.
   */
  function backgroundByProvider(selector, text) {
    const waits = []
    let backgroundedCount = 0
    for (const [kind, provider] of state.providers) {
      if (typeof selector?.kind === 'string' && selector.kind !== kind) continue
      let listed
      try {
        listed = provider.list()
      } catch {
        continue
      }
      if (!Array.isArray(listed)) continue
      for (const entry of listed) {
        if (entry === null || typeof entry !== 'object') continue
        const tagged = { ...entry, kind }
        if (!matches(tagged, selector)) continue
        waits.push(tagged)
        let ok = false
        try {
          ok = typeof provider.background === 'function'
            ? provider.background(entry.id, text) === true
            : provider.cancel(entry.id, text) === true
        } catch {
          ok = false
        }
        if (ok) backgroundedCount += 1
      }
    }
    return { backgrounded: backgroundedCount > 0, backgroundedCount, waits }
  }

  function background(selector, reason) {
    const result = backgroundByProvider(selector, reasonText(reason))
    notify()
    return result
  }

  const hub = {
    register,
    subscribe,
    /** Compatibility alias for the original waitControl change hook. */
    onChange: subscribe,
    active,
    cancel,
    background,
    /** Kinds currently published, in registration order. */
    get providers() {
      return [...state.providers.keys()]
    },
    /** Whether the official `wait_agent` adapter is active. */
    get agentWaitHooked() {
      return state.agentWaitHooked
    }
  }
  hubStates.set(hub, state)
  return hub
}

/**
 * Record whether the official `wait_agent` adapter has a definition wrapped.
 * @param hub - hub an adapter attached to.
 * @param value - new state.
 */
function setAgentWaitHooked(hub, value) {
  const state = hubStates.get(hub)
  if (state === undefined) return
  const next = value === true
  if (state.agentWaitHooked === next) return
  state.agentWaitHooked = next
  for (const listener of [...state.listeners]) {
    try {
      listener()
    } catch {
      // Observability must not break adapter attachment.
    }
  }
}

/**
 * Notify one hub's subscribers from adapter lifecycle points.
 * @param hub - hub an adapter attached to.
 */
function notifyHub(hub) {
  const state = hubStates.get(hub)
  if (state === undefined) return
  for (const listener of [...state.listeners]) {
    try {
      listener()
    } catch {
      // Observability must not interrupt a provider's wait lifecycle.
    }
  }
}

/**
 * Attach one adapter to a Host through `ctx.inject([...])`.
 *
 * With a real Cordis context the adapter stays dormant until all named services
 * are live; with a plain object it attaches immediately when they are present
 * and skips otherwise. The returned disposer is idempotent, and it is also
 * registered on the scope so Host unload tears the adapter down.
 *
 * @param ctx - plugin context.
 * @param services - services the adapter needs.
 * @param label - effect label, also used in the one warning a failure emits.
 * @param install - builds the adapter; returns its disposer.
 * @returns detach function.
 */
function attachAdapter(ctx, services, label, install) {
  if (!isObject(ctx)) return NOOP

  let disposed = false
  let scopedDispose = NOOP
  let fiber

  /** Run the installer against one scope that has the services. */
  const installScoped = (scope) => {
    let dispose = NOOP
    try {
      dispose = install(scope)
    } catch (error) {
      warn(scope ?? ctx, `wait-hub: ${label} could not attach: ${error instanceof Error ? error.message : String(error)}`)
    }
    scopedDispose = () => {
      try {
        dispose()
      } catch {
        // Detach must never throw back into the Host.
      }
    }
    if (typeof scope?.effect === 'function') {
      try {
        scope.effect(() => scopedDispose, label)
      } catch {
        // A scope without a working effect keeps the returned detach as the
        // only cleanup path.
      }
    }
    if (disposed) scopedDispose()
  }

  if (typeof ctx.inject === 'function') {
    try {
      fiber = ctx.inject(services, installScoped)
    } catch (error) {
      warn(ctx, `wait-hub: ${label} could not attach: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else if (hasServices(ctx, services)) {
    installScoped(ctx)
  }

  return () => {
    if (disposed) return
    disposed = true
    const dispose = scopedDispose
    scopedDispose = NOOP
    dispose()
    try {
      if (typeof fiber?.dispose === 'function') fiber.dispose()
    } catch {
      // The inject fiber may already be gone with its parent.
    }
  }
}

/**
 * Install the official jobs adapter on a scope that owns `jobs`.
 *
 * @param ctx - scope carrying `jobs`.
 * @param hub - hub to publish the waits to.
 * @returns disposer, or `NOOP` when the adapter cannot attach.
 */
function installJobProvider(ctx, hub) {
  const jobs = ctx?.jobs
  if (!isObject(jobs)) return NOOP
  if (typeof hub?.register !== 'function') return NOOP

  const previousWait = jobs.wait
  const hadOwnWait = Object.hasOwn(jobs, 'wait')
  if (typeof previousWait !== 'function') {
    warn(ctx, 'wait-hub: ctx.jobs.wait is not a function; the jobs service shape changed')
    return NOOP
  }

  /** Waits this adapter observes itself, keyed by their own id. */
  const waits = new Map()
  let sequence = 0
  let restored = false

  /**
   * The `jobs.wait` replacement: resolve early on this module's cancellation,
   * pass every other outcome through untouched.
   * @param id - background job id.
   * @param timeoutMs - the caller's own wait budget.
   * @param caller - owning Session id, when the call came from an Agent.
   * @param signal - the caller's cancellation signal.
   * @returns the job view a timeout would have produced.
   */
  async function waitWithInterrupt(id, timeoutMs, caller, signal) {
    const requestedMs = typeof timeoutMs === 'number' ? timeoutMs : Number.POSITIVE_INFINITY
    const entry = {
      kind: 'job',
      id: `wait-${++sequence}`,
      jobId: String(id),
      sessionId: caller,
      requestedMs,
      timeoutMs: requestedMs,
      startedAt: clock(),
      controller: new AbortController(),
      reason: undefined
    }
    waits.set(entry.id, entry)
    notifyHub(hub)
    try {
      return await previousWait.call(jobs, id, timeoutMs, caller, combineSignals(signal, entry.controller.signal))
    } catch (error) {
      // Only this module's own cancellation turns into a normal early return.
      if (!entry.controller.signal.aborted || signal?.aborted === true) throw error
      try {
        return jobs.get(id, caller)
      } catch {
        // The job disappeared while the wait was being interrupted.
        throw error
      }
    } finally {
      waits.delete(entry.id)
      notifyHub(hub)
    }
  }

  const unsubscribe = hub.register({
    kind: 'job',
    list: () => [...waits.values()].filter((entry) => entry.kind === 'job').map(projectEntry),
    cancel: (id, text) => {
      const entry = waits.get(id)
      if (entry === undefined || entry.kind !== 'job') return false
      entry.reason = text
      entry.controller.abort(text)
      return true
    }
  })

  jobs.wait = waitWithInterrupt

  return () => {
    if (restored) return
    restored = true
    // Detaching must not leave a tool call blocked on a wait nobody can end.
    for (const entry of [...waits.values()]) {
      if (entry.kind !== 'job') continue
      entry.reason = DETACH_REASON
      entry.controller.abort(DETACH_REASON)
    }
    unsubscribe()
    if (jobs.wait !== waitWithInterrupt) return
    if (hadOwnWait) jobs.wait = previousWait
    else delete jobs.wait
  }
}

/**
 * Install the official `wait_agent` adapter on a scope that owns `tools`.
 *
 * @param ctx - scope carrying `tools`, and optionally `agents` / `on`.
 * @param hub - hub to publish the waits to.
 * @returns disposer, or `NOOP` when the adapter cannot attach.
 */
function installAgentWaitProvider(ctx, hub) {
  const tools = ctx?.tools
  if (!isObject(tools) || typeof tools.get !== 'function') return NOOP
  if (typeof hub?.register !== 'function') return NOOP

  /** Live `wait_agent` records, keyed by their own id. */
  const waits = new Map()
  let sequence = 0
  /** Whether at least one `wait_agent` definition is wrapped right now. */
  let hooked = false
  let detached = false
  /** Definitions this adapter wrapped, with the `execute` each one had before. */
  const wrappedAgentWaits = new Map()
  /** Agents already examined, so one Agent's retries run once. */
  const examinedAgents = new WeakSet()
  /** Pending per-Agent retry timers, cleared on detach. */
  const retryTimers = new Set()

  /**
   * Deliver the input a `wait_agent` call is waiting for, which ends that call.
   *
   * `wait_agent` resolves on new step input, so an injected note is both the
   * wake-up and the explanation the model needs for why it woke early. The note
   * rides the same plugin source kind the harness itself uses, so it renders as
   * a collapsed context row instead of a user bubble.
   * @param entry - live `wait_agent` record.
   * @param text - normalized reason.
   * @returns whether the note was delivered.
   */
  function releaseAgentWait(entry, text) {
    const agent = entry.agent
    if (agent === undefined || typeof agent.inject !== 'function') return false
    try {
      agent.inject({
        id: randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: `<wait_interrupted>\nThe user interrupted this wait_agent call (${text}). \nNo new input was delivered; continue the task, or ask the user what they want next.\n</wait_interrupted>`
        }],
        source: { kind: 'cordis-host-runner' }
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * Record one `wait_agent` call while it runs.
   *
   * The tool owns its wait privately (no service, no signal a caller may
   * extend), so this only observes the call. Ending it is done the way the tool
   * itself ends one: by delivering input, not by aborting it.
   * @param definition - the `wait_agent` definition one Agent resolves.
   */
  function wrapAgentWait(definition) {
    const original = definition.execute
    const patched = async function waitAgentWithInterrupt(args, exec) {
      const agent = exec?.agent
      const requestedMs = typeof args?.timeout_ms === 'number' ? args.timeout_ms : 30_000
      const entry = {
        kind: 'agent-wait',
        id: `agent-wait-${++sequence}`,
        sessionId: agent?.id,
        requestedMs,
        timeoutMs: requestedMs,
        startedAt: clock(),
        agent,
        reason: undefined
      }
      waits.set(entry.id, entry)
      notifyHub(hub)
      try {
        return await original.call(definition, args, exec)
      } finally {
        waits.delete(entry.id)
        notifyHub(hub)
      }
    }
    definition.execute = patched
    wrappedAgentWaits.set(definition, { original, patched })
    hooked = true
    setAgentWaitHooked(hub, true)
  }

  /**
   * Wrap the `wait_agent` definition one exact Agent resolves.
   *
   * Tools are composed per preset scope, so the host-global view has no
   * `wait_agent`; it is looked up through the Agent that owns the scope.
   * @param agent - live Agent whose step tool set may admit `wait_agent`.
   */
  function hookAgent(agent) {
    if (agent === undefined || agent === null || examinedAgents.has(agent)) return
    let definition
    try {
      definition = tools.get('wait_agent', agent)
    } catch {
      return
    }
    if (definition === undefined || definition === null || typeof definition.execute !== 'function') return
    examinedAgents.add(agent)
    if (!wrappedAgentWaits.has(definition)) wrapAgentWait(definition)
  }

  /**
   * Try one Agent now and again briefly: its preset may finish composing the
   * tool a moment after the Agent is created.
   * @param agent - live Agent to hook.
   * @param attempt - retry index.
   */
  function hookAgentSoon(agent, attempt = 0) {
    hookAgent(agent)
    if (examinedAgents.has(agent) || attempt >= 3) return
    const timer = setTimeout(() => {
      retryTimers.delete(timer)
      hookAgentSoon(agent, attempt + 1)
    }, 150 * (attempt + 1))
    timer.unref?.()
    retryTimers.add(timer)
  }

  const unsubscribe = hub.register({
    kind: 'agent-wait',
    list: () => [...waits.values()].filter((entry) => entry.kind === 'agent-wait').map(projectEntry),
    cancel: (id, text) => {
      const entry = waits.get(id)
      if (entry === undefined || entry.kind !== 'agent-wait') return false
      entry.reason = text
      return releaseAgentWait(entry, text)
    }
  })

  // Agents created after this row mounts are the normal case; the loop covers
  // a profile reload, where they already exist.
  const agents = ctx?.agents
  if (isObject(agents) && typeof agents.list === 'function') {
    try {
      for (const agent of agents.list()) hookAgentSoon(agent)
    } catch {
      // Agent discovery is best effort; later `agent/created` events still hook.
    }
  }

  let offCreated = NOOP
  if (typeof ctx.on === 'function') {
    try {
      const subscription = ctx.on('agent/created', (payload) => hookAgentSoon(payload?.agent))
      if (typeof subscription === 'function') offCreated = subscription
    } catch {
      offCreated = NOOP
    }
  }

  return () => {
    if (detached) return
    detached = true
    for (const timer of retryTimers) clearTimeout(timer)
    retryTimers.clear()
    for (const [definition, record] of wrappedAgentWaits) {
      if (definition.execute === record.patched) definition.execute = record.original
    }
    wrappedAgentWaits.clear()
    hooked = false
    setAgentWaitHooked(hub, false)
    try {
      offCreated()
    } catch {
      // The listener may already be gone with its scope.
    }
    offCreated = NOOP
    unsubscribe()
  }
}

/**
 * Attach the official jobs adapter to a Host.
 *
 * Wraps `ctx.jobs.wait` so a cancelled wait resolves with the view a timeout
 * would return, and publishes those waits to `hub` under kind `job`. The
 * adapter is inert until the `jobs` service is live, and skips silently when it
 * never appears.
 *
 * @param ctx - plugin context.
 * @param hub - hub created by {@link createWaitHub}.
 * @returns detach function (idempotent; also registered on the Host scope).
 */
export function attachJobProvider(ctx, hub) {
  return attachAdapter(ctx, ['jobs'], 'session-utils: wrap jobs.wait', (scope) => installJobProvider(scope, hub))
}

/**
 * Attach the official `wait_agent` adapter to a Host.
 *
 * Wraps every `wait_agent` definition a live Agent resolves, publishes those
 * calls to `hub` under kind `agent-wait`, and ends one by delivering the input
 * the tool waits for. Only `tools` is required: the adapter is inert until that
 * service is live and skips silently otherwise. `agents` / `on` are optional —
 * without them only definitions discovered through `agent/created` are hooked.
 *
 * @param ctx - plugin context.
 * @param hub - hub created by {@link createWaitHub}.
 * @returns detach function (idempotent; also registered on the Host scope).
 */
export function attachAgentWaitProvider(ctx, hub) {
  return attachAdapter(ctx, ['tools'], 'session-utils: hook wait_agent', (scope) => installAgentWaitProvider(scope, hub))
}
