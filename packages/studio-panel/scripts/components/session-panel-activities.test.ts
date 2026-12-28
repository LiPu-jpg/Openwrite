import { fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  buildOpenWriteSessionActivities,
  createOpenWriteSessionActivity,
  OPENWRITE_ACTIVITY_ID,
  OpenWriteActivityIcon,
  OpenWriteSettingsIcon,
} from '../../src/client/session-panel-activities.ts'
import {
  buildSessionPanelBookModel,
  OPENWRITE_BOOK_SECTION_ID,
  SessionPanelBookActions,
  SessionPanelBookSection,
} from '../../src/client/SessionPanelBookSection.tsx'
import { workbenchStore, type WorkbenchSnapshot } from '../../src/client/WorkbenchStore.ts'
import { zh, type StudioPanelKey } from '../../src/client/locales.ts'

const t = (key: StudioPanelKey): string => zh[key] ?? key

function snapshotWithTasks(sessionId: string | undefined, tasks: unknown[]): Pick<WorkbenchSnapshot, 'context' | 'tasks'> {
  return {
    context: sessionId === undefined ? null : { workspaceId: 'ws-1', root: '/books/demo', sessionId },
    tasks: { data: { tasks } },
  }
}

describe('buildOpenWriteSessionActivities', () => {
  it('stays empty when the workbench context belongs to another session or is unbound', () => {
    const tasks = [{ task_id: 't1', type: 'chapter_write', status: 'running', chapter_id: 'ch_001' }]
    expect(buildOpenWriteSessionActivities(snapshotWithTasks('s-other', tasks), {
      sessionId: 's-current' as SessionId,
      t,
    })).toEqual([])
    expect(buildOpenWriteSessionActivities(snapshotWithTasks(undefined, tasks), {
      sessionId: 's-current' as SessionId,
      t,
    })).toEqual([])
  })

  it('maps OpenWrite task statuses, sorting active first, progress, details, and cancellable onStop', async () => {
    const cancelled: string[] = []
    const opened: string[] = []
    const tasks = [
      {
        task_id: 'done-1',
        type: 'chapter_review',
        status: 'completed',
        chapter_id: 'ch_001',
        completed_at: '2026-12-27T10:00:00.000Z',
        model_call_elapsed_ms: 4200,
      },
      {
        task_id: 'fail-1',
        type: 'chapter_write',
        status: 'failed',
        chapter_id: 'ch_002',
        updated_at: '2026-12-27T10:05:00.000Z',
        error: { code: 'MODEL_TIMEOUT', message: 'Gateway timed out' },
      },
      {
        task_id: 'run-1',
        type: 'chapter_write',
        status: 'running',
        phase: 'model',
        chapter_id: 'ch_003',
        input_summary: '写第 3 章开场冲突',
        progress: { completed_units: 3, total_units: 5, ratio: 0.6, unit_kind: '节拍' },
        started_at: '2026-12-27T10:10:00.000Z',
      },
      {
        task_id: 'wait-1',
        type: 'manuscript_import',
        status: 'awaiting_confirmation',
        phase: 'validating',
        updated_at: '2026-12-27T10:08:00.000Z',
      },
      {
        task_id: 'cancel-1',
        type: 'research',
        status: 'cancelled',
        updated_at: '2026-12-27T09:50:00.000Z',
      },
    ]

    const items = buildOpenWriteSessionActivities(snapshotWithTasks('s-1', tasks), {
      sessionId: 's-1' as SessionId,
      t,
      getGotoAction: taskId => ({ kind: 'goto', onClick: () => opened.push(taskId) }),
      getStopHandler: taskId => async () => { cancelled.push(taskId); return true },
    })

    expect(items.map(item => [item.id, item.status])).toEqual([
      ['run-1', 'running'],
      ['wait-1', 'attention'],
      ['fail-1', 'failed'],
      ['done-1', 'done'],
      ['cancel-1', 'canceled'],
    ])

    expect(items[0].text).toBe('写章 · ch_003 (60%)')
    expect(items[0].time).toBe(Date.parse('2026-12-27T10:10:00.000Z'))
    expect(items[0].details?.statusText).toBe('运行中 · 生成')
    expect(items[0].details?.description).toEqual(['写第 3 章开场冲突', '3/5 节拍'])
    expect(typeof items[0].onStop).toBe('function')
    expect(await items[0].onStop?.()).toBe(true)
    expect(cancelled).toEqual(['run-1'])

    expect(typeof items[1].onStop).toBe('function')
    expect(items[2].onStop).toBeUndefined()
    expect(items[2].details?.description).toEqual(['MODEL_TIMEOUT: Gateway timed out'])
    expect(items[3].onStop).toBeUndefined()
    expect(items[3].details?.usage).toEqual({ durationMs: 4200 })

    expect(items[0].action?.kind).toBe('goto')
    if (items[0].action?.kind === 'goto') items[0].action.onClick()
    expect(opened).toEqual(['run-1'])
  })
})

describe('createOpenWriteSessionActivity', () => {
  it('subscribes to workbenchStore only while the observed session uses the OpenWrite preset and keeps snapshots referentially stable', () => {
    let sessionsState = {
      ids: ['s-1'],
      byId: { 's-1': { projectionValues: { agentPreset: 'standard' } } },
    } as unknown as SessionListState
    const sessionListeners = new Set<() => void>()
    const storeListeners = new Set<() => void>()
    const storeSubscribes = vi.fn()
    const storeUnsubscribes = vi.fn()
    let storeSnapshot = snapshotWithTasks('s-1', [
      { task_id: 't-1', type: 'chapter_write', status: 'running', chapter_id: 'ch_001' },
    ]) as WorkbenchSnapshot
    const opened: SessionId[] = []
    const cancelled: string[] = []

    const activity = createOpenWriteSessionActivity({
      t,
      sessionsList: {
        getSnapshot: () => sessionsState,
        subscribe: listener => {
          sessionListeners.add(listener)
          return () => sessionListeners.delete(listener)
        },
      },
      getLocaleRevision: () => 1,
      subscribeLocale: () => () => {},
      onOpenTasks: id => opened.push(id),
      onCancelTask: async id => { cancelled.push(id); return true },
      store: {
        getSnapshot: () => storeSnapshot,
        subscribe: listener => {
          storeSubscribes()
          storeListeners.add(listener)
          return () => {
            storeUnsubscribes()
            storeListeners.delete(listener)
          }
        },
      },
    })

    expect(activity.id).toBe(OPENWRITE_ACTIVITY_ID)
    expect(activity.title()).toBe('OpenWrite 任务')

    const observed = activity.observe('s-1' as SessionId)
    const notify = vi.fn()
    const unsubscribe = observed.subscribe(notify)

    // Standard session: zero workbenchStore subscription and empty snapshot.
    expect(storeSubscribes).toHaveBeenCalledTimes(0)
    expect(observed.getSnapshot()).toEqual([])

    // Switch session preset to OpenWrite -> attaches to workbenchStore and surfaces task.
    sessionsState = {
      ids: ['s-1'],
      byId: { 's-1': { projectionValues: { agentPreset: 'openwrite' } } },
    } as unknown as SessionListState
    for (const listener of sessionListeners) listener()
    expect(storeSubscribes).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)

    const first = observed.getSnapshot()
    const second = observed.getSnapshot()
    expect(first).toBe(second)
    expect(first).toHaveLength(1)
    expect(first[0].id).toBe('t-1')
    if (first[0].action?.kind === 'goto') first[0].action.onClick()
    expect(opened).toEqual(['s-1'])

    // Switching back to standard detaches workbenchStore cleanly.
    sessionsState = {
      ids: ['s-1'],
      byId: { 's-1': { projectionValues: { agentPreset: 'standard' } } },
    } as unknown as SessionListState
    for (const listener of sessionListeners) listener()
    expect(storeUnsubscribes).toHaveBeenCalledTimes(1)
    expect(observed.getSnapshot()).toEqual([])

    unsubscribe()
    expect(cancelled).toEqual([])
  })
})

describe('OpenWrite native 0.4.0 icons', () => {
  it('renders decorative 16px SVG glyphs for Session Island and Settings navigation', () => {
    const island = render(OpenWriteActivityIcon() as any)
    const islandSvg = island.container.querySelector('svg')
    expect(islandSvg).not.toBeNull()
    expect(islandSvg?.getAttribute('aria-hidden')).toBe('true')
    expect(islandSvg?.getAttribute('width')).toBe('16')

    const settings = render(OpenWriteSettingsIcon({ size: 18, active: true }) as any)
    const settingsSvg = settings.container.querySelector('svg')
    expect(settingsSvg).not.toBeNull()
    expect(settingsSvg?.getAttribute('aria-hidden')).toBe('true')
    expect(settingsSvg?.getAttribute('width')).toBe('18')
    expect(settingsSvg?.getAttribute('stroke-width')).toBe('2')
  })
})

function sampleBookSnapshot(overrides: Partial<WorkbenchSnapshot> = {}): WorkbenchSnapshot {
  return {
    connection: 'online',
    context: { workspaceId: 'ws-book', root: '/books/fog', sessionId: 's-book' },
    contextEpoch: 1,
    workspaceError: null,
    projectTitle: '雾港遗书',
    currentChapterId: 'ch_001',
    activeChapterPath: 'src/chapters/ch_001.md',
    chapters: [{
      id: 'ch_001',
      documentId: 'doc_1',
      occurrenceId: 'occ_1',
      volumeId: 'vol_1',
      status: 'active',
      path: 'src/chapters/ch_001.md',
      title: '第1章 雾起灯塔',
      subtitle: '',
      revision: 'rev-1',
      readingIndex: 1,
      writingUnits: 820,
      updatedAt: '2026-12-28T00:00:00.000Z',
      review: {
        score: 91,
        passed: true,
        issues: 0,
        issueDetails: [],
        stale: false,
        reviewedAt: '2026-12-28T00:01:00.000Z',
        sourceRevision: 'rev-1',
        currentSourceRevision: 'rev-1',
      },
    }],
    writingProgress: { bookUnits: 820, bookTarget: 10000, chapterTarget: 3000 },
    workspace: { documents: { core: [{ path: 'src/outline.md' }, { path: 'src/characters/lin.md' }] } },
    tasks: null,
    activeTasks: 0,
    editorStatus: 'saved',
    editorMessage: '',
    epochs: {
      workspace: 1, manuscript: 1, outline: 1, assets: 1, tasks: 1,
      benchmark: 1, models: 1, dag: 1, graph: 1, research: 1, revisions: 1,
    },
    lastUpdatedAt: 1,
    ...overrides,
  }
}

describe('SessionPanelBookSection', () => {
  it('returns null when unbound, bound to another session, uninitialized, or empty', () => {
    expect(OPENWRITE_BOOK_SECTION_ID).toBe('openwrite-book')
    expect(buildSessionPanelBookModel(sampleBookSnapshot({ context: null }), 's-book')).toBeNull()
    expect(buildSessionPanelBookModel(sampleBookSnapshot(), 's-other')).toBeNull()
    expect(buildSessionPanelBookModel(sampleBookSnapshot({ workspaceError: 'WORKSPACE_NOT_INITIALIZED' }), 's-book')).toBeNull()
    expect(buildSessionPanelBookModel(sampleBookSnapshot({
      projectTitle: '',
      chapters: [],
      writingProgress: { bookUnits: 0, bookTarget: 0, chapterTarget: 0 },
    }), 's-book')).toBeNull()
  })

  it('derives book progress, active chapter, and core document count', () => {
    const model = buildSessionPanelBookModel(sampleBookSnapshot(), 's-book')
    expect(model).not.toBeNull()
    expect(model?.title).toBe('雾港遗书')
    expect(model?.chapterCount).toBe(1)
    expect(model?.progressPct).toBe(8)
    expect(model?.activeChapter?.id).toBe('ch_001')
    expect(model?.coreDocCount).toBe(2)
  })

  it('renders native session-panel rows, badge, and navigates while dismissing overlay', () => {
    const snap = sampleBookSnapshot()
    const getSpy = vi.spyOn(workbenchStore, 'getSnapshot').mockReturnValue(snap)
    const subSpy = vi.spyOn(workbenchStore, 'subscribe').mockImplementation(() => () => {})
    const activeSpy = vi.spyOn(workbenchStore, 'setActiveChapter').mockImplementation(() => {})
    const openedCreation: SessionId[] = []
    const openedLibrary: SessionId[] = []
    const openedSearch: SessionId[] = []
    const dismiss = vi.fn()
    try {
      const rendered = render(createElement(SessionPanelBookSection, {
        sessionId: 's-book' as SessionId,
        dismissOverlay: dismiss,
        t,
        onOpenCreation: id => openedCreation.push(id),
        onOpenLibrary: id => openedLibrary.push(id),
        onOpenSearch: id => openedSearch.push(id),
      }))
      expect(rendered.container.textContent).toContain('雾港遗书')
      expect(rendered.container.textContent).toContain('1 章 · 820 / 10,000 字')
      expect(rendered.container.textContent).toContain('第1章 雾起灯塔')
      expect(rendered.container.textContent).toContain('820 字 · 评审 91 分')
      expect(rendered.container.textContent).toContain('大纲与资产库')
      expect(rendered.container.textContent).toContain('全书检索')

      const rows = rendered.container.querySelectorAll('button[data-row-part="body"]')
      expect(rows).toHaveLength(4)
      fireEvent.click(rows[0]!)
      fireEvent.click(rows[1]!)
      fireEvent.click(rows[2]!)
      fireEvent.click(rows[3]!)
      expect(openedCreation).toEqual(['s-book', 's-book'])
      expect(openedLibrary).toEqual(['s-book'])
      expect(openedSearch).toEqual(['s-book'])
      expect(activeSpy).toHaveBeenCalledWith('src/chapters/ch_001.md')
      expect(dismiss).toHaveBeenCalledTimes(4)

      const badge = render(createElement(SessionPanelBookActions, {
        sessionId: 's-book' as SessionId,
        t,
      }))
      expect(badge.container.textContent).toBe('8%')

      const other = render(createElement(SessionPanelBookSection, {
        sessionId: 's-other' as SessionId,
        t,
        onOpenCreation: () => {},
        onOpenLibrary: () => {},
      }))
      expect(other.container.innerHTML).toBe('')
    } finally {
      getSpy.mockRestore()
      subSpy.mockRestore()
      activeSpy.mockRestore()
    }
  })
})
