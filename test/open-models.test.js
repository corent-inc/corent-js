import { test } from "node:test";
import assert from "node:assert/strict";
import { Corent } from "../dist/index.js";

const ID = "00000000-0000-4000-8000-000000000001";
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

function client(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname + u.search, headers: init.headers });
    return handler(calls.length, init);
  };
  return { calls, corent: new Corent("co_live_test", { baseUrl: "https://api.test", fetch }) };
}

test("openRunAndWait asks once, then reads until done", async () => {
  const { calls, corent } = client((n) => reply({ id: ID, state: n > 1 ? "completed" : "running", done: n > 1 }));
  const result = await corent.openRunAndWait("m", { prompt: "Hi" }, { maxCostCents: 19, idempotencyKey: "job-1" });
  assert.equal(result.state, "completed");
  assert.deepEqual(calls.map((c) => c.method), ["POST", "GET"]);
  assert.equal(calls[0].path, "/v1/open/invocations?wait=45");
  assert.equal(calls[0].headers["Idempotency-Key"], "job-1");
});

test("openRunAndWait gives back the unfinished request when time is up", async () => {
  const { corent } = client(() => reply({ id: ID, state: "waiting_capacity", done: false }, 202));
  const result = await corent.openRunAndWait("m", {}, { maxCostCents: 19, idempotencyKey: "k", timeoutMs: 0 });
  assert.equal(result.done, false);
});

test("receipts are reads", async () => {
  const { calls, corent } = client(() => reply({}));
  await corent.openInvocationReceipt(ID);
  await corent.openRunReceipt(ID);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/open/invocations/${ID}/receipt`, `GET /v1/open/runs/${ID}/receipt`]);
});
