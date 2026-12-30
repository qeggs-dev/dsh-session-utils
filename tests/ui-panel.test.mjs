/**
 * Session Utils panel UI tests: workspace lifecycle controls and the scoped
 * session-search box. client.js runs in node:vm with a tiny hook runtime so the
 * real components, state transitions and injected actions are exercised here.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)
const flush = () => new Promise((resolve) => setImmediate(resolve))
const plain = (value) => JSON.parse(JSON.stringify(value))

/** Minimal React hook runtime for direct component tests. */
function createHookRuntime() {
  const slots = []
  let cursor = 0
  let pendingEffects = []
  let dirty = false
  const React = {
    createElement(type, props, ...children) {
      const own = { ...(props ?? {}) }
      if (children.length === 1) own.children = children[0]
      else if (children.length > 1) own.children = children
      return { type, props: own }
    },
    Fragment: 'Fragment',
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      const setState = (action) => {
        const next = typeof action === 'function' ? action(slots[index]) : action
        if (!Object.is(slots[index], next)) {
          slots[index] = next
          dirty = true
        }
      }
      return [slots[index], setState]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots) || slots[index]?.__ref !== true) slots[index] = { __ref: true, current: initial }
      return slots[index]
    },
    useMemo(factory) {
      return factory()
    },
    useCallback(callback) {
      return callback
    },
    useEffect(effect, deps) {
      const index = cursor++
      pendingEffects.push({ index, effect, deps })
    }
  }
  return {
    React,
    begin() {
      cursor = 0
      pendingEffects = []
      dirty = false
    },
    end() {
      for (const item of pendingEffects) {
        const previous = slots[item.index]
        const changed = previous === undefined
          || previous.__effect !== true
          || !Array.isArray(item.deps)
          || !Array.isArray(previous.deps)
          || item.deps.some((dep, index) => !Object.is(dep, previous.deps[index]))
        if (!changed) continue
        if (typeof previous?.cleanup === 'function') previous.cleanup()
        const cleanup = item.effect()
        slots[item.index] = {
          __effect: true,
          deps: item.deps,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined
        }
      }
      return dirty
    },
    cleanup() {
      for (const slot of slots) {
        if (slot?.__effect === true && typeof slot.cleanup === 'function') slot.cleanup()
      }
    },
    reset() {
      slots.length = 0
      cursor = 0
      pendingEffects = []
      dirty = false
    }
  }
}

/** Evaluate client.js in a VM and return its real plugin plus test surface. */
async function loadClient(options = {}) {
  const source = await readFile(CLIENT_PATH, 'utf8')
  const reactRuntime = createHookRuntime()
  let registration
  const window = {
    __ModuleLoader__: { load(value) { registration = value } },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {}
  }
  vm.runInNewContext(source, {
    window,
    console,
    document: options.document,
    navigator: undefined,
    fetch: options.fetch ?? (async () => { throw new Error('unexpected fetch in unit test') }),
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout,
    TextDecoder: options.TextDecoder ?? TextDecoder,
    TextEncoder: options.TextEncoder ?? TextEncoder,
    ReadableStream: options.ReadableStream ?? ReadableStream,
    AbortController: options.AbortController ?? AbortController
  }, { filename: 'client.js' })
  const plugin = registration.factory((id) => {
    if (id === 'react') return reactRuntime.React
    throw new Error('unexpected module ' + id)
  })
  assert.ok(plugin.__sessionUtilsUiTest, 'client exposes its hidden UI test surface')
  return { plugin, ui: plugin.__sessionUtilsUiTest, reactRuntime }
}

/** Mount one function component and return a manual rerender handle. */
function mount(Component, props, reactRuntime) {
  if (typeof reactRuntime.reset === 'function') reactRuntime.reset()
  const instance = {
    props,
    tree: null,
    rerender(nextProps) {
      if (nextProps !== undefined) instance.props = nextProps
      for (let pass = 0; pass < 8; pass += 1) {
        reactRuntime.begin()
        instance.tree = Component(instance.props)
        if (!reactRuntime.end()) break
      }
      return instance.tree
    },
    unmount() {
      reactRuntime.cleanup()
    }
  }
  instance.rerender()
  return instance
}

function all(tree, predicate, output = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return output
  if (Array.isArray(tree)) {
    for (const child of tree) all(child, predicate, output)
    return output
  }
  if (predicate(tree)) output.push(tree)
  if (tree.props !== undefined && tree.props !== null && 'children' in tree.props) {
    all(tree.props.children, predicate, output)
  }
  return output
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function button(tree, label) {
  const match = all(tree, (node) => node.type === 'button'
    && (textOf(node).trim() === label || node.props?.['aria-label'] === label || node.props?.title === label))[0]
  assert.ok(match, 'expected a button named ' + label)
  return match
}

/** Open the first (or nth) row kebab menu and rerender the mounted component. */
function openRowMenu(instance, index = 0) {
  const triggers = all(instance.tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'menu')
  const trigger = triggers[index]
  assert.ok(trigger, 'expected a row kebab menu trigger at index ' + index)
  trigger.props.onClick()
  return instance.rerender()
}

/** Click one option in the currently open row menu and rerender. */
function chooseRowMenu(instance, label, index = 0) {
  const tree = openRowMenu(instance, index)
  const item = all(tree, (node) => node.props?.role === 'menuitem' && textOf(node).trim() === label)[0]
  assert.ok(item, 'expected row menu option ' + label)
  item.props.onClick()
  return instance.rerender()
}

/** All option labels of the currently open row menu. */
function rowMenuLabels(tree) {
  return all(tree, (node) => node.props?.role === 'menuitem').map((node) => textOf(node).trim())
}

/** Find the row menu option with the given label. */
function menuItem(tree, label) {
  const item = all(tree, (node) => node.props?.role === 'menuitem' && textOf(node).trim() === label)[0]
  assert.ok(item, 'expected row menu option ' + label)
  return item
}

/** RowMenu component node passed by a row component (not yet rendered). */
function menuFor(tree, ui, index = 0) {
  return all(tree, (node) => node.type === ui.RowMenu)[index]
}

/** Visible option labels of a RowMenu node. */
function menuLabels(menu) {
  assert.ok(menu, 'expected a RowMenu node')
  return menu.props.items.map((item) => item.label)
}

/** Select one option on a RowMenu node, as its button click would. */
function chooseMenuOption(instance, ui, label, index = 0) {
  const menu = menuFor(instance.tree, ui, index)
  assert.ok(menu, 'expected a RowMenu node')
  const item = menu.props.items.find((entry) => entry.label === label)
  assert.ok(item, 'expected menu option ' + label)
  item.onSelect()
  return instance.rerender()
}

/** Find the custom UiSelect node by its aria label. */
function uiSelect(tree, ui, label) {
  return all(tree, (node) => node.type === ui.UiSelect && node.props?.['aria-label'] === label)[0]
}

function byClass(tree, className) {
  return all(tree, (node) => typeof node.props?.className === 'string'
    && node.props.className.split(/\s+/).includes(className))
}

/** Fake Host/Client services for apply registration tests. */
async function applyWith(services) {
  const { plugin, ui, reactRuntime } = await loadClient()
  const registrations = []
  const ctx = {
    effect(factory) {
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      return services[name]
    },
    inject(deps, callback) {
      if (!deps.every((dep) => services[dep] !== undefined)) return () => {}
      const scope = {
        get(name) {
          return services[name]
        },
        effect(factory) {
          const dispose = factory()
          return typeof dispose === 'function' ? dispose : () => {}
        }
      }
      const dispose = callback(scope)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    slots: {
      inject(_owner, callback) {
        const result = callback()
        if (result !== null && typeof result === 'object' && typeof result[Symbol.iterator] === 'function') {
          for (const _entry of result) { /* drain generator registrations */ }
        }
        return () => {}
      },
      register(options, Component) {
        registrations.push({ options, Component })
        return () => {}
      }
    }
  }
  plugin.apply(ctx)
  return { registrations, plugin, ui, reactRuntime }
}

test('apply registers the root panel and sidebar icon only when workspaces exist', async () => {
  const calls = []
  const snapshot = { items: [{ workspaceId: 'ws-1', title: 'Demo', path: '/demo', sessionIds: [] }] }
  const fakeWorkspaces = {
    list: { getSnapshot: () => snapshot },
    async create(input) { calls.push(['create', input]); return snapshot.items[0] },
    async rename(id, title) { calls.push(['rename', id, title]); return { workspaceId: id, title } },
    async delete(id) { calls.push(['delete', id]) },
    async insertBefore(id, before) { calls.push(['insertBefore', id, before]) }
  }
  const opened = []
  const uiCalls = []
  const renameCalls = []
  const statusCalls = []
  const fakeUiWorkspace = {
    openSession(id) { opened.push(id) },
    startSession(id) { uiCalls.push(['start', id]) },
    async pinSession(id) { uiCalls.push(['pin', id]) },
    async unpinSession(id) { uiCalls.push(['unpin', id]) },
    async archiveSession(...args) { uiCalls.push(['archive', ...args]) },
    async unarchiveSession(id) { uiCalls.push(['unarchive', id]) }
  }
  const fakeStatus = { async mark(id, unread) { statusCalls.push([id, unread]) } }
  const fakeSessions = {
    async using(sessionId, options, operation) {
      renameCalls.push({ sessionId, source: options.source })
      return operation({ binding: { session: { async rename(title) { renameCalls.push({ title }); return { ok: true } } } } })
    }
  }
  const { registrations, ui, reactRuntime } = await applyWith({
    workspaces: fakeWorkspaces,
    uiWorkspace: fakeUiWorkspace,
    sessions: fakeSessions,
    uiSession: { sessionStatus: fakeStatus },
    'uiSession:sessionStatus': fakeStatus
  })
  const main = registrations.find(({ options }) => options.name === 'main' && options.key === ui.UI_PANEL_ID)
  assert.ok(main, 'main keyed slot is registered')
  const side = registrations.find(({ options }) => options.name === 'sidebar.panellist' && options.id === ui.UI_PANEL_ID)
  assert.ok(side, 'sidebar.panellist entry is registered')
  assert.equal(side.options.order, 20)
  assert.equal(side.Component, ui.PanelGlyph)
  assert.equal(side.options.label(), '会话工具', 'fallback locale supplies the Chinese label')
  const injected = main.options.inject()
  assert.equal(typeof injected.actions.createWorkspace, 'function')
  assert.equal(typeof injected.actions.searchSessions, 'function')
  assert.equal(typeof injected.actions.openSession, 'function')
  assert.equal(injected.actions.openSession('session-x'), true)
  assert.deepEqual(opened, ['session-x'])
  assert.equal(injected.actions.newSessionInWorkspace('ws-1'), true)
  await injected.actions.pinSession('session-x')
  await injected.actions.unpinSession('session-x')
  await injected.actions.archiveSession('session-x')
  await injected.actions.archiveSession('session-x', { stopActivity: true })
  await injected.actions.unarchiveSession('session-x')
  assert.deepEqual(plain(uiCalls), [
    ['start', 'ws-1'],
    ['pin', 'session-x'],
    ['unpin', 'session-x'],
    ['archive', 'session-x'],
    ['archive', 'session-x', { stopActivity: true }],
    ['unarchive', 'session-x']
  ])
  assert.equal(uiCalls[3].length, 2, 'plain archive passes no options argument')
  await injected.actions.renameSession('session-x', 'Renamed')
  assert.deepEqual(plain(renameCalls), [{ sessionId: 'session-x', source: 'workspaceOperation' }, { title: 'Renamed' }])
  await injected.actions.markSession('session-x', true)
  assert.deepEqual(plain(statusCalls), [['session-x', true]])
  await injected.actions.createWorkspace({ path: '/demo' })
  assert.deepEqual(plain(calls[0]), ['create', { path: '/demo' }])
  const missingUi = await applyWith({ workspaces: fakeWorkspaces })
  const missingMain = missingUi.registrations.find(({ options }) => options.name === 'main' && options.key === ui.UI_PANEL_ID)
  assert.equal(missingMain.options.inject().actions.openSession('session-x'), false, 'missing uiWorkspace is reported, not thrown')

  // The real panel wrapper injects the plugin translator and actions.
  const wrapped = main.Component({
    useWorkspaces: (selector) => selector(snapshot),
    useRemoteAccess: () => true,
    useWorkspaceAccess: () => true,
    actions: injected.actions
  })
  assert.equal(wrapped.type, ui.SessionUtilsPanel)
  assert.equal(typeof wrapped.props.t, 'function')
  const mounted = mount(wrapped.type, wrapped.props, reactRuntime)
  const tree = mounted.tree
  assert.match(textOf(tree), /会话工具/)
  assert.match(textOf(tree), /工作区/)
  assert.match(textOf(tree), /搜索会话/)

  const without = await applyWith({})
  assert.equal(without.registrations.some(({ options }) => options.name === 'main' && options.key === ui.UI_PANEL_ID), false)
  assert.equal(without.registrations.some(({ options }) => options.name === 'sidebar.panellist' && options.id === ui.UI_PANEL_ID), false)
})

test('createPanelActions uses workspace commands and preserves existing titles', async () => {
  const { ui } = await loadClient()
  const calls = []
  const snapshot = { items: [{ workspaceId: 'ws-old', title: 'Old', path: '/old' }] }
  const workspaces = {
    list: { getSnapshot: () => snapshot },
    async create(input) {
      calls.push(['create', input])
      if (input.path === '/new') {
        const created = { workspaceId: 'ws-new', title: 'folder', path: '/new' }
        snapshot.items = [created, ...snapshot.items]
        return created
      }
      if (input.path === '/untitled') {
        const created = { workspaceId: 'ws-untitled', title: 'untitled', path: '/untitled' }
        snapshot.items = [created, ...snapshot.items]
        return created
      }
      return snapshot.items.find((row) => row.path === input.path) ?? snapshot.items[0]
    },
    async rename(id, title) {
      calls.push(['rename', id, title])
      const found = snapshot.items.find((row) => row.workspaceId === id)
      if (found !== undefined) found.title = title
      return { workspaceId: id, title, path: '/new' }
    },
    async delete(id) { calls.push(['delete', id]) },
    async insertBefore(id, before) { calls.push(['insertBefore', id, before]) }
  }
  const opened = []
  const posted = []
  const actions = ui.createPanelActions(
    workspaces,
    (id) => { opened.push(id); return true },
    async (url, body) => { posted.push({ url, body }); return { ok: true, total: 0, sessions: [] } }
  )

  const created = await actions.createWorkspace({ path: '  /new  ', title: '  Fresh Name  ' })
  assert.deepEqual(plain(calls[0]), ['create', { path: '/new' }])
  assert.deepEqual(plain(calls[1]), ['rename', 'ws-new', 'Fresh Name'])
  assert.equal(created.created, true)
  assert.equal(created.titleApplied, true)
  assert.equal(created.workspace.title, 'Fresh Name')

  const existing = await actions.createWorkspace({ path: '/old', title: 'Should not rename' })
  assert.equal(existing.created, false)
  assert.equal(existing.titleApplied, false)
  assert.equal(calls.filter((call) => call[0] === 'rename').length, 1, 'existing workspaces are never renamed by create')

  const untitled = await actions.createWorkspace({ path: '/untitled' })
  assert.equal(untitled.created, true)
  assert.equal(untitled.titleApplied, false)
  assert.equal(calls.filter((call) => call[0] === 'rename').length, 1, 'no title means no rename')

  await actions.renameWorkspace('ws-new', 'Again')
  await actions.deleteWorkspace('ws-new')
  await actions.moveWorkspace('ws-new', 'ws-old')
  await actions.moveWorkspace('ws-new', undefined)
  assert.deepEqual(plain(calls.slice(-4, -1)), [
    ['rename', 'ws-new', 'Again'],
    ['delete', 'ws-new'],
    ['insertBefore', 'ws-new', 'ws-old']
  ])
  const tail = calls.at(-1)
  assert.equal(tail[0], 'insertBefore')
  assert.equal(tail[1], 'ws-new')
  assert.equal(tail[2], undefined, 'moving to the end omits the anchor')
  assert.equal(actions.openSession('session-x'), true)
  assert.deepEqual(opened, ['session-x'])
  const payload = { pattern: 'needle', mode: 'thinking', limit: 50 }
  const result = await actions.searchSessions(payload)
  assert.deepEqual(plain(result), { ok: true, total: 0, sessions: [] })
  assert.deepEqual(plain(posted), [{ url: ui.UI_SEARCH_URL, body: payload }])
  assert.equal(ui.uiErrorMessage({ rpcError: { message: 'rpc explanation' } }), 'rpc explanation')
  assert.equal(ui.uiErrorMessage(new Error('plain')), 'plain')
  assert.equal(ui.uiErrorMessage('raw'), 'raw')
  assert.equal(ui.uiWorkspaceId({ workspaceId: 'a', id: 'b' }), 'a')
  assert.equal(ui.uiWorkspaceId({ id: 'legacy' }), 'legacy')
  assert.equal(ui.uiWorkspaceId(null), '')
})

test('SessionUtilsPanel renders three tabs, switches panels and keeps every view mounted', async () => {
  const { ui, reactRuntime } = await loadClient()
  const snapshot = {
    items: [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: ['s1'] }],
    archivedSessionIds: ['s1'],
    state: 'ready',
    error: null
  }
  const actions = {}
  const instance = mount(ui.SessionUtilsPanel, {
    useWorkspaces: (selector) => selector(snapshot),
    useRemoteAccess: () => true,
    useWorkspaceAccess: () => true,
    actions
  }, reactRuntime)
  let tree = instance.tree
  let tabs = all(tree, (node) => node.props?.role === 'tab')
  assert.equal(tabs.length, 3)
  assert.deepEqual(tabs.map(textOf), ['工作区', '会话', '搜索会话'])
  assert.equal(tabs[0].props['aria-selected'], true)
  assert.equal(byClass(tree, 'su-console-brand').length, 1, 'branded header is rendered')
  assert.equal(byClass(tree, 'su-console-mark').length, 1)
  assert.equal(byClass(tree, 'su-console-badge').length, 1)
  assert.equal(byClass(tree, 'su-console-tab-icon').length, 3, 'every tab carries an icon')
  let panels = all(tree, (node) => node.props?.role === 'tabpanel')
  assert.equal(panels.length, 3)
  assert.deepEqual(panels.map((panel) => panel.props.hidden), [false, true, true])
  const workspacesView = all(tree, (node) => node.type === ui.WorkspacesView)[0]
  assert.equal(workspacesView.props.canCreate, true)
  assert.equal(workspacesView.props.snapshot, snapshot)
  const sessionsView = all(tree, (node) => node.type === ui.SessionsView)[0]
  assert.equal(sessionsView.props.workspacesSnapshot, snapshot)
  assert.ok(all(tree, (node) => node.type === ui.SessionSearchView)[0], 'search view is mounted up front')

  tabs[1].props.onClick()
  tree = instance.rerender()
  tabs = all(tree, (node) => node.props?.role === 'tab')
  panels = all(tree, (node) => node.props?.role === 'tabpanel')
  assert.equal(tabs[1].props['aria-selected'], true)
  assert.deepEqual(panels.map((panel) => panel.props.hidden), [true, false, true])

  tabs[2].props.onClick()
  tree = instance.rerender()
  tabs = all(tree, (node) => node.props?.role === 'tab')
  panels = all(tree, (node) => node.props?.role === 'tabpanel')
  assert.equal(tabs[2].props['aria-selected'], true)
  assert.deepEqual(panels.map((panel) => panel.props.hidden), [true, true, false])
  assert.equal(all(tree, (node) => node.type === ui.WorkspacesView).length, 1, 'views stay mounted')

  instance.rerender({
    useWorkspaces: (selector) => selector(snapshot),
    useRemoteAccess: () => false,
    useWorkspaceAccess: () => false,
    actions
  })
  const readOnly = all(instance.tree, (node) => node.type === ui.WorkspacesView)[0]
  assert.equal(readOnly.props.canCreate, false)
  instance.unmount()
})

test('WorkspacesView creates workspaces, validates the path and reports host errors', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  let outcome = async (input) => ({ created: true, titleApplied: typeof input.title === 'string', workspace: { workspaceId: 'ws-new', title: 'New Title', path: '/new' } })
  const actions = { createWorkspace: async (input) => { calls.push(input); return outcome(input) } }
  const snapshot = { items: [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: ['s1', 's2'] }], archivedSessionIds: ['s2'], state: 'ready', error: null }
  const instance = mount(ui.WorkspacesView, { t: undefined, snapshot, actions, canCreate: true, useWorkspaceAccess: () => true, onNotice: () => {} }, reactRuntime)
  let tree = instance.rerender()
  // Nested rows are rendered separately below; this view supplies their props.
  const row = all(tree, (node) => node.type === ui.WorkspaceRow)[0]
  assert.equal(row.props.sessionCount, 1, 'archived sessions are excluded from the displayed count')
  let inputs = all(tree, (node) => node.type === 'input')
  assert.equal(inputs.length, 2)
  inputs[0].props.onChange({ target: { value: '  /new  ' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'input')[1].props.onChange({ target: { value: '  New Title  ' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[0]), { path: '/new', title: '  New Title  ' })
  assert.match(textOf(tree), /已添加工作区「New Title」。/)
  inputs = all(tree, (node) => node.type === 'input')
  assert.equal(inputs[0].props.value, '', 'path clears after creation')
  assert.equal(inputs[1].props.value, '', 'title clears after creation')
  assert.equal(all(tree, (node) => node.props?.role === 'status').some((node) => textOf(node).includes('已添加工作区')), true)

  // Whitespace-only input is rejected locally without calling the Host.
  inputs[0].props.onChange({ target: { value: '   ' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  tree = instance.rerender()
  assert.equal(calls.length, 1)
  assert.equal(all(tree, (node) => node.props?.role === 'alert').some((node) => textOf(node).includes('请输入已存在目录的绝对路径')), true)

  // Existing directory reuses the controller's idempotent result.
  outcome = async () => ({ created: false, titleApplied: false, workspace: { workspaceId: 'ws-a', title: 'Alpha', path: '/alpha' } })
  all(tree, (node) => node.type === 'input')[0].props.onChange({ target: { value: '/alpha' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /该目录已注册为工作区「Alpha」。/)

  // Host failures surface their readable message.
  outcome = async () => { throw Object.assign(new Error('wrapper'), { rpcError: { message: 'folder does not exist' } }) }
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /操作失败：folder does not exist/)
  assert.equal(all(tree, (node) => node.props?.['data-tone'] === 'error').some((node) => textOf(node).includes('folder does not exist')), true)
  instance.unmount()
})

test('WorkspacesView renders loading, empty, error and permission states', async () => {
  const { ui, reactRuntime } = await loadClient()
  const actions = { createWorkspace: async () => ({ created: true }) }
  let props = { t: undefined, snapshot: { items: [], archivedSessionIds: [], state: 'loading', error: null }, actions, canCreate: true }
  let instance = mount(ui.WorkspacesView, props, reactRuntime)
  assert.match(textOf(instance.tree), /正在加载工作区…/)
  assert.equal(all(instance.tree, (node) => node.props?.['aria-busy'] === 'true').length, 1)
  props = { ...props, snapshot: { items: [], archivedSessionIds: [], state: 'error', error: { message: 'controller offline' } } }
  instance.rerender(props)
  assert.match(textOf(instance.tree), /无法读取工作区列表：controller offline/)
  props = { ...props, snapshot: { items: [], archivedSessionIds: [], state: 'ready', error: null } }
  instance.rerender(props)
  assert.match(textOf(instance.tree), /还没有注册的工作区。/)
  props = { ...props, canCreate: false }
  instance.rerender(props)
  assert.match(textOf(instance.tree), /当前访问权限不允许添加工作区。/)
  assert.equal(all(instance.tree, (node) => node.type === 'form').length, 0)
  instance.unmount()
})

test('WorkspaceRow renames, reorders and deletes through the kebab menu and wires drag events', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const notices = []
  const dragCalls = []
  const items = [
    { workspaceId: 'ws-a', title: 'Alpha', path: '/a' },
    { workspaceId: 'ws-b', title: 'Beta', path: '/b' },
    { workspaceId: 'ws-c', title: 'Gamma', path: '/c' }
  ]
  const actions = {
    async renameWorkspace(id, title) { calls.push(['rename', id, title]); return { workspaceId: id, title } },
    async moveWorkspace(id, before) { calls.push(['move', id, before]) },
    async deleteWorkspace(id) { calls.push(['delete', id]) }
  }
  const props = {
    t: undefined,
    workspace: items[1],
    items,
    index: 1,
    sessionCount: 4,
    actions,
    dragMarker: '',
    dragging: false,
    moving: false,
    useWorkspaceAccess: () => true,
    onNotice: (tone, text) => notices.push({ tone, text }),
    onHandleDragStart: (id, event) => dragCalls.push(['start', id, event]),
    onHandleDragEnd: (id, event) => dragCalls.push(['end', id, event]),
    onRowDragOver: (id, event) => dragCalls.push(['over', id, event]),
    onRowDrop: (id, event) => dragCalls.push(['drop', id, event])
  }
  const instance = mount(ui.WorkspaceRow, props, reactRuntime)
  let tree = instance.rerender()
  assert.match(textOf(tree), /Beta/)
  assert.match(textOf(tree), /4 个会话/)
  const handle = all(tree, (node) => node.props?.['data-su-drag-handle'] === 'ws-b')[0]
  assert.ok(handle, 'workspace row has a drag handle on the left')
  assert.equal(handle.props.draggable, true)
  assert.equal(handle.props['aria-label'], '拖动以调整顺序')
  const startedEvent = { stopPropagation() {}, dataTransfer: {} }
  handle.props.onDragStart(startedEvent)
  assert.deepEqual(plain(dragCalls[0].slice(0, 2)), ['start', 'ws-b'])
  assert.equal(dragCalls[0][2], startedEvent)
  const rowNode = all(tree, (node) => node.props?.['data-su-workspace-row'] === 'ws-b')[0]
  const overEvent = { clientY: 1 }
  rowNode.props.onDragOver(overEvent)
  rowNode.props.onDrop(overEvent)
  assert.deepEqual(plain(dragCalls.slice(1).map((entry) => entry.slice(0, 2))), [['over', 'ws-b'], ['drop', 'ws-b']])
  handle.props.onDragEnd({})
  assert.deepEqual(plain(dragCalls.at(-1).slice(0, 2)), ['end', 'ws-b'])

  let menu = menuFor(tree, ui)
  assert.ok(menu, 'the row renders one kebab menu')
  assert.equal(menu.props.label, '更多操作')
  assert.deepEqual(plain(menuLabels(menu)), ['新建会话', '重命名', '上移', '下移', '删除'])
  assert.equal(menu.props.items.find((item) => item.label === '上移').disabled, false)
  assert.equal(menu.props.items.find((item) => item.label === '下移').disabled, false)
  assert.equal(menu.props.items.find((item) => item.label === '新建会话').label, '新建会话')
  tree = chooseMenuOption(instance, ui, '上移')
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[0]), ['move', 'ws-b', 'ws-a'])

  tree = chooseMenuOption(instance, ui, '下移')
  await flush()
  tree = instance.rerender()
  assert.equal(calls[1][0], 'move')
  assert.equal(calls[1][1], 'ws-b')
  assert.equal(calls[1][2], undefined, 'moving down from the middle anchors after the next row (to the end)')

  // Rename inline input and save.
  tree = chooseMenuOption(instance, ui, '重命名')
  let input = all(tree, (node) => node.type === 'input')[0]
  assert.equal(input.props.value, 'Beta')
  input.props.onChange({ target: { value: '  Beta Two  ' } })
  tree = instance.rerender()
  button(tree, '保存').props.onClick()
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[2]), ['rename', 'ws-b', 'Beta Two'])
  assert.ok(notices.some((notice) => notice.tone === 'ok' && notice.text.includes('Beta Two')))
  assert.equal(all(tree, (node) => node.type === 'input').length, 0, 'editor closes after save')

  // Empty rename stays inline with an alert and performs no command.
  tree = chooseMenuOption(instance, ui, '重命名')
  input = all(tree, (node) => node.type === 'input')[0]
  input.props.onChange({ target: { value: '   ' } })
  tree = instance.rerender()
  button(tree, '保存').props.onClick()
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /工作区标题不能为空。/)
  assert.equal(calls.length, 3)
  instance.unmount()

  // Separate mount for delete confirmation, boundary options and denied actions.
  const deleteCalls = []
  const rowInstance = mount(ui.WorkspaceRow, {
    ...props,
    workspace: items[0],
    index: 0,
    actions: { ...actions, async deleteWorkspace(id) { deleteCalls.push(id) } },
    onNotice: (tone, text) => notices.push({ tone, text })
  }, reactRuntime)
  let rowTree = rowInstance.rerender()
  const firstMenu = menuFor(rowTree, ui)
  assert.equal(firstMenu.props.items.find((item) => item.label === '上移').disabled, true, 'first row cannot move up')
  rowTree = chooseMenuOption(rowInstance, ui, '删除')
  assert.match(textOf(rowTree), /目录和会话日志都会保留/)
  button(rowTree, '取消').props.onClick()
  rowTree = rowInstance.rerender()
  assert.equal(all(rowTree, (node) => node.className?.includes?.('su-ui-confirm')).length, 0)
  rowTree = chooseMenuOption(rowInstance, ui, '删除')
  button(rowTree, '移除工作区').props.onClick()
  await flush()
  rowTree = rowInstance.rerender()
  assert.deepEqual(deleteCalls, ['ws-a'])
  assert.ok(notices.some((notice) => notice.text.includes('已移除工作区「Alpha」')))

  const readOnly = mount(ui.WorkspaceRow, {
    ...props,
    actions: {},
    useWorkspaceAccess: () => false
  }, reactRuntime)
  const readOnlyTree = readOnly.tree
  assert.deepEqual(plain(menuLabels(menuFor(readOnlyTree, ui))), [], 'no options when no action is allowed')
  assert.equal(all(readOnlyTree, (node) => node.props?.['data-su-drag-handle'] !== undefined).length, 0, 'no drag handle without reorder access')
  readOnly.unmount()
  rowInstance.unmount()
})

test('WorkspaceRow starts a new session from the workspace and gates it with session/create', async () => {
  const { ui, reactRuntime } = await loadClient()
  const started = []
  const notices = []
  const workspace = { workspaceId: 'ws-a', title: 'Alpha', path: '/a' }
  const actions = { newSessionInWorkspace(id) { started.push(id); return true } }
  const instance = mount(ui.WorkspaceRow, {
    t: undefined,
    workspace,
    items: [workspace],
    index: 0,
    sessionCount: 0,
    actions,
    useWorkspaceAccess: (_id, action) => action === 'session/create',
    onNotice: (tone, text) => notices.push({ tone, text })
  }, reactRuntime)
  let tree = chooseMenuOption(instance, ui, '新建会话')
  assert.deepEqual(started, ['ws-a'])
  assert.equal(notices.length, 0)
  tree = instance.rerender({
    t: undefined, workspace, items: [workspace], index: 0, sessionCount: 0, actions,
    useWorkspaceAccess: () => true,
    onNotice: (tone, text) => notices.push({ tone, text })
  })
  // Missing bridge reports failure instead of throwing.
  tree = instance.rerender({
    t: undefined, workspace, items: [workspace], index: 0, sessionCount: 0,
    actions: { newSessionInWorkspace: () => false },
    useWorkspaceAccess: () => true,
    onNotice: (tone, text) => notices.push({ tone, text })
  })
  tree = chooseMenuOption(instance, ui, '新建会话')
  assert.ok(notices.some((notice) => notice.tone === 'error' && notice.text.includes('无法为该工作区打开新建会话')))
  tree = instance.rerender({
    t: undefined, workspace, items: [workspace], index: 0, sessionCount: 0, actions,
    useWorkspaceAccess: () => false,
    onNotice: (tone, text) => notices.push({ tone, text })
  })
  assert.deepEqual(plain(menuLabels(menuFor(tree, ui))), [])
  instance.unmount()
})

test('WorkspacesView drags workspace rows through the left handle and calls the controller once', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  let fail = false
  const actions = {
    async moveWorkspace(id, before) {
      calls.push([id, before])
      if (fail) throw new Error('move denied')
    }
  }
  const items = [
    { workspaceId: 'ws-a', title: 'Alpha', path: '/a' },
    { workspaceId: 'ws-b', title: 'Beta', path: '/b' },
    { workspaceId: 'ws-c', title: 'Gamma', path: '/c' }
  ]
  const snapshot = { items, archivedSessionIds: [], state: 'ready', error: null }
  const instance = mount(ui.WorkspacesView, {
    t: undefined, snapshot, actions, canCreate: false, useWorkspaceAccess: () => true
  }, reactRuntime)
  const rowNode = (tree, id) => all(tree, (node) => node.type === ui.WorkspaceRow && node.props.workspace.workspaceId === id)[0]
  let tree = instance.rerender()
  const startData = {}
  const startEvent = { dataTransfer: { setData(kind, value) { startData[kind] = value }, effectAllowed: '' } }
  rowNode(tree, 'ws-c').props.onHandleDragStart('ws-c', startEvent)
  tree = instance.rerender()
  assert.equal(startData['text/plain'], 'ws-c')
  assert.equal(rowNode(tree, 'ws-c').props.dragging, true)
  const overEvent = (clientY) => ({ preventDefault() {}, clientY, dataTransfer: {}, currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 40 }) } })
  rowNode(tree, 'ws-a').props.onRowDragOver('ws-a', overEvent(2))
  tree = instance.rerender()
  assert.equal(rowNode(tree, 'ws-a').props.dragMarker, 'before')
  const preview = mount(ui.WorkspaceRow, rowNode(tree, 'ws-a').props, reactRuntime)
  assert.equal(byClass(preview.tree, 'su-ui-ws')[0].props['data-su-drop'], 'before', 'the row renders the insertion marker from dragMarker')
  assert.equal(byClass(preview.tree, 'su-ui-ws')[0].props['data-su-dragging'], undefined)
  preview.unmount()
  const sourcePreview = mount(ui.WorkspaceRow, rowNode(tree, 'ws-c').props, reactRuntime)
  assert.equal(byClass(sourcePreview.tree, 'su-ui-ws')[0].props['data-su-dragging'], 'true', 'the dragged row dims through data-su-dragging')
  sourcePreview.unmount()
  rowNode(tree, 'ws-a').props.onRowDrop('ws-a', { preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[0]), ['ws-c', 'ws-a'])
  assert.equal(rowNode(tree, 'ws-c').props.dragging, false)
  assert.equal(rowNode(tree, 'ws-a').props.dragMarker, '')
  assert.match(textOf(tree), /已调整工作区顺序/)

  // Dropping on the lower half inserts after the hovered row.
  rowNode(tree, 'ws-a').props.onHandleDragStart('ws-a', { dataTransfer: { setData() {}, effectAllowed: '' } })
  tree = instance.rerender()
  rowNode(tree, 'ws-b').props.onRowDragOver('ws-b', overEvent(30))
  tree = instance.rerender()
  assert.equal(rowNode(tree, 'ws-b').props.dragMarker, 'after')
  rowNode(tree, 'ws-b').props.onRowDrop('ws-b', { preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[1]), ['ws-a', 'ws-c'])

  // A rejected reorder surfaces an error notice instead of throwing.
  fail = true
  rowNode(tree, 'ws-c').props.onHandleDragStart('ws-c', { dataTransfer: { setData() {}, effectAllowed: '' } })
  tree = instance.rerender()
  rowNode(tree, 'ws-a').props.onRowDragOver('ws-a', overEvent(2))
  tree = instance.rerender()
  rowNode(tree, 'ws-a').props.onRowDrop('ws-a', { preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /操作失败：move denied/)

  // Dropping where the row already sits performs no controller call.
  fail = false
  const before = calls.length
  rowNode(tree, 'ws-a').props.onHandleDragStart('ws-a', { dataTransfer: { setData() {}, effectAllowed: '' } })
  tree = instance.rerender()
  rowNode(tree, 'ws-b').props.onRowDragOver('ws-b', overEvent(2))
  tree = instance.rerender()
  rowNode(tree, 'ws-b').props.onRowDrop('ws-b', { preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.equal(calls.length, before, 'same-position drop is a no-op')
  instance.unmount()
})

test('RowMenu opens options from the three-dot trigger and closes after selection', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const items = [
    { label: '打开', onSelect: () => calls.push('open') },
    { label: '删除', danger: true, onSelect: () => calls.push('delete') }
  ]
  const instance = mount(ui.RowMenu, { label: '更多操作', items }, reactRuntime)
  let tree = instance.rerender()
  let trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'menu')[0]
  assert.ok(trigger)
  assert.equal(trigger.props['aria-label'], '更多操作')
  assert.equal(trigger.props['aria-expanded'], 'false')
  assert.equal(all(tree, (node) => node.props?.role === 'menu').length, 0)
  trigger.props.onClick()
  tree = instance.rerender()
  const menu = all(tree, (node) => node.props?.role === 'menu')[0]
  assert.ok(menu)
  assert.equal(menu.props['data-menu-material'], '')
  const options = all(menu, (node) => node.props?.role === 'menuitem')
  assert.deepEqual(plain(options.map((node) => textOf(node).trim())), ['打开', '删除'])
  assert.equal(options[1].props['data-danger'], 'true')
  options[1].props.onClick()
  tree = instance.rerender()
  assert.deepEqual(calls, ['delete'])
  assert.equal(all(tree, (node) => node.props?.role === 'menu').length, 0, 'choosing closes the menu')
  instance.unmount()

  const disabled = mount(ui.RowMenu, {
    label: '更多操作', items: [{ label: '上移', disabled: true, onSelect: () => calls.push('bad') }]
  }, reactRuntime)
  let dTree = disabled.rerender()
  all(dTree, (node) => node.type === 'button')[0].props.onClick()
  dTree = disabled.rerender()
  assert.equal(all(dTree, (node) => node.props?.role === 'menuitem')[0].props.disabled, true)
  disabled.unmount()

  const busy = mount(ui.RowMenu, {
    label: '更多操作', busy: true, items: [{ label: '打开', onSelect() {} }]
  }, reactRuntime)
  assert.equal(all(busy.tree, (node) => node.type === 'button')[0].props.disabled, true)
  busy.unmount()
  const empty = mount(ui.RowMenu, { label: '更多操作', items: [] }, reactRuntime)
  assert.equal(empty.tree, null, 'no options means no trigger')
  empty.unmount()
})

test('UiSelect renders a rounded custom listbox with mouse, keyboard and outside-click handling', async () => {
  const listeners = new Map()
  const document = {
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type) { listeners.delete(type) },
    body: {},
    head: {}
  }
  const { ui, reactRuntime } = await loadClient({ document })
  const changes = []
  const options = [
    { value: '', label: '全部工作区' },
    { value: 'ws-a', label: 'Alpha — /alpha' },
    { value: 'ws-b', label: 'Beta — /beta' }
  ]
  const props = { value: '', options, onChange: (value) => changes.push(value), 'aria-label': '工作区范围', 'aria-describedby': 'hint' }
  const instance = mount(ui.UiSelect, props, reactRuntime)
  let tree = instance.rerender()
  assert.equal(all(tree, (node) => node.type === 'select').length, 0, 'no native square select is rendered')
  let trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  assert.ok(trigger)
  assert.equal(trigger.props['aria-expanded'], 'false')
  assert.match(textOf(trigger), /全部工作区/)
  trigger.props.onClick()
  tree = instance.rerender()
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  assert.equal(trigger.props['aria-expanded'], 'true')
  assert.equal(trigger.props['data-open'], 'true')
  const listbox = all(tree, (node) => node.props?.role === 'listbox')[0]
  assert.ok(listbox)
  assert.equal(listbox.props['data-menu-material'], '')
  const rendered = all(listbox, (node) => node.props?.role === 'option')
  assert.equal(rendered.length, 3)
  assert.equal(rendered[0].props['aria-selected'], 'true')
  assert.equal(rendered[1].props['data-value'], 'ws-a')
  assert.ok(byClass(rendered[0], 'su-ui-select-check').length === 1)
  rendered[1].props.onClick()
  tree = instance.rerender()
  assert.deepEqual(changes, ['ws-a'])
  assert.equal(all(tree, (node) => node.props?.role === 'listbox').length, 0, 'selecting closes the listbox')
  assert.equal(listeners.has('mousedown'), false, 'outside listener is removed after close')

  // Keyboard: focus stays on the trigger, ArrowDown opens and moves, Enter selects.
  instance.rerender({ ...props, value: 'ws-a' })
  tree = instance.tree
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  let prevented = 0
  trigger.props.onKeyDown({ key: 'ArrowDown', preventDefault() { prevented += 1 } })
  tree = instance.rerender()
  let menu = all(tree, (node) => node.props?.role === 'listbox')[0]
  assert.ok(menu)
  assert.equal(menu.props.tabIndex, -1)
  assert.equal(prevented, 1)
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  trigger.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  tree = instance.rerender()
  menu = all(tree, (node) => node.props?.role === 'listbox')[0]
  const active = all(menu, (node) => node.props?.role === 'option' && node.props?.['data-active'] === 'true')[0]
  assert.equal(active.props['data-value'], 'ws-b')
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  trigger.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  tree = instance.rerender()
  assert.deepEqual(changes, ['ws-a', 'ws-b'])
  assert.equal(all(tree, (node) => node.props?.role === 'listbox').length, 0)

  // Keyboard: Escape on the focused trigger closes the listbox; the listbox handler stays available.
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  trigger.props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  tree = instance.rerender()
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  trigger.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.role === 'listbox').length, 0)

  // Escape closes, and an outside mousedown closes via the document listener.
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  trigger.props.onClick()
  tree = instance.rerender()
  assert.equal(listeners.has('mousedown'), true)
  all(tree, (node) => node.props?.role === 'listbox')[0].props.onKeyDown({ key: 'Escape', preventDefault() {} })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.role === 'listbox').length, 0)
  trigger = all(tree, (node) => node.type === 'button' && node.props?.['aria-haspopup'] === 'listbox')[0]
  trigger.props.onClick()
  tree = instance.rerender()
  listeners.get('mousedown')({ target: {} })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.role === 'listbox').length, 0)
  instance.unmount()
  assert.equal(listeners.has('mousedown'), false)
})

test('SessionsView filters by title, workspace, archived and subagent origin and sorts pinned first', async () => {
  const { ui, reactRuntime } = await loadClient()
  const sessions = [
    { id: 's-pinned', title: 'Pinned Alpha', displayTitle: 'Pinned Alpha', updatedAt: 100 },
    { id: 's-new', title: 'Newest Beta', displayTitle: 'Newest Beta', updatedAt: 500 },
    { id: 's-old', title: 'Older Gamma', displayTitle: 'Older Gamma', updatedAt: 200 },
    { id: 's-arch', title: 'Archived Alpha', updatedAt: 900 },
    { id: 's-sub', title: 'Subagent Alpha', updatedAt: 1000, origin: 'subagent' },
    { id: 's-foreign', title: 'Foreign Alpha', updatedAt: 300 }
  ]
  const snapshot = {
    items: [
      { workspaceId: 'ws-a', title: 'Demo', path: '/demo', sessionIds: ['s-pinned', 's-new', 's-old', 's-arch', 's-sub'] },
      { workspaceId: 'ws-b', title: 'Other', path: '/other', sessionIds: ['s-foreign'] }
    ],
    archivedSessionIds: ['s-arch'],
    pinnedSessionIds: ['s-pinned'],
    state: 'ready',
    error: null
  }
  const statusMap = new Map([
    ['s-new', { running: true, completionUnread: true, completionFailed: false }],
    ['s-old', { running: false, completionUnread: false, completionFailed: false }]
  ])
  const sessionState = { ids: sessions.map((row) => row.id), byId: Object.fromEntries(sessions.map((row) => [row.id, row])), phase: 'ready' }
  const actions = {}
  const instance = mount(ui.SessionsView, {
    t: undefined,
    workspacesSnapshot: snapshot,
    actions,
    useWorkspaceAccess: () => true,
    useSessionAccess: () => true,
    useSessions: (selector) => selector(sessionState),
    useSessionStatus: (selector) => selector(statusMap)
  }, reactRuntime)
  const rowElements = (tree) => all(tree, (node) => node.type === ui.SessionRow)
  let rows = rowElements(instance.tree)
  assert.deepEqual(plain(rows.map((row) => row.props.session.id)), ['s-pinned', 's-new', 's-foreign', 's-old'])
  assert.equal(rows[0].props.pinned, true)
  assert.equal(rows[0].props.archived, false)
  assert.equal(rows[0].props.workspaceTitle, 'Demo')
  assert.equal(rows[2].props.workspaceTitle, 'Other')
  assert.equal(rows[1].props.status.running, true)
  assert.equal(rows[1].props.status.completionUnread, true)
  assert.match(textOf(instance.tree), /4 \/ 4 个会话/)
  let selects = all(instance.tree, (node) => node.type === ui.UiSelect)
  assert.equal(selects.length, 1, 'workspace filter uses the custom rounded select')
  assert.equal(selects[0].props['aria-label'], '工作区范围')
  assert.deepEqual(plain(selects[0].props.options.map((option) => option.value)), ['', '__ungrouped__', 'ws-a', 'ws-b'])

  // Title/ID filter is case-insensitive and combines with workspace.
  let queryInput = all(instance.tree, (node) => node.type === 'input' && node.props['aria-label'] === '筛选会话')[0]
  queryInput.props.onChange({ target: { value: 'ALPHA' } })
  let tree = instance.rerender()
  rows = rowElements(tree)
  assert.deepEqual(rows.map((row) => row.props.session.id), ['s-pinned', 's-foreign'])
  assert.match(textOf(tree), /2 \/ 2 个会话/)
  selects = all(tree, (node) => node.type === ui.UiSelect)
  selects[0].props.onChange('ws-b')
  tree = instance.rerender()
  rows = rowElements(tree)
  assert.deepEqual(rows.map((row) => row.props.session.id), ['s-foreign'])
  assert.match(textOf(tree), /1 \/ 1 个会话/)
  selects = all(tree, (node) => node.type === ui.UiSelect)
  selects[0].props.onChange('__ungrouped__')
  tree = instance.rerender()
  assert.equal(rowElements(tree).length, 0, 'every fixture belongs to a workspace')
  assert.match(textOf(tree), /没有符合当前筛选条件的会话。/)
  selects = all(tree, (node) => node.type === ui.UiSelect)
  selects[0].props.onChange('')
  tree = instance.rerender()
  queryInput = all(tree, (node) => node.type === 'input' && node.props['aria-label'] === '筛选会话')[0]
  queryInput.props.onChange({ target: { value: ' s-old ' } })
  tree = instance.rerender()
  assert.deepEqual(rowElements(tree).map((row) => row.props.session.id), ['s-old'], 'query matches session ids too')
  queryInput = all(tree, (node) => node.type === 'input' && node.props['aria-label'] === '筛选会话')[0]
  queryInput.props.onChange({ target: { value: '' } })
  tree = instance.rerender()

  let checks = all(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(checks.length, 2)
  checks[0].props.onChange({ target: { checked: true } })
  tree = instance.rerender()
  assert.ok(rowElements(tree).some((row) => row.props.session.id === 's-arch'))
  assert.equal(rowElements(tree).some((row) => row.props.session.id === 's-sub'), false)
  checks = all(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')
  checks[1].props.onChange({ target: { checked: true } })
  tree = instance.rerender()
  rows = rowElements(tree)
  assert.deepEqual(rows.map((row) => row.props.session.id), ['s-pinned', 's-sub', 's-arch', 's-new', 's-foreign', 's-old'])
  assert.equal(rows.find((row) => row.props.session.id === 's-arch').props.archived, true)
  assert.match(textOf(tree), /6 \/ 6 个会话/)
  instance.unmount()
})

test('SessionsView paginates large catalogs and shows loading and empty states', async () => {
  const { ui, reactRuntime } = await loadClient()
  const many = Array.from({ length: 35 }, (_, index) => ({
    id: 's-' + String(index).padStart(2, '0'),
    title: 'Session ' + index,
    updatedAt: 1000 - index
  }))
  const state = { ids: many.map((row) => row.id), byId: Object.fromEntries(many.map((row) => [row.id, row])), phase: 'ready' }
  const props = {
    t: undefined,
    workspacesSnapshot: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
    actions: {},
    useSessions: (selector) => selector(state),
    useSessionStatus: (selector) => selector(new Map()),
    useSessionAccess: () => true
  }
  const instance = mount(ui.SessionsView, props, reactRuntime)
  assert.equal(all(instance.tree, (node) => node.type === ui.SessionRow).length, ui.UI_SESSION_PAGE)
  assert.match(textOf(instance.tree), new RegExp('30 / 35 个会话'))
  button(instance.tree, '再显示 5 个').props.onClick()
  const tree = instance.rerender()
  assert.equal(all(tree, (node) => node.type === ui.SessionRow).length, 35)
  assert.match(textOf(tree), /35 \/ 35 个会话/)
  assert.equal(all(tree, (node) => node.type === 'button').some((node) => textOf(node).trim().startsWith('再显示')), false)
  instance.unmount()

  const loading = mount(ui.SessionsView, {
    ...props,
    useSessions: (selector) => selector({ ids: [], byId: {}, phase: 'pending' })
  }, reactRuntime)
  assert.match(textOf(loading.tree), /正在加载会话…/)
  assert.equal(all(loading.tree, (node) => node.props?.['aria-busy'] === 'true').length, 1)
  loading.rerender({ ...props, useSessions: (selector) => selector({ ids: [], byId: {}, phase: 'ready' }) })
  assert.match(textOf(loading.tree), /没有符合当前筛选条件的会话。/)
  loading.unmount()
})

test('SessionRow opens, pins, marks read/unread, renames and archives through the kebab menu', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const notices = []
  const session = { id: 's-1', title: 'My Session', running: false }
  const actions = {
    openSession(id) { calls.push(['open', id]); return true },
    async pinSession(id) { calls.push(['pin', id]) },
    async unpinSession(id) { calls.push(['unpin', id]) },
    async markSession(id, unread) { calls.push(['mark', id, unread]) },
    async renameSession(id, title) { calls.push(['rename', id, title]) },
    async archiveSession(...args) { calls.push(['archive', ...args]) },
    async unarchiveSession(id) { calls.push(['unarchive', id]) }
  }
  const props = {
    t: undefined,
    session,
    workspaceTitle: 'Demo',
    archived: false,
    pinned: false,
    status: { running: false, completionUnread: false, completionFailed: false },
    actions,
    useSessionAccess: () => true,
    onNotice: (tone, text) => notices.push({ tone, text })
  }
  const instance = mount(ui.SessionRow, props, reactRuntime)
  let tree = instance.rerender()
  assert.match(textOf(tree), /My Session/)
  assert.match(textOf(tree), /Demo/)
  assert.match(textOf(tree), /s-1/)
  let menu = menuFor(tree, ui)
  assert.ok(menu, 'the row renders one kebab menu')
  assert.deepEqual(plain(menuLabels(menu)), ['打开', '置顶', '标为未读', '重命名', '归档'])
  menu.props.items.find((item) => item.label === '打开').onSelect()
  assert.deepEqual(plain(calls[0]), ['open', 's-1'])
  tree = instance.rerender()

  tree = chooseMenuOption(instance, ui, '置顶')
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[1]), ['pin', 's-1'])
  assert.ok(notices.some((notice) => notice.text.includes('已置顶「My Session」')))

  tree = chooseMenuOption(instance, ui, '标为未读')
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[2]), ['mark', 's-1', true])
  instance.rerender({ ...props, status: { running: true, completionUnread: true, completionFailed: true } })
  tree = instance.rerender({ ...props, pinned: true, status: { running: true, completionUnread: true, completionFailed: true } })
  assert.match(textOf(tree), /运行中/)
  assert.match(textOf(tree), /未读 · 失败/)
  assert.match(textOf(tree), /已置顶/)
  menu = menuFor(tree, ui)
  assert.deepEqual(plain(menuLabels(menu)), ['打开', '取消置顶', '标为已读', '重命名', '归档'])
  menu.props.items.find((item) => item.label === '标为已读').onSelect()
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[3]), ['mark', 's-1', false])
  tree = chooseMenuOption(instance, ui, '取消置顶')
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[4]), ['unpin', 's-1'])

  tree = chooseMenuOption(instance, ui, '重命名')
  let input = all(tree, (node) => node.type === 'input')[0]
  assert.equal(input.props.value, 'My Session')
  input.props.onChange({ target: { value: '  Renamed Session  ' } })
  tree = instance.rerender()
  button(tree, '保存').props.onClick()
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[5]), ['rename', 's-1', 'Renamed Session'])
  assert.ok(notices.some((notice) => notice.text.includes('已将会话重命名为「Renamed Session」')))
  assert.equal(all(tree, (node) => node.type === 'input').length, 0)

  tree = chooseMenuOption(instance, ui, '归档')
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[6]), ['archive', 's-1'])
  assert.equal(calls[6].length, 2, 'plain archive passes no stop options')
  assert.ok(notices.some((notice) => notice.text.includes('已归档「My Session」')))
  instance.unmount()

  // Archived rows cannot be pinned/opened/marked, but can be renamed and unarchived.
  const archivedInstance = mount(ui.SessionRow, {
    ...props,
    archived: true,
    pinned: false,
    actions: { ...actions, async unarchiveSession(id) { calls.push(['unarchive', id]) } }
  }, reactRuntime)
  let archivedTree = archivedInstance.rerender()
  assert.match(textOf(archivedTree), /已归档/)
  const archivedMenu = menuFor(archivedTree, ui)
  assert.deepEqual(plain(menuLabels(archivedMenu)), ['打开', '重命名', '取消归档'])
  assert.equal(archivedMenu.props.items.find((item) => item.label === '打开').disabled, true)
  archivedMenu.props.items.find((item) => item.label === '取消归档').onSelect()
  await flush()
  archivedTree = archivedInstance.rerender()
  assert.deepEqual(plain(calls.at(-1)), ['unarchive', 's-1'])
  assert.ok(notices.some((notice) => notice.text.includes('已取消归档「My Session」')))
  archivedInstance.unmount()
})

test('SessionRow asks before stopping active work to archive and surfaces failures', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const actions = {
    async archiveSession(...args) {
      calls.push(args)
      if (args.length === 1) throw Object.assign(new Error('busy'), { rpcError: { code: 'workspace/session-active', message: 'active work' } })
    }
  }
  const noticesList = []
  const instance = mount(ui.SessionRow, {
    t: undefined,
    session: { id: 's-active', title: 'Busy Session' },
    archived: false,
    pinned: false,
    status: { running: true, completionUnread: false, completionFailed: false },
    actions,
    useSessionAccess: () => true,
    onNotice: (tone, text) => noticesList.push({ tone, text })
  }, reactRuntime)
  let tree = chooseMenuOption(instance, ui, '归档')
  await flush()
  tree = instance.rerender()
  assert.equal(calls.length, 1)
  assert.match(textOf(tree), /该会话仍有运行中的工作/)
  assert.equal(menuFor(tree, ui), undefined, 'menu hides while the archive confirmation is shown')
  assert.ok(button(tree, '取消'))
  button(tree, '停止并归档').props.onClick()
  await flush()
  tree = instance.rerender()
  assert.equal(calls.length, 2)
  assert.deepEqual(plain(calls[1]), ['s-active', { stopActivity: true }])
  assert.ok(menuFor(tree, ui), 'menu returns after archiving')
  assert.equal(textOf(tree).includes('该会话仍有运行中的工作'), false)
  assert.ok(noticesList.some((notice) => notice.text.includes('已归档「Busy Session」')))
  instance.unmount()

  const readOnly = mount(ui.SessionRow, {
    t: undefined,
    session: { id: 's-denied', title: 'Denied' },
    archived: false,
    pinned: false,
    actions,
    useSessionAccess: () => false
  }, reactRuntime)
  const readOnlyTree = readOnly.tree
  const readOnlyMenu = menuFor(readOnlyTree, ui)
  assert.deepEqual(plain(menuLabels(readOnlyMenu)), ['打开'], 'denied verbs are not offered; opening a visible session remains')
  readOnly.unmount()
})

test('SessionRow reports action failures and validates blank renames', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const notices = []
  const actions = {
    async pinSession() { throw Object.assign(new Error('wrapper'), { rpcError: { message: 'pin denied' } }) },
    async renameSession(id, title) { calls.push([id, title]) },
    async markSession() { throw new Error('read service offline') }
  }
  const instance = mount(ui.SessionRow, {
    t: undefined,
    session: { id: 's-err', title: 'Error Row' },
    archived: false,
    pinned: false,
    status: { running: false, completionUnread: false, completionFailed: false },
    actions,
    useSessionAccess: () => true,
    onNotice: (tone, text) => notices.push({ tone, text })
  }, reactRuntime)
  let tree = chooseMenuOption(instance, ui, '置顶')
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /操作失败：pin denied/)
  tree = chooseMenuOption(instance, ui, '标为未读')
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /操作失败：read service offline/)
  tree = chooseMenuOption(instance, ui, '重命名')
  all(tree, (node) => node.type === 'input')[0].props.onChange({ target: { value: '   ' } })
  tree = instance.rerender()
  button(tree, '保存').props.onClick()
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /会话标题不能为空。/)
  assert.equal(calls.length, 0)
  instance.unmount()
})

test('SessionSearchView exposes all eight scopes, sends chosen filters and renders grouped results', async () => {
  const { ui, reactRuntime } = await loadClient()
  const payloads = []
  const opened = []
  let resolveSearch
  const actions = {
    searchSessions(payload) {
      payloads.push(plain(payload))
      return new Promise((resolve) => { resolveSearch = resolve })
    },
    openSession(id) { opened.push(id); return true }
  }
  const workspaces = [
    { workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: [] },
    { workspaceId: 'ws-b', title: 'Beta', path: '/beta', sessionIds: [] }
  ]
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces }, reactRuntime)
  let tree = instance.tree
  assert.match(textOf(tree), /默认按普通文本搜索/)
  let scopes = uiSelect(tree, ui, '搜索范围')
  assert.ok(scopes, 'search scope uses the custom rounded select')
  assert.equal(scopes.props.value, 'session_log')
  assert.deepEqual(plain(scopes.props.options.map((option) => option.value)), plain(ui.UI_SEARCH_SCOPES))
  assert.deepEqual(plain(ui.UI_SEARCH_SCOPES), ['title', 'context', 'thinking', 'tool_calls', 'user_input', 'context_inject', 'non_user_input', 'session_log'])
  assert.equal(all(tree, (node) => node.type === 'select').length, 0, 'no native selects remain in the panel')
  assert.match(textOf(tree), /匹配所有事件类型及其原始数据/)

  // Changing the search scope updates its hint and clears old results.
  scopes.props.onChange('title')
  tree = instance.rerender()
  scopes = uiSelect(tree, ui, '搜索范围')
  assert.equal(scopes.props.value, 'title')
  assert.match(textOf(tree), /只匹配会话标题。/)
  let workspaceSelect = uiSelect(tree, ui, '工作区范围')
  assert.deepEqual(plain(workspaceSelect.props.options.map((option) => option.value)), ['', 'ws-a', 'ws-b'])
  workspaceSelect.props.onChange('ws-b')
  tree = instance.rerender()
  let checks = all(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(checks.length, 4)
  assert.equal(checks[0].props.checked, false, 'regex mode is off by default')
  checks[1].props.onChange({ target: { checked: true } })
  checks[2].props.onChange({ target: { checked: true } })
  checks[3].props.onChange({ target: { checked: true } })
  tree = instance.rerender()
  let input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'TODO|FIXME' } })
  tree = instance.rerender()
  assert.equal(button(tree, '搜索').props.disabled, false)
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  tree = instance.rerender()
  assert.deepEqual(payloads, [{
    pattern: 'TODO|FIXME',
    mode: 'title',
    regex: false,
    case_sensitive: true,
    include_archived: true,
    include_subagents: true,
    limit: ui.UI_SEARCH_LIMIT,
    workspace_id: 'ws-b'
  }])
  assert.equal(button(tree, '搜索中…').props.disabled, true)
  assert.match(textOf(tree), /搜索中…/)

  resolveSearch({
    ok: true,
    total: 3,
    returned: 2,
    truncated: true,
    capped: true,
    stoppedEarly: true,
    unreadable: 1,
    durationMs: 12,
    sessions: [{
      sessionId: 'session-x',
      title: 'Session X',
      workspace: 'Beta',
      count: 2,
      matches: [
        { seq: 4, type: 'session/title', role: 'assistant', match: 'TODO', snippet: 'TODO fix me' },
        { type: 'user/message', match: 'FIXME', snippet: 'do FIXME' }
      ]
    }]
  })
  await flush()
  tree = instance.rerender()
  const resultText = textOf(all(tree, (node) => node.props?.['data-su-search-results'] === 'true')[0])
  assert.match(resultText, /3 条匹配 · 2 条已显示 · 1 个会话 · 12 ms/)
  assert.match(resultText, /仅显示前 2 条匹配。/)
  assert.match(resultText, /已达到扫描预算，结果可能不完整。/)
  assert.match(resultText, /部分会话匹配过多，未收集全部匹配。/)
  assert.match(resultText, /1 个会话无法读取。/)
  assert.match(resultText, /Session X/)
  assert.match(resultText, /Beta/)
  assert.match(resultText, /session-x/)
  assert.match(resultText, /2 条/)
  assert.match(resultText, /#4/)
  assert.match(resultText, /session\/title/)
  assert.match(resultText, /assistant/)
  assert.match(resultText, /TODO fix me/)
  assert.match(resultText, /do FIXME/)
  const resultHead = byClass(tree, 'su-ui-result-head')[0]
  assert.ok(resultHead)
  resultHead.props.onClick()
  assert.deepEqual(opened, ['session-x'])

  // Escape clears the query and the result panel.
  input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0].props.value, '')
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'true').length, 0)
  assert.match(textOf(tree), /默认按普通文本搜索/)
  instance.unmount()
})

test('SessionSearchView validates empty input, reports failures and clears removed workspace selections', async () => {
  const { ui, reactRuntime } = await loadClient()
  const payloads = []
  let responses = []
  const actions = {
    searchSessions(payload) {
      payloads.push(plain(payload))
      return responses.shift()()
    },
    openSession() { return false }
  }
  const workspacesA = [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: [] }]
  const workspacesAB = [
    workspacesA[0],
    { workspaceId: 'ws-b', title: 'Beta', path: '/beta', sessionIds: [] }
  ]
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: workspacesAB }, reactRuntime)
  let tree = instance.tree
  // Submitting an empty query never calls the Host and explains what is missing.
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  tree = instance.rerender()
  assert.equal(payloads.length, 0)
  assert.match(textOf(tree), /请输入要搜索的文本。/)
  assert.equal(button(tree, '搜索').props.disabled, true)

  // Invalid regex errors come from the Host and surface verbatim in the alert.
  let input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: '(' } })
  tree = instance.rerender()
  responses.push(() => Promise.reject(new Error('Invalid regular expression: Unterminated group')))
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /搜索失败：Invalid regular expression: Unterminated group/)
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'true').length, 0)

  // Whitespace in the regex is preserved; an empty result shows its empty state and open failure.
  input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: '  a  ' } })
  tree = instance.rerender()
  responses.push(() => Promise.resolve({
    ok: true, total: 1, returned: 1, truncated: false, durationMs: 1,
    sessions: [{ sessionId: 'session-y', title: 'Y', count: 1, matches: [{ type: 'session/title', match: 'a', snippet: 'a' }] }]
  }))
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.equal(payloads.at(-1).pattern, '  a  ')
  byClass(tree, 'su-ui-result-head')[0].props.onClick()
  tree = instance.rerender()
  assert.match(textOf(tree), /当前 DSH 无法打开会话。/)

  // Selecting a workspace and rerendering without it drops the stale filter and results.
  let workspaceSelect = uiSelect(tree, ui, '工作区范围')
  workspaceSelect.props.onChange('ws-b')
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'true').length, 0, 'scope edits clear results')
  input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'a' } })
  tree = instance.rerender()
  responses.push(() => Promise.resolve({ ok: true, total: 0, returned: 0, truncated: false, durationMs: 1, sessions: [] }))
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /所选搜索范围内没有匹配。/)
  tree = instance.rerender({ t: undefined, actions, workspaces: workspacesA })
  workspaceSelect = uiSelect(tree, ui, '工作区范围')
  assert.equal(workspaceSelect.props.value, '')
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'true').length, 0)
  instance.unmount()
})

test('SessionSearchView regex switch is off by default and sends regex true only after it is enabled', async () => {
  const { ui, reactRuntime } = await loadClient()
  const payloads = []
  const actions = {
    searchSessions(payload) {
      payloads.push(plain(payload))
      return Promise.resolve({ ok: true, total: 0, returned: 0, truncated: false, durationMs: 1, sessions: [] })
    },
    openSession() { return true }
  }
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [] }, reactRuntime)
  let tree = instance.tree
  assert.match(textOf(tree), /正则表达式/)
  assert.match(textOf(tree), /开启「正则表达式」后可用/)
  let checks = all(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')
  const regexCheck = checks[0]
  assert.equal(regexCheck.props.checked, false)
  let input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'TODO|FIXME' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.equal(payloads[0].regex, false, 'default search sends regex off')
  input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  regexCheck.props.onChange({ target: { checked: true } })
  tree = instance.rerender()
  input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'TODO|FIXME' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.equal(payloads.at(-1).regex, true, 'enabled switch sends regex on')
  assert.equal(payloads.at(-1).pattern, 'TODO|FIXME')
  instance.unmount()
})

test('SessionSearchView ignores a stale response after the query or scope is edited', async () => {
  const { ui, reactRuntime } = await loadClient()
  let resolveFirst
  const actions = {
    searchSessions() { return new Promise((resolve) => { resolveFirst = resolve }) },
    openSession() { return true }
  }
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [] }, reactRuntime)
  let tree = instance.rerender()
  let input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'first' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  tree = instance.rerender()
  assert.match(textOf(tree), /搜索中…/)
  const input2 = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input2.props.onChange({ target: { value: 'second' } })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.type === 'button').some((node) => textOf(node).trim() === '搜索中…'), false)
  resolveFirst({ ok: true, total: 1, returned: 1, truncated: false, durationMs: 1, sessions: [{ sessionId: 'stale', title: 'Stale', count: 1, matches: [] }] })
  await flush()
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'true').length, 0)
  assert.equal(textOf(tree).includes('Stale'), false)
  instance.unmount()
})

test('panel dictionaries stay complete, placeholder-compatible and every direct ui key exists', async () => {
  const { ui } = await loadClient()
  const zhKeys = Object.keys(ui.UI_PANEL_ZH).sort()
  const enKeys = Object.keys(ui.UI_PANEL_EN).sort()
  assert.deepEqual(zhKeys, enKeys)
  const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort()
  for (const key of zhKeys) {
    assert.equal(typeof ui.UI_PANEL_ZH[key], 'string')
    assert.ok(ui.UI_PANEL_ZH[key].length > 0, key + ' has Chinese copy')
    assert.ok(ui.UI_PANEL_EN[key].length > 0, key + ' has English copy')
    assert.deepEqual(placeholders(ui.UI_PANEL_ZH[key]), placeholders(ui.UI_PANEL_EN[key]), key + ' placeholder mismatch')
  }
  for (const scope of ui.UI_SEARCH_SCOPES) {
    assert.ok('ui.search.scope.' + scope in ui.UI_PANEL_ZH, 'missing scope label ' + scope)
    assert.ok('ui.search.scopeHint.' + scope in ui.UI_PANEL_ZH, 'missing scope hint ' + scope)
  }
  const source = await readFile(CLIENT_PATH, 'utf8')
  const referenced = new Set()
  for (const match of source.matchAll(/t\('(ui\.[A-Za-z0-9.]+)'/g)) {
    if (!match[1].endsWith('.')) referenced.add(match[1])
  }
  for (const key of referenced) {
    assert.ok(key in ui.UI_PANEL_ZH, 'missing Chinese dictionary key ' + key)
    assert.ok(key in ui.UI_PANEL_EN, 'missing English dictionary key ' + key)
  }
  assert.ok(referenced.has('ui.tab.sessions'))
  assert.ok(referenced.has('ui.workspaces.newSession'))
  assert.ok(referenced.has('ui.sessions.stopAndArchive'))
  assert.ok(referenced.has('ui.search.scopeLabel'))
  assert.match(ui.UI_PANEL_CSS, /--dsw-alias-state-business-tertiary/)
  assert.match(ui.UI_PANEL_CSS, /--dsw-focus-ring-color/)
  assert.match(ui.UI_PANEL_CSS, /--dsw-alias-label-primary/)
  for (const selector of ['.su-ui-ws-icon', '.su-ui-session-avatar', '.su-ui-result-leading', '.su-ui-loading', 'prefers-reduced-motion', '.su-ui-row-menu', '.su-ui-menu', '.su-ui-drag-handle', '.su-ui-select-trigger', '.su-ui-select-menu']) {
    assert.ok(ui.UI_PANEL_CSS.includes(selector), 'modern visual selector present: ' + selector)
  }
  assert.match(ui.UI_PANEL_CSS, /\.su-ui-drag-handle\{[^}]*cursor:grab/)
  assert.match(ui.UI_PANEL_CSS, /\.su-ui-select-trigger\{[^}]*border-radius:12px/)
  assert.match(ui.UI_PANEL_CSS, /\.su-ui-select-menu\{[^}]*border-radius:14px/)
  assert.match(ui.UI_PANEL_CSS, /\.su-ui-select-menu\{[^}]*--dsw-specific-menu/)
  assert.match(ui.UI_PANEL_CSS, /\.su-ui-menu\{[^}]*--dsw-specific-menu/)
})

test('merged Total usage aggregates nested subagents and reports pending records', async () => {
  const { ui } = await loadClient()
  assert.equal(ui.usageTotal({ uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 3 }), 38)
  assert.equal(ui.usageTotal({ uncachedInputTokens: -1, cacheReadTokens: Number.NaN, outputTokens: 4 }), 4)
  assert.equal(ui.usageTotal(null), undefined)
  assert.equal(ui.usageTotal({}), 0)

  const byId = {
    root: { id: 'root', title: 'Root' },
    child: {
      id: 'child',
      origin: 'subagent',
      parentId: 'root',
      running: true,
      projectionValues: { tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 50, outputTokens: 25 } }
    },
    grandchild: { id: 'grandchild', origin: 'subagent', parentId: 'child' }
  }
  const projections = {
    root: {
      values: {
        subagentCatalog: [
          { id: 'catalog-child', mode: 'continuable' },
          { id: 'external-child', mode: 'external' }
        ]
      }
    },
    'catalog-child': { values: { tokenUsage: { outputTokens: 75 } } }
  }
  const ids = ui.descendantIds('root', byId, projections)
  assert.deepEqual(plain(ids), ['child', 'catalog-child', 'grandchild'])
  assert.deepEqual(plain(ui.descendantIds('', byId, projections)), [])
  const summary = ui.summarizeUsage({
    sessionId: 'root',
    byId,
    projections,
    mainUsage: { uncachedInputTokens: 1000 }
  })
  assert.deepEqual(plain(summary), {
    sessions: 3,
    running: 1,
    recorded: 2,
    mainTokens: 1000,
    subagentTokens: 250,
    total: 1250
  })
  assert.equal(ui.summarizeUsage({ sessionId: 'root', byId: { root: { id: 'root' } }, projections: {}, mainUsage: {} }), null)
  assert.equal(ui.summarizeUsage({ sessionId: '', byId, projections, mainUsage: {} }), null)
})

test('merged Total usage formats compact and exact token counts and keeps dictionaries aligned', async () => {
  const { ui } = await loadClient()
  const t = (key, vars = {}) => {
    if (key === 'number.thousand') return vars.value + 'K'
    if (key === 'number.million') return vars.value + 'M'
    if (key === 'usage.tokens.groupSeparator') return ','
    return key
  }
  assert.equal(ui.formatTokens(999, t), '999')
  assert.equal(ui.formatTokens(1250, t), '1.3K')
  assert.equal(ui.formatTokens(1_250_000, t), '1.3M')
  assert.equal(ui.formatExactTokens(1250, t), '1,250')
  assert.equal(ui.formatExactTokens(0, t), '0')
  assert.deepEqual(Object.keys(ui.USAGE_ZH).sort(), Object.keys(ui.USAGE_EN).sort())
  const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort()
  for (const key of Object.keys(ui.USAGE_ZH)) {
    assert.equal(typeof ui.USAGE_ZH[key], 'string')
    assert.ok(ui.USAGE_ZH[key].length > 0, key + ' has Chinese copy')
    assert.ok(ui.USAGE_EN[key].length > 0, key + ' has English copy')
    assert.deepEqual(placeholders(ui.USAGE_ZH[key]), placeholders(ui.USAGE_EN[key]), key + ' placeholder mismatch')
  }
})

test('merged Total usage pill renders in Detailed mode, opens the split panel and hides in Compact mode', async () => {
  const listeners = new Map()
  const document = {
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type) { listeners.delete(type) },
    body: {},
    head: {}
  }
  const { ui, reactRuntime } = await loadClient({ document })
  const translate = (dict) => (key, vars = {}) => {
    if (key === 'number.thousand') return vars.value + 'K'
    if (key === 'number.million') return vars.value + 'M'
    const template = dict[key] ?? key
    return template.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''))
  }
  const t = translate(ui.USAGE_ZH)
  let mode = 'detailed'
  let byId = {
    root: { id: 'root' },
    child: {
      id: 'child',
      origin: 'subagent',
      parentId: 'root',
      running: true,
      projectionValues: { tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 50, outputTokens: 25 } }
    }
  }
  const projectionsBySession = {}
  const mainUsage = { uncachedInputTokens: 1000 }
  const props = {
    t,
    sessionId: 'root',
    useProjection: (key) => {
      assert.equal(key, 'tokenUsage')
      return mainUsage
    },
    useSessions: (selector) => selector({ byId, projectionsBySession }),
    usePerformanceUsage: (selector) => selector(mode)
  }
  const instance = mount(ui.UsageTotalPill, props, reactRuntime)
  let tree = instance.tree
  assert.ok(tree, 'detailed mode with a subagent renders the pill')
  const pill = all(tree, (node) => node.type === 'button')[0]
  assert.ok(pill)
  assert.equal(pill.props['aria-label'], '总用量 1.2K tok（主会话 + 子代理）')
  assert.match(textOf(pill), /总计 1\.2K/)
  assert.equal(all(tree, (node) => node.props?.['data-composer-stat'] === 'session-utils-usage-total').length, 1)
  assert.match(tree.props.children[0].props.children, /--dsw-specific-menu/)
  pill.props.onClick()
  tree = instance.rerender()
  assert.equal(pill.props['aria-expanded'], 'false', 'old node snapshot is not mutated')
  const expandedPill = all(tree, (node) => node.type === 'button')[0]
  assert.equal(expandedPill.props['aria-expanded'], 'true')
  const panel = all(tree, (node) => node.props?.role === 'dialog')[0]
  assert.ok(panel, 'clicking opens the breakdown dialog')
  assert.equal(panel.props['data-menu-material'], '')
  const panelText = textOf(panel)
  assert.match(panelText, /Token 总用量/)
  assert.match(panelText, /1,175/)
  assert.match(panelText, /主会话/)
  assert.match(panelText, /1,000/)
  assert.match(panelText, /子代理（1 个 · 运行中 1）/)
  assert.match(panelText, /175/)
  assert.match(panelText, /合计/)
  assert.match(panelText, /包含本会话与全部子代理，含嵌套子代理/)
  assert.equal(panelText.includes('尚无用量记录'), false)
  assert.equal(typeof listeners.get('keydown'), 'function')
  listeners.get('keydown')({ key: 'Escape' })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.role === 'dialog').length, 0, 'Escape dismisses the panel')
  all(tree, (node) => node.type === 'button')[0].props.onClick()
  tree = instance.rerender()
  assert.ok(all(tree, (node) => node.props?.role === 'dialog').length === 1, 'the panel can reopen')

  byId = {
    ...byId,
    pendingChild: { id: 'pendingChild', origin: 'subagent', parentId: 'root' }
  }
  tree = instance.rerender()
  const pendingPanel = all(tree, (node) => node.props?.role === 'dialog')[0]
  assert.match(textOf(pendingPanel), /其中 1 个尚无用量记录/)
  assert.match(textOf(pendingPanel), /子代理（2 个 · 运行中 1）/)

  mode = 'compact'
  tree = instance.rerender()
  assert.equal(tree, null, 'Compact mode hides the pill and panel')

  mode = 'detailed'
  byId = { root: { id: 'root' } }
  tree = instance.rerender()
  assert.equal(tree, null, 'no subagent leaves the dock unchanged')
  instance.unmount()
})

test('Host usage payloads normalize and merge with missing client projections', async () => {
  const { ui } = await loadClient()
  const payload = {
    ok: true,
    sessionId: 'root',
    main: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    subagents: { sessions: 9, recorded: 9, pending: 0, running: 2, tokens: 52000 }
  }
  const host = ui.hostUsageSummary(payload, 'root')
  assert.deepEqual(plain(host), {
    sessionId: 'root',
    sessions: 9,
    recorded: 9,
    running: 2,
    mainTokens: 1000,
    subagentTokens: 52000
  })
  assert.equal(ui.hostUsageSummary(payload, 'other'), null, 'a response for another Session is ignored')
  assert.equal(ui.hostUsageSummary({ ...payload, ok: false }, 'root'), null)
  assert.equal(ui.hostUsageSummary({ ...payload, subagents: null }, 'root'), null)
  const clamped = ui.hostUsageSummary({
    ...payload,
    subagents: { sessions: 2, recorded: 99, running: 5, tokens: -4 }
  }, 'root')
  assert.equal(clamped.sessions, 2)
  assert.equal(clamped.recorded, 2)
  assert.equal(clamped.running, 2)
  assert.equal(clamped.subagentTokens, 0)

  const clientSummary = { sessions: 1, running: 1, recorded: 0, mainTokens: 1200, subagentTokens: 0, total: 1200 }
  const merged = ui.mergeUsageSummary(clientSummary, host, { uncachedInputTokens: 1300 })
  assert.deepEqual(plain(merged), {
    sessions: 9,
    recorded: 9,
    running: 2,
    mainTokens: 1300,
    subagentTokens: 52000,
    total: 53300
  })
  const withExtraLocalChild = ui.mergeUsageSummary(
    { sessions: 10, running: 1, recorded: 1, mainTokens: 0, subagentTokens: 500, total: 500 },
    { ...host, sessions: 9, recorded: 9, mainTokens: 1000 },
    undefined
  )
  assert.deepEqual(plain(withExtraLocalChild), {
    sessions: 10,
    recorded: 9,
    running: 2,
    mainTokens: 1000,
    subagentTokens: 52000,
    total: 53000
  })
  assert.equal(ui.mergeUsageSummary(clientSummary, null, {}), clientSummary, 'no Host answer keeps the client summary')
  assert.equal(ui.mergeUsageSummary(null, host, {}), null)
})

test('merged Total usage pill fills subagent tokens from the Host usage API', async () => {
  const requests = []
  let hostTokens = 5000
  const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body })
  const fetch = async (url, init = {}) => {
    requests.push({ url, headers: init.headers ?? {} })
    if (url === '/session-utils/api/token') return jsonResponse({ token: 'usage-token' })
    if (url === '/session-utils/api/usage?session_id=root') {
      return jsonResponse({
        ok: true,
        sessionId: 'root',
        mode: 'root',
        main: { inputTokens: 900, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        subagents: { sessions: 2, recorded: 2, pending: 0, running: 0, tokens: hostTokens }
      })
    }
    throw new Error('unexpected fetch ' + url)
  }
  const document = {
    addEventListener() {},
    removeEventListener() {},
    body: {},
    head: {}
  }
  const { ui, reactRuntime } = await loadClient({ fetch, document })
  const translate = (dict) => (key, vars = {}) => {
    if (key === 'number.thousand') return vars.value + 'K'
    if (key === 'number.million') return vars.value + 'M'
    const template = dict[key] ?? key
    return template.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''))
  }
  const t = translate(ui.USAGE_ZH)
  const byId = { root: { id: 'root' } }
  const projectionsBySession = {
    root: {
      values: {
        subagentCatalog: [
          { id: 'old-a', mode: 'continuable' },
          { id: 'old-b', mode: 'continuable' },
          { id: 'external', mode: 'external' }
        ]
      }
    }
  }
  const props = {
    t,
    sessionId: 'root',
    useProjection: (key) => (key === 'tokenUsage' ? { uncachedInputTokens: 1000 } : undefined),
    useSessions: (selector) => selector({ byId, projectionsBySession }),
    usePerformanceUsage: (selector) => selector('detailed')
  }
  const instance = mount(ui.UsageTotalPill, props, reactRuntime)
  assert.ok(instance.tree, 'the pill renders from the client catalog before the Host answer')
  await flush()
  await flush()
  let tree = instance.rerender()
  assert.ok(requests.some((request) => request.url === '/session-utils/api/token'), 'the page token is fetched first')
  const usageRequest = requests.find((request) => request.url === '/session-utils/api/usage?session_id=root')
  assert.ok(usageRequest, 'the pill asks the Host for authoritative usage')
  assert.equal(usageRequest.headers['x-dsh-session-utils'], 'usage-token')
  let pill = all(tree, (node) => node.type === 'button')[0]
  assert.match(textOf(pill), /总计 6K/, 'Host subagent usage replaces the zero reading')
  all(tree, (node) => node.type === 'button')[0].props.onClick()
  tree = instance.rerender()
  await flush()
  await flush()
  tree = instance.rerender()
  let panel = all(tree, (node) => node.props?.role === 'dialog')[0]
  let panelText = textOf(panel)
  assert.match(panelText, /子代理（2 个）/)
  assert.match(panelText, /5,000/)
  assert.match(panelText, /6,000/)
  assert.equal(panelText.includes('尚无用量记录'), false, 'Host-recorded subagents are no longer pending')

  hostTokens = 7000
  tree = instance.rerender()
  all(tree, (node) => node.type === 'button')[0].props.onClick()
  tree = instance.rerender()
  all(tree, (node) => node.type === 'button')[0].props.onClick()
  tree = instance.rerender()
  await flush()
  await flush()
  tree = instance.rerender()
  panel = all(tree, (node) => node.props?.role === 'dialog')[0]
  panelText = textOf(panel)
  assert.match(panelText, /7,000/, 'reopening the panel refreshes the Host aggregate')
  assert.match(textOf(all(tree, (node) => node.type === 'button')[0]), /总计 8K/)
  instance.unmount()
})

test('apply registers the merged Total usage dock entry and follows performanceUsage live', async () => {
  let performanceUsage = 'compact'
  let listener = null
  const settings = {
    getSnapshot: () => ({ value: { performanceUsage } }),
    subscribe(next) {
      listener = next
      return () => { listener = null }
    }
  }
  const { registrations, ui } = await applyWith({
    configForms: {
      get(namespace) {
        assert.equal(namespace, 'ui-chat')
        return settings
      }
    }
  })
  const dock = registrations.find(({ options }) => options.name === 'conversation.composer.dock' && options.id === ui.USAGE_ENTRY_ID)
  assert.ok(dock, 'merged usage total dock entry is registered')
  assert.equal(ui.USAGE_ENTRY_ID, 'session-utils-usage-total', 'entry id avoids conflicting with the old plugin')
  assert.equal(dock.options.order, 2)
  const injected = dock.options.inject()
  assert.equal(injected.hooks.performanceUsage.getSnapshot(), 'compact')
  performanceUsage = 'detailed'
  listener()
  assert.equal(injected.hooks.performanceUsage.getSnapshot(), 'detailed')
  performanceUsage = 'unexpected'
  listener()
  assert.equal(injected.hooks.performanceUsage.getSnapshot(), 'detailed', 'non-compact values fall back to detailed')
  performanceUsage = 'compact'
  listener()
  assert.equal(injected.hooks.performanceUsage.getSnapshot(), 'compact')
})

test('tool management groups cover the whole catalog exactly once with zh/en labels', async () => {
  const { ui, plugin } = await loadClient()
  const listed = ui.TOOL_GROUPS.flatMap((group) => group.tools)
  assert.equal(new Set(listed).size, listed.length, 'no tool appears in two groups')
  const viewNames = plugin.__sessionUtilsToolviewTest.TOOLVIEW_NAMES
  assert.deepEqual([...listed].sort(), [...viewNames].sort(), 'group definitions cover every catalog tool without omissions')
  for (const group of ui.TOOL_GROUPS) {
    assert.ok(ui.SETTINGS_ZH[group.labelKey], 'Chinese label exists: ' + group.labelKey)
    assert.ok(ui.SETTINGS_EN[group.labelKey], 'English label exists: ' + group.labelKey)
    assert.equal(ui.toolGroupOf(group.tools[0]), group.id)
  }
  assert.equal(ui.toolGroupOf('unknown_future_tool'), 'other')
  assert.equal(ui.toolGroupOf('session_compact'), 'archive', 'session_compact is archived')
  assert.equal(ui.TOOL_GROUPS.some((group) => group.id === 'session-manage' && group.tools.includes('session_compact')), false)
  assert.equal(ui.SETTINGS_ZH.groupArchive, '归档')
  assert.equal(ui.SETTINGS_EN.groupArchive, 'Archived')
  const groups = ui.groupTools([
    { name: 'session_list' },
    { name: 'session_info' },
    { name: 'unknown_future_tool' },
    { name: 'session_remove' }
  ])
  assert.deepEqual(plain(groups.map((group) => group.id)), ['session-read', 'danger', 'other'])
  assert.deepEqual(plain(groups[0].tools.map((tool) => tool.name)), ['session_list', 'session_info'])
  assert.deepEqual(plain(groups[2].tools.map((tool) => tool.name)), ['unknown_future_tool'])

  const approval = [
    { name: 'session_list', enabled: true, approval: false },
    { name: 'session_info', enabled: false, approval: true },
    { name: 'session_remove', enabled: false, approval: true }
  ]
  assert.deepEqual(plain(ui.groupToolsPayload(approval, { tools: approval.slice(0, 2) }, true)), {
    session_list: true,
    session_info: true,
    session_remove: false
  })
  assert.deepEqual(plain(ui.groupToolsPayload(approval, { tools: approval.slice(0, 2) }, false)), {
    session_list: false,
    session_info: false,
    session_remove: false
  })
  assert.equal(ui.groupTurningOn([{ enabled: true }, { enabled: false }], 'enabled'), true)
  assert.equal(ui.groupTurningOn([{ enabled: true }, { enabled: true }], 'enabled'), false)
  assert.equal(ui.groupTurningOn([{ approval: false }, { approval: false }], 'approval'), true)
})

test('tool management group switches batch enable, batch approval and collapse rows', async () => {
  const rows = [
    { name: 'session_list', write: false, enabled: true, approval: false },
    { name: 'session_info', write: false, enabled: true, approval: false },
    { name: 'session_remove', write: true, enabled: false, approval: true },
    { name: 'session_remove_archived', write: true, enabled: false, approval: true },
    { name: 'workspace_list', write: false, enabled: true, approval: false }
  ]
  const requests = []
  const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body })
  const fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    if (url === '/session-utils/api/token') return jsonResponse({ token: 'test-token' })
    if (url === '/session-utils/api/state') {
      return jsonResponse({
        ok: true,
        version: 'test',
        general: {},
        approval: rows.map((row) => ({ ...row, description: row.name + ' desc', parameters: {}, outputSchema: {} })),
        providers: []
      })
    }
    if (url === '/session-utils/api/tools') {
      const tools = JSON.parse(init.body).tools
      for (const row of rows) if (typeof tools[row.name] === 'boolean') row.enabled = tools[row.name]
      return jsonResponse({ ok: true, approval: rows.map((row) => ({ ...row })) })
    }
    if (url === '/session-utils/api/approval') {
      const approval = JSON.parse(init.body).approval
      for (const row of rows) if (typeof approval[row.name] === 'boolean') row.approval = approval[row.name]
      return jsonResponse({ ok: true, approval: rows.map((row) => ({ ...row })) })
    }
    throw new Error('unexpected fetch ' + url)
  }
  const { ui, reactRuntime } = await loadClient({ fetch, setTimeout: () => 0 })
  const inst = mount(ui.SettingsPage, {}, reactRuntime)
  await flush()
  inst.rerender()
  await flush()
  inst.rerender()
  button(inst.tree, '工具列表').props.onClick()
  inst.rerender()
  const groupNode = (id) => all(inst.tree, (node) => node.props?.['data-tool-group'] === id)[0]
  assert.deepEqual(
    all(inst.tree, (node) => node.props?.['data-tool-group'] !== undefined).map((node) => node.props['data-tool-group']),
    ['session-read', 'workspace', 'danger'],
    'only non-empty groups render, in configured order'
  )
  assert.equal(groupNode('danger').props['data-danger'], 'true')
  assert.match(textOf(groupNode('danger')), /永久删除（高危）/)
  assert.match(textOf(groupNode('danger')), /启用 0\/2 · 审批 2\/2/)
  assert.equal(all(groupNode('danger'), (node) => node.props?.['data-tool-row'] !== undefined).length, 0, 'groups start collapsed')

  all(groupNode('danger'), (node) => node.props?.['data-group-toggle'] === 'danger')[0].props.onClick()
  inst.rerender()
  assert.deepEqual(
    all(groupNode('danger'), (node) => node.props?.['data-tool-row'] !== undefined).map((node) => node.props['data-tool-row']),
    ['session_remove', 'session_remove_archived']
  )

  const headInputs = () => all(byClass(groupNode('danger'), 'su-tool-group-head')[0], (node) => node.type === 'input' && node.props?.type === 'checkbox')
  const switches = headInputs()
  assert.equal(switches.length, 2)
  assert.equal(switches[0].props.checked, false)
  assert.equal(switches[1].props.checked, true)
  switches[0].props.onChange()
  await flush()
  await flush()
  inst.rerender()
  const toolsRequest = requests.find((request) => request.url === '/session-utils/api/tools')
  assert.ok(toolsRequest, 'group enable sends one tools request')
  assert.equal(toolsRequest.body.tools.session_remove, true)
  assert.equal(toolsRequest.body.tools.session_remove_archived, true)
  assert.equal(toolsRequest.body.tools.session_list, true)
  assert.match(textOf(groupNode('danger')), /启用 2\/2 · 审批 2\/2/)

  const approvalSwitches = headInputs()
  approvalSwitches[1].props.onChange()
  inst.rerender()
  assert.match(textOf(groupNode('danger')), /启用 2\/2 · 审批 0\/2/)
  await button(inst.tree, '保存').props.onClick()
  await flush()
  const approvalRequest = requests.find((request) => request.url === '/session-utils/api/approval')
  assert.ok(approvalRequest, 'Save persists the group approval batch')
  assert.equal(approvalRequest.body.approval.session_remove, false)
  assert.equal(approvalRequest.body.approval.session_remove_archived, false)
  assert.equal(approvalRequest.body.approval.session_list, false)

  button(inst.tree, '全部展开').props.onClick()
  inst.rerender()
  assert.equal(all(inst.tree, (node) => node.props?.['data-tool-row'] !== undefined).length, 5, 'expand all reveals every tool row')
  button(inst.tree, '全部收起').props.onClick()
  inst.rerender()
  assert.equal(all(inst.tree, (node) => node.props?.['data-tool-row'] !== undefined).length, 0, 'collapse all hides every row')
  inst.unmount()
})


// ── session management dialog ─────────────────────────────────────────────

/** Example Host detail payload for SessionManageDialog tests. */
function sampleManageDetail(overrides = {}) {
  return {
    ok: true,
    sessionId: 's-1',
    title: 'My Session',
    workspaceId: 'ws-a',
    workspace: 'Alpha',
    cwd: '/alpha',
    archived: false,
    pinned: false,
    running: true,
    live: true,
    blank: false,
    unread: false,
    failed: false,
    agentPreset: 'standard',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    stats: { events: 5, turns: 1, assistantMessages: 1, userMessages: 1, toolCalls: 2, toolResults: 1, textChars: 7 },
    eventTypes: { 'session/title': 1 },
    recentSteps: [{ type: 'session/title', summary: 'My Session' }],
    model: {
      available: true,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      currentEffort: 'high',
      source: 'selected',
      defaultEffort: 'high',
      reasoningSupported: true,
      supported: [
        { id: 'low', name: 'Low', current: false },
        { id: 'high', name: 'High', current: true },
        { id: 'max', name: 'Max', current: false }
      ]
    },
    access: { mode: 'workspace-write', modes: ['read-only', 'workspace-write', 'danger-full-access'] },
    queue: {
      available: true,
      queue: [
        { id: 'q-1', placement: 'queued', content: [{ type: 'text', text: 'next input' }] },
        { id: 'q-2', placement: 'steering', content: [{ type: 'text', text: 'steer input' }] }
      ],
      pendingInput: ['queued'],
      active: true,
      running: true,
      cursor: 9
    },
    waits: [{ kind: 'sleep', id: 'wait-1', requestedMs: 5000, elapsedMs: 120 }],
    subagents: [{ sessionId: 's-child', title: 'Child', path: 'agent-1', running: true }],
    usage: {
      totals: { totalTokens: 1234, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 30, cacheWriteTokens: 4 },
      scope: { sessions: 2, readable: 2, unreadable: 0 }
    },
    schedules: [],
    order: ['s-1', 's-2'],
    orderIndex: 0,
    orderTotal: 2,
    capabilities: { fork: true, compactEnabled: false, compactionMounted: true, removeEnabled: false, removeSupported: true, exportEnabled: true },
    ...overrides
  }
}

/** Mount SessionManageDialog with a fake action layer and settle its initial detail load. */
async function mountManageDialog(ui, reactRuntime, options = {}) {
  const calls = []
  const detail = options.detail ?? sampleManageDetail()
  const actions = {
    async sessionDetail(id) {
      calls.push(['detail', id])
      if (typeof options.detailFn === 'function') return options.detailFn(id)
      return detail
    },
    async sessionModels() {
      calls.push(['models'])
      return options.models ?? { providers: [], models: [] }
    },
    async sessionAction(sessionId, action, payload) {
      calls.push(['action', action, payload])
      if (typeof options.actionResult === 'function') return options.actionResult(sessionId, action, payload)
      return {
        ok: true,
        changed: true,
        cancelled: true,
        stopped: true,
        compacted: true,
        shadowedCount: 2,
        shadowedTokenCount: 5,
        newSessionId: 's-fork',
        path: '/alpha/session-s-1.zip',
        bytes: 1234,
        events: 5,
        mode: 'danger-full-access',
        workspace: 'Beta'
      }
    },
    async refreshSessions() { calls.push(['refresh']) },
    openSession(id) { calls.push(['open', id]); return true }
  }
  const props = {
    t: undefined,
    sessionId: 's-1',
    session: { id: 's-1', title: 'My Session' },
    actions,
    workspaces: [
      { workspaceId: 'ws-a', title: 'Alpha', path: '/alpha' },
      { workspaceId: 'ws-b', title: 'Beta', path: '/beta' }
    ],
    onClose: () => calls.push(['close']),
    onNotice: (...args) => calls.push(['notice', ...args]),
    ...(options.props ?? {})
  }
  const instance = mount(ui.SessionManageDialog, props, reactRuntime)
  await flush()
  await flush()
  return { instance, tree: instance.rerender(), calls, actions }
}

/** Let one dialog action + detail reload settle, then rerender. */
async function settleManage(instance) {
  await flush()
  await flush()
  return instance.rerender()
}

/** Switch the dialog's inner tab by its label. */
function openManageTab(instance, label) {
  const tab = all(instance.tree, (node) => node.props?.role === 'tab' && textOf(node).trim() === label)[0]
  assert.ok(tab, 'expected manage tab ' + label)
  tab.props.onClick()
  return instance.rerender()
}

test('SessionManageDialog loads details, renders the overview tabs and closes', async () => {
  const listeners = new Map()
  const document = {
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type) { listeners.delete(type) }
  }
  const { ui, reactRuntime } = await loadClient({ document })
  const { instance, tree, calls } = await mountManageDialog(ui, reactRuntime)
  assert.deepEqual(plain(calls[0]), ['detail', 's-1'])
  const dialog = all(tree, (node) => node.props?.role === 'dialog')[0]
  assert.ok(dialog)
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['data-su-manage-dialog'], 's-1')
  assert.match(textOf(tree), /会话管理 · My Session/)
  assert.match(textOf(tree), /s-1/)
  assert.deepEqual(all(tree, (node) => node.props?.role === 'tab').map((node) => textOf(node).trim()), ['概览', '运行', '配置', '整理'])
  const overview = textOf(all(tree, (node) => node.props?.['data-su-manage-panel'] === 'overview')[0])
  assert.match(overview, /Alpha/)
  assert.match(overview, /standard/)
  assert.match(overview, /deepseek-official \/ deepseek-flash/)
  assert.match(overview, /工作区写入/)
  assert.match(overview, /新?用户消息|用户消息/)
  assert.match(overview, /1[,.\s]?234/)
  assert.match(overview, /Child/)
  assert.match(overview, /session\/title/)
  assert.match(textOf(tree), /会话已加载|最近事件|事件/)
  // Button close and backdrop click both call onClose; Escape is wired through document.
  button(tree, '关闭').props.onClick()
  assert.deepEqual(plain(calls.at(-1)), ['close'])
  const backdrop = all(tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('su-ui-modal-backdrop'))[0]
  backdrop.props.onMouseDown({ target: backdrop, currentTarget: backdrop })
  assert.equal(calls.filter((call) => call[0] === 'close').length, 2)
  assert.equal(listeners.has('keydown'), true)
  listeners.get('keydown')({ key: 'Escape' })
  assert.equal(calls.filter((call) => call[0] === 'close').length, 3)
  // Opening another tab renders its content; the tab state changes without re-fetching detail.
  openManageTab(instance, '运行')
  assert.ok(all(instance.tree, (node) => node.props?.['data-su-manage-panel'] === 'runtime').length === 1)
  assert.equal(calls.filter((call) => call[0] === 'detail').length, 1)
  instance.unmount()
  assert.equal(listeners.has('keydown'), false, 'Escape listener is removed on unmount')
})

test('SessionManageDialog runtime tab controls turns, waits and the pending queue', async () => {
  const { ui, reactRuntime } = await loadClient()
  const { instance, calls } = await mountManageDialog(ui, reactRuntime)
  openManageTab(instance, '运行')
  let tree = instance.rerender()
  let runtime = textOf(all(tree, (node) => node.props?.['data-su-manage-panel'] === 'runtime')[0])
  assert.match(runtime, /正在运行/)
  assert.match(runtime, /队列 2/)
  assert.match(runtime, /等待 1/)
  assert.match(runtime, /next input/)
  assert.match(runtime, /steer input/)
  assert.match(runtime, /sleep · wait-1/)

  button(tree, '取消当前回合').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'cancel', {}])
  assert.equal(calls.some((call) => call[0] === 'refresh'), true)
  // Stop requires the inline confirmation before posting.
  button(tree, '停止并清空队列').props.onClick()
  tree = instance.rerender()
  assert.match(textOf(tree), /确认停止并清空队列/)
  const beforeStop = calls.filter((call) => call[0] === 'action' && call[1] === 'stop').length
  button(tree, '确认停止').props.onClick()
  tree = await settleManage(instance)
  assert.equal(calls.filter((call) => call[0] === 'action' && call[1] === 'stop').length, beforeStop + 1)

  button(tree, '继续任务').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'continue', {}])
  button(tree, '接受当前结果').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'acquiesce', {}])
  button(tree, '结束全部等待').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'jump_wait', {}])

  // Queue item edit opens an inline input and saves its replacement text.
  const item = (id) => all(tree, (node) => node.props?.['data-su-queue-item'] === id)[0]
  all(item('q-1'), (node) => node.type === 'button' && textOf(node).trim() === '编辑')[0].props.onClick()
  tree = instance.rerender()
  const editInput = all(tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '待处理输入文本')[0]
  assert.ok(editInput)
  assert.equal(editInput.props.value, 'next input')
  editInput.props.onChange({ target: { value: '   ' } })
  tree = instance.rerender()
  button(tree, '保存').props.onClick()
  tree = instance.rerender()
  assert.match(textOf(tree), /输入文本不能为空/)
  const editInput2 = all(tree, (node) => node.type === 'input' && node.props?.['aria-label'] === '待处理输入文本')[0]
  editInput2.props.onChange({ target: { value: 'changed text' } })
  tree = instance.rerender()
  button(tree, '保存').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'queue_update', { queueAction: 'edit', itemId: 'q-1', text: 'changed text' }])

  // Steer, remove and resume all go through queue_update with the expected payload.
  all(item('q-2'), (node) => node.type === 'button' && textOf(node).trim() === '引导当前回合')[0].props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'queue_update', { queueAction: 'steer', itemId: 'q-2' }])
  all(item('q-2'), (node) => node.type === 'button' && textOf(node).trim() === '移除')[0].props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'queue_update', { queueAction: 'remove', itemId: 'q-2' }])
  const resumeButtons = all(tree, (node) => node.type === 'button' && textOf(node).trim() === '恢复队列')
  assert.equal(resumeButtons.length, 1)
  assert.equal(resumeButtons[0].props.disabled, true, 'resume is disabled while the turn is running')
})

test('SessionManageDialog config tab updates model and permission with full-access confirmation', async () => {
  const { ui, reactRuntime } = await loadClient()
  const models = {
    providers: [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'other-provider', name: 'Other' }],
    models: [
      { provider: 'deepseek-official', providerName: 'DeepSeek', model: 'deepseek-flash', name: 'Flash', reasoningSupported: true, defaultEffort: 'high', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
      { provider: 'other-provider', providerName: 'Other', model: 'other-model', name: 'Other', reasoningSupported: true, defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] }
    ]
  }
  const { instance, calls } = await mountManageDialog(ui, reactRuntime, { models })
  openManageTab(instance, '配置')
  await flush()
  await flush()
  let tree = instance.rerender()
  assert.equal(calls.filter((call) => call[0] === 'models').length, 1)
  assert.ok(uiSelect(tree, ui, '提供方'))
  assert.ok(uiSelect(tree, ui, '模型'))
  assert.ok(uiSelect(tree, ui, '推理强度'))
  assert.ok(uiSelect(tree, ui, '权限'))
  assert.match(textOf(tree), /当前权限：工作区写入/)

  uiSelect(tree, ui, '推理强度').props.onChange('max')
  tree = instance.rerender()
  button(tree, '应用模型设置').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'model', { provider: 'deepseek-official', model: 'deepseek-flash', reasoning_effort: 'max' }])
  // Effort options refresh after the detail reload; the model catalog is cached in the dialog.
  await flush()
  await flush()
  tree = instance.rerender()
  await flush()
  await flush()
  tree = instance.rerender()
  assert.equal(calls.filter((call) => call[0] === 'models').length, 1)

  uiSelect(tree, ui, '权限').props.onChange('danger-full-access')
  tree = instance.rerender()
  button(tree, '应用权限').props.onClick()
  tree = instance.rerender()
  assert.match(textOf(tree), /确认切换到完全权限/)
  assert.equal(calls.filter((call) => call[0] === 'action' && call[1] === 'access').length, 0)
  button(tree, '确认切换').props.onClick()
  tree = await settleManage(instance)
  assert.deepEqual(plain(calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'access', { permission: 'danger-full-access' }])
  assert.match(textOf(tree), /权限已更新为「完全权限」/)
})

test('SessionManageDialog organize tab moves, reorders, forks, exports, compacts and removes', async () => {
  const { ui, reactRuntime } = await loadClient()
  const base = await mountManageDialog(ui, reactRuntime)
  // arrange: existing row actions
  openManageTab(base.instance, '整理')
  let tree = base.instance.rerender()
  let organize = textOf(all(tree, (node) => node.props?.['data-su-manage-panel'] === 'organize')[0])
  assert.match(organize, /Alpha/)
  assert.match(organize, /第 1 \/ 2 位/)
  assert.equal(button(tree, '上移').props.disabled, true)
  assert.equal(button(tree, '下移').props.disabled, false)
  assert.match(organize, /session_compact 默认关闭/)
  assert.match(organize, /session_remove 默认关闭/)

  uiSelect(tree, ui, '选择目标工作区').props.onChange('ws-b')
  tree = base.instance.rerender()
  button(tree, '移动到该工作区').props.onClick()
  tree = await settleManage(base.instance)
  assert.deepEqual(plain(base.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'move', { workspaceId: 'ws-b' }])
  assert.match(textOf(tree), /已将会话移动到工作区「Beta」|未命名/)

  button(tree, '移出工作区').props.onClick()
  tree = await settleManage(base.instance)
  assert.deepEqual(plain(base.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'ungroup', {}])
  button(tree, '下移').props.onClick()
  tree = await settleManage(base.instance)
  assert.deepEqual(plain(base.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'reorder', { direction: 'down' }])
  button(tree, '分叉会话').props.onClick()
  tree = await settleManage(base.instance)
  assert.deepEqual(plain(base.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'fork', {}])
  assert.match(textOf(tree), /s-fork|已创建副本会话/)
  const openFork = all(tree, (node) => node.type === 'button' && textOf(node).includes('打开副本'))[0]
  assert.ok(openFork)
  openFork.props.onClick()
  assert.deepEqual(plain(base.calls.at(-1)), ['open', 's-fork'])
  button(tree, '导出为 zip').props.onClick()
  tree = await settleManage(base.instance)
  assert.deepEqual(plain(base.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'export', {}])
  assert.match(textOf(tree), /session-s-1\.zip/)

  // Enabled archived/removal gates reveal compact and the confirmed permanent delete.
  const enabled = await mountManageDialog(ui, reactRuntime, {
    detail: sampleManageDetail({
      capabilities: { fork: true, compactEnabled: true, compactionMounted: true, removeEnabled: true, removeSupported: true, exportEnabled: true }
    })
  })
  openManageTab(enabled.instance, '整理')
  tree = enabled.instance.rerender()
  button(tree, '压缩上下文').props.onClick()
  tree = await settleManage(enabled.instance)
  assert.deepEqual(plain(enabled.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'compact', {}])
  assert.match(textOf(tree), /压缩完成/)
  button(tree, '永久删除会话').props.onClick()
  tree = enabled.instance.rerender()
  assert.match(textOf(tree), /永久删除会同时移除/)
  button(tree, '确认永久删除').props.onClick()
  await flush()
  await flush()
  assert.deepEqual(plain(enabled.calls.filter((call) => call[0] === 'action').at(-1)), ['action', 'remove', {}])
  assert.equal(enabled.calls.some((call) => call[0] === 'close'), true, 'removal closes the dialog')
  assert.equal(enabled.calls.some((call) => call[0] === 'notice' && call[1] === 'ok'), true)

  // Mounted false: compact is shown as unavailable rather than posting.
  const unmounted = await mountManageDialog(ui, reactRuntime, {
    detail: sampleManageDetail({
      capabilities: { fork: true, compactEnabled: true, compactionMounted: false, removeEnabled: false, removeSupported: true, exportEnabled: true }
    })
  })
  openManageTab(unmounted.instance, '整理')
  const unmountedTree = unmounted.instance.rerender()
  assert.match(textOf(unmountedTree), /未挂载 compaction 服务/)
  assert.equal(all(unmountedTree, (node) => node.type === 'button' && textOf(node).trim() === '压缩上下文').length, 0)
})

test('SessionRow and SessionsView expose the management dialog only with the detail action', async () => {
  const { ui, reactRuntime } = await loadClient()
  const opened = []
  const actions = { sessionDetail: async () => sampleManageDetail(), openSession: () => true }
  const row = mount(ui.SessionRow, {
    t: undefined,
    session: { id: 's-1', title: 'My Session' },
    workspaceTitle: 'Alpha',
    archived: false,
    pinned: false,
    status: {},
    actions,
    useSessionAccess: () => true,
    onNotice: () => {},
    onManage: () => opened.push('s-1')
  }, reactRuntime)
  let tree = row.rerender()
  assert.ok(menuLabels(menuFor(tree, ui)).includes('管理…'))
  tree = chooseMenuOption(row, ui, '管理…')
  assert.deepEqual(opened, ['s-1'])
  row.unmount()

  const snapshot = {
    items: [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: ['s-1'] }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'ready',
    error: null
  }
  const sessionState = { ids: ['s-1'], byId: { 's-1': { id: 's-1', title: 'My Session', updatedAt: 10 } }, phase: 'ready' }
  const view = mount(ui.SessionsView, {
    t: undefined,
    workspacesSnapshot: snapshot,
    actions,
    useWorkspaceAccess: () => true,
    useSessionAccess: () => true,
    useSessions: (selector) => selector(sessionState),
    useSessionStatus: (selector) => selector(new Map()),
    onNotice: () => {}
  }, reactRuntime)
  tree = view.rerender()
  const rowNode = all(tree, (node) => node.type === ui.SessionRow)[0]
  assert.equal(typeof rowNode.props.onManage, 'function')
  rowNode.props.onManage()
  tree = view.rerender()
  const dialog = all(tree, (node) => node.type === ui.SessionManageDialog)[0]
  assert.ok(dialog)
  assert.equal(dialog.props.sessionId, 's-1')
  assert.equal(dialog.props.workspaces[0].workspaceId, 'ws-a')
  view.unmount()
})

test('WorkspaceRow archives every session through the controller actions with inline confirmation', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const notices = []
  const actions = {
    async archiveAllSessions(id) { calls.push(['archiveAll', id]); return ['s-1', 's-2'] }
  }
  const props = {
    t: undefined,
    workspace: { workspaceId: 'ws-a', title: 'Alpha', path: '/alpha' },
    items: [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha' }],
    index: 0,
    sessionCount: 2,
    actions,
    useWorkspaceAccess: () => true,
    onNotice: (tone, text) => notices.push({ tone, text })
  }
  const instance = mount(ui.WorkspaceRow, props, reactRuntime)
  let tree = instance.rerender()
  assert.ok(menuLabels(menuFor(tree, ui)).includes('归档全部会话'))
  tree = chooseMenuOption(instance, ui, '归档全部会话')
  assert.match(textOf(tree), /归档这个工作区中的全部未归档会话/)
  assert.equal(calls.length, 0)
  button(tree, '全部归档').props.onClick()
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls), [['archiveAll', 'ws-a']])
  assert.equal(notices.at(-1).tone, 'ok')
  assert.match(notices.at(-1).text, /已归档 2 个会话/)
  assert.equal(all(tree, (node) => node.props?.role === 'menuitem').length, 0)
  instance.unmount()
})

test('createPanelActions exposes session detail, model catalog and action endpoints', async () => {
  const { ui } = await loadClient()
  const calls = []
  const workspaces = {
    async archiveAllSessions(id) { calls.push(['archiveAll', id]); return ['s-1'] }
  }
  const gets = []
  const posts = []
  const actions = ui.createPanelActions(
    workspaces,
    () => true,
    async (url, body) => { posts.push({ url, body }); return { ok: true } },
    async (url) => { gets.push(url); return { ok: true, sessionId: 's-1' } }
  )
  const detail = await actions.sessionDetail('s-1')
  assert.equal(detail.sessionId, 's-1')
  await actions.sessionModels()
  await actions.sessionAction('s-1', 'model', { reasoning_effort: 'max' })
  assert.deepEqual(plain(gets), [
    '/session-utils/api/session/detail?session_id=s-1',
    '/session-utils/api/session/models'
  ])
  assert.deepEqual(plain(posts), [{
    url: '/session-utils/api/session/action',
    body: { reasoning_effort: 'max', sessionId: 's-1', action: 'model' }
  }])
  assert.deepEqual(plain(await actions.archiveAllSessions('ws-a')), ['s-1'])
  assert.deepEqual(plain(calls), [['archiveAll', 'ws-a']])
  // Without get, detail and models reject readably instead of throwing synchronously.
  const noGet = ui.createPanelActions(workspaces, () => true, async () => ({}))
  await assert.rejects(() => noGet.sessionDetail('s-1'), /session detail endpoint is unavailable/)
  await assert.rejects(() => noGet.sessionModels(), /session model endpoint is unavailable/)
  assert.equal(ui.UI_SESSION_DETAIL_URL, '/session-utils/api/session/detail')
  assert.equal(ui.UI_SESSION_MODELS_URL, '/session-utils/api/session/models')
  assert.equal(ui.UI_SESSION_ACTION_URL, '/session-utils/api/session/action')
})


test('management dialog styles and copy cover the new controls in both languages', async () => {
  const { ui } = await loadClient()
  const css = ui.UI_PANEL_CSS
  for (const selector of ['.su-ui-modal-backdrop', '.su-ui-modal', '.su-ui-manage-tabs', '.su-ui-manage-section', '.su-ui-manage-stats', '.su-ui-queue-item', '.su-ui-danger-zone']) {
    assert.ok(css.includes(selector), 'management style present: ' + selector)
  }
  assert.match(css, /\.su-ui-modal\{[^}]*var\(--dsw-specific-menu/)
  assert.match(css, /\.su-ui-modal\{[^}]*border-radius:20px/)
  assert.match(css, /\.su-ui-danger-zone\{[^}]*--dsw-alias-state-error-primary/)
  assert.match(css, /prefers-reduced-motion[\s\S]*\.su-ui-modal/)
  for (const key of ['ui.manage.title', 'ui.manage.tab.runtime', 'ui.manage.runtime.queue', 'ui.manage.config.modelSection', 'ui.manage.organize.dangerSection', 'ui.sessions.manage', 'ui.workspaces.archiveAll']) {
    assert.ok(key in ui.UI_PANEL_ZH, 'missing Chinese management key ' + key)
    assert.ok(key in ui.UI_PANEL_EN, 'missing English management key ' + key)
  }
})


test('SessionManageDialog keeps Escape layered above an open inner select', async () => {
  const listeners = new Map()
  let openMenu = true
  const document = {
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type) { listeners.delete(type) },
    querySelector(selector) {
      return selector === '.su-ui-modal .su-ui-select-menu' && openMenu ? {} : null
    }
  }
  const { ui, reactRuntime } = await loadClient({ document })
  const { instance, calls } = await mountManageDialog(ui, reactRuntime)
  const onKeyDown = listeners.get('keydown')
  assert.equal(typeof onKeyDown, 'function')
  onKeyDown({ key: 'Escape', defaultPrevented: false })
  assert.equal(calls.some((call) => call[0] === 'close'), false, 'an open inner select consumes Escape first')
  onKeyDown({ key: 'Escape', defaultPrevented: true })
  assert.equal(calls.some((call) => call[0] === 'close'), false, 'a prevented Escape is ignored')
  onKeyDown({ key: 'Escape', defaultPrevented: false })
  assert.equal(calls.some((call) => call[0] === 'close'), false)
  openMenu = false
  onKeyDown({ key: 'Escape', defaultPrevented: false })
  assert.equal(calls.some((call) => call[0] === 'close'), true, 'without an inner select Escape closes the dialog')
  instance.unmount()
})

test('WorkspacesView hides unavailable actions, gates the list and confirms approval-gated creates', async () => {
  const { ui, reactRuntime } = await loadClient()
  const called = []
  const actions = {
    async createWorkspace(input) { called.push(['create', input]); return { created: true, workspace: { title: input.path } } },
    async renameWorkspace(id, title) { called.push(['rename', id, title]) },
    async deleteWorkspace(id) { called.push(['delete', id]) },
    async moveWorkspace(id, before) { called.push(['move', id, before]) },
    async archiveAllSessions(id) { called.push(['archiveAll', id]); return [] }
  }
  const snapshot = { items: [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: [] }], archivedSessionIds: [] }
  const base = {
    'panel.workspaces': { available: true, approval: false, tool: 'workspace_list' },
    'panel.workspace.create': { available: false, approval: false, tool: 'workspace_create' },
    'panel.workspace.rename': { available: true, approval: false, tool: 'workspace_rename' },
    'panel.workspace.delete': { available: true, approval: true, tool: 'workspace_delete' },
    'panel.workspace.move': { available: true, approval: true, tool: 'workspace_move' },
    'panel.workspace.archiveAll': { available: true, approval: false, tool: 'workspace_archive_sessions' },
    'panel.workspace.newSession': { available: false, approval: false, tool: 'session_create' }
  }
  const baseProps = { t: undefined, snapshot, actions, canCreate: true, useWorkspaceAccess: () => true, onNotice: () => {} }
  const instance = mount(ui.WorkspacesView, { ...baseProps, capabilities: { ok: true, features: base } }, reactRuntime)
  let tree = instance.rerender()
  assert.match(textOf(tree), /工具 workspace_create 未注册或已停用/)
  assert.equal(all(tree, (node) => node.type === 'input').length, 0, 'the add form is unavailable when workspace_create is off')
  const rowNode = all(tree, (node) => node.type === ui.WorkspaceRow)[0]
  assert.ok(rowNode)
  const row = mount(ui.WorkspaceRow, rowNode.props, reactRuntime)
  const labels = plain(menuLabels(menuFor(row.tree, ui)))
  assert.equal(labels.includes('新建会话'), false)
  assert.ok(labels.includes('重命名'))
  row.unmount()
  instance.unmount()

  const approvalCaps = { ...base, 'panel.workspace.create': { available: true, approval: true, tool: 'workspace_create' } }
  const created = mount(ui.WorkspacesView, { ...baseProps, capabilities: { ok: true, features: approvalCaps } }, reactRuntime)
  tree = created.rerender()
  const input = all(tree, (node) => node.type === 'input')[0]
  input.props.onChange({ target: { value: '/new' } })
  tree = created.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  tree = created.rerender()
  assert.equal(called.some((entry) => entry[0] === 'create'), false, 'the first click only asks for confirmation')
  const createPrompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.workspace.create')[0]
  assert.ok(createPrompt)
  createPrompt.props.onConfirm()
  await flush()
  tree = created.rerender()
  assert.equal(called.filter((entry) => entry[0] === 'create').length, 1)
  assert.equal(called.find((entry) => entry[0] === 'create')[1].path, '/new')
  created.unmount()

  const listApproval = { ...base, 'panel.workspaces': { available: true, approval: true, tool: 'workspace_list' } }
  const gated = mount(ui.WorkspacesView, { ...baseProps, capabilities: { ok: true, features: listApproval } }, reactRuntime)
  tree = gated.rerender()
  assert.equal(all(tree, (node) => node.type === ui.WorkspaceRow).length, 0)
  const listPrompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.workspaces')[0]
  assert.ok(listPrompt)
  listPrompt.props.onConfirm()
  tree = gated.rerender()
  assert.equal(all(tree, (node) => node.type === ui.WorkspaceRow).length, 1)
  gated.unmount()

  const listOff = { ...base, 'panel.workspaces': { available: false, approval: false, tool: 'workspace_list' } }
  const off = mount(ui.WorkspacesView, { ...baseProps, capabilities: { ok: true, features: listOff } }, reactRuntime)
  tree = off.rerender()
  assert.match(textOf(tree), /工具 workspace_list 未注册或已停用/)
  assert.equal(all(tree, (node) => node.type === ui.WorkspaceRow).length, 0)
  off.unmount()
})

test('SessionRow hides unavailable verbs and asks before an approval-gated pin', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const actions = {
    openSession: () => true,
    async pinSession(id) { calls.push(['pin', id]) },
    async unpinSession(id) { calls.push(['unpin', id]) },
    async markSession(id, unread) { calls.push(['mark', id, unread]) },
    async renameSession(id, title) { calls.push(['rename', id, title]) },
    async archiveSession(id) { calls.push(['archive', id]) }
  }
  const features = {
    'panel.session.pin': { available: true, approval: true, tool: 'session_pin' },
    'panel.session.mark': { available: false, approval: false, tool: 'session_mark' },
    'panel.session.rename': { available: true, approval: false, tool: 'session_set_info' },
    'panel.session.archive': { available: false, approval: false, tool: 'session_archive' },
    'panel.session.unarchive': { available: false, approval: false, tool: 'session_unarchive' }
  }
  const instance = mount(ui.SessionRow, {
    t: undefined,
    session: { id: 's-1', title: 'Mine' },
    workspaceTitle: 'Demo',
    archived: false,
    pinned: false,
    status: {},
    actions,
    useSessionAccess: () => true,
    capabilities: { ok: true, features },
    onNotice: () => {}
  }, reactRuntime)
  let tree = instance.rerender()
  assert.deepEqual(plain(menuLabels(menuFor(tree, ui))), ['打开', '置顶', '重命名'])
  tree = chooseMenuOption(instance, ui, '置顶')
  assert.equal(calls.length, 0, 'the pin waits for its confirmation')
  tree = instance.rerender()
  const pinPrompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.session.pin')[0]
  assert.ok(pinPrompt)
  pinPrompt.props.onConfirm()
  await flush()
  assert.deepEqual(plain(calls), [['pin', 's-1']])
  instance.unmount()
})

test('SessionSearchView hides when session_search is off and confirms when it requires approval', async () => {
  const { ui, reactRuntime } = await loadClient()
  const payloads = []
  const actions = {
    async searchSessions(payload) {
      payloads.push(payload)
      return { ok: true, total: 0, returned: 0, truncated: false, durationMs: 1, sessions: [] }
    }
  }
  const off = { ok: true, features: { 'panel.search': { available: false, approval: false, tool: 'session_search' } } }
  let instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [], capabilities: off }, reactRuntime)
  let tree = instance.rerender()
  assert.match(textOf(tree), /工具 session_search 未注册或已停用/)
  assert.equal(all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox').length, 0)
  instance.unmount()

  const approval = { ok: true, features: { 'panel.search': { available: true, approval: true, tool: 'session_search' } } }
  instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [], capabilities: approval }, reactRuntime)
  tree = instance.rerender()
  const box = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  box.props.onChange({ target: { value: 'needle' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.equal(payloads.length, 0, 'the first submit only asks for confirmation')
  tree = instance.rerender()
  const searchPrompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.search')[0]
  assert.ok(searchPrompt)
  searchPrompt.props.onConfirm()
  await flush()
  instance.rerender()
  assert.equal(payloads.length, 1)
  assert.equal(payloads[0].pattern, 'needle')
  assert.equal(payloads[0].confirm, true)
  instance.unmount()
})

test('SessionManageDialog gates the detail read and runtime actions on their tools', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const actions = {
    async sessionDetail(id, options) { calls.push(['detail', id, options]); return sampleManageDetail() },
    async sessionModels(options) { calls.push(['models', options]); return { providers: [], models: [] } },
    async sessionAction(id, action, payload) { calls.push(['action', action, payload]); return { ok: true, cancelled: true, changed: true } },
    async refreshSessions() {}
  }
  const features = {
    'panel.session.manage': { available: true, approval: true, tool: 'session_info' },
    'panel.session.cancel': { available: true, approval: true, tool: 'session_cancel' },
    'panel.session.stop': { available: false, approval: false, tool: 'session_stop' },
    'panel.session.continue': { available: false, approval: false, tool: 'session_acquiesce_and_continue' },
    'panel.session.jumpWait': { available: true, approval: false, tool: 'session_jump_wait' },
    'panel.session.queueUpdate': { available: true, approval: false, tool: 'session_queue_update' },
    'panel.session.queue': { available: true, approval: false, tool: 'session_queue' },
    'panel.session.state': { available: true, approval: false, tool: 'session_state' },
    'panel.session.usage': { available: true, approval: false, tool: 'session_total_usage' },
    'panel.session.subagents': { available: true, approval: false, tool: 'session_subagent_list' },
    'panel.session.recent': { available: true, approval: false, tool: 'session_last_step' },
    'panel.session.modelCatalog': { available: true, approval: false, tool: 'session_model_catalog' },
    'panel.session.model': { available: true, approval: false, tool: 'session_model' },
    'panel.session.access': { available: true, approval: true, tool: 'session_access' },
    'panel.session.order': { available: true, approval: false, tool: 'workspace_info' }
  }
  const instance = mount(ui.SessionManageDialog, {
    t: undefined,
    sessionId: 's-1',
    session: { id: 's-1', title: 'My Session' },
    actions,
    workspaces: [],
    capabilities: { ok: true, features },
    onClose: () => {},
    onNotice: () => {}
  }, reactRuntime)
  let tree = instance.rerender()
  assert.equal(calls.length, 0, 'the detail request waits for the approval confirmation')
  const detailPrompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.session.manage')[0]
  assert.ok(detailPrompt)
  detailPrompt.props.onConfirm()
  await flush()
  tree = instance.rerender()
  await flush()
  await flush()
  tree = instance.rerender()
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls[0]), ['detail', 's-1', { confirmed: true }])
  tree = openManageTab(instance, '运行')
  const cancel = button(tree, '取消当前回合')
  assert.equal(cancel.props.disabled, false)
  cancel.props.onClick()
  tree = instance.rerender()
  assert.equal(calls.filter((entry) => entry[0] === 'action').length, 0, 'the cancel action waits for confirmation')
  const cancelPrompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.session.cancel')[0]
  assert.ok(cancelPrompt)
  cancelPrompt.props.onConfirm()
  await flush()
  await flush()
  tree = instance.rerender()
  await flush()
  tree = instance.rerender()
  const actionCall = calls.find((entry) => entry[0] === 'action')
  assert.equal(actionCall[1], 'cancel')
  assert.equal(actionCall[2].confirm, true)
  const stop = all(tree, (node) => node.type === 'button' && textOf(node).trim() === '停止并清空队列')[0]
  assert.equal(stop.props.disabled, true, 'stop is unavailable while session_stop is unregistered')
  instance.unmount()
})

test('ContinueNudge hides without its tool and asks twice when approval is required', async () => {
  const fetchCalls = []
  const fetchStub = async (url, init) => {
    fetchCalls.push({ url, init })
    if (url === '/session-utils/api/token') return { ok: true, status: 200, json: async () => ({ token: 'tok' }) }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const off = await loadClient({ fetch: fetchStub })
  const hidden = mount(off.ui.ContinueNudge, {
    t: undefined,
    sessionId: 's-1',
    capabilities: { ok: true, features: { 'composer.continue': { available: false, approval: false, tool: 'session_acquiesce_and_continue' } } }
  }, off.reactRuntime)
  assert.equal(hidden.tree, null)
  hidden.unmount()

  const on = await loadClient({ fetch: fetchStub })
  const instance = mount(on.ui.ContinueNudge, {
    t: undefined,
    sessionId: 's-1',
    capabilities: { ok: true, features: { 'composer.continue': { available: true, approval: true, tool: 'session_acquiesce_and_continue' } } }
  }, on.reactRuntime)
  let tree = instance.rerender()
  let buttons = all(tree, (node) => node.type === 'button')
  assert.equal(buttons.length, 2)
  buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
  await flush()
  assert.equal(fetchCalls.length, 0, 'the first click only arms the confirmation')
  tree = instance.rerender()
  buttons = all(tree, (node) => node.type === 'button')
  assert.equal(textOf(buttons[0]).trim(), '确认')
  buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
  await flush()
  await flush()
  const post = fetchCalls.find((call) => call.url === '/session-utils/api/continue/trigger')
  assert.ok(post, 'the second click posts the nudge')
  assert.equal(JSON.parse(post.init.body).confirm, true)
  assert.equal(JSON.parse(post.init.body).mode, 'continue')
  instance.unmount()
})

test('provider cards open a detail page and ssh-dshcli configures, tests and lists remote sessions', async () => {
  const requests = []
  let configured = false
  let demoRemoved = false
  let savedConfig = { target: '', commandPrefix: '', dshHome: '' }
  const providersState = () => [
    { namespace: 'local', title: 'This machine', capabilities: ['info', 'send'], builtIn: true, configurable: false },
    { namespace: 'ssh-dshcli', title: 'SSH + DSH CLI', capabilities: ['exists', 'history', 'info', 'list', 'send', 'wait'], builtIn: true, configurable: true, configured },
    ...(demoRemoved ? [] : [{ namespace: 'demo', title: 'Demo backend', capabilities: ['info'], builtIn: false, configurable: false }])
  ]
  const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body })
  const fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    if (url === '/session-utils/api/token') return jsonResponse({ token: 'test-token' })
    if (url === '/session-utils/api/state') {
      return jsonResponse({
        ok: true, version: 'test', general: {}, approval: [], providers: providersState(),
        dshSshAvailable: true, providerSettings: { sshDshcli: savedConfig }
      })
    }
    if (url === '/session-utils/api/providers/targets') {
      return jsonResponse({
        ok: true, available: true, warnings: [],
        items: [{ id: 'arch-dsh', host: '192.0.2.10', port: 22, username: 'dsh', label: 'arch', auth: 'key', approval: 'skip', credential: 'stored' }]
      })
    }
    if (url.startsWith('/session-utils/api/providers/sessions')) {
      return jsonResponse({
        ok: true, total: 1,
        sessions: [{ sessionId: 'session-r1', title: 'Remote One', updatedAt: '2026-01-01T00:00:00.000Z', running: false, live: false, blank: false, self: false }]
      })
    }
    if (url === '/session-utils/api/providers/config') {
      const body = JSON.parse(init.body)
      savedConfig = body.config
      configured = true
      return jsonResponse({ ok: true, providerSettings: { sshDshcli: savedConfig }, providers: providersState() })
    }
    if (url === '/session-utils/api/providers/test') {
      return jsonResponse({ ok: true, target: 'arch-dsh', version: '0.4.0-rc.1', sessionCount: 1 })
    }
    if (url === '/session-utils/api/providers/remove') {
      demoRemoved = true
      return jsonResponse({ ok: true, removed: true, providers: providersState() })
    }
    throw new Error('unexpected fetch ' + url)
  }
  const { ui, reactRuntime } = await loadClient({ fetch })
  const inst = mount(ui.SettingsPage, {}, reactRuntime)
  await flush(); await flush(); inst.rerender(); await flush(); inst.rerender()
  button(inst.tree, '提供方').props.onClick()
  inst.rerender()
  const cards = all(inst.tree, (node) => node.props?.['data-provider-card'] !== undefined)
  assert.deepEqual(cards.map((node) => node.props['data-provider-card']), ['local', 'ssh-dshcli', 'demo'])
  assert.equal(all(inst.tree, (node) => node.type === 'button' && textOf(node).trim() === '移除').length, 0, 'remove lives in the detail page')

  all(inst.tree, (node) => node.props?.['data-provider-card'] === 'ssh-dshcli')[0].props.onClick()
  inst.rerender(); await flush(); await flush(); inst.rerender(); await flush(); inst.rerender()
  assert.ok(all(inst.tree, (node) => node.props?.['data-provider-detail'] === 'ssh-dshcli')[0], 'ssh-dshcli detail opens')
  assert.match(textOf(inst.tree), /SSH \+ DSH CLI 设置/)
  assert.match(textOf(inst.tree), /exists/)
  assert.match(textOf(inst.tree), /远端会话/)

  const targetSelect = all(inst.tree, (node) => node.props?.['data-provider-target'] === 'true')[0]
  assert.ok(targetSelect, 'target select renders')
  assert.deepEqual(
    all(targetSelect, (node) => node.type === 'option').map((option) => option.props.value),
    ['', 'arch-dsh']
  )
  targetSelect.props.onChange({ target: { value: 'arch-dsh' } })
  inst.rerender()
  const prefixInput = all(inst.tree, (node) => node.props?.['aria-label'] === '远端命令前缀（可选）')[0]
  assert.ok(prefixInput, 'command prefix input renders')
  prefixInput.props.onChange({ target: { value: 'docker exec -i dsh-web' } })
  inst.rerender()
  const homeInput = all(inst.tree, (node) => node.props?.['aria-label'] === '远端 DSH 主目录（可选）')[0]
  homeInput.props.onChange({ target: { value: '~/.dsh' } })
  inst.rerender()

  all(inst.tree, (node) => node.props?.['data-provider-save'] === 'ssh-dshcli')[0].props.onClick()
  await flush(); await flush(); inst.rerender(); await flush(); inst.rerender()
  const configRequest = requests.find((request) => request.url === '/session-utils/api/providers/config')
  assert.deepEqual(plain(configRequest.body), {
    namespace: 'ssh-dshcli',
    config: { target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: '~/.dsh' }
  })

  all(inst.tree, (node) => node.props?.['data-provider-test'] === 'ssh-dshcli')[0].props.onClick()
  await flush(); await flush(); inst.rerender(); await flush(); inst.rerender(); await flush(); inst.rerender()
  const testRequest = requests.find((request) => request.url === '/session-utils/api/providers/test')
  assert.deepEqual(plain(testRequest.body.config), { target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: '~/.dsh' })
  assert.match(textOf(inst.tree), /连接成功/)
  assert.match(textOf(inst.tree), /0\.4\.0-rc\.1/)
  assert.match(textOf(inst.tree), /session-r1/)
  assert.match(textOf(inst.tree), /Remote One/)

  all(inst.tree, (node) => node.props?.['data-su-provider-back'] === 'true')[0].props.onClick()
  inst.rerender()
  all(inst.tree, (node) => node.props?.['data-provider-card'] === 'demo')[0].props.onClick()
  inst.rerender()
  assert.ok(all(inst.tree, (node) => node.props?.['data-provider-detail'] === 'demo')[0])
  all(inst.tree, (node) => node.props?.['data-provider-remove'] === 'demo')[0].props.onClick()
  await flush(); await flush(); inst.rerender(); await flush(); await flush(); inst.rerender(); await flush(); inst.rerender()
  assert.equal(all(inst.tree, (node) => node.props?.['data-provider-card'] === 'demo').length, 0)
  assert.ok(all(inst.tree, (node) => node.props?.['data-provider-card'] === 'ssh-dshcli')[0], 'back on the provider list')
})

test('the provider list explains that ssh-dshcli needs dsh-ssh when the service is absent', async () => {
  const fetch = async (url) => {
    if (url === '/session-utils/api/token') return { ok: true, status: 200, json: async () => ({ token: 'test-token' }) }
    if (url === '/session-utils/api/state') {
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true, version: 'test', general: {}, approval: [],
          providers: [{ namespace: 'local', title: 'This machine', capabilities: ['info'], builtIn: true, configurable: false }],
          dshSshAvailable: false, providerSettings: { sshDshcli: { target: '', commandPrefix: '', dshHome: '' } }
        })
      }
    }
    throw new Error('unexpected fetch ' + url)
  }
  const { ui, reactRuntime } = await loadClient({ fetch })
  const inst = mount(ui.SettingsPage, {}, reactRuntime)
  await flush(); await flush(); inst.rerender(); await flush(); inst.rerender()
  button(inst.tree, '提供方').props.onClick(); inst.rerender()
  assert.ok(all(inst.tree, (node) => node.props?.['data-provider-unavailable'] === 'ssh-dshcli')[0])
  assert.match(textOf(inst.tree), /dsh-ssh/)
})


test('SessionSearchView renders streamed batches incrementally and reconciles with the done result', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  let pushFrame
  let resolveStream
  const actions = {
    searchSessionsStream(payload, options) {
      calls.push({ payload: plain(payload), hasOnFrame: typeof options?.onFrame === 'function', signal: options?.signal })
      return new Promise((resolve) => {
        pushFrame = (frame) => options.onFrame(frame)
        resolveStream = resolve
      })
    },
    searchSessions() {
      throw new Error('the stream action should be preferred when present')
    },
    openSession() { return true }
  }
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [] }, reactRuntime)
  let tree = instance.rerender()
  const input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'needle' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  tree = instance.rerender()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].payload.pattern, 'needle')
  assert.equal(calls[0].hasOnFrame, true)
  assert.ok(calls[0].signal !== undefined, 'the stream receives an AbortSignal')
  assert.match(textOf(tree), /搜索中…/)

  pushFrame({ type: 'start', totalSessions: 3, pattern: 'needle', mode: 'session_log', regex: false })
  tree = instance.rerender()
  assert.match(textOf(tree), /已扫描 0\/3 个会话，已找到 0 条匹配/)

  pushFrame({
    type: 'session',
    index: 1,
    sessionId: 'session-b',
    title: 'Session B',
    count: 1,
    matches: [{ type: 'assistant/message', snippet: 'needle B' }]
  })
  tree = instance.rerender()
  const partialNode = all(tree, (node) => node.props?.['data-su-search-results'] === 'partial')[0]
  assert.ok(partialNode, 'a provisional result list appears before done')
  assert.match(textOf(partialNode), /Session B/)
  assert.match(textOf(partialNode), /已找到 1 个匹配会话，仍在搜索…/)
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'true').length, 0, 'the final container waits for done')

  pushFrame({ type: 'progress', completedSessions: 2, totalSessions: 3, foundMatches: 1, matchedSessions: 1, elapsedMs: 5 })
  tree = instance.rerender()
  assert.match(textOf(tree), /已扫描 2\/3 个会话，已找到 1 条匹配/)

  pushFrame({
    type: 'session',
    index: 0,
    sessionId: 'session-a',
    title: 'Session A',
    count: 2,
    matches: [{ type: 'assistant/message', snippet: 'needle A' }, { type: 'assistant/message', snippet: 'needle A2' }]
  })
  tree = instance.rerender()
  const ordered = textOf(all(tree, (node) => node.props?.['data-su-search-results'] === 'partial')[0])
  assert.ok(ordered.indexOf('Session A') < ordered.indexOf('Session B'), 'provisional sessions sort by their original scan index')

  const finalResult = {
    ok: true,
    pattern: 'needle',
    mode: 'session_log',
    regex: false,
    total: 3,
    returned: 3,
    truncated: false,
    capped: false,
    stoppedEarly: false,
    scanned: 3,
    unreadable: 0,
    durationMs: 9,
    truncatedNotice: false,
    sessions: [
      { sessionId: 'session-a', title: 'Session A', count: 2, matches: [{ type: 'assistant/message', snippet: 'needle A' }] },
      { sessionId: 'session-b', title: 'Session B', count: 1, matches: [{ type: 'assistant/message', snippet: 'needle B' }] }
    ]
  }
  pushFrame({ type: 'done', result: finalResult })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] === 'partial').length, 0)
  const finalText = textOf(all(tree, (node) => node.props?.['data-su-search-results'] === 'true')[0])
  assert.match(finalText, /3 条匹配 · 3 条已显示 · 2 个会话 · 9 ms/)
  assert.match(finalText, /Session A/)
  assert.match(finalText, /Session B/)
  assert.match(textOf(tree), /取消搜索/)
  resolveStream(finalResult)
  await flush()
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.type === 'button' && textOf(node).trim() === '搜索中…').length, 0)
  instance.unmount()
})

test('SessionSearchView cancels streaming searches, ignores stale frames and aborts on unmount', async () => {
  const { ui, reactRuntime } = await loadClient()
  let options
  let resolveStream
  const actions = {
    searchSessionsStream(payload, passed) {
      options = passed
      return new Promise((resolve) => { resolveStream = resolve })
    },
    openSession() { return true }
  }
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [] }, reactRuntime)
  let tree = instance.rerender()
  let input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'first' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  tree = instance.rerender()
  options.onFrame({ type: 'start', totalSessions: 2 })
  options.onFrame({ type: 'session', index: 0, sessionId: 'session-one', title: 'First session', count: 1, matches: [{ type: 'assistant/message', snippet: 'first' }] })
  tree = instance.rerender()
  assert.ok(all(tree, (node) => node.props?.['data-su-search-results'] === 'partial')[0])

  button(tree, '取消搜索').props.onClick()
  tree = instance.rerender()
  assert.equal(options.signal.aborted, true, 'cancel aborts the request signal')
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] !== undefined).length, 0)
  assert.equal(textOf(tree).includes('First session'), false)
  options.onFrame({ type: 'session', index: 1, sessionId: 'session-two', title: 'Stale session', count: 1, matches: [] })
  options.onFrame({ type: 'done', result: { ok: true, total: 1, returned: 1, durationMs: 1, sessions: [{ sessionId: 'stale', title: 'Stale session', count: 1, matches: [] }] } })
  resolveStream({ ok: true, total: 1, returned: 1, durationMs: 1, sessions: [{ sessionId: 'stale', title: 'Stale session', count: 1, matches: [] }] })
  await flush()
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] !== undefined).length, 0, 'stale frames and resolutions are ignored')
  assert.equal(textOf(tree).includes('Stale session'), false)
  instance.unmount()

  let secondOptions
  const secondActions = {
    searchSessionsStream(payload, passed) {
      secondOptions = passed
      return new Promise(() => {})
    }
  }
  const second = mount(ui.SessionSearchView, { t: undefined, actions: secondActions, workspaces: [] }, reactRuntime)
  tree = second.rerender()
  input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'second' } })
  tree = second.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  second.rerender()
  assert.equal(secondOptions.signal.aborted, false)
  second.unmount()
  assert.equal(secondOptions.signal.aborted, true, 'unmount aborts the in-flight stream')
})

test('SessionSearchView reports a streamed error frame and clears provisional results', async () => {
  const { ui, reactRuntime } = await loadClient()
  const actions = {
    async searchSessionsStream(payload, options) {
      options.onFrame({ type: 'start', totalSessions: 2 })
      options.onFrame({ type: 'session', index: 0, sessionId: 'session-x', title: 'Before failure', count: 1, matches: [{ type: 'assistant/message', snippet: 'x' }] })
      options.onFrame({ type: 'error', error: 'stream exploded' })
    },
    openSession() { return true }
  }
  const instance = mount(ui.SessionSearchView, { t: undefined, actions, workspaces: [] }, reactRuntime)
  let tree = instance.rerender()
  const input = all(tree, (node) => node.type === 'input' && node.props.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'boom' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form' && node.props.role === 'search')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.match(textOf(tree), /搜索失败：stream exploded/)
  assert.equal(all(tree, (node) => node.props?.['data-su-search-results'] !== undefined).length, 0)
  assert.equal(textOf(tree).includes('Before failure'), false)
  instance.unmount()
})

test('apiStream parses SSE frames across chunk boundaries and rejects error frames', async () => {
  const calls = []
  let streamController
  const encoder = new TextEncoder()
  const makeBody = () => new ReadableStream({
    start(controller) { streamController = controller }
  })
  let body = makeBody()
  let mode = 'ok'
  const fetch = async (url, init) => {
    calls.push({ url, init })
    if (url === '/session-utils/api/token') {
      return { ok: true, status: 200, async json() { return { token: 'stream-token' } } }
    }
    if (mode === 'http-error') {
      return { ok: false, status: 400, async json() { return { error: 'bad stream request' } } }
    }
    return { ok: true, status: 200, body }
  }
  const { ui } = await loadClient({ fetch })
  assert.equal(ui.UI_SEARCH_STREAM_URL, '/session-utils/api/search/stream')
  assert.equal(typeof ui.apiStream, 'function')
  const frames = []
  const pending = ui.apiStream(ui.UI_SEARCH_STREAM_URL, { pattern: 'x' }, {
    onFrame: (frame) => frames.push(frame),
    signal: new AbortController().signal
  })
  await flush()
  streamController.enqueue(encoder.encode('event: start\ndata: {"totalSessions":2}\n\nevent: session\ndata: {"sessionId":"s-1","index":0,"count":1,"matches":[]}\n\nevent: pro'))
  await flush()
  streamController.enqueue(encoder.encode('gress\ndata: {"completedSessions":1,"totalSessions":2,"foundMatches":1,"matchedSessions":1,"elapsedMs":3}\n\nevent: done\ndata: {"result":{"ok":true,"total":1,"returned":1,"sessions":[]}}\n\n'))
  streamController.close()
  const result = await pending
  assert.deepEqual(plain(result), { ok: true, total: 1, returned: 1, sessions: [] })
  assert.deepEqual(plain(frames.map((frame) => frame.type)), ['start', 'session', 'progress', 'done'])
  assert.equal(frames[1].sessionId, 's-1')
  const apiCall = calls.find((call) => call.url === '/session-utils/api/search/stream')
  assert.ok(apiCall)
  assert.equal(apiCall.init.method, 'POST')
  assert.equal(apiCall.init.headers['x-dsh-session-utils'], 'stream-token')
  assert.equal(apiCall.init.body, JSON.stringify({ pattern: 'x' }))
  assert.ok(apiCall.init.signal !== undefined)

  body = makeBody()
  const errorFrames = []
  const failing = ui.apiStream(ui.UI_SEARCH_STREAM_URL, { pattern: 'y' }, { onFrame: (frame) => errorFrames.push(frame) })
  await flush()
  streamController.enqueue(encoder.encode('event: start\ndata: {"totalSessions":1}\n\nevent: error\ndata: {"error":"boom"}\n\n'))
  streamController.close()
  await assert.rejects(() => failing, /boom/)
  assert.deepEqual(plain(errorFrames.map((frame) => frame.type)), ['start', 'error'])

  body = makeBody()
  const truncated = ui.apiStream(ui.UI_SEARCH_STREAM_URL, { pattern: 'z' })
  await flush()
  streamController.enqueue(encoder.encode('event: start\ndata: {"totalSessions":1}\n\n'))
  streamController.close()
  await assert.rejects(() => truncated, /ended before completion/)

  mode = 'http-error'
  await assert.rejects(() => ui.apiStream(ui.UI_SEARCH_STREAM_URL, { pattern: 'bad' }), /bad stream request/)
})


test('createPanelActions prechecks installation directories and retries only with explicit acceptance', async () => {
  const { ui } = await loadClient()
  const calls = []
  const snapshot = { items: [{ workspaceId: 'ws-old', title: 'Old', path: '/install/old' }] }
  const workspaces = {
    list: { getSnapshot: () => snapshot },
    async insideInstallationDirectory(path) {
      calls.push(['inside', path])
      return path === '/install/new' || path === '/install/old'
    },
    async create(input) {
      calls.push(['create', input])
      if (input.path === '/install/reject' && input.acceptInstallationDirectory !== true) {
        throw Object.assign(new Error('workspace create failed: workspace/installation-directory'), {
          rpcError: {
            code: 'workspace/installation-directory',
            message: '"/install/reject" is inside the installation directory, which an application update replaces',
            details: { path: '/install/reject' }
          }
        })
      }
      if (input.path === '/install/new' || input.path === '/install/reject') {
        const name = input.path.split('/').pop()
        const created = { workspaceId: 'ws-' + name, title: name, path: input.path }
        snapshot.items = [created, ...snapshot.items]
        return created
      }
      return snapshot.items.find((row) => row.path === input.path) ?? snapshot.items[0]
    },
    async rename(id, title) {
      calls.push(['rename', id, title])
      const found = snapshot.items.find((row) => row.workspaceId === id)
      if (found !== undefined) found.title = title
      return { workspaceId: id, title, path: found?.path ?? '/install/new' }
    }
  }
  const actions = ui.createPanelActions(workspaces, () => true, async () => ({ ok: true }))

  // Both the official WorkspaceCreateError shape and the preflight error shape carry code + details.path.
  const rpcInfo = ui.uiInstallationDirectoryError({
    rpcError: { code: 'workspace/installation-directory', message: 'risk', details: { path: '/install/x' } }
  })
  assert.equal(rpcInfo.code, 'workspace/installation-directory')
  assert.equal(rpcInfo.path, '/install/x')
  assert.equal(rpcInfo.message, 'risk')
  const directInfo = ui.uiInstallationDirectoryError({
    code: 'workspace/installation-directory', message: 'precheck', details: { path: '/install/y' }
  })
  assert.equal(directInfo.path, '/install/y')
  assert.equal(ui.uiInstallationDirectoryError({ rpcError: { code: 'workspace/invalid-path', message: 'other' } }), null)
  assert.equal(ui.uiInstallationDirectoryError(new Error('plain')), null)
  assert.equal(ui.uiInstallationDirectoryError(null), null)

  // New Host feature-detect: insideInstallationDirectory answers before workspaces.create is called.
  await assert.rejects(
    () => actions.createWorkspace({ path: '  /install/new  ', title: '  New Title  ' }),
    (failure) => {
      const info = ui.uiInstallationDirectoryError(failure)
      assert.ok(info)
      assert.equal(info.code, 'workspace/installation-directory')
      assert.equal(info.path, '/install/new')
      return true
    }
  )
  assert.deepEqual(plain(calls), [['inside', '/install/new']], 'precheck refuses without calling workspaces.create')

  // Acceptance skips the precheck, creates with the controller flag, and still applies the title only to a new workspace.
  const accepted = await actions.createWorkspace({ path: '  /install/new  ', title: '  New Title  ', acceptInstallationDirectory: true })
  assert.equal(accepted.created, true)
  assert.equal(accepted.titleApplied, true)
  assert.equal(accepted.workspace.title, 'New Title')
  assert.deepEqual(plain(calls.slice(1)), [
    ['create', { path: '/install/new', acceptInstallationDirectory: true }],
    ['rename', 'ws-new', 'New Title']
  ])

  // Already registered folders inside the installation directory skip the precheck and are never renamed.
  const existing = await actions.createWorkspace({ path: '/install/old', title: 'Should not rename' })
  assert.equal(existing.created, false)
  assert.equal(existing.titleApplied, false)
  assert.deepEqual(plain(calls.at(-1)), ['create', { path: '/install/old' }])
  assert.equal(calls.filter((call) => call[0] === 'rename').length, 1)
  assert.equal(calls.some((call) => call[0] === 'inside' && call[1] === '/install/old'), false, 'known folders do not trigger the precheck')

  // A Host refusal for a path not answered by the precheck surfaces the official rpcError code and is retried with acceptance.
  await assert.rejects(
    () => actions.createWorkspace({ path: '/install/reject' }),
    (failure) => ui.uiInstallationDirectoryError(failure)?.path === '/install/reject'
  )
  assert.deepEqual(plain(calls.slice(-2)), [
    ['inside', '/install/reject'],
    ['create', { path: '/install/reject' }]
  ])
  const retried = await actions.createWorkspace({ path: '/install/reject', acceptInstallationDirectory: true })
  assert.equal(retried.created, true)
  assert.deepEqual(
    plain(calls.filter((call) => call[0] === 'create' && call[1].path === '/install/reject').map((call) => call[1])),
    [{ path: '/install/reject' }, { path: '/install/reject', acceptInstallationDirectory: true }]
  )

  // Old Host without insideInstallationDirectory falls back to the plain create request.
  const legacyCalls = []
  const legacyActions = ui.createPanelActions({
    list: { getSnapshot: () => ({ items: [] }) },
    async create(input) {
      legacyCalls.push(['create', input])
      return { workspaceId: 'ws-legacy', title: 'Legacy', path: input.path }
    }
  }, () => true, async () => ({ ok: true }))
  const legacy = await legacyActions.createWorkspace({ path: '/plain' })
  assert.equal(legacy.created, true)
  assert.deepEqual(plain(legacyCalls), [['create', { path: '/plain' }]], 'missing feature keeps the old request shape')
})

test('WorkspacesView warns on installation-directory rejection and retries only after confirmation', async () => {
  const { ui, reactRuntime } = await loadClient()
  const calls = []
  const installationError = () => Object.assign(new Error('workspace create failed: workspace/installation-directory'), {
    rpcError: {
      code: 'workspace/installation-directory',
      message: '"/install/app" is inside the installation directory, which an application update replaces',
      details: { path: '/install/app' }
    }
  })
  const actions = {
    async createWorkspace(input) {
      calls.push(plain(input))
      if (input.acceptInstallationDirectory !== true) throw installationError()
      return { created: true, titleApplied: true, workspace: { workspaceId: 'ws-new', title: 'Risk Title', path: input.path } }
    }
  }
  const snapshot = { items: [{ workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: [] }], archivedSessionIds: [], state: 'ready', error: null }
  const instance = mount(ui.WorkspacesView, { t: undefined, snapshot, actions, canCreate: true, useWorkspaceAccess: () => true, onNotice: () => {} }, reactRuntime)
  let tree = instance.rerender()
  let inputs = all(tree, (node) => node.type === 'input')
  inputs[0].props.onChange({ target: { value: '  /install/app  ' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'input')[1].props.onChange({ target: { value: '  Risk Title  ' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()

  assert.deepEqual(plain(calls), [{ path: '/install/app', title: '  Risk Title  ' }], 'the first attempt sends no acceptance flag')
  let confirmCard = all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true')[0]
  assert.ok(confirmCard, 'installation-directory warning is shown')
  const warning = textOf(confirmCard)
  assert.match(warning, /安装目录内/)
  assert.match(warning, /应用更新会整体替换该目录/)
  assert.match(warning, /\/install\/app/)
  assert.match(warning, /仍要添加/)
  assert.equal(textOf(tree).includes('已添加工作区'), false, 'no workspace is reported before confirmation')

  // Cancel dismisses the warning without retrying.
  const cancelButton = all(confirmCard, (node) => node.type === 'button' && textOf(node).trim() === '取消')[0]
  assert.ok(cancelButton)
  cancelButton.props.onClick()
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true').length, 0)
  assert.equal(calls.length, 1)

  // Resubmitting and confirming retries with acceptInstallationDirectory: true.
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  confirmCard = all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true')[0]
  const confirmButton = all(confirmCard, (node) => node.type === 'button' && textOf(node).trim() === '仍要添加')[0]
  assert.ok(confirmButton)
  confirmButton.props.onClick()
  await flush()
  tree = instance.rerender()
  assert.deepEqual(plain(calls), [
    { path: '/install/app', title: '  Risk Title  ' },
    { path: '/install/app', title: '  Risk Title  ' },
    { path: '/install/app', title: '  Risk Title  ', acceptInstallationDirectory: true }
  ])
  assert.match(textOf(tree), /已添加工作区「Risk Title」。/)
  assert.equal(all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true').length, 0)
  inputs = all(tree, (node) => node.type === 'input')
  assert.equal(inputs[0].props.value, '', 'path clears after the accepted create')
  assert.equal(inputs[1].props.value, '', 'title clears after the accepted create')

  // Editing the path dismisses a stale warning without creating anything.
  calls.length = 0
  inputs[0].props.onChange({ target: { value: '/install/app' } })
  tree = instance.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flush()
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true').length, 1)
  assert.equal(calls.length, 1)
  all(tree, (node) => node.type === 'input')[0].props.onChange({ target: { value: '/install/other' } })
  tree = instance.rerender()
  assert.equal(all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true').length, 0, 'editing the path clears the warning')
  assert.equal(calls.length, 1)
  instance.unmount()

  // Tool approval happens first; the installation warning appears only after the approval-gated attempt runs.
  const gatedCalls = []
  const gatedActions = {
    async createWorkspace(input) {
      gatedCalls.push(plain(input))
      if (input.acceptInstallationDirectory !== true) throw installationError()
      return { created: true, titleApplied: false, workspace: { workspaceId: 'ws-gated', title: 'app', path: input.path } }
    }
  }
  const capabilities = { ok: true, features: { 'panel.workspace.create': { available: true, approval: true, tool: 'workspace_create' } } }
  const gated = mount(ui.WorkspacesView, {
    t: undefined, snapshot, actions: gatedActions, canCreate: true, useWorkspaceAccess: () => true, onNotice: () => {}, capabilities
  }, reactRuntime)
  tree = gated.rerender()
  all(tree, (node) => node.type === 'input')[0].props.onChange({ target: { value: '/install/app' } })
  tree = gated.rerender()
  all(tree, (node) => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  tree = gated.rerender()
  assert.equal(gatedCalls.length, 0, 'the first submit asks for tool approval')
  let prompt = all(tree, (node) => node.type === ui.UiApprovalPrompt && node.props.feature === 'panel.workspace.create')[0]
  assert.ok(prompt)
  prompt.props.onConfirm()
  await flush()
  tree = gated.rerender()
  assert.equal(gatedCalls.length, 1, 'the approved attempt reaches the Host and is refused')
  const gatedCard = all(tree, (node) => node.props?.['data-su-installation-confirm'] === 'true')[0]
  assert.ok(gatedCard, 'the risk warning follows the tool-approval confirmation')
  const gatedConfirm = all(gatedCard, (node) => node.type === 'button' && textOf(node).trim() === '仍要添加')[0]
  gatedConfirm.props.onClick()
  await flush()
  tree = gated.rerender()
  assert.equal(gatedCalls.length, 2)
  assert.equal(gatedCalls[1].acceptInstallationDirectory, true)
  gated.unmount()
})
