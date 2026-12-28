// Every generate call takes quality "best" and
// maxCostCents; tier still goes out but is @deprecated; receipts carry
// quality, qualitySource, hint and modelFromPrompt; API keys can be listed,
// created, changed (PATCH) and revoked. Injected fetch only: no network, no spend.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Corent, InvalidRequestError } from "../dist/index.js";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stub(reply) {
  const calls = [];
  const client = new Corent("co_live_test", {
    baseUrl: "https://api.test",
    fetch: async (url, init) => {
      const call = {
        path: new URL(url).pathname,
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(init.body) : undefined,
        ua: init.headers["User-Agent"],
      };
      calls.push(call);
      return reply(call, calls.length);
    },
  });
  return { client, calls };
}

const RECEIPT = {
  quality: "best",
  quality_source: "prompt",
  hint: "You asked for Seedance 2.5 in your prompt, so we used it.",
  model_from_prompt: { name: "Seedance 2.5", used: true, reason: null },
};

const DONE_IMAGE = {
  id: "j1",
  status: "completed",
  images: [{ url: "https://cdn/x.png", width: 1024, height: 1024 }],
  meta: { model: "image-routed", cost_cents: 6, ...RECEIPT },
};

test("version 0.10.0 rides on every request", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, "0.10.0");
  const { client, calls } = stub(() => jsonResponse(200, { balance_cents: 1 }));
  await client.balanceCents();
  assert.equal(calls[0].ua, "corent-js/0.10.0");
});

test("quality and maxCostCents go out as quality and max_cost_cents; nothing extra by default", async () => {
  const { client, calls } = stub(() => jsonResponse(200, DONE_IMAGE));
  await client.images.generate("a fox", { quality: "best", maxCostCents: 20 });
  await client.images.generate("a fox");
  assert.equal(calls[0].body.quality, "best");
  assert.equal(calls[0].body.max_cost_cents, 20);
  assert.equal("quality" in calls[1].body, false);
  assert.equal("max_cost_cents" in calls[1].body, false);
  assert.ok(!calls.some((c) => "tier" in c.body));
});

test("the receipt comes back on the result", async () => {
  const { client } = stub(() => jsonResponse(200, DONE_IMAGE));
  const image = await client.images.generate("use seedance 2.5: a fox");
  assert.equal(image.quality, "best");
  assert.equal(image.qualitySource, "prompt");
  assert.match(image.hint, /^You asked for Seedance 2\.5/);
  assert.deepEqual(image.modelFromPrompt, { name: "Seedance 2.5", used: true, reason: undefined });
});

test("a response without the new fields leaves them undefined", async () => {
  const { client } = stub(() =>
    jsonResponse(200, { id: "j1", status: "completed", images: [{ url: "https://cdn/x.png" }], meta: { cost_cents: 6 } }),
  );
  const image = await client.images.generate("a fox");
  assert.equal(image.quality, undefined);
  assert.equal(image.hint, undefined);
  assert.equal(image.modelFromPrompt, undefined);
});

test("video, speech and text take the options and return the receipt", async () => {
  const { client, calls } = stub((call) => {
    if (call.path === "/v1/videos/generate") return jsonResponse(202, { id: "v1", status: "processing" });
    if (call.path.startsWith("/v1/jobs/")) {
      return jsonResponse(200, {
        id: "v1", status: "completed", videos: [{ url: "https://cdn/v.mp4" }],
        meta: { model: "video-routed", cost_cents: 52 }, ...RECEIPT,
      });
    }
    if (call.path === "/v1/audio/speech") {
      return jsonResponse(200, {
        id: "s1", status: "completed", audio_url: "https://cdn/a.mp3",
        meta: { cost_cents: 30, hint: "Made with best quality." },
      });
    }
    return jsonResponse(200, {
      id: "c1", model: "corent/text",
      choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: {},
      corent: { cost_cents: 1, quality: "default", quality_source: "key",
                hint: 'Made with Corent\'s default. Add "quality": "best" for top quality.' },
    });
  });
  const video = await client.videos.generate("a fox runs", { quality: "best", maxCostCents: 90, webhookUrl: undefined });
  const speech = await client.speech.generate("hello", { quality: "best", maxCostCents: 40 });
  const text = await client.text.generate("hi", { maxCostCents: 2 });

  assert.equal(calls[0].body.quality, "best");
  assert.equal(calls[0].body.max_cost_cents, 90);
  const speechCall = calls.find((c) => c.path === "/v1/audio/speech");
  assert.equal(speechCall.body.quality, "best");
  assert.equal(speechCall.body.max_cost_cents, 40);
  const chatCall = calls.at(-1);
  assert.equal(chatCall.body.model, "corent", "the one routed name, never a retired spelling");
  assert.equal(chatCall.body.max_cost_cents, 2);
  assert.equal(video.qualitySource, "prompt");
  assert.equal(video.modelFromPrompt.used, true);
  assert.equal(speech.hint, "Made with best quality.");
  assert.equal(text.quality, "default");
  assert.equal(text.qualitySource, "key");
  assert.match(text.hint, /"quality": "best"/);
  assert.equal("modelFromPrompt" in text, false, "chat never reads a model out of a prompt");
});

test("edit and extend pass the price limit through", async () => {
  const { client, calls } = stub(() => jsonResponse(202, { id: "v1", status: "processing" }));
  await client.videos.edit("Replace the car in @Video 1", "https://cdn/a.mp4", { maxCostCents: 150, wait: false });
  await client.videos.extend("then it rains", "https://cdn/a.mp4", { maxCostCents: 150, wait: false });
  assert.deepEqual(calls.map((c) => c.body.max_cost_cents), [150, 150]);
});

test("a bad price limit is refused before anything is sent", async () => {
  const { client, calls } = stub(() => jsonResponse(200, DONE_IMAGE));
  for (const bad of [0, -5, 1.5, "10"]) {
    await assert.rejects(() => client.images.generate("a fox", { maxCostCents: bad }), InvalidRequestError);
    await assert.rejects(() => client.batches.images([{ prompt: "a", maxCostCents: bad }]), InvalidRequestError);
  }
  assert.equal(calls.length, 0);
});

test("a deprecated tier still goes out everywhere it used to", async () => {
  const { client, calls } = stub((call) => {
    if (call.path.endsWith("/batch")) return jsonResponse(202, { batch_id: "b1", job_ids: ["j1"] });
    if (call.path === "/v1/videos/generate") return jsonResponse(202, { id: "v1", status: "processing" });
    return jsonResponse(200, DONE_IMAGE);
  });
  await client.images.generate("a fox", { tier: "pro" });
  await client.images.generateMany("a fox", 2, { tier: "pro" });
  await client.videos.generate("a fox runs", { tier: "premium", wait: false });
  await client.batches.images([{ prompt: "a", tier: "air" }]);
  await client.batches.videos([{ prompt: "a", tier: "pro" }]);
  assert.deepEqual(
    [calls[0].body.tier, calls[1].body.tier, calls[2].body.tier, calls[3].body.items[0].tier, calls[4].body.items[0].tier],
    ["pro", "pro", "premium", "air", "pro"],
  );
});

test("tier and tiers() are marked @deprecated in the published types", () => {
  const dts = readFileSync(new URL("../dist/index.d.ts", import.meta.url), "utf8");
  const deprecatedTier = /@deprecated[^*]*?(?:\*[^/][^*]*?)*\*\/\s*tier\?:/;
  assert.match(dts, deprecatedTier, "RoutingOptions.tier must carry @deprecated");
  assert.match(dts, /@deprecated[\s\S]{0,300}?tiers\(\): Promise/, "tiers() must carry @deprecated");
  assert.match(dts, /quality\?: Quality;/);
  assert.match(dts, /maxCostCents\?: number;/);
  assert.match(dts, /updateApiKey\(keyId: string, changes: ApiKeyChanges\): Promise<ApiKey>;/);
});

// --- API keys ---------------------------------------------------------------

const KEY_ROW = {
  id: "k1", name: "prod", key_prefix: "co_live_ab12", scopes: null, allowed_models: null,
  default_quality: null, default_max_cost_cents: null, kind: "api",
  created_at: "2026-10-21T10:00:00Z", last_used_at: null, revoked_at: null,
};

test("createApiKey is full access unless told otherwise", async () => {
  const { client, calls } = stub(() => jsonResponse(200, { ...KEY_ROW, api_key: "co_live_secret" }));
  const key = await client.createApiKey({ name: "prod" });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/v1/account/api-keys");
  assert.deepEqual(calls[0].body, { name: "prod" }, "nothing restricted by default");
  assert.equal(key.apiKey, "co_live_secret");
  assert.equal(key.keyPrefix, "co_live_ab12");

  await client.createApiKey({ name: "batch", defaultQuality: "best", defaultMaxCostCents: 50 });
  assert.deepEqual(calls[1].body, { name: "batch", default_quality: "best", default_max_cost_cents: 50 });
});

test("updateApiKey patches only what was passed, and null clears", async () => {
  const { client, calls } = stub(() => jsonResponse(200, { ...KEY_ROW, default_quality: "best" }));
  const key = await client.updateApiKey("k1", { defaultQuality: "best" });
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].path, "/v1/account/api-keys/k1");
  assert.deepEqual(calls[0].body, { default_quality: "best" });
  assert.equal(key.defaultQuality, "best");

  await client.updateApiKey("k1", { defaultQuality: null, defaultMaxCostCents: null });
  assert.deepEqual(calls[1].body, { default_quality: null, default_max_cost_cents: null });

  await client.updateApiKey("k1", { name: "renamed", scopes: ["image", "video"], allowedModels: [] });
  assert.deepEqual(calls[2].body, { name: "renamed", scopes: ["image", "video"], allowed_models: [] });
});

test("updateApiKey refuses nothing to change and a bad cap locally", async () => {
  const { client, calls } = stub(() => jsonResponse(200, KEY_ROW));
  await assert.rejects(() => client.updateApiKey("k1", {}), /at least one/);
  await assert.rejects(() => client.updateApiKey("k1", { defaultMaxCostCents: 0 }), InvalidRequestError);
  await assert.rejects(() => client.createApiKey({ defaultMaxCostCents: -1 }), InvalidRequestError);
  assert.equal(calls.length, 0);
});

test("listApiKeys and revokeApiKey", async () => {
  const { client, calls } = stub((call) =>
    call.method === "DELETE" ? jsonResponse(200, { revoked: true }) : jsonResponse(200, [KEY_ROW]),
  );
  const keys = await client.listApiKeys();
  assert.deepEqual(keys.map((k) => k.id), ["k1"]);
  assert.equal(keys[0].apiKey, undefined);
  assert.equal(await client.revokeApiKey("k1"), true);
  assert.equal(calls[1].method, "DELETE");
  assert.equal(calls[1].path, "/v1/account/api-keys/k1");
});

test("the published types and docs carry no tier words outside the deprecated alias, and no dashes", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  // Every JSDoc block, minus the ones that document the deprecated alias.
  const docs = (src.match(/\/\*\*[\s\S]*?\*\//g) ?? []).filter((d) => !d.includes("@deprecated"));
  for (const doc of docs) {
    assert.ok(!/[–—]/.test(doc), `dash in: ${doc.slice(0, 80)}`);
    assert.ok(!/\b(air|lite|premium|max_pro)\b/.test(doc), `tier word in: ${doc.slice(0, 80)}`);
  }
});

test("video batch items carry their own model, audio and seed", async () => {
  // A video batch item takes a model, audio and seed exactly like a single clip.
  const { client, calls } = stub(() => jsonResponse(202, { batch_id: "b1", job_ids: ["j1", "j2"] }));
  await client.batches.videos([
    { prompt: "a fox", model: "corent-seedance-2.5", audio: true, seed: 7, durationS: 5 },
    { prompt: "a heron", audio: false, seed: 0 },
  ]);
  const items = calls[0].body.items;
  assert.deepEqual(items[0], { prompt: "a fox", model: "corent-seedance-2.5", audio: true, seed: 7, duration_s: 5 });
  assert.deepEqual(items[1], { prompt: "a heron", audio: false, seed: 0 });
});
