/**
 * Contract tests for the Session Utils tools.
 *
 * These drive the Host half with in-memory fakes: no Harness, no database, no
 * profile. They pin the observable contract — which service call each tool
 * makes, what it writes, and the workspace / self / running boundaries.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

// Keep the settings file out of the real profile while tests run.
process.env.DSH_PROFILE_DIR = mkdtempSync(join(tmpdir(), 'dsh-session-utils-test-'))

import { apply, inject, name } from '../host.js'
import { awaitBackgroundIndexBuilds, indexFilePath, readIndexFile } from '../search-index.js'
import { CONCEPT_SKILLS, INITIAL_PROMPT, conceptSkillIndex } from '../concepts.js'
import { PROVIDER_OPERATIONS } from '../providers.js'

const TEST_WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), 'dsh-session-utils-workspace-'))
const CALLER_CWD = join(TEST_WORKSPACE_ROOT, 'demo')
const OTHER_CWD = join(TEST_WORKSPACE_ROOT, 'other')
const FRESH_CWD = join(TEST_WORKSPACE_ROOT, 'fresh')
for (const directory of [CALLER_CWD, OTHER_CWD, FRESH_CWD]) mkdirSync(directory, { recursive: true })
const SELF_ID = 'session-self'

/** Two completed turns; enough for move's re-home cut. */
function sampleEvents(id = 'session-source') {
  return [
    { type: 'user/message', seq: 0, time: 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } },
    { type: 'assistant/message', seq: 2, time: 1002, data: { message: { content: [{ type: 'text', text: 'hello' }] } } },
    { type: 'turn/end', seq: 3, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 4, time: 1004, data: { title: `${id} title` } }
  ]
}

/**
 * Build one plugin context and its fakes.
 *
 * @param {object} [options] - scenario overrides.
 */
function harness(options = {}) {
  // Isolate the persisted settings file per harness so tests never inherit a
  // previous test's tool enable/approval toggles.
  rmSync(join(process.env.DSH_PROFILE_DIR, 'session-utils.json'), { force: true })
  const config = { wakeGraceMs: 0, ...(options.config ?? {}) }
  const webRoutes = new Map()
  const waitProviders = new Map()
  const waitControl = options.waitControl === undefined ? undefined : {
    active: options.waitControl.active ?? (() => []),
    cancel: options.waitControl.cancel ?? (() => 0),
    register(provider) {
      waitProviders.set(provider.kind, provider)
      return () => waitProviders.delete(provider.kind)
    }
  }
  const state = {
    calls: [],
    compactNow: options.compactNow,
    persisted: [],
    modelSelections: new Map(),
    archived: new Set(options.archived ?? []),
    pinned: [...(options.pinned ?? [])],
    summaries: new Map(),
    agents: new Map(),
    live: new Map(),
    inspected: new Map(),
    titles: new Map(),
    listeners: new Map(),
    effects: [],
    pushed: [],
    delivered: [],
    subagentsSent: [],
    activations: [],
    registeredSkills: new Map(),
    mode: options.mode,
    approvalOutcome: 'allowed-once',
    approvalOverride: undefined,
    modelSelection: undefined,
    agentPreset: 'standard',
    eventsPage: undefined,
    passiveState: undefined,
    projectionsValue: undefined,
    attachmentValue: undefined,
    defaultSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
    providers: [{ id: 'deepseek-official' }, { id: 'other-provider' }],
    services: {
      compaction: {
        async compactNow(agent, signal) {
          state.calls.push({ kind: 'compactNow', id: agent?.id, sessionId: agent?.session?.id, signal })
          if (typeof state.compactNow === 'function') return state.compactNow(agent, signal)
          return null
        }
      },
      skills: {
        register(skill) {
          state.registeredSkills.set(skill.name, skill)
          return () => {
            if (state.registeredSkills.get(skill.name) === skill) state.registeredSkills.delete(skill.name)
          }
        }
      },
      subagents: {
        sendMessage(sender, targetId, content) {
          state.subagentsSent.push({ senderId: sender?.id, targetId, content })
          return 'message-sub-1'
        },
        async listDescendants(rootId) {
          return (options.subagentRows ?? []).filter((row) => row.parentId === rootId)
        },
        async startActivation(spec) {
          state.activations.push({ spec })
          return { childId: 'session-sub-new', name: 'agent-1', messageId: 'message-sub-1' }
        },
        rootOf(agent) {
          let id = agent?.session?.id ?? agent?.id
          let header = agent?.session?.header ?? state.inspected.get(id)?.meta
          const seen = new Set()
          while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && !seen.has(id)) {
            seen.add(id)
            id = header.parentSession
            header = state.inspected.get(id)?.meta ?? state.agents.get(id)?.session?.header
          }
          return state.agents.get(id) ?? { id }
        },
        namesOf(agent) {
          const id = agent?.session?.id ?? agent?.id
          const root = this.rootOf(agent)
          if (root.id === id) return { self: 'lead' }
          const header = agent?.session?.header ?? state.inspected.get(id)?.meta
          const parentId = header?.parentSession
          if (typeof parentId !== 'string') return { self: 'lead' }
          const rows = options.subagentRows ?? []
          const addressOf = (sessionId) => {
            const row = rows.find((entry) => entry?.kind === 'child' && entry.id === sessionId)
            const path = normalizeAgentPath(row?.path)
            return typeof path === 'string' && path.length > 0 ? path : sessionId
          }
          return { self: addressOf(id), parent: parentId === root.id ? 'lead' : addressOf(parentId) }
        },
        async resolveName(caller, name) {
          const root = this.rootOf(caller)
          if (name === 'lead') return root.id
          const rows = options.subagentRows ?? []
          const inTree = (row) => {
            let current = row.parentId
            for (let guard = 0; typeof current === 'string' && guard < 32; guard += 1) {
              if (current === root.id) return true
              const meta = state.inspected.get(current)?.meta
              current = meta?.origin === 'subagent' ? meta.parentSession : undefined
            }
            return false
          }
          const found = rows.find((row) => row?.kind === 'child' &&
            normalizeAgentPath(row.path) === name && inTree(row))
          if (found !== undefined) return found.id
          if (name.includes('/')) {
            throw new Error(`agent name ${JSON.stringify(name)} was not found in this subagent tree; use list_agents to see the names`)
          }
          return name
        }
      },
      ...(options.sleepControl === undefined ? {} : { sleepControl: options.sleepControl }),
      ...(waitControl === undefined ? {} : { waitControl }),
      typertGateway: {
        pendingRemoteEvents: new Map(),
        settleRemoteEvent(pending, outcome) {
          this.pendingRemoteEvents.delete(pending.id)
          if (typeof pending.settle === 'function') pending.settle(outcome)
        }
      }
    }
  }

  // The default fixture models the DSH 0.4 workspace/environment API: a record
  // owns a default environment and has neither path nor status().
  const workspaceShape = options.workspaceShape ?? 'environment'
  const environments = new Map()

  /** Build one fake workspace for the selected Host shape. */
  function makeWorkspace(id, title, directory, sessionIds = []) {
    const workspace = {
      id,
      title,
      sessionIds: [...sessionIds],
      async setTitle(next) {
        this.title = next
      },
      async attachSession(sessionId) {
        state.calls.push({ kind: 'attach', workspace: this.id, id: sessionId })
        const ownedBy = workspaces.find((candidate) => candidate.id !== this.id && candidate.sessionIds.includes(sessionId))
        if (ownedBy !== undefined) throw new Error(`Session ${sessionId} is already accounted by workspace ${ownedBy.id}.`)
        if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId)
      },
      async detachSession(sessionId) {
        state.calls.push({ kind: 'detach', workspace: this.id, id: sessionId })
        this.sessionIds = this.sessionIds.filter((entry) => entry !== sessionId)
      },
      async insertSessionBefore(sessionId, beforeSessionId) {
        state.calls.push({ kind: 'insertSessionBefore', workspace: this.id, id: sessionId, beforeId: beforeSessionId })
        if (!this.sessionIds.includes(sessionId)) throw new Error('session is not accounted')
        if (beforeSessionId !== undefined && !this.sessionIds.includes(beforeSessionId)) throw new Error('anchor is not accounted')
        const without = this.sessionIds.filter((entry) => entry !== sessionId)
        const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId)
        without.splice(at, 0, sessionId)
        this.sessionIds = without
      }
    }
    if (workspaceShape === 'legacy') {
      workspace.path = directory
      workspace.status = async () => existsSync(directory) ? 'ok' : 'missing-dir'
      return workspace
    }
    const environmentId = `env-${id}`
    workspace.defaultEnvironmentId = environmentId
    environments.set(environmentId, {
      id: environmentId,
      resources: [{ kind: 'dir', path: directory }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    })
    return workspace
  }

  const workspaces = options.workspaces ?? [
    makeWorkspace('ws-demo', 'Demo', CALLER_CWD, ['session-source', SELF_ID]),
    makeWorkspace('ws-other', 'Other', OTHER_CWD)
  ]

  /**
   * A fake live Agent that records plugin-pushed messages.
   *
   * @param {string} id - Session id.
   * @param {'idle' | 'running'} [status] - reported status.
   */
  function agentFor(id, status = 'idle') {
    const agent = {
      id,
      status,
      cancel(cause, options) {
        state.calls.push({ kind: 'agentCancel', id, cause, options })
        agent.status = 'idle'
        const listener = state.listeners.get('api-session/status')
        if (listener !== undefined) listener(id, false)
      },
      model: {
        current() {
          const chosen = state.modelSelections.get(id)
          return chosen === undefined ? undefined : { ...chosen }
        },
        select(selection) {
          const previous = state.modelSelections.get(id)
          const next = { ...selection }
          state.modelSelections.set(id, next)
          state.calls.push({
            kind: 'modelSelect',
            id,
            selection: next,
            ...(previous === undefined ? {} : { previous: { ...previous } })
          })
        }
      },
      followup(message) {
        state.delivered.push({ id, mode: 'queue', message })
      },
      steer(message) {
        state.delivered.push({ id, mode: 'steer', message })
      },
      session: { id, header: state.inspected.get(id)?.meta ?? { cwd: CALLER_CWD } },
      async runMaintenance(task) {
        return task(new AbortController().signal)
      }
    }
    return agent
  }

  const tools = new Map()
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      }
    },
    on(event, listener) {
      state.listeners.set(event, listener)
      return () => state.listeners.delete(event)
    },
    get(name) {
      return state.services[name]
    },
    provide(name, value) {
      state.services[name] = value
      return value
    },
    inject(deps, callback) {
      if (options.skipInject === true) return () => {}
      if (!deps.every((dep) => state.services[dep] !== undefined)) return () => {}
      const child = Object.create(ctx)
      for (const dep of deps) child[dep] = state.services[dep]
      const dispose = callback(child)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') state.effects.push(dispose)
      return () => {}
    },
    sessions: {
      get(id) {
        return state.live.get(id)
      }
    },
    agents: {
      get(id) {
        return state.agents.get(id)
      }
    },
    workingDirectory: {
      get(session) {
        return session.header?.cwd
      }
    },
    sessionController: {
      async list() {
        return { items: [...state.summaries.values()] }
      },
      async projections(request) {
        state.calls.push({ kind: 'projections', request })
        if (typeof state.projectionsValue === 'function') return state.projectionsValue(request)
        if (state.projectionsValue !== undefined) return state.projectionsValue
        const title = state.titles.get(request.sessionId)
        return { values: title === undefined ? {} : { title } }
      },
      async prompt(request) {
        state.calls.push({ kind: 'prompt', request })
        return { accepted: true }
      },
      async resolveAgent(sessionId) {
        state.calls.push({ kind: 'resolveAgent', sessionId })
        const known = state.live.has(sessionId) || state.inspected.has(sessionId)
        if (!known) return { error: { message: `session "${sessionId}" not found` } }
        return { agent: agentFor(sessionId) }
      },
      async fork(request) {
        state.calls.push({ kind: 'fork', request })
        return { sessionId: 'session-forked' }
      },
      async create(request) {
        state.calls.push({ kind: 'create', request })
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : 'session-new'
        if (!state.live.has(sessionId)) {
          state.live.set(sessionId, {
            id: sessionId,
            seq: 0,
            appended: [],
            append(type, data) {
              this.appended.push({ type, data })
            }
          })
        }
        return { sessionId }
      },
      async selectModel(request) {
        state.calls.push({ kind: 'selectModel', request })
        return { selected: request }
      },
      async cancel(request) {
        state.calls.push({ kind: 'cancel', request })
        return { accepted: true }
      },
      async events(request, signal) {
        state.calls.push({ kind: 'events', request, signal })
        if (typeof state.eventsPage === 'function') return state.eventsPage(request, signal)
        if (state.eventsPage !== undefined) return state.eventsPage
        return {
          records: [{ type: 'event', event: { type: 'user/message', seq: 0, time: 1000, data: { content: [{ type: 'text', text: 'history fixture' }] } } }],
          hasMore: false,
          cursor: 4
        }
      },
      async state(request, signal) {
        state.calls.push({ kind: 'state', request, signal })
        if (typeof state.passiveState === 'function') return state.passiveState(request, signal)
        if (state.passiveState !== undefined) return state.passiveState
        return { cursor: 4, active: false, running: false, queue: [], pendingInput: [] }
      },
      async updateQueue(request) {
        state.calls.push({ kind: 'updateQueue', request })
        return { accepted: true }
      },
      async resumeQueue(request) {
        state.calls.push({ kind: 'resumeQueue', request })
        return { accepted: true }
      },
      async attachment(request) {
        state.calls.push({ kind: 'attachment', request })
        if (typeof state.attachmentValue === 'function') return state.attachmentValue(request)
        if (state.attachmentValue !== undefined) return state.attachmentValue
        return { attachment: request.attachment, data: Buffer.from('image-bytes').toString('base64') }
      },
      async rename(request) {
        state.calls.push({ kind: 'rename', request })
        state.titles.set(request.sessionId, request.title)
        return { title: request.title, seq: 1 }
      }
    },
    sessionProjections: {
      stateOf(session, key) {
        if (session === undefined) throw new Error('sessionProjections.stateOf requires a Session')
        if (key === 'modelSelection') return state.modelSelection
        if (key === 'agentPreset') return state.agentPreset
        return undefined
      }
    },
    llm: {
      listProviders() {
        return state.providers
      },
      async isModelInCatalog(provider, model) {
        state.calls.push({ kind: 'isModelInCatalog', provider, model })
        if (typeof options.isModelInCatalog === 'function') return options.isModelInCatalog(provider, model)
        if (options.isModelInCatalog !== undefined) return options.isModelInCatalog
        return state.providers.some((entry) => entry.id === provider)
      },
      resolveModelInfo(provider, model) {
        if (options.modelInfo !== undefined) {
          return Promise.resolve(typeof options.modelInfo === 'function' ? options.modelInfo(provider, model) : options.modelInfo)
        }
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off' },
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max', description: 'Hardest tasks.' }
            ],
            defaultEffort: 'high'
          }
        })
      },
      async resolveCallConfig(config) {
        state.calls.push({ kind: 'resolveCallConfig', config })
        return config
      },
      async listModels(provider) {
        state.calls.push({ kind: 'listModels', provider })
        if (typeof options.listModels === 'function') return options.listModels(provider)
        return (options.models ?? []).filter((model) => model.provider === provider)
      }
    },
    agentDefaultModel: {
      currentSelection() {
        return state.defaultSelection
      }
    },
    sessionPersistence: {
      async create(header, createOptions) {
        const handle = {
          header,
          options: createOptions,
          events: [],
          async append(batch) {
            handle.events.push(...batch)
          },
          async flush() {},
          async close() {}
        }
        state.persisted.push(handle)
        return handle
      },
      async stat(id) {
        const value = state.inspected.get(id)
        if (value === undefined) return undefined
        return {
          header: value.meta,
          formatStatus: 'current',
          revision: 'rev',
          eventCount: value.events.length
        }
      },
      capabilities() {
        return { delete: options.deleteSupported !== false }
      },
      async open(id) {
        const value = state.inspected.get(id)
        if (value === undefined) throw new Error(`session "${id}" not found`)
        return {
          id,
          header: value.meta,
          inheritedEventCount: value.inheritedEventCount ?? 0,
          async read() {
            return { eventState: 'detached', events: value.events }
          },
          async close() {}
        }
      }
    },
    workspaceRegistry: {
      list() {
        return workspaces
      },
      get(id) {
        return workspaces.find((workspace) => workspace.id === id)
      },
      get archivedSessionIds() {
        return [...state.archived]
      },
      get pinnedSessionIds() {
        return [...state.pinned]
      },
      resolveBySession(sessionId) {
        return workspaces.find((workspace) => workspace.sessionIds.includes(sessionId))
      },
      async findByMainDirectory(path) {
        const wanted = String(path).replace(/[\\/]+$/, '').toLowerCase()
        return workspaces.filter((workspace) => {
          const directory = workspace.defaultEnvironmentId === undefined
            ? workspace.path
            : environments.get(workspace.defaultEnvironmentId)?.resources[0]?.path
          return typeof directory === 'string' && directory.replace(/[\\/]+$/, '').toLowerCase() === wanted
        })
      },
      ...(workspaceShape === 'legacy' ? {} : {
        environments: {
          mainDirectory(id) {
            const environment = environments.get(id)
            if (environment === undefined) throw new Error(`Environment ${id} not found`)
            return environment.resources[0].path
          },
          get(id) {
            return environments.get(id)
          },
          require(id) {
            const environment = environments.get(id)
            if (environment === undefined) throw new Error(`Environment ${id} not found`)
            return environment
          },
          async unavailable(resources) {
            return resources.filter((resource) => {
              try {
                return !statSync(resource.path).isDirectory()
              } catch {
                return true
              }
            })
          },
          async setResources(id, resources) {
            state.calls.push({ kind: 'setResources', id, resources })
            const environment = environments.get(id)
            if (environment === undefined) throw new Error(`Environment ${id} not found`)
            if (!Array.isArray(resources) || resources.length === 0) throw new Error('environment resources must not be empty')
            const existing = new Set(environment.resources.map((resource) => resource.path))
            const seen = new Set()
            for (const resource of resources) {
              if (seen.has(resource.path)) throw new Error('duplicate environment resource')
              seen.add(resource.path)
              if (!existing.has(resource.path)) {
                let ok = false
                try { ok = statSync(resource.path).isDirectory() } catch { ok = false }
                if (!ok) throw new Error(`environment resource ${resource.path} is not an existing directory`)
              }
            }
            environment.resources = resources.map((resource) => ({ kind: 'dir', path: resource.path }))
            environment.updatedAt = '2026-01-02T00:00:00.000Z'
            return environment
          }
        }
      }),
      async resolveByPath(path) {
        return workspaces.find((workspace) => {
          const directory = workspace.defaultEnvironmentId === undefined
            ? workspace.path
            : environments.get(workspace.defaultEnvironmentId)?.resources[0].path
          return typeof directory === 'string' && directory.toLowerCase() === String(path).toLowerCase()
        })
      },
      async create(path, title) {
        state.calls.push({ kind: 'workspaceCreate', path, title })
        const existing = await this.resolveByPath(path)
        if (existing !== undefined) return existing
        const workspace = makeWorkspace(
          'ws-new',
          title ?? String(path).split(/[\\/]/).filter(Boolean).at(-1) ?? 'New',
          path
        )
        workspaces.unshift(workspace)
        return workspace
      },
      async delete(id) {
        state.calls.push({ kind: 'workspaceDelete', id })
        const index = workspaces.findIndex((workspace) => workspace.id === id)
        if (index === -1) return false
        const [removed] = workspaces.splice(index, 1)
        if (removed?.defaultEnvironmentId !== undefined) environments.delete(removed.defaultEnvironmentId)
        return true
      },
      async insertBefore(id, beforeId) {
        state.calls.push({ kind: 'workspaceMove', id, beforeId })
        const order = workspaces.map((workspace) => workspace.id)
        if (!order.includes(id) || (beforeId !== undefined && !order.includes(beforeId))) {
          throw new Error('invalid workspace order')
        }
        if (beforeId === id) return order
        const moved = workspaces.find((workspace) => workspace.id === id)
        const without = workspaces.filter((workspace) => workspace.id !== id)
        const at = beforeId === undefined ? without.length : without.findIndex((workspace) => workspace.id === beforeId)
        without.splice(at, 0, moved)
        workspaces.splice(0, workspaces.length, ...without)
        return workspaces.map((workspace) => workspace.id)
      },
      async archiveSession(id, archiveOptions) {
        state.calls.push({ kind: 'archive', id, options: archiveOptions ?? {} })
        if (archiveOptions?.stopActivity !== true) {
          const activity = options.archiveActive?.[id]
          if (activity !== undefined) {
            const error = new Error('active')
            error.name = 'WorkspaceActiveSessionError'
            error.sessionId = id
            error.activity = activity
            throw error
          }
        }
        state.archived.add(id)
        state.pinned = state.pinned.filter((entry) => entry !== id)
      },
      async unarchiveSession(id) {
        state.calls.push({ kind: 'unarchive', id })
        state.archived.delete(id)
      },
      async pinSession(id) {
        state.calls.push({ kind: 'pin', id })
        if (state.archived.has(id)) {
          const error = new Error('cannot pin an archived session')
          error.name = 'WorkspaceArchivedSessionPinError'
          throw error
        }
        if (!state.pinned.includes(id)) state.pinned = [id, ...state.pinned]
      },
      async unpinSession(id) {
        state.calls.push({ kind: 'unpin', id })
        state.pinned = state.pinned.filter((entry) => entry !== id)
      },
      async archiveAllSessions(workspaceId) {
        state.calls.push({ kind: 'archiveAll', workspaceId })
        if (options.archiveAllActive !== undefined) {
          const error = new Error('active sessions')
          error.name = 'WorkspaceActiveSessionsError'
          error.workspaceId = workspaceId
          error.sessions = options.archiveAllActive
          throw error
        }
        const workspace = workspaces.find((entry) => entry.id === workspaceId)
        if (workspace === undefined) return undefined
        const candidates = workspace.sessionIds.filter((id) => !state.archived.has(id))
        for (const id of candidates) state.archived.add(id)
        state.pinned = state.pinned.filter((id) => !candidates.includes(id))
        return candidates
      },
      ...(options.withoutDeleteSession === true ? {} : {
        async deleteSession(id) {
          state.calls.push({ kind: 'deleteSession', id })
          if (typeof options.deleteSession === 'function') return options.deleteSession(id, { state, workspaces })
          const removed = options.deleteResult ?? [id]
          for (const member of removed) {
            state.inspected.delete(member)
            state.summaries.delete(member)
            state.live.delete(member)
            state.archived.delete(member)
            state.pinned = state.pinned.filter((entry) => entry !== member)
            for (const workspace of workspaces) {
              workspace.sessionIds = workspace.sessionIds.filter((entry) => entry !== member)
            }
          }
          return removed
        }
      })
    },
    approval: {
      async request(request) {
        state.calls.push({ kind: 'approval', request })
        return state.approvalOutcome
      },
      overrideOf(session) {
        if (session === undefined) throw new Error('approval.overrideOf requires a Session')
        return state.approvalOverride
      }
    },
    sandboxPolicy: {
      defaultMode: 'danger-full-access',
      overrideOf() {
        return state.mode
      }
    }
  }
  if (options.webServer === true) {
    state.services.webServer = {
      getOrigin() {
        return 'http://127.0.0.1:5474'
      },
      register(route) {
        webRoutes.set(route.path, route)
        return () => {
          if (webRoutes.get(route.path) === route) webRoutes.delete(route.path)
        }
      }
    }
  }

  /** DSH agent names omit the root's `lead` prefix in catalog paths. */
  function normalizeAgentPath(path) {
    return typeof path === 'string' && path.startsWith('lead/') ? path.slice(5) : path
  }

  // The caller itself is a live Agent unless a test overrides its status.
  if (!state.agents.has(SELF_ID)) state.agents.set(SELF_ID, agentFor(SELF_ID))
  if (options.dshSsh !== undefined) state.services.dshSsh = options.dshSsh
  if (options.withoutSkills === true) delete state.services.skills
  if (options.compaction === false) delete state.services.compaction

  apply(ctx, config)

  const exec = {
    agent: { id: SELF_ID, session: { id: SELF_ID, header: { cwd: CALLER_CWD } } },
    callId: 'call-1',
    signal: new AbortController().signal
  }

  /** Register one inspected Session's header and log. */
  function addSession(id, overrides = {}) {
    const events = overrides.events ?? sampleEvents(id)
    const meta = {
      version: 4,
      id,
      createdAt: 900,
      cwd: CALLER_CWD,
      isSeeded: false,
      agentPreset: 'standard',
      ...(overrides.meta ?? {})
    }
    state.inspected.set(id, { meta, events, inheritedEventCount: 0 })
    state.summaries.set(id, {
      sessionId: id,
      running: false,
      blank: false,
      cwd: meta.cwd,
      updatedAt: 1000,
      projections: { values: {} },
      ...(meta.origin === undefined ? {} : { origin: meta.origin }),
      ...(overrides.summary ?? {})
    })
    return { meta, events }
  }

  addSession('session-source')

  /** Dispatch one Session event into the plugin's global listener. */
  function setAgentStatus(id, status) {
    const agent = state.agents.get(id) ?? { id }
    agent.status = status
    state.agents.set(id, agent)
    const listener = state.listeners.get('api-session/status')
    if (listener !== undefined) listener(id, status === 'running')
  }

  function emitSession(sessionId, event) {
    const listener = state.listeners.get('session/event')
    if (listener === undefined) throw new Error('no session/event listener registered')
    listener({ id: sessionId }, event)
  }

  return { ctx, tools, exec, state, workspaces, environments, makeWorkspace, webRoutes, addSession, emitSession, setAgentStatus, agentFor, waitProviders }
}

test('plugin identity', () => {
  assert.equal(name, 'session-utils')
  for (const service of ['tools', 'sessions', 'agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'workingDirectory']) {
    assert.ok(inject.includes(service), `inject must include ${service}`)
  }
})

test('session_info returns the caller metadata and event statistics by default', async () => {
  const h = harness()
  h.addSession(SELF_ID)
  const result = await h.tools.get('session_info').execute({ description: 'test' }, h.exec)
  assert.equal(result.sessionId, SELF_ID)
  assert.equal(result.self, true)
  assert.equal(result.readable, true)
  assert.equal(result.stats.events, 5)
  assert.equal(result.stats.turns, 1)
  assert.equal(result.stats.assistantMessages, 1)
  assert.equal(result.stats.userMessages, 1)
  assert.ok(result.eventTypes['session/title'] === 1)
})

test('session_info reports a subagent identity when addressed as parent/child', async () => {
  const h = harness({
    subagentRows: [
      {
        kind: 'child',
        id: 'session-child',
        parentId: 'session-source',
        depth: 1,
        path: 'agent-1',
        name: 'agent-1',
        label: 'bus check',
        mode: 'continuable',
        activity: 'inactive',
        hasChildren: false
      }
    ]
  })
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  const result = await h.tools.get('session_info').execute(
    { description: 'test', session_id: 'session-source/session-child' },
    h.exec
  )
  assert.equal(result.sessionId, 'session-child')
  assert.equal(result.self, false)
  assert.equal(result.parentSessionId, 'session-source')
  assert.equal(result.origin, 'subagent')
  assert.equal(result.subagent.parentId, 'session-source')
  assert.equal(result.subagent.name, 'agent-1')
  assert.equal(result.subagent.depth, 1)
})

test('a subagent calling session_info with no id gets its own data', async () => {
  const h = harness()
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  const childExec = {
    agent: { id: 'session-child', session: { id: 'session-child', header: { cwd: CALLER_CWD, parentSession: 'session-source', origin: 'subagent' } } },
    signal: new AbortController().signal
  }
  const result = await h.tools.get('session_info').execute({ description: 'test' }, childExec)
  assert.equal(result.sessionId, 'session-child')
  assert.equal(result.self, true)
  assert.equal(result.parentSessionId, 'session-source')
})

test('session references accept an optional local: namespace prefix', async () => {
  const h = harness()
  h.addSession('session-source')
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  const bare = await h.tools.get('session_info').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  const namespaced = await h.tools.get('session_info').execute(
    { description: 'test', session_id: 'local:session-source' },
    h.exec
  )
  assert.equal(namespaced.sessionId, 'session-source')
  assert.equal(namespaced.namespace, 'local')
  assert.equal(namespaced.sessionId, bare.sessionId)

  const nested = await h.tools.get('session_info').execute(
    { description: 'test', session_id: 'local:session-source/session-child' },
    h.exec
  )
  assert.equal(nested.sessionId, 'session-child')
  assert.equal(nested.parentSessionId, 'session-source')

  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'remote:session-source' }, h.exec),
    /Unsupported Session namespace "remote"/
  )
})

test('session_list skips archived and subagent sessions and honours active', async () => {
  const h = harness({ archived: ['session-archived'] })
  h.addSession('session-archived')
  h.addSession('session-sub', { meta: { origin: 'subagent', cwd: CALLER_CWD } })
  h.addSession('session-running', { summary: { running: true, updatedAt: 2000 } })
  h.state.titles.set('session-source', 'Source title')

  const list = h.tools.get('session_list')
  const all = await list.execute({ description: 'test',}, h.exec)
  const ids = all.sessions.map((row) => row.sessionId)
  assert.deepEqual(ids, ['session-running', 'session-source'])
  assert.equal(all.sessions[1].title, 'Source title')
  assert.equal(all.sessions[1].workspace, 'Demo')
  assert.equal(all.sessions[1].self, false)

  const running = await list.execute({ description: 'test', active: true }, h.exec)
  assert.deepEqual(running.sessions.map((row) => row.sessionId), ['session-running'])

  const withSubagents = await list.execute({ description: 'test', include_subagents: true }, h.exec)
  assert.ok(withSubagents.sessions.some((row) => row.sessionId === 'session-sub'))

  const other = await list.execute({ description: 'test', workspace: 'Other' }, h.exec)
  assert.deepEqual(other.sessions, [])
})

test('session_search finds matches in the requested bucket', async () => {
  const h = harness()
  const search = h.tools.get('session_search')

  const context = await search.execute({ description: 'test', pattern: 'hello', mode: 'context' }, h.exec)
  assert.equal(context.total, 1)
  assert.equal(context.sessions.length, 1)
  assert.equal(context.sessions[0].sessionId, 'session-source')
  assert.equal(context.sessions[0].count, 1)
  const match = context.sessions[0].matches[0]
  assert.equal(match.type, 'assistant/message')
  assert.equal(match.role, 'assistant')
  assert.equal(match.match, 'hello')

  const title = await search.execute({ description: 'test', pattern: 'source title', mode: 'title' }, h.exec)
  assert.equal(title.total, 1)
  assert.equal(title.sessions[0].matches[0].type, 'session/title')

  const user = await search.execute({ description: 'test', pattern: 'hi', mode: 'user_input' }, h.exec)
  assert.equal(user.total, 1)
  const thinking = await search.execute({ description: 'test', pattern: 'hi', mode: 'thinking' }, h.exec)
  assert.equal(thinking.total, 0)
  assert.deepEqual(thinking.sessions, [])
})

test('session_search treats pattern as literal text by default and regex only when asked', async () => {
  const h = harness()
  h.addSession('session-literal', {
    events: [
      { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'literal x.y match' }] } } },
      { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'regex xzy match' }] } } }
    ]
  })
  const search = h.tools.get('session_search')

  const literal = await search.execute({ description: 'test', pattern: 'x.y', mode: 'context' }, h.exec)
  assert.equal(literal.regex, false)
  assert.equal(literal.total, 1)
  assert.equal(literal.sessions[0].matches[0].match, 'x.y')

  const regex = await search.execute({ description: 'test', pattern: 'x.y', mode: 'context', regex: true }, h.exec)
  assert.equal(regex.regex, true)
  assert.equal(regex.total, 2)

  const bracket = await search.execute({ description: 'test', pattern: 'x[y', mode: 'context' }, h.exec)
  assert.equal(bracket.total, 0, 'unbalanced brackets are ordinary text when regex is off')
  await assert.rejects(
    () => search.execute({ description: 'test', pattern: 'x[y', mode: 'context', regex: true }, h.exec),
    /Invalid regular expression/
  )
})

test('session_search scans concurrently and reports the duration', async () => {
  const h = harness()
  const search = h.tools.get('session_search')
  const serial = await search.execute({ description: 'test', pattern: 'a', mode: 'session_log', concurrency: 1 }, h.exec)
  const parallel = await search.execute({ description: 'test', pattern: 'a', mode: 'session_log', concurrency: 4 }, h.exec)
  assert.equal(parallel.total, serial.total)
  assert.deepEqual(parallel.sessions.map((node) => node.sessionId), serial.sessions.map((node) => node.sessionId))
  assert.ok(Number.isInteger(parallel.durationMs) && parallel.durationMs >= 0)
})

test('session_search separates injected context from peer messages', async () => {
  const h = harness()
  const events = [
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'human ping' }] } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'injected ping' }] } },
    { type: 'user/message', seq: 3, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'peer ping' }] } }
  ]
  h.addSession('session-source', { events })
  const search = h.tools.get('session_search')
  const user = await search.execute({ description: 'test', pattern: 'ping', mode: 'user_input' }, h.exec)
  assert.deepEqual(user.sessions[0].matches.map((match) => match.snippet), ['human ping'])
  const inject = await search.execute({ description: 'test', pattern: 'ping', mode: 'context_inject' }, h.exec)
  assert.deepEqual(inject.sessions[0].matches.map((match) => match.snippet), ['injected ping'])
  const peer = await search.execute({ description: 'test', pattern: 'ping', mode: 'non_user_input' }, h.exec)
  assert.deepEqual(peer.sessions[0].matches.map((match) => match.snippet), ['peer ping'])
})

test('session_search groups matches per session and keeps total under limit', async () => {
  const h = harness()
  h.addSession('session-source', { events: [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'aaa' }] } } }
  ] })
  h.addSession('session-other', { events: [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'aab' }] } } }
  ] })
  const search = h.tools.get('session_search')

  const all = await search.execute({ description: 'test', pattern: 'a', mode: 'context' }, h.exec)
  assert.equal(all.sessions.length, 2, 'one node per session with matches')
  assert.ok(all.sessions.every((node) => node.matches.length > 0))
  assert.equal(all.total, 5)

  const bounded = await search.execute({ description: 'test', pattern: 'a', mode: 'context', limit: 1 }, h.exec)
  assert.equal(bounded.returned, 1)
  assert.equal(bounded.truncated, true)
  assert.equal(bounded.total, 5, 'total counts every match, not just the returned ones')
  assert.equal(bounded.sessions.reduce((sum, node) => sum + node.matches.length, 0), 1)

  const everything = await search.execute({ description: 'test', pattern: 'a', mode: 'context', limit: { s: 0, e: -1 } }, h.exec)
  assert.equal(everything.returned, 5)
  assert.deepEqual(everything.range, { start: 0, end: 4 })

  const tail = await search.execute({ description: 'test', pattern: 'a', mode: 'context', limit: { s: -2 } }, h.exec)
  assert.equal(tail.returned, 2)
  assert.deepEqual(tail.sessions.map((node) => node.sessionId), ['session-other'])
  assert.equal(tail.total, 5, 'a slice never changes total')
})

test('session_search session_log covers every event type and reports bounds', async () => {
  const h = harness()
  const search = h.tools.get('session_search')
  const log = await search.execute({ description: 'test', pattern: 'turn/start', mode: 'session_log' }, h.exec)
  assert.equal(log.total, 1)

  const bounded = await search.execute({ description: 'test', pattern: '.', mode: 'session_log', regex: true, limit: 2 }, h.exec)
  assert.equal(bounded.returned, 2)
  assert.ok(bounded.total > bounded.returned)
  assert.equal(bounded.truncated, true)
  assert.equal(bounded.scanned, 1)

  await assert.rejects(() => search.execute({ description: 'test', pattern: '([', regex: true }, h.exec), /Invalid regular expression/)
  await assert.rejects(() => search.execute({ description: 'test', pattern: '' }, h.exec), /non-empty/)
})

test('session_search skips archived sessions unless asked', async () => {
  const h = harness({ archived: ['session-archived'] })
  h.addSession('session-archived', { events: [{ type: 'session/title', seq: 1, data: { title: 'archived marker' } }] })
  const search = h.tools.get('session_search')
  const skipped = await search.execute({ description: 'test', pattern: 'archived marker', mode: 'title' }, h.exec)
  assert.equal(skipped.total, 0)
  const included = await search.execute({ description: 'test', pattern: 'archived marker', mode: 'title', include_archived: true }, h.exec)
  assert.equal(included.total, 1)
})

test('session_subagent_list lists the direct subagents of a session', async () => {
  const h = harness({
    subagentRows: [
      {
        kind: 'child',
        id: 'session-child',
        parentId: 'session-source',
        depth: 1,
        path: 'lead/agent-1',
        name: 'agent-1',
        label: 'bus check',
        mode: 'continuable',
        activity: 'inactive',
        hasChildren: true
      },
      {
        kind: 'diagnostic',
        id: 'session-broken',
        parentId: 'session-source',
        depth: 1,
        path: 'broken',
        reason: 'corrupt'
      }
    ]
  })
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent', running: true, updatedAt: 2000 }
  })
  const result = await h.tools.get('session_subagent_list').execute(
    { description: 'test', session_id: 'session-source' },
    h.exec
  )
  assert.equal(result.sessionId, 'session-source')
  assert.equal(result.total, 2)
  const child = result.subagents[0]
  assert.equal(child.sessionId, 'session-child')
  assert.equal(child.ref, 'session-source/session-child')
  assert.equal(child.path, 'lead/agent-1')
  assert.equal(child.name, 'agent-1')
  assert.equal(child.label, 'bus check')
  assert.equal(child.mode, 'continuable')
  assert.equal(child.activity, 'inactive')
  assert.equal(child.depth, 1)
  assert.equal(child.hasChildren, true)
  assert.equal(child.running, true)
  assert.equal(child.live, false)

  const broken = result.subagents[1]
  assert.equal(broken.sessionId, 'session-broken')
  assert.equal(broken.ref, 'session-source/session-broken')
  assert.equal(broken.path, 'broken')
  assert.equal(broken.diagnostic, 'corrupt')
})

test('a parent/child reference addresses that subagent directly', async () => {
  const h = harness()
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  const exists = await h.tools.get('session_exists').execute(
    { description: 'test', session_id: 'session-source/session-child' },
    h.exec
  )
  assert.equal(exists.exists, true)
  assert.equal(exists.sessionId, 'session-child')

  const sent = await h.tools.get('session_send').execute(
    { description: 'test', session_id: 'session-source/session-child', text: 'ping' },
    h.exec
  )
  assert.equal(sent.ok, true)
  assert.equal(sent.delivery, 'steer', 'subagent delivery always steers')
  assert.equal(sent.messageId, 'message-sub-1')
  assert.equal(h.state.subagentsSent.at(-1).targetId, 'session-child')

  await assert.rejects(
    () => h.tools.get('session_send').execute(
      { description: 'test', session_id: 'session-other/session-child', text: 'x' },
      h.exec
    ),
    /is not a valid subagent path/
  )
})

test('nested and flattened subagent paths both address a grandchild', async () => {
  const h = harness()
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  h.addSession('session-grand', {
    meta: { parentSession: 'session-child', origin: 'subagent' },
    summary: { parentSessionId: 'session-child', origin: 'subagent' }
  })

  const nested = await h.tools.get('session_info').execute(
    { description: 'test', session_id: 'session-source/session-child/session-grand' },
    h.exec
  )
  assert.equal(nested.sessionId, 'session-grand')
  assert.equal(nested.parentSessionId, 'session-child')

  const flat = await h.tools.get('session_info').execute(
    { description: 'test', session_id: 'session-source/session-grand' },
    h.exec
  )
  assert.equal(flat.sessionId, 'session-grand')

  const sent = await h.tools.get('session_send').execute(
    { description: 'test', session_id: 'session-source/session-grand', text: 'deep ping' },
    h.exec
  )
  assert.equal(sent.sessionId, 'session-grand')
  assert.equal(h.state.subagentsSent.at(-1).targetId, 'session-grand')

  await assert.rejects(
    () => h.tools.get('session_info').execute(
      { description: 'test', session_id: 'session-source/session-child/session-source' },
      h.exec
    ),
    /is not a valid subagent path/
  )
})

test('session_subagent_list includes archived children only when asked', async () => {
  const h = harness()
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  h.state.archived.add('session-child')
  const defaults = await h.tools.get('session_subagent_list').execute(
    { description: 'test', session_id: 'session-source' },
    h.exec
  )
  assert.equal(defaults.total, 0)
  const all = await h.tools.get('session_subagent_list').execute(
    { description: 'test', session_id: 'session-source', include_archived: true },
    h.exec
  )
  assert.equal(all.total, 1)
  assert.equal(all.subagents[0].archived, true)
})

test('session_send prefixes the sender and delivers to an idle target', async () => {
  const h = harness()
  const result = await h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'ping' }, h.exec)
  assert.equal(h.state.delivered.length, 1, 'one plugin message must be pushed')
  const { id, mode, message } = h.state.delivered[0]
  assert.equal(id, 'session-source')
  assert.equal(mode, 'queue')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'agent-message')
  assert.equal(message.source.form, 'relay')
  assert.equal(message.source.senderSessionId, SELF_ID)
  assert.equal(message.content[0].text, `[来自会话 ${SELF_ID}]\nping`)
  assert.equal(result.messageId, message.id)
  assert.equal(result.resumed, true, 'the target was cold and had to be resumed before delivery')
  assert.equal(result.self, false)
})

test('session_send can address the caller itself without waiting', async () => {
  const h = harness()
  h.state.agents.set(SELF_ID, h.agentFor(SELF_ID, 'running'))
  await h.tools.get('session_send').execute({ description: 'test', session_id: SELF_ID, text: 'note' }, h.exec)
  const delivered = h.state.delivered[0]
  assert.equal(delivered.message.content[0].text, 'note', 'self messages carry no sender prefix')
  assert.equal(delivered.message.source.senderSessionId, SELF_ID)
})

test('session_send refuses another workspace and archived targets', async () => {
  const h = harness({ archived: ['session-archived'] })
  h.addSession('session-foreign', { meta: { cwd: OTHER_CWD } })
  h.addSession('session-archived')

  await assert.rejects(
    () => h.tools.get('session_send').execute({ description: 'test', session_id: 'session-foreign', text: 'x' }, h.exec),
    /another workspace/
  )
  await assert.rejects(
    () => h.tools.get('session_send').execute({ description: 'test', session_id: 'session-archived', text: 'x' }, h.exec),
    /is archived/
  )
  assert.equal(h.state.delivered.length, 0)
})

test('session_send delivers to a running target without waiting for its turn', async () => {
  const h = harness({ config: { waitTimeoutMs: 1000 } })
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  const started = Date.now()
  const result = await h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'later' }, h.exec)
  assert.ok(Date.now() - started < 900, 'sending must only wait for inbox acceptance')
  assert.equal(result.delivery, 'queue')
  assert.equal(result.messageId, h.state.delivered[0].message.id)
  assert.equal(h.state.delivered.length, 1)
})

test('session_wait refuses self and returns immediately for an idle target', async () => {
  const h = harness()
  await assert.rejects(
    () => h.tools.get('session_wait').execute({ description: 'test', session_id: SELF_ID }, h.exec),
    /Cannot wait for the caller itself/
  )
  const result = await h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.produced, false)
  assert.equal(result.timedOut, false)
  assert.deepEqual(result.messages, [])
})

test('session_wait returns the assistant text produced by the finished turn', async () => {  const h = harness()
  const source = h.addSession('session-source')
  h.setAgentStatus('session-source', 'running')
  setTimeout(() => {
    source.events.push({
      type: 'assistant/message',
      seq: source.events.length,
      time: 2000,
      data: { message: { content: [{ type: 'text', text: 'answer' }] } }
    })
    source.events.push({ type: 'turn/end', seq: source.events.length, time: 2001, data: { turn: 2, reason: { kind: 'completed' } } })
    h.setAgentStatus('session-source', 'idle')
  }, 50)
  const result = await h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.produced, true)
  assert.equal(result.timedOut, false)
  assert.deepEqual(result.messages, [{ role: 'assistant', text: 'answer' }])
  assert.equal(result.turnEnd, 'completed')
})

test('session_wait sees a reply that finished between send and wait', async () => {
  const h = harness()
  const source = h.addSession('session-source')
  await h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'go' }, h.exec)
  // The target answered before the wait began; a strict wait-entry baseline
  // would miss it.
  source.events.push({
    type: 'assistant/message',
    seq: source.events.length,
    time: 2000,
    data: { message: { content: [{ type: 'text', text: 'fast answer' }] } }
  })
  source.events.push({ type: 'turn/end', seq: source.events.length, time: 2001, data: { turn: 2, reason: { kind: 'completed' } } })

  const result = await h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.produced, true)
  assert.deepEqual(result.messages, [{ role: 'assistant', text: 'fast answer' }])

  // The handshake marker is consumed, so a second wait does not replay it.
  const again = await h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(again.produced, false)
})

test('session_fork defaults to the caller and forwards an explicit boundary', async () => {
  const h = harness()
  const self = await h.tools.get('session_fork').execute({ description: 'test',}, h.exec)
  assert.deepEqual(h.state.calls.find((call) => call.kind === 'fork').request, { sessionId: SELF_ID })
  assert.equal(self.sessionId, 'session-forked')

  await h.tools.get('session_fork').execute({ description: 'test', session_id: 'session-source', at_seq: 3 }, h.exec)
  assert.deepEqual(h.state.calls.filter((call) => call.kind === 'fork')[1].request, { sessionId: 'session-source', atSeq: 3 })
})

test('session_fork rejects bad boundaries, subagent sources, and archived sources', async () => {
  const h = harness({ archived: ['session-archived'] })
  h.addSession('session-sub', { meta: { origin: 'subagent' } })
  h.addSession('session-archived')

  await assert.rejects(() => h.tools.get('session_fork').execute({ description: 'test', at_seq: -1 }, h.exec), /at_seq/)
  await assert.rejects(() => h.tools.get('session_fork').execute({ description: 'test', session_id: 'session-sub' }, h.exec), /subagent session/)
  await assert.rejects(() => h.tools.get('session_fork').execute({ description: 'test', session_id: 'session-archived' }, h.exec), /is archived/)
  assert.equal(h.state.calls.filter((call) => call.kind === 'fork').length, 0)
})

test('session_archive archives an idle target and short-circuits when already archived', async () => {
  const h = harness()
  const result = await h.tools.get('session_archive').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.alreadyArchived, false)
  assert.equal(result.title, 'session-source title')
  const archive = h.state.calls.find((call) => call.kind === 'archive')
  assert.equal(archive.id, 'session-source')
  assert.deepEqual(archive.options, {})

  const again = await h.tools.get('session_archive').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(again.alreadyArchived, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'archive').length, 1)
})

test('session_archive reports remaining activity instead of stopping it silently', async () => {
  const h = harness({
    archiveActive: {
      'session-source': [
        { kind: 'job', items: [{ id: 'job-1', label: 'Nightly build' }, { id: 'job-2' }] },
        { kind: 'schedule' }
      ]
    }
  })
  await assert.rejects(
    () => h.tools.get('session_archive').execute({ description: 'test', session_id: 'session-source' }, h.exec),
    (error) => {
      assert.match(error.message, /still has active work \(job \[Nightly build; job-2\], schedule\)/)
      assert.match(error.message, /stop_activity=true/)
      return true
    }
  )
  assert.equal(h.state.archived.has('session-source'), false)
  const calls = h.state.calls.filter((call) => call.kind === 'archive')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].options, {})
})

test('session_archive with stop_activity stops active work right away and says so on the card', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.setAgentStatus('session-source', 'running')
  const result = await h.tools.get('session_archive').execute(
    { description: 'test', session_id: 'session-source', stop_activity: true },
    h.exec
  )
  assert.equal(result.stoppedActivity, true)
  assert.equal(result.waitedMs, 0)
  assert.equal(result.alreadyArchived, false)
  const archive = h.state.calls.find((call) => call.kind === 'archive')
  assert.deepEqual(archive.options, { stopActivity: true })
  const approval = h.state.calls.find((call) => call.kind === 'approval')
  assert.equal(approval.request.toolName, 'session_archive')
  assert.match(approval.request.displayReason.en, /stop any active work/i)
  assert.match(approval.request.reason, /stop its active work/)
  assert.equal(h.state.archived.has('session-source'), true)
})

test('session_archive refuses the caller itself and subagent sessions', async () => {
  const h = harness()
  h.addSession('session-sub', { meta: { origin: 'subagent' } })
  await assert.rejects(() => h.tools.get('session_archive').execute({ description: 'test', session_id: SELF_ID }, h.exec), /Cannot archive the caller itself/)
  await assert.rejects(() => h.tools.get('session_archive').execute({ description: 'test', session_id: 'session-sub' }, h.exec), /subagent session/)
})

test('session_move re-accounts a session whose cwd already matches the target', async () => {
  const h = harness()
  h.workspaces.push(h.makeWorkspace('ws-demo-copy', 'Demo copy', CALLER_CWD))
  const result = await h.tools.get('session_move').execute({ description: 'test', session_id: 'session-source', workspace: 'Demo copy' }, h.exec)
  assert.equal(result.rehomed, false)
  assert.equal(result.sessionId, 'session-source')
  assert.deepEqual(h.state.calls.filter((call) => call.kind === 'detach').map((call) => call.workspace), ['ws-demo'])
  assert.deepEqual(h.state.calls.filter((call) => call.kind === 'attach').map((call) => call.workspace), ['ws-demo-copy'])
  assert.ok(h.workspaces.find((workspace) => workspace.id === 'ws-demo-copy').sessionIds.includes('session-source'))
  assert.ok(!h.workspaces.find((workspace) => workspace.id === 'ws-demo').sessionIds.includes('session-source'))
})

test('legacy 0.3 session_move re-homes into a different directory and archives the source', async () => {
  const h = harness({ workspaceShape: 'legacy' })
  const result = await h.tools.get('session_move').execute({ description: 'test', session_id: 'session-source', workspace: 'Other' }, h.exec)
  assert.equal(result.rehomed, true)
  assert.equal(result.previousSessionId, 'session-source')
  assert.match(result.sessionId, /^session-[0-9a-f-]{36}$/)
  assert.equal(result.archivedSource, true)

  const handle = h.state.persisted[0]
  assert.equal(handle.header.cwd, OTHER_CWD)
  assert.equal(handle.header.isSeeded, true)
  assert.equal(handle.header.parentSession, undefined)
  assert.equal(handle.options.inheritedEventCount, 5)
  assert.equal(handle.events.at(-1).type, 'session/end-seed')
  assert.deepEqual(h.state.calls.filter((call) => call.kind === 'attach').map((call) => call.workspace), ['ws-other'])
  const archive = h.state.calls.find((call) => call.kind === 'archive')
  assert.equal(archive.id, 'session-source')
  assert.deepEqual(archive.options, { stopActivity: true })
})

test('workspace_list reports paths, counts, and the caller workspace', async () => {
  const h = harness()
  const result = await h.tools.get('workspace_list').execute({ description: 'test',}, h.exec)
  assert.equal(result.total, 2)
  const demo = result.workspaces.find((workspace) => workspace.id === 'ws-demo')
  assert.equal(demo.title, 'Demo')
  assert.equal(demo.path, CALLER_CWD)
  assert.equal(demo.current, true)
  assert.equal(demo.sessions, 2)
  assert.equal(demo.pathOk, true)
  const other = result.workspaces.find((workspace) => workspace.id === 'ws-other')
  assert.equal(other.current, false)
  assert.equal(other.sessions, 0)
})

test('workspace_list marks only the accounting owner current when main directories coincide', async () => {
  const h = harness()
  h.workspaces.push(h.makeWorkspace('ws-demo-copy', 'Demo copy', CALLER_CWD))
  const result = await h.tools.get('workspace_list').execute({ description: 'test' }, h.exec)
  assert.equal(result.total, 3)
  const demo = result.workspaces.find((workspace) => workspace.id === 'ws-demo')
  const copy = result.workspaces.find((workspace) => workspace.id === 'ws-demo-copy')
  assert.equal(demo.path, CALLER_CWD)
  assert.equal(copy.path, CALLER_CWD)
  assert.equal(demo.pathOk, true)
  assert.equal(copy.pathOk, true)
  assert.equal(demo.current, true)
  assert.equal(copy.current, false, 'same main directory must not make another workspace current')
  assert.equal(h.workspaces[0].path, undefined, 'the fixture has no legacy Workspace.path')
  assert.equal(h.workspaces[0].status, undefined, 'the fixture has no legacy Workspace.status()')
})

test('workspace_list checks the live main directory when workspace.status() is absent', async () => {
  const h = harness()
  const missingDirectory = join(TEST_WORKSPACE_ROOT, 'missing-environment-directory')
  h.workspaces.push(h.makeWorkspace('ws-missing-dir', 'Missing dir', missingDirectory))
  const result = await h.tools.get('workspace_list').execute({ description: 'test' }, h.exec)
  const listed = result.workspaces.find((workspace) => workspace.id === 'ws-missing-dir')
  assert.equal(listed.path, missingDirectory)
  assert.equal(listed.pathOk, false)
  assert.equal(result.workspaces.find((workspace) => workspace.id === 'ws-demo').pathOk, true)
})

test('legacy 0.3 workspace_list still reads Workspace.path and Workspace.status()', async () => {
  const h = harness({ workspaceShape: 'legacy' })
  const list = h.tools.get('workspace_list')
  let result = await list.execute({ description: 'test' }, h.exec)
  assert.equal(result.workspaces.find((workspace) => workspace.id === 'ws-demo').path, CALLER_CWD)
  assert.equal(result.workspaces.find((workspace) => workspace.id === 'ws-demo').pathOk, true)
  h.workspaces[0].status = async () => 'missing-dir'
  result = await list.execute({ description: 'test' }, h.exec)
  assert.equal(result.workspaces.find((workspace) => workspace.id === 'ws-demo').pathOk, false)
})

test('workspace filters and session_info prefer accounting ownership over a shared or different cwd', async () => {
  const h = harness()
  h.workspaces.push(h.makeWorkspace('ws-demo-copy', 'Demo copy', CALLER_CWD))
  h.addSession('session-copy-owned', { meta: { cwd: CALLER_CWD } })
  h.workspaces[2].sessionIds.push('session-copy-owned')
  h.addSession('session-owned-outside', { meta: { cwd: OTHER_CWD } })
  h.workspaces[0].sessionIds.push('session-owned-outside')

  const inDemo = await h.tools.get('session_list').execute({ description: 'test', workspace_id: 'ws-demo' }, h.exec)
  const demoIds = inDemo.sessions.map((session) => session.sessionId)
  assert.ok(demoIds.includes('session-source'))
  assert.ok(demoIds.includes('session-owned-outside'), 'owner decides even when cwd differs')
  assert.ok(!demoIds.includes('session-copy-owned'), 'same cwd does not override another owner')
  const inCopy = await h.tools.get('session_list').execute({ description: 'test', workspace_id: 'ws-demo-copy' }, h.exec)
  assert.deepEqual(inCopy.sessions.map((session) => session.sessionId), ['session-copy-owned'])

  const info = await h.tools.get('session_info').execute({
    description: 'test', session_id: 'session-copy-owned', workspace_id: 'ws-demo-copy'
  }, h.exec)
  assert.equal(info.workspace, 'Demo copy', 'display name comes from the accounting owner')
  assert.equal(info.workspaceMatches, true)
  const infoWrong = await h.tools.get('session_info').execute({
    description: 'test', session_id: 'session-copy-owned', workspace_id: 'ws-demo'
  }, h.exec)
  assert.equal(infoWrong.workspaceMatches, false)
  const infoOutside = await h.tools.get('session_info').execute({
    description: 'test', session_id: 'session-owned-outside', workspace_id: 'ws-demo'
  }, h.exec)
  assert.equal(infoOutside.workspace, 'Demo')
  assert.equal(infoOutside.workspaceMatches, true)
  const exists = await h.tools.get('session_exists').execute({
    description: 'test', session_id: 'session-owned-outside', workspace_id: 'ws-demo'
  }, h.exec)
  assert.equal(exists.workspaceMatches, true)
  const existsWrong = await h.tools.get('session_exists').execute({
    description: 'test', session_id: 'session-copy-owned', workspace_id: 'ws-demo'
  }, h.exec)
  assert.equal(existsWrong.workspaceMatches, false)
})

test('session_archive can hide a Session whose log cannot be inspected', async () => {
  const h = harness()
  h.state.inspected.delete('session-source')
  const result = await h.tools.get('session_archive').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.alreadyArchived, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'archive').length, 1)
})

test('legacy 0.3 session_move rewrites backend delivery markers to the new Session id', async () => {
  const h = harness({ workspaceShape: 'legacy' })
  const events = sampleEvents()
  events.push({
    type: 'session-log-deepseek/delivery-accepted',
    seq: events.length,
    time: 1005,
    data: { sessionId: 'session-source', sessionFormatVersion: 4, throughSeq: 4 }
  })
  h.addSession('session-source', { events })
  const result = await h.tools.get('session_move').execute({ description: 'test', session_id: 'session-source', workspace: 'Other' }, h.exec)
  const handle = h.state.persisted[0]
  const marker = handle.events.find((event) => event.type === 'session-log-deepseek/delivery-accepted')
  assert.ok(marker, 'the marker must survive the copy')
  assert.equal(marker.data.sessionId, result.sessionId)
  assert.equal(marker.data.throughSeq, 4)
  assert.equal(handle.options.inheritedEventCount, 6)
})

test('session_move restores the previous owner when attaching the target workspace fails', async () => {
  const h = harness()
  const target = h.workspaces.find((workspace) => workspace.id === 'ws-other')
  target.attachSession = async () => { throw new Error('attach denied') }
  await assert.rejects(
    () => h.tools.get('session_move').execute({ description: 'test', session_id: 'session-source', workspace_id: 'ws-other' }, h.exec),
    /failed: attach denied/
  )
  assert.ok(h.workspaces.find((workspace) => workspace.id === 'ws-demo').sessionIds.includes('session-source'), 'the old owner must be restored')
  assert.ok(!target.sessionIds.includes('session-source'))
  assert.equal(h.state.persisted.length, 0, 'a membership move must not rebuild the log')
  assert.equal(h.state.calls.filter((call) => call.kind === 'archive').length, 0)
})

test('session_move refuses self, unknown workspaces, and cross-workspace pulls by default', async () => {
  const h = harness()
  h.addSession('session-foreign', { meta: { cwd: OTHER_CWD } })
  h.workspaces[1].sessionIds.push('session-foreign')

  await assert.rejects(
    () => h.tools.get('session_move').execute({ description: 'test', session_id: SELF_ID, workspace: 'Other' }, h.exec),
    /Cannot move the caller itself/
  )
  await assert.rejects(
    () => h.tools.get('session_move').execute({ description: 'test', session_id: 'session-source', workspace: 'Nope' }, h.exec),
    /not found\. Available:/
  )
  await assert.rejects(
    () => h.tools.get('session_move').execute({ description: 'test', session_id: 'session-foreign', workspace: 'Demo' }, h.exec),
    /another workspace/
  )
})

test('non-full-access callers need one approval per write', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'secret' }, h.exec),
    /Not approved/
  )
  assert.equal(h.state.delivered.length, 0, 'a rejected write must not happen')

  h.state.approvalOutcome = 'allowed-once'
  const result = await h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'secret' }, h.exec)
  assert.equal(result.ok, true)
  const approvals = h.state.calls.filter((call) => call.kind === 'approval')
  assert.equal(approvals.length, 2)
  assert.equal(approvals.at(-1).request.toolName, 'session_send')
  assert.match(approvals.at(-1).request.reason, /session-source/)
  assert.match(approvals.at(-1).request.displayReason.zh, /secret/)

  // Sending to yourself never leaves the Session, so it asks for nothing.
  const before = h.state.calls.filter((call) => call.kind === 'approval').length
  await h.tools.get('session_send').execute({ description: 'test', session_id: SELF_ID, text: 'note' }, h.exec)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, before)
})

test('full-access callers write without approval', async () => {
  const h = harness()
  await h.tools.get('session_archive').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  await h.tools.get('session_fork').execute({ description: 'test',}, h.exec)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('archive, fork, and move each ask exactly once for a confined caller', async () => {
  for (const [tool, args] of [
    ['session_archive', { description: 'test', session_id: 'session-source' }],
    ['session_fork', { description: 'test', session_id: 'session-source' }],
    ['session_move', { description: 'test', session_id: 'session-source', workspace: 'Other' }]
  ]) {
    const h = harness({ mode: 'read-only' })
    const result = await h.tools.get(tool).execute(args, h.exec)
    assert.equal(result.ok, true, tool)
    const approvals = h.state.calls.filter((call) => call.kind === 'approval')
    assert.equal(approvals.length, 1, `${tool} must ask once`)
    assert.equal(approvals[0].request.toolName, tool)
  }
})

test('every tool requires a non-empty audit description', async () => {
  const h = harness({
    sleepControl: { active: () => [], cancel: () => 0, cancelAll: () => 0 },
    waitControl: { active: () => [], cancel: () => 0 }
  })
  assert.ok(h.tools.size >= 13, 'all Session tools are registered')
  for (const [name, tool] of h.tools) {
    await assert.rejects(() => tool.execute({}, h.exec), /description is required/, name)
    await assert.rejects(() => tool.execute({ description: '   ' }, h.exec), /description is required/, name)
  }
})

test('the audit description rejects line breaks and oversized text', async () => {
  const h = harness()
  const list = h.tools.get('session_list')
  await assert.rejects(
    () => list.execute({ description: 'first line\nsecond line' }, h.exec),
    /must not contain control characters/
  )
  await assert.rejects(
    () => list.execute({ description: 'x'.repeat(501) }, h.exec),
    /at most 500 characters/
  )
})

test('the audit description is mirrored into the result and the approval card', async () => {
  const h = harness()
  const listed = await h.tools.get('session_list').execute({ description: 'find the rotation target', limit: 1 }, h.exec)
  assert.equal(listed.purpose, 'find the rotation target')

  const confined = harness({ mode: 'workspace-write' })
  const archived = await confined.tools.get('session_archive').execute(
    { description: 'retire the stale copy', session_id: 'session-source' },
    confined.exec
  )
  assert.equal(archived.purpose, 'retire the stale copy')
  const approval = confined.state.calls.find((call) => call.kind === 'approval')
  assert.ok(approval, 'a confined write asks once')
  assert.match(approval.request.reason, /retire the stale copy/)
  assert.match(approval.request.displayReason.en, /Purpose: retire the stale copy/)
  assert.match(approval.request.displayReason.zh, /目的：retire the stale copy/)
})

test('session_create with parent_session_id spawns a subagent under that session', async () => {
  const h = harness()
  h.addSession('session-source')
  const result = await h.tools.get('session_create').execute(
    { description: 'test', parent_session_id: 'session-source', text: 'do the thing', title: 'worker' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'subagent')
  assert.equal(result.sessionId, 'session-sub-new')
  assert.equal(result.parentSessionId, 'session-source')
  assert.equal(result.name, 'agent-1')
  assert.equal(result.started, true)
  assert.equal(result.parentResumed, true)
  const spec = h.state.activations.at(-1).spec
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, 'worker')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'do the thing' }])
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.parent.id, 'session-source')
  assert.equal(h.state.calls.filter((call) => call.kind === 'create').length, 0, 'no ordinary session is created')
})

test('session_create under a parent/child address spawns a grandchild under that subagent', async () => {
  const h = harness()
  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  h.state.agents.set('session-child', h.agentFor('session-child', 'idle'))
  const result = await h.tools.get('session_create').execute(
    { description: 'test', parent_session_id: 'session-source/session-child', text: 'grandchild task' },
    h.exec
  )
  assert.equal(result.mode, 'subagent')
  assert.equal(result.parentSessionId, 'session-child')
  assert.equal(result.parentResumed, false)
  assert.equal(h.state.activations.at(-1).spec.parent.id, 'session-child')

  // A cold subagent cannot host a child: there is no live Agent to attach to.
  const cold = harness()
  cold.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent' },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  await assert.rejects(
    () => cold.tools.get('session_create').execute(
      { description: 'test', parent_session_id: 'session-source/session-child', text: 'x' },
      cold.exec
    ),
    /is not running/
  )
})

test('session_create subagent mode requires text and rejects permission/callback', async () => {
  const h = harness()
  h.addSession('session-source')
  await assert.rejects(
    () => h.tools.get('session_create').execute({ description: 'test', parent_session_id: 'session-source' }, h.exec),
    /requires text/
  )
  await assert.rejects(
    () => h.tools.get('session_create').execute(
      { description: 'test', parent_session_id: 'session-source', text: 'x', permission: 'read-only' },
      h.exec
    ),
    /permission cannot be set/
  )
  await assert.rejects(
    () => h.tools.get('session_create').execute(
      { description: 'test', parent_session_id: 'session-source', text: 'x', callback: true },
      h.exec
    ),
    /callback is not supported/
  )
  assert.equal(h.state.activations.length, 0)
})

test('session_create inherits workspace, preset, permission, and model', async () => {
  const h = harness()
  const result = await h.tools.get('session_create').execute({ description: 'test',}, h.exec)
  assert.deepEqual(h.state.calls.find((call) => call.kind === 'create').request, {
    workspaceId: 'ws-demo',
    agentPreset: 'standard'
  })
  assert.equal(result.sessionId, 'session-new')
  assert.equal(result.permission, 'danger-full-access')
  const live = h.state.live.get('session-new')
  assert.deepEqual(live.appended.find((event) => event.type === 'sandbox/mode').data, { mode: 'danger-full-access' })
  assert.equal(h.state.calls.filter((call) => call.kind === 'selectModel').length, 0, 'the default model needs no selection event')
})

test('session_create honours an explicit workspace, lower permission, preset, and model', async () => {
  const h = harness()
  const result = await h.tools.get('session_create').execute({ description: 'test',
    workspace: 'Other',
    permission: 'read-only',
    agent_preset: 'plan',
    model: 'deepseek-official/deepseek-pro',
    reasoning_effort: 'high'
  }, h.exec)
  assert.deepEqual(h.state.calls.find((call) => call.kind === 'create').request, {
    workspaceId: 'ws-other',
    agentPreset: 'plan'
  })
  const live = h.state.live.get('session-new')
  assert.deepEqual(live.appended.find((event) => event.type === 'sandbox/mode').data, { mode: 'read-only' })
  const select = h.state.calls.find((call) => call.kind === 'selectModel').request
  assert.equal(select.provider, 'deepseek-official')
  assert.equal(select.model, 'deepseek-pro')
  assert.equal(select.reasoningEffort, 'high')
  assert.equal(result.permission, 'read-only')
  assert.equal(result.agentPreset, 'plan')
  assert.equal(result.provider, 'deepseek-official')
  assert.equal(result.model, 'deepseek-pro')
  assert.equal(result.reasoningEffort, 'high')
})

test('session_create refuses a permission above the caller and unknown modes', async () => {
  const h = harness({ mode: 'workspace-write' })
  await assert.rejects(
    () => h.tools.get('session_create').execute({ description: 'test', permission: 'danger-full-access' }, h.exec),
    /Cannot create a session with more permission/
  )
  await assert.rejects(
    () => h.tools.get('session_create').execute({ description: 'test', permission: 'root' }, h.exec),
    /permission must be one of/
  )
  assert.equal(h.state.calls.filter((call) => call.kind === 'create').length, 0)
})

test('session_create never silently grants the deployment default', async () => {
  const h = harness({ mode: 'read-only' })
  const result = await h.tools.get('session_create').execute({ description: 'test',}, h.exec)
  assert.equal(result.permission, 'read-only')
  const live = h.state.live.get('session-new')
  assert.deepEqual(live.appended.find((event) => event.type === 'sandbox/mode').data, { mode: 'read-only' })
})

test('session_create sends the first message after creating', async () => {
  const h = harness()
  const result = await h.tools.get('session_create').execute({ description: 'test', text: 'hello there' }, h.exec)
  assert.equal(h.state.delivered.length, 1, 'the first message must be delivered')
  const delivered = h.state.delivered[0]
  assert.equal(delivered.id, 'session-new')
  assert.equal(delivered.mode, 'queue')
  assert.equal(delivered.message.content[0].text, 'hello there')
  assert.equal(delivered.message.source.kind, 'agent-message')
  assert.equal(delivered.message.source.senderSessionId, SELF_ID)
  assert.equal(result.started, true)
})

test('session_create applies a requested title and reports it', async () => {
  const h = harness()
  const result = await h.tools.get('session_create').execute({ description: 'test', title: 'Named Session' }, h.exec)
  const rename = h.state.calls.find((call) => call.kind === 'rename')
  assert.ok(rename, 'the title must be applied')
  assert.equal(rename.request.sessionId, 'session-new')
  assert.equal(rename.request.title, 'Named Session')
  assert.equal(result.titleApplied, true)
  assert.equal(result.title, 'Named Session')
})

test('session_create pre-sets the title even when a title already exists', async () => {
  const h = harness()
  h.state.titles.set('session-new', 'Existing Title')
  const result = await h.tools.get('session_create').execute({ description: 'test', title: 'Pre-set Title' }, h.exec)
  const rename = h.state.calls.find((call) => call.kind === 'rename')
  assert.ok(rename, 'the title must be applied')
  assert.equal(rename.request.title, 'Pre-set Title')
  assert.equal(result.titleApplied, true)
  assert.equal(result.title, 'Pre-set Title')
})

test('session_create without a title never renames', async () => {
  const h = harness()
  const result = await h.tools.get('session_create').execute({ description: 'test',}, h.exec)
  assert.equal(h.state.calls.some((call) => call.kind === 'rename'), false)
  assert.equal(result.titleApplied, false)
  assert.equal(result.title, undefined)
})

test('session_set_info sets the title and reports the previous one', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.titles.set('session-source', 'Old Title')
  const result = await h.tools.get('session_set_info').execute({ description: 'test', session_id: 'session-source', title: 'New Title' }, h.exec)
  const rename = h.state.calls.find((call) => call.kind === 'rename')
  assert.ok(rename, 'rename must be called')
  assert.deepEqual(rename.request, { sessionId: 'session-source', title: 'New Title' })
  assert.equal(result.title, 'New Title')
  assert.equal(result.previousTitle, 'session-source title', 'the log carries the newest title')
  assert.deepEqual(result.applied, ['title'])
})

test('session_set_info rejects an empty title and asks a confined caller', async () => {
  const h = harness()
  h.addSession('session-source')
  await assert.rejects(
    () => h.tools.get('session_set_info').execute({ description: 'test', session_id: 'session-source', title: '   ' }, h.exec),
    /title must not be empty/
  )
  assert.equal(h.state.calls.some((call) => call.kind === 'rename'), false)

  const confined = harness({ mode: 'workspace-write' })
  confined.addSession('session-source')
  confined.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => confined.tools.get('session_set_info').execute({ description: 'test', session_id: 'session-source', title: 'X' }, confined.exec),
    /Not approved/
  )
  assert.equal(confined.state.calls.filter((call) => call.kind === 'approval').length, 1)
  assert.equal(confined.state.calls.some((call) => call.kind === 'rename'), false)
})

test('session_create always asks a confined caller, even without text', async () => {
  const h = harness({ mode: 'workspace-write' })
  await h.tools.get('session_create').execute({ description: 'test',}, h.exec)
  const approvals = h.state.calls.filter((call) => call.kind === 'approval')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].request.toolName, 'session_create')
})

test('session_exists reports live, archived, corrupt, and missing ids', async () => {
  const h = harness({ archived: ['session-archived'] })
  h.addSession('session-source')
  h.addSession('session-archived')
  h.addSession('session-corrupt')
  h.state.inspected.delete('session-corrupt')
  h.state.agents.set('session-source', { id: 'session-source', status: 'running' })

  const exists = h.tools.get('session_exists')
  const live = await exists.execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(live.exists, true)
  assert.equal(live.running, true)
  assert.equal(live.live, true)
  assert.equal(live.readable, true)
  assert.equal(live.title, 'session-source title')

  const archived = await exists.execute({ description: 'test', session_id: 'session-archived' }, h.exec)
  assert.equal(archived.exists, true)
  assert.equal(archived.archived, true)

  const corrupt = await exists.execute({ description: 'test', session_id: 'session-corrupt' }, h.exec)
  assert.equal(corrupt.exists, true)
  assert.equal(corrupt.readable, false)

  const missing = await exists.execute({ description: 'test', session_id: 'session-nope' }, h.exec)
  assert.equal(missing.exists, false)
  assert.equal(missing.live, false)
})

test('session_send refuses an unknown session instead of creating one', async () => {
  const h = harness()
  await assert.rejects(
    () => h.tools.get('session_send').execute({ description: 'test', session_id: 'session-nope', text: 'x' }, h.exec),
    /Session session-.* not found/
  )
  assert.equal(h.state.delivered.length, 0)
})

test('session_send with callback pushes the finished turn into the caller', async () => {
  const h = harness()
  h.state.agents.set(SELF_ID, {
    id: SELF_ID,
    status: 'idle',
    steer(message) {
      h.state.pushed.push(message)
    }
  })
  await h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'go', callback: true }, h.exec)
  const messageId = h.state.delivered[0].message.id
  h.emitSession('session-source', {
    type: 'user/message',
    seq: 10,
    time: 1,
    data: { id: messageId, source: { kind: 'agent-message', form: 'relay', senderSessionId: SELF_ID }, content: [] }
  })
  h.emitSession('session-source', {
    type: 'assistant/message',
    seq: 11,
    time: 2,
    data: { message: { content: [{ type: 'text', text: 'the answer' }] } }
  })
  h.emitSession('session-source', { type: 'turn/end', seq: 12, time: 3, data: { turn: 1, reason: { kind: 'completed' } } })

  assert.equal(h.state.pushed.length, 1)
  const message = h.state.pushed[0]
  assert.equal(message.source.kind, 'agent-message')
  assert.equal(message.source.senderSessionId, 'session-source')
  assert.match(message.content[0].text, /Session callback/)
  assert.match(message.content[0].text, /the answer/)
})

test('session_send without callback pushes nothing', async () => {
  const h = harness()
  h.state.agents.set(SELF_ID, {
    id: SELF_ID,
    status: 'idle',
    steer(message) {
      h.state.pushed.push(message)
    }
  })
  await h.tools.get('session_send').execute({ description: 'test', session_id: 'session-source', text: 'go' }, h.exec)
  const messageId = h.state.delivered[0].message.id
  h.emitSession('session-source', {
    type: 'user/message',
    seq: 10,
    time: 1,
    data: { id: messageId, source: { kind: 'agent-message', form: 'relay', senderSessionId: SELF_ID }, content: [] }
  })
  h.emitSession('session-source', { type: 'turn/end', seq: 11, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(h.state.pushed.length, 0)
})

test('session_send rejects a callback aimed at the caller itself', async () => {
  const h = harness()
  await assert.rejects(
    () => h.tools.get('session_send').execute({ description: 'test', session_id: SELF_ID, text: 'x', callback: true }, h.exec),
    /Cannot set a callback on a message to yourself/
  )
  assert.equal(h.state.delivered.length, 0)
})

test('session_create with callback forwards the first turn', async () => {
  const h = harness()
  h.state.agents.set(SELF_ID, {
    id: SELF_ID,
    status: 'idle',
    steer(message) {
      h.state.pushed.push(message)
    }
  })
  const result = await h.tools.get('session_create').execute({ description: 'test', text: 'hi', callback: true }, h.exec)
  assert.equal(result.callback, true)
  const messageId = h.state.delivered[0].message.id
  h.emitSession('session-new', {
    type: 'user/message',
    seq: 10,
    time: 1,
    data: { id: messageId, source: { kind: 'agent-message', form: 'relay', senderSessionId: SELF_ID }, content: [] }
  })
  h.emitSession('session-new', {
    type: 'assistant/message',
    seq: 11,
    time: 2,
    data: { message: { content: [{ type: 'text', text: 'created answer' }] } }
  })
  h.emitSession('session-new', { type: 'turn/end', seq: 12, time: 3, data: { turn: 1, reason: { kind: 'error' } } })

  assert.equal(h.state.pushed.length, 1)
  assert.match(h.state.pushed[0].content[0].text, /created answer/)
  assert.match(h.state.pushed[0].content[0].text, /error/)
})

test('session_create rejects callback without text', async () => {
  const h = harness()
  await assert.rejects(
    () => h.tools.get('session_create').execute({ description: 'test', callback: true }, h.exec),
    /callback requires text/
  )
  assert.equal(h.state.calls.filter((call) => call.kind === 'create').length, 0)
})

test('session_cancel_sleep is not registered without the sleepControl service', () => {
  const h = harness()
  assert.equal(h.tools.has('session_cancel_sleep'), false)
})

test('session_cancel_sleep cancels the wait stamped with the target session', async () => {
  const cancelled = []
  const h = harness({
    sleepControl: {
      active() {
        return [{ id: 'sleep-7', sessionId: 'session-source', requestedMs: 120000, targetMs: 120000, elapsedMs: 1500, remainingMs: 118500 }]
      },
      cancel(id, reason) {
        cancelled.push({ id, reason })
        return true
      },
      cancelAll() {
        return 0
      }
    }
  })
  const result = await h.tools.get('session_cancel_sleep').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, true)
  assert.equal(result.sleepId, 'sleep-7')
  assert.equal(result.elapsedMs, 1500)
  assert.equal(cancelled.length, 1)
  assert.equal(cancelled[0].id, 'sleep-7')
  assert.match(cancelled[0].reason, /session_cancel_sleep/)
})

test('session_cancel_sleep is a no-op when the target is not sleeping', async () => {
  const cancelled = []
  const h = harness({
    sleepControl: {
      active: () => [],
      cancel(id) {
        cancelled.push(id)
        return true
      },
      cancelAll: () => 0
    }
  })
  const result = await h.tools.get('session_cancel_sleep').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, false)
  assert.equal(cancelled.length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0, 'a no-op needs no grant')
})

test('session_cancel_sleep correlates an anonymous wait with the open sleep call', async () => {
  const cancelled = []
  const events = sampleEvents()
  events.push({
    type: 'tool/call',
    seq: 5,
    time: Date.now() - 1000,
    data: { callId: 'call-1', name: 'sleep', arguments: '{"ms":120000}' }
  })
  const h = harness({
    sleepControl: {
      active() {
        return [{ id: 'sleep-9', requestedMs: 120000, targetMs: 120000, elapsedMs: 1000, remainingMs: 119000 }]
      },
      cancel(id) {
        cancelled.push(id)
        return true
      },
      cancelAll: () => 0
    }
  })
  h.addSession('session-source', { events })
  const result = await h.tools.get('session_cancel_sleep').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, true)
  assert.equal(result.sleepId, 'sleep-9')
  assert.deepEqual(cancelled, ['sleep-9'])
})

test('session_cancel_sleep asks a confined caller before cancelling', async () => {
  const cancelled = []
  const h = harness({
    mode: 'workspace-write',
    sleepControl: {
      active() {
        return [{ id: 'sleep-3', sessionId: 'session-source', requestedMs: 60000, targetMs: 60000, elapsedMs: 500, remainingMs: 59500 }]
      },
      cancel(id) {
        cancelled.push(id)
        return true
      },
      cancelAll: () => 0
    }
  })
  h.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => h.tools.get('session_cancel_sleep').execute({ description: 'test', session_id: 'session-source' }, h.exec),
    /Not approved/
  )
  assert.equal(cancelled.length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
})

test('session_cancel_wait is not registered without the waitControl service', () => {
  const h = harness()
  assert.equal(h.tools.has('session_cancel_wait'), false)
})

test('session_cancel_wait cancels every wait registered for the target session', async () => {
  const cancels = []
  const h = harness({
    waitControl: {
      active: () => [
        { kind: 'job', id: 'wait-1', sessionId: 'session-source', jobId: 'job-9', requestedMs: 30000, elapsedMs: 1200 },
        { kind: 'agent-wait', id: 'agent-wait-1', sessionId: 'session-source', requestedMs: 30000, elapsedMs: 900 },
        { kind: 'job', id: 'wait-2', sessionId: 'session-elsewhere', jobId: 'job-8', requestedMs: 30000, elapsedMs: 100 }
      ],
      cancel(selector, reason) {
        cancels.push({ selector, reason })
        return 2
      }
    }
  })
  const result = await h.tools.get('session_cancel_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, true)
  assert.equal(result.cancelledCount, 2)
  assert.deepEqual(result.waits.map((wait) => wait.id), ['wait-1', 'agent-wait-1'])
  assert.deepEqual(cancels[0].selector, { sessionId: 'session-source' })
  assert.match(cancels[0].reason, /session_cancel_wait/)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0, 'full access needs no grant')
})

test('session_cancel_wait narrows to one kind when asked', async () => {
  const cancels = []
  const h = harness({
    waitControl: {
      active: () => [
        { kind: 'job', id: 'wait-1', sessionId: 'session-source', requestedMs: 30000, elapsedMs: 1200 },
        { kind: 'sleep', id: 'sleep-1', sessionId: 'session-source', requestedMs: 60000, elapsedMs: 800 }
      ],
      cancel(selector) {
        cancels.push(selector)
        return 1
      }
    }
  })
  const result = await h.tools.get('session_cancel_wait').execute({ description: 'test', session_id: 'session-source', kind: 'sleep' }, h.exec)
  assert.equal(result.cancelled, true)
  assert.equal(result.cancelledCount, 1)
  assert.deepEqual(result.waits.map((wait) => wait.id), ['sleep-1'])
  assert.deepEqual(cancels, [{ sessionId: 'session-source', kind: 'sleep' }])
})

test('session_cancel_wait is a no-op when the target is not waiting', async () => {
  let cancelled = 0
  const h = harness({
    waitControl: {
      active: () => [{ kind: 'job', id: 'wait-9', sessionId: 'session-elsewhere', requestedMs: 1000, elapsedMs: 10 }],
      cancel() {
        cancelled += 1
        return 1
      }
    }
  })
  const result = await h.tools.get('session_cancel_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, false)
  assert.equal(result.cancelledCount, 0)
  assert.deepEqual(result.waits, [])
  assert.equal(cancelled, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0, 'a no-op needs no grant')
})

test('session_cancel_wait refuses self and asks a confined caller first', async () => {
  const self = harness({ waitControl: { active: () => [], cancel: () => 0 } })
  await assert.rejects(
    () => self.tools.get('session_cancel_wait').execute({ description: 'test', session_id: SELF_ID }, self.exec),
    /Cannot cancel the caller's own wait/
  )

  const cancels = []
  const h = harness({
    mode: 'workspace-write',
    waitControl: {
      active: () => [{ kind: 'job', id: 'wait-3', sessionId: 'session-source', requestedMs: 30000, elapsedMs: 500 }],
      cancel(selector, reason) {
        cancels.push({ selector, reason })
        return 1
      }
    }
  })
  h.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => h.tools.get('session_cancel_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec),
    /Not approved/
  )
  assert.equal(cancels.length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
})

test('session_wait publishes itself so the toolbar button can end it', async () => {
  const h = harness({ waitControl: { active: () => [], cancel: () => 0 } })
  const provider0 = h.waitProviders.get('session-wait')
  assert.ok(provider0, 'the session-wait provider is registered before creating a wait')
  const waitCounts = []
  const offWait = provider0.subscribe(() => waitCounts.push(provider0.list().length))
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  const pending = h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-source', timeout_ms: 5000 }, h.exec)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.deepEqual(waitCounts, [1], 'publishing a session wait fires the hub change signal')

  const provider = h.waitProviders.get('session-wait')
  assert.ok(provider, 'the session-wait provider must be registered with waitControl')
  const entries = provider.list()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].sessionId, SELF_ID)
  assert.equal(provider.cancel(entries[0].id, 'user clicked the button'), true)

  const result = await pending
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
  assert.deepEqual(result.messages, [])
  assert.equal(result.cancelReason, 'user clicked the button')
  assert.equal(provider.list().length, 0, 'a settled wait is unpublished')
  assert.deepEqual(waitCounts, [1, 0], 'unpublishing a session wait fires the hub change signal')
  offWait()
})

test('session_wait is not published when waitControl is absent', async () => {
  const h = harness()
  assert.equal(h.waitProviders.size, 0)
  const result = await h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, false)
})

/** A Session owned by the other workspace, reachable only with an explicit grant. */
function addForeignSession(h) {
  h.addSession('session-foreign', { meta: { cwd: OTHER_CWD } })
  h.workspaces[1].sessionIds.push('session-foreign')
}

test('workspace_id grants one cross-workspace call without allowCrossWorkspace', async () => {
  const h = harness()
  addForeignSession(h)

  await assert.rejects(
    () => h.tools.get('session_send').execute({ description: 'test', session_id: 'session-foreign', text: 'x' }, h.exec),
    /another workspace/
  )
  assert.equal(h.state.delivered.length, 0)

  const result = await h.tools.get('session_send').execute(
    { description: 'test', session_id: 'session-foreign', text: 'x', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(h.state.delivered.length, 1)
})

test('workspace_id must match the addressed session workspace', async () => {
  const h = harness()
  addForeignSession(h)
  await assert.rejects(
    () => h.tools.get('session_send').execute(
      { description: 'test', session_id: 'session-foreign', text: 'x', workspace_id: 'ws-demo' },
      h.exec
    ),
    /is not in workspace "Demo"/
  )
  await assert.rejects(
    () => h.tools.get('session_send').execute(
      { description: 'test', session_id: 'session-foreign', text: 'x', workspace_id: 'nope' },
      h.exec
    ),
    /not found\. Available:/
  )
  assert.equal(h.state.delivered.length, 0)
})

test('workspace_id works across wait, archive, and fork', async () => {
  const h = harness()
  addForeignSession(h)

  const wait = await h.tools.get('session_wait').execute(
    { description: 'test', session_id: 'session-foreign', workspace_id: 'ws-other', timeout_ms: 1000 },
    h.exec
  )
  assert.equal(wait.ok, true)
  assert.equal(wait.produced, false)

  const fork = await h.tools.get('session_fork').execute(
    { description: 'test', session_id: 'session-foreign', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(fork.ok, true)

  const archive = await h.tools.get('session_archive').execute(
    { description: 'test', session_id: 'session-foreign', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(archive.alreadyArchived, false)
})

test('session_exists reports workspaceMatches for an explicit workspace', async () => {
  const h = harness()
  addForeignSession(h)
  const exists = h.tools.get('session_exists')
  const matching = await exists.execute(
    { description: 'test', session_id: 'session-foreign', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(matching.exists, true)
  assert.equal(matching.workspaceMatches, true)
  const mismatching = await exists.execute(
    { description: 'test', session_id: 'session-foreign', workspace_id: 'ws-demo' },
    h.exec
  )
  assert.equal(mismatching.exists, true)
  assert.equal(mismatching.workspaceMatches, false)
})

test('workspace_list filters to one workspace with workspace_id', async () => {
  const h = harness()
  const result = await h.tools.get('workspace_list').execute({ description: 'test', workspace_id: 'ws-other' }, h.exec)
  assert.equal(result.total, 1)
  assert.equal(result.workspaces[0].id, 'ws-other')
})

test('session_create and session_move accept workspace_id as the target', async () => {
  const h = harness()
  const created = await h.tools.get('session_create').execute({ description: 'test', workspace_id: 'ws-other' }, h.exec)
  assert.equal(created.workspace, 'Other')
  assert.deepEqual(h.state.calls.find((call) => call.kind === 'create').request, {
    workspaceId: 'ws-other',
    agentPreset: 'standard'
  })

  const moved = await h.tools.get('session_move').execute(
    { description: 'test', session_id: 'session-source', workspace_id: 'Other' },
    h.exec
  )
  assert.equal(moved.rehomed, false, 'DSH 0.4 membership moves never rebuild the Session')
  assert.equal(moved.sessionId, 'session-source')
  assert.equal(moved.previousSessionId, undefined)
  assert.equal(h.state.persisted.length, 0)
  assert.ok(h.workspaces.find((workspace) => workspace.id === 'ws-other').sessionIds.includes('session-source'))
  assert.ok(!h.workspaces.find((workspace) => workspace.id === 'ws-demo').sessionIds.includes('session-source'))
})

test('session_send interrupt steers immediately without waiting', async () => {
  const h = harness({ config: { waitTimeoutMs: 1000 } })
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  const started = Date.now()
  const result = await h.tools.get('session_send').execute(
    { description: 'test', session_id: 'session-source', text: 'hi', delivery: 'queue', interrupt: true },
    h.exec
  )
  assert.ok(Date.now() - started < 900, 'sending never waits for the target turn')
  assert.equal(result.interrupt, true)
  assert.equal(result.delivery, 'steer', 'interrupt forces steer')
  assert.equal(result.messageId, h.state.delivered[0].message.id)
  assert.equal(h.state.delivered.length, 1)
  assert.equal(h.state.delivered[0].mode, 'steer')
})

test('session_wait rejects a wait that would close a wait cycle through the chain', async () => {
  const h = harness({ config: { waitTimeoutMs: 3000 } })
  h.addSession(SELF_ID)
  h.addSession('session-b')
  h.addSession('session-c')
  h.state.agents.set('session-b', h.agentFor('session-b', 'running'))
  h.state.agents.set('session-c', h.agentFor('session-c', 'running'))

  const execFor = (id) => ({
    agent: { id, session: { id, header: { cwd: CALLER_CWD } } },
    signal: new AbortController().signal
  })

  // A (SELF) waits on B, B waits on C — then C waiting on A would close the ring.
  const pendingA = h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-b', timeout_ms: 1500 }, h.exec)
  await new Promise((resolve) => setTimeout(resolve, 30))
  const pendingB = h.tools.get('session_wait').execute({ description: 'test', session_id: 'session-c', timeout_ms: 1500 }, execFor('session-b'))
  await new Promise((resolve) => setTimeout(resolve, 30))

  await assert.rejects(
    () => h.tools.get('session_wait').execute({ description: 'test', session_id: SELF_ID, timeout_ms: 1500 }, execFor('session-c')),
    /Wait cycle:.*deadlock/
  )

  // Let both pending waits finish so the test leaves no dangling promise.
  h.state.agents.set('session-b', h.agentFor('session-b', 'idle'))
  h.state.agents.set('session-c', h.agentFor('session-c', 'idle'))
  await pendingA
  await pendingB
})

test('the built-in local provider is registered with every operation', async () => {
  const h = harness({ sleepControl: {}, waitControl: {} })
  const registry = h.state.services.sessionProviders
  assert.ok(registry !== undefined)
  const local = registry.get('local')
  assert.equal(local.title, 'This machine')
  assert.equal(typeof local.provider.resolve, 'function')
  for (const operation of ['exists', 'info', 'list', 'subagents', 'search', 'active', 'stop', 'cancel', 'create', 'setInfo', 'model', 'compact', 'send', 'wait', 'fork', 'archive', 'unarchive', 'pin', 'move', 'cancelSleep', 'cancelWait', 'access']) {
    assert.equal(typeof local.provider[operation], 'function', operation)
  }
})

test('the local provider advertises exactly its implemented operations and syncs optional capabilities', async () => {
  const h = harness({ sleepControl: {}, waitControl: {} })
  const registry = h.state.services.sessionProviders
  const local = registry.get('local')
  assert.ok(local, 'the local provider is registered')
  assert.equal(local.namespace, 'local')
  assert.equal(local.title, 'This machine')
  const expected = PROVIDER_OPERATIONS.filter((operation) => !['remove', 'compact'].includes(operation))
  assert.deepEqual([...local.capabilities], expected, 'capabilities follow PROVIDER_OPERATIONS order without default-off tools')
  for (const operation of expected) {
    assert.equal(typeof local.provider[operation], 'function', 'local provider implements ' + operation)
    await assert.rejects(
      () => local.provider[operation]({}, h.exec),
      /description is required/,
      'local provider ' + operation + ' delegates to its registered tool contract'
    )
  }
  assert.equal(typeof local.provider.remove, 'function', 'deleteSession is available in the harness')
  assert.equal(local.capabilities.includes('remove'), false, 'default-off removal is not advertised')
  await assert.rejects(
    () => local.provider.remove({ description: 'must stay disabled' }, h.exec),
    /disabled in Session Utils settings/
  )
  assert.equal(typeof local.provider.compact, 'function', 'archived compaction keeps its provider method')
  assert.equal(local.capabilities.includes('compact'), false, 'archived compaction is not advertised while disabled')
  await assert.rejects(
    () => local.provider.compact({ description: 'must stay archived' }, h.exec),
    /disabled in Session Utils settings/
  )

  const enabled = await harnessWithDeleteTools({ sleepControl: {}, waitControl: {} })
  await enableTools(enabled, ['session_compact'])
  const enabledLocal = enabled.state.services.sessionProviders.get('local')
  assert.deepEqual([...enabledLocal.capabilities], PROVIDER_OPERATIONS, 'enabling archived and removal tools restores the full capability list in order')
  await assert.rejects(
    () => enabledLocal.provider.remove({ description: 'still needs a session' }, enabled.exec),
    /session_id must not be empty|session_id is required/
  )

  const missing = harness({ compaction: false })
  const withoutServices = missing.state.services.sessionProviders.get('local')
  for (const operation of ['compact', 'remove', 'cancelSleep', 'cancelWait']) {
    assert.equal(withoutServices.capabilities.includes(operation), false, 'default-off or missing optional service hides ' + operation)
  }
  for (const operation of ['cancelSleep', 'cancelWait']) {
    assert.equal(typeof withoutServices.provider[operation], 'undefined', 'missing optional service has no local method: ' + operation)
  }
  const enabledMissing = await harnessWithCompact({ compaction: false })
  const enabledMissingLocal = enabledMissing.state.services.sessionProviders.get('local')
  assert.equal(enabledMissingLocal.capabilities.includes('compact'), true, 'enabling archived compaction advertises compact even before service mount')
  assert.equal(typeof enabledMissingLocal.provider.compact, 'function')
  assert.deepEqual(
    [...enabledMissingLocal.capabilities],
    PROVIDER_OPERATIONS.filter((operation) => !['remove', 'cancelSleep', 'cancelWait'].includes(operation)),
    'capability order follows PROVIDER_OPERATIONS'
  )
})

test('the local provider resolves Session references and delegates read operations identically', async () => {
  const h = harness()
  h.addSession('session-root', {
    events: [
      { type: 'assistant/message', seq: 0, time: 1, data: { message: { content: [] }, usage: { inputTokens: 10, outputTokens: 5 } } },
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } }
    ]
  })
  h.addSession('session-child', {
    meta: { parentSession: 'session-root', origin: 'subagent' },
    summary: { parentSessionId: 'session-root', origin: 'subagent' },
    events: [
      { type: 'assistant/message', seq: 0, time: 1, data: { message: { content: [] }, usage: { inputTokens: 40, outputTokens: 8 } } }
    ]
  })
  h.addSession('session-grand', {
    meta: { parentSession: 'session-child', origin: 'subagent' },
    summary: { parentSessionId: 'session-child', origin: 'subagent' },
    events: [
      { type: 'assistant/message', seq: 0, time: 1, data: { message: { content: [] }, usage: { inputTokens: 3, outputTokens: 2 } } }
    ]
  })
  const local = h.state.services.sessionProviders.get('local')
  const root = await local.provider.resolve('session-root', { tool: 'test' })
  assert.deepEqual(root, { sessionId: 'session-root', path: ['session-root'], kind: 'session' })
  const child = await local.provider.resolve('session-root/session-child', { tool: 'test' })
  assert.deepEqual(child, {
    sessionId: 'session-child',
    parentId: 'session-root',
    path: ['session-root', 'session-child'],
    kind: 'subagent'
  })
  const flat = await local.provider.resolve('session-root/session-grand', { tool: 'test' })
  assert.equal(flat.sessionId, 'session-grand')
  assert.equal(flat.parentId, 'session-root')
  assert.equal(flat.flat, true)
  await assert.rejects(() => local.provider.resolve('', { tool: 'test' }), /session_id must be/)
  await assert.rejects(
    () => local.provider.resolve('session-root/session-missing', { tool: 'test' }),
    /not a valid subagent path/
  )

  const cases = [
    ['info', { session_id: 'session-root' }],
    ['list', { limit: 10 }],
    ['subagents', { session_id: 'session-root' }],
    ['totalUsage', { session_id: 'session-root' }],
    ['projections', { session_id: 'session-root' }],
    ['state', { session_id: 'session-root' }]
  ]
  const toolNames = {
    info: 'session_info',
    list: 'session_list',
    subagents: 'session_subagent_list',
    totalUsage: 'session_total_usage',
    projections: 'session_projections',
    state: 'session_state'
  }
  for (const [operation, args] of cases) {
    const description = 'local provider ' + operation + ' parity'
    const viaTool = await h.tools.get(toolNames[operation]).execute({ description, ...args }, h.exec)
    const viaProvider = await local.provider[operation]({ description, ...args }, h.exec)
    assert.deepEqual(viaProvider, viaTool, operation + ' returns the tool result unchanged')
  }

  const total = await local.provider.totalUsage({ description: 'local usage', session_id: 'session-root' }, h.exec)
  assert.equal(total.totals.totalTokens, 68)
  assert.equal(total.perSession.length, 3)
  assert.equal(total.purpose, 'local usage')
  const childTotal = await local.provider.totalUsage({ description: 'child usage', session_id: 'session-root/session-child' }, h.exec)
  assert.equal(childTotal.scope.mode, 'subagent')
  assert.equal(childTotal.totals.totalTokens, 53)
  assert.equal(childTotal.perSession.length, 2, 'a subagent provider target covers only its own subtree')
})

test('a namespaced reference dispatches the whole tool to a registered provider', async () => {
  const h = harness()
  const calls = []
  const provider = {
    async resolve(ref) {
      calls.push({ op: 'resolve', ref })
      return { sessionId: 'demo-1', kind: 'session' }
    },
    async info(args) {
      calls.push({ op: 'info', args })
      return {
        ok: true,
        sessionId: 'demo-1',
        namespace: 'demo',
        self: false,
        running: true,
        live: true,
        blank: false,
        archived: false,
        readable: true,
        stats: { events: 0, turns: 0, assistantMessages: 0, userMessages: 0, toolCalls: 0, toolResults: 0, textChars: 0 }
      }
    },
    async send(args) {
      calls.push({ op: 'send', args })
      return { ok: true, sessionId: 'demo-1', delivery: 'queue', messageId: 'message-demo-1', resumed: false, self: false, callback: false, interrupt: false }
    }
  }
  h.state.services.sessionProviders.register('demo', provider, { title: 'Demo' })
  const info = await h.tools.get('session_info').execute({ description: 'test', session_id: 'demo:abc' }, h.exec)
  assert.equal(info.sessionId, 'demo-1')
  assert.equal(info.purpose, 'test')
  assert.deepEqual(calls.map((call) => call.op), ['info'])
  assert.equal(calls[0].args.sessionId, 'abc')

  const sent = await h.tools.get('session_send').execute({ description: 'test', session_id: 'demo:abc', text: 'hello' }, h.exec)
  assert.equal(sent.messageId, 'message-demo-1')
  assert.equal(calls.at(-1).op, 'send')
  assert.equal(calls.at(-1).args.sessionId, 'abc')
})

test('a provider without the operation fails before doing anything', async () => {
  const h = harness()
  h.state.services.sessionProviders.register('mini', { async resolve(ref) { return { sessionId: ref } } })
  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'mini:abc' }, h.exec),
    /Provider "mini" does not implement info/
  )
  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'nope:abc' }, h.exec),
    /Unsupported Session namespace "nope".*registered namespaces are local/
  )
})

test('session_create delegates to a provider create when the parent is namespaced', async () => {
  const h = harness()
  const calls = []
  h.state.services.sessionProviders.register('demo', {
    async resolve(ref) { return { sessionId: ref } },
    async create(args) {
      calls.push(args)
      return { ok: true, sessionId: 'demo-child', mode: 'subagent', parentSessionId: args.parentSessionId }
    }
  })
  const created = await h.tools.get('session_create').execute(
    { description: 'test', parent_session_id: 'demo:p1', text: 'go' },
    h.exec
  )
  assert.equal(created.sessionId, 'demo-child')
  assert.equal(created.mode, 'subagent')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].parentSessionId, 'p1')
  assert.equal(calls[0].text, 'go')
})

test('a duplicate provider registration fails and keeps the built-in local provider', async () => {
  const h = harness()
  const registry = h.state.services.sessionProviders
  const local = registry.get('local')
  assert.equal(local.title, 'This machine')
  assert.throws(
    () => registry.register('local', { async resolve(ref) { return { sessionId: ref } } }),
    /already registered/
  )
  assert.equal(registry.get('local'), local)
  assert.equal(registry.get('local').title, 'This machine')
})

test('approvalSkips turns off the prompt for one write tool only', async () => {
  const h = harness({ mode: 'workspace-write', config: { approvalSkips: 'session_archive' } })
  h.addSession('session-target')
  const archived = await h.tools.get('session_archive').execute(
    { description: 'test', session_id: 'session-target' },
    h.exec
  )
  assert.equal(archived.ok, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)

  const second = harness({ mode: 'workspace-write', config: { approvalSkips: 'session_archive' } })
  second.addSession('session-target')
  const forked = await second.tools.get('session_fork').execute(
    { description: 'test', session_id: 'session-target' },
    second.exec
  )
  assert.equal(forked.ok, true)
  assert.equal(second.state.calls.filter((call) => call.kind === 'approval').length, 1)
})

test('approvalForce can require approval for a read tool', async () => {
  const forced = harness({ mode: 'workspace-write', config: { approvalForce: 'session_info' } })
  forced.addSession('session-target')
  const info = await forced.tools.get('session_info').execute(
    { description: 'test', session_id: 'session-target' },
    forced.exec
  )
  assert.equal(info.ok, true)
  assert.equal(forced.state.calls.filter((call) => call.kind === 'approval').length, 1)

  const plain = harness({ mode: 'workspace-write' })
  plain.addSession('session-target')
  await plain.tools.get('session_info').execute({ description: 'test', session_id: 'session-target' }, plain.exec)
  assert.equal(plain.state.calls.filter((call) => call.kind === 'approval').length, 0)
})
test('session_access changes access without approval at full access', async () => {
  const h = harness() // the caller runs at danger-full-access
  h.addSession('session-target')
  h.state.live.set('session-target', {
    id: 'session-target',
    seq: 5,
    appended: [],
    append(type, data) {
      this.appended.push({ type, data })
    }
  })
  const result = await h.tools.get('session_access').execute(
    { description: 'test', session_id: 'session-target', permission: 'workspace-write' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.equal(result.previousMode, 'danger-full-access')
  assert.equal(result.mode, 'workspace-write')
  assert.equal(result.approved, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
  assert.deepEqual(h.state.live.get('session-target').appended, [
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } }
  ])
})

test('session_access refuses the caller itself and skips a no-op change', async () => {
  const h = harness()
  h.addSession('session-target')
  h.state.live.set('session-target', {
    id: 'session-target',
    seq: 5,
    appended: [],
    append(type, data) {
      this.appended.push({ type, data })
    }
  })
  await assert.rejects(
    () => h.tools.get('session_access').execute(
      { description: 'test', session_id: SELF_ID, permission: 'read-only' },
      h.exec
    ),
    /Cannot change the caller/
  )
  const same = await h.tools.get('session_access').execute(
    { description: 'test', session_id: 'session-target', permission: 'danger-full-access' },
    h.exec
  )
  assert.equal(same.changed, false)
  assert.equal(same.approved, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_access asks for approval when the caller is confined', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-target')
  h.state.live.set('session-target', {
    id: 'session-target',
    seq: 5,
    appended: [],
    append(type, data) {
      this.appended.push({ type, data })
    }
  })
  const result = await h.tools.get('session_access').execute(
    { description: 'test', session_id: 'session-target', permission: 'read-only' },
    h.exec
  )
  assert.equal(result.approved, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
})

test('the settings page can turn the session_access approval off', async () => {
  const h = harness({ mode: 'workspace-write', config: { approvalSkips: 'session_access' } })
  h.addSession('session-target')
  h.state.live.set('session-target', {
    id: 'session-target',
    seq: 5,
    appended: [],
    append(type, data) {
      this.appended.push({ type, data })
    }
  })
  await h.tools.get('session_access').execute(
    { description: 'test', session_id: 'session-target', permission: 'read-only' },
    h.exec
  )
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_search stops once the match budget is reached', async () => {
  const h = harness()
  const events = Array.from({ length: 5 }, (_, index) => ({
    type: 'user/message',
    seq: index,
    time: 1000 + index,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: `alpha ${index}` }] }
  }))
  h.addSession('session-alpha', { events, summary: { updatedAt: 5000 } })

  const capped = await h.tools.get('session_search').execute(
    { description: 'test', pattern: 'alpha', mode: 'user_input', max_scan: 2, max_sessions: 1 },
    h.exec
  )
  assert.equal(capped.stoppedEarly, true)
  assert.equal(capped.total, 2)

  const unlimited = await h.tools.get('session_search').execute(
    { description: 'test', pattern: 'alpha', mode: 'user_input', max_scan: 0, max_sessions: 1 },
    h.exec
  )
  assert.equal(unlimited.stoppedEarly, false)
  assert.equal(unlimited.total, 5)
})

test('session_export writes a zip and session_import replays it into a new session', async () => {
  const h = harness()
  h.addSession('session-exported')
  const target = join(tmpdir(), `session-utils-export-${Date.now()}.zip`)
  const exported = await h.tools.get('session_export').execute(
    { description: 'test', session_id: 'session-exported', path: target, overwrite: true },
    h.exec
  )
  assert.equal(exported.ok, true)
  assert.equal(exported.events, 5)
  assert.ok(existsSync(target))
  assert.ok(readFileSync(target).length > 0)

  const imported = await h.tools.get('session_import').execute(
    { description: 'test', path: target },
    h.exec
  )
  assert.equal(imported.ok, true)
  assert.equal(imported.sessionId, 'session-new')
  assert.equal(imported.events, 5)
  const importRequest = h.state.calls.filter((call) => call.kind === 'create').at(-1).request
  assert.equal(importRequest.workspaceId, 'ws-demo', '0.4 import joins the caller workspace by id, not by cwd')
  assert.equal(importRequest.cwd, undefined)
  const live = h.state.live.get('session-new')
  assert.deepEqual(live.appended.map((entry) => entry.type), [
    'user/message',
    'turn/start',
    'assistant/message',
    'turn/end',
    'session/title'
  ])
})

test('session_set_info can apply title, model, and agent preset in one call', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.services.agentPresets = { select: async (agent, preset) => preset }
  const result = await h.tools.get('session_set_info').execute({
    description: 'test',
    session_id: 'session-source',
    title: 'Renamed',
    model: 'deepseek-pro',
    reasoning_effort: 'high',
    agent_preset: 'cordis'
  }, h.exec)
  assert.deepEqual(result.applied, ['model', 'agentPreset', 'title'])
  assert.equal(result.title, 'Renamed')
  assert.equal(result.model, 'deepseek-pro')
  assert.equal(result.reasoningEffort, 'high')
  assert.equal(result.agentPreset, 'cordis')
  const select = h.state.calls.find((call) => call.kind === 'selectModel').request
  assert.equal(select.provider, 'deepseek-official')
  assert.equal(select.model, 'deepseek-pro')
  assert.equal(select.reasoningEffort, 'high')
})

test('session_set_info requires at least one metadata field', async () => {
  const h = harness()
  h.addSession('session-source')
  await assert.rejects(
    () => h.tools.get('session_set_info').execute({ description: 'test', session_id: 'session-source' }, h.exec),
    /needs at least one of/
  )
})

test('session_active attributes a running subagent to its root session', async () => {
  const h = harness()
  h.addSession('session-root', { summary: { updatedAt: 100 } })
  h.addSession('session-child', {
    meta: { parentSession: 'session-root', origin: 'subagent' },
    summary: { parentSessionId: 'session-root', origin: 'subagent', updatedAt: 200 }
  })
  h.setAgentStatus('session-child', 'running')
  const result = await h.tools.get('session_active').execute({ description: 'test' }, h.exec)
  assert.equal(result.total, 1)
  assert.equal(result.sessions[0].sessionId, 'session-root')
  assert.deepEqual(result.sessions[0].via, ['session-child'])
  assert.deepEqual(result.sessions[0].runningSessions, ['session-child'])
})

test('session_stop cancels the running turn and discards the inbox', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  const result = await h.tools.get('session_stop').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.stopped, true)
  const call = h.state.calls.find((entry) => entry.kind === 'agentCancel')
  assert.ok(call, 'agent.cancel must be called')
  assert.deepEqual(call.cause, { kind: 'user' })
  assert.equal(call.options, undefined, 'stop must not pass keepInbox')
})

test('session_stop is a no-op for a session that is not running', async () => {
  const h = harness()
  h.addSession('session-source')
  const result = await h.tools.get('session_stop').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.stopped, false)
  assert.equal(result.running, false)
  assert.equal(h.state.calls.some((entry) => entry.kind === 'agentCancel'), false)
})

test('session_cancel uses the controller cancel path (the Stop button)', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  const result = await h.tools.get('session_cancel').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, true)
  assert.equal(result.accepted, true)
  const call = h.state.calls.find((entry) => entry.kind === 'cancel')
  assert.deepEqual(call.request, { sessionId: 'session-source' })
})

test('session_cancel is a no-op when the session is not running', async () => {
  const h = harness()
  h.addSession('session-source')
  const result = await h.tools.get('session_cancel').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.cancelled, false)
  assert.equal(result.accepted, false)
  assert.equal(h.state.calls.some((entry) => entry.kind === 'cancel'), false)
})

test('session_list offset skips rows while total stays the filtered count', async () => {
  const h = harness()
  h.addSession('session-p1', { summary: { updatedAt: 300 } })
  h.addSession('session-p2', { summary: { updatedAt: 200 } })
  h.addSession('session-p3', { summary: { updatedAt: 100 } })
  const all = await h.tools.get('session_list').execute({ description: 'test' }, h.exec)
  const page = await h.tools.get('session_list').execute({ description: 'test', offset: 1, limit: 1 }, h.exec)
  assert.equal(page.total, all.total)
  assert.equal(page.sessions.length, 1)
  assert.equal(page.sessions[0].sessionId, all.sessions[1].sessionId)
})

test('session_acquiesce_and_continue delivers the fixed plugin message to the caller', async () => {
  const h = harness()
  h.addSession(SELF_ID)
  const result = await h.tools.get('session_acquiesce_and_continue').execute(
    { description: 'test', mode: 'continue' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, SELF_ID)
  const delivery = h.state.delivered.find((entry) => entry.id === SELF_ID)
  assert.ok(delivery, 'the caller agent must receive the message')
  assert.equal(delivery.message.source.kind, 'cordis-host-runner')
  assert.match(textOfBlocks(delivery.message.content), /mode="continue"/)
})

test('session_jump_wait cancels the target waits through waitControl', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-source')
  const cancelled = []
  h.state.services.waitControl = {
    active: () => [{ kind: 'job', id: 'job-1', sessionId: 'session-source', jobId: 'bg-1' }],
    cancel: (selector, reason) => { cancelled.push({ selector, reason }); return 1 }
  }
  h.state.approvalOutcome = 'allowed-once'
  const result = await h.tools.get('session_jump_wait').execute(
    { description: 'test', session_id: 'session-source' },
    h.exec
  )
  assert.equal(result.cancelled, true)
  assert.equal(result.cancelledCount, 1)
  assert.equal(cancelled[0].selector.sessionId, 'session-source')
})

test('session_jump_wait is a no-op without waits and asks nothing', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.services.waitControl = { active: () => [], cancel: () => 0 }
  const result = await h.tools.get('session_jump_wait').execute(
    { description: 'test', session_id: 'session-source' },
    h.exec
  )
  assert.equal(result.cancelled, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_last_step returns the newest events and pages backwards', async () => {
  const h = harness()
  h.addSession('session-source')
  const newest = await h.tools.get('session_last_step').execute(
    { description: 'test', session_id: 'session-source', offset: 0, length: 2 },
    h.exec
  )
  assert.equal(newest.items.length, 2)
  assert.deepEqual(newest.items.map((item) => item.seq), [3, 4])
  const older = await h.tools.get('session_last_step').execute(
    { description: 'test', session_id: 'session-source', offset: 2, length: 2 },
    h.exec
  )
  assert.deepEqual(older.items.map((item) => item.seq), [1, 2])
})

test('session_total_usage sums a root tree and, for a subagent, only its own subtree', async () => {
  const h = harness()
  h.addSession('session-root', {
    events: [
      { type: 'assistant/message', seq: 0, time: 1, data: { message: { content: [] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 } } },
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } }
    ]
  })
  h.addSession('session-child', {
    meta: { parentSession: 'session-root', origin: 'subagent' },
    summary: { parentSessionId: 'session-root', origin: 'subagent' },
    events: [
      { type: 'assistant/message', seq: 0, time: 1, data: { message: { content: [] }, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } } }
    ]
  })
  const root = await h.tools.get('session_total_usage').execute({ description: 'test', session_id: 'session-root' }, h.exec)
  assert.equal(root.scope.mode, 'root')
  assert.equal(root.totals.inputTokens, 110)
  assert.equal(root.totals.totalTokens, 168)
  const child = await h.tools.get('session_total_usage').execute({ description: 'test', session_id: 'session-child' }, h.exec)
  assert.equal(child.scope.mode, 'subagent')
  assert.equal(child.totals.inputTokens, 100)
  assert.equal(child.perSession.length, 1)
})

test('Host usage API sums every descendant and reports recorded, pending and running counts', async () => {
  const h = harness({ webServer: true })
  const usageEvent = (usage, seq = 0) => ({ type: 'assistant/message', seq, time: 1, data: { message: { content: [] }, usage } })
  h.addSession('session-root', {
    events: [
      usageEvent({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 }),
      { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } }
    ]
  })
  h.addSession('session-child', {
    meta: { parentSession: 'session-root', origin: 'subagent' },
    summary: { parentSessionId: 'session-root', origin: 'subagent' },
    events: [usageEvent({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 })]
  })
  h.addSession('session-grand', {
    meta: { parentSession: 'session-child', origin: 'subagent' },
    summary: { parentSessionId: 'session-child', origin: 'subagent' },
    events: [usageEvent({ inputTokens: 1, outputTokens: 2 })]
  })
  h.addSession('session-pending', {
    meta: { parentSession: 'session-root', origin: 'subagent' },
    summary: { parentSessionId: 'session-root', origin: 'subagent' },
    events: [{ type: 'user/message', seq: 0, time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] } }]
  })
  h.state.agents.set('session-child', h.agentFor('session-child', 'running'))
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token }
  const usageUrl = '/session-utils/api/usage'

  let res = await callApi(h, usageUrl, { method: 'POST', headers })
  assert.equal(res.status, 405)
  res = await callApi(h, usageUrl, { headers })
  assert.equal(res.status, 400)
  assert.match(res.payload, /session_id is required/)
  res = await callApi(h, usageUrl, { url: usageUrl + '?session_id=session-root' })
  assert.equal(res.status, 403, 'usage route requires the page token')
  res = await callApi(h, usageUrl, {
    url: usageUrl + '?session_id=session-root',
    headers: { 'x-dsh-session-utils': 'wrong-token' }
  })
  assert.equal(res.status, 403)

  res = await callApi(h, usageUrl, { url: usageUrl + '?session_id=session-root', headers })
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.payload)
  assert.equal(payload.ok, true)
  assert.equal(payload.sessionId, 'session-root')
  assert.equal(payload.mode, 'root')
  assert.deepEqual(payload.scope, { mode: 'root', sessions: 4, readable: 4, unreadable: 0 })
  assert.equal(payload.main.totalTokens, 18)
  assert.equal(payload.main.inputTokens, 10)
  assert.equal(payload.main.outputTokens, 5)
  assert.equal(payload.main.cacheReadTokens, 2)
  assert.equal(payload.main.cacheWriteTokens, 1)
  assert.deepEqual(payload.subagents, {
    sessions: 3,
    recorded: 2,
    pending: 1,
    running: 1,
    tokens: 153
  })
  assert.equal(payload.totals.totalTokens, 171)

  const viaTool = await h.tools.get('session_total_usage').execute(
    { description: 'compare Host API with the tool', session_id: 'session-root' },
    h.exec
  )
  assert.deepEqual(payload.totals, viaTool.totals, 'the panel API and session_total_usage share one aggregator')
  assert.equal(payload.totals.totalTokens, 171)

  res = await callApi(h, usageUrl, { url: usageUrl + '?session_id=session-child', headers })
  const childPayload = JSON.parse(res.payload)
  assert.equal(childPayload.mode, 'subagent')
  assert.equal(childPayload.subagents.sessions, 1, 'a subagent target counts only its descendants')
  assert.equal(childPayload.subagents.tokens, 3)
  assert.equal(childPayload.main.totalTokens, 150)

  res = await callApi(h, usageUrl, { url: usageUrl + '?session_id=session-missing', headers })
  assert.equal(res.status, 404)
  assert.match(res.payload, /not found/)
})

function textOfBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
}

test('session_approval_pass is gated by the setting and can pass a pending approval', async () => {
  const closed = harness()
  await assert.rejects(
    () => closed.tools.get('session_approval_pass').execute({ description: 'inspect', session_id: 'session-x' }, closed.exec),
    /allowCrossSessionApproval/
  )

  const h = harness({ config: { allowCrossSessionApproval: true } })
  const outcomes = []
  h.state.services.typertGateway.pendingRemoteEvents.set('approval-1', {
    id: 'approval-1',
    frame: {
      event: 'approval/request',
      agentId: 'session-x',
      request: { toolName: 'pwsh', reason: 'run the build' }
    },
    settle: (outcome) => outcomes.push(outcome)
  })

  const query = await h.tools.get('session_approval_pass').execute(
    { description: 'inspect the blocked session', session_id: 'session-x' },
    h.exec
  )
  assert.equal(query.waiting, true)
  assert.equal(query.count, 1)
  assert.equal(query.pending[0].toolName, 'pwsh')
  assert.equal(query.pending[0].reason, 'run the build')

  const passed = await h.tools.get('session_approval_pass').execute(
    { description: 'approve the blocked session', session_id: 'session-x', allow: true },
    h.exec
  )
  assert.equal(passed.passed, 1)
  assert.deepEqual(outcomes, [{ kind: 'result', value: 'allowed-once' }])

  const after = await h.tools.get('session_approval_pass').execute(
    { description: 'confirm it cleared', session_id: 'session-x' },
    h.exec
  )
  assert.equal(after.waiting, false)
  assert.equal(after.count, 0)
})

test('the plugin API executes the same operations as the tools and exposes provider registration', async () => {
  const h = harness()
  const api = h.state.services.sessionUtils
  assert.equal(typeof api?.execute, 'function', 'sessionUtils service is provided')
  assert.equal(typeof api.version, 'string')
  assert.equal(typeof api.operations, 'function')

  const operations = api.operations()
  assert.ok(operations.includes('session_info'))
  assert.ok(operations.includes('session_send'))
  assert.ok(operations.includes('session_approval_pass'))

  const described = api.describe('session_info')
  assert.equal(described.name, 'session_info')
  assert.ok(described.parameters)

  const result = await api.execute(
    'session_info',
    { description: 'plugin API smoke test', session_id: 'session-source' },
    { agent: h.exec.agent, signal: h.exec.signal }
  )
  assert.equal(result.ok, true)
  assert.equal(result.purpose, 'plugin API smoke test')

  await assert.rejects(
    () => api.execute('session_info', { session_id: 'session-source' }, { agent: h.exec.agent }),
    /description is required/
  )
  await assert.rejects(
    () => api.execute('session_list', { description: 'missing agent' }),
    /requires the caller's Agent/
  )
  await assert.rejects(
    () => api.execute('no-such-operation', { description: 'unknown' }, { agent: h.exec.agent }),
    /Unknown session-utils operation/
  )
  await assert.rejects(
    () => api.execute('session_list', null, { agent: h.exec.agent }),
    /requires an argument object/
  )
  assert.equal(api.describe('no-such-operation'), undefined)

  const report = api.providers.register('api-smoke', { resolve: (ref) => ({ ref }) }, { title: 'API smoke' })
  assert.equal(report.namespace, 'api-smoke')
  assert.equal(report.title, 'API smoke')
  assert.equal(api.providers.has('api-smoke'), true)
  assert.equal(api.providers.get('api-smoke').namespace, 'api-smoke')
  assert.equal(typeof api.providers.local, 'function')
  const local = api.providers.local()
  assert.equal(typeof local.resolve, 'function', 'the local backend object is returned')
  assert.equal(local, api.providers.get('local').provider)
  assert.ok(api.providers.get('local').capabilities.includes('list'))
  assert.ok(api.providers.namespaces().includes('api-smoke'))
  api.providers.unregister('api-smoke')
  assert.equal(api.providers.has('api-smoke'), false)
})


// ── DSH 0.3 session manager: pins, unarchive, workspace archive ─────────────

test('session_list lists pinned Sessions first and marks them', async () => {
  const h = harness({ pinned: ['session-pinned-old', 'session-pinned-new'] })
  h.addSession('session-pinned-old', { summary: { updatedAt: 1500 } })
  h.addSession('session-pinned-new', { summary: { updatedAt: 1800 } })
  h.addSession('session-recent', { summary: { updatedAt: 5000 } })
  h.addSession('session-tie-b', { summary: { updatedAt: 1000 } })
  h.addSession('session-tie-a', { summary: { updatedAt: 1000 } })
  const result = await h.tools.get('session_list').execute({ description: 'test', limit: 10 }, h.exec)
  assert.deepEqual(result.sessions.map((row) => row.sessionId), [
    'session-pinned-new',
    'session-pinned-old',
    'session-recent',
    'session-source',
    'session-tie-a',
    'session-tie-b'
  ])
  assert.deepEqual(result.sessions.slice(0, 2).map((row) => row.pinned), [true, true])
  assert.equal(result.sessions[2].pinned, false)
  const page = await h.tools.get('session_list').execute({ description: 'test', limit: 1, offset: 1 }, h.exec)
  assert.deepEqual(page.sessions.map((row) => row.sessionId), ['session-pinned-old'])
  assert.equal(page.sessions[0].pinned, true)
  assert.equal(page.total, 6)
})

test('session_list hides side-origin Sessions by default like the session manager', async () => {
  const h = harness()
  h.addSession('session-side', { meta: { origin: 'side' } })
  const hidden = await h.tools.get('session_list').execute({ description: 'test' }, h.exec)
  assert.equal(hidden.sessions.some((row) => row.sessionId === 'session-side'), false)
  const withSubagents = await h.tools.get('session_list').execute({ description: 'test', include_subagents: true }, h.exec)
  assert.equal(withSubagents.sessions.some((row) => row.sessionId === 'session-side'), false)
  const shown = await h.tools.get('session_list').execute({ description: 'test', include_side: true }, h.exec)
  const side = shown.sessions.find((row) => row.sessionId === 'session-side')
  assert.equal(side.origin, 'side')
  assert.equal(side.pinned, false)
})

test('session_info reports whether the Session is pinned', async () => {
  const h = harness({ pinned: ['session-source'] })
  const info = await h.tools.get('session_info').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(info.pinned, true)
  h.addSession(SELF_ID)
  const self = await h.tools.get('session_info').execute({ description: 'test' }, h.exec)
  assert.equal(self.pinned, false)
})

test('session_unarchive restores an archived Session and is a no-op otherwise', async () => {
  const h = harness({ mode: 'workspace-write', archived: ['session-source'] })
  const result = await h.tools.get('session_unarchive').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(result.ok, true)
  assert.equal(result.wasArchived, true)
  assert.equal(result.archived, false)
  assert.equal(result.title, 'session-source title')
  assert.equal(h.state.archived.has('session-source'), false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'unarchive').length, 1)
  const approvals = h.state.calls.filter((call) => call.kind === 'approval')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].request.toolName, 'session_unarchive')
  assert.match(approvals[0].request.displayReason.en, /not pinned again/i)

  const again = await h.tools.get('session_unarchive').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(again.wasArchived, false)
  assert.equal(again.archived, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'unarchive').length, 1)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
})

test('session_unarchive respects the workspace boundary and rejects subagent Sessions', async () => {
  const h = harness({ archived: ['session-other', 'session-sub'] })
  h.addSession('session-other', { meta: { cwd: OTHER_CWD } })
  h.addSession('session-sub', { meta: { origin: 'subagent' } })
  await assert.rejects(
    () => h.tools.get('session_unarchive').execute({ description: 'test', session_id: 'session-other' }, h.exec),
    /another workspace/
  )
  await assert.rejects(
    () => h.tools.get('session_unarchive').execute({ description: 'test', session_id: 'session-sub' }, h.exec),
    /subagent session/
  )
  const allowed = await h.tools.get('session_unarchive').execute(
    { description: 'test', session_id: 'session-other', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(allowed.wasArchived, true)
  assert.equal(h.state.archived.has('session-other'), false)
})

test('session_pin pins at the head, unpins, and reports no-op calls', async () => {
  const h = harness({ pinned: ['session-pinned-existing'] })
  h.addSession('session-pinned-existing')
  const pin = h.tools.get('session_pin')
  const first = await pin.execute({ description: 'test', session_id: 'session-source', action: 'pin' }, h.exec)
  assert.equal(first.pinned, true)
  assert.equal(first.changed, true)
  assert.deepEqual(first.pinnedSessionIds, ['session-source', 'session-pinned-existing'])
  assert.equal(first.title, 'session-source title')
  assert.equal(h.state.pinned[0], 'session-source')
  const repeat = await pin.execute({ description: 'test', session_id: 'session-source', action: 'pin' }, h.exec)
  assert.equal(repeat.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'pin').length, 1)
  const unpin = await pin.execute({ description: 'test', session_id: 'session-source', action: 'unpin' }, h.exec)
  assert.equal(unpin.pinned, false)
  assert.equal(unpin.changed, true)
  assert.deepEqual(unpin.pinnedSessionIds, ['session-pinned-existing'])
  const again = await pin.execute({ description: 'test', session_id: 'session-source', action: 'unpin' }, h.exec)
  assert.equal(again.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'unpin').length, 1)
  await assert.rejects(
    () => pin.execute({ description: 'test', session_id: 'session-source', action: 'toggle' }, h.exec),
    /must be "pin" or "unpin"/
  )
})

test('session_pin refuses archived and subagent Sessions and asks a confined caller once per change', async () => {
  const h = harness({ mode: 'workspace-write', archived: ['session-archived'] })
  h.addSession('session-archived')
  h.addSession('session-sub', { meta: { origin: 'subagent' } })
  const pin = h.tools.get('session_pin')
  await assert.rejects(
    () => pin.execute({ description: 'test', session_id: 'session-archived', action: 'pin' }, h.exec),
    /is archived; unarchive it before pinning/
  )
  await assert.rejects(
    () => pin.execute({ description: 'test', session_id: 'session-sub', action: 'pin' }, h.exec),
    /cannot be pinned/
  )
  assert.equal(h.state.calls.filter((call) => call.kind === 'pin').length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
  const result = await pin.execute({ description: 'test', session_id: 'session-source', action: 'pin' }, h.exec)
  assert.equal(result.pinned, true)
  const approvals = h.state.calls.filter((call) => call.kind === 'approval')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].request.toolName, 'session_pin')
  assert.match(approvals[0].request.displayReason.en, /Pin Session session-source/)
  const unpin = await pin.execute({ description: 'test', session_id: 'session-source', action: 'unpin' }, h.exec)
  assert.equal(unpin.changed, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 2)
  const repeat = await pin.execute({ description: 'test', session_id: 'session-source', action: 'unpin' }, h.exec)
  assert.equal(repeat.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 2)
})

test('session_pin treats workspace_id as the explicit cross-workspace grant', async () => {
  const h = harness()
  h.addSession('session-other', { meta: { cwd: OTHER_CWD } })
  const pin = h.tools.get('session_pin')
  await assert.rejects(
    () => pin.execute({ description: 'test', session_id: 'session-other', action: 'pin' }, h.exec),
    /another workspace/
  )
  const result = await pin.execute(
    { description: 'test', session_id: 'session-other', action: 'pin', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(result.pinned, true)
  assert.equal(h.state.pinned[0], 'session-other')
})

test('workspace_archive_sessions archives every unarchived member and returns the ids', async () => {
  const h = harness({ mode: 'workspace-write', archived: ['session-already'], pinned: ['session-source'] })
  h.addSession('session-already')
  h.addSession('session-extra')
  h.workspaces[0].sessionIds.push('session-extra', 'session-already')
  const result = await h.tools.get('workspace_archive_sessions').execute({ description: 'test', workspace_id: 'Demo' }, h.exec)
  assert.equal(result.ok, true)
  assert.equal(result.workspaceId, 'ws-demo')
  assert.equal(result.workspaceTitle, 'Demo')
  assert.deepEqual(result.archivedSessionIds, ['session-source', SELF_ID, 'session-extra'])
  assert.equal(result.total, 3)
  assert.equal(h.state.archived.has('session-source'), true)
  assert.equal(h.state.archived.has('session-extra'), true)
  assert.equal(h.state.archived.has('session-already'), true)
  assert.equal(h.state.pinned.includes('session-source'), false)
  const call = h.state.calls.find((entry) => entry.kind === 'archiveAll')
  assert.equal(call.workspaceId, 'ws-demo')
  const approvals = h.state.calls.filter((entry) => entry.kind === 'approval')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].request.toolName, 'workspace_archive_sessions')
})

test('workspace_archive_sessions skips empty workspaces without asking and requires a workspace', async () => {
  const h = harness({ mode: 'read-only' })
  await assert.rejects(
    () => h.tools.get('workspace_archive_sessions').execute({ description: 'test' }, h.exec),
    /workspace_id is required/
  )
  const empty = await h.tools.get('workspace_archive_sessions').execute({ description: 'test', workspace_id: 'Other' }, h.exec)
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.archivedSessionIds, [])
  assert.equal(h.state.calls.filter((entry) => entry.kind === 'archiveAll').length, 0)
  assert.equal(h.state.calls.filter((entry) => entry.kind === 'approval').length, 0)
})

test('workspace_archive_sessions refuses the whole batch when any member is active', async () => {
  const h = harness({
    archiveAllActive: [
      { sessionId: 'session-source', activity: [{ kind: 'turn' }] },
      { sessionId: 'session-extra', activity: [{ kind: 'job', items: [{ id: 'job-1', label: 'Nightly build' }] }] }
    ]
  })
  h.addSession('session-extra')
  h.workspaces[0].sessionIds.push('session-extra')
  await assert.rejects(
    () => h.tools.get('workspace_archive_sessions').execute({ description: 'test', workspace_id: 'ws-demo' }, h.exec),
    (error) => {
      assert.match(error.message, /session-source \(turn\); session-extra \(job \[Nightly build\]\)/)
      assert.match(error.message, /Nothing was archived and no work was stopped/)
      assert.match(error.message, /session_archive with stop_activity=true/)
      return true
    }
  )
  assert.equal(h.state.archived.has('session-source'), false)
  assert.equal(h.state.archived.has('session-extra'), false)
  assert.equal(h.state.calls.filter((entry) => entry.kind === 'approval').length, 0)
})

test('pin and unarchive dispatch to a namespaced provider', async () => {
  const h = harness()
  const calls = []
  h.state.services.sessionProviders.register('demo', {
    async resolve(ref) {
      return { sessionId: ref }
    },
    async pin(args) {
      calls.push({ op: 'pin', args })
      return { ok: true, sessionId: args.sessionId, pinned: true, changed: true, pinnedSessionIds: [args.sessionId] }
    },
    async unarchive(args) {
      calls.push({ op: 'unarchive', args })
      return { ok: true, sessionId: args.sessionId, archived: false, wasArchived: true }
    }
  })
  const pinned = await h.tools.get('session_pin').execute({ description: 'test', session_id: 'demo:abc', action: 'pin' }, h.exec)
  assert.equal(pinned.pinned, true)
  const unarchived = await h.tools.get('session_unarchive').execute({ description: 'test', session_id: 'demo:abc' }, h.exec)
  assert.equal(unarchived.wasArchived, true)
  assert.deepEqual(calls.map((call) => call.op), ['pin', 'unarchive'])
  assert.equal(calls[0].args.sessionId, 'abc')
  assert.equal(calls[0].args.action, 'pin')
})

test('the plugin API lists and executes the new session manager operations', async () => {
  const h = harness()
  const api = h.state.services.sessionUtils
  for (const operation of ['session_pin', 'session_unarchive', 'workspace_archive_sessions']) {
    assert.ok(api.operations().includes(operation), operation)
    assert.equal(api.describe(operation).name, operation)
  }
  const pinned = await api.execute(
    'session_pin',
    { description: 'plugin API pin', session_id: 'session-source', action: 'pin' },
    { agent: h.exec.agent, signal: h.exec.signal }
  )
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.purpose, 'plugin API pin')
})


test('workspace_archive_sessions explains when the calling Session blocks its own workspace', async () => {
  const h = harness({ archiveAllActive: [{ sessionId: SELF_ID, activity: [{ kind: 'turn' }] }] })
  await assert.rejects(
    () => h.tools.get('workspace_archive_sessions').execute({ description: 'test', workspace_id: 'ws-demo' }, h.exec),
    /The calling Session session-self is active while it runs this tool/
  )
})

/** An in-memory fake of the Host sessionStatus service (reading records + marks). */
function fakeSessionStatus(initial = []) {
  const records = new Map(initial.map((record) => [record.sessionId, { ...record }]))
  const marks = []
  const service = {
    records,
    marks,
    async mark(sessionId, action) {
      marks.push({ sessionId, action })
      const record = records.get(sessionId) ?? { completedTurn: 0, failed: false, readTurn: 0, manualUnread: false }
      records.set(sessionId, {
        ...record,
        manualUnread: action.type === 'acknowledge' ? record.manualUnread : action.type === 'unread',
        readTurn: action.type === 'unread'
          ? record.readTurn
          : Math.max(record.readTurn, Math.min(action.throughTurn, record.completedTurn))
      })
    },
    follow(signal) {
      const snapshot = [...records.entries()].map(([sessionId, record]) => ({ sessionId, ...record }))
      return (async function* () {
        try {
          yield { type: 'baseline', items: snapshot }
          await new Promise((resolve) => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', resolve, { once: true })
          })
        } finally {
          // Iterator closed after the baseline snapshot.
        }
      })()
    }
  }
  return service
}

test('session_list and session_info expose reading, pending interaction, and schedule status', async () => {
  const h = harness()
  h.addSession(SELF_ID)
  h.state.services.sessionStatus = fakeSessionStatus([
    { sessionId: 'session-source', completedTurn: 3, failed: true, readTurn: 2, manualUnread: false },
    { sessionId: SELF_ID, completedTurn: 1, failed: false, readTurn: 1, manualUnread: true }
  ])
  h.state.services.schedule = {
    async catalog() {
      return [
        {
          id: 'sch-active', title: 'Morning check', kind: 'cron', status: 'active',
          target: { kind: 'session', sessionId: 'session-source' },
          scheduledAt: '2026-12-16T01:00:00.000Z', deliveryFloorEndsAt: '2026-12-16T01:01:00.000Z'
        },
        { id: 'sch-paused', title: 'Paused', kind: 'daily', status: 'paused', target: { kind: 'session', sessionId: 'session-source' }, scheduledAt: '2026-12-16T02:00:00.000Z' },
        { id: 'sch-new', title: 'Fresh each run', kind: 'every', status: 'active', target: { kind: 'new', create: {} }, scheduledAt: '2026-12-16T03:00:00.000Z' }
      ]
    }
  }
  h.state.services.typertGateway.pendingRemoteEvents.set('pending-approval', {
    frame: { event: 'approval/request', agentId: 'session-source', request: { toolName: 'demo' } }
  })
  const listed = await h.tools.get('session_list').execute({ description: 'test' }, h.exec)
  const source = listed.sessions.find((session) => session.sessionId === 'session-source')
  assert.equal(source.unread, true)
  assert.equal(source.failed, true)
  assert.equal(source.pendingInteraction, 'approval')
  assert.equal(source.schedules.length, 1)
  assert.equal(source.schedules[0].id, 'sch-active')
  assert.equal(source.schedules[0].nextRunAt, '2026-12-16T01:01:00.000Z')
  const self = listed.sessions.find((session) => session.sessionId === SELF_ID)
  assert.equal(self.unread, true)
  assert.equal(self.failed, false)
  assert.equal(Object.hasOwn(self, 'pendingInteraction'), false)
  assert.deepEqual(self.schedules, [])
  const info = await h.tools.get('session_info').execute({ description: 'test', session_id: 'session-source' }, h.exec)
  assert.equal(info.unread, true)
  assert.equal(info.failed, true)
  assert.equal(info.pendingInteraction, 'approval')
  assert.equal(info.schedules.length, 1)
  assert.equal(info.schedules[0].id, 'sch-active')
})

test('session_list reports a plan review from the live userQuestions projection', async () => {
  const h = harness()
  h.addSession('session-source')
  const live = { id: 'session-source' }
  h.state.live.set('session-source', live)
  const originalStateOf = h.ctx.sessionProjections.stateOf
  h.ctx.sessionProjections.stateOf = (session, key) => {
    if (key === 'userQuestions') return { active: [{ callId: 'call-plan', questions: [{ intent: { kind: 'plan-review' } }], state: 'open' }], settled: [] }
    return originalStateOf(session, key)
  }
  const listed = await h.tools.get('session_list').execute({ description: 'test' }, h.exec)
  const source = listed.sessions.find((session) => session.sessionId === 'session-source')
  assert.equal(source.pendingInteraction, 'plan-review')
})

test('session_mark shares read/unread state through the Host sessionStatus service', async () => {
  const h = harness()
  const status = fakeSessionStatus([
    { sessionId: 'session-source', completedTurn: 4, failed: false, readTurn: 2, manualUnread: false }
  ])
  h.state.services.sessionStatus = status
  const mark = h.tools.get('session_mark')
  let result = await mark.execute({ description: 'mark unread', session_id: 'session-source', action: 'unread' }, h.exec)
  assert.equal(result.unread, true)
  assert.equal(result.manualUnread, true)
  assert.deepEqual(status.marks.at(-1).action, { type: 'unread' })
  result = await mark.execute({ description: 'mark read', session_id: 'session-source', action: 'read' }, h.exec)
  assert.deepEqual(status.marks.at(-1).action, { type: 'read', throughTurn: 4 })
  assert.equal(result.unread, false)
  assert.equal(result.readTurn, 4)
  assert.equal(result.manualUnread, false)
  status.records.set('session-source', { completedTurn: 4, failed: false, readTurn: 1, manualUnread: true })
  result = await mark.execute({ description: 'partial read', session_id: 'session-source', action: 'read', through_turn: 2 }, h.exec)
  assert.deepEqual(status.marks.at(-1).action, { type: 'read', throughTurn: 2 })
  assert.equal(result.readTurn, 2)
  assert.equal(result.manualUnread, false)
  assert.equal(result.unread, true, 'turn 3 and 4 remain unread')
  assert.equal(h.state.calls.some((call) => call.kind === 'approval'), false, 'read marks are not approval-gated by default')
})

test('workspace_create registers an existing directory once', async () => {
  const h = harness()
  const create = h.tools.get('workspace_create')
  let result = await create.execute({ description: 'create', path: FRESH_CWD, title: 'Fresh title' }, h.exec)
  assert.equal(result.created, true)
  assert.equal(result.workspace.id, 'ws-new')
  assert.equal(result.workspace.title, 'Fresh title')
  assert.equal(result.workspace.path, FRESH_CWD)
  assert.equal(h.workspaces[0].id, 'ws-new', 'new workspaces are prepended to durable order')
  assert.ok(h.state.calls.some((call) => call.kind === 'workspaceCreate' && call.path === FRESH_CWD && call.title === 'Fresh title'))
  const approvalsBefore = h.state.calls.filter((call) => call.kind === 'approval').length
  result = await create.execute({ description: 'again', path: FRESH_CWD, title: 'Ignored' }, h.exec)
  assert.equal(result.created, false)
  assert.equal(result.workspace.title, 'Fresh title')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, approvalsBefore, 'reusing an existing workspace needs no approval')
})

test('workspace_rename allows duplicate non-blank titles and skips no-op writes', async () => {
  const h = harness()
  const rename = h.tools.get('workspace_rename')
  let result = await rename.execute({ description: 'rename', workspace_id: 'ws-other', title: '  Renamed  ' }, h.exec)
  assert.equal(result.changed, true)
  assert.equal(result.workspace.title, 'Renamed')
  assert.equal(h.workspaces[1].title, 'Renamed')
  const approvalsBefore = h.state.calls.filter((call) => call.kind === 'approval').length
  result = await rename.execute({ description: 'duplicate', workspace_id: 'ws-other', title: 'Demo' }, h.exec)
  assert.equal(result.changed, true, 'DSH 0.4 accepts another workspace title')
  assert.equal(h.workspaces[1].title, 'Demo')
  assert.equal(h.workspaces[0].title, 'Demo')
  await assert.rejects(rename.execute({ description: 'blank', workspace_id: 'ws-other', title: '   ' }, h.exec), /non-blank title/)
  result = await rename.execute({ description: 'noop', workspace_id: 'ws-other', title: 'Demo' }, h.exec)
  assert.equal(result.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, approvalsBefore)
  await assert.rejects(rename.execute({ description: 'missing', workspace_id: 'ws-none', title: 'X' }, h.exec), /not found/)
})

test('workspace_move follows insertBefore order and skips unchanged moves', async () => {
  const h = harness()
  const move = h.tools.get('workspace_move')
  let result = await move.execute({ description: 'move', workspace_id: 'ws-other', before_workspace_id: 'ws-demo' }, h.exec)
  assert.equal(result.moved, true)
  assert.deepEqual(result.workspaceIds, ['ws-other', 'ws-demo'])
  assert.deepEqual(h.workspaces.map((workspace) => workspace.id), ['ws-other', 'ws-demo'])
  const movesBefore = h.state.calls.filter((call) => call.kind === 'workspaceMove').length
  result = await move.execute({ description: 'same', workspace_id: 'ws-other', before_workspace_id: 'ws-demo' }, h.exec)
  assert.equal(result.moved, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'workspaceMove').length, movesBefore)
  result = await move.execute({ description: 'append', workspace_id: 'ws-other' }, h.exec)
  assert.equal(result.moved, true)
  assert.deepEqual(result.workspaceIds, ['ws-demo', 'ws-other'])
  await assert.rejects(move.execute({ description: 'bad anchor', workspace_id: 'ws-other', before_workspace_id: 'ws-none' }, h.exec), /not found/)
})

test('workspace_delete removes only the registration and reports the remaining order', async () => {
  const h = harness()
  const result = await h.tools.get('workspace_delete').execute({ description: 'remove', workspace_id: 'ws-other' }, h.exec)
  assert.equal(result.deleted, true)
  assert.equal(result.workspaceId, 'ws-other')
  assert.deepEqual(result.workspaceIds, ['ws-demo'])
  assert.deepEqual(h.workspaces.map((workspace) => workspace.id), ['ws-demo'])
  assert.ok(h.state.calls.some((call) => call.kind === 'workspaceDelete' && call.id === 'ws-other'))
  await assert.rejects(h.tools.get('workspace_delete').execute({ description: 'again', workspace_id: 'ws-other' }, h.exec), /not found/)
})

test('session_create reuses a compatible blank Session only when reuse_blank is true', async () => {
  const h = harness()
  h.addSession('session-blank', {
    events: [],
    summary: { blank: true, running: false, cwd: CALLER_CWD, updatedAt: 2000, projections: { values: { agentPreset: 'standard' } } }
  })
  h.workspaces[0].sessionIds.push('session-blank')
  const create = h.tools.get('session_create')
  let result = await create.execute({ description: 'reuse blank', reuse_blank: true }, h.exec)
  assert.equal(result.reused, true)
  assert.equal(result.sessionId, 'session-blank')
  const reusedCall = h.state.calls.filter((call) => call.kind === 'create').at(-1)
  assert.equal(reusedCall.request.sessionId, 'session-blank')
  assert.equal(reusedCall.request.workspaceId, 'ws-demo')
  assert.ok(h.state.live.get('session-blank').appended.some((entry) => entry.type === 'sandbox/mode'))
  result = await create.execute({ description: 'fresh default' }, h.exec)
  assert.equal(result.reused, false)
  assert.equal(result.sessionId, 'session-new')
  const freshCall = h.state.calls.filter((call) => call.kind === 'create').at(-1)
  assert.equal(Object.hasOwn(freshCall.request, 'sessionId'), false, 'default creation never names a blank Session')
  await assert.rejects(
    create.execute({ description: 'subagent plus reuse', parent_session_id: 'session-source', text: 'hi', reuse_blank: true }, h.exec),
    /cannot be combined with parent_session_id/
  )
})

test('local:self expands to the calling Session across read, mark, send, and create paths', async () => {
  const h = harness()
  h.addSession(SELF_ID)
  const info = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:self' }, h.exec)
  assert.equal(info.sessionId, SELF_ID)
  assert.equal(info.self, true)

  const status = fakeSessionStatus([
    { sessionId: SELF_ID, completedTurn: 2, failed: false, readTurn: 2, manualUnread: false }
  ])
  h.state.services.sessionStatus = status
  const marked = await h.tools.get('session_mark').execute({ description: 'test', session_id: 'local:self', action: 'unread' }, h.exec)
  assert.equal(marked.sessionId, SELF_ID)
  assert.equal(status.marks[0].sessionId, SELF_ID)
  assert.equal(marked.unread, true)

  const sent = await h.tools.get('session_send').execute({ description: 'test', session_id: 'local:self', text: 'alias note' }, h.exec)
  assert.equal(sent.sessionId, SELF_ID)
  assert.equal(sent.self, true)
  assert.equal(h.state.calls.some((call) => call.kind === 'approval'), false, 'sending to the expanded self needs no approval')

  const subagent = await h.tools.get('session_create').execute({ description: 'test', parent_session_id: 'local:self', text: 'subtask' }, h.exec)
  assert.equal(subagent.mode, 'subagent')
  assert.equal(subagent.parentSessionId, SELF_ID)
})

test('the alias is also expanded through the plugin API and local provider', async () => {
  const h = harness()
  h.addSession(SELF_ID)
  const api = h.ctx.get('sessionUtils')
  const info = await api.execute('session_info', { description: 'test', session_id: 'local:self' }, { agent: h.exec.agent })
  assert.equal(info.sessionId, SELF_ID)
  assert.equal(info.self, true)
  const local = h.ctx.get('sessionProviders').get('local').provider
  const infoAgain = await local.info({ description: 'test', session_id: 'local:self' }, h.exec)
  assert.equal(infoAgain.sessionId, SELF_ID)
})

/** A rooted subagent tree used by the readable-name and relative-reference tests. */
function readableTreeHarness() {
  const rows = [
    { kind: 'child', id: 'session-alpha', parentId: SELF_ID, depth: 1, path: 'agent-1', name: 'agent-1', label: 'alpha', mode: 'continuable', activity: 'inactive', hasChildren: true },
    { kind: 'child', id: 'session-beta', parentId: SELF_ID, depth: 1, path: 'agent-2', name: 'agent-2', label: 'beta', mode: 'continuable', activity: 'inactive', hasChildren: false },
    { kind: 'child', id: 'session-alpha-worker', parentId: 'session-alpha', depth: 2, path: 'agent-1/worker', name: 'worker', label: 'worker', mode: 'continuable', activity: 'inactive', hasChildren: false },
    { kind: 'child', id: 'session-alpha-peer', parentId: 'session-alpha', depth: 2, path: 'agent-1/peer', name: 'peer', label: 'peer', mode: 'continuable', activity: 'inactive', hasChildren: false }
  ]
  const h = harness({ subagentRows: rows })
  h.addSession(SELF_ID)
  h.addSession('session-alpha', {
    meta: { parentSession: SELF_ID, origin: 'subagent' },
    summary: { parentSessionId: SELF_ID, origin: 'subagent' }
  })
  h.addSession('session-beta', {
    meta: { parentSession: SELF_ID, origin: 'subagent' },
    summary: { parentSessionId: SELF_ID, origin: 'subagent' }
  })
  h.addSession('session-alpha-worker', {
    meta: { parentSession: 'session-alpha', origin: 'subagent' },
    summary: { parentSessionId: 'session-alpha', origin: 'subagent' }
  })
  h.addSession('session-alpha-peer', {
    meta: { parentSession: 'session-alpha', origin: 'subagent' },
    summary: { parentSessionId: 'session-alpha', origin: 'subagent' }
  })
  const execFor = (id, parentSession) => ({
    agent: { id, session: { id, header: { cwd: CALLER_CWD, parentSession, origin: 'subagent' } } },
    signal: new AbortController().signal
  })
  return { h, alphaExec: execFor('session-alpha', SELF_ID), workerExec: execFor('session-alpha-worker', 'session-alpha') }
}

test('subagents can be addressed by DSH readable agent names and name paths', async () => {
  const { h, alphaExec } = readableTreeHarness()
  const child = await h.tools.get('session_info').execute({ description: 'test', session_id: 'agent-1' }, h.exec)
  assert.equal(child.sessionId, 'session-alpha')
  assert.equal(child.parentSessionId, SELF_ID)
  assert.equal(child.subagent.name, 'agent-1')

  const prefixed = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:agent-1' }, h.exec)
  assert.equal(prefixed.sessionId, 'session-alpha')

  const grandchild = await h.tools.get('session_info').execute({ description: 'test', session_id: 'agent-1/worker' }, h.exec)
  assert.equal(grandchild.sessionId, 'session-alpha-worker')
  assert.equal(grandchild.parentSessionId, 'session-alpha')

  const root = await h.tools.get('session_info').execute({ description: 'test', session_id: 'lead' }, h.exec)
  assert.equal(root.sessionId, SELF_ID)
  assert.equal(root.self, true)

  const sent = await h.tools.get('session_send').execute({ description: 'test', session_id: 'agent-1/worker', text: 'ping' }, h.exec)
  assert.equal(sent.sessionId, 'session-alpha-worker')
  assert.equal(h.state.subagentsSent.at(-1).targetId, 'session-alpha-worker')

  const api = h.ctx.get('sessionUtils')
  const viaApi = await api.execute('session_info', { description: 'test', session_id: 'agent-1' }, { agent: h.exec.agent })
  assert.equal(viaApi.sessionId, 'session-alpha')

  const provider = h.ctx.get('sessionProviders').get('local').provider
  const resolvedName = await provider.resolve('agent-1/worker', {
    signal: new AbortController().signal, tool: 'session_info', namespace: 'local', agent: h.exec.agent
  })
  assert.equal(resolvedName.sessionId, 'session-alpha-worker')
  assert.equal(resolvedName.kind, 'subagent')
  const resolvedParent = await provider.resolve('parent', {
    signal: new AbortController().signal, tool: 'session_info', namespace: 'local', agent: alphaExec.agent
  })
  assert.equal(resolvedParent.sessionId, SELF_ID)
  assert.equal(resolvedParent.kind, 'session')

  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'agent-1/missing' }, h.exec),
    /not found in this subagent tree|not a valid subagent path/
  )
})

test('local:parent reaches the immediate parent and refuses a top-level caller', async () => {
  const { h, alphaExec, workerExec } = readableTreeHarness()
  const rootParent = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent' }, alphaExec)
  assert.equal(rootParent.sessionId, SELF_ID)
  assert.equal(rootParent.self, false)

  const nestedParent = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent' }, workerExec)
  assert.equal(nestedParent.sessionId, 'session-alpha')
  assert.equal(nestedParent.parentSessionId, SELF_ID)
  assert.equal(nestedParent.subagent.name, 'agent-1')

  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent' }, h.exec),
    (error) => /top-level Session/.test(error.message) && /has no parent/.test(error.message)
  )
  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/agent-1' }, h.exec),
    /top-level Session/
  )
  // A forked/ordinary top-level Session may record a lineage parent without being a subagent.
  const lineageOnly = {
    agent: { id: SELF_ID, session: { id: SELF_ID, header: { cwd: CALLER_CWD, parentSession: 'session-source' } } },
    signal: new AbortController().signal
  }
  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent' }, lineageOnly),
    /top-level Session/
  )
})

test('local:parent/<sibling> addresses siblings by readable name or Session id', async () => {
  const { h, alphaExec, workerExec } = readableTreeHarness()
  const byName = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/agent-2' }, alphaExec)
  assert.equal(byName.sessionId, 'session-beta')
  assert.equal(byName.parentSessionId, SELF_ID)

  const status = fakeSessionStatus([
    { sessionId: 'session-beta', completedTurn: 1, failed: false, readTurn: 1, manualUnread: false }
  ])
  h.state.services.sessionStatus = status
  const marked = await h.tools.get('session_mark').execute(
    { description: 'test', session_id: 'local:parent/agent-2', action: 'unread' },
    alphaExec
  )
  assert.equal(marked.sessionId, 'session-beta')
  assert.equal(status.marks.at(-1).sessionId, 'session-beta')

  const byId = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/session-beta' }, alphaExec)
  assert.equal(byId.sessionId, 'session-beta')

  const deepByName = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/peer' }, workerExec)
  assert.equal(deepByName.sessionId, 'session-alpha-peer')
  assert.equal(deepByName.parentSessionId, 'session-alpha')

  const deepById = await h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/session-alpha-peer' }, workerExec)
  assert.equal(deepById.sessionId, 'session-alpha-peer')

  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/' }, alphaExec),
    /local:parent\/ must be followed by/
  )
  await assert.rejects(
    () => h.tools.get('session_info').execute({ description: 'test', session_id: 'local:parent/agent-2/not-a-child' }, alphaExec),
    /not a valid subagent path|not found in this subagent tree/
  )
})


test('the plugin registers separate concept skills and serves the initial prompt and index from session_utils_docs', async () => {
  const h = harness()
  assert.equal(h.state.registeredSkills.size, CONCEPT_SKILLS.length)
  for (const skill of CONCEPT_SKILLS) {
    const registered = h.state.registeredSkills.get(skill.name)
    assert.equal(registered?.provider, 'dsh-session-utils')
    assert.equal(registered?.source, 'runtime')
    assert.equal(registered?.description, skill.description)
    assert.equal(registered?.content, skill.content)
    assert.equal(registered?.whenToUse, skill.whenToUse)
  }

  const result = await h.tools.get('session_utils_docs').execute({ description: 'read the concept index' }, h.exec)
  assert.equal(result.ok, true)
  assert.equal(result.initialPrompt, INITIAL_PROMPT)
  assert.deepEqual(result.skills, conceptSkillIndex())
  assert.equal(result.purpose, 'read the concept index')
  assert.ok(result.skills.length >= 3)
  assert.ok(result.skills.every((entry) => typeof entry.name === 'string' && typeof entry.description === 'string'))
  assert.ok(result.skills.some((entry) => entry.name === 'session-utils-references'))
  assert.equal('content' in result.skills[0], false, 'the index is routing metadata; bodies load through the skill tool')
})

test('session_utils_docs still serves the static prompt and index without a skills registry', async () => {
  const h = harness({ withoutSkills: true })
  assert.equal(h.state.registeredSkills.size, 0)
  assert.equal(h.ctx.get('skills'), undefined)
  const result = await h.tools.get('session_utils_docs').execute({ description: 'read docs without the registry' }, h.exec)
  assert.equal(result.ok, true)
  assert.equal(result.initialPrompt, INITIAL_PROMPT)
  assert.deepEqual(result.skills, conceptSkillIndex())
})

/** ServerResponse-like recorder for the Host route tests. */
class FakeHttpResponse extends EventEmitter {
  constructor() {
    super()
    this.status = undefined
    this.headers = undefined
    this.chunks = []
    this.payload = ''
    this.writableEnded = false
    this.flushed = false
    this.finished = new Promise((resolve) => { this.resolveFinished = resolve })
  }
  writeHead(status, headers) {
    this.status = status
    this.headers = headers
    return this
  }
  flushHeaders() {
    this.flushed = true
  }
  write(chunk) {
    this.chunks.push(String(chunk))
    return true
  }
  end(payload) {
    if (payload !== undefined) this.payload += String(payload)
    this.writableEnded = true
    this.resolveFinished()
    this.emit('finish')
    this.emit('close')
  }
}

/** Invoke one registered Host route against the in-memory request/response. */
async function callApi(h, path, options = {}) {
  const route = h.webRoutes.get(path)
  assert.ok(route, `expected route ${path} to be registered`)
  const headers = options.headers ?? {}
  const method = options.method ?? 'GET'
  const url = options.url ?? path
  const request = options.body === undefined
    ? { method, url, headers }
    : Object.assign(Readable.from([Buffer.from(options.body)]), { method, url, headers })
  const response = new FakeHttpResponse()
  await route.handler(request, response)
  if (options.wait !== false) await response.finished
  return response
}

/** Enable tools through the real settings API (requires a webServer harness). */
async function enableTools(h, names) {
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token, 'content-type': 'application/json', origin: 'dsh-app://app' }
  const response = await callApi(h, '/session-utils/api/tools', {
    method: 'POST', headers, body: JSON.stringify({ tools: Object.fromEntries(names.map((name) => [name, true])) })
  })
  assert.equal(response.status, 200)
}

/** Build a harness with the high-risk permanent-removal tools explicitly enabled. */
async function harnessWithDeleteTools(options = {}) {
  const h = harness({ webServer: true, ...options })
  await enableTools(h, ['session_remove', 'session_remove_archived'])
  return h
}

/** Build a harness with the archived compaction tool explicitly enabled. */
async function harnessWithCompact(options = {}) {
  const h = harness({ webServer: true, ...options })
  await enableTools(h, ['session_compact'])
  return h
}

/** Read every state event already written to a fake SSE response. */
function sseStates(response) {
  return response.chunks
    .filter((chunk) => chunk.startsWith('event: state\ndata: '))
    .map((chunk) => JSON.parse(chunk.slice('event: state\ndata: '.length).trim()))
}

/** Flush pending async route handlers and queued SSE microtasks. */
async function settleTurn() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('the Host SSE route pushes pause, wait and active-tool changes for one Session', async () => {
  const h = harness({ webServer: true })
  const eventsPath = '/session-utils/api/events'
  assert.equal(h.webRoutes.has(eventsPath), true)

  // Method, missing-session and Origin guards match the other GET routes.
  let res = await callApi(h, eventsPath, { method: 'POST', url: eventsPath })
  assert.equal(res.status, 405)
  res = await callApi(h, eventsPath)
  assert.equal(res.status, 400)
  assert.match(res.payload, /session is required/)
  res = await callApi(h, eventsPath, {
    url: `${eventsPath}?session=${SELF_ID}`,
    headers: { origin: 'http://evil.example' }
  })
  assert.equal(res.status, 403)

  const tokenRes = await callApi(h, '/session-utils/api/token')
  assert.equal(tokenRes.status, 200)
  const token = JSON.parse(tokenRes.payload).token
  const post = (body) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-utils': token },
    body: JSON.stringify(body)
  })

  const stream = await callApi(h, eventsPath, {
    url: `${eventsPath}?session=${SELF_ID}`,
    wait: false
  })
  assert.equal(stream.status, 200)
  assert.match(stream.headers['content-type'], /^text\/event-stream/)
  assert.match(stream.headers['cache-control'], /no-cache/)
  assert.equal(stream.headers['x-accel-buffering'], 'no')
  assert.equal(stream.flushed, true)
  assert.equal(stream.chunks[0], 'retry: 3000\n\n')
  let events = sseStates(stream)
  assert.equal(events.length, 1)
  assert.equal(events[0].sessionId, SELF_ID)
  assert.equal(events[0].paused, false)
  assert.equal(events[0].held, 0)
  assert.deepEqual(events[0].waits, [])
  assert.equal(events[0].runningTool, null)
  assert.equal(events[0].shellEnabled, true)

  // Flipping the pause latch pushes a fresh snapshot without a client read.
  res = await callApi(h, '/session-utils/api/pause/set', post({ sessionId: SELF_ID, paused: true, confirm: true }))
  assert.equal(res.status, 200)
  await settleTurn()
  events = sseStates(stream)
  assert.equal(events.length, 2)
  assert.equal(events.at(-1).paused, true)
  assert.equal(events.at(-1).held, 0)

  // A parked pre-step hold changes heldCount and reaches the same stream.
  const gate = h.state.services.agentStop
  const parked = gate.wait(SELF_ID)
  await settleTurn()
  events = sseStates(stream)
  assert.equal(events.at(-1).paused, true)
  assert.equal(events.at(-1).held, 1)

  // Resuming releases the parked step and pushes the cleared latch/hold.
  res = await callApi(h, '/session-utils/api/pause/set', post({ sessionId: SELF_ID, paused: false, confirm: true }))
  assert.equal(res.status, 200)
  await settleTurn()
  assert.equal(await parked, true)
  events = sseStates(stream)
  assert.equal(events.at(-1).paused, false)
  assert.equal(events.at(-1).held, 0)

  // A change belonging to another Session leaves this stream untouched.
  let count = events.length
  gate.pause('session-elsewhere')
  await settleTurn()
  assert.equal(sseStates(stream).length, count)
  gate.resume('session-elsewhere')

  // The tool-shell listener reports active calls before and after completion.
  const runTool = h.state.listeners.get('tools/execute')
  assert.equal(typeof runTool, 'function')
  let releaseTool
  const toolBody = new Promise((resolve) => { releaseTool = resolve })
  const running = runTool({
    agent: { id: SELF_ID, session: { id: SELF_ID } },
    callId: 'call-live',
    name: 'demo_tool',
    signal: new AbortController().signal
  }, () => toolBody)
  await settleTurn()
  events = sseStates(stream)
  assert.equal(events.at(-1).runningTool.callId, 'call-live')
  assert.equal(events.at(-1).runningTool.toolName, 'demo_tool')
  releaseTool({ content: [{ type: 'text', text: 'done' }] })
  assert.deepEqual(await running, { content: [{ type: 'text', text: 'done' }] })
  await settleTurn()
  events = sseStates(stream)
  assert.equal(events.at(-1).runningTool, null)

  // A wait provider's live record appears through the wait hub and clears
  // through the toolbar's existing cancel POST route.
  const waitControl = h.state.services.waitControl
  const records = []
  let providerChanged
  let providerDisposed = false
  const unregister = waitControl.register({
    kind: 'demo',
    list: () => records,
    cancel: (id) => {
      const index = records.findIndex((entry) => entry.id === id)
      if (index < 0) return false
      records.splice(index, 1)
      return true
    },
    background: () => false,
    subscribe(onChange) {
      providerChanged = onChange
      return () => {
        providerDisposed = true
        providerChanged = undefined
      }
    }
  })
  await settleTurn()
  events = sseStates(stream)
  assert.ok(events.at(-1).providers.includes('demo'))
  records.push({ id: 'wait-live', sessionId: SELF_ID, requestedMs: 1000, elapsedMs: 4, remainingMs: 996 })
  providerChanged()
  await settleTurn()
  events = sseStates(stream)
  assert.deepEqual(events.at(-1).waits.map((entry) => entry.id), ['wait-live'])
  res = await callApi(h, '/session-utils/api/wait/cancel', post({ sessionId: SELF_ID, confirm: true }))
  assert.equal(res.status, 200)
  await settleTurn()
  events = sseStates(stream)
  assert.deepEqual(events.at(-1).waits, [])
  unregister()
  assert.equal(providerDisposed, true, 'the provider change hook is disposed with its registration')
  await settleTurn()
  assert.equal(sseStates(stream).at(-1).providers.includes('demo'), false)

  // The generic tool-shell setting is pushed by the settings route too.
  res = await callApi(h, '/session-utils/api/general', post({ general: { toolShellEnabled: false } }))
  assert.equal(res.status, 200)
  await settleTurn()
  events = sseStates(stream)
  assert.equal(events.at(-1).shellEnabled, false)

  // Closing the response stops pushes; the old stream writes nothing more.
  stream.emit('close')
  const frozen = stream.chunks.length
  gate.pause(SELF_ID)
  await settleTurn()
  assert.equal(stream.chunks.length, frozen)
  gate.releaseAll()
})


// ── session_model ─────────────────────────────────────────────────────────

test('session_model replaces the old reasoning tool and is registered as a write capability', () => {
  const h = harness()
  assert.equal(h.tools.get('session_reasoning_effort'), undefined)
  const tool = h.tools.get('session_model')
  assert.ok(tool, 'the tool must be registered')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual([...tool.parameters.required].sort(), ['description', 'session_id'])
  assert.equal(tool.parameters.properties.workspace_id.type, 'string')
  assert.equal(tool.parameters.properties.provider.type, 'string')
  assert.equal(tool.parameters.properties.model.type, 'string')
  assert.equal(tool.parameters.properties.reasoning_effort.oneOf.length, 2)
  assert.equal(tool.output.schema.properties.previousProvider.type, 'string')
  assert.equal(tool.output.schema.properties.previousModel.type, 'string')
  const operations = h.state.services.sessionUtils.operations()
  assert.ok(operations.includes('session_model'))
  assert.ok(!operations.includes('session_reasoning_effort'))
  const local = h.state.services.sessionProviders.get('local')
  assert.ok(local.capabilities.includes('model'))
  assert.equal(typeof local.provider.model, 'function')
  assert.ok(!local.capabilities.includes('reasoningEffort'))
})

test('session_model with no setting fields reads provider, model, and effort metadata without writing', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'deepseek-flash' })
  const byDefault = await h.tools.get('session_model').execute(
    { description: 'inspect model before changing it', session_id: 'session-source' }, h.exec
  )
  assert.equal(byDefault.ok, true)
  assert.equal(byDefault.action, 'get')
  assert.equal(byDefault.sessionId, 'session-source')
  assert.equal(byDefault.provider, 'deepseek-official')
  assert.equal(byDefault.model, 'deepseek-flash')
  assert.equal(byDefault.previousProvider, 'deepseek-official')
  assert.equal(byDefault.previousModel, 'deepseek-flash')
  assert.equal(byDefault.currentEffort, 'high')
  assert.equal(byDefault.previousEffort, 'high')
  assert.equal(byDefault.source, 'default')
  assert.equal(byDefault.defaultEffort, 'high')
  assert.equal(byDefault.changed, false)
  assert.equal(byDefault.reasoningSupported, true)
  assert.deepEqual(byDefault.supported.map((entry) => entry.id), ['off', 'low', 'medium', 'high', 'max'])
  assert.equal(byDefault.supported.find((entry) => entry.id === 'high').current, true)
  assert.equal(byDefault.supported.filter((entry) => entry.current).length, 1)
  assert.equal(byDefault.purpose, 'inspect model before changing it')
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'isModelInCatalog').length, 0, 'a read needs no catalog gate')
  assert.equal(h.state.calls.filter((call) => call.kind === 'resolveAgent').some((call) => call.sessionId === 'session-source'), true)

  h.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'low' })
  const selected = await h.tools.get('session_model').execute(
    { description: 'inspect explicit choice', session_id: 'session-source' }, h.exec
  )
  assert.equal(selected.provider, 'deepseek-official')
  assert.equal(selected.model, 'deepseek-pro')
  assert.equal(selected.currentEffort, 'low')
  assert.equal(selected.previousEffort, 'low')
  assert.equal(selected.source, 'selected')
  assert.equal(selected.defaultEffort, 'high')
  assert.equal(selected.changed, false)
})

test('session_model changes reasoning effort durably on the target only and keeps default no-op semantics', async () => {
  const h = harness()
  h.addSession('session-source')
  const initial = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }
  h.state.modelSelections.set('session-source', { ...initial })
  const defaultBefore = { ...h.state.defaultSelection }
  const result = await h.tools.get('session_model').execute(
    { description: 'raise reasoning effort for a hard task', session_id: 'session-source', reasoning_effort: '  max  ' }, h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.action, 'set')
  assert.equal(result.sessionId, 'session-source')
  assert.equal(result.provider, initial.provider)
  assert.equal(result.model, initial.model)
  assert.equal(result.previousProvider, initial.provider)
  assert.equal(result.previousModel, initial.model)
  assert.equal(result.previousEffort, 'low')
  assert.equal(result.currentEffort, 'max')
  assert.equal(result.source, 'selected')
  assert.equal(result.defaultEffort, 'high')
  assert.equal(result.changed, true)
  assert.deepEqual(h.state.modelSelections.get('session-source'), { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
  const writes = h.state.calls.filter((call) => call.kind === 'modelSelect')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].id, 'session-source')
  assert.deepEqual(writes[0].selection, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
  assert.deepEqual(writes[0].previous, initial)
  assert.equal(h.state.calls.filter((call) => call.kind === 'selectModel').length, 0, 'must not use the controller path that also saves the global default')
  assert.deepEqual(h.state.defaultSelection, defaultBefore)
  assert.equal(h.state.delivered.length, 0)

  const again = await h.tools.get('session_model').execute(
    { description: 'no-op check', session_id: 'session-source', reasoning_effort: 'max' }, h.exec
  )
  assert.equal(again.action, 'set')
  assert.equal(again.changed, false)
  assert.equal(again.previousEffort, 'max')
  assert.equal(again.currentEffort, 'max')
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 1)

  const defaulted = harness()
  defaulted.addSession('session-source')
  defaulted.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'deepseek-flash' })
  const pinned = await defaulted.tools.get('session_model').execute(
    { description: 'pin the default effort', session_id: 'session-source', reasoning_effort: 'high' }, defaulted.exec
  )
  assert.equal(pinned.changed, false)
  assert.equal(pinned.source, 'default')
  assert.equal(defaulted.state.calls.filter((call) => call.kind === 'modelSelect').length, 0)
})

test('session_model changes provider/model as a partial patch and resets effort to the new default', async () => {
  const modelInfo = (provider, model) => ({
    provider, id: model, name: model,
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: model === 'deepseek-pro' ? 'medium' : 'high' }
  })
  const h = harness({ modelInfo })
  h.addSession('session-source')
  h.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
  const changed = await h.tools.get('session_model').execute(
    { description: 'switch model', session_id: 'session-source', model: 'deepseek-pro' }, h.exec
  )
  assert.equal(changed.action, 'set')
  assert.equal(changed.changed, true)
  assert.equal(changed.provider, 'deepseek-official')
  assert.equal(changed.model, 'deepseek-pro')
  assert.equal(changed.previousProvider, 'deepseek-official')
  assert.equal(changed.previousModel, 'deepseek-flash')
  assert.equal(changed.previousEffort, 'low')
  assert.equal(changed.currentEffort, 'medium')
  assert.equal(changed.source, 'default')
  assert.deepEqual(h.state.modelSelections.get('session-source'), { provider: 'deepseek-official', model: 'deepseek-pro' })
  assert.deepEqual(h.state.calls.filter((call) => call.kind === 'isModelInCatalog').map((call) => [call.provider, call.model]), [['deepseek-official', 'deepseek-pro']])

  const combined = await h.tools.get('session_model').execute(
    { description: 'switch provider and pin effort', session_id: 'session-source', provider: 'other-provider', model: 'other-model', reasoning_effort: ' max ' }, h.exec
  )
  assert.equal(combined.changed, true)
  assert.equal(combined.provider, 'other-provider')
  assert.equal(combined.model, 'other-model')
  assert.equal(combined.previousProvider, 'deepseek-official')
  assert.equal(combined.previousModel, 'deepseek-pro')
  assert.equal(combined.previousEffort, 'medium')
  assert.equal(combined.currentEffort, 'max')
  assert.equal(combined.source, 'selected')
  assert.deepEqual(h.state.modelSelections.get('session-source'), { provider: 'other-provider', model: 'other-model', reasoningEffort: 'max' })

  const same = await h.tools.get('session_model').execute(
    { description: 'same route keeps explicit effort', session_id: 'session-source', provider: 'other-provider', model: 'other-model' }, h.exec
  )
  assert.equal(same.changed, false)
  assert.equal(same.currentEffort, 'max')
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 2)

  const providerOnly = await h.tools.get('session_model').execute(
    { description: 'switch only provider', session_id: 'session-source', provider: 'deepseek-official' }, h.exec
  )
  assert.equal(providerOnly.changed, true)
  assert.equal(providerOnly.provider, 'deepseek-official')
  assert.equal(providerOnly.model, 'other-model')
  assert.equal(providerOnly.source, 'default')
  assert.equal(providerOnly.previousEffort, 'max', 'previous effort comes from the old route catalogue')
  assert.deepEqual(h.state.modelSelections.get('session-source'), { provider: 'deepseek-official', model: 'other-model' })
})

test('session_model null explicitly clears a recorded effort override and follows the model default', async () => {
  const h = harness()
  h.addSession('session-source')
  h.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
  const cleared = await h.tools.get('session_model').execute(
    { description: 'follow model default', session_id: 'session-source', reasoning_effort: null }, h.exec
  )
  assert.equal(cleared.changed, true)
  assert.equal(cleared.currentEffort, 'high')
  assert.equal(cleared.previousEffort, 'low')
  assert.equal(cleared.source, 'default')
  assert.deepEqual(h.state.modelSelections.get('session-source'), { provider: 'deepseek-official', model: 'deepseek-flash' })
  const again = await h.tools.get('session_model').execute(
    { description: 'already default', session_id: 'session-source', reasoning_effort: null }, h.exec
  )
  assert.equal(again.changed, false)
  assert.equal(again.source, 'default')
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 1)
})

test('session_model rejects malformed, unsupported, and unavailable settings before approval or write', async () => {
  const h = harness({ isModelInCatalog: (provider, model) => provider !== 'missing-provider' && model !== 'hidden' })
  h.addSession('session-source')
  const initial = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }
  h.state.modelSelections.set('session-source', { ...initial })
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'test', session_id: 'session-source', reasoning_effort: 'ultra' }, h.exec),
    (error) => {
      assert.match(error.message, /unsupported reasoning effort "ultra" for model "deepseek-official\/deepseek-flash"/)
      for (const id of ['off', 'low', 'medium', 'high', 'max']) assert.ok(error.message.includes(id), id)
      return true
    }
  )
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'test', session_id: 'session-source', reasoning_effort: '   ' }, h.exec),
    /reasoning_effort must not be empty/
  )
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'test', session_id: 'session-source', provider: '  ' }, h.exec),
    /provider must not be empty/
  )
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'test', session_id: 'session-source', model: 'hidden' }, h.exec),
    /Model "deepseek-official\/hidden" is not currently available in the provider catalog/
  )
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'test', session_id: 'session-source', provider: 'missing-provider' }, h.exec),
    /Model "missing-provider\/deepseek-flash" is not currently available in the provider catalog/
  )
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'test', session_id: '  ' }, h.exec),
    /session_id must not be empty/
  )
  assert.deepEqual(h.state.modelSelections.get('session-source'), initial)
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0, 'invalid input never reaches approval')
})

test('session_model reports a model without reasoning metadata and refuses an effort there', async () => {
  const h = harness({ modelInfo: { provider: 'deepseek-official', id: 'plain', name: 'Plain' } })
  h.addSession('session-source')
  h.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'plain' })
  const read = await h.tools.get('session_model').execute(
    { description: 'check model support', session_id: 'session-source' }, h.exec
  )
  assert.equal(read.action, 'get')
  assert.equal(read.provider, 'deepseek-official')
  assert.equal(read.model, 'plain')
  assert.equal(read.reasoningSupported, false)
  assert.equal(read.currentEffort, null)
  assert.equal(read.previousEffort, null)
  assert.equal(read.defaultEffort, null)
  assert.equal(read.source, 'none')
  assert.deepEqual(read.supported, [])
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'try set', session_id: 'session-source', reasoning_effort: 'low' }, h.exec),
    /does not support reasoning effort/
  )
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 0)
})

test('session_model asks confined callers only for actual changes, fails closed, and is direct at full access', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-source')
  const initial = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }
  h.state.modelSelections.set('session-source', { ...initial })
  h.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'try raise', session_id: 'session-source', reasoning_effort: 'max' }, h.exec),
    /Not approved/
  )
  let approvals = h.state.calls.filter((call) => call.kind === 'approval')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].request.toolName, 'session_model')
  assert.match(approvals[0].request.reason, /session-source.*max/)
  assert.match(approvals[0].request.reason, /try raise/)
  assert.deepEqual(h.state.modelSelections.get('session-source'), initial)
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, 0)

  const read = await h.tools.get('session_model').execute(
    { description: 'just inspect', session_id: 'session-source' }, h.exec
  )
  assert.equal(read.action, 'get')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1, 'a read needs no approval')
  h.state.approvalOutcome = 'allowed-once'
  const allowed = await h.tools.get('session_model').execute(
    { description: 'raise after approval', session_id: 'session-source', reasoning_effort: 'max' }, h.exec
  )
  assert.equal(allowed.changed, true)
  assert.equal(allowed.currentEffort, 'max')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 2)
  assert.equal(h.state.modelSelections.get('session-source').reasoningEffort, 'max')

  const full = harness()
  full.addSession('session-source')
  full.state.modelSelections.set('session-source', { ...initial })
  full.state.approvalOutcome = 'rejected'
  const direct = await full.tools.get('session_model').execute(
    { description: 'full access direct', session_id: 'session-source', reasoning_effort: 'max' }, full.exec
  )
  assert.equal(direct.changed, true)
  assert.equal(full.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_model follows the workspace grant, accepts subagents, and dispatches remote providers', async () => {
  const h = harness()
  addForeignSession(h)
  h.addSession('session-foreign', { meta: { cwd: OTHER_CWD } })
  h.state.modelSelections.set('session-foreign', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
  await assert.rejects(
    () => h.tools.get('session_model').execute({ description: 'cross workspace', session_id: 'session-foreign', reasoning_effort: 'max' }, h.exec),
    /another workspace/
  )
  assert.equal(h.state.modelSelections.get('session-foreign').reasoningEffort, 'low')
  const granted = await h.tools.get('session_model').execute(
    { description: 'cross workspace with grant', session_id: 'session-foreign', reasoning_effort: 'max', workspace_id: 'ws-other' }, h.exec
  )
  assert.equal(granted.changed, true)
  assert.equal(granted.sessionId, 'session-foreign')
  assert.equal(h.state.modelSelections.get('session-foreign').reasoningEffort, 'max')

  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent', delegationDepth: 1 },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  h.state.modelSelections.set('session-child', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
  const child = await h.tools.get('session_model').execute(
    { description: 'subagent effort', session_id: 'session-child', reasoning_effort: 'medium' }, h.exec
  )
  assert.equal(child.changed, true)
  assert.equal(child.sessionId, 'session-child')
  assert.equal(h.state.modelSelections.get('session-child').reasoningEffort, 'medium')

  const remoteCalls = []
  h.state.services.sessionProviders.register('demo', {
    async resolve(ref) { return { sessionId: 'demo:' + ref, kind: 'session' } },
    async model(args, exec) {
      remoteCalls.push({ args, agent: exec.agent })
      return { ok: true, action: 'set', sessionId: args.sessionId, changed: true, purpose: args.description }
    }
  })
  const remote = await h.tools.get('session_model').execute(
    { description: 'remote model', session_id: 'demo:abc', provider: 'other-provider', model: 'pro', reasoning_effort: 'max' }, h.exec
  )
  assert.equal(remote.sessionId, 'abc')
  assert.equal(remote.changed, true)
  assert.equal(remoteCalls.length, 1)
  assert.equal(remoteCalls[0].args.session_id, 'demo:abc')
  assert.equal(remoteCalls[0].args.sessionId, 'abc')
  assert.equal(remoteCalls[0].args.provider, 'other-provider')
  assert.equal(remoteCalls[0].args.model, 'pro')
  assert.equal(remoteCalls[0].args.reasoning_effort, 'max')
  assert.equal(remoteCalls[0].agent, h.exec.agent)
})

// ── session_compact ───────────────────────────────────────────────────────

test('session_compact is archived, disabled by default, and maps a successful result once enabled', async () => {
  const closed = harness()
  assert.equal(closed.tools.get('session_compact'), undefined, 'archived compaction is not registered by default')
  const catalog = await closed.tools.get('session_utils_tools').execute({ description: 'inspect archived group', group: 'archive' }, closed.exec)
  assert.equal(catalog.total, 1)
  const compactInfo = catalog.tools[0]
  assert.equal(compactInfo.name, 'session_compact')
  assert.equal(compactInfo.group, 'archive')
  assert.equal(compactInfo.groupZh, '归档')
  assert.equal(compactInfo.active, false)
  assert.equal(compactInfo.registered, false)
  assert.equal(compactInfo.enabled, false)
  assert.equal(compactInfo.status, 'inactive')
  assert.equal(compactInfo.available, true)
  assert.equal(compactInfo.defaultEnabled, false)
  assert.equal(compactInfo.approval, true)
  assert.match(compactInfo.reason, /Disabled by default/)
  const closedLocal = closed.state.services.sessionProviders.get('local')
  assert.equal(closedLocal.capabilities.includes('compact'), false)
  await assert.rejects(
    () => closedLocal.provider.compact({ description: 'must stay archived' }, closed.exec),
    /disabled in Session Utils settings/
  )

  const h = await harnessWithCompact()
  const tool = h.tools.get('session_compact')
  assert.ok(tool, 'the archived compaction tool registers once enabled')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual([...tool.parameters.required].sort(), ['description', 'session_id'])
  assert.equal(tool.parameters.properties.workspace_id.type, 'string')
  const local = h.state.services.sessionProviders.get('local')
  assert.ok(local.capabilities.includes('compact'))
  assert.equal(typeof local.provider.compact, 'function')
  assert.ok(h.state.services.sessionUtils.operations().includes('session_compact'))

  const without = await harnessWithCompact({ compaction: false })
  without.addSession('session-target')
  await assert.rejects(
    () => without.tools.get('session_compact').execute({ description: 'missing seam', session_id: 'session-target' }, without.exec),
    /compaction service is not mounted/i
  )

  h.addSession('session-target')
  let seen
  h.state.compactNow = async (agent, signal) => {
    seen = { id: agent.id, sessionId: agent.session?.id, signal }
    return { compactionId: 'cmp-1', startSeq: 20, summarySeq: 21, endSeq: 22, summary: [{ type: 'text', text: 'summary body' }], shadowedRange: { start: 3, end: 9 }, shadowedSeqs: [3, 4, 5, 6, 7, 8, 9], shadowedTokenCount: 321 }
  }
  const result = await tool.execute({ description: 'free context for longer work', session_id: 'session-target' }, h.exec)
  assert.deepEqual(result, {
    ok: true, sessionId: 'session-target', compacted: true, compactionId: 'cmp-1',
    startSeq: 20, summarySeq: 21, endSeq: 22, shadowedCount: 7, shadowedTokenCount: 321,
    shadowedStartSeq: 3, shadowedEndSeq: 9, waitedMs: 0, purpose: 'free context for longer work'
  })
  assert.deepEqual(seen, { id: 'session-target', sessionId: 'session-target', signal: h.exec.signal })
  assert.equal(h.state.calls.filter((call) => call.kind === 'compactNow').length, 1)
  assert.equal(h.state.calls.filter((call) => call.kind === 'resolution').length, 0)
})

test('session_compact returns compacted=false for no useful history and maps ManualCompactionError codes', async () => {
  const noop = await harnessWithCompact({ compactNow: async () => null })
  noop.addSession('session-target')
  const unchanged = await noop.tools.get('session_compact').execute({ description: 'nothing useful yet', session_id: 'session-target' }, noop.exec)
  assert.deepEqual(unchanged, { ok: true, sessionId: 'session-target', compacted: false, shadowedCount: 0, shadowedTokenCount: 0, waitedMs: 0, purpose: 'nothing useful yet' })

  for (const [code, pattern] of [
    ['busy', /idle with no waking queued work/],
    ['cancelled', /^Compaction was cancelled\.$/],
    ['changed', /history selected for compaction changed/],
    ['summary', /could not produce a useful summary/],
    ['commit', /may have changed/],
    ['persistence', /could not be saved/]
  ]) {
    const h = await harnessWithCompact({ compactNow: async () => { const error = new Error('detail'); error.name = 'ManualCompactionError'; error.code = code; throw error } })
    h.addSession('session-target')
    await assert.rejects(
      () => h.tools.get('session_compact').execute({ description: 'force ' + code, session_id: 'session-target' }, h.exec),
      (error) => pattern.test(error.message) || assert.fail(code + ': ' + error.message)
    )
  }
})

test('session_compact waits for a running non-self target before starting and rejects an active caller', async () => {
  const h = await harnessWithCompact({ compactNow: async (agent) => ({ compactionId: 'after-wait', shadowedSeqs: [1, 2], shadowedTokenCount: 12, shadowedRange: { start: 1, end: 2 }, startSeq: 30, summarySeq: 31, endSeq: 32 }) })
  h.addSession('session-target')
  h.setAgentStatus('session-target', 'running')
  const pending = h.tools.get('session_compact').execute({ description: 'wait then compact', session_id: 'session-target' }, h.exec)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.state.calls.filter((call) => call.kind === 'compactNow').length, 0, 'must not start while target is running')
  h.setAgentStatus('session-target', 'idle')
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.compacted, true)
  assert.equal(result.compactionId, 'after-wait')
  assert.equal(h.state.calls.filter((call) => call.kind === 'compactNow').length, 1)
  assert.equal(typeof result.waitedMs, 'number')

  const self = await harnessWithCompact({ compactNow: async () => null })
  self.setAgentStatus(SELF_ID, 'running')
  await assert.rejects(
    () => self.tools.get('session_compact').execute({ description: 'compact myself', session_id: 'local:self' }, self.exec),
    /calling Session while its current turn is active/
  )
  assert.equal(self.state.calls.filter((call) => call.kind === 'compactNow').length, 0)
  assert.equal(self.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_compact asks confined callers, enforces workspace scope, and dispatches remote providers', async () => {
  const h = await harnessWithCompact({ mode: 'workspace-write', compactNow: async () => ({ shadowedSeqs: [1], shadowedTokenCount: 4, compactionId: 'approved', startSeq: 5, summarySeq: 6, endSeq: 7, shadowedRange: { start: 1, end: 1 } }) })
  h.addSession('session-target')
  h.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => h.tools.get('session_compact').execute({ description: 'free context', session_id: 'session-target' }, h.exec),
    /Not approved/
  )
  let approvals = h.state.calls.filter((call) => call.kind === 'approval')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].request.toolName, 'session_compact')
  assert.match(approvals[0].request.reason, /session-target/)
  assert.match(approvals[0].request.reason, /free context/)
  assert.equal(h.state.calls.filter((call) => call.kind === 'compactNow').length, 0)
  h.state.approvalOutcome = 'allowed-once'
  const allowed = await h.tools.get('session_compact').execute({ description: 'free context again', session_id: 'session-target' }, h.exec)
  assert.equal(allowed.compacted, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 2)
  assert.equal(h.state.calls.filter((call) => call.kind === 'compactNow').length, 1)

  const scoped = await harnessWithCompact({ compactNow: async () => ({ shadowedSeqs: [1], shadowedTokenCount: 1, compactionId: 'granted', startSeq: 1, summarySeq: 2, endSeq: 3, shadowedRange: { start: 1, end: 1 } }) })
  addForeignSession(scoped)
  scoped.addSession('session-foreign', { meta: { cwd: OTHER_CWD } })
  await assert.rejects(
    () => scoped.tools.get('session_compact').execute({ description: 'cross workspace', session_id: 'session-foreign' }, scoped.exec),
    /another workspace/
  )
  assert.equal(scoped.state.calls.filter((call) => call.kind === 'compactNow').length, 0)
  const granted = await scoped.tools.get('session_compact').execute({ description: 'granted compact', session_id: 'session-foreign', workspace_id: 'ws-other' }, scoped.exec)
  assert.equal(granted.compacted, true)
  assert.equal(granted.sessionId, 'session-foreign')

  const remoteCalls = []
  h.state.services.sessionProviders.register('demo', {
    async resolve(ref) { return { sessionId: 'demo:' + ref, kind: 'session' } },
    async compact(args, exec) { remoteCalls.push({ args, agent: exec.agent }); return { ok: true, sessionId: args.sessionId, compacted: true, shadowedCount: 1, shadowedTokenCount: 7, waitedMs: 0, purpose: args.description } }
  })
  const remote = await h.tools.get('session_compact').execute({ description: 'remote compact', session_id: 'demo:abc' }, h.exec)
  assert.equal(remote.sessionId, 'abc')
  assert.equal(remote.compacted, true)
  assert.equal(remoteCalls.length, 1)
  assert.equal(remoteCalls[0].args.session_id, 'demo:abc')
  assert.equal(remoteCalls[0].args.sessionId, 'abc')
  assert.equal(remoteCalls[0].agent, h.exec.agent)
})

test('UI search endpoint reuses every session_search scope and enforces the same filters', async () => {
  const h = harness({ webServer: true, archived: ['session-archived'] })
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const post = (body, headers = {}) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-utils': token, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
  const search = async (body) => {
    const response = await callApi(h, '/session-utils/api/search', post(body))
    return { status: response.status, body: JSON.parse(response.payload) }
  }

  const route = '/session-utils/api/search'
  let response = await callApi(h, route)
  assert.equal(response.status, 405)
  response = await callApi(h, route, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  assert.equal(response.status, 403, 'missing page token is rejected')
  response = await callApi(h, route, post({ pattern: 'x' }, { origin: 'http://evil.example' }))
  assert.equal(response.status, 403, 'foreign browser origin is rejected')
  response = await callApi(h, route, post('{broken'))
  assert.equal(response.status, 400)
  assert.match(response.payload, /invalid JSON body/)
  response = await callApi(h, route, post([]))
  assert.equal(response.status, 400)
  assert.match(response.payload, /must be a JSON object/)
  response = await callApi(h, route, post({}))
  assert.equal(response.status, 400)
  assert.match(response.payload, /non-empty search text or a regular expression/)
  response = await callApi(h, route, post({ pattern: 'x', mode: 'bogus' }))
  assert.equal(response.status, 400)
  assert.match(response.payload, /mode must be one of: title, context, thinking, tool_calls, user_input, context_inject, non_user_input, session_log/)
  response = await callApi(h, route, post({ pattern: 'x', workspace_id: 42 }))
  assert.equal(response.status, 400)
  assert.match(response.payload, /workspace_id must be a string/)
  response = await callApi(h, route, post({ pattern: '([' }))
  assert.equal(response.status, 200, 'regex is off by default: regex metacharacters are literal text')
  assert.equal(JSON.parse(response.payload).regex, false)
  response = await callApi(h, route, post({ pattern: '([', regex: true }))
  assert.equal(response.status, 400)
  assert.match(response.payload, /Invalid regular expression/)
  response = await callApi(h, route, post({ pattern: 'x', workspace_id: 'ws-missing' }))
  assert.equal(response.status, 400)
  assert.match(JSON.parse(response.payload).error, /Workspace "ws-missing" not found/)

  h.addSession('session-ui-scope', {
    events: [
      { type: 'session/title', seq: 1, data: { title: 'Endpoint title marker' } },
      { type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'endpoint user marker' }] } },
      { type: 'user/message', seq: 3, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'endpoint injected marker' }] } },
      { type: 'user/message', seq: 4, data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'endpoint peer marker' }] } },
      { type: 'assistant/message', seq: 5, data: { message: { content: [{ type: 'text', text: 'endpoint context marker' }, { type: 'reasoning', text: 'endpoint thinking marker' }] } } },
      { type: 'tool/call', seq: 6, data: { name: 'endpoint_tool', arguments: '"endpoint calls marker"' } },
      { type: 'tool/result', seq: 7, data: { content: [{ type: 'text', text: 'endpoint tool result marker' }] } }
    ]
  })
  h.addSession('session-archived', { events: [{ type: 'session/title', seq: 1, data: { title: 'archived endpoint marker' } }] })
  h.addSession('session-sub-ui', { meta: { origin: 'subagent' }, events: [{ type: 'session/title', seq: 1, data: { title: 'subagent endpoint marker' } }] })

  const scopes = [
    ['title', 'Endpoint title'],
    ['context', 'endpoint context marker'],
    ['context', 'endpoint tool result marker'],
    ['thinking', 'endpoint thinking marker'],
    ['tool_calls', 'endpoint_tool'],
    ['user_input', 'endpoint user marker'],
    ['context_inject', 'endpoint injected marker'],
    ['non_user_input', 'endpoint peer marker'],
    ['session_log', 'endpoint peer marker']
  ]
  for (const [mode, pattern] of scopes) {
    const found = await search({ pattern, mode })
    assert.equal(found.status, 200, mode + ' returns 200')
    assert.equal(found.body.ok, true)
    assert.equal(found.body.mode, mode)
    assert.ok(found.body.total >= 1, mode + ' finds its marker: ' + JSON.stringify(found.body))
    assert.ok(found.body.sessions.some((node) => node.sessionId === 'session-ui-scope'), mode + ' attributes the match')
  }
  assert.equal((await search({ pattern: 'endpoint user marker', mode: 'context' })).body.total, 0, 'context excludes human messages')
  assert.equal((await search({ pattern: 'turn/start' })).body.mode, 'session_log', 'omitted mode keeps the tool default')

  const insensitive = await search({ pattern: 'ENDPOINT TITLE', mode: 'title' })
  assert.equal(insensitive.body.total, 1)
  const sensitive = await search({ pattern: 'ENDPOINT TITLE', mode: 'title', case_sensitive: true })
  assert.equal(sensitive.body.total, 0)

  assert.equal((await search({ pattern: 'archived endpoint', mode: 'title' })).body.total, 0)
  assert.equal((await search({ pattern: 'archived endpoint', mode: 'title', include_archived: true })).body.total, 1)
  assert.equal((await search({ pattern: 'subagent endpoint', mode: 'title' })).body.total, 0)
  assert.equal((await search({ pattern: 'subagent endpoint', mode: 'title', include_subagents: true })).body.total, 1)

  h.addSession('session-foreign', {
    meta: { cwd: OTHER_CWD },
    events: [{ type: 'session/title', seq: 1, data: { title: 'foreign workspace-filter-hit' } }]
  })
  h.workspaces[1].sessionIds.push('session-foreign')
  assert.equal((await search({ pattern: 'workspace-filter-hit', mode: 'title' })).body.total, 1)
  const otherOnly = await search({ pattern: 'workspace-filter-hit', mode: 'title', workspace_id: 'ws-other' })
  assert.equal(otherOnly.body.total, 1)
  assert.equal(otherOnly.body.sessions[0].sessionId, 'session-foreign')
  assert.equal((await search({ pattern: 'workspace-filter-hit', mode: 'title', workspace_id: 'ws-demo' })).body.total, 0)

  const bounded = await search({ pattern: 'endpoint', mode: 'session_log', limit: 1 })
  assert.equal(bounded.status, 200)
  assert.equal(bounded.body.returned, 1)
  assert.equal(bounded.body.truncated, true)
  assert.ok(bounded.body.total > 1)

  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0, 'manual UI search is read-only and needs no agent approval')
})

test('session_remove permanently removes through deleteSession and reports cascaded ids', async () => {
  const h = await harnessWithDeleteTools({
    mode: 'workspace-write',
    deleteResult: ['session-source', 'session-sub', 'session-side']
  })
  const result = await h.tools.get('session_remove').execute(
    { description: 'remove obsolete synthetic session', session_id: 'session-source' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'session-source')
  assert.deepEqual(result.deletedSessionIds, ['session-source', 'session-sub', 'session-side'])
  assert.equal(result.title, 'session-source title')
  assert.equal(result.purpose, 'remove obsolete synthetic session')
  const deleteCall = h.state.calls.find((call) => call.kind === 'deleteSession')
  assert.equal(deleteCall.id, 'session-source')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  const approval = h.state.calls.find((call) => call.kind === 'approval').request
  assert.equal(approval.toolName, 'session_remove')
  assert.match(approval.reason, /permanently remove session-source/)
  assert.match(approval.displayReason.en, /cannot be undone/)
  assert.match(approval.displayReason.zh, /无法恢复/)
  assert.match(approval.displayReason.zh, /目的：remove obsolete synthetic session/)
})

test('session_remove fails closed on rejection and protects self and calling ancestors', async () => {
  const rejected = await harnessWithDeleteTools({ mode: 'workspace-write' })
  rejected.state.approvalOutcome = 'rejected'
  await assert.rejects(
    () => rejected.tools.get('session_remove').execute({ description: 'remove', session_id: 'session-source' }, rejected.exec),
    /Not approved/
  )
  assert.equal(rejected.state.calls.filter((call) => call.kind === 'deleteSession').length, 0)

  const self = await harnessWithDeleteTools()
  await assert.rejects(
    () => self.tools.get('session_remove').execute({ description: 'remove self', session_id: 'local:self' }, self.exec),
    /Cannot permanently remove the caller itself/
  )

  const ancestor = await harnessWithDeleteTools()
  ancestor.exec.agent.session.header = { origin: 'subagent', parentSession: 'session-source', cwd: CALLER_CWD }
  await assert.rejects(
    () => ancestor.tools.get('session_remove').execute({ description: 'remove root', session_id: 'session-source' }, ancestor.exec),
    /ancestor of the calling Session/
  )
  assert.equal(ancestor.state.calls.filter((call) => call.kind === 'deleteSession').length, 0)
})

test('session_remove maps official deletion failures and rejects unsupported backends before approval', async () => {
  const errorCases = [
    [{ name: 'WorkspaceUnknownSessionError' }, /no longer exists/],
    [{ name: 'WorkspaceSessionDeleteOriginError' }, /parent Session still exists/],
    [{ name: 'WorkspaceSessionDeleteUnsupportedError' }, /does not support deletion/],
    [{ name: 'WorkspaceSessionReleaseTimeoutError', sessionIds: ['session-source'], timeoutMs: 3000 }, /could not stop and release session-source within 3000 ms/],
    [{ name: 'SessionAlreadyOwnedError', sessionId: 'session-source' }, /still held by another DSH process/],
    [{ name: 'WorkspaceSessionDeleteFailedError', remainingSessionIds: ['session-source'], cause: new Error('disk full') }, /Session\(s\) still existing: session-source.*disk full/]
  ]
  for (const [error, pattern] of errorCases) {
    const h = await harnessWithDeleteTools({ deleteSession: () => { throw Object.assign(new Error(error.name), error) } })
    await assert.rejects(
      () => h.tools.get('session_remove').execute({ description: 'remove', session_id: 'session-source' }, h.exec),
      pattern
    )
  }
  const backend = await harnessWithDeleteTools({ mode: 'workspace-write', deleteSupported: false })
  await assert.rejects(
    () => backend.tools.get('session_remove').execute({ description: 'remove', session_id: 'session-source' }, backend.exec),
    /session persistence backend does not support deletion/
  )
  assert.equal(backend.state.calls.filter((call) => call.kind === 'approval').length, 0)
  assert.equal(backend.state.calls.filter((call) => call.kind === 'deleteSession').length, 0)
})

test('session_remove explains live write-holder failures separately from another process', async () => {
  const h = await harnessWithDeleteTools({ deleteSession: () => { throw Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError', sessionId: 'session-source' }) } })
  h.state.agents.set('session-source', h.agentFor('session-source'))
  await assert.rejects(
    () => h.tools.get('session_remove').execute({ description: 'remove live', session_id: 'session-source' }, h.exec),
    /still held by a live Agent in this DSH Host.*restart DSH so the Session becomes cold/
  )
})

test('session_remove and session_remove_archived are not registered without deleteSession', () => {
  const h = harness({ withoutDeleteSession: true })
  assert.equal(h.tools.has('session_remove'), false)
  assert.equal(h.tools.has('session_remove_archived'), false)
  const capabilities = h.state.services.sessionProviders.get('local').capabilities
  assert.equal(capabilities.includes('remove'), false)
})

test('session_remove_archived previews by default and removes with one approval when dry_run=false', async () => {
  const h = await harnessWithDeleteTools({
    mode: 'workspace-write',
    archived: ['session-arch-a', 'session-arch-b'],
    deleteSession(id) {
      return id === 'session-arch-a' ? ['session-arch-a', 'session-arch-child'] : [id]
    }
  })
  h.addSession('session-arch-a')
  h.addSession('session-arch-b')
  h.workspaces[0].sessionIds.push('session-arch-a')
  h.workspaces[1].sessionIds.push('session-arch-b')
  const preview = await h.tools.get('session_remove_archived').execute(
    { description: 'preview cleanup', workspace_id: 'ws-demo' },
    h.exec
  )
  assert.equal(preview.dryRun, true)
  assert.equal(preview.scope, 'workspace')
  assert.deepEqual(preview.candidates, ['session-arch-a'])
  assert.equal(preview.candidateCount, 1)
  assert.equal(preview.deletedCount, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
  assert.equal(h.state.calls.filter((call) => call.kind === 'deleteSession').length, 0)

  const actual = await h.tools.get('session_remove_archived').execute(
    { description: 'cleanup demo archive', workspace_id: 'ws-demo', dry_run: false },
    h.exec
  )
  assert.equal(actual.ok, true)
  assert.equal(actual.dryRun, false)
  assert.deepEqual(actual.deletedSessionIds, ['session-arch-a', 'session-arch-child'])
  assert.equal(actual.deletedCount, 2)
  assert.deepEqual(actual.failed, [])
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  const approval = h.state.calls.find((call) => call.kind === 'approval').request
  assert.equal(approval.toolName, 'session_remove_archived')
  assert.match(approval.displayReason.en, /1 archived Session/)
  assert.equal(h.state.calls.filter((call) => call.kind === 'deleteSession').length, 1)
})

test('session_remove_archived rejects ambiguous scopes and reports per-session failures', async () => {
  const h = await harnessWithDeleteTools({
    mode: 'workspace-write',
    archived: ['session-arch-a', 'session-arch-b'],
    deleteSession(id) {
      if (id === 'session-arch-b') throw Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError', sessionId: id })
      return [id]
    }
  })
  await assert.rejects(
    () => h.tools.get('session_remove_archived').execute({ description: 'none' }, h.exec),
    /Pass workspace_id.*or all_workspaces=true/
  )
  await assert.rejects(
    () => h.tools.get('session_remove_archived').execute({ description: 'both', workspace_id: 'ws-demo', all_workspaces: true }, h.exec),
    /either workspace_id or all_workspaces=true, not both/
  )
  const result = await h.tools.get('session_remove_archived').execute(
    { description: 'cleanup all', all_workspaces: true, dry_run: false },
    h.exec
  )
  assert.equal(result.ok, false)
  assert.equal(result.scope, 'all')
  assert.deepEqual(result.deletedSessionIds, ['session-arch-a'])
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].sessionId, 'session-arch-b')
  assert.match(result.failed[0].error, /still held by another DSH process/)
})

test('permanent removal tools are disabled by default and the local provider refuses them until enabled', async () => {
  const h = harness({ webServer: true })
  assert.equal(h.tools.has('session_remove'), false, 'session_remove is not registered by default')
  assert.equal(h.tools.has('session_remove_archived'), false, 'session_remove_archived is not registered by default')
  const local = h.state.services.sessionProviders.get('local')
  assert.equal(local.capabilities.includes('remove'), false, 'local provider does not advertise remove while disabled')
  await assert.rejects(
    async () => local.provider.remove({ description: 'try disabled removal', session_id: 'session-source' }, h.exec),
    /disabled in Session Utils settings/
  )
  assert.equal(h.state.calls.filter((call) => call.kind === 'deleteSession').length, 0)
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token }
  const state = JSON.parse((await callApi(h, '/session-utils/api/state', { headers })).payload)
  const byName = new Map(state.approval.map((entry) => [entry.name, entry]))
  for (const name of ['session_remove', 'session_remove_archived']) {
    assert.equal(byName.get(name).enabled, false, name + ' is listed as disabled by default')
    assert.equal(byName.get(name).approval, true, name + ' keeps its write approval default')
  }
  await enableTools(h, ['session_remove', 'session_remove_archived'])
  assert.equal(h.tools.has('session_remove'), true)
  assert.equal(h.tools.has('session_remove_archived'), true)
  assert.equal(h.state.services.sessionProviders.get('local').capabilities.includes('remove'), true)
  const enabledState = JSON.parse((await callApi(h, '/session-utils/api/state', { headers })).payload)
  const enabledByName = new Map(enabledState.approval.map((entry) => [entry.name, entry]))
  assert.equal(enabledByName.get('session_remove').enabled, true)
  assert.equal(enabledByName.get('session_remove_archived').enabled, true)
})

test('session_history pages the official events API for ordinary and subagent sessions', async () => {
  const h = harness()
  h.state.eventsPage = {
    records: [{ type: 'event', event: { type: 'assistant/message', seq: 8, time: 1008, data: { message: { content: [{ type: 'text', text: 'full history text' }] } } } }],
    hasMore: true,
    cursor: 8
  }
  const result = await h.tools.get('session_history').execute(
    { description: 'read history', session_id: 'session-source', before_seq: 10, through_seq: 12, max_messages: 20, min_messages: 2, min_turns: 1 },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'session-source')
  assert.equal(result.addressKind, 'session')
  assert.equal(result.cursor, 8)
  assert.equal(result.hasMore, true)
  assert.equal(result.records[0].event.seq, 8)
  const call = h.state.calls.find((entry) => entry.kind === 'events')
  assert.deepEqual(call.request, {
    address: { kind: 'session', sessionId: 'session-source' },
    beforeSeq: 10,
    throughSeq: 12,
    maxMessages: 20,
    turnWindow: { minMessages: 2, minTurns: 1 }
  })
  await assert.rejects(
    () => h.tools.get('session_history').execute({ description: 'bad window', session_id: 'session-source', min_messages: 2 }, h.exec),
    /must be supplied together/
  )

  h.addSession('session-child', {
    meta: { parentSession: 'session-source', origin: 'subagent', delegationDepth: 1 },
    summary: { parentSessionId: 'session-source', origin: 'subagent' }
  })
  h.state.eventsPage = { records: [], hasMore: false, cursor: 4 }
  const child = await h.tools.get('session_history').execute(
    { description: 'read child history', session_id: 'session-child' },
    h.exec
  )
  assert.equal(child.addressKind, 'subagent')
  const childCall = h.state.calls.filter((entry) => entry.kind === 'events').at(-1)
  assert.deepEqual(childCall.request.address, {
    kind: 'subagent',
    parentSessionId: 'session-source',
    childSessionId: 'session-child',
    mode: 'unknown'
  })
})

test('session_state and session_queue expose passive state and normalize queue items', async () => {
  const h = harness()
  h.state.passiveState = {
    cursor: 9,
    active: true,
    running: true,
    queue: [{ id: 'msg-1', placement: 'queued', rpcId: 'rpc-1', content: [{ type: 'text', text: 'later' }] }],
    pendingInput: ['approval', 'question']
  }
  const state = await h.tools.get('session_state').execute({ description: 'read state', session_id: 'session-source' }, h.exec)
  assert.equal(state.cursor, 9)
  assert.equal(state.active, true)
  assert.equal(state.running, true)
  assert.deepEqual(state.pendingInput, ['approval', 'question'])
  assert.deepEqual(state.queue, [{ id: 'msg-1', placement: 'queued', rpcId: 'rpc-1', content: [{ type: 'text', text: 'later' }] }])

  const queue = await h.tools.get('session_queue').execute({ description: 'read queue', session_id: 'session-source' }, h.exec)
  assert.equal(queue.available, true)
  assert.equal(queue.queue.length, 1)
  assert.equal(queue.queue[0].id, 'msg-1')
  assert.deepEqual(queue.pendingInput, ['approval', 'question'])

  h.state.passiveState = { cursor: 1, active: false, running: false, queue: null, pendingInput: [] }
  const cold = await h.tools.get('session_queue').execute({ description: 'cold queue', session_id: 'session-source' }, h.exec)
  assert.equal(cold.available, false)
  assert.deepEqual(cold.queue, [])
})

test('session_queue_update asks once and maps edit, remove, steer and resume to the Host', async () => {
  const h = harness({ mode: 'workspace-write' })
  const edit = await h.tools.get('session_queue_update').execute(
    { description: 'fix queued prompt', session_id: 'session-source', action: 'edit', item_id: 'msg-1', text: 'updated' },
    h.exec
  )
  assert.equal(edit.accepted, true)
  assert.equal(edit.action, 'edit')
  let call = h.state.calls.find((entry) => entry.kind === 'updateQueue')
  assert.deepEqual(call.request, {
    sessionId: 'session-source',
    itemId: 'msg-1',
    action: { kind: 'edit', content: [{ type: 'text', text: 'updated' }] }
  })
  assert.equal(h.state.calls.filter((entry) => entry.kind === 'approval').length, 1)
  const approval = h.state.calls.find((entry) => entry.kind === 'approval').request
  assert.doesNotMatch(approval.displayReason.en, /updated/, 'raw replacement text is not in the approval headline')
  assert.match(approval.displayReason.zh, /目的：fix queued prompt/)

  await h.tools.get('session_queue_update').execute(
    { description: 'drop queued prompt', session_id: 'session-source', action: 'remove', item_id: 'msg-1' },
    h.exec
  )
  call = h.state.calls.filter((entry) => entry.kind === 'updateQueue').at(-1)
  assert.deepEqual(call.request.action, { kind: 'remove' })

  await h.tools.get('session_queue_update').execute(
    { description: 'steer queued prompt', session_id: 'session-source', action: 'steer', item_id: 'msg-1' },
    h.exec
  )
  call = h.state.calls.filter((entry) => entry.kind === 'updateQueue').at(-1)
  assert.deepEqual(call.request.action, { kind: 'steer' })

  const resumed = await h.tools.get('session_queue_update').execute(
    { description: 'resume queue', session_id: 'session-source', action: 'resume' },
    h.exec
  )
  assert.equal(resumed.accepted, true)
  assert.deepEqual(h.state.calls.find((entry) => entry.kind === 'resumeQueue').request, { sessionId: 'session-source' })

  await assert.rejects(
    () => h.tools.get('session_queue_update').execute(
      { description: 'blank edit', session_id: 'session-source', action: 'edit', item_id: 'msg-1', text: '   ' },
      h.exec
    ),
    /text must be non-empty/
  )
  await assert.rejects(
    () => h.tools.get('session_queue_update').execute(
      { description: 'missing item', session_id: 'session-source', action: 'remove' },
      h.exec
    ),
    /item_id is required/
  )
})

test('session_projections returns filtered values, migration hints and none', async () => {
  const h = harness()
  h.state.projectionsValue = { kind: 'sequenced', asOfSeq: 4, values: { title: 'fixture title', modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' } } }
  const filtered = await h.tools.get('session_projections').execute(
    { description: 'read title projection', session_id: 'session-source', keys: ['title'] },
    h.exec
  )
  assert.equal(filtered.kind, 'sequenced')
  assert.equal(filtered.asOfSeq, 4)
  assert.deepEqual(Object.keys(filtered.values), ['title'])
  assert.equal(filtered.values.title, 'fixture title')

  h.state.projectionsValue = { kind: 'migration-required', values: { title: 'cached hint' } }
  const migration = await h.tools.get('session_projections').execute(
    { description: 'migration projections', session_id: 'session-source' },
    h.exec
  )
  assert.equal(migration.kind, 'migration-required')
  assert.equal('asOfSeq' in migration, false)
  assert.equal(migration.values.title, 'cached hint')

  h.state.projectionsValue = null
  const none = await h.tools.get('session_projections').execute(
    { description: 'absent projections', session_id: 'session-source' },
    h.exec
  )
  assert.equal(none.kind, 'none')
  assert.deepEqual(none.values, {})
  await assert.rejects(
    () => h.tools.get('session_projections').execute({ description: 'empty keys', session_id: 'session-source', keys: [] }, h.exec),
    /keys must be a non-empty array/
  )
})

test('session_command_list and session_command_run use the optional Host commands service', async () => {
  const h = harness({ mode: 'workspace-write' })
  const calls = []
  h.state.services.commands = {
    list(agent) {
      calls.push({ kind: 'list', agentId: agent.id })
      return [
        { name: 'goal', description: 'Inspect the goal', input: { hint: 'status', attachments: false } },
        { name: 'compact', description: 'Compact context' }
      ]
    },
    find(agent, name) {
      calls.push({ kind: 'find', agentId: agent.id, name })
      return name === 'goal' ? { name: 'goal' } : undefined
    },
    async execute(agent, line, attachments, signal) {
      calls.push({ kind: 'execute', agentId: agent.id, line, attachments, hasSignal: signal instanceof AbortSignal })
      if (line.startsWith('/goal fail')) return { commandId: 'cmd-fail', result: { kind: 'error', text: 'goal handler failed' } }
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'goal status ok', sourceEventSeq: 12 } }
    }
  }
  const listed = await h.tools.get('session_command_list').execute(
    { description: 'list commands', session_id: 'session-source' },
    h.exec
  )
  assert.equal(listed.ok, true)
  assert.equal(listed.commands.length, 2)
  assert.equal(listed.commands[0].name, 'goal')
  assert.equal(listed.commands[0].input.hint, 'status')
  assert.equal(calls.filter((call) => call.kind === 'list').length, 1)

  const ran = await h.tools.get('session_command_run').execute(
    { description: 'read goal status', session_id: 'session-source', line: '/goal status' },
    h.exec
  )
  assert.equal(ran.ok, true)
  assert.equal(ran.command, 'goal')
  assert.equal(ran.commandId, 'cmd-1')
  assert.equal(ran.resultText, 'goal status ok')
  assert.equal(ran.sourceEventSeq, 12)
  const executeCall = calls.find((call) => call.kind === 'execute')
  assert.equal(executeCall.line, '/goal status')
  assert.deepEqual(executeCall.attachments, [])
  assert.equal(executeCall.hasSignal, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  const approval = h.state.calls.find((call) => call.kind === 'approval').request
  assert.equal(approval.toolName, 'session_command_run')
  assert.match(approval.reason, /run \/goal on session-source/)
  assert.doesNotMatch(approval.displayReason.en, /\/goal status/)

  await assert.rejects(
    () => h.tools.get('session_command_run').execute(
      { description: 'fail goal', session_id: 'session-source', line: '/goal fail' },
      h.exec
    ),
    /Slash command \/goal failed.*goal handler failed/
  )
  await assert.rejects(
    () => h.tools.get('session_command_run').execute(
      { description: 'unknown command', session_id: 'session-source', line: '/missing' },
      h.exec
    ),
    /Slash command \/missing is not available/
  )
  const withoutService = harness()
  await assert.rejects(
    () => withoutService.tools.get('session_command_list').execute(
      { description: 'no service', session_id: 'session-source' },
      withoutService.exec
    ),
    /does not expose the slash-command service/
  )
  assert.equal(withoutService.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_attachment exports an image from an event through the Host attachment service', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-source', {
    events: [
      { type: 'session/title', seq: 0, data: { title: 'Image session' } },
      {
        type: 'user/message',
        seq: 1,
        data: {
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 11, width: 2, height: 3 } },
            { type: 'image', attachment: { attachmentId: 'att-2', mediaType: 'image/jpeg', bytes: 11, width: 4, height: 5 } }
          ]
        }
      }
    ]
  })
  const first = await h.tools.get('session_attachment').execute(
    { description: 'export screenshot', session_id: 'session-source', seq: 1, path: 'session-attachment-test.png' },
    h.exec
  )
  assert.equal(first.ok, true)
  assert.equal(first.seq, 1)
  assert.equal(first.index, 0)
  assert.equal(first.attachmentId, 'att-1')
  assert.equal(first.mediaType, 'image/png')
  assert.equal(first.width, 2)
  assert.equal(first.height, 3)
  assert.equal(first.bytes, Buffer.byteLength('image-bytes'))
  assert.equal(readFileSync(first.path, 'utf8'), 'image-bytes')
  assert.equal(h.state.calls.find((call) => call.kind === 'attachment').request.attachment.attachmentId, 'att-1')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  const second = await h.tools.get('session_attachment').execute(
    { description: 'export second image', session_id: 'session-source', seq: 1, index: 1, path: 'session-attachment-test-2.jpg' },
    h.exec
  )
  assert.equal(second.attachmentId, 'att-2')
  assert.equal(second.mediaType, 'image/jpeg')
  await assert.rejects(
    () => h.tools.get('session_attachment').execute(
      { description: 'overwrite without flag', session_id: 'session-source', seq: 1, path: 'session-attachment-test.png' },
      h.exec
    ),
    /already exists; pass overwrite=true/
  )
  await assert.rejects(
    () => h.tools.get('session_attachment').execute(
      { description: 'missing image index', session_id: 'session-source', seq: 1, index: 9, path: 'missing.png' },
      h.exec
    ),
    /index 9 is unavailable/
  )
})

test('workspace_resolve finds all shared-directory workspaces and resolves session ownership', async () => {
  const h = harness()
  h.workspaces.push(h.makeWorkspace('ws-copy', 'Demo copy', CALLER_CWD))
  const byPath = await h.tools.get('workspace_resolve').execute(
    { description: 'resolve demo directory', path: CALLER_CWD },
    h.exec
  )
  assert.equal(byPath.ok, true)
  assert.equal(byPath.kind, 'path')
  assert.equal(byPath.total, 2)
  assert.equal(byPath.workspaces[0].id, 'ws-demo')
  assert.equal(byPath.workspaces[1].id, 'ws-copy')
  assert.equal(byPath.workspaces[0].current, true)
  assert.equal(byPath.workspaces[0].pathOk, true)
  assert.equal(byPath.workspaces[0].resources[0].available, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)

  await assert.rejects(
    () => h.tools.get('workspace_resolve').execute({ description: 'missing dir', path: 'definitely-missing-dir' }, h.exec),
    /does not exist on this Host/
  )
  await assert.rejects(
    () => h.tools.get('workspace_resolve').execute({ description: 'both inputs', path: CALLER_CWD, session_id: 'session-source' }, h.exec),
    /Pass exactly one of path or session_id/
  )

  const bySession = await h.tools.get('workspace_resolve').execute(
    { description: 'resolve session owner', session_id: 'session-source' },
    h.exec
  )
  assert.equal(bySession.kind, 'session')
  assert.equal(bySession.sessionId, 'session-source')
  assert.equal(bySession.total, 1)
  assert.equal(bySession.workspaces[0].id, 'ws-demo')

  addForeignSession(h)
  await assert.rejects(
    () => h.tools.get('workspace_resolve').execute({ description: 'foreign session', session_id: 'session-foreign' }, h.exec),
    /another workspace/
  )
  const granted = await h.tools.get('workspace_resolve').execute(
    { description: 'foreign session with grant', session_id: 'session-foreign', workspace_id: 'ws-other' },
    h.exec
  )
  assert.equal(granted.workspaces[0].id, 'ws-other')
})

test('workspace_info returns environment resources, membership and counts', async () => {
  const h = harness()
  h.state.archived.add('session-source')
  h.state.pinned = [SELF_ID]
  const result = await h.tools.get('workspace_info').execute(
    { description: 'inspect demo workspace', workspace_id: 'ws-demo' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.workspace.id, 'ws-demo')
  assert.equal(result.workspace.title, 'Demo')
  assert.equal(result.workspace.environmentId, 'env-ws-demo')
  assert.equal(result.workspace.current, true)
  assert.deepEqual(result.workspace.sessionIds, ['session-source', SELF_ID])
  assert.deepEqual(result.workspace.archivedSessionIds, ['session-source'])
  assert.deepEqual(result.workspace.pinnedSessionIds, [SELF_ID])
  assert.deepEqual(result.workspace.resources, [{ kind: 'dir', path: CALLER_CWD, available: true }])
  assert.deepEqual(result.counts, { sessions: 2, archived: 1, pinned: 1 })
  await assert.rejects(
    () => h.tools.get('workspace_info').execute({ description: 'missing', workspace_id: 'ws-missing' }, h.exec),
    /not found|Unknown|no such/i
  )
})

test('workspace_check_resources reports available and missing directories', async () => {
  const h = harness()
  const missing = join(TEST_WORKSPACE_ROOT, 'missing-check-dir')
  const checked = await h.tools.get('workspace_check_resources').execute(
    { description: 'check candidate directories', paths: [CALLER_CWD, missing] },
    h.exec
  )
  assert.equal(checked.checked, 2)
  assert.equal(checked.items[0].available, true)
  assert.equal(checked.items[1].available, false)
  assert.deepEqual(checked.unavailable, [missing])
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)

  const workspaceCheck = await h.tools.get('workspace_check_resources').execute(
    { description: 'check workspace directories', workspace_id: 'ws-demo' },
    h.exec
  )
  assert.equal(workspaceCheck.checked, 1)
  assert.equal(workspaceCheck.items[0].path, CALLER_CWD)
  await assert.rejects(
    () => h.tools.get('workspace_check_resources').execute({ description: 'nothing' }, h.exec),
    /Pass workspace_id or at least one entry in paths/
  )
})

test('workspace_update_environment replaces directories with approval and validation', async () => {
  const h = harness({ mode: 'workspace-write' })
  const result = await h.tools.get('workspace_update_environment').execute(
    { description: 'move project directory', workspace_id: 'ws-demo', directories: [FRESH_CWD] },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.workspaceId, 'ws-demo')
  assert.equal(result.environmentId, 'env-ws-demo')
  assert.deepEqual(result.resources, [{ kind: 'dir', path: FRESH_CWD }])
  assert.deepEqual(result.previousDirectories, [CALLER_CWD])
  assert.deepEqual(h.workspaces[0].defaultEnvironmentId, 'env-ws-demo')
  const list = await h.tools.get('workspace_list').execute({ description: 'check updated path' }, h.exec)
  assert.equal(list.workspaces.find((workspace) => workspace.id === 'ws-demo').path, FRESH_CWD)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  const approval = h.state.calls.find((call) => call.kind === 'approval').request
  assert.equal(approval.toolName, 'workspace_update_environment')
  assert.match(approval.displayReason.en, /Session logs and workspace membership are not rewritten/)

  await assert.rejects(
    () => h.tools.get('workspace_update_environment').execute(
      { description: 'relative directory', workspace_id: 'ws-demo', directories: ['relative/path'] },
      h.exec
    ),
    /fully qualified absolute directory path/
  )
  await assert.rejects(
    () => h.tools.get('workspace_update_environment').execute(
      { description: 'duplicate directories', workspace_id: 'ws-demo', directories: [FRESH_CWD, FRESH_CWD] },
      h.exec
    ),
    /must not repeat/
  )
  const missing = join(TEST_WORKSPACE_ROOT, 'missing-update-dir')
  await assert.rejects(
    () => h.tools.get('workspace_update_environment').execute(
      { description: 'missing directory', workspace_id: 'ws-demo', directories: [missing] },
      h.exec
    ),
    /Could not update the environment/
  )
})

test('workspace_initialize_default uses workspaceController when available', async () => {
  const h = harness({ mode: 'workspace-write' })
  await assert.rejects(
    () => h.tools.get('workspace_initialize_default').execute({ description: 'init without service' }, h.exec),
    /does not expose the default-workspace initializer/
  )
  const calls = []
  h.state.services.workspaceController = {
    async initializeDefault(signal) {
      calls.push(signal)
      return {
        workspace: {
          workspaceId: 'ws-init-default',
          title: 'default-workspace',
          path: FRESH_CWD,
          sessionIds: []
        }
      }
    }
  }
  const first = await h.tools.get('workspace_initialize_default').execute(
    { description: 'initialize default workspace' },
    h.exec
  )
  assert.equal(first.ok, true)
  assert.equal(first.initialized, true)
  assert.deepEqual(first.workspace, {
    id: 'ws-init-default',
    title: 'default-workspace',
    path: FRESH_CWD,
    sessionIds: []
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0] instanceof AbortSignal, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)

  h.state.services.workspaceController.initializeDefault = async () => undefined
  const ineligible = await h.tools.get('workspace_initialize_default').execute(
    { description: 'initialize default ineligible' },
    h.exec
  )
  assert.equal(ineligible.initialized, false)
  assert.equal('workspace' in ineligible, false)
})

test('session_reorder moves within workspace manual order and skips unchanged writes', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-extra')
  h.workspaces[0].sessionIds.push('session-extra')
  const moved = await h.tools.get('session_reorder').execute(
    { description: 'move extra first', session_id: 'session-extra', before_session_id: 'session-source' },
    h.exec
  )
  assert.equal(moved.ok, true)
  assert.equal(moved.changed, true)
  assert.equal(moved.workspaceId, 'ws-demo')
  assert.equal(moved.beforeSessionId, 'session-source')
  assert.deepEqual(h.workspaces[0].sessionIds, ['session-extra', 'session-source', SELF_ID])
  assert.equal(h.state.calls.filter((call) => call.kind === 'insertSessionBefore').length, 1)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)

  const again = await h.tools.get('session_reorder').execute(
    { description: 'already first', session_id: 'session-extra', before_session_id: 'session-source' },
    h.exec
  )
  assert.equal(again.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'insertSessionBefore').length, 1)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)

  const appended = await h.tools.get('session_reorder').execute(
    { description: 'move extra to end', session_id: 'session-extra' },
    h.exec
  )
  assert.equal(appended.changed, true)
  assert.deepEqual(h.workspaces[0].sessionIds, ['session-source', SELF_ID, 'session-extra'])
  await assert.rejects(
    () => h.tools.get('session_reorder').execute(
      { description: 'bad anchor', session_id: 'session-extra', before_session_id: 'session-missing' },
      h.exec
    ),
    /not accounted by workspace/
  )
})

test('session_ungroup detaches membership without touching the Session', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-extra')
  h.workspaces[0].sessionIds.push('session-extra')
  const result = await h.tools.get('session_ungroup').execute(
    { description: 'ungroup synthetic session', session_id: 'session-extra' },
    h.exec
  )
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.equal(result.workspaceId, 'ws-demo')
  assert.equal(result.previousWorkspace, 'Demo')
  assert.equal(h.workspaces[0].sessionIds.includes('session-extra'), false)
  assert.ok(h.state.inspected.has('session-extra'), 'the session history remains')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)

  const again = await h.tools.get('session_ungroup').execute(
    { description: 'already ungrouped', session_id: 'session-extra' },
    h.exec
  )
  assert.equal(again.changed, false)
  assert.equal(again.alreadyUngrouped, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  await assert.rejects(
    () => h.tools.get('session_ungroup').execute({ description: 'self', session_id: 'local:self' }, h.exec),
    /Cannot ungroup the caller itself/
  )
})

test('new Session tools dispatch to remote providers and expose local capabilities', async () => {
  const h = await harnessWithDeleteTools()
  const local = h.state.services.sessionProviders.get('local')
  for (const operation of ['remove', 'reorder', 'ungroup', 'history', 'state', 'projections', 'queue', 'queueUpdate', 'commandList', 'commandRun', 'attachment']) {
    assert.ok(local.capabilities.includes(operation), 'local provider capability: ' + operation)
  }
  const remoteCalls = []
  h.state.services.sessionProviders.register('demo', {
    async resolve(ref) { return { sessionId: 'remote-' + ref, kind: 'session' } },
    async remove(args) {
      remoteCalls.push({ op: 'remove', args })
      return { ok: true, sessionId: args.sessionId, deletedSessionIds: [args.sessionId], purpose: args.description }
    },
    async history(args) {
      remoteCalls.push({ op: 'history', args })
      return { ok: true, sessionId: args.sessionId, addressKind: 'session', cursor: 1, records: [], hasMore: false, purpose: args.description }
    }
  })
  const removed = await h.tools.get('session_remove').execute(
    { description: 'remote permanent removal', session_id: 'demo:abc' },
    h.exec
  )
  assert.equal(removed.sessionId, 'abc')
  assert.deepEqual(removed.deletedSessionIds, ['abc'])
  const history = await h.tools.get('session_history').execute(
    { description: 'remote history page', session_id: 'demo:abc', max_messages: 10 },
    h.exec
  )
  assert.equal(history.sessionId, 'abc')
  assert.equal(remoteCalls.length, 2)
  assert.equal(remoteCalls[0].args.session_id, 'demo:abc')
  assert.equal(remoteCalls[0].args.sessionId, 'abc')
  assert.equal(remoteCalls[1].args.max_messages, 10)
  assert.equal(remoteCalls[1].args.sessionId, 'abc')
  assert.equal(h.state.calls.filter((call) => call.kind === 'deleteSession').length, 0, 'remote deletion stays on the remote provider')
})

test('settings expose every new tool with independent enable and approval switches', async () => {
  const h = harness({ webServer: true, mode: 'workspace-write' })
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token, 'content-type': 'application/json', origin: 'dsh-app://app' }
  const readState = async () => {
    const response = await callApi(h, '/session-utils/api/state', { headers })
    assert.equal(response.status, 200)
    return JSON.parse(response.payload)
  }
  const state = await readState()
  const byName = new Map(state.approval.map((entry) => [entry.name, entry]))
  const readTools = ['session_history', 'session_state', 'session_projections', 'session_queue', 'session_command_list', 'workspace_resolve', 'workspace_info', 'workspace_check_resources']
  const writeTools = ['session_remove', 'session_remove_archived', 'session_queue_update', 'session_command_run', 'session_attachment', 'session_reorder', 'session_ungroup', 'workspace_update_environment', 'workspace_initialize_default']
  const highRiskTools = ['session_remove', 'session_remove_archived']
  for (const name of [...readTools, ...writeTools]) {
    const entry = byName.get(name)
    assert.ok(entry, 'settings list includes ' + name)
    assert.equal(entry.enabled, !highRiskTools.includes(name), name + (highRiskTools.includes(name) ? ' is disabled by default' : ' is enabled by default'))
    assert.equal(entry.approval, writeTools.includes(name), name + ' uses its category approval default')
  }
  assert.equal(h.tools.has('session_remove'), false, 'high-risk removal tool is not registered by default')
  assert.equal(h.tools.has('session_remove_archived'), false, 'high-risk batch removal tool is not registered by default')
  const post = (body) => ({ method: 'POST', headers, body: JSON.stringify(body) })
  let response = await callApi(h, '/session-utils/api/tools', post({ tools: { session_remove: true } }))
  assert.equal(response.status, 200)
  assert.equal(h.tools.has('session_remove'), true, 'enabling a tool registers it again')
  response = await callApi(h, '/session-utils/api/tools', post({ tools: { session_remove: false } }))
  assert.equal(response.status, 200)
  assert.equal(h.tools.has('session_remove'), false, 'disabling a tool unregisters it immediately')
  response = await callApi(h, '/session-utils/api/approval', post({ approval: { session_remove: false, session_history: true } }))
  assert.equal(response.status, 200)
  const toggled = await readState()
  const updated = new Map(toggled.approval.map((entry) => [entry.name, entry]))
  assert.equal(updated.get('session_remove').approval, false, 'write approval can be turned off by the user')
  assert.equal(updated.get('session_history').approval, true, 'read approval can be turned on by the user')
  const disabledWrite = await readState()
  assert.equal(disabledWrite.approval.length, state.approval.length, 'tool count remains stable across toggles')
})

test('tools and approval settings endpoints accept one batch update for a whole group', async () => {
  const h = harness({ webServer: true, mode: 'workspace-write' })
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token, 'content-type': 'application/json', origin: 'dsh-app://app' }
  const post = (body) => ({ method: 'POST', headers, body: JSON.stringify(body) })
  const readState = async () => JSON.parse((await callApi(h, '/session-utils/api/state', { headers })).payload)
  const before = await readState()
  const danger = before.approval.filter((entry) => entry.name === 'session_remove' || entry.name === 'session_remove_archived')
  assert.deepEqual(danger.map((entry) => entry.enabled), [false, false])
  assert.deepEqual(danger.map((entry) => entry.approval), [true, true])
  const tools = Object.fromEntries(before.approval.map((entry) => [entry.name, entry.enabled !== false]))
  tools.session_remove = true
  tools.session_remove_archived = true
  let response = await callApi(h, '/session-utils/api/tools', post({ tools }))
  assert.equal(response.status, 200)
  assert.equal(h.tools.has('session_remove'), true)
  assert.equal(h.tools.has('session_remove_archived'), true)
  assert.equal(h.state.services.sessionProviders.get('local').capabilities.includes('remove'), true)
  let current = await readState()
  assert.deepEqual(current.approval.filter((entry) => entry.name.startsWith('session_remove')).map((entry) => entry.enabled), [true, true])
  response = await callApi(h, '/session-utils/api/approval', post({ approval: { session_remove: false, session_remove_archived: false } }))
  assert.equal(response.status, 200)
  current = await readState()
  assert.deepEqual(current.approval.filter((entry) => entry.name.startsWith('session_remove')).map((entry) => entry.approval), [false, false])
  tools.session_remove = false
  tools.session_remove_archived = false
  response = await callApi(h, '/session-utils/api/tools', post({ tools }))
  assert.equal(response.status, 200)
  assert.equal(h.tools.has('session_remove'), false)
  assert.equal(h.tools.has('session_remove_archived'), false)
  assert.equal(h.state.services.sessionProviders.get('local').capabilities.includes('remove'), false)
})

test('session_utils_tools is a read-only unapproved tool listing the full catalog including unregistered tools', async () => {
  const h = harness({ mode: 'workspace-write' })
  assert.equal(h.tools.has('session_utils_tools'), true, 'session_utils_tools registers by default')
  const result = await h.tools.get('session_utils_tools').execute({ description: 'inspect plugin tool catalog' }, h.exec)
  assert.equal(result.ok, true)
  assert.equal(result.total, 66)
  assert.equal(result.tools.length, 66)
  assert.equal(new Set(result.tools.map((tool) => tool.name)).size, 66, 'every catalog tool appears once')
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0, 'listing tools asks for no approval')
  const byName = new Map(result.tools.map((tool) => [tool.name, tool]))
  const self = byName.get('session_utils_tools')
  assert.ok(self, 'lists itself')
  assert.equal(self.group, 'docs')
  assert.equal(self.groupZh, '文档')
  assert.equal(self.active, true)
  assert.equal(self.registered, true)
  assert.equal(self.status, 'active')
  assert.equal(self.approval, false)
  assert.equal(self.readOnly, true)
  assert.equal(self.write, false)
  assert.equal(self.defaultEnabled, true)
  assert.equal('parameters' in self, false, 'schemas are omitted unless requested')
  for (const name of ['session_remove', 'session_remove_archived']) {
    const tool = byName.get(name)
    assert.equal(tool.group, 'danger')
    assert.equal(tool.active, false)
    assert.equal(tool.registered, false)
    assert.equal(tool.enabled, false)
    assert.equal(tool.status, 'inactive')
    assert.equal(tool.approval, true)
    assert.equal(tool.write, true)
    assert.equal(tool.readOnly, false)
    assert.equal(tool.defaultEnabled, false)
    assert.match(tool.reason, /Disabled by default/)
  }
  const archivedCompact = byName.get('session_compact')
  assert.equal(archivedCompact.group, 'archive')
  assert.equal(archivedCompact.groupZh, '归档')
  assert.equal(archivedCompact.active, false)
  assert.equal(archivedCompact.registered, false)
  assert.equal(archivedCompact.status, 'inactive')
  assert.equal(archivedCompact.defaultEnabled, false)
  assert.equal(archivedCompact.available, true)
  assert.match(archivedCompact.reason, /Disabled by default/)
  for (const tool of result.tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 0, tool.name + ' has a description')
    assert.equal(tool.readOnly, !tool.write)
    if (tool.status !== 'active') assert.equal(typeof tool.reason, 'string', tool.name + ' explains inactivity')
  }
  assert.ok(result.tools.filter((tool) => tool.status === 'active').every((tool) => tool.registered && tool.active))
  assert.equal(result.counts.total, result.tools.length)
  assert.equal(result.counts.active + result.counts.inactive + result.counts.unavailable, result.total)
  assert.equal(result.counts.enabled + result.counts.disabled, result.total)
  assert.equal(result.counts.approvalRequired + result.counts.noApproval, result.total)
  const archiveGroup = await h.tools.get('session_utils_tools').execute({ description: 'archive group only', group: 'archive' }, h.exec)
  assert.deepEqual(archiveGroup.tools.map((tool) => tool.name), ['session_compact'])
  assert.equal(archiveGroup.tools[0].groupZh, '归档')
  assert.equal(archiveGroup.tools[0].defaultEnabled, false)

  const docs = await h.tools.get('session_utils_tools').execute({ description: 'docs group only', group: 'docs', include_schemas: true }, h.exec)
  assert.equal(docs.total, 2)
  assert.deepEqual(docs.tools.map((tool) => tool.name), ['session_utils_docs', 'session_utils_tools'])
  assert.equal(docs.counts.approvalRequired, 0)
  assert.equal(docs.counts.noApproval, 2)
  const listed = docs.tools.find((tool) => tool.name === 'session_utils_tools')
  assert.equal(listed.parameters.properties.include_schemas.type, 'boolean')
  assert.equal(listed.outputSchema.required.includes('tools'), true)
  assert.equal(listed.outputSchema.additionalProperties, false)

  const inactive = await h.tools.get('session_utils_tools').execute({ description: 'inactive only', status: 'inactive' }, h.exec)
  assert.deepEqual(inactive.tools.map((tool) => tool.name).sort(), ['session_compact', 'session_remove', 'session_remove_archived'])
  await assert.rejects(
    () => h.tools.get('session_utils_tools').execute({ description: 'bad group', group: 'missing-group' }, h.exec),
    /Unknown group "missing-group"/
  )
  await assert.rejects(
    () => h.tools.get('session_utils_tools').execute({ description: 'bad status', status: 'gone' }, h.exec),
    /Unknown status "gone"/
  )
})

test('session_utils_tools reports only genuinely absent Host seams as unavailable', async () => {
  const h = harness({ compaction: false, withoutDeleteSession: true })
  const result = await h.tools.get('session_utils_tools').execute({ description: 'catalog without optional seams', status: 'unavailable', include_schemas: true }, h.exec)
  const names = result.tools.map((tool) => tool.name).sort()
  assert.equal(names.includes('session_compact'), false, 'archived compaction is a regular tool even without the compaction seam')
  assert.ok(names.includes('session_remove'), 'missing deleteSession seam still appears')
  assert.ok(names.includes('session_remove_archived'), 'missing batch delete seam still appears')
  assert.ok(names.includes('session_cancel_sleep'), 'missing sleepControl seam still appears')
  assert.ok(names.includes('session_cancel_wait'), 'missing waitControl seam still appears')
  assert.equal(result.tools.filter((tool) => tool.name === 'session_utils_tools').length, 0, 'active self is filtered out by status=unavailable')
  for (const tool of result.tools) {
    assert.equal(tool.status, 'unavailable')
    assert.equal(tool.available, false)
    assert.equal(typeof tool.reason, 'string')
    assert.ok(tool.reason.length > 0)
  }
  const archive = await h.tools.get('session_utils_tools').execute({ description: 'archived compact without seam', group: 'archive', include_schemas: true }, h.exec)
  const compact = archive.tools.find((tool) => tool.name === 'session_compact')
  assert.ok(compact, 'archived compaction still appears in the catalog')
  assert.equal(compact.active, false)
  assert.equal(compact.available, true)
  assert.equal(compact.status, 'inactive')
  assert.equal(compact.defaultEnabled, false)
  assert.equal(compact.parameters.required.includes('session_id'), true)
  assert.equal(compact.outputSchema === null, false)
})

test('toggling the archived group registers and unregisters session_compact and syncs the local provider', async () => {
  const h = harness({ webServer: true })
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token, 'content-type': 'application/json', origin: 'dsh-app://app' }
  const setTools = async (tools) => {
    const response = await callApi(h, '/session-utils/api/tools', { method: 'POST', headers, body: JSON.stringify({ tools }) })
    assert.equal(response.status, 200)
  }
  assert.equal(h.tools.get('session_compact'), undefined)
  await setTools({ session_compact: true })
  assert.ok(h.tools.get('session_compact'), 'enabling the archived group registers session_compact')
  const local = h.state.services.sessionProviders.get('local')
  assert.equal(local.capabilities.includes('compact'), true)
  await setTools({ session_compact: false })
  assert.equal(h.tools.get('session_compact'), undefined, 'disabling unregisters it again')
  assert.equal(local.capabilities.includes('compact'), false)
  assert.equal(typeof local.provider.compact, 'function', 'the provider method stays available for a later enable')
})


// ── management panel Host API ─────────────────────────────────────────────

/** Normalize values across the VM-like host fixtures. */
const plain = (value) => JSON.parse(JSON.stringify(value))

/** Auth headers accepted by token-protected panel routes. */
async function panelAuth(h) {
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  return { 'x-dsh-session-utils': token, 'content-type': 'application/json', origin: 'dsh-app://app' }
}

/** POST one JSON body to a panel route and parse its JSON payload. */
async function panelPost(h, path, headers, body) {
  // Panel mutations go through tool-gated routes; confirmation mirrors the
  // UI's secondary confirm when the tool's approval toggle is on.
  const payload = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? { confirm: true, ...body }
    : body
  const response = await callApi(h, path, { method: 'POST', headers, body: JSON.stringify(payload) })
  return { status: response.status, body: response.payload === '' ? {} : JSON.parse(response.payload) }
}

test('session management panel detail route reports stats, model, access, queue, waits, subagents and capabilities', async () => {
  let waits = [{ sessionId: 'session-source', kind: 'sleep', id: 'wait-1', requestedMs: 5000, elapsedMs: 120 }]
  const h = harness({
    webServer: true,
    subagentRows: [{
      kind: 'child', id: 'session-child', parentId: 'session-source',
      path: 'agent-1', name: 'agent-1', label: 'worker', mode: 'continuable', activity: 'idle', depth: 1
    }]
  })
  h.state.services.waitControl = { active: () => waits, cancel: () => 1 }
  h.addSession('session-child', {
    meta: { origin: 'subagent', parentSession: 'session-source' },
    summary: { parentSessionId: 'session-source', running: true, updatedAt: 2000 }
  })
  h.state.summaries.get('session-source').running = true
  h.state.projectionsValue = {
    kind: 'sequenced',
    values: {
      modelSelection: {
        lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
        next: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }
      },
      permissions: { currentValue: 'workspace-write' },
      agentPreset: 'cordis'
    }
  }
  h.state.passiveState = {
    cursor: 9,
    active: true,
    running: true,
    queue: [
      { id: 'q-1', placement: 'queued', content: [{ type: 'text', text: 'next input' }] },
      { id: 'q-2', placement: 'steering', content: [{ type: 'text', text: 'steer input' }] }
    ],
    pendingInput: ['queued', 'steering']
  }
  const headers = await panelAuth(h)
  const path = '/session-utils/api/session/detail'
  const url = path + '?session_id=session-source'
  const response = await callApi(h, path, { url, headers })
  assert.equal(response.status, 200)
  const detail = JSON.parse(response.payload)
  assert.equal(detail.ok, true)
  assert.equal(detail.sessionId, 'session-source')
  assert.equal(detail.title, 'session-source title')
  assert.equal(detail.workspaceId, 'ws-demo')
  assert.equal(detail.workspace, 'Demo')
  assert.equal(detail.running, true)
  assert.equal(detail.archived, false)
  assert.equal(detail.pinned, false)
  assert.equal(detail.agentPreset, 'cordis')
  assert.equal(detail.stats.events, 5)
  assert.equal(detail.stats.turns, 1)
  assert.equal(detail.stats.userMessages, 1)
  assert.equal(detail.stats.assistantMessages, 1)
  assert.equal(detail.stats.toolCalls, 0)
  assert.equal(detail.stats.textChars, 7)
  assert.equal(detail.model.available, true)
  assert.equal(detail.model.provider, 'deepseek-official')
  assert.equal(detail.model.model, 'deepseek-flash')
  assert.equal(detail.model.currentEffort, 'high')
  assert.equal(detail.model.source, 'selected')
  assert.equal(detail.model.supported.length, 5)
  assert.equal(detail.access.mode, 'workspace-write')
  assert.deepEqual(detail.access.modes, ['read-only', 'workspace-write', 'danger-full-access'])
  assert.equal(detail.queue.available, true)
  assert.equal(detail.queue.queue.length, 2)
  assert.equal(detail.queue.queue[0].id, 'q-1')
  assert.equal(detail.queue.queue[0].content[0].text, 'next input')
  assert.deepEqual(detail.queue.pendingInput, ['queued', 'steering'])
  assert.equal(detail.queue.running, true)
  assert.equal(detail.waits.length, 1)
  assert.equal(detail.waits[0].kind, 'sleep')
  assert.equal(detail.waits[0].id, 'wait-1')
  assert.equal(detail.subagents.length, 1)
  assert.equal(detail.subagents[0].sessionId, 'session-child')
  assert.equal(detail.subagents[0].path, 'agent-1')
  assert.equal(detail.subagents[0].running, true)
  assert.equal(detail.usage.scope.sessions, 2)
  assert.equal(detail.usage.totals.totalTokens, 0)
  assert.deepEqual(detail.order, ['session-source', SELF_ID])
  assert.equal(detail.orderIndex, 0)
  assert.equal(detail.orderTotal, 2)
  assert.equal(detail.recentSteps.length, 5)
  assert.equal(detail.recentSteps[0].type, 'session/title', 'recent steps are newest first')
  assert.equal(detail.capabilities.fork, true)
  assert.equal(detail.capabilities.compactEnabled, false)
  assert.equal(detail.capabilities.compactionMounted, true)
  assert.equal(detail.capabilities.removeEnabled, false)
  assert.equal(detail.capabilities.removeSupported, true)
  assert.equal(detail.capabilities.exportEnabled, true)

  // Capabilities track the archived group and removal tool state.
  const enabled = await harnessWithDeleteTools({
    waitControl: { active: () => [], cancel: () => 0 },
    subagentRows: []
  })
  await enableTools(enabled, ['session_compact'])
  const enabledHeaders = await panelAuth(enabled)
  const enabledDetail = JSON.parse((await callApi(enabled, path, { url, headers: enabledHeaders })).payload)
  assert.equal(enabledDetail.capabilities.compactEnabled, true)
  assert.equal(enabledDetail.capabilities.removeEnabled, true)
  const missingCompaction = harness({ webServer: true, compaction: false })
  await enableTools(missingCompaction, ['session_compact'])
  const missingDetail = JSON.parse((await callApi(missingCompaction, path, { url, headers: await panelAuth(missingCompaction) })).payload)
  assert.equal(missingDetail.capabilities.compactEnabled, true)
  assert.equal(missingDetail.capabilities.compactionMounted, false)

  // Authorization, method and parameter guards.
  assert.equal((await callApi(h, path, { url })).status, 403)
  assert.equal((await callApi(h, path, { method: 'POST', url })).status, 405)
  const missing = await callApi(h, path, { url: path, headers })
  assert.equal(missing.status, 400)
  assert.match(missing.payload, /session_id is required/)
  const unknown = await callApi(h, path, { url: path + '?session_id=session-missing', headers })
  assert.equal(unknown.status, 404)
  assert.match(unknown.payload, /not found/i)
})

test('session management panel models route lists providers and models with a short cache', async () => {
  const h = harness({
    webServer: true,
    models: [
      { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { provider: 'deepseek-official', id: 'deepseek-pro', name: 'DeepSeek Pro', description: 'Harder tasks' },
      { provider: 'other-provider', id: 'other-model', name: 'Other Model' }
    ]
  })
  const headers = await panelAuth(h)
  const path = '/session-utils/api/session/models'
  const response = await callApi(h, path, { headers })
  assert.equal(response.status, 200)
  const catalog = JSON.parse(response.payload)
  assert.equal(catalog.ok, true)
  assert.deepEqual(catalog.providers.map((entry) => entry.id), ['deepseek-official', 'other-provider'])
  assert.equal(catalog.models.length, 3)
  assert.equal(catalog.models[0].provider, 'deepseek-official')
  assert.equal(catalog.models[0].providerName, 'deepseek-official')
  assert.equal(catalog.models[0].name, 'DeepSeek Flash')
  assert.equal(catalog.models[1].description, 'Harder tasks')
  assert.equal(stateListModels(h), 2)
  await callApi(h, path, { headers })
  assert.equal(stateListModels(h), 2, 'the second read is served by the short cache')
  assert.equal((await callApi(h, path)).status, 403)
  assert.equal((await callApi(h, path, { method: 'POST', headers })).status, 405)
})

/** Count listModels calls on one harness. */
function stateListModels(h) {
  return h.state.calls.filter((call) => call.kind === 'listModels').length
}

test('session management action route guards input and performs runtime controls and queue updates', async () => {
  let waits = [{ sessionId: 'session-source', kind: 'sleep', id: 'wait-1' }]
  const cancelCalls = []
  const h = harness({ webServer: true })
  h.state.services.waitControl = {
    active: () => waits,
    cancel: (selector, reason) => { cancelCalls.push({ selector, reason }); waits = []; return 1 }
  }
  const headers = await panelAuth(h)
  const path = '/session-utils/api/session/action'

  // cancel (keeps the queue) delegates to sessionController.cancel.
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  let out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'cancel' })
  assert.equal(out.status, 200)
  assert.equal(out.body.cancelled, true)
  assert.equal(out.body.accepted, true)
  assert.equal(out.body.running, true)
  assert.deepEqual(plain(h.state.calls.find((call) => call.kind === 'cancel').request), { sessionId: 'session-source' })
  h.setAgentStatus('session-source', 'idle')
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'cancel' })
  assert.equal(out.body.cancelled, false)
  assert.equal(out.body.accepted, false)

  // stop clears queued work through agent.cancel({ kind: 'user' }) and waits for idle.
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'stop' })
  assert.equal(out.status, 200)
  assert.equal(out.body.stopped, true)
  assert.equal(out.body.running, false)
  assert.equal(out.body.cancelled, true)
  const stopped = h.state.calls.find((call) => call.kind === 'agentCancel' && call.id === 'session-source')
  assert.deepEqual(plain(stopped.cause), { kind: 'user' })
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'stop' })
  assert.equal(out.body.stopped, false)

  // continue / acquiesce deliver the fixed plugin messages to a loaded Agent.
  h.state.agents.set('session-source', h.agentFor('session-source', 'idle'))
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'continue' })
  assert.equal(out.status, 200)
  assert.equal(out.body.mode, 'continue')
  assert.match(out.body.messageId, /^[0-9a-f-]+$/)
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'acquiesce' })
  assert.equal(out.body.mode, 'acquiesce')
  assert.equal(h.state.delivered.length, 2)
  assert.match(h.state.delivered[0].message.content[0].text, /<continue_task mode="continue">/)
  assert.match(h.state.delivered[1].message.content[0].text, /<continue_task mode="acquiesce">/)
  h.state.archived.add('session-source')
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'continue' })
  assert.equal(out.status, 400)
  assert.match(out.body.error, /archived/)
  h.state.archived.delete('session-source')
  h.state.agents.delete('session-source')
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'continue' })
  assert.equal(out.status, 409)
  assert.match(out.body.error, /not loaded/)
  h.state.agents.set('session-source', h.agentFor('session-source', 'idle'))

  // queue edit / remove / steer / resume map to sessionController queue calls.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'edit', itemId: 'q-1', text: 'edited text' })
  assert.equal(out.status, 200)
  assert.equal(out.body.accepted, true)
  let update = h.state.calls.filter((call) => call.kind === 'updateQueue').at(-1).request
  assert.deepEqual(plain(update), { sessionId: 'session-source', itemId: 'q-1', action: { kind: 'edit', content: [{ type: 'text', text: 'edited text' }] } })
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'remove', itemId: 'q-2' })
  assert.equal(out.status, 200)
  update = h.state.calls.filter((call) => call.kind === 'updateQueue').at(-1).request
  assert.deepEqual(plain(update), { sessionId: 'session-source', itemId: 'q-2', action: { kind: 'remove' } })
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'steer', itemId: 'q-3' })
  update = h.state.calls.filter((call) => call.kind === 'updateQueue').at(-1).request
  assert.deepEqual(plain(update), { sessionId: 'session-source', itemId: 'q-3', action: { kind: 'steer' } })
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'resume' })
  assert.equal(out.status, 200)
  assert.deepEqual(plain(h.state.calls.find((call) => call.kind === 'resumeQueue').request), { sessionId: 'session-source' })
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'remove' })).status, 400)
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'edit', itemId: 'q-1', text: '   ' })).status, 400)
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'queue_update', queueAction: 'nope' })).status, 400)

  // jump_wait ends active blocking waits and reports them.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'jump_wait' })
  assert.equal(out.status, 200)
  assert.equal(out.body.cancelled, true)
  assert.equal(out.body.cancelledCount, 1)
  assert.equal(out.body.waits[0].kind, 'sleep')
  assert.equal(cancelCalls.length, 1)
  assert.deepEqual(plain(cancelCalls[0].selector), { sessionId: 'session-source' })
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'jump_wait' })
  assert.equal(out.body.cancelled, false)
  assert.equal(out.body.cancelledCount, 0)
  assert.equal(cancelCalls.length, 1)

  // Unknown actions, invalid bodies and missing sessions are rejected.
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'unknown' })).status, 400)
  const bad = await panelPost(h, path, headers, { sessionId: 'session-source' })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /action is required/)
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-missing', action: 'cancel' })).status, 404)
  const invalid = await callApi(h, path, { method: 'POST', headers, body: '{' })
  assert.equal(invalid.status, 400)
  assert.equal((await callApi(h, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403)
})

test('session management action route changes model, access, workspace membership and manual order', async () => {
  const h = harness({ webServer: true })
  const headers = await panelAuth(h)
  const path = '/session-utils/api/session/action'

  // model: validate, plan, select and verify the target Agent's selection.
  h.state.modelSelections.set('session-source', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
  let out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'model', reasoning_effort: 'max' })
  assert.equal(out.status, 200)
  assert.equal(out.body.changed, true)
  assert.equal(out.body.currentEffort, 'max')
  assert.equal(out.body.previousEffort, 'low')
  assert.deepEqual(plain(h.state.modelSelections.get('session-source')), { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'model', reasoning_effort: 'max' })
  assert.equal(out.body.changed, false, 'same effective effort is a no-op')
  const beforeInvalid = h.state.calls.filter((call) => call.kind === 'modelSelect').length
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'model', reasoning_effort: 'ultra' })
  assert.equal(out.status, 400)
  assert.match(out.body.error, /unsupported reasoning effort/)
  assert.equal(h.state.calls.filter((call) => call.kind === 'modelSelect').length, beforeInvalid)
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'model', provider: 'other-provider', model: 'other-model', reasoning_effort: null })
  assert.equal(out.status, 200)
  assert.equal(out.body.changed, true)
  assert.deepEqual(plain(h.state.modelSelections.get('session-source')), { provider: 'other-provider', model: 'other-model' })
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'model' })).status, 400)

  // access: append sandbox/mode to the live Session and avoid same-mode writes.
  const appendCalls = []
  h.state.live.set('session-source', {
    id: 'session-source',
    append(type, data) { appendCalls.push({ type, data }) }
  })
  h.state.projectionsValue = { kind: 'sequenced', values: { permissions: { currentValue: 'workspace-write' } } }
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'access', permission: 'read-only' })
  assert.equal(out.status, 200)
  assert.equal(out.body.changed, true)
  assert.equal(out.body.previousMode, 'workspace-write')
  assert.deepEqual(plain(appendCalls), [{ type: 'sandbox/mode', data: { mode: 'read-only' } }])
  h.state.projectionsValue = { kind: 'sequenced', values: { permissions: { currentValue: 'read-only' } } }
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'access', permission: 'read-only' })
  assert.equal(out.body.changed, false)
  assert.equal(appendCalls.length, 1)
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'access', permission: 'root' })).status, 400)

  // move: membership only on the 0.4 environment shape, with rollback on attach failure.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'move', workspaceId: 'ws-other' })
  assert.equal(out.status, 200)
  assert.equal(out.body.changed, true)
  assert.equal(out.body.workspaceId, 'ws-other')
  assert.equal(h.workspaces.find((workspace) => workspace.id === 'ws-other').sessionIds.includes('session-source'), true)
  assert.equal(h.workspaces.find((workspace) => workspace.id === 'ws-demo').sessionIds.includes('session-source'), false)
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'move', workspaceId: 'ws-other' })
  assert.equal(out.body.unchanged, true)
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'move' })).status, 400)
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'move', workspaceId: 'ws-missing' })).status, 404)

  // ungroup detaches membership; repeating it is a no-op.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'ungroup' })
  assert.equal(out.status, 200)
  assert.equal(out.body.changed, true)
  assert.equal(h.workspaces.some((workspace) => workspace.sessionIds.includes('session-source')), false)
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'ungroup' })
  assert.equal(out.body.changed, false)
  assert.equal(out.body.alreadyUngrouped, true)

  // reorder manipulates the workspace manual order without touching data.
  await h.workspaces.find((workspace) => workspace.id === 'ws-demo').attachSession('session-source')
  h.addSession('session-third')
  h.workspaces.find((workspace) => workspace.id === 'ws-demo').sessionIds.push('session-third')
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'reorder', direction: 'down' })
  assert.equal(out.status, 200)
  assert.equal(out.body.changed, true)
  assert.deepEqual(plain(out.body.order), [SELF_ID, 'session-source', 'session-third'])
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'reorder', direction: 'bottom' })
  assert.equal(out.body.changed, true)
  assert.deepEqual(plain(out.body.order), [SELF_ID, 'session-third', 'session-source'])
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'reorder', direction: 'down' })
  assert.equal(out.body.changed, false)
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'reorder', direction: 'top' })
  assert.equal(out.body.changed, true)
  assert.deepEqual(plain(out.body.order), ['session-source', SELF_ID, 'session-third'])
  assert.equal((await panelPost(h, path, headers, { sessionId: 'session-source', action: 'reorder', direction: 'sideways' })).status, 400)

  // fork creates a new Session through the controller.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'fork' })
  assert.equal(out.status, 200)
  assert.equal(out.body.newSessionId, 'session-forked')
  assert.deepEqual(plain(h.state.calls.find((call) => call.kind === 'fork').request), { sessionId: 'session-source' })
})

test('session management action route supports export, gated compaction and gated permanent removal', async () => {
  const h = await harnessWithCompact({ compactNow: async (agent) => ({ compactionId: 'cmp-1', shadowedSeqs: [1, 2], shadowedTokenCount: 9, shadowedRange: { startSeq: 1, endSeq: 2 } }) })
  const headers = await panelAuth(h)
  const path = '/session-utils/api/session/action'
  h.addSession('session-export')
  h.workspaces.find((workspace) => workspace.id === 'ws-demo').sessionIds.push('session-export')

  // export writes the zip into the owning workspace directory by default.
  let out = await panelPost(h, path, headers, { sessionId: 'session-export', action: 'export' })
  assert.equal(out.status, 200)
  const exported = join(CALLER_CWD, 'session-session-export.zip')
  assert.equal(out.body.path, exported)
  assert.equal(existsSync(exported), true)
  assert.equal(out.body.events, 5)
  assert.equal(out.body.bytes > 0, true)
  out = await panelPost(h, path, headers, { sessionId: 'session-export', action: 'export' })
  assert.equal(out.status, 409)
  assert.match(out.body.error, /already exists/)
  rmSync(exported, { force: true })

  // compact is available only because the archived tool was explicitly enabled.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'compact' })
  assert.equal(out.status, 200)
  assert.equal(out.body.compacted, true)
  assert.equal(out.body.compactionId, 'cmp-1')
  assert.equal(out.body.shadowedCount, 2)
  const disabled = harness({ webServer: true })
  const disabledHeaders = await panelAuth(disabled)
  out = await panelPost(disabled, path, disabledHeaders, { sessionId: 'session-source', action: 'compact' })
  assert.equal(out.status, 409)
  assert.match(out.body.error, /Tool "session_compact" is unavailable/)
  const unmounted = await harnessWithCompact({ compaction: false })
  out = await panelPost(unmounted, path, await panelAuth(unmounted), { sessionId: 'session-source', action: 'compact' })
  assert.equal(out.status, 409)
  assert.match(out.body.error, /compaction service is not mounted/i)

  // permanent removal is refused until session_remove is explicitly enabled.
  out = await panelPost(h, path, headers, { sessionId: 'session-source', action: 'remove' })
  assert.equal(out.status, 409)
  assert.match(out.body.error, /Tool "session_remove" is unavailable/)
  const deleting = await harnessWithDeleteTools({ deleteSession: (id) => [id, 'session-child'] })
  deleting.addSession('session-child')
  out = await panelPost(deleting, path, await panelAuth(deleting), { sessionId: 'session-source', action: 'remove' })
  assert.equal(out.status, 200)
  assert.deepEqual(out.body.deletedSessionIds, ['session-source', 'session-child'])
  const noDelete = await harnessWithDeleteTools({ withoutDeleteSession: true })
  out = await panelPost(noDelete, path, await panelAuth(noDelete), { sessionId: 'session-source', action: 'remove' })
  assert.equal(out.status, 409)
})

test('session_search streams a cold zstd log from its persistence location and prefers the listed title', async () => {
  const h = harness()
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-host-'))
  try {
    const events = [
      { type: 'session/title', seq: 0, time: 1, data: { title: 'Old log title' } },
      { type: 'assistant/message', seq: 1, time: 2, data: { message: { content: [{ type: 'text', text: 'zstdneedle in the log' }] } } },
      { type: 'session/title', seq: 2, time: 3, data: { title: 'Newer log title' } }
    ]
    const logPath = join(directory, 'session.v4.jsonl.zstd')
    writeFileSync(logPath, Buffer.concat(events.map((event) => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))))
    h.addSession('session-zstd', {
      events,
      summary: { updatedAt: 9000, projections: { values: { title: 'Projection title' } } }
    })
    const persistence = h.ctx.sessionPersistence
    const originalStat = persistence.stat
    persistence.stat = async function statWithLocation(id, options) {
      const base = await originalStat.call(this, id, options)
      if (id !== 'session-zstd') return base
      return { ...base, sizeBytes: statSync(logPath).size, location: { path: logPath } }
    }

    const result = await h.tools.get('session_search').execute(
      { description: 'test', pattern: 'zstdneedle', mode: 'context', max_sessions: 100 },
      h.exec
    )
    assert.equal(result.total, 1)
    assert.equal(result.workers, 1, 'the cold log with a disk location is scanned by the worker pool')
    assert.equal(result.sessions[0].sessionId, 'session-zstd')
    assert.equal(result.sessions[0].title, 'Projection title', 'the listed current title wins over a title read from the log prefix')
    assert.equal(result.sessions[0].matches[0].match, 'zstdneedle')
    assert.equal(result.sessions[0].matches[0].type, 'assistant/message')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('session_search builds a background query index for a large cold log and reuses it', async () => {
  const h = harness()
  const directory = mkdtempSync(join(tmpdir(), 'dsh-search-host-index-'))
  const indexDir = join(process.env.DSH_PROFILE_DIR, 'search-index')
  try {
    let seed = 0x9e3779b9
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/'
    const randomText = (length) => {
      let text = ''
      for (let index = 0; index < length; index += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        text += alphabet[seed >>> 26]
      }
      return text
    }
    const events = [
      { type: 'session/title', seq: 0, time: 1, data: { title: 'Indexed cold title' } },
      { type: 'user/message', seq: 1, time: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hostIndexNeedleOne ' + randomText(90000) }] } },
      { type: 'user/message', seq: 2, time: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hostIndexNeedleTwo ' + randomText(90000) }] } },
      { type: 'user/message', seq: 3, time: 4, data: { source: { kind: 'user' }, content: [{ type: 'text', text: randomText(90000) }] } },
      { type: 'user/message', seq: 4, time: 5, data: { source: { kind: 'user' }, content: [{ type: 'text', text: randomText(90000) }] } },
      { type: 'user/message', seq: 5, time: 6, data: { source: { kind: 'user' }, content: [{ type: 'text', text: randomText(90000) }] } },
      { type: 'session/title', seq: 6, time: 7, data: { title: 'Indexed cold final title' } }
    ]
    const logPath = join(directory, 'session.v4.jsonl.zstd')
    writeFileSync(logPath, Buffer.concat(events.map((event) => zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8')))))
    assert.ok(statSync(logPath).size > 256 * 1024, 'compressed synthetic log exceeds the Host index threshold')
    h.addSession('session-zstd-indexed', {
      events,
      summary: { updatedAt: 9100, projections: { values: { title: 'Projection indexed title' } } }
    })
    const persistence = h.ctx.sessionPersistence
    const originalStat = persistence.stat
    persistence.stat = async function statWithLocation(id, options) {
      const base = await originalStat.call(this, id, options)
      if (id !== 'session-zstd-indexed') return base
      return { ...base, sizeBytes: statSync(logPath).size, location: { path: logPath } }
    }

    const first = await h.tools.get('session_search').execute(
      { description: 'test', pattern: 'hostIndexNeedleOne', mode: 'user_input', max_sessions: 100 },
      h.exec
    )
    assert.equal(first.total, 1)
    assert.equal(first.workers, 1)
    assert.equal(first.sessions[0].sessionId, 'session-zstd-indexed')
    assert.equal(first.sessions[0].title, 'Projection indexed title')
    assert.equal(first.sessions[0].matches[0].match, 'hostIndexNeedleOne')

    await awaitBackgroundIndexBuilds()
    const loaded = readIndexFile(logPath, indexDir)
    assert.equal(loaded.ok, true, 'the Host schedules a background index build for the cold log')
    assert.equal(loaded.index.header.covered, statSync(logPath).size)
    const indexPath = indexFilePath(indexDir, logPath)
    const builtMtime = statSync(indexPath).mtimeMs

    const second = await h.tools.get('session_search').execute(
      { description: 'test', pattern: 'hostIndexNeedleTwo', mode: 'user_input', max_sessions: 100 },
      h.exec
    )
    assert.equal(second.total, 1)
    assert.equal(second.workers, 1)
    assert.equal(second.sessions[0].matches[0].match, 'hostIndexNeedleTwo')
    await awaitBackgroundIndexBuilds()
    assert.equal(statSync(indexPath).mtimeMs, builtMtime, 'a fresh index is reused without rewriting')
  } finally {
    rmSync(directory, { recursive: true, force: true })
    rmSync(indexDir, { recursive: true, force: true })
  }
})

test('UI capabilities mirror tool registration and approval settings', async () => {
  const h = harness({ webServer: true })
  const headers = await panelAuth(h)
  let response = await callApi(h, '/session-utils/api/capabilities', { headers })
  assert.equal(response.status, 200)
  let caps = JSON.parse(response.payload)
  assert.equal(caps.features['panel.search'].tool, 'session_search')
  assert.equal(caps.features['panel.search'].available, true)
  assert.equal(caps.features['panel.search'].approval, false)
  assert.equal(caps.features['panel.session.pin'].approval, true)
  assert.equal(caps.features['panel.session.remove'].available, false)
  assert.equal(caps.features['composer.pause'].tool, 'session_pause')
  assert.equal(caps.features['composer.waitBackground'].tool, 'session_background')
  assert.equal(caps.features['panel.session.modelCatalog'].tool, 'session_model_catalog')
  assert.equal((await callApi(h, '/session-utils/api/capabilities')).status, 403)

  // Disabling the mirrored tool makes the feature unavailable with a reason,
  // and the route refuses the same feature server-side.
  response = await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_search: false } })
  assert.equal(response.status, 200)
  caps = JSON.parse((await callApi(h, '/session-utils/api/capabilities', { headers })).payload)
  assert.equal(caps.features['panel.search'].available, false)
  assert.equal(caps.features['panel.search'].registered, false)
  assert.match(caps.features['panel.search'].reason, /Disabled in Session Utils settings/)
  response = await panelPost(h, '/session-utils/api/search', headers, { pattern: 'x', confirm: false })
  assert.equal(response.status, 409)
  assert.equal(response.body.code, 'tool-unavailable')
  assert.equal(response.body.tool, 'session_search')

  // Re-enable, then turn approval on for the read tool: the route requires the
  // secondary confirmation and accepts the request only with it.
  response = await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_search: true } })
  assert.equal(response.status, 200)
  response = await panelPost(h, '/session-utils/api/approval', headers, { approval: { session_search: true } })
  assert.equal(response.status, 200)
  caps = JSON.parse((await callApi(h, '/session-utils/api/capabilities', { headers })).payload)
  assert.equal(caps.features['panel.search'].approval, true)
  response = await panelPost(h, '/session-utils/api/search', headers, { pattern: 'x', confirm: false })
  assert.equal(response.status, 428)
  assert.equal(response.body.code, 'approval-required')
  response = await panelPost(h, '/session-utils/api/search', headers, { pattern: 'x' })
  assert.equal(response.status, 200)
})

test('panel and composer routes honour tool availability and approval confirmation', async () => {
  const h = harness({ webServer: true })
  h.addSession('session-source')
  h.state.agents.set('session-source', h.agentFor('session-source', 'running'))
  const headers = await panelAuth(h)
  const actionPath = '/session-utils/api/session/action'

  // Write tools require approval by default: the action route asks for the
  // confirmation flag and accepts the action once it is present.
  let out = await panelPost(h, actionPath, headers, { sessionId: 'session-source', action: 'cancel', confirm: false })
  assert.equal(out.status, 428)
  assert.equal(out.body.code, 'approval-required')
  out = await panelPost(h, actionPath, headers, { sessionId: 'session-source', action: 'cancel' })
  assert.equal(out.status, 200)

  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_cancel: false } })
  out = await panelPost(h, actionPath, headers, { sessionId: 'session-source', action: 'cancel' })
  assert.equal(out.status, 409)
  assert.equal(out.body.code, 'tool-unavailable')
  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_cancel: true } })

  // Pause switch route mirrors session_pause.
  out = await panelPost(h, '/session-utils/api/pause/set', headers, { sessionId: 'session-source', paused: true, confirm: false })
  assert.equal(out.status, 428)
  out = await panelPost(h, '/session-utils/api/pause/set', headers, { sessionId: 'session-source', paused: true })
  assert.equal(out.status, 200)
  assert.equal(out.body.paused, true)
  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_pause: false } })
  out = await panelPost(h, '/session-utils/api/pause/set', headers, { sessionId: 'session-source', paused: false })
  assert.equal(out.status, 409)
  assert.equal(out.body.code, 'tool-unavailable')
  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_pause: true } })

  // Detail reads mirror session_info, including its approval toggle.
  const detailPath = '/session-utils/api/session/detail'
  const detailUrl = detailPath + '?session_id=session-source'
  out = await callApi(h, detailPath, { headers, url: detailUrl })
  assert.equal(out.status, 200)
  await panelPost(h, '/session-utils/api/approval', headers, { approval: { session_info: true } })
  out = await callApi(h, detailPath, { headers, url: detailUrl })
  assert.equal(out.status, 428)
  assert.equal(JSON.parse(out.payload).code, 'approval-required')
  out = await callApi(h, detailPath, { headers, url: detailUrl + '&confirm=1' })
  assert.equal(out.status, 200)
  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_info: false } })
  out = await callApi(h, detailPath, { headers, url: detailUrl + '&confirm=1' })
  assert.equal(out.status, 409)
  assert.equal(JSON.parse(out.payload).code, 'tool-unavailable')
})

test('session_pause reads and toggles the pause gate with approval for changes', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-source')
  const tool = h.tools.get('session_pause')
  const read = await tool.execute({ description: 'read gate', session_id: 'session-source' }, h.exec)
  assert.equal(read.paused, false)
  assert.equal(read.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
  const paused = await tool.execute({ description: 'pause loop', session_id: 'session-source', paused: true }, h.exec)
  assert.equal(paused.paused, true)
  assert.equal(paused.changed, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  const same = await tool.execute({ description: 'same value', session_id: 'session-source', paused: true }, h.exec)
  assert.equal(same.changed, false)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
  assert.equal(h.state.services.agentStop.isPaused('session-source'), true)
  const resumed = await tool.execute({ description: 'resume loop', session_id: 'session-source', paused: false }, h.exec)
  assert.equal(resumed.paused, false)
  assert.equal(resumed.changed, true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 2)
})

test('session_background moves blocking waits through the hub and asks once', async () => {
  const h = harness({ mode: 'workspace-write' })
  h.addSession('session-source')
  const hub = h.state.services.waitControl
  const records = [{ kind: 'demo', id: 'wait-1', sessionId: 'session-source', requestedMs: 1000, elapsedMs: 5 }]
  const moved = []
  const unregister = hub.register({
    kind: 'demo',
    list: () => records,
    cancel: () => false,
    background: (id, reason) => {
      moved.push({ id, reason })
      const index = records.findIndex((entry) => entry.id === id)
      if (index >= 0) records.splice(index, 1)
      return true
    },
    subscribe: () => () => {}
  })
  try {
    const result = await h.tools.get('session_background').execute(
      { description: 'move wait to background', session_id: 'session-source' },
      h.exec
    )
    assert.equal(result.moved, true)
    assert.equal(result.backgroundedCount, 1)
    assert.equal(result.waits.length, 1)
    assert.equal(result.waits[0].kind, 'demo')
    assert.equal(result.waits[0].id, 'wait-1')
    assert.equal(moved.length, 1)
    assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
    const none = await h.tools.get('session_background').execute(
      { description: 'nothing left', session_id: 'session-source' },
      h.exec
    )
    assert.equal(none.moved, false)
    assert.equal(none.backgroundedCount, 0)
    assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 1)
    await assert.rejects(
      () => h.tools.get('session_background').execute({ description: 'self', session_id: SELF_ID }, h.exec),
      /caller's own/
    )
  } finally {
    unregister()
  }
})

test('session_model_catalog lists providers, models and reasoning efforts', async () => {
  const h = harness({
    models: [
      { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash' },
      { provider: 'other-provider', id: 'other-model', name: 'Other Model' }
    ]
  })
  const result = await h.tools.get('session_model_catalog').execute({ description: 'list models' }, h.exec)
  assert.equal(result.ok, true)
  assert.equal(result.providers.length, 2)
  assert.equal(result.models.length, 2)
  assert.equal(result.models[0].provider, 'deepseek-official')
  assert.equal(result.models[0].name, 'DeepSeek Flash')
  assert.equal(result.models[0].reasoningSupported, true)
  assert.equal(result.models[0].efforts.some((effort) => effort.id === 'max'), true)
  assert.equal(h.state.calls.filter((call) => call.kind === 'approval').length, 0)
})

test('session_state reports pause, waits and running tools; session_info reports access mode', async () => {
  const h = harness()
  h.addSession('session-source', {
    events: [...sampleEvents('session-source'), { type: 'sandbox/mode', seq: 5, data: { mode: 'read-only' } }]
  })
  const info = await h.tools.get('session_info').execute({ description: 'info', session_id: 'session-source' }, h.exec)
  assert.equal(info.accessMode, 'read-only')

  h.state.passiveState = { cursor: 1, active: false, running: false, queue: null, pendingInput: [] }
  const hub = h.state.services.waitControl
  const records = [{ kind: 'demo', id: 'wait-state', sessionId: 'session-source' }]
  const unregister = hub.register({
    kind: 'demo',
    list: () => records,
    cancel: () => true,
    background: () => false,
    subscribe: () => () => {}
  })
  const runTool = h.state.listeners.get('tools/execute')
  let release
  const pending = runTool({
    agent: { id: 'session-source', session: { id: 'session-source' } },
    callId: 'call-state',
    name: 'demo_tool',
    signal: new AbortController().signal
  }, () => new Promise((resolve) => { release = resolve }))
  try {
    h.state.services.agentStop.pause('session-source')
    const state = await h.tools.get('session_state').execute({ description: 'read state', session_id: 'session-source' }, h.exec)
    assert.equal(state.paused, true)
    assert.equal(state.held, 0)
    assert.deepEqual(state.waits.map((entry) => entry.kind + ':' + entry.id), ['demo:wait-state'])
    assert.equal(state.runningTools.length, 1)
    assert.equal(state.runningTools[0].callId, 'call-state')
    assert.equal(state.runningTools[0].toolName, 'demo_tool')
    h.state.services.agentStop.resume('session-source')
  } finally {
    release({ content: [] })
    await pending
    unregister()
  }
})

/** A fake dshSsh service for ssh-dshcli provider tests. */
function makeFakeDshSsh() {
  const calls = []
  const jobs = new Map()
  const jsonResult = (body) => ({
    ok: true, exitCode: 0, stdout: JSON.stringify(body), stderr: '', timedOut: false,
    target: { id: 'arch-dsh', host: '192.0.2.10', port: 22, username: 'dsh' }, durationMs: 1
  })
  const textResult = (stdout) => ({
    ok: true, exitCode: 0, stdout, stderr: '', timedOut: false,
    target: { id: 'arch-dsh', host: '192.0.2.10', port: 22, username: 'dsh' }, durationMs: 1
  })
  const helper = (args) => {
    if (args.action === 'ping') return { ok: true, home: '/root/.dsh', node: 'v26.15.0', count: 1 }
    if (args.action === 'list') return {
      ok: true, total: 1,
      sessions: [{ sessionId: 'session-r1', title: 'Remote One', updatedAt: 1700000000000, stats: {} }]
    }
    if (args.action === 'inspect') {
      if (args.sessionId === 'missing') return { ok: true, exists: false, sessionId: args.sessionId }
      return {
        ok: true, exists: true, sessionId: args.sessionId, title: 'Remote One',
        header: { id: args.sessionId, createdAt: 1700000000000, cwd: '/workspace', agentPreset: 'standard' },
        stats: { events: 5, firstSeq: 0, lastSeq: 4, firstTime: 1700000000001, lastTime: 1700000000004, turns: 1, assistantMessages: 1, userMessages: 1, toolCalls: 2, toolResults: 1, textChars: 5 },
        eventTypes: { 'assistant/message': 1 },
        createdAt: 1700000000000, updatedAt: 1700000000004
      }
    }
    if (args.action === 'history') return {
      ok: true, exists: true, sessionId: args.sessionId, title: 'Remote One', cursor: 2,
      records: [{ type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'remote history' }] } } }],
      hasMore: false
    }
    return { ok: false, error: 'unexpected action' }
  }
  const service = {
    calls,
    jobs,
    async listTargets() {
      return {
        file: '/tmp/hosts.json', present: true, orphans: [], warnings: [],
        items: [{ id: 'arch-dsh', host: '192.0.2.10', port: 22, username: 'dsh', label: 'arch', auth: 'key', approval: 'skip', credential: 'stored' }]
      }
    },
    async exec(targetId, options = {}) {
      const command = String(options.command ?? '')
      calls.push({ targetId, ...options })
      const match = /globalThis\.__ARGS=(.*?);eval\(Buffer\.from\(/s.exec(command)
      if (match !== null) return jsonResult(helper(JSON.parse(match[1])))
      if (command.includes('dsh --version')) return textResult('0.4.0-rc.1\n')
      if (command.includes('dsh --profile headless')) {
        const base = /(\/tmp\/dsh-session-utils-ssh-dshcli\/j-[0-9a-f-]+)\.out/.exec(command)?.[1]
        if (base !== undefined) {
          jobs.set(base, {
            out: '{"type":"text","text":"remote reply"}\n{"type":"final","reason":{"kind":"completed"},"text":"remote reply"}\n',
            err: '',
            exit: '0\n'
          })
        }
        return textResult('')
      }
      if (command.includes('test -f ') && command.includes('printf DONE')) return textResult('DONE')
      if (command.includes('while [ ! -f "$f" ]')) return textResult('DONE')
      for (const [base, files] of jobs.entries()) {
        if (command.includes(base + '.exit')) return textResult(files.exit)
        if (command.includes(base + '.out')) return textResult(files.out)
        if (command.includes(base + '.err')) return textResult(files.err)
      }
      return textResult('')
    }
  }
  return service
}

test('ssh-dshcli is registered only while dshSsh exists and its config routes persist and test', async () => {
  const absent = harness({ webServer: true })
  assert.equal(absent.state.services.sessionProviders.get('ssh-dshcli'), undefined)
  const absentToken = JSON.parse((await callApi(absent, '/session-utils/api/token')).payload).token
  const absentHeaders = { 'x-dsh-session-utils': absentToken, 'content-type': 'application/json', origin: 'dsh-app://app' }
  const absentTargets = JSON.parse((await callApi(absent, '/session-utils/api/providers/targets', { headers: absentHeaders })).payload)
  assert.equal(absentTargets.available, false)
  const absentTest = await callApi(absent, '/session-utils/api/providers/test', {
    method: 'POST', headers: absentHeaders, body: JSON.stringify({ namespace: 'ssh-dshcli' })
  })
  assert.equal(absentTest.status, 409)

  const fake = makeFakeDshSsh()
  const h = harness({ webServer: true, dshSsh: fake })
  const entry = h.state.services.sessionProviders.get('ssh-dshcli')
  assert.ok(entry, 'ssh-dshcli must be registered when dshSsh is available')
  assert.deepEqual([...entry.capabilities].sort(), ['exists', 'history', 'info', 'list', 'send', 'wait'])
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const headers = { 'x-dsh-session-utils': token, 'content-type': 'application/json', origin: 'dsh-app://app' }
  const state = JSON.parse((await callApi(h, '/session-utils/api/state', { headers })).payload)
  assert.equal(state.dshSshAvailable, true)
  assert.deepEqual(state.providerSettings.sshDshcli, { target: '', commandPrefix: '', dshHome: '' })
  const listed = state.providers.find((item) => item.namespace === 'ssh-dshcli')
  assert.equal(listed.builtIn, true)
  assert.equal(listed.configurable, true)
  assert.equal(listed.configured, false)

  const targets = JSON.parse((await callApi(h, '/session-utils/api/providers/targets', { headers })).payload)
  assert.equal(targets.ok, true)
  assert.equal(targets.available, true)
  assert.equal(targets.items[0].id, 'arch-dsh')

  const badTarget = await callApi(h, '/session-utils/api/providers/config', {
    method: 'POST', headers, body: JSON.stringify({ namespace: 'ssh-dshcli', config: { target: 'no-such-target' } })
  })
  assert.equal(badTarget.status, 400)
  const saved = await callApi(h, '/session-utils/api/providers/config', {
    method: 'POST', headers,
    body: JSON.stringify({ namespace: 'ssh-dshcli', config: { target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: '~/.dsh' } })
  })
  assert.equal(saved.status, 200)
  const savedBody = JSON.parse(saved.payload)
  assert.deepEqual(savedBody.providerSettings.sshDshcli, { target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: '~/.dsh' })
  assert.equal(savedBody.providers.find((item) => item.namespace === 'ssh-dshcli').configured, true)
  const persisted = JSON.parse(readFileSync(join(process.env.DSH_PROFILE_DIR, 'session-utils.json'), 'utf8'))
  assert.equal(persisted.providerSettings.sshDshcli.target, 'arch-dsh')

  const tested = JSON.parse((await callApi(h, '/session-utils/api/providers/test', {
    method: 'POST', headers, body: JSON.stringify({ namespace: 'ssh-dshcli' })
  })).payload)
  assert.equal(tested.ok, true)
  assert.equal(tested.version, '0.4.0-rc.1')
  assert.equal(tested.sessionCount, 1)

  const sessions = JSON.parse((await callApi(h, '/session-utils/api/providers/sessions', { headers, url: '/session-utils/api/providers/sessions?namespace=ssh-dshcli' })).payload)
  assert.equal(sessions.total, 1)
  assert.equal(sessions.sessions[0].sessionId, 'session-r1')

  const removed = await callApi(h, '/session-utils/api/providers/remove', {
    method: 'POST', headers, body: JSON.stringify({ namespace: 'ssh-dshcli' })
  })
  assert.equal(removed.status, 400)
})

test('ssh-dshcli namespaced tools route to the remote provider and session_send asks for approval', async () => {
  const fake = makeFakeDshSsh()
  const h = harness({
    webServer: true,
    dshSsh: fake,
    mode: 'workspace-write',
    config: { sshDshcli: { target: 'arch-dsh', commandPrefix: 'docker exec -i dsh-web', dshHome: '~/.dsh' } }
  })
  const list = await h.tools.get('session_list').execute({ description: 'list remote', namespace: 'ssh-dshcli', limit: 5 }, h.exec)
  assert.equal(list.total, 1)
  assert.equal(list.sessions[0].sessionId, 'session-r1')
  assert.equal(list.sessions[0].title, 'Remote One')
  assert.equal(list.sessions[0].self, false)
  const exists = await h.tools.get('session_exists').execute({ description: 'remote exists', session_id: 'ssh-dshcli:missing' }, h.exec)
  assert.equal(exists.exists, false)
  const info = await h.tools.get('session_info').execute({ description: 'remote info', session_id: 'ssh-dshcli:session-r1' }, h.exec)
  assert.equal(info.namespace, 'ssh-dshcli')
  assert.equal(info.sessionId, 'session-r1')
  assert.equal(info.title, 'Remote One')
  assert.equal(info.stats.assistantMessages, 1)
  const history = await h.tools.get('session_history').execute({ description: 'remote history', session_id: 'ssh-dshcli:session-r1', max_messages: 5 }, h.exec)
  assert.equal(history.sessionId, 'session-r1')
  assert.equal(history.records[0].seq, 2)
  assert.equal(history.title, 'Remote One')
  const sent = await h.tools.get('session_send').execute({ description: 'remote send', session_id: 'ssh-dshcli:session-r1', text: 'hi remote' }, h.exec)
  assert.equal(sent.ok, true)
  assert.equal(sent.resumed, true)
  assert.match(sent.messageId, /^j-/u)
  const approval = h.state.calls.find((call) => call.kind === 'approval' && call.request.toolName === 'session_send')
  assert.ok(approval, 'remote session_send must use the normal write approval path')
  assert.match(approval.request.reason, /ssh-dshcli/u)
  assert.match(approval.request.reason, /arch-dsh/u)
  const waited = await h.tools.get('session_wait').execute({ description: 'remote wait', session_id: 'ssh-dshcli:session-r1', timeout_ms: 5000 }, h.exec)
  assert.equal(waited.produced, true)
  assert.equal(waited.turnEnd, 'completed')
  assert.deepEqual(waited.messages, [{ role: 'assistant', text: 'remote reply' }])
})


/** Decode every event frame already written to a fake SSE response. */
function sseFrames(response) {
  return response.chunks.join('').split('\n\n')
    .map((block) => {
      let event = 'message'
      const data = []
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
      }
      if (data.length === 0) return null
      return { type: event, ...JSON.parse(data.join('\n')) }
    })
    .filter((frame) => frame !== null)
}

/** Wait until a predicate becomes true or the attempt budget runs out. */
async function waitUntil(predicate, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}

test('session_search_stream_* returns matched sessions in batches and ends with the authoritative summary', async () => {
  const h = harness()
  for (let i = 0; i < 5; i += 1) {
    h.addSession('session-stream-' + i, {
      summary: { updatedAt: 2000 - i },
      events: [
        { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'streamneedle ' + i + ' streamneedle again' }] } } }
      ]
    })
  }
  const start = h.tools.get('session_search_stream_start')
  const next = h.tools.get('session_search_stream_next')
  const sync = h.tools.get('session_search')

  await assert.rejects(() => start.execute({ description: 'test', pattern: '' }, h.exec), /non-empty/)
  await assert.rejects(() => start.execute({ description: 'test', pattern: '([' , regex: true }, h.exec), /Invalid regular expression/)
  await assert.rejects(() => start.execute({ description: 'test', pattern: 'x', workspace_id: 'ws-missing' }, h.exec), /Workspace "ws-missing" not found/)

  const started = await start.execute({ description: 'test', pattern: 'streamneedle', mode: 'context', concurrency: 2 }, h.exec)
  assert.equal(started.ok, true)
  assert.match(started.searchId, /^sstream-/)
  assert.equal(started.pattern, 'streamneedle')
  assert.equal(started.mode, 'context')
  assert.equal(started.regex, false)

  const batches = []
  let last
  for (let guard = 0; guard < 10; guard += 1) {
    last = await next.execute({ description: 'test', searchId: started.searchId, batch_size: 2, wait_ms: 5000 }, h.exec)
    batches.push(last)
    if (last.done) break
  }
  assert.equal(last.done, true)
  assert.ok(batches.length >= 3 && batches.length <= 6, 'batches are bounded by batch_size and may return fewer ready sessions')
  assert.equal(batches[0].done, false)
  assert.ok(batches[0].returned >= 1 && batches[0].returned <= 4, 'returned counts matches in this batch')
  assert.equal(last.total, 10)
  assert.equal(last.scanned, 6, 'the seeded session plus five added sessions are scanned')
  assert.equal(last.unreadable, 0)
  assert.equal(last.capped, false)
  assert.equal(last.stoppedEarly, false)
  assert.equal(last.progress.completedSessions, 6)
  assert.equal(last.progress.matchedSessions, 5)
  assert.equal(last.progress.foundMatches, 10)
  assert.equal(typeof last.durationMs, 'number')
  for (const batch of batches) assert.ok(batch.sessions.length <= 2)

  const emitted = batches.flatMap((batch) => batch.sessions)
  assert.equal(emitted.reduce((sum, entry) => sum + entry.matches.length, 0), 10)
  assert.equal(new Set(emitted.map((entry) => entry.sessionId)).size, 5)
  assert.deepEqual(emitted.map((entry) => entry.index).sort((a, b) => a - b), [0, 1, 2, 3, 4])
  assert.ok(emitted.every((entry) => entry.count === 2 && entry.matches.length === 2))

  const full = await sync.execute({ description: 'test', pattern: 'streamneedle', mode: 'context', limit: { s: 0, e: -1 } }, h.exec)
  assert.equal(last.total, full.total)
  assert.equal(last.scanned, full.scanned)
  assert.equal(last.unreadable, full.unreadable)
  assert.equal(last.capped, full.capped)
  assert.equal(last.stoppedEarly, full.stoppedEarly)
  assert.deepEqual(
    emitted.map((entry) => entry.sessionId).sort(),
    full.sessions.map((entry) => entry.sessionId).sort()
  )

  await assert.rejects(
    () => next.execute({ description: 'test', searchId: started.searchId, wait_ms: 0 }, h.exec),
    /Unknown or expired stream search/
  )
  await assert.rejects(
    () => h.tools.get('session_search_stream_cancel').execute({ description: 'test', searchId: started.searchId }, h.exec),
    /Unknown or expired stream search/
  )
})

test('session_search_stream_next waits, times out with progress, then reports done', async () => {
  const h = harness()
  h.addSession('session-slow', {
    summary: { updatedAt: 2000 },
    events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'slowneedle' }] } } }]
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const originalList = h.ctx.sessionController.list
  h.ctx.sessionController.list = async () => {
    await gate
    return originalList()
  }
  const start = h.tools.get('session_search_stream_start')
  const next = h.tools.get('session_search_stream_next')
  const started = await start.execute({ description: 'test', pattern: 'slowneedle', mode: 'context' }, h.exec)

  const immediate = await next.execute({ description: 'test', searchId: started.searchId, wait_ms: 0 }, h.exec)
  assert.equal(immediate.timedOut, true)
  assert.equal(immediate.done, false)
  assert.deepEqual(immediate.sessions, [])
  assert.equal(immediate.progress.completedSessions, 0)
  assert.equal(immediate.progress.totalSessions, undefined, 'the candidate total is not known until listing finishes')

  const timedOut = await next.execute({ description: 'test', searchId: started.searchId, wait_ms: 30 }, h.exec)
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.done, false)
  assert.deepEqual(timedOut.sessions, [])

  release()
  let final
  const seen = []
  for (let guard = 0; guard < 10; guard += 1) {
    final = await next.execute({ description: 'test', searchId: started.searchId, batch_size: 5, wait_ms: 5000 }, h.exec)
    seen.push(...final.sessions)
    if (final.done) break
  }
  assert.equal(final.done, true)
  assert.equal(final.total, 1)
  assert.equal(final.scanned, 2, 'the seeded session is scanned alongside the added one')
  assert.equal(final.progress.totalSessions, 2)
  assert.equal(final.progress.completedSessions, 2)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].sessionId, 'session-slow')
  assert.equal(seen[0].matches[0].match, 'slowneedle')
  h.ctx.sessionController.list = originalList
})

test('session_search_stream_* isolates owners, cancels waiters and enforces limits', async () => {
  const h = harness()
  h.addSession('session-stream-owner', {
    events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'ownerneedle' }] } } }]
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const originalList = h.ctx.sessionController.list
  h.ctx.sessionController.list = async () => {
    await gate
    return originalList()
  }
  const start = h.tools.get('session_search_stream_start')
  const next = h.tools.get('session_search_stream_next')
  const cancel = h.tools.get('session_search_stream_cancel')
  const otherExec = { ...h.exec, agent: { id: 'session-other-owner', session: { id: 'session-other-owner' } } }

  const started = await start.execute({ description: 'test', pattern: 'ownerneedle', mode: 'context' }, h.exec)
  await assert.rejects(() => next.execute({ description: 'test', searchId: started.searchId, wait_ms: 0 }, otherExec), /Unknown or expired stream search/)
  await assert.rejects(() => cancel.execute({ description: 'test', searchId: started.searchId }, otherExec), /Unknown or expired stream search/)
  await assert.rejects(() => next.execute({ description: 'test', searchId: 'sstream-missing', wait_ms: 0 }, h.exec), /Unknown or expired stream search/)
  await assert.rejects(() => cancel.execute({ description: 'test', searchId: 'sstream-missing' }, h.exec), /Unknown or expired stream search/)
  await assert.rejects(() => next.execute({ description: 'test', searchId: '   ', wait_ms: 0 }, h.exec), /searchId is required/)
  await assert.rejects(() => cancel.execute({ description: 'test', searchId: '   ' }, h.exec), /searchId is required/)

  const waiting = next.execute({ description: 'test', searchId: started.searchId, wait_ms: 5000 }, h.exec)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const cancelled = await cancel.execute({ description: 'test', searchId: started.searchId }, h.exec)
  assert.deepEqual(plain(cancelled), { ok: true, searchId: started.searchId, cancelled: true, purpose: 'test' })
  const waitedResult = await waiting
  assert.equal(waitedResult.cancelled, true)
  assert.equal(waitedResult.done, true)
  assert.deepEqual(plain(waitedResult.sessions), [])
  await assert.rejects(() => next.execute({ description: 'test', searchId: started.searchId, wait_ms: 0 }, h.exec), /Unknown or expired/)
  await assert.rejects(() => cancel.execute({ description: 'test', searchId: started.searchId }, h.exec), /Unknown or expired/)

  const limitJobs = []
  for (let i = 0; i < 4; i += 1) {
    limitJobs.push((await start.execute({ description: 'test', pattern: 'limitneedle', mode: 'context' }, h.exec)).searchId)
  }
  await assert.rejects(
    () => start.execute({ description: 'test', pattern: 'limitneedle', mode: 'context' }, h.exec),
    /Too many active stream searches for this Session/
  )
  for (const id of limitJobs) await cancel.execute({ description: 'test', searchId: id }, h.exec)

  h.ctx.sessionController.list = async () => {
    await gate
    return originalList()
  }
  const jobs = []
  let globalRejected = false
  for (let owner = 0; owner < 5; owner += 1) {
    const exec = { ...h.exec, agent: { id: 'session-owner-' + owner, session: { id: 'session-owner-' + owner } } }
    for (let index = 0; index < 4; index += 1) {
      try {
        const row = await start.execute({ description: 'test', pattern: 'globalneedle', mode: 'context' }, exec)
        jobs.push({ exec, id: row.searchId })
      } catch (failure) {
        assert.match(String(failure.message), /Too many active stream searches \(16\)/)
        assert.equal(owner, 4)
        assert.equal(index, 0)
        globalRejected = true
        break
      }
    }
  }
  assert.equal(globalRejected, true, 'the seventeenth live stream search is refused')
  assert.equal(jobs.length, 16, 'the global cap admits exactly sixteen live stream searches')
  for (const job of jobs) await cancel.execute({ description: 'test', searchId: job.id }, job.exec)
  release()
  h.ctx.sessionController.list = originalList
})

test('sessionUtils.searchStream emits start/session/progress/done and aborts cleanly', async () => {
  const h = harness()
  for (let i = 0; i < 3; i += 1) {
    h.addSession('session-gen-' + i, {
      summary: { updatedAt: 2000 - i },
      events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'genneedle ' + i }] } } }]
    })
  }
  const api = h.ctx.get('sessionUtils')
  assert.equal(typeof api.searchStream, 'function')
  const frames = []
  for await (const frame of api.searchStream({ pattern: 'genneedle', mode: 'context' })) frames.push(frame)
  const types = frames.map((frame) => frame.type)
  assert.equal(types[0], 'start')
  assert.equal(types.at(-1), 'done')
  assert.ok(types.includes('session'))
  assert.ok(types.includes('progress'))
  assert.equal(frames[0].totalSessions, 4)
  assert.equal(frames[0].pattern, 'genneedle')
  assert.equal(frames[0].mode, 'context')
  const matched = frames.filter((frame) => frame.type === 'session')
  assert.equal(matched.length, 3)
  assert.ok(matched.every((frame) => Number.isInteger(frame.index) && frame.matches.length === 1))
  const done = frames.at(-1).result
  const syncResult = await h.tools.get('session_search').execute({ description: 'test', pattern: 'genneedle', mode: 'context', limit: { s: 0, e: -1 } }, h.exec)
  for (const key of ['ok', 'pattern', 'mode', 'regex', 'total', 'returned', 'truncated', 'range', 'capped', 'stoppedEarly', 'scanned', 'unreadable', 'sessions']) {
    assert.deepEqual(plain(done[key]), plain(syncResult[key]), 'stream done.' + key)
  }

  const preAborted = []
  for await (const frame of api.searchStream({ pattern: 'genneedle', mode: 'context' }, { signal: AbortSignal.abort() })) preAborted.push(frame)
  assert.deepEqual(preAborted, [], 'a pre-aborted signal ends the stream without frames or a throw')

  const controller = new AbortController()
  const iterator = api.searchStream({ pattern: 'genneedle', mode: 'context' }, { signal: controller.signal })[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.equal(first.value.type, 'start')
  controller.abort()
  const next = await iterator.next()
  assert.equal(next.done, true)
  await new Promise((resolve) => setImmediate(resolve))
})

test('UI streamed search route emits SSE frames and matches the JSON search result', async () => {
  const h = harness({ webServer: true })
  h.addSession('session-sse-a', {
    summary: { updatedAt: 2000 },
    events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'sseneedle alpha sseneedle beta' }] } } }]
  })
  h.addSession('session-sse-b', {
    summary: { updatedAt: 1000 },
    events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'sseneedle gamma' }] } } }]
  })
  const route = '/session-utils/api/search/stream'
  assert.equal(h.webRoutes.has(route), true)
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const post = (body, headers = {}) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-utils': token, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })

  let response = await callApi(h, route)
  assert.equal(response.status, 405)
  response = await callApi(h, route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(response.status, 403)
  response = await callApi(h, route, post({ pattern: 'x' }, { origin: 'http://evil.example' }))
  assert.equal(response.status, 403)
  response = await callApi(h, route, post('{broken'))
  assert.equal(response.status, 400)
  assert.match(response.payload, /invalid JSON body/)
  response = await callApi(h, route, post([]))
  assert.equal(response.status, 400)
  assert.match(response.payload, /must be a JSON object/)
  response = await callApi(h, route, post({ pattern: '' }))
  assert.equal(response.status, 400)
  assert.match(response.payload, /non-empty search text or a regular expression/)
  response = await callApi(h, route, post({ pattern: 'x', mode: 'bogus' }))
  assert.equal(response.status, 400)
  response = await callApi(h, route, post({ pattern: 'x', workspace_id: 42 }))
  assert.equal(response.status, 400)

  const headers = await panelAuth(h)
  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_search: false } })
  response = await callApi(h, route, post({ pattern: 'sseneedle', mode: 'context' }))
  assert.equal(response.status, 409)
  assert.equal(JSON.parse(response.payload).code, 'tool-unavailable')
  await panelPost(h, '/session-utils/api/tools', headers, { tools: { session_search: true } })
  await panelPost(h, '/session-utils/api/approval', headers, { approval: { session_search: true } })
  response = await callApi(h, route, post({ pattern: 'sseneedle', mode: 'context', confirm: false }))
  assert.equal(response.status, 428)
  assert.equal(JSON.parse(response.payload).code, 'approval-required')
  await panelPost(h, '/session-utils/api/approval', headers, { approval: { session_search: false } })

  const body = { pattern: 'sseneedle', mode: 'context', limit: 50 }
  const streamed = await callApi(h, route, post(body))
  assert.equal(streamed.status, 200)
  assert.match(streamed.headers['content-type'], /^text\/event-stream/)
  assert.equal(streamed.headers['cache-control'], 'no-cache, no-transform')
  assert.equal(streamed.headers['x-accel-buffering'], 'no')
  assert.equal(streamed.flushed, true)
  const frames = sseFrames(streamed)
  assert.ok(frames.length >= 4, 'start, session, progress and done frames are written')
  assert.equal(frames[0].type, 'start')
  assert.equal(frames[0].totalSessions, 3)
  assert.equal(frames.at(-1).type, 'done')
  assert.ok(frames.some((frame) => frame.type === 'session'))
  assert.ok(frames.some((frame) => frame.type === 'progress'))
  const emitted = frames.filter((frame) => frame.type === 'session').map((frame) => frame.sessionId).sort()
  assert.deepEqual(emitted, ['session-sse-a', 'session-sse-b'])
  const done = frames.at(-1).result
  const plainResult = JSON.parse((await callApi(h, '/session-utils/api/search', post(body))).payload)
  for (const key of ['ok', 'pattern', 'mode', 'regex', 'total', 'returned', 'truncated', 'range', 'capped', 'stoppedEarly', 'scanned', 'unreadable', 'sessions']) {
    assert.deepEqual(plain(done[key]), plain(plainResult[key]), 'done.' + key)
  }
  assert.equal(done.total, 3)
  assert.equal(done.returned, 3)
  assert.equal(done.sessions.length, 2)

  const errored = await callApi(h, route, post({ pattern: '([', regex: true }))
  assert.equal(errored.status, 200, 'errors raised after the SSE header become an error frame')
  const errorFrames = sseFrames(errored)
  assert.equal(errorFrames.at(-1).type, 'error')
  assert.match(errorFrames.at(-1).error, /Invalid regular expression/)
})

test('UI streamed search route aborts the scan when the connection closes', async () => {
  const h = harness({ webServer: true })
  h.addSession('session-sse-close', {
    events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'closeneedle' }] } } }]
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const originalList = h.ctx.sessionController.list
  h.ctx.sessionController.list = async () => {
    await gate
    return originalList()
  }
  const token = JSON.parse((await callApi(h, '/session-utils/api/token')).payload).token
  const response = await callApi(h, '/session-utils/api/search/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-utils': token },
    body: JSON.stringify({ pattern: 'closeneedle', mode: 'context' }),
    wait: false
  })
  assert.equal(await waitUntil(() => response.status === 200), true)
  assert.equal(response.flushed, true)
  response.emit('close')
  release()
  await response.finished
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(response.writableEnded, true)
  assert.deepEqual(response.chunks, [], 'no frames are written after the peer closed')
  h.ctx.sessionController.list = originalList
})
