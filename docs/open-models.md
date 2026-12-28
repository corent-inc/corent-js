# Open models, tools and workspace memory

These methods run open models and media tools by id. The list is public, no key needed: [api.corent.tech/v1/open/public-models](https://api.corent.tech/v1/open/public-models).

## Run one and wait

```js
const result = await client.openRunAndWait(
  "corent/open/qwen-qwen3-1.7b-64739e94", { prompt: "Say hello in one sentence." },
  { maxCostCents: 20, idempotencyKey: "hello-001" },
);
console.log(result.state, result.output);
console.log(await client.openInvocationReceipt(result.id)); // allowed, held, charged and returned, in cents
```

It waits up to 10 minutes (`timeoutMs`). If it comes back with `done` false, call it again with the same `idempotencyKey` to keep waiting. That never runs or charges the request twice. A failed run costs nothing.

## Start one and check on it

```js
const job = await client.openInvoke(
  "corent/open/qwen-qwen3-1.7b-64739e94", { prompt: "Say hello in one sentence." },
  { maxCostCents: 20, idempotencyKey: "hello-001" },
);
const progress = await client.openInvocationStatus(job.id);
await client.openInvocationStop(job.id); // cancel
```

- The request waits in line for a free machine, then runs once. Nothing is charged while it waits.
- Reuse the same `idempotencyKey` if a reply is lost. A different request with the same key is refused.
- `state` ends as `completed`, `failed`, `cancelled`, `blocked` or `expired`.
- Finished files are in `output.artifacts`. Their links expire, so read the status again for fresh ones.

`openAvailableModels()` lists what your key can run right now, with the highest charge for each.

## Tools take an upload id

Tools and image editing take the `id` of an upload, not a URL. Upload with the same key you run with:

```js
const source = await client.upload("speech.wav", { contentType: "audio/wav" });
const job = await client.openInvoke(
  "corent/tool/auto-editor", { operation: "remove-silence", audio: source.id },
  { maxCostCents: 20, idempotencyKey: "trim-001" },
);
```

Speech to text also needs `rights_confirmed: true` in the input. It confirms that you have the right to process the file, including any consent needed from the people in it.

## Direct runs

`openRun(model, prompt, ...)` and `openGenerate(model, inputs, ...)` start at once or are refused. They do not wait in line. Follow them with `openRunStatus(id)`, `openRunReconcile(id)` and `openRunStop(id)`.

## Workspace memory

Each key has its own private storage. Corent never adds it to your prompts for you.

```js
const created = await client.memoryPut("project", { style: "warm editorial" }, { expectedVersion: 0 }); // 0 creates
const updated = await client.memoryPut("project", { style: "minimal" }, { expectedVersion: created.version });
console.log(await client.memoryGet("project"));
await client.memoryDelete("project", { expectedVersion: updated.version });
```

A version conflict means something else changed the item. Read it again before you write.
