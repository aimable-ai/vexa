/**
 * Meeting video: ffmpeg grabs the shared screen and camera tiles off the Xvfb display (on Meet and
 * Teams without the top bar, buttons and chat) as fragmented H.264 MP4 on stdout; the bytes are
 * uploaded every few seconds as recording.v1 chunks with media_type "video", so meeting-api's
 * byte-concat master is one playable MP4 and a crash keeps every part.
 */
import { spawn } from 'child_process';
import type { Page } from '@vexa/remote-browser';
import { RecordingService } from '@vexa/recording';
import type { Invocation } from './config.js';
import { chatPanelLeft } from './meeting-chat.js';

const FLUSH_MS = 15_000;
const CHAT_OPEN_MS = 10_000;
/** Height of the top bar and the button bar on the meeting page (px). */
const BARS: Record<string, { top: number; bottom: number }> = {
  google_meet: { top: 56, bottom: 80 },
  teams: { top: 62, bottom: 0 },
};

// The bot's browser shows remote video at ~15 fps, so a faster grab only stores duplicate frames.
export function ffmpegVideoArgs(display: string, x: number, y: number, w: number, h: number, lateSeconds: number): string[] {
  return [
    '-nostdin', '-loglevel', 'error',
    '-f', 'x11grab', '-draw_mouse', '0', '-framerate', '15',
    '-video_size', `${w}x${h}`, '-grab_x', String(x), '-grab_y', String(y), '-i', display,
    // Audio already runs: hold the first picture for the time the video starts late.
    '-vf', `tpad=start_duration=${lateSeconds.toFixed(3)}:start_mode=clone`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '1500k', '-bufsize', '3000k',
    '-g', '60', '-pix_fmt', 'yuv420p', '-threads', '1', '-an',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1',
  ];
}

export async function startVideoRecording(page: Page, inv: Invocation, log: (m: string) => void, stopping: AbortSignal): Promise<() => Promise<void>> {
  const url = inv.recordingUploadUrl;
  if (!url) return async () => {};
  const startedAt = Date.now();
  const bars = BARS[inv.platform];
  const stopped = new Promise<null>((resolve) => stopping.addEventListener('abort', () => resolve(null)));
  const chatLeft = bars ? await Promise.race([chatPanelLeft(page, inv.platform, CHAT_OPEN_MS), stopped]) : null;
  if (stopping.aborted) return async () => {};
  // The page area on screen (the window sits at 0,0; browser UI is above the page). x264 needs even sizes.
  const r = await page.evaluate(() => {
    const w = globalThis as any;
    const border = (w.outerWidth - w.innerWidth) / 2;
    return { x: w.screenX + border, y: w.screenY + w.outerHeight - w.innerHeight - border, w: w.innerWidth, h: w.innerHeight };
  });
  if (bars) {
    r.y += bars.top;
    r.h -= bars.top + bars.bottom;
    r.w = chatLeft ?? r.w;
  }
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  const ff = spawn('ffmpeg', ffmpegVideoArgs(process.env.DISPLAY || ':99', r.x, r.y, even(r.w), even(r.h), (Date.now() - startedAt) / 1000), { stdio: ['ignore', 'pipe', 'pipe'] });
  ff.stderr.on('data', (d: Buffer) => log(`video: ffmpeg: ${d.toString().trim()}`));
  ff.on('error', (e) => log(`video: ffmpeg failed: ${String(e)}`));
  const exited = new Promise<void>((resolve) => ff.on('close', () => resolve()));
  log(`video: recording ${even(r.w)}x${even(r.h)} at ${r.x},${r.y}`);

  const svc = new RecordingService(inv.meeting_id ?? 0, inv.connectionId ?? '');
  let pending: Buffer[] = [];
  let seq = 0;
  let queue: Promise<void> = Promise.resolve();
  ff.stdout.on('data', (d: Buffer) => { pending.push(d); });
  // Parts must stay contiguous: a failed part's bytes go out again with the next flush, same seq.
  const flush = (isFinal: boolean): void => {
    queue = queue.then(async () => {
      if (!pending.length && !isFinal) return;
      const bytes = Buffer.concat(pending);
      pending = [];
      try {
        await svc.uploadChunk(url, inv.internalSecret ?? '', bytes, seq, isFinal, 'mp4', 'video');
        seq++;
      } catch (e) {
        pending.unshift(bytes);
        log(`video: chunk ${seq} upload failed — retrying with the next one: ${String(e)}`);
      }
    });
  };
  const timer = setInterval(() => flush(false), FLUSH_MS);

  return async () => {
    clearInterval(timer);
    ff.kill('SIGINT');
    const kill = setTimeout(() => ff.kill('SIGKILL'), 3_000);
    await exited;
    clearTimeout(kill);
    flush(true);
    await queue;
  };
}
