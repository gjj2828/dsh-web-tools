/** Codex standalone search. Only the model's configured route can select a destination. */
import { assertEndpointUrl, findAuthorization, isLocalOrPrivateHost, isTransportError, OUTBOUND_AUTHORIZATIONS, truncateUnicodeSafe, } from "./provider-transport.js";
import { normalizeResultUrl } from "./providers/custom-compatible.js";
export function mergeAlphaHeaders(...sources) {
    const headers = new Headers();
    try {
        for (const source of sources) {
            for (const [key, value] of Object.entries(source ?? {}))
                headers.set(key, value);
        }
    }
    catch {
        // Node can include the rejected value (possibly the API key) in its error.
        throw new Error("Alpha Search received invalid model headers.");
    }
    const result = {};
    headers.forEach((value, key) => { result[key] = value; });
    return result;
}
function endpoint(baseUrl) {
    try {
        const url = assertEndpointUrl(baseUrl);
        if (url.search)
            throw new Error();
        const prefix = url.pathname.replace(/\/+$/, "") || "/v1";
        url.pathname = prefix + "/alpha/search";
        return url;
    }
    catch {
        throw new Error("Alpha Search requires a model API base URL without credentials, query or fragment.");
    }
}
function optionalText(value) {
    return typeof value === "string" && value.trim() ? truncateUnicodeSafe(value.trim()) : undefined;
}
// Older servers only return output. Newer servers can also send heterogeneous
// result objects, including references with neither a title nor a snippet.
export function parseAlphaResult(value, maxResults = 10) {
    const result = value;
    const output = typeof result?.output === "string" ? result.output.trim() : "";
    const content = truncateUnicodeSafe(output, 32000);
    const sources = [];
    const seen = new Set();
    let truncated = output !== content;
    if (Array.isArray(result?.results)) {
        for (const item of result.results) {
            const url = normalizeResultUrl(item?.url);
            if (!url || seen.has(url))
                continue;
            const parsed = new URL(url);
            if (parsed.username || parsed.password)
                continue;
            if (sources.length >= maxResults) {
                truncated = true;
                break;
            }
            seen.add(url);
            const title = optionalText(item.title);
            const snippet = optionalText(item.snippet);
            sources.push({ url, ...(title && { title }), ...(snippet && { snippet }) });
        }
    }
    if (!content && !sources.length && !Array.isArray(result?.results)) {
        throw new Error("Alpha Search returned no readable output or results.");
    }
    return { ...(content && { content }), sources, truncated };
}
export async function alphaSearch(target, sessionId, request, transport, signal) {
    signal?.throwIfAborted();
    const configured = endpoint(target.baseUrl);
    const auth = await target.auth(signal).catch(() => {
        signal?.throwIfAborted();
        throw new Error("Alpha Search could not resolve the selected model's credentials.");
    });
    signal?.throwIfAborted();
    const url = auth.baseUrl ? endpoint(auth.baseUrl) : configured;
    if (url.origin !== configured.origin)
        throw new Error("Alpha Search refused a different authentication origin.");
    const headers = mergeAlphaHeaders(auth.apiKey ? { authorization: "Bearer " + auth.apiKey } : undefined, auth.headers, { accept: "application/json", "content-type": "application/json" });
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const grant = findAuthorization(url.hostname, port, { authorizations: OUTBOUND_AUTHORIZATIONS });
    const response = await transport({
        url: url.href, method: "POST", label: "Alpha Search", signal,
        headers,
        body: JSON.stringify({
            id: sessionId, model: target.model,
            commands: { search_query: [{ q: request.query }] },
            settings: { external_web_access: true },
        }),
        trust: grant ? "authorized" : "public",
        policy: {
            authorizations: grant ? [grant] : [],
            allowProxy: grant?.allowProxy ?? !isLocalOrPrivateHost(url.hostname),
            requestTimeoutMs: 45000,
        },
    }).catch((error) => {
        signal?.throwIfAborted();
        const reason = isTransportError(error) ? error.code : "network";
        if (reason === "destination-blocked") {
            throw new Error("Alpha Search blocked. Check the Web Tools outbound authorization for this model endpoint.");
        }
        throw new Error("Alpha Search failed (" + reason + ").");
    });
    if (!response.ok) {
        const hint = response.status === 404 || response.status === 405 ? " Check gateway support for /alpha/search." : "";
        throw new Error("Alpha Search HTTP " + response.status + "." + hint);
    }
    if (response.truncated)
        throw new Error("Alpha Search response exceeded the size limit.");
    return parseAlphaResult(response.json, request.maxResults);
}
