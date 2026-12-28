/**
 * DeepSeek Harness 0.4.0 native Session Panel & Settings Icon adapters.
 *
 * Bridges OpenWrite's background writing/review/benchmark tasks from
 * `workbenchStore` into DSH 0.4.0's `sessionPanelActivities` middleware so live
 * tasks surface directly in the host Session Island and Session Panel with
 * one-click navigation and two-press native cancellation — while staying
 * completely silent on non-OpenWrite sessions and older 0.1–0.3 hosts.
 */
import { type ReactNode } from 'react';
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { StudioPanelKey } from './locales.ts';
import { workbenchStore, type WorkbenchSnapshot } from './WorkbenchStore.ts';
/** Stable activity id shared with `conversation.session.panel.activity.icon`. */
export declare const OPENWRITE_ACTIVITY_ID = "openwrite-tasks";
export type SessionPanelActivityItemStatus = 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive';
export type SessionPanelActivityItemAction = {
    readonly kind: 'expand';
} | {
    readonly kind: 'goto';
    readonly onClick: () => void;
};
export interface SessionPanelActivityItemUsage {
    readonly tokens?: number | undefined;
    readonly durationMs?: number | undefined;
}
export interface SessionPanelActivityItemDetails {
    readonly title?: string | null | undefined;
    readonly statusText?: string | undefined;
    readonly description?: readonly string[] | undefined;
    readonly usage?: SessionPanelActivityItemUsage | undefined;
}
export interface SessionPanelActivityItem {
    readonly id: string;
    readonly status: SessionPanelActivityItemStatus;
    readonly text: string;
    readonly time?: number | string | null | undefined;
    readonly action?: SessionPanelActivityItemAction | undefined;
    readonly onStop?: (() => Promise<boolean> | Promise<void> | boolean | void) | undefined;
    readonly details?: SessionPanelActivityItemDetails | undefined;
    readonly weight?: number | undefined;
}
export interface SessionPanelObservable<T> {
    readonly getSnapshot: () => T;
    readonly subscribe: (listener: () => void) => () => void;
}
export interface SessionPanelActivity {
    readonly id: string;
    readonly title: () => string;
    readonly order?: number | undefined;
    readonly uncounted?: boolean | undefined;
    readonly showOnIsland?: boolean | undefined;
    readonly observe: (sessionId: SessionId) => SessionPanelObservable<readonly SessionPanelActivityItem[]>;
}
export interface SessionPanelActivitiesService {
    register(activity: SessionPanelActivity): () => void;
}
export interface BuildSessionActivitiesOptions {
    readonly sessionId: SessionId;
    readonly t: (key: StudioPanelKey) => string;
    readonly getGotoAction?: (taskId: string) => SessionPanelActivityItemAction;
    readonly getStopHandler?: (taskId: string) => () => Promise<boolean>;
}
/**
 * Project the bound OpenWrite workbench's tasks into DeepSeek-native Session
 * Panel activity items for `sessionId`. Returns an empty list whenever
 * `snapshot.context` does not belong to `sessionId`.
 */
export declare function buildOpenWriteSessionActivities(snapshot: Pick<WorkbenchSnapshot, 'context' | 'tasks'>, options: BuildSessionActivitiesOptions): readonly SessionPanelActivityItem[];
export interface CreateOpenWriteSessionActivityOptions {
    readonly t: (key: StudioPanelKey) => string;
    readonly sessionsList: {
        getSnapshot(): SessionListState;
        subscribe(listener: () => void): () => void;
    };
    readonly getLocaleRevision: () => number;
    readonly subscribeLocale: (listener: () => void) => () => void;
    readonly onOpenTasks: (sessionId: SessionId) => void;
    readonly onCancelTask: (taskId: string) => Promise<boolean>;
    readonly store?: Pick<typeof workbenchStore, 'getSnapshot' | 'subscribe'>;
}
/**
 * Create the `SessionPanelActivity` registration for OpenWrite tasks.
 *
 * Subscribes to `workbenchStore` only while `sessionId` is an active OpenWrite
 * writing session, so switching to standard/non-OpenWrite sessions never keeps
 * Studio polling alive in the background.
 */
export declare function createOpenWriteSessionActivity(options: CreateOpenWriteSessionActivityOptions): SessionPanelActivity;
/** 16px monochrome OpenWrite glyph for the DSH 0.4.0 Session Island. */
export declare function OpenWriteActivityIcon(): ReactNode;
/** 16px monochrome OpenWrite glyph for DSH 0.4.0's `settings.section.icon` slot. */
export declare function OpenWriteSettingsIcon({ size, active }: {
    size?: number;
    active?: boolean;
}): ReactNode;
