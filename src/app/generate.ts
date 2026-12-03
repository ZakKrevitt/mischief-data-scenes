/**
 * Makes the loop for one city and bucket, at most once:
 *   completed in the store      nothing to do
 *   submitted (job id saved)    resume that job: poll, download, loop. Never a new submit
 *   failed                      left alone unless retryFailed (each retry is a new paid clip)
 *   missing                     take the lock, pad the photo to 16:9, submit, save the job id, finish
 *
 * The lock is an exclusive file per clip, so two page views, or the server and a fill job,
 * can never pay for the same clip twice.
 */

import { existsSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  billingOutcome,
  download,
  estimateCostUsd,
  poll,
  resumableJob,
  shouldStopBatch,
  submit,
  MISCHIEF_MODEL,
  type ClientOptions,
  type VideoJob,
} from "../mischief.ts";
import { imageFor, promptFor, type City, type Config } from "./config.ts";
import { makeLoop, padTo16x9, posterFrame, type LoopMode } from "./media.ts";
import { clipKey, type ClipEntry, type Store } from "./store.ts";
import type { Bucket } from "./weather.ts";

export type Log = (line: string) => void;
export type Finisher = (raw: string, out: { mp4: string; poster: string }, loop: LoopMode) => Promise<void> | void;
export type Preparer = (src: string, tmpPng: string) => Promise<{ file: string; padded: boolean }> | { file: string; padded: boolean };

export const ffmpegFinisher: Finisher = (raw, out, loop) => {
  makeLoop(raw, out.mp4, loop);
  posterFrame(out.mp4, out.poster);
};
export const ffmpegPreparer: Preparer = (src, tmpPng) => {
  const { padded } = padTo16x9(src, tmpPng);
  return { file: padded ? tmpPng : src, padded };
};

export interface GenerateContext {
  config: Config;
  store: Store;
  /** Project root: image paths in the config are relative to it. */
  root: string;
  log: Log;
  client?: ClientOptions;
  finish?: Finisher;
  prepare?: Preparer;
}

export type Outcome = "ready" | "made" | "resumed" | "busy" | "failed" | "kept-failed" | "pending";

export interface Planned {
  key: string;
  image: string;
  prompt: string;
}

/** The key, image and prompt a city and bucket map to right now. Reads the image to hash it. */
export async function plan(ctx: GenerateContext, city: City, bucket: Bucket): Promise<Planned> {
  const image = imageFor(city, bucket);
  const prompt = promptFor(ctx.config, bucket);
  const bytes = await readFile(resolve(ctx.root, image));
  const key = clipKey(bytes, { prompt, duration: ctx.config.duration, resolution: ctx.config.resolution, loop: ctx.config.loop });
  return { key, image, prompt };
}

export async function generate(ctx: GenerateContext, city: City, bucket: Bucket, opts: { retryFailed?: boolean; resumeKey?: string } = {}): Promise<{ outcome: Outcome; entry: ClipEntry | null; error?: unknown }> {
  const { store, config, log } = ctx;
  const saved = opts.resumeKey ? await store.get(opts.resumeKey) : null;
  // Recovery uses the saved identity and settings. It must never turn a missing job into a new submit.
  if (opts.resumeKey && saved?.state !== "submitted") return { outcome: "kept-failed", entry: saved };
  const p = saved ? { key: saved.key, image: saved.image, prompt: saved.prompt } : await plan(ctx, city, bucket);
  const existing = await store.get(p.key);
  if (existing?.state === "completed") return { outcome: "ready", entry: existing };
  if (existing?.state === "failed" && !opts.retryFailed) return { outcome: "kept-failed", entry: existing };
  if (!(await store.lock(p.key))) return { outcome: "busy", entry: existing };

  const finish = ctx.finish ?? ffmpegFinisher;
  const prepare = ctx.prepare ?? ffmpegPreparer;
  const started = Date.now();
  // Re-read under the lock: another process may have finished it a moment ago.
  let entry = await store.get(p.key);
  try {
    if (entry?.state === "completed") return { outcome: "ready", entry };
    if (entry?.state === "failed" && !opts.retryFailed) return { outcome: "kept-failed", entry };
    const resuming = entry?.state === "submitted" && Boolean(entry.jobId);
    if (opts.resumeKey && !resuming) return { outcome: "kept-failed", entry };
    if (!resuming) {
      entry = {
        key: p.key,
        city: city.id,
        bucket,
        image: p.image,
        prompt: p.prompt,
        duration: config.duration,
        resolution: config.resolution,
        loop: config.loop,
        model: MISCHIEF_MODEL,
        state: "submitted",
        estimatedCostUsd: estimateCostUsd(config.duration, config.resolution),
        at: new Date().toISOString(),
      };
      let job: VideoJob;
      let preparedOk = false;
      try {
        const prepared = await prepare(resolve(ctx.root, p.image), join(store.tmp, `${p.key}.png`));
        if (prepared.padded) entry.padded = true;
        preparedOk = true;
        job = await submit({ image: prepared.file, prompt: p.prompt, duration: config.duration, resolution: config.resolution }, ctx.client);
      } catch (err) {
        entry.state = "failed";
        entry.error = (err as Error).message;
        entry.billing = preparedOk ? billingOutcome(err) : "not_billed";
        // A bad key, no credits or a rate limit is about the account, not this clip: do not
        // record it, so the next view or fill tries again once it is fixed.
        if (!shouldStopBatch(err) && (err as { status?: number }).status !== 429) await store.put(entry);
        log(`${city.id} ${bucket}: failed: ${entry.error}`);
        return { outcome: "failed", entry, error: err };
      }
      // Save the job id before polling, so a crash resumes this job instead of paying again.
      entry.jobId = job.id;
      entry.pollingUrl = job.polling_url;
      await store.put(entry);
      log(`${city.id} ${bucket}: submitted job ${job.id}, about $${entry.estimatedCostUsd}`);
    } else {
      log(`${city.id} ${bucket}: resuming job ${entry!.jobId}`);
    }

    const e = entry!;
    const raw = join(store.tmp, `${p.key}.raw.mp4`);
    try {
      if (!(existsSync(raw) && e.costUsd !== undefined)) {
        const done = await poll({ id: e.jobId!, polling_url: e.pollingUrl ?? `/api/v1/videos/${e.jobId}`, status: "pending" }, ctx.client);
        const video = await download(done, ctx.client);
        e.costUsd = typeof done.usage?.cost === "number" ? done.usage.cost : null;
        await writeFile(raw, video);
        await store.put(e);
      }
      const mp4 = `${city.id}-${bucket}-${p.key}.mp4`;
      const poster = `${city.id}-${bucket}-${p.key}.jpg`;
      await finish(raw, { mp4: join(store.clips, mp4), poster: join(store.clips, poster) }, e.loop);
      Object.assign(e, { state: "completed", mp4, poster, wallTimeS: Math.round((Date.now() - started) / 100) / 10 });
      delete e.pollingUrl;
      delete e.error;
      await store.put(e);
      await unlink(raw).catch(() => {});
      await unlink(join(store.tmp, `${p.key}.png`)).catch(() => {});
      log(`${city.id} ${bucket}: done, ${e.costUsd === null ? `about $${e.estimatedCostUsd} (cost not reported)` : `$${e.costUsd}`}, ${e.wallTimeS} s`);
      return { outcome: resuming ? "resumed" : "made", entry: e };
    } catch (err) {
      const expired = (err as { status?: number }).status === 410;
      if (!expired && (resumableJob(err) || !(err as { phase?: string }).phase)) {
        // The job exists (or the clip is on disk and only ffmpeg failed): stay submitted, resume later.
        e.error = (err as Error).message;
        await store.put(e);
        log(`${city.id} ${bucket}: not finished yet (${e.error}); it resumes later without paying again.`);
        return { outcome: "pending", entry: e, error: err };
      }
      e.state = "failed";
      e.error = (err as Error).message;
      e.billing = billingOutcome(err);
      await store.put(e);
      log(`${city.id} ${bucket}: failed: ${e.error}`);
      return { outcome: "failed", entry: e, error: err };
    }
  } finally {
    await store.unlock(p.key);
  }
}
