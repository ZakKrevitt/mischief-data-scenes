/**
 * Makes a 16:9 start image with an image model on OpenRouter, from a text prompt.
 * mischief is image to video only, so a new scene starts here.
 *
 *   npm run make-still -- samples/wanderer        reads samples/wanderer.still.txt, writes samples/wanderer.png
 *   npm run make-still -- samples/wanderer --model google/gemini-3-pro-image
 *
 * One paid call (about $0.14 for google/gemini-3-pro-image, 2026-12-01). It is skipped when
 * the PNG already exists, and never retried automatically. The model returns a little wider
 * than 16:9, so the image is center-cropped to exactly 16:9 (ffmpeg), keeping its full width.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { model: { type: "string", default: "google/gemini-3-pro-image" } },
});

const base = positionals[0]?.replace(/\.(png|txt)$/, "").replace(/\.still$/, "");
if (!base) throw new Error("Pass the sample's base name, for example: npm run make-still -- samples/wanderer");
const promptFile = `${base}.still.txt`;
const out = `${base}.png`;
if (existsSync(out)) {
  console.log(`${out} exists; delete it to make a new one (a new paid call).`);
  process.exit(0);
}
if (!existsSync(promptFile)) throw new Error(`Write the image prompt to ${promptFile} first.`);
const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.");

const prompt = (await readFile(promptFile, "utf8")).trim();
console.log(`${values.model}, 16:9: ${prompt}`);
const started = Date.now();
const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    model: values.model,
    messages: [{ role: "user", content: prompt }],
    modalities: ["image", "text"],
    image_config: { aspect_ratio: "16:9" },
    usage: { include: true },
  }),
});
const body = (await res.json()) as {
  error?: unknown;
  usage?: { cost?: number };
  choices?: { message?: { images?: { image_url?: { url?: string } }[] } }[];
};
if (!res.ok || body.error) {
  throw new Error(`OpenRouter ${res.status}: ${JSON.stringify(body.error ?? body).slice(0, 400)}. It may still have been charged; check https://openrouter.ai/activity before trying again.`);
}
const url = body.choices?.[0]?.message?.images?.[0]?.image_url?.url ?? "";
const m = url.match(/^data:image\/\w+;base64,(.+)$/);
if (!m) throw new Error("The response had no image. Check https://openrouter.ai/activity for the cost before trying again.");
const raw = `${base}.raw`;
await writeFile(raw, Buffer.from(m[1]!, "base64"));
// Exactly 16:9, centered, full width (or full height for an image narrower than 16:9).
execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", raw,
  "-vf", "crop='min(iw,trunc(ih*16/9/2)*2)':'trunc(min(ih,iw*9/16)/2)*2'", "-frames:v", "1", `${out}.tmp.png`]);
await rename(`${out}.tmp.png`, out);
await unlink(raw);
const cost = body.usage?.cost;
console.log(`saved ${out}, ${typeof cost === "number" ? `$${cost.toFixed(4)}` : "cost unknown (check https://openrouter.ai/activity)"}, ${((Date.now() - started) / 1000).toFixed(1)} s`);
