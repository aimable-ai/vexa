/**
 * A turn's audio is published once. The capture keeps ~1.5 s of room tone after every utterance, so
 * the decode that confirms a whole-text window (the text held while the window grew) ends in audio
 * Whisper already read. Its last segment often ends before the window does; that rest must not be
 * decoded again, or the turn's last words ("Thanks, James.") or a stock phrase over the room tone
 * ("We'll see you next time.") go out as a second row inside the first one's time range.
 *
 *   tsx src/turn-tail-once.test.ts
 */
import { SpeakerStreamManager } from './speaker-streams.js';

let now = 0;
Date.now = () => now;
(globalThis as any).setInterval = () => ({ unref() {} });   // submissions are driven by hand below
(globalThis as any).clearInterval = () => {};

const SR = 16000;
const KEY = 'ch-0:1';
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
  const mgr = new SpeakerStreamManager();
  const submitted: number[] = [];
  const confirmed: { text: string; start: number; end: number }[] = [];
  mgr.onSegmentReady = (_id, _name, audio) => { submitted.push(audio.length / SR); };
  mgr.onSegmentConfirmed = (_id, _name, text, start, end) => { confirmed.push({ text, start, end }); };
  mgr.addSpeaker(KEY, 'Ludger');
  const feed = (sec: number, level: number) => {
    for (let i = 0; i < sec * 4; i++) { now += 250; mgr.feedAudio(KEY, new Float32Array(SR / 4).fill(level), now); }
  };
  const speak = (sec: number) => feed(sec, 0.1);
  const roomTone = (sec: number) => feed(sec, 0.01);   // above the silence gate, below the capture's loud gate
  const submit = () => (mgr as any).trySubmit(KEY) as Promise<void>;
  return { mgr, submitted, confirmed, speak, roomTone, submit };
}

/** Speech, then the capture's room-tone hangover: the second decode reads the same text → confirmed. */
async function confirmOverRoomTone(s: ReturnType<typeof setup>) {
  s.speak(3);
  await s.submit();
  s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
  s.roomTone(2);
  await s.submit();
  s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
}

async function main() {
  console.log('turn closes after its text was confirmed over the trailing room tone');
  {
    const s = setup();
    await confirmOverRoomTone(s);
    check('the text is confirmed once', s.confirmed.map((c) => c.text).join(' | ') === TEXT, s.confirmed);
    await s.mgr.flushSpeaker(KEY, true);
    check('the closed turn sends no audio to Whisper again', s.submitted.length === 2, s.submitted);
    // If it did, Whisper reads the rest as the last words again:
    if (s.submitted.length === 3) s.mgr.handleTranscriptionResult(KEY, 'Thanks, James.', 1, [{ start: 0, end: 1, text: 'Thanks, James.' }]);
    check('no second row repeats the turn\'s last words', s.confirmed.length === 1, s.confirmed);
  }

  console.log('turn closes while a draft is in flight after a confirmation');
  {
    const s = setup();
    await confirmOverRoomTone(s);
    s.speak(2.5);       // the speaker goes on
    await s.submit();   // in flight while the turn closes
    await s.mgr.flushSpeaker(KEY, true);
    s.mgr.handleTranscriptionResult(KEY, 'and one more thing', 2.5, [{ start: 0, end: 2.5, text: 'and one more thing' }]);
    const final = s.submitted.at(-1) ?? 0;
    check('the final resubmit holds only the audio after the confirmed window', s.submitted.length === 4 && Math.abs(final - 2.5) < 0.01, s.submitted);
    s.mgr.handleTranscriptionResult(KEY, 'And one more thing.', final, [{ start: 0, end: final, text: 'And one more thing.' }]);
    const [first, second] = s.confirmed;
    check('the final row starts where the confirmed row ends', !!second && second.start >= first.end, s.confirmed);
  }

  console.log('the speaker goes on after a confirmation');
  {
    const s = setup();
    await confirmOverRoomTone(s);
    s.speak(2);
    await s.submit();
    check('the next window is only the new audio', s.submitted.length === 3 && Math.abs((s.submitted.at(-1) ?? 0) - 2) < 0.01, s.submitted);
  }

  console.log('a word cut at the end of a confirmed window is kept for the next');
  {
    const s = setup();
    s.speak(3);
    await s.submit();
    s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
    s.roomTone(1.75);
    s.speak(0.25);      // "To-" starts right at the window boundary
    await s.submit();
    s.mgr.handleTranscriptionResult(KEY, TEXT, 2.2, SEGS);
    s.speak(2);         // "-morrow." completes the cut-off word
    await s.submit();
    const nextLen = s.submitted.at(-1) ?? 0;
    check('keeps the cut-off 0.25 s speech without re-decoding finished words', Math.abs(nextLen - 2.25) < 0.05, s.submitted);
  }

  console.log('word-prefix confirmations keep the unconfirmed rest');
  {
    const s = setup();
    s.speak(3);
    await s.submit();
    s.mgr.handleTranscriptionResult(KEY, 'one two three', 3, [{ start: 0, end: 1, text: 'one two' }, { start: 1, end: 3, text: 'three' }]);
    s.speak(1);
    await s.submit();
    s.mgr.handleTranscriptionResult(KEY, 'one two three four', 4, [{ start: 0, end: 1, text: 'one two' }, { start: 1, end: 4, text: 'three four' }]);
    check('the confirmed prefix is published', s.confirmed.map((c) => c.text).join(' | ') === 'one two', s.confirmed);
    s.speak(1);
    await s.submit();
    check('the next window starts at the confirmed segment\'s end', Math.abs((s.submitted.at(-1) ?? 0) - 4) < 0.01, s.submitted);
  }

  if (failures) { console.error(`\n❌ ${failures} check(s) failed`); process.exit(1); }
  console.log('\n✅ a turn\'s audio is published once');
}
main().catch((e) => { console.error(e); process.exit(1); });
