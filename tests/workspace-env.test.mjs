/** Pure tests for the DSH 0.3/0.4 workspace compatibility helpers. */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  belongsToWorkspace,
  normalizeWorkspaceDirectory,
  workspaceDirectory,
  workspaceDirectoryAvailable,
  workspaceLabel,
  workspaceUsesEnvironment
} from '../workspace-env.js'

function environmentRegistry(mainDirectory) {
  return { environments: { mainDirectory } }
}

test('workspaceDirectory reads the legacy path or the default environment main directory', () => {
  const legacy = { id: 'ws-legacy', title: 'Legacy', path: '/synthetic/legacy' }
  assert.equal(workspaceDirectory({}, legacy), '/synthetic/legacy')
  assert.equal(workspaceUsesEnvironment({}, legacy), false)

  const calls = []
  const registry = environmentRegistry((id) => { calls.push(id); return '/synthetic/environment-main' })
  const current = { id: 'ws-current', title: 'Current', defaultEnvironmentId: 'env-main' }
  assert.equal(workspaceUsesEnvironment(registry, current), true)
  assert.equal(workspaceDirectory(registry, current), '/synthetic/environment-main')
  assert.deepEqual(calls, ['env-main'])
})

test('workspaceDirectory returns empty for malformed or unknown environments', () => {
  assert.equal(workspaceDirectory({}, { id: 'ws-empty' }), '')
  assert.equal(workspaceDirectory({}, null), '')
  assert.equal(workspaceDirectory(environmentRegistry(() => { throw new Error('unknown') }), {
    id: 'ws-missing-env', defaultEnvironmentId: 'env-missing'
  }), '')
  assert.equal(workspaceDirectory(environmentRegistry(() => 42), {
    id: 'ws-bad-env', defaultEnvironmentId: 'env-bad'
  }), '')
})

test('workspaceLabel prefers a non-blank title and falls back to its directory', () => {
  const registry = environmentRegistry(() => '/synthetic/fallback')
  const workspace = { id: 'ws-label', title: '  Named  ', defaultEnvironmentId: 'env-label' }
  assert.equal(workspaceLabel(registry, workspace), 'Named')
  assert.equal(workspaceLabel(registry, { ...workspace, title: '   ' }), '/synthetic/fallback')
  assert.equal(workspaceLabel({}, { id: 'ws-path', title: '', path: '/synthetic/legacy-title' }), '/synthetic/legacy-title')
})

test('belongsToWorkspace prefers accounting ownership and compares directories only for unowned Sessions', () => {
  const sharedDirectory = '/Synthetic/Shared'
  const first = { id: 'ws-first' }
  const second = { id: 'ws-second' }
  assert.equal(belongsToWorkspace('ws-first', sharedDirectory, first, sharedDirectory), true)
  assert.equal(belongsToWorkspace('ws-first', sharedDirectory, second, sharedDirectory), false,
    'a Session owned by one of two same-directory workspaces must not match the other')
  assert.equal(belongsToWorkspace('ws-first', '/synthetic/other', first, sharedDirectory), true,
    'ownership decides even when the Session directory differs from the main directory')
  assert.equal(belongsToWorkspace(undefined, '/synthetic/shared/', first, sharedDirectory), true)
  assert.equal(belongsToWorkspace(undefined, '/synthetic/other', first, sharedDirectory), false)
  assert.equal(belongsToWorkspace(undefined, '', first, ''), false)
  assert.equal(normalizeWorkspaceDirectory('/Synthetic/Shared///'), '/synthetic/shared')
})

test('workspaceDirectoryAvailable uses legacy status or the DSH 0.4 directory probe', async () => {
  const legacyOk = { path: '/synthetic/legacy', async status() { return 'ok' } }
  const legacyMissing = { path: '/synthetic/legacy', async status() { return 'missing-dir' } }
  const legacyThrows = { path: '/synthetic/legacy', async status() { throw new Error('stat failed') } }
  assert.equal(await workspaceDirectoryAvailable({}, legacyOk, async () => false), true)
  assert.equal(await workspaceDirectoryAvailable({}, legacyMissing, async () => true), false)
  assert.equal(await workspaceDirectoryAvailable({}, legacyThrows, async () => true), false)

  const registry = environmentRegistry(() => '/synthetic/environment-main')
  const current = { id: 'ws-current', defaultEnvironmentId: 'env-main' }
  const seen = []
  assert.equal(await workspaceDirectoryAvailable(registry, current, async (directory) => {
    seen.push(directory); return true
  }), true)
  assert.deepEqual(seen, ['/synthetic/environment-main'])
  assert.equal(await workspaceDirectoryAvailable(registry, current, async () => false), false)
  assert.equal(await workspaceDirectoryAvailable(registry, current, async () => { throw new Error('EACCES') }), false)
  assert.equal(await workspaceDirectoryAvailable(environmentRegistry(() => { throw new Error('unknown') }), current, async () => true), false,
    'an unknown environment is unavailable rather than calling the probe with an empty directory')
})
