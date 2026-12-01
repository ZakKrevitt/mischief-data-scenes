/**
 * scenes.config.json: the cities, their photos, and one prompt per weather bucket.
 * Edit the prompts freely: a changed prompt is a new cache key, so only that bucket
 * is made again, once per city.
 *
 *   {
 *     "cities": [ { "id": "harbor", "name": "Harbor square", "lat": 38.72, "lon": -9.14, "image": "samples/square.png" } ],
 *     "weather": { "rain": "Light rain falls, ...", ... },     one per bucket in weather.ts
 *     "time": { "day": "...", "night": "..." },                 added after the weather prompt
 *     "duration": 5, "resolution": "480p", "loop": "pingpong", "windyKmh": 35
 *   }
 *
 * "image" can also be { "day": "a.png", "night": "b.png" } when you have a night photo.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DURATIONS, RESOLUTIONS, type Duration, type Resolution } from "../mischief.ts";
import { LOOP_MODES, type LoopMode } from "./media.ts";
import { WEATHER, type Bucket, type TimeOfDay, type Weather } from "./weather.ts";

export interface City {
  id: string;
  name: string;
  lat: number;
  lon: number;
  image: string | { day: string; night: string };
}

export interface Config {
  cities: City[];
  weather: Record<Weather, string>;
  time: Record<TimeOfDay, string>;
  duration: Duration;
  resolution: Resolution;
  loop: LoopMode;
  windyKmh: number;
}

export async function loadConfig(file = "scenes.config.json", root = "."): Promise<Config> {
  const path = resolve(root, file);
  if (!existsSync(path)) throw new Error(`No ${file}. It lists your cities, their photos and one prompt per weather bucket.`);
  const raw = JSON.parse(await readFile(path, "utf8")) as Partial<Config>;
  return validateConfig({ duration: 5, resolution: "480p", loop: "pingpong", windyKmh: 35, time: { day: "", night: "" }, ...raw } as Config, root);
}

export function validateConfig(c: Config, root = "."): Config {
  if (!Array.isArray(c.cities) || c.cities.length === 0) throw new Error("scenes.config.json needs at least one city.");
  const ids = new Set<string>();
  for (const city of c.cities) {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(city.id ?? "")) throw new Error(`City ids are lowercase letters, digits and dashes: got "${city.id}".`);
    if (ids.has(city.id)) throw new Error(`Two cities have the id ${city.id}.`);
    ids.add(city.id);
    if (!(Math.abs(city.lat) <= 90 && Math.abs(city.lon) <= 180)) throw new Error(`${city.id}: lat and lon must be numbers in range.`);
    for (const img of typeof city.image === "string" ? [city.image] : [city.image?.day, city.image?.night]) {
      if (!img) throw new Error(`${city.id}: image must be a path, or { "day": ..., "night": ... }.`);
    }
  }
  for (const w of WEATHER) {
    if (!c.weather?.[w]?.trim()) throw new Error(`scenes.config.json: add a prompt for the "${w}" bucket under "weather".`);
  }
  if (!DURATIONS.includes(c.duration)) throw new Error(`duration must be 3 or 5, got ${c.duration}.`);
  if (!RESOLUTIONS.includes(c.resolution)) throw new Error(`resolution must be 480p or 720p, got ${c.resolution}.`);
  if (!LOOP_MODES.includes(c.loop)) throw new Error(`loop must be pingpong or crossfade, got ${c.loop}.`);
  void root;
  return c;
}

export function cityById(c: Config, id: string): City {
  const city = c.cities.find((x) => x.id === id);
  if (!city) throw new Error(`No city "${id}" in scenes.config.json.`);
  return city;
}

export function imageFor(city: City, bucket: Bucket): string {
  if (typeof city.image === "string") return city.image;
  return bucket.endsWith("-night") ? city.image.night : city.image.day;
}

/** The full motion prompt for a bucket: the weather line, then the time-of-day line. */
export function promptFor(c: Config, bucket: Bucket): string {
  const [w, t] = bucket.split("-") as [Weather, TimeOfDay];
  return [c.weather[w].trim(), c.time[t]?.trim()].filter(Boolean).join(" ");
}
