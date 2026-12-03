/**
 * mischief-data-scenes CLI.
 *
 *   npm run serve                                  the page on http://localhost:4180 (see server.ts for env vars)
 *   npm run weather                                each city's weather and bucket right now (free)
 *   npm run fill                                   make the clip for each city's current bucket
 *   npm run fill -- --all                          all 14 buckets for every city (14 x $0.025 = $0.35 per city at 5 s 480p)
 *   npm run fill -- --city harbor --bucket rain-day --bucket fog-night
 *   npm run fill -- --all --dry-run                list what is missing and what it costs; sends nothing
 *   npm run fill -- --retry-failed                 try failed clips again (each retry is a new paid clip)
 *   npm run fill -- --duration 3 ...              override the config's duration for this fill (a different cache key)
 *   npm run status                                 every clip with its cost, and the total
 *
 * Run fill from cron to fill buckets ahead, and serve with GENERATE_ON_MISS=0 if page views
 * should never queue a clip.
 */

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { createBatchGuard, estimateCostUsd, mapWithConcurrency } from "../mischief.ts";
import { cityById, loadConfig, validateConfig, type City } from "./config.ts";
import { generate, plan, type GenerateContext } from "./generate.ts";
import { hasFfmpeg } from "./media.ts";
import { Queue } from "./queue.ts";
import { handler } from "./server.ts";
import { Store, round, spentUsd, totalSpent } from "./store.ts";
import { ALL_BUCKETS, bucketFor, describe, isBucket, weatherCache, type Bucket } from "./weather.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "scenes.config.json" },
    city: { type: "string", multiple: true },
    bucket: { type: "string", multiple: true },
    all: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    "retry-failed": { type: "boolean", default: false },
    duration: { type: "string" },
  },
});

const log = (l: string) => console.log(l);
const money = (n: number) => `$${n.toFixed(3)}`;

async function main() {
  const command = positionals[0];
  const config = await loadConfig(values.config);
  // A one-off override for fill (for example a cheaper 3 s test). It is part of the cache key,
  // so the page, which uses the config's duration, will not show these clips.
  if (values.duration !== undefined) config.duration = Number(values.duration) as typeof config.duration;
  validateConfig(config);
  const store = await new Store(process.env.SCENES_CACHE_DIR ?? "cache").init();
  const ctx: GenerateContext = { config, store, root: ".", log };
  const weather = weatherCache();
  const cities: City[] = values.city?.length ? values.city.map((id) => cityById(config, id)) : config.cities;

  switch (command) {
    case "serve": {
      if (!hasFfmpeg()) log("Warning: ffmpeg is not installed, so new clips cannot be looped. Pages show the still.");
      const wantMiss = process.env.GENERATE_ON_MISS !== "0";
      const hasKey = Boolean(process.env.OPENROUTER_API_KEY);
      const queue = hasKey ? new Queue(ctx, 1) : null;
      if (!hasKey) log("No OPENROUTER_API_KEY: the page shows stills and loops already made, and never queues a clip.");
      // Clips an earlier run left submitted are finished first; they are already paid for.
      if (queue) {
        for (const e of await store.all()) {
          if (e.state !== "submitted") continue;
          const city = config.cities.find((c) => c.id === e.city);
          if (city) await queue.add(city, e.bucket, e);
        }
      }
      const port = Number(process.env.PORT ?? 4180);
      const host = process.env.HOST ?? "127.0.0.1";
      const generateOnMiss = wantMiss && hasKey;
      createServer(handler({ ctx, queue, weather, generateOnMiss, adminToken: process.env.ADMIN_TOKEN || undefined })).listen(port, host, () => {
        log(`Scenes on http://${host === "127.0.0.1" ? "localhost" : host}:${port}, admin at /admin`);
        log(generateOnMiss ? "A cache miss queues one clip (at most 14 per city, ever)." : "Page views never queue a clip.");
      });
      return;
    }
    case "weather": {
      for (const c of cities) {
        try {
          const r = await weather(c.id, c.lat, c.lon);
          const b = bucketFor(r, config.windyKmh);
          log(`${c.id.padEnd(16)} ${describe(b).padEnd(20)} ${b.padEnd(14)} code ${r.code}, wind ${r.windKmh} km/h, ${r.temperatureC} C at ${r.time}`);
        } catch (err) {
          log(`${c.id.padEnd(16)} weather unavailable: ${(err as Error).message}`);
        }
      }
      return;
    }
    case "status": {
      const entries = await store.all();
      if (!entries.length) log("No clips yet.");
      for (const e of entries) {
        log(`${e.state.padEnd(9)} ${e.city.padEnd(14)} ${e.bucket.padEnd(14)} ${money(spentUsd(e)).padStart(8)}  ${e.wallTimeS ?? "-"} s  ${e.error ?? e.mp4 ?? ""}`);
      }
      for (const c of config.cities) {
        const ready = new Set(entries.filter((e) => e.city === c.id && e.state === "completed").map((e) => e.bucket));
        log(`${c.id}: ${ready.size} of ${ALL_BUCKETS.length} buckets ready`);
      }
      log(`total ${money(totalSpent(entries))}`);
      return;
    }
    case "fill": {
      if (!values["dry-run"] && !hasFfmpeg()) throw new Error("fill needs ffmpeg to loop the clips. Install it (brew install ffmpeg) and run again.");
      const pairs: { city: City; bucket: Bucket }[] = [];
      for (const city of cities) {
        let buckets: Bucket[];
        if (values.all) buckets = ALL_BUCKETS;
        else if (values.bucket?.length) {
          for (const b of values.bucket) if (!isBucket(b)) throw new Error(`Unknown bucket ${b}. Buckets: ${ALL_BUCKETS.join(", ")}`);
          buckets = values.bucket as Bucket[];
        } else {
          const r = await weather(city.id, city.lat, city.lon);
          buckets = [bucketFor(r, config.windyKmh)];
          log(`${city.id}: ${describe(buckets[0]!)} now`);
        }
        for (const bucket of buckets) pairs.push({ city, bucket });
      }
      const todo: typeof pairs = [];
      for (const p of pairs) {
        const e = await store.get((await plan(ctx, p.city, p.bucket)).key);
        if (e?.state === "completed") continue;
        if (e?.state === "failed" && !values["retry-failed"]) {
          log(`${p.city.id} ${p.bucket}: failed before (${e.error}); --retry-failed pays for a new try.`);
          continue;
        }
        todo.push(p);
      }
      const each = estimateCostUsd(config.duration, config.resolution);
      log(`${todo.length} clip${todo.length === 1 ? "" : "s"} to make, ${config.duration} s at ${config.resolution}, about ${money(round(each * todo.length))}.`);
      if (values["dry-run"]) {
        for (const p of todo) log(`  ${p.city.id} ${p.bucket}`);
        log("Dry run: nothing sent.");
        return;
      }
      const before = totalSpent(await store.all());
      const started = Date.now();
      const guard = createBatchGuard();
      await mapWithConcurrency(todo, 3, async (p) => {
        if (guard.stopped) return;
        const r = await generate(ctx, p.city, p.bucket, { retryFailed: values["retry-failed"] });
        if (r.outcome === "failed" && guard.failed(r.error)) log(`Stopping: ${(r.error as Error).message}`);
        else if (r.outcome === "made" || r.outcome === "resumed") guard.succeeded();
        else if (r.outcome === "busy") log(`${p.city.id} ${p.bucket}: another process is making it.`);
      });
      const after = totalSpent(await store.all());
      log(`This fill ${money(round(after - before))}, ${((Date.now() - started) / 1000).toFixed(1)} s. All clips so far ${money(after)}.`);
      return;
    }
    default:
      throw new Error("Commands: serve, weather, fill, status.");
  }
}

main().catch((err) => {
  console.error(`scenes: ${(err as Error).message}`);
  process.exitCode = 1;
});
