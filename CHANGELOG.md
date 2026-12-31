# Changelog

## 0.10.3 (2026-12-31)

- Packaged again. The code is the same as 0.10.2.
- The contact address on npm is support@corent.tech.

## 0.10.2 (2026-12-28)

- Packaged again. The code is the same as 0.10.1.
- The README links to the Python SDK, the MCP connector and the examples, which are public now.

## 0.10.1 (2026-12-28)

- The source code is public at [corent-inc/corent-js](https://github.com/corent-inc/corent-js), and the npm page links to it.
- The package now asks for Node 20. On Node 18, which has no global `crypto`, every call that makes something failed.

## 0.10.0 (2026-12-24)

The first npm release since 0.7.0. It carries 0.8.0 and 0.9.0 below as well.

- `openInvoke`, `openInvocationStatus`, `openInvocationReconcile` and `openInvocationStop`: run an open model with one request that waits in line for you.
- `openRunAndWait`: one call that waits for the finished result under your `maxCostCents`. Calling again with the same `idempotencyKey` never runs or charges twice.
- `openInvocationReceipt` and `openRunReceipt`: what was allowed, held, charged and returned.
- Images and image tools carry `unsupportedOptions`: what you sent that the model or tool could not use.
- A 429 for the key's own daily limit throws `RateLimitedError` at once with the API's sentence, instead of being waited out and sent again.
- A call is sent again after a network error, a 502 or a 503 only when sending it twice cannot act twice: a read, or a call carrying an `Idempotency-Key` the API replays.
- `baseUrl` must start with `https://`, because the key travels in every request. Plain `http://` is allowed only for localhost.
- Waiting on a cancelled job throws `GenerationFailedError` at once.
- `client.jobs.cancel()` also returns `costCents`. A video that had already started is charged, never more than its hold. `costCents` is `null` while the amount is not known yet.

## 0.9.0 (released as part of 0.10.0)

- `openActivationOptions`, `openActivate` and `openActivationStatus`: ask for an open model to be set up and follow its progress. Setup is free.

## 0.8.0 (released as part of 0.10.0)

- Run open models with an explicit price limit and idempotency key.
- Private workspace memory for each key, with version checks.

## 0.7.0 (2026-10-22)

- `quality: "best"` and `maxCostCents` on every generate call, every batch item, and films (`maxCostCents`). A bad limit is refused before anything is sent. Version 0.6.0 dropped both settings silently: upgrade before relying on either.
- `model` pins an exact model on images, video, speech, text and video batch items.
- Video batch items take their own `audio` and `seed`.
- Every result carries a receipt: `quality`, `qualitySource`, `hint` and, when the prompt named a model, `modelFromPrompt`.
- Key settings: `createApiKey`, `updateApiKey`, `listApiKeys` and `revokeApiKey`.
- Every paid call carries an `Idempotency-Key`, text included.
- `tier` is deprecated. It still works.

## 0.6.0 (2026-09-12)

- Films: `client.films.plan`, `create`, `wait` and `cancel`.
- `customerId` on every generate call, uploads, and the image tools (upscale, cut out, edit).
