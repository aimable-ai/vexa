/**
 * A Cohere meeting without a configured language gets it from Cohere's own detections.
 *   1. while unsettled, a window of 4 s+ goes without a language and its detection counts
 *   2. short windows get the leading language once 40 words are counted
 *   3. the leader settles at 150 words; then every window carries it and nothing more counts
 *   4. short windows, unsupported languages, unsure or empty detections never count
 * Run: npx tsx src/meeting-language.test.ts
 */
import { MeetingLanguage } from './meeting-language.js';

const SR = 16000;
const pcm = (sec: number) => new Float32Array(Math.round(sec * SR));
const words = (n: number) => Array(n).fill('w').join(' ');
let failed = 0;
const check = (name: string, ok: boolean, got = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` (got ${got})`}`); };

{
  const m = new MeetingLanguage(() => {});
  check('long window, nothing counted yet: no language sent', m.forWindow(pcm(5)) === undefined);
  check('short window, nothing counted yet: no language sent', m.forWindow(pcm(2)) === undefined);
  m.count(pcm(5), { text: words(25), language: 'en', language_probability: 0.9 });
  check('25 words: still no leader for short windows', m.forWindow(pcm(2)) === undefined);
  m.count(pcm(5), { text: words(25), language: 'nl', language_probability: 0.9 });
  m.count(pcm(5), { text: words(30), language: 'nl', language_probability: 0.9 });
  check('80 words: short windows get the leader', m.forWindow(pcm(2)) === 'nl', String(m.forWindow(pcm(2))));
  check('80 words: long windows still go without a language', m.forWindow(pcm(5)) === undefined);
  m.count(pcm(5), { text: words(80), language: 'nl', language_probability: 0.95 });
  check('135 nl words (below 150 leader words): still unsettled', m.forWindow(pcm(5)) === undefined, String(m.forWindow(pcm(5))));
  m.count(pcm(5), { text: words(20), language: 'nl', language_probability: 0.95 });
  check('155 nl words (>=150 and >=70%): settled, long windows carry it too', m.forWindow(pcm(5)) === 'nl', String(m.forWindow(pcm(5))));
  m.count(pcm(5), { text: words(500), language: 'en', language_probability: 0.99 });
  check('settled: later detections no longer count', m.forWindow(pcm(5)) === 'nl');
}

{
  // Opening small talk (80 en) followed by main language (70 nl) must not prematurely lock to en.
  const m = new MeetingLanguage(() => {});
  m.count(pcm(5), { text: words(80), language: 'en', language_probability: 0.9 });
  m.count(pcm(5), { text: words(70), language: 'nl', language_probability: 0.9 });
  check('80 en + 70 nl: does not lock prematurely', m.forWindow(pcm(5)) === undefined, String(m.forWindow(pcm(5))));
}

{
  const m = new MeetingLanguage(() => {});
  m.count(pcm(5), { text: words(50), language: 'af', language_probability: 0.9 });
  m.count(pcm(5), { text: words(50), language: 'en', language_probability: 0.3 });
  m.count(pcm(5), { text: '', language: 'en', language_probability: 0.99 });
  m.count(pcm(2), { text: words(50), language: 'en', language_probability: 0.9 });
  check('short windows, unsupported, unsure and empty detections never count', m.forWindow(pcm(2)) === undefined);
}

{
  // Growing 2 s resubmissions of the same 25 s English small-talk window must only count newly added
  // words, not re-count the full window each time (which otherwise multiplies 55 words into 200+ and locks en).
  const m = new MeetingLanguage(() => {});
  const base = Array.from({ length: 60 }, (_, i) => `word${i}`);
  for (let n = 10; n <= 55; n += 5) {
    const buf = pcm(4 + (n - 10) * 0.4);
    buf[0] = 0.25; buf[1000] = -0.15; buf[2000] = 0.3;
    m.count(buf, { text: base.slice(0, n).join(' '), language: 'en', language_probability: 0.95 });
  }
  check('25 s of growing English resubmissions (55 real words) does NOT lock to en',
    m.forWindow(pcm(5)) === undefined, String(m.forWindow(pcm(5))));
  // Subsequent Dutch turns overtake and settle nl.
  for (let k = 0; k < 4; k++) {
    const nlWords = Array.from({ length: 45 }, (_, i) => `nl${k}_${i}`).join(' ');
    m.count(pcm(6), { text: nlWords, language: 'nl', language_probability: 0.95 });
  }
  check('subsequent Dutch speech settles to nl after opening English small talk',
    m.forWindow(pcm(5)) === 'nl', String(m.forWindow(pcm(5))));
}

{
  // Interleaved growing windows from two speakers must still count each stream's resubmissions once.
  const m = new MeetingLanguage(() => {});
  const aWords = Array.from({ length: 45 }, (_, i) => `alice${i}`);
  const bWords = Array.from({ length: 45 }, (_, i) => `bob${i}`);
  for (const n of [20, 30, 42]) {
    const bufA = pcm(4 + n * 0.1);
    bufA[0] = 0.25; bufA[1000] = -0.15; bufA[2000] = 0.3;
    m.count(bufA, { text: aWords.slice(0, n).join(' '), language: 'en', language_probability: 0.95 });
    const bufB = pcm(4 + n * 0.1);
    bufB[0] = -0.4; bufB[1000] = 0.2; bufB[2000] = -0.1;
    m.count(bufB, { text: bWords.slice(0, n).join(' '), language: 'en', language_probability: 0.95 });
  }
  // 42 + 42 = 84 real English words (well below SETTLE_WORDS=150; without multi-window dedupe this hits 184 and locks en).
  check('interleaved growing English windows from 2 speakers (84 real words) do NOT lock to en',
    m.forWindow(pcm(5)) === undefined, String(m.forWindow(pcm(5))));
}

if (failed) process.exit(1);
