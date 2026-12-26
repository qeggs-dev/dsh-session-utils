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

test('every tool summary is the call description, never argument or result content', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key) => api.TOOLVIEW_ZH[key] ?? key
  const fields = {
    description: '  Inspect the target   without exposing its contents\n',
    session_id: 'private-session-id',
    workspace_id: 'private-workspace-id',
    title: 'private title',
    path: 'private/path',
    text: 'private message body',
    pattern: 'private-regex',
    provider: 'private-provider',
    model: 'private-model',
    reasoning_effort: 'max',
    action: 'private-action',
    permission: 'private-permission'
  }
  const expected = 'Inspect the target without exposing its contents'
  const leaks = ['private-session-id', 'private-workspace-id', 'private title', 'private/path', 'private message body', 'private-regex', 'private-provider', 'private-model', 'private-action', 'private-permission']

  for (const name of api.TOOLVIEW_NAMES) {
    const spec = api.TOOLVIEW_SPECS[name]
    const started = api.toolviewModel(startBlock(name, fields), spec, tZh)
    assert.equal(started.summaryText, expected, name + ' running summary')
    assert.equal(started.summaryText.includes('\n'), false, name + ' stays on one line')
    for (const leak of leaks) assert.equal(started.summaryText.includes(leak), false, name + ' leaked argument content: ' + leak)

    const settled = api.toolviewModel(resultBlock(name, fields, { ok: true, changed: true, content: 'private-result-body', shadowedCount: 7, shadowedTokenCount: 321 }), spec, tZh)
    assert.equal(settled.summaryText, expected, name + ' settled summary')
    assert.equal(settled.summaryText.includes('private-result-body'), false, name + ' leaked result content')
    assert.equal(settled.summaryText.includes('321'), false, name + ' leaked a result number')
    assert.ok(settled.inputText.includes('private message body'), name + ' still offers raw input in the expandable inspector')
    assert.ok(settled.outputText.includes('private-result-body'), name + ' still offers raw output in the expandable inspector')
  }
})

test('session_model and session_compact keep their purpose after settled values arrive', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key) => api.TOOLVIEW_ZH[key] ?? key
  const modelFields = { session_id: 'session-target', provider: 'other-provider', model: 'pro', reasoning_effort: 'max', description: 'Tune the target conversation for deeper reasoning' }
  const modelOutput = {
    ok: true, action: 'set', sessionId: 'session-target', provider: 'other-provider', model: 'pro',
    previousProvider: 'deepseek-official', previousModel: 'deepseek-flash', currentEffort: 'max', previousEffort: 'low', changed: true
  }
  assert.equal(api.toolviewModel(startBlock('session_model', modelFields), api.TOOLVIEW_SPECS.session_model, tZh).summaryText, modelFields.description)
  const modelSettled = api.toolviewModel(resultBlock('session_model', modelFields, modelOutput), api.TOOLVIEW_SPECS.session_model, tZh)
  assert.equal(modelSettled.summaryText, modelFields.description)
  assert.equal(modelSettled.summaryText.includes('max'), false)
  assert.equal(modelSettled.summaryText.includes('other-provider'), false)

  const compactFields = { session_id: 'session-target', description: 'Make room for the next phase of work' }
  const compactOutput = { ok: true, compacted: true, shadowedCount: 7, shadowedTokenCount: 321, compactionId: 'cmp-1' }
  assert.equal(api.toolviewModel(startBlock('session_compact', compactFields), api.TOOLVIEW_SPECS.session_compact, tZh).summaryText, compactFields.description)
  const compactSettled = api.toolviewModel(resultBlock('session_compact', compactFields, compactOutput), api.TOOLVIEW_SPECS.session_compact, tZh)
  assert.equal(compactSettled.summaryText, compactFields.description)
  assert.equal(compactSettled.summaryText.includes('7'), false)
  assert.equal(compactSettled.summaryText.includes('321'), false)
})

test('purpose remains the summary on failure; missing purpose has a safe localized fallback', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key) => api.TOOLVIEW_ZH[key] ?? key
  const tEn = (key) => api.TOOLVIEW_EN[key] ?? key
  const spec = api.TOOLVIEW_SPECS.session_search
  const purpose = 'Find all decisions about the upcoming release'
  const failed = api.toolviewModel(
    resultBlock('session_search', { session_id: 'private-id', pattern: 'private-pattern', description: purpose }, 'Error: backend exploded\n  at lookup', { isError: true }),
    spec, tZh
  )
  assert.equal(failed.state, 'error')
  assert.equal(failed.summaryText, purpose, 'failure styling must not replace the operation description with raw output')
  assert.equal(failed.summaryText.includes('backend exploded'), false)
  assert.equal(failed.outputText, 'Error: backend exploded\n  at lookup')
  assert.equal(failed.statusKey, 'tv.statusError')

  const missing = { session_id: 'private-id', pattern: 'private-pattern', mode: 'context' }
  const noDescription = api.toolviewModel(startBlock('session_search', missing), spec, tZh)
  assert.equal(noDescription.state, 'running')
  assert.equal(noDescription.summaryText, '未提供操作描述')
  assert.equal(noDescription.summaryText.includes('private-pattern'), false)
  assert.equal(api.toolviewModel(startBlock('session_search', missing), spec, tEn).summaryText, 'no description provided')
  const blank = { ...missing, description: '   \n\t  ' }
  assert.equal(api.toolviewModel(startBlock('session_search', blank), spec, tZh).summaryText, '未提供操作描述')
  const missingError = api.toolviewModel(resultBlock('session_search', missing, 'Error: private backend detail', { isError: true }), spec, tZh)
  assert.equal(missingError.state, 'error')
  assert.equal(missingError.summaryText, '未提供操作描述')
  assert.equal(missingError.summaryText.includes('private backend detail'), false)

  const preparing = api.toolviewModel({ phase: 'preparing', name: 'session_search', args: argsOf({}) }, spec, tZh)
  assert.equal(preparing.summaryText, '准备中…')
  const long = api.toolviewModel(startBlock('session_search', { description: '界'.repeat(api.TOOLVIEW_PURPOSE_MAX + 5) }), spec, tZh)
  assert.equal(long.summaryText.length, api.TOOLVIEW_PURPOSE_MAX)
  assert.ok(long.summaryText.endsWith('…'))
})

test('lifecycle state and pretty I/O stay in the pure model while the summary stays the purpose', async () => {
  const plugin = await loadClientPlugin()
  const api = plugin.__sessionUtilsToolviewTest
  const tZh = (key, params) => {
    const value = api.TOOLVIEW_ZH[key] ?? key
    return params === undefined ? value : value.replace(/\{(\w+)\}/g, (match, name) => String(params[name] ?? match))
  }
  const spec = api.TOOLVIEW_SPECS.session_info
  const purpose = 'Inspect the target session details'
  const fields = { session_id: 'abc', description: purpose }

  const preparing = api.toolviewModel({ phase: 'preparing', name: 'session_info', args: argsOf({}) }, spec, tZh)
  assert.equal(preparing.expandable, false)
  assert.equal(preparing.inputText, null)
  assert.equal(preparing.summaryText, '准备中…')

  const started = api.toolviewModel(startBlock('session_info', fields), spec, tZh)
  assert.equal(started.state, 'running')
  assert.equal(started.expandable, true)
  assert.equal(started.summaryText, purpose)
  assert.match(started.inputText, /"session_id": "abc"/)
  assert.match(started.inputText, /"description": "Inspect the target session details"/)

  const settled = api.toolviewModel(resultBlock('session_info', fields, { ok: true, title: 'Alpha' }), spec, tZh)
  assert.equal(settled.state, 'ok')
  assert.equal(settled.running, false)
  assert.equal(settled.expandable, true)
  assert.equal(settled.summaryText, purpose)
  assert.match(settled.outputText, /\n  "ok": true/)
  assert.equal(settled.statusKey, null)

  const liveShape = api.toolviewModel({
    kind: 'tool-result', seq: 1, time: 1, callId: 'c', name: 'session_info', content: [{ type: 'text', text: '{"ok":true}' }],
    args: argsOf(fields), call: { name: 'session_info', argsRaw: JSON.stringify(fields) }, isError: false, subCalls: []
  }, spec, tZh)
  assert.equal(liveShape.state, 'ok')
  assert.equal(liveShape.expandable, true)
  assert.equal(liveShape.summaryText, purpose)
  assert.match(liveShape.inputText, /"description": "Inspect the target session details"/)
  assert.match(liveShape.outputText, /"ok": true/)

  const failed = api.toolviewModel(resultBlock('session_info', fields, 'Error: not found\n  at lookup', { isError: true }), spec, tZh)
  assert.equal(failed.state, 'error')
  assert.equal(failed.summaryText, purpose, 'errors keep the operation description rather than echoing output')
  assert.equal(failed.outputText, 'Error: not found\n  at lookup')
  assert.equal(failed.statusKey, 'tv.statusError')

  const stopped = api.toolviewModel(resultBlock('session_info', fields, '', { error: { code: 'interrupted' } }), spec, tZh)
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.summaryText, purpose)
  assert.equal(stopped.statusKey, 'tv.statusStopped')

  const metaStopped = api.toolviewModel(resultBlock('session_info', fields, '', { meta: { stopped: true } }), spec, tZh)
  assert.equal(metaStopped.state, 'error')
  assert.equal(metaStopped.summaryText, purpose)

  const reconstructedFields = { session_id: 'from-view', description: 'Reconstruct the session view' }
  const reconstructed = api.toolviewModel({
    phase: 'result', name: 'session_info', args: argsOf(reconstructedFields), call: null,
    content: [{ type: 'text', text: '{"ok":true}' }], isError: false
  }, spec, tZh)
  assert.equal(reconstructed.expandable, true)
  assert.equal(reconstructed.summaryText, 'Reconstruct the session view')
  assert.match(reconstructed.inputText, /from-view/)

  assert.equal(api.toolviewPretty('{"a":1}'), '{\n  "a": 1\n}')
  assert.equal(api.toolviewPretty('not json'), 'not json')
  assert.equal(api.toolviewPurpose(argsOf({ description: '  first\nsecond  ' })), 'first second')
  assert.equal(api.toolviewPurpose(argsOf({ description: '   ' })), '')

  const capped = api.toolviewModel(resultBlock('session_info', fields, 'x'.repeat(api.TOOLVIEW_MAX_PREVIEW + 1)), spec, tZh)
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
