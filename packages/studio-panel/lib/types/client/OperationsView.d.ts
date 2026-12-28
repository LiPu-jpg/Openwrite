import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import { modelMemoryContextKey } from './model-view-memory.ts';
import { type StudioPanelInjected } from './workspace-context.ts';
/**
 * Direct the Operations workbench to its Tasks list before or after switching
 * tabs (e.g. when clicking a task in DSH 0.4.0's native Session Panel).
 */
export declare function selectOperationsTasksMode(context: Parameters<typeof modelMemoryContextKey>[0]): void;
export type OperationsViewProps = ConvViewProps & InjectFace<StudioPanelInjected> & PropsLocale<'studio-panel'>;
/** Background jobs plus the less frequent transfer/maintenance commands. */
export declare function OperationsView(props: OperationsViewProps): import("react").JSX.Element;
