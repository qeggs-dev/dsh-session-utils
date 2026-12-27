/**
 * Session provider registry for `@qeggs-dev/dsh-session-utils`.
 *
 * A provider is the backend that actually answers one namespace. The built-in
 * `local` provider talks to this Host; other plugins can register a namespace
 * whose provider talks to a remote machine, a relay, or a database.
 *
 * The framework parses the namespace and the reference, resolves the target
 * through `provider.resolve()`, then calls exactly one operation method with
 * the already-parsed arguments. Every operation is its own method, so a
 * provider can implement `session_send` without `session_wait`, and can
 * compose its own methods internally.
 *
 * @module @qeggs-dev/dsh-session-utils/providers
 */

/** Namespace id grammar: lowercase, starts with a letter. */
export const NAMESPACE_PATTERN = /^[a-z][a-z0-9._-]*$/

/** Namespace used when a reference has no prefix. */
export const LOCAL_NAMESPACE = 'local'

/**
 * Operation names a provider may implement, matching tool suffixes.
 *
 * `resolve` is required; the rest are optional capabilities.
 */
export const PROVIDER_OPERATIONS = Object.freeze([
  'exists',
  'info',
  'list',
  'subagents',
  'search',
  'active',
  'stop',
  'cancel',
  'acquiesceAndContinue',
  'jumpWait',
  'lastStep',
  'totalUsage',
  'create',
  'setInfo',
  'model',
  'compact',
  'send',
  'wait',
  'fork',
  'archive',
  'unarchive',
  'remove',
  'reorder',
  'ungroup',
  'history',
  'state',
  'projections',
  'queue',
  'queueUpdate',
  'commandList',
  'commandRun',
  'attachment',
  'pin',
  'mark',
  'move',
  'access',
  'cancelSleep',
  'cancelWait'
])

/**
 * Split one model-supplied reference into its namespace and local part.
 *
 * `ns:rest` selects a registered provider; an unprefixed reference selects the
 * built-in local provider. The namespace is lowercased; the rest is untouched.
 *
 * @param {unknown} raw - the reference (`session-…`, `ns:session-…`, `a/b`).
 * @returns {{ namespace: string, ref: string }} the parsed reference.
 */
export function splitNamespacedRef(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const match = /^([A-Za-z][A-Za-z0-9._-]*):([\s\S]*)$/.exec(text)
  if (match === null) return { namespace: LOCAL_NAMESPACE, ref: text }
  return { namespace: match[1].toLowerCase(), ref: match[2].trim() }
}

/** Literal Session reference that expands to the calling Session. */
export const CALLER_SESSION_ALIAS = 'local:self'

/**
 * Expand the caller-session alias in one raw tool argument object.
 *
 * Only the exact literal `local:self` (outer whitespace ignored) in
 * `session_id` and `parent_session_id` is expanded; a bare `self`, other
 * namespaces, and subagent paths keep their previous meaning. The input object
 * is never mutated: a shallow copy is returned only when a field changed.
 *
 * @param {unknown} input - raw tool arguments.
 * @param {unknown} callerId - the calling Agent's Session id.
 * @returns {unknown} the original value, or a copy with expanded references.
 */
export function expandCallerSessionRefs(input, callerId) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return input
  if (typeof callerId !== 'string' || callerId.length === 0) return input
  let expanded
  for (const field of ['session_id', 'parent_session_id']) {
    const value = input[field]
    if (typeof value === 'string' && value.trim() === CALLER_SESSION_ALIAS) {
      if (expanded === undefined) expanded = { ...input }
      expanded[field] = callerId
    }
  }
  return expanded === undefined ? input : expanded
}

/**
 * Validate and normalize one namespace id.
 *
 * @param {unknown} namespace - candidate id.
 * @returns {string} the lowercase id.
 * @throws {TypeError} when the id is malformed.
 */
function normalizeNamespace(namespace) {
  const id = typeof namespace === 'string' ? namespace.trim().toLowerCase() : ''
  if (!NAMESPACE_PATTERN.test(id)) {
    throw new TypeError(
      `Session provider namespace must be lowercase letters, digits, ".", "_" or "-", starting with a letter; got ${JSON.stringify(namespace)}.`
    )
  }
  return id
}

/**
 * Create an empty provider registry.
 *
 * `register()` returns the capability report the caller can inspect: the
 * namespace, its display title, and the operations this provider supports.
 *
 * @returns {{ register: Function, unregister: Function, get: Function, has: Function, list: Function, namespaces: Function }} the registry.
 */
export function createSessionProviderRegistry() {
  /** @type {Map<string, { namespace: string, title: string, provider: object, capabilities: string[] }>} */
  const entries = new Map()

  /**
   * Register one provider under a namespace.
   *
   * @param {string} namespace - unique lowercase namespace id.
   * @param {object} provider - backend with `resolve(ref, context)` and any operation methods.
   * @param {{ title?: string }} [options] - display metadata.
   * @returns {{ namespace: string, title: string, capabilities: string[] }} capability report.
   * @throws {TypeError | Error} for a malformed namespace, a missing `resolve`, or a duplicate id.
   */
  function register(namespace, provider, options = {}) {
    const id = normalizeNamespace(namespace)
    if (provider === null || typeof provider !== 'object') {
      throw new TypeError(`Session provider "${id}" must be an object.`)
    }
    if (typeof provider.resolve !== 'function') {
      throw new TypeError(`Session provider "${id}" must implement resolve(ref, context).`)
    }
    if (entries.has(id)) {
      const existing = entries.get(id)
      throw new Error(
        `Session provider namespace "${id}" is already registered` +
          (existing.title === id ? '' : ` ("${existing.title}")`) +
          '; the new provider was not installed.'
      )
    }
    const title = typeof options.title === 'string' && options.title.trim().length > 0
      ? options.title.trim()
      : id
    const capabilities = PROVIDER_OPERATIONS.filter((operation) => typeof provider[operation] === 'function')
    entries.set(id, { namespace: id, title, provider, capabilities })
    return { namespace: id, title, capabilities: [...capabilities] }
  }

  /**
   * Remove one namespace.
   *
   * @param {string} namespace - id to remove.
   * @returns {boolean} whether an entry existed.
   */
  function unregister(namespace) {
    return entries.delete(normalizeNamespace(namespace))
  }

  /**
   * Look up one provider entry.
   *
   * @param {string} namespace - namespace id.
   * @returns {{ namespace: string, title: string, provider: object, capabilities: string[] } | undefined} the entry.
   */
  function get(namespace) {
    const id = typeof namespace === 'string' ? namespace.trim().toLowerCase() : ''
    return entries.get(id)
  }

  /** Whether a namespace is registered. */
  function has(namespace) {
    return get(namespace) !== undefined
  }

  /** Public metadata for every registered provider (without the backend object). */
  function list() {
    return [...entries.values()].map(({ provider, ...entry }) => ({ ...entry, capabilities: [...entry.capabilities] }))
  }

  /** Registered namespace ids, in registration order. */
  function namespaces() {
    return [...entries.keys()]
  }

  return { register, unregister, get, has, list, namespaces }
}
