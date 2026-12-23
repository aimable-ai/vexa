import type { BrowserContext } from '@vexa/remote-browser';

/** Drops Microsoft's WASM audio decoder rollout; it needs SharedArrayBuffer, which the Teams guest page lacks. */
export function dropWasmAudio(config: any): boolean {
  const media = config?.SkypeWebMedia?.mediaAgent;
  if (!media?.useInsertableStreams) return false;
  delete media.useInsertableStreams;
  delete media.webrtcEnableNewAudioRenderer;
  return true;
}

export async function keepNativeTeamsAudio(context: BrowserContext): Promise<void> {
  await context.route(/^https:\/\/config\.teams\.microsoft\.com\/config\//, async (route) => {
    try {
      const response = await route.fetch();
      const json = await response.json();
      if (!dropWasmAudio(json)) return await route.fulfill({ response });
      console.log('[bot] teams: dropped the WASM audio decoder rollout');
      await route.fulfill({ response, json });
    } catch {
      await route.continue().catch(() => { /* already handled or page closed */ });
    }
  });
}

export const NO_AUDIO_SPEAKING_SIGNALS = 10;

/** Logs once when Teams keeps showing someone speaking and no audio has ever arrived (deploy/aimable/no_audio_alert.sh greps it). */
export function createNoAudioAlarm(log: (m: string) => void = console.error) {
  let heard = false;
  let signals = 0;
  return {
    audio(): void { heard = true; },
    speaking(): void {
      if (!heard && ++signals === NO_AUDIO_SPEAKING_SIGNALS) log(`[bot] NO AUDIO: ${signals} speaking signals and not one audio frame`);
    },
  };
}
