import { type TransportFn } from "./providers/custom-compatible.ts";
import type { Source } from "./providers/types.ts";
export interface AlphaAuth {
    apiKey?: string;
    headers?: Record<string, string>;
    baseUrl?: string;
}
/** Captured per step, with credentials resolved lazily and only on the host. */
export interface AlphaTarget {
    provider: string;
    model: string;
    baseUrl: string;
    auth(signal?: AbortSignal): Promise<AlphaAuth>;
}
export declare function mergeAlphaHeaders(...sources: (Record<string, string> | undefined)[]): Record<string, string>;
export declare function parseAlphaResult(value: unknown, maxResults?: number): {
    sources: Source[];
    truncated: boolean;
    content?: string | undefined;
};
export declare function alphaSearch(target: AlphaTarget, sessionId: string, request: {
    query: string;
    maxResults?: number;
}, transport: TransportFn, signal?: AbortSignal): Promise<{
    sources: Source[];
    truncated: boolean;
    content?: string | undefined;
}>;
