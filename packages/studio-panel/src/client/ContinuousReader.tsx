import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownText } from './MarkdownText.tsx'
import type { StudioApiInjected } from './api.ts'
import { countWritingUnits, parseReadingPacket } from './dto.ts'
import type { ChapterSummary } from './WorkbenchStore.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './Workbench.module.css'

/** Above this chapter count, load a bounded window around the active chapter to keep 500k+ novels snappy. */
const WINDOWED_THRESHOLD = 25
const INITIAL_BEFORE = 5
const INITIAL_AFTER = 10
const STEP_CHAPTERS = 15

interface ReaderDocument {
  occurrence: number
  chapter: ChapterSummary
  path: string
  documentId: string
  revision: string
  content: string
  error: string
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function parseLegacyDocument(value: unknown, chapter: ChapterSummary, occurrence: number): ReaderDocument {
  const outer = record(value)
  const item = Object.keys(record(outer['data'])).length > 0 ? record(outer['data']) : outer
  const returnedPath = typeof item['path'] === 'string' ? item['path'] : ''
  if (returnedPath !== chapter.path) {
    return {
      occurrence, chapter, path: chapter.path, documentId: chapter.documentId || '',
      revision: '', content: '', error: 'DOCUMENT_RESPONSE_MISMATCH',
    }
  }
  return {
    occurrence,
    chapter,
    path: returnedPath,
    documentId: typeof item['document_id'] === 'string' ? item['document_id'] : chapter.documentId || '',
    revision: typeof item['revision'] === 'string' ? item['revision'] : '',
    content: typeof item['content'] === 'string' ? item['content'] : '',
    error: '',
  }
}

function mergeDocuments(existing: readonly ReaderDocument[], incoming: readonly ReaderDocument[]): ReaderDocument[] {
  const byOcc = new Map<number, ReaderDocument>()
  for (const doc of existing) byOcc.set(doc.occurrence, doc)
  for (const doc of incoming) byOcc.set(doc.occurrence, doc)
  return [...byOcc.values()].sort((left, right) => left.occurrence - right.occurrence)
}

export interface ContinuousReaderProps extends PropsLocale<'studio-panel'> {
  chapters: readonly ChapterSummary[]
  activePath: string
  activeOccurrenceId: string
  readingOrderRevision: string
  fetchStudioApi: StudioApiInjected['fetchStudioApi']
  onOpenChapter: (path: string, occurrenceId: string) => void
}

/** Read-only, revision-labelled manuscript view over immutable reading occurrences. */
export function ContinuousReader({
  chapters, activePath, activeOccurrenceId, readingOrderRevision, fetchStudioApi, onOpenChapter, t,
}: ContinuousReaderProps) {
  const [documents, setDocuments] = useState<ReaderDocument[]>([])
  const [state, setState] = useState<'loading' | 'ready'>('loading')
  const [loadingMore, setLoadingMore] = useState<'previous' | 'next' | null>(null)
  const [loadError, setLoadError] = useState('')
  const [reload, setReload] = useState(0)
  const [fetchAnchor, setFetchAnchor] = useState<number | null>(null)
  const [selectedJump, setSelectedJump] = useState<number | null>(null)
  const scrolledInitialRef = useRef(false)
  const readerRef = useRef<HTMLElement>(null)
  const chaptersRef = useRef(chapters)
  chaptersRef.current = chapters
  const chaptersSignature = JSON.stringify(chapters.map(chapter => [
    chapter.occurrenceId, chapter.documentId, chapter.path, chapter.revision, chapter.status,
  ]))
  const activeOccurrence = useMemo(() => chapters.findIndex(chapter =>
    activeOccurrenceId !== '' ? chapter.occurrenceId === activeOccurrenceId : chapter.path === activePath),
  [activeOccurrenceId, activePath, chapters])
  const effectiveFetchAnchor = fetchAnchor !== null && fetchAnchor >= 0 && fetchAnchor < chapters.length
    ? fetchAnchor
    : activeOccurrence
  const effectiveSelectedJump = selectedJump !== null && selectedJump >= 0 && selectedJump < chapters.length
    ? selectedJump
    : effectiveFetchAnchor
  const isWindowed = chapters.length > WINDOWED_THRESHOLD
  const canonical = chapters.length > 0 && readingOrderRevision !== '' &&
    chapters.every(chapter => chapter.occurrenceId !== '' && chapter.documentId !== '')

  const fetchCanonicalWindow = useCallback(async (
    anchorOccurrenceId: string,
    before: number,
    after: number,
  ): Promise<ReaderDocument[]> => {
    const list = chaptersRef.current
    const byOccurrence = new Map(list.map((chapter, index) => [chapter.occurrenceId, { chapter, index }]))
    const packet = parseReadingPacket(await fetchStudioApi(
      `/reading-packet?document_id=${encodeURIComponent(anchorOccurrenceId)}&before=${String(before)}&after=${String(after)}`,
    ))
    if (packet.schema_version !== 'openwrite.reading-packet.v1' || packet.revision !== readingOrderRevision ||
      packet.anchor_occurrence_id !== anchorOccurrenceId) throw new Error('READING_ORDER_CONFLICT')
    const out: ReaderDocument[] = []
    for (const document of packet.documents) {
      if (document.status === 'missing') continue
      const expected = byOccurrence.get(document.occurrence_id)
      if (expected === undefined || expected.chapter.documentId !== document.document_id ||
        expected.chapter.path !== document.path) throw new Error('READING_PACKET_IDENTITY_MISMATCH')
      out.push({
        occurrence: expected.index, chapter: expected.chapter, path: document.path,
        documentId: document.document_id, revision: document.revision,
        content: document.content, error: document.status === 'present' || document.status === 'orphan' ? '' : document.status,
      })
    }
    return out
  }, [fetchStudioApi, readingOrderRevision])

  const fetchLegacyRange = useCallback(async (start: number, endExclusive: number): Promise<ReaderDocument[]> => {
    const list = chaptersRef.current
    const out: ReaderDocument[] = []
    for (let occurrence = start; occurrence < endExclusive; occurrence += 1) {
      const chapter = list[occurrence]
      if (chapter === undefined) continue
      try {
        out.push(parseLegacyDocument(await fetchStudioApi(`/document?path=${encodeURIComponent(chapter.path)}`), chapter, occurrence))
      } catch (cause: unknown) {
        out.push({
          occurrence, chapter, path: chapter.path, documentId: chapter.documentId || '',
          revision: '', content: '', error: cause instanceof Error ? cause.message : String(cause),
        })
      }
    }
    return out
  }, [fetchStudioApi])

  useEffect(() => {
    let cancelled = false
    setState('loading')
    setLoadError('')
    setLoadingMore(null)
    scrolledInitialRef.current = false
    // Hoisted so the catch below can keep whatever was fetched before a failure.
    const loaded: ReaderDocument[] = []
    void (async () => {
      const list = chaptersRef.current
      if (list.length === 0) {
        if (!cancelled) { setDocuments([]); setState('ready') }
        return
      }
      if (isWindowed) {
        const anchorIndex = effectiveFetchAnchor >= 0 ? effectiveFetchAnchor : 0
        if (canonical) {
          const anchorId = list[anchorIndex]?.occurrenceId ?? ''
          if (anchorId !== '') {
            loaded.push(...await fetchCanonicalWindow(anchorId, INITIAL_BEFORE, INITIAL_AFTER))
          }
        } else {
          const start = Math.max(0, anchorIndex - INITIAL_BEFORE)
          const end = Math.min(list.length, anchorIndex + INITIAL_AFTER + 1)
          loaded.push(...await fetchLegacyRange(start, end))
        }
      } else if (canonical) {
        const byOccurrence = new Map(list.map((chapter, index) => [chapter.occurrenceId, { chapter, index }]))
        let anchor = list[0]?.occurrenceId ?? ''
        const visited = new Set<string>()
        while (anchor !== '') {
          if (visited.has(anchor)) throw new Error('READING_PACKET_LOOP')
          visited.add(anchor)
          const packet = parseReadingPacket(await fetchStudioApi(
            `/reading-packet?document_id=${encodeURIComponent(anchor)}&before=0&after=20`,
          ))
          if (packet.schema_version !== 'openwrite.reading-packet.v1' || packet.revision !== readingOrderRevision ||
            packet.anchor_occurrence_id !== anchor) throw new Error('READING_ORDER_CONFLICT')
          for (const document of packet.documents) {
            if (document.status === 'missing') continue
            const expected = byOccurrence.get(document.occurrence_id)
            if (expected === undefined || expected.chapter.documentId !== document.document_id ||
              expected.chapter.path !== document.path) throw new Error('READING_PACKET_IDENTITY_MISMATCH')
            loaded.push({
              occurrence: expected.index, chapter: expected.chapter, path: document.path,
              documentId: document.document_id, revision: document.revision,
              content: document.content, error: document.status === 'present' || document.status === 'orphan' ? '' : document.status,
            })
          }
          if (cancelled) return
          if (!packet.has_next) break
          anchor = packet.documents.at(-1)?.next_occurrence_id ?? ''
          if (anchor === '') throw new Error('READING_PACKET_TRUNCATED')
        }
      } else {
        // Compatibility path for Workspaces that do not expose stable
        // occurrence identities yet. Every list item remains visible.
        for (const [occurrence, chapter] of list.entries()) {
          let item: ReaderDocument
          try {
            item = parseLegacyDocument(await fetchStudioApi(`/document?path=${encodeURIComponent(chapter.path)}`), chapter, occurrence)
          } catch (cause: unknown) {
            item = {
              occurrence, chapter, path: chapter.path, documentId: chapter.documentId || '',
              revision: '', content: '', error: cause instanceof Error ? cause.message : String(cause),
            }
          }
          if (cancelled) return
          loaded.push(item)
        }
      }
      if (!cancelled) {
        setDocuments(loaded.sort((left, right) => left.occurrence - right.occurrence))
        setState('ready')
      }
    })().catch((cause: unknown) => {
      if (cancelled) return
      // Keep whatever was already fetched: a failure part-way through used to
      // discard all of it, so one unreadable chapter of twenty hid all twenty.
      // The per-chapter error is reported alongside the chapters that did load.
      setLoadError(cause instanceof Error ? cause.message : String(cause))
      if (loaded.length > 0) {
        setDocuments(loaded.sort((left, right) => left.occurrence - right.occurrence))
      }
      setState('ready')
    })
    return () => { cancelled = true }
  }, [canonical, chaptersSignature, effectiveFetchAnchor, fetchCanonicalWindow, fetchLegacyRange, fetchStudioApi, isWindowed, readingOrderRevision, reload])

  const scrollChapterIntoReader = useCallback((index: number): boolean => {
    const container = readerRef.current
    const target = document.getElementById(`reader-chapter-${String(index)}`)
    if (target === null) return false
    if (container !== null && container.scrollHeight > container.clientHeight) {
      const containerRect = container.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      const nextTop = Math.max(0, container.scrollTop + targetRect.top - containerRect.top - 78)
      if (typeof container.scrollTo === 'function') container.scrollTo({ top: nextTop, behavior: 'instant' as ScrollBehavior })
      else container.scrollTop = nextTop
    }
    return true
  }, [])

  // On long windowed books, scroll the active/jumped chapter card into view inside
  // the reader pane itself without scrolling DSH's outer host viewport.
  useEffect(() => {
    if (!isWindowed || state !== 'ready' || scrolledInitialRef.current || effectiveSelectedJump < 0) return
    const raf = window.requestAnimationFrame(() => {
      if (scrollChapterIntoReader(effectiveSelectedJump)) {
        scrolledInitialRef.current = true
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [documents.length, effectiveSelectedJump, isWindowed, scrollChapterIntoReader, state])

  const jumpToChapter = (index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= chapters.length) return
    setSelectedJump(index)
    if (document.getElementById(`reader-chapter-${String(index)}`) !== null) {
      scrollChapterIntoReader(index)
      return
    }
    scrolledInitialRef.current = false
    setFetchAnchor(index)
  }

  const firstLoaded = documents[0]?.occurrence ?? -1
  const lastLoaded = documents.at(-1)?.occurrence ?? -1
  const remainingBefore = isWindowed && firstLoaded > 0 ? firstLoaded : 0
  const remainingAfter = isWindowed && lastLoaded >= 0 && lastLoaded < chapters.length - 1
    ? chapters.length - 1 - lastLoaded
    : 0

  const loadEdge = async (direction: 'previous' | 'next') => {
    if (loadingMore !== null || state !== 'ready') return
    setLoadingMore(direction)
    setLoadError('')
    try {
      const list = chaptersRef.current
      let fetched: ReaderDocument[] = []
      if (direction === 'previous' && firstLoaded > 0) {
        const targetEnd = firstLoaded
        const targetStart = Math.max(0, targetEnd - STEP_CHAPTERS)
        if (canonical) {
          const anchor = list[targetEnd - 1]?.occurrenceId ?? ''
          if (anchor !== '') fetched = await fetchCanonicalWindow(anchor, Math.max(0, targetEnd - 1 - targetStart), 0)
        } else {
          fetched = await fetchLegacyRange(targetStart, targetEnd)
        }
      } else if (direction === 'next' && lastLoaded >= 0 && lastLoaded < list.length - 1) {
        const targetStart = lastLoaded + 1
        const targetEnd = Math.min(list.length, targetStart + STEP_CHAPTERS)
        if (canonical) {
          const anchor = list[targetStart]?.occurrenceId ?? ''
          if (anchor !== '') fetched = await fetchCanonicalWindow(anchor, 0, Math.max(0, targetEnd - 1 - targetStart))
        } else {
          fetched = await fetchLegacyRange(targetStart, targetEnd)
        }
      }
      if (fetched.length > 0) {
        setDocuments(previous => mergeDocuments(previous, fetched))
      }
    } catch (cause: unknown) {
      setLoadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoadingMore(null)
    }
  }

  const totalWords = useMemo(
    () => documents.reduce((sum, item) => sum + countWritingUnits(item.content), 0),
    [documents],
  )
  const summaryPrefix = documents.length === 0
    ? ''
    : isWindowed
      ? `${t('creation.reader.windowSummary')
        .replace('{start}', String(firstLoaded + 1))
        .replace('{end}', String(lastLoaded + 1))
        .replace('{total}', String(chapters.length))
        .replace('{words}', totalWords.toLocaleString())} · `
      : `${t('creation.reader.summary')
        .replace('{chapters}', String(documents.length))
        .replace('{words}', totalWords.toLocaleString())} · `

  return <section ref={readerRef} className={css.continuousReader} aria-label={t('creation.reader.title')}>
    <header className={css.readerHeader}>
      <div>
        <strong>{t('creation.reader.title')}</strong>
        <span>{summaryPrefix}{t('creation.reader.readOnly')}</span>
      </div>
      <div className={css.readerHeaderActions}>
        {chapters.length > 1 && (
          <select className={css.readerJumpSelect} aria-label={t('creation.reader.jumpChapter')}
            value={effectiveSelectedJump >= 0 ? String(effectiveSelectedJump) : '0'}
            disabled={state === 'loading' || loadingMore !== null}
            onChange={event => jumpToChapter(Number(event.target.value))}>
            {chapters.map((chapter, index) => (
              <option key={chapter.occurrenceId || `${String(index)}:${chapter.path}`} value={String(index)}>
                {String(index + 1).padStart(2, '0')} · {chapter.title}
              </option>
            ))}
          </select>
        )}
        <button type="button" disabled={state === 'loading' || loadingMore !== null} onClick={() => setReload(value => value + 1)}>
          {t('creation.reader.refresh')}
        </button>
      </div>
    </header>
    {state === 'loading' && <div className={css.centerNotice} role="status">{t('creation.reader.loading')}</div>}
    {loadError !== '' && <div className={css.readerError} role="alert">{loadError}</div>}
    {state === 'ready' && loadError === '' && documents.length === 0 && <div className={css.centerNotice}>{t('creation.empty')}</div>}
    {remainingBefore > 0 && (
      <div className={css.readerWindowBar}>
        <button type="button" className={css.readerWindowButton} disabled={loadingMore !== null}
          onClick={() => { void loadEdge('previous') }}>
          {loadingMore === 'previous'
            ? t('creation.reader.loadingMore')
            : t('creation.reader.loadPrevious').replace('{count}', String(remainingBefore))}
        </button>
      </div>
    )}
    {documents.map(item => {
      const chapterWords = countWritingUnits(item.content)
      return <article key={item.chapter.occurrenceId || `${String(item.occurrence)}:${item.path}`}
        id={`reader-chapter-${String(item.occurrence)}`} className={css.readerChapter} data-active={item.occurrence === activeOccurrence}>
        <header>
          <div>
            <span>{String(item.occurrence + 1).padStart(2, '0')}</span>
            <strong>{chapters[item.occurrence]?.title ?? item.chapter.title}</strong>
            {chapterWords > 0 && (
              <span className={css.readerChapterWords}>
                {t('creation.editor.wordCount').replace('{words}', chapterWords.toLocaleString())}
              </span>
            )}
          </div>
          <button type="button" onClick={() => onOpenChapter(item.path, item.chapter.occurrenceId)}>{t('creation.reader.openEditor')}</button>
        </header>
        <details className={css.readerMetaDisclosure}>
          <summary>{t('creation.reader.details')}</summary>
          <dl>
            <div><dt>{t('creation.reader.path')}</dt><dd><code>{item.path}</code></dd></div>
            {item.documentId !== '' && <div><dt>{t('creation.reader.documentId')}</dt><dd><code>{item.documentId}</code></dd></div>}
            <div><dt>{t('creation.reader.revision')}</dt><dd><code>{item.revision || t('creation.reader.revisionUnavailable')}</code></dd></div>
          </dl>
        </details>
        {item.error !== ''
          ? <div className={css.readerError}>{item.error}</div>
          : <div className={css.readerContent}><MarkdownText text={item.content} /></div>}
      </article>
    })}
    {remainingAfter > 0 && (
      <div className={css.readerWindowBar}>
        <button type="button" className={css.readerWindowButton} disabled={loadingMore !== null}
          onClick={() => { void loadEdge('next') }}>
          {loadingMore === 'next'
            ? t('creation.reader.loadingMore')
            : t('creation.reader.loadNext').replace('{count}', String(remainingAfter))}
        </button>
      </div>
    )}
  </section>
}
