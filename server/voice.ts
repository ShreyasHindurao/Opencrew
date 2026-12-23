import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import type { Logger } from "./logger.ts";
import { redactAll } from "./logger.ts";

type Row = Record<string, any>;

export const TTS_PROVIDERS = ["browser", "openai", "elevenlabs"] as const;
export type TtsProvider = (typeof TTS_PROVIDERS)[number];

export const STT_MAX_BYTES = 25 * 1024 * 1024;
export const STT_MAX_DURATION_MS = 120_000;
export const STT_MIME_TYPES = ["audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a", "audio/x-m4a"];

function extForMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("wav")) return "wav";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "bin";
}

function validBaseUrl(raw: string): string {
  const value = raw.trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new AppError(400, "The provider base URL is not valid.");
  }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new AppError(400, "The provider base URL must use https (http is allowed only for localhost).");
  if (u.username || u.password) throw new AppError(400, "Do not put credentials in the provider base URL.");
  return value;
}

export interface VoiceDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  vault: Vault;
  logger?: Logger;
  audit?: (action: string, summary: string, data?: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
}

export interface VoiceProfile {
  botId: string;
  provider: TtsProvider;
  voiceId: string;
  speed: number;
  pitch: number;
  autoSpeak: boolean;
  format: string;
  updatedAt: number | null;
}

export class VoiceService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  vault: Vault;
  cacheDir: string;
  private logger?: Logger;
  private audit?: VoiceDeps["audit"];
  private fetchImpl: typeof fetch;

  constructor(deps: VoiceDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.dataDir = deps.dataDir;
    this.vault = deps.vault;
    this.cacheDir = join(deps.dataDir, "tts-cache");
    this.logger = deps.logger;
    this.audit = deps.audit;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private setting(key: string, fallback = ""): string {
    return this.store.getSetting(key) ?? fallback;
  }

  private openaiBase(): string {
    return this.setting("tts.openai_base_url", "https://api.openai.com/v1").trim() || "https://api.openai.com/v1";
  }

  private elevenBase(): string {
    return this.setting("tts.elevenlabs_base_url", "https://api.elevenlabs.io/v1").trim() || "https://api.elevenlabs.io/v1";
  }

  private openaiKey(): string {
    return this.vault.getSecret("tts:openai") ?? "";
  }

  private elevenKey(): string {
    return this.vault.getSecret("tts:elevenlabs") ?? "";
  }

  private sttBase(): string {
    return this.setting("stt.base_url", "https://api.openai.com/v1").trim() || "https://api.openai.com/v1";
  }

  private sttModel(): string {
    return this.setting("stt.model", "whisper-1").trim() || "whisper-1";
  }

  private sttKey(): string {
    return this.vault.getSecret("stt:openai") ?? "";
  }

  private rate(settingKey: string, fallback: number): number {
    const raw = this.setting(settingKey, "");
    if (String(raw).trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  setupStatus(): Row {
    const openaiReady = Boolean(this.openaiKey());
    const elevenReady = Boolean(this.elevenKey());
    const sttReady = Boolean(this.sttKey());
    return {
      providers: [
        {
          id: "browser",
          label: "Browser speech (free)",
          ready: true,
          kind: "browser",
          detail: "The server returns text and voice settings; the browser speaks locally with speechSynthesis. No API key is needed. Available voice names depend on the operating system and browser.",
          setup: "No setup. Pick a voice in the bot's voice settings.",
        },
        {
          id: "openai",
          label: "OpenAI-compatible speech",
          ready: openaiReady,
          kind: "server",
          baseUrl: this.openaiBase(),
          model: this.setting("tts.openai_model", "gpt-4o-mini-tts"),
          keyConfigured: openaiReady,
          detail: "Sends redacted text to an OpenAI-compatible /audio/speech endpoint. Audio is cached for a short time under tts-cache/ and played through an owner-authenticated URL.",
          setup: "Add an API key, the base URL and the speech model below. The key stays on the server in the encrypted vault.",
          ratePer1MCharsUsd: this.rate("tts.openai_usd_per_1m_chars", 15),
        },
        {
          id: "elevenlabs",
          label: "ElevenLabs speech",
          ready: elevenReady,
          kind: "server",
          baseUrl: this.elevenBase(),
          model: this.setting("tts.elevenlabs_model", "eleven_turbo_v2_5"),
          keyConfigured: elevenReady,
          detail: "Sends redacted text to ElevenLabs /text-to-speech. Audio is cached under tts-cache/ and played through an owner-authenticated URL.",
          setup: "Add an ElevenLabs API key, the base URL and the model id below.",
          ratePer1MCharsUsd: this.rate("tts.elevenlabs_usd_per_1m_chars", 150),
        },
      ],
      stt: this.sttStatus(),
      cache: { directory: "tts-cache/", retentionDays: this.rate("tts.cache_days", 7) },
      secretsNote: "API keys stay on the server and are never returned to the browser or written to logs.",
    };
  }

  saveSetup(provider: "openai" | "elevenlabs", input: Record<string, unknown>): Row {
    if (provider !== "openai" && provider !== "elevenlabs") throw new AppError(400, "Unknown speech provider.");
    const vaultId = `tts:${provider}`;
    if (input.clearKey === true) {
      this.vault.deleteSecret(vaultId);
    } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      const key = input.apiKey.trim();
      if (key.length < 8) throw new AppError(400, "That API key is too short.");
      this.vault.setSecret(vaultId, key);
    }
    if (typeof input.baseUrl === "string" && input.baseUrl.trim()) {
      const base = validBaseUrl(input.baseUrl);
      this.store.setSetting(`tts.${provider}_base_url`, base);
    }
    if (typeof input.model === "string" && input.model.trim()) {
      const model = input.model.trim().slice(0, 80);
      this.store.setSetting(`tts.${provider}_model`, model);
    }
    this.audit?.("voice.setup_updated", `Speech provider “${provider}” setup saved.`, { provider, keyConfigured: Boolean(this.vault.getSecret(vaultId)) });
    this.events.publish("voice.updated", { area: "setup", provider });
    return this.setupStatus();
  }

  sttStatus(): Row {
    const available = Boolean(this.sttKey());
    return {
      available,
      provider: available ? "openai-compatible" : "none",
      baseUrl: this.sttBase(),
      model: this.sttModel(),
      keyConfigured: available,
      limits: { maxBytes: STT_MAX_BYTES, maxDurationMs: STT_MAX_DURATION_MS, mimeTypes: STT_MIME_TYPES },
      browserFallback: "If no server provider is configured, the composer uses the browser Web Speech API when the browser supports it. The transcript goes into the text box and is never sent automatically.",
      setup: available ? "Speech-to-text is ready." : "Add an OpenAI-compatible /audio/transcriptions API key below, or use a browser with Web Speech dictation.",
    };
  }

  saveSttSetup(input: Record<string, unknown>): Row {
    if (input.clearKey === true) this.vault.deleteSecret("stt:openai");
    else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      const key = input.apiKey.trim();
      if (key.length < 8) throw new AppError(400, "That API key is too short.");
      this.vault.setSecret("stt:openai", key);
    }
    if (typeof input.baseUrl === "string" && input.baseUrl.trim()) this.store.setSetting("stt.base_url", validBaseUrl(input.baseUrl));
    if (typeof input.model === "string" && input.model.trim()) this.store.setSetting("stt.model", input.model.trim().slice(0, 80));
    this.audit?.("dictation.setup_updated", "Speech-to-text setup saved.", { keyConfigured: Boolean(this.sttKey()) });
    this.events.publish("voice.updated", { area: "setup", provider: "stt" });
    return this.sttStatus();
  }

  getProfile(botId: string): VoiceProfile {
    this.store.getBot(botId);
    const row = this.db.prepare(`SELECT * FROM voice_profiles WHERE bot_id = ?`).get(botId) as Row | undefined;
    if (!row) return { botId, provider: "browser", voiceId: "", speed: 1, pitch: 1, autoSpeak: false, format: "mp3", updatedAt: null };
    return {
      botId,
      provider: (TTS_PROVIDERS.includes(row.provider) ? row.provider : "browser") as TtsProvider,
      voiceId: row.voice_id ?? "",
      speed: Number(row.speed) || 1,
      pitch: Number(row.pitch) || 1,
      autoSpeak: Boolean(row.auto_speak),
      format: row.format || "mp3",
      updatedAt: row.updated_at ?? null,
    };
  }

  saveProfile(botId: string, patch: Record<string, unknown>): VoiceProfile {
    const bot = this.store.getBot(botId);
    const cur = this.getProfile(botId);
    const provider = patch.provider !== undefined ? String(patch.provider) : cur.provider;
    if (!TTS_PROVIDERS.includes(provider as TtsProvider)) throw new AppError(400, "Voice provider must be browser, openai or elevenlabs.");
    const voiceId = patch.voiceId !== undefined ? String(patch.voiceId ?? "").trim().slice(0, 120) : cur.voiceId;
    const num = (v: unknown, fallback: number, label: string) => {
      if (v === undefined) return fallback;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0.5 || n > 2) throw new AppError(400, `${label} must be between 0.5 and 2.`);
      return Math.round(n * 100) / 100;
    };
    const speed = num(patch.speed, cur.speed, "Speed");
    const pitch = num(patch.pitch, cur.pitch, "Pitch");
    const autoSpeak = patch.autoSpeak !== undefined ? Boolean(patch.autoSpeak) : cur.autoSpeak;
    const format = patch.format !== undefined ? (String(patch.format) === "wav" ? "wav" : "mp3") : cur.format;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO voice_profiles (bot_id, provider, voice_id, speed, pitch, auto_speak, format, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET provider = excluded.provider, voice_id = excluded.voice_id, speed = excluded.speed, pitch = excluded.pitch, auto_speak = excluded.auto_speak, format = excluded.format, updated_at = excluded.updated_at`,
      )
      .run(botId, provider, voiceId, speed, pitch, autoSpeak ? 1 : 0, format, now);
    this.audit?.("voice.profile_updated", `Voice settings saved for ${bot.name}.`, { botId, provider, voiceId, speed, pitch, autoSpeak });
    this.events.publish("voice.updated", { botId });
    return this.getProfile(botId);
  }

  /** Produce speech for text or a stored message. Browser mode returns text + settings; server modes return a cached audio URL. */
  async preview(input: { botId: string; text?: string; messageId?: string; provider?: string; voiceId?: string }): Promise<Row> {
    const botId = String(input.botId ?? "");
    const bot = this.store.getBot(botId);
    let rawText = typeof input.text === "string" ? input.text : "";
    if (!rawText && input.messageId) {
      const msg = this.store.getMessage(String(input.messageId));
      rawText = msg.content ?? "";
    }
    rawText = rawText.trim();
    if (!rawText) throw new AppError(400, "Add text to speak or choose a message with text.");
    // Never send secrets to a speech provider or the browser speech engine.
    const text = redactAll(rawText, this.vault.allSecretValues()).trim();
    if (!text) throw new AppError(400, "There is no speakable text after removing secrets.");
    if (text.length > 5000) throw new AppError(400, "Speech text is limited to 5,000 characters per request. Split long replies into sentences.");
    const profile = this.getProfile(botId);
    const provider = String(input.provider ?? profile.provider) as TtsProvider;
    if (!TTS_PROVIDERS.includes(provider)) throw new AppError(400, "Unknown voice provider.");
    const voiceId = String(input.voiceId ?? profile.voiceId ?? "").trim();
    const chars = text.length;
    if (provider === "browser") {
      return {
        mode: "browser",
        provider: "browser",
        botId,
        text,
        voiceId,
        speed: profile.speed,
        pitch: profile.pitch,
        chars,
        costUsd: 0,
        costLabel: "browser speech is free",
        currency: "USD",
        messageId: input.messageId ?? null,
        note: "Secrets were redacted before speech.",
      };
    }
    if (provider === "openai") {
      const key = this.openaiKey();
      if (!key) throw new AppError(400, "No OpenAI speech key is configured. Add one in Voice & Dictation settings, or use the browser voice.");
      const fmt = profile.format === "wav" ? "wav" : "mp3";
      const model = this.setting("tts.openai_model", "gpt-4o-mini-tts").trim() || "gpt-4o-mini-tts";
      const url = `${this.openaiBase()}/audio/speech`;
      const res = await this.request(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, voice: voiceId || "alloy", input: text, speed: profile.speed, response_format: fmt }),
      }, "OpenAI speech");
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length < 64) throw new AppError(502, "The speech provider returned empty audio.");
      if (data.length > 20 * 1024 * 1024) throw new AppError(502, "The speech provider returned audio that is too large.");
      const rate = this.rate("tts.openai_usd_per_1m_chars", 15);
      const costUsd = (chars / 1_000_000) * rate;
      const cache = this.cacheAudio(botId, "openai", voiceId || "alloy", text, fmt === "wav" ? "audio/wav" : "audio/mpeg", fmt, data, chars, costUsd);
      return {
        mode: "audio",
        provider: "openai",
        botId,
        audioUrl: `/api/tts/audio/${cache.id}?botId=${encodeURIComponent(botId)}`,
        cacheId: cache.id,
        mime: fmt === "wav" ? "audio/wav" : "audio/mpeg",
        voiceId: voiceId || "alloy",
        chars,
        costUsd,
        costLabel: `estimated (${rate} USD per 1M characters, provider list price)`,
        currency: "USD",
        textHash: cache.textHash,
        messageId: input.messageId ?? null,
        note: "Secrets were redacted before speech. Estimated cost only; check your provider bill.",
      };
    }
    // ElevenLabs
    const key = this.elevenKey();
    if (!key) throw new AppError(400, "No ElevenLabs speech key is configured. Add one in Voice & Dictation settings, or use the browser voice.");
    const model = this.setting("tts.elevenlabs_model", "eleven_turbo_v2_5").trim() || "eleven_turbo_v2_5";
    const voice = voiceId || "21m00Tcm4TlvDq8ikWAM";
    const url = `${this.elevenBase()}/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`;
    const res = await this.request(url, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text, model_id: model, voice_settings: { stability: 0.5, similarity_boost: 0.75, speed: profile.speed } }),
    }, "ElevenLabs speech");
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length < 64) throw new AppError(502, "The speech provider returned empty audio.");
    if (data.length > 20 * 1024 * 1024) throw new AppError(502, "The speech provider returned audio that is too large.");
    const rate = this.rate("tts.elevenlabs_usd_per_1m_chars", 150);
    const costUsd = (chars / 1_000_000) * rate;
    const cache = this.cacheAudio(botId, "elevenlabs", voice, text, "audio/mpeg", "mp3", data, chars, costUsd);
    return {
      mode: "audio",
      provider: "elevenlabs",
      botId,
      audioUrl: `/api/tts/audio/${cache.id}?botId=${encodeURIComponent(botId)}`,
      cacheId: cache.id,
      mime: "audio/mpeg",
      voiceId: voice,
      chars,
      costUsd,
      costLabel: `estimated (${rate} USD per 1M characters, provider list price)`,
      currency: "USD",
      textHash: cache.textHash,
      messageId: input.messageId ?? null,
      note: "Secrets were redacted before speech. Estimated cost only; check your provider bill.",
    };
  }

  private async request(url: string, init: RequestInit, label: string): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(45_000) });
    } catch (err) {
      throw new AppError(502, `${label} could not be reached: ${redactAll(err instanceof Error ? err.message : String(err), this.vault.allSecretValues()).slice(0, 160)}`);
    }
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {
        detail = "";
      }
      throw new AppError(502, `${label} failed (${res.status}${detail ? `: ${redactAll(detail, this.vault.allSecretValues())}` : ""}).`);
    }
    return res;
  }

  private cacheAudio(botId: string, provider: string, voiceId: string, text: string, mime: string, ext: string, data: Buffer, chars: number, costUsd: number): Row & { textHash: string } {
    this.pruneCache();
    mkdirSync(this.cacheDir, { recursive: true });
    const id = randomUUID();
    const fileName = `${id}.${ext}`;
    writeFileSync(join(this.cacheDir, fileName), data);
    const now = Date.now();
    const days = Math.max(1, Math.min(90, this.rate("tts.cache_days", 7)));
    const expiresAt = now + days * 86_400_000;
    const crypto = requireHash(text);
    this.db
      .prepare(`INSERT INTO speech_cache (id, bot_id, provider, voice_id, text_hash, mime, file_name, chars, cost_usd, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, botId, provider, voiceId, crypto, mime, fileName, chars, costUsd, now, expiresAt);
    return { id, textHash: crypto };
  }

  /** Read a cached speech clip after an ownership check (the clip must belong to botId). */
  audio(id: string, botId: string): { data: Buffer; mime: string; fileName: string; ownerBotId: string; chars: number; costUsd: number; provider: string } {
    const row = this.db.prepare(`SELECT * FROM speech_cache WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Speech clip not found.");
    if (Number(row.expires_at) < Date.now()) {
      this.db.prepare(`DELETE FROM speech_cache WHERE id = ?`).run(id);
      try {
        rmSync(join(this.cacheDir, row.file_name), { force: true });
      } catch {
        // ignore
      }
      throw new AppError(404, "This speech clip expired and was removed.");
    }
    if (!botId) throw new AppError(400, "botId is required to read speech audio.");
    if (row.bot_id !== botId) throw new AppError(403, "This speech clip belongs to another bot.");
    const full = join(this.cacheDir, row.file_name);
    if (!existsSync(full)) throw new AppError(404, "The cached speech file is missing.");
    return { data: readFileSync(full), mime: row.mime, fileName: row.file_name, ownerBotId: row.bot_id, chars: Number(row.chars), costUsd: Number(row.cost_usd), provider: row.provider };
  }

  pruneCache(now = Date.now()): number {
    const rows = this.db.prepare(`SELECT id, file_name FROM speech_cache WHERE expires_at < ?`).all(now) as Row[];
    for (const r of rows) {
      this.db.prepare(`DELETE FROM speech_cache WHERE id = ?`).run(r.id);
      try {
        rmSync(join(this.cacheDir, r.file_name), { force: true });
      } catch {
        // ignore
      }
    }
    return rows.length;
  }

  private recordDictation(input: { status: string; provider: string; language: string; mime: string; bytes: number; durationMs: number; chars: number; costUsd: number; error: string; createdAt: number }): string {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO dictation_jobs (id, status, provider, language, mime, bytes, duration_ms, chars, cost_usd, error, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.status, input.provider, input.language.slice(0, 20), input.mime, input.bytes, Math.round(input.durationMs), input.chars, input.costUsd, redactAll(input.error, this.vault.allSecretValues()).slice(0, 300), input.createdAt, Date.now());
    return id;
  }

  /** Transcribe recorded audio. The audio stays in memory and is never written to disk. */
  async dictate(input: { audio: Buffer; mime: string; language?: string; durationMs?: number }): Promise<Row> {
    const createdAt = Date.now();
    const audio = input.audio;
    const mime = String(input.mime ?? "").split(";")[0].trim().toLowerCase();
    const language = String(input.language ?? "").trim().slice(0, 20);
    const durationMs = Number(input.durationMs ?? 0) || 0;
    if (!audio || !audio.length) throw new AppError(400, "The recording is empty.");
    if (audio.length > STT_MAX_BYTES) throw new AppError(413, "The recording is larger than 25 MB.");
    if (!STT_MIME_TYPES.includes(mime)) throw new AppError(400, `Unsupported audio type “${mime || "unknown"}”. Use webm, ogg, wav, mp3 or m4a.`);
    if (durationMs > STT_MAX_DURATION_MS) throw new AppError(400, "The recording is longer than 2 minutes. Record a shorter clip.");
    if (durationMs < 0) throw new AppError(400, "The recording duration is not valid.");
    const key = this.sttKey();
    if (!key) {
      this.recordDictation({ status: "unavailable", provider: "none", language, mime, bytes: audio.length, durationMs, chars: 0, costUsd: 0, error: "No speech-to-text provider is configured.", createdAt });
      throw new AppError(503, "No speech-to-text provider is configured. Add an OpenAI-compatible speech-to-text key in Settings → Voice & dictation, or use a browser that supports Web Speech dictation.");
    }
    const form = new FormData();
    const file = new File([new Uint8Array(audio)], `dictation.${extForMime(mime)}`, { type: mime });
    form.set("file", file);
    form.set("model", this.sttModel());
    if (language) form.set("language", language);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.sttBase()}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(60_000) });
    } catch (err) {
      const message = `Speech-to-text could not be reached: ${err instanceof Error ? err.message : String(err)}`;
      this.recordDictation({ status: "failed", provider: "openai-compatible", language, mime, bytes: audio.length, durationMs, chars: 0, costUsd: 0, error: message, createdAt });
      throw new AppError(502, redactAll(message, this.vault.allSecretValues()).slice(0, 200));
    }
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.text()).slice(0, 240);
      } catch {
        detail = "";
      }
      const message = `Speech-to-text failed (${res.status}${detail ? `: ${redactAll(detail, this.vault.allSecretValues())}` : ""}).`;
      this.recordDictation({ status: "failed", provider: "openai-compatible", language, mime, bytes: audio.length, durationMs, chars: 0, costUsd: 0, error: message, createdAt });
      throw new AppError(502, message);
    }
    let transcript = "";
    try {
      const json = (await res.json()) as { text?: unknown };
      transcript = String(json.text ?? "").trim();
    } catch {
      transcript = "";
    }
    if (!transcript) {
      this.recordDictation({ status: "failed", provider: "openai-compatible", language, mime, bytes: audio.length, durationMs, chars: 0, costUsd: 0, error: "The provider returned no transcript.", createdAt });
      throw new AppError(502, "The speech provider returned no transcript. Try again or type the text.");
    }
    const costUsd = durationMs > 0 ? (durationMs / 60_000) * this.rate("stt.usd_per_minute", 0.006) : 0;
    const id = this.recordDictation({ status: "done", provider: "openai-compatible", language, mime, bytes: audio.length, durationMs, chars: transcript.length, costUsd, error: "", createdAt });
    this.audit?.("dictation.transcribed", `Dictation transcribed (${transcript.length} characters).`, { jobId: id, chars: transcript.length, durationMs, provider: "openai-compatible" });
    this.events.publish("dictation.updated", { jobId: id });
    return {
      jobId: id,
      transcript: redactAll(transcript, this.vault.allSecretValues()),
      provider: "openai-compatible",
      chars: transcript.length,
      durationMs,
      costUsd,
      costLabel: durationMs > 0 ? `estimated from audio duration (${this.rate("stt.usd_per_minute", 0.006)} USD per minute)` : "unknown (duration not reported)",
      currency: "USD",
      audioDeleted: true,
      storedTranscript: false,
      note: "The audio was deleted after transcription and the transcript was not saved. Edit it in the composer before sending.",
    };
  }

  listJobs(limit = 20): Row[] {
    const lim = Math.max(1, Math.min(100, Number(limit) || 20));
    return (this.db.prepare(`SELECT * FROM dictation_jobs ORDER BY created_at DESC LIMIT ?`).all(lim) as Row[]).map((r) => ({
      id: r.id,
      status: r.status,
      provider: r.provider,
      language: r.language,
      mime: r.mime,
      bytes: r.bytes,
      durationMs: r.duration_ms,
      chars: r.chars,
      costUsd: r.cost_usd,
      error: r.error,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    }));
  }
}

function requireHash(text: string): string {
  // Hash the spoken text so the cache never stores it.
  return createHash("sha256").update(text).digest("hex");
}
