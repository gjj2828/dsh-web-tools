import assert from "node:assert/strict";
import { test } from "node:test";
import { alphaSearch, parseAlphaResult, type AlphaTarget } from "../src/host/alpha-search.ts";
import type { TransportRequest, TransportResponse } from "../src/host/provider-transport.ts";

const target: AlphaTarget = {
  provider: "gateway", model: "my-model", baseUrl: "https://gateway.test/team/v1/",
  auth: async () => ({ apiKey: "private", headers: { "X-Tenant": "one" } }),
};
const request = { query: '中文 "quoted"', maxResults: 2 };
const response = (json: unknown, status = 200): TransportResponse => ({
  status, ok: status === 200, json, text: "", truncated: false, contentType: "application/json", headers: new Headers(),
});

test("Alpha sends a standalone POST under the selected base path, without chat input", async () => {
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
      assert.deepEqual(JSON.parse(req.body!), {
        id: "session-a", model: "my-model", commands: { search_query: [{ q: request.query }] },
        settings: { external_web_access: true },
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
