import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { displayedSessionId, isOpenWritePreset, isWritingSession, watchWritingScope } from './writing-scope.ts'
import { OpenWriteSettings, type OpenWriteSettingsProps } from './OpenWriteSettings.tsx'
import { dispatchFeedbackToHostAgent } from './feedback-agent.ts'
import {
  createOpenWriteSessionActivity,
  OPENWRITE_ACTIVITY_ID,
  OpenWriteActivityIcon,
  OpenWriteSettingsIcon,
  type SessionPanelActivitiesService,
} from './session-panel-activities.ts'
import {
  OPENWRITE_BOOK_SECTION_ID,
  SessionPanelBookActions,
  SessionPanelBookSection,
} from './SessionPanelBookSection.tsx'
import { workbenchStore } from './WorkbenchStore.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
/** Browser half: three native writing workbenches plus dsh-native chrome/tool views. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { fetchStudioApi, postStudioApi, putStudioApi } from './api.ts'
import { CreationView } from './CreationView.tsx'
import { LibraryView, selectLibraryMode } from './LibraryView.tsx'
import { OperationsView, selectOperationsTasksMode } from './OperationsView.tsx'
import { clickConversationTab, registerTabActivator, type OpenWriteViewId } from './view-navigation.ts'
import { WorkspaceContextChip, HeaderProjectStatus, HeaderUtilities } from './HeaderChrome.tsx'
import { createDomainToolCard, type ToolFamily } from './DomainToolCard.tsx'
import { en, NS, zh } from './locales.ts'
import { NovelReviewCard } from './ReviewCard.tsx'
import { novelMutationDefinition, TurnMutationSummaryView, TurnMutationSummaryListView } from './TurnMutationSummary.tsx'
import { sessionOpener, type StudioPanelInjected } from './workspace-context.ts'
import { installWorkspaceChromeStyles } from './workspace-chrome.ts'
import { maybeShowReleaseAnnouncement } from './ReleaseAnnouncement.ts'

export const inject = ['slots', 'locale', 'uiConversation', 'workspaces', 'sessions', 'uiWorkspace', 'remote', 'remote.agentPresets']

const FAMILY_TOOLS: Readonly<Record<ToolFamily, readonly string[]>> = {
  status: ['novel_status', 'novel_focus', 'novel_writing_targets', 'novel_continuity', 'novel_diagnostics'],
  context: ['novel_context_preview'],
  manuscript: ['novel_doc', 'novel_change_plan', 'novel_write_chapter', 'novel_multi_write', 'novel_chapter_delete', 'novel_chapter_delete_batch', 'novel_manuscript_edit_action', 'novel_manuscript_acceptance', 'novel_manuscript_acceptance_reconcile', 'novel_export', 'novel_import', 'novel_manuscript_import_action', 'novel_project'],
  revision: ['novel_revision'],
  task: ['novel_task', 'novel_chapter_run_action', 'novel_model_benchmark', 'novel_settle_backfill'],
  search: ['novel_search'],
  asset: ['novel_assets', 'novel_assets_package', 'novel_reference_library_action', 'novel_source_action'],
  outline: ['novel_outline_read', 'novel_outline_edit', 'novel_foreshadowing', 'novel_rolling_plan_action', 'novel_narrative_forecast_action'],
}

const FAMILY_CARDS: Readonly<Record<ToolFamily, ReturnType<typeof createDomainToolCard>>> = {
  status: createDomainToolCard('status'),
  context: createDomainToolCard('context'),
  manuscript: createDomainToolCard('manuscript'),
  revision: createDomainToolCard('revision'),
  task: createDomainToolCard('task'),
  search: createDomainToolCard('search'),
  asset: createDomainToolCard('asset'),
  outline: createDomainToolCard('outline'),
}

export function apply(ctx: Context): void {
  try {
    ctx.effect(() => install(ctx), 'studio-panel: client activation')
  } catch (error) {
    console.error('[OpenWrite/Studio] Workbench disabled: client activation failed', error)
  }
}

/**
 * The preset identities a host roster lists.
 *
 * The roster arrives as `{ presets: [...] }` on some host generations and as
 * a bare array on others; both shapes are read here.
 */
function rosterIdentities(roster: unknown): string[] {
  const rows = Array.isArray(roster)
    ? roster
    : Array.isArray((roster as { presets?: unknown } | null)?.presets)
      ? (roster as { presets: unknown[] }).presets
      : []
  return rows
    .map(row => (row as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === 'string' && id !== '')
}

function* install(ctx: Context): Generator<() => void> {
  yield ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'studio-panel: dictionaries')
  // The workbench owns the whole content area of its views: the host's
  // composer seat is hidden while one of them is mounted. The rule is
  // installed once per document and scoped to our own marker attribute.
  installWorkspaceChromeStyles()
  const t = ctx.locale.bind(NS)
  yield ctx.effect(() => {
    const modal = maybeShowReleaseAnnouncement({ t })
    return () => modal?.remove()
  }, 'studio-panel: release announcement')
  // These registries are optional chrome capabilities. Keep the workbench
  // available when a host no longer exposes the turn-summary extension point.
  if (typeof ctx.uiConversation.events?.register === 'function') {
    yield ctx.effect(() => ctx.uiConversation.events.register(novelMutationDefinition), 'studio-panel: novel mutation turn data')
  } else {
    console.warn('[OpenWrite/Studio] Turn summaries unavailable: uiConversation.events.register is missing')
  }

  const injectSlot = (name: Parameters<typeof ctx.slots.inject>[0], mount: () => (() => void) | Generator<() => void>) =>
    ctx.slots.inject(name, () => {
      try {
        // Cordis unwinds yielded registrations if setup fails, including when
        // the slot is declared after apply() has already returned.
        return ctx.effect(mount, `studio-panel: ${name}`)
      } catch (error) {
        console.error(`[OpenWrite/Studio] UI contribution disabled: ${name}`, error)
        return () => {}
      }
    })

  const pendingActivation = new Set<Parameters<StudioPanelInjected['workspaces']['openSession']>[0]>()
  const activatedBlankSessions = new Set<Parameters<StudioPanelInjected['workspaces']['openSession']>[0]>()
  const activatePending = () => {
    const state = ctx.sessions.list.getSnapshot()
    if (!isWritingSession(state) || typeof ctx.uiConversation.binding !== 'function' ||
      typeof ctx.uiConversation.views?.register !== 'function') return
    const displayed = displayedSessionId(state)
    const targets = [...pendingActivation]
    if (displayed !== undefined) {
      const row = state.byId[displayed] as { blank?: boolean } | undefined
      // Native workspace/preset selection leaves activeTargets empty on blank
      // sessions; activate the workbench once so tabs appear without a first turn.
      if (row?.blank === true && !activatedBlankSessions.has(displayed) && !pendingActivation.has(displayed)) {
        targets.push(displayed)
      }
    }
    for (const id of targets) {
      const row = state.byId[id] as { retainedBy?: { mainView?: number } } | undefined
      if (id !== displayed && (row?.retainedBy?.mainView ?? 0) === 0) continue
      const binding = ctx.uiConversation.binding(id)
      if (!binding) continue
      binding.activate('openwrite.creation')
      pendingActivation.delete(id)
      activatedBlankSessions.add(id)
    }
  }
  yield ctx.effect(() => {
    activatePending()
    return ctx.sessions.list.subscribe(activatePending)
  }, 'openwrite: activate opened workbench')

  const pickDirectoryCompat = async (): Promise<string | null> => {
    try {
      return await ctx.uiWorkspace.pickDirectory()
    } catch (cause) {
      // Windows Desktop can compose a browse-only host picker while exposing
      // its Electron directory dialog through this client capability.
      const desktopPick = (globalThis as typeof globalThis & {
        __DSH_DESKTOP_PICK_DIRECTORY__?: () => Promise<string | null>
      }).__DSH_DESKTOP_PICK_DIRECTORY__
      if (typeof desktopPick !== 'function') throw cause
      return await desktopPick()
    }
  }

  /**
   * Select the OpenWrite preset for a session.
   *
   * The host owns the roster, and the identity it registered depends on the
   * host generation: a 0.2 host registers the stable id, an older one only the
   * release identity. The first attempt that fails carries the real reason - a
   * row the host could not mount, a session that already started - so it is
   * reported first and in full. The release identity is a fallback, never the
   * headline: its "unknown agent preset" message describes the fallback, not
   * the cause, and reporting only that message hid every real failure behind
   * one sentence that named an identity this host never registered (#166).
   */
  const selectOpenWritePreset = async (sessionId: Parameters<typeof ctx.remote.agentPresets.select>[0]): Promise<void> => {
    const failures: string[] = []
    const attempt = async (id: string): Promise<boolean> => {
      const result = await ctx.remote.agentPresets.select(sessionId, id)
      if (result.ok) return true
      failures.push(`${id}: ${result.error?.message ?? 'unknown error'}`)
      return false
    }
    if (await attempt('openwrite')) return
    if (await attempt(__OPENWRITE_PRESET_ID__)) return
    // The roster is the host's own account of what it registered; an identity
    // listed there is one this host really knows.
    const roster = await (ctx.remote.agentPresets as { list?: () => Promise<unknown> }).list?.().catch(() => null)
    for (const id of rosterIdentities(roster)) {
      if (id === 'openwrite' || id === __OPENWRITE_PRESET_ID__) continue
      if (await attempt(id)) return
    }
    throw new Error(`OpenWrite preset unavailable: ${failures.join(' | ')}`)
  }

  const workspaceServices: StudioPanelInjected['workspaces'] = {
    list: ctx.workspaces.list,
    create: input => ctx.workspaces.create(input),
    rename: (id, title) => ctx.workspaces.rename(id, title),
    delete: id => ctx.workspaces.delete(id),
    insertBefore: (id, before) => ctx.workspaces.insertBefore(id, before),
    archiveSession: id => ctx.workspaces.archiveSession(id),
    insertSessionBefore: (id, session, before) => ctx.workspaces.insertSessionBefore(id, session, before),
    pickDirectory: pickDirectoryCompat,
    connectWorkspace: async id => {
      // dsh 0.4.0 accepts `{ agentPreset }` directly so the new session opens
      // with OpenWrite already selected; older hosts ignore the second argument
      // and fall through to `selectOpenWritePreset`.
      const connect = ctx.uiWorkspace.connectWorkspace as (
        workspaceId: Parameters<typeof ctx.uiWorkspace.connectWorkspace>[0],
        options?: { agentPreset?: string },
      ) => ReturnType<typeof ctx.uiWorkspace.connectWorkspace>
      const sessionId = await connect(id, { agentPreset: 'openwrite' })
      const row = ctx.sessions.list.getSnapshot().byId[sessionId]
      if (!isOpenWritePreset(row?.projectionValues?.agentPreset)) {
        await selectOpenWritePreset(sessionId)
      }
      return sessionId
    },
    // dsh 0.2 moved "show this session" out of the Session Controller
    // (`ISessions` has no `open`); the opener probes both generations.
    openSession: target => {
      pendingActivation.add(target)
      try {
        sessionOpener({ uiWorkspace: ctx.uiWorkspace, sessions: ctx.sessions }).openSession(target)
        activatePending()
      } catch (error) {
        pendingActivation.delete(target)
        throw error
      }
    },
  }

  // A workbench is visible activity even before the first chat turn. Its
  // snapshot is independent of generated messages and preserves an empty log.
  if (typeof ctx.uiConversation.views?.register === 'function') yield ctx.effect(() => ctx.uiConversation.views.register({
    target: 'openwrite.creation',
    create: () => ({ empty: true, replace: () => true, apply: () => true }),
    isActive: () => true,
  }), 'openwrite: empty-session workbench')

  // Studio API trio plus the dsh workspace/session services the new-work flow drives.
  const studioPanel: StudioPanelInjected = {
    fetchStudioApi, postStudioApi, putStudioApi,
    workspaces: workspaceServices, sessions: ctx.sessions,
  }

  // OpenWrite's own page in the host's settings dialog.
  //
  // The build SDK is pinned to 0.1, whose SlotMap has no `settings.section`
  // key; the host declares it as a list slot taking `id`, `order` and `label`
  // (its own contract: packages/client/ui-settings/src/client/contract/slots.ts).
  // Narrow the verified 0.2 overload at this boundary instead of pulling a
  // second SDK copy into the build — the same trade the turn-tail slot makes.
  yield injectSlot('settings.section' as unknown as Parameters<typeof ctx.slots.inject>[0], () => {
    const register = ctx.slots.register.bind(ctx.slots) as unknown as (
      options: {
        name: 'settings.section'
        id: string
        order: number
        label: () => string
        locale: typeof NS
        inject?: () => Pick<OpenWriteSettingsProps, 'onDispatchFeedbackToAgent'>
      },
      component: typeof OpenWriteSettings,
    ) => () => void
    return register({
      name: 'settings.section', id: 'openwrite', order: 30,
      label: () => t('settings.section.label'), locale: NS,
      inject: () => ({
        onDispatchFeedbackToAgent: prompt => dispatchFeedbackToHostAgent(
          { sessions: ctx.sessions, uiWorkspace: ctx.uiWorkspace },
          prompt,
        ),
      }),
    }, OpenWriteSettings)
  })

  // dsh 0.4.0 Settings navigation icon: shares `id: 'openwrite'` with
  // `settings.section` above and remains silently inert on 0.1–0.3 hosts.
  yield injectSlot('settings.section.icon' as unknown as Parameters<typeof ctx.slots.inject>[0], () => {
    const register = ctx.slots.register.bind(ctx.slots) as unknown as (
      options: {
        name: 'settings.section.icon'
        id: string
        order: number
        label: () => string
      },
      component: typeof OpenWriteSettingsIcon,
    ) => () => void
    return register({
      name: 'settings.section.icon',
      id: 'openwrite',
      order: 30,
      label: () => t('settings.section.label'),
    }, OpenWriteSettingsIcon)
  })

  const activateConversationTab = (
    sessionId: Parameters<StudioPanelInjected['workspaces']['openSession']>[0],
    target: OpenWriteViewId,
    tabLabel: string,
  ) => {
    ctx.uiConversation.binding?.(sessionId)?.activate(target)
    clickConversationTab(tabLabel)
  }

  yield ctx.effect(() => {
    registerTabActivator((viewId) => {
      const displayed = displayedSessionId(ctx.sessions.list.getSnapshot())
      if (displayed === undefined) return
      ctx.uiConversation.binding?.(displayed)?.activate(viewId)
    })
    return () => { registerTabActivator(null) }
  }, 'studio-panel: host tab activator')

  // dsh 0.4.0 native Session Panel & Session Island: publish live OpenWrite
  // tasks when the host provides `sessionPanelActivities`; inert on 0.1–0.3.
  if (typeof ctx.inject === 'function') {
    const activityFork = ctx.inject(['sessionPanelActivities' as never], (scope: Context) => {
      const activities = (scope as unknown as { sessionPanelActivities?: SessionPanelActivitiesService }).sessionPanelActivities
      if (typeof activities?.register !== 'function') return
      scope.effect(() => activities.register(createOpenWriteSessionActivity({
        t,
        sessionsList: ctx.sessions.list,
        getLocaleRevision: () => (ctx.locale as unknown as { getSnapshot?: () => { revision?: number } }).getSnapshot?.()?.revision ?? 0,
        subscribeLocale: listener => (ctx.locale as unknown as { subscribe?: (cb: () => void) => () => void }).subscribe?.(listener) ?? (() => {}),
        onOpenTasks: sessionId => {
          selectOperationsTasksMode(workbenchStore.getSnapshot().context)
          activateConversationTab(sessionId, 'openwrite.tasks', t('view.operations'))
        },
        onCancelTask: async taskId => {
          try {
            await postStudioApi(`/tasks/${encodeURIComponent(taskId)}/cancel`, {})
            workbenchStore.invalidate('tasks')
            return true
          } catch {
            return false
          }
        },
      })), 'studio-panel: session panel activities')
    }) as { dispose?: () => void } | undefined
    if (typeof activityFork?.dispose === 'function') {
      yield () => activityFork.dispose?.()
    }
  }

  yield injectSlot('conversation.session.panel.activity.icon' as unknown as Parameters<typeof ctx.slots.inject>[0], () => {
    const register = ctx.slots.register.bind(ctx.slots) as unknown as (
      options: { name: 'conversation.session.panel.activity.icon'; key: string },
      component: typeof OpenWriteActivityIcon,
    ) => () => void
    return register({
      name: 'conversation.session.panel.activity.icon',
      key: OPENWRITE_ACTIVITY_ID,
    }, OpenWriteActivityIcon)
  })

  const writingSlots = (name: Parameters<typeof ctx.slots.inject>[0], mount: () => (() => void) | Generator<() => void>) => {
    return injectSlot(name, () => watchWritingScope(ctx.sessions.list, () => {
      try {
        return ctx.effect(mount, `studio-panel: writing ${name}`)
      } catch (error) {
        console.error(`[OpenWrite/Studio] Writing UI contribution disabled: ${name}`, error)
        return () => {}
      }
    }))
  }

  // dsh 0.4.0 native Session Panel book overview section: mounted only for
  // OpenWrite sessions via `writingSlots` and silently inert on 0.1–0.3 hosts.
  yield writingSlots('conversation.session.panel.section' as unknown as Parameters<typeof ctx.slots.inject>[0], () => {
    const register = ctx.slots.register.bind(ctx.slots) as unknown as (
      options: {
        name: 'conversation.session.panel.section'
        id: string
        order: number
        label: () => string
        locale: typeof NS
        inject: () => {
          onOpenCreation: (sessionId: Parameters<StudioPanelInjected['workspaces']['openSession']>[0]) => void
          onOpenLibrary: (sessionId: Parameters<StudioPanelInjected['workspaces']['openSession']>[0]) => void
          onOpenSearch: (sessionId: Parameters<StudioPanelInjected['workspaces']['openSession']>[0]) => void
        }
      },
      component: typeof SessionPanelBookSection,
    ) => () => void
    return register({
      name: 'conversation.session.panel.section',
      id: OPENWRITE_BOOK_SECTION_ID,
      order: 150,
      label: () => t('sessionPanel.bookTitle'),
      locale: NS,
      inject: () => ({
        onOpenCreation: sessionId => activateConversationTab(sessionId, 'openwrite.creation', t('view.creation')),
        onOpenLibrary: sessionId => {
          selectLibraryMode(workbenchStore.getSnapshot().context, 'assets')
          activateConversationTab(sessionId, 'openwrite.library', t('view.library'))
        },
        onOpenSearch: sessionId => {
          selectLibraryMode(workbenchStore.getSnapshot().context, 'search')
          activateConversationTab(sessionId, 'openwrite.library', t('view.library'))
        },
      }),
    }, SessionPanelBookSection)
  })

  yield writingSlots('conversation.session.panel.section.actions' as unknown as Parameters<typeof ctx.slots.inject>[0], () => {
    const register = ctx.slots.register.bind(ctx.slots) as unknown as (
      options: {
        name: 'conversation.session.panel.section.actions'
        key: string
        locale: typeof NS
      },
      component: typeof SessionPanelBookActions,
    ) => () => void
    return register({
      name: 'conversation.session.panel.section.actions',
      key: OPENWRITE_BOOK_SECTION_ID,
      locale: NS,
    }, SessionPanelBookActions)
  })
  yield writingSlots('conversation.view' , function* () {
    yield ctx.slots.register({
      name: 'conversation.view', id: 'openwrite.creation', order: 22, locale: NS,
      label: () => t('view.creation'), inject: (): StudioPanelInjected => studioPanel,
    }, CreationView)
    yield ctx.slots.register({
      name: 'conversation.view', id: 'openwrite.library', order: 23, locale: NS,
      label: () => t('view.library'), inject: (): StudioPanelInjected => studioPanel,
    }, LibraryView)
    yield ctx.slots.register({
      name: 'conversation.view', id: 'openwrite.tasks', order: 24, locale: NS,
      label: () => t('view.operations'), inject: (): StudioPanelInjected => studioPanel,
    }, OperationsView)
  })

  yield writingSlots('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'novel-project-status', order: -20, locale: NS,
  }, HeaderProjectStatus))
  yield writingSlots('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'novel-utilities', order: 20, locale: NS,
    inject: () => ({ postStudioApi }),
  }, HeaderUtilities))
  yield writingSlots('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'novel-workspace-context', order: 20, locale: NS,
    inject: (): Pick<StudioPanelInjected, 'postStudioApi' | 'workspaces' | 'sessions'> => ({
      postStudioApi, workspaces: workspaceServices, sessions: ctx.sessions,
    }),
  }, WorkspaceContextChip))
  if (typeof ctx.uiConversation.events?.register === 'function') yield injectSlot('conversation.chat.turnTail', () => {
    // 0.1 uses a chain selector; 0.2 changed this extension point to a list.
    if ((ctx.slots.spec('conversation.chat.turnTail')?.kind as string) === 'list') {
      // The build SDK is pinned to 0.1; narrow the verified 0.2 overload at
      // this boundary instead of pretending both SlotMap declarations merge.
      const registerList = ctx.slots.register.bind(ctx.slots) as unknown as (
        options: { name: 'conversation.chat.turnTail'; id: string; locale: typeof NS; inject: () => { postStudioApi: typeof postStudioApi } },
        component: typeof TurnMutationSummaryListView,
      ) => () => void
      return registerList({
        name: 'conversation.chat.turnTail', id: 'openwrite.mutation-summary', locale: NS,
        inject: () => ({ postStudioApi }),
      }, TurnMutationSummaryListView)
    }
    return ctx.slots.register({
      name: 'conversation.chat.turnTail', locale: NS,
      select: owner => owner.turn.data.get('dsh-novel-mutations') ?? null,
      inject: () => ({ postStudioApi }),
    }, TurnMutationSummaryView)
  })

  yield injectSlot('tool.call.toolview', function* () {
    yield ctx.slots.register({ name: 'tool.call.toolview', key: 'novel_review_chapter', locale: NS }, NovelReviewCard)
    for (const [family, tools] of Object.entries(FAMILY_TOOLS) as [ToolFamily, readonly string[]][]) {
      for (const tool of tools) {
        yield ctx.slots.register({ name: 'tool.call.toolview', key: tool, locale: NS }, FAMILY_CARDS[family])
      }
    }
  })
}
