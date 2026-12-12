/**
 * A short reply is its own turn and reaches the live transcript. "Yeah." or "Thank you." said between
 * other people's turns is a whole channel-turn of under a second of speech plus the capture's room-tone
 * hangover. Its final decode reads as exactly the short words the phrase list drops as silence junk;
 * as a whole turn the capture heard as loud, it is published. Remnants of longer turns, long turns
 * that decode to a stock phrase, and longer stock phrases stay filtered.
 *
 *   tsx src/short-reply.test.ts
 */
import { SpeakerStreamManager } from './speaker-streams.js';

let now = 0;
Date.now = () => now;
(globalThis as any).setInterval = () => ({ unref() {} });   // submissions are driven by hand below
(globalThis as any).clearInterval = () => {};

const SR = 16000;
const KEY = 'ch-1:4';
let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`  ${ok ? '✅' : '❌'} ${label}${ok || detail === undefined ? '' : `  — ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};
const one = (text: string, end: number) => [{ start: 0, end, text }];

function setup() {
  const mgr = new SpeakerStreamManager();
  const submitted: number[] = [];
  const confirmed: string[] = [];
  mgr.onSegmentReady = (_id, _name, audio) => { submitted.push(audio.length / SR); };
  mgr.onSegmentConfirmed = (_id, _name, text) => { confirmed.push(text); };
  mgr.addSpeaker(KEY, 'Bart Evers');
  const feed = (sec: number, level: number) => {
    for (let i = 0; i < sec * 4; i++) { now += 250; mgr.feedAudio(KEY, new Float32Array(SR / 4).fill(level), now); }
  };
  const speak = (sec: number) => feed(sec, 0.1);
  const roomTone = (sec: number) => feed(sec, 0.01);
  const submit = () => (mgr as any).trySubmit(KEY) as Promise<void>;
  /** Close the turn and answer its final decode. */
  const close = async (text: string) => {
    await mgr.flushSpeaker(KEY, true);
    const sec = submitted.at(-1) ?? 0;
    mgr.handleTranscriptionResult(KEY, text, sec, one(text, sec));
  };
  return { mgr, submitted, confirmed, speak, roomTone, submit, close };
}

async function main() {
  console.log('a one-word reply closed before any draft');
  for (const word of ['Yeah.', 'Yes.', 'No.', 'Okay.']) {
    const s = setup();
    s.speak(0.75);
    s.roomTone(1.5);
    await s.close(word);
    check(`"${word}" is published`, s.confirmed.join(' | ') === word, s.confirmed);
  }

  console.log('a two-word reply on the phrase list');
  {
    const s = setup();
    s.speak(1);
    s.roomTone(1.5);
    await s.close('Thank you.');
    check('"Thank you." is published', s.confirmed.join(' | ') === 'Thank you.', s.confirmed);
  }

  console.log('a reply whose draft is in flight when the turn closes');
  {
    const s = setup();
    s.speak(0.75);
    s.roomTone(1.5);
    await s.submit();   // ≥ 2 s buffered: a draft goes out
    s.mgr.handleTranscriptionResult(KEY, 'Yeah.', 2.25, one('Yeah.', 0.75));
    check('the draft decode is not published on its own', s.confirmed.length === 0, s.confirmed);
    await s.submit();   // the next draft is in flight while the turn closes
    await s.close('Yeah.');                                                 // answers the in-flight draft → resubmit
    s.mgr.handleTranscriptionResult(KEY, 'Yeah.', 2.25, one('Yeah.', 0.75)); // answers the final resubmit
    check('"Yeah." is published once', s.confirmed.join(' | ') === 'Yeah.', s.confirmed);
  }

  console.log('what stays filtered');
  {
    const s = setup();
    s.speak(0.75);
    s.roomTone(1.5);
    await s.close('Thank you very much.');
    check('a longer stock phrase on a short turn', s.confirmed.length === 0, s.confirmed);
  }
  {
    const s = setup();
    s.speak(0.3);
    s.roomTone(1.5);
    await s.close('Dank u wel.');
    check('"Dank u wel." on a short turn', s.confirmed.length === 0, s.confirmed);
  }
  {
    const s = setup();
    s.speak(0.5);       // a cough at speech level, read as a phrase-list word that is no reply
    s.roomTone(1.5);
    await s.close('ご視聴ありがとうございました');
    check('a phrase-list word that is no short reply', s.confirmed.length === 0, s.confirmed);
  }
  {
    const s = setup();
    s.roomTone(2.25);   // a click or breath opened the turn: above the silence gate, no speech level
    await s.close('Yeah.');
    check('"Yeah." on a short turn without speech-level audio', s.confirmed.length === 0, s.confirmed);
  }
  {
    const s = setup();
    s.roomTone(6);
    s.speak(0.5);
    s.roomTone(1.5);
    await s.close('Thank you.');
    check('a long turn whose whole decode is a stock phrase', s.confirmed.length === 0, s.confirmed);
  }
  {
    const s = setup();
    s.speak(3);
    await s.submit();
    s.mgr.handleTranscriptionResult(KEY, 'dat wisten we niet', 3, one('dat wisten we niet', 3));
    s.speak(1);
    await s.submit();
    s.mgr.handleTranscriptionResult(KEY, 'dat wisten we niet en', 4, [{ start: 0, end: 3, text: 'dat wisten we niet' }, { start: 3, end: 4, text: 'en' }]);
    s.roomTone(1.5);
    await s.close('Yes.');
    check('the tail of a longer turn', s.confirmed.join(' | ') === 'dat wisten we niet', s.confirmed);
  }

  if (failures) { console.error(`\n❌ ${failures} check(s) failed`); process.exit(1); }
  console.log('\n✅ a short reply reaches the live transcript');
}
main().catch((e) => { console.error(e); process.exit(1); });
