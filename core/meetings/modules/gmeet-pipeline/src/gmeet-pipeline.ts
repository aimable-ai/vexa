/**
 * gmeet-pipeline — Google Meet CHANNEL-routed strategy (overlap-safe).
 *
 *   capture.v1 (audio frames: CHANNEL index + glow NAME bound at the source)
 *        ──►  transcript.v1 (named segments + live drafts)
 *
 * The combination of main's overlap engine + glow naming. Google Meet delivers
 * each active speaker on a SEPARATE channel, so audio is routed by CHANNEL: two
 * speakers talking at once land on separate per-channel streams and are
 * transcribed INDEPENDENTLY — no muddling, onsets intact. The glow names each
 * channel-TURN, bound at the turn's ONSET (a single tile lit, before any overlap)
 * and HELD through the overlap (where per-frame glow would be ambiguous → UNKNOWN).
 *
 * Each (channel, turn) is its OWN SpeakerStreamManager stream with a name FIXED at
 * onset (`ch-<n>:<turn>`). A turn ends on a silence gap, a confident glow-name
 * CHANGE (overlap rotates a channel mid-stream with no gap), or a HANDOVER (another
 * channel speaks while this one is quiet), opening a fresh turn — so a stream's name
 * never relabels mid-flight — no async flush/relabel race.
 *
 * CONTRACT BOUNDARY: identity is CARRIED (the glow bound it at capture), never
 * derived. No diarizer, no post-hoc window-match.
 */
import { SpeakerStreamManager, rms, type SpeakerStreamManagerConfig } from './speaker-streams.js';
import type { TranscriptionResult } from '@vexa/transcribe-whisper';
import type { TranscriptSegment, TranscriptSink } from './contracts/transcript-v1.js';

export interface GmeetPipelineOptions {
  /** One Whisper round-trip (stt.v1). language is baked into the closure by the host. */
  transcribe: (pcm: Float32Array, prompt?: string) => Promise<TranscriptionResult>;
  /** Where transcript.v1 segments + drafts land (consumer = collector/rendering). */
  sink: TranscriptSink;
  /** Label for a turn whose onset had no single confident glow. Default 'Speaker'. */
  unknownLabel?: string;
  /** SpeakerStreamManager tuning (turn gating / confirmation). */
  config?: SpeakerStreamManagerConfig;
  /** Silence gap (ms) on a channel that ends its turn (→ re-bind on the next onset). Default 1000. */
  onsetGapMs?: number;
  /** A channel's turn closes when another channel speaks after this one has been quiet this long (ms),
   *  so a reply between two of a speaker's sentences sits between them. Default 1000: in real meetings
   *  a speaker who resumes within ~1 s of their own silence is mostly mid-sentence. */
  handoverQuietMs?: number;
  /** Keep a speaker's turn open when the same glow name continues on another channel within onsetGapMs. */
  hopMerge?: boolean;
  /** Surface a transcribe FAILURE (P18: fail loud + attributable). The pipeline still
   *  degrades gracefully (empty turn) so it doesn't wedge, but it reports the fault here
   *  so the host can make it observable (a /ws health frame, telemetry, lifecycle) instead
   *  of a silent "no transcript". Receives the thrown value (e.g. a TranscriptionError). */
  onError?: (fault: unknown) => void;
}

export interface GmeetPipeline {
  /** One capture.v1 frame: CHANNEL index + glow NAME (undefined ⇒ no single glow now). */
  feedAudio(channel: number, glowName: string | undefined, pcm: Float32Array, tsMs: number): void;
  flush(): Promise<void>;
  dispose(): Promise<void>;
  /** Who spoke when: every named channel-turn so far (epoch seconds), whether or not STT produced text. */
  speakerTurns(): SpeakerTurn[];
}

export interface SpeakerTurn { speaker: string; start: number; end: number }

/** A frame peaking under this is quiet: gmeet-capture's silence gate uses the same level, so such frames
 *  arrive only as the room tone it keeps after a speaker's last loud chunk (hangoverMs, 1.5 s). */
const QUIET_PEAK = 0.005;
/** A frame at this RMS is someone speaking — well above room tone, so a click or hiss on another
 *  channel does not close a turn. */
const SPEECH_RMS = 0.01;
const peakOf = (pcm: Float32Array): number => {
  let m = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > m) m = a; }
  return m;
};

export function createGmeetPipeline(opts: GmeetPipelineOptions): GmeetPipeline {
  const UNKNOWN = opts.unknownLabel ?? 'Speaker';
  const ONSET_GAP = opts.onsetGapMs ?? 1000;
  const HANDOVER_QUIET = opts.handoverQuietMs ?? 1000;
  const HOP_MERGE = opts.hopMerge ?? (process.env.BOT_GMEET_HOP_MERGE !== '0');
  const mgr = new SpeakerStreamManager(opts.config);
  const inflight = new Set<Promise<void>>();
  // Per channel: the CURRENT turn's stream key, bound name, last-audio time. Hop-merge can map one
  // turn from several channels, so turn numbers live in their own per-channel counter: keys never repeat.
  // loudMs: the turn's last frame above QUIET_PEAK — its speaker's last sound, not the capture's room tone.
  const chan = new Map<number, { key: string; name: string; startMs: number; lastMs: number; loudMs: number }>();
  const turnCount = new Map<number, number>();
  /** Channels whose turn closed on a handover: their room tone is dropped until they speak again. */
  const handedOver = new Set<number>();
  const usedElsewhere = (channel: number, st: object) => [...chan.entries()].some(([c, o]) => c !== channel && o === st);
  const turns: SpeakerTurn[] = [];
  const recordTurn = (st: { name: string; startMs: number; lastMs: number }) => {
    if (st.name !== UNKNOWN) turns.push({ speaker: st.name, start: st.startMs / 1000, end: st.lastMs / 1000 });
  };

  // Emit the SEALED transcript.v1 shape (snake_case, segment_id + completed, source
  // in the contract's enum) — the pipeline IS the transcript.v1 producer, so its
  // output conforms to meetings/contracts/transcript.v1 (pinned by the replay golden).
  const segOf = (speakerName: string, key: string, text: string, startMs: number, endMs: number, completed: boolean, lang?: string): TranscriptSegment => {
    const named = speakerName !== UNKNOWN;
    return {
      segment_id: `${key}:${Math.round(startMs)}`,
      speaker: speakerName, speaker_key: key, text,
      start: startMs / 1000, end: endMs / 1000, completed, words: [],
      language: lang ?? null,
      source: named ? 'glow-bound' : 'provisional-cluster-id',
      confidence: named ? 1 : 0,
    };
  };

  // The window's language off the stt.v1 result: the per-call detection in auto mode, or the
  // invocation-forced code (baked into the transcribe closure, echoed back by the service).
  // 'unknown' is the client's no-detection sentinel, not an ISO code — NULL stays honest.
  const langOf = (l: string | undefined): string | undefined =>
    l && l !== 'unknown' ? l : undefined;

  mgr.onSegmentReady = (speakerId, _name, audio) => {
    const p = (async () => {
      try {
        const r = await opts.transcribe(audio, mgr.getLastConfirmedText(speakerId) || undefined);
        const segs = r?.segments;
        mgr.handleTranscriptionResult(speakerId, (r?.text || '').trim(), segs?.[segs.length - 1]?.end, segs, langOf(r?.language));
      } catch (e) {
        opts.onError?.(e);                          // P18: report the fault, don't swallow it…
        mgr.handleTranscriptionResult(speakerId, '');   // …but still free the turn (graceful degrade)
      }
    })();
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  };

  mgr.onSegmentConfirmed = (speakerId, speakerName, text, startMs, endMs, _segmentId, lang) => {
    if (!text.trim()) return;
    opts.sink.segment(segOf(speakerName, speakerId, text, startMs, endMs, true, lang));
  };
  mgr.onSegmentPending = (speakerId, speakerName, text, startMs, lang) => {
    opts.sink.draft?.({ ...segOf(speakerName, speakerId, text, startMs, startMs, false, lang), confidence: 0 });
  };

  const settle = async () => { while (inflight.size) await Promise.all([...inflight]); };
  // Close a finished turn: final-submit + emit (name is fixed on the key, so the late
  // transcribe can't be mislabeled), then free the stream after it has long settled.
  const closeTurn = (st: { key: string; name: string; startMs: number; lastMs: number }) => {
    recordTurn(st);
    const key = st.key;
    void mgr.flushSpeaker(key, true).catch(() => { /* nothing owed */ });
    const t = setTimeout(() => mgr.removeSpeaker(key), 12000);
    (t as { unref?: () => void }).unref?.();   // don't keep the process alive for cleanup
  };
  // HANDOVER: `channel` speaks while another channel's speaker has been quiet HANDOVER_QUIET — they
  // finished, so close their turn now. The capture keeps feeding their room tone for 1.5 s, which
  // hides a pause of up to 2.5 s from the silence gap: without this, their next words after a reply
  // ("Yes.") land in the same turn, whose segment then starts before the reply. Speech over speech
  // (overlap, a backchannel while they talk) never closes a turn: their loudMs stays recent.
  const handOver = (channel: number, glowName: string | undefined, tsMs: number) => {
    const own = chan.get(channel);
    const closing = new Set<{ key: string; name: string; startMs: number; lastMs: number; loudMs: number }>();
    for (const [c, o] of chan) {
      if (c === channel || o === own || tsMs - o.loudMs < HANDOVER_QUIET) continue;
      // Same-speaker channel hop (HOP_MERGE): don't close the speaker's own turn on another channel.
      if (HOP_MERGE && glowName && glowName !== UNKNOWN && o.name === glowName && tsMs - o.lastMs <= ONSET_GAP) continue;
      chan.delete(c);
      handedOver.add(c);
      closing.add(o);
    }
    for (const o of closing) closeTurn(o);
  };

  return {
    feedAudio: (channel, glowName, pcm, tsMs) => {
      const loud = peakOf(pcm) > QUIET_PEAK;
      if (loud && rms(pcm) >= SPEECH_RMS) handOver(channel, glowName, tsMs);
      if (handedOver.has(channel)) {
        if (!loud) return;               // the closed turn's room tone: the next turn opens on speech
        handedOver.delete(channel);
      }
      let st = chan.get(channel);
      // A channel-turn ends on EITHER a silence gap OR a confident glow-name CHANGE.
      // The glow-change case is the one overlap breaks: a channel rotates to a new
      // speaker mid-stream with NO silence gap, so the gap alone would hold the stale
      // name (the Галина→Зоя mislabel). A different single glow IS the rotation signal.
      const gapOnset = !!st && tsMs - st.lastMs > ONSET_GAP;
      const glowRotation = !!st && !!glowName && st.name !== UNKNOWN && glowName !== st.name;
      if (!st || gapOnset || glowRotation) {
        // Same-speaker channel hop (default on; BOT_GMEET_HOP_MERGE=0 disables): Meet reassigns its audio slots
        // mid-sentence, so the SAME glow name continues on another channel with no pause.
        // Keep that turn open (route this channel into it) instead of cutting a fresh
        // sub-2 s window for Whisper.
        if (HOP_MERGE && glowName && glowName !== UNKNOWN) {
          const cont = [...chan.entries()].find(([c, o]) => c !== channel && o.name === glowName && tsMs - o.lastMs <= ONSET_GAP);
          if (cont) {
            if (st && st !== cont[1] && !usedElsewhere(channel, st)) closeTurn(st);
            st = cont[1];
            chan.set(channel, st);
            st.lastMs = tsMs;
            if (loud) st.loudMs = tsMs;
            mgr.feedAudio(st.key, pcm, tsMs);
            return;
          }
        }
        // TURN ONSET / rotation: close the previous turn and open a fresh stream named
        // from the glow lit RIGHT NOW (fixed for the turn — held through overlap below).
        if (st && !usedElsewhere(channel, st)) closeTurn(st);
        const turn = (turnCount.get(channel) ?? 0) + 1;
        turnCount.set(channel, turn);
        const key = `ch-${channel}:${turn}`;
        st = { key, name: glowName || UNKNOWN, startMs: tsMs, lastMs: tsMs, loudMs: tsMs };
        chan.set(channel, st);
        mgr.addSpeaker(key, st.name);
      } else if (st.name === UNKNOWN && glowName) {
        // Onset was during overlap (no single glow) → opened UNKNOWN; a confident single
        // glow has now appeared early in the turn → adopt it (upgrade unknown→name only).
        st.name = glowName;
        mgr.updateSpeakerName(st.key, glowName);
      }
      st.lastMs = tsMs;
      if (loud) st.loudMs = tsMs;
      mgr.feedAudio(st.key, pcm, tsMs);
    },
    flush: async () => { for (const st of chan.values()) await mgr.flushSpeaker(st.key, true); await settle(); },
    speakerTurns: () => turns.slice(),
    dispose: async () => {
      for (const st of new Set(chan.values())) recordTurn(st);
      for (const st of chan.values()) await mgr.flushSpeaker(st.key, true);
      await settle();
      mgr.removeAll();
      await opts.sink.finalize();
    },
  };
}
