/**
 * ffmpeg helpers: pad a still to 16:9, turn a clip into a seamless loop, make a GIF
 * under a size limit, and pull frames out of a clip. They shell out to ffmpeg and
 * ffprobe, which must be on the PATH (brew install ffmpeg, apt install ffmpeg).
 *
 * Why loops need work: mischief has no last_frame, so a clip never ends on its first
 * frame. Two ways to close the loop:
 *   pingpong   the clip, then the clip reversed (motion goes out and comes back)
 *   crossfade  the last `fade` seconds dissolve into the first (motion keeps going one way)
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, statSync } from "node:fs";
import { extname } from "node:path";

export type LoopMode = "pingpong" | "crossfade";
export const LOOP_MODES: readonly LoopMode[] = ["pingpong", "crossfade"];

export function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export interface MediaInfo {
  width: number;
  height: number;
  /** Seconds; 0 for a still. */
  duration: number;
  /** Video frames counted by ffprobe; 1 for a still. */
  frames: number;
}

export function probe(file: string): MediaInfo {
  const out = execFileSync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-count_frames",
    "-show_entries", "stream=width,height,nb_read_frames:format=duration",
    "-of", "json", file,
  ]).toString();
  const parsed = JSON.parse(out) as { streams?: { width?: number; height?: number; nb_read_frames?: string }[]; format?: { duration?: string } };
  const s = parsed.streams?.[0];
  if (!s?.width || !s.height) throw new Error(`ffprobe found no picture in ${file}.`);
  return {
    width: s.width,
    height: s.height,
    duration: Number(parsed.format?.duration ?? 0) || 0,
    frames: Number(s.nb_read_frames ?? 1) || 1,
  };
}

/** True when the shape is within 1% of 16:9, so mischief will not crop it. */
export function is16x9(width: number, height: number): boolean {
  return Math.abs(width / height / (16 / 9) - 1) < 0.01;
}

/**
 * Writes a 16:9 PNG of the image. mischief center-crops any other shape, which can cut
 * off a title or a face, so a portrait or square image is placed whole on a blurred,
 * darkened copy of itself. A 16:9 image is only converted. Returns whether it padded.
 */
export function padTo16x9(input: string, output: string): { padded: boolean; width: number; height: number } {
  const { width, height } = probe(input);
  if (is16x9(width, height)) {
    if (extname(input).toLowerCase() === extname(output).toLowerCase()) copyFileSync(input, output);
    else ffmpeg(["-i", input, "-frames:v", "1", output]);
    return { padded: false, width, height };
  }
  // Canvas: the larger of the two sides decides, kept even for video encoders.
  const H = even(Math.max(height, Math.round((width * 9) / 16)));
  const W = even(Math.round((H * 16) / 9));
  const graph =
    `[0:v]split[bg][fg];` +
    `[bg]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=40:2,eq=brightness=-0.08[b];` +
    `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[f];` +
    `[b][f]overlay=(W-w)/2:(H-h)/2,format=rgb24`;
  ffmpeg(["-i", input, "-filter_complex", graph, "-frames:v", "1", output]);
  return { padded: true, width: W, height: H };
}

/** Writes a seamless looping MP4 (H.264, no audio) from a clip. */
export function makeLoop(input: string, output: string, mode: LoopMode = "pingpong", fade = 0.5): MediaInfo {
  const info = probe(input);
  let graph: string;
  if (mode === "pingpong") {
    // Drop the reversed copy's first and last frames: they repeat the turn-around frames,
    // which would show as a stall at each end of the loop.
    const n = info.frames;
    graph = n > 2
      ? `[0:v]split[a][b];[b]reverse,trim=start_frame=1:end_frame=${n - 1},setpts=PTS-STARTPTS[r];[a][r]concat=n=2:v=1:a=0,format=yuv420p[v]`
      : `[0:v]format=yuv420p[v]`;
  } else {
    if (!(fade > 0) || info.duration < fade * 3) throw new Error(`A ${fade} s crossfade needs a clip of at least ${fade * 3} s; this one is ${info.duration.toFixed(2)} s.`);
    // Start the loop `fade` seconds in, and dissolve the tail into the head, so the last
    // frame flows into the first one.
    const offset = (info.duration - 2 * fade).toFixed(3);
    graph =
      `[0:v]settb=AVTB,fps=16,split[m][h];` +
      `[m]trim=start=${fade},setpts=PTS-STARTPTS[main];` +
      `[h]trim=end=${fade},setpts=PTS-STARTPTS[head];` +
      `[main][head]xfade=transition=fade:duration=${fade}:offset=${offset},format=yuv420p[v]`;
  }
  ffmpeg(["-i", input, "-filter_complex", graph, "-map", "[v]", "-an", "-c:v", "libx264", "-crf", "20", "-preset", "medium", "-movflags", "+faststart", output]);
  return probe(output);
}

/**
 * Writes a looping GIF under maxBytes, trying smaller sizes and frame rates until one fits.
 * Returns the settings that fit, or throws when even the smallest is too big.
 */
export function makeGif(input: string, output: string, maxBytes = 5 * 1024 * 1024): { width: number; fps: number; bytes: number } {
  const steps = [
    { width: 640, fps: 12, colors: 128 },
    { width: 560, fps: 12, colors: 96 },
    { width: 480, fps: 10, colors: 96 },
    { width: 400, fps: 10, colors: 64 },
    { width: 320, fps: 8, colors: 64 },
  ];
  let last = 0;
  for (const s of steps) {
    ffmpeg(["-i", input, "-vf",
      `fps=${s.fps},scale=${s.width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${s.colors}:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle`,
      "-loop", "0", output]);
    last = statSync(output).size;
    if (last <= maxBytes) return { width: s.width, fps: s.fps, bytes: last };
  }
  throw new Error(`The GIF is still ${(last / 1e6).toFixed(1)} MB at 320 px wide; keep the MP4 and skip the GIF.`);
}

/** Saves one frame as an image: the poster for a video element. */
export function posterFrame(input: string, output: string, atSeconds = 0): void {
  ffmpeg(["-ss", String(atSeconds), "-i", input, "-frames:v", "1", output]);
}

/** Saves `count` frames spread evenly through a clip, as outDir-relative files. Returns their paths. */
export function extractFrames(input: string, outPattern: (i: number) => string, count = 4): string[] {
  const { duration } = probe(input);
  const files: string[] = [];
  for (let i = 0; i < count; i++) {
    // Evenly spaced, and never the very last instant, where a seek can land past the end.
    const at = count === 1 ? 0 : (duration * 0.95 * i) / (count - 1);
    const file = outPattern(i);
    ffmpeg(["-ss", at.toFixed(3), "-i", input, "-frames:v", "1", file]);
    files.push(file);
  }
  return files;
}

function ffmpeg(args: string[]): void {
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
}

const even = (n: number) => n + (n % 2);
