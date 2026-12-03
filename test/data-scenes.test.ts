// Offline tests for the kit: fetch is a fake OpenRouter and a fake Open-Meteo, so nothing is billed.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, promptFor, imageFor, type Config } from "../src/app/config.ts";
import { generate, plan, type Finisher, type GenerateContext, type Preparer } from "../src/app/generate.ts";
import { Queue } from "../src/app/queue.ts";
import { adminData, handler } from "../src/app/server.ts";
import { Store } from "../src/app/store.ts";
import { ALL_BUCKETS, bucketFor, weatherCache, weatherFor, type Reading } from "../src/app/weather.ts";
import { probe } from "../src/app/media.ts";

const realFetch = globalThis.fetch;
const fast = { apiKey: "test-key", pollIntervalMs: 1, timeoutMs: 2_000, retryBaseMs: 1 };
const quiet = () => {};
let CLIP = new Uint8Array([0, 0, 0, 0x18]);
let hasFfmpeg = false;

const fakeFinish: Finisher = (raw, out) => {
  writeFileSync(out.mp4, readFileSync(raw));
  writeFileSync(out.poster, "jpg");
};
const fakePrepare: Preparer = (src) => ({ file: src, padded: false });

before(() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    hasFfmpeg = true;
    const dir = mkdtempSync(join(tmpdir(), "scenes-clip-"));
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=832x480:rate=16", "-t", "3.06", "-pix_fmt", "yuv420p", join(dir, "c.mp4")]);
    CLIP = new Uint8Array(readFileSync(join(dir, "c.mp4")));
  } catch {}
});

const PROMPTS = { clear: "sun", cloudy: "clouds drift", rain: "rain falls", storm: "storm", fog: "fog drifts", snow: "snow falls", windy: "wind" };

async function setup(opts: { image?: Config["cities"][number]["image"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scenes-"));
  writeFileSync(join(root, "square.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]));
  writeFileSync(join(root, "night.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]));
  const config = validateConfig({
    cities: [{ id: "bergen", name: "Bergen", lat: 60.39, lon: 5.32, image: opts.image ?? "square.png" }],
    weather: PROMPTS,
    time: { day: "", night: "Night falls." },
    duration: 5,
    resolution: "480p",
    loop: "pingpong",
    windyKmh: 35,
  });
  const store = await new Store(join(root, "cache")).init();
  const ctx: GenerateContext = { config, store, root, log: quiet, client: fast, finish: fakeFinish, prepare: fakePrepare };
  return { root, config, store, ctx, city: config.cities[0]! };
}

interface Call { method: string; url: string; body?: any }

function fake(opts: { submitStatus?: number; pollFail?: boolean; weather?: Partial<Reading> & { fail?: boolean }; slowPolls?: number } = {}) {
  const calls: Call[] = [];
  let next = 0;
  let polls = 0;
  globalThis.fetch = (async (input: URL | string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.startsWith("https://api.open-meteo.com")) {
      if (opts.weather?.fail) return new Response("down", { status: 503 });
      const w = { code: 61, isDay: true, windKmh: 10, temperatureC: 8.4, ...opts.weather };
      return Response.json({ current: { weather_code: w.code, is_day: w.isDay ? 1 : 0, wind_speed_10m: w.windKmh, temperature_2m: w.temperatureC, time: "2026-12-01T07:00" } });
    }
    if (init.method === "POST") {
      if (opts.submitStatus) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: opts.submitStatus });
      const id = `job-${++next}`;
      return Response.json({ id, polling_url: `/api/v1/videos/${id}`, status: "pending" });
    }
    if (url.includes("/content")) return new Response(CLIP as BodyInit);
    if (opts.pollFail) return new Response(JSON.stringify({ error: { message: "gone" } }), { status: 400 });
    const id = url.split("/").pop()!;
    if (polls++ < (opts.slowPolls ?? 0)) return Response.json({ id, polling_url: `/api/v1/videos/${id}`, status: "in_progress" });
    return Response.json({ id, polling_url: `/api/v1/videos/${id}`, status: "completed", usage: { cost: 0.025 } });
  }) as typeof fetch;
  return calls;
}
const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST").length;

test("weather codes map to buckets; strong wind only overrides clear and cloudy skies", () => {
  assert.equal(weatherFor(0, 5), "clear");
  assert.equal(weatherFor(3, 5), "cloudy");
  assert.equal(weatherFor(45, 5), "fog");
  assert.equal(weatherFor(53, 5), "rain");
  assert.equal(weatherFor(81, 5), "rain");
  assert.equal(weatherFor(73, 5), "snow");
  assert.equal(weatherFor(86, 5), "snow");
  assert.equal(weatherFor(95, 5), "storm");
  assert.equal(weatherFor(1, 40), "windy");
  assert.equal(weatherFor(61, 60), "rain");
  assert.equal(bucketFor({ code: 2, isDay: false, windKmh: 3, temperatureC: 1, time: "" }), "cloudy-night");
  assert.equal(ALL_BUCKETS.length, 14);
});

test("the config needs a prompt per bucket and valid cities; prompts and images follow the bucket", async () => {
  const { config } = await setup({ image: { day: "square.png", night: "night.png" } });
  assert.equal(promptFor(config, "rain-day"), "rain falls");
  assert.equal(promptFor(config, "rain-night"), "rain falls Night falls.");
  assert.equal(imageFor(config.cities[0]!, "fog-night"), "night.png");
  assert.equal(imageFor(config.cities[0]!, "fog-day"), "square.png");
  assert.throws(() => validateConfig({ ...config, weather: { ...PROMPTS, fog: " " } }), /"fog" bucket/);
  assert.throws(() => validateConfig({ ...config, cities: [{ ...config.cities[0]!, id: "Bad Id" }] }), /lowercase/);
  assert.throws(() => validateConfig({ ...config, duration: 4 as 5 }), /3 or 5/);
});

test("weather is cached per city; a failed read is not", async () => {
  let n = 0;
  let fail = true;
  const get = weatherCache(60_000, async () => {
    n++;
    if (fail) throw new Error("down");
    return { code: 0, isDay: true, windKmh: 0, temperatureC: 20, time: "" };
  });
  await assert.rejects(get("a", 0, 0));
  fail = false;
  await get("a", 0, 0);
  await get("a", 0, 0);
  assert.equal(n, 2);
});

test("generate makes a clip once, saves the job id before polling, and is free the second time", async () => {
  const { ctx, city, store } = await setup();
  const calls = fake({ slowPolls: 1 });
  let seenSubmitted = false;
  const orig = store.put.bind(store);
  store.put = async (e) => {
    if (e.state === "submitted" && e.jobId) seenSubmitted = true;
    return orig(e);
  };
  const r = await generate(ctx, city, "rain-day");
  assert.equal(r.outcome, "made");
  assert.ok(seenSubmitted, "the job id was stored while the clip was still running");
  assert.equal(posts(calls), 1);
  const body = calls.find((c) => c.method === "POST")!.body;
  assert.equal(body.duration, 5);
  assert.equal(body.prompt, "rain falls");
  assert.equal(r.entry!.costUsd, 0.025);
  assert.ok(existsSync(join(store.clips, r.entry!.mp4!)));

  const again = fake();
  assert.equal((await generate(ctx, city, "rain-day")).outcome, "ready");
  assert.equal(again.length, 0);
});

test("two requests for the same clip at once pay once (the lock)", async () => {
  const { ctx, city } = await setup();
  const calls = fake({ slowPolls: 3 });
  const [a, b] = await Promise.all([generate(ctx, city, "fog-day"), generate(ctx, city, "fog-day")]);
  assert.equal(posts(calls), 1);
  assert.deepEqual([a.outcome, b.outcome].sort(), ["busy", "made"]);
});

test("a lock left by a dead process is taken over after it goes stale", async () => {
  const { ctx, city, store } = await setup();
  const { key } = await plan(ctx, city, "snow-day");
  writeFileSync(join(store.locks, `${key}.lock`), "{}");
  fake();
  assert.equal((await generate(ctx, city, "snow-day")).outcome, "busy");
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(join(store.locks, `${key}.lock`), old, old);
  assert.equal((await generate(ctx, city, "snow-day")).outcome, "made");
});

test("after a crash, a lock whose process is gone is taken over at once and the job resumes without a new submit", async () => {
  const { ctx, city, store } = await setup();
  fake({ pollFail: true });
  const first = await generate({ ...ctx, client: { ...fast, timeoutMs: 30 } }, city, "storm-day");
  assert.equal(first.entry!.state, "submitted");
  const lockFile = join(store.locks, `${first.entry!.key}.lock`);
  // A live holder (this test's parent process) keeps the lock.
  writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }));
  fake();
  assert.equal((await generate(ctx, city, "storm-day")).outcome, "busy");
  // The process that crashed mid-poll: a pid that has exited.
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  writeFileSync(lockFile, JSON.stringify({ pid: dead, at: new Date().toISOString() }));
  const calls = fake();
  const r = await generate(ctx, city, "storm-day");
  assert.equal(r.outcome, "resumed");
  assert.equal(posts(calls), 0);
});

test("two cities with the same photo and prompts share one clip and pay once", async () => {
  const { ctx, city } = await setup();
  const twin = { ...city, id: "twin", name: "Twin" };
  const calls = fake({ slowPolls: 2 });
  const [a, b] = await Promise.all([generate(ctx, city, "fog-night"), generate(ctx, twin, "fog-night")]);
  assert.equal(posts(calls), 1);
  assert.deepEqual([a.outcome, b.outcome].sort(), ["busy", "made"]);
  fake();
  assert.equal((await generate(ctx, twin, "fog-night")).outcome, "ready");
});

test("an interrupted clip resumes by its job id, never a new submit", async () => {
  const { ctx, city } = await setup();
  fake({ pollFail: true });
  const first = await generate({ ...ctx, client: { ...fast, timeoutMs: 30 } }, city, "rain-night");
  assert.equal(first.outcome, "pending");
  assert.equal(first.entry!.state, "submitted");
  const calls = fake();
  const second = await generate(ctx, city, "rain-night");
  assert.equal(second.outcome, "resumed");
  assert.equal(posts(calls), 0);
});

test("a refused clip is kept as failed and not retried until asked; a bad key is not recorded at all", async () => {
  const { ctx, city, store } = await setup();
  fake({ submitStatus: 400 });
  assert.equal((await generate(ctx, city, "clear-day")).outcome, "failed");
  let calls = fake();
  assert.equal((await generate(ctx, city, "clear-day")).outcome, "kept-failed");
  assert.equal(posts(calls), 0);
  assert.equal((await generate(ctx, city, "clear-day", { retryFailed: true })).outcome, "made");

  fake({ submitStatus: 401 });
  assert.equal((await generate(ctx, city, "windy-day")).outcome, "failed");
  const { key } = await plan(ctx, city, "windy-day");
  assert.equal(await store.get(key), null);
  calls = fake();
  assert.equal((await generate(ctx, city, "windy-day")).outcome, "made");
  assert.equal(posts(calls), 1);
});

test("the queue drops duplicates and stops on a bad key", async () => {
  const { ctx, city } = await setup();
  let calls = fake({ slowPolls: 2 });
  const q = new Queue(ctx, 1);
  assert.equal(await q.add(city, "rain-day"), true);
  assert.equal(await q.add(city, "rain-day"), false);
  await q.idle();
  assert.equal(posts(calls), 1);
  assert.equal(await q.add(city, "rain-day"), false, "a finished clip is never queued");

  calls = fake({ submitStatus: 402 });
  const q2 = new Queue(ctx, 1);
  await q2.add(city, "storm-day");
  await q2.add(city, "storm-night");
  await q2.idle();
  assert.equal(posts(calls), 1);
  assert.match(q2.stoppedReason!, /402/);
  assert.equal(await q2.add(city, "fog-night"), false);
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("the page API: a miss shows the still and queues one clip; then the loop; files and admin are guarded", async () => {
  const { ctx } = await setup();
  const calls = fake({ weather: { code: 63, isDay: false } });
  const queue = new Queue(ctx, 1);
  const server = createServer(handler({ ctx, queue, weather: weatherCache(), generateOnMiss: true }));
  const base = await listen(server);
  try {
    const first = await (await fetch(`${base}/api/scene?city=bergen`)).json();
    assert.equal(first.bucket, "rain-night");
    assert.equal(first.state, "making");
    assert.equal(first.still, "/stills/bergen/night");
    assert.equal(first.clip, null);
    await fetch(`${base}/api/scene?city=bergen`);
    await queue.idle();
    assert.equal(posts(calls), 1, "repeat views do not queue the clip twice");

    const second = await (await fetch(`${base}/api/scene?city=bergen`)).json();
    assert.equal(second.state, "ready");
    assert.match(second.clip, /^\/clips\/bergen-rain-night-[0-9a-f]{16}\.mp4$/);
    const ranged = await fetch(base + second.clip, { headers: { Range: "bytes=0-1" } });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 2);

    assert.equal((await fetch(`${base}/stills/bergen/day`)).status, 200);
    assert.equal((await fetch(`${base}/clips/..%2F..%2Fsquare.png`)).status, 404);
    assert.equal((await fetch(`${base}/api/scene?city=nowhere`)).status, 400);

    const admin = await (await fetch(`${base}/api/admin`)).json();
    assert.equal(admin.totalUsd, 0.025);
    assert.equal(admin.clips.length, 1);
    assert.equal(admin.coverage[0].ready, 1);

    // A request that claims another Host (DNS rebinding) gets no admin.
    const status = await new Promise<number>((ok) => {
      const u = new URL(`${base}/api/admin`);
      request({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: "evil.example" } }, (res) => ok(res.statusCode!)).end();
    });
    assert.equal(status, 403);
  } finally {
    server.close();
  }
});

test("with an admin token, admin needs it; without weather the page still shows the photo", async () => {
  const { ctx } = await setup();
  const calls = fake({ weather: { fail: true } });
  const server = createServer(handler({ ctx, queue: new Queue(ctx), weather: weatherCache(), generateOnMiss: true, adminToken: "s3cret" }));
  const base = await listen(server);
  try {
    assert.equal((await fetch(`${base}/api/admin`)).status, 403);
    assert.equal((await fetch(`${base}/api/admin?token=s3cret`)).status, 200);
    const scene = await (await fetch(`${base}/api/scene`)).json();
    assert.equal(scene.state, "no-weather");
    assert.equal(scene.still, "/stills/bergen/day");
    assert.equal(posts(calls), 0);
  } finally {
    server.close();
  }
});

test("with generation on miss turned off, a page view never queues a clip", async () => {
  const { ctx } = await setup();
  const calls = fake();
  const queue = new Queue(ctx);
  const server = createServer(handler({ ctx, queue, weather: weatherCache(), generateOnMiss: false }));
  const base = await listen(server);
  try {
    const scene = await (await fetch(`${base}/api/scene`)).json();
    assert.equal(scene.state, "still");
    await queue.idle();
    assert.equal(posts(calls), 0);
  } finally {
    server.close();
  }
});

test("ffmpeg end to end: the loop is a ping-pong of the clip", async (t) => {
  if (!hasFfmpeg) return t.skip("ffmpeg not installed");
  const { ctx, city, store } = await setup();
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=pink:size=1280x720", "-frames:v", "1", join(ctx.root, "square.png")]);
  fake();
  const r = await generate({ ...ctx, finish: undefined, prepare: undefined }, city, "cloudy-day");
  assert.equal(r.outcome, "made");
  const loop = probe(join(store.clips, r.entry!.mp4!));
  assert.equal(loop.frames, probe(join(mkdirAndWrite(), "c.mp4")).frames * 2 - 2);
  assert.ok(existsSync(join(store.clips, r.entry!.poster!)));
});

function mkdirAndWrite(): string {
  const dir = mkdtempSync(join(tmpdir(), "scenes-c-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "c.mp4"), CLIP);
  return dir;
}


test("startup recovery keeps the saved key and settings after configuration changes", async () => {
  const { ctx, city, store, config } = await setup();
  fake({ pollFail: true });
  const first = await generate({ ...ctx, client: { ...fast, timeoutMs: 5 } }, city, "rain-day");
  assert.equal(first.entry?.state, "submitted");
  const saved = first.entry!;
  config.duration = 3;
  config.weather.rain = "new prompt";
  const calls = fake();
  const queue = new Queue(ctx);
  await queue.add(city, saved.bucket, saved); await queue.idle();
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  assert.equal((await store.get(saved.key))?.state, "completed");
  assert.equal((await store.get(saved.key))?.duration, 5);
  assert.equal((await store.all()).length, 1);
});

test("a failed entry discovered under the lock is never automatically resubmitted", async () => {
  const { ctx, city, store } = await setup();
  const calls = fake({ submitStatus: 400 });
  await generate(ctx, city, "rain-day");
  const actualGet = store.get.bind(store); let reads = 0;
  store.get = async (key) => ++reads === 1 ? null : actualGet(key);
  const result = await generate(ctx, city, "rain-day");
  assert.equal(result.outcome, "kept-failed");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});

test("a local image preparation failure is unbilled", async () => {
  const { ctx, city } = await setup();
  const calls = fake();
  const result = await generate({ ...ctx, prepare: () => { throw new Error("ffmpeg missing"); } }, city, "rain-day");
  assert.equal(result.entry?.billing, "not_billed");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0);
});

test("concurrent stale lock recovery grants one owner", async () => {
  const { store } = await setup();
  const file = join(store.locks, "old.lock");
  writeFileSync(file, JSON.stringify({ pid: 2147483647 }));
  const contenders = Array.from({ length: 20 }, () => new Store(store.dir));
  const results = await Promise.all(contenders.map((s) => s.lock("old")));
  assert.equal(results.filter(Boolean).length, 1);
  await contenders[results.indexOf(true)]!.unlock("old");
});

test("concurrent recovery survives a crashed guard owner without duplicating the lock", async () => {
  const { store } = await setup();
  const file = join(store.locks, "crashed.lock");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  writeFileSync(file, JSON.stringify({ pid: dead }));
  mkdirSync(`${file}.recovery`);
  writeFileSync(join(`${file}.recovery`, `${dead}-00000000-0000-4000-8000-000000000000`), "");
  const contenders = Array.from({ length: 20 }, () => new Store(store.dir));
  const results = await Promise.all(contenders.map((s) => s.lock("crashed")));
  assert.equal(results.filter(Boolean).length, 1);
  await contenders[results.indexOf(true)]!.unlock("crashed");
});

test("an empty abandoned guard recovers but a live guard owner stays exclusive", async () => {
  const { store } = await setup();
  const file = join(store.locks, "empty.lock");
  writeFileSync(file, JSON.stringify({ pid: 2147483647 }));
  mkdirSync(`${file}.recovery`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${file}.recovery`, old, old);
  assert.equal(await store.lock("empty"), true);
  await store.unlock("empty");
  writeFileSync(file, JSON.stringify({ pid: 2147483647 }));
  mkdirSync(`${file}.recovery`);
  writeFileSync(join(`${file}.recovery`, `${process.pid}-00000000-0000-4000-8000-000000000000`), "");
  utimesSync(`${file}.recovery`, old, old);
  assert.equal(await store.lock("empty"), false);
});


test("admin coverage counts distinct buckets while retaining every bill", async () => {
  const { ctx, store, city } = await setup();
  const original = globalThis.fetch;
  try {
    fake();
    await generate(ctx, city, "clear-day");
    const [entry] = await store.all();
    await store.put({ ...entry!, key: "second-recipe" });
    const data = await adminData({ ctx, queue: null, weather: async () => { throw new Error("unused in admin"); }, generateOnMiss: false });
    assert.equal(data.coverage[0]!.ready, 1);
    assert.equal(data.clips.length, 2);
  } finally { globalThis.fetch = original; }
});
