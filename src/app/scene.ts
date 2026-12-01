/**
 * What the page shows for one city right now: the weather bucket, the still, and the loop
 * when it exists. A miss queues the clip (when generateOnMiss is on) and returns the still.
 * Nothing here waits on or pays for a generation.
 */

import { cityById } from "./config.ts";
import { plan, type GenerateContext } from "./generate.ts";
import type { Queue } from "./queue.ts";
import { bucketFor, describe, type Bucket, type Reading } from "./weather.ts";

export type SceneState = "ready" | "making" | "still" | "failed" | "no-weather";

export interface Scene {
  city: { id: string; name: string };
  bucket: Bucket | null;
  label: string;
  temperatureC: number | null;
  observedAt: string | null;
  still: string;
  clip: string | null;
  poster: string | null;
  state: SceneState;
}

export type WeatherFn = (id: string, lat: number, lon: number) => Promise<Reading>;

export async function sceneFor(
  ctx: GenerateContext,
  queue: Queue | null,
  weather: WeatherFn,
  cityId: string,
  generateOnMiss: boolean,
): Promise<Scene> {
  const city = cityById(ctx.config, cityId);
  const base = { city: { id: city.id, name: city.name }, clip: null, poster: null };
  let reading: Reading;
  try {
    reading = await weather(city.id, city.lat, city.lon);
  } catch {
    return { ...base, bucket: null, label: "Weather unavailable", temperatureC: null, observedAt: null, still: `/stills/${city.id}/day`, state: "no-weather" };
  }
  const bucket = bucketFor(reading, ctx.config.windyKmh);
  const time = bucket.endsWith("-night") ? "night" : "day";
  const still = `/stills/${city.id}/${time}`;
  const scene = { ...base, bucket, label: describe(bucket), temperatureC: Number.isFinite(reading.temperatureC) ? reading.temperatureC : null, observedAt: reading.time || null, still };
  const { key } = await plan(ctx, city, bucket);
  const entry = await ctx.store.get(key);
  if (entry?.state === "completed" && entry.mp4) {
    return { ...scene, clip: `/clips/${entry.mp4}`, poster: entry.poster ? `/clips/${entry.poster}` : null, state: "ready" };
  }
  if (entry?.state === "failed") return { ...scene, state: "failed" };
  if (queue && (queue.has(key) || (generateOnMiss && (await queue.add(city, bucket))))) return { ...scene, state: "making" };
  // Submitted by a process that is still working on it.
  if (entry?.state === "submitted") return { ...scene, state: "making" };
  return { ...scene, state: "still" };
}
