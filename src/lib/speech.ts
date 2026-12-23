import type { SpeechPreview } from "../../shared/types";
import { getCsrfToken } from "@/lib/api";

export interface SpeechState {
  loadingId: string | null;
  speakingId: string | null;
  error: string | null;
}

let state: SpeechState = { loadingId: null, speakingId: null, error: null };
let currentAudio: HTMLAudioElement | null = null;
let currentUtterance: SpeechSynthesisUtterance | null = null;
const listeners = new Set<(s: SpeechState) => void>();

function emit(next: SpeechState) {
  state = next;
  for (const fn of listeners) fn(state);
}

export function subscribeSpeech(fn: (s: SpeechState) => void): () => void {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

export function getSpeechState(): SpeechState {
  return state;
}

export function stopSpeech(): void {
  if (currentAudio) {
    try {
      currentAudio.pause();
      currentAudio.removeAttribute("src");
      currentAudio.load();
    } catch {
      // ignore
    }
    currentAudio = null;
  }
  if (currentUtterance) {
    currentUtterance = null;
    try {
      window.speechSynthesis?.cancel();
    } catch {
      // ignore
    }
  }
  emit({ loadingId: null, speakingId: null, error: null });
}

function clamp(n: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function pickVoice(voiceId: string): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  return voices.find((v) => v.name === voiceId || v.voiceURI === voiceId) ?? voices.find((v) => v.lang === voiceId) ?? null;
}

/** Play a preview returned by the server. Browser mode uses speechSynthesis; audio mode plays the cached stream. */
export function playPreview(preview: SpeechPreview, id: string, onError?: (message: string) => void): void {
  stopSpeech();
  if (preview.mode === "browser") {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      const message = "This browser has no speech synthesis. Use a browser with speechSynthesis or choose a server voice.";
      emit({ loadingId: null, speakingId: null, error: message });
      onError?.(message);
      return;
    }
    const u = new SpeechSynthesisUtterance(preview.text ?? "");
    const voice = pickVoice(preview.voiceId);
    if (voice) u.voice = voice;
    u.rate = clamp(preview.speed ?? 1, 0.5, 2, 1);
    u.pitch = clamp(preview.pitch ?? 1, 0.5, 2, 1);
    u.onend = () => {
      if (currentUtterance === u) currentUtterance = null;
      if (state.speakingId === id) emit({ loadingId: null, speakingId: null, error: null });
    };
    u.onerror = (e) => {
      if (currentUtterance === u) currentUtterance = null;
      if (e.error === "interrupted" || e.error === "canceled") return;
      const message = "The browser voice could not speak this reply.";
      emit({ loadingId: null, speakingId: null, error: message });
      onError?.(message);
    };
    currentUtterance = u;
    emit({ loadingId: null, speakingId: id, error: null });
    window.speechSynthesis.speak(u);
    return;
  }
  if (!preview.audioUrl) {
    const message = "The server did not return audio.";
    emit({ loadingId: null, speakingId: null, error: message });
    onError?.(message);
    return;
  }
  const audio = new Audio(preview.audioUrl);
  currentAudio = audio;
  audio.onended = () => {
    if (currentAudio === audio) currentAudio = null;
    if (state.speakingId === id) emit({ loadingId: null, speakingId: null, error: null });
  };
  audio.onerror = () => {
    if (currentAudio === audio) currentAudio = null;
    const message = "The speech audio could not be played. Check the voice setup and try again.";
    emit({ loadingId: null, speakingId: null, error: message });
    onError?.(message);
  };
  emit({ loadingId: null, speakingId: id, error: null });
  void audio.play().catch(() => {
    if (currentAudio === audio) currentAudio = null;
    const message = "The browser blocked audio playback. Click the speaker button again.";
    emit({ loadingId: null, speakingId: null, error: message });
    onError?.(message);
  });
}

/** Speak a chat message through the configured voice provider. Clicking the same message again stops it. */
export async function speakMessage(opts: { botId: string; messageId: string; text: string; onError?: (message: string) => void }): Promise<void> {
  const { botId, messageId, text, onError } = opts;
  if (state.speakingId === messageId || state.loadingId === messageId) {
    stopSpeech();
    return;
  }
  stopSpeech();
  if (!text.trim()) return;
  emit({ loadingId: messageId, speakingId: null, error: null });
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
    const res = await fetch("/api/tts/preview", {
      method: "POST",
      headers,
      credentials: "same-origin",
      body: JSON.stringify({ botId, messageId, text }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const message = data?.error?.message ?? `Speech failed (${res.status}).`;
      emit({ loadingId: null, speakingId: null, error: message });
      onError?.(message);
      return;
    }
    const preview = data?.preview as SpeechPreview | undefined;
    if (!preview) {
      const message = "The server returned no speech preview.";
      emit({ loadingId: null, speakingId: null, error: message });
      onError?.(message);
      return;
    }
    playPreview(preview, messageId, onError);
  } catch {
    const message = "Could not reach the server to speak this reply.";
    emit({ loadingId: null, speakingId: null, error: message });
    onError?.(message);
  }
}
