/**
 * Workspace directory compatibility helpers for DSH 0.3 and 0.4.
 *
 * DSH 0.4 removes `Workspace.path` and `Workspace.status()`. A workspace owns
 * its default environment and its main directory is read from
 * `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`.
 * Membership is the workspace's `sessionIds` accounting; comparing a session's
 * directory with a workspace directory is only a fallback for unowned sessions.
 *
 * @module @qeggs-dev/dsh-session-utils/workspace-env
 */

/** Normalize one directory spelling for comparison. */
export function normalizeWorkspaceDirectory(directory) {
  return typeof directory === 'string' ? directory.replace(/[\\/]+$/, '').toLowerCase() : ''
}

/** Whether a workspace uses the DSH 0.4 default-environment API. */
export function workspaceUsesEnvironment(registry, workspace) {
  if (workspace === null || typeof workspace !== 'object') return false
  if (typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId.length === 0) return false
  const environments = registry !== null && typeof registry === 'object' ? registry.environments : undefined
  return environments !== null && typeof environments === 'object' && typeof environments.mainDirectory === 'function'
}

/**
 * Read a workspace's directory. The return value is the main directory of the
 * workspace's default environment on DSH 0.4, or the legacy `path` on 0.3.
 * An unknown environment or malformed record yields an empty string.
 */
export function workspaceDirectory(registry, workspace) {
  if (workspace === null || typeof workspace !== 'object') return ''
  if (typeof workspace.path === 'string' && workspace.path.length > 0) return workspace.path
  if (!workspaceUsesEnvironment(registry, workspace)) return ''
  try {
    const directory = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof directory === 'string' ? directory : ''
  } catch {
    return ''
  }
}

/** Display label for one workspace: its non-blank title, or its directory. */
export function workspaceLabel(registry, workspace) {
  if (workspace === null || typeof workspace !== 'object') return ''
  const title = typeof workspace.title === 'string' ? workspace.title.trim() : ''
  return title.length > 0 ? title : workspaceDirectory(registry, workspace)
}

/**
 * Whether a Session belongs to a workspace for matching and filtering.
 * An explicit owner accounting wins. Only a Session no workspace accounts may
 * fall back to comparing its directory with the workspace directory; this
 * keeps two workspaces sharing one main directory distinct.
 */
export function belongsToWorkspace(ownerId, sessionCwd, workspace, directory) {
  if (ownerId !== undefined && ownerId !== null && String(ownerId).length > 0) {
    return workspace !== null && typeof workspace === 'object' && String(ownerId) === String(workspace.id)
  }
  const left = normalizeWorkspaceDirectory(sessionCwd)
  const right = normalizeWorkspaceDirectory(directory)
  return left.length > 0 && left === right
}

/**
 * Live availability check for workspace_list.pathOk.
 * Legacy hosts expose workspace.status(); 0.4 uses the supplied directory probe.
 * A stat failure, a missing directory, or an unknown environment yields false.
 */
export async function workspaceDirectoryAvailable(registry, workspace, isDirectory) {
  if (workspace !== null && typeof workspace === 'object' && typeof workspace.status === 'function') {
    try { return (await workspace.status()) === 'ok' } catch { return false }
  }
  const directory = workspaceDirectory(registry, workspace)
  if (directory.length === 0) return false
  if (typeof isDirectory !== 'function') return true
  try { return await isDirectory(directory) === true } catch { return false }
}
