// src/lib/kokoroVoices.js
// Voices served by the local Kokoro TTS server (kokoro-main/kokoro).
// Safe to import in the browser: ids and labels only.

export const KOKORO_VOICE_ID_PATTERN = /^[a-z0-9_-]{2,48}$/i;

// Saad's cloned voice is the only voice. The id stays "sadaqat" because the voice
// server routes that id to the fine-tuned StyleTTS 2 model (Kokoro voicepack as
// fallback). Any other saved id, such as an old "am_michael", normalizes to it.
export const KOKORO_VOICES = [
  { id: "sadaqat", label: "Saad (custom cloned voice)" },
];

export const KOKORO_VOICE_IDS = new Set(KOKORO_VOICES.map((v) => v.id));

/** Default voice for the entire desk: the Kokoro voicepack trained on Sadaqat.ogg. */
export const DEFAULT_KOKORO_VOICE = "sadaqat";

export function isKokoroVoiceId(value) {
  const candidate = String(value || "").trim().toLowerCase();
  return KOKORO_VOICE_IDS.has(candidate);
}

/**
 * Legacy configs saved before the move to local Kokoro hold Fish Audio 32-hex ids,
 * Amazon Polly names ("Joanna"), or OpenAI Realtime names ("marin"). Normalize any
 * unrecognized voice id to the default trained "sadaqat" voice.
 */
export function normalizeKokoroVoice(value) {
  const candidate = String(value || "").trim().toLowerCase();
  return isKokoroVoiceId(candidate) ? candidate : DEFAULT_KOKORO_VOICE;
}
