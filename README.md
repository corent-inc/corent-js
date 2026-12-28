# Corent for JavaScript and TypeScript

[Corent](https://corent.tech) is one API for every AI model: 1000+ models from 50+ labs for image, video, voice and text, on one key. This is the official JavaScript and TypeScript SDK.

```bash
npm install corent-sdk
```

Node 20 or newer, no dependencies, types included. Works from both `import` and `require`.

## Quick start

Create a key at [corent.tech/dashboard/api-keys](https://corent.tech/dashboard/api-keys) and keep it on your server, never in a browser:

```bash
export CORENT_API_KEY="co_live_..."
```

```ts
import { Corent } from "corent-sdk";

const client = new Corent(process.env.CORENT_API_KEY!);

const image = await client.images.generate("a lighthouse at dusk", { aspectRatio: "16:9", maxCostCents: 20 });
if ("url" in image) console.log(image.url, image.costCents);
```

You describe what you want and Corent picks the model. `maxCostCents` is the most that call may cost: if nothing can do the job for that, the call is refused and nothing is charged.

`generate` returns the finished result, or a `Job` when you pass `wait: false` or a `webhookUrl`. In TypeScript, `"url" in image` tells the two apart. In plain JavaScript you can read `image.url` directly.

```js
// The picture above, moving.
const video = await client.videos.generate("slow push in, waves rolling", {
  imageUrl: image.url, durationS: 5, maxCostCents: 150,
});
console.log(video.url, video.durationS, video.costCents);

const speech = await client.speech.generate("Welcome to Corent.", { maxCostCents: 20 });
console.log(speech.url, speech.costCents);

const answer = await client.text.generate("Name three uses for a paperclip.", { maxCostCents: 10 });
console.log(answer.text, answer.costCents);
```

More to copy and run: [corent-examples](https://github.com/corent-inc/corent-examples). The full guide is at [corent.tech/docs/sdk/javascript](https://corent.tech/docs/sdk/javascript).

## Quality and price

Every generate call takes two optional settings:

- `maxCostCents` is the most one request may cost. A request that cannot fit is refused with `InvalidRequestError` before anything runs, and the charge never goes above the limit.
- `quality: "best"` uses the top model for the job. It costs more. Leave it out and Corent picks a model that does the job well at a lower price.

```js
const image = await client.images.generate("a product shot of a watch", { quality: "best", maxCostCents: 30 });
console.log(image.quality, image.qualitySource, image.hint);
```

Every result carries a receipt: `costCents` is the exact charge, `quality` is `"default"` or `"best"`, `qualitySource` says where that came from, and `hint` is one plain sentence about it.

## Pick a model yourself

```js
const image = await client.images.generate("a lighthouse at dusk", {
  model: "corent-seedream-5.0", maxCostCents: 20,
});
console.log(image.model);

for (const m of await client.models()) {
  console.log(m.model, m.kind, m.status, m.price_cents, m.price_unit);
}
```

A pinned model is never swapped for another. If it cannot deliver, the call fails. `maxCostCents` still applies; `quality` does not.

You can also name a model in an image, video or speech prompt, for example `"use seedance 2.5: a fox running in snow"`. If Corent could not use it, `modelFromPrompt.reason` says why. Text chat never reads model names out of a prompt: pass `model` there.

## Text

```js
const answer = await client.text.generate("Explain compound interest.", {
  system: "Answer in two sentences.", maxCostCents: 10,
});
console.log(answer.text, answer.promptTokens, answer.completionTokens, answer.costCents);

const reply = await client.text.chat(
  [
    { role: "system", content: "Be brief." },
    { role: "user", content: "What is a haiku?" },
  ],
  { model: "corent-claude-opus-5", maxCostCents: 20 },
);
```

For streaming, point any OpenAI-compatible client at `https://api.corent.tech/v1` with your Corent key.

## Your own files

```js
const up = await client.upload("product.png"); // or a File, a Blob, or bytes with { filename: "product.png" }

await client.images.generate("the same bottle, on a beach", { referenceImageUrls: [up.url], maxCostCents: 20 });
await client.videos.generate("the bottle slowly rotates", { imageUrl: up.url, maxCostCents: 150 });
```

Up to 25 MB. The type comes from the file, then from its name, unless you pass `contentType`.

## Consistent characters and longer shots

Pass 1 to 4 `referenceImageUrls` to keep the same face, character or product in a new picture. For video, make the character once, then point at it in the prompt as `@Image 1`:

```js
const hero = await client.images.generate("a young sailor in a yellow raincoat, plain background", { maxCostCents: 20 });

const shot1 = await client.videos.generate("@Image 1 pushes a rowing boat off a misty shore", {
  model: "corent-seedance-2.5", referenceImageUrls: [hero.url],
  aspectRatio: "16:9", durationS: 8, returnLastFrame: true, maxCostCents: 300,
});
const shot2 = await client.videos.generate("the boat drifts out and she looks back at the shore", {
  imageUrl: shot1.lastFrameUrl, maxCostCents: 300,
});
```

`client.videos.edit(prompt, videoUrl)` changes something in a clip and `client.videos.extend(prompt, videoUrl)` continues it. You pay for the source clip as well as the new footage. Photos of real people are rejected as references; characters made on Corent are accepted. A first or last frame (`imageUrl`, `endImageUrl`) cannot be combined with references.

## A film from one sentence

Corent writes the script, creates the characters, shoots each scene with dialogue and joins it into one video with sound. The plan and its price are free.

```js
const plan = await client.films.plan("a 30 second film about a lighthouse keeper who befriends a storm", { durationS: 30 });
console.log(plan.title, plan.estimatedCostCents);

const started = await client.films.create({
  planId: plan.planId, maxCostCents: Math.ceil(plan.estimatedCostCents * 1.1),
});
const film = await client.films.wait(started.filmId); // about 15 to 30 minutes
console.log(film.videoUrl, film.costCents);
```

Films cost dollars, not cents. Show the plan and its price to a person before calling `create`.

## Image tools

```js
const bigger = await client.images.upscale(up.url, { maxCostCents: 20 });
const cutout = await client.images.removeBackground(up.url, { maxCostCents: 20 }); // PNG with transparency
const mask = await client.upload("mask.png");                                     // white = change, black = keep
const edited = await client.images.edit(up.url, mask.url, "a red can instead of the blue one", { maxCostCents: 30 });
```

An edit keeps every pixel outside the mask exactly as you sent it. If a tool could not use something you sent, such as the optional upscale `prompt`, it is listed in `unsupportedOptions`.

## Batches, webhooks and background jobs

```js
const batch = await client.batches.images(         // up to 50, each at its normal price
  [{ prompt: "a fox", maxCostCents: 10 }, { prompt: "a heron", maxCostCents: 10 }],
  { idempotencyKey: "campaign-9" },                // sending it again replays the batch, it does not pay twice
);
console.log(await client.batches.progress(batch.batchId));

const job = await client.videos.generate("a paper boat at sea", { maxCostCents: 150, wait: false });
const done = await client.jobs.wait(job.id);       // from any process, at any time

await client.videos.generate("a drone shot", {
  maxCostCents: 150,
  webhookUrl: "https://example.com/webhooks/corent",
  webhookSecret: "your_shared_secret",
});
```

Deliveries carry an `X-Corent-Signature` header. [docs/webhooks.md](docs/webhooks.md) shows how to check it.

## Spend and keys

```js
await client.balance();                               // { balanceCents, heldCents, availableCents }
await client.usage({ customerId: "acct_8812" });      // what one of your own customers has spent
await client.images.generate("a fox", { customerId: "acct_8812", maxCostCents: 20 });
```

A key can carry its own defaults and its own price limit. Set them in the console, or from code with a [management key](https://corent.tech/dashboard/management-keys), which manages keys and cannot generate anything:

```js
const admin = new Corent(process.env.CORENT_MANAGEMENT_KEY);
const key = await admin.createApiKey({ name: "production", defaultMaxCostCents: 50 });
console.log(key.apiKey);                              // shown once: store it now
await admin.updateApiKey(key.id, { defaultQuality: "best" });
await admin.revokeApiKey(key.id);
```

## What the SDK handles for you

- **Finished work is never lost.** Images and videos run as jobs, so a dropped connection cannot lose a result you paid for.
- **Retries cannot double-charge.** Paid calls carry an `Idempotency-Key`. Pass your own `idempotencyKey` to make that survive a restart. Text calls are not retried after a network error.
- **Waiting is handled.** Busy replies are retried after the time the API asks for. A key's own daily limit is thrown at once, because waiting a few seconds would not help.

## Errors

| Error | When |
| --- | --- |
| `InvalidRequestError` | The request was refused, for example it could not fit under `maxCostCents`. |
| `InsufficientBalanceError` | Add funds in the console. |
| `RateLimitedError` | Too many requests, or the key's daily limit. |
| `GenerationFailedError` | The job failed. |
| `FilmCancelledError` | `films.wait()` found the film cancelled. |
| `CorentError` | The base class of all of these. |

## Open models and tools

Running open models by id, private workspace memory and receipts are covered in [docs/open-models.md](docs/open-models.md).

## Links

[Docs](https://corent.tech/docs) · [Models](https://corent.tech/models) · [Pricing](https://corent.tech/pricing) · [Python SDK](https://github.com/corent-inc/corent-python) · [MCP connector](https://github.com/corent-inc/corent-mcp) · [Changelog](CHANGELOG.md)

Questions: [support@corent.tech](mailto:support@corent.tech). Security: see [SECURITY.md](SECURITY.md). Licensed under [MIT](LICENSE).
