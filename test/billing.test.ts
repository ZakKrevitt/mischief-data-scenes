// Offline tests for billing outcomes, outage handling, resume and download fallbacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MischiefError,
  billingOutcome,
  createBatchGuard,
  download,
  generate,
  resumableJob,
  resume,
  shouldStopBatch,
} from "../src/mischief.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const fast = { apiKey: "test-key", pollIntervalMs: 1, timeoutMs: 5_000, retryBaseMs: 1 };
const ID = "gen-vid-1-abc";
const done = (extra: object = {}) => Response.json({ id: ID, polling_url: `https://openrouter.ai/api/v1/videos/${ID}`, status: "completed", usage: { cost: 0.015 }, unsigned_urls: [`https://openrouter.ai/api/v1/videos/${ID}/content?index=0`], ...extra });
const pending = () => Response.json({ id: ID, polling_url: `https://openrouter.ai/api/v1/videos/${ID}`, status: "pending" });

type Handler = (req: { method: string; url: URL; auth: string | null; n: number }) => Response | Promise<Response>;
function fake(handler: Handler) {
  const calls: { method: string; url: string; auth: string | null }[] = [];
  globalThis.fetch = (async (input: URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const auth = new Headers(init.headers).get("Authorization");
    calls.push({ method: init.method ?? "GET", url: url.href, auth });
    return handler({ method: init.method ?? "GET", url, auth, n: calls.length });
  }) as typeof fetch;
  return calls;
}
const submits = (calls: { method: string }[]) => calls.filter((c) => c.method === "POST").length;

async function failure(promise: Promise<unknown>): Promise<MischiefError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof MischiefError, `expected MischiefError, got ${err}`);
    return err;
  }
  throw new Error("expected a failure");
}

test("4xx on submit is not billed", async () => {
  fake(({ method }) => (method === "POST" ? new Response('{"error":{"message":"bad duration"}}', { status: 400 }) : pending()));
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(err.phase, "submit");
  assert.equal(billingOutcome(err), "not_billed");
});

test("5xx on submit may be billed and says to check activity", async () => {
  const calls = fake(({ method }) => (method === "POST" ? new Response("upstream", { status: 502 }) : pending()));
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(submits(calls), 1, "a submit is never retried");
  assert.equal(billingOutcome(err), "may_be_billed");
  assert.match(err.message, /openrouter\.ai\/activity/);
});

test("a network error on submit may be billed too", async () => {
  fake(({ method }) => {
    if (method === "POST") throw new TypeError("fetch failed");
    return pending();
  });
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(err.phase, "submit");
  assert.equal(billingOutcome(err), "may_be_billed");
});

test("a job that ends failed, cancelled or expired is not billed", async () => {
  for (const status of ["failed", "cancelled", "expired"]) {
    fake(({ method }) => (method === "POST" ? pending() : Response.json({ id: ID, polling_url: `/api/v1/videos/${ID}`, status })));
    const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
    assert.equal(err.phase, "job");
    assert.equal(billingOutcome(err), "not_billed", status);
  }
});

test("a poll timeout may be billed and can be resumed without a new submit", async () => {
  const calls = fake(({ method }) => pending());
  const err = await failure(generate({ image: PNG, prompt: "drift" }, { ...fast, timeoutMs: 20 }));
  assert.equal(err.phase, "poll");
  assert.equal(billingOutcome(err), "may_be_billed");
  assert.equal(resumableJob(err)?.id, ID);
  assert.equal(submits(calls), 1);
});

test("a short outage while polling does not fail the clip", async () => {
  const calls = fake(({ method, url, n }) => {
    if (method === "POST") return pending();
    if (url.pathname.endsWith("/content")) return new Response(new Uint8Array([7]));
    return n < 12 ? new Response("bad gateway", { status: 502 }) : done();
  });
  const result = await generate({ image: PNG, prompt: "drift" }, fast);
  assert.equal(result.job.status, "completed");
  assert.equal(submits(calls), 1);
});

test("a download failure after completion may be billed and resumes without paying again", async () => {
  let outage = true;
  const calls = fake(({ method, url }) => {
    if (method === "POST") return pending();
    if (url.pathname.endsWith("/content")) return outage ? new Response("down", { status: 503 }) : new Response(new Uint8Array([1, 2]));
    return done();
  });
  const err = await failure(generate({ image: PNG, prompt: "drift" }, { ...fast }));
  assert.equal(err.phase, "download");
  assert.equal(billingOutcome(err), "may_be_billed");
  const job = resumableJob(err);
  assert.ok(job);
  outage = false;
  const resumed = await resume(job!.id, fast);
  assert.deepEqual([...resumed.video], [1, 2]);
  assert.equal(resumed.costUsd, 0.015);
  assert.equal(submits(calls), 1, "resume never submits");
});

test("401 on submit stops the batch; other failures do not", async () => {
  fake(({ method }) => (method === "POST" ? new Response('{"error":{"message":"No auth credentials found"}}', { status: 401 }) : pending()));
  const err = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(shouldStopBatch(err), true);
  assert.equal(billingOutcome(err), "not_billed");
  const missingKey = await failure(generate({ image: PNG, prompt: "drift" }, { pollIntervalMs: 1, apiKey: "" }));
  assert.equal(shouldStopBatch(missingKey), true);
  assert.equal(shouldStopBatch(new MischiefError("x", 400, undefined, undefined, "submit")), false);
});

test("download falls back to the base origin when a regional host refuses the key", async () => {
  const calls = fake(({ url }) => {
    if (url.hostname === "eu.openrouter.ai") return new Response("no", { status: 401 });
    return new Response(new Uint8Array([9]));
  });
  const video = await download({ id: ID, polling_url: "/x", status: "completed", unsigned_urls: [`https://eu.openrouter.ai/api/v1/videos/${ID}/content?index=0`] }, fast);
  assert.deepEqual([...video], [9]);
  assert.equal(calls[0]!.auth, "Bearer test-key", "subdomains of openrouter.ai get the key");
  assert.equal(calls[1]!.url, `https://openrouter.ai/api/v1/videos/${ID}/content?index=0`);
});

test("signed storage URLs are used last and never get the key", async () => {
  const calls = fake(({ url }) => (url.hostname === "storage.example.com" ? new Response(new Uint8Array([5])) : new Response("gone", { status: 404 })));
  const video = await download({ id: ID, polling_url: "/x", status: "completed", urls: ["https://storage.example.com/clip.mp4"] }, fast);
  assert.deepEqual([...video], [5]);
  const signed = calls.find((c) => c.url.startsWith("https://storage.example.com"));
  assert.equal(signed?.auth, null);
});

test("a lookalike host does not get the key", async () => {
  const calls = fake(() => new Response(new Uint8Array([1])));
  await download({ id: ID, polling_url: "/x", status: "completed", unsigned_urls: ["https://evilopenrouter.ai/x"] }, fast);
  assert.equal(calls[0]!.auth, null);
});

test("the batch guard stops after 3 server errors on submit in a row, since each may be billed", async () => {
  fake(({ method }) => (method === "POST" ? new Response("bad gateway", { status: 502 }) : pending()));
  const serverError = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  assert.equal(serverError.phase, "submit");
  assert.equal(shouldStopBatch(serverError), false, "one 5xx alone does not stop a batch");

  const guard = createBatchGuard();
  assert.equal(guard.failed(serverError), false);
  assert.equal(guard.failed(serverError), false);
  guard.succeeded(); // a success breaks the run
  assert.equal(guard.failed(serverError), false);
  assert.equal(guard.failed(serverError), false);
  assert.equal(guard.failed(serverError), true, "third in a row stops");
  guard.succeeded();
  assert.equal(guard.stopped, true, "once stopped, stays stopped");
});

test("the batch guard counts network errors, ignores free failures, and stops at once on a bad key", async () => {
  fake(({ method }) => {
    if (method === "POST") throw new TypeError("fetch failed");
    return pending();
  });
  const network = await failure(generate({ image: PNG, prompt: "drift" }, fast));
  const guard = createBatchGuard({ serverErrorsInRow: 2 });
  assert.equal(guard.failed(network), false);
  // A 400 or a job that ended failed is not billed and says nothing about an outage: it neither counts nor resets.
  assert.equal(guard.failed(new MischiefError("bad duration", 400, undefined, undefined, "submit")), false);
  assert.equal(guard.failed(new MischiefError("provider error", undefined, undefined, { id: ID, polling_url: "/x", status: "failed" }, "job")), false);
  assert.equal(guard.failed(network), true);

  const keyGuard = createBatchGuard();
  assert.equal(keyGuard.failed(new MischiefError("no auth", 401, undefined, undefined, "submit")), true);
  assert.throws(() => createBatchGuard({ serverErrorsInRow: 0 }), /whole number/);
});

test("the batch guard also stops an on-and-off outage and a 429 storm", () => {
  const serverError = new MischiefError("bad gateway", 502, undefined, undefined, "submit");
  const guard = createBatchGuard();
  // Fail, fail, succeed never trips "in a row", so the batch total stops it at the 5th billable failure.
  const pattern = [false, false, true, false, false, true, false];
  const stops = pattern.map((ok) => (ok ? (guard.succeeded(), false) : guard.failed(serverError)));
  assert.deepEqual(stops, [false, false, false, false, false, false, true]);

  const rateLimited = new MischiefError("rate limited", 429, undefined, undefined, "submit");
  const rl = createBatchGuard();
  assert.equal(rl.failed(rateLimited), false);
  assert.equal(rl.failed(rateLimited), false);
  assert.equal(rl.failed(rateLimited), true, "3 rate limits in a row stop the batch");
  const free = createBatchGuard({ mayBeBilledTotal: 1 });
  assert.equal(free.failed(rateLimited), false, "a 429 is free, so it does not count toward the billable total");
  assert.throws(() => createBatchGuard({ mayBeBilledTotal: 0 }), /mayBeBilledTotal/);
});
