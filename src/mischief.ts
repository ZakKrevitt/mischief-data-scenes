/**
 * mischief.ts: a small, dependency-free client for tbc/mischief-1 on OpenRouter.
 *
 * Copy this one file into any project. It needs Node 20.12+ (global fetch) and
 * an OPENROUTER_API_KEY in the environment.
 *
 * The OpenRouter video API is asynchronous:
 *   1. submit()   POST /api/v1/videos               returns a job with a polling_url
 *   2. poll()     GET  <polling_url> until done     status: pending, in_progress, completed, failed, cancelled, expired
 *   3. download() GET  /api/v1/videos/{id}/content  returns the MP4 bytes
 *
 * generate() does all three and reports cost and wall time.
 *
 * Model limits (from GET /api/v1/videos/models and the probe in scripts/probe.ts, see AGENTS.md):
 *   image to video only: one first_frame image AND a text prompt, both required.
 *   16:9 output only: 480p is 832x480, 720p is 1280x720, 16 fps. Other image shapes are
 *   center-cropped to 16:9. 3 or 5 seconds (3.06 s or 5.06 s of video). No audio.
 *   seed is accepted but not deterministic. No provider passthrough options.
 *   A clip takes about 16 to 27 s. Outputs can be downloaded for 24 hours.
 */

import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export const MISCHIEF_MODEL = "tbc/mischief-1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai";

export const RESOLUTIONS = ["480p", "720p"] as const;
export const DURATIONS = [3, 5] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export type Duration = (typeof DURATIONS)[number];

/** Price per output second in USD, from the model's pricing_skus. */
export const PRICE_PER_SECOND_USD: Record<Resolution, number> = {
  "480p": 0.005,
  "720p": 0.01,
};

export type JobStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

/** The job object returned by submit and by every poll. */
export interface VideoJob {
  id: string;
  polling_url: string;
  status: JobStatus;
  status_detail?: "submitting" | "queued_at_provider" | "generating" | "finalizing";
  progress?: number;
  generation_id?: string;
  unsigned_urls?: string[];
  urls?: string[];
  expires_at?: number;
  usage?: { cost?: number | null; is_byok?: boolean };
  error?: string;
}

export interface MischiefRequest {
  /** Start image: a local file path, an https URL, a data: URL, or raw bytes. */
  image: string | Uint8Array;
  /** Motion prompt, required. Describe the camera move and what moves, not what the image already shows. */
  prompt: string;
  duration?: Duration;
  resolution?: Resolution;
  /** Accepted, but the probe found the same seed and inputs give different clips. Use it as a label, not for reproducibility. */
  seed?: number;
}

export interface ClientOptions {
  /** Defaults to process.env.OPENROUTER_API_KEY. */
  apiKey?: string;
  baseUrl?: string;
  /** Time between polls. Default 5 s. */
  pollIntervalMs?: number;
  /** Give up waiting after this long. Default 10 min. The job keeps running at OpenRouter. */
  timeoutMs?: number;
  /** First wait before retrying a failed read; doubles each time. Default 1 s. */
  retryBaseMs?: number;
  /** Called on every poll, for progress bars and logs. */
  onUpdate?: (job: VideoJob) => void;
  signal?: AbortSignal;
}

export interface MischiefResult {
  job: VideoJob;
  /** The MP4 bytes. */
  video: Uint8Array;
  /** Cost reported by OpenRouter in USD, or null if it was not reported. */
  costUsd: number | null;
  /** Cost from the price table, for when costUsd is null. */
  estimatedCostUsd: number;
  /** Submit to downloaded, in milliseconds. */
  wallTimeMs: number;
  request: Required<Omit<MischiefRequest, "image" | "seed">> & Pick<MischiefRequest, "seed">;
}

/** An error from OpenRouter, with the HTTP status and response body kept for debugging. */
export class MischiefError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
    readonly job?: VideoJob,
    /** Where it failed: before any request, on submit, while polling, the job itself, or on download. */
    readonly phase?: Phase,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MischiefError";
  }
}

export type Phase = "prepare" | "submit" | "poll" | "job" | "download";

/**
 * Whether a failed clip can have cost money, following OpenRouter's billing rules
 * (https://openrouter.ai/docs/api_reference/videos.md#billing):
 *
 *   not_billed      nothing reached OpenRouter, a 4xx on submit, or the job ended
 *                   failed, cancelled or expired (OpenRouter usually releases its hold)
 *   may_be_billed   a 5xx or network error on submit (the job may have started),
 *                   a poll timeout or poll error (the job may still finish), or a
 *                   download failure after the job completed (it was billed)
 *
 * When in doubt it answers may_be_billed, so a cost total never undercounts.
 * A failed job can still be charged in rare cases (moderation); check
 * https://openrouter.ai/activity before assuming a retry is free.
 */
export function billingOutcome(err: unknown): "not_billed" | "may_be_billed" {
  if (!(err instanceof MischiefError)) return "may_be_billed";
  switch (err.phase) {
    case "prepare":
      return "not_billed";
    case "submit":
      return err.status !== undefined && err.status >= 400 && err.status < 500 ? "not_billed" : "may_be_billed";
    case "job":
      return "not_billed";
    default:
      return "may_be_billed";
  }
}

/** Same defaults as the API: 3 s at 480p. */
export const DEFAULT_DURATION: Duration = 3;
export const DEFAULT_RESOLUTION: Resolution = "480p";

export function estimateCostUsd(duration: Duration = DEFAULT_DURATION, resolution: Resolution = DEFAULT_RESOLUTION): number {
  validateRequest({ image: "-", prompt: "-", duration, resolution });
  return round(duration * PRICE_PER_SECOND_USD[resolution]);
}

/** Validates a request locally, so a bad value fails before it reaches the API. */
export function validateRequest(req: MischiefRequest): void {
  if (req.image === undefined || req.image === "") {
    throw new MischiefError("mischief needs a start image: it is image to video only.");
  }
  if (typeof req.prompt !== "string" || req.prompt.trim() === "") {
    throw new MischiefError("mischief needs a prompt: the API returns 400 without one. Describe the motion.");
  }
  if (req.duration !== undefined && !DURATIONS.includes(req.duration)) {
    throw new MischiefError(`duration must be one of ${DURATIONS.join(", ")} seconds, got ${req.duration}.`);
  }
  if (req.resolution !== undefined && !RESOLUTIONS.includes(req.resolution)) {
    throw new MischiefError(`resolution must be one of ${RESOLUTIONS.join(", ")}, got ${req.resolution}.`);
  }
}

/** Turns a file path, URL or bytes into something the API accepts as an image_url. */
export async function toImageUrl(image: string | Uint8Array): Promise<string> {
  if (typeof image !== "string") return bytesToDataUrl(image, sniffMime(image));
  if (/^(https?:|data:)/i.test(image)) return image;
  const bytes = await readFile(image);
  return bytesToDataUrl(bytes, mimeFromPath(image));
}

/** Step 1: submit a job. This starts a paid generation; it is never retried automatically. */
export async function submit(req: MischiefRequest, opts: ClientOptions = {}): Promise<VideoJob> {
  let body: Record<string, unknown>;
  try {
    body = await buildBody(req);
    apiKeyFrom(opts);
  } catch (err) {
    throw tagged(err, "prepare");
  }
  try {
    const res = await request(opts, "/api/v1/videos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as VideoJob;
  } catch (err) {
    const e = tagged(err, "submit");
    if (billingOutcome(e) === "not_billed") throw e;
    throw new MischiefError(
      `${e.message} The job may have started and can still bill: check https://openrouter.ai/activity before submitting it again.`,
      e.status, e.body, undefined, "submit", { cause: err },
    );
  }
}

async function buildBody(req: MischiefRequest): Promise<Record<string, unknown>> {
  validateRequest(req);
  return {
    model: MISCHIEF_MODEL,
    prompt: req.prompt,
    duration: req.duration ?? DEFAULT_DURATION,
    resolution: req.resolution ?? DEFAULT_RESOLUTION,
    aspect_ratio: "16:9",
    seed: req.seed,
    frame_images: [
      {
        type: "image_url",
        image_url: { url: await toImageUrl(req.image) },
        frame_type: "first_frame",
      },
    ],
  };
}

/** Step 2: poll until the job finishes. Throws on failed, cancelled, expired or timeout. */
export async function poll(job: VideoJob, opts: ClientOptions = {}): Promise<VideoJob> {
  const interval = opts.pollIntervalMs ?? 5_000;
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
  let current = job;
  opts.onUpdate?.(current);
  while (current.status === "pending" || current.status === "in_progress") {
    if (Date.now() > deadline) {
      throw new MischiefError(`Timed out waiting for job ${current.id}. It may still finish; poll ${current.polling_url}.`, undefined, undefined, current, "poll");
    }
    const previous = current;
    try {
      // Inside the try: an abort during the wait is tagged with the job too, so
      // resumableJob(err) still returns it and the clip is resumed, not paid for twice.
      await sleep(interval, opts.signal);
      // polling_url is absolute and may be on a regional host. If that host refuses the key,
      // fall back to the same job on the base API origin.
      current = await firstWorking(opts, [previous.polling_url, `/api/v1/videos/${previous.id}`], async (res) => (await res.json()) as VideoJob, 1);
    } catch (err) {
      // One try per poll: the poll loop is the retry. An outage (429, 5xx, network) does not end
      // the job at OpenRouter, so keep polling until the deadline instead of failing a clip that
      // may still finish and bill.
      if (isTransient(err) && !opts.signal?.aborted) continue;
      throw tagged(err, "poll", previous);
    }
    opts.onUpdate?.(current);
  }
  if (current.status !== "completed") {
    throw new MischiefError(`Job ${current.id} ${current.status}: ${current.error ?? "no reason given"}`, undefined, undefined, current, "job");
  }
  return current;
}

/** Step 3: download the finished MP4. Outputs stay available for about 24 hours after completion. */
export async function download(job: VideoJob, opts: ClientOptions = {}): Promise<Uint8Array> {
  if (job.expires_at !== undefined && job.expires_at * 1000 < Date.now()) {
    throw new MischiefError(`Job ${job.id} expired at ${new Date(job.expires_at * 1000).toISOString()}. Generating it again is a new paid run.`, 410, undefined, job, "download");
  }
  // Try, in order: the job's own content URL (absolute, maybe on a regional host), the same
  // content on the base API origin, then the signed storage URL, which needs no key. A 401 or
  // 403 moves on to the next one, so a host that refuses the key does not lose a paid clip.
  const candidates = [
    job.unsigned_urls?.[0],
    `/api/v1/videos/${job.id}/content?index=0`,
    job.urls?.[0],
  ].filter((u): u is string => Boolean(u));
  try {
    return await firstWorking(opts, candidates, async (res) => new Uint8Array(await res.arrayBuffer()));
  } catch (err) {
    const e = tagged(err, "download", job);
    if (!downloadExpired(e)) throw e;
    throw new MischiefError(
      `Job ${job.id} finished but its output is gone (${e.status}): outputs last about 24 hours. Generating it again is a new paid run.`,
      e.status, e.body, e.job, "download", { cause: err },
    );
  }
}

/** Submit, poll and download one clip, and report what it cost and how long it took. */
export async function generate(req: MischiefRequest, opts: ClientOptions = {}): Promise<MischiefResult> {
  const started = Date.now();
  const duration = req.duration ?? DEFAULT_DURATION;
  const resolution = req.resolution ?? DEFAULT_RESOLUTION;
  const submitted = await submit({ ...req, duration, resolution }, opts);
  // poll() and download() tag their errors with a phase, so billingOutcome(err) works on what generate() throws.
  const done = await poll(submitted, opts);
  const video = await download(done, opts);
  return {
    job: done,
    video,
    costUsd: typeof done.usage?.cost === "number" ? done.usage.cost : null,
    estimatedCostUsd: estimateCostUsd(duration, resolution),
    wallTimeMs: Date.now() - started,
    request: { duration, resolution, seed: req.seed, prompt: req.prompt },
  };
}

/**
 * Finish a job that was already submitted: fetch it by id, poll until done, download.
 * Use this, not a new submit, after a poll or download error, or after a crash:
 * resuming never pays again. Store job.id as soon as submit() returns so you can.
 */
export async function resume(jobOrId: VideoJob | string, opts: ClientOptions = {}): Promise<{
  job: VideoJob;
  video: Uint8Array;
  costUsd: number | null;
  wallTimeMs: number;
}> {
  const started = Date.now();
  let job: VideoJob;
  if (typeof jobOrId === "string") {
    try {
      job = await firstWorking(opts, [`/api/v1/videos/${jobOrId}`], async (res) => (await res.json()) as VideoJob);
    } catch (err) {
      throw tagged(err, "poll");
    }
  } else {
    job = jobOrId;
  }
  const done = await poll(job, opts);
  const video = await download(done, opts);
  return { job: done, video, costUsd: typeof done.usage?.cost === "number" ? done.usage.cost : null, wallTimeMs: Date.now() - started };
}

/**
 * The job to resume after a failure, or null when there is nothing to resume.
 * Poll and download errors return the job: call resume(job) instead of submitting again.
 * A finished job whose output expired returns null (see downloadExpired): resuming it can
 * never work. That job was billed, so count err.job (its usage.cost, or the price table)
 * in the run's cost before submitting a fresh one.
 */
export function resumableJob(err: unknown): VideoJob | null {
  if (!(err instanceof MischiefError) || !err.job || downloadExpired(err)) return null;
  return err.phase === "poll" || err.phase === "download" ? err.job : null;
}

/**
 * True when a finished job's output is gone, about 24 hours after it completed: the job's
 * expires_at has passed, or the download answered 410 Gone. The job was billed
 * (billingOutcome says may_be_billed) and cannot be resumed; only a new, paid submit makes
 * the clip again. A 404 alone is not taken as expired: it can be brief, and treating it as
 * gone would pay twice for a clip that a later resume could still fetch.
 */
export function downloadExpired(err: unknown): boolean {
  if (!(err instanceof MischiefError) || err.phase !== "download") return false;
  if (err.status === 410) return true;
  return err.job?.expires_at !== undefined && err.job.expires_at * 1000 < Date.now();
}

/**
 * True when every later submit would fail the same way: a bad or missing key (401),
 * no credits (402) or no access (403). A batch should stop at the first one.
 */
export function shouldStopBatch(err: unknown): boolean {
  if (!(err instanceof MischiefError)) return false;
  if (err.phase === "prepare" && /OPENROUTER_API_KEY/.test(err.message)) return true;
  return err.phase === "submit" && (err.status === 401 || err.status === 402 || err.status === 403);
}

/**
 * Tracks a batch's outcomes and says when to stop. Stops at the first shouldStopBatch()
 * error; after `serverErrorsInRow` submits in a row (default 3) that failed with a 5xx,
 * a network error or a 429; and after `mayBeBilledTotal` submit failures in the batch
 * (default 5) that may have been billed (5xx or network), so an intermittent outage
 * cannot keep paying for failures either. Once it says stop, it keeps saying stop.
 * With clips in flight, expect up to serverErrorsInRow + concurrency - 1 failed submits
 * before the stop takes effect.
 *
 *   const guard = createBatchGuard();
 *   // after each clip: guard.succeeded(), or `if (guard.failed(err)) stop the batch`
 */
export function createBatchGuard(opts: { serverErrorsInRow?: number; mayBeBilledTotal?: number } = {}) {
  const inRowLimit = opts.serverErrorsInRow ?? 3;
  const totalLimit = opts.mayBeBilledTotal ?? 5;
  for (const [name, value] of [["serverErrorsInRow", inRowLimit], ["mayBeBilledTotal", totalLimit]] as const) {
    if (!Number.isInteger(value) || value < 1) {
      throw new MischiefError(`${name} must be a whole number of 1 or more, got ${value}.`);
    }
  }
  let inRow = 0;
  let mayBeBilled = 0;
  let stopped = false;
  return {
    /** A clip finished (or submitted fine): the run of server errors is broken. */
    succeeded(): void {
      inRow = 0;
    },
    /** A clip failed. Returns true when the batch should stop. */
    failed(err: unknown): boolean {
      if (shouldStopBatch(err)) stopped = true;
      else if (err instanceof MischiefError && err.phase === "submit") {
        const billed = billingOutcome(err) === "may_be_billed";
        if (billed && ++mayBeBilled >= totalLimit) stopped = true;
        if ((billed || err.status === 429) && ++inRow >= inRowLimit) stopped = true;
      }
      return stopped;
    },
    get stopped() {
      return stopped;
    },
  };
}

/** Runs fn over items with at most `limit` in flight. Results keep input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]!, i) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Internals

function apiKeyFrom(opts: ClientOptions): string {
  const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new MischiefError("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.");
  return apiKey;
}

/** The key goes only to the base API origin and its https subdomains (OpenRouter's regional hosts). */
function sendsKeyTo(url: URL, base: URL): boolean {
  if (url.origin === base.origin) return true;
  return url.protocol === "https:" && url.hostname.endsWith(`.${base.hostname}`);
}

async function request(opts: ClientOptions, pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
  const apiKey = apiKeyFrom(opts);
  const base = new URL(opts.baseUrl ?? OPENROUTER_BASE_URL);
  const url = new URL(pathOrUrl, base);
  const headers = new Headers(init.headers);
  // Never send the key to a third-party host, such as a signed storage URL.
  if (sendsKeyTo(url, base)) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  headers.set("X-Title", "mischief-template");
  const res = await fetch(url, { ...init, headers, signal: opts.signal });
  if (!res.ok) {
    const text = await res.text();
    throw new MischiefError(`OpenRouter ${res.status} on ${init.method ?? "GET"} ${url.pathname}: ${errorMessage(text)}`, res.status, text);
  }
  return res;
}

/** Retries reads (poll, download) on 429, 5xx and network errors. Never used for submit, which costs money. */
async function withRetry<T>(fn: () => Promise<T>, opts: ClientOptions, attempts = 6): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err) || opts.signal?.aborted || i >= attempts) throw err;
      await sleep((opts.retryBaseMs ?? 1_000) * 2 ** (i - 1), opts.signal);
    }
  }
}

/** 429, 5xx and network errors: worth trying again. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof MischiefError)) return !(err instanceof Error && err.name === "AbortError");
  if (err.status === undefined) return err.cause !== undefined && isTransient(err.cause);
  return err.status === 429 || err.status >= 500;
}

/** Reads the first URL that works, with retries. A 401, 403 or 404 moves on to the next URL. */
async function firstWorking<T>(opts: ClientOptions, urls: string[], read: (res: Response) => Promise<T>, attempts = 6): Promise<T> {
  let lastError: unknown;
  const base = opts.baseUrl ?? OPENROUTER_BASE_URL;
  for (const url of new Set(urls.map((u) => new URL(u, base).href))) {
    try {
      return await withRetry(async () => read(await request(opts, url)), opts, attempts);
    } catch (err) {
      lastError = err;
      const status = err instanceof MischiefError ? err.status : undefined;
      if (status !== 401 && status !== 403 && status !== 404) throw err;
    }
  }
  throw lastError;
}

/** Marks an error with the phase it happened in, keeping status, body and the job. */
function tagged(err: unknown, phase: Phase, job?: VideoJob): MischiefError {
  if (err instanceof MischiefError) {
    if (err.phase) return err;
    return new MischiefError(err.message, err.status, err.body, err.job ?? job, phase, { cause: err.cause ?? err });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new MischiefError(`${phase} failed: ${message}`, undefined, undefined, job, phase, { cause: err });
}

function errorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return parsed?.error?.message ?? text;
  } catch {
    return text.slice(0, 500);
  }
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** Detects JPEG, PNG and WebP from the first bytes. */
export function sniffMime(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  throw new MischiefError("Unrecognized image bytes: use JPEG, PNG or WebP.");
}

function mimeFromPath(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".png") return "image/png";
  throw new MischiefError(`Unsupported image type ${ext || "(none)"}: use .jpg, .png or .webp.`);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}
