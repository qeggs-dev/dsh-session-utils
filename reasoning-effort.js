/**
 * Pure reasoning-effort rules for one addressed Session.
 *
 * The model catalogue owns each model's selectable effort ids and default;
 * this module only normalizes the requested id, folds the Session selection
 * and catalogue entry into a report, and validates values before any write.
 * It performs no I/O and never mutates an Agent.
 *
 * @module @qeggs-dev/dsh-session-utils/reasoning-effort
 */

/**
 * Normalize the optional effort argument.
 * @param {unknown} raw - candidate `effort` argument.
 * @returns {string | undefined} requested effort id, or undefined for a read.
 */
export function normalizeRequestedEffort(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new Error('effort must be a string; omit it to read the current reasoning effort.')
  }
  const effort = raw.trim()
  if (effort.length === 0) {
    throw new Error('effort must not be empty; omit it to read the current reasoning effort.')
  }
  if (/[\u0000-\u001f\u007f]/u.test(effort)) {
    throw new Error('effort must not contain control characters.')
  }
  return effort
}

/**
 * Fold one Session selection and its exact model catalogue entry into state.
 *
 * `currentEffort` is the effective id: an explicit Session choice first, then
 * the model's advertised default, otherwise null. `source` says which one won.
 *
 * @param {{ provider: string, model: string, reasoningEffort?: string }} selection - current selection.
 * @param {object} info - resolved model info from the LLM registry.
 * @returns {object} detached effort state ready for a tool result.
 */
export function effortState(selection, info) {
  const reasoning = info?.reasoning
  const selected = typeof selection?.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
    ? selection.reasoningEffort
    : undefined
  const defaultEffort = typeof reasoning?.defaultEffort === 'string' && reasoning.defaultEffort.length > 0
    ? reasoning.defaultEffort
    : undefined
  const currentEffort = selected ?? defaultEffort ?? null
  const rawEfforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
  const supported = []
  for (const effort of rawEfforts) {
    if (effort === null || typeof effort !== 'object') continue
    if (typeof effort.id !== 'string' || effort.id.length === 0) continue
    const name = typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effort.id
    supported.push({
      id: effort.id,
      name,
      ...(typeof effort.description === 'string' && effort.description.length > 0 ? { description: effort.description } : {}),
      current: effort.id === currentEffort
    })
  }
  return {
    provider: selection.provider,
    model: selection.model,
    currentEffort,
    source: selected !== undefined ? 'selected' : defaultEffort !== undefined ? 'default' : 'none',
    defaultEffort: defaultEffort ?? null,
    reasoningSupported: supported.length > 0,
    supported
  }
}

/**
 * Validate one requested effort against a folded model state.
 * @param {object} state - result of {@link effortState}.
 * @param {string} requested - normalized requested id.
 * @returns {{ id: string, name: string, current: boolean, description?: string }} matching catalogue entry.
 */
export function validateRequestedEffort(state, requested) {
  if (state.reasoningSupported !== true) {
    throw new Error(`model "${state.provider}/${state.model}" does not support reasoning effort, so no value can be set.`)
  }
  const match = state.supported.find((effort) => effort.id === requested)
  if (match === undefined) {
    const ids = state.supported.map((effort) => effort.id).join(', ')
    throw new Error(`unsupported reasoning effort ${JSON.stringify(requested)} for model "${state.provider}/${state.model}"; supported values: ${ids}.`)
  }
  return match
}

/**
 * Build the complete selection to record after choosing one effort, keeping
 * the target Session's provider and model unchanged.
 * @param {{ provider: string, model: string }} selection - current target selection.
 * @param {string} effort - validated effort id.
 * @returns {{ provider: string, model: string, reasoningEffort: string }} next selection.
 */
export function nextEffortSelection(selection, effort) {
  return { provider: selection.provider, model: selection.model, reasoningEffort: effort }
}
