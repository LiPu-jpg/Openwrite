import type { ReactNode } from 'react';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { StudioPanelKey } from './locales.ts';
import { type ChapterSummary, type EditorStatus, type WorkbenchSnapshot } from './WorkbenchStore.ts';
/** Stable section id shared across `conversation.session.panel.section` and `.actions`. */
export declare const OPENWRITE_BOOK_SECTION_ID = "openwrite-book";
export interface SessionPanelBookModel {
    readonly title: string;
    readonly chapterCount: number;
    readonly bookUnits: number;
    readonly bookTarget: number;
    readonly progressPct: number | null;
    readonly activeChapter: ChapterSummary | null;
    readonly editorStatus: EditorStatus;
    readonly coreDocCount: number;
}
/**
 * Derive the Session Panel book summary for `sessionId` from `workbenchStore`.
 * Returns `null` when the store is unbound, bound to a different session,
 * uninitialized, or has not yet loaded any project identity.
 */
export declare function buildSessionPanelBookModel(snapshot: Pick<WorkbenchSnapshot, 'context' | 'workspaceError' | 'projectTitle' | 'chapters' | 'activeChapterPath' | 'writingProgress' | 'editorStatus' | 'workspace'>, sessionId: SessionId | string | undefined): SessionPanelBookModel | null;
export interface SessionPanelBookSectionProps {
    readonly sessionId?: SessionId;
    readonly dismissOverlay?: () => void;
    readonly t: (key: StudioPanelKey) => string;
    readonly onOpenCreation: (sessionId: SessionId) => void;
    readonly onOpenLibrary: (sessionId: SessionId) => void;
    readonly onOpenSearch?: (sessionId: SessionId) => void;
}
/** Custom `conversation.session.panel.section` for an active OpenWrite book. */
export declare function SessionPanelBookSection({ sessionId, dismissOverlay, t, onOpenCreation, onOpenLibrary, onOpenSearch, }: SessionPanelBookSectionProps): ReactNode;
export interface SessionPanelBookActionsProps {
    readonly sessionId?: SessionId;
    readonly t: (key: StudioPanelKey) => string;
}
/** Trailing read-only pill beside the `OpenWrite 作品` section header. */
export declare function SessionPanelBookActions({ sessionId, t }: SessionPanelBookActionsProps): ReactNode;
