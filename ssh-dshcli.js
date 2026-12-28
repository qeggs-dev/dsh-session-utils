/**
 * Built-in `ssh-dshcli` session provider.
 *
 * It operates DSH sessions on another machine through a saved dsh-ssh target:
 * dsh-ssh owns the credential store, host-key pinning, SSH transport and
 * audit trail; this module turns remote `dsh` CLI runs and the remote session
 * log into the Session Utils provider interface.
 *
 * @module @qeggs-dev/dsh-session-utils/ssh-dshcli
 */

import { randomUUID } from 'node:crypto'

/** Namespace advertised by this provider. */
export const SSH_DSHCLI_NAMESPACE = 'ssh-dshcli'

/** Remote scratch directory owned by this provider (inside the command-prefix environment). */
const REMOTE_ROOT = '/tmp/dsh-session-utils-ssh-dshcli'

/** Default timeout of one remote helper call. */
const HELPER_TIMEOUT_MS = 30000
const MAX_WAIT_BUDGET_MS = 580000
const MAX_REMOTE_CAPTURE = 4 * 1024 * 1024
const MAX_REMOTE_ERROR = 65536

/** Clamp an optional millisecond timeout. */
function timeoutOf(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

/** Single-quote one value for a POSIX shell. */
export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

/** Normalize the persisted ssh-dshcli configuration. */
export function normalizeSshDshcliConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
  return {
    target: text(source.target, 128),
    commandPrefix: text(source.commandPrefix, 200),
    dshHome: text(source.dshHome, 200)
  }
}

/** Validate one configuration submitted by the settings page. */
export function validateSshDshcliConfig(raw) {
  const config = normalizeSshDshcliConfig(raw)
  if (/[\u0000-\u001f\u007f]/.test(config.target + config.commandPrefix + config.dshHome)) {
    throw new Error('ssh-dshcli configuration must not contain control characters.')
  }
  if (config.target !== '' && !/^[\w.@:+-]+$/u.test(config.target)) {
    throw new Error('ssh-dshcli target must be a saved dsh-ssh target id.')
  }
  return config
}

/**
 * Source of the small Node helper run on the remote machine.
 *
 * It uses only Node built-ins and writes one JSON document to stdout, so the
 * local side never needs the remote session storage layout or zstd details.
 */
const REMOTE_SCRIPT = [
  "'use strict'",
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  "const os = require('node:os')",
  "const zlib = require('node:zlib')",
  "const A = globalThis.__ARGS || {}",
  "function out(value) { process.stdout.write(JSON.stringify(value)) }",
  "function fail(message) { out({ ok: false, error: String(message) }) }",
  "function dshHome() {",
  "  let raw = typeof A.dshHome === 'string' && A.dshHome.trim() !== '' ? A.dshHome.trim() : (process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))",
  "  if (raw === '~') raw = os.homedir()",
  "  else if (raw.startsWith('~/') || raw.startsWith('~\\\\')) raw = path.join(os.homedir(), raw.slice(2))",
  "  return raw",
  "}",
  "function readEvents(file) {",
  "  const raw = fs.readFileSync(file)",
  "  let text",
  "  if (file.endsWith('.zstd')) {",
  "    if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('remote Node lacks zstdDecompressSync; Node 24+ is required')",
  "    text = zlib.zstdDecompressSync(raw).toString('utf8')",
  "  } else text = raw.toString('utf8')",
  "  const events = []",
  "  for (const line of text.split(/\\r?\\n/)) {",
  "    if (line.trim() === '') continue",
  "    try { const value = JSON.parse(line); if (value && typeof value === 'object') events.push(value) } catch {}",
  "  }",
  "  return events",
  "}",
  "function pickLog(dir) {",
  "  let names = []",
  "  try { names = fs.readdirSync(dir) } catch { return undefined }",
  "  const logs = names.filter((name) => /^session.*\\.jsonl(?:\\.zstd)?$/.test(name)).map((name) => path.join(dir, name))",
  "  let best, bestMtime = -1",
  "  for (const file of logs) {",
  "    let mtime = 0",
  "    try { mtime = fs.statSync(file).mtimeMs } catch {}",
  "    if (mtime > bestMtime || (mtime === bestMtime && file.endsWith('.zstd'))) { best = file; bestMtime = mtime }",
  "  }",
  "  return best",
  "}",
  "function sessionDirs() {",
  "  const root = path.join(dshHome(), 'sessions')",
  "  let workspaces = []",
  "  try { workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()) } catch { return [] }",
  "  const list = []",
  "  for (const ws of workspaces) {",
  "    const wsDir = path.join(root, ws.name)",
  "    let dirs = []",
  "    try { dirs = fs.readdirSync(wsDir, { withFileTypes: true }).filter((e) => e.isDirectory()) } catch { continue }",
  "    for (const d of dirs) {",
  "      const dir = path.join(wsDir, d.name)",
  "      const log = pickLog(dir)",
  "      if (log !== undefined) list.push({ id: d.name, log })",
  "    }",
  "  }",
  "  return list",
  "}",
  "function textOf(blocks) {",
  "  if (!Array.isArray(blocks)) return ''",
  "  const parts = []",
  "  for (const block of blocks) if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)",
  "  return parts.join('\\n').trim()",
  "}",
  "function summarize(events, logPath) {",
  "  const header = events.find((event) => event && event.type === 'session') || {}",
  "  let title, firstSeq, lastSeq, firstTime, lastTime",
  "  const eventTypes = {}",
  "  let turns = 0, assistantMessages = 0, userMessages = 0, toolCalls = 0, toolResults = 0, textChars = 0",
  "  for (const event of events) {",
  "    if (typeof event.type === 'string') eventTypes[event.type] = (eventTypes[event.type] || 0) + 1",
  "    if (typeof event.seq === 'number') { if (firstSeq === undefined || event.seq < firstSeq) firstSeq = event.seq; if (lastSeq === undefined || event.seq > lastSeq) lastSeq = event.seq }",
  "    if (typeof event.time === 'number') { if (firstTime === undefined || event.time < firstTime) firstTime = event.time; if (lastTime === undefined || event.time > lastTime) lastTime = event.time }",
  "    if (event.type === 'session/title' && event.data && typeof event.data.title === 'string' && event.data.title !== '') title = event.data.title",
  "    if (event.type === 'turn/start') turns += 1",
  "    if (event.type === 'assistant/message') { assistantMessages += 1; textChars += textOf(event.data && event.data.message && event.data.message.content).length }",
  "    if (event.type === 'user/message') userMessages += 1",
  "    if (event.type === 'tool/call') toolCalls += 1",
  "    if (event.type === 'tool/result') toolResults += 1",
  "  }",
  "  let mtime = 0",
  "  try { mtime = fs.statSync(logPath).mtimeMs } catch {}",
  "  const stats = { events: events.length, turns, assistantMessages, userMessages, toolCalls, toolResults, textChars }",
  "  if (firstSeq !== undefined) stats.firstSeq = firstSeq",
  "  if (lastSeq !== undefined) stats.lastSeq = lastSeq",
  "  if (firstTime !== undefined) stats.firstTime = firstTime",
  "  if (lastTime !== undefined) stats.lastTime = lastTime",
  "  return { header, title, stats, eventTypes, createdAt: typeof header.createdAt === 'number' ? header.createdAt : undefined, updatedAt: lastTime !== undefined ? lastTime : mtime }",
  "}",
  "try {",
  "  if (A.action === 'ping') {",
  "    const dirs = sessionDirs()",
  "    out({ ok: true, home: dshHome(), node: process.version, count: dirs.length })",
  "  } else if (A.action === 'list') {",
  "    const all = []",
  "    for (const item of sessionDirs()) {",
  "      try {",
  "        const s = summarize(readEvents(item.log), item.log)",
  "        const sessionId = typeof s.header.id === 'string' && s.header.id !== '' ? s.header.id : item.id",
  "        const row = { sessionId, updatedAt: s.updatedAt, stats: s.stats }",
  "        if (s.title) row.title = s.title",
  "        if (typeof s.header.cwd === 'string') row.cwd = s.header.cwd",
  "        if (s.createdAt !== undefined) row.createdAt = s.createdAt",
  "        if (typeof s.header.origin === 'string') row.origin = s.header.origin",
  "        if (typeof s.header.parentSession === 'string') row.parentSessionId = s.header.parentSession",
  "        all.push(row)",
  "      } catch {}",
  "    }",
  "    all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))",
  "    const limit = Number.isInteger(A.limit) && A.limit > 0 ? Math.min(A.limit, 500) : 100",
  "    out({ ok: true, total: all.length, sessions: all.slice(0, limit) })",
  "  } else if (A.action === 'inspect' || A.action === 'history') {",
  "    const sessionId = typeof A.sessionId === 'string' ? A.sessionId : ''",
  "    const found = sessionDirs().find((item) => item.id === sessionId)",
  "    if (found === undefined) { out({ ok: true, exists: false, sessionId }); }",
  "    else {",
  "      const events = readEvents(found.log)",
  "      const s = summarize(events, found.log)",
  "      if (A.action === 'inspect') {",
  "        const header = {}",
  "        for (const key of ['id', 'createdAt', 'cwd', 'agentPreset', 'origin', 'parentSession', 'delegationDepth', 'isSeeded']) if (s.header[key] !== undefined) header[key] = s.header[key]",
  "        const value = { ok: true, exists: true, sessionId, header, stats: s.stats, eventTypes: s.eventTypes, updatedAt: s.updatedAt }",
  "        if (s.title) value.title = s.title",
  "        if (s.createdAt !== undefined) value.createdAt = s.createdAt",
  "        out(value)",
  "      } else {",
  "        const seqEvents = events.filter((event) => typeof event.seq === 'number')",
  "        let filtered = seqEvents",
  "        if (typeof A.throughSeq === 'number') filtered = filtered.filter((event) => event.seq <= A.throughSeq)",
  "        if (typeof A.beforeSeq === 'number') filtered = filtered.filter((event) => event.seq < A.beforeSeq)",
  "        const max = Number.isInteger(A.maxMessages) && A.maxMessages > 0 ? Math.min(A.maxMessages, 200) : 50",
  "        const page = filtered.slice(Math.max(0, filtered.length - max))",
  "        const value = { ok: true, exists: true, sessionId, cursor: page.length > 0 ? page[0].seq : 0, records: page, hasMore: filtered.length > page.length }",
  "        if (s.title) value.title = s.title",
  "        out(value)",
  "      }",
  "    }",
  "  } else fail('unknown action: ' + String(A.action))",
  "} catch (error) { fail(error && error.message ? error.message : error) }",
].join('\n')

/** Base64 of the remote helper, computed once per host process. */
const REMOTE_SCRIPT_B64 = Buffer.from(REMOTE_SCRIPT, 'utf8').toString('base64')

/** Prefix one command with the configured command prefix. */
function withPrefix(config, command) {
  const prefix = config.commandPrefix
  return prefix === '' ? command : prefix + ' ' + command
}

/** Build the command that runs the remote helper with JSON arguments. */
function remoteNodeCommand(config, args) {
  const code = 'globalThis.__ARGS=' + JSON.stringify(args) + ';eval(Buffer.from(' + JSON.stringify(REMOTE_SCRIPT_B64) + ",'base64').toString('utf8'))"
  return withPrefix(config, 'node -e ' + shellQuote(code))
}

/** Extract the first useful line from a remote error stream. */
function remoteFailure(label, result) {
  const detail = String(result?.stderr || result?.stdout || '').replace(/\s+/g, ' ').trim().slice(0, 400)
  if (result?.timedOut) return new Error(label + ' timed out after ' + (result.timeoutMs ?? 'the budget') + ' ms.')
  return new Error(label + ' failed' + (detail === '' ? '' : ': ' + detail))
}

/** One-line preview of a message for an approval card. */
function previewText(text, max = 80) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max) + '…'
}

/**
 * Create the ssh-dshcli provider bound to one dsh-ssh service and config getter.
 *
 * @param {object} deps - provider dependencies.
 * @param {object} deps.service - dsh-ssh `dshSsh` service ({ listTargets, exec }).
 * @param {() => object} deps.getConfig - current ssh-dshcli configuration.
 * @param {Function} deps.authorizeWrite - host write-approval gate.
 * @param {() => number} [deps.now] - clock for tests.
 * @returns {object} the provider object.
 */
export function createSshDshcliProvider(deps) {
  const { service, getConfig, authorizeWrite } = deps
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  /** Latest remote headless job per target/session. */
  const jobs = new Map()

  const normalize = () => normalizeSshDshcliConfig(getConfig())

  function configured() {
    const config = normalize()
    if (config.target === '') {
      throw new Error('ssh-dshcli is not configured: choose a saved dsh-ssh target in Settings -> 会话工具 -> 提供方 -> ssh-dshcli.')
    }
    return config
  }

  function jobKey(target, sessionId) {
    return target + '\u0000' + sessionId
  }

  async function runHelper(config, args, exec, timeoutMs, description) {
    const result = await service.exec(config.target, {
      command: remoteNodeCommand(config, args),
      timeoutMs: timeoutMs ?? HELPER_TIMEOUT_MS,
      maxBytes: MAX_REMOTE_CAPTURE,
      ...(exec && exec.signal !== undefined ? { signal: exec.signal } : {}),
      description: description ?? 'session-utils ssh-dshcli remote helper'
    })
    const text = typeof result?.stdout === 'string' ? result.stdout.trim() : ''
    let body
    try { body = JSON.parse(text) } catch {
      if (result?.timedOut) throw new Error('ssh-dshcli remote helper timed out.')
      throw remoteFailure('ssh-dshcli remote helper', result)
    }
    if (body === null || typeof body !== 'object') throw new Error('ssh-dshcli remote helper returned an invalid response.')
    if (body.ok !== true) throw new Error('ssh-dshcli remote helper: ' + String(body.error ?? 'unknown error'))
    return body
  }

  async function inspectRemote(config, sessionId, exec, purpose) {
    const body = await runHelper(config, { action: 'inspect', dshHome: config.dshHome, sessionId }, exec, HELPER_TIMEOUT_MS, purpose ?? 'session-utils ssh-dshcli inspect')
    if (body.exists !== true) {
      throw new Error('Session ' + sessionId + ' not found on remote target "' + config.target + '".')
    }
    return body
  }

  function iso(value) {
    return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : undefined
  }

  function statsOf(body) {
    const raw = body && body.stats !== null && typeof body.stats === 'object' ? body.stats : {}
    const int = (value) => typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
    return {
      events: int(raw.events),
      ...(typeof raw.firstSeq === 'number' ? { firstSeq: raw.firstSeq } : {}),
      ...(typeof raw.lastSeq === 'number' ? { lastSeq: raw.lastSeq } : {}),
      ...(typeof raw.firstTime === 'number' ? { firstTime: raw.firstTime } : {}),
      ...(typeof raw.lastTime === 'number' ? { lastTime: raw.lastTime } : {}),
      turns: int(raw.turns),
      assistantMessages: int(raw.assistantMessages),
      userMessages: int(raw.userMessages),
      toolCalls: int(raw.toolCalls),
      toolResults: int(raw.toolResults),
      textChars: int(raw.textChars)
    }
  }

  /** Parse the NDJSON run events emitted by `dsh headless --json`. */
  function parseRunOutput(stdout) {
    const events = []
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      if (line.trim() === '') continue
      try { const value = JSON.parse(line); if (value && typeof value === 'object') events.push(value) } catch {}
    }
    const texts = []
    let final, turnEnd
    for (const event of events) {
      if (event.type === 'text' && typeof event.text === 'string' && event.text !== '') texts.push(event.text)
      if (event.type === 'status' && event.phase === 'turn_end' && event.reason && typeof event.reason.kind === 'string') turnEnd = event.reason.kind
      if (event.type === 'final') {
        final = event
        if (event.reason && typeof event.reason.kind === 'string') turnEnd = event.reason.kind
      }
    }
    const finalText = final && typeof final.text === 'string' ? final.text : ''
    const text = finalText !== '' ? finalText : texts.join('\n')
    return { events, text, turnEnd, final }
  }

  /** One remote helper job path bundle. */
  function jobPaths(jobId) {
    const base = REMOTE_ROOT + '/' + jobId
    return { base, out: base + '.out', err: base + '.err', exit: base + '.exit', pid: base + '.pid' }
  }

  const provider = {
    async resolve(ref) {
      const sessionId = typeof ref === 'string' ? ref.trim() : ''
      if (sessionId === '' || sessionId.length > 200 || /[\u0000-\u001f\u007f]/.test(sessionId)) {
        throw new Error('ssh-dshcli needs a non-empty remote session id without control characters.')
      }
      return { sessionId, kind: 'session', path: [sessionId] }
    },

    async list(args, exec) {
      const config = configured()
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 100) : (deps.defaultListLimit?.() ?? 30)
      const body = await runHelper(config, { action: 'list', dshHome: config.dshHome, limit }, exec, HELPER_TIMEOUT_MS, 'session-utils ssh-dshcli list sessions')
      const rows = Array.isArray(body.sessions) ? body.sessions : []
      return {
        ok: true,
        total: typeof body.total === 'number' ? body.total : rows.length,
        sessions: rows.map((row) => ({
          sessionId: String(row.sessionId),
          ...(typeof row.title === 'string' && row.title !== '' ? { title: row.title } : {}),
          ...(typeof row.origin === 'string' ? { origin: row.origin } : {}),
          ...(typeof row.parentSessionId === 'string' ? { parentSessionId: row.parentSessionId } : {}),
          ...(iso(row.updatedAt) !== undefined ? { updatedAt: iso(row.updatedAt) } : {}),
          running: false,
          live: false,
          blank: false,
          self: false
        }))
      }
    },

    async exists(args, exec) {
      const config = configured()
      const sessionId = args.sessionId
      const body = await runHelper(config, { action: 'inspect', dshHome: config.dshHome, sessionId }, exec, HELPER_TIMEOUT_MS, 'session-utils ssh-dshcli exists')
      if (body.exists !== true) {
        return { ok: true, sessionId, exists: false, live: false, running: false, archived: false, readable: false }
      }
      const header = body.header !== null && typeof body.header === 'object' ? body.header : {}
      const createdAt = iso(body.createdAt)
      return {
        ok: true,
        sessionId,
        exists: true,
        live: false,
        running: false,
        archived: false,
        readable: true,
        blank: false,
        ...(typeof body.title === 'string' && body.title !== '' ? { title: body.title } : {}),
        ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
        ...(typeof header.parentSession === 'string' ? { parentSessionId: header.parentSession } : {}),
        ...(typeof header.agentPreset === 'string' ? { agentPreset: header.agentPreset } : {}),
        ...(createdAt !== undefined ? { createdAt } : {})
      }
    },

    async info(args, exec) {
      const config = configured()
      const sessionId = args.sessionId
      const body = await inspectRemote(config, sessionId, exec, 'session-utils ssh-dshcli info')
      const header = body.header !== null && typeof body.header === 'object' ? body.header : {}
      const createdAt = iso(body.createdAt)
      const updatedAt = iso(body.updatedAt)
      return {
        ok: true,
        sessionId,
        namespace: SSH_DSHCLI_NAMESPACE,
        ...(typeof body.title === 'string' && body.title !== '' ? { title: body.title } : {}),
        ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
        self: false,
        running: false,
        live: false,
        blank: false,
        archived: false,
        readable: true,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(typeof header.parentSession === 'string' ? { parentSessionId: header.parentSession } : {}),
        ...(typeof header.origin === 'string' ? { origin: header.origin } : {}),
        ...(typeof header.delegationDepth === 'number' ? { delegationDepth: header.delegationDepth } : {}),
        ...(typeof header.agentPreset === 'string' ? { agentPreset: header.agentPreset } : {}),
        ...(typeof header.isSeeded === 'boolean' ? { isSeeded: header.isSeeded } : {}),
        stats: statsOf(body),
        ...(body.eventTypes !== null && typeof body.eventTypes === 'object' && !Array.isArray(body.eventTypes) ? { eventTypes: body.eventTypes } : {})
      }
    },

    async history(args, exec) {
      const config = configured()
      const sessionId = args.sessionId
      const body = await runHelper(config, {
        action: 'history',
        dshHome: config.dshHome,
        sessionId,
        ...(Number.isInteger(args.before_seq) ? { beforeSeq: args.before_seq } : {}),
        ...(Number.isInteger(args.through_seq) ? { throughSeq: args.through_seq } : {}),
        ...(Number.isInteger(args.max_messages) ? { maxMessages: args.max_messages } : {})
      }, exec, HELPER_TIMEOUT_MS, 'session-utils ssh-dshcli history')
      if (body.exists !== true) throw new Error('Session ' + sessionId + ' not found on remote target "' + config.target + '".')
      return {
        ok: true,
        sessionId,
        ...(typeof body.title === 'string' && body.title !== '' ? { title: body.title } : {}),
        addressKind: 'session',
        cursor: typeof body.cursor === 'number' ? body.cursor : 0,
        records: Array.isArray(body.records) ? body.records : [],
        hasMore: body.hasMore === true
      }
    },

    async send(args, exec) {
      const config = configured()
      const sessionId = args.sessionId
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (text === '') throw new Error('text must not be empty.')
      if (args.callback === true) throw new Error('ssh-dshcli does not support callback on remote messages.')
      await authorizeWrite(exec, 'session_send', 'send a message to remote ssh-dshcli session ' + sessionId + ' via ' + config.target, {
        en: 'Send a message to remote Session ' + sessionId + ' via ' + config.target + ': "' + previewText(text) + '"?',
        zh: '经 ' + config.target + ' 向远端会话 ' + sessionId + ' 发送消息：「' + previewText(text) + '」？'
      })
      const info = await inspectRemote(config, sessionId, exec, 'session-utils ssh-dshcli inspect before send')
      const key = jobKey(config.target, sessionId)
      const existing = jobs.get(key)
      if (existing !== undefined) {
        const check = await service.exec(existing.target, {
          command: withPrefix({ commandPrefix: existing.commandPrefix }, 'sh -c ' + shellQuote('test -f ' + shellQuote(existing.paths.exit) + ' && printf DONE || printf PENDING')),
          timeoutMs: 15000,
          description: 'session-utils ssh-dshcli check previous run'
        })
        if (String(check?.stdout ?? '').trim() !== 'DONE') {
          throw new Error('A remote headless run is already in progress for Session ' + sessionId + '; wait for it with session_wait first.')
        }
        jobs.delete(key)
      }
      const jobId = 'j-' + randomUUID()
      const paths = jobPaths(jobId)
      const header = info.header !== null && typeof info.header === 'object' ? info.header : {}
      const cwd = typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : ''
      const script = [
        'mkdir -p ' + shellQuote(REMOTE_ROOT),
        cwd === '' ? 'true' : 'cd ' + shellQuote(cwd) + ' 2>/dev/null || true',
        '( printf %s ' + shellQuote(text) + ' | dsh --profile headless --json --session-id ' + shellQuote(sessionId) + ' > ' + shellQuote(paths.out) + ' 2> ' + shellQuote(paths.err) + '; echo $? > ' + shellQuote(paths.exit) + ' ) </dev/null >/dev/null 2>&1 & echo $! > ' + shellQuote(paths.pid)
      ].join('; ')
      const launched = await service.exec(config.target, {
        command: withPrefix(config, 'sh -c ' + shellQuote(script)),
        timeoutMs: 20000,
        maxBytes: 65536,
        ...(exec && exec.signal !== undefined ? { signal: exec.signal } : {}),
        description: 'session-utils ssh-dshcli start remote headless run'
      })
      if (launched?.timedOut === true || (launched?.exitCode !== 0 && launched?.exitCode !== null)) {
        throw remoteFailure('ssh-dshcli failed to launch the remote dsh headless run', launched)
      }
      jobs.set(key, { id: jobId, messageId: jobId, sessionId, target: config.target, commandPrefix: config.commandPrefix, paths, startedAt: now() })
      return {
        ok: true,
        sessionId,
        ...(typeof info.title === 'string' && info.title !== '' ? { title: info.title } : {}),
        delivery: 'queue',
        callback: false,
        interrupt: false,
        messageId: jobId,
        resumed: true,
        self: false
      }
    },

    async wait(args, exec) {
      const sessionId = args.sessionId
      const timeoutMs = timeoutOf(args.timeout_ms, 120000, 1000, MAX_WAIT_BUDGET_MS)
      const startedAt = now()
      let config
      try { config = configured() } catch {
        return { ok: true, sessionId, produced: false, timedOut: false, cancelled: false, running: false, waitedMs: 0, messages: [] }
      }
      const key = jobKey(config.target, sessionId)
      const job = jobs.get(key)
      if (job === undefined) {
        return { ok: true, sessionId, produced: false, timedOut: false, cancelled: false, running: false, waitedMs: 0, messages: [] }
      }
      const prefixConfig = { commandPrefix: job.commandPrefix }
      const exitPath = job.paths.exit
      const loopLimit = Math.max(1, Math.ceil(timeoutMs / 250))
      const waitScript = 'f=' + shellQuote(exitPath) + '; n=0; limit=' + loopLimit + '; while [ ! -f "$f" ] && [ $n -lt $limit ]; do sleep 0.25; n=$((n + 1)); done; if [ -f "$f" ]; then printf DONE; else printf PENDING; fi'
      let status
      try {
        status = await service.exec(job.target, {
          command: withPrefix(prefixConfig, 'sh -c ' + shellQuote(waitScript)),
          timeoutMs: Math.min(timeoutMs + 10000, 595000),
          maxBytes: 65536,
          ...(exec && exec.signal !== undefined ? { signal: exec.signal } : {}),
          description: 'session-utils ssh-dshcli wait for remote run'
        })
      } catch (error) {
        const waitedMs = Math.max(0, now() - startedAt)
        if (error?.code === 'ABORTED' || error?.name === 'AbortError') {
          return { ok: true, sessionId, produced: false, timedOut: false, cancelled: true, cancelReason: String(error?.message ?? 'aborted'), running: true, waitedMs, messages: [] }
        }
        throw error
      }
      const waitedMs = Math.max(0, now() - startedAt)
      if (status?.timedOut === true) {
        return { ok: true, sessionId, produced: false, timedOut: true, cancelled: false, running: true, waitedMs, messages: [] }
      }
      const state = String(status?.stdout ?? '').trim()
      if (state !== 'DONE') {
        return { ok: true, sessionId, produced: false, timedOut: true, cancelled: false, running: true, waitedMs, messages: [] }
      }
      const read = async (file, maxBytes) => {
        const result = await service.exec(job.target, {
          command: withPrefix(prefixConfig, 'sh -c ' + shellQuote('cat ' + shellQuote(file) + ' 2>/dev/null || true')),
          timeoutMs: 20000,
          maxBytes,
          description: 'session-utils ssh-dshcli read remote run output'
        })
        return { text: typeof result?.stdout === 'string' ? result.stdout : '', truncated: result?.stdoutTruncated === true }
      }
      const [exitFile, outFile, errFile] = await Promise.all([
        read(job.paths.exit, 1024),
        read(job.paths.out, MAX_REMOTE_CAPTURE),
        read(job.paths.err, MAX_REMOTE_ERROR)
      ])
      jobs.delete(key)
      const exitCode = Number.parseInt(exitFile.text.trim(), 10)
      const parsed = parseRunOutput(outFile.text)
      const messages = []
      let produced = false
      if (parsed.text !== '') {
        messages.push({ role: 'assistant', text: parsed.text })
        produced = true
      } else if (Number.isFinite(exitCode) && exitCode !== 0 && errFile.text.trim() !== '') {
        messages.push({ role: 'assistant', text: errFile.text.trim().slice(0, 2000) })
      }
      return {
        ok: true,
        sessionId,
        produced,
        timedOut: false,
        cancelled: false,
        running: false,
        waitedMs,
        ...(parsed.turnEnd !== undefined ? { turnEnd: parsed.turnEnd } : {}),
        ...(outFile.truncated ? { truncated: true } : {}),
        messages
      }
    },

    /** Verify the SSH target, remote Node and remote DSH CLI (used by the settings page). */
    async testConnection(overrideConfig) {
      const config = overrideConfig === undefined ? configured() : validateSshDshcliConfig(overrideConfig)
      if (config.target === '') throw new Error('Choose a saved dsh-ssh target first.')
      const ping = await runHelper(config, { action: 'ping', dshHome: config.dshHome }, {}, HELPER_TIMEOUT_MS, 'session-utils ssh-dshcli connection test')
      const versionResult = await service.exec(config.target, {
        command: withPrefix(config, 'dsh --version'),
        timeoutMs: 20000,
        maxBytes: 8192,
        description: 'session-utils ssh-dshcli check remote dsh version'
      })
      const versionText = String(versionResult?.stdout || versionResult?.stderr || '').trim().split(/\r?\n/)[0]
      if (versionResult?.timedOut === true || (versionResult?.exitCode !== 0 && versionResult?.exitCode !== null) || versionText === '') {
        throw remoteFailure('ssh-dshcli could not run dsh --version on the remote target', versionResult)
      }
      return {
        ok: true,
        target: config.target,
        version: versionText,
        node: typeof ping.node === 'string' ? ping.node : undefined,
        remoteHome: typeof ping.home === 'string' ? ping.home : undefined,
        sessionCount: typeof ping.count === 'number' ? ping.count : 0
      }
    }
  }

  return provider
}
