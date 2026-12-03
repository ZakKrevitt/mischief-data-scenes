/**
 * The clip store: one JSON file per clip under <dir>/entries/, the loops under <dir>/clips/,
 * and lock files under <dir>/locks/. One file per clip means the server and a fill job can
 * run at the same time without overwriting each other's records.
 *
 * Each clip moves through one explicit state:
 *   submitted  the job id is saved; the loop is not ready (whoever holds the lock resumes it, free)
 *   completed  the loop and poster are written and the cost is known
 *   failed     the job failed or was refused; `billing` says whether it may still have cost money
 *
 * Swap this file for blob storage in production; the rest only calls these functions.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MISCHIEF_MODEL, type Duration, type Resolution } from "../mischief.ts";
import type { LoopMode } from "./media.ts";
import type { Bucket } from "./weather.ts";

export type ClipState = "submitted" | "completed" | "failed";

export interface ClipEntry {
  key: string;
  city: string;
  bucket: Bucket;
  image: string;
  prompt: string;
  duration: Duration;
  resolution: Resolution;
  loop: LoopMode;
  model: string;
  state: ClipState;
  jobId?: string;
  pollingUrl?: string;
  /** File names inside <dir>/clips/. */
  mp4?: string;
  poster?: string;
  padded?: boolean;
  costUsd?: number | null;
  estimatedCostUsd: number;
  wallTimeS?: number;
  error?: string;
  billing?: "not_billed" | "may_be_billed";
  at: string;
}

const FORMAT = 1;

export function clipKey(imageBytes: Uint8Array, s: { prompt: string; duration: number; resolution: string; loop: string }): string {
  const h = createHash("sha256");
  h.update(imageBytes);
  h.update(JSON.stringify({ f: FORMAT, model: MISCHIEF_MODEL, prompt: s.prompt.trim(), duration: s.duration, resolution: s.resolution, loop: s.loop }));
  return h.digest("hex").slice(0, 16);
}

export class Store {
  readonly entries: string;
  readonly clips: string;
  readonly locks: string;
  readonly tmp: string;
  constructor(readonly dir: string, readonly lockStaleMs = 15 * 60_000) {
    this.entries = join(dir, "entries");
    this.clips = join(dir, "clips");
    this.locks = join(dir, "locks");
    this.tmp = join(dir, "tmp");
  }

  async init(): Promise<this> {
    for (const d of [this.entries, this.clips, this.locks, this.tmp]) await mkdir(d, { recursive: true });
    return this;
  }

  async get(key: string): Promise<ClipEntry | null> {
    const file = join(this.entries, `${key}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(await readFile(file, "utf8")) as ClipEntry;
  }

  async put(entry: ClipEntry): Promise<void> {
    const file = join(this.entries, `${entry.key}.json`);
    const tmp = `${file}.${process.pid}-${++saves}.tmp`;
    await writeFile(tmp, JSON.stringify(entry, null, 2) + "\n");
    await rename(tmp, file);
  }

  async remove(key: string): Promise<void> {
    await unlink(join(this.entries, `${key}.json`)).catch(() => {});
  }

  async all(): Promise<ClipEntry[]> {
    if (!existsSync(this.entries)) return [];
    const files = (await readdir(this.entries)).filter((f) => f.endsWith(".json"));
    const out: ClipEntry[] = [];
    for (const f of files) out.push(JSON.parse(await readFile(join(this.entries, f), "utf8")) as ClipEntry);
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }

  /**
   * Takes the lock for one clip, across processes (an exclusive create). Returns false when
   * someone else holds it. A lock is taken over when the process that wrote it is gone (its pid
   * no longer exists on this machine, as after a crash) or when it is older than lockStaleMs.
   */
  async lock(key: string): Promise<boolean> {
    const file = join(this.locks, `${key}.lock`);
    const create = async () => {
      const fh = await open(file, "wx");
      try { await fh.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); }
      finally { await fh.close(); }
    };
    try {
      await create();
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Serialize stale-lock recovery too: a second reaper must not unlink the first's new lock.
      const recovery = `${file}.recovery`;
      const release = await recoveryGuard(recovery);
      if (!release) return false;
      try {
        const age = Date.now() - (await stat(file).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs;
        if (age < this.lockStaleMs && !(await holderIsDead(file))) return false;
        await unlink(file).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
        try { await create(); return true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
      } finally {
        await release();
      }
    }
  }

  async unlock(key: string): Promise<void> {
    await unlink(join(this.locks, `${key}.lock`)).catch(() => {});
  }
}
let saves = 0;

/** A directory cannot be removed while its unique owner file exists. Reapers remove only the
 * dead owner's exact file, so a delayed reaper cannot delete a replacement owner's guard.
 * The owner file is installed before the guard is published. An empty guard can only be a
 * partially released guard, so it is safe to replace. Live owners never expire mid-recovery. */
async function recoveryGuard(dir: string): Promise<(() => Promise<void>) | null> {
  const owner = `${process.pid}-${randomUUID()}`;
  const prepared = `${dir}.${owner}.tmp`;
  await mkdir(prepared);
  await writeFile(join(prepared, owner), "", { flag: "wx" });
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // Publish an already nonempty directory. rename cannot replace another nonempty guard.
        await rename(prepared, dir);
        acquired = true;
        return async () => {
          await unlink(join(dir, owner));
          await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err;
          });
        };
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      }
      const owners = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (!owners) continue;
      if (owners.length === 1 && /^\d+-[0-9a-f-]{36}$/.test(owners[0]!)) {
        if (!pidIsDead(Number(owners[0]!.split("-")[0]))) return null;
        await unlink(join(dir, owners[0]!)).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
      } else if (owners.length) {
        return null;
      }
      await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY") throw err;
      });
    }
    return null;
  } finally {
    if (!acquired) {
      await unlink(join(prepared, owner));
      await rmdir(prepared);
    }
  }
}

/** True when the lock file names a pid that no longer exists. Unreadable or pid-less files count as held. */
async function holderIsDead(file: string): Promise<boolean> {
  let pid: unknown;
  try {
    pid = (JSON.parse(await readFile(file, "utf8")) as { pid?: unknown }).pid;
  } catch {
    return false;
  }
  return pidIsDead(pid);
}

function pidIsDead(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** What a clip has cost or may have cost; failures that were not billed count 0. */
export function spentUsd(e: ClipEntry): number {
  if (e.state === "completed") return e.costUsd ?? e.estimatedCostUsd;
  if (e.state === "submitted") return e.estimatedCostUsd;
  return e.billing === "may_be_billed" ? e.estimatedCostUsd : 0;
}

export const round = (usd: number) => Math.round(usd * 10_000) / 10_000;

export function totalSpent(entries: ClipEntry[]): number {
  return round(entries.reduce((s, e) => s + spentUsd(e), 0));
}
