/**
 * Streaming scan over one on-disk Session log.
 *
 * A Session log is a concatenated Zstandard frame container holding JSONL
 * events. This module decompresses the frames in bounded batches, parses only
 * the event types the requested search mode can match, projects those events
 * onto searchable chunks and matches the pattern as it goes. Each batch is
 * released before the next one, so peak memory depends on the batch size, not
 * on how large the whole decompressed log is. A reached match budget stops the
 * scan mid-file without decoding the rest.
 *
 * It is shared by the worker pool and the main-thread fallback (when a worker
 * fails), so both paths have identical matching and memory behaviour.
 *
 * @module @qeggs-dev/dsh-session-utils/search-log
 */

import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

import { collectChunks, compileMatcher, escapeRegExp, findAll } from './search.js'

/** Zstandard frame magic number (little-endian). */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** Compressed bytes grouped into one native zstd call (bounded decoded memory). */
const BATCH_COMPRESSED_BYTES = 512 * 1024
/** Upper bound on frames concatenated into one native zstd call. */
const BATCH_MAX_FRAMES = 2048

/**
 * Event types each mode can use, plus `session/title` (needed for the Session
 * title returned with every scan). Matching lines are parsed as JSON; other
 * lines are skipped without allocating an event object. `session_log` matches
 * every event, so it has no line filter.
 *
 * `type` is serialized compactly by JSON.stringify (`"type":"..."`); the
 * pattern also tolerates whitespace in case a log was pretty-printed.
 */
const PREFILTER_TYPES = {
  title: 'session/title',
  context: 'session/title|assistant/message|tool/result',
  thinking: 'session/title|assistant/message',
  tool_calls: 'session/title|tool/call|assistant/message',
  user_input: 'session/title|user/message',
  context_inject: 'session/title|user/message',
  non_user_input: 'session/title|user/message'
}
const PREFILTERS = Object.freeze(Object.fromEntries(
  Object.entries(PREFILTER_TYPES).map(([mode, types]) => [mode, new RegExp(`"type"\\s*:\\s*"(?:${types})"`)])
))

/** Matches the title marker so title metadata is always parsed. */
const TITLE_MARKER = /"type"\s*:\s*"session\/title"/

/**
 * Build a conservative raw-line literal prefilter for normal text search.
 *
 * A literal query that contains no JSON-escaped characters (quotes, backslashes
 * or control characters) appears verbatim in the raw JSONL line whenever it
 * occurs inside a single decoded text value. Modes whose projected chunk joins
 * separate fields (tool_calls joins name + arguments with a space; session_log
 * prefixes the type and uses the serialized data JSON) additionally reject
 * whitespace (and braces for session_log) so a match spanning a join boundary
 * always falls back to parsing the line. Returning null disables the prefilter.
 *
 * @param {string} mode - search mode.
 * @param {string} needle - literal search text.
 * @param {boolean} caseSensitive - whether case must match exactly.
 * @returns {{ needle: string, regex: RegExp } | null}
 */
export function createLiteralLinePrefilter(mode, needle, caseSensitive) {
  if (typeof needle !== 'string' || needle.length === 0) return null
  if (mode !== 'session_log' && !(mode in PREFILTER_TYPES)) return null
  for (const char of needle) {
    const code = char.codePointAt(0)
    if (code < 0x20 || code === 0x7f) return null
    if (char === '"' || char === '\\') return null
  }
  if ((mode === 'tool_calls' || mode === 'session_log') && /\s/u.test(needle)) return null
  if (mode === 'session_log' && /[{}]/u.test(needle)) return null
  return {
    needle,
    regex: new RegExp(escapeRegExp(needle), caseSensitive === true ? '' : 'i')
  }
}

/**
 * Decompress one concatenated-Zstandard buffer in bounded batches, yielding
 * UTF-8 JSONL text.
 *
 * Node's sync zstd decoder accepts concatenated frames in one call, so batching
 * hundreds of small frames cuts the per-call overhead that otherwise dominates
 * a log with tens of thousands of append frames.
 *
 * Compressed payloads can accidentally contain the four magic bytes: a batch
 * boundary that cut through a frame fails to decode and is shrunk to the
 * previous magic boundary; a single remaining candidate falls back to scanning
 * forward for the real frame end. Normal logs stay on the batched fast path.
 *
 * @param {Buffer} buffer - raw file bytes.
 * @param {() => boolean} shouldStop - cooperative cancellation check.
 * @yields {string} decoded JSONL text for one batch of complete frames.
 */
function* decompressBatches(buffer, shouldStop) {
  const starts = []
  let at = buffer.indexOf(ZSTD_MAGIC)
  while (at !== -1) {
    starts.push(at)
    at = buffer.indexOf(ZSTD_MAGIC, at + ZSTD_MAGIC.length)
  }
  let index = 0
  while (index < starts.length) {
    if (shouldStop()) return
    const batchStart = starts[index]
    let endIndex = index + 1
    while (endIndex < starts.length && starts[endIndex] - batchStart < BATCH_COMPRESSED_BYTES && endIndex - index < BATCH_MAX_FRAMES) {
      endIndex += 1
    }
    let decoded
    let nextIndex
    while (true) {
      const end = endIndex < starts.length ? starts[endIndex] : buffer.length
      try {
        decoded = zstdDecompressSync(buffer.subarray(batchStart, end))
        nextIndex = endIndex < starts.length ? endIndex : starts.length
        break
      } catch (error) {
        if (endIndex - index > 1) {
          endIndex -= 1
          continue
        }
        // The only candidate boundary lies inside this frame's payload: walk
        // forward until a slice decompresses as a complete frame.
        let searchFrom = batchStart + ZSTD_MAGIC.length
        while (true) {
          const candidate = buffer.indexOf(ZSTD_MAGIC, searchFrom)
          const frameEnd = candidate === -1 ? buffer.length : candidate
          try {
            decoded = zstdDecompressSync(buffer.subarray(batchStart, frameEnd))
            const found = candidate === -1 ? -1 : starts.indexOf(candidate, index + 1)
            nextIndex = found === -1 ? starts.length : found
            break
          } catch (inner) {
            if (candidate === -1) throw inner
            searchFrom = candidate + ZSTD_MAGIC.length
          }
        }
        break
      }
    }
    yield decoded.toString('utf8')
    index = nextIndex
  }
}

/**
 * Scan one on-disk Session log for a pattern.
 *
 * @param {string} path - on-disk concatenated-zstd JSONL log.
 * @param {{ mode: string, pattern: string, regex?: boolean, caseSensitive?: boolean, maxMatches: number, shouldStop?: () => boolean }} options
 *   scan settings; `regex` defaults to false (literal text search).
 * @returns {{ title?: string, count: number, matches: object[], aborted: boolean }}
 *   matches in log order (oldest first), capped at `maxMatches`.
 */
export function scanLogFile(path, options) {
  const mode = options.mode
  const caseSensitive = options.caseSensitive === true
  const matcher = compileMatcher(options.pattern, { regex: options.regex === true, caseSensitive })
  const regex = matcher.regex
  const maxMatches = options.maxMatches
  const shouldStop = options.shouldStop ?? (() => false)
  const filter = PREFILTERS[mode] ?? null
  const literalPrefilter = matcher.literal === null
    ? null
    : createLiteralLinePrefilter(mode, matcher.literal.needle, caseSensitive)
  const buffer = readFileSync(path)
  if (shouldStop()) return { count: 0, matches: [], aborted: true }
  let title
  let pending = ''
  let count = 0
  let full = false
  const matches = []

  const noteTitle = (event) => {
    if (event !== null && typeof event === 'object' && event.type === 'session/title' && typeof event.data?.title === 'string') {
      title = event.data.title
    }
  }

  const applyEvents = (events) => {
    if (events.length === 0) return
    for (const chunk of collectChunks(events, mode)) {
      if (full) break
      if (shouldStop()) return
      const remaining = maxMatches - count
      if (remaining <= 0) {
        full = true
        break
      }
      for (const hit of findAll(regex, chunk.text, { limit: remaining })) {
        if (count >= maxMatches) {
          full = true
          break
        }
        count += 1
        matches.push({
          ...(chunk.seq === undefined ? {} : { seq: chunk.seq }),
          type: chunk.type,
          ...(chunk.role === undefined ? {} : { role: chunk.role }),
          match: hit.match,
          snippet: hit.snippet
        })
      }
    }
  }

  const parseLine = (line) => {
    if (line.length === 0) return undefined
    if (filter !== null && !filter.test(line)) return undefined
    if (literalPrefilter !== null && !TITLE_MARKER.test(line) && !literalPrefilter.regex.test(line)) {
      return undefined
    }
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }

  // Parse the complete lines of one batch; an unterminated tail carries over
  // to the next batch (or is parsed as the final line at EOF).
  const consumeFrame = (text) => {
    const source = pending.length > 0 ? pending + text : text
    const pieces = source.split('\n')
    pending = pieces.pop() ?? ''
    if (pieces.length === 0) return
    const events = []
    for (const line of pieces) {
      const event = parseLine(line)
      if (event === undefined) continue
      noteTitle(event)
      events.push(event)
    }
    applyEvents(events)
  }

  for (const text of decompressBatches(buffer, shouldStop)) {
    if (shouldStop()) return { count: 0, matches: [], aborted: true }
    consumeFrame(text)
    if (full) break
  }
  if (shouldStop()) return { count: 0, matches: [], aborted: true }
  if (!full && pending.length > 0) {
    const line = pending
    pending = ''
    const event = parseLine(line)
    if (event !== undefined) {
      noteTitle(event)
      applyEvents([event])
    }
  }
  return {
    ...(title === undefined ? {} : { title }),
    count,
    matches,
    aborted: false
  }
}
