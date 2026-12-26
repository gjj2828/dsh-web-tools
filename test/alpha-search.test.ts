import assert from "node:assert/strict";
import { test } from "node:test";
import { alphaSearch, parseAlphaResult, type AlphaTarget } from "../src/host/alpha-search.ts";
import { transact, DestinationBlockedError, type TransportRequest, type TransportResponse } from "../src/host/provider-transport.ts";

const target: AlphaTarget = {
  provider: "gateway", model: "my-model", baseUrl: "https://gateway.test/team/v1/",
  auth: async () => ({ apiKey: "private", headers: { "X-Tenant": "one" } }),
};
const request = { query: '中文 "quoted"', maxResults: 2 };
const response = (json: unknown, status = 200): TransportResponse => ({
  status, ok: status === 200, json, text: "", truncated: false, contentType: "application/json", headers: new Headers(),
});

test("Alpha sends a standalone POST under the selected base path, using only the query as input", async () => {
  const signal = new AbortController().signal;
  for (const [baseUrl, path] of [
    [target.baseUrl, "/team/v1/alpha/search"],
    ["https://gateway.test/v1", "/v1/alpha/search"],
    ["https://gateway.test", "/v1/alpha/search"],
    ["https://gateway.test/custom", "/custom/alpha/search"],
  ]) {
    const result = await alphaSearch({ ...target, baseUrl }, "session-a", request, async (req: TransportRequest) => {
      assert.equal(req.url, "https://gateway.test" + path);
      assert.equal(req.method, "POST");
      assert.equal(req.signal, signal);
      assert.equal(req.headers.authorization, "Bearer private");
      assert.equal(req.headers["x-tenant"], "one");
      assert.equal(req.headers.originator, "codex_cli");
      assert.deepEqual(JSON.parse(req.body!), {
        id: "session-a", model: "my-model", commands: { search_query: [{ q: request.query }] },
        settings: { allowed_callers: ["direct"], external_web_access: true, search_context_size: "low" },
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: request.query }] }],
      });
      return response({ output: "text only" });
    }, signal);
    assert.deepEqual(result, { content: "text only", sources: [], truncated: false });
  }
});

test("Alpha keeps usable references, skips unknown variants, caps and deduplicates URLs", () => {
  assert.deepEqual(parseAlphaResult({ output: "answer", results: [
    { type: "text_result", ref_id: "turn0search0", url: "https://a.test", title: "A", snippet: "excerpt" },
    { url: "https://a.test/" }, { url: "javascript:alert(1)" }, null, { other: true },
    { url: "https://user:pass@other.test" }, { url: "https://b.test/" }, { url: "https://c.test/" },
  ] }, 2), { content: "answer", sources: [
    { url: "https://a.test/", title: "A", snippet: "excerpt" }, { url: "https://b.test/" },
  ], truncated: true });
  assert.deepEqual(parseAlphaResult({ output: "answer", results: null }), { content: "answer", sources: [], truncated: false });
  assert.equal(parseAlphaResult({ output: "a".repeat(100000) }).truncated, true);
  assert.throws(() => parseAlphaResult({ encrypted_output: "opaque" }), /Alpha Search/);
  assert.throws(() => parseAlphaResult({ error: "hidden" }), /Alpha Search/);
});

test("Alpha refuses changed origins and malformed endpoints, surfaces HTTP status without secrets", async () => {
  const forbidden = async () => { throw new Error("unexpected network request"); };
  for (const baseUrl of ["https://a:b@host.test/v1", "file:///tmp/a", "https://host.test/v1?key=abc"]) {
    await assert.rejects(alphaSearch({ ...target, baseUrl }, "s", request, forbidden), /Alpha Search/);
  }
  await assert.rejects(alphaSearch({ ...target, auth: async () => ({ apiKey: "private", baseUrl: "https://other.test" }) },
    "s", request, forbidden), /origin/);
  await assert.rejects(alphaSearch({ ...target, auth: async () => ({ apiKey: "private\ninvalid" }) },
    "s", request, forbidden), (e: Error) => /invalid model headers/.test(e.message) && !e.message.includes("private"));
  for (const status of [401, 403, 404, 429, 500]) {
    await assert.rejects(alphaSearch(target, "s", request, async () => response({ error: "private" }, status)),
      (e: Error) => e.message.includes(String(status)) && !e.message.includes("private"));
  }
  const signal = AbortSignal.abort();
  await assert.rejects(alphaSearch(target, "s", request, forbidden, signal), { name: "AbortError" });
});

test("Alpha keeps an explicit originator header and handles a Codex text_result", async () => {
  const configured = { ...target, auth: async () => ({ apiKey: "private", headers: { Originator: "custom" } }) };
  const result = await alphaSearch(configured, "s", request, async req => {
    assert.equal(req.headers.originator, "custom");
    return response({ output: "OpenAI Responses API", encrypted_output: null, results: [
      { type: "text_result", ref_id: "turn2search0", url: "https://developers.openai.com/api/docs/guides/tools-web-search?api-mode=responses&site_locale=en", title: "Web search | OpenAI API" },
    ] });
  });
  assert.equal(result.sources[0].title, "Web search | OpenAI API");
  assert.equal(result.content, "OpenAI Responses API");
});

test("Alpha distinguishes HTTP, restricted DNS, metadata and peer mismatch without disclosing raw errors", async () => {
  const blocked = (address: string) => (req: TransportRequest) => transact(req, {
    lookupAll: async () => [{ address, family: 4 }],
    connect: () => { throw new Error("unexpected network request"); },
  });
  await assert.rejects(alphaSearch(target, "s", request, blocked("10.2.3.4")), /private.*DNS|DNS.*private/i);
  await assert.rejects(alphaSearch(target, "s", request, blocked("169.254.169.254")), /metadata/);
  await assert.rejects(alphaSearch({ ...target, baseUrl: "http://localhost:8888/v1" }, "s", request, blocked("127.0.0.1")), /8888.*HTTP/);
  await assert.rejects(alphaSearch(target, "s", request, async () => {
    throw new DestinationBlockedError("authority", "Connection attempt for unapproved authority secret.example:443");
  }), (e: Error) => /authority/.test(e.message) && !e.message.includes("secret"));
});
