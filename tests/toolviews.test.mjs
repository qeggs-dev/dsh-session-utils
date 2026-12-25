/**
 * Client-half ToolView contract tests. The entry is evaluated in a VM with a
 * fake module registrar and slot table, so no Harness, browser, or profile is
 * involved and the test stays synchronous.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)
const HOST_PATH = new URL('../host.js', import.meta.url)

/** Evaluate client.js in a sandbox and materialize its plugin object. */
async function loadClientPlugin() {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let registration
  const window = { __ModuleLoader__: { load(value) { registration = value } } }
  vm.runInNewContext(source, { window, console, document: undefined, navigator: undefined }, { filename: 'client.js' })
  assert.equal(registration.id, '@qeggs-dev/dsh-session-utils')
  const React = { createElement() { return null }, Fragment: 'Fragment' }
  const plugin = registration.factory((id) => (id === 'react' ? React : {}))
  assert.ok(plugin.__sessionUtilsToolviewTest, 'client exposes its hidden test model')
  return plugin
}

/** Fake PartialArguments carrying the fields a call passes. */
function argsOf(fields = {}) {
  return {
    text(key) { return typeof fields[key] === 'string' ? fields[key] : undefined },
    value(key) { return fields[key] },
    keys() { return Object.keys(fields) },
    closed() { return true }
  }
}

function startBlock(name, fields = {}) {
  return { name, phase: 'start', args: argsOf(fields), argsRaw: JSON.stringify(fields) }
}

function resultBlock(name, fields = {}, output = '{"ok":true}', extra = {}) {
  return {
    name,
    phase: 'result',
    args: argsOf(fields),
    call: { name, argsRaw: JSON.stringify(fields) },
    content: [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }],
    isError: false,
    meta: undefined,
    error: undefined,
    ...extra
  }
}

/** Run apply against a recording slot table. */
function applyWithRecordedSlots(plugin) {
  const registrations = []
  const ctx = {
    get() { return undefined },
    effect(callback) { return callback() },
    inject() {},
    slots: {
      inject(name, callback) {
        const value = callback()
        if (value && typeof value.next === 'function') {
          let step = value.next()
          while (!step.done) step = value.next()
        }
        return value
      },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      }
    }
  }
  plugin.apply(ctx)
  return registrations
}

test('client registers a keyed ToolView for every Host tool, shadowing built-ins at lower priority', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const hostSource = await readFile(HOST_PATH, 'utf8')
  const hostNames = [...hostSource.matchAll(/registerTool\([^,]+,\s*\{\s*\n\s*name:\s*'([^']+)'/g)].map((match) => match[1])

  assert.equal(hostNames.length, 42)
  assert.equal(new Set(hostNames).size, 42)
  assert.deepEqual([...api.TOOLVIEW_NAMES].sort(), [...hostNames].sort())

  const registrations = applyWithRecordedSlots(plugin)
  const views = registrations.filter((entry) => entry.spec.name === 'tool.call.toolview')
  assert.equal(views.length, hostNames.length)
  assert.deepEqual(views.map((entry) => entry.spec.key).sort(), [...hostNames].sort())
  assert.equal(new Set(views.map((entry) => entry.spec.key)).size, hostNames.length)
  for (const entry of views) {
    assert.equal(entry.spec.priority, -10, entry.spec.key + ' shadows a built-in view')
    assert.equal(typeof entry.component, 'function')
  }
  const search = views.find((entry) => entry.spec.key === 'session_search')
  assert.ok(search.spec.priority < 0, 'session_search must outrank the built-in details-toolview')
})

test('the client manifest orders the official primitives before this immediately-loaded bundle', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(Array.isArray(manifest.dsh.client.external))
  assert.ok(manifest.dsh.client.external.includes('@deepseek-ai/dsh-client-ui-primitives'))
})

test('every tool has zh/en titles, an icon name, and a renderable model in every stage', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key, params) => {
    const value = api.TOOLVIEW_ZH[key] ?? key
    return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match))
  }
  const tEn = (key, params) => {
    const value = api.TOOLVIEW_EN[key] ?? key
    return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match))
  }

  for (const name of api.TOOLVIEW_NAMES) {
    const spec = api.TOOLVIEW_SPECS[name]
    assert.equal(spec.name, name)
    assert.equal(typeof spec.icon, 'string')
    assert.match(spec.icon, /^Icon[A-Za-z0-9]+Regular$/)
    for (const [language, dictionary] of [['zh', api.TOOLVIEW_ZH], ['en', api.TOOLVIEW_EN]]) {
      assert.equal(typeof dictionary['tv.title.' + name], 'string', language + ' title for ' + name)
      assert.notEqual(dictionary['tv.title.' + name].trim(), '', language + ' title for ' + name)
    }

    const preparing = api.toolviewModel({ phase: 'preparing', name, args: argsOf({}) }, spec, tZh)
    assert.equal(preparing.state, 'preparing')
    assert.equal(preparing.running, true)
    assert.equal(preparing.expandable, false)
    assert.ok(preparing.summaryText.length > 0)
    assert.equal(preparing.summaryText.includes('undefined'), false)
    assert.equal(preparing.statusKey, 'tv.statusPreparing')
    assert.ok(tZh(preparing.titleKey) !== preparing.titleKey)

    const started = api.toolviewModel(startBlock(name, {}), spec, tEn)
    assert.equal(started.state, 'running')
    assert.equal(started.running, true)
    assert.equal(started.expandable, true)
    assert.ok(started.summaryText.length > 0)
    assert.equal(started.summaryText.includes('undefined'), false)
    assert.ok(started.inputText !== null)
    assert.equal(started.outputText, null)
    assert.ok(tEn(started.titleKey) !== started.titleKey)
    assert.equal(started.statusKey, 'tv.statusRunning')
  }
})

test('summaries use each call\'s concrete arguments', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key) => api.TOOLVIEW_ZH[key] ?? key
  const summarize = (name, fields) => api.toolviewModel(startBlock(name, fields), api.TOOLVIEW_SPECS[name], tZh).summaryText

  const cases = [
    ['session_info', { session_id: 'session-alpha' }, ['session-alpha']],
    ['session_search', { pattern: 'needle', mode: 'context', case_sensitive: true }, ['/needle/', 'context', 'Aa']],
    ['session_move', { session_id: 'session-src', workspace: 'repo-beta' }, ['session-src', '→', 'repo-beta']],
    ['workspace_move', { workspace_id: 'workspace-a', before_workspace_id: 'workspace-b' }, ['workspace-a', '→', 'workspace-b']],
    ['session_pin', { session_id: 'session-pin', action: 'unpin' }, ['session-pin', api.TOOLVIEW_ZH['tv.unpin']]],
    ['session_acquiesce_and_continue', { session_id: 'session-task', mode: 'acquiesce' }, ['session-task', api.TOOLVIEW_ZH['tv.acquiesce']]],
    ['session_send', { session_id: 'session-chat', text: 'hello\nworld', interrupt: true }, ['session-chat', 'hello world', api.TOOLVIEW_ZH['tv.interrupt']]],
    ['session_model', { session_id: 'session-target', reasoning_effort: 'max' }, ['session-target', '→', 'max']],
    ['session_model', { session_id: 'session-target' }, ['session-target', api.TOOLVIEW_ZH['tv.readModel']]],
    ['session_model', { session_id: 'session-target', provider: 'other-provider', model: 'pro', reasoning_effort: null }, ['session-target', 'other-provider/pro', '→', api.TOOLVIEW_ZH['tv.defaultSetting']]],
    ['session_compact', { session_id: 'session-target' }, ['session-target']],
    ['session_approval_pass', { session_id: 'session-approval', allow: false }, ['session-approval', api.TOOLVIEW_ZH['tv.reject']]],
    ['session_create', { parent_session_id: 'session-parent', title: 'Explore' }, ['Explore', api.TOOLVIEW_ZH['tv.under'], 'session-parent']],
    ['session_export', { session_id: 'session-export', path: 'archive.zip', overwrite: true }, ['session-export', 'archive.zip', api.TOOLVIEW_ZH['tv.overwrite']]],
    ['workspace_team_task_update', { task_id: 'task-7', action: 'complete' }, ['task-7', 'complete']],
    ['session_list', { active: true, include_subagents: true }, [api.TOOLVIEW_ZH['tv.runningOnly'], api.TOOLVIEW_ZH['tv.withSubagents']]]
  ]
  for (const [name, fields, fragments] of cases) {
    const summary = summarize(name, fields)
    for (const fragment of fragments) assert.ok(summary.includes(fragment), name + ' summary lacks ' + fragment + ': ' + summary)
    assert.equal(summary.includes('undefined'), false, name + ' summary must not print undefined')
    assert.equal(summary.includes('\n'), false, name + ' collapsed summary stays on one line')
  }
  assert.match(summarize('session_search', { pattern: 'x'.repeat(80) }), /…/)
})

test('session_model summarizes effort and route changes before and after settlement', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key, params) => {
    const value = api.TOOLVIEW_ZH[key] ?? key
    return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match))
  }
  const spec = api.TOOLVIEW_SPECS.session_model
  const fields = { session_id: 'session-target', reasoning_effort: 'max' }
  const output = {
    ok: true, action: 'set', sessionId: 'session-target',
    provider: 'deepseek-official', model: 'deepseek-flash',
    previousProvider: 'deepseek-official', previousModel: 'deepseek-flash',
    currentEffort: 'max', previousEffort: 'high', changed: true
  }
  const running = api.toolviewModel(startBlock('session_model', fields), spec, tZh)
  assert.equal(running.summaryText, 'session-target · → max')
  const settled = api.toolviewModel(resultBlock('session_model', fields, output), spec, tZh)
  assert.equal(settled.summaryText, 'session-target · high → max')
  const liveShape = api.toolviewModel({
    kind: 'tool-result', seq: 1, time: 1, callId: 'c', name: 'session_model',
    content: [{ type: 'text', text: JSON.stringify(output) }],
    args: argsOf(fields), call: { name: 'session_model', argsRaw: JSON.stringify(fields) },
    isError: false, subCalls: []
  }, spec, tZh)
  assert.equal(liveShape.summaryText, 'session-target · high → max')
  const unchanged = api.toolviewModel(resultBlock('session_model', { session_id: 'session-target', reasoning_effort: 'high' }, {
    ...output, currentEffort: 'high', previousEffort: 'high', changed: false
  }), spec, tZh)
  assert.equal(unchanged.summaryText, 'session-target · high → high')
  const cleared = api.toolviewModel(resultBlock('session_model', { session_id: 'session-target', reasoning_effort: null }, {
    ...output, currentEffort: 'high', previousEffort: 'high', changed: true
  }), spec, tZh)
  assert.equal(cleared.summaryText, 'session-target · high → 默认')
  const routeFields = { session_id: 'session-target', provider: 'other-provider', model: 'pro', reasoning_effort: 'max' }
  const routeOutput = {
    ...output, provider: 'other-provider', model: 'pro', currentEffort: 'max',
    previousProvider: 'deepseek-official', previousModel: 'deepseek-flash', previousEffort: 'low'
  }
  const routeRunning = api.toolviewModel(startBlock('session_model', routeFields), spec, tZh)
  assert.equal(routeRunning.summaryText, 'session-target · other-provider/pro · → max')
  const routeSettled = api.toolviewModel(resultBlock('session_model', routeFields, routeOutput), spec, tZh)
  assert.match(routeSettled.summaryText, /deepseek-official\/deepseek-flash → other-provider\/pro/)
  assert.match(routeSettled.summaryText, /low → max/)
  const routeOnly = api.toolviewModel(resultBlock('session_model', { session_id: 'session-target', provider: 'other-provider', model: 'pro' }, {
    ...routeOutput, previousEffort: 'low', currentEffort: 'high'
  }), spec, tZh)
  assert.equal(routeOnly.summaryText, 'session-target · deepseek-official/deepseek-flash → other-provider/pro')
  for (const fallback of [
    resultBlock('session_model', fields, 'not json'),
    resultBlock('session_model', fields, { ...output, ok: false }),
    resultBlock('session_model', fields, { ...output, action: 'get' })
  ]) {
    assert.equal(api.toolviewModel(fallback, spec, tZh).summaryText, 'session-target · → max', 'running-style fallback')
  }
  for (const fallback of [
    resultBlock('session_model', fields, { ...output, previousEffort: null }),
    resultBlock('session_model', fields, { ...output, previousEffort: '   ' })
  ]) {
    assert.equal(api.toolviewModel(fallback, spec, tZh).summaryText, 'session-target · 默认 → max', 'unknown previous effort uses the default label')
  }
  const read = api.toolviewModel(resultBlock('session_model', { session_id: 'session-target' }, {
    ...output, action: 'get', currentEffort: 'high', previousEffort: 'high', changed: false
  }), spec, tZh)
  assert.equal(read.summaryText, 'session-target · ' + api.TOOLVIEW_ZH['tv.readModel'])
})

test('session_compact summarizes completion counts and no-op fallback after settlement', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key, params) => {
    const value = api.TOOLVIEW_ZH[key] ?? key
    return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match))
  }
  const spec = api.TOOLVIEW_SPECS.session_compact
  const fields = { session_id: 'session-target' }
  assert.equal(api.toolviewModel(startBlock('session_compact', fields), spec, tZh).summaryText, 'session-target')
  const settled = api.toolviewModel(resultBlock('session_compact', fields, { ok: true, compacted: true, shadowedCount: 7, shadowedTokenCount: 321 }), spec, tZh)
  assert.equal(settled.summaryText, 'session-target · 压缩 7 条 · ~321 tokens')
  const noop = api.toolviewModel(resultBlock('session_compact', fields, { ok: true, compacted: false }), spec, tZh)
  assert.equal(noop.summaryText, 'session-target · 无需压缩')
  const invalid = api.toolviewModel(resultBlock('session_compact', fields, 'not json'), spec, tZh)
  assert.equal(invalid.summaryText, 'session-target')
})


test('lifecycle state, error summary, and pretty I/O stay in the pure model', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key, params) => {
    const value = api.TOOLVIEW_ZH[key] ?? key
    return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match))
  }
  const spec = api.TOOLVIEW_SPECS.session_info

  const preparing = api.toolviewModel({ phase: 'preparing', name: 'session_info', args: argsOf({}) }, spec, tZh)
  assert.equal(preparing.expandable, false)
  assert.equal(preparing.inputText, null)

  const started = api.toolviewModel(startBlock('session_info', { session_id: 'abc' }), spec, tZh)
  assert.equal(started.state, 'running')
  assert.equal(started.expandable, true)
  assert.equal(started.inputText, '{\n  "session_id": "abc"\n}')
  assert.equal(started.summaryText, 'abc')

  const settled = api.toolviewModel(resultBlock('session_info', { session_id: 'abc' }, { ok: true, title: 'Alpha' }), spec, tZh)
  assert.equal(settled.state, 'ok')
  assert.equal(settled.running, false)
  assert.equal(settled.expandable, true)
  assert.match(settled.outputText, /\n  "ok": true/)
  assert.equal(settled.statusKey, null)

  const liveShape = api.toolviewModel({
    kind: 'tool-result', seq: 1, time: 1, callId: 'c', name: 'session_info', content: [{ type: 'text', text: '{"ok":true}' }],
    args: argsOf({ session_id: 'abc' }), call: { name: 'session_info', argsRaw: '{"session_id":"abc"}' }, isError: false, subCalls: []
  }, spec, tZh)
  assert.equal(liveShape.state, 'ok')
  assert.equal(liveShape.expandable, true)
  assert.equal(liveShape.summaryText, 'abc')
  assert.match(liveShape.inputText, /"session_id": "abc"/)
  assert.match(liveShape.outputText, /"ok": true/)

  const failed = api.toolviewModel(resultBlock('session_info', { session_id: 'abc' }, 'Error: not found\n  at lookup', { isError: true }), spec, tZh)
  assert.equal(failed.state, 'error')
  assert.equal(failed.summaryText, 'Error: not found')
  assert.equal(failed.outputText, 'Error: not found\n  at lookup')
  assert.equal(failed.statusKey, 'tv.statusError')

  const stopped = api.toolviewModel(resultBlock('session_info', { session_id: 'abc' }, '', { error: { code: 'interrupted' } }), spec, tZh)
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.statusKey, 'tv.statusStopped')

  const metaStopped = api.toolviewModel(resultBlock('session_info', {}, '', { meta: { stopped: true } }), spec, tZh)
  assert.equal(metaStopped.state, 'error')

  const reconstructed = api.toolviewModel({
    phase: 'result', name: 'session_info', args: argsOf({ session_id: 'from-view' }), call: null,
    content: [{ type: 'text', text: '{"ok":true}' }], isError: false
  }, spec, tZh)
  assert.equal(reconstructed.expandable, true)
  assert.match(reconstructed.inputText, /from-view/)

  assert.equal(api.toolviewPretty('{"a":1}'), '{\n  "a": 1\n}')
  assert.equal(api.toolviewPretty('not json'), 'not json')
  assert.equal(api.toolviewFirstLine('\n first \nsecond'), 'first')

  const capped = api.toolviewModel(resultBlock('session_info', {}, 'x'.repeat(api.TOOLVIEW_MAX_PREVIEW + 1)), spec, tZh)
  assert.ok(capped.outputText.includes('… 另有 1 个字符'))
})

test('toolview dictionaries share the same key set and every referenced label exists', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  assert.deepEqual(Object.keys(api.TOOLVIEW_ZH).sort(), Object.keys(api.TOOLVIEW_EN).sort())
  for (const key of Object.keys(api.TOOLVIEW_ZH)) {
    assert.equal(typeof api.TOOLVIEW_ZH[key], 'string')
    assert.equal(typeof api.TOOLVIEW_EN[key], 'string')
    assert.notEqual(api.TOOLVIEW_ZH[key].trim(), '', key)
    assert.notEqual(api.TOOLVIEW_EN[key].trim(), '', key)
  }
  for (const name of api.TOOLVIEW_NAMES) assert.ok(api.TOOLVIEW_ZH['tv.title.' + name])
  assert.ok(api.TOOLVIEW_ZH['tv.inspect'])
  assert.ok(api.TOOLVIEW_EN['tv.inspect'])
})

test('React.memo component objects from the official primitives count as renderable', async () => {
  const plugin = await loadClientPlugin()
  const { primitiveComponent } = plugin.__sessionUtilsToolviewTest
  assert.equal(primitiveComponent(null), false)
  assert.equal(primitiveComponent(undefined), false)
  assert.equal(primitiveComponent('DisclosureRow'), false)
  assert.equal(primitiveComponent(() => null), true)
  assert.equal(primitiveComponent({ $$typeof: Symbol.for('react.memo') }), true)
  assert.equal(primitiveComponent({ $$typeof: Symbol.for('react.forward_ref') }), true)
})
