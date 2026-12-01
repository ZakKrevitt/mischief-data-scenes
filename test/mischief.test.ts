// Offline tests for the client: fetch is replaced with a fake OpenRouter, so nothing is billed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MischiefError,
  download,
  estimateCostUsd,
  toImageUrl,
  generate,
  mapWithConcurrency,
  validateRequest,
} from "../src/mischief.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function fakeOpenRouter(statuses: string[], opts: { failSubmit?: number; flakyPolls?: number } = {}) {
  const calls: { method: string; url: string; auth: string | null; body?: any }[] = [];
  let polls = 0;
  let flaky = opts.flakyPolls ?? 0;
  globalThis.fetch = (async (input: URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    calls.push({ method: init.method ?? "GET", url, auth: headers.get("Authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (init.method === "POST") {
      if (opts.failSubmit) return new Response(JSON.stringify({ error: { message: "duration must be 3 or 5" } }), { status: opts.failSubmit });
      return Response.json({ id: "gen-vid-1-abc", polling_url: "/api/v1/videos/gen-vid-1-abc", status: "pending" });
    }
    if (url.includes("/content")) return new Response(new Uint8Array([1, 2, 3]));
    if (flaky-- > 0) return new Response("busy", { status: 503 });
    const status = statuses[Math.min(polls++, statuses.length - 1)];
    return Response.json({
      id: "gen-vid-1-abc",
      polling_url: "/api/v1/videos/gen-vid-1-abc",
      status,
      ...(status === "completed" ? { unsigned_urls: ["https://openrouter.ai/api/v1/videos/gen-vid-1-abc/content?index=0"], usage: { cost: 0.025 } } : {}),
      ...(status === "failed" ? { error: "provider error" } : {}),
    });
  }) as typeof fetch;
  return calls;
}

const fast = { apiKey: "test-key", pollIntervalMs: 1, retryBaseMs: 1 };

test("generate submits, polls, downloads and reports cost", async () => {
  const calls = fakeOpenRouter(["in_progress", "completed"]);
  const result = await generate({ image: PNG, prompt: "push in", duration: 5, resolution: "480p" }, fast);
  assert.deepEqual([...result.video], [1, 2, 3]);
  assert.equal(result.costUsd, 0.025);
  assert.equal(result.estimatedCostUsd, 0.025);
  const submit = calls[0]!;
  assert.equal(submit.method, "POST");
  assert.equal(submit.body.model, "tbc/mischief-1");
  assert.equal(submit.body.aspect_ratio, "16:9");
  assert.equal(submit.body.frame_images[0].frame_type, "first_frame");
  assert.match(submit.body.frame_images[0].image_url.url, /^data:image\/png;base64,/);
  assert.ok(calls.every((c) => c.auth === "Bearer test-key"));
});

test("a failed job throws with the job attached", async () => {
  fakeOpenRouter(["failed"]);
  await assert.rejects(generate({ image: PNG, prompt: "drift" }, fast), (err: MischiefError) => err.job?.status === "failed" && /provider error/.test(err.message));
});

test("submit errors surface the API message and are not retried", async () => {
  const calls = fakeOpenRouter([], { failSubmit: 400 });
  await assert.rejects(generate({ image: PNG, prompt: "drift" }, fast), (err: MischiefError) => err.status === 400 && /3 or 5/.test(err.message));
  assert.equal(calls.length, 1);
});

test("polls retry on 503", async () => {
  fakeOpenRouter(["completed"], { flakyPolls: 1 });
  const result = await generate({ image: PNG, prompt: "drift" }, fast);
  assert.equal(result.job.status, "completed");
});

test("validateRequest rejects values the model does not support", () => {
  assert.throws(() => validateRequest({ image: PNG, prompt: "drift", duration: 4 as any }), /3, 5/);
  assert.throws(() => validateRequest({ image: PNG, prompt: "drift", resolution: "1080p" as any }), /480p, 720p/);
  assert.throws(() => validateRequest({ image: "", prompt: "drift" }), /start image/);
  assert.throws(() => validateRequest({ image: PNG, prompt: "  " }), /needs a prompt/);
});

test("defaults match the API: 3 s at 480p", async () => {
  const calls = fakeOpenRouter(["completed"]);
  const result = await generate({ image: PNG, prompt: "drift" }, fast);
  assert.equal(calls[0]!.body.duration, 3);
  assert.equal(calls[0]!.body.resolution, "480p");
  assert.equal(result.estimatedCostUsd, 0.015);
});

test("estimateCostUsd uses the per-second price", () => {
  assert.equal(estimateCostUsd(5, "720p"), 0.05);
  assert.equal(estimateCostUsd(3, "480p"), 0.015);
});

test("raw bytes are labeled by their real type", async () => {
  assert.match(await toImageUrl(new Uint8Array([0xff, 0xd8, 0xff])), /^data:image\/jpeg;/);
  assert.match(await toImageUrl(PNG), /^data:image\/png;/);
  await assert.rejects(toImageUrl(new Uint8Array([1, 2, 3, 4])), /Unrecognized/);
});

test("download refuses an expired job with a clear error", async () => {
  await assert.rejects(
    download({ id: "gen-vid-1-abc", polling_url: "/x", status: "completed", expires_at: 1 }, fast),
    (err: MischiefError) => err.status === 410 && /new paid run/.test(err.message),
  );
});

test("mapWithConcurrency keeps order and caps in-flight work", async () => {
  let inFlight = 0;
  let peak = 0;
  const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    if (n === 3) throw new Error("boom");
    return n * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(results.map((r) => (r.status === "fulfilled" ? r.value : "x")), [10, 20, "x", 40, 50]);
});

test("estimateCostUsd throws on a duration or resolution the model does not support", () => {
  assert.throws(() => estimateCostUsd(5, "1080p" as any), /480p, 720p/);
  assert.throws(() => estimateCostUsd(4 as any, "480p"), /3, 5/);
  assert.equal(estimateCostUsd(), 0.015);
});
