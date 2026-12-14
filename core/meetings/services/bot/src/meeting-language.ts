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
/** Bounded LRU of recent windows so interleaved speaker streams don't defeat resubmit deduplication. */
const RECENT_WINDOWS = 12;

interface RecentWindow {
  sig: number[] | null;
  prefix: string;
  lang: string;
  words: number;
}

export class MeetingLanguage {
  private settled: string | undefined;
  private leader: string | undefined;
  private tally: Record<string, number> = {};
  private recent: RecentWindow[] = [];

  constructor(private readonly log: (m: string) => void = console.log) {}

  /** Sample 8 points across the first 0.5 s of PCM to recognize growing resubmissions of the same window. */
  private audioHead(pcm: Float32Array): number[] | null {
    const span = Math.min(pcm.length, SAMPLE_RATE / 2);
    if (span < 8) return null;
    const step = Math.floor(span / 8);
    const sig: number[] = [];
    let energy = 0;
    for (let i = 0; i < 8; i++) {
      const v = pcm[i * step];
      sig.push(v);
      energy += Math.abs(v);
    }
    return energy > 1e-6 ? sig : null;
  }

  private sameAudioHead(a: number[] | null, b: number[] | null): boolean {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > 1e-6) return false;
    }
    return true;
  }

  /** The language to send with this window; none for a long window while unsettled, so Cohere detects it. */
  forWindow(pcm: Float32Array): string | undefined {
    if (this.settled) return this.settled;
    return pcm.length >= MIN_SEC * SAMPLE_RATE ? undefined : this.leader;
  }

  /** The decode of a window sent without a language: a long window's words count for the language Cohere
   *  detected (short windows detect unreliably). Growing 2 s resubmissions of the same window only count
   *  their newly added words so 25 s of opening small talk cannot multiply to SETTLE_WORDS. */
  count(pcm: Float32Array, r: Pick<TranscriptionResult, 'text' | 'language' | 'language_probability'>): void {
    if (pcm.length < MIN_SEC * SAMPLE_RATE) return;
    const language = r.language?.toLowerCase() ?? '';
    const tokens = (r.text ?? '').split(/\s+/).filter(Boolean);
    const words = tokens.length;
    if (this.settled || !COHERE_LANGUAGES.has(language) || (r.language_probability ?? 0) < MIN_PROB || !words) return;
    const head = this.audioHead(pcm);
    const prefixTokens = tokens.slice(0, 3).map((t) => t.toLowerCase());
    const prefix = prefixTokens.length === 3 && new Set(prefixTokens).size > 1 ? prefixTokens.join(' ') : '';
    let matchIdx = -1;
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const entry = this.recent[i];
      if (entry.lang !== language) continue;
      const sigMatch = this.sameAudioHead(head, entry.sig);
      const prefixMatch = (head === null || entry.sig === null) && prefix !== '' && prefix === entry.prefix;
      if (sigMatch || prefixMatch) {
        matchIdx = i;
        break;
      }
    }
    let added: number;
    if (matchIdx >= 0) {
      const [entry] = this.recent.splice(matchIdx, 1);
      added = Math.max(0, words - entry.words);
      entry.words = Math.max(entry.words, words);
      if (head !== null) entry.sig = head;
      if (prefix !== '') entry.prefix = prefix;
      this.recent.push(entry);
    } else {
      added = words;
      this.recent.push({ sig: head, prefix, lang: language, words });
      if (this.recent.length > RECENT_WINDOWS) this.recent.shift();
    }
    if (added <= 0) return;
    this.tally[language] = (this.tally[language] ?? 0) + added;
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
