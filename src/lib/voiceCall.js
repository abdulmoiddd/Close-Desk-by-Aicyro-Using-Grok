// src/lib/voiceCall.js
// Browser side of the voice agent: microphone capture, voice activity detection,
// and the Local STT (faster-whisper) -> OpenAI LLM (gpt-4.1-mini) -> Local TTS
// (Kokoro-82M trained Sadaqat voice) turn loop. Every call goes through /api routes.

import { generateCorrelationId, fetchWithTrace } from "./tracer";
import { normalizeKokoroVoice } from "./kokoroVoices";

// Speed: during a call the browser sends speech-to-text and text-to-speech straight to
// the voice server with a short-lived call token from /api/voice-token, which skips one
// network hop per request. If that is unavailable or fails, it uses /api/voice-stt and
// /api/tts as before.
const DIRECT_REFRESH_MARGIN_S = 120; // renew the call token this long before it expires
// Short clips in Saad's voice (public/voice/ack/<name>.wav), played the moment the caller's
// words are recognised, so the caller hears a reply while the full answer is still being
// written and spoken. The clip is picked to fit what the caller said, and none of the last
// three is repeated.
const ACK_GROUPS = {
  // The caller describes a problem or something going wrong.
  problem: ["oh-i-see", "i-get-what-you-mean", "right-okay"],
  // The caller asks something.
  question: ["gotcha", "right-okay", "oh-i-see"],
  // A one- or two-word answer such as "yes", "no", "tomorrow".
  short: ["gotcha", "right-okay"],
  // Anything else.
  general: ["gotcha", "makes-sense", "thats-fair", "hmm-interesting", "oh-really", "right-okay", "alright-go-on", "okay-and-then"],
};
const ACK_NAMES = [...new Set(Object.values(ACK_GROUPS).flat())];
const ACK_PROBLEM = /\b(leak\w*|burst|broke|broken|flood\w*|emergenc\w*|not working|doesn'?t work|stopped|problem|issue|miss(ed|ing)?|lost|losing|frustrat\w*|stress\w*|worr\w*|bad|damage\w*|sorry|urgent|no heat|no hot water)\b/i;
const ACK_QUESTION = /(\?\s*$)|^(what|how|when|where|why|who|which|can|could|do|does|did|is|are|will|would|should)\b/i;

function ackGroupFor(userText) {
  const t = String(userText || "").trim();
  if (ACK_PROBLEM.test(t)) return "problem";
  if (ACK_QUESTION.test(t)) return "question";
  if (t.split(/\s+/).filter(Boolean).length <= 2) return "short";
  return "general";
}

function cleanForSpeech(text) {
  return String(text || "").replace(/\|/g, " ").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
}

const TARGET_RATE = 16000;

// --- Voice activity detection tuning ---
const MIN_SPEECH_THRESHOLD = 0.015; // RMS floor so a silent room never triggers
const NOISE_MULTIPLIER = 3.5;       // speech must be this far above the room noise
const BOT_SPEAKING_BOOST = 2.5;     // demand more energy while the agent talks (echo guard)
const START_FRAMES = 2;             // consecutive loud frames (~85 ms each) before speech counts
const END_SILENCE_MS = 400;         // quiet time that ends an utterance (lower = snappier, but cuts off slow talkers)
const MIN_UTTERANCE_MS = 300;       // less voiced audio than this is a cough or click (a short "yes" is ~300 ms)
const MAX_UTTERANCE_MS = 20000;
const PRE_ROLL_FRAMES = 5;          // audio kept from before speech was detected
const ECHO_TAIL_MS = 350;           // echo guard stays on this long after audio stops

// --- Noise filtering ---
// Noise or the agent's own echo used to start a "turn" after ~170 ms of sound, which
// cut the agent off; STT then heard nothing and the call fell back to "Listening..."
// again and again. Now:
const SPEECH_LOW_HZ = 100;          // band-pass on the mic: below is hum, rumble, desk thumps
const SPEECH_HIGH_HZ = 4000;        // above is hiss and clicks; speech is still fully clear
const BARGE_IN_MS = 500;            // speech needed before the agent is cut off mid-reply
// Loudness that barely varies is a fan, AC or hum, not speech. Measured on 85 ms
// frames (std / mean of loudness): fan and hiss 0.03 to 0.08; recorded speech never
// below 0.26 over any 1 s window, but down to 0.11 over 0.5 s, so the drop decision
// waits for 1 s and the earlier barge-in check uses a stricter limit.
const STEADY_NOISE_CV = 0.15;       // over STEADY_WINDOW_FRAMES: steady noise, drop it
const STEADY_WINDOW_FRAMES = 12;    // ~1 s, judged on the latest second so speech after a fan counts
const BARGE_IN_NOISE_CV = 0.08;     // over the first ~0.5 s: too flat to cut the agent off

function loudnessCv(rmsList) {
  const mean = rmsList.reduce((a, b) => a + b, 0) / rmsList.length;
  if (mean <= 0) return 0;
  const sd = Math.sqrt(rmsList.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rmsList.length);
  return sd / mean;
}
const MAX_NOISE_FLOOR = 0.015;      // learned room noise never rises above this (quiet speakers stay heard)

const MAX_TOOL_HOPS = 4;
const WAIT_FOR_AUDIO_MS = 30000; // max time speech is ignored while the first reply audio is being made

// Tools that only persist background context. The agent never needs their result
// to keep talking, so they are acknowledged at once and written in the background.
const SILENT_TOOLS = new Set(["update_prospect_context", "record_privacy_preference"]);

function downsample(float32, fromRate, toRate) {
  if (fromRate === toRate) return float32;
  const ratio = fromRate / toRate;
  const length = Math.floor(float32.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(Math.floor((i + 1) * ratio), float32.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += float32[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

function encodeWav(chunks, sourceRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.length; }

  const samples = downsample(merged, sourceRate, TARGET_RATE);
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (pos, str) => { for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i)); };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);            // PCM
  view.setUint16(22, 1, true);            // mono
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function splitSentences(text) {
  const parts = String(text).match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
  return parts.map((p) => p.trim()).filter(Boolean);
}

export class LocalVoiceCall {
  /**
   * @param {object} opts
   * @param {string} opts.sessionId   lead_<ts>_<hash> id shared with the rest of the widget
   * @param {string} opts.tenantId
   * @param {string} opts.greeting    spoken first, word for word
   * @param {string} [opts.voiceId]   Kokoro voice id (default "sadaqat")
   * @param {() => boolean} opts.getMuted
   * @param {object} opts.on          event callbacks, see emit() uses below
   */
  constructor({ sessionId, tenantId, greeting, voiceId, getMuted, history = [], on = {} }) {
    this.sessionId = sessionId;
    this.tenantId = tenantId;
    this.greeting = greeting;
    this.voiceId = voiceId;
    this.getMuted = getMuted || (() => false);
    this.on = on;

    // OpenAI-format history, always kept valid. It starts with whatever was already said
    // in the text chat or an earlier call, so the agent never asks the same thing twice.
    this.messages = (Array.isArray(history) ? history : [])
      .filter((m) => (m.role === "user" || m.role === "assistant") && String(m.content || "").trim())
      .map((m) => ({ role: m.role, content: String(m.content).trim() }));
    this.versions = null;
    this.stopped = false;
    this.turnId = 0;             // bumped to invalidate any in-flight turn
    this.playbackId = 0;         // bumped to invalidate queued audio
    this.playbackTail = Promise.resolve();
    this.synthTail = Promise.resolve();
    this.currentAudio = null;
    this.playCtx = null;     // long-lived output AudioContext (see playBlob)
    this.speaking = false;
    this.playedOk = false;   // true once any audio has actually played in this call
    this.lastAudioAt = 0;    // when audio last stopped, for the echo guard's tail

    this.stream = null;
    this.ctx = null;
    this.processor = null;
    this.source = null;
    this.sink = null;

    this.noiseFloor = 0.004;
    this.preRoll = [];
    this.recording = null;       // array of Float32Array while an utterance is open
    this.loudFrames = 0;
    this.silenceMs = 0;
    this.utteranceMs = 0;
    this.voicedMs = 0;
    this.turnInFlight = false;
    this.turnStartedAt = 0;      // when the current turn began (for the wait-for-first-audio guard)
    this.metrics = null;
    this.uttMetrics = null;      // metrics of the utterance being recorded
    this.uttRms = [];            // per-frame loudness of that utterance
    this.lastUttRms = [];        // loudness of the last utterance sent to STT
    this.pendingBargeIn = false; // speech started over the agent, not yet long enough to cut it off
  }

  emit(name, ...args) {
    try { this.on[name]?.(...args); } catch (_) { /* a UI callback must never break the call */ }
  }

  headers(extra = {}) {
    return { "x-tenant-id": this.tenantId, ...extra };
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    this.emit("state", "REQUESTING_PERMISSION");
    // Wake the voice GPU now, while the caller answers the microphone prompt, so the
    // greeting and first reply do not wait for it to start. Fire-and-forget.
    fetchWithTrace("/api/voice-health", { method: "GET", timeout: 10000 }, generateCorrelationId()).catch(() => {});
    this.directPromise = this.prepareDirect();
    this.loadAcks();
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("UNSUPPORTED_BROWSER");
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      this.emit("state", "PERMISSION_DENIED");
      this.emit("error", "MIC_PERMISSION", "Microphone access denied or failed", error?.message || error?.name);
      return false;
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      if (this.ctx.state === "suspended") await this.ctx.resume();
      this.source = this.ctx.createMediaStreamSource(this.stream);
      // Speech-band filter: detection and the audio sent to STT both skip hum and hiss.
      this.highpass = this.ctx.createBiquadFilter();
      this.highpass.type = "highpass";
      this.highpass.frequency.value = SPEECH_LOW_HZ;
      this.lowpass = this.ctx.createBiquadFilter();
      this.lowpass.type = "lowpass";
      this.lowpass.frequency.value = SPEECH_HIGH_HZ;
      // ScriptProcessor is deprecated but works in every browser without a separate
      // worklet file; frames are small and the work per frame is trivial.
      this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
      this.processor.onaudioprocess = (e) => this.onFrame(e.inputBuffer.getChannelData(0));
      this.sink = this.ctx.createGain();
      this.sink.gain.value = 0; // the processor only runs while connected; keep it silent
      this.source.connect(this.highpass);
      this.highpass.connect(this.lowpass);
      this.lowpass.connect(this.processor);
      this.processor.connect(this.sink);
      this.sink.connect(this.ctx.destination);
    } catch (error) {
      this.cleanup();
      this.emit("state", "ERROR");
      this.emit("error", "AUDIO_SETUP", "Could not start audio capture", error?.message || error);
      return false;
    }

    this.emit("state", "LISTENING");
    this.emit("started");
    this.warmUp();
    this.sayGreeting();
    return true;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.turnId++;
    this.stopPlayback();
    this.cleanup();
    this.emit("state", "IDLE");
  }

  cleanup() {
    try { this.processor && (this.processor.onaudioprocess = null); } catch (_) {}
    try { this.source?.disconnect(); } catch (_) {}
    try { this.highpass?.disconnect(); } catch (_) {}
    try { this.lowpass?.disconnect(); } catch (_) {}
    try { this.processor?.disconnect(); } catch (_) {}
    try { this.sink?.disconnect(); } catch (_) {}
    try { this.stream?.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { this.ctx?.close(); } catch (_) {}
    try { this.playCtx?.close(); } catch (_) {}
    this.stream = this.ctx = this.processor = this.source = this.sink = this.playCtx = null;
    this.highpass = this.lowpass = null;
  }

  setMuted(muted) {
    if (this.currentAudio) this.currentAudio.muted = muted;
  }

  // ---------------------------------------------------------------------- VAD

  onFrame(input) {
    if (this.stopped) return;
    const frame = new Float32Array(input); // the engine reuses the input buffer
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    const frameMs = (frame.length / this.ctx.sampleRate) * 1000;

    // The guard has to outlast the audio itself: the room still carries the agent's
    // last word for a moment after playback ends, and that echo must not count as
    // the visitor starting to speak.
    const botTalking = this.speaking || Date.now() - this.lastAudioAt < ECHO_TAIL_MS;
    const threshold = Math.max(MIN_SPEECH_THRESHOLD, this.noiseFloor * NOISE_MULTIPLIER) * (botTalking ? BOT_SPEAKING_BOOST : 1);
    const loud = rms > threshold;

    if (!this.recording) {
      if (!loud && !botTalking) this.noiseFloor = Math.min(MAX_NOISE_FLOOR, Math.max(0.002, this.noiseFloor * 0.95 + rms * 0.05));
      this.preRoll.push(frame);
      if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift();

      // The cloned Fish voice takes several seconds to answer. While a reply is still being
      // prepared and nothing has played yet, sounds in the room must not count as the
      // visitor interrupting, or the reply is cancelled before it is ever heard.
      const waitingForFirstAudio = this.turnInFlight && !this.speaking && Date.now() - this.turnStartedAt < WAIT_FOR_AUDIO_MS;
      this.loudFrames = loud && !waitingForFirstAudio ? this.loudFrames + 1 : 0;
      if (this.loudFrames >= START_FRAMES) this.beginUtterance(frameMs);
      return;
    }

    this.recording.push(frame);
    this.utteranceMs += frameMs;
    // Hold the utterance open on anything near speech level, so a soft word
    // between two pauses does not cut the sentence in half. Only these voiced
    // frames feed the steady-noise check, so the closing silence does not count.
    if (rms > threshold * 0.6) { this.silenceMs = 0; this.voicedMs += frameMs; this.uttRms.push(rms); }
    else this.silenceMs += frameMs;

    // A fan or AC never goes quiet, so its "utterance" would stay open for 20 s with the
    // call stuck on Listening. Spot its flat loudness after ~1 s and drop it.
    const recent = this.uttRms.slice(-STEADY_WINDOW_FRAMES);
    if (recent.length >= STEADY_WINDOW_FRAMES && loudnessCv(recent) < STEADY_NOISE_CV) {
      this.dropNoise();
      return;
    }
    if (this.pendingBargeIn && this.voicedMs >= BARGE_IN_MS) {
      const early = this.uttRms.slice(-6);
      if (early.length >= 6 && loudnessCv(early) >= BARGE_IN_NOISE_CV) this.confirmBargeIn();
    }
    if (this.silenceMs >= END_SILENCE_MS || this.utteranceMs >= MAX_UTTERANCE_MS) this.endUtterance();
  }

  /** The open utterance is steady noise: forget it, learn its level, keep the agent going. */
  dropNoise() {
    const rmsList = this.uttRms;
    this.recording = null;
    this.uttMetrics = null;
    this.uttRms = [];
    this.pendingBargeIn = false;
    this.silenceMs = 0;
    this.utteranceMs = 0;
    this.voicedMs = 0;
    this.loudFrames = 0;
    this.learnNoise(rmsList);
    if (!this.turnInFlight && !this.speaking) this.emit("state", "LISTENING");
  }

  beginUtterance(frameMs) {
    // Over the agent (speaking or preparing a reply), a sound only cuts it off once it
    // has lasted BARGE_IN_MS: a cough, a door or the agent's own echo no longer does.
    const overAgent = this.speaking || this.turnInFlight;

    this.recording = [...this.preRoll];
    this.uttRms = [];
    this.preRoll = [];
    this.loudFrames = 0;
    this.silenceMs = 0;
    this.utteranceMs = this.recording.length * frameMs;
    this.voicedMs = START_FRAMES * frameMs;

    this.uttMetrics = {
      turn_id: Date.now().toString(),
      speech_start: Date.now(),
      speech_stop: null, stt_completed: null, llm_done: null, first_audio: null, response_done: null,
      interrupted: false,
      tools: [],
    };
    this.pendingBargeIn = overAgent;
    if (!overAgent) this.emit("speechStarted", { bargeIn: false });
  }

  confirmBargeIn() {
    this.pendingBargeIn = false;
    this.interrupt();
    if (this.uttMetrics) this.uttMetrics.interrupted = true;
    this.emit("state", "INTERRUPTED");
    this.emit("speechStarted", { bargeIn: true });
  }

  /** Raise the learned room noise so a sound that was just rejected does not start a turn again. */
  learnNoise(rmsList) {
    if (!rmsList || rmsList.length === 0) return;
    const sorted = [...rmsList].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const floor = (median / NOISE_MULTIPLIER) * 1.15;
    this.noiseFloor = Math.min(MAX_NOISE_FLOOR, Math.max(this.noiseFloor, floor));
  }

  endUtterance() {
    const chunks = this.recording;
    const durationMs = this.voicedMs;
    const metrics = this.uttMetrics;
    const rmsList = this.uttRms;
    const wasPending = this.pendingBargeIn;
    this.recording = null;
    this.uttMetrics = null;
    this.uttRms = [];
    this.pendingBargeIn = false;
    this.silenceMs = 0;
    this.utteranceMs = 0;
    this.voicedMs = 0;
    this.loudFrames = 0;

    // A sound over the agent that never reached BARGE_IN_MS: the agent keeps going.
    if (wasPending) return;

    if (durationMs < MIN_UTTERANCE_MS) {
      if (!this.turnInFlight) this.emit("state", "LISTENING");
      return;
    }
    // Speech rises and falls from syllable to syllable; a fan, AC or hum stays flat.
    // Short sounds get the stricter limit, since half a second of speech can look flat.
    if (rmsList.length >= 6) {
      const limit = rmsList.length >= STEADY_WINDOW_FRAMES ? STEADY_NOISE_CV : BARGE_IN_NOISE_CV;
      if (loudnessCv(rmsList) < limit) {
        this.learnNoise(rmsList);
        if (!this.turnInFlight) this.emit("state", "LISTENING");
        return;
      }
    }
    this.metrics = metrics;
    this.lastUttRms = rmsList;
    if (metrics) metrics.speech_stop = Date.now();
    this.emit("speechStopped");
    this.processUtterance(chunks, metrics);
  }

  // -------------------------------------------------------------------- turns

  async processUtterance(chunks, metrics) {
    const myTurn = ++this.turnId;
    this.turnInFlight = true;
    this.turnStartedAt = Date.now();
    this.emit("state", "PROCESSING");

    let text = "";
    try {
      const wav = encodeWav(chunks, this.ctx ? this.ctx.sampleRate : 48000);
      const direct = await this.directFetch("/v1/stt", () => {
        const form = new FormData();
        form.append("audio", new Blob([wav], { type: "audio/wav" }), "speech.wav");
        form.append("language", "en");
        return { method: "POST", body: form };
      }, 20000);
      if (myTurn !== this.turnId) return;
      if (direct) {
        ({ text } = await direct.json());
      } else {
        const txId = generateCorrelationId();
        const response = await fetchWithTrace(
          "/api/voice-stt",
          { method: "POST", headers: this.headers({ "Content-Type": "audio/wav", "x-voice-session": this.sessionId }), body: wav, timeout: 20000 },
          txId,
        );
        if (myTurn !== this.turnId) return;
        if (!response.ok) throw new Error(`STT ${response.status}`);
        ({ text } = await response.json());
      }
    } catch (error) {
      if (myTurn !== this.turnId) return;
      this.turnInFlight = false;
      this.emit("error", "STT", "Speech recognition failed", error?.message || error);
      this.emit("state", "LISTENING");
      return;
    }

    if (metrics) metrics.stt_completed = Date.now();
    // Noise, breaths and single stray syllables transcribe to little or nothing.
    const clean = String(text || "").replace(/[^\w\s]/g, "").trim();
    if (!clean) {
      // STT heard no words: this sound was noise, so learn it and stop reacting to it.
      this.learnNoise(this.lastUttRms);
      this.turnInFlight = false;
      this.metrics = null;
      this.emit("state", "LISTENING");
      return;
    }

    this.emit("userTranscript", text.trim());
    this.playAck(myTurn, text);
    await this.runTurn(text.trim(), myTurn, metrics);
  }

  /** A message typed during the call goes through the same brain, minus speech-to-text. */
  async sendText(text) {
    const value = String(text || "").trim();
    if (!value || this.stopped) return;
    this.interrupt();
    const myTurn = ++this.turnId;
    this.turnInFlight = true;
    this.turnStartedAt = Date.now();
    this.metrics = { turn_id: Date.now().toString(), speech_start: Date.now(), speech_stop: Date.now(), stt_completed: Date.now(), llm_done: null, first_audio: null, response_done: null, interrupted: false, tools: [] };
    await this.runTurn(value, myTurn, this.metrics);
  }

  /**
   * Ask the brain for the next message. The reply streams in as it is written, and
   * `onSentence` is called with each complete sentence the moment it exists, so the
   * first one can be on its way to text-to-speech while the model is still writing.
   * Resolves to the final assistant message, or null if the turn was cut off.
   */
  async chatStream(messages, myTurn, onSentence) {
    const txId = generateCorrelationId();
    const response = await fetchWithTrace(
      "/api/voice-chat",
      { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body: JSON.stringify({ session_id: this.sessionId, messages }), timeout: 30000 },
      txId,
    );
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = new Error(body.error || `Voice chat ${response.status}`);
      error.status = response.status;
      throw error;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";   // partial NDJSON line
    let pending = "";    // text not yet handed to onSentence
    let final = null;
    let spokeFirstChunk = false;

    const flushSentences = (force) => {
      // A sentence ends at . ! or ? followed by whitespace (so "2.5" and "Mr." mid-word
      // are not split); at the end of the reply whatever is left is a sentence too.
      const re = /[\s\S]*?[.!?]+["')\]]*\s+/y; // sticky: a match must start where the last ended, so no text is skipped
      let consumed = 0;
      let m;
      while ((m = re.exec(pending)) !== null) {
        const sentence = m[0].trim();
        consumed = re.lastIndex;
        if (sentence) onSentence(sentence);
      }
      if (consumed) spokeFirstChunk = true;
      pending = pending.slice(consumed);

      // Time to first audio is set by how long the first chunk takes to synthesise,
      // and models like to open with one long sentence. Break the very first chunk at
      // its first clause boundary (comma, semicolon, colon) once it has some length.
      if (!spokeFirstChunk && !force) {
        const clause = pending.match(/^(.{16,}?[,;:])\s/s);
        if (clause) {
          onSentence(clause[1].trim());
          pending = pending.slice(clause[0].length);
          spokeFirstChunk = true;
        }
      }
      if (force && pending.trim()) { onSentence(pending.trim()); pending = ""; }
    };

    const handleLine = (line) => {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === "text") { pending += event.delta; flushSentences(false); }
      else if (event.type === "done") { final = event; }
      else if (event.type === "error") { throw new Error(event.error || "Voice chat stream failed"); }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (myTurn !== this.turnId) { reader.cancel().catch(() => {}); return null; }
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        handleLine(buffered.slice(0, nl));
        buffered = buffered.slice(nl + 1);
      }
    }
    if (buffered.trim()) handleLine(buffered);
    flushSentences(true);

    if (!final) throw new Error("Voice chat ended without a reply");
    if (final.versions) { this.versions = final.versions; this.emit("versions", final.versions); }
    if (final.timings) this.emit("serverTimings", final.timings);
    return final.message;
  }

  async runTool(call, metrics) {
    const name = call.function?.name;
    const started = Date.now();
    let args;
    try {
      args = JSON.parse(call.function?.arguments || "{}");
    } catch (_) {
      return { success: false, error: "Invalid JSON arguments" };
    }

    const request = fetchWithTrace(
      "/api/sync-voice",
      { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body: JSON.stringify({ session_id: this.sessionId, tool_name: name, tool_args: args }) },
      generateCorrelationId(),
    ).then((r) => r.json());

    const record = (status) => {
      metrics?.tools.push({ name, duration_ms: Date.now() - started });
      this.emit("tool", { name, args, status, duration_ms: Date.now() - started });
    };

    if (SILENT_TOOLS.has(name)) {
      request.then(() => record("success")).catch(() => this.emit("tool", { name, args, status: "failed" }));
      return { success: true };
    }
    try {
      const result = await request;
      record("success");
      return result;
    } catch (_) {
      this.emit("tool", { name, args, status: "failed" });
      return { success: false, error: "Backend error" };
    }
  }

  async runTurn(userText, myTurn, metrics) {
    this.messages.push({ role: "user", content: userText });
    const base = this.messages.length; // history is rolled back to here if the request fails
    const spoken = []; // playback promises, awaited before the turn is declared finished
    let firstPiece = true; // the first piece of each reply is made with fewer steps so it is ready sooner

    try {
      for (let hop = 0; hop < MAX_TOOL_HOPS; hop++) {
        this.emit("state", "PROCESSING");
        const reply = await this.chatStream(this.messages, myTurn, (sentence) => {
          // Fires mid-stream: synthesis starts now, playback is queued in order.
          if (myTurn === this.turnId) { spoken.push(this.speak(sentence, myTurn, metrics, firstPiece)); firstPiece = false; }
        });
        if (myTurn !== this.turnId || !reply) return;
        if (metrics) metrics.llm_done = Date.now();

        const text = (reply.content || "").trim();
        const calls = reply.tool_calls || [];

        if (calls.length) {
          // Any words before the tool call ("sure, one sec") are already playing,
          // so the tools run without dead air.
          if (text) this.emit("botMessage", text);
          const results = await Promise.all(calls.map((c) => this.runTool(c, metrics)));
          if (myTurn !== this.turnId) return;
          this.messages.push(reply, ...calls.map((c, i) => ({ role: "tool", tool_call_id: c.id, content: JSON.stringify(results[i]) })));
          continue;
        }

        if (text) {
          this.messages.push({ role: "assistant", content: text });
          this.emit("botMessage", text);
        }
        break;
      }
      await Promise.all(spoken);
    } catch (error) {
      if (myTurn !== this.turnId) return;
      this.messages.length = Math.min(this.messages.length, base);
      this.turnInFlight = false;
      this.metrics = null;
      // A failed turn is not a dead call: report it and keep listening.
      this.emit("error", "AI", "Voice agent request failed", error?.message || error);
      this.emit("state", "LISTENING");
      return;
    }

    if (myTurn !== this.turnId) return;
    this.finishTurn(metrics);
  }

  finishTurn(metrics) {
    this.turnInFlight = false;
    if (metrics) {
      metrics.response_done = Date.now();
      this.flushMetrics(metrics);
    }
    this.metrics = null;
    if (!this.stopped) this.emit("state", "LISTENING");
  }

  flushMetrics(m) {
    this.emit("telemetry", {
      turn_id: m.turn_id,
      recording_duration: m.speech_stop && m.speech_start ? m.speech_stop - m.speech_start : null,
      stt_latency: m.stt_completed && m.speech_stop ? m.stt_completed - m.speech_stop : null,
      ai_latency: m.llm_done && m.stt_completed ? m.llm_done - m.stt_completed : null,
      first_audio_latency: m.first_audio && m.llm_done ? m.first_audio - m.llm_done : null,
      total_turn_latency: m.response_done && m.speech_start ? m.response_done - m.speech_start : null,
      interrupted: m.interrupted,
      tools: m.tools,
      versions: this.versions,
    });
  }

  // ----------------------------------------------------------------- speaking

  /** Fire-and-forget: primes the server's config cache while the greeting plays. */
  warmUp() {
    fetchWithTrace(
      "/api/voice-chat",
      { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body: JSON.stringify({ session_id: this.sessionId, warm: true }), timeout: 10000 },
      generateCorrelationId(),
    ).catch(() => {});
  }

  async sayGreeting() {
    const clean = (s) => String(s || "").replace(/\|/g, " ").replace(/\s+/g, " ").trim();
    // Mid-conversation (the visitor already said something in text chat or an earlier
    // call): don't greet and ask "how can I help" again, just pick up from there.
    const resuming = this.messages.some((m) => m.role === "user");
    const text = resuming ? "Okay, I'm here. Go ahead whenever you're ready." : clean(this.greeting);
    if (!text) return;
    // The text chat already showed its greeting: say it aloud, but don't add it twice.
    const alreadyShown = !resuming && this.messages.some((m) => m.role === "assistant");
    if (!alreadyShown) {
      this.messages.push({ role: "assistant", content: text });
      this.emit("botMessage", text);
    }
    const myTurn = this.turnId;
    await this.speak(text, myTurn, null);
    if (myTurn === this.turnId && !this.turnInFlight && !this.recording) this.emit("state", "LISTENING");
  }

  // ------------------------------------------------------ direct to the voice server

  /** Ask the site for a call token. Resolves to { url, token, expires_at } or null. */
  async prepareDirect() {
    try {
      const r = await fetch("/api/voice-token", { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body: JSON.stringify({ session_id: this.sessionId }) });
      const d = r.ok ? await r.json() : null;
      this.direct = d && d.direct && d.url ? d : null;
    } catch (_) {
      this.direct = null;
    }
    return this.direct;
  }

  /**
   * One request straight to the voice server. Returns the Response, or null when the
   * caller should use the /api route instead (no token, network or CORS error, refused).
   * A network or CORS error turns direct mode off for the rest of the call.
   */
  async directFetch(path, makeInit, timeoutMs) {
    if (this.directOff) return null;
    let d = this.direct || (await this.directPromise);
    if (!d) return null;
    if (d.token && d.expires_at - Date.now() / 1000 < DIRECT_REFRESH_MARGIN_S) d = await this.prepareDirect();
    for (let attempt = 0; d && attempt < 2; attempt++) {
      const init = makeInit();
      init.headers = { ...(init.headers || {}), ...(d.token ? { "X-Voice-Session": d.token } : {}) };
      try {
        const r = await fetch(`${d.url}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if (r.ok) return r;
        if (r.status === 401 && attempt === 0) { d = await this.prepareDirect(); continue; }
        return null;
      } catch (error) {
        if (error?.name !== "TimeoutError") this.directOff = true;
        return null;
      }
    }
    return null;
  }

  // ----------------------------------------------------------- acknowledgments

  async loadAcks() {
    if (this.ackBlobs) return;
    this.ackBlobs = {};
    this.recentAcks = [];
    await Promise.all(ACK_NAMES.map((name) => fetch(`/voice/ack/${name}.wav`)
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => { if (blob) this.ackBlobs[name] = blob; })
      .catch(() => {})));
  }

  /** Play a short acknowledgment that fits what the caller said, queued ahead of the reply. */
  playAck(myTurn, userText) {
    const loaded = this.ackBlobs || {};
    if (this.getMuted()) return;
    const group = (ACK_GROUPS[ackGroupFor(userText)] || []).filter((n) => loaded[n]);
    const pool = group.length ? group : ACK_NAMES.filter((n) => loaded[n]);
    if (pool.length === 0) return;
    const fresh = pool.filter((n) => !this.recentAcks.includes(n));
    const choices = fresh.length ? fresh : pool;
    const name = choices[Math.floor(Math.random() * choices.length)];
    this.recentAcks = [name, ...this.recentAcks].slice(0, 3);
    const blob = loaded[name];
    const playbackId = this.playbackId;
    const run = async () => {
      if (playbackId !== this.playbackId || this.stopped || myTurn !== this.turnId) return;
      await this.playBlob(blob, playbackId, myTurn, null);
    };
    const done = this.playbackTail.then(run, run);
    const tail = done.catch(() => {});
    this.playbackTail = tail;
    // If no reply audio got queued behind it, the agent is no longer speaking.
    tail.then(() => { if (this.playbackTail === tail && playbackId === this.playbackId) this.speaking = false; });
  }

  fetchSpeech(sentence, fast = false) {
    const directJob = this.directFetch("/v1/tts", () => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: cleanForSpeech(sentence), voice: normalizeKokoroVoice(this.voiceId), fast }),
    }), 20000).then((r) => (r ? r.blob() : null)).catch(() => null);
    return directJob.then((blob) => blob || this.fetchSpeechViaSite(sentence, fast));
  }

  fetchSpeechViaSite(sentence, fast) {
    const txId = generateCorrelationId();
    return fetchWithTrace(
      "/api/tts",
      { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body: JSON.stringify({ text: sentence, voiceId: this.voiceId, session_id: this.sessionId, fast }), timeout: 60000 },
      txId,
    )
      .then(async (r) => { if (!r.ok) throw new Error(`TTS ${r.status}`); return r.blob(); })
      .catch((error) => { this.emit("error", "TTS", "Text-to-speech failed", error?.message || error); return null; });
  }

  /**
   * Queue a reply for playback. Sentences are synthesised in parallel and played in
   * order, so the first one is audible while the rest are still being generated.
   * Resolves when this reply has finished playing (or been cut off).
   */
  speak(text, myTurn, metrics, fast = false) {
    if (this.getMuted()) return Promise.resolve();
    const playbackId = this.playbackId;
    // Synthesis is queued one sentence at a time so the first sentence starts
    // playing as soon as local Kokoro finishes it while sentence N+1 synthesises.
    const blobs = splitSentences(text).map((sentence, i) => {
      const job = this.synthTail.then(() => (playbackId === this.playbackId && !this.stopped ? this.fetchSpeech(sentence, fast && i === 0) : null));
      this.synthTail = job.catch(() => {});
      return job;
    });

    const run = async () => {
      for (const pending of blobs) {
        const blob = await pending;
        if (playbackId !== this.playbackId || this.stopped) return;
        if (!blob) continue;
        await this.playBlob(blob, playbackId, myTurn, metrics);
        if (playbackId !== this.playbackId) return;
      }
    };
    const done = this.playbackTail.then(run, run);
    this.playbackTail = done.catch(() => {});
    return done.then(() => {
      if (playbackId === this.playbackId && !this.stopped) this.speaking = false;
    });
  }

  /**
   * Play one sentence through a single long-lived AudioContext. Opening and closing a new
   * <audio> element for every sentence makes the browser open and close the output stream,
   * which is audible as a tick or pop between sentences. Here the stream stays open, and each
   * clip gets a few-millisecond fade in and out so the edges can never click.
   * Falls back to the <audio> element path if Web Audio is unavailable or decoding fails.
   */
  async playBlob(blob, playbackId, myTurn, metrics) {
    const AC = typeof window !== "undefined" ? window.AudioContext || window.webkitAudioContext : null;
    if (!AC) return this.playBlobElement(blob, playbackId, myTurn, metrics);

    let buffer;
    try {
      if (!this.playCtx || this.playCtx.state === "closed") this.playCtx = new AC();
      if (this.playCtx.state === "suspended") await this.playCtx.resume().catch(() => {});
      buffer = await this.playCtx.decodeAudioData(await blob.arrayBuffer());
    } catch (_) {
      return this.playBlobElement(blob, playbackId, myTurn, metrics);
    }
    if (playbackId !== this.playbackId || this.stopped) return undefined;
    if (this.playCtx.state !== "running") {
      if (!this.playedOk) this.emit("playbackBlocked", new Error("AudioContext not running"));
      return undefined;
    }

    return new Promise((resolve) => {
      const ctx = this.playCtx;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const gain = ctx.createGain();
      const now = ctx.currentTime;
      const dur = buffer.duration;
      const fade = Math.min(0.008, dur / 4);
      const level = this.getMuted() ? 0 : 1;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(level, now + fade);
      gain.gain.setValueAtTime(level, Math.max(now + fade, now + dur - fade));
      gain.gain.linearRampToValueAtTime(0, now + dur);
      src.connect(gain);
      gain.connect(ctx.destination);

      // Same echo-guard contract as the <audio> path: speaking is true before sound starts.
      this.speaking = true;
      let settled = false;
      const handle = {
        pause: () => { try { src.stop(); } catch (_) { /* already stopped */ } },
        set muted(value) {
          try {
            gain.gain.cancelScheduledValues(ctx.currentTime);
            gain.gain.setValueAtTime(value ? 0 : 1, ctx.currentTime);
          } catch (_) { /* context closed */ }
        },
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        this.lastAudioAt = Date.now();
        if (this.currentAudio === handle) this.currentAudio = null;
        try { src.disconnect(); gain.disconnect(); } catch (_) { /* already disconnected */ }
        resolve();
      };
      this.currentAudio = handle;
      src.onended = finish;
      try {
        src.start();
        this.playedOk = true;
        if (!this.recording && myTurn === this.turnId) this.emit("state", "SPEAKING");
        if (metrics && !metrics.first_audio) metrics.first_audio = Date.now();
      } catch (_) {
        finish();
      }
    });
  }

  playBlobElement(blob, playbackId, myTurn, metrics) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.muted = this.getMuted();
      this.currentAudio = audio;

      // Set before play(), not after it resolves. play() takes a few hundred ms to
      // start, and until this is true the echo guard is off, so the agent's own
      // opening word came back through the microphone and barged in on itself.
      this.speaking = true;

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.lastAudioAt = Date.now();
        if (this.currentAudio === audio) this.currentAudio = null;
        // Revoked on the next tick. A play() that is still pending needs the source,
        // and pulling it away mid-start fails the playback with NotSupportedError.
        setTimeout(() => URL.revokeObjectURL(url), 0);
        resolve();
      };
      audio.onended = finish;
      audio.onerror = finish;
      audio.onpause = () => { if (playbackId !== this.playbackId) finish(); };

      audio.play().then(() => {
        this.playedOk = true;
        if (playbackId !== this.playbackId) { audio.pause(); return; }
        if (!this.recording && myTurn === this.turnId) this.emit("state", "SPEAKING");
        if (metrics && !metrics.first_audio) metrics.first_audio = Date.now();
      }).catch((error) => {
        // Stopping the agent ourselves (barge-in, a new turn, the call ending) rejects
        // here as AbortError, and a released blob rejects as NotSupportedError. Neither
        // means the browser refused to make sound, so neither may touch the mute state:
        // treating them as a block is what silenced the agent mid-call. Only a genuine
        // autoplay refusal counts, and only before anything has played, because after
        // that the page is plainly allowed to play audio.
        const ourOwnStop = playbackId !== this.playbackId || this.stopped;
        if (!ourOwnStop && !this.playedOk && error?.name === "NotAllowedError") {
          this.emit("playbackBlocked", error);
        }
        finish();
      });
    });
  }

  stopPlayback() {
    this.playbackId++;
    this.playbackTail = Promise.resolve();
    this.synthTail = Promise.resolve();
    this.speaking = false;
    this.lastAudioAt = Date.now();
    const audio = this.currentAudio;
    this.currentAudio = null;
    if (audio) { try { audio.pause(); } catch (_) {} }
  }

  /** The visitor started talking: cut the agent off and drop whatever it was doing. */
  interrupt() {
    if (this.metrics) this.metrics.interrupted = true;
    const stale = this.metrics;
    this.turnId++;
    this.turnInFlight = false;
    this.stopPlayback();
    if (stale && stale.llm_done) { stale.response_done = Date.now(); this.flushMetrics(stale); }
    this.emit("interrupted");
  }
}

export { LocalVoiceCall as FishVoiceCall };
