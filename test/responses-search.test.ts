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
    models: {
      getModel(provider: string, id: string) {
        return { api: provider === model.provider && id === model.model ? "openai-responses" : "openai-completions" };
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
  const services = {
    llm: { adapters: new Map([["gateway", { adapter }]]) },
    agents: { get: (id: string) => id === agent.id ? agent : undefined },
  };
  const ctx: any = { get: (name: keyof typeof services) => services[name], on: agent.ctx.on };
  const responses = createResponsesSearch(ctx, runtime, () => enabled);
  const stop = installSearchModeRuntime(ctx, {
    searchAvailable: () => false,
    nativeSearch: responses,
  }, runtime, createSearchModeMessages(input => input));
  listeners.get("agent/created")!({ agent });
  return {
    runtime, responses, adapter,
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
  assert.deepEqual(h.runtime.view("s", true), { mode: "auto", available: false, nativeSearch: false });
  await h.step(1);
  assert.equal(h.send().input, context);
  h.runtime.setNativeSearch("s", true);
  assert.deepEqual(h.runtime.view("s", true), { mode: "auto", available: true, nativeSearch: true });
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
  h.runtime.setNativeSearch("s", true);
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
  h.runtime.setNativeSearch("s", false);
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
  h.runtime.setNativeSearch("s", true);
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
