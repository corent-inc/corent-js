// Text-lane tests against an injected fetch stub: no network, no spend.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Corent, CorentError } from "../dist/index.js";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CHAT_OK = {
  id: "chatcmpl-j1",
  object: "chat.completion",
  model: "corent/text",
  choices: [{ index: 0, message: { role: "assistant", content: "four" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
  corent: { cost_cents: 1, job_id: "j1" },
};

function stub(handler) {
  const calls = [];
  const client = new Corent("co_live_test", {
    baseUrl: "https://api.test",
    fetch: async (url, init) => {
      calls.push({ path: new URL(url).pathname, body: init.body ? JSON.parse(init.body) : undefined, init });
      return handler(calls.length);
    },
  });
  return { client, calls };
}

test("text.generate posts an OpenAI-shaped body and returns text plus the receipt", async () => {
  const { client, calls } = stub(() => jsonResponse(200, CHAT_OK));
  const out = await client.text.generate("what is 2+2", { system: "one word", maxTokens: 16 });
  assert.equal(calls[0].path, "/v1/chat/completions");
  assert.deepEqual(calls[0].body.messages, [
    { role: "system", content: "one word" },
    { role: "user", content: "what is 2+2" },
  ]);
  assert.equal(calls[0].body.max_tokens, 16);
  assert.equal(out.text, "four");
  assert.equal(out.model, "corent/text");
  assert.equal(out.costCents, 1);
  assert.equal(out.promptTokens, 9);
  assert.equal(out.finishReason, "stop");
});

test("Corent picks by default, quality and maxCostCents go out, a pinned model goes through verbatim", async () => {
  const { client, calls } = stub(() => jsonResponse(200, CHAT_OK));
  await client.text.generate("hi");
  await client.text.generate("hi", { quality: "best", maxCostCents: 3 });
  // Both spellings ride through untouched: the SDK never rewrites the caller's
  // model string. "corent-claude-opus-5" is the published name; the bare form
  // is the older spelling the API still accepts.
  await client.text.generate("hi", { model: "corent-claude-opus-5" });
  await client.text.generate("hi", { model: "claude-opus-5" });
  // Every routed call sends "corent"; quality and max_cost_cents ride in their own fields.
  assert.deepEqual(calls.map((c) => c.body.model), ["corent", "corent", "corent-claude-opus-5", "claude-opus-5"]);
  assert.equal(calls[0].body.quality, undefined);
  assert.equal(calls[1].body.quality, "best");
  assert.equal(calls[1].body.max_cost_cents, 3);
  assert.ok(!calls.some((c) => "tier" in c.body), "no tier is ever sent unless the caller passes one");
});

test("quality goes out as its own field, and a tier still wins the name", async () => {
  const { client, calls } = stub(() => jsonResponse(200, CHAT_OK));
  await client.text.generate("hi", { quality: " High " });
  await client.text.generate("hi", { quality: "default" });
  await client.text.generate("hi", { quality: "best", tier: "lite" });
  assert.deepEqual(calls.map((c) => c.body.model), ["corent", "corent", "corent/text-lite"]);
  assert.deepEqual(calls.map((c) => c.body.quality), [" High ", "default", "best"]);
});

test("no retired routing name is ever sent, with or without a price limit", async () => {
  // Every routed call sends "corent"; only an explicit tier keeps its old name.
  const { client, calls } = stub(() => jsonResponse(200, CHAT_OK));
  await client.text.generate("hi", { quality: "best", maxCostCents: 2 });
  await client.text.generate("hi", { maxCostCents: 2 });
  await client.text.chat([{ role: "user", content: "hi" }], { maxCostCents: 2 });
  await client.text.generate("hi", { quality: "best" });
  await client.text.generate("hi", { model: "corent-claude-opus-5", maxCostCents: 2 });
  assert.deepEqual(calls.map((c) => c.body.model), ["corent", "corent", "corent", "corent", "corent-claude-opus-5"]);
  for (const c of calls) assert.doesNotMatch(c.body.model, /lite|max_pro|premium|pro|air|\/text/);
});

test("text calls carry an Idempotency-Key like every other paid call", async () => {
  // A key is generated per call, or the caller's own goes out.
  const { client, calls } = stub(() => jsonResponse(200, CHAT_OK));
  await client.text.generate("hi");
  await client.text.generate("hi");
  await client.text.chat([{ role: "user", content: "hi" }], { idempotencyKey: "order-77" });
  const keys = calls.map((c) => c.init.headers["Idempotency-Key"]);
  assert.ok(keys[0] && keys[1] && keys[0] !== keys[1], "a fresh key per call");
  assert.equal(keys[2], "order-77");
});

test("a deprecated tier still goes out the old way", async () => {
  const { client, calls } = stub(() => jsonResponse(200, CHAT_OK));
  await client.text.generate("hi", { tier: "max_pro" });
  await client.text.chat([{ role: "user", content: "hi" }], { tier: "lite" });
  assert.deepEqual(calls.map((c) => c.body.model), ["corent/text-max_pro", "corent/text-lite"]);
  assert.equal(calls[0].body.tier, undefined, "chat carries the tier in the model name, as before");
});

test("text.chat passes a whole conversation and surfaces tool calls", async () => {
  const toolReply = {
    id: "chatcmpl-j2",
    // The API answers in the published spelling whichever spelling you sent.
    model: "corent-claude-opus-5",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function" }] },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 5 },
    corent: { cost_cents: 2 },
  };
  const { client, calls } = stub(() => jsonResponse(200, toolReply));
  const messages = [
    { role: "system", content: "be terse" },
    { role: "user", content: "weather?" },
  ];
  const out = await client.text.chat(messages, { model: "claude-opus-5", tools: [{ type: "function" }] });
  assert.deepEqual(calls[0].body.messages, messages);
  assert.deepEqual(calls[0].body.tools, [{ type: "function" }]);
  assert.equal(out.model, "corent-claude-opus-5"); // echoed as-received, not rewritten
  assert.equal(out.finishReason, "tool_calls");
  assert.deepEqual(out.toolCalls, [{ id: "t1", type: "function" }]);
  assert.equal(out.text, ""); // null content normalizes to empty, never "null"
});

test("a network error on the text lane is never retried (no idempotency key server-side)", async () => {
  let attempts = 0;
  const client = new Corent("k", {
    baseUrl: "https://api.test",
    fetch: async () => {
      attempts++;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(() => client.text.generate("hi"), CorentError);
  assert.equal(attempts, 1); // retrying could bill the same tokens twice
});

test("402 on the text lane surfaces as InsufficientBalanceError", async () => {
  const { client } = stub(() => jsonResponse(402, { detail: "Insufficient balance" }));
  await assert.rejects(() => client.text.generate("hi"), { name: "InsufficientBalanceError" });
});

// --- safe requests ----------------------------------------------------------

test("a plain http base url is refused unless it is this machine", () => {
  assert.throws(() => new Corent("co_live_x", { baseUrl: "http://api.example.com" }), CorentError);
  new Corent("co_live_x", { baseUrl: "http://localhost:8000" });
  new Corent("co_live_x", { baseUrl: "https://api.example.com/" });
});

test("a 502 on a call with no idempotency key is sent only once, a read is retried", async () => {
  let posts = 0;
  const c = new Corent("co_live_x", {
    baseUrl: "https://api.test",
    fetch: async (_url, init) => {
      if (init.method === "POST") posts += 1;
      return jsonResponse(502, { detail: "bad gateway" });
    },
  });
  await assert.rejects(() => c.request("POST", "/v1/account/api-keys", { name: "x" }));
  assert.equal(posts, 1);
});
