/** Codex standalone search. Only the model's configured route can select a destination. */
import {
  assertEndpointUrl, DestinationBlockedError, findAuthorization, isLocalOrPrivateHost, isTransportError,
  OUTBOUND_AUTHORIZATIONS, truncateUnicodeSafe,
} from "./provider-transport.ts";
import { normalizeResultUrl, type TransportFn } from "./providers/custom-compatible.ts";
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

export function mergeAlphaHeaders(...sources: (Record<string, string> | undefined)[]) {
  const headers = new Headers();
  try {
    for (const source of sources) {
      for (const [key, value] of Object.entries(source ?? {})) headers.set(key, value);
    }
  } catch {
    // Node can include the rejected value (possibly the API key) in its error.
    throw new Error("Alpha Search received invalid model headers.");
  }
  const result: Record<string, string> = {};
  headers.forEach((value, key) => { result[key] = value; });
  return result;
}

function endpoint(baseUrl: string): URL {
  try {
    const url = assertEndpointUrl(baseUrl);
    if (url.search) throw new Error();
    const prefix = url.pathname.replace(/\/+$/, "") || "/v1";
    url.pathname = prefix + "/alpha/search";
    return url;
  } catch {
    throw new Error("Alpha Search requires a model API base URL without credentials, query or fragment.");
  }
}

function optionalText(value: unknown) {
  return typeof value === "string" && value.trim() ? truncateUnicodeSafe(value.trim()) : undefined;
}

// Older servers only return output. Newer servers can also send heterogeneous
// result objects, including references with neither a title nor a snippet.
export function parseAlphaResult(value: unknown, maxResults = 10) {
  const result = value as { output?: unknown; results?: unknown } | null;
  const output = typeof result?.output === "string" ? result.output.trim() : "";
  const content = truncateUnicodeSafe(output, 32000);
  const sources: Source[] = [];
  const seen = new Set<string>();
  let truncated = output !== content;
  if (Array.isArray(result?.results)) {
    for (const item of result.results) {
      const url = normalizeResultUrl(item?.url);
      if (!url || seen.has(url)) continue;
      const parsed = new URL(url);
      if (parsed.username || parsed.password) continue;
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

export async function alphaSearch(
  target: AlphaTarget, sessionId: string, request: { query: string; maxResults?: number },
  transport: TransportFn, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const configured = endpoint(target.baseUrl);
  const auth = await target.auth(signal).catch(() => {
    signal?.throwIfAborted();
    throw new Error("Alpha Search could not resolve the selected model's credentials.");
  });
  signal?.throwIfAborted();
  const url = auth.baseUrl ? endpoint(auth.baseUrl) : configured;
  if (url.origin !== configured.origin) throw new Error("Alpha Search refused a different authentication origin.");
  const headers = mergeAlphaHeaders(
    { originator: "codex_cli" },
    auth.apiKey ? { authorization: "Bearer " + auth.apiKey } : undefined, auth.headers,
    { accept: "application/json", "content-type": "application/json" },
  );

  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const grant = findAuthorization(url.hostname, port, { authorizations: OUTBOUND_AUTHORIZATIONS });
  const response = await transport({
    url: url.href, method: "POST", label: "Alpha Search", signal,
    headers,
    body: JSON.stringify({
      id: sessionId, model: target.model,
      commands: { search_query: [{ q: request.query }] },
      settings: { allowed_callers: ["direct"], external_web_access: true, search_context_size: "low" },
      // Gateways may require a Responses-style input. Never attach session history.
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: request.query }] }],
    }),
    trust: grant ? "authorized" : "public",
    policy: {
      authorizations: grant ? [grant] : [],
      allowProxy: grant?.allowProxy ?? !isLocalOrPrivateHost(url.hostname),
      requestTimeoutMs: 45000,
    },
  }).catch((error: unknown) => {
    signal?.throwIfAborted();
    const reason = isTransportError(error) ? error.code : "network";
    if (error instanceof DestinationBlockedError) {
      const reason = {
        http: "plain HTTP requires explicit outbound authorization",
        private: "DNS resolved to a private or restricted address. Check DNS, proxy settings and private network authorization",
        metadata: "cloud metadata and link-local addresses are forbidden",
        authority: "connection authority does not match the approved host, protocol or port",
      }[error.reason];
      throw new Error("Alpha Search blocked for " + url.origin + ": " + reason + ".");
    }
    throw new Error("Alpha Search failed (" + reason + ").");
  });
  if (!response.ok) {
    const hint = response.status === 404 || response.status === 405 ? " Check gateway support for /alpha/search." : "";
    throw new Error("Alpha Search HTTP " + response.status + "." + hint);
  }
  if (response.truncated) throw new Error("Alpha Search response exceeded the size limit.");
  return parseAlphaResult(response.json, request.maxResults);
}
