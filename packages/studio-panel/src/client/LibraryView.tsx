import { useCallback, useEffect, useState } from 'react'
import { BookMarked, Boxes, FlaskConical, Network, Search } from 'lucide-react'
import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { StudioApiInjected } from './api.ts'
import { AssetsView } from './AssetsView.tsx'
import { DiscardDraftDialog } from './DiscardDraftDialog.tsx'
import { GraphView } from './GraphView.tsx'
import { OutlineView } from './OutlineView.tsx'
import { ResearchView } from './ResearchView.tsx'
import { SearchView } from './SearchView.tsx'
import { useWorkbench, type WorkbenchContext } from './WorkbenchStore.ts'
import { useBindStudioContext } from './workspace-context.ts'
import css from './Workbench.module.css'

export type LibraryMode = 'assets' | 'outline' | 'graph' | 'research' | 'search'

const LIBRARY_MODE_EVENT = 'openwrite:library-mode'
let pendingLibraryMode: { contextRoot: string; mode: LibraryMode } | null = null

/**
 * Request that `LibraryView` open directly on `mode` (e.g. `search` or `assets`)
 * when navigated from the 0.4.0 Session Panel or another external shortcut.
 */
export function selectLibraryMode(context: WorkbenchContext | null, mode: LibraryMode): void {
  pendingLibraryMode = { contextRoot: context?.root ?? '', mode }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent<LibraryMode>(LIBRARY_MODE_EVENT, { detail: mode }))
  }
}

export type LibraryViewProps = ConvViewProps & InjectFace<StudioApiInjected> & PropsLocale<'studio-panel'>

/** One native library shell over canon, outline, continuity, research and search. */
export function LibraryView(props: LibraryViewProps) {
  const workbench = useWorkbench()
  const [mode, setMode] = useState<LibraryMode>(() => {
    const initial = pendingLibraryMode
    if (initial !== null && (initial.contextRoot === '' || initial.contextRoot === (workbench.context?.root ?? ''))) {
      pendingLibraryMode = null
      return initial.mode
    }
    return 'assets'
  })
  const [pendingMode, setPendingMode] = useState<{ mode: LibraryMode; contextEpoch: number } | null>(null)
  const [assetDraft, setAssetDraft] = useState({ contextEpoch: -1, dirty: false, busy: false, discard: () => {} })
  const onAssetDraftStateChange = useCallback((state: { dirty: boolean; busy: boolean; discard: () => void }) => {
    setAssetDraft({ contextEpoch: workbench.contextEpoch, ...state })
  }, [workbench.contextEpoch])
  const currentDraft = assetDraft.contextEpoch === workbench.contextEpoch && mode === 'assets' ? assetDraft : null
  // A context switch unmounts the discard dialog (its epoch guard below); clear
  // the pending intent too, or it outlives the dialog and the click is lost.
  useEffect(() => { setPendingMode(null) }, [workbench.contextEpoch])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onRequestMode = (event: Event) => {
      const next = (event as CustomEvent<LibraryMode>).detail
      if (next === 'assets' || next === 'outline' || next === 'graph' || next === 'research' || next === 'search') {
        pendingLibraryMode = null
        setMode(next)
      }
    }
    window.addEventListener(LIBRARY_MODE_EVENT, onRequestMode)
    return () => window.removeEventListener(LIBRARY_MODE_EVENT, onRequestMode)
  }, [])
  useBindStudioContext({ sessionId: props.sessionId, useWorkspaces: props.useWorkspaces })
  const items = [
    { id: 'assets' as const, icon: Boxes, label: props.t('view.assets') },
    { id: 'outline' as const, icon: BookMarked, label: props.t('view.outline') },
    { id: 'graph' as const, icon: Network, label: props.t('view.graph') },
    { id: 'research' as const, icon: FlaskConical, label: props.t('view.research') },
    { id: 'search' as const, icon: Search, label: props.t('view.search') },
  ]
  return (
    // The host opts into its floating composer when the mounted view carries
    // `data-conversation-composer-overlay` (its trajectory view does the same).
    // Without it the host reserves the composer's band out of the content area,
    // and the workbench stops short of the viewport bottom with a bare strip
    // of page background under the composer — a flat white slab, not a
    // composer floating over the workbench.
    //
    // `data-openwrite-workspace` is our own marker: while it is mounted the
    // host's composer seat is hidden (see workspace-chrome.ts), because a
    // centered composer card would cover the workbench's own content.
    <div className={css.workspaceRoot} data-openwrite-workspace="" data-conversation-composer-overlay="">
      <nav className={css.workspaceNav} aria-label={props.t('view.library')}>
        {items.map(item => <button key={item.id} type="button" data-active={mode === item.id} aria-current={mode === item.id ? 'page' : undefined}
          disabled={currentDraft?.busy === true && mode !== item.id} onClick={() => {
            if (mode === item.id || currentDraft?.busy) return
            if (currentDraft?.dirty) {
              setPendingMode({ mode: item.id, contextEpoch: workbench.contextEpoch })
              return
            }
            currentDraft?.discard()
            setMode(item.id)
          }}>
          <item.icon size={16} /><span>{item.label}</span>
        </button>)}
      </nav>
      <section className={css.workspaceContent}>
        {mode === 'assets' && <AssetsView key={workbench.contextEpoch} {...props} refreshEpoch={workbench.epochs.assets} draftContext={workbench.context ?? undefined} onDraftStateChange={onAssetDraftStateChange} />}
        {mode === 'outline' && <OutlineView key={workbench.epochs.outline} {...props} />}
        {mode === 'graph' && <GraphView key={workbench.epochs.graph} {...props} />}
        {mode === 'research' && <ResearchView key={workbench.epochs.research} {...props} />}
        {mode === 'search' && <SearchView key={workbench.epochs.workspace} {...props} />}
      </section>
      {pendingMode !== null && pendingMode.contextEpoch === workbench.contextEpoch && <DiscardDraftDialog t={props.t}
        onKeep={() => { setPendingMode(null) }}
        onDiscard={() => {
          if (currentDraft?.busy) return
          currentDraft?.discard()
          setMode(pendingMode.mode)
          setPendingMode(null)
        }} />}
    </div>
  )
}
