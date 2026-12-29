// src/lib/localVoice.js
// Server-only client for the local Python voice service:
//   - Local STT: faster-whisper (POST /v1/stt)
//   - Local TTS: Kokoro-82M using kokoro-main/kokoro with trained Sadaqat voicepack (POST /v1/tts)

import {
  DEFAULT_KOKORO_VOICE,
  normalizeKokoroVoice,
} from "./kokoroVoices";

export { DEFAULT_KOKORO_VOICE };

const DEFAULT_LOCAL_VOICE_URL = "http://127.0.0.1:8000";

export function getLocalVoiceBaseUrl() {
  return String(process.env.LOCAL_VOICE_SERVER_URL || DEFAULT_LOCAL_VOICE_URL).replace(/\/+$/, "");
}

// Netlify ends a function after about 10 seconds, so each call to the voice server
// gets its own deadline and fails with a clear VOICE_TIMEOUT instead of being cut off.
const DEFAULT_TIMEOUT_MS = 8000;
const HEALTH_TIMEOUT_MS = 3000;

function voiceTimeoutMs() {
  const n = Number(process.env.LOCAL_VOICE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

// Shared secret checked by the voice server on /v1/* (VOICE_SERVER_TOKEN on both sides).
function authHeaders() {
  const token = String(process.env.VOICE_SERVER_TOKEN || "").trim();
  return token ? { "X-Voice-Token": token } : {};
}

async function voiceFetch(path, init, label, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await fetch(`${getLocalVoiceBaseUrl()}${path}`, {
      ...init,
      headers: { ...authHeaders(), ...(init.headers || {}) },
      signal,
    });
  } catch (error) {
    if (timeout.aborted) {
      const err = new Error(`${label} timed out after ${timeoutMs} ms`);
      err.code = "VOICE_TIMEOUT";
      throw err;
    }
    throw error;
  }
}

export function resolveKokoroVoice(voiceId) {
  const candidate = String(voiceId || "").trim().toLowerCase();
  if (candidate) {
    const normalized = normalizeKokoroVoice(candidate);
    if (normalized === candidate) return normalized;
  }
  const fromEnv = String(process.env.KOKORO_DEFAULT_VOICE || "").trim().toLowerCase();
  return normalizeKokoroVoice(fromEnv || DEFAULT_KOKORO_VOICE);
}

async function readError(response, label) {
  const body = await response.text().catch(() => "");
  const error = new Error(`${label} ${response.status}: ${body.slice(0, 300)}`);
  error.status = response.status;
  return error;
}

/**
 * Local Speech-to-Text via faster-whisper.
 * `audio` is a Buffer holding a complete WAV/OGG/MP3 utterance.
 */
export async function localTranscribe(
  audio,
  { filename = "speech.wav", mimeType = "audio/wav", language = "en", signal } = {},
) {
  const formData = new FormData();
  formData.append("audio", new Blob([audio], { type: mimeType }), filename);
  if (language) formData.append("language", language);

  const response = await voiceFetch("/v1/stt", { method: "POST", body: formData, signal }, "Local STT", voiceTimeoutMs());
  if (!response.ok) throw await readError(response, "Local STT");

  const data = await response.json();
  return typeof data?.text === "string" ? data.text.trim() : "";
}

/**
 * Local Text-to-Speech via Kokoro-82M (default voice: trained "sadaqat").
 * Returns the raw fetch Response (audio/wav) so callers can stream bytes directly.
 */
export async function localSynthesize(
  text,
  { voiceId, speed = 1.0, fast = false, signal } = {},
) {
  const voice = resolveKokoroVoice(voiceId);
  const response = await voiceFetch(
    "/v1/tts",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice, speed, fast: Boolean(fast) }),
      signal,
    },
    "Local Kokoro TTS",
    voiceTimeoutMs(),
  );
  if (!response.ok) throw await readError(response, "Local Kokoro TTS");
  return response;
}

/**
 * Health check against the local Python voice service.
 */
export async function checkLocalVoiceHealth(signal) {
  const response = await voiceFetch("/health", { method: "GET", signal }, "Local Voice Health", HEALTH_TIMEOUT_MS);
  if (!response.ok) throw await readError(response, "Local Voice Health");
  return response.json();
}
