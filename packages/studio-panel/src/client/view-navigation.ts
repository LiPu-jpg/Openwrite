/**
 * Lightweight cross-view navigation and one-shot editor reveal coordination.
 *
 * Keeps tab activation and quote-reveal handoffs decoupled from WorkbenchStore
 * so existing store mocks stay stable while SearchView, ReviewCard, and the
 * 0.4.0 Session Panel can jump authors straight to an exact chapter or quote.
 */

export interface RevealTarget {
  readonly path: string
  readonly quote: string
  readonly line?: number | undefined
}

export type OpenWriteViewId = 'openwrite.creation' | 'openwrite.library' | 'openwrite.tasks'

type TabActivator = (viewId: OpenWriteViewId, tabLabel: string) => void

let pendingReveal: RevealTarget | null = null
const revealListeners = new Set<() => void>()
let hostTabActivator: TabActivator | null = null

/** Register the host conversation-binding target activator (ensures the target tab is mounted before clicking it). */
export function registerTabActivator(activator: TabActivator | null): void {
  hostTabActivator = activator
}

/** Queue a one-shot quote reveal for the manuscript editor when `target.path` is active. */
export function requestRevealTarget(target: RevealTarget): void {
  if (target.path === '' || target.quote.trim() === '') return
  pendingReveal = {
    path: target.path,
    quote: target.quote.trim(),
    line: target.line,
  }
  for (const listener of revealListeners) listener()
}

/** Consume and clear the pending reveal target if it matches `path`. */
export function consumeRevealTarget(path: string): RevealTarget | null {
  if (pendingReveal === null || pendingReveal.path !== path) return null
  const matched = pendingReveal
  pendingReveal = null
  return matched
}

/** Subscribe to newly queued reveal requests (returns unsubscribe). */
export function subscribeRevealTarget(listener: () => void): () => void {
  revealListeners.add(listener)
  return () => { revealListeners.delete(listener) }
}

function clickOverflowMenuItem(tabLabel: string): boolean {
  const items = document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"], [role="menu"] button')
  for (const item of items) {
    const label = item.textContent?.trim() ?? ''
    if (label === tabLabel || label.startsWith(tabLabel)) {
      item.click()
      return true
    }
  }
  return false
}

/**
 * Activate a host conversation tab: ensure the target is mounted via the host
 * binding when registered, then select the visible `[role="tab"]` matching
 * `tabLabel`, or open the mobile `ViewsMoreMenu` overflow popover and pick it.
 */
export function clickConversationTab(tabLabel: string, viewId?: OpenWriteViewId): boolean {
  if (viewId !== undefined && hostTabActivator !== null) {
    hostTabActivator(viewId, tabLabel)
  }
  if (typeof document === 'undefined' || tabLabel === '') return false
  const tabs = document.querySelectorAll<HTMLButtonElement>(
    '[data-conversation-tabs] button[role="tab"], header [role="tablist"] button[role="tab"]',
  )
  for (const tab of tabs) {
    if (tab.textContent?.trim() === tabLabel) {
      if (tab.getAttribute('aria-selected') !== 'true') tab.click()
      return true
    }
  }
  // On narrow/mobile viewports DSH 0.4.0 folds overflowing tabs into ViewsMoreMenu next to `[data-conversation-tabs]`.
  const tabRow = document.querySelector('[data-conversation-tabs]')?.parentElement
  const moreBtn = tabRow?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]') ?? null
  if (moreBtn !== null) {
    if (moreBtn.getAttribute('aria-expanded') !== 'true') moreBtn.click()
    if (clickOverflowMenuItem(tabLabel)) return true
    const schedule = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (cb: () => void) => { setTimeout(cb, 0) }
    schedule(() => {
      if (!clickOverflowMenuItem(tabLabel)) {
        setTimeout(() => { clickOverflowMenuItem(tabLabel) }, 60)
      }
    })
    return true
  }
  return false
}
