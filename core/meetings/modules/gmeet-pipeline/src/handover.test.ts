/**
 * Handover: a speaker's turn closes when someone else speaks after they have gone quiet, so their next
 * words open a new turn that starts after the reply. The capture keeps feeding a speaker's room tone
 * for 1.5 s after their last loud chunk, which hides a pause of up to 2.5 s from the silence gap.
 * Speech over speech (a backchannel while they talk, overlap with a short pause) keeps one turn.
 * Run: npm test (chained)  or  npx tsx src/handover.test.ts
 */
import { createGmeetPipeline, type TranscriptSink } from './index.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failed++;
};

const SPEECH = new Float32Array(4000).fill(0.1);       // 250 ms of speech
const ROOM_TONE = new Float32Array(4000).fill(0.001);  // 250 ms of the capture's hangover room tone

/** Feed a meeting frame by frame in time order: each channel's level per 250 ms step, or nothing. */
async function turnsOf(script: { ch: number; name: string; at: (t: number) => Float32Array | undefined }[], untilMs: number) {
  const transcribe = async () => ({ text: '', language: 'en', duration: 0, segments: [] });
  const sink: TranscriptSink = { segment: () => {}, draft: () => {}, finalize: () => {} };
  const pipe = createGmeetPipeline({ transcribe, sink });
  for (let t = 0; t < untilMs; t += 250) {
    for (const s of script) { const pcm = s.at(t); if (pcm) pipe.feedAudio(s.ch, s.name, pcm, t); }
  }
  await pipe.dispose();
  return pipe.speakerTurns().sort((a, b) => a.start - b.start);
}
const span = (from: number, to: number, pcm: Float32Array) => (t: number) => (t >= from && t < to ? pcm : undefined);
const either = (...parts: ((t: number) => Float32Array | undefined)[]) => (t: number) => parts.map((p) => p(t)).find(Boolean);

async function run() {
  console.log('a reply between two of Tom\'s sentences');
  // Tom talks 0–5 s, then only room tone (hangover); Alice says "Yes." at 5.75 s; Tom goes on at 7 s.
  const reply = await turnsOf([
    { ch: 0, name: 'Tom', at: either(span(0, 5000, SPEECH), span(5000, 6500, ROOM_TONE), span(7000, 10000, SPEECH)) },
    { ch: 1, name: 'Alice', at: span(5750, 6750, SPEECH) },
  ], 10000);
  check('three turns: Tom, Alice, Tom', reply.map((t) => t.speaker).join(',') === 'Tom,Alice,Tom', JSON.stringify(reply));
  check('Tom\'s first turn closes when Alice speaks after 1 s of his silence', reply[0]?.end === 5.75, JSON.stringify(reply));
  check('Tom\'s next words open a new turn after the reply, not his room tone', reply[2]?.start === 7, JSON.stringify(reply));

  console.log('a backchannel while Tom is still talking');
  const backchannel = await turnsOf([
    { ch: 0, name: 'Tom', at: span(0, 8000, SPEECH) },
    { ch: 1, name: 'Alice', at: span(3000, 3500, SPEECH) },
  ], 8000);
  check('Tom keeps one turn', backchannel.filter((t) => t.speaker === 'Tom').length === 1, JSON.stringify(backchannel));

  console.log('overlap while Tom pauses half a second mid-sentence');
  const overlap = await turnsOf([
    { ch: 0, name: 'Tom', at: either(span(0, 4000, SPEECH), span(4000, 4500, ROOM_TONE), span(4500, 8000, SPEECH)) },
    { ch: 1, name: 'Alice', at: span(3000, 6000, SPEECH) },
  ], 8000);
  check('Tom keeps one turn', overlap.filter((t) => t.speaker === 'Tom').length === 1, JSON.stringify(overlap));

  if (failed) { console.error(`\n❌ handover: ${failed} check(s) FAILED.`); process.exit(1); }
  console.log('\n✅ handover: a reply closes the quiet speaker\'s turn; speech over speech does not.');
}
run().catch((e) => { console.error(e); process.exit(1); });
