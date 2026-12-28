/**
 * Unit tests for the built-in ssh-dshcli provider module.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { createSshDshcliProvider, normalizeSshDshcliConfig, shellQuote, validateSshDshcliConfig } from '../ssh-dshcli.js'

function fakeHelper(args) {
  if (args.action === 'ping') return { ok: true, home: '/root/.dsh', node: 'v26.15.0', count: 2 }
  if (args.action === 'list') return {
    ok: true,
    total: 2,
    sessions: [
      { sessionId: 'session-r1', title: 'Remote One', updatedAt: 1700000000000, origin: 'subagent', parentSessionId: 'session-r0', stats: {} },
      { sessionId: 'session-r2', updatedAt: 1699999999000, stats: {} }
    ]
  }
  if (args.action === 'inspect') {
    if (args.sessionId === 'missing') return { ok: true, exists: false, sessionId: args.sessionId }
    return {
      ok: true,
      exists: true,
      sessionId: args.sessionId,
      title: 'Remote One',
      header: { id: args.sessionId, createdAt: 1700000000000, cwd: '/workspace', agentPreset: 'standard', isSeeded: false, delegationDepth: 0 },
      stats: { events: 5, firstSeq: 0, lastSeq: 4, firstTime: 1700000000001, lastTime: 1700000000004, turns: 1, assistantMessages: 1, userMessages: 1, toolCalls: 2, toolResults: 1, textChars: 5 },
      eventTypes: { 'session/title': 1, 'assistant/message': 1 },
      createdAt: 1700000000000,
      updatedAt: 1700000000004
    }
  }
  if (args.action === 'history') return {
    ok: true,
    exists: true,
    sessionId: args.sessionId,
    title: 'Remote One',
    cursor: 3,
    records: [{ type: 'assistant/message', seq: 3, time: 1700000000003, data: { message: { content: [{ type: 'text', text: 'hi' }] } } }],
    hasMore: true
  }
  return { ok: false, error: 'unexpected helper action ' + String(args.action) }
}

function makeService() {
  const calls = []
  const jobs = new Map()
  const service = {
    calls,
    jobs,
    async listTargets() {
      return { file: '/tmp/hosts.json', present: true, items: [{ id: 'arch-dsh', host: '192.0.2.10', port: 22, username: 'dsh', auth: 'key', approval: 'skip', credential: 'stored' }], orphans: [], warnings: [] }
    },
    async exec(targetId, options = {}) {
      const command = String(options.command ?? '')
      calls.push({ targetId, ...options })
      const match = /globalThis\.__ARGS=(.*?);eval\(Buffer\.from\(/s.exec(command)
      if (match !== null) {
        const args = JSON.parse(match[1])
        const body = service.helper !== undefined ? service.helper(args, command) : fakeHelper(args)
        return { ok: true, exitCode: 0, stdout: JSON.stringify(body), stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
      }
      if (command.includes('dsh --version')) {
        return { ok: true, exitCode: 0, stdout: '0.4.0-rc.1\n', stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
      }
      if (command.includes('dsh --profile headless')) {
        const base = /(\/tmp\/dsh-session-utils-ssh-dshcli\/j-[0-9a-f-]+)\.out/.exec(command)?.[1]
        if (base !== undefined) {
          jobs.set(base, {
            out: '{"type":"session","sessionId":"session-r1"}\n{"type":"text","text":"remote hello"}\n{"type":"status","phase":"turn_end","reason":{"kind":"completed"}}\n{"type":"final","sessionId":"session-r1","reason":{"kind":"completed"},"text":"remote hello"}\n',
            err: '',
            exit: '0\n'
          })
        }
        return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
      }
      if (command.includes('test -f ') && command.includes('printf DONE')) {
        return { ok: true, exitCode: 0, stdout: service.previousState ?? 'DONE', stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
      }
      if (command.includes('while [ ! -f "$f" ]')) {
        return { ok: true, exitCode: 0, stdout: service.waitState ?? 'DONE', stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
      }
      for (const [base, files] of jobs.entries()) {
        if (command.includes(base + '.exit')) return { ok: true, exitCode: 0, stdout: files.exit, stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
        if (command.includes(base + '.out')) return { ok: true, exitCode: 0, stdout: files.out, stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
        if (command.includes(base + '.err')) return { ok: true, exitCode: 0, stdout: files.err, stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
      }
      return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, target: { id: targetId }, durationMs: 1 }
    }
  }
  return service
}

function makeProvider(overrides = {}) {
  const service = overrides.service ?? makeService()
  const approvals = []
  const config = { target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: '~/.dsh', ...(overrides.config ?? {}) }
  const provider = createSshDshcliProvider({
    service,
    getConfig: () => (overrides.getConfig !== undefined ? overrides.getConfig() : config),
    authorizeWrite: overrides.authorizeWrite ?? (async (exec, toolName, reason, display) => { approvals.push({ exec, toolName, reason, display }) }),
    defaultListLimit: () => 30,
    now: () => 1000
  })
  return { provider, service, approvals }
}

test('shellQuote escapes single quotes for POSIX shells', () => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'")
  assert.equal(shellQuote('plain text'), "'plain text'")
})

test('ssh-dshcli configuration normalizes and validates', () => {
  assert.deepEqual(normalizeSshDshcliConfig(null), { target: '', commandPrefix: '', dshHome: '' })
  assert.deepEqual(normalizeSshDshcliConfig({ target: ' arch-dsh ', commandPrefix: ' docker exec -i dsh-web ' }), {
    target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: ''
  })
  assert.throws(() => validateSshDshcliConfig({ target: 'bad target' }), /saved dsh-ssh target/u)
  assert.throws(() => validateSshDshcliConfig({ commandPrefix: 'docker\nexec' }), /control characters/u)
})

test('ssh-dshcli resolves remote ids and lists remote sessions through the helper', async () => {
  const { provider, service } = makeProvider()
  assert.deepEqual(await provider.resolve(' session-r1 '), { sessionId: 'session-r1', kind: 'session', path: ['session-r1'] })
  await assert.rejects(() => provider.resolve('   '), /non-empty remote session id/u)
  const listed = await provider.list({ limit: 10 }, {})
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 2)
  assert.equal(listed.sessions[0].sessionId, 'session-r1')
  assert.equal(listed.sessions[0].title, 'Remote One')
  assert.equal(listed.sessions[0].origin, 'subagent')
  assert.equal(listed.sessions[0].parentSessionId, 'session-r0')
  assert.equal(listed.sessions[0].updatedAt, new Date(1700000000000).toISOString())
  assert.equal(listed.sessions[0].running, false)
  assert.equal(listed.sessions[0].live, false)
  assert.equal(listed.sessions[0].blank, false)
  assert.equal(listed.sessions[0].self, false)
  assert.match(service.calls[0].command, /^docker exec -i dsh-web node -e '/u)
  assert.match(service.calls[0].description, /ssh-dshcli/u)
})

test('ssh-dshcli exists, info and history return the tool shapes for remote sessions', async () => {
  const { provider } = makeProvider()
  const existsMissing = await provider.exists({ sessionId: 'missing' }, {})
  assert.deepEqual(existsMissing, { ok: true, sessionId: 'missing', exists: false, live: false, running: false, archived: false, readable: false })
  const exists = await provider.exists({ sessionId: 'session-r1' }, {})
  assert.equal(exists.exists, true)
  assert.equal(exists.readable, true)
  assert.equal(exists.title, 'Remote One')
  assert.equal(exists.cwd, '/workspace')
  assert.equal(exists.createdAt, new Date(1700000000000).toISOString())
  const info = await provider.info({ sessionId: 'session-r1' }, {})
  assert.equal(info.ok, true)
  assert.equal(info.namespace, 'ssh-dshcli')
  assert.equal(info.self, false)
  assert.equal(info.running, false)
  assert.equal(info.live, false)
  assert.equal(info.readable, true)
  assert.equal(info.title, 'Remote One')
  assert.equal(info.cwd, '/workspace')
  assert.equal(info.stats.turns, 1)
  assert.equal(info.stats.assistantMessages, 1)
  assert.equal(info.stats.textChars, 5)
  assert.equal(info.eventTypes['assistant/message'], 1)
  await assert.rejects(() => provider.info({ sessionId: 'missing' }, {}), /not found on remote target/u)
  const history = await provider.history({ sessionId: 'session-r1', before_seq: 9, through_seq: 12, max_messages: 5 }, {})
  assert.equal(history.ok, true)
  assert.equal(history.addressKind, 'session')
  assert.equal(history.cursor, 3)
  assert.equal(history.hasMore, true)
  assert.equal(history.records[0].seq, 3)
  assert.equal(history.title, 'Remote One')
})

test('ssh-dshcli send asks for approval, launches remote dsh headless and wait returns the reply', async () => {
  const { provider, service, approvals } = makeProvider()
  const exec = { agent: { id: 'session-self' }, signal: new AbortController().signal }
  const text = 'Run it with "quotes" and it\'s fine'
  const sent = await provider.send({ sessionId: 'session-r1', text, description: 'ask remote' }, exec)
  assert.equal(sent.ok, true)
  assert.equal(sent.sessionId, 'session-r1')
  assert.equal(sent.delivery, 'queue')
  assert.equal(sent.resumed, true)
  assert.equal(sent.callback, false)
  assert.equal(sent.interrupt, false)
  assert.match(sent.messageId, /^j-/u)
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].toolName, 'session_send')
  assert.match(approvals[0].display.en, /arch-dsh/u)
  assert.match(approvals[0].display.zh, /远端会话/u)
  const launch = service.calls.find((call) => call.command.includes('dsh --profile headless'))
  assert.ok(launch, 'the remote headless command must be launched')
  assert.match(launch.command, /^docker exec -i dsh-web sh -c /u)
  assert.match(launch.command, /--session-id .*session-r1/u)
  assert.match(launch.command, /printf %s /u)
  assert.match(launch.command, /quotes/u)
  const waited = await provider.wait({ sessionId: 'session-r1', timeout_ms: 5000 }, exec)
  assert.equal(waited.ok, true)
  assert.equal(waited.produced, true)
  assert.equal(waited.timedOut, false)
  assert.equal(waited.cancelled, false)
  assert.equal(waited.running, false)
  assert.equal(waited.turnEnd, 'completed')
  assert.deepEqual(waited.messages, [{ role: 'assistant', text: 'remote hello' }])
  const again = await provider.wait({ sessionId: 'session-r1', timeout_ms: 5000 }, exec)
  assert.equal(again.produced, false)
  assert.equal(again.running, false)
  assert.deepEqual(again.messages, [])
})

test('ssh-dshcli send is blocked when approval fails and wait needs a tracked job', async () => {
  const denied = makeProvider({ authorizeWrite: async () => { throw new Error('approval rejected') } })
  const exec = { agent: { id: 'session-self' }, signal: new AbortController().signal }
  await assert.rejects(() => denied.provider.send({ sessionId: 'session-r1', text: 'hi' }, exec), /approval rejected/u)
  assert.equal(denied.service.calls.length, 0)
  const { provider } = makeProvider()
  const idle = await provider.wait({ sessionId: 'session-r1', timeout_ms: 1000 }, exec)
  assert.equal(idle.produced, false)
  assert.equal(idle.running, false)
  assert.equal(idle.timedOut, false)
  await assert.rejects(() => provider.send({ sessionId: 'session-r1', text: 'hi', callback: true }, exec), /callback/u)
})

test('ssh-dshcli send refuses a second run while the previous remote run is pending', async () => {
  const { provider, service } = makeProvider()
  service.previousState = 'PENDING'
  const exec = { agent: { id: 'session-self' }, signal: new AbortController().signal }
  await provider.send({ sessionId: 'session-r1', text: 'one' }, exec)
  await assert.rejects(() => provider.send({ sessionId: 'session-r1', text: 'two' }, exec), /already in progress/u)
  service.previousState = 'DONE'
  const second = await provider.send({ sessionId: 'session-r1', text: 'two' }, exec)
  assert.equal(second.ok, true)
})

test('ssh-dshcli wait reports pending and timeout without consuming the job', async () => {
  const { provider, service } = makeProvider()
  const exec = { agent: { id: 'session-self' }, signal: new AbortController().signal }
  await provider.send({ sessionId: 'session-r1', text: 'slow' }, exec)
  service.waitState = 'PENDING'
  const pending = await provider.wait({ sessionId: 'session-r1', timeout_ms: 1000 }, exec)
  assert.equal(pending.produced, false)
  assert.equal(pending.timedOut, true)
  assert.equal(pending.running, true)
  assert.equal(pending.messages.length, 0)
  service.waitState = 'DONE'
  const done = await provider.wait({ sessionId: 'session-r1', timeout_ms: 1000 }, exec)
  assert.equal(done.produced, true)
})

test('ssh-dshcli requires a target and its connection test reports version and sessions', async () => {
  const missing = makeProvider({ getConfig: () => ({ target: '', commandPrefix: '', dshHome: '' }) })
  await assert.rejects(() => missing.provider.list({}, {}), /not configured/u)
  const { provider } = makeProvider()
  const tested = await provider.testConnection()
  assert.equal(tested.ok, true)
  assert.equal(tested.target, 'arch-dsh')
  assert.equal(tested.version, '0.4.0-rc.1')
  assert.equal(tested.node, 'v26.15.0')
  assert.equal(tested.remoteHome, '/root/.dsh')
  assert.equal(tested.sessionCount, 2)
  await assert.rejects(() => provider.testConnection({ target: '' }), /Choose a saved dsh-ssh target/u)
})
