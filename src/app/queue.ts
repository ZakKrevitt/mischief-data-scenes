/**
 * The job queue behind the page: a cache miss on a page view adds one clip here and returns
 * at once, so no visitor waits on a generation or pays for one. A worker makes the clips one
 * at a time (or `concurrency` at a time) and stops the whole queue on a bad key, no credits
 * or an outage (createBatchGuard). Duplicate requests for the same clip are dropped, and the
 * per-clip lock in the store covers other processes.
 */

import { createBatchGuard } from "../mischief.ts";
import type { City } from "./config.ts";
import { generate, plan, type GenerateContext } from "./generate.ts";
import type { Bucket } from "./weather.ts";
import type { ClipEntry } from "./store.ts";

export class Queue {
  private waiting: { city: City; bucket: Bucket; key: string; resumeKey?: string }[] = [];
  private queued = new Set<string>();
  private running = 0;
  private idleWaiters: (() => void)[] = [];
  guard = createBatchGuard();
  stoppedReason: string | null = null;

  constructor(private ctx: GenerateContext, private concurrency = 1) {}

  /** Adds a clip if it is not ready, not queued and not failed. Returns whether it was added. */
  async add(city: City, bucket: Bucket, saved?: ClipEntry): Promise<boolean> {
    if (this.guard.stopped) return false;
    const { key } = saved ?? await plan(this.ctx, city, bucket);
    if (this.queued.has(key)) return false;
    const entry = await this.ctx.store.get(key);
    if (entry?.state === "completed" || entry?.state === "failed") return false;
    this.queued.add(key);
    this.waiting.push({ city, bucket, key, resumeKey: saved?.key });
    this.pump();
    return true;
  }

  has(key: string): boolean {
    return this.queued.has(key);
  }

  get size(): number {
    return this.queued.size;
  }

  /** Resolves when nothing is queued or running. */
  idle(): Promise<void> {
    if (this.running === 0 && this.waiting.length === 0) return Promise.resolve();
    return new Promise((ok) => this.idleWaiters.push(ok));
  }

  private pump(): void {
    while (this.running < this.concurrency && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.running++;
      void this.run(job).finally(() => {
        this.running--;
        this.queued.delete(job.key);
        this.pump();
        if (this.running === 0 && this.waiting.length === 0) this.idleWaiters.splice(0).forEach((f) => f());
      });
    }
  }

  private async run(job: { city: City; bucket: Bucket; key: string; resumeKey?: string }): Promise<void> {
    if (this.guard.stopped) return;
    try {
      const r = await generate(this.ctx, job.city, job.bucket, { resumeKey: job.resumeKey });
      if (r.outcome === "failed") {
        if (this.guard.failed(r.error)) {
          this.stoppedReason = (r.error as Error).message;
          this.ctx.log(`Queue stopped: ${this.stoppedReason}. Restart the server once it is fixed.`);
          for (const w of this.waiting.splice(0)) this.queued.delete(w.key);
        }
      } else if (r.outcome === "made" || r.outcome === "resumed") {
        this.guard.succeeded();
      } else if (r.outcome === "busy") {
        this.ctx.log(`${job.city.id} ${job.bucket}: another live process holds its lock (cache/locks/), so it was skipped for now.`);
      }
    } catch (err) {
      this.ctx.log(`${job.city.id} ${job.bucket}: ${(err as Error).message}`);
    }
  }
}
