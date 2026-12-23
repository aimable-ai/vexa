import { createNoAudioAlarm, dropWasmAudio, NO_AUDIO_SPEAKING_SIGNALS } from './teams-audio.js';

let failed = 0;
const check = (name: string, ok: boolean): void => { console.log(`  ${ok ? '✅' : '❌'} ${name}`); if (!ok) failed++; };

const rollout = { SkypeWebMedia: { mediaAgent: { other: 1, webrtcEnableNewAudioRenderer: true, useInsertableStreams: { audioWasmCodec: { enable: true, codec: 'SatinFB' } } } } };
check('rollout config → the whole block goes, the rest stays',
  dropWasmAudio(rollout) && JSON.stringify(rollout) === '{"SkypeWebMedia":{"mediaAgent":{"other":1}}}');
check('config without the rollout → untouched', !dropWasmAudio({ SkypeWebMedia: { mediaAgent: {} } }) && !dropWasmAudio({}) && !dropWasmAudio(null));

const lines: string[] = [];
const deaf = createNoAudioAlarm((m) => lines.push(m));
for (let i = 0; i < NO_AUDIO_SPEAKING_SIGNALS - 1; i++) deaf.speaking();
check('below the threshold → silent', lines.length === 0);
for (let i = 0; i < 5; i++) deaf.speaking();
check('speaking without audio → one line', lines.length === 1);

const fine = createNoAudioAlarm((m) => lines.push(m));
fine.audio();
for (let i = 0; i < 50; i++) fine.speaking();
check('audio heard → never alarms', lines.length === 1);

if (failed) { console.error(`❌ teams-audio: ${failed} failed`); process.exit(1); }
