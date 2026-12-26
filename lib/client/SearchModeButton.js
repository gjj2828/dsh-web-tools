import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * dsh-web-tools — web-search mode selector mounted in `conversation.input.left`.
 *
 * One compact trigger plus a popover menu (the composer tool-picker pattern),
 * not three differently-shaped buttons. The mode lives in the HOST (single
 * source of truth, shared with the `/search` command); this control is a thin
 * read/write over `/web-tools/api/search-mode`.
 *
 * It revalidates against the Host so a change made elsewhere (slash command,
 * another tab) shows up here:
 *  - on mount / session change
 *  - every ~1s while the page is visible (paused when hidden)
 *  - immediately on window focus / visibility restore
 *  - never while an optimistic write is in flight (don't yank the UI back)
 *  - never overlapping the previous request (inFlight guard)
 *  - on a failed GET keep the last known state — a network error is NOT "auto"
 *
 * Picking a mode writes once and only updates the label: no toast, no extra
 * confirmation, and `onMouseDown` on the trigger keeps the composer caret.
 * @module
 */
import { useEffect, useRef, useState } from "react";
import { GlobeIcon, WifiOffIcon, EarthIcon, ChevronDownIcon, CheckIcon } from "./lucide-icons.js";
import { api } from "./api.js";
import { searchModeCss, adoptSearchModeStyles } from "./SearchModeButton.css.js";
/** The three modes in menu order: default, forced, disabled. */
const MODES = ["auto", "required", "off"];
/** Revalidation cadence while the page is visible. */
const REVALIDATE_MS = 1000;
const DEFAULT_LABELS = {
    auto: "智能联网",
    required: "始终联网",
    off: "关闭联网",
};
const DEFAULT_DESCRIPTIONS = {
    auto: "根据问题需要自动决定是否搜索",
    required: "每轮对话至少进行一次联网查询",
    off: "不使用联网搜索和网页读取工具",
};
function ModeIcon(props) {
    if (props.mode === "required")
        return _jsx(EarthIcon, { size: 16 });
    if (props.mode === "off")
        return _jsx(WifiOffIcon, { size: 16 });
    return _jsx(GlobeIcon, { size: 16 });
}
export function SearchModeButton({ sessionId, labels = DEFAULT_LABELS, descriptions = DEFAULT_DESCRIPTIONS, menuLabel = "联网模式", nativeLabel, nativeDescription, nativeShort, unavailableLabel = "没有可用的搜索源", }) {
    const [view, setView] = useState();
    const { mode, available = true, nativeSearch } = view ?? {};
    const canOpen = available || nativeSearch !== undefined;
    const [pending, setPending] = useState(false);
    const [open, setOpen] = useState(false);
    // Mount/session-change guard: a stale session's async response must never
    // write into the current session's UI.
    const generation = useRef(0);
    // Optimistic in-flight flag readable without rebuilding the interval.
    const pendingRef = useRef(false);
    // One GET at a time.
    const inFlight = useRef(false);
    const wrapRef = useRef(null);
    // Inject the one-time stylesheet so the class names in the JSX resolve.
    useEffect(() => {
        adoptSearchModeStyles();
    }, []);
    // Revalidate against the Host: reconcile mode AND available. On failure keep
    // the last known state (a network error is not "auto"/"unavailable").
    const refresh = () => {
        if (inFlight.current)
            return;
        if (pendingRef.current)
            return; // don't clobber an optimistic write
        inFlight.current = true;
        const current = generation.current;
        void api
            .searchModeGet(sessionId)
            .then((view) => {
            if (generation.current !== current)
                return;
            setView(view);
        })
            .catch(() => {
            /* keep last known state */
        })
            .finally(() => {
            if (generation.current === current)
                inFlight.current = false;
        });
    };
    useEffect(() => {
        generation.current += 1;
        pendingRef.current = inFlight.current = false;
        setPending(false);
        setView(undefined);
        setOpen(false);
        refresh();
        const interval = setInterval(() => {
            if (document.visibilityState === "visible")
                refresh();
        }, REVALIDATE_MS);
        const onVisible = () => {
            if (document.visibilityState === "visible")
                refresh();
        };
        window.addEventListener("focus", onVisible);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            generation.current += 1;
            clearInterval(interval);
            window.removeEventListener("focus", onVisible);
            document.removeEventListener("visibilitychange", onVisible);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionId]);
    // Close on outside pointer / Escape while the menu is open.
    useEffect(() => {
        if (!open)
            return;
        const onDown = (event) => {
            const node = wrapRef.current;
            if (node !== null && event.target instanceof Node && !node.contains(event.target))
                setOpen(false);
        };
        const onKey = (event) => {
            if (event.key === "Escape")
                setOpen(false);
        };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey);
        };
    }, [open]);
    const loading = mode === undefined;
    const current = mode ?? "auto";
    // Keyboard shortcut: Alt+S cycles search modes (auto -> required -> off)
    useEffect(() => {
        const onKeyDown = (event) => {
            if (event.altKey && (event.key === "s" || event.key === "S" || event.code === "KeyS")) {
                event.preventDefault();
                if (!canOpen || pending || loading)
                    return;
                const curIdx = MODES.indexOf(current);
                const nextMode = MODES[(curIdx + 1) % MODES.length];
                void choose(nextMode);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    });
    const choose = async (next) => {
        if (typeof next === "string")
            setOpen(false);
        if (!view || pendingRef.current || !canOpen || next === mode)
            return;
        // An earlier poll must not overwrite a newer choice after the POST settles.
        const currentGeneration = ++generation.current;
        inFlight.current = false;
        // Optimistic switch: the label flips immediately (no toast, no spinner).
        setPending(true);
        pendingRef.current = true;
        setView(typeof next === "boolean" ? { ...view, nativeSearch: next } : { ...view, mode: next });
        try {
            const updated = typeof next === "boolean"
                ? await api.nativeSearchSet(sessionId, next)
                : await api.searchModeSet(sessionId, next);
            if (generation.current !== currentGeneration)
                return;
            setView(updated);
        }
        catch {
            if (generation.current !== currentGeneration)
                return;
            setView(view); // rollback on failure
        }
        finally {
            if (generation.current === currentGeneration) {
                setPending(false);
                pendingRef.current = false;
            }
        }
    };
    const shownLabel = !canOpen ? unavailableLabel
        : nativeSearch && current !== "off" ? `${labels[current]} · ${nativeShort}`
            : !available && current !== "off" ? menuLabel : labels[current];
    return (_jsxs("div", { className: searchModeCss.wrap, ref: wrapRef, children: [_jsxs("button", { type: "button", className: searchModeCss.trigger, "data-mode": current, "data-open": open || undefined, "data-loading": loading || undefined, "data-pending": pending || undefined, "data-unavailable": !canOpen || undefined, "aria-haspopup": "menu", "aria-expanded": open, "aria-busy": loading || pending || undefined, "aria-label": shownLabel, title: open ? undefined : `${shownLabel} (Alt+S)`, disabled: !canOpen || loading || pending, onMouseDown: (event) => {
                    // Keep the textarea caret: opening the menu must not steal compose focus.
                    event.preventDefault();
                }, onClick: () => setOpen((value) => !value), children: [_jsx("span", { className: searchModeCss.icon, "aria-hidden": true, children: _jsx(ModeIcon, { mode: current }) }), _jsx("span", { className: searchModeCss.label, children: shownLabel }), _jsx("span", { className: searchModeCss.chevron, "aria-hidden": true, children: _jsx(ChevronDownIcon, { size: 16 }) })] }), open && (_jsxs("div", { className: searchModeCss.menu, role: "menu", "aria-label": menuLabel, children: [_jsx("div", { className: searchModeCss.menuTitle, children: menuLabel }), MODES.map((candidate) => {
                        const selected = candidate === current;
                        return (_jsxs("button", { type: "button", role: "menuitemradio", "aria-checked": selected, className: searchModeCss.item, "data-mode": candidate, onClick: () => void choose(candidate), children: [_jsx("span", { className: searchModeCss.itemIcon, "aria-hidden": true, children: _jsx(ModeIcon, { mode: candidate }) }), _jsxs("span", { className: searchModeCss.itemText, children: [_jsx("span", { className: searchModeCss.itemLabel, children: labels[candidate] }), _jsx("span", { className: searchModeCss.itemDescription, children: descriptions[candidate] })] }), _jsx("span", { className: searchModeCss.itemCheck, "aria-hidden": true, children: selected ? _jsx(CheckIcon, { size: 16 }) : null })] }, candidate));
                    }), nativeSearch !== undefined && (_jsxs(_Fragment, { children: [_jsx("div", { className: searchModeCss.separator, role: "separator" }), _jsxs("button", { type: "button", role: "menuitemcheckbox", "aria-checked": nativeSearch, className: searchModeCss.item, disabled: pending || current === "off", onClick: () => void choose(!nativeSearch), children: [_jsx("span", { className: searchModeCss.checkbox, "aria-hidden": true, children: nativeSearch && _jsx(CheckIcon, { size: 14 }) }), _jsxs("span", { className: searchModeCss.itemText, children: [_jsx("span", { className: searchModeCss.itemLabel, children: nativeLabel }), _jsx("span", { className: searchModeCss.itemDescription, children: current === "off" ? descriptions.off : nativeDescription })] })] })] }))] }))] }));
}
