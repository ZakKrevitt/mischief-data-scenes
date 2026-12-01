/**
 * The demo: one rain clip of the sample square, 3 s at 480p ($0.015), looped, and copied to
 * media/ with a GIF for the README.
 *
 *   npm run make-still -- samples/square    once, about $0.14: makes samples/square.png from square.still.txt
 *   npm run test-run                         about $0.015; a second run is free (cached)
 *   npm run test-run -- --bucket fog-day     another bucket
 *
 * The page uses the config's 5 s clips, so this 3 s demo clip is not what the page shows.
 * Run npm run fill for those.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cityById, loadConfig } from "../src/app/config.ts";
import { plan } from "../src/app/generate.ts";
import { makeGif } from "../src/app/media.ts";
import { Store } from "../src/app/store.ts";
import { isBucket } from "../src/app/weather.ts";

// The fill runs in its own process and loads .env itself; this one reads SCENES_CACHE_DIR below, so load it here too.
if (existsSync(".env")) process.loadEnvFile(".env");
const { values } = parseArgs({ options: { bucket: { type: "string", default: "rain-day" } } });
const bucket = values.bucket!;
if (!isBucket(bucket)) throw new Error(`Unknown bucket ${bucket}.`);

if (!existsSync("samples/square.png")) {
  console.log("samples/square.png is not there yet. Make it first (one paid image call, about $0.14):");
  console.log("  npm run make-still -- samples/square");
  process.exit(1);
}

const config = await loadConfig();
const city = config.cities[0]!;
const fill = spawnSync("npx", ["tsx", "src/app/cli.ts", "fill", "--city", city.id, "--bucket", bucket, "--duration", "3"], { stdio: "inherit" });
if (fill.status !== 0) process.exit(fill.status ?? 1);

config.duration = 3;
const store = new Store(process.env.SCENES_CACHE_DIR ?? "cache");
const entry = await store.get((await plan({ config, store, root: ".", log: () => {} }, cityById(config, city.id), bucket)).key);
if (entry?.state !== "completed" || !entry.mp4) {
  console.log("The clip is not finished; run npm run test-run again to resume it (no new charge).");
  process.exit(1);
}
await mkdir("media", { recursive: true });
const mp4 = join("media", `${city.id}-${bucket}.mp4`);
await copyFile(join(store.clips, entry.mp4), mp4);
const gif = makeGif(mp4, mp4.replace(/\.mp4$/, ".gif"));
console.log(`media: ${mp4} and a ${(gif.bytes / 1e6).toFixed(1)} MB GIF. Cost ${entry.costUsd === null || entry.costUsd === undefined ? `about $${entry.estimatedCostUsd}` : `$${entry.costUsd}`}, ${entry.wallTimeS} s.`);
