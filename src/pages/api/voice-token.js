// src/pages/api/voice-token.js
// Gives a voice call a short-lived token so the browser can send speech-to-text and
// text-to-speech requests straight to the voice server (Modal), skipping the extra
// hop through this site. VOICE_SERVER_TOKEN itself never leaves the server: the call
// token is an HMAC of "<expiry>.<session id>" signed with it, which the voice server
// checks and accepts for /v1/stt and /v1/tts only, until it expires.
// If anything here is unavailable, the browser keeps using /api/voice-stt and /api/tts.
import crypto from "crypto";
import { withApiLogger } from "../../lib/apiMiddleware";
import { getLocalVoiceBaseUrl } from "../../lib/localVoice";

const TOKEN_TTL_S = 30 * 60; // a call refreshes it before it runs out
const isValidSessionId = (id) => /^lead_\d+_[a-z0-9]{5,10}$/i.test(id);

async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }
  res.setHeader("Cache-Control", "no-store");

  const sessionId = String(req.body?.session_id || "");
  if (!isValidSessionId(sessionId)) {
    return res.status(400).json({ error: "A valid session id is required.", code: "INVALID_SESSION" });
  }
  if (process.env.VOICE_DIRECT === "0") return res.status(200).json({ direct: false });

  const url = getLocalVoiceBaseUrl();
  const secret = String(process.env.VOICE_SERVER_TOKEN || "").trim();
  const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(url);
  // A public voice server must be https (a https page cannot call http) and must check tokens.
  if (!isLocal && (!url.startsWith("https://") || !secret)) {
    return res.status(200).json({ direct: false });
  }

  const expiresAt = Math.floor(Date.now() / 1000) + TOKEN_TTL_S;
  const token = secret
    ? `${expiresAt}.${sessionId}.${crypto.createHmac("sha256", secret).update(`${expiresAt}.${sessionId}`).digest("hex")}`
    : "";
  return res.status(200).json({ direct: true, url, token, expires_at: expiresAt });
}

export default withApiLogger(handler, "Voice-Token-API");
