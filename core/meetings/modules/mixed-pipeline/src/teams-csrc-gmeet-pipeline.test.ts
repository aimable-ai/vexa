import {
  spanFitsCsrcOwnership,
  TeamsCsrcGmeetPipeline,
  type TeamsCsrcTranscriptSegment,
} from './teams-csrc-gmeet-pipeline.js';

let failed = 0;
const check = (name: string, condition: boolean, detail = ''): void => {
  console.log(`  ${condition ? '✅' : '❌'} ${name}${condition ? '' : ` — ${detail}`}`);
  if (!condition) failed++;
};

let now = 0;
let calls = 0;
const prompts: Array<string | undefined> = [];
const triggers: string[] = [];
const segments: TeamsCsrcTranscriptSegment[] = [];
const durable = new Map<string, TeamsCsrcTranscriptSegment>();
const pipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  onsetGapMs: 1000,
  buffer: { scheduleSubmissions: false, now: () => now, silenceRmsThreshold: 0 },
  onSegment: (segment) => {
    segments.push(segment);
    if (!segment.completed && !segment.text.trim()) durable.delete(segment.segmentId);
    else durable.set(segment.segmentId, segment);
  },
  transcribe: async (_audio, prompt, context) => {
    prompts.push(prompt);
    triggers.push(context?.trigger ?? 'missing');
    calls++;
    const text = calls === 1 ? 'hello world changing' : calls === 2 ? 'hello world stable tail' : 'next phrase';
    return {
      text,
      language: 'en',
      duration: 4,
      segments: calls <= 2
        ? [
            { text: 'hello world', start: 0, end: 1.5 } as any,
            { text: calls === 1 ? 'changing' : 'stable tail', start: 1.5, end: 4 } as any,
          ]
        : [{ text, start: 0, end: 2 } as any],
    };
  },
});

check('a transcript extending far past a tiny CSRC interval is rejected',
  !spanFitsCsrcOwnership([{ startMs: 18_211, endMs: 19_053 }], 18_301, 19_837));
check('the tiny flicker still fails with the Teams ownership tolerances',
  !spanFitsCsrcOwnership([{ startMs: 18_211, endMs: 19_053 }], 18_301, 19_837, 1200, 600));
check('a 951ms Teams activation lag is accepted without widening the routed-audio lookback',
  spanFitsCsrcOwnership([{ startMs: 110_951 }], 110_000, 120_788, 1200));
check('a 565ms Whisper end overhang is accepted for an otherwise owned turn',
  spanFitsCsrcOwnership([{ startMs: 110_951, endMs: 123_551 }], 110_000, 124_116, 1200, 600));
check('short false/true gaps are one continuous ownership interval',
  spanFitsCsrcOwnership([
    { startMs: 65_141, endMs: 67_089 },
    { startMs: 67_248, endMs: 82_650 },
  ], 66_675, 82_971));

pipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });
for (let index = 0; index < 4; index++) {
  now = index * 500;
  pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
}
now = 2000;
await pipeline.requestTranscription(201);
for (let index = 4; index < 8; index++) {
  now = index * 500;
  pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
}
now = 4000;
await pipeline.requestTranscription(201);

const confirmed = segments.filter((segment) => segment.completed && segment.text);
check('shared GMeet window confirms the stable complete leading segment',
  confirmed.some((segment) => segment.csrc === 201 && segment.text === 'hello world'),
  JSON.stringify(segments));
check('first submission has no prompt', prompts[0] === undefined, JSON.stringify(prompts));
check('ordinary Teams requests enter Whisper only through the shared interval seam',
  triggers.slice(0, 2).every((trigger) => trigger === 'scheduled')
    && !triggers.includes('buffer'),
  JSON.stringify(triggers));

pipeline.recordTransportEvent({ csrc: 201, active: false, tMs: 4000 });
pipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 4500 });
now = 4500;
pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
check('sub-second false/true flicker keeps the same virtual turn', pipeline.health().turns === 1,
  JSON.stringify(pipeline.health()));

pipeline.recordTransportEvent({ csrc: 201, active: false, tMs: 5000 });
pipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 6501 });
now = 6501;
pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
check('a real gap opens a new virtual turn', pipeline.health().turns === 2,
  JSON.stringify(pipeline.health()));

await pipeline.dispose();
check('pipeline settles every Whisper request on dispose', pipeline.health().inFlight === 0,
  JSON.stringify(pipeline.health()));
check('confirmed rows replace GMeet drafts under the same transcript key',
  [...durable.values()].every((segment) => segment.completed), JSON.stringify([...durable.values()]));

// m26123 regression: a genuine tail after a repeated acknowledgement was classified as a
// repetition loop on every growing pass. LocalAgreement never got a usable candidate and the
// whole 20-second turn disappeared. The Teams adapter must keep the clean draft, and the
// terminal timeout/flush must promote it even without a second confirming pass.
let timeoutNow = 0;
let timeoutCalls = 0;
const timeoutSegments: TeamsCsrcTranscriptSegment[] = [];
const timeoutBase = 'good that sounds good that sounds good that sounds good that sounds good well sorry we have been chaotic recently because it has been too busy here with bits and pieces but we are back now';
const timeoutPipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  onsetGapMs: 1000,
  buffer: { scheduleSubmissions: false, now: () => timeoutNow, silenceRmsThreshold: 0 },
  onSegment: (segment) => timeoutSegments.push(segment),
  transcribe: async () => {
    timeoutCalls++;
    const text = timeoutCalls === 1 ? timeoutBase : `${timeoutBase} and ready to continue`;
    return {
      text,
      language: 'en',
      duration: 4,
      segments: [{ text, start: 0, end: 4 } as any],
    };
  },
});
timeoutPipeline.recordTransportEvent({ csrc: 840, active: true, tMs: 0 });
for (let index = 0; index < 8; index++) {
  timeoutNow = index * 500;
  timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
}
await timeoutPipeline.requestTranscription(840);
timeoutNow = 4001;
timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
check('a 4-second first-pass draft stays pending so LocalAgreement-2 can still confirm or revise it',
  !timeoutSegments.some((segment) => segment.completed),
  JSON.stringify(timeoutSegments));
for (let index = 9; index <= 20; index++) {
  timeoutNow = index * 500;
  timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
}
timeoutNow = 10001;
timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
check('ten-second timeout promotes the last clean draft without waiting for turn close',
  timeoutSegments.some((segment) => segment.completed && segment.text.includes('bits and pieces but we are back now')),
  JSON.stringify(timeoutSegments));
timeoutNow = 10500;
timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
await timeoutPipeline.requestTranscription(840);
check('a timeout-promoted row continues growing as completed without reverting to draft',
  timeoutSegments.some((segment) => segment.completed && segment.text.endsWith('and ready to continue'))
    && !timeoutSegments.some((segment) => !segment.completed && segment.text.endsWith('and ready to continue')),
  JSON.stringify(timeoutSegments));
timeoutPipeline.recordTransportEvent({ csrc: 840, active: false, tMs: 11000 });
await timeoutPipeline.flush();
check('timeout/terminal flush promotes the last clean draft when LocalAgreement never confirms',
  timeoutSegments.some((segment) => segment.completed && segment.text.includes('bits and pieces but we are back now')),
  JSON.stringify(timeoutSegments));
check('the timeout promotion is observable exactly once', timeoutPipeline.health().timeoutPromotions === 1,
  JSON.stringify(timeoutPipeline.health()));
await timeoutPipeline.dispose();

let boundedNow = 0;
const boundedSegments: TeamsCsrcTranscriptSegment[] = [];
const boundedPipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  buffer: { scheduleSubmissions: false, now: () => boundedNow, silenceRmsThreshold: 0 },
  onSegment: (segment) => boundedSegments.push(segment),
  transcribe: async () => ({
    text: 'terminal overhang',
    language: 'en',
    duration: 4,
    segments: [{ text: 'terminal overhang', start: 0, end: 4 } as any],
  }),
});
boundedPipeline.recordTransportEvent({ csrc: 414, active: true, tMs: 0 });
for (let index = 0; index < 4; index++) {
  boundedNow = index * 500;
  boundedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), boundedNow);
}
boundedNow = 2000;
await boundedPipeline.requestTranscription(414);
boundedNow = 4000;
await boundedPipeline.requestTranscription(414);
check('published Whisper timestamps never extend past the source\'s last routed PCM sample',
  boundedSegments.some((segment) => segment.completed
    && segment.text === 'terminal overhang'
    && segment.endMs === 2000),
  JSON.stringify(boundedSegments));
await boundedPipeline.dispose();

let contestNow = 0;
const contestedDurable = new Map<string, TeamsCsrcTranscriptSegment>();
const contestedCallbacks: TeamsCsrcTranscriptSegment[] = [];
const contestedPipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  // Both lanes must hear the overlap for a duplicate to exist.
  floorHoldMaxMs: 0,
  onsetGapMs: 1000,
  buffer: { scheduleSubmissions: false, now: () => contestNow, silenceRmsThreshold: 0 },
  onSegment: (segment) => {
    contestedCallbacks.push({ ...segment });
    if (!segment.completed && !segment.text.trim()) contestedDurable.delete(segment.segmentId);
    else contestedDurable.set(segment.segmentId, segment);
  },
  transcribe: async (_audio, _prompt, context) => {
    const text = context?.csrc === 201
      ? 'ask amazing amazing like really good'
      : 'amazing amazing like really good answer';
    const parts = text.split(/\s+/);
    return {
      text,
      language: 'en',
      duration: 4,
      segments: [{
        text,
        start: 0,
        end: parts.length * 0.4,
        words: parts.map((word, index) => ({
          word,
          start: index * 0.4,
          end: (index + 0.8) * 0.4,
          probability: 0.99,
        })),
      }],
    };
  },
});
contestedPipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });
contestedPipeline.recordTransportEvent({ csrc: 840, active: true, tMs: 0 });
for (let index = 0; index < 8; index++) {
  contestNow = index * 500;
  contestedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), contestNow);
}
contestNow = 4000;
await contestedPipeline.requestTranscription(201);
await contestedPipeline.requestTranscription(840);
for (let index = 8; index < 12; index++) {
  contestNow = index * 500;
  contestedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), contestNow);
}
contestNow = 6000;
await contestedPipeline.requestTranscription(201);
await contestedPipeline.requestTranscription(840);
const contestedRows = [...contestedDurable.values()].filter((segment) => segment.completed);
const contestedTextCallbacks = contestedCallbacks.filter((segment) => segment.text.trim());
check('every live publication callback keeps contest diagnostics out of transcript text',
  contestedTextCallbacks.length > 0
    && contestedTextCallbacks.every((segment) => !segment.text.includes('{CSRC ')
      && !segment.text.includes('⟦') && !segment.text.includes('↔'))
    && contestedTextCallbacks.every((segment) => segment.csrc === 201
      ? segment.text === 'ask amazing amazing like really good'
      : segment.csrc === 840 && segment.text === 'amazing amazing like really good answer'),
  JSON.stringify(contestedCallbacks));
check('actual Teams pipeline keeps confirmed public text verbatim when it detects a contest',
  contestedRows.some((segment) => segment.csrc === 201
    && segment.text === 'ask amazing amazing like really good')
    && contestedRows.some((segment) => segment.csrc === 840
      && segment.text === 'amazing amazing like really good answer')
    && contestedRows.every((segment) => !segment.text.includes('{CSRC ') && !segment.text.includes('⟦')),
  JSON.stringify(contestedRows));
check('the pipeline health still exposes the unresolved pair without mutating transcript text', contestedPipeline.health().contestedPairs === 1,
  JSON.stringify(contestedPipeline.health()));
await contestedPipeline.dispose();

// ── a long meeting's closed turns leave nothing behind in the shared GMeet window ──
// Every turn boundary mints a new `csrc-<n>:<turn>` key, and each key carries its own buffer and
// two-second submission timer. What the window holds must track the number of ACTIVE lanes, not
// the number of turns the meeting has had.
{
  const TURNS = 6;
  let leakNow = 0;
  let leakCalls = 0;
  const leakRows: TeamsCsrcTranscriptSegment[] = [];
  const leakPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => leakNow, silenceRmsThreshold: 0 },
    onSegment: (segment) => { if (segment.completed && segment.text.trim()) leakRows.push(segment); },
    transcribe: async () => {
      leakCalls++;
      const text = `turn ${leakCalls}`;
      return { text, language: 'en', duration: 2, segments: [{ text, start: 0, end: 2 } as any] };
    },
  });
  leakPipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });

  for (let turn = 0; turn < TURNS; turn++) {
    // Five seconds between turn starts; two seconds of speech each — the 3s of silence between
    // them is well past onsetGapMs, so every turn opens a fresh key.
    const base = turn * 5000;
    for (let frame = 0; frame < 4; frame++) {
      leakNow = base + frame * 500;
      leakPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), leakNow);
    }
  }
  // Turn 1..N-1 were closed by the next turn's onset; only the last one is still open.
  await leakPipeline.flush();

  check('every closed turn still produced its transcript row', leakRows.length === TURNS,
    `${leakRows.length} rows from ${TURNS} turns: ${JSON.stringify(leakRows.map((row) => row.text))}`);
  check('the window holds one key for the single active lane, not one per turn',
    leakPipeline.health().openSources === 1, JSON.stringify(leakPipeline.health()));
  check('the meeting really did run the turns being accounted for',
    leakPipeline.health().turns === TURNS, JSON.stringify(leakPipeline.health()));

  await leakPipeline.dispose();
  check('dispose leaves the window empty', leakPipeline.health().openSources === 0,
    JSON.stringify(leakPipeline.health()));
}

// ── default 3 s idle flush submits & confirms short replies during silence ──
{
  let idleNow = 0;
  let idleCalls = 0;
  const idleRows: TeamsCsrcTranscriptSegment[] = [];
  const idlePipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: true, submitInterval: 0.05, now: () => idleNow, silenceRmsThreshold: 0 },
    onSegment: (segment) => idleRows.push(segment),
    transcribe: async () => {
      idleCalls++;
      return {
        text: 'Ja, doe ik.',
        language: 'nl',
        duration: 0.5,
        segments: [{ text: 'Ja, doe ik.', start: 0, end: 0.5 } as any],
      };
    },
  });
  idlePipeline.recordTransportEvent({ csrc: 301, active: true, tMs: 0 });
  idlePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 0); // 0.5 s (< minAudioDuration 1.0 s)
  idlePipeline.recordTransportEvent({ csrc: 301, active: false, tMs: 500 });
  idleNow = 2500;
  await new Promise((r) => setTimeout(r, 120));
  check('a 0.5 s reply does not flush during a normal < 3 s pause', idleCalls === 0, `calls=${idleCalls}`);
  idleNow = 3500;
  await new Promise((r) => setTimeout(r, 150));
  check('after 3 s of real silence, the short reply is submitted and confirmed without waiting 15 s',
    idleCalls === 1 && idleRows.some((s) => s.completed && s.text === 'Ja, doe ik.'),
    `calls=${idleCalls} rows=${JSON.stringify(idleRows)}`);
  await idlePipeline.dispose();
}

// ── Teams handover catch-up boundary bleed dedupe ──
{
  let bleedNow = 0;
  const bleedDurable = new Map<string, TeamsCsrcTranscriptSegment>();
  const bleedEvents: TeamsCsrcTranscriptSegment[] = [];
  const bleedPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    floorHoldMaxMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => bleedNow, silenceRmsThreshold: 0, minAudioDuration: 0.5 },
    onSegment: (segment) => {
      bleedEvents.push({ ...segment });
      if (!segment.completed && !segment.text.trim()) bleedDurable.delete(segment.segmentId);
      else bleedDurable.set(segment.segmentId, segment);
    },
    transcribe: async (_audio, _prompt, context) => {
      if (context?.csrc === 101) {
        return {
          text: 'Dat is fijn om te hebben. Mooi.',
          language: 'nl',
          duration: 3.0,
          segments: [{ text: 'Dat is fijn om te hebben. Mooi.', start: 0, end: 3.0 } as any],
        };
      }
      if (context?.csrc === 102) {
        return {
          text: 'Om te hebben, mooi, dan sluiten we af. Prima.',
          language: 'nl',
          duration: 2.5,
          segments: [{ text: 'Om te hebben, mooi, dan sluiten we af. Prima.', start: 0, end: 2.5 } as any],
        };
      }
      if (context?.csrc === 103) {
        return {
          text: 'Prima.',
          language: 'nl',
          duration: 0.6,
          segments: [{ text: 'Prima.', start: 0, end: 0.6 } as any],
        };
      }
      if (context?.csrc === 105) {
        return {
          text: 'Prima, dat werkt voor mij.',
          language: 'nl',
          duration: 1.8,
          segments: [{ text: 'Prima, dat werkt voor mij.', start: 0, end: 1.8 } as any],
        };
      }
      return {
        text: 'Prima.',
        language: 'nl',
        duration: 0.6,
        segments: [{ text: 'Prima.', start: 0, end: 0.6 } as any],
      };
    },
  });
  // CSRC 101 speaks 0..3000 ms
  bleedPipeline.recordTransportEvent({ csrc: 101, active: true, tMs: 0 });
  for (let i = 0; i < 6; i++) {
    bleedNow = i * 500;
    bleedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), bleedNow);
  }
  bleedPipeline.recordTransportEvent({ csrc: 101, active: false, tMs: 3000 });
  // CSRC 102 overlaps 2200..4700 ms (800 ms handover overlap)
  bleedPipeline.recordTransportEvent({ csrc: 102, active: true, tMs: 2200 });
  for (let i = 0; i < 5; i++) {
    bleedNow = 2200 + i * 500;
    bleedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), bleedNow);
  }
  bleedPipeline.recordTransportEvent({ csrc: 102, active: false, tMs: 4700 });
  // CSRC 103 overlaps 4200..4800 ms (500 ms overlap, +100 ms slack) repeating only "Prima." (tight seam ghost)
  bleedPipeline.recordTransportEvent({ csrc: 103, active: true, tMs: 4200 });
  bleedNow = 4200;
  bleedPipeline.feedMixedAudio(new Float32Array(9600).fill(0.1), bleedNow);
  bleedPipeline.recordTransportEvent({ csrc: 103, active: false, tMs: 4800 });
  // CSRC 105 overlaps 4400..6200 ms with a multi-word turn starting with 1 overlapping word ("Prima, dat werkt...")
  bleedPipeline.recordTransportEvent({ csrc: 105, active: true, tMs: 4400 });
  for (let i = 0; i < 4; i++) {
    bleedNow = 4400 + i * 450;
    bleedPipeline.feedMixedAudio(new Float32Array(7200).fill(0.1), bleedNow);
  }
  bleedPipeline.recordTransportEvent({ csrc: 105, active: false, tMs: 6200 });
  // CSRC 104 speaks AFTER a clean gap 7000..7600 ms saying "Prima." (legitimate reply, NO overlap!)
  bleedPipeline.recordTransportEvent({ csrc: 104, active: true, tMs: 7000 });
  bleedNow = 7000;
  bleedPipeline.feedMixedAudio(new Float32Array(9600).fill(0.1), bleedNow);
  bleedPipeline.recordTransportEvent({ csrc: 104, active: false, tMs: 7600 });

  await bleedPipeline.flush();
  const rowsByCsrc = new Map([...bleedDurable.values()].map((s) => [s.csrc, s.text]));
  check('multi-word handover bleed prefix is trimmed and remainder capitalized',
    rowsByCsrc.get(102) === 'Dan sluiten we af. Prima.',
    JSON.stringify([...rowsByCsrc]));
  check('100%-overlapped 1-word ghost on handover seam is retracted/suppressed',
    !rowsByCsrc.has(103),
    JSON.stringify([...rowsByCsrc]));
  check('1-word overlap at start of a multi-word turn is NOT stripped (prevents inverting sentences)',
    rowsByCsrc.get(105) === 'Prima, dat werkt voor mij.',
    JSON.stringify([...rowsByCsrc]));
  check('non-overlapping identical acknowledgement after a clean gap is preserved verbatim',
    rowsByCsrc.get(104) === 'Prima.',
    JSON.stringify([...rowsByCsrc]));
  await bleedPipeline.dispose();
}

// ── Echoed reply ("Dank je wel." -> "Dank je wel.") & tiny-overlap word cap ────────────────────
{
  const echoDurable = new Map<string, TeamsCsrcTranscriptSegment>();
  let echoNow = 0;
  const echoPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    floorHoldMaxMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => echoNow, silenceRmsThreshold: 0, minAudioDuration: 0.4, maxBufferDuration: 30, idleTimeoutSec: 3 },
    onSegment: (seg) => {
      if (!seg.text.trim()) echoDurable.delete(seg.segmentId);
      else if (seg.completed) echoDurable.set(seg.segmentId, seg);
    },
    transcribe: async (_pcm, _prompt, context) => {
      if (context?.csrc === 201 || context?.csrc === 202) {
        return {
          text: 'Dank je wel.',
          language: 'nl',
          duration: 1.2,
          segments: [{ text: 'Dank je wel.', start: 0, end: 1.2 } as any],
        };
      }
      if (context?.csrc === 203) {
        return {
          text: 'We spreken volgende week dinsdag af.',
          language: 'nl',
          duration: 2.0,
          segments: [{ text: 'We spreken volgende week dinsdag af.', start: 0, end: 2.0 } as any],
        };
      }
      if (context?.csrc === 204) {
        return {
          text: 'Volgende week dinsdag af komt goed uit.',
          language: 'nl',
          duration: 2.0,
          segments: [{ text: 'Volgende week dinsdag af komt goed uit.', start: 0, end: 2.0 } as any],
        };
      }
      if (context?.csrc === 205) {
        return {
          text: 'Dan doen we dat, prima?',
          language: 'nl',
          duration: 3.0,
          segments: [{ text: 'Dan doen we dat, prima?', start: 0, end: 3.0 } as any],
        };
      }
      if (context?.csrc === 206) {
        return {
          text: 'Prima.',
          language: 'nl',
          duration: 0.4,
          segments: [{ text: 'Prima.', start: 0, end: 0.4 } as any],
        };
      }
      if (context?.csrc === 207) {
        return {
          text: 'Dat klopt, ja?',
          language: 'nl',
          duration: 2.0,
          segments: [{ text: 'Dat klopt, ja?', start: 0, end: 2.0 } as any],
        };
      }
      return {
        text: 'Ja.',
        language: 'nl',
        duration: 0.25,
        segments: [{ text: 'Ja.', start: 0, end: 0.25 } as any],
      };
    },
  });
  // CSRC 201: "Dank je wel." 0..1200 ms
  echoPipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });
  echoPipeline.feedMixedAudio(new Float32Array(19200).fill(0.1), 0);
  echoPipeline.recordTransportEvent({ csrc: 201, active: false, tMs: 1200 });
  // CSRC 202: "Dank je wel." 1000..2200 ms (200 ms overlap, extends 1000 ms past prev.endMs -> real echoed reply!)
  echoPipeline.recordTransportEvent({ csrc: 202, active: true, tMs: 1000 });
  echoPipeline.feedMixedAudio(new Float32Array(19200).fill(0.1), 1000);
  echoPipeline.recordTransportEvent({ csrc: 202, active: false, tMs: 2200 });
  // CSRC 203: 5000..7000 ms, CSRC 204: 6850..8850 ms (only 150 ms overlap -> maxWords=1, cannot strip 4 words!)
  echoPipeline.recordTransportEvent({ csrc: 203, active: true, tMs: 5000 });
  echoPipeline.feedMixedAudio(new Float32Array(32000).fill(0.1), 5000);
  echoPipeline.recordTransportEvent({ csrc: 203, active: false, tMs: 7000 });
  echoPipeline.recordTransportEvent({ csrc: 204, active: true, tMs: 6850 });
  echoPipeline.feedMixedAudio(new Float32Array(32000).fill(0.1), 6850);
  echoPipeline.recordTransportEvent({ csrc: 204, active: false, tMs: 8850 });
  // CSRC 205: "...prima?" 10000..13000 ms; CSRC 206: "Prima." 12850..13250 ms (150 ms overlap, +250 ms past prev -> keep!)
  echoPipeline.recordTransportEvent({ csrc: 205, active: true, tMs: 10000 });
  echoPipeline.feedMixedAudio(new Float32Array(48000).fill(0.1), 10000);
  echoPipeline.recordTransportEvent({ csrc: 205, active: false, tMs: 13000 });
  echoPipeline.recordTransportEvent({ csrc: 206, active: true, tMs: 12850 });
  echoPipeline.feedMixedAudio(new Float32Array(6400).fill(0.1), 12850);
  echoPipeline.recordTransportEvent({ csrc: 206, active: false, tMs: 13250 });
  // CSRC 207: "Dat klopt, ja?" 16000..18000 ms; CSRC 208: "Ja." 17880..18130 ms (120 ms overlap < half of 250 ms -> keep!)
  echoPipeline.recordTransportEvent({ csrc: 207, active: true, tMs: 16000 });
  echoPipeline.feedMixedAudio(new Float32Array(32000).fill(0.1), 16000);
  echoPipeline.recordTransportEvent({ csrc: 207, active: false, tMs: 18000 });
  echoPipeline.recordTransportEvent({ csrc: 208, active: true, tMs: 17880 });
  echoPipeline.feedMixedAudio(new Float32Array(4000).fill(0.1), 17880);
  echoPipeline.recordTransportEvent({ csrc: 208, active: false, tMs: 18130 });

  await echoPipeline.flush();
  const byCsrc = new Map([...echoDurable.values()].map((s) => [s.csrc, s.text]));
  check('real echoed reply extending past prev.endMs is NOT retracted',
    byCsrc.get(202) === 'Dank je wel.',
    JSON.stringify([...byCsrc]));
  check('150 ms seam touch caps trimmed words and never strips 4 leading words',
    byCsrc.get(204) === 'Volgende week dinsdag af komt goed uit.',
    JSON.stringify([...byCsrc]));
  check('real 1-word reply overlapping 150 ms and ending 250 ms past prev is NOT retracted',
    byCsrc.get(206) === 'Prima.',
    JSON.stringify([...byCsrc]));
  check('short 1-word reply less than half covered by overlap is NOT retracted',
    byCsrc.get(208) === 'Ja.',
    JSON.stringify([...byCsrc]));
  await echoPipeline.dispose();
}

if (failed > 0) process.exit(1);
console.log('\n✅ Teams CSRC lanes drive the shared GMeet window without Pyannote.');
