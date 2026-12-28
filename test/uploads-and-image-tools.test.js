// Uploads, customerId on every generating call, and the image tools
// (upscale, remove-background, edit).
// Against an injected fetch stub: no network, no spend.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Corent, InvalidRequestError } from "../dist/index.js";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Records every call. JSON bodies are parsed; a FormData body is kept as-is. */
function stub(reply) {
  const calls = [];
  const client = new Corent("co_live_test", {
    baseUrl: "https://api.test",
    fetch: async (url, init) => {
      const u = new URL(url);
      const call = {
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        method: init.method ?? "GET",
        headers: init.headers,
        form: init.body instanceof FormData ? init.body : undefined,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        key: init.headers["Idempotency-Key"],
      };
      calls.push(call);
      return reply(call, calls.length);
    },
  });
  return { client, calls };
}

const UPLOADED = { url: "https://cdn/u/abc.png", id: "up_abc", content_type: "image/png", bytes: 4 };
const DONE_IMAGE = {
  id: "j1", status: "completed",
  images: [{ url: "https://cdn/x.png", width: 1024, height: 1024 }],
  meta: { model: "image-pro", cost_cents: 6 },
};
const TOOL_DONE = {
  id: "t1", status: "completed",
  images: [{ url: "https://cdn/big.png", width: 0, height: 0 }],
  meta: { model: "image-upscale", cost_cents: 3, duration_ms: 900 },
};
const CHAT_OK = {
  id: "c1", model: "corent/text",
  choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
  usage: {}, corent: { cost_cents: 1 },
};

// --- uploads ----------------------------------------------------------------

test("upload sends multipart from a file path and sniffs the type from the extension", async () => {
  const dir = await mkdtemp(join(tmpdir(), "corent-"));
  const path = join(dir, "mask.png");
  await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const { client, calls } = stub(() => jsonResponse(200, UPLOADED));
  const up = await client.upload(path);
  const call = calls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.path, "/v1/uploads");
  assert.equal(call.headers["Content-Type"], undefined, "fetch must set the multipart boundary itself");
  const file = call.form.get("file");
  assert.equal(file.name, "mask.png");
  assert.equal(file.type, "image/png");
  assert.equal(file.size, 4);
  assert.deepEqual(up, { url: "https://cdn/u/abc.png", id: "up_abc", contentType: "image/png", bytes: 4 });
});

test("upload takes raw bytes with an explicit type, and a Blob with its own", async () => {
  const { client, calls } = stub(() => jsonResponse(200, UPLOADED));
  await client.upload(new Uint8Array([1, 2, 3]), { contentType: "image/webp", filename: "a.webp", customerId: "acme" });
  assert.equal(calls[0].form.get("file").name, "a.webp");
  assert.equal(calls[0].form.get("file").type, "image/webp");
  assert.equal(calls[0].form.get("customer_id"), "acme");

  await client.upload(new Blob([new Uint8Array([1])], { type: "audio/mpeg" }));
  assert.equal(calls[1].form.get("file").type, "audio/mpeg");
  assert.equal(calls[1].form.get("customer_id"), null);

  await client.upload(new Uint8Array([1]));
  assert.equal(calls[2].form.get("file").type, "application/octet-stream", "untyped bytes stay untyped");
});

test("upload refuses more than 25 MB before sending", async () => {
  const { client, calls } = stub(() => jsonResponse(200, UPLOADED));
  await assert.rejects(() => client.upload(new Uint8Array(25 * 1024 * 1024 + 1)), InvalidRequestError);
  assert.equal(calls.length, 0);
});

test("an uploaded url is usable as a reference", async () => {
  const { client, calls } = stub((call) => jsonResponse(200, call.path === "/v1/uploads" ? UPLOADED : DONE_IMAGE));
  const up = await client.upload(new Uint8Array([1]), { filename: "her.png" });
  await client.images.generate("the same woman, on a beach", { quality: "best", referenceImageUrls: [up.url] });
  assert.deepEqual(calls[1].body.reference_image_urls, ["https://cdn/u/abc.png"]);
});

// --- customerId on every generating call ------------------------------------

test("customerId rides on image, video, speech and text as customer_id", async () => {
  const { client, calls } = stub((call) => {
    if (call.path === "/v1/chat/completions") return jsonResponse(200, CHAT_OK);
    if (call.path === "/v1/audio/speech") return jsonResponse(200, { id: "s1", audio_url: "https://cdn/a.mp3", meta: {} });
    if (call.path === "/v1/videos/generate") return jsonResponse(202, { id: "v1", status: "processing" });
    return jsonResponse(200, DONE_IMAGE);
  });
  await client.images.generate("a fox", { customerId: "cust_1" });
  await client.images.generateMany("a fox", 2, { customerId: "cust_2" });
  await client.videos.generate("a fox runs", { customerId: "cust_3", wait: false });
  await client.speech.generate("hello", { customerId: "cust_4" });
  await client.text.generate("hi", { customerId: "cust_5" });
  await client.text.chat([{ role: "user", content: "hi" }], { customerId: "cust_6" });
  assert.deepEqual(
    calls.map((c) => c.body.customer_id),
    ["cust_1", "cust_2", "cust_3", "cust_4", "cust_5", "cust_6"],
  );
});

test("customer_id is absent when not given, and a bad one is refused locally", async () => {
  const { client, calls } = stub(() => jsonResponse(200, DONE_IMAGE));
  await client.images.generate("a fox");
  assert.equal("customer_id" in calls[0].body, false);
  await assert.rejects(() => client.images.generate("a fox", { customerId: "" }), InvalidRequestError);
  await assert.rejects(() => client.images.generate("a fox", { customerId: "x".repeat(129) }), InvalidRequestError);
  assert.equal(calls.length, 1);
});

test("batches take a default customer and a per-item override", async () => {
  const { client, calls } = stub(() => jsonResponse(202, { batch_id: "b1", job_ids: ["j1", "j2"] }));
  await client.batches.images(
    [{ prompt: "a" }, { prompt: "b", customerId: "vip" }],
    { customerId: "shared" },
  );
  assert.equal(calls[0].body.customer_id, "shared");
  assert.equal(calls[0].body.items[0].customer_id, undefined);
  assert.equal(calls[0].body.items[1].customer_id, "vip");

  await client.batches.videos([{ prompt: "clip", customerId: "v_cust" }]);
  assert.equal(calls[1].body.items[0].customer_id, "v_cust");
  assert.equal(calls[1].body.customer_id, undefined);
});

test("usage() can be filtered by customer", async () => {
  const { client, calls } = stub(() => jsonResponse(200, { total_spent_cents: 12 }));
  await client.usage();
  await client.usage({ customerId: "acme co" });
  assert.deepEqual(calls[0].query, {});
  assert.equal(calls[1].path, "/v1/account/usage");
  assert.deepEqual(calls[1].query, { customer_id: "acme co" });
});

// --- image tools ------------------------------------------------------------

test("upscale posts the url and optional guidance with an idempotency key", async () => {
  const { client, calls } = stub(() => jsonResponse(200, TOOL_DONE));
  const out = await client.images.upscale("https://cdn/small.png", {
    prompt: "keep the film grain", idempotencyKey: "up-1", customerId: "c9",
  });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/v1/images/upscale");
  assert.deepEqual(calls[0].body, { image_url: "https://cdn/small.png", prompt: "keep the film grain", customer_id: "c9" });
  assert.equal(calls[0].key, "up-1");
  assert.equal(out.id, "t1");
  assert.equal(out.url, "https://cdn/big.png");
  assert.equal(out.model, "image-upscale");
  assert.equal(out.costCents, 3);
  assert.equal(out.width, undefined, "0 from the API means unmeasured, not 0 pixels");
});

// A setting that was not used must be visible to the caller.
test("a setting the serving route could not use is on the result", async () => {
  const ignored = { ...TOOL_DONE, meta: { ...TOOL_DONE.meta, unsupported_options: ["prompt"] } };
  const { client } = stub(() => jsonResponse(200, ignored));
  const out = await client.images.upscale("https://cdn/small.png", { prompt: "keep the film grain" });
  assert.deepEqual(out.unsupportedOptions, ["prompt"]);
});

test("nothing is listed when every setting was used", async () => {
  const { client } = stub(() => jsonResponse(200, TOOL_DONE));
  const out = await client.images.upscale("https://cdn/small.png");
  assert.equal(out.unsupportedOptions, undefined);
});

test("a generated image carries the same list", async () => {
  const dropped = { ...DONE_IMAGE, meta: { ...DONE_IMAGE.meta, unsupported_options: ["negative_prompt"] } };
  const first = stub(() => jsonResponse(200, dropped));
  assert.deepEqual((await first.client.images.generate("a fox")).unsupportedOptions, ["negative_prompt"]);
  const second = stub(() => jsonResponse(200, DONE_IMAGE));
  assert.equal((await second.client.images.generate("a fox")).unsupportedOptions, undefined);
});

test("removeBackground and edit hit their routes", async () => {
  const { client, calls } = stub(() => jsonResponse(200, TOOL_DONE));
  await client.images.removeBackground("https://cdn/product.jpg");
  assert.equal(calls[0].path, "/v1/images/remove-background");
  assert.deepEqual(calls[0].body, { image_url: "https://cdn/product.jpg" });
  assert.ok(calls[0].key, "tools are billed, so a retry must carry a key");

  // tier is deprecated here (it never changed anything) but still goes out.
  await client.images.edit("https://cdn/ad.png", "https://cdn/mask.png", "a red can", { tier: "pro" });
  assert.equal(calls[1].path, "/v1/images/edit");
  assert.deepEqual(calls[1].body, {
    image_url: "https://cdn/ad.png", mask_url: "https://cdn/mask.png", prompt: "a red can", tier: "pro",
  });

  await client.images.edit("https://cdn/ad.png", "https://cdn/mask.png", "a red can");
  assert.equal(calls[2].body.tier, undefined, "tier is only sent when named");
});
