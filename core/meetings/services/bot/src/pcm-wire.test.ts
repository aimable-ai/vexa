/**
 * The page sends audio to Node as base64 16-bit samples. Transcription must receive exactly the bytes
 * it would get from the page's own float samples.
 * Drives the real page bundle (dist/browser-utils.global.js) and the bot's real transcription request.
 * Run: npx tsx src/pcm-wire.test.ts
 */
import { readFileSync } from 'node:fs';
import { pcmFromBase64 } from './capture-bridge.js';
import type { Invocation } from './config.js';
import { createTranscribe } from './pipeline.js';

let failed = 0;
const check = (name: string, cond: boolean): void => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}`);
  if (!cond) failed++;
};

(0, eval)(readFileSync(new URL('../dist/browser-utils.global.js', import.meta.url), 'utf8'));
const toWire: (pcm: Float32Array) => string = (globalThis as any).VexaBrowserUtils.pcmToBase64;
const transcribe = createTranscribe({ transcriptionServiceUrl: 'http://localhost', transcriptionModel: 'cohere-live', language: 'nl' } as Invocation);
/** The audio (WAV) in the request that goes out for these samples. */
async function sentAudio(pcm: Float32Array): Promise<Buffer> {
  let body = Buffer.alloc(0);
  globalThis.fetch = (async (_url: unknown, init: { body: Buffer }) => { body = init.body; return new Response('{"text":""}'); }) as typeof fetch;
  await transcribe(pcm);
  const start = body.indexOf('RIFF');
  return body.subarray(start, start + 44 + body.readUInt32LE(start + 40));
}
const same = async (pcm: Float32Array): Promise<boolean> => (await sentAudio(pcm)).equals(await sentAudio(pcmFromBase64(toWire(pcm))));

check('one normal block (4096 samples of noise)', await same(Float32Array.from({ length: 4096 }, () => Math.random() * 2 - 1)));
check('quiet audio', await same(Float32Array.from({ length: 4096 }, () => (Math.random() - 0.5) / 1000)));
check('every 16-bit value', await same(Float32Array.from({ length: 65536 }, (_, i) => (i - 32768) / (i < 32768 ? 0x8000 : 0x7fff))));
check('too loud, silent and empty audio', await same(Float32Array.from([1.5, -1.5, 1, -1, 0, -0])) && await same(new Float32Array(0)));
check('the number of samples stays the same', pcmFromBase64(toWire(new Float32Array(4097))).length === 4097);

console.log(failed ? `\n❌ ${failed} check(s) failed` : '\n✅ pcm-wire: all checks passed');
process.exit(failed ? 1 : 0);
