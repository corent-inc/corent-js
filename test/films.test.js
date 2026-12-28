// Films. One sentence in, one finished video with sound
// out: films.plan() (free), films.create() (capped by maxCostCents),
// films.get(), films.wait(), films.cancel(), films.list().
// Against an injected fetch stub: no network, no spend.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  Corent,
  CorentError,
  FilmCancelledError,
  GenerationFailedError,
  InsufficientBalanceError,
  InvalidRequestError,
  RateLimitedError,
} from "../dist/index.js";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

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
        body: init.body ? JSON.parse(init.body) : undefined,
        key: init.headers["Idempotency-Key"],
        ua: init.headers["User-Agent"],
      };
      calls.push(call);
      return reply(call, calls.length);
    },
  });
  return { client, calls };
}

const BRIEF = "a 50 second parody where 5 founders start a startup, know nothing, and the AI part is easy because they used Corent";

const PLAN = {
  plan_id: "plan_1",
  title: "Five Founders",
  logline: "Five founders, zero clues, one key.",
  style: "bright mockumentary",
  characters: [{ id: "c1", name: "Kai", description: "overconfident CEO" }],
  scenes: [
    {
      index: 0, duration_s: 8, setting: "dorm room", action: "Kai announces the startup", camera: "handheld",
      characters: ["c1"], dialogue: [{ character_id: "c1", line: "We are building AI." }],
    },
  ],
  total_duration_s: 50,
  estimated_cost_cents: 1400,
  estimated_cost_range: { min: 1000, max: 2000 },
  expires_at: "2026-09-13T12:00:00Z",
};

const QUEUED = { film_id: "film_1", status: "queued", estimated_cost_cents: 1400 };

const DONE = {
  film_id: "film_1",
  status: "completed",
  progress_percent: 100,
  stage_detail: "Done",
  title: "Five Founders",
  characters: [{ id: "c1", name: "Kai", image_url: "https://cdn/kai.png" }],
  scenes: [{ index: 0, status: "completed", video_url: "https://cdn/s0.mp4", last_frame_url: null, reshoots: 1 }],
  video_url: "https://cdn/film_1.mp4",
  duration_s: 50,
  cost_cents: 1312,
  billed: true,
  quality_notes: ["Scene 3 was reshot once."],
  error: null,
  error_message: null,
  created_at: "2026-09-12T12:00:00Z",
  completed_at: "2026-09-12T12:22:00Z",
  customer_id: "acct_1",
};

test("films.plan sends the brief and options and returns a typed script and price", async () => {
  const { client, calls } = stub(() => jsonResponse(200, PLAN));
  const plan = await client.films.plan(BRIEF, {
    durationS: 50, aspectRatio: "9:16", resolution: "720p", language: "en", customerId: "acct_1",
  });
  assert.equal(calls[0].path, "/v1/films/plan");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].ua, "corent-js/0.10.1");
  assert.deepEqual(calls[0].body, {
    brief: BRIEF, duration_s: 50, aspect_ratio: "9:16", resolution: "720p", language: "en", customer_id: "acct_1",
  });
  assert.equal(plan.planId, "plan_1");
  assert.equal(plan.estimatedCostCents, 1400);
  assert.deepEqual(plan.estimatedCostRange, { min: 1000, max: 2000 });
  assert.equal(plan.totalDurationS, 50);
  assert.equal(plan.characters[0].name, "Kai");
  assert.deepEqual(plan.scenes[0].characters, ["c1"]);
  assert.deepEqual(plan.scenes[0].dialogue, [{ characterId: "c1", line: "We are building AI." }]);
});

test("films.plan refuses bad input before sending anything", async () => {
  const { client, calls } = stub(() => jsonResponse(200, PLAN));
  for (const [brief, options] of [
    ["", {}],
    ["   ", {}],
    [undefined, {}],
    ["x".repeat(2001), {}],
    [BRIEF, { durationS: 9 }],
    [BRIEF, { durationS: 121 }],
    [BRIEF, { durationS: 30.5 }],
    [BRIEF, { aspectRatio: "4:3" }],
    [BRIEF, { resolution: "4k" }],
  ]) {
    await assert.rejects(client.films.plan(brief, options), InvalidRequestError, JSON.stringify([brief?.length, options]));
  }
  assert.equal(calls.length, 0);
});

test("films.create from a plan sends the ceiling with an Idempotency-Key and returns the film id", async () => {
  const { client, calls } = stub(() => jsonResponse(202, QUEUED));
  const film = await client.films.create({
    planId: "plan_1", maxCostCents: 1600, webhookUrl: "https://hooks/film", webhookSecret: "s3cret",
    customerId: "acct_1", idempotencyKey: "film-order-9",
  });
  assert.equal(calls[0].path, "/v1/films");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].key, "film-order-9");
  assert.deepEqual(calls[0].body, {
    plan_id: "plan_1", max_cost_cents: 1600, webhook_url: "https://hooks/film", webhook_secret: "s3cret", customer_id: "acct_1",
  });
  assert.equal(film.filmId, "film_1");
  assert.equal(film.status, "queued");
  assert.equal(film.estimatedCostCents, 1400);

  const auto = stub(() => jsonResponse(202, QUEUED));
  await auto.client.films.create({ planId: "plan_1", maxCostCents: 1600 });
  assert.ok(auto.calls[0].key, "a paid call must carry an Idempotency-Key");
});

test("films.create from a brief carries the options", async () => {
  const { client, calls } = stub(() => jsonResponse(202, QUEUED));
  await client.films.create({ brief: BRIEF, durationS: 30, aspectRatio: "16:9", maxCostCents: 900 });
  assert.deepEqual(calls[0].body, { brief: BRIEF, duration_s: 30, aspect_ratio: "16:9", max_cost_cents: 900 });
});

test("films.create refuses a missing ceiling, no plan or brief, and a plan with options, without spending", async () => {
  const { client, calls } = stub(() => jsonResponse(202, QUEUED));
  for (const options of [
    { planId: "plan_1" },
    { planId: "plan_1", maxCostCents: 0 },
    { planId: "plan_1", maxCostCents: 12.5 },
    { maxCostCents: 1000 },
    { planId: "plan_1", maxCostCents: 1000, durationS: 60 },
    { planId: "plan_1", maxCostCents: 1000, brief: BRIEF },
    { brief: BRIEF, durationS: 200, maxCostCents: 1000 },
  ]) {
    await assert.rejects(client.films.create(options), InvalidRequestError, JSON.stringify(options));
  }
  assert.equal(calls.length, 0);
});

test("films.create surfaces an estimate above the ceiling and a low balance", async () => {
  const over = stub(() => jsonResponse(400, { detail: "Estimate 1400 is above max_cost_cents 500" }));
  await assert.rejects(over.client.films.create({ planId: "plan_1", maxCostCents: 500 }), (err) => {
    assert.ok(err instanceof InvalidRequestError);
    assert.match(err.message, /max_cost_cents/);
    return true;
  });
  const broke = stub(() => jsonResponse(402, { detail: "Insufficient balance" }));
  await assert.rejects(broke.client.films.create({ planId: "plan_1", maxCostCents: 1600 }), InsufficientBalanceError);
});

const DAILY_LIMIT = {
  detail: {
    error: "rate_limited",
    limit: "daily_cost_cap",
    message:
      "This API key's daily limit is 500 cents. It has used 480 cents today (holds included) and this request " +
      "could cost up to 40 cents, so it was not started. The limit resets at midnight UTC, or raise it on the keys page.",
  },
};

function withHeaders(status, body, headers) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

// The daily limit lifts at midnight UTC, so waiting and asking again is no help.
test("films.create stops at once on the key's daily limit and carries its sentence", async () => {
  const started = Date.now();
  const { client, calls } = stub((call, n) =>
    n === 1
      ? withHeaders(429, DAILY_LIMIT, { "Retry-After": "3600" })
      : jsonResponse(202, { film_id: "film_1", status: "failed", estimated_cost_cents: 40 }),
  );
  await assert.rejects(client.films.create({ planId: "plan_1", maxCostCents: 1600 }), (err) => {
    assert.ok(err instanceof RateLimitedError, String(err));
    assert.equal(err.statusCode, 429);
    assert.match(err.message, /daily limit is 500 cents/);
    return true;
  });
  assert.equal(calls.length, 1, "the daily limit is not sent again");
  assert.ok(Date.now() - started < 5000, "and is not waited out");
});

test("another 429 is still waited out and sent again with the same key", async () => {
  const busy = { detail: { error: "rate_limited", limit: "requests_per_minute", message: "Slow down." } };
  const { client, calls } = stub((call, n) =>
    n === 1 ? withHeaders(429, busy, { "Retry-After": "0" }) : jsonResponse(202, QUEUED),
  );
  const film = await client.films.create({ planId: "plan_1", maxCostCents: 1600 });
  assert.equal(film.status, "queued");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].key, calls[1].key);
});

test("films.get parses a finished film", async () => {
  const { client, calls } = stub(() => jsonResponse(200, DONE));
  const film = await client.films.get("film_1");
  assert.equal(calls[0].path, "/v1/films/film_1");
  assert.equal(calls[0].method, "GET");
  assert.equal(film.videoUrl, "https://cdn/film_1.mp4");
  assert.equal(film.costCents, 1312);
  assert.equal(film.billed, true);
  assert.deepEqual(film.qualityNotes, ["Scene 3 was reshot once."]);
  assert.equal(film.scenes[0].reshoots, 1);
  assert.equal(film.scenes[0].lastFrameUrl, undefined, "null comes back as undefined");
  assert.equal(film.characters[0].imageUrl, "https://cdn/kai.png");
  assert.equal(film.error, undefined);
});

test("films.wait polls through the stages and returns the finished film", async () => {
  const stages = [
    { film_id: "film_1", status: "writing", progress_percent: 5 },
    { film_id: "film_1", status: "shooting", progress_percent: 40 },
    DONE,
  ];
  const { client, calls } = stub((call, n) => jsonResponse(200, stages[n - 1]));
  const film = await client.films.wait("film_1", { pollIntervalMs: 0 });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.path === "/v1/films/film_1"));
  assert.equal(film.status, "completed");
  assert.equal(film.videoUrl, "https://cdn/film_1.mp4");
});

test("films.wait throws GenerationFailedError on a failed film and FilmCancelledError on a cancelled one", async () => {
  const failed = stub(() =>
    jsonResponse(200, { film_id: "film_1", status: "failed", billed: false, error: "shoot_failed", error_message: "Scene 4 could not be shot." }),
  );
  await assert.rejects(failed.client.films.wait("film_1", { pollIntervalMs: 0 }), (err) => {
    assert.ok(err instanceof GenerationFailedError);
    assert.ok(!(err instanceof FilmCancelledError));
    assert.match(err.message, /Scene 4/);
    assert.equal(err.film.billed, false);
    return true;
  });
  const cancelled = stub(() => jsonResponse(200, { film_id: "film_1", status: "cancelled", billed: false }));
  await assert.rejects(cancelled.client.films.wait("film_1", { pollIntervalMs: 0 }), (err) => {
    assert.ok(err instanceof FilmCancelledError);
    assert.ok(err instanceof GenerationFailedError);
    assert.equal(err.film.status, "cancelled");
    return true;
  });
});

test("films.wait gives up after the timeout", async () => {
  const { client, calls } = stub(() => jsonResponse(200, { film_id: "film_1", status: "editing" }));
  await assert.rejects(client.films.wait("film_1", { pollIntervalMs: 0, timeoutMs: 0 }), (err) => {
    assert.ok(err instanceof CorentError);
    assert.match(err.message, /still editing/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("films.cancel posts to the cancel endpoint and keeps the id", async () => {
  const { client, calls } = stub(() => jsonResponse(200, { status: "cancelled", billed: false, cost_cents: 0 }));
  const film = await client.films.cancel("film_1");
  assert.equal(calls[0].path, "/v1/films/film_1/cancel");
  assert.equal(calls[0].method, "POST");
  assert.equal(film.filmId, "film_1");
  assert.equal(film.billed, false);
});

test("films.list filters by customer and pages", async () => {
  const { client, calls } = stub(() =>
    jsonResponse(200, { films: [DONE, { film_id: "film_2", status: "shooting" }], next_cursor: "cur_2" }),
  );
  const page = await client.films.list({ customerId: "acct_1", limit: 2 });
  assert.equal(calls[0].path, "/v1/films");
  assert.equal(calls[0].method, "GET");
  assert.deepEqual(calls[0].query, { customer_id: "acct_1", limit: "2" });
  assert.deepEqual(page.films.map((f) => f.filmId), ["film_1", "film_2"]);
  assert.equal(page.nextCursor, "cur_2");
  await assert.rejects(client.films.list({ customerId: "" }), InvalidRequestError);
});
