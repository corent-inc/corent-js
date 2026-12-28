// SDK behavior tests against an injected fetch stub: no network, no spend.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Corent, InsufficientBalanceError, GenerationFailedError } from "../dist/index.js";

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("image generate submits async with idempotency key and polls to completion", async () => {
  const calls = [];
  const client = new Corent("co_live_test", {
    baseUrl: "https://api.test",
    fetch: async (url, init) => {
      calls.push(new URL(url).pathname);
      if (calls.length === 1) {
        const body = JSON.parse(init.body);
        assert.equal(body.async, true);
        assert.ok(init.headers["Idempotency-Key"]);
        return jsonResponse(202, { id: "j1", status: "processing" });
      }
      if (calls.length === 2) return jsonResponse(200, { id: "j1", status: "processing" });
      return jsonResponse(200, {
        id: "j1",
        status: "completed",
        images: [{ url: "https://cdn/x.jpg", width: 608, height: 1088 }],
        meta: { model: "image-routed", cost_cents: 2 },
      });
    },
  });
  // Two polls, three seconds apart, on the real timer.
  const image = await client.images.generate("a lighthouse", { aspectRatio: "9:16" });
  assert.equal(image.width, 608);
  assert.equal(image.height, 1088);
  assert.equal(image.costCents, 2);
  assert.deepEqual(calls[0], "/v1/images/generate");
});

test("a pinned image model goes through verbatim and the receipt echoes the published name", async () => {
  const bodies = [];
  const client = new Corent("co_live_test", {
    baseUrl: "https://api.test",
    fetch: async (url, init) => {
      if (init.body) bodies.push(JSON.parse(init.body));
      return jsonResponse(200, {
        id: "j4",
        status: "completed",
        images: [{ url: "https://cdn/y.jpg", width: 1024, height: 1024 }],
        meta: { model: "corent-flux-schnell", cost_cents: 1 },
      });
    },
  });
  // The SDK never rewrites the caller's model string: the API is the one that
  // canonicalises, and it answers in the published "corent-" spelling.
  const image = await client.images.generate("a lighthouse", { model: "flux-schnell" });
  assert.equal(bodies[0].model, "flux-schnell");
  assert.equal(bodies[0].tier, undefined);
  assert.equal(bodies[0].quality, undefined, "a pin needs no quality");
  assert.equal(image.model, "corent-flux-schnell");

  await client.images.generate("a lighthouse", { model: "corent-flux-schnell" });
  assert.equal(bodies[1].model, "corent-flux-schnell");
});

test("402 maps to InsufficientBalanceError", async () => {
  const client = new Corent("k", {
    baseUrl: "https://api.test",
    fetch: async () => jsonResponse(402, { detail: "Insufficient balance" }),
  });
  await assert.rejects(() => client.images.generate("x"), InsufficientBalanceError);
});

test("failed job raises GenerationFailedError with the API's code", async () => {
  let first = true;
  const client = new Corent("k", {
    baseUrl: "https://api.test",
    fetch: async () => {
      if (first) {
        first = false;
        return jsonResponse(202, { id: "j2", status: "processing" });
      }
      return jsonResponse(200, { id: "j2", status: "failed", error: "all_providers_failed" });
    },
  });
  await assert.rejects(() => client.images.generate("x"), GenerationFailedError);
});

test("wait:false returns the job handle immediately", async () => {
  const client = new Corent("k", {
    baseUrl: "https://api.test",
    fetch: async () => jsonResponse(202, { id: "j3", status: "processing" }),
  });
  const job = await client.images.generate("x", { wait: false });
  assert.equal(job.id, "j3");
  assert.equal(job.status, "processing");
});

test("open catalogue encodes search and preserves readiness", async () => {
  const client = new Corent("co_live_test", { baseUrl: "https://api.test", fetch: async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/v1/open/models");
    assert.equal(parsed.searchParams.get("query"), "Qwen & vision");
    assert.equal(init.method, "GET");
    return jsonResponse(200, { models: [{ cloud_available: false }], next_offset: null });
  }});
  const page = await client.openModels({ query: "Qwen & vision" });
  assert.equal(page.models[0].cloud_available, false);
});

test("cloud execution keeps the budget and durable request key", async () => {
  const calls=[];
  const client=new Corent("k",{baseUrl:"https://api.test",fetch:async(url,init)=>{calls.push({url,init});return jsonResponse(200,{id:"00000000-0000-0000-0000-000000000001",state:"uncertain"});}});
  const run=await client.openRun("corent/open/test","hello",{maxCostCents:10,idempotencyKey:"stable"});
  assert.equal(calls[0].init.headers["Idempotency-Key"],"stable");
  assert.deepEqual(JSON.parse(calls[0].init.body),{model:"corent/open/test",input:{prompt:"hello",max_new_tokens:128},max_cost_cents:10});
  await client.openRunStatus(run.id);await client.openRunReconcile(run.id);await client.openRunStop(run.id);
  assert.equal(calls.length,4);
  assert.ok(calls[3].url.endsWith("/stop"));
});

test("cloud execution does not retry an uncertain transport",async()=>{
  let calls=0;
  const client=new Corent("k",{baseUrl:"https://api.test",fetch:async()=>{calls++;throw new TypeError("lost response");}});
  await assert.rejects(()=>client.openRun("corent/open/test","hello",{maxCostCents:10,idempotencyKey:"stable"}));
  assert.equal(calls,1);
});

test("compute registration uses a management route and never puts upstream key in URL", async () => {
  let sent;
  const c = new Corent("management", {fetch: async (url, init) => {
    sent = {url, body: JSON.parse(init.body)};
    return jsonResponse(201,{model:"corent-private-mine",verification:"not_tested"});
  }});
  const r = await c.connectCompute({name:"mine",baseUrl:"https://gpu.example/v1",modelId:"weights",apiKey:"server-secret",displayName:"Mine"});
  assert.equal(r.model,"corent-private-mine");
  assert.ok(sent.url.endsWith("/v1/compute/endpoints"));
  assert.ok(!sent.url.includes("server-secret"));
  assert.equal(sent.body.api_key,"server-secret");
});

for (const [method,args] of [["upscale",["https://image.test/x.png"]],["removeBackground",["https://image.test/x.png"]],["edit",["https://image.test/x.png","https://image.test/mask.png","Blue"]]]) {
  test(`${method} forwards the spending ceiling`, async () => {
    let body;
    const c = new Corent("test", {fetch: async (url,init) => {
      body=JSON.parse(init.body);
      return jsonResponse(200,{id:"job",image_url:"https://image.test/result.png",meta:{cost_cents:2}});
    }});
    await c.images[method](...args,{maxCostCents:3});
    assert.equal(body.max_cost_cents,3);
  });
}

test("private memory forwards version guards without implicit transport retry", async () => {
 const calls=[];
 const c=new Corent("key",{baseUrl:"https://api.test",fetch:async(url,init)=>{calls.push({url,init});return jsonResponse(200,{version:2});}});
 await c.workspace();await c.memoryList({namespace:"project"});await c.memoryGet("notes",{namespace:"project"});
 await c.memoryPut("notes",{text:"hello"},{namespace:"project",expectedVersion:1});
 await c.memoryDelete("notes",{namespace:"project",expectedVersion:2});
 assert.equal(new URL(calls[0].url).pathname,"/v1/workspace");
 assert.deepEqual(JSON.parse(calls[3].init.body),{value:{text:"hello"},expected_version:1});
 assert.equal(new URL(calls[4].url).searchParams.get("expected_version"),"2");
 await assert.rejects(()=>c.memoryGet("../other"));
 let attempts=0;
 const broken=new Corent("key",{fetch:async()=>{attempts++;throw new TypeError("lost reply");}});
 await assert.rejects(()=>broken.memoryPut("note","hello",{expectedVersion:0}));
 assert.equal(attempts,1);
});

test("openGenerate preserves category inputs and the request key",async()=>{
 const seen=[];
 const client=new Corent("co_live_test",{fetch:async(url,options)=>{seen.push(options);return new Response(JSON.stringify({id:"run",state:"running"}),{status:200});}});
 await client.openGenerate("corent/open/video",{prompt:"A cup",frames:17,fps:16},{maxCostCents:20,idempotencyKey:"stable-media"});
 assert.deepEqual(JSON.parse(seen[0].body),{model:"corent/open/video",input:{prompt:"A cup",frames:17,fps:16},max_cost_cents:20});
 assert.equal(new Headers(seen[0].headers).get("Idempotency-Key"),"stable-media");
});

test("activation preserves a stable key and polls the same request",async()=>{
 const sent=[];
 const c=new Corent("key",{fetch:async(url,init)=>{sent.push({url,init});return jsonResponse(200,{id:"request",state:"queued"});}});
 await c.openActivationOptions({offset:100});await c.openActivate("corent/open/new","stable-activation");await c.openActivationStatus("request");
 assert.ok(sent[0].url.includes("offset=100"));assert.equal(sent[1].init.headers["Idempotency-Key"],"stable-activation");
 assert.deepEqual(JSON.parse(sent[1].init.body),{model:"corent/open/new"});assert.ok(sent[2].url.endsWith("/activations/request"));
});

test("invocation keeps one parent identity and never retries uncertain submit",async()=>{
 const calls=[],id="00000000-0000-4000-8000-000000000001";
 const c=new Corent("key",{fetch:async(url,init)=>{calls.push({url,init});return jsonResponse(calls.length===1?202:200,{id,state:"preparing"});}});
 await c.openInvoke("corent/open/new",{prompt:"Hello"},{maxCostCents:17,idempotencyKey:"one-job",expiresInSeconds:600});
 await c.openInvocationStatus(id);await c.openInvocationReconcile(id);await c.openInvocationStop(id);
 assert.deepEqual(JSON.parse(calls[0].init.body),{model:"corent/open/new",input:{prompt:"Hello"},max_cost_cents:17,expires_in_seconds:600});
 assert.equal(calls[0].init.headers["Idempotency-Key"],"one-job");
 assert.deepEqual(calls.map(x=>new URL(x.url).pathname),["/v1/open/invocations",`/v1/open/invocations/${id}`,`/v1/open/invocations/${id}/reconcile`,`/v1/open/invocations/${id}/stop`]);
 let attempts=0;const broken=new Corent("key",{fetch:async()=>{attempts++;throw new TypeError("lost reply");}});
 await assert.rejects(()=>broken.openInvoke("m",{prompt:"Hello"},{maxCostCents:1,idempotencyKey:"same"}));assert.equal(attempts,1);
});
