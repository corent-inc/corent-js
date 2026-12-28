// Video references (@Image 1 / @Video 1 / @Audio 1),
// videos.edit(), videos.extend(), returnLastFrame -> lastFrameUrl, and the
// three API rules mirrored locally so a bad request never costs a round trip.
// Against an injected fetch stub: no network, no spend.
import assert from "node:assert/strict";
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
        key: init.headers["Idempotency-Key"],
      };
      calls.push(call);
      return reply(call, calls.length);
    },
  });
  return { client, calls };
}

const STARTED = { id: "v1", status: "processing", task: "reference", last_frame_url: null };
const DONE = {
  id: "v1",
  status: "completed",
  task: "reference",
  duration_s: 8,
  last_frame_url: "https://cdn/v1-last.png",
  videos: [{ url: "https://cdn/v1.mp4", width: 1280, height: 720, resolution: "720p", duration_s: 8 }],
  meta: { model: "corent-seedance-2.5", cost_cents: 84 },
};
const submitThenDone = (call) => (call.method === "POST" ? jsonResponse(202, STARTED) : jsonResponse(200, DONE));
const posts = (calls) => calls.filter((c) => c.method === "POST");

// --- generate: the new fields ------------------------------------------------

test("videos.generate sends every reference field and reads back the last frame, task and actual length", async () => {
  const { client, calls } = stub(submitThenDone);
  const video = await client.videos.generate("@Image 1 walks through the market while @Audio 1 plays", {
    model: "corent-seedance-2.5",
    referenceImageUrls: ["https://cdn/hero.png"],
    referenceVideoUrls: ["https://cdn/motion.mp4"],
    referenceAudioUrls: ["https://cdn/beat.mp3"],
    task: "reference",
    returnLastFrame: true,
    outputFormat: "mov",
    aspectRatio: "adaptive",
    durationS: 8,
  });
  const body = calls[0].body;
  assert.equal(calls[0].path, "/v1/videos/generate");
  assert.ok(calls[0].key, "a paid call must carry an Idempotency-Key");
  assert.deepEqual(body.reference_image_urls, ["https://cdn/hero.png"]);
  assert.deepEqual(body.reference_video_urls, ["https://cdn/motion.mp4"]);
  assert.deepEqual(body.reference_audio_urls, ["https://cdn/beat.mp3"]);
  assert.equal(body.task, "reference");
  assert.equal(body.return_last_frame, true);
  assert.equal(body.output_format, "mov");
  assert.equal(body.aspect_ratio, "adaptive");
  assert.equal(video.url, "https://cdn/v1.mp4");
  assert.equal(video.lastFrameUrl, "https://cdn/v1-last.png");
  assert.equal(video.task, "reference");
  assert.equal(video.durationS, 8);
  assert.equal(video.model, "corent-seedance-2.5");
});

test("reference fields are absent when not given", async () => {
  const { client, calls } = stub(submitThenDone);
  await client.videos.generate("a fox runs", { quality: "best" });
  for (const key of ["reference_image_urls", "reference_video_urls", "reference_audio_urls", "task", "return_last_frame", "output_format"]) {
    assert.equal(key in calls[0].body, false, `${key} must not be sent`);
  }
});

test("the job handle carries lastFrameUrl, task and durationS once completed", async () => {
  const { client } = stub(submitThenDone);
  const job = await client.videos.generate("x", { returnLastFrame: true, wait: false });
  assert.equal(job.status, "processing");
  assert.equal(job.lastFrameUrl, undefined);
  const done = await client.jobs.wait(job.id);
  assert.equal(done.lastFrameUrl, "https://cdn/v1-last.png");
  assert.equal(done.task, "reference");
  assert.equal(done.durationS, 8);
  const got = await client.jobs.get(job.id);
  assert.equal(got.lastFrameUrl, "https://cdn/v1-last.png");
});

test("the next shot starts from the previous clip's last frame", async () => {
  const { client, calls } = stub(submitThenDone);
  const first = await client.videos.generate("@Image 1 opens the door", {
    model: "corent-seedance-2.5", referenceImageUrls: ["https://cdn/hero.png"], returnLastFrame: true,
  });
  await client.videos.generate("she steps inside", { imageUrl: first.lastFrameUrl, returnLastFrame: true });
  const second = posts(calls)[1].body;
  assert.equal(second.image_url, "https://cdn/v1-last.png");
  assert.equal("reference_image_urls" in second, false);
  assert.equal("aspect_ratio" in second, false);
});

test("reference caps and the task vocabulary are enforced locally", async () => {
  const { client, calls } = stub(submitThenDone);
  const many = (n) => Array.from({ length: n }, (_, i) => `https://cdn/${i}`);
  for (const [key, n] of [["referenceImageUrls", 31], ["referenceVideoUrls", 11], ["referenceAudioUrls", 11]]) {
    await assert.rejects(() => client.videos.generate("x", { [key]: many(n) }), InvalidRequestError);
    await assert.rejects(() => client.videos.generate("x", { [key]: [] }), InvalidRequestError);
  }
  await assert.rejects(
    () => client.videos.generate("x", { task: "remix", referenceVideoUrls: ["https://cdn/s.mp4"] }),
    InvalidRequestError,
  );
  assert.equal(calls.length, 0);
});

// --- the three rules ---------------------------------------------------------

test("rule 1: first/last frame and references cannot be mixed", async () => {
  const { client, calls } = stub(submitThenDone);
  await assert.rejects(
    () => client.videos.generate("x", { imageUrl: "https://cdn/first.png", referenceImageUrls: ["https://cdn/h.png"] }),
    /cannot be combined/,
  );
  await assert.rejects(
    () => client.videos.generate("x", { endImageUrl: "https://cdn/last.png", referenceAudioUrls: ["https://cdn/a.mp3"] }),
    /cannot be combined/,
  );
  assert.equal(calls.length, 0);
});

test("rule 2: an edit keeps the source length, so durationS is refused", async () => {
  const { client, calls } = stub(submitThenDone);
  await assert.rejects(
    () => client.videos.generate("replace the car in @Video 1", {
      task: "edit", referenceVideoUrls: ["https://cdn/s.mp4"], durationS: 5,
    }),
    /durationS/,
  );
  await assert.rejects(
    () => client.videos.edit("replace the car in @Video 1", "https://cdn/s.mp4", { durationS: 5 }),
    /durationS/,
  );
  assert.equal(calls.length, 0);
});

test("rule 3: first/last-frame, edit and extend take no aspectRatio other than adaptive", async () => {
  const { client, calls } = stub(submitThenDone);
  await assert.rejects(
    () => client.videos.generate("x", { imageUrl: "https://cdn/first.png", aspectRatio: "16:9" }),
    /aspectRatio/,
  );
  await assert.rejects(() => client.videos.edit("change @Video 1", "https://cdn/s.mp4", { aspectRatio: "9:16" }), /aspectRatio/);
  await assert.rejects(() => client.videos.extend("continue", "https://cdn/s.mp4", { aspectRatio: "1:1" }), /aspectRatio/);
  assert.equal(calls.length, 0);
  await client.videos.generate("x", { imageUrl: "https://cdn/first.png", aspectRatio: "adaptive" });
  assert.equal(calls[0].body.aspect_ratio, "adaptive");
});

test("edit and extend need a reference video", async () => {
  const { client, calls } = stub(submitThenDone);
  for (const task of ["edit", "extend"]) {
    await assert.rejects(() => client.videos.generate(`${task} it`, { task }), /referenceVideoUrls/);
  }
  assert.equal(calls.length, 0);
});

// --- edit() / extend() -------------------------------------------------------

test("videos.edit sets task, the source as @Video 1, and the default model", async () => {
  const { client, calls } = stub(submitThenDone);
  const video = await client.videos.edit("Replace the red car in @Video 1 with a blue bicycle", "https://cdn/src.mp4", {
    referenceImageUrls: ["https://cdn/bike.png"],
    referenceAudioUrls: ["https://cdn/bell.mp3"],
    returnLastFrame: true,
    idempotencyKey: "edit-1",
  });
  const body = calls[0].body;
  assert.equal(calls[0].path, "/v1/videos/generate");
  assert.equal(calls[0].key, "edit-1");
  assert.equal(body.task, "edit");
  assert.deepEqual(body.reference_video_urls, ["https://cdn/src.mp4"]);
  assert.deepEqual(body.reference_image_urls, ["https://cdn/bike.png"]);
  assert.deepEqual(body.reference_audio_urls, ["https://cdn/bell.mp3"]);
  assert.equal(body.model, "corent-seedance-2.5");
  assert.equal(body.return_last_frame, true);
  assert.equal("duration_s" in body, false);
  assert.equal("aspect_ratio" in body, false);
  assert.equal(video.url, "https://cdn/v1.mp4");

  await client.videos.edit("remove the logo from @Video 1", "https://cdn/src.mp4", { model: "corent-seedance-2.0", wait: false });
  assert.equal(posts(calls).at(-1).body.model, "corent-seedance-2.0", "a named model is honoured");
});

test("videos.extend folds the direction into the prompt", async () => {
  const { client, calls } = stub(submitThenDone);
  await client.videos.extend("she reaches the door and knocks", "https://cdn/src.mp4", { durationS: 5, wait: false });
  let body = calls[0].body;
  assert.equal(body.task, "extend");
  assert.equal(body.prompt, "Extend @Video 1 forward. she reaches the door and knocks");
  assert.deepEqual(body.reference_video_urls, ["https://cdn/src.mp4"]);
  assert.equal(body.duration_s, 5);
  assert.equal(body.model, "corent-seedance-2.5");
  assert.ok(calls[0].key);

  await client.videos.extend("how she got there", "https://cdn/src.mp4", { direction: "backward", wait: false });
  body = calls[1].body;
  assert.equal(body.prompt, "Extend @Video 1 backward. how she got there");
  assert.equal("duration_s" in body, false);

  await assert.rejects(() => client.videos.extend("x", "https://cdn/src.mp4", { direction: "sideways" }), /direction/);
  assert.equal(calls.length, 2);
});

test("an incapable model's 400 is an InvalidRequestError", async () => {
  const { client } = stub(() => jsonResponse(400, { detail: "corent-veo-3 does not support video edit" }));
  await assert.rejects(
    () => client.videos.edit("remove the hat from @Video 1", "https://cdn/src.mp4", { model: "corent-veo-3" }),
    (err) => err instanceof InvalidRequestError && /does not support/.test(err.message),
  );
});

// --- batches -----------------------------------------------------------------

test("video batch items take the reference fields and are checked item by item", async () => {
  const { client, calls } = stub(() => jsonResponse(202, { batch_id: "b1", job_ids: ["j1", "j2"] }));
  await client.batches.videos([
    {
      prompt: "@Image 1 at the beach", model: "corent-seedance-2.5",
      referenceImageUrls: ["https://cdn/hero.png"], returnLastFrame: true, aspectRatio: "9:16",
    },
    { prompt: "plain clip", durationS: 5, imageUrl: "https://cdn/still.png", outputFormat: "mov" },
  ]);
  const items = calls[0].body.items;
  assert.equal(calls[0].path, "/v1/videos/generate/batch");
  assert.deepEqual(items[0].reference_image_urls, ["https://cdn/hero.png"]);
  assert.equal(items[0].return_last_frame, true);
  assert.equal(items[0].model, "corent-seedance-2.5");
  assert.equal(items[1].output_format, "mov");

  await assert.rejects(
    () => client.batches.videos([
      { prompt: "fine" },
      { prompt: "mixed", imageUrl: "https://cdn/a.png", referenceVideoUrls: ["https://cdn/b.mp4"] },
    ]),
    /^InvalidRequestError: items\[1\]/,
  );
  assert.equal(calls.length, 1, "a batch with one bad item must not be submitted at all");
});
