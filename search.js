/**
 * Session content search — the pure half of `session_search`.
 *
 * `collectChunks` projects one Session's committed events onto the requested
 * search bucket; `findAll` returns every regular-expression match in one text.
 * Both are pure so the mapping and the matching can be tested without a Host.
 *
 * Buckets (`mode`):
 *
 * - `title`          — `session/title` values;
 * - `context`        — assistant text blocks and tool results;
 * - `thinking`       — assistant reasoning blocks;
 * - `tool_calls`     — `tool/call` name + arguments (and tool-use blocks);
 * - `user_input`     — human messages (`source.kind === 'user'`);
 * - `context_inject` — injected context messages (runtime context, skills, …);
 * - `non_user_input` — user-role messages that are neither human nor injected
 *                      (another Session's message, plugin relays, …);
 * - `session_log`    — every event's type + full `data` JSON.
 */

/** Every accepted `mode`, in documentation order. */
export const SEARCH_MODES = Object.freeze([
  'title',
  'context',
  'thinking',
  'tool_calls',
  'user_input',
  'context_inject',
  'non_user_input',
  'session_log'
])

/**
 * User-message sources that are injected context rather than a peer message.
 * Anything else that is not `user` is treated as non-user input.
 */
const INJECTED_SOURCES = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'system-reminder',
  'compaction',
  'compaction-summary'
])

/** Whether `value` is one of {@link SEARCH_MODES}. */
export function isSearchMode(value) {
  return typeof value === 'string' && SEARCH_MODES.includes(value)
}

/** Join the text blocks of a content array. */
function textOf(blocks) {
  const parts = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** Join the reasoning blocks of a content array. */
function reasoningOf(blocks) {
  const parts = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** Render one tool-call block (either wire shape) as searchable text. */
function callText(block) {
  const name = typeof block.name === 'string' ? block.name : ''
  const args = block.arguments !== undefined ? block.arguments : block.input
  const rendered = typeof args === 'string' ? args : JSON.stringify(args ?? null)
  return `${name} ${rendered}`.trim()
}

/** Render `data` as compact JSON without throwing on cycles. */
function jsonOf(data) {
  try {
    return JSON.stringify(data)
  } catch {
    return String(data)
  }
}

/**
 * Lazily project one Session's events onto one bucket.
 *
 * @param {readonly object[]} events - committed Session events (oldest first).
 * @param {string} mode - one of {@link SEARCH_MODES}.
 * @returns {IterableIterator<{ seq?: number, type: string, role?: string, text: string }>}
 *   generator of chunks that `mode` should search; empty text chunks are dropped.
 * @throws {Error} for an unknown mode.
 */
export function iterateChunks(events, mode) {
  if (!isSearchMode(mode)) {
    throw new Error(`Unknown search mode "${String(mode)}"; use ${SEARCH_MODES.join(' / ')}.`)
  }
  return projectChunks(events, mode)
}

/**
 * Generator body for {@link iterateChunks}: yields one chunk at a time so a
 * large Session never has to materialise every searchable text at once.
 */
function* projectChunks(events, mode) {
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    const type = typeof event.type === 'string' ? event.type : 'unknown'
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}

    if (mode === 'session_log') {
      yield { seq, type, text: `${type} ${jsonOf(data)}` }
      continue
    }

    if (mode === 'title') {
      if (type === 'session/title' && typeof data.title === 'string') {
        if (data.title.length > 0) yield { seq, type, text: data.title }
      }
      continue
    }

    if (mode === 'user_input' || mode === 'context_inject' || mode === 'non_user_input') {
      if (type !== 'user/message') continue
      const kind = typeof data.source?.kind === 'string' ? data.source.kind : 'unknown'
      const bucket = kind === 'user'
        ? 'user_input'
        : (INJECTED_SOURCES.has(kind) ? 'context_inject' : 'non_user_input')
      if (bucket !== mode) continue
      const text = textOf(data.content)
      if (text.length > 0) yield { seq, type, role: 'user', text }
      continue
    }

    if (mode === 'tool_calls') {
      if (type === 'tool/call') {
        const name = typeof data.name === 'string' ? data.name : ''
        const args = typeof data.arguments === 'string' ? data.arguments : jsonOf(data.arguments ?? null)
        const text = `${name} ${args}`.trim()
        if (text.length > 0) yield { seq, type, role: 'tool', text }
        continue
      }
      if (type === 'assistant/message') {
        for (const block of Array.isArray(data.message?.content) ? data.message.content : []) {
          if (block !== null && typeof block === 'object' && (block.type === 'tool-call' || block.type === 'tool_use')) {
            const text = callText(block)
            if (text.length > 0) yield { seq, type, role: 'assistant', text }
          }
        }
      }
      continue
    }

    if (mode === 'thinking') {
      if (type !== 'assistant/message') continue
      const text = reasoningOf(data.message?.content)
      if (text.length > 0) yield { seq, type, role: 'assistant', text }
      continue
    }

    if (mode === 'context') {
      if (type === 'assistant/message') {
        const text = textOf(data.message?.content)
        if (text.length > 0) yield { seq, type, role: 'assistant', text }
        continue
      }
      if (type === 'tool/result') {
        const content = data.message?.content ?? data.content
        const text = textOf(content)
        if (text.length > 0) yield { seq, type, role: 'tool', text }
      }
    }
  }
}

/**
 * Project one Session's events onto one bucket.
 *
 * @param {readonly object[]} events - committed Session events (oldest first).
 * @param {string} mode - one of {@link SEARCH_MODES}.
 * @returns {{ seq?: number, type: string, role?: string, text: string }[]} chunks
 *   that `mode` should search; empty text chunks are dropped.
 * @throws {Error} for an unknown mode.
 */
export function collectChunks(events, mode) {
  return Array.from(iterateChunks(events, mode))
}

/**
 * Find every match of `pattern` in `text`.
 *
 * The expression is global; zero-length matches advance by one character so a
 * pattern like `a*` cannot loop forever. Each result carries a bounded snippet
 * around the match for the model to read.
 *
 * @param {RegExp} regex - the compiled pattern (its `g` flag is set here).
 * @param {string} text - text to search.
 * @param {{ radius?: number, limit?: number }} [options] - snippet context on each side and an optional match cap.
 * @returns {{ index: number, length: number, match: string, snippet: string }[]} matches.
 */
export function findAll(regex, text, options = {}) {
  const radius = typeof options.radius === 'number' && options.radius >= 0 ? options.radius : 60
  const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : Infinity
  // Compile once per call at worst; the tool's own path passes the shared
  // global expression from `compilePattern`, so no chunk is recompiled.
  const scanner = regex.global === true ? regex : new RegExp(regex.source, `${regex.flags}g`)
  const matches = []
  scanner.lastIndex = 0
  let found = scanner.exec(text)
  while (found !== null && matches.length < limit) {
    const index = found.index
    const match = found[0]
    const start = Math.max(0, index - radius)
    const end = Math.min(text.length, index + match.length + radius)
    const head = start > 0 ? '…' : ''
    const tail = end < text.length ? '…' : ''
    matches.push({ index, length: match.length, match, snippet: `${head}${text.slice(start, end)}${tail}` })
    if (match.length === 0) scanner.lastIndex = index + 1
    found = scanner.exec(text)
  }
  return matches
}

/**
 * Resolve the model-supplied `limit` into an inclusive `[start, end]` window.
 *
 * A number `N` selects the first N entries (`0..N-1`). An object `{ s, e }` is
 * an inclusive slice: a missing `s` starts at the beginning, a missing `e` runs
 * to the end, and a negative index counts from the end (`-1` is the last entry,
 * so `{ s: 0, e: -1 }` selects everything).
 *
 * @param {unknown} spec - the raw `limit` argument.
 * @param {number} total - how many entries exist.
 * @returns {{ start: number, end: number }} inclusive bounds; `end < start`
 *   means the window is empty.
 */
export function resolveSlice(spec, total) {
  const size = Number.isInteger(total) && total > 0 ? total : 0
  if (typeof spec === 'number' && Number.isInteger(spec)) {
    const end = Math.min(Math.max(spec, 0), size) - 1
    return { start: 0, end: end < 0 ? -1 : end }
  }
  let start = 0
  let end = size - 1
  if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
    if (Number.isInteger(spec.s)) start = spec.s
    if (Number.isInteger(spec.e)) end = spec.e
  }
  if (start < 0) start = size + start
  if (end < 0) end = size + end
  start = Math.max(0, Math.min(start, size))
  end = Math.min(end, size - 1)
  return { start, end: end < start ? start - 1 : end }
}

/**
 * Compile one model-supplied pattern.
 *
 * @param {string} pattern - regular expression source.
 * @param {boolean} caseSensitive - keep the caller's case when true.
 * @returns {RegExp} the compiled expression (no global flag needed by callers).
 * @throws {Error} when the pattern is empty or invalid.
 */
export function compilePattern(pattern, caseSensitive) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('pattern must be a non-empty regular expression.')
  }
  try {
    // The global flag is part of the compiled form: `findAll` reuses this one
    // object for every chunk and only resets `lastIndex`.
    return new RegExp(pattern, `${caseSensitive === true ? '' : 'i'}g`)
  } catch (error) {
    throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Escape every regular-expression metacharacter so text matches literally. */
export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Compile one literal text search into a global expression.
 *
 * Literal mode keeps the same non-overlapping match, snippet and Unicode
 * case-folding behaviour as regex mode, but every metacharacter in the input
 * is escaped so it matches itself only.
 *
 * @param {string} pattern - literal text to find.
 * @param {boolean} caseSensitive - keep the caller's case when true.
 * @returns {RegExp} the compiled literal matcher.
 * @throws {Error} when the text is empty.
 */
export function compileLiteralPattern(pattern, caseSensitive) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('pattern must be non-empty search text.')
  }
  return new RegExp(escapeRegExp(pattern), `${caseSensitive === true ? '' : 'i'}g`)
}

/**
 * Compile a search request with the regex switch applied.
 *
 * @param {string} pattern - literal text (default) or regular expression.
 * @param {{ regex?: boolean, caseSensitive?: boolean }} [options]
 *   regex defaults to false (normal text search).
 * @returns {{ regex: RegExp, regexMode: boolean, literal: { needle: string, caseSensitive: boolean } | null }}
 *   the compiled matcher plus literal metadata when regex mode is off.
 */
export function compileMatcher(pattern, options = {}) {
  const regexMode = options.regex === true
  const caseSensitive = options.caseSensitive === true
  if (regexMode) {
    return { regex: compilePattern(pattern, caseSensitive), regexMode: true, literal: null }
  }
  return {
    regex: compileLiteralPattern(pattern, caseSensitive),
    regexMode: false,
    literal: { needle: pattern, caseSensitive }
  }
}
