import assert from "node:assert/strict";
import { test } from "node:test";
import { createResponsesSearch } from "../src/host/responses-search.ts";
import { ResponsesCitations } from "../src/host/responses-citations.ts";
import { createSearchModeMessages, installSearchModeRuntime, SearchModeRuntime } from "../src/host/search-mode-runtime.ts";

const local = { type: "function", name: "web_search" };
const fetchTool = { type: "function", name: "web_fetch" };
const reader = { type: "function", name: "web_read" };
const model = { provider: "gateway", model: "custom-id" };
const context = {
  tools: [local, fetchTool, reader],
  messages: [
    { role: "system", toolsAdded: [local, reader], toolsRemoved: [local] },
    { role: "toolResult", name: "web_search", content: "prior results" },
  ],
};

function setup() {
  const runtime = new SearchModeRuntime(() => false);
  let enabled = true;
  let selection = model;
  const listeners = new Map<string, Function>();
  let guard: Function;
  let cleanup: Function;
  const agent = {
    id: "s",
    model: { current: () => selection },
    ctx: {
      on(event: string, fn: Function) {
        listeners.set(event, fn);
        return () => listeners.delete(event);
      },
      effect(fn: Function) { cleanup = fn(); },
      tools: { guard(fn: Function) { guard = fn; } },
    },
    steer() { assert.fail("completed native searches must satisfy required mode"); },
  };
  let call: { descriptor: any; input: any; options: any };
  const snapshot = {
    profiles: new Map([[model.provider, { api: "openai-responses", apiKeyEnv: "GATEWAY_API_KEY", headers: { "x-route": "a" } }]]),
    models: {
      getModel(provider: string, id: string) {
        return { baseUrl: "https://model.test/v1", api: provider === model.provider && id === model.model ? "openai-responses" : "openai-completions" };
      },
      streamSimple(descriptor: any, input: any, options: any) {
        call = { descriptor, input, options };
        return [];
      },
    },
  };
  class Adapter {
    current() { return snapshot; }
    streamWithSnapshot(request: any, captured: typeof snapshot) {
      const models = captured.models;
      return models.streamSimple(models.getModel(request.provider, request.model), context, request.options);
    }
  }
  const adapter = new Adapter();
  let initiator: { id: string } | undefined = agent;
  const services = {
    llm: { adapters: new Map([["gateway", { adapter }]]) },
    agents: { get: (id: string) => id === agent.id ? agent : undefined, currentInitiator: () => initiator },
  };
  const ctx: any = {
    credentials: { resolve: async (ref: string) => ref === "GATEWAY_API_KEY" ? { value: "local-key" } : undefined },
    get: (name: keyof typeof services) => services[name],
    on: agent.ctx.on,
  };
  const responses = createResponsesSearch(ctx, runtime, () => enabled);
  const stop = installSearchModeRuntime(ctx, {
    searchAvailable: () => false,
    responses,
  }, runtime, createSearchModeMessages(input => input));
  listeners.get("agent/created")!({ agent });
  return {
    runtime, responses, adapter,
    initiateAs(id?: string) { initiator = id ? { id } : undefined; },
    select(next: typeof selection) { selection = next; },
    disable() { enabled = false; },
    guard: (name: string) => guard({ name }),
    step: (turn: number, step = 1) => listeners.get("agent/pre-step")!(
      { turn, step, modelSelection: selection }, async () => ({ kind: "enter", messages: [] }),
    ),
    send(options = {}, request = {}) {
      adapter.streamWithSnapshot({ ...selection, sessionId: "s", options, ...request }, snapshot);
      return call;
    },
    finish: (turn: number) => listeners.get("agent/turn-stopping")!({ turn }),
    dispose() { cleanup(); stop(); responses.dispose(); },
  };
}

test("only the selected Responses model offers an opt-in, even without a local provider", async () => {
  const h = setup();
  assert.equal(h.responses.supports("s"), true);
  assert.equal(h.responses.supports("other"), false);
  assert.deepEqual(h.runtime.view("s", true), { mode: "auto", available: false, backend: "web-tools", nativeSearch: false });
  await h.step(1);
  assert.equal(h.send().input, context);
  h.runtime.setBackend("s", "native");
  assert.deepEqual(h.runtime.view("s", true), { mode: "auto", available: true, backend: "native", nativeSearch: true });
  h.select({ ...model, model: "other" });
  assert.equal(h.responses.supports("s"), false);
  await h.step(2);
  assert.equal(h.send().input, context);
  h.select(model);
  h.disable();
  assert.equal(h.responses.supports("s"), false);
  h.dispose();
});

test("native search replaces only the local declaration and preserves previous hooks and history", async () => {
  const h = setup();
  h.runtime.setBackend("s", "native");
  await h.step(1);
  const native = { type: "web_search", search_context_size: "low" };
  const { descriptor, input, options } = h.send({
    onPayload: (body: any) => ({ ...body, tools: [...body.tools, local, native, { type: "web_search_preview" }] }),
  });
  assert.deepEqual(input.tools, [fetchTool, reader]);
  assert.deepEqual(input.messages[0], { role: "system", toolsAdded: [reader], toolsRemoved: [] });
  assert.equal(input.messages[1], context.messages[1]);
  assert.equal(context.tools[0], local);
  assert.deepEqual(await options.onPayload({ tools: input.tools, store: false }, descriptor),
    { tools: [fetchTool, reader, native], store: false });
  assert.match(h.guard("web_search"), /native/i);
  assert.equal(h.guard("web_read"), undefined);
  assert.equal(h.send({}, { sessionId: "other" }).input, context);
  assert.equal(h.send({}, { purpose: "title" }).input, context);
  assert.equal(h.send({}, { model: "other" }).input, context);
  h.runtime.setBackend("s", "web-tools");
  await h.step(1, 2);
  assert.notEqual(h.send().input, context);
  await h.step(2);
  assert.equal(h.send().input, context);
  assert.equal(h.guard("web_search"), undefined);
  h.dispose();
  assert.equal(Object.hasOwn(h.adapter, "streamWithSnapshot"), false);
});

test("required mode counts native search events and off wins over a checked preference", async () => {
  const h = setup();
  h.runtime.setBackend("s", "native");
  h.runtime.setMode("s", "required");
  for (const [index, event] of [
    { type: "response.web_search_call.completed" },
    { type: "response.output_item.done", item: { type: "web_search_call", status: "completed" } },
    { type: "response.completed", response: { output: [{ type: "web_search_call", status: "completed" }] } },
  ].entries()) {
    const turn = index + 1;
    const step = await h.step(turn);
    assert.doesNotMatch(step.messages[0].content[0].text, /小红书/);
    let observed = false;
    const { descriptor, options } = h.send({ onProviderStreamEvent: () => { observed = true; } });
    const body = await options.onPayload({}, descriptor);
    assert.deepEqual(body.tools, [{ type: "web_search" }]);
    assert.deepEqual(body.tool_choice, { type: "web_search" });
    await options.onProviderStreamEvent({ type: "response.output_item.done", item: { type: "message" } }, descriptor);
    assert.equal(h.runtime.getTurn("s")?.webSearchCompleted, false);
    await options.onProviderStreamEvent(event, descriptor);
    assert.equal(observed, true);
    assert.equal(h.runtime.getTurn("s")?.webSearchSucceeded, true);
    assert.equal((await options.onPayload({}, descriptor)).tool_choice, undefined);
    h.finish(turn);
  }
  h.runtime.setMode("s", "off");
  await h.step(4);
  assert.equal(h.send().input, context);
  assert.match(h.guard("web_search"), /OFF/);
  h.dispose();
  assert.equal(h.runtime.view("s", true).nativeSearch, false);
});

test("missing adapter hooks on older DSH versions leave local search untouched", () => {
  const responses = createResponsesSearch({ get: () => undefined } as any, new SearchModeRuntime(), () => true);
  assert.equal(responses.supports("s"), false);
  assert.equal(responses.prepare(model), false);
  responses.dispose();
});

test("late URL citations appear once in both streamed and saved text without extra blocks", async () => {
  const citations = new ResponsesCitations();
  const link = (url: string) => ({ type: "url_citation", url });
  const text = "See [first](https://one.test/a)";
  async function* chunks() {
    yield { type: "text-delta", index: 3, text };
    yield { type: "block-end", index: 3, block: { type: "text", text } };
    citations.observe({ type: "response.output_text.annotation.added", annotation: link("https://one.test/a") });
    citations.observe({ type: "response.completed", response: { output: [
      { type: "message", content: [{ annotations: [
        link("https://two.test/useful"), link("https://two.test/useful"),
        link("javascript:alert(1)"), link("https://user:pw@domain.test/"), link("https://[bad"),
      ] }] },
    ] } });
    yield { type: "usage" };
    yield { type: "finish" };
  }
  const result: any[] = await Array.fromAsync(citations.render(chunks() as any));
  assert.deepEqual(result.map(c => c.type), ["text-delta", "text-delta", "block-end", "usage", "finish"]);
  assert.equal(result[1].text, "\n\n[1 · two.test](<https://two.test/useful>)");
  assert.equal(result[2].block.text, text + result[1].text);
  assert.equal(result[2].index, 3);
});

test("Alpha uses the active step's provider without injecting a hosted tool, and isolates session and mode changes", async () => {
  const h = setup();
  h.runtime.setMode("s", "required");
  h.runtime.setBackend("s", "alpha");
  assert.deepEqual(h.runtime.view("s", true), { mode: "required", backend: "alpha", nativeSearch: false, available: true });
  assert.equal(h.runtime.view("other", true).backend, "web-tools");
  const entered = await h.step(1);
  assert.doesNotMatch(entered.messages[0].content[0].text, /小红书/);
  assert.equal(h.guard("web_search"), undefined);
  assert.equal(h.send().input, context);
  assert.ok(h.responses.hasRoute(model.provider));
  assert.equal(h.responses.hasRoute("unknown"), false);
  for (const id of ["other", undefined]) {
    h.initiateAs(id);
    assert.equal(h.responses.currentAlpha(model.provider), undefined);
    assert.match(h.guard("web_search"), /No query was sent/);
  }
  h.initiateAs("s");
  const route = h.responses.currentAlpha(model.provider)!;
  assert.equal(route.sessionId, "s");
  assert.equal(route.target.model, model.model);
  assert.equal(route.target.baseUrl, "https://model.test/v1");
  assert.equal((await route.target.auth()).apiKey, "local-key");
  assert.equal((await route.target.auth()).headers?.["x-route"], "a");
  assert.throws(() => h.responses.currentAlpha("mismatched"), /provider/);
  h.runtime.setBackend("s", "native");
  await h.step(1, 2);
  assert.ok(h.responses.currentAlpha());
  h.runtime.markSearchResult("s", true);
  h.finish(1);
  await h.step(2);
  assert.equal(h.responses.currentAlpha(), undefined);
  assert.notEqual(h.send().input, context);
  h.runtime.setBackend("s", "alpha");
  h.select({ ...model, model: "other" });
  await h.step(3);
  assert.equal(h.responses.currentAlpha(), undefined);
  assert.equal(h.runtime.view("s", h.responses.supports("s")).backend, undefined);
  h.select(model);
  await h.step(4);
  assert.ok(h.responses.currentAlpha());
  h.runtime.setMode("s", "off");
  assert.match(h.guard("web_search"), /OFF/);
  await h.step(5);
  assert.equal(h.responses.currentAlpha(), undefined);
  h.dispose();
  assert.equal(h.runtime.view("s", true).backend, "web-tools");
});
