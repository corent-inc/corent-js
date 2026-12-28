// Reference images, webhooks, batches, idempotency keys and chat options.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Corent, InvalidRequestError } from "../dist/index.js";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A client whose every call is recorded; `reply` decides each response. */
function stub(reply) {
  const calls = [];
  const client = new Corent("co_live_test", {
    baseUrl: "https://api.test",
    fetch: async (url, init) => {
      const call = {
        path: new URL(url).pathname,
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(init.body) : undefined,
        key: init.headers["Idempotency-Key"],
      };
      calls.push(call);
      return reply(call, calls.length);
    },
  });
  return { client, calls };
}

const DONE_IMAGE = {
  id: "j1",
  status: "completed",
  images: [{ url: "https://cdn/x.png", width: 1024, height: 1024 }],
  meta: { model: "image-routed", cost_cents: 6 },
};

test("images.generate sends reference images for character/product consistency", async () => {
  const { client, calls } = await stub(() => jsonResponse(200, DONE_IMAGE));
  const image = await client.images.generate("the same woman, on a beach", {
    quality: "best",
    referenceImageUrls: ["https://cdn/ref1.png", "https://cdn/ref2.png"],
  });
  assert.deepEqual(calls[0].body.reference_image_urls, ["https://cdn/ref1.png", "https://cdn/ref2.png"]);
  assert.equal(image.url, "https://cdn/x.png");
});

test("more than four references is rejected locally, before a request is spent", async () => {
  const { client, calls } = await stub(() => jsonResponse(200, DONE_IMAGE));
  await assert.rejects(
    () => client.images.generate("x", { referenceImageUrls: ["a", "b", "c", "d", "e"] }),
    InvalidRequestError,
  );
  assert.equal(calls.length, 0);
});

test("a webhook url returns the job handle instead of polling", async () => {
  const { client, calls } = await stub(() => jsonResponse(202, { id: "j2", status: "processing" }));
  const job = await client.images.generate("a fox", {
    webhookUrl: "https://hooks.example/corent",
    webhookSecret: "shh",
  });
  assert.equal(calls.length, 1, "the server delivers the result; the SDK must not poll");
  assert.equal(calls[0].body.webhook_url, "https://hooks.example/corent");
  assert.equal(calls[0].body.webhook_secret, "shh");
  assert.equal(calls[0].body.async, undefined, "webhook mode replaces async polling");
  assert.equal(job.id, "j2");
});

test("a caller-supplied idempotency key is used verbatim, so it survives a restart", async () => {
  const { client, calls } = await stub(() => jsonResponse(200, DONE_IMAGE));
  await client.images.generate("a fox", { idempotencyKey: "order-4417" });
  assert.equal(calls[0].key, "order-4417");
});

test("videos.generate carries style, webhooks, and the shape contract", async () => {
  const { client, calls } = await stub(() => jsonResponse(202, { id: "v1", status: "processing" }));
  const job = await client.videos.generate("a drone shot", {
    quality: "best",
    style: "cinematic",
    durationS: 8,
    resolution: "1080p",
    webhookUrl: "https://hooks.example/corent",
  });
  assert.equal(calls[0].body.style, "cinematic");
  assert.equal(calls[0].body.resolution, "1080p");
  assert.equal(calls[0].body.aspect_ratio, undefined, "an unnamed shape must stay unnamed");
  assert.equal(job.id, "v1");
  assert.equal(calls.length, 1, "webhook mode must not poll");
});

test("speech sends an idempotency key the API now honours", async () => {
  const { client, calls } = await stub(() =>
    jsonResponse(200, { id: "s1", status: "completed", audio_url: "https://cdn/a.mp3", meta: { cost_cents: 29 } }),
  );
  const speech = await client.speech.generate("hello there", { idempotencyKey: "line-7" });
  assert.equal(calls[0].key, "line-7");
  assert.equal(speech.costCents, 29);
});

test("batches submit up to 50 items and report progress", async () => {
  const { client, calls } = await stub((call) => {
    if (call.path.endsWith("/batch")) return jsonResponse(202, { batch_id: "b1", job_ids: ["j1", "j2"] });
    return jsonResponse(200, {
      batch_id: "b1", total: 2, completed: 1, failed: 0, pending: 1,
      jobs: [{ id: "j1", status: "completed" }, { id: "j2", status: "processing" }],
    });
  });

  const submitted = await client.batches.images(
    [{ prompt: "a", quality: "best", maxCostCents: 20 }, { prompt: "b", aspectRatio: "3:2" }],
    { idempotencyKey: "campaign-9" },
  );
  assert.equal(calls[0].path, "/v1/images/generate/batch");
  assert.equal(calls[0].key, "campaign-9", "a batch retry without a key would buy 50 more generations");
  assert.equal(calls[0].body.items.length, 2);
  assert.deepEqual(calls[0].body.items[0], { prompt: "a", quality: "best", max_cost_cents: 20 });
  assert.equal(calls[0].body.items[1].aspect_ratio, "3:2");
  assert.deepEqual(submitted.jobIds, ["j1", "j2"]);

  await client.batches.videos([{ prompt: "clip", durationS: 5, resolution: "720p" }]);
  assert.equal(calls[1].path, "/v1/videos/generate/batch");
  assert.equal(calls[1].body.items[0].duration_s, 5);

  const progress = await client.batches.progress("b1");
  assert.equal(calls[2].path, "/v1/batches/b1");
  assert.equal(progress.completed, 1);
  assert.equal(progress.pending, 1);
});

test("an oversized batch is refused locally", async () => {
  const { client, calls } = await stub(() => jsonResponse(202, {}));
  const items = Array.from({ length: 51 }, (_, i) => ({ prompt: `p${i}` }));
  await assert.rejects(() => client.batches.images(items), InvalidRequestError);
  assert.equal(calls.length, 0);
});

test("balance() reports what a new request can actually spend", async () => {
  const { client } = await stub(() =>
    jsonResponse(200, { balance_cents: 1000, held_cents: 250, available_cents: 750 }),
  );
  const balance = await client.balance();
  assert.equal(balance.availableCents, 750);
  assert.equal(balance.heldCents, 250);
});

test("text options cover the whole chat contract", async () => {
  const { client, calls } = await stub(() =>
    jsonResponse(200, {
      id: "c1", model: "corent/text",
      choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
      usage: {}, corent: { cost_cents: 1 },
    }),
  );
  await client.text.chat([{ role: "user", content: "hi" }], {
    quality: "best",
    maxCompletionTokens: 256,
    toolChoice: "required",
    tools: [{ type: "function", function: { name: "f" } }],
    responseFormat: { type: "json_object" },
  });
  assert.equal(calls[0].body.max_completion_tokens, 256);
  assert.equal(calls[0].body.tool_choice, "required");
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
});

// --- per-request settings ---------------------------------------------------

test("images.generate carries every new setting", async () => {
  const { client, calls } = await stub(() => jsonResponse(200, DONE_IMAGE));
  await client.images.generate("a logo", {
    seed: 42,
    negativePrompt: "text, watermark",
    sourceImageUrl: "https://cdn/base.png",
    strength: 0.4,
    outputFormat: "png",
    transparent: true,
    width: 1536,
    height: 1024,
    enhancePrompt: false,
  });
  const body = calls[0].body;
  assert.equal(body.seed, 42);
  assert.equal(body.negative_prompt, "text, watermark");
  assert.equal(body.source_image_url, "https://cdn/base.png");
  assert.equal(body.strength, 0.4);
  assert.equal(body.transparent, true);
  assert.equal(body.width, 1536);
  assert.equal(body.enhance_prompt, false);
});

test("generateMany returns every image and the total charge", async () => {
  const { client, calls } = await stub(() =>
    jsonResponse(200, {
      id: "j1",
      status: "completed",
      images: [{ url: "https://cdn/a.png" }, { url: "https://cdn/b.png" }, { url: "https://cdn/c.png" }],
      meta: { model: "image-routed", cost_cents: 18 },
    }),
  );
  const out = await client.images.generateMany("a fox", 3, { quality: "best" });
  assert.equal(calls[0].body.n, 3);
  assert.equal(calls[0].body.quality, "best");
  assert.equal(out.images.length, 3);
  assert.equal(out.totalCostCents, 18, "the charge is the total for every image that landed");
});

test("generateMany refuses counts that belong to generate() or exceed the cap", async () => {
  const { client, calls } = await stub(() => jsonResponse(200, DONE_IMAGE));
  await assert.rejects(() => client.images.generateMany("x", 1), InvalidRequestError);
  await assert.rejects(() => client.images.generateMany("x", 11), InvalidRequestError);
  assert.equal(calls.length, 0);
});

test("videos.generate can ask for sound, an end frame and a camera move", async () => {
  const { client, calls } = await stub(() => jsonResponse(202, { id: "v1", status: "processing" }));
  await client.videos.generate("a drone shot", {
    audio: true,
    endImageUrl: "https://cdn/last.png",
    camera: "orbit_left",
    negativePrompt: "text",
    seed: 7,
    fps: 24,
    wait: false,
  });
  const body = calls[0].body;
  assert.equal(body.audio, true);
  assert.equal(body.end_image_url, "https://cdn/last.png");
  assert.equal(body.camera, "orbit_left");
  assert.equal(body.seed, 7);
  assert.equal(body.fps, 24);
});

test("speech can shape the delivery", async () => {
  const { client, calls } = await stub(() =>
    jsonResponse(200, { id: "s1", audio_url: "https://cdn/a.mp3", meta: { cost_cents: 29 } }),
  );
  await client.speech.generate("hello", { stability: 0.3, similarity: 0.8, speed: 1.1, language: "en" });
  const body = calls[0].body;
  assert.equal(body.stability, 0.3);
  assert.equal(body.similarity, 0.8);
  assert.equal(body.speed, 1.1);
  assert.equal(body.language, "en");
});

test("voices() lists what speech.generate will accept", async () => {
  const { client, calls } = await stub(() =>
    jsonResponse(200, { voices: [{ voice_id: "abc12345", name: "Narrator" }], count: 1 }),
  );
  const voices = await client.voices();
  assert.equal(calls[0].path, "/v1/voices");
  assert.equal(voices[0].voice_id, "abc12345");
});

test("jobs.cancel stops a job and says whether it caught it", async () => {
  const { client, calls } = await stub(() =>
    jsonResponse(200, { id: "j1", status: "cancelled", cancelled: true, cost_cents: 0 }),
  );
  const out = await client.jobs.cancel("j1");
  assert.equal(calls[0].path, "/v1/jobs/j1/cancel");
  assert.equal(calls[0].method, "POST");
  assert.equal(out.cancelled, true);
});
