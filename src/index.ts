/**
 * Corent TypeScript SDK: one API for AI image, video, voice, and text.
 *
 *   import { Corent } from "corent-sdk";
 *   const client = new Corent("co_live_...");
 *   const image = await client.images.generate("a lighthouse");
 *   const best = await client.images.generate("a lighthouse", { quality: "best", maxCostCents: 20 });
 *
 * What it handles for you: auth, auto idempotency keys (retries can never
 * double-charge), 429/5xx backoff, and job polling. Images submit as
 * background jobs so a network timeout can never lose a finished render.
 *
 * Every generate call takes quality "best" (the top model
 * for the job, costs more) and maxCostCents (the most one request may cost).
 * Leave both out and Corent picks the model. The old `tier` option still
 * works and still goes out, but is deprecated.
 */

const DEFAULT_BASE_URL = "https://api.corent.tech";
// One waiting request is held at most this long.
const OPEN_WAIT_SECONDS = 45;
const OPEN_PAUSE_MS = 2000;
const OPEN_FINISHED = new Set(["completed", "failed", "cancelled", "blocked", "expired"]);
const MAX_RETRIES = 3;
const POLL_INTERVAL_MS = 3000;
const DEFAULT_WAIT_TIMEOUT_MS = 900_000;
const MAX_BATCH_ITEMS = 50;
const MAX_IMAGES_PER_REQUEST = 10;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_CUSTOMER_ID_LEN = 128;
// Video references: the prompt points at them as
// "@Image 1", "@Video 1", "@Audio 1" in the order given.
const MAX_REFERENCE_IMAGES = 30;
const MAX_REFERENCE_VIDEOS = 10;
const MAX_REFERENCE_AUDIO = 10;
const VIDEO_TASKS = ["auto", "reference", "edit", "extend"] as const;
const DEFAULT_EDIT_MODEL = "corent-seedance-2.5";
// Films: one sentence in, one finished video with sound out.
const MAX_FILM_BRIEF_CHARS = 2000;
const MIN_FILM_DURATION_S = 10;
const MAX_FILM_DURATION_S = 120;
const FILM_ASPECTS = ["16:9", "9:16", "1:1"] as const;
const FILM_RESOLUTIONS = ["720p", "1080p"] as const;
const FILM_POLL_INTERVAL_MS = 60_000;
const FILM_WAIT_TIMEOUT_MS = 3_600_000; // a film takes about 15 to 30 minutes
// The chat `model` value that lets Corent pick the text model. quality and
// maxCostCents ride in their own fields. Only an explicit, deprecated tier
// still goes out the old way, as "corent/text-<tier>".
const ROUTED_TEXT_MODEL = "corent";

export type VideoTask = (typeof VIDEO_TASKS)[number];

/** @deprecated Tiers are gone. Use `quality: "best"` for top quality, or leave
 * it out and Corent picks the model. Still accepted and still sent, so old
 * code keeps working. */
export type Tier = "air" | "lite" | "premium" | "pro" | "max_pro";

/** The one quality switch. "best" uses the top model for the job and costs
 * more. Leave it out and Corent picks the model that does the job well for
 * the least money. */
export type Quality = "best";

/** The two routing options every generate call takes. */
export interface RoutingOptions {
  /** "best" only when you want the top model for the job; it costs more.
   * Leave it out and Corent picks. Has no effect when `model` pins one. */
  quality?: Quality;
  /** The most this request may cost, in cents. Refused up front
   * (InvalidRequestError, nothing spent) when no model fits under it, and
   * never exceeded. */
  maxCostCents?: number;
  /** @deprecated Tiers are gone: use `quality: "best"`, or leave it out.
   * Still sent when you pass it, so old code keeps working. */
  tier?: Tier;
}

/** A model the prompt named ("use seedance 2.5: ..."), and what Corent did
 * with it. `used` is false when it could not be used here, and `reason`
 * says why in a plain sentence. */
export interface ModelFromPrompt {
  name?: string;
  used?: boolean;
  reason?: string;
}

/** The receipt every routed result carries. All fields are undefined when the
 * API did not send them. */
export interface Receipt {
  /** "default" or "best": what this request ran at. */
  quality?: string;
  /** Where that came from: "request", "key" (the key's own default),
   * "prompt" (a model named in it), "legacy" (an old tier word) or "default". */
  qualitySource?: string;
  /** One plain line, e.g. 'Made with Corent's default. Add "quality": "best" for top quality.' */
  hint?: string;
  /** Set when the prompt named a model. Never set on text. */
  modelFromPrompt?: ModelFromPrompt;
}

/** One API key's settings. `apiKey` (the full secret) is set only on the
 * result of createApiKey, once: store it then. */
export interface ApiKey {
  id: string;
  name?: string;
  keyPrefix?: string;
  /** null means every lane; a list narrows it: "image", "video", "llm", "voice". */
  scopes?: string[] | null;
  /** null means any model or Corent's choice; [] means Corent always
   * chooses; a list means only those models. */
  allowedModels?: string[] | null;
  /** "best" makes every request on this key use the top model unless the
   * request says otherwise. */
  defaultQuality?: string | null;
  /** Caps every request on this key, in cents. */
  defaultMaxCostCents?: number | null;
  /** "api" or "management". */
  kind?: string;
  createdAt?: string;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  apiKey?: string;
  raw: Record<string, unknown>;
}

/** What createApiKey takes. With only a name the key can do everything. */
export interface CreateApiKeyOptions {
  name?: string;
  scopes?: string[];
  /** Menu models and/or open cloud models by full ID ("corent/open/<id>").
   * The key can then use only those; any other open model is a 403. */
  allowedModels?: string[];
  defaultQuality?: Quality;
  defaultMaxCostCents?: number;
}

/** What updateApiKey changes. Only the fields you pass are changed; null
 * clears a setting (defaultQuality null goes back to Corent's default,
 * defaultMaxCostCents null removes the cap, scopes and allowedModels null
 * open the key to everything; allowedModels [] makes Corent always choose). */
export interface ApiKeyChanges {
  name?: string;
  scopes?: string[] | null;
  allowedModels?: string[] | null;
  defaultQuality?: Quality | null;
  defaultMaxCostCents?: number | null;
}

/** A file Corent now hosts for you. Pass `url` anywhere a call takes an
 * imageUrl, maskUrl, sourceImageUrl or reference image. */
export interface Upload {
  url: string;
  id: string;
  contentType?: string;
  bytes?: number;
}

export interface GeneratedImage extends Receipt {
  id: string;
  url: string;
  /** MEASURED pixels of the delivered file: Corent parses the file, never echoes the request. */
  width?: number;
  height?: number;
  /** Corent's lane label when Corent chose the model, or the model you
   * pinned, always in its published spelling ("corent-seedream-5.0"). */
  model?: string;
  costCents?: number;
  /** What you sent that the model or tool could not use, e.g. ["prompt"]
   * on an upscale that took no prompt. Absent when everything was used
   * (meta.unsupported_options). */
  unsupportedOptions?: string[];
}

export interface GeneratedVideo extends Receipt {
  id: string;
  url: string;
  width?: number;
  height?: number;
  resolution?: string;
  /** The ACTUAL length of the delivered clip, not the one you asked for. */
  durationS?: number;
  /** Corent's lane label when Corent chose the model, or the model you
   * pinned, always in its published spelling ("corent-seedance-2.5"). */
  model?: string;
  costCents?: number;
  /** A PNG of the final frame, stored by Corent, when returnLastFrame was
   * asked for. Pass it as the next clip's imageUrl to continue the shot. */
  lastFrameUrl?: string;
  /** What the model did: auto | reference | edit | extend. */
  task?: string;
}

export interface GeneratedSpeech extends Receipt {
  id: string;
  url: string;
  /** Corent's speech label when Corent chose, or the model you pinned,
   * always in its published spelling ("corent-eleven-multilingual-v2"). */
  model?: string;
  costCents?: number;
}

/** One voice `speech.generate` accepts. Descriptors are neutral labels a
 * picker can filter on. */
export interface Voice {
  voice_id: string;
  name?: string;
  preview_url?: string;
  gender?: string;
  age?: string;
  accent?: string;
  use_case?: string;
}

export interface Balance {
  balanceCents: number;
  /** Reserved by generations still running. */
  heldCents: number;
  /** What a new request can actually spend: balance minus holds. */
  availableCents: number;
}

/** One image in a batch. Corent picks the model for each item: to pin an
 * exact model, use images.generate() one at a time. */
export interface ImageBatchItem extends RoutingOptions {
  prompt: string;
  style?: string;
  aspectRatio?: string;
  /** Overrides the batch-level customerId for this one item. */
  customerId?: string;
}

/** One video in a batch. Takes the same reference fields as
 * client.videos.generate(); the same three rules are checked locally. */
export interface VideoBatchItem extends RoutingOptions {
  prompt: string;
  model?: string;
  style?: string;
  /** Omitted means "no shape asked". "adaptive" keeps the source's shape on
   * first/last-frame, edit and extend items. */
  aspectRatio?: string;
  durationS?: number;
  resolution?: "720p" | "1080p" | "4k";
  imageUrl?: string;
  endImageUrl?: string;
  audio?: boolean;
  seed?: number;
  referenceImageUrls?: string[];
  referenceVideoUrls?: string[];
  referenceAudioUrls?: string[];
  task?: VideoTask;
  returnLastFrame?: boolean;
  outputFormat?: "mp4" | "mov";
  customerId?: string;
}

/** The 202 from a batch submission: the batch id and one job id per item. */
export interface SubmittedBatch {
  batchId: string;
  jobIds: string[];
}

export interface BatchProgress {
  batchId: string;
  total: number;
  completed: number;
  failed: number;
  pending: number;
  jobs: { id: string; status: string }[];
}

/** OpenAI-shaped message, for callers driving a real conversation. */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Record<string, unknown>[];
}

export interface GeneratedText extends Omit<Receipt, "modelFromPrompt"> {
  id: string;
  text: string;
  /** Corent's routed name when Corent chose, or the model you pinned,
   * always in its published spelling ("corent-claude-opus-5"). */
  model?: string;
  finishReason?: string;
  /** Present when the model answered with tool calls instead of prose. */
  toolCalls?: Record<string, unknown>[];
  promptTokens?: number;
  completionTokens?: number;
  costCents?: number;
}

export interface Job {
  id: string;
  status: "processing" | "completed" | "failed";
  raw: Record<string, unknown>;
  /** Video jobs only, once completed: the stored final frame (when
   * returnLastFrame was asked for), the task that ran, the actual length. */
  lastFrameUrl?: string;
  task?: string;
  durationS?: number;
}

export type FilmStatus =
  | "queued" | "writing" | "casting" | "shooting" | "checking" | "editing"
  | "completed" | "failed" | "cancelled";

/** One character. Created once, then used in every scene, so the same face and
 * voice carry through. imageUrl is set once the character has been created. */
export interface FilmCharacter {
  id: string;
  name?: string;
  description?: string;
  imageUrl?: string;
}

/** One spoken line in a scene. */
export interface FilmLine {
  characterId: string;
  line: string;
}

/** One scene. On a plan it carries the script; on a running film it also
 * carries its own status, its clip and how many times it was reshot. */
export interface FilmScene {
  index: number;
  durationS?: number;
  setting?: string;
  action?: string;
  camera?: string;
  /** FilmCharacter ids. */
  characters: string[];
  dialogue: FilmLine[];
  status?: string;
  videoUrl?: string;
  lastFrameUrl?: string;
  reshoots?: number;
}

/** What films.plan() returns, for free: the script and the price. Show it, get
 * a yes, then films.create({ planId, maxCostCents }). Kept for 24 hours. */
export interface FilmPlan {
  planId: string;
  title?: string;
  logline?: string;
  style?: string;
  characters: FilmCharacter[];
  scenes: FilmScene[];
  totalDurationS?: number;
  estimatedCostCents?: number;
  estimatedCostRange?: { min: number; max: number };
  expiresAt?: string;
  raw: Record<string, unknown>;
}

/** A film being made, or a finished one. When status is "completed", videoUrl
 * is the whole film with sound and costCents is the charge. billed: whether a
 * charge was made. */
export interface Film {
  filmId: string;
  status: FilmStatus;
  progressPercent?: number;
  stageDetail?: string;
  title?: string;
  characters: FilmCharacter[];
  scenes: FilmScene[];
  videoUrl?: string;
  durationS?: number;
  estimatedCostCents?: number;
  costCents?: number;
  billed?: boolean;
  qualityNotes: string[];
  error?: string;
  errorMessage?: string;
  createdAt?: string;
  completedAt?: string;
  customerId?: string;
  raw: Record<string, unknown>;
}

/** One page of films.list(). Pass nextCursor back as cursor for the next page. */
export interface FilmList {
  films: Film[];
  nextCursor?: string;
}

export interface FilmOptions {
  /** Length of the finished film, 10 to 120 seconds (default 30). */
  durationS?: number;
  /** "16:9" (default), "9:16" for vertical, or "1:1". */
  aspectRatio?: (typeof FILM_ASPECTS)[number];
  /** "720p" (default) or "1080p". */
  resolution?: (typeof FILM_RESOLUTIONS)[number];
  /** The language the characters speak, e.g. "en". */
  language?: string;
}

export interface FilmCreateOptions extends FilmOptions {
  /** The planId from films.plan(): the plan and price the user saw. */
  planId?: string;
  /** Only without a planId: the film in a sentence, planned and made in one go. */
  brief?: string;
  /** Required. The most this film may cost, in cents. If the estimate is
   * higher the API refuses it (400) before anything runs; the charge never
   * goes above it. */
  maxCostCents: number;
  webhookUrl?: string;
  webhookSecret?: string;
  customerId?: string;
  idempotencyKey?: string;
}

/** The key travels in every request, so the address must be https (plain http only for the local machine). */
export function checkedBaseUrl(raw: string): string {
  const url = raw.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CorentError(`baseUrl is not a valid address: ${raw}`);
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new CorentError("baseUrl must start with https:// (http:// is allowed only for localhost)");
  }
  return url;
}

export class CorentError extends Error {
  constructor(message: string, public statusCode?: number) {
    super(message);
    this.name = "CorentError";
  }
}
export class InvalidRequestError extends CorentError { override name = "InvalidRequestError"; }
export class InsufficientBalanceError extends CorentError { override name = "InsufficientBalanceError"; }
export class RateLimitedError extends CorentError { override name = "RateLimitedError"; }
export class GenerationFailedError extends CorentError {
  override name = "GenerationFailedError";
  /** Set by films.wait(): the film as it stood when it stopped. */
  film?: Film;
}
/** films.wait() found the film cancelled. */
export class FilmCancelledError extends GenerationFailedError { override name = "FilmCancelledError"; }

interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch; // injectable for tests
}

export class Corent {
  private baseUrl: string;
  private apiKey: string;
  private fetchFn: typeof fetch;

  readonly images: Images;
  readonly videos: Videos;
  readonly speech: Speech;
  readonly text: Text;
  readonly jobs: Jobs;
  readonly batches: Batches;
  readonly films: Films;

  constructor(apiKey: string, options: ClientOptions = {}) {
    this.apiKey = apiKey;
    this.baseUrl = checkedBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.fetchFn = options.fetch ?? fetch;
    this.images = new Images(this);
    this.videos = new Videos(this);
    this.speech = new Speech(this);
    this.text = new Text(this);
    this.jobs = new Jobs(this);
    this.batches = new Batches(this);
    this.films = new Films(this);
  }

  /** Prepaid balance in cents. See `balance()` for what is actually spendable. */
  async balanceCents(): Promise<number> {
    const r = await this.request("GET", "/v1/account/balance");
    return r.balance_cents as number;
  }

  /** The full picture: the total, what running generations have reserved, and
   * what a new request can actually spend. availableCents is the number a 402
   * is decided against: check that one before an expensive batch. */
  async balance(): Promise<Balance> {
    const r = await this.request("GET", "/v1/account/balance");
    return {
      balanceCents: r.balance_cents as number,
      heldCents: (r.held_cents ?? 0) as number,
      availableCents: (r.available_cents ?? r.balance_cents) as number,
    };
  }

  /** The voices `speech.generate` will accept as voiceId. */
  async voices(): Promise<Voice[]> {
    const r = await this.request("GET", "/v1/voices");
    return (r.voices ?? []) as Voice[];
  }

  /** What this account has spent, by lane and over time. customerId narrows
   * it to the jobs you tagged with that id. */
  async usage(options: { customerId?: string } = {}): Promise<Record<string, unknown>> {
    const query = withCustomer({}, options.customerId);
    const suffix = query.customer_id ? `?customer_id=${encodeURIComponent(query.customer_id as string)}` : "";
    return this.request("GET", `/v1/account/usage${suffix}`);
  }

  /** Host a file on Corent and get back a URL every other call accepts as
   * imageUrl, maskUrl, sourceImageUrl or a reference image.
   *
   * `file` is a Blob or File (browser or Node 18+), raw bytes (Buffer,
   * Uint8Array, ArrayBuffer), or a file path (Node only). Up to 25 MB. The
   * content type comes from the File, then from the filename's extension,
   * else application/octet-stream: pass contentType or filename to type raw
   * bytes. */
  async upload(
    file: Blob | Uint8Array | ArrayBuffer | string,
    options: { contentType?: string; filename?: string; customerId?: string } = {},
  ): Promise<Upload> {
    let bytes: Blob;
    let name = options.filename;
    if (typeof file === "string") {
      // A path. Node only: the module name is built at runtime so a browser
      // bundler never tries to resolve it, and a browser fails clearly here.
      let fs: any;
      try {
        fs = await (new Function("m", "return import(m)") as (m: string) => Promise<any>)("node:fs/promises");
      } catch {
        throw new InvalidRequestError("a file path needs Node; pass a Blob or bytes instead", 400);
      }
      bytes = new Blob([(await fs.readFile(file)) as BlobPart]);
      name ??= file.split(/[\\/]/).pop() || "upload";
    } else if (file instanceof Blob) {
      bytes = file;
      name ??= (file as File).name || "upload";
      options.contentType ??= file.type || undefined;
    } else {
      bytes = new Blob([(file instanceof ArrayBuffer ? new Uint8Array(file) : file) as BlobPart]);
      name ??= "upload";
    }
    if (bytes.size > MAX_UPLOAD_BYTES) {
      throw new InvalidRequestError(`upload is ${bytes.size} bytes; the limit is ${MAX_UPLOAD_BYTES} (25 MB)`, 400);
    }
    const contentType = options.contentType || guessContentType(name);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: contentType }), name);
    const tagged = withCustomer({}, options.customerId);
    if (tagged.customer_id) form.append("customer_id", tagged.customer_id as string);
    const r = await this.request("POST", "/v1/uploads", form);
    return {
      url: r.url, id: r.id, contentType: r.content_type ?? contentType, bytes: r.bytes ?? bytes.size,
    };
  }

  /** Live status of Corent's four lanes (image, video, text, voice):
   * operational, degraded or down. Public. */
  async status(): Promise<Record<string, unknown>> {
    return this.request("GET", "/v1/status");
  }

  /** @deprecated Tiers are gone. Kept so old code still runs; it reads the
   * old catalog the API still serves. Use `quality: "best"` and
   * `maxCostCents` instead. */
  async tiers(): Promise<Record<string, unknown>[]> {
    const r = await this.request("GET", "/v1/tiers");
    return r.tiers as Record<string, unknown>[];
  }

  // -- API keys. These need a management key (or a signed-in session): a key
  // made only to manage the account. A generating key gets a 403 here.

  /** Every key on the account, newest first. The secret itself is never
   * returned after creation; keyPrefix identifies it. */
  async listApiKeys(): Promise<ApiKey[]> {
    const rows = (await this.request("GET", "/v1/account/api-keys")) as unknown;
    return (Array.isArray(rows) ? rows : []).map((row) => apiKeyFromRaw(row as Record<string, any>));
  }

  /** Make a new key. With nothing but a name it can do everything: every
   * lane, Corent's choice of model or any model you name. The full key is in
   * `apiKey` on the result, once: store it now. */
  async createApiKey(options: CreateApiKeyOptions = {}): Promise<ApiKey> {
    checkMaxCost(options.defaultMaxCostCents, "defaultMaxCostCents");
    const body: Record<string, unknown> = { name: options.name ?? "default" };
    if (options.scopes !== undefined) body.scopes = options.scopes;
    if (options.allowedModels !== undefined) body.allowed_models = options.allowedModels;
    if (options.defaultQuality !== undefined) body.default_quality = options.defaultQuality;
    if (options.defaultMaxCostCents !== undefined) body.default_max_cost_cents = options.defaultMaxCostCents;
    return apiKeyFromRaw(await this.request("POST", "/v1/account/api-keys", body, false, false));
  }

  /** Change a key's settings (PATCH). Only the fields you pass are changed;
   * null clears a setting. A change reaches requests within a minute. */
  async updateApiKey(keyId: string, changes: ApiKeyChanges): Promise<ApiKey> {
    const fields: [keyof ApiKeyChanges, string][] = [
      ["name", "name"],
      ["scopes", "scopes"],
      ["allowedModels", "allowed_models"],
      ["defaultQuality", "default_quality"],
      ["defaultMaxCostCents", "default_max_cost_cents"],
    ];
    const body: Record<string, unknown> = {};
    for (const [from, to] of fields) {
      if (changes?.[from] !== undefined) body[to] = changes[from];
    }
    if (Object.keys(body).length === 0) {
      throw new InvalidRequestError("pass at least one setting to change", 400);
    }
    if (body.default_max_cost_cents !== null) checkMaxCost(body.default_max_cost_cents, "defaultMaxCostCents");
    const r = await this.request("PATCH", `/v1/account/api-keys/${encodeURIComponent(keyId)}`, body);
    return apiKeyFromRaw(r ?? {}, keyId);
  }

  /** Turn a key off for good. Requests using it stop within a minute. */
  async revokeApiKey(keyId: string): Promise<boolean> {
    const r = await this.request("DELETE", `/v1/account/api-keys/${encodeURIComponent(keyId)}`);
    return Boolean(r.revoked);
  }

  /** The direct-access menu: every model you can pin by name, with its kind,
   * quality score and live status. Names come back in their published
   * spelling ("corent-seedream-5.0") and can be passed straight back as
   * `model`. Each row carries price_cents, in the unit price_unit states; the
   * exact charge comes back on each generation. Public. */
  async models(): Promise<Record<string, unknown>[]> {
    const r = await this.request("GET", "/v1/models");
    return r.models as Record<string, unknown>[];
  }

  /** Connect an owned OpenAI-compatible text endpoint using a management key.
   * This registers a connection; it does not certify the server as tested. */
  async connectCompute(options: { name: string; baseUrl: string; modelId: string; apiKey: string; displayName: string; inputCentsPerMtok?: number; outputCentsPerMtok?: number }): Promise<Record<string, unknown>> {
    return this.request("POST", "/v1/compute/endpoints", {
      name: options.name, base_url: options.baseUrl, model_id: options.modelId,
      api_key: options.apiKey, display_name: options.displayName,
      input_cents_per_mtok: options.inputCentsPerMtok ?? 0,
      output_cents_per_mtok: options.outputCentsPerMtok ?? 0,
    });
  }

  async computeEndpoints(): Promise<Record<string, unknown>[]> {
    const r = await this.request("GET", "/v1/compute/endpoints");
    return r.endpoints;
  }

  async pauseCompute(endpointId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/compute/endpoints/${encodeURIComponent(endpointId)}/pause`);
  }

  /** This generation key's private workspace identity. */
  async workspace(): Promise<Record<string, unknown>> {
    return this.request("GET", "/v1/workspace");
  }

  async memoryList(options: { namespace?: string; limit?: number; offset?: number } = {}): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) if (value !== undefined) params.set(key, String(value));
    return this.request("GET", `/v1/workspace/memory?${params}`);
  }

  async memoryGet(name: string, options: { namespace?: string } = {}): Promise<Record<string, unknown>> {
    return this.request("GET", this.memoryPath(options.namespace ?? "default", name));
  }

  /** Version 0 creates. Read before updating, and read again after a lost reply. */
  async memoryPut(name: string, value: unknown, options: { expectedVersion: number; namespace?: string }): Promise<Record<string, unknown>> {
    return this.request("PUT", this.memoryPath(options.namespace ?? "default", name), {
      value, expected_version: options.expectedVersion,
    }, false, false);
  }

  async memoryDelete(name: string, options: { expectedVersion: number; namespace?: string }): Promise<Record<string, unknown>> {
    return this.request("DELETE", `${this.memoryPath(options.namespace ?? "default", name)}?expected_version=${encodeURIComponent(options.expectedVersion)}`, undefined, false, false);
  }

  private memoryPath(namespace: string, name: string): string {
    if (![namespace, name].every(v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v))) {
      throw new Error("Memory namespace and name must be plain identifiers up to 64 characters");
    }
    return `/v1/workspace/memory/${namespace}/${name}`;
  }

  /** Browse open-model setup candidates; listing does not imply runnable. */
  async openModels(options: { query?: string; category?: string; offset?: number; limit?: number } = {}): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) params.set(key, String(value));
    }
    return this.request("GET", `/v1/open/models?${params.toString()}`);
  }

  /** Qualified builds available to the connected key. */
  async openAvailableModels(): Promise<Record<string, unknown>> {
    return this.request("GET", "/v1/open/availability");
  }

  /** Setup eligibility is separate from inference availability. */
  async openActivationOptions(options: { offset?: number; limit?: number } = {}): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({ offset: String(options.offset ?? 0), limit: String(options.limit ?? 100) });
    return this.request("GET", `/v1/open/activation-options?${params}`);
  }

  /** Request platform-funded setup; poll until ready before running a model. */
  async openActivate(model: string, idempotencyKey: string): Promise<Record<string, unknown>> {
    return this.request("POST", "/v1/open/activations", { model }, true, false, idempotencyKey);
  }

  async openActivationStatus(activationId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/open/activations/${encodeURIComponent(activationId)}`);
  }

  /** Prepare if needed, wait for capacity, then execute one durable request.
   * Poll the parent ID; reuse idempotencyKey after uncertainty. Setup is free
   * to the customer; maxCostCents bounds inference, not the preparation time.
   */
  async openInvoke(model: string, inputs: Record<string, unknown>, options: { maxCostCents: number; idempotencyKey: string; expiresInSeconds?: number }): Promise<Record<string, unknown>> {
    return this.request("POST", "/v1/open/invocations", {
      model, input: inputs, max_cost_cents: options.maxCostCents,
      expires_in_seconds: options.expiresInSeconds ?? 3600,
    }, true, false, options.idempotencyKey);
  }

  /** One call: ask, wait in line, run and return the finished request.
   * maxCostCents is the most you will pay; a failed run costs nothing. The
   * answer has done=true when it has ended (read state). After timeoutMs it
   * comes back with done=false: call again with the SAME idempotencyKey to
   * keep waiting, which never runs or charges the request twice. */
  async openRunAndWait(model: string, inputs: Record<string, unknown>, options: { maxCostCents: number; idempotencyKey: string; timeoutMs?: number; expiresInSeconds?: number }): Promise<Record<string, any>> {
    const body = { model, input: inputs, max_cost_cents: options.maxCostCents, expires_in_seconds: options.expiresInSeconds ?? 3600 };
    const deadline = Date.now() + (options.timeoutMs ?? 600_000);
    let result: Record<string, any> | undefined;
    for (;;) {
      const wait = Math.max(1, Math.min(OPEN_WAIT_SECONDS, Math.floor((deadline - Date.now()) / 1000)));
      const asked = Date.now();
      try {
        // Safe to repeat after a lost reply: same key, same request.
        result = result === undefined
          ? await this.request("POST", `/v1/open/invocations?wait=${wait}`, body, true, true, options.idempotencyKey)
          : await this.request("GET", `/v1/open/invocations/${encodeURIComponent(result.id)}?wait=${wait}`);
      } catch (err) {
        if (result === undefined || Date.now() >= deadline) throw err;
      }
      if (result!.done ?? OPEN_FINISHED.has(result!.state)) return result!;
      if (Date.now() >= deadline) return result!;
      if (Date.now() - asked < OPEN_PAUSE_MS) await sleep(OPEN_PAUSE_MS);
    }
  }

  /** Most allowed, held, charged and returned, in cents. Reads only. */
  async openInvocationReceipt(invocationId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/open/invocations/${encodeURIComponent(invocationId)}/receipt`);
  }

  /** The receipt of a direct run. Reads only. */
  async openRunReceipt(runId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/open/runs/${encodeURIComponent(runId)}/receipt`);
  }

  async openInvocationStatus(invocationId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/open/invocations/${encodeURIComponent(invocationId)}`);
  }

  /** Advance/reconcile the same parent request without creating another. */
  async openInvocationReconcile(invocationId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/open/invocations/${encodeURIComponent(invocationId)}/reconcile`, undefined, false, false);
  }

  /** Request cancellation; active holds remain until cleanup is confirmed. */
  async openInvocationStop(invocationId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/open/invocations/${encodeURIComponent(invocationId)}/stop`, undefined, false, false);
  }

  /** Executes only qualified models. Reuse idempotencyKey after an uncertain reply. */
  async openRun(model: string, prompt: string, options: { maxCostCents: number; idempotencyKey: string; maxNewTokens?: number }): Promise<Record<string, unknown>> {
    return this.request("POST", "/v1/open/runs", {
      model, input: { prompt, max_new_tokens: options.maxNewTokens ?? 128 },
      max_cost_cents: options.maxCostCents,
    }, true, false, options.idempotencyKey);
  }

  /** Run an available category build with its typed input; imports alone are not runnable. */
  async openGenerate(model: string, inputs: Record<string, unknown>, options: { maxCostCents: number; idempotencyKey: string }): Promise<Record<string, unknown>> {
    return this.request("POST", "/v1/open/runs", {
      model, input: inputs, max_cost_cents: options.maxCostCents,
    }, true, false, options.idempotencyKey);
  }

  async openRunStatus(runId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/open/runs/${encodeURIComponent(runId)}`);
  }

  async openRunReconcile(runId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/open/runs/${encodeURIComponent(runId)}/reconcile`, undefined, false, false);
  }

  /** Credit stays reserved until the worker confirms cleanup. */
  async openRunStop(runId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/open/runs/${encodeURIComponent(runId)}/stop`, undefined, false, false);
  }

  /** @internal */
  async request(
    method: string,
    path: string,
    body?: Record<string, unknown> | FormData,
    idempotent = false,
    retryTransport = true,
    idempotencyKey?: string,
  ): Promise<Record<string, any>> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": "corent-js/0.10.2",
    };
    // A FormData body sets its own multipart boundary; naming a type here
    // would break it.
    const multipart = typeof FormData !== "undefined" && body instanceof FormData;
    if (body && !multipart) headers["Content-Type"] = "application/json";
    // A caller-supplied key survives a process restart, so a job queue can
    // dedupe across workers; the auto-generated one only covers this call's
    // own retries.
    if (idempotent) headers["Idempotency-Key"] = idempotencyKey ?? crypto.randomUUID();

    // A call may be sent again only when sending it twice cannot act twice: a read, or a call
    // carrying an Idempotency-Key the API replays. Anything else is sent exactly once.
    const replaySafe = retryTransport && (method.toUpperCase() === "GET" || idempotent);
    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      let resp: Response;
      try {
        resp = await this.fetchFn(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: multipart ? (body as FormData) : body ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        lastError = err;
        // A transport error leaves it unknown whether the server ran the
        // request. Media calls carry an Idempotency-Key the API replays, so a
        // retry can't double-charge. /v1/chat/completions carries one too,
        // but the API does not replay an answer there, so the error is
        // surfaced instead of retried.
        if (!replaySafe) throw new CorentError(`request failed: ${err}`);
        await sleep(Math.min(2 ** attempt * 1000, 8000));
        continue;
      }
      if (resp.status < 400) return (await resp.json()) as Record<string, any>;
      if (resp.status === 429) {
        const retryAfter = Number(resp.headers.get("Retry-After") ?? 2 ** (attempt + 1));
        // The key's own daily limit lifts at midnight UTC, so waiting a few seconds cannot
        // help: stop here with the API's own sentence.
        const daily = await dailyLimitMessage(resp);
        if (daily !== undefined) throw new RateLimitedError(daily, 429);
        if (attempt < MAX_RETRIES) {
          await sleep(Math.min(retryAfter * 1000, 30_000));
          continue;
        }
        throw new RateLimitedError("rate limited", 429);
      }
      if ((resp.status === 502 || resp.status === 503) && replaySafe && attempt < MAX_RETRIES) {
        await sleep(Math.min(2 ** (attempt + 1) * 1000, 8000));
        continue;
      }
      throw await errorFor(resp);
    }
    throw new CorentError(`request failed after ${MAX_RETRIES} retries: ${lastError}`);
  }

  /** @internal */
  async waitForJob(jobId: string, timeoutMs: number): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = await this.request("GET", `/v1/jobs/${jobId}`);
      if (job.status === "completed") return job;
      if (job.status === "failed" || job.status === "cancelled") {
        throw new GenerationFailedError(
          (job.error as string) ?? (job.status === "cancelled" ? "cancelled" : "generation_failed"),
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new CorentError(
      `job ${jobId} still processing after ${Math.round(timeoutMs / 1000)}s; poll client.jobs.get("${jobId}") to resume`,
    );
  }
}

class Images {
  constructor(private c: Corent) {}

  /** Render an image. Corent picks the model. Submits as a background job
   * and polls, so a client timeout can never lose a finished render. Pass
   * wait:false for the Job.
   *
   * `quality: "best"` uses the top model for the job and costs more;
   * `maxCostCents` is the most this request may cost. A model named in the
   * prompt ("generate with seedream 5 a city at night") is used when it can
   * do the job; the result's `hint` and `modelFromPrompt` say what happened.
   *
   * `model` pins an exact model from client.models() instead of letting
   * Corent choose: never substituted, e.g.
   * model: "corent-seedream-5.0". maxCostCents still applies; quality does not. */
  async generate(
    prompt: string,
    options: RoutingOptions & {
      model?: string;
      style?: string;
      aspectRatio?: string;
      /** 1 to 4 public https image URLs that keep a character, face, or
       * product consistent across generations: the prompt is applied as an
       * EDIT of these references, and Corent sends it only to a model that
       * can edit. Omit for plain text-to-image. */
      referenceImageUrls?: string[];
      /** Reproducibility. The same seed, prompt and model give the same
       * image, so you can render it again and change one thing. The seed that
       * was actually used comes back on the result. */
      seed?: number;
      /** What must NOT appear, e.g. "text, watermark". */
      negativePrompt?: string;
      /** Image-to-image: start from this picture instead of from noise.
       * Different from referenceImageUrls, which pins an identity. */
      sourceImageUrl?: string;
      /** How far the render may travel from sourceImageUrl. 0 keeps it, 1 ignores it. */
      strength?: number;
      /** Delivered file type: png | jpeg | webp. png is the one with transparency. */
      outputFormat?: "png" | "jpeg" | "webp";
      /** Transparent background, for logos and cutouts. Forces png. */
      transparent?: boolean;
      /** Explicit pixel size. Pass both or neither. */
      width?: number;
      height?: number;
      /** Corent rewrites your prompt before dispatch to get a better render.
       * Set false to send it exactly as typed. */
      enhancePrompt?: boolean;
      /** Deliver the finished job to your own https endpoint instead of
       * polling. Returns the Job immediately when set. */
      webhookUrl?: string;
      /** Signs each delivery: X-Corent-Signature: t=<unix>,v1=HMAC-SHA256. */
      webhookSecret?: string;
      /** Your own idempotency key, so a retry from another process or after a
       * restart replays the original job instead of generating again. */
      idempotencyKey?: string;
      /** Your own end customer's id (1 to 128 characters). Tags the job so
       * client.usage({ customerId }) can split spend per customer. Accepted on
       * every generating call. */
      customerId?: string;
      wait?: false | true;
      timeoutMs?: number;
    } = {},
  ): Promise<GeneratedImage | Job> {
    if (options.referenceImageUrls && (options.referenceImageUrls.length < 1 || options.referenceImageUrls.length > 4)) {
      throw new InvalidRequestError("referenceImageUrls must contain 1 to 4 image URLs", 400);
    }
    const body: Record<string, unknown> = routing({
      prompt,
      aspect_ratio: options.aspectRatio ?? "1:1",
      async: true,
    }, options);
    if (options.model) body.model = options.model;
    if (options.style) body.style = options.style;
    if (options.referenceImageUrls) body.reference_image_urls = options.referenceImageUrls;
    if (options.seed !== undefined) body.seed = options.seed;
    if (options.negativePrompt) body.negative_prompt = options.negativePrompt;
    if (options.sourceImageUrl) body.source_image_url = options.sourceImageUrl;
    if (options.strength !== undefined) body.strength = options.strength;
    if (options.outputFormat) body.output_format = options.outputFormat;
    if (options.transparent) body.transparent = true;
    if (options.width !== undefined) body.width = options.width;
    if (options.height !== undefined) body.height = options.height;
    if (options.enhancePrompt === false) body.enhance_prompt = false;
    if (options.webhookUrl) {
      body.webhook_url = options.webhookUrl;
      if (options.webhookSecret) body.webhook_secret = options.webhookSecret;
      // The server delivers the result itself, so there is nothing to wait on.
      delete body.async;
    }
    withCustomer(body, options.customerId);
    const submitted = await this.c.request(
      "POST", "/v1/images/generate", body, true, true, options.idempotencyKey,
    );
    if (submitted.status === "completed") return imageFromJob(submitted); // idempotent replay
    if (options.webhookUrl || options.wait === false) {
      return { id: submitted.id, status: submitted.status, raw: submitted } as Job;
    }
    return imageFromJob(await this.c.waitForJob(submitted.id, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
  }

  /** Render several versions of one prompt in a single call, 2 to 10.
   *
   * Each one is a real render at the normal price, so asking for four costs
   * four images. They come back together, and `totalCostCents` is the whole
   * charge. Partial success is a real outcome: if three of four land you get
   * three and are billed for three.
   *
   * Different from client.batches.images(), which runs DIFFERENT prompts and
   * returns job ids to poll. This one runs the SAME prompt and waits. */
  async generateMany(
    prompt: string,
    count: number,
    options: Omit<NonNullable<Parameters<Images["generate"]>[1]>, "wait"> = {},
  ): Promise<{ images: GeneratedImage[]; totalCostCents?: number }> {
    if (count < 2 || count > MAX_IMAGES_PER_REQUEST) {
      throw new InvalidRequestError(
        `generateMany takes 2 to ${MAX_IMAGES_PER_REQUEST}; use generate() for one`,
        400,
      );
    }
    const body: Record<string, unknown> = routing({
      prompt,
      aspect_ratio: options.aspectRatio ?? "1:1",
      n: count,
    }, options);
    if (options.model) body.model = options.model;
    if (options.style) body.style = options.style;
    if (options.referenceImageUrls) body.reference_image_urls = options.referenceImageUrls;
    if (options.seed !== undefined) body.seed = options.seed;
    if (options.negativePrompt) body.negative_prompt = options.negativePrompt;
    if (options.sourceImageUrl) body.source_image_url = options.sourceImageUrl;
    if (options.strength !== undefined) body.strength = options.strength;
    if (options.outputFormat) body.output_format = options.outputFormat;
    if (options.transparent) body.transparent = true;
    if (options.width !== undefined) body.width = options.width;
    if (options.height !== undefined) body.height = options.height;
    if (options.enhancePrompt === false) body.enhance_prompt = false;
    withCustomer(body, options.customerId);

    const r = await this.c.request(
      "POST", "/v1/images/generate", body, true, true, options.idempotencyKey,
    );
    const meta = (r.meta ?? {}) as Record<string, any>;
    const receipt = receiptOf(meta, r);
    return {
      images: ((r.images ?? []) as Record<string, any>[]).map((image) => ({
        id: r.id, url: image.url, width: image.width, height: image.height,
        model: meta.model, costCents: undefined, ...unsupportedOf(meta), ...receipt,
      })),
      // The total for every image that actually landed.
      totalCostCents: meta.cost_cents,
    };
  }

  // -- image tools: fixed price, synchronous ---------------------------------

  /** Make an existing image bigger and sharper. Flat price. `prompt`
   * optionally guides the added detail; omit to enlarge faithfully.
   *
   * width/height come back undefined: these tools report a URL, not measured
   * pixels; client.jobs.get(id) has them. */
  async upscale(
    imageUrl: string,
    options: { prompt?: string; idempotencyKey?: string; maxCostCents?: number; customerId?: string } = {},
  ): Promise<GeneratedImage> {
    const body = withCustomer({ image_url: imageUrl }, options.customerId);
    if (options.prompt) body.prompt = options.prompt;
    routing(body, options);
    return this.tool("/v1/images/upscale", body, options.idempotencyKey);
  }

  /** Cut the subject out. Returns a PNG with a real transparent background,
   * for logos, product shots and compositing. */
  async removeBackground(
    imageUrl: string,
    options: { idempotencyKey?: string; maxCostCents?: number; customerId?: string } = {},
  ): Promise<GeneratedImage> {
    const body = withCustomer({ image_url: imageUrl }, options.customerId);
    routing(body, options);
    return this.tool("/v1/images/remove-background", body, options.idempotencyKey);
  }

  /** Regenerate ONLY the masked region and leave every other pixel alone.
   * `maskUrl` is a black-and-white mask the same size as the image: WHITE is
   * regenerated, BLACK is preserved pixel for pixel (the result is a lossless
   * PNG, so those are identical values re-encoded).
   *
   * Different from referenceImageUrls on generate(), which regenerates the
   * subject from a likeness. This keeps the unmasked pixels exactly, which is
   * what an advertisement needs when the product carries someone else's
   * trademark. The result's `costCents` is the price. */
  async edit(
    imageUrl: string,
    maskUrl: string,
    prompt: string,
    options: {
      /** @deprecated Has no effect here (this tool does not route by
       * quality). Still sent when you pass it, so old code keeps working. */
      tier?: Tier;
      idempotencyKey?: string;
      maxCostCents?: number; customerId?: string;
    } = {},
  ): Promise<GeneratedImage> {
    const body = withCustomer({ image_url: imageUrl, mask_url: maskUrl, prompt }, options.customerId);
    if (options.tier) body.tier = options.tier;
    routing(body, options);
    return this.tool("/v1/images/edit", body, options.idempotencyKey);
  }

  private async tool(path: string, body: Record<string, unknown>, idempotencyKey?: string): Promise<GeneratedImage> {
    let r = await this.c.request("POST", path, body, true, true, idempotencyKey);
    // An idempotent replay of a tool job that is still running.
    if (r.status && r.status !== "completed") r = await this.c.waitForJob(r.id, DEFAULT_WAIT_TIMEOUT_MS);
    return imageFromTool(r);
  }
}

class Videos {
  constructor(private c: Corent) {}

  /** Render a video (1 to 5 minutes typical). Corent picks the model.
   * `quality: "best"` uses the top model for the job and costs more;
   * `maxCostCents` is the most this clip may cost (length and resolution
   * included). A model named in the prompt ("use seedance 2.5: a fox running
   * in snow") is used when it can do the job.
   *
   * resolution: 720p | 1080p | 4k. If the chosen model tops out lower it
   * steps down to the closest it offers, never refused. imageUrl animates an
   * existing image as the FIRST frame (image-to-video); a previous clip's
   * lastFrameUrl there continues the shot.
   *
   * `model` pins an exact model from client.models(): never substituted, and
   * duration/resolution snap to THAT model's own menu, e.g.
   * model: "corent-seedance-2.5". maxCostCents still applies; quality does not.
   *
   * References (model "corent-seedance-2.5" or "corent-seedance-2.6"): referenceImageUrls (up to 30),
   * referenceVideoUrls (up to 10) and referenceAudioUrls (up to 10) are named
   * in the prompt as "@Image 1", "@Video 1", "@Audio 1" in the order given.
   * `task` says what to do with them: auto (default), reference, edit (change
   * something in @Video 1; keeps its length, so no durationS) or extend
   * (continue @Video 1); videos.edit() and videos.extend() set that up.
   * Photos of REAL people are rejected as references; characters
   * generated inside Corent are accepted.
   *
   * Three rules the API enforces are checked here first (InvalidRequestError,
   * nothing sent): first/last frame and reference* cannot be mixed; an edit
   * takes no durationS; on first/last-frame, edit and extend the aspectRatio
   * must be omitted or "adaptive". client.models() reports
   * supports_reference_images, supports_video_edit, supports_video_extend and
   * supports_last_frame per video model; an incapable model answers 400. */
  async generate(
    prompt: string,
    options: RoutingOptions & {
      model?: string;
      style?: string;
      /** Omit with imageUrl, edit and extend, or pass "adaptive". */
      aspectRatio?: string;
      durationS?: number;
      resolution?: "720p" | "1080p" | "4k";
      imageUrl?: string;
      /** Ask for native sound. Some models render audio and some are
       * silent. true routes only to models that deliver sound, so a silent
       * model can never quietly serve the request; false prefers a silent
       * one; omit to let routing choose. */
      audio?: boolean;
      /** The frame the clip should END on. With imageUrl this is the
       * go-from-A-to-B effect. */
      endImageUrl?: string;
      /** Camera move: static | pan_left | pan_right | zoom_in | zoom_out |
       * orbit_left | orbit_right | tilt_up | tilt_down. */
      camera?: string;
      /** What must NOT appear in the clip. */
      negativePrompt?: string;
      seed?: number;
      fps?: number;
      /** Set false to send your prompt exactly as typed. */
      enhancePrompt?: boolean;
      /** 1 to 30 images the clip should keep to, "@Image 1" ... in the prompt. */
      referenceImageUrls?: string[];
      /** 1 to 10 clips, "@Video 1" ... in the prompt: the source of an edit
       * or extend, or motion to follow. */
      referenceVideoUrls?: string[];
      /** 1 to 10 audio files, "@Audio 1" ... in the prompt. */
      referenceAudioUrls?: string[];
      task?: VideoTask;
      /** true also stores a PNG of the final frame and returns it as
       * lastFrameUrl, so the next clip can start exactly there. */
      returnLastFrame?: boolean;
      /** Delivered file type (default mp4). */
      outputFormat?: "mp4" | "mov";
      /** Deliver the finished clip to your own https endpoint instead of
       * polling. Recommended for video, which takes 1 to 5 minutes. */
      webhookUrl?: string;
      webhookSecret?: string;
      idempotencyKey?: string;
      /** Your own end customer's id (1 to 128 characters), for per-customer usage. */
      customerId?: string;
      wait?: false | true;
      timeoutMs?: number;
    } = {},
  ): Promise<GeneratedVideo | Job> {
    // aspectRatio is only sent when the caller names one. Defaulting it to
    // "16:9" made "I want landscape" and "I didn't say" the same request, so an
    // imageUrl animation could not be expressed at all -- those models render
    // the source still's shape and now refuse a named one outright.
    const body: Record<string, unknown> = { prompt };
    if (options.aspectRatio) body.aspect_ratio = options.aspectRatio;
    routing(body, options);
    if (options.model) body.model = options.model;
    if (options.style) body.style = options.style;
    if (options.durationS !== undefined) body.duration_s = options.durationS;
    if (options.resolution) body.resolution = options.resolution;
    if (options.imageUrl) body.image_url = options.imageUrl;
    if (options.audio !== undefined) body.audio = options.audio;
    if (options.endImageUrl) body.end_image_url = options.endImageUrl;
    if (options.camera) body.camera = options.camera;
    if (options.negativePrompt) body.negative_prompt = options.negativePrompt;
    if (options.seed !== undefined) body.seed = options.seed;
    if (options.fps !== undefined) body.fps = options.fps;
    if (options.enhancePrompt === false) body.enhance_prompt = false;
    if (options.referenceImageUrls !== undefined) body.reference_image_urls = [...options.referenceImageUrls];
    if (options.referenceVideoUrls !== undefined) body.reference_video_urls = [...options.referenceVideoUrls];
    if (options.referenceAudioUrls !== undefined) body.reference_audio_urls = [...options.referenceAudioUrls];
    if (options.task) body.task = options.task;
    if (options.returnLastFrame !== undefined) body.return_last_frame = options.returnLastFrame;
    if (options.outputFormat) body.output_format = options.outputFormat;
    checkVideoRules(body);
    if (options.webhookUrl) {
      body.webhook_url = options.webhookUrl;
      if (options.webhookSecret) body.webhook_secret = options.webhookSecret;
    }
    withCustomer(body, options.customerId);
    const submitted = await this.c.request(
      "POST", "/v1/videos/generate", body, true, true, options.idempotencyKey,
    );
    if (options.webhookUrl || options.wait === false) {
      return jobFromRaw(submitted);
    }
    return videoFromJob(await this.c.waitForJob(submitted.id, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
  }

  /** Change something in an existing clip: add, remove, replace or change,
   * named in the prompt as @Video 1 ("Replace the red car in @Video 1 with a
   * blue bicycle"). The result keeps the source clip's length and shape, so
   * durationS and aspectRatio are refused. You pay for the length of the
   * source clip as well as the edited clip. Runs on corent-seedance-2.5
   * unless you pass model. Extra images/audio ride as
   * @Image 1 / @Audio 1; everything else is passed through to generate(). */
  async edit(
    prompt: string,
    videoUrl: string,
    options: Omit<VideoOptions, "task" | "referenceVideoUrls" | "imageUrl" | "endImageUrl" | "durationS"> = {},
  ): Promise<GeneratedVideo | Job> {
    const { model, ...rest } = options;
    return this.generate(prompt, {
      ...rest,
      model: model ?? DEFAULT_EDIT_MODEL,
      task: "edit",
      referenceVideoUrls: [videoUrl],
    });
  }

  /** Continue an existing clip (@Video 1) with what happens next
   * (direction "forward", the default) or before ("backward"). The direction
   * line is folded into the prompt for you; durationS is the seconds of NEW
   * footage. You get the WHOLE extended video back, and you pay for the new
   * seconds plus the source clip. With durationS set and a clip you uploaded
   * to Corent, only a few seconds of it are counted.
   * Keeps the source shape, so aspectRatio is refused. Pair with
   * returnLastFrame to chain further shots. */
  async extend(
    prompt: string,
    videoUrl: string,
    options: Omit<VideoOptions, "task" | "referenceVideoUrls" | "imageUrl" | "endImageUrl"> & {
      direction?: "forward" | "backward";
    } = {},
  ): Promise<GeneratedVideo | Job> {
    const { model, direction = "forward", ...rest } = options;
    if (direction !== "forward" && direction !== "backward") {
      throw new InvalidRequestError('direction must be "forward" or "backward"', 400);
    }
    return this.generate(`Extend @Video 1 ${direction}. ${prompt}`, {
      ...rest,
      model: model ?? DEFAULT_EDIT_MODEL,
      task: "extend",
      referenceVideoUrls: [videoUrl],
    });
  }
}

type VideoOptions = NonNullable<Parameters<Videos["generate"]>[1]>;

/** The rules POST /v1/videos/generate enforces, mirrored so a bad
 * combination is refused before it costs a round trip. */
function checkVideoRules(body: Record<string, unknown>, where = ""): void {
  const bad = (message: string): never => {
    throw new InvalidRequestError(`${where}${message}`, 400);
  };
  for (const [key, cap] of [
    ["reference_image_urls", MAX_REFERENCE_IMAGES],
    ["reference_video_urls", MAX_REFERENCE_VIDEOS],
    ["reference_audio_urls", MAX_REFERENCE_AUDIO],
  ] as const) {
    const urls = body[key];
    if (urls !== undefined && (!Array.isArray(urls) || urls.length < 1 || urls.length > cap)) {
      bad(`${key} takes 1 to ${cap} URLs, got ${Array.isArray(urls) ? urls.length : typeof urls}`);
    }
  }
  const task = (body.task as string | undefined) ?? "auto";
  if (!(VIDEO_TASKS as readonly string[]).includes(task)) {
    bad(`task must be one of ${VIDEO_TASKS.join(", ")}; got "${task}"`);
  }
  const frames = Boolean(body.image_url || body.end_image_url);
  const refs = ["reference_image_urls", "reference_video_urls", "reference_audio_urls"].some(
    (k) => Array.isArray(body[k]) && (body[k] as unknown[]).length > 0,
  );
  if (frames && refs) {
    bad("imageUrl/endImageUrl (first/last frame) cannot be combined with reference*: pick one way to guide the clip");
  }
  if ((task === "edit" || task === "extend") && !(Array.isArray(body.reference_video_urls) && body.reference_video_urls.length)) {
    bad(`task ${task} needs at least one referenceVideoUrls entry: the clip to ${task}`);
  }
  if (task === "edit" && body.duration_s !== undefined) {
    bad("omit durationS on an edit task: the edited clip keeps the source clip's length");
  }
  if ((frames || task === "edit" || task === "extend") && body.aspect_ratio !== undefined && body.aspect_ratio !== "adaptive") {
    bad('aspectRatio must be omitted or "adaptive" on first/last-frame, edit and extend tasks: the clip keeps the source\'s shape');
  }
}

class Speech {
  constructor(private c: Corent) {}

  /** Text to speech; synchronous, returns the finished audio and exact charge.
   * Corent picks the model; `quality: "best"` asks for the top one and
   * `maxCostCents` caps the charge. A model named at the start of the text
   * ("using eleven v3, read this: hello") is used when it can be, and those
   * words are not read aloud. `model` pins an exact speech model from
   * client.models(), e.g. model: "corent-eleven-multilingual-v2". */
  async generate(
    text: string,
    options: Omit<RoutingOptions, "tier"> & {
      voiceId?: string;
      model?: string;
      /** 0 to 1. Low is more expressive and more variable; high is steadier. */
      stability?: number;
      /** 0 to 1. How closely to hold the original voice's character. */
      similarity?: number;
      /** 0 to 1. Extra expressiveness. */
      style?: number;
      /** Playback speed; 1.0 is natural pace. */
      speed?: number;
      /** ISO code for the multilingual models, e.g. "en" or "pt-BR". */
      language?: string;
      /** "mp3" | "wav" | "pcm", or an exact "mp3_44100_128". */
      outputFormat?: string;
      idempotencyKey?: string;
      /** Your own end customer's id (1 to 128 characters), for per-customer usage. */
      customerId?: string;
    } = {},
  ): Promise<GeneratedSpeech> {
    const body: Record<string, unknown> = routing({ text }, options);
    if (options.voiceId) body.voice_id = options.voiceId;
    if (options.model) body.model = options.model;
    if (options.stability !== undefined) body.stability = options.stability;
    if (options.similarity !== undefined) body.similarity = options.similarity;
    if (options.style !== undefined) body.style = options.style;
    if (options.speed !== undefined) body.speed = options.speed;
    if (options.language) body.language = options.language;
    if (options.outputFormat) body.output_format = options.outputFormat;
    withCustomer(body, options.customerId);
    // Keyed, so a retry is never charged a second time.
    const r = await this.c.request("POST", "/v1/audio/speech", body, true, true, options.idempotencyKey);
    const meta = (r.meta ?? {}) as Record<string, any>;
    return { id: r.id, url: r.audio_url, model: meta.model, costCents: meta.cost_cents, ...receiptOf(meta, r) };
  }
}

interface TextOptions extends RoutingOptions {
  model?: string;
  maxTokens?: number;
  /** OpenAI's newer alias; honoured by the API when maxTokens is absent. */
  maxCompletionTokens?: number;
  temperature?: number;
  tools?: Record<string, unknown>[];
  /** "auto" | "none" | "required" | { type: "function", function: { name } } */
  toolChoice?: unknown;
  responseFormat?: Record<string, unknown>;
  /** Your own end customer's id (1 to 128 characters), for per-customer usage. */
  customerId?: string;
  /** Your own key for this call (one is generated when you pass none), sent
   * as the Idempotency-Key header like every other paid call. */
  idempotencyKey?: string;
}

class Text {
  constructor(private c: Corent) {}

  /** One prompt in, the finished text out. `system` frames the request.
   *
   * Corent picks the model. `quality: "best"` asks for the top model and
   * costs more; `maxCostCents` is the most this answer may cost (priced on
   * maxTokens). `model` pins an exact text model from client.models() (kind
   * "text"), e.g. model: "corent-claude-opus-5". A model named inside a chat
   * prompt is not picked up: pin it with `model`. */
  async generate(prompt: string, options: TextOptions & { system?: string } = {}): Promise<GeneratedText> {
    const messages: ChatMessage[] = options.system
      ? [{ role: "system", content: options.system }, { role: "user", content: prompt }]
      : [{ role: "user", content: prompt }];
    return this.chat(messages, options);
  }

  /** A full OpenAI-shaped conversation, including tool results. Takes the
   * same quality, maxCostCents and model as generate(). Streaming is not
   * wrapped here: point any OpenAI client at https://api.corent.tech/v1 with
   * your Corent key for that. */
  async chat(messages: ChatMessage[], options: TextOptions = {}): Promise<GeneratedText> {
    const { tier, ...rest } = options;
    const body: Record<string, unknown> = routing({
      // The API's `model` field carries both modes: a pinned catalog name
      // ("corent-claude-opus-5"), or "corent", where Corent picks (see
      // ROUTED_TEXT_MODEL); quality and maxCostCents ride in their own
      // fields. A legacy tier still goes out the way it always did, as
      // "corent/text-<tier>", so old code keeps its old price contract.
      // Whatever the caller pins goes through verbatim; the API still accepts
      // the older bare spellings.
      model: options.model ?? (tier ? `corent/text-${tier}` : ROUTED_TEXT_MODEL),
      messages,
    }, rest);
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
    if (options.maxCompletionTokens !== undefined) body.max_completion_tokens = options.maxCompletionTokens;
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.tools) body.tools = options.tools;
    if (options.toolChoice !== undefined) body.tool_choice = options.toolChoice;
    if (options.responseFormat) body.response_format = options.responseFormat;
    withCustomer(body, options.customerId);
    // Keyed like every other paid call. The API does not replay an answer on
    // /v1/chat/completions, so a transport error is surfaced rather than
    // retried (see request()).
    const r = await this.c.request("POST", "/v1/chat/completions", body, true, false, options.idempotencyKey);
    const choice = (r.choices ?? [{}])[0] as Record<string, any>;
    const message = (choice.message ?? {}) as Record<string, any>;
    const usage = (r.usage ?? {}) as Record<string, any>;
    const extension = (r.corent ?? {}) as Record<string, any>;
    // Chat never reads a model out of a prompt, so no modelFromPrompt here.
    const { modelFromPrompt: _ignored, ...receipt } = receiptOf(extension, r);
    return {
      id: r.id,
      text: message.content ?? "",
      model: r.model,
      finishReason: choice.finish_reason,
      toolCalls: message.tool_calls,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      costCents: extension.cost_cents,
      ...receipt,
    };
  }
}

/** Up to 50 renders in one call. Every item bills at the normal rate, so a
 * 30-item image batch costs 30 generations: check client.balance() first.
 * Asynchronous: submit returns immediately, then poll progress() or give the
 * server a webhookUrl and let it deliver each item. */
interface BatchOptions {
  webhookUrl?: string;
  webhookSecret?: string;
  idempotencyKey?: string;
  /** The default customer for every item; an item's own customerId overrides it. */
  customerId?: string;
}

class Batches {
  constructor(private c: Corent) {}

  async images(items: ImageBatchItem[], options: BatchOptions = {}): Promise<SubmittedBatch> {
    return this.submit("/v1/images/generate/batch", items.map(imageBatchItemBody), options);
  }

  async videos(items: VideoBatchItem[], options: BatchOptions = {}): Promise<SubmittedBatch> {
    const bodies = items.map(videoBatchItemBody);
    bodies.forEach((body, i) => checkVideoRules(body, `items[${i}]: `));
    return this.submit("/v1/videos/generate/batch", bodies, options);
  }

  /** How far along a submitted batch is, and each item's job id. Fetch a
   * finished item's media with client.jobs.get(). */
  async progress(batchId: string): Promise<BatchProgress> {
    const r = await this.c.request("GET", `/v1/batches/${batchId}`);
    return {
      batchId: r.batch_id, total: r.total, completed: r.completed,
      failed: r.failed, pending: r.pending, jobs: r.jobs ?? [],
    };
  }

  private async submit(
    path: string,
    items: Record<string, unknown>[],
    options: BatchOptions,
  ): Promise<SubmittedBatch> {
    if (items.length < 1 || items.length > MAX_BATCH_ITEMS) {
      throw new InvalidRequestError(`a batch takes 1 to ${MAX_BATCH_ITEMS} items, got ${items.length}`, 400);
    }
    const body: Record<string, unknown> = withCustomer({ items }, options.customerId);
    if (options.webhookUrl) {
      body.webhook_url = options.webhookUrl;
      if (options.webhookSecret) body.webhook_secret = options.webhookSecret;
    }
    // Keyed: a batch is the most expensive call here, and a blind retry
    // without this would fan out a second 50 items.
    const r = await this.c.request("POST", path, body, true, true, options.idempotencyKey);
    return { batchId: r.batch_id, jobIds: r.job_ids ?? [] };
  }
}

/** Check a film's brief and options locally, so a bad request never costs a
 * round trip. Returns the API body. */
function filmBody(brief: unknown, options: FilmOptions): Record<string, unknown> {
  if (typeof brief !== "string" || !brief.trim()) {
    throw new InvalidRequestError("brief is required: describe the film in a sentence", 400);
  }
  if (brief.length > MAX_FILM_BRIEF_CHARS) {
    throw new InvalidRequestError(`brief is ${brief.length} characters; the limit is ${MAX_FILM_BRIEF_CHARS}`, 400);
  }
  const body: Record<string, unknown> = { brief };
  if (options.durationS !== undefined) {
    const d = options.durationS;
    if (typeof d !== "number" || !Number.isInteger(d) || d < MIN_FILM_DURATION_S || d > MAX_FILM_DURATION_S) {
      throw new InvalidRequestError(
        `durationS must be a whole number of seconds from ${MIN_FILM_DURATION_S} to ${MAX_FILM_DURATION_S}; got ${d}`,
        400,
      );
    }
    body.duration_s = d;
  }
  if (options.aspectRatio !== undefined) {
    if (!(FILM_ASPECTS as readonly string[]).includes(options.aspectRatio)) {
      throw new InvalidRequestError(`aspectRatio must be one of ${FILM_ASPECTS.join(", ")}`, 400);
    }
    body.aspect_ratio = options.aspectRatio;
  }
  if (options.resolution !== undefined) {
    if (!(FILM_RESOLUTIONS as readonly string[]).includes(options.resolution)) {
      throw new InvalidRequestError(`resolution must be one of ${FILM_RESOLUTIONS.join(", ")}`, 400);
    }
    body.resolution = options.resolution;
  }
  if (options.language) body.language = options.language;
  return body;
}

/** One sentence in, one finished film with sound out. Corent writes the
 * script, creates the characters once, shoots every scene with those
 * characters and their dialogue, checks quality, reshoots a bad scene once,
 * and joins it all into one video.
 *
 * plan() is free and shows the price. create() spends, and the charge never
 * goes above maxCostCents. A 50 second 720p film with five characters costs
 * roughly $10 to $20 and takes about 15 to 30 minutes. */
class Films {
  constructor(private c: Corent) {}

  /** Write the film without making it: title, logline, characters, every scene
   * with its dialogue, and the estimated price. Free; kept for 24 hours. */
  async plan(brief: string, options: FilmOptions & { customerId?: string } = {}): Promise<FilmPlan> {
    const body = withCustomer(filmBody(brief, options), options.customerId);
    return filmPlanFromRaw(await this.c.request("POST", "/v1/films/plan", body));
  }

  /** Start making a film. Returns at once with filmId and status "queued";
   * follow it with wait() or get(), or pass webhookUrl. Pass planId from
   * plan(), or a brief with the same options. maxCostCents is required.
   * Sends an Idempotency-Key, so a retry can never start a second film. */
  async create(options: FilmCreateOptions): Promise<Film> {
    const opts = (options ?? {}) as Partial<FilmCreateOptions>;
    const ceiling = opts.maxCostCents;
    if (typeof ceiling !== "number" || !Number.isInteger(ceiling) || ceiling < 1) {
      throw new InvalidRequestError("maxCostCents is required: the most this film may cost, in whole cents", 400);
    }
    let body: Record<string, unknown>;
    if (opts.planId) {
      const extras = [opts.brief, opts.durationS, opts.aspectRatio, opts.resolution, opts.language];
      if (extras.some((v) => v !== undefined)) {
        throw new InvalidRequestError(
          "a plan already fixes the story, length, shape and resolution: pass planId on its own, or call plan() again with the new options",
          400,
        );
      }
      body = { plan_id: opts.planId };
    } else if (opts.brief !== undefined) {
      body = filmBody(opts.brief, opts);
    } else {
      throw new InvalidRequestError("pass the planId from films.plan(), or a brief", 400);
    }
    body.max_cost_cents = ceiling;
    if (opts.webhookUrl) {
      body.webhook_url = opts.webhookUrl;
      if (opts.webhookSecret) body.webhook_secret = opts.webhookSecret;
    }
    withCustomer(body, opts.customerId);
    return filmFromRaw(await this.c.request("POST", "/v1/films", body, true, true, opts.idempotencyKey));
  }

  /** Where a film is: its stage, progressPercent, each scene, and when
   * completed the finished videoUrl and costCents. */
  async get(filmId: string): Promise<Film> {
    return filmFromRaw(await this.c.request("GET", `/v1/films/${encodeURIComponent(filmId)}`), filmId);
  }

  /** Check the film every pollIntervalMs (default 60 seconds) until it is done
   * and return the finished Film. Throws GenerationFailedError if it failed
   * and FilmCancelledError if it was cancelled (the film is on error.film). Throws CorentError after timeoutMs (default one hour)
   * with the film still going: call wait() again to keep waiting. */
  async wait(filmId: string, options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<Film> {
    const pollIntervalMs = options.pollIntervalMs ?? FILM_POLL_INTERVAL_MS;
    const timeoutMs = options.timeoutMs ?? FILM_WAIT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const film = await this.get(filmId);
      if (film.status === "completed") return film;
      if (film.status === "failed" || film.status === "cancelled") {
        const message = film.errorMessage ?? film.error ?? `film_${film.status}`;
        const err = film.status === "cancelled" ? new FilmCancelledError(message) : new GenerationFailedError(message);
        err.film = film;
        throw err;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new CorentError(
          `film ${filmId} is still ${film.status} after ${Math.round(timeoutMs / 1000)}s; call client.films.wait("${filmId}") to keep waiting`,
        );
      }
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  }

  /** Stop a film that has not finished. The footage and pictures already
   * bought for it, including a shot still being made, are charged, never more
   * than the estimate. costCents in the reply is undefined then: get() shows 0
   * until the charge lands, then the amount. */
  async cancel(filmId: string): Promise<Film> {
    return filmFromRaw(await this.c.request("POST", `/v1/films/${encodeURIComponent(filmId)}/cancel`), filmId);
  }

  /** This account's films, newest first, one page at a time. customerId
   * narrows it to the films you tagged with that id. */
  async list(options: { customerId?: string; limit?: number; cursor?: string } = {}): Promise<FilmList> {
    const query = new URLSearchParams();
    const tagged = withCustomer({}, options.customerId);
    if (tagged.customer_id) query.set("customer_id", tagged.customer_id as string);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    const suffix = query.toString() ? `?${query}` : "";
    const r = (await this.c.request("GET", `/v1/films${suffix}`)) as Record<string, any> | Record<string, any>[];
    const rows = (Array.isArray(r) ? r : (r.films ?? r.items ?? r.data ?? [])) as Record<string, any>[];
    const nextCursor = Array.isArray(r) ? undefined : (r.next_cursor ?? r.next ?? undefined);
    return { films: rows.map((row) => filmFromRaw(row)), nextCursor };
  }
}

const orUndef = <T>(v: T | null | undefined): T | undefined => (v === null ? undefined : v);

function filmCharacterFromRaw(raw: Record<string, any>): FilmCharacter {
  return {
    id: raw.id,
    name: orUndef(raw.name),
    description: orUndef(raw.description),
    imageUrl: orUndef(raw.image_url),
  };
}

function filmSceneFromRaw(raw: Record<string, any>): FilmScene {
  return {
    index: raw.index,
    durationS: orUndef(raw.duration_s),
    setting: orUndef(raw.setting),
    action: orUndef(raw.action),
    camera: orUndef(raw.camera),
    characters: [...(raw.characters ?? [])],
    dialogue: ((raw.dialogue ?? []) as Record<string, any>[]).map((d) => ({ characterId: d.character_id, line: d.line })),
    status: orUndef(raw.status),
    videoUrl: orUndef(raw.video_url),
    lastFrameUrl: orUndef(raw.last_frame_url),
    reshoots: orUndef(raw.reshoots),
  };
}

function filmPlanFromRaw(raw: Record<string, any>): FilmPlan {
  return {
    planId: raw.plan_id,
    title: orUndef(raw.title),
    logline: orUndef(raw.logline),
    style: orUndef(raw.style),
    characters: ((raw.characters ?? []) as Record<string, any>[]).map(filmCharacterFromRaw),
    scenes: ((raw.scenes ?? []) as Record<string, any>[]).map(filmSceneFromRaw),
    totalDurationS: orUndef(raw.total_duration_s),
    estimatedCostCents: orUndef(raw.estimated_cost_cents),
    estimatedCostRange: orUndef(raw.estimated_cost_range),
    expiresAt: orUndef(raw.expires_at),
    raw,
  };
}

function filmFromRaw(raw: Record<string, any>, filmId?: string): Film {
  return {
    filmId: raw.film_id ?? filmId,
    status: raw.status,
    progressPercent: orUndef(raw.progress_percent),
    stageDetail: orUndef(raw.stage_detail),
    title: orUndef(raw.title),
    characters: ((raw.characters ?? []) as Record<string, any>[]).map(filmCharacterFromRaw),
    scenes: ((raw.scenes ?? []) as Record<string, any>[]).map(filmSceneFromRaw),
    videoUrl: orUndef(raw.video_url),
    durationS: orUndef(raw.duration_s),
    estimatedCostCents: orUndef(raw.estimated_cost_cents),
    costCents: orUndef(raw.cost_cents),
    billed: orUndef(raw.billed),
    qualityNotes: [...(raw.quality_notes ?? [])],
    error: orUndef(raw.error),
    errorMessage: orUndef(raw.error_message),
    createdAt: orUndef(raw.created_at),
    completedAt: orUndef(raw.completed_at),
    customerId: orUndef(raw.customer_id),
    raw,
  };
}

class Jobs {
  constructor(private c: Corent) {}

  async get(jobId: string): Promise<Job> {
    return jobFromRaw(await this.c.request("GET", `/v1/jobs/${jobId}`));
  }

  /** Stop a job that has not finished.
   *
   * Free when it has not started yet. A video already started is
   * charged, never more than its hold: costCents says how much, or is null
   * when the amount is not known yet (read the job for it later). A job that
   * completed just before the cancel landed stays
   * completed and stays billed for what was really delivered; `cancelled`
   * says which happened. */
  async cancel(jobId: string): Promise<{ id: string; status: string; cancelled: boolean; costCents: number | null; detail?: string }> {
    const r = await this.c.request("POST", `/v1/jobs/${jobId}/cancel`);
    return { id: r.id, status: r.status, cancelled: Boolean(r.cancelled), costCents: r.cost_cents ?? null, ...(r.detail ? { detail: r.detail } : {}) };
  }

  async wait(jobId: string, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<Job> {
    return jobFromRaw(await this.c.waitForJob(jobId, timeoutMs));
  }
}

function jobFromRaw(raw: Record<string, any>): Job {
  const video = ((raw.videos ?? [{}])[0] ?? {}) as Record<string, any>;
  const job: Job = { id: raw.id, status: raw.status, raw };
  if (raw.last_frame_url != null) job.lastFrameUrl = raw.last_frame_url;
  if (raw.task != null) job.task = raw.task;
  const durationS = raw.duration_s ?? video.duration_s;
  if (durationS != null) job.durationS = durationS;
  return job;
}

/** The API's sentence when a 429 is the key's own daily limit, else undefined. */
async function dailyLimitMessage(resp: Response): Promise<string | undefined> {
  let detail: unknown;
  try {
    detail = ((await resp.json()) as { detail?: unknown })?.detail;
  } catch {
    return undefined;
  }
  if (!detail || typeof detail !== "object") return undefined;
  const { limit, message } = detail as { limit?: unknown; message?: unknown };
  if (limit !== "daily_cost_cap") return undefined;
  return typeof message === "string" && message ? message : "This API key has reached its daily limit.";
}

async function errorFor(resp: Response): Promise<CorentError> {
  let message: string;
  try {
    const parsed = (await resp.json()) as { detail?: unknown };
    message = typeof parsed.detail === "string" ? parsed.detail : JSON.stringify(parsed.detail ?? parsed);
  } catch {
    message = `HTTP ${resp.status}`;
  }
  if (resp.status === 402) return new InsufficientBalanceError(message, 402);
  if (resp.status === 400 || resp.status === 422) return new InvalidRequestError(message, resp.status);
  return new CorentError(message, resp.status);
}

/** meta.unsupported_options, or nothing when every setting was used: an
 * ignored setting must never look applied. */
function unsupportedOf(meta: Record<string, any>): { unsupportedOptions?: string[] } {
  const found = meta.unsupported_options;
  return Array.isArray(found) && found.length > 0 ? { unsupportedOptions: found.map(String) } : {};
}

function imageFromJob(job: Record<string, any>): GeneratedImage {
  const image = (job.images ?? [{}])[0] as Record<string, any>;
  const meta = (job.meta ?? {}) as Record<string, any>;
  return {
    id: job.id, url: image.url, width: image.width, height: image.height,
    model: meta.model, costCents: meta.cost_cents, ...unsupportedOf(meta), ...receiptOf(meta, job),
  };
}

/** Image-tool responses carry width/height 0, meaning "not measured"; report
 * that as undefined rather than a fake size. */
function imageFromTool(job: Record<string, any>): GeneratedImage {
  const image = (job.images ?? [{}])[0] as Record<string, any>;
  const meta = (job.meta ?? {}) as Record<string, any>;
  return {
    id: job.id, url: image.url, width: image.width || undefined, height: image.height || undefined,
    model: meta.model, costCents: meta.cost_cents, ...unsupportedOf(meta),
  };
}

/** Tag a request body with the caller's own end-customer id. Checked locally
 * so a bad id never costs a round trip. */
function withCustomer(body: Record<string, unknown>, customerId?: string): Record<string, unknown> {
  if (customerId === undefined) return body;
  if (typeof customerId !== "string" || customerId.length < 1 || customerId.length > MAX_CUSTOMER_ID_LEN) {
    throw new InvalidRequestError(`customerId must be a string of 1 to ${MAX_CUSTOMER_ID_LEN} characters`, 400);
  }
  body.customer_id = customerId;
  return body;
}

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", svg: "image/svg+xml", avif: "image/avif",
  heic: "image/heic", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac",
  pdf: "application/pdf", json: "application/json", txt: "text/plain", csv: "text/csv",
};

function guessContentType(filename: string): string {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function videoFromJob(job: Record<string, any>): GeneratedVideo {
  const video = (job.videos ?? [{}])[0] as Record<string, any>;
  const meta = (job.meta ?? {}) as Record<string, any>;
  // The job's own duration_s is the ACTUAL length; older
  // responses only carried it on the video entry.
  return {
    id: job.id, url: video.url, width: video.width, height: video.height,
    resolution: video.resolution, durationS: job.duration_s ?? video.duration_s,
    model: meta.model, costCents: meta.cost_cents,
    lastFrameUrl: job.last_frame_url ?? undefined, task: job.task ?? undefined,
    ...receiptOf(meta, job),
  };
}

function imageBatchItemBody(item: ImageBatchItem, index: number): Record<string, unknown> {
  checkMaxCost(item.maxCostCents, `items[${index}].maxCostCents`);
  const body: Record<string, unknown> = routing({ prompt: item.prompt }, item);
  if (item.style) body.style = item.style;
  if (item.aspectRatio) body.aspect_ratio = item.aspectRatio;
  return withCustomer(body, item.customerId);
}

function videoBatchItemBody(item: VideoBatchItem, index: number): Record<string, unknown> {
  checkMaxCost(item.maxCostCents, `items[${index}].maxCostCents`);
  const body: Record<string, unknown> = routing({ prompt: item.prompt }, item);
  if (item.model) body.model = item.model;
  if (item.style) body.style = item.style;
  // Omitted aspect ratio means "no shape asked", which is a different request
  // from naming one -- same contract as videos.generate().
  if (item.aspectRatio) body.aspect_ratio = item.aspectRatio;
  if (item.durationS !== undefined) body.duration_s = item.durationS;
  if (item.resolution) body.resolution = item.resolution;
  if (item.imageUrl) body.image_url = item.imageUrl;
  if (item.endImageUrl) body.end_image_url = item.endImageUrl;
  if (item.audio !== undefined) body.audio = item.audio;
  if (item.seed !== undefined) body.seed = item.seed;
  if (item.referenceImageUrls !== undefined) body.reference_image_urls = [...item.referenceImageUrls];
  if (item.referenceVideoUrls !== undefined) body.reference_video_urls = [...item.referenceVideoUrls];
  if (item.referenceAudioUrls !== undefined) body.reference_audio_urls = [...item.referenceAudioUrls];
  if (item.task) body.task = item.task;
  if (item.returnLastFrame !== undefined) body.return_last_frame = item.returnLastFrame;
  if (item.outputFormat) body.output_format = item.outputFormat;
  return withCustomer(body, item.customerId);
}

/** A price limit must be a whole number of cents, 1 or more. Checked locally
 * so a bad limit never costs a round trip. */
function checkMaxCost(value: unknown, name = "maxCostCents"): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new InvalidRequestError(`${name} must be a whole number of cents, 1 or more`, 400);
  }
}

/** Put the routing options on a request body. quality goes out as given (the
 * API also accepts its synonyms and answers a 422 for anything else); a
 * legacy tier still goes out, so old code keeps its old price contract. */
function routing(body: Record<string, unknown>, options: RoutingOptions): Record<string, unknown> {
  checkMaxCost(options.maxCostCents);
  if (options.quality) body.quality = options.quality;
  if (options.maxCostCents !== undefined) body.max_cost_cents = options.maxCostCents;
  if (options.tier) body.tier = options.tier;
  return body;
}

/** The receipt fields from the first source that carries each one: the
 * response's meta, its top level, or the chat `corent` object. */
function receiptOf(...sources: Record<string, any>[]): Receipt {
  const pick = (key: string): any => {
    for (const source of sources) {
      if (source && typeof source === "object" && source[key] != null) return source[key];
    }
    return undefined;
  };
  const receipt: Receipt = {};
  const quality = pick("quality");
  const qualitySource = pick("quality_source");
  const hint = pick("hint");
  const fromPrompt = pick("model_from_prompt");
  if (typeof quality === "string") receipt.quality = quality;
  if (typeof qualitySource === "string") receipt.qualitySource = qualitySource;
  if (typeof hint === "string") receipt.hint = hint;
  if (fromPrompt && typeof fromPrompt === "object") {
    receipt.modelFromPrompt = {
      name: orUndef(fromPrompt.name),
      used: orUndef(fromPrompt.used),
      reason: orUndef(fromPrompt.reason),
    };
  }
  return receipt;
}

function apiKeyFromRaw(raw: Record<string, any>, keyId?: string): ApiKey {
  return {
    id: raw.id ?? keyId,
    name: orUndef(raw.name),
    keyPrefix: orUndef(raw.key_prefix),
    scopes: raw.scopes,
    allowedModels: raw.allowed_models,
    defaultQuality: raw.default_quality,
    defaultMaxCostCents: raw.default_max_cost_cents,
    kind: orUndef(raw.kind),
    createdAt: orUndef(raw.created_at),
    lastUsedAt: raw.last_used_at,
    revokedAt: raw.revoked_at,
    apiKey: orUndef(raw.api_key),
    raw,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
