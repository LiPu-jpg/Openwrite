/**
 * dsh Workspace ↔ panel context glue (docs/WORKSPACE_CONTEXT_CONTRACT.md §9).
 *
 * Slot components receive the framework standard kit (`sessionId`,
 * `useWorkspaces`) as props; these helpers derive the session's current
 * Workspace from them and bind it into the WorkbenchStore context barrier.
 * Project listing/switching is deliberately absent: workspace selection is a
 * dsh-native flow, the panel only ever reflects the session's binding.
 */
import { useEffect } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { StudioApiInjected } from './api.ts'
import { workbenchStore } from './WorkbenchStore.ts'

/** The framework standard-kit members the Workspace helpers consume. */
export interface WorkspaceStandardKit {
  sessionId: SessionId | undefined
  useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
}

/**
 * Showing a session. dsh 0.2 moved this out of the Session Controller
 * (`ISessions` has no `open`) and into `UiWorkspace.openSession`; 0.1.x never
 * had the latter. The injected face carries whichever one this host provides.
 */
export interface SessionOpener {
  openSession(target: SessionId): void
}

/**
 * Build the opener once per profile so one build serves both host generations:
 * probe at call time rather than binding to either API shape.
 * @param sources - the client services that may own session navigation.
 * @returns an opener that throws only when the host offers neither API.
 */
export function sessionOpener(sources: { uiWorkspace: unknown; sessions: unknown }): SessionOpener {
  return {
    openSession(target) {
      const uiWorkspace = sources.uiWorkspace as { openSession?: (value: SessionId) => void } | undefined
      if (typeof uiWorkspace?.openSession === 'function') { uiWorkspace.openSession(target); return }
      const sessions = sources.sessions as { open?: (value: SessionId) => void } | undefined
      if (typeof sessions?.open === 'function') { sessions.open(target); return }
      throw new Error('OpenWrite: no session navigation API (UiWorkspace.openSession / ISessions.open)')
    },
  }
}

/**
 * The full inject face for the conversation views: the Studio API trio plus
 * the dsh domain services the new-work flow drives (directory pick →
 * workspace create → session connect).
 */
export interface StudioPanelInjected extends StudioApiInjected {
  workspaces: IWorkspaces & Pick<UiWorkspace, 'pickDirectory' | 'connectWorkspace'> & SessionOpener
  sessions: ISessions
}

/** The Workspace the current session is accounted under, if any. */
export function useCurrentWorkspace(kit: WorkspaceStandardKit): WorkspaceView | undefined {
  const { sessionId, useWorkspaces } = kit
  return useWorkspaces(state => sessionId === undefined
    ? undefined
    : state.items.find(item => item.sessionIds.includes(sessionId)))
}

/**
 * Reflect the session's Workspace binding into the WorkbenchStore context
 * barrier. Idempotent (setContext no-ops on an identical context), so every
 * always-mounted session-scope component may call it. Returns the current
 * Workspace for display.
 */
export function useBindStudioContext(kit: WorkspaceStandardKit): WorkspaceView | undefined {
  const workspace = useCurrentWorkspace(kit)
  const workspaceId = workspace?.workspaceId
  const root = workspace?.path
  const sessionId = kit.sessionId
  useEffect(() => {
    workbenchStore.setContext(workspaceId === undefined || root === undefined
      ? null
      : { workspaceId, root, sessionId })
  }, [workspaceId, root, sessionId])
  return workspace
}

export type CreateNovelResult = 'created' | 'cancelled'

/** Suggested publishing platform categories; authors may also type any custom category. */
export const PLATFORM_CATEGORY_PRESETS = [
  '起点',
  '番茄',
  '晋江',
  '纵横',
  '七猫',
  '刺猬猫',
  '飞卢',
  '息壤',
] as const

export interface PrepareWorkspaceDirectoryInput {
  basePath: string
  platform?: string
  directoryName: string
}

/**
 * Ask the host bridge to create `<basePath>/<platform>/<directoryName>` (or
 * `<basePath>/<directoryName>`) before registering it as a dsh Workspace.
 */
export async function prepareWorkspaceDirectory(input: PrepareWorkspaceDirectoryInput): Promise<string> {
  const response = await fetch('/studio-panel/workspace-dir', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openwrite-studio': '1' },
    body: JSON.stringify({
      basePath: input.basePath,
      ...(input.platform !== undefined && input.platform.trim() !== '' ? { platform: input.platform.trim() } : {}),
      directoryName: input.directoryName,
    }),
    credentials: 'same-origin',
  })
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || typeof payload['path'] !== 'string' || payload['path'] === '') {
    throw new Error(typeof payload['error'] === 'string' && payload['error'] !== ''
      ? payload['error']
      : `Failed to prepare workspace directory (HTTP ${response.status})`)
  }
  return payload['path']
}

/**
 * Initialize the OpenWrite project at a bound Workspace's canonical absolute
 * path (contract §5: init pins the context root) and refresh the store.
 * Throws on failure — callers surface the message.
 */
export async function initWorkspaceProject(
  postStudioApi: StudioApiInjected['postStudioApi'],
  workspacePath: string,
  input: { novelId: string; title: string; platform?: string },
): Promise<void> {
  const platform = input.platform?.trim() ?? ''
  await postStudioApi('/project/init', {
    project_path: workspacePath,
    novel_id: input.novelId,
    title: input.title,
    ...(platform !== '' ? { platform } : {}),
  })
  await workbenchStore.refresh()
}

/**
 * The new-work flow (contract §9): pick a directory through the host's native
 * picker → optionally prepare `<picked>/<platform>/<dir>` → register it as a
 * dsh Workspace → bind the panel context (the proxy resolves the id from this
 * point) → context-mode `/project/init` with the Workspace's canonical absolute
 * path → connect a session and open it.
 *
 * Every failure throws to the caller for surfacing — no silent fallback. A
 * cancelled picker aborts the flow quietly ('cancelled').
 */
export async function createNovelWorkspace(
  services: Pick<StudioPanelInjected, 'workspaces' | 'sessions'>,
  postStudioApi: StudioApiInjected['postStudioApi'],
  input: { novelId: string; title: string; platform?: string; directoryName?: string },
  prepareDirectory: (request: PrepareWorkspaceDirectoryInput) => Promise<string> = prepareWorkspaceDirectory,
): Promise<CreateNovelResult> {
  const picked = await services.workspaces.pickDirectory()
  if (picked === null) return 'cancelled'
  const platform = input.platform?.trim() ?? ''
  const directoryName = input.directoryName?.trim() ?? ''
  const targetPath = platform !== '' || directoryName !== ''
    ? await prepareDirectory({
        basePath: picked,
        ...(platform !== '' ? { platform } : {}),
        directoryName: directoryName !== '' ? directoryName : input.novelId,
      })
    : picked
  const workspace = await services.workspaces.create({ path: targetPath })
  workbenchStore.setContext({ workspaceId: workspace.workspaceId, root: workspace.path })
  await postStudioApi('/project/init', {
    project_path: workspace.path,
    novel_id: input.novelId,
    title: input.title,
    ...(platform !== '' ? { platform } : {}),
  })
  const sessionId = await services.workspaces.connectWorkspace(workspace.workspaceId)
  services.workspaces.openSession(sessionId)
  // Re-affirm the binding with the connected session id, then pull fresh state.
  workbenchStore.setContext({ workspaceId: workspace.workspaceId, root: workspace.path, sessionId })
  await workbenchStore.refresh()
  return 'created'
}
