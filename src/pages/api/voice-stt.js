// src/pages/api/voice-stt.js
// Speech to text for the voice agent. The browser records one utterance, encodes it
// as WAV and POSTs the raw bytes here; the audio is transcribed locally via
// faster-whisper on the local voice server (no third-party STT API).
import { withApiLogger } from "../../lib/apiMiddleware";
import { resolveTenantId } from "../../lib/tenantResolver";
import { recordAuthoritativeAiTrace } from "../../lib/aiTracer";
import { localTranscribe } from "../../lib/localVoice";
import {
  validateRequestBodySize,
  acquireConcurrencySlot,
  checkAndReserveBudget,
} from "../../lib/publicEndpointGuard";

// 16 kHz mono 16-bit WAV is ~32 KB per second, so 2 MB covers more than a minute.
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const MIN_AUDIO_BYTES = 1024;

export const config = {
  api: {
    bodyParser: false,
  },
};

const isValidSessionId = (id) => /^lead_\d+_[a-z0-9]{5,10}$/i.test(id);

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error("Audio too large");
      error.code = "PAYLOAD_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handler(req, res, apiLogger) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }
  if (!validateRequestBodySize(req, res, MAX_AUDIO_BYTES)) return;

  const sessionId = String(req.headers["x-voice-session"] || "");
  if (!isValidSessionId(sessionId)) {
    return res.status(400).json({ error: "A valid session id is required.", code: "INVALID_SESSION" });
  }

  const tenantId = resolveTenantId(req) || "default";

  const concurrency = acquireConcurrencySlot(tenantId, 8);
  if (!concurrency.allowed) {
    return res.status(429).json({ error: concurrency.error, code: "CONCURRENCY_LIMIT_EXCEEDED", tenantId });
  }
  const budget = checkAndReserveBudget(tenantId, 100);
  if (!budget.allowed) {
    concurrency.release();
    return res.status(429).json({ error: budget.error, code: budget.code, tenantId });
  }

  const startTime = Date.now();
  try {
    const audio = await readBody(req, MAX_AUDIO_BYTES);
    if (audio.length < MIN_AUDIO_BYTES) {
      budget.commit(0);
      concurrency.release();
      return res.status(200).json({ text: "" });
    }

    const text = await localTranscribe(audio, { filename: "speech.wav", mimeType: "audio/wav" });
    const duration_ms = Date.now() - startTime;

    budget.commit(0);
    concurrency.release();

    recordAuthoritativeAiTrace({
      provider: "local-whisper",
      model: process.env.LOCAL_STT_MODEL || "faster-whisper",
      tenantId,
      sessionId,
      operation: "stt",
      usage: { total_tokens: "unknown", prompt_tokens: "unknown", completion_tokens: "unknown", audio_bytes: audio.length },
      status: "completed",
      estimatedCostUsd: 0,
      duration_ms,
    });

    return res.status(200).json({ text, duration_ms });
  } catch (error) {
    budget.commit(0);
    concurrency.release();
    if (error.code === "PAYLOAD_TOO_LARGE") {
      return res.status(413).json({ error: "Audio too large", code: "PAYLOAD_TOO_LARGE" });
    }
    apiLogger.error("Local STT Error:", error);
    if (error?.code === "VOICE_TIMEOUT" || error?.name === "TimeoutError") {
      return res.status(504).json({ error: "The voice server took too long to respond.", code: "VOICE_TIMEOUT" });
    }
    return res.status(502).json({ error: "Local speech recognition failed. Ensure the local voice server is running." });
  }
}

export default withApiLogger(handler, "Voice-STT-API");
