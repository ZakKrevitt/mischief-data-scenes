# mischief-data-scenes

A city photo whose motion follows the live weather. The server reads the current weather from [Open-Meteo](https://open-meteo.com) (free, no key), picks one of 14 buckets (clear, cloudy, rain, storm, fog, snow or windy, by day or night), and shows that bucket's loop, made once with [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1) and served to every visitor after that.

![The sample square in its rain-by-day loop](media/bergen-rain-day.gif)

The sample square (`samples/square.png`) in its rain-by-day loop: one 3 s 480p clip for $0.015, played as a 6 s ping-pong. The page itself makes 5 s clips.

A city costs at most 14 clips, ever: $0.35 at 5 s and 480p. A page view never waits on a generation or pays for one.

## Copy for AI

```text
Build a weather-driven scene in this project using tbc/mischief-1 on OpenRouter: a city photo
whose motion follows the current weather there (rain streaks and wet reflections, drifting
fog, wind in the trees, bright still sun, snow), shown as a looping clip on the page.
Use https://github.com/ZakKrevitt/mischief-data-scenes as the reference implementation,
especially src/mischief.ts (copy it in as-is), src/app/generate.ts, src/app/store.ts and AGENTS.md.
Data: read the weather from Open-Meteo (no key needed) on the server. Map it to a small fixed
set of buckets (clear, cloudy, rain, storm, fog, snow, windy) times day or night, and keep one
prompt per bucket in a config file the user can edit.
Cost control is the whole design: generate a clip only once per city and bucket, cache it
(file or blob storage, keyed by a hash of image, prompt and settings), and serve the cached
loop to every visitor. A page view never waits on or pays for a generation: a cache miss enqueues
one job (with a lock, so two requests cannot pay twice), or a cron job fills the buckets ahead.
Show the still until the clip is ready. Save each job id before polling, and resume it after
a crash instead of submitting again.
Make each clip 5 s at 480p and loop it by ping-pong or a 0.5 s crossfade (mischief has no
last_frame). Pad the photo to 16:9 first if needed (mischief center-crops other shapes).
mischief limits: image to video only, every clip needs a start image AND a prompt. 16:9 only,
3 or 5 s, 480p (832x480) or 720p (1280x720), 16 fps, no audio, seed not repeatable.
The API is async: POST /api/v1/videos, poll the polling_url until completed, then download
/api/v1/videos/{id}/content?index=0 within 24 hours and store your own copy. Read the key from
OPENROUTER_API_KEY in .env, server side only. Log the cost and wall time of every clip and show
the total spent so far on an admin page. Never retry a submit automatically: each submit is a
paid generation.
```

## Quickstart

Needs Node 20.12 or newer and ffmpeg.

```bash
git clone https://github.com/ZakKrevitt/mischief-data-scenes && cd mischief-data-scenes
npm install
cp .env.example .env                    # then paste your key from openrouter.ai/settings/keys
npm run weather                         # the bucket right now (free)
npm run serve                           # http://localhost:4180, admin at /admin
```

`samples/square.png` is committed, so no image call is needed. `npm run make-still -- samples/<name>` makes a new photo from `samples/<name>.still.txt` (one image call, about $0.14) and skips a file that exists.

The first visit shows the photo and queues the loop for the current weather. About 20 to 40 seconds later the page swaps in the loop by itself. Every later visit in that weather gets the cached loop.

## How it works

1. A visit asks `/api/scene?city=bergen`. The server reads the weather (cached for 10 minutes per city) and maps it to a bucket, such as `rain-night`.
2. The bucket's prompt is the weather line plus the time-of-day line from `scenes.config.json`. The clip's key is a hash of the photo bytes, that prompt, and the duration, resolution and loop mode.
3. A finished clip is served from `cache/clips/`. A missing one is added to the queue (once) and the page shows the photo and checks back every 15 seconds.
4. The queue makes one clip at a time: a lock file per clip, pad the photo to 16:9 if needed, submit, save the job id, poll, download, ping-pong loop, poster frame.

## Configure

`scenes.config.json`:

```json
{
  "cities": [
    { "id": "bergen", "name": "Pastel square, Bergen weather", "lat": 60.39, "lon": 5.32, "image": "samples/square.png" },
    { "id": "home", "name": "Home", "lat": 51.5, "lon": -0.12, "image": { "day": "photos/home-day.jpg", "night": "photos/home-night.jpg" } }
  ],
  "weather": { "rain": "The camera stays still. Light rain falls, ...", "...": "one line for each of the 7 weather buckets" },
  "time": { "day": "", "night": "Night is falling: the sky darkens to deep blue, the windows glow warm yellow." },
  "duration": 5,
  "resolution": "480p",
  "loop": "pingpong",
  "windyKmh": 35
}
```

Edit any prompt freely: it changes the key, so only that bucket is made again, once per city. Weather codes map like this: 0 and 1 clear; 2 and 3 cloudy; 45 and 48 fog; drizzle, rain and showers rain; snow and snow showers snow; 95 and up storm. Wind at or above `windyKmh` turns a clear or cloudy sky into windy.

## Commands

| Command | What it does | Costs |
| --- | --- | --- |
| `npm run serve` | The page on http://localhost:4180 and the admin page at `/admin`. A miss queues one clip | $0.025 per new clip |
| `npm run weather` | Each city's weather and bucket right now | nothing |
| `npm run fill` | Makes the clip for each city's current bucket. Run it from cron to fill ahead | $0.025 per new clip |
| `npm run fill -- --all` | All 14 buckets for every city | $0.35 per city |
| `npm run fill -- --city bergen --bucket fog-night` | Chosen buckets | same |
| `npm run fill -- --all --dry-run` | What is missing and what it would cost; sends nothing | nothing |
| `npm run fill -- --retry-failed` | Tries failed clips again | each retry is a new clip |
| `npm run status` | Every clip with its cost, buckets ready per city, and the total | nothing |
| `npm run make-still -- samples/<name>` | Makes a 16:9 photo from `samples/<name>.still.txt` | about $0.14 |

| Environment | Default | What it does |
| --- | --- | --- |
| `PORT`, `HOST` | `4180`, `127.0.0.1` | Where the server listens. Set `HOST=0.0.0.0` to put it on a network |
| `GENERATE_ON_MISS` | on | `0`: page views never queue a clip; only `npm run fill` makes them |
| `ADMIN_TOKEN` | none | Set it when the server is on a network: `/admin?token=...`. Without it, admin only answers on localhost |
| `SCENES_CACHE_DIR` | `cache` | Where clips and their records live |

## The admin page

`/admin` lists every clip with its weather, state, cost (reported, or the price table when OpenRouter did not report one), wall time and a link to the loop, how many of the 14 buckets each city has, and the total spent so far. Failures show their error and whether they may have been charged.

## How it never pays twice

- One record file per clip under `cache/entries/`, written before polling starts. The server and a `fill` can run at the same time.
- A lock file per clip (an exclusive create). A second request, tab or process for the same clip gets "busy" instead of a second submit. A lock is taken over at once when the process that wrote it is gone (a crash or kill), so the next server start resumes the saved job, and after 15 minutes in any case.
- A clip left submitted by a crash is resumed by its job id when the server starts or the next fill runs. A clip that downloaded but failed in ffmpeg is finished from the saved file.
- A failed clip is not retried on its own. A bad key, no credits or a rate limit is not recorded against the clip, so it is tried again once the account is fixed.
- The queue stops at a bad key, no credits or an outage (`createBatchGuard`). `fill` runs at most 3 clips at once.

## Deploying

`cache/` is git ignored. On a server with a disk, keep it on the disk. On a platform without one, put `cache/clips` on blob storage: `src/app/store.ts` is the only file that touches it. Fill the buckets ahead with `npm run fill -- --all` (or from cron) and serve with `GENERATE_ON_MISS=0` if you never want a page view to start a clip. The key stays on the server: the page only ever sees still and clip URLs.

## What to expect

- A clip takes about 16 to 27 s at OpenRouter, plus a few seconds of ffmpeg.
- A video model adds weather convincingly only when it is subtle, and only when the photo has sky, trees or water to move. Keep the prompts small and the camera still.
- With one photo, night clips start from a daytime frame, so the night line asks for dusk to fall, and the ping-pong loop brings the light back. For real night scenes, give the city a night photo: `"image": { "day": ..., "night": ... }`.
- mischief's seed does not repeat a clip. The cache keeps the clip you got.

## Layout

```text
src/mischief.ts          the shared client, copied unchanged from mischief-template
src/app/weather.ts       Open-Meteo, WMO codes to buckets, a 10 minute cache
src/app/config.ts        scenes.config.json: cities, photos, one prompt per bucket
src/app/store.ts         cache/: one record per clip, lock files, the loops
src/app/generate.ts      one clip, at most once: lock, pad, submit, save job id, finish, resume
src/app/queue.ts         page-view misses, one clip at a time, stops on a bad key or outage
src/app/scene.ts         what the page shows for a city right now
src/app/server.ts        the routes; page.html is the scene, admin.html the spend page
src/app/media.ts         ffmpeg: pad to 16:9, ping-pong and crossfade loops, GIF, poster
src/app/cli.ts           serve, weather, fill, status
scripts/make-still.ts    a 16:9 photo from a text prompt
scripts/test-run.ts      the demo: one 3 s rain clip of the sample square
samples/                 the sample prompts and how the photo was made
AGENTS.md                API facts and rules for coding agents
DESIGN.md                the page's look
PROMPT.md                the Copy for AI prompt
```

## Keys

The key lives only in `.env`, which git ignores, and is only used on the server. `npm install` turns on a pre-push hook that refuses to push anything that looks like a key, in the files or in history. Run it by hand with `npm run check-keys`.

## License

MIT
