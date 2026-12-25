/**
 * Pure model-setting request rules for one addressed Session.
 *
 * DSH's durable per-Session model selection has three fields: provider,
 * model, and optional explicit reasoningEffort. This module normalizes the
 * public snake_case tool arguments, plans the complete next selection against
 * the target model catalogue entry, and never performs I/O or mutates an Agent.
 *
 * @module @qeggs-dev/dsh-session-utils/model-settings
 */

import { effortState, validateRequestedEffort } from './reasoning-effort.js'

/** Public setting keys accepted by session_model. */
export const MODEL_SETTING_FIELDS = Object.freeze(['provider', 'model', 'reasoning_effort'])

function normalizeSettingText(field, raw) {
  if (typeof raw !== 'string') throw new Error(`${field} must be a string.`)
  const value = raw.trim()
  if (value.length === 0) throw new Error(`${field} must not be empty.`)
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${field} must not contain control characters.`)
  return value
}

/**
 * Normalize optional model-setting arguments.
 * No setting field at all means a read. `reasoning_effort: null` explicitly
 * clears the Session's recorded effort override so the model default applies.
 *
 * @param {object | null | undefined} input - raw tool arguments.
 * @returns {{ mode: 'get', fields: string[] } | { mode: 'set', fields: string[], provider?: string, model?: string, reasoningEffort?: string | null }} normalized request.
 */
export function normalizeModelRequest(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const fields = MODEL_SETTING_FIELDS.filter((field) => source[field] !== undefined)
  if (fields.length === 0) return { mode: 'get', fields: [] }
  const request = { mode: 'set', fields }
  if (source.provider !== undefined) request.provider = normalizeSettingText('provider', source.provider)
  if (source.model !== undefined) request.model = normalizeSettingText('model', source.model)
  if (source.reasoning_effort !== undefined) {
    request.reasoningEffort = source.reasoning_effort === null
      ? null
      : normalizeSettingText('reasoning_effort', source.reasoning_effort)
  }
  return request
}

/** Copy only the durable ModelSelection fields. */
export function copyModelSelection(selection) {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
      ? { reasoningEffort: selection.reasoningEffort }
      : {})
  }
}

/** Exact comparison of complete selections, including presence of the effort. */
export function sameModelSelection(left, right) {
  return left !== null && left !== undefined && right !== null && right !== undefined &&
    left.provider === right.provider && left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort
}

/**
 * Plan the complete selection after a normalized set request.
 *
 * Omitted fields keep their current value. Changing the route without naming
 * an effort clears the explicit effort, so the new model's advertised default
 * applies. Naming an effort validates it against the target model catalogue.
 * As with the former effort tool, asking for the already-effective effort on
 * the same route is a no-op; explicitly clearing an override still writes.
 *
 * @param {{ provider: string, model: string, reasoningEffort?: string }} current - target Session selection.
 * @param {{ mode: 'set', provider?: string, model?: string, reasoningEffort?: string | null }} request - normalized request.
 * @param {object} info - resolved catalogue entry for the target route.
 * @returns {{ selection: object, changed: boolean, routeChanged: boolean }} next durable selection and change flags.
 */
export function planModelSelection(current, request, info) {
  if (request === null || typeof request !== 'object' || request.mode !== 'set') {
    throw new TypeError('planModelSelection requires a normalized set request.')
  }
  const previous = copyModelSelection(current)
  const provider = request.provider ?? current.provider
  const model = request.model ?? current.model
  const routeChanged = provider !== current.provider || model !== current.model
  const base = { provider, model }
  if (request.reasoningEffort === undefined) {
    if (!routeChanged) return { selection: previous, changed: false, routeChanged: false }
    return { selection: base, changed: true, routeChanged: true }
  }
  if (request.reasoningEffort === null) {
    return { selection: base, changed: !sameModelSelection(previous, base), routeChanged }
  }
  const state = effortState(routeChanged ? base : previous, info)
  const match = validateRequestedEffort(state, request.reasoningEffort)
  if (!routeChanged && state.currentEffort === match.id) {
    return { selection: previous, changed: false, routeChanged: false }
  }
  const next = { provider, model, reasoningEffort: match.id }
  return { selection: next, changed: !sameModelSelection(previous, next), routeChanged }
}
