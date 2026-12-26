import { type SearchBackend, type SearchMode } from "./api.ts";
/** Props the session-scoped seat supplies plus localized copy. */
interface Props {
    sessionId: string;
    /** Copy for one mode: the row name and the one-line explanation. */
    labels?: Record<SearchMode, string>;
    descriptions?: Record<SearchMode, string>;
    /** Heading inside the menu. */
    menuLabel?: string;
    backendLabel: string;
    backends: Record<SearchBackend, {
        label: string;
        description: string;
        short: string;
    }>;
    /** Shown instead of a mode name when no search provider is usable. */
    unavailableLabel?: string;
}
export declare function SearchModeButton({ sessionId, labels, descriptions, menuLabel, backendLabel, backends, unavailableLabel, }: Props): import("react").JSX.Element;
export {};
