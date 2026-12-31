/**
 * Meeting video: ffmpeg grabs the meeting page area of the Xvfb display (on Meet and Teams with the
 * bars, buttons and popups hidden) as fragmented H.264 MP4 on stdout; the bytes are uploaded every
 * few seconds as recording.v1 chunks with media_type "video", so meeting-api's byte-concat master
 * is one playable MP4 and a crash keeps every part.
 */
import { spawn } from 'child_process';
import type { Page } from '@vexa/remote-browser';
import { RecordingService } from '@vexa/recording';
import type { Invocation } from './config.js';

const FLUSH_MS = 15_000;

/** The part of the page that holds the shared screen and the camera tiles. */
const STAGE: Record<string, string> = {
  google_meet: 'main',
  teams: '[data-tid="modern-stage-wrapper"]',
};
/** Makes everything beside the stage invisible; it keeps its place, so the bot can still click it. */
const showOnly = (stage: string): string => `:has(${stage}) > :not(${stage}):not(:has(${stage})) { opacity: 0 !important }`;

/**
 * Meet's own "Sidebar" layout: the shared screen (or the speaker) large, small camera tiles beside it.
 * Not Spotlight: that shows no tiles, and the speaker names come from the tiles.
 */
async function useMeetSidebar(page: Page): Promise<void> {
  // A click from inside the page also works when a popup covers the button.
  const press = async (selector: string): Promise<void> => {
    const el = page.locator(selector).first();
    await el.waitFor({ state: 'visible', timeout: 5_000 });
    await el.evaluate((e: any) => e.click());
  };
  await press('button[aria-label="More options"]:not(main *)');
  await press('[role="menuitem"]:has-text("Adjust view")');
  await press('[role="dialog"] label:has-text("Sidebar")');
  await press('[role="dialog"] button[aria-label="Close"]');
}

// The bot's browser shows remote video at ~15 fps, so a faster grab only stores duplicate frames.
export function ffmpegVideoArgs(display: string, x: number, y: number, w: number, h: number): string[] {
  return [
    '-nostdin', '-loglevel', 'error',
    '-f', 'x11grab', '-draw_mouse', '0', '-framerate', '15',
    '-video_size', `${w}x${h}`, '-grab_x', String(x), '-grab_y', String(y), '-i', display,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '1500k', '-bufsize', '3000k',
    '-g', '60', '-pix_fmt', 'yuv420p', '-threads', '1', '-an',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1',
  ];
}

export async function startVideoRecording(page: Page, inv: Invocation, log: (m: string) => void): Promise<() => Promise<void>> {
  const url = inv.recordingUploadUrl;
  if (!url) return async () => {};
  if (inv.platform === 'google_meet') {
    await useMeetSidebar(page).then(() => log('video: sidebar layout on'), async (e) => {
      log(`video: could not set the sidebar layout, recording Meet's own: ${String(e)}`);
      await page.keyboard.press('Escape').catch(() => {});
    });
  }
  const stage = STAGE[inv.platform];
  if (stage) await page.addStyleTag({ content: showOnly(stage) }).catch((e) => log(`video: could not hide the buttons: ${String(e)}`));
  // The page area on screen (the window sits at 0,0; browser UI is above the page). x264 needs even sizes.
  const r = await page.evaluate(() => {
    const w = globalThis as any;
    const border = (w.outerWidth - w.innerWidth) / 2;
    return { x: w.screenX + border, y: w.screenY + w.outerHeight - w.innerHeight - border, w: w.innerWidth, h: w.innerHeight };
  });
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  const ff = spawn('ffmpeg', ffmpegVideoArgs(process.env.DISPLAY || ':99', r.x, r.y, even(r.w), even(r.h)), { stdio: ['ignore', 'pipe', 'pipe'] });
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
