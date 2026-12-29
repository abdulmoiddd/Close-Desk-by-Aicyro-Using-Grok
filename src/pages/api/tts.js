// src/pages/api/tts.js
// Text to speech through local Kokoro-82M (kokoro-main/kokoro), defaulting to
// the custom "sadaqat" voicepack trained on Sadaqat.ogg.
import { withApiLogger } from "../../lib/apiMiddleware";
import { resolveTenantId } from "../../lib/tenantResolver";
import { recordAuthoritativeAiTrace } from "../../lib/aiTracer";
import { localSynthesize, resolveKokoroVoice } from "../../lib/localVoice";
import {
  validateRequestBodySize,
  acquireConcurrencySlot,
  checkAndReserveBudget,
} from "../../lib/publicEndpointGuard";

export const config = {
  api: {
    bodyParser: {
      sizeLimit: "16kb",
    },
  },
};

const MAX_TTS_CHARS = 1000;

function cleanForSpeech(text) {
  return String(text)
    .replace(/\|/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function handler(req, res, apiLogger) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" });
  }

  // 1. Enforce 16KB body size cap (returns 413)
  if (!validateRequestBodySize(req, res, 16384)) return;

  const { text, voiceId, speed, fast } = req.body || {};

  // 2. Validate payload fields (returns 400)
  if (!text || typeof text !== "string" || text.trim().length === 0) {
    return res.status(400).json({ error: "text required as a non-empty string", code: "INVALID_PAYLOAD" });
  }
  if (text.length > MAX_TTS_CHARS) {
    return res.status(400).json({ error: `text exceeds maximum length of ${MAX_TTS_CHARS} characters`, code: "INVALID_PAYLOAD" });
  }

  const spoken = cleanForSpeech(text);
  if (!spoken) {
    return res.status(400).json({ error: "text has nothing to speak", code: "INVALID_PAYLOAD" });
  }

  const tenantId = resolveTenantId(req) || "default";

  // 3. Concurrency check (returns 429)
  const concurrency = acquireConcurrencySlot(tenantId, 8);
  if (!concurrency.allowed) {
    return res.status(429).json({ error: concurrency.error, code: "CONCURRENCY_LIMIT_EXCEEDED", tenantId });
  }

  // 4. Budget check & reservation (returns 429)
  const budget = checkAndReserveBudget(tenantId, 200);
  if (!budget.allowed) {
    concurrency.release();
    return res.status(429).json({ error: budget.error, code: budget.code, tenantId });
  }

  const startTime = Date.now();
  const resolvedVoice = resolveKokoroVoice(voiceId);

  try {
    const upstream = await localSynthesize(spoken, {
      voiceId: resolvedVoice,
      speed: typeof speed === "number" && Number.isFinite(speed) ? speed : 1.0,
      fast: fast === true, // first short piece of a voice reply: fewer steps, ready sooner
    });
    const wavBuffer = Buffer.from(await upstream.arrayBuffer());
    const duration_ms = Date.now() - startTime;

    budget.commit(0);
    concurrency.release();

    recordAuthoritativeAiTrace({
      provider: "local-kokoro",
      model: resolvedVoice,
      tenantId,
      sessionId: req.body?.session_id || "tts_preview",
      operation: "tts",
      usage: {
        total_tokens: "unknown",
        prompt_tokens: "unknown",
        completion_tokens: "unknown",
        characters: spoken.length,
      },
      status: "completed",
      estimatedCostUsd: 0,
      duration_ms,
    });

    res.setHeader("Server-Timing", `kokoro;dur=${duration_ms}`);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "audio/wav");
    res.setHeader("Content-Length", String(wavBuffer.length));
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(wavBuffer);
  } catch (error) {
    budget.commit(0);
    concurrency.release();
    apiLogger.error("Local Kokoro TTS Error:", error);
    if (error?.code === "VOICE_TIMEOUT" || error?.name === "TimeoutError") {
      return res.status(504).json({ error: "The voice server took too long to respond.", code: "VOICE_TIMEOUT" });
    }
    res.status(502).json({ error: "Local Kokoro Text-to-Speech failed. Ensure the local voice server is running." });
  }
}

export default withApiLogger(handler, "tts-API");
