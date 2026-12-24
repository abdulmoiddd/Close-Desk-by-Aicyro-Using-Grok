// src/pages/api/voice-health.js
// Reports readiness of the local STT (faster-whisper) and Kokoro TTS server.
import { checkLocalVoiceHealth, getLocalVoiceBaseUrl } from "../../lib/localVoice";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const health = await checkLocalVoiceHealth();
    return res.status(200).json({
      ok: true,
      voice_server: getLocalVoiceBaseUrl(),
      llm_model: process.env.OPENAI_LLM_MODEL || "gpt-4.1-mini",
      ...health,
    });
  } catch (error) {
    return res.status(503).json({
      ok: false,
      voice_server: getLocalVoiceBaseUrl(),
      error: error?.message || "Local voice server unreachable",
    });
  }
}
