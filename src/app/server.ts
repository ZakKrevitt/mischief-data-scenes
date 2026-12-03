/**
 * The server: the scene page, its JSON, the clips, and an admin page with every clip's cost.
 *
 *   npm run serve               http://localhost:4180
 *   HOST=0.0.0.0 PORT=8080 ADMIN_TOKEN=... npm run serve     to put it on a network
 *   GENERATE_ON_MISS=0 npm run serve                         page views never queue clips; fill them with npm run fill
 *
 * Routes:
 *   GET /                 the scene page (?city=<id>)
 *   GET /api/scene?city=  the current bucket, still and loop for one city
 *   GET /api/cities       the cities in the config
 *   GET /stills/<city>/<day|night>   the city's photo
 *   GET /clips/<file>     a finished loop or poster
 *   GET /admin            every clip with cost and wall time, and the total (localhost, or ?token=ADMIN_TOKEN)
 *   GET /api/admin        the same as JSON
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cityById, imageFor } from "./config.ts";
import type { GenerateContext } from "./generate.ts";
import type { Queue } from "./queue.ts";
import { sceneFor, type WeatherFn } from "./scene.ts";
import { spentUsd, totalSpent } from "./store.ts";
import { ALL_BUCKETS, describe, type Bucket } from "./weather.ts";

const PAGE = fileURLToPath(new URL("./page.html", import.meta.url));
const ADMIN = fileURLToPath(new URL("./admin.html", import.meta.url));
const TYPES: Record<string, string> = { ".mp4": "video/mp4", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

export interface ServerOptions {
  ctx: GenerateContext;
  queue: Queue | null;
  weather: WeatherFn;
  generateOnMiss: boolean;
  adminToken?: string;
}

export function handler(o: ServerOptions) {
  const { ctx } = o;
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "Only GET." });
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (path === "/") return send(res, 200, await readFile(PAGE), "text/html; charset=utf-8");
      if (path === "/api/cities") return json(res, 200, ctx.config.cities.map((c) => ({ id: c.id, name: c.name })));
      if (path === "/api/scene") {
        const id = url.searchParams.get("city") ?? ctx.config.cities[0]!.id;
        return json(res, 200, await sceneFor(ctx, o.queue, o.weather, id, o.generateOnMiss));
      }
      const still = path.match(/^\/stills\/([a-z0-9-]+)\/(day|night)$/);
      if (still) {
        const city = cityById(ctx.config, still[1]!);
        const file = resolve(ctx.root, imageFor(city, `clear-${still[2]}` as Bucket));
        return sendFile(req, res, file, 3600);
      }
      const clip = path.match(/^\/clips\/([A-Za-z0-9._-]+)$/);
      if (clip) {
        // Only names the store wrote: no slashes, so nothing outside the clips folder.
        const file = join(ctx.store.clips, basename(clip[1]!));
        return sendFile(req, res, file, 86_400);
      }
      if (path === "/admin" || path === "/api/admin") {
        if (!adminAllowed(req, url, o.adminToken)) return json(res, 403, { error: "Admin is only on localhost, or with ?token= set to ADMIN_TOKEN." });
        if (path === "/admin") return send(res, 200, await readFile(ADMIN), "text/html; charset=utf-8");
        return json(res, 200, await adminData(o));
      }
      json(res, 404, { error: "Not found" });
    } catch (err) {
      json(res, 400, { error: (err as Error).message });
    }
  };
}

export async function adminData(o: ServerOptions) {
  const entries = await o.ctx.store.all();
  const cities = o.ctx.config.cities.map((c) => ({ id: c.id, name: c.name }));
  return {
    totalUsd: totalSpent(entries),
    clips: entries.map((e) => ({
      city: e.city,
      bucket: e.bucket,
      label: describe(e.bucket),
      state: e.state,
      costUsd: e.costUsd ?? null,
      spentUsd: spentUsd(e),
      estimated: e.state !== "completed" || e.costUsd === null || e.costUsd === undefined,
      wallTimeS: e.wallTimeS ?? null,
      at: e.at,
      error: e.error ?? null,
      billing: e.billing ?? null,
      clip: e.mp4 ? `/clips/${e.mp4}` : null,
      prompt: e.prompt,
    })),
    coverage: cities.map((c) => ({ ...c, ready: new Set(entries.filter((e) => e.city === c.id && e.state === "completed").map((e) => e.bucket)).size, of: ALL_BUCKETS.length })),
    queue: { size: o.queue?.size ?? 0, stopped: o.queue?.stoppedReason ?? null },
    generateOnMiss: o.generateOnMiss,
  };
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

function adminAllowed(req: IncomingMessage, url: URL, token?: string): boolean {
  if (token) {
    const given = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer\s+/i, "");
    return given === token;
  }
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  const remote = req.socket.remoteAddress ?? "";
  return LOCAL.has(host) && (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1");
}

/** Range requests, so browsers can loop and seek the video. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string, maxAge: number) {
  if (!existsSync(file) || !statSync(file).isFile()) return json(res, 404, { error: "Not found" });
  const size = statSync(file).size;
  const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
  const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": `public, max-age=${maxAge}` };
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    if (req.method === "HEAD") return res.end();
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, "Content-Length": size });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}

const send = (res: ServerResponse, status: number, body: string | Buffer, type: string) => {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
};
const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON.stringify(body), "application/json");
