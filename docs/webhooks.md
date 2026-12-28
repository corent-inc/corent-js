# Webhooks

Pass `webhookUrl` (https) and `webhookSecret` (a long random string you keep) to an image, video, film or batch call. When the work ends, Corent sends a `POST` with the result to that address.

The `X-Corent-Signature` header is `t=<unix seconds>,v1=<hex>`. `v1` is the HMAC-SHA256 of `<t>.<body>` with your secret. Without a `webhookSecret` there is no signature, so always pass one.

## Check that a delivery is real

```js
import { createHmac, timingSafeEqual } from "node:crypto";

/** body is a Buffer with the bytes as they arrived. */
function isFromCorent(body, header, secret) {
  const parts = Object.fromEntries(String(header).split(",").map((p) => p.split(/=(.*)/s).slice(0, 2)));
  const age = Math.abs(Date.now() / 1000 - Number(parts.t));
  if (!parts.t || !parts.v1 || !(age <= 300)) return false;
  const expected = createHmac("sha256", secret).update(`${parts.t}.`).update(body).digest();
  const received = Buffer.from(parts.v1, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}
```

In Next.js read `Buffer.from(await request.arrayBuffer())`. In Express use `express.raw({ type: "application/json" })` on that route.

- Check the raw bytes before you parse them. Parsing first and writing the JSON again changes the bytes.
- Refuse a delivery that is more than 300 seconds old, as above.
- Answer with a 2xx within 10 seconds, then do slow work. There are up to three attempts, a few seconds apart.
- Handle each `id` once: the same result can arrive twice. A film has a `film_id` instead.
- If a delivery is lost, nothing is lost with it: read the result with `client.jobs.get(id)` or `client.films.get(filmId)`.
