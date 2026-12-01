# Copy for AI

Paste this into your coding agent.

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
