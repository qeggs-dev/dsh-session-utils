/**
 * Lightweight query index for on-disk Session logs.
 *
 * The Session log stays authoritative: this module never stores the log's raw
 * event content. Each index entry covers one frame-aligned compressed byte
 * range (a "block" of one or more concatenated Zstandard frames) and records:
 *
 * - the compressed byte offset and length of the block;
 * - the earlier block where the first JSONL line overlapping the block starts
 *   (a line may span Zstandard frames / blocks);
 * - an 8-bit mask of which search modes can yield a chunk in the block;
 * - a compact character-bigram and character-trigram Bloom filter over the
 *   exact projected chunk texts of every mode in the block (case-folded with
 *   the same canonicalization as the JavaScript non-Unicode `i` regex flag),
 *   so literal search can skip blocks that cannot contain the needle without
 *   ever producing a false negative;
 * - title events (block index + value) so a scan that skips title blocks still
 *   reports the same title as a full scan.
 *
 * The header also records SHA-256 probes over the covered byte range and the
 * covered size, allowing incremental append updates and detecting rewrites or
 * truncations. Every file is written atomically with a SHA-256 trailer; any
 * read, validation, write, or parse failure simply leaves the caller on its
 * original streaming scan path.
 *
 * @module @qeggs-dev/dsh-session-utils/search-index
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'

import { SEARCH_MODES, collectChunks } from './search.js'

/** Current on-disk index format version. */
export const SEARCH_INDEX_VERSION = 1
/** Directory name used under the DSH profile directory by the Host. */
export const SEARCH_INDEX_DIR_NAME = 'search-index'
/** Target compressed bytes per frame-aligned block. */
export const SEARCH_INDEX_BLOCK_BYTES = 8 * 1024
/** Logs smaller than this are scanned directly (Host default). */
export const SEARCH_INDEX_MIN_LOG_BYTES = 256 * 1024
/** Logs larger than this are scanned directly to bound build memory. */
export const SEARCH_INDEX_MAX_LOG_BYTES = 256 * 1024 * 1024
/** Default total cache budget for generated index files (Host default). */
export const SEARCH_INDEX_MAX_CACHE_BYTES = 256 * 1024 * 1024
/** If a literal query's candidate ranges cover more than this share of the
 * covered bytes, the scanner falls back to its batched full-file streaming. */
export const SEARCH_INDEX_CANDIDATE_RATIO = 0.65

const MAGIC = Buffer.from('SUIDX01\0', 'latin1')
const RECORD_HEADER_BYTES = 24
const ZSTD_MAGIC_U32 = 0xFD2FB528
const PROBE_BYTES = 64 * 1024
/** Bloom sizing: target bits per sampled unique n-gram, bounded per block. */
const BITS_PER_GRAM = 2.4
const TG_MIN_BYTES = 16
const TG_MAX_BYTES = 32768
const BG_MIN_BYTES = 8
const BG_MAX_BYTES = 16384

/**
 * Canonicalize one UTF-16 code unit exactly like the ECMAScript
 * `Canonicalize` operation for non-Unicode ignore-case regex matching:
 * uppercase it, keep the original when uppercasing changes the code-unit
 * length, and do not map a non-ASCII character onto ASCII.
 */
let FOLD = null

/** Build the 65536-entry case-fold table lazily, only when an index is used. */
function foldTable() {
  if (FOLD !== null) return FOLD
  const table = new Uint16Array(65536)
  for (let code = 0; code < 65536; code += 1) {
    if (code < 128) {
      table[code] = code >= 97 && code <= 122 ? code - 32 : code
    } else {
      const upper = String.fromCharCode(code).toUpperCase()
      if (upper.length !== 1) {
        table[code] = code
      } else {
        const mapped = upper.charCodeAt(0)
        table[code] = mapped < 128 ? code : mapped
      }
    }
  }
  FOLD = table
  return table
}

/** SHA-256 hex digest of a Buffer. */
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Map a 32-bit hash into `[0, bits)` without division (exact for bits <= 2^20). */
function fastRange(hash, bits) {
  return Math.floor((hash * bits) / 4294967296)
}

function bigramHash(first, second) {
  let hash = Math.imul(0x811c9dc5 ^ first, 0x01000193)
  hash = Math.imul(hash ^ second, 0x01000193)
  return hash >>> 0
}

function trigramHash(first, second, third) {
  let hash = Math.imul(0x811c9dc5 ^ first, 0x01000193)
  hash = Math.imul(hash ^ second, 0x01000193)
  hash = Math.imul(hash ^ third, 0x01000193)
  return hash >>> 0
}

function secondHash(hash) {
  return Math.imul(hash ^ (hash >>> 15), 0x85ebca6b) >>> 0
}

/** Add the folded bigrams and trigrams of one chunk text to the block blooms. */
function addTextToBlooms(bgBits, tgBits, text) {
  const length = text.length
  if (length === 0) return
  const fold = foldTable()
  const bgTotal = bgBits.length * 8
  const tgTotal = tgBits.length * 8
  let prev2 = 0
  let prev1 = 0
  for (let index = 0; index < length; index += 1) {
    const code = fold[text.charCodeAt(index)]
    if (index >= 1 && bgTotal > 0) {
      const hash = bigramHash(prev1, code)
      const hash2 = secondHash(hash)
      let position = fastRange(hash, bgTotal)
      bgBits[position >>> 3] |= 1 << (position & 7)
      position = fastRange(hash2, bgTotal)
      bgBits[position >>> 3] |= 1 << (position & 7)
    }
    if (index >= 2 && tgTotal > 0) {
      const hash = trigramHash(prev2, prev1, code)
      const hash2 = secondHash(hash)
      let position = fastRange(hash, tgTotal)
      tgBits[position >>> 3] |= 1 << (position & 7)
      position = fastRange(hash2, tgTotal)
      tgBits[position >>> 3] |= 1 << (position & 7)
    }
    prev2 = prev1
    prev1 = code
  }
}

/** Precompute the folded n-gram hash pairs of a literal needle once. */
function prepareNeedleGrams(needle) {
  const length = needle.length
  const kind = length === 2 ? 2 : length >= 3 ? 3 : 0
  if (kind === 0) return { kind: 0, pairs: new Uint32Array(0) }
  const fold = foldTable()
  const folded = new Uint16Array(length)
  for (let index = 0; index < length; index += 1) folded[index] = fold[needle.charCodeAt(index)]
  const count = length - kind + 1
  const pairs = new Uint32Array(count * 2)
  for (let index = 0; index < count; index += 1) {
    const hash = kind === 2
      ? bigramHash(folded[index], folded[index + 1])
      : trigramHash(folded[index], folded[index + 1], folded[index + 2])
    pairs[index * 2] = hash
    pairs[index * 2 + 1] = secondHash(hash)
  }
  return { kind, pairs }
}

/** Whether a bloom byte range contains the given pair of hash positions. */
function bloomHasPair(buffer, offset, byteLength, hash, hash2) {
  if (byteLength <= 0) return false
  const bits = byteLength * 8
  let position = fastRange(hash, bits)
  if ((buffer[offset + (position >>> 3)] & (1 << (position & 7))) === 0) return false
  position = fastRange(hash2, bits)
  return (buffer[offset + (position >>> 3)] & (1 << (position & 7))) !== 0
}

/** Match a prepared needle against one block's bloom filters. */
function blockMatchesGrams(index, block, grams) {
  if (grams.kind === 0) return true
  const bgBytes = index.bgBytes[block]
  const tgBytes = index.tgBytes[block]
  const bloomStart = index.bloomOffsets[block]
  if (grams.kind === 2) {
    if (bgBytes <= 0) return false
    for (let position = 0; position < grams.pairs.length; position += 2) {
      if (!bloomHasPair(index.buffer, bloomStart, bgBytes, grams.pairs[position], grams.pairs[position + 1])) return false
    }
    return true
  }
  if (tgBytes <= 0) return false
  const tgStart = bloomStart + bgBytes
  for (let position = 0; position < grams.pairs.length; position += 2) {
    if (!bloomHasPair(index.buffer, tgStart, tgBytes, grams.pairs[position], grams.pairs[position + 1])) return false
  }
  return true
}

/**
 * Pick the blocks that may contain a match of the compiled matcher in `mode`.
 *
 * The result is always a superset: literal queries use the mode mask plus the
 * case-folded character n-gram Bloom filter; regex queries (and one-character
 * literals) use the mode mask only.
 *
 * @param {object} index - loaded index.
 * @param {string} mode - search mode.
 * @param {{ literal?: { needle: string } | null }} matcher - compiled matcher.
 * @returns {number[]} candidate block indices in ascending order.
 */
export function selectCandidateBlocks(index, mode, matcher) {
  const modeIndex = SEARCH_MODES.indexOf(mode)
  if (modeIndex < 0) return []
  const modeBit = 1 << modeIndex
  const literal = matcher !== null && typeof matcher === 'object' ? matcher.literal : null
  const grams = literal !== null && literal !== undefined && typeof literal.needle === 'string'
    ? prepareNeedleGrams(literal.needle)
    : { kind: 0, pairs: new Uint32Array(0) }
  const candidates = []
  for (let block = 0; block < index.blockCount; block += 1) {
    if ((index.modeMask[block] & modeBit) === 0) continue
    if (grams.kind !== 0 && !blockMatchesGrams(index, block, grams)) continue
    candidates.push(block)
  }
  return candidates
}

/** The newest title recorded in the index, or undefined. */
export function latestIndexTitle(index) {
  const titles = index?.header?.titles
  if (!Array.isArray(titles) || titles.length === 0) return undefined
  return titles[titles.length - 1][1]
}

/** The newest title at or before `block`, or undefined. */
export function indexTitleUpToBlock(index, block) {
  const titles = index?.header?.titles
  if (!Array.isArray(titles)) return undefined
  let title
  for (const entry of titles) {
    if (Array.isArray(entry) && typeof entry[0] === 'number' && entry[0] <= block) title = entry[1]
    else break
  }
  return title
}

/** Read exactly `length` bytes at `position` from an open fd. */
/** The last block of the original scanner's decompression batch containing `block`. */
export function indexBatchEndBlock(index, block) {
  const batches = index?.header?.batches
  if (!Array.isArray(batches)) return block
  for (const entry of batches) {
    if (Array.isArray(entry) && entry[0] <= block && block <= entry[1]) return entry[1]
  }
  return block
}

/** Validate the batch-boundary table stored in the header. */
function validateBatches(header) {
  if (!Array.isArray(header.batches)) return false
  if (header.blocks === 0) return header.batches.length === 0
  let expected = 0
  for (const entry of header.batches) {
    if (!Array.isArray(entry) || entry.length < 4) return false
    const [start, end, offset, count] = entry
    if (!Number.isInteger(start) || !Number.isInteger(end) || !Number.isInteger(offset) || !Number.isInteger(count)) return false
    if (start !== expected || end < start || end >= header.blocks || offset < 0 || count <= 0) return false
    expected = end + 1
  }
  return expected === header.blocks
}

function readExact(fd, position, length) {
  const buffer = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, position + read)
    if (n <= 0) throw new Error('unexpected end of file')
    read += n
  }
  return buffer
}

/** Write a whole Buffer to an open fd sequentially. */
function writeAll(fd, buffer) {
  let written = 0
  while (written < buffer.length) {
    const n = writeSync(fd, buffer, written, buffer.length - written)
    if (n <= 0) throw new Error('short write')
    written += n
  }
}

/** Parse the Zstandard frame headers/bodies in `buffer` without decompressing. */
function parseZstdFrames(buffer, baseOffset) {
  const frames = []
  let position = 0
  while (position < buffer.length) {
    const start = position
    if (position + 4 > buffer.length) throw Object.assign(new Error('truncated zstd magic'), { code: 'INVALID_FRAMES' })
    if (buffer.readUInt32LE(position) !== ZSTD_MAGIC_U32) {
      throw Object.assign(new Error('unexpected zstd frame magic'), { code: 'INVALID_FRAMES' })
    }
    position += 4
    if (position >= buffer.length) throw Object.assign(new Error('truncated zstd frame header'), { code: 'INVALID_FRAMES' })
    const descriptor = buffer[position]
    position += 1
    const fcsFlag = descriptor >>> 6
    const singleSegment = (descriptor >>> 5) & 1
    const checksumFlag = (descriptor >>> 2) & 1
    const dictFlag = descriptor & 3
    if (!singleSegment) {
      if (position + 1 > buffer.length) throw Object.assign(new Error('truncated window descriptor'), { code: 'INVALID_FRAMES' })
      position += 1
    }
    const dictBytes = dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4
    position += dictBytes
    const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
    position += fcsBytes
    if (position > buffer.length) throw Object.assign(new Error('truncated zstd frame header'), { code: 'INVALID_FRAMES' })
    while (true) {
      if (position + 3 > buffer.length) throw Object.assign(new Error('truncated zstd block header'), { code: 'INVALID_FRAMES' })
      const header = buffer[position] | (buffer[position + 1] << 8) | (buffer[position + 2] << 16)
      position += 3
      const last = header & 1
      const type = (header >>> 1) & 3
      const size = header >>> 3
      if (type === 3) throw Object.assign(new Error('reserved zstd block type'), { code: 'INVALID_FRAMES' })
      position += type === 1 ? 1 : size
      if (position > buffer.length) throw Object.assign(new Error('truncated zstd block'), { code: 'INVALID_FRAMES' })
      if (last) break
    }
    if (checksumFlag) position += 4
    if (position > buffer.length) throw Object.assign(new Error('truncated zstd checksum'), { code: 'INVALID_FRAMES' })
    frames.push({ offset: baseOffset + start, length: position - start })
  }
  return frames
}

/** Distinct probe ranges covering the start, middle, and end of a byte range. */
function probeRanges(size) {
  if (size <= 0) return []
  const length = Math.min(PROBE_BYTES, size)
  const offsets = size <= PROBE_BYTES ? [0] : [0, Math.floor((size - length) / 2), size - length]
  const unique = []
  for (const offset of offsets) {
    if (!unique.some((entry) => entry.o === offset && entry.l === length)) unique.push({ o: offset, l: length })
  }
  return unique
}

function probesFromBuffer(buffer) {
  return probeRanges(buffer.length).map(({ o, l }) => ({
    o,
    l,
    h: sha256Hex(buffer.subarray(o, o + l))
  }))
}

function probesFromFile(path, size) {
  if (size <= 0) return []
  const fd = openSync(path, 'r')
  try {
    return probeRanges(size).map(({ o, l }) => ({ o, l, h: sha256Hex(readExact(fd, o, l)) }))
  } finally {
    closeSync(fd)
  }
}

function probesMatch(path, probes) {
  if (!Array.isArray(probes) || probes.length === 0) return true
  let fd
  try {
    fd = openSync(path, 'r')
    for (const probe of probes) {
      if (probe === null || typeof probe !== 'object') return false
      if (!Number.isInteger(probe.o) || !Number.isInteger(probe.l) || probe.l < 0 || typeof probe.h !== 'string') return false
      const hash = sha256Hex(readExact(fd, probe.o, probe.l))
      if (hash !== probe.h) return false
    }
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best effort.
      }
    }
  }
}

/**
 * Estimate the distinct bigram/trigram density over all projected chunks with
 * a fixed-bitset linear-counting pass. Distinct n-gram density varies widely
 * between natural text/code and high-entropy tool payloads, so sizing blooms
 * from the observed distinct count keeps the index compact without saturating
 * on large JSON/base64 blocks.
 */
const COUNT_BITS = 1 << 19
function estimateGramRatios(texts, totalChars) {
  if (totalChars <= 0) return { bigramRatio: 0, trigramRatio: 0 }
  const fold = foldTable()
  const byteLength = COUNT_BITS >>> 3
  const bigramBits = new Uint8Array(byteLength)
  const trigramBits = new Uint8Array(byteLength)
  const mask = byteLength - 1
  for (const text of texts) {
    const length = text.length
    let prev2 = 0
    let prev1 = 0
    for (let index = 0; index < length; index += 1) {
      const code = fold[text.charCodeAt(index)]
      if (index >= 1) {
        const hash = bigramHash(prev1, code)
        bigramBits[(hash >>> 3) & mask] |= 1 << (hash & 7)
      }
      if (index >= 2) {
        const hash = trigramHash(prev2, prev1, code)
        trigramBits[(hash >>> 3) & mask] |= 1 << (hash & 7)
      }
      prev2 = prev1
      prev1 = code
    }
  }
  const distinctEstimate = (bits) => {
    const words = new Uint32Array(bits.buffer, bits.byteOffset, byteLength >>> 2)
    let ones = 0
    for (let word = 0; word < words.length; word += 1) {
      let x = words[word]
      if (x === 0) continue
      x -= (x >>> 1) & 0x55555555
      x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
      ones += ((((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24) >>> 0
    }
    if (ones >= COUNT_BITS) return COUNT_BITS
    const occupied = ones / COUNT_BITS
    const estimate = occupied >= 0.999 ? COUNT_BITS : -COUNT_BITS * Math.log(1 - occupied)
    return estimate
  }
  const denominator = Math.max(1, totalChars)
  return {
    bigramRatio: Math.min(1, distinctEstimate(bigramBits) / denominator),
    trigramRatio: Math.min(1, distinctEstimate(trigramBits) / denominator)
  }
}

/** Build bloom sizes for a block from its chunk texts and total character count. */
function bloomSizesForTexts(texts, chars) {
  if (chars <= 0) return { bgBytes: 0, tgBytes: 0 }
  const { bigramRatio, trigramRatio } = estimateGramRatios(texts, chars)
  const tgBytes = Math.max(TG_MIN_BYTES, Math.min(TG_MAX_BYTES, Math.ceil((chars * trigramRatio * BITS_PER_GRAM) / 8)))
  const bgBytes = Math.max(BG_MIN_BYTES, Math.min(BG_MAX_BYTES, Math.ceil((chars * bigramRatio * BITS_PER_GRAM) / 8)))
  return { bgBytes, tgBytes }
}

/** Encode one block record into a Buffer. */
function encodeRecord({ offset, length, firstLineFrom, bgBytes, tgBytes, modeMask, bgBloom, tgBloom }) {
  const record = Buffer.allocUnsafe(RECORD_HEADER_BYTES + bgBytes + tgBytes)
  const low = offset % 4294967296
  const high = Math.floor(offset / 4294967296)
  record.writeUInt32LE(low >>> 0, 0)
  record.writeUInt32LE(high >>> 0, 4)
  record.writeUInt32LE(length >>> 0, 8)
  record.writeUInt32LE(firstLineFrom >>> 0, 12)
  record.writeUInt16LE(bgBytes, 16)
  record.writeUInt16LE(tgBytes, 18)
  record[20] = modeMask
  record[21] = 0
  record.writeUInt16LE(0, 22)
  if (bgBytes > 0) record.set(bgBloom, RECORD_HEADER_BYTES)
  if (tgBytes > 0) record.set(tgBloom, RECORD_HEADER_BYTES + bgBytes)
  return record
}

/** Parse one full event line into the block collector. */
function absorbLine(line, blockIndex, titles, collector) {
  if (line.length === 0) return
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  if (event === null || typeof event !== 'object') return
  if (event.type === 'session/title' && event.data !== null && typeof event.data === 'object' && typeof event.data.title === 'string') {
    titles.push([blockIndex, event.data.title])
  }
  for (let modeIndex = 0; modeIndex < SEARCH_MODES.length; modeIndex += 1) {
    const mode = SEARCH_MODES[modeIndex]
    for (const chunk of collectChunks([event], mode)) {
      collector.modeMask |= 1 << modeIndex
      collector.texts.push(chunk.text)
      collector.chars += chunk.text.length
    }
  }
}

function emptyBlockCollector() {
  return { modeMask: 0, texts: [], chars: 0 }
}

/** Turn a finished block's collected chunks into its record Buffer. */
function finishBlockRecord({ block, baseOffset, collector, firstLineFrom, titles }) {
  const recordLength = block.end - block.start
  if (recordLength <= 0 || recordLength > 0xFFFFFFFF) throw Object.assign(new Error('invalid block length'), { code: 'INVALID_FRAMES' })
  const { bgBytes, tgBytes } = bloomSizesForTexts(collector.texts, collector.chars)
  const bgBits = new Uint8Array(bgBytes)
  const tgBits = new Uint8Array(tgBytes)
  for (const text of collector.texts) addTextToBlooms(bgBits, tgBits, text)
  collector.texts.length = 0
  const encoded = encodeRecord({
    offset: block.start - baseOffset,
    length: recordLength,
    firstLineFrom,
    bgBytes,
    tgBytes,
    modeMask: collector.modeMask,
    bgBloom: bgBits,
    tgBloom: tgBits
  })
  // Offset is stored relative to the file start; callers pass baseOffset = 0
  // and absolute block.start. This guard catches accidental misuse.
  return encoded
}

/** Load and validate the sidecar index file for `logPath`. */
export function readIndexFile(logPath, indexDir) {
  if (typeof indexDir !== 'string' || indexDir === '') return { ok: false, missing: true }
  const file = indexFilePath(indexDir, logPath)
  let buffer
  try {
    buffer = readFileSync(file)
  } catch (error) {
    return { ok: false, missing: error?.code === 'ENOENT', error: String(error?.message ?? error) }
  }
  try {
    const parsed = parseIndexBuffer(buffer)
    return { ok: true, index: parsed, path: file }
  } catch (error) {
    return { ok: false, corrupt: true, error: String(error?.message ?? error) }
  }
}

/** Parse and validate an index file image. Throws on malformed input. */
export function parseIndexBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12 + 32) throw new Error('index too short')
  if (!buffer.subarray(0, 8).equals(MAGIC)) throw new Error('bad index magic')
  const headerLength = buffer.readUInt32LE(8)
  const headerEnd = 12 + headerLength
  if (headerLength <= 0 || headerEnd + 32 > buffer.length) throw new Error('bad header length')
  let header
  try {
    header = JSON.parse(buffer.toString('utf8', 12, headerEnd))
  } catch {
    throw new Error('corrupt index header')
  }
  if (header === null || typeof header !== 'object') throw new Error('corrupt index header')
  if (header.v !== SEARCH_INDEX_VERSION) throw new Error('unsupported index version')
  if (!Number.isInteger(header.blocks) || header.blocks < 0) throw new Error('bad block count')
  if (!Number.isFinite(header.covered) || header.covered < 0) throw new Error('bad covered size')
  if (!Number.isInteger(header.recordsBytes) || header.recordsBytes < 0) throw new Error('bad records size')
  if (!validateBatches(header)) throw new Error('bad batch table')
  if (headerEnd + header.recordsBytes + 32 !== buffer.length) throw new Error('index size mismatch')
  const expectedDigest = buffer.subarray(buffer.length - 32)
  const actualDigest = createHash('sha256').update(buffer.subarray(0, buffer.length - 32)).digest()
  if (!actualDigest.equals(expectedDigest)) throw new Error('index checksum mismatch')
  const recordsStart = headerEnd
  const recordsEnd = headerEnd + header.recordsBytes
  const blockCount = header.blocks
  const offsets = new Float64Array(blockCount)
  const lengths = new Uint32Array(blockCount)
  const firstLineFrom = new Uint32Array(blockCount)
  const bgBytes = new Uint16Array(blockCount)
  const tgBytes = new Uint16Array(blockCount)
  const modeMask = new Uint8Array(blockCount)
  const bloomOffsets = new Uint32Array(blockCount)
  const recordPositions = new Uint32Array(blockCount + 1)
  recordPositions[0] = recordsStart
  let position = recordsStart
  let expectedOffset = 0
  for (let block = 0; block < blockCount; block += 1) {
    if (position + RECORD_HEADER_BYTES > recordsEnd) throw new Error('truncated record header')
    const low = buffer.readUInt32LE(position)
    const high = buffer.readUInt32LE(position + 4)
    const offset = low + high * 4294967296
    const length = buffer.readUInt32LE(position + 8)
    const first = buffer.readUInt32LE(position + 12)
    const bg = buffer.readUInt16LE(position + 16)
    const tg = buffer.readUInt16LE(position + 18)
    const mask = buffer[position + 20]
    position += RECORD_HEADER_BYTES
    if (offset !== expectedOffset) throw new Error('non-contiguous block offsets')
    if (length <= 0) throw new Error('empty block')
    if (first > block) throw new Error('bad firstLineFrom')
    if (position + bg + tg > recordsEnd) throw new Error('truncated bloom data')
    offsets[block] = offset
    lengths[block] = length
    firstLineFrom[block] = first
    bgBytes[block] = bg
    tgBytes[block] = tg
    modeMask[block] = mask
    bloomOffsets[block] = position
    position += bg + tg
    expectedOffset = offset + length
    recordPositions[block + 1] = position
  }
  if (position !== recordsEnd) throw new Error('trailing record bytes')
  if (blockCount > 0 && expectedOffset !== header.covered) throw new Error('covered size mismatch')
  if (blockCount === 0 && header.covered !== 0) throw new Error('empty index with covered bytes')
  return {
    header,
    buffer,
    blockCount,
    offsets,
    lengths,
    firstLineFrom,
    bgBytes,
    tgBytes,
    modeMask,
    bloomOffsets,
    recordPositions,
    recordsStart,
    recordsEnd
  }
}

/** Stably serialize a log path to one index filename. */
export function indexFilePath(indexDir, logPath) {
  const digest = sha256Hex(Buffer.from(resolve(logPath), 'utf8'))
  return join(indexDir, digest + '.sui')
}

/** Write the index atomically with a SHA-256 trailer and prune the cache. */
function writeIndexAtomic(indexDir, logPath, header, recordParts, maxCacheBytes) {
  mkdirSync(indexDir, { recursive: true })
  const target = indexFilePath(indexDir, logPath)
  const temporary = target + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
  let fd
  try {
    const headerJson = Buffer.from(JSON.stringify(header), 'utf8')
    const prefix = Buffer.allocUnsafe(12)
    MAGIC.copy(prefix, 0)
    prefix.writeUInt32LE(headerJson.length, 8)
    const hash = createHash('sha256')
    hash.update(prefix)
    hash.update(headerJson)
    fd = openSync(temporary, 'w')
    writeAll(fd, prefix)
    writeAll(fd, headerJson)
    for (const part of recordParts) {
      if (part === undefined || part.length === 0) continue
      hash.update(part)
      writeAll(fd, part)
    }
    const digest = hash.digest()
    writeAll(fd, digest)
    closeSync(fd)
    fd = undefined
    try {
      renameSync(temporary, target)
    } catch {
      try {
        unlinkSync(target)
      } catch {
        // Target may not exist.
      }
      renameSync(temporary, target)
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best effort.
      }
    }
    try {
      unlinkSync(temporary)
    } catch {
      // Best effort.
    }
    throw error
  }
  pruneIndexCache(indexDir, maxCacheBytes, target)
  return target
}

/** Delete oldest index files when the cache exceeds its byte budget. */
function pruneIndexCache(indexDir, maxCacheBytes, keepTarget) {
  if (!Number.isFinite(maxCacheBytes) || maxCacheBytes < 0) return
  let names
  try {
    names = readdirSync(indexDir)
  } catch {
    return
  }
  const entries = []
  let total = 0
  for (const name of names) {
    if (!name.endsWith('.sui')) continue
    const file = join(indexDir, name)
    try {
      const stat = statSync(file)
      entries.push({ file, size: stat.size, mtimeMs: stat.mtimeMs })
      total += stat.size
    } catch {
      // Skip files removed concurrently.
    }
  }
  if (total <= maxCacheBytes) return
  entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
  const target = Math.floor(maxCacheBytes * 0.9)
  for (const entry of entries) {
    if (total <= target) break
    if (keepTarget !== undefined && entry.file === keepTarget) continue
    try {
      unlinkSync(entry.file)
      total -= entry.size
    } catch {
      // Ignore concurrent removal.
    }
  }
}

/** Read and shape-check only the header prefix of an index file. */
function readIndexHeaderFile(indexDir, logPath) {
  if (typeof indexDir !== 'string' || indexDir === '') return { ok: false, missing: true }
  const file = indexFilePath(indexDir, logPath)
  let total
  try {
    total = statSync(file).size
  } catch (error) {
    return { ok: false, missing: error?.code === 'ENOENT', error: String(error?.message ?? error) }
  }
  try {
    if (total < 12 + 32) throw new Error('index too short')
    const fd = openSync(file, 'r')
    let prefix
    let headerBuffer
    try {
      prefix = readExact(fd, 0, 12)
      if (!prefix.subarray(0, 8).equals(MAGIC)) throw new Error('bad index magic')
      const headerLength = prefix.readUInt32LE(8)
      if (headerLength <= 0 || 12 + headerLength + 32 > total) throw new Error('bad header length')
      headerBuffer = readExact(fd, 12, headerLength)
    } finally {
      closeSync(fd)
    }
    const header = JSON.parse(headerBuffer.toString('utf8'))
    if (header === null || typeof header !== 'object') throw new Error('corrupt index header')
    if (header.v !== SEARCH_INDEX_VERSION) throw new Error('unsupported index version')
    if (!Number.isInteger(header.blocks) || header.blocks < 0) throw new Error('bad block count')
    if (!Number.isFinite(header.covered) || header.covered < 0) throw new Error('bad covered size')
    if (!Array.isArray(header.probes)) throw new Error('bad probes')
    if (!validateBatches(header)) throw new Error('bad batch table')
    return { ok: true, file, header, total }
  } catch (error) {
    return { ok: false, corrupt: true, error: String(error?.message ?? error) }
  }
}

/** Determine whether an index header still matches the log on disk. */
function checkHeaderFreshness(path, header, stat) {
  let current
  try {
    current = stat ?? statSync(path)
  } catch {
    return 'stale'
  }
  if (!Number.isFinite(header.covered) || current.size < header.covered) return 'stale'
  if (!probesMatch(path, header.probes)) return 'stale'
  if (current.size === header.covered) return 'fresh'
  return 'append'
}

/** Determine whether a loaded index still matches the log on disk. */
export function checkIndexFreshness(path, index, stat) {
  return checkHeaderFreshness(path, index.header, stat)
}

/**
 * Build or incrementally update the sidecar index for one log.
 *
 * @param {string} path - Session log path.
 * @param {{ indexDir: string, force?: boolean, blockBytes?: number, maxCacheBytes?: number, existingIndex?: object }} options
 * @returns {{ status: 'built' | 'updated' | 'unchanged', blockCount: number, covered: number, indexBytes: number }}
 */
export function buildLogIndex(path, options = {}) {
  const indexDir = options.indexDir
  if (typeof indexDir !== 'string' || indexDir === '') throw new Error('indexDir is required')
  const blockBytes = Number.isFinite(options.blockBytes) && options.blockBytes > 0 ? options.blockBytes : SEARCH_INDEX_BLOCK_BYTES
  const stat = statSync(path)
  const size = stat.size
  let existing
  if (options.force !== true) {
    if (options.existingIndex !== undefined) existing = options.existingIndex
    else {
      const loaded = readIndexFile(path, indexDir)
      if (loaded.ok) existing = loaded.index
    }
  }
  if (existing !== undefined && existing !== null) {
    if (existing.header.covered === size && probesMatch(path, existing.header.probes)) {
      return { status: 'unchanged', blockCount: existing.blockCount, covered: existing.header.covered, indexBytes: existing.buffer.length }
    }
  }

  let keepBlocks = 0
  let regionStart = 0
  let prefixRecords = Buffer.alloc(0)
  let oldTitles = []
  let regionBuffer
  let incremental = false
  let keptBatches = []
  let continueBatch = false
  if (existing !== undefined && existing !== null && options.force !== true) {
    const fresh = checkIndexFreshness(path, existing, stat)
    if (fresh === 'append') {
      incremental = true
      const existingBatches = Array.isArray(existing.header.batches) ? existing.header.batches : []
      const tailClean = existing.header.endsWithNewline !== false
      if (!tailClean) {
        let tail = existing.header.tailBlock
        if (!Number.isInteger(tail) || tail < 0 || tail >= existing.blockCount) tail = existing.blockCount - 1
        if (tail >= 0) {
          let guard = 0
          while (existing.firstLineFrom[tail] !== tail && guard < existing.blockCount + 1) {
            tail = existing.firstLineFrom[tail]
            guard += 1
          }
          keepBlocks = tail
        }
        // A reindexed suffix must start at a clean line boundary that is also
        // a block boundary of the original scanner's decompression batch, so
        // batch metadata and line carries stay consistent.
        let guard = 0
        while (keepBlocks > 0 && guard < existing.blockCount + 16) {
          guard += 1
          let changed = false
          if (keepBlocks < existing.blockCount && existing.firstLineFrom[keepBlocks] !== keepBlocks) {
            const next = existing.firstLineFrom[keepBlocks]
            if (next < keepBlocks) {
              keepBlocks = next
              changed = true
            }
          }
          for (const entry of existingBatches) {
            if (Array.isArray(entry) && entry[0] < keepBlocks && keepBlocks <= entry[1]) {
              keepBlocks = entry[0]
              changed = true
            }
          }
          if (!changed) break
        }
      } else {
        keepBlocks = existing.blockCount
        continueBatch = true
      }
      keptBatches = existingBatches
        .filter((entry) => Array.isArray(entry) && entry[1] < keepBlocks)
        .map((entry) => ({ s: entry[0], e: entry[1], o: entry[2], f: entry[3] }))
      regionStart = keepBlocks < existing.blockCount ? existing.offsets[keepBlocks] : existing.header.covered
      prefixRecords = existing.buffer.subarray(existing.recordsStart, existing.recordPositions[keepBlocks])
      oldTitles = Array.isArray(existing.header.titles)
        ? existing.header.titles.filter((entry) => Array.isArray(entry) && entry[0] < keepBlocks)
        : []
      if (regionStart < 0 || regionStart > size || (keepBlocks < existing.blockCount && keepBlocks > 0 && existing.firstLineFrom[keepBlocks] !== keepBlocks)) {
        incremental = false
        keepBlocks = 0
        keptBatches = []
        continueBatch = false
        regionStart = 0
        prefixRecords = Buffer.alloc(0)
        oldTitles = []
      }
    }
  }
  if (incremental) {
    const length = size - regionStart
    if (length <= 0) {
      return { status: 'unchanged', blockCount: existing.blockCount, covered: existing.header.covered, indexBytes: existing.buffer.length }
    }
    const fd = openSync(path, 'r')
    try {
      regionBuffer = readExact(fd, regionStart, length)
    } finally {
      closeSync(fd)
    }
  } else {
    keepBlocks = 0
    oldTitles = []
    prefixRecords = Buffer.alloc(0)
    regionBuffer = readFileSync(path)
    regionStart = 0
  }

  const frames = parseZstdFrames(regionBuffer, regionStart)
  if (regionBuffer.length > 0 && frames.length === 0) throw Object.assign(new Error('no zstd frames found'), { code: 'INVALID_FRAMES' })
  const grouped = []
  const batches = keptBatches.map((entry) => ({ ...entry }))
  let currentBlock = null
  let currentBatch = continueBatch && batches.length > 0 && batches[batches.length - 1].e === keepBlocks - 1
    ? batches[batches.length - 1]
    : null
  for (const frame of frames) {
    // Match the original scanner's batch grouping (512 KiB compressed or
    // 2048 frames per batch) so a stopped scan can report the same title.
    const belongs = currentBatch !== null &&
      currentBatch.f < 2048 &&
      frame.offset - currentBatch.o < 512 * 1024
    if (!belongs) {
      if (currentBlock !== null) {
        grouped.push(currentBlock)
        currentBlock = null
      }
      const blockIndex = keepBlocks + grouped.length
      currentBlock = { start: frame.offset, end: frame.offset + frame.length }
      currentBatch = { s: blockIndex, e: blockIndex, o: frame.offset, f: 0 }
      batches.push(currentBatch)
    } else if (currentBlock === null) {
      const blockIndex = keepBlocks + grouped.length
      currentBlock = { start: frame.offset, end: frame.offset + frame.length }
      currentBatch.e = blockIndex
    } else if (currentBlock.end - currentBlock.start >= blockBytes) {
      grouped.push(currentBlock)
      const blockIndex = keepBlocks + grouped.length
      currentBlock = { start: frame.offset, end: frame.offset + frame.length }
      currentBatch.e = blockIndex
    } else {
      currentBlock.end = frame.offset + frame.length
    }
    currentBatch.f += 1
  }
  if (currentBlock !== null) grouped.push(currentBlock)

  const newRecords = []
  const titles = oldTitles.slice()
  let pending = ''
  let pendingStartBlock = null
  let tailBlock = null
  let endsWithNewline = true
  let lastGlobalBlock = keepBlocks - 1
  for (let local = 0; local < grouped.length; local += 1) {
    const block = grouped[local]
    const globalBlock = keepBlocks + local
    lastGlobalBlock = globalBlock
    const compressed = regionBuffer.subarray(block.start - regionStart, block.end - regionStart)
    let text
    try {
      text = zstdDecompressSync(compressed).toString('utf8')
    } catch (error) {
      throw Object.assign(new Error('zstd decode failed: ' + String(error?.message ?? error)), { code: 'INVALID_FRAMES' })
    }
    const hadCarry = pending.length > 0
    const carryStart = hadCarry ? pendingStartBlock : globalBlock
    const source = hadCarry ? pending + text : text
    const pieces = source.split('\n')
    pending = pieces.pop() ?? ''
    if (pending.length > 0) pendingStartBlock = pieces.length > 0 ? globalBlock : carryStart
    else pendingStartBlock = null
    const collector = emptyBlockCollector()
    for (const line of pieces) absorbLine(line, globalBlock, titles, collector)
    const isLast = local === grouped.length - 1
    if (isLast && pending.length > 0) {
      absorbLine(pending, globalBlock, titles, collector)
      tailBlock = pendingStartBlock
      endsWithNewline = false
      pending = ''
    }
    const record = finishBlockRecord({
      block: { start: block.start, end: block.end },
      baseOffset: 0,
      collector,
      firstLineFrom: carryStart,
      titles
    })
    newRecords.push(record)
  }
  if (grouped.length === 0) {
    endsWithNewline = true
    tailBlock = null
  } else if (endsWithNewline !== false) {
    endsWithNewline = true
  }
  const covered = regionStart + regionBuffer.length
  const allBlocks = keepBlocks + newRecords.length
  const totalRecordsBytes = prefixRecords.length + newRecords.reduce((sum, record) => sum + record.length, 0)
  const probes = regionStart === 0
    ? probesFromBuffer(regionBuffer)
    : probesFromFile(path, covered)
  const header = {
    v: SEARCH_INDEX_VERSION,
    covered,
    mtimeMs: stat.mtimeMs,
    blocks: allBlocks,
    recordsBytes: totalRecordsBytes,
    probes,
    endsWithNewline,
    tailBlock,
    titles,
    batches: batches.map((entry) => [entry.s, entry.e, entry.o, entry.f]),
    builtAt: Date.now()
  }
  const recordParts = prefixRecords.length > 0 ? [prefixRecords, ...newRecords] : newRecords
  const target = writeIndexAtomic(indexDir, path, header, recordParts, options.maxCacheBytes)
  let indexBytes = 0
  try {
    indexBytes = statSync(target).size
  } catch {
    indexBytes = totalRecordsBytes + 12 + JSON.stringify(header).length + 32
  }
  return {
    status: incremental ? 'updated' : 'built',
    blockCount: allBlocks,
    covered,
    indexBytes
  }
}

/**
 * Resolve the usable index for one scan, applying the configured build policy.
 *
 * - `background`: use a fresh index, incrementally update an appended index,
 *   or ask the Host to schedule a rebuild (returns `pending: true`); never
 *   blocks a query on a full build.
 * - `sync`: build/rebuild synchronously (used by tests and explicit callers).
 * - `never`: only use an already-fresh index (regex scans and read-only uses).
 *
 * @param {string} path - log path.
 * @param {{ indexDir?: string, indexBuild?: string, indexMinBytes?: number, indexMaxLogBytes?: number, indexBlockBytes?: number, indexMaxCacheBytes?: number }} options
 * @returns {{ index: object | null, pending: boolean }}
 */
export function ensureIndexForScan(path, options = {}) {
  const indexDir = options.indexDir
  if (typeof indexDir !== 'string' || indexDir === '') return { index: null, pending: false }
  const buildMode = options.indexBuild === 'sync' ? 'sync' : options.indexBuild === 'never' ? 'never' : 'background'
  const minBytes = Number.isFinite(options.indexMinBytes) ? options.indexMinBytes : 0
  const maxBytes = Number.isFinite(options.indexMaxLogBytes) ? options.indexMaxLogBytes : SEARCH_INDEX_MAX_LOG_BYTES
  let stat
  try {
    stat = statSync(path)
  } catch {
    return { index: null, pending: false }
  }
  if (stat.size < minBytes || stat.size > maxBytes) return { index: null, pending: false }

  const buildOptions = {
    indexDir,
    blockBytes: options.indexBlockBytes,
    maxCacheBytes: options.indexMaxCacheBytes
  }
  const rebuildOrPending = (force) => {
    if (buildMode === 'never') return { index: null, pending: false }
    if (buildMode === 'background') return { index: null, pending: true }
    try {
      buildLogIndex(path, { ...buildOptions, ...(force === true ? { force: true } : {}) })
    } catch {
      return { index: null, pending: false }
    }
    const reloaded = readIndexFile(path, indexDir)
    if (reloaded.ok && checkHeaderFreshness(path, reloaded.index.header, statSync(path)) === 'fresh') {
      return { index: reloaded.index, pending: false }
    }
    return { index: null, pending: false }
  }

  const headerRead = readIndexHeaderFile(indexDir, path)
  if (!headerRead.ok) return rebuildOrPending(headerRead.corrupt === true)
  const freshness = checkHeaderFreshness(path, headerRead.header, stat)
  if (freshness === 'fresh') {
    const loaded = readIndexFile(path, indexDir)
    if (loaded.ok) return { index: loaded.index, pending: false }
    return rebuildOrPending(true)
  }
  if (freshness === 'append') {
    if (buildMode === 'never') return { index: null, pending: false }
    const loaded = readIndexFile(path, indexDir)
    if (!loaded.ok) return rebuildOrPending(true)
    try {
      buildLogIndex(path, { ...buildOptions, existingIndex: loaded.index })
    } catch {
      return { index: null, pending: false }
    }
    const reloaded = readIndexFile(path, indexDir)
    if (reloaded.ok && checkHeaderFreshness(path, reloaded.index.header, statSync(path)) === 'fresh') {
      return { index: reloaded.index, pending: false }
    }
    return { index: null, pending: false }
  }
  return rebuildOrPending(true)
}

// ── Background index builder (single worker, unref'd) ──────────────────────

const background = {
  active: null,
  activePaths: new Set(),
  pending: new Map(),
  idleWaiters: []
}

function settleBackgroundWaiters() {
  if (background.active !== null || background.pending.size > 0) return
  const waiters = background.idleWaiters.splice(0)
  for (const resolveWaiter of waiters) resolveWaiter()
}

function launchBackgroundWorker() {
  if (background.active !== null || background.pending.size === 0) return
  const tasks = []
  for (const [path, options] of background.pending) {
    tasks.push({ path, ...options })
  }
  background.pending.clear()
  for (const task of tasks) background.activePaths.add(task.path)
  let worker
  try {
    worker = new Worker(new URL('./search-index-worker.js', import.meta.url), {
      workerData: { tasks },
      resourceLimits: { maxOldGenerationSizeMb: 128 }
    })
  } catch {
    for (const task of tasks) background.activePaths.delete(task.path)
    settleBackgroundWaiters()
    return
  }
  background.active = worker
  if (typeof worker.unref === 'function') worker.unref()
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    if (background.active === worker) background.active = null
    for (const task of tasks) background.activePaths.delete(task.path)
    if (background.pending.size > 0) launchBackgroundWorker()
    settleBackgroundWaiters()
  }
  worker.on('exit', finish)
  worker.on('error', finish)
}

/**
 * Queue paths for background index building (deduplicated, one worker).
 * A path already being built is skipped; new paths wait for the active worker.
 *
 * @param {Iterable<string>} paths - log paths.
 * @param {{ indexDir: string, blockBytes?: number, maxCacheBytes?: number }} options
 * @returns {boolean} whether anything was queued.
 */
export function requestBackgroundIndexBuild(paths, options = {}) {
  if (typeof options.indexDir !== 'string' || options.indexDir === '') return false
  let added = false
  for (const path of Array.isArray(paths) ? paths : [paths]) {
    if (typeof path !== 'string' || path === '') continue
    if (background.activePaths.has(path) || background.pending.has(path)) continue
    background.pending.set(path, {
      indexDir: options.indexDir,
      ...(Number.isFinite(options.blockBytes) ? { blockBytes: options.blockBytes } : {}),
      ...(Number.isFinite(options.maxCacheBytes) ? { maxCacheBytes: options.maxCacheBytes } : {})
    })
    added = true
  }
  if (added) launchBackgroundWorker()
  return added
}

/** Resolve once no background index worker is active or queued. */
export function awaitBackgroundIndexBuilds() {
  if (background.active === null && background.pending.size === 0) return Promise.resolve()
  return new Promise((resolveWaiter) => {
    background.idleWaiters.push(resolveWaiter)
  })
}
