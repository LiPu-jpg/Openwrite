import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { StudioApiInjected } from './api.ts';
import { type WorkbenchContext } from './WorkbenchStore.ts';
export type LibraryMode = 'assets' | 'outline' | 'graph' | 'research' | 'search';
/**
 * Request that `LibraryView` open directly on `mode` (e.g. `search` or `assets`)
 * when navigated from the 0.4.0 Session Panel or another external shortcut.
 */
export declare function selectLibraryMode(context: WorkbenchContext | null, mode: LibraryMode): void;
export type LibraryViewProps = ConvViewProps & InjectFace<StudioApiInjected> & PropsLocale<'studio-panel'>;
/** One native library shell over canon, outline, continuity, research and search. */
export declare function LibraryView(props: LibraryViewProps): import("react").JSX.Element;
