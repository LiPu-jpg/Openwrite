/**
 * Lightweight cross-view navigation and one-shot editor reveal coordination.
 *
 * Keeps tab activation and quote-reveal handoffs decoupled from WorkbenchStore
 * so existing store mocks stay stable while SearchView, ReviewCard, and the
 * 0.4.0 Session Panel can jump authors straight to an exact chapter or quote.
 */
export interface RevealTarget {
    readonly path: string;
    readonly quote: string;
    readonly line?: number | undefined;
}
export type OpenWriteViewId = 'openwrite.creation' | 'openwrite.library' | 'openwrite.tasks';
type TabActivator = (viewId: OpenWriteViewId, tabLabel: string) => void;
/** Register the host conversation-binding target activator (ensures the target tab is mounted before clicking it). */
export declare function registerTabActivator(activator: TabActivator | null): void;
/** Queue a one-shot quote reveal for the manuscript editor when `target.path` is active. */
export declare function requestRevealTarget(target: RevealTarget): void;
/** Consume and clear the pending reveal target if it matches `path`. */
export declare function consumeRevealTarget(path: string): RevealTarget | null;
/** Subscribe to newly queued reveal requests (returns unsubscribe). */
export declare function subscribeRevealTarget(listener: () => void): () => void;
/**
 * Activate a host conversation tab: ensure the target is mounted via the host
 * binding when registered, then select the visible `[role="tab"]` matching
 * `tabLabel`, or open the mobile `ViewsMoreMenu` overflow popover and pick it.
 */
export declare function clickConversationTab(tabLabel: string, viewId?: OpenWriteViewId): boolean;
export {};
