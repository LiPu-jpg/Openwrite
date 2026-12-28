/**
 * DeepSeek Harness 0.4.0 native Session Panel & Settings Icon adapters.
 *
 * Bridges OpenWrite's background writing/review/benchmark tasks from
 * `workbenchStore` into DSH 0.4.0's `sessionPanelActivities` middleware so live
 * tasks surface directly in the host Session Island and Session Panel with
 * one-click navigation and two-press native cancellation — while staying
 * completely silent on non-OpenWrite sessions and older 0.1–0.3 hosts.
 */
import { createElement, type ReactNode } from 'react'
import { BookOpen } from 'lucide-react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { StudioPanelKey } from './locales.ts'
import { isSessionWriting } from './writing-scope.ts'
import { workbenchStore, type WorkbenchSnapshot } from './WorkbenchStore.ts'

/** Stable activity id shared with `conversation.session.panel.activity.icon`. */
export const OPENWRITE_ACTIVITY_ID = 'openwrite-tasks'

export type SessionPanelActivityItemStatus =
  | 'running'
  | 'attention'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'inactive'

export type SessionPanelActivityItemAction =
  | { readonly kind: 'expand' }
  | { readonly kind: 'goto'; readonly onClick: () => void }

export interface SessionPanelActivityItemUsage {
  readonly tokens?: number | undefined
  readonly durationMs?: number | undefined
}

export interface SessionPanelActivityItemDetails {
  readonly title?: string | null | undefined
  readonly statusText?: string | undefined
  readonly description?: readonly string[] | undefined
  readonly usage?: SessionPanelActivityItemUsage | undefined
}

export interface SessionPanelActivityItem {
  readonly id: string
  readonly status: SessionPanelActivityItemStatus
  readonly text: string
  readonly time?: number | string | null | undefined
  readonly action?: SessionPanelActivityItemAction | undefined
  readonly onStop?: (() => Promise<boolean> | Promise<void> | boolean | void) | undefined
  readonly details?: SessionPanelActivityItemDetails | undefined
  readonly weight?: number | undefined
}

export interface SessionPanelObservable<T> {
  readonly getSnapshot: () => T
  readonly subscribe: (listener: () => void) => () => void
}

export interface SessionPanelActivity {
  readonly id: string
  readonly title: () => string
  readonly order?: number | undefined
  readonly uncounted?: boolean | undefined
  readonly showOnIsland?: boolean | undefined
  readonly observe: (sessionId: SessionId) => SessionPanelObservable<readonly SessionPanelActivityItem[]>
}

export interface SessionPanelActivitiesService {
  register(activity: SessionPanelActivity): () => void
}

const EMPTY_ACTIVITY_ITEMS: readonly SessionPanelActivityItem[] = []
const MAX_PANEL_TASKS = 12

const TASK_TYPE_KEYS: Readonly<Record<string, StudioPanelKey>> = {
  chapter_write: 'tasks.type.chapter_write',
  chapter_review: 'tasks.type.chapter_review',
  continuous_write: 'tasks.type.continuous_write',
  revision_selection: 'tasks.type.revision',
  revision_from_review: 'tasks.type.revision',
  source_operation: 'tasks.type.source_operation',
  reference_operation: 'tasks.type.reference_operation',
  manuscript_import: 'tasks.type.manuscript_import',
  project_restore: 'tasks.type.project_restore',
  research: 'tasks.type.research',
  model_benchmark: 'tasks.type.model_benchmark',
  manuscript_reconcile: 'tasks.type.manuscript_reconcile',
  settle_backfill: 'tasks.type.settle_backfill',
}

const TASK_PHASE_KEYS: Readonly<Record<string, StudioPanelKey>> = {
  queued: 'tasks.phase.queued',
  reading: 'tasks.phase.reading',
  preparing: 'tasks.phase.preparing',
  model: 'tasks.phase.model',
  validating: 'tasks.phase.validating',
  committing: 'tasks.phase.committing',
  complete: 'tasks.phase.complete',
}

const TASK_STATUS_KEYS: Readonly<Record<string, StudioPanelKey>> = {
  pending: 'tasks.status.pending',
  running: 'tasks.status.running',
  awaiting_confirmation: 'tasks.status.awaiting_confirmation',
  completed: 'tasks.status.completed',
  failed: 'tasks.status.failed',
  cancelled: 'tasks.status.cancelled',
  interrupted: 'tasks.status.interrupted',
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseTimestamp(value: string): number | null {
  if (value === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function mapTaskStatus(rawStatus: string): SessionPanelActivityItemStatus {
  switch (rawStatus) {
    case 'running': return 'running'
    case 'awaiting_confirmation': return 'attention'
    case 'pending': return 'waiting'
    case 'completed': return 'done'
    case 'failed': return 'failed'
    case 'cancelled':
    case 'interrupted':
      return 'canceled'
    default:
      return 'inactive'
  }
}

function isActiveStatus(status: SessionPanelActivityItemStatus): boolean {
  return status === 'running' || status === 'attention' || status === 'waiting'
}

interface ParsedTaskRow {
  readonly taskId: string
  readonly type: string
  readonly rawStatus: string
  readonly status: SessionPanelActivityItemStatus
  readonly phase: string
  readonly chapterId: string
  readonly inputSummary: string
  readonly completedUnits: number | null
  readonly totalUnits: number | null
  readonly ratio: number | null
  readonly unitKind: string
  readonly errorCode: string
  readonly errorMessage: string
  readonly startedAt: number | null
  readonly updatedAt: number | null
  readonly completedAt: number | null
  readonly createdAt: number | null
  readonly modelElapsedMs: number | null
}

function extractTaskRows(tasksPayload: unknown): ParsedTaskRow[] {
  const root = record(tasksPayload)
  const inner = record(root['data'])
  const rawList = Array.isArray(inner['tasks'])
    ? inner['tasks']
    : Array.isArray(root['tasks'])
      ? root['tasks']
      : []
  const rows: ParsedTaskRow[] = []
  for (const raw of rawList) {
    const item = record(raw)
    const taskId = text(item['task_id'])
    if (taskId === '') continue
    const rawStatus = text(item['status']) || 'pending'
    const progress = record(item['progress'])
    const completedUnits = finiteNumber(progress['completed_units'])
    const totalUnits = finiteNumber(progress['total_units'])
    const rawRatio = finiteNumber(progress['ratio'])
    const ratio = rawRatio !== null && rawRatio >= 0 && rawRatio <= 1
      ? rawRatio
      : completedUnits !== null && totalUnits !== null && totalUnits > 0 && completedUnits >= 0
        ? Math.min(1, completedUnits / totalUnits)
        : null
    const error = record(item['error'])
    rows.push({
      taskId,
      type: text(item['type']),
      rawStatus,
      status: mapTaskStatus(rawStatus),
      phase: text(item['phase']),
      chapterId: text(item['chapter_id']),
      inputSummary: text(item['input_summary']),
      completedUnits,
      totalUnits,
      ratio,
      unitKind: text(progress['unit_kind']),
      errorCode: text(error['code']),
      errorMessage: text(error['message']),
      startedAt: parseTimestamp(text(item['started_at'])),
      updatedAt: parseTimestamp(text(item['updated_at'])),
      completedAt: parseTimestamp(text(item['completed_at'])),
      createdAt: parseTimestamp(text(item['created_at'])),
      modelElapsedMs: finiteNumber(item['model_call_elapsed_ms']),
    })
  }
  return rows
}

function sortOrder(status: SessionPanelActivityItemStatus): number {
  switch (status) {
    case 'running': return 0
    case 'attention': return 1
    case 'waiting': return 2
    case 'failed': return 3
    case 'done': return 4
    case 'canceled': return 5
    default: return 6
  }
}

export interface BuildSessionActivitiesOptions {
  readonly sessionId: SessionId
  readonly t: (key: StudioPanelKey) => string
  readonly getGotoAction?: (taskId: string) => SessionPanelActivityItemAction
  readonly getStopHandler?: (taskId: string) => () => Promise<boolean>
}

/**
 * Project the bound OpenWrite workbench's tasks into DeepSeek-native Session
 * Panel activity items for `sessionId`. Returns an empty list whenever
 * `snapshot.context` does not belong to `sessionId`.
 */
export function buildOpenWriteSessionActivities(
  snapshot: Pick<WorkbenchSnapshot, 'context' | 'tasks'>,
  options: BuildSessionActivitiesOptions,
): readonly SessionPanelActivityItem[] {
  const { sessionId, t, getGotoAction, getStopHandler } = options
  if (snapshot.context?.sessionId === undefined || String(snapshot.context.sessionId) !== String(sessionId)) {
    return EMPTY_ACTIVITY_ITEMS
  }
  const rows = extractTaskRows(snapshot.tasks)
  if (rows.length === 0) return EMPTY_ACTIVITY_ITEMS

  rows.sort((left, right) => {
    const bucketDiff = sortOrder(left.status) - sortOrder(right.status)
    if (bucketDiff !== 0) return bucketDiff
    const leftTime = left.updatedAt ?? left.completedAt ?? left.startedAt ?? left.createdAt ?? 0
    const rightTime = right.updatedAt ?? right.completedAt ?? right.startedAt ?? right.createdAt ?? 0
    return rightTime - leftTime
  })

  return rows.slice(0, MAX_PANEL_TASKS).map((row): SessionPanelActivityItem => {
    const typeKey = TASK_TYPE_KEYS[row.type]
    const typeLabel = typeKey !== undefined ? t(typeKey) : (row.type || row.taskId)
    const statusKey = TASK_STATUS_KEYS[row.rawStatus]
    const statusLabel = statusKey !== undefined ? t(statusKey) : row.rawStatus
    const phaseKey = TASK_PHASE_KEYS[row.phase]
    const phaseLabel = phaseKey !== undefined ? t(phaseKey) : ''
    const pct = row.ratio !== null && isActiveStatus(row.status) ? Math.round(row.ratio * 100) : null
    const headlineParts = [typeLabel]
    if (row.chapterId !== '') headlineParts.push(row.chapterId)
    const primaryBase = headlineParts.join(' · ')
    const primaryText = pct !== null ? `${primaryBase} (${pct}%)` : primaryBase

    const description: string[] = []
    if (row.inputSummary !== '' && row.inputSummary !== primaryBase) {
      description.push(row.inputSummary)
    }
    if (row.completedUnits !== null && row.totalUnits !== null && row.totalUnits > 0) {
      const unitSuffix = row.unitKind !== '' ? ` ${row.unitKind}` : ''
      description.push(`${Math.round(row.completedUnits)}/${Math.round(row.totalUnits)}${unitSuffix}`)
    }
    if (row.status === 'failed') {
      const reason = [row.errorCode, row.errorMessage].filter(Boolean).join(': ')
      if (reason !== '') description.push(reason)
    }

    const time = row.status === 'running'
      ? (row.startedAt ?? row.createdAt)
      : isActiveStatus(row.status)
        ? (row.updatedAt ?? row.createdAt)
        : (row.completedAt ?? row.updatedAt ?? row.createdAt)

    const statusText = phaseLabel !== '' && isActiveStatus(row.status)
      ? `${statusLabel} · ${phaseLabel}`
      : statusLabel

    const usage: SessionPanelActivityItemUsage | undefined = !isActiveStatus(row.status)
      && row.modelElapsedMs !== null && row.modelElapsedMs > 0
      ? { durationMs: row.modelElapsedMs }
      : undefined

    const details: SessionPanelActivityItemDetails = {
      title: primaryBase,
      statusText,
      ...(description.length > 0 ? { description } : {}),
      ...(usage !== undefined ? { usage } : {}),
    }

    const action = getGotoAction?.(row.taskId)
    const onStop = isActiveStatus(row.status) ? getStopHandler?.(row.taskId) : undefined

    return {
      id: row.taskId,
      status: row.status,
      text: primaryText,
      time: time ?? null,
      ...(action !== undefined ? { action } : {}),
      ...(onStop !== undefined ? { onStop } : {}),
      details,
    }
  })
}

export interface CreateOpenWriteSessionActivityOptions {
  readonly t: (key: StudioPanelKey) => string
  readonly sessionsList: {
    getSnapshot(): SessionListState
    subscribe(listener: () => void): () => void
  }
  readonly getLocaleRevision: () => number
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly onOpenTasks: (sessionId: SessionId) => void
  readonly onCancelTask: (taskId: string) => Promise<boolean>
  readonly store?: Pick<typeof workbenchStore, 'getSnapshot' | 'subscribe'>
}

/**
 * Create the `SessionPanelActivity` registration for OpenWrite tasks.
 *
 * Subscribes to `workbenchStore` only while `sessionId` is an active OpenWrite
 * writing session, so switching to standard/non-OpenWrite sessions never keeps
 * Studio polling alive in the background.
 */
export function createOpenWriteSessionActivity(
  options: CreateOpenWriteSessionActivityOptions,
): SessionPanelActivity {
  const {
    t,
    sessionsList,
    getLocaleRevision,
    subscribeLocale,
    onOpenTasks,
    onCancelTask,
    store = workbenchStore,
  } = options

  return {
    id: OPENWRITE_ACTIVITY_ID,
    // After shared tasks (250) and before background jobs (300).
    order: 260,
    title: () => t('sessionPanel.tasksTitle'),
    observe: (sessionId) => {
      let cachedWriting: boolean | undefined
      let cachedContextSessionId: string | undefined
      let cachedTasksRef: unknown = undefined
      let cachedLocaleRevision = -1
      let cached: readonly SessionPanelActivityItem[] = EMPTY_ACTIVITY_ITEMS

      const gotoAction: SessionPanelActivityItemAction = {
        kind: 'goto',
        onClick: () => onOpenTasks(sessionId),
      }
      const stopHandlers = new Map<string, () => Promise<boolean>>()
      const getStopHandler = (taskId: string): (() => Promise<boolean>) => {
        let handler = stopHandlers.get(taskId)
        if (handler === undefined) {
          handler = () => onCancelTask(taskId)
          stopHandlers.set(taskId, handler)
        }
        return handler
      }

      return {
        getSnapshot: () => {
          const writing = isSessionWriting(sessionsList.getSnapshot(), sessionId)
          if (!writing) {
            cachedWriting = false
            cached = EMPTY_ACTIVITY_ITEMS
            return cached
          }
          const snapshot = store.getSnapshot()
          const contextSessionId = snapshot.context?.sessionId
          const localeRevision = getLocaleRevision()
          if (
            cachedWriting === true
            && contextSessionId === cachedContextSessionId
            && snapshot.tasks === cachedTasksRef
            && localeRevision === cachedLocaleRevision
          ) {
            return cached
          }
          cachedWriting = true
          cachedContextSessionId = contextSessionId
          cachedTasksRef = snapshot.tasks
          cachedLocaleRevision = localeRevision
          cached = buildOpenWriteSessionActivities(snapshot, {
            sessionId,
            t,
            getGotoAction: () => gotoAction,
            getStopHandler,
          })
          return cached
        },
        subscribe: (listener) => {
          let unsubscribeStore: (() => void) | undefined
          const syncStoreSubscription = (notify: boolean) => {
            const writing = isSessionWriting(sessionsList.getSnapshot(), sessionId)
            if (writing && unsubscribeStore === undefined) {
              unsubscribeStore = store.subscribe(listener)
            } else if (!writing && unsubscribeStore !== undefined) {
              unsubscribeStore()
              unsubscribeStore = undefined
            }
            if (notify) listener()
          }
          syncStoreSubscription(false)
          const unsubscribeSessions = sessionsList.subscribe(() => syncStoreSubscription(true))
          const unsubscribeLocale = subscribeLocale(listener)
          return () => {
            unsubscribeSessions()
            unsubscribeLocale()
            unsubscribeStore?.()
            unsubscribeStore = undefined
          }
        },
      }
    },
  }
}

/** 16px monochrome OpenWrite glyph for the DSH 0.4.0 Session Island. */
export function OpenWriteActivityIcon(): ReactNode {
  return createElement(BookOpen, { size: 16, strokeWidth: 1.75, 'aria-hidden': true })
}

/** 16px monochrome OpenWrite glyph for DSH 0.4.0's `settings.section.icon` slot. */
export function OpenWriteSettingsIcon({ size = 16, active = false }: { size?: number; active?: boolean }): ReactNode {
  return createElement(BookOpen, { size, strokeWidth: active ? 2 : 1.75, 'aria-hidden': true })
}
