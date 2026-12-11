/**
 * A turn's audio is published once (Teams lane, the shared GMeet-compatible window). The decode that
 * confirms a whole-text window (the text held while the window grew) ends in audio Whisper already
 * read: its last segment often ends before the window does. That rest must not be decoded again, or
 * the turn's last words ("Thanks, James.") go out as a second row inside the first one's time range.
 *
 *   tsx src/turn-tail-once.test.ts
 */
import { GmeetCompatibleBuffer } from './gmeet-compatible-buffer.js';

let now = 0;
const SR = 16000;
const KEY = 'csrc-1';
let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`  ${ok ? '✅' : '❌'} ${label}${ok || detail === undefined ? '' : `  — ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};

const TEXT = "Noted, I'll send a draft on the 8th. Thanks, James.";
// Whisper's own reading of the window: the last segment ends at 2.2 s, the words run to ~2.9 s.
const SEGS = [
  { start: 0, end: 1.6, text: "Noted, I'll send a draft on the 8th." },
  { start: 1.6, end: 2.2, text: 'Thanks, James.' },
];

function setup() {
  const mgr = new GmeetCompatibleBuffer({ scheduleSubmissions: false, now: () => now });
  const submitted: number[] = [];
  const confirmed: string[] = [];
  mgr.onSegmentReady = (_id, _name, audio) => { submitted.push(audio.length / SR); };
  mgr.onSegmentConfirmed = (_id, _name, text) => { confirmed.push(text); };
  mgr.addSpeaker(KEY, 'Ludger');
  const feed = (sec: number, level: number) => {
    for (let i = 0; i < sec * 4; i++) { now += 250; mgr.feedAudio(KEY, new Float32Array(SR / 4).fill(level), now); }
  };
  return { mgr, submitted, confirmed, speak: (s: number) => feed(s, 0.1), roomTone: (s: number) => feed(s, 0.01) };
}

async function main() {
  console.log('turn closes after its text was confirmed over the trailing room tone');
  {
    const s = setup();
    s.speak(3);
    await s.mgr.requestTranscription(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
    s.roomTone(2);
    await s.mgr.requestTranscription(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
    check('the text is confirmed once', s.confirmed.join(' | ') === TEXT, s.confirmed);
    await s.mgr.flushSpeaker(KEY, true);
    check('the closed turn sends no audio to Whisper again', s.submitted.length === 2, s.submitted);
    if (s.submitted.length === 3) s.mgr.handleTranscriptionResult(KEY, 'Thanks, James.', 1, [{ start: 0, end: 1, text: 'Thanks, James.' }]);
    check('no second row repeats the turn\'s last words', s.confirmed.length === 1, s.confirmed);
  }

  console.log('word-prefix confirmations keep the unconfirmed rest');
  {
    const s = setup();
    s.speak(3);
    await s.mgr.requestTranscription(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, 'one two three', 3, [{ start: 0, end: 1, text: 'one two' }, { start: 1, end: 3, text: 'three' }]);
    s.speak(1);
    await s.mgr.requestTranscription(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, 'one two three four', 4, [{ start: 0, end: 1, text: 'one two' }, { start: 1, end: 4, text: 'three four' }]);
    check('the confirmed prefix is published', s.confirmed.join(' | ') === 'one two', s.confirmed);
    s.speak(1);
    await s.mgr.requestTranscription(KEY, true);
    check('the next window starts at the confirmed segment\'s end', Math.abs((s.submitted.at(-1) ?? 0) - 4) < 0.01, s.submitted);
  }

  console.log('a cut-off word at the window tail is kept for the next decode');
  {
    const s = setup();
    s.speak(3);
    await s.mgr.requestTranscription(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
    s.roomTone(0.5);
    s.speak(0.5); // new speech at window boundary
    await s.mgr.requestTranscription(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
    check('first sentence confirmed once', s.confirmed.join(' | ') === TEXT, s.confirmed);
    s.speak(1.5);
    await s.mgr.requestTranscription(KEY, true);
    check('the cut-off tail speech is carried into the next window', (s.submitted.at(-1) ?? 0) >= 1.9, s.submitted);
  }

  if (failures) { console.error(`\n❌ ${failures} check(s) failed`); process.exit(1); }
  console.log('\n✅ a turn\'s audio is published once');
}
main().catch((e) => { console.error(e); process.exit(1); });
