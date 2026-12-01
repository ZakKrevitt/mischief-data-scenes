/**
 * The data: current weather from Open-Meteo (https://open-meteo.com, free, no key),
 * mapped to a small fixed set of buckets. Each bucket gets one clip per city, made once.
 *
 *   weather  clear, cloudy, rain, storm, fog, snow, windy
 *   time     day or night (Open-Meteo's is_day)
 *
 * 7 x 2 = 14 buckets per city, so a city costs at most 14 clips, ever.
 */

export const WEATHER = ["clear", "cloudy", "rain", "storm", "fog", "snow", "windy"] as const;
export type Weather = (typeof WEATHER)[number];
export const TIMES = ["day", "night"] as const;
export type TimeOfDay = (typeof TIMES)[number];
export type Bucket = `${Weather}-${TimeOfDay}`;

export const ALL_BUCKETS: Bucket[] = WEATHER.flatMap((w) => TIMES.map((t) => `${w}-${t}` as Bucket));

export interface Reading {
  /** WMO weather interpretation code. */
  code: number;
  isDay: boolean;
  windKmh: number;
  temperatureC: number;
  /** Open-Meteo's observation time, local to the city. */
  time: string;
}

export function isBucket(s: string): s is Bucket {
  return (ALL_BUCKETS as string[]).includes(s);
}

/** WMO code to a weather bucket. Strong wind turns a clear or cloudy sky into "windy". */
export function weatherFor(code: number, windKmh: number, windyKmh = 35): Weather {
  let w: Weather;
  if (code <= 1) w = "clear";
  else if (code <= 3) w = "cloudy";
  else if (code === 45 || code === 48) w = "fog";
  else if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) w = "rain";
  else if ((code >= 71 && code <= 77) || code === 85 || code === 86) w = "snow";
  else if (code >= 95) w = "storm";
  else w = "cloudy";
  if ((w === "clear" || w === "cloudy") && windKmh >= windyKmh) return "windy";
  return w;
}

export function bucketFor(r: Reading, windyKmh = 35): Bucket {
  return `${weatherFor(r.code, r.windKmh, windyKmh)}-${r.isDay ? "day" : "night"}`;
}

const LABELS: Record<Weather, string> = {
  clear: "Clear",
  cloudy: "Cloudy",
  rain: "Rain",
  storm: "Thunderstorm",
  fog: "Fog",
  snow: "Snow",
  windy: "Windy",
};

export function describe(bucket: Bucket): string {
  const [w, t] = bucket.split("-") as [Weather, TimeOfDay];
  return `${LABELS[w]}, ${t === "day" ? "day" : "night"}`;
}

export const OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast";

/** One read of the current weather. Throws on a network or API error; the caller shows the still. */
export async function fetchWeather(lat: number, lon: number, signal?: AbortSignal): Promise<Reading> {
  const url = new URL(OPEN_METEO_URL);
  url.searchParams.set("latitude", String(lat));
  url.searchParams.set("longitude", String(lon));
  url.searchParams.set("current", "weather_code,is_day,wind_speed_10m,temperature_2m");
  url.searchParams.set("wind_speed_unit", "kmh");
  url.searchParams.set("timezone", "auto");
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { current?: { weather_code?: number; is_day?: number; wind_speed_10m?: number; temperature_2m?: number; time?: string } };
  const c = body.current;
  if (!c || typeof c.weather_code !== "number") throw new Error("Open-Meteo returned no current weather.");
  return { code: c.weather_code, isDay: c.is_day === 1, windKmh: c.wind_speed_10m ?? 0, temperatureC: c.temperature_2m ?? NaN, time: c.time ?? "" };
}

/** Caches readings per city for `ttlMs` (default 10 min), so page views do not hammer the API. */
export function weatherCache(ttlMs = 10 * 60_000, fetcher = fetchWeather) {
  const cache = new Map<string, { at: number; reading: Promise<Reading> }>();
  return (id: string, lat: number, lon: number): Promise<Reading> => {
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < ttlMs) return hit.reading;
    const reading = fetcher(lat, lon);
    cache.set(id, { at: Date.now(), reading });
    // A failed read is not cached, so the next view tries again.
    reading.catch(() => cache.delete(id));
    return reading;
  };
}
