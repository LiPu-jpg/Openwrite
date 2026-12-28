/**
 * DeepSeek Harness 0.4.0 native Session Panel book overview section.
 *
 * Renders calm, hairline `[data-session-panel-row]` rows inside DSH's
 * `conversation.session.panel.section` slot so authors can see their book
 * progress, active chapter, and library shortcut while chatting, and jump
 * straight into Creation or Library with one click. Returns `null` when the
 * session has no bound initialized OpenWrite project so the host automatically
 * hides the section header with zero empty clutter.
 */
import { BookOpen, FileText, Layers, Search } from 'lucide-react'
import type { ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { StudioPanelKey } from './locales.ts'
import { useWorkbench, workbenchStore, type ChapterSummary, type EditorStatus, type WorkbenchSnapshot } from './WorkbenchStore.ts'
import css from './SessionPanelBookSection.module.css'

/** Stable section id shared across `conversation.session.panel.section` and `.actions`. */
export const OPENWRITE_BOOK_SECTION_ID = 'openwrite-book'

export interface SessionPanelBookModel {
  readonly title: string
  readonly chapterCount: number
  readonly bookUnits: number
  readonly bookTarget: number
  readonly progressPct: number | null
  readonly activeChapter: ChapterSummary | null
  readonly editorStatus: EditorStatus
  readonly coreDocCount: number
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function formatUnits(value: number): string {
  try {
    return new Intl.NumberFormat().format(Math.max(0, Math.round(value)))
  } catch {
    return String(Math.max(0, Math.round(value)))
  }
}

function interpolate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => (key in vars ? String(vars[key]) : `{${key}}`))
}

/**
 * Derive the Session Panel book summary for `sessionId` from `workbenchStore`.
 * Returns `null` when the store is unbound, bound to a different session,
 * uninitialized, or has not yet loaded any project identity.
 */
export function buildSessionPanelBookModel(
  snapshot: Pick<
    WorkbenchSnapshot,
    'context' | 'workspaceError' | 'projectTitle' | 'chapters' | 'activeChapterPath' | 'writingProgress' | 'editorStatus' | 'workspace'
  >,
  sessionId: SessionId | string | undefined,
): SessionPanelBookModel | null {
  if (sessionId === undefined || snapshot.context?.sessionId === undefined) return null
  if (String(snapshot.context.sessionId) !== String(sessionId)) return null
  if (snapshot.workspaceError !== null) return null
  const title = snapshot.projectTitle.trim()
  const chapterCount = snapshot.chapters.length
  const { bookUnits, bookTarget } = snapshot.writingProgress
  if (title === '' && chapterCount === 0 && bookUnits === 0) return null

  const activeChapter = snapshot.chapters.find(item => item.path === snapshot.activeChapterPath)
    ?? snapshot.chapters[snapshot.chapters.length - 1]
    ?? null
  const progressPct = bookTarget > 0 ? Math.min(100, Math.round((bookUnits / bookTarget) * 100)) : null
  const documents = record(record(snapshot.workspace)['documents'])
  const coreDocCount = Array.isArray(documents['core']) ? documents['core'].length : 0

  return {
    title: title || 'OpenWrite',
    chapterCount,
    bookUnits,
    bookTarget,
    progressPct,
    activeChapter,
    editorStatus: snapshot.editorStatus,
    coreDocCount,
  }
}

export interface SessionPanelBookSectionProps {
  readonly sessionId?: SessionId
  readonly dismissOverlay?: () => void
  readonly t: (key: StudioPanelKey) => string
  readonly onOpenCreation: (sessionId: SessionId) => void
  readonly onOpenLibrary: (sessionId: SessionId) => void
  readonly onOpenSearch?: (sessionId: SessionId) => void
}

function buildBookDetail(model: SessionPanelBookModel, t: (key: StudioPanelKey) => string): string {
  const parts: string[] = [interpolate(t('sessionPanel.chaptersCount'), { count: model.chapterCount })]
  if (model.bookTarget > 0) {
    parts.push(interpolate(t('sessionPanel.wordsProgress'), {
      current: formatUnits(model.bookUnits),
      target: formatUnits(model.bookTarget),
    }))
  } else if (model.bookUnits > 0) {
    parts.push(interpolate(t('sessionPanel.wordsCount'), { count: formatUnits(model.bookUnits) }))
  }
  return parts.join(' · ')
}

function buildChapterDetail(
  chapter: ChapterSummary,
  editorStatus: EditorStatus,
  isCurrent: boolean,
  t: (key: StudioPanelKey) => string,
): string {
  const parts: string[] = []
  if (chapter.writingUnits !== null && chapter.writingUnits > 0) {
    parts.push(interpolate(t('sessionPanel.wordsCount'), { count: formatUnits(chapter.writingUnits) }))
  }
  if (chapter.review.score !== null) {
    parts.push(interpolate(t('sessionPanel.reviewScore'), { score: Math.round(chapter.review.score) }))
  } else if (chapter.review.passed === true) {
    parts.push(t('sessionPanel.reviewPassed'))
  } else if (chapter.review.passed === false) {
    parts.push(t('sessionPanel.reviewNeedsWork'))
  } else if (isCurrent && editorStatus !== 'idle' && editorStatus !== 'loading') {
    parts.push(t(`creation.status.${editorStatus}`))
  }
  return parts.join(' · ')
}

/** Custom `conversation.session.panel.section` for an active OpenWrite book. */
export function SessionPanelBookSection({
  sessionId,
  dismissOverlay,
  t,
  onOpenCreation,
  onOpenLibrary,
  onOpenSearch,
}: SessionPanelBookSectionProps): ReactNode {
  const snapshot = useWorkbench()
  const model = buildSessionPanelBookModel(snapshot, sessionId)
  if (model === null || sessionId === undefined) return null

  const bookDetail = buildBookDetail(model, t)
  const chapter = model.activeChapter
  const chapterDetail = chapter === null
    ? ''
    : buildChapterDetail(chapter, model.editorStatus, chapter.path === snapshot.activeChapterPath, t)

  const openCreation = () => {
    onOpenCreation(sessionId)
    dismissOverlay?.()
  }

  const openActiveChapter = () => {
    if (chapter !== null) workbenchStore.setActiveChapter(chapter.path)
    onOpenCreation(sessionId)
    dismissOverlay?.()
  }

  const openLibrary = () => {
    onOpenLibrary(sessionId)
    dismissOverlay?.()
  }

  const openSearch = () => {
    if (onOpenSearch !== undefined) onOpenSearch(sessionId)
    else onOpenLibrary(sessionId)
    dismissOverlay?.()
  }

  return (
    <div className={css.root} data-openwrite-session-panel-book="">
      <div data-session-panel-row="" data-openwrite-panel-row="book">
        <button type="button" data-row-part="body" onClick={openCreation}>
          <span data-row-part="icon" aria-hidden="true"><BookOpen size={16} /></span>
          <span data-row-part="lines">
            <span data-row-part="content">{model.title}</span>
            <span data-row-part="detail">{bookDetail}</span>
          </span>
        </button>
      </div>

      {model.progressPct !== null && (
        <div className={css.progressWrap} aria-hidden="true">
          <div className={css.progressTrack}>
            <div className={css.progressFill} style={{ width: `${model.progressPct}%` }} />
          </div>
        </div>
      )}

      {chapter !== null && (
        <div data-session-panel-row="" data-openwrite-panel-row="chapter">
          <button type="button" data-row-part="body" onClick={openActiveChapter}>
            <span data-row-part="icon" aria-hidden="true"><FileText size={16} /></span>
            {chapterDetail !== '' ? (
              <span data-row-part="lines">
                <span data-row-part="content">{chapter.title}</span>
                <span data-row-part="detail">{chapterDetail}</span>
              </span>
            ) : (
              <span data-row-part="content">{chapter.title}</span>
            )}
          </button>
        </div>
      )}

      <div data-session-panel-row="" data-openwrite-panel-row="library">
        <button type="button" data-row-part="body" onClick={openLibrary}>
          <span data-row-part="icon" aria-hidden="true"><Layers size={16} /></span>
          <span data-row-part="content">{t('sessionPanel.openLibrary')}</span>
        </button>
        {model.coreDocCount > 0 && (
          <span data-row-part="trailing" className={css.trailingMeta}>{model.coreDocCount}</span>
        )}
      </div>

      <div data-session-panel-row="" data-openwrite-panel-row="search">
        <button type="button" data-row-part="body" onClick={openSearch}>
          <span data-row-part="icon" aria-hidden="true"><Search size={16} /></span>
          <span data-row-part="content">{t('sessionPanel.openSearch')}</span>
        </button>
      </div>
    </div>
  )
}

export interface SessionPanelBookActionsProps {
  readonly sessionId?: SessionId
  readonly t: (key: StudioPanelKey) => string
}

/** Trailing read-only pill beside the `OpenWrite 作品` section header. */
export function SessionPanelBookActions({ sessionId, t }: SessionPanelBookActionsProps): ReactNode {
  const snapshot = useWorkbench()
  const model = buildSessionPanelBookModel(snapshot, sessionId)
  if (model === null) return null
  const label = model.progressPct !== null
    ? `${model.progressPct}%`
    : interpolate(t('sessionPanel.chaptersCount'), { count: model.chapterCount })
  return <span className={css.sectionBadge} data-openwrite-panel-badge="">{label}</span>
}
