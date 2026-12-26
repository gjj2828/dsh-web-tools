/**
 * Optional DSH pi-ai bridge. The public model list omits the wire protocol,
 * and the adapter does not forward GenerateOptions.onPayload. Check the live
 * adapter structurally so installations without pi-ai keep working.
 */
import type { WebToolsContext } from "./context-types.ts";
import { mergeAlphaHeaders, type AlphaAuth, type AlphaTarget } from "./alpha-search.ts";
import type { StreamChunk } from "@deepseek-ai/dsh-llm";
import { ResponsesCitations, type ResponsesEvent } from "./responses-citations.ts";
import { webResearchCompleted, type SearchModeRuntime, type TurnState } from "./search-mode-runtime.ts";

export interface ModelSelection { provider: string; model: string }
interface Model { api: string; baseUrl: string; headers?: Record<string, string> }
interface Profile {
  api?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  piProvider?: { getModels(): readonly Model[] };
}
interface Tool { name?: string; type?: string }
interface Payload { tools?: Tool[]; tool_choice?: string | Tool }
interface Context {
  tools?: Tool[];
  messages?: { role: string; toolsAdded?: Tool[]; toolsRemoved?: Tool[] }[];
}
interface Options {
  onPayload?(body: Payload, model: Model): Promise<Payload | void> | Payload | void;
  onProviderStreamEvent?(event: ResponsesEvent, model: Model): Promise<void> | void;
}
interface Snapshot {
  profiles?: ReadonlyMap<string, Profile>;
  models: {
    getAuth?(model: Model, options: { apiKey?: string; signal?: AbortSignal }): Promise<{ auth: AlphaAuth } | undefined>;
    getModel(provider: string, model: string): Model | undefined;
    streamSimple(model: Model, context: Context, options?: Options): unknown;
  };
}
interface Adapter {
  current(): Snapshot;
  streamWithSnapshot(request: ModelSelection & { sessionId?: string; purpose?: string }, snapshot: Snapshot): AsyncIterable<StreamChunk>;
}
interface Agents {
  currentInitiator?(): { id: string } | undefined;
  get(id: string): { model?: { current(): ModelSelection | undefined } } | undefined;
}
interface Llm {
  adapters?: Map<string, { adapter: Adapter }>;
}

const RESPONSES = "openai-responses";
const keepLocalTool = (tool: Tool) => tool.name !== "web_search";

// Filter declarations, including in-history tool updates. Historical calls
// and their paired results still belong to the conversation.
function nativeContext(context: Context): Context {
  return {
    ...context,
    tools: context.tools?.filter(keepLocalTool),
    messages: context.messages?.map(message => {
      if (message.role !== "system" || !(message.toolsAdded || message.toolsRemoved)) return message;
      return {
        ...message,
        ...(message.toolsAdded && { toolsAdded: message.toolsAdded.filter(keepLocalTool) }),
        ...(message.toolsRemoved && { toolsRemoved: message.toolsRemoved.filter(keepLocalTool) }),
      };
    }),
  };
}

function nativePayload(body: Payload, turn: TurnState): Payload {
  const tools = body.tools ?? [];
  const search = tools.find(t => t.type === "web_search") ?? { type: "web_search" };
  const others = tools.filter(t => !(t.type === "function" && t.name === "web_search")
    && !/^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/.test(t.type ?? ""));
  const choice = body.tool_choice;
  const force = (turn.required && !webResearchCompleted(turn) && (!choice || choice === "auto"))
    || (typeof choice === "object" && choice?.type === "function" && choice.name === "web_search");
  return { ...body, tools: [...others, search], ...(force && { tool_choice: { type: "web_search" } }) };
}

// Hosted calls never produce a DSH tools/result event. Some gateways only
// report the final response, others send individual item lifecycle events.
function observe(event: ResponsesEvent, turn: TurnState) {
  const record = (status?: string) => {
    if (status === "in_progress" || status === "searching") return;
    turn.webSearchCompleted = true;
    turn.webSearchSucceeded ||= !status || status === "completed";
  };
  if (event.type === "response.web_search_call.completed") record("completed");
  if (event.type === "response.web_search_call.failed") record("failed");
  if (event.type === "response.output_item.done" && event.item?.type === "web_search_call") record(event.item.status);
  if (event.type === "response.completed" && Array.isArray(event.response?.output)) {
    for (const item of event.response.output) if (item.type === "web_search_call") record(item.status);
  }
}

// Only this call sees the wrapped collection. Concurrent requests and
// already-prepared calls keep their original provider/model snapshot.
function nativeSnapshot(snapshot: Snapshot, turn: TurnState, citations: ResponsesCitations): Snapshot {
  const { models } = snapshot;
  return {
    ...snapshot,
    models: {
      getModel: models.getModel.bind(models),
      streamSimple(model, context, options) {
        if (model.api !== RESPONSES) return models.streamSimple(model, context, options);
        return models.streamSimple(model, nativeContext(context), {
          ...options,
          async onPayload(body, selected) {
            const prepared = await options?.onPayload?.(body, selected) ?? body;
            return selected.api === RESPONSES ? nativePayload(prepared, turn) : prepared;
          },
          async onProviderStreamEvent(event, selected) {
            await options?.onProviderStreamEvent?.(event, selected);
            if (selected.api === RESPONSES) {
              observe(event, turn);
              citations.observe(event);
            }
          },
        });
      },
    },
  };
}

export function createResponsesSearch(ctx: WebToolsContext, runtime: SearchModeRuntime, enabled: () => boolean) {
  const hooks = new Map<Adapter, () => void>();
  let disposed = false;

  function resolve(selection?: ModelSelection) {
    if (disposed || !selection || !enabled()) return;
    const llm = ctx.get("llm") as Llm | undefined;
    const adapter = llm?.adapters?.get(selection.provider)?.adapter;
    if (typeof adapter?.current !== "function" || typeof adapter.streamWithSnapshot !== "function" || !Object.isExtensible(adapter)) return;
    const snapshot = adapter.current();
    const model = snapshot.models.getModel(selection.provider, selection.model);
    if (typeof snapshot.models.streamSimple === "function" && model?.api === RESPONSES) {
      return { adapter, snapshot, model };
    }
  }

  function supports(sessionId: string): boolean {
    try {
      const agents = ctx.get("agents") as Agents | undefined;
      return !!resolve(agents?.get(sessionId)?.model?.current());
    } catch {
      return false;
    }
  }

  // DSH checks provider readiness before the first step and before the user
  // picks a backend. A Responses route can search even with no local sources.
  function hasRoute(provider?: string): boolean {
    if (disposed || !enabled()) return false;
    const adapters = (ctx.get("llm") as Llm | undefined)?.adapters;
    if (!adapters) return false;
    for (const [id, { adapter }] of adapters) {
      if (provider !== undefined && id !== provider) continue;
      try {
        const profile = adapter.current?.().profiles?.get(id);
        if (profile?.api === RESPONSES || profile?.piProvider?.getModels().some(m => m.api === RESPONSES)) return true;
      } catch {
        // Other adapters need not expose a pi-ai snapshot.
      }
    }
    return false;
  }

  function alphaTarget(selection?: ModelSelection): AlphaTarget | undefined {
    if (!selection) return;
    const resolved = resolve(selection);
    if (!resolved) return;
    const { snapshot, model } = resolved;
    const profile = snapshot.profiles?.get(selection.provider);
    return {
      provider: selection.provider, model: selection.model, baseUrl: model.baseUrl,
      async auth(signal) {
        const ref = profile?.apiKeyEnv;
        const apiKey = ref ? (await ctx.credentials.resolve(ref))?.value?.trim() : undefined;
        // Never fall through to ambient auth when DSH named a credential.
        if (ref && !apiKey) throw new Error("Missing model credential");
        const auth = (await snapshot.models.getAuth?.(model, { apiKey, signal }))?.auth;
        const headers = mergeAlphaHeaders(model.headers, auth?.headers, profile?.headers);
        return { apiKey: apiKey ?? auth?.apiKey, baseUrl: auth?.baseUrl, headers };
      },
    };
  }

  function currentAlpha(llmProvider?: string) {
    const agents = ctx.get("agents") as Agents | undefined;
    const sessionId = agents?.currentInitiator?.()?.id;
    if (!sessionId) return;
    const target = runtime.getTurn(sessionId)?.alphaSearch;
    if (!target) return;
    if (disposed || !enabled() || runtime.isOff(sessionId)) throw new Error("Alpha Search is disabled.");
    if (llmProvider !== undefined && llmProvider !== target.provider) {
      throw new Error("Alpha Search provider changed during this step.");
    }
    return { sessionId, target };
  }

  function prepare(selection?: ModelSelection): boolean {
    try {
      const adapter = resolve(selection)?.adapter;
      if (!adapter) return false;
      if (hooks.has(adapter)) return true;
      // Both prepareCall().stream and stream() dispatch here. Shadow the
      // method on this instance only, and restore its descriptor on unload.
      const previous = Object.getOwnPropertyDescriptor(adapter, "streamWithSnapshot");
      const original = adapter.streamWithSnapshot;
      const stream: Adapter["streamWithSnapshot"] = function (this: Adapter, request, snapshot) {
        const id = request.sessionId;
        if (disposed || !id || request.purpose !== undefined) return original.call(this, request, snapshot);
        const turn = runtime.getTurn(id);
        if (turn?.nativeSearch && !turn.disabled && !runtime.isOff(id) && enabled()
          && snapshot.models.getModel(request.provider, request.model)?.api === RESPONSES) {
          const citations = new ResponsesCitations();
          return citations.render(original.call(this, request, nativeSnapshot(snapshot, turn, citations)));
        }
        return original.call(this, request, snapshot);
      };
      Object.defineProperty(adapter, "streamWithSnapshot", { configurable: true, writable: true, value: stream });
      hooks.set(adapter, () => {
        if (adapter.streamWithSnapshot !== stream) return;
        if (previous) Object.defineProperty(adapter, "streamWithSnapshot", previous);
        else Reflect.deleteProperty(adapter, "streamWithSnapshot");
      });
      return true;
    } catch {
      return false;
    }
  }

  return {
    supports,
    hasRoute,
    alphaTarget,
    currentAlpha,
    prepare,
    dispose() {
      disposed = true;
      for (const restore of hooks.values()) restore();
      hooks.clear();
    },
  };
}
