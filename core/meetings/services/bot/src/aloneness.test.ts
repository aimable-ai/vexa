/** Deterministic proof for silence-based active-phase aloneness. */
import {
  DEFAULT_ALONE_SILENCE_WINDOW_MS,
  EMPTY_ROOM_MS,
  createRemoteAudioActivityTap,
  createSilenceAlonenessSource,
  resolveAloneSilenceWindowMs,
} from './aloneness.js';

let failed = 0;
const check = (name: string, condition: boolean, detail = ''): void => {
  console.log(`  ${condition ? '✅' : '❌'} ${name}${condition ? '' : ` — ${detail}`}`);
  if (!condition) failed++;
};

class FakeClock {
  nowMs = 0;
  now = (): number => this.nowMs;
  advance(ms: number): void { this.nowMs += ms; }
}

class FakeScheduler {
  private callbacks = new Map<number, () => void>();
  private nextId = 1;
  readonly setInterval = (callback: () => void, _ms: number): number => {
    const id = this.nextId++;
    this.callbacks.set(id, callback);
    return id;
  };
  readonly clearInterval = (id: unknown): void => { this.callbacks.delete(id as number); };
  tick(): void { for (const callback of [...this.callbacks.values()]) callback(); }
  get activeCount(): number { return this.callbacks.size; }
}

const loudEnergy = 0.02;
const quietEnergy = 0.001;

function fixture(windowMs = 1_000, startupMs?: number) {
  const clock = new FakeClock();
  const scheduler = new FakeScheduler();
  const activity = createRemoteAudioActivityTap({ now: clock.now });
  const source = createSilenceAlonenessSource({
    activity,
    windowMs,
    startupMs,
    now: clock.now,
    pollMs: 10,
    setInterval: scheduler.setInterval,
    clearInterval: scheduler.clearInterval,
    log: () => { /* deterministic fixture: logs asserted by live evidence */ },
  });
  return { clock, scheduler, activity, source };
}

// silence(W) fires once from the capture-ready anchor.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  const stop = f.source.onAlone(() => fired++);
  f.clock.advance(999); f.scheduler.tick();
  check('silence before W does not fire', fired === 0);
  f.clock.advance(1); f.scheduler.tick();
  f.scheduler.tick();
  check('silence at W fires exactly once', fired === 1);
  check('exactly-once verdict stops polling', f.scheduler.activeCount === 0);
  stop();
}

// A qualifying REMOTE frame at W-epsilon resets the full window.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  f.source.onAlone(() => fired++);
  f.clock.advance(999);
  f.activity.observeRemoteEnergy(loudEnergy);
  f.clock.advance(999); f.scheduler.tick();
  check('remote speech at W-epsilon resets the window', fired === 0);
  f.clock.advance(1); f.scheduler.tick();
  check('reset window eventually fires', fired === 1);
}

// Repeated remote speech keeps the room active.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  f.source.onAlone(() => fired++);
  for (let i = 0; i < 4; i++) {
    f.clock.advance(750);
    f.activity.observeRemoteEnergy(loudEnergy);
    f.scheduler.tick();
  }
  check('repeated remote speech prevents leave', fired === 0);
}

// Local bot speech has no path into the REMOTE activity tap, so silence still elapses.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  f.source.onAlone(() => fired++);
  f.clock.advance(500);
  // The bot speaks locally here; only remote capture is allowed to call observeRemoteEnergy().
  f.scheduler.tick();
  f.clock.advance(500); f.scheduler.tick();
  check('local bot speech does not reset remote silence', fired === 1);
}

// A QUIET delivered frame is still presence. Capture is the single silence oracle: the page emits
// a frame only when its PEAK clears the capture gate, and this tap sits downstream of it — so an
// arriving frame has already proven it carries audio and was transcribed on that basis. Re-judging
// it by RMS (always <= peak) could only discard real speech, letting the bot leave a meeting it
// could hear. Quiet must NOT reset-suppress.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  f.source.onAlone(() => fired++);
  f.clock.advance(900);
  f.activity.observeRemoteEnergy(quietEnergy);
  f.clock.advance(100); f.scheduler.tick();
  check('a quiet delivered frame counts as presence (no false leave)', fired === 0);
}

// ...but digital silence is not presence: a zero-energy reading must never hold the meeting open.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  f.source.onAlone(() => fired++);
  f.clock.advance(900);
  f.activity.observeRemoteEnergy(0);
  f.clock.advance(100); f.scheduler.tick();
  check('a zero-energy frame is silence, not presence', fired === 1);
}

// No capture readiness means no signal, not silence: fail closed forever.
{
  const f = fixture();
  let fired = 0;
  f.source.onAlone(() => fired++);
  f.clock.advance(10_000); f.scheduler.tick();
  check('absent audio tap fails closed', fired === 0);
  f.activity.ready();
  f.activity.unavailable();
  f.clock.advance(10_000); f.scheduler.tick();
  check('failed or torn-down audio tap fails closed', fired === 0);
}

// No remote track at all since admission leaves as startup_alone; one track disarms it for good.
{
  const empty = fixture(1_000, 5_000);
  const reasons: string[] = [];
  empty.source.onAlone((reason) => reasons.push(reason));
  empty.clock.advance(4_999); empty.scheduler.tick();
  check('no track before startupMs stays', reasons.length === 0);
  empty.clock.advance(1); empty.scheduler.tick();
  check('no track at startupMs leaves as startup_alone', reasons.join() === 'startup_alone');

  const joined = fixture(1_000, 5_000);
  const later: string[] = [];
  joined.source.onAlone((reason) => later.push(reason));
  joined.activity.ready();
  joined.scheduler.tick();
  joined.activity.unavailable();
  joined.clock.advance(10_000); joined.scheduler.tick();
  check('a track seen once never ends as startup_alone', later.length === 0);
}

// Everyone gone after 2+ others met leaves after EMPTY_ROOM_MS; every other case waits for silence.
{
  const run = (counts: (number | undefined)[], soundAfter = false): string => {
    const f = fixture(DEFAULT_ALONE_SILENCE_WINDOW_MS);
    const reasons: string[] = [];
    f.activity.ready();
    f.source.onAlone((reason) => reasons.push(reason));
    for (const count of counts) f.activity.observeOthers(count);
    f.clock.advance(EMPTY_ROOM_MS); f.scheduler.tick();
    if (reasons.length) return 'left on one reading';
    if (soundAfter) f.activity.observeRemoteEnergy(loudEnergy);
    f.activity.observeOthers(counts.at(-1)); f.scheduler.tick();
    return reasons.join();
  };
  check('everyone gone leaves', run([1, 2, 1, 0]) === 'left_alone');
  check('one person still in stays', run([2, 1]) === '');
  check('someone coming back stays', run([2, 0, 1]) === '');
  check('only ever one other person waits for silence', run([1, 0]) === '');
  check('an unreadable page is not an empty meeting', run([2, 0, undefined]) === '');
  check('sound from a room that looks empty stays', run([2, 0], true) === '');
}

// Stopping the subscription prevents a later terminal verdict.
{
  const f = fixture();
  let fired = 0;
  f.activity.ready();
  const stop = f.source.onAlone(() => fired++);
  stop();
  f.clock.advance(10_000); f.scheduler.tick();
  check('stop cancels the monitor', fired === 0 && f.scheduler.activeCount === 0);
}

// The adapter seam can veto silence without changing the monitor.
{
  const clock = new FakeClock();
  const scheduler = new FakeScheduler();
  const activity = createRemoteAudioActivityTap({ now: clock.now });
  activity.ready();
  let fired = 0;
  const source = createSilenceAlonenessSource({
    activity,
    windowMs: 1_000,
    adapters: [
      { name: 'silence', evaluate: (snapshot, now, windowMs) =>
        snapshot.available && snapshot.lastRemoteAudioAt !== undefined && now - snapshot.lastRemoteAudioAt >= windowMs
          ? 'alone' : 'not-alone' },
      { name: 'presence-veto', evaluate: () => 'not-alone' },
    ],
    now: clock.now,
    setInterval: scheduler.setInterval,
    clearInterval: scheduler.clearInterval,
    log: () => {},
  });
  source.onAlone(() => fired++);
  clock.advance(10_000); scheduler.tick();
  check('a future adapter can veto the silence verdict', fired === 0);
}

// Timeout precedence: explicit invocation > valid env > 10-minute module default.
{
  check('explicit everyoneLeftTimeout wins',
    resolveAloneSilenceWindowMs(12_345, { BOT_ALONE_SILENCE_WINDOW_MS: '23456' }) === 12_345);
  check('env override applies when invocation is absent',
    resolveAloneSilenceWindowMs(undefined, { BOT_ALONE_SILENCE_WINDOW_MS: '23456' }) === 23_456);
  check('module default is ten minutes',
    resolveAloneSilenceWindowMs(undefined, {}) === DEFAULT_ALONE_SILENCE_WINDOW_MS &&
    DEFAULT_ALONE_SILENCE_WINDOW_MS === 600_000);
  check('invalid env falls back to module default',
    resolveAloneSilenceWindowMs(undefined, { BOT_ALONE_SILENCE_WINDOW_MS: 'nope' }, () => {}) === 600_000);
}

console.log(failed
  ? `\n❌ aloneness: ${failed} failed`
  : '\n✅ aloneness (L2): scripted remote-audio timelines prove silence, reset, fail-closed, exactly-once, and timeout precedence.');
process.exit(failed ? 1 : 0);
