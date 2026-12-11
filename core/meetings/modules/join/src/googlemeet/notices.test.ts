/**
 * In-call Meet notices (AIM-3099): the acknowledge button of a visible notice is clicked; the in-call
 * messages panel, a hidden notice and the call controls are left alone. The DOMs are hand-written
 * from the notice in a production recording; jsdom does not lay out, so size is stubbed.
 *
 * Run: npx tsx src/googlemeet/notices.test.ts
 */

import { JSDOM } from 'jsdom';
import { clickGoogleNoticeAcks, googleNoticeAckLabels } from './notices';

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { passed++; console.log(`  \x1b[32mPASS\x1b[0m  ${msg}`); }
  else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m  ${msg}`); }
}

function mount(html: string): Document {
  const dom = new JSDOM(html);
  const El = dom.window.Element as any;
  El.prototype.getBoundingClientRect = function () {
    const off = this.closest && this.closest('[data-offscreen]') !== null;
    const w = off ? 0 : 120, h = off ? 0 : 40;
    return { width: w, height: h, top: 0, left: 0, right: w, bottom: h, x: 0, y: 0, toJSON() { return {}; } };
  };
  (globalThis as any).document = dom.window.document;
  return dom.window.document;
}

function clicks(doc: Document): Record<string, number> {
  const count: Record<string, number> = {};
  doc.querySelectorAll('button').forEach((b) => {
    const id = b.getAttribute('data-id') || '';
    count[id] = 0;
    b.addEventListener('click', () => { count[id]++; });
  });
  return count;
}

const CALL = `
  <div role="toolbar">
    <button data-id="leave" aria-label="Leave call"><i>call_end</i></button>
  </div>
  <aside aria-label="In-call messages">
    <h2>In-call messages</h2>
    <button data-id="chat-close" aria-label="Close">Close</button>
  </aside>`;

console.log('\nMeet in-call notices');

{
  const doc = mount(`<body>${CALL}
    <div role="dialog">
      <h2>Others may see your video differently</h2>
      <p>Your self view tile may show less of your background than others see.</p>
      <button data-id="ack"><span>Got it</span></button>
    </div></body>`);
  const count = clicks(doc);
  const texts = clickGoogleNoticeAcks(googleNoticeAckLabels);
  assert(count['ack'] === 1, 'clicks "Got it" on the video notice');
  assert(texts.length === 1 && texts[0].startsWith('Others may see your video differently'), 'reports the notice it dismissed');
  assert(count['chat-close'] === 0, 'leaves the in-call messages panel open');
  assert(count['leave'] === 0, 'never touches the call controls');
}

{
  const doc = mount(`<body>${CALL}
    <div role="dialog" data-offscreen><h2>Others may see your video differently</h2><button data-id="ack">Got it</button></div>
    <div role="alertdialog"><p>Captions are on</p><button data-id="dismiss">Dismiss</button></div></body>`);
  const count = clicks(doc);
  clickGoogleNoticeAcks(googleNoticeAckLabels);
  assert(count['ack'] === 0, 'skips a notice that is not on screen');
  assert(count['dismiss'] === 1, 'clicks "Dismiss" too');
}

{
  const doc = mount(`<body>${CALL}</body>`);
  const count = clicks(doc);
  const texts = clickGoogleNoticeAcks(googleNoticeAckLabels);
  assert(texts.length === 0 && Object.values(count).every((n) => n === 0), 'clicks nothing when no notice is open');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
