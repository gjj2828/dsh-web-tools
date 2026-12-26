/**
 * Optional DSH pi-ai bridge. The public model list omits the wire protocol,
 * and the adapter does not forward GenerateOptions.onPayload. Check the live
 * adapter structurally so installations without pi-ai keep working.
 */
import type { WebToolsContext } from "./context-types.ts";
import { type AlphaTarget } from "./alpha-search.ts";
import { type SearchModeRuntime } from "./search-mode-runtime.ts";
export interface ModelSelection {
    provider: string;
    model: string;
}
export declare function createResponsesSearch(ctx: WebToolsContext, runtime: SearchModeRuntime, enabled: () => boolean): {
    supports: (sessionId: string) => boolean;
    hasRoute: (provider?: string) => boolean;
    alphaTarget: (selection?: ModelSelection) => AlphaTarget | undefined;
    currentAlpha: (llmProvider?: string) => {
        sessionId: string;
        target: AlphaTarget;
    } | undefined;
    prepare: (selection?: ModelSelection) => boolean;
    dispose(): void;
};
