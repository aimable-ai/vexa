/**
 * PCM as base64 16-bit samples, for the hop from the page to the bot process (a plain number[] costs
 * a lot of CPU as JSON). Transcription gets 16-bit audio anyway: this uses the same rounding as
 * @vexa/whisper's float32ToWav, so the audio it receives stays identical to the bit.
 */
export function pcmToBase64(pcm: Float32Array): string {
  const samples = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    samples[i] = Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
  }
  const bytes = new Uint8Array(samples.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]);
  }
  return btoa(binary);
}
