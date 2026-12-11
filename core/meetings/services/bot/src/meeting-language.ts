/**
 * The language of a meeting that has none configured, for Cohere live windows.
 *
 * Cohere detects the language of each request sent without one (`language` + `language_probability`),
 * reliably on windows of MIN_SEC or more. While the meeting language is unsettled, long windows go
 * without a language and each detection counts its words; short windows get the leading language,
 * used from PICK_WORDS on. The leader settles at SETTLE_WORDS: real meetings open with small talk in
 * another language (a Dutch meeting with English chit-chat), which the first 40 words would lock in.
 * Only languages Cohere accepts and sure detections count.
 */
import type { TranscriptionResult } from '@vexa/transcribe-whisper';

const SAMPLE_RATE = 16000;
/** Shorter windows detect unreliably. */
const MIN_SEC = 4;
const PICK_WORDS = 40;
const SETTLE_WORDS = 150;
const MIN_PROB = 0.5;
/** The languages cohere-transcribe accepts; anything else would be refused. */
const COHERE_LANGUAGES = new Set(['ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh']);

export class MeetingLanguage {
  private settled: string | undefined;
  private leader: string | undefined;
  private tally: Record<string, number> = {};

  constructor(private readonly log: (m: string) => void = console.log) {}

  /** The language to send with this window; none for a long window while unsettled, so Cohere detects it. */
  forWindow(pcm: Float32Array): string | undefined {
    if (this.settled) return this.settled;
    return pcm.length >= MIN_SEC * SAMPLE_RATE ? undefined : this.leader;
  }

  /** The decode of a window sent without a language: a long window's words count for the language Cohere
   *  detected (short windows detect unreliably). */
  count(pcm: Float32Array, r: Pick<TranscriptionResult, 'text' | 'language' | 'language_probability'>): void {
    if (pcm.length < MIN_SEC * SAMPLE_RATE) return;
    const language = r.language?.toLowerCase() ?? '';
    const words = (r.text ?? '').split(/\s+/).filter(Boolean).length;
    if (this.settled || !COHERE_LANGUAGES.has(language) || (r.language_probability ?? 0) < MIN_PROB || !words) return;
    this.tally[language] = (this.tally[language] ?? 0) + words;
    const total = Object.values(this.tally).reduce((a, b) => a + b, 0);
    if (total < PICK_WORDS) return;
    const [leader, leaderWords] = Object.entries(this.tally).sort((a, b) => b[1] - a[1])[0];
    this.leader = leader;
    // Require the leader itself to clear SETTLE_WORDS with a clear dominance margin so opening small talk
    // in another language (e.g. 80 English words + 70 Dutch words) never locks the meeting prematurely.
    if (leaderWords < SETTLE_WORDS || leaderWords / total < 0.7) return;
    this.settled = this.leader;
    this.log(`[bot] stt: meeting language ${this.settled} (${JSON.stringify(this.tally)} words)`);
  }
}
