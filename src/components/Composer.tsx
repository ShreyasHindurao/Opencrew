import { useEffect, useImperativeHandle, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react";
import { AlertCircle, ArrowUp, CornerDownRight, FileText, ListPlus, Mic, Paperclip, Square, X } from "lucide-react";
import type { Attachment } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";

export interface ComposerHandle {
  addFiles(files: File[]): void;
  focus(): void;
}

interface PendingFile {
  key: string;
  name: string;
  size: number;
  status: "uploading" | "ready" | "error";
  attachment?: Attachment;
  error?: string;
}

const MAX_CLIENT_BYTES = 10 * 1024 * 1024;

export function Composer({
  ref,
  botId,
  threadId,
  busy,
  disabled,
  onSend,
  onStop,
  notify,
}: {
  ref?: RefObject<ComposerHandle | null>;
  botId: string;
  threadId: string;
  busy: boolean;
  disabled: boolean;
  onSend: (content: string, attachmentIds: string[], mode: "send" | "queue" | "steer") => Promise<void>;
  onStop: () => void;
  notify: (message: string) => void;
}) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [mode, setMode] = useState<"queue" | "steer">("queue");
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [dictation, setDictation] = useState<"idle" | "starting" | "recording" | "listening" | "transcribing">("idle");
  const [dictSeconds, setDictSeconds] = useState(0);
  const [dictError, setDictError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recStartRef = useRef(0);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cancelledRef = useRef(false);
  const recognitionRef = useRef<any>(null);
  const browserTranscriptRef = useRef("");
  const dictationRef = useRef(dictation);
  dictationRef.current = dictation;

  function clearRecTimer() {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
  }

  function releaseStream() {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  }

  function appendTranscript(text: string) {
    const clean = text.trim();
    if (!clean) return;
    setText((prev) => (prev.trim() ? `${prev.trimEnd()} ${clean}` : clean));
    textareaRef.current?.focus();
  }

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      clearRecTimer();
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      releaseStream();
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  async function finishRecording(blob: Blob, mime: string, durationMs: number) {
    clearRecTimer();
    releaseStream();
    recorderRef.current = null;
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setDictation("idle");
      return;
    }
    if (!blob || blob.size === 0) {
      setDictation("idle");
      setDictError("No audio was recorded. Check your microphone and try again.");
      return;
    }
    setDictation("transcribing");
    try {
      const res = await api.dictateAudio(blob, mime || "audio/webm", durationMs);
      appendTranscript(String(res.transcript ?? ""));
      notify(`Transcript added to the message. Edit it before sending. Audio was not stored. (${res.costLabel ?? "estimated cost"})`);
      setDictError(null);
    } catch (err) {
      setDictError(err instanceof ApiError ? err.message : "Dictation failed. Try again.");
    } finally {
      setDictation("idle");
      setDictSeconds(0);
    }
  }

  function stopRecording() {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
  }

  function cancelDictation() {
    cancelledRef.current = true;
    clearRecTimer();
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    releaseStream();
    setDictation("idle");
    setDictSeconds(0);
  }

  function startBrowserSpeech() {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setDictation("idle");
      setDictError("Server dictation is not configured, and this browser has no Web Speech API. Add a dictation key in Workspace → Voice & Dictation, or use a browser with Web Speech.");
      return;
    }
    try {
      const rec = new SR();
      recognitionRef.current = rec;
      browserTranscriptRef.current = "";
      rec.continuous = true;
      rec.interimResults = false;
      rec.lang = (navigator.language || "en-US").slice(0, 12);
      rec.onresult = (e: any) => {
        let finalText = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
        }
        if (finalText) {
          browserTranscriptRef.current += finalText;
          appendTranscript(finalText);
        }
      };
      rec.onerror = (e: any) => {
        const code = e?.error ?? "unknown";
        setDictError(code === "not-allowed" || code === "service-not-allowed" ? "Microphone permission was denied. Allow the microphone in your browser and try again." : `Browser dictation stopped: ${code}.`);
      };
      rec.onend = () => {
        recognitionRef.current = null;
        setDictation((cur) => (cur === "listening" ? "idle" : cur));
      };
      rec.start();
      setDictation("listening");
      setDictError(null);
    } catch {
      setDictation("idle");
      setDictError("Could not start browser dictation.");
    }
  }

  async function startDictation() {
    if (dictation === "recording" || dictation === "listening") {
      if (dictation === "recording") stopRecording();
      else if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore
        }
      }
      return;
    }
    if (dictation !== "idle") return;
    setDictError(null);
    setDictation("starting");
    try {
      const st = await api.dictationStatus();
      if (!st?.available) {
        startBrowserSpeech();
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        setDictation("idle");
        setDictError("This browser cannot record audio. Try a current browser, or use browser Web Speech dictation.");
        return;
      }
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        setDictation("idle");
        setDictError("Microphone access was denied or no microphone was found. Allow the microphone in your browser and try again.");
        return;
      }
      const mime = ["audio/webm", "audio/ogg", "audio/mp4"].find((m) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(m)) ?? "";
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorderRef.current = rec;
      streamRef.current = stream;
      chunksRef.current = [];
      cancelledRef.current = false;
      recStartRef.current = Date.now();
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        const elapsed = Math.max(1, Date.now() - recStartRef.current);
        const type = rec.mimeType || mime || "audio/webm";
        const blob = new Blob(chunksRef.current, { type });
        chunksRef.current = [];
        void finishRecording(blob, type.split(";")[0], elapsed);
      };
      rec.start(250);
      setDictation("recording");
      setDictSeconds(0);
      clearRecTimer();
      recTimerRef.current = setInterval(() => {
        const elapsed = Date.now() - recStartRef.current;
        setDictSeconds(Math.floor(elapsed / 1000));
        if (elapsed >= 120_000 && dictationRef.current === "recording") {
          notify("Reached the 2 minute dictation limit. Transcribing…");
          stopRecording();
        }
      }, 250);
    } catch (err) {
      setDictation("idle");
      releaseStream();
      setDictError(err instanceof ApiError ? err.message : "Could not start dictation.");
    }
  }

  async function addFiles(files: File[]) {
    if (!files.length) return;
    for (const file of files) {
      const key = `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (file.size > MAX_CLIENT_BYTES) {
        setPending((p) => [...p, { key, name: file.name, size: file.size, status: "error", error: "The file is larger than 10 MB." }]);
        continue;
      }
      setPending((p) => [...p, { key, name: file.name, size: file.size, status: "uploading" }]);
      try {
        const attachment = await api.upload({ botId, threadId, file });
        setPending((p) => p.map((item) => (item.key === key ? { ...item, status: "ready", attachment } : item)));
      } catch (err) {
        const message = err instanceof ApiError ? err.message : "Upload failed.";
        setPending((p) => p.map((item) => (item.key === key ? { ...item, status: "error", error: message } : item)));
      }
    }
  }

  useImperativeHandle(ref, () => ({
    addFiles: (files: File[]) => void addFiles(files),
    focus: () => textareaRef.current?.focus(),
  }));

  function removePending(key: string) {
    setPending((p) => p.filter((item) => item.key !== key));
  }

  const uploading = pending.some((p) => p.status === "uploading");
  const readyIds = pending.filter((p) => p.status === "ready" && p.attachment).map((p) => p.attachment!.id);
  const canSend = !disabled && !sending && !uploading && (text.trim().length > 0 || readyIds.length > 0);

  async function send() {
    if (!canSend) return;
    const currentText = text.trim();
    const steerable = busy && mode === "steer" && readyIds.length === 0 && currentText.length > 0;
    setSending(true);
    try {
      await onSend(currentText, steerable ? [] : readyIds, busy ? (steerable ? "steer" : "queue") : "send");
      setText("");
      setPending([]);
      textareaRef.current?.focus();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not send the message.");
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  return (
    <div className="shrink-0 px-3 pb-3 pt-2 md:px-6 md:pb-5">
      <div className="mx-auto w-full max-w-[45rem]">
        <div className="composer-shell rounded-[22px] border border-composer-ring bg-composer px-3 pb-2 pt-2.5 shadow-composer">
          {pending.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {pending.map((p) => (
                <span
                  key={p.key}
                  className={cn(
                    "inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px]",
                    p.status === "error" ? "border-danger/50 text-danger" : "border-hairline bg-inset text-ink-secondary",
                  )}
                  title={p.error ?? p.name}
                >
                  {p.status === "error" ? (
                    <AlertCircle size={13} className="shrink-0" />
                  ) : p.status === "uploading" ? (
                    <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-ink-tertiary border-t-transparent" aria-hidden="true" />
                  ) : p.attachment?.mime.startsWith("image/") ? (
                    <img src={`/api/attachments/${p.attachment.id}`} alt="" className="h-6 w-6 rounded object-cover" />
                  ) : (
                    <FileText size={13} className="shrink-0" />
                  )}
                  <span className="truncate">{p.name}</span>
                  {p.status === "error" ? <span className="shrink-0">failed</span> : null}
                  <button
                    type="button"
                    className="shrink-0 rounded-full p-0.5 hover:bg-ink/10"
                    onClick={() => removePending(p.key)}
                    aria-label={`Remove ${p.name}`}
                    title="Remove"
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {dictation !== "idle" ? (
            <div className="mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-inset px-2.5 py-1.5 text-[12px] text-ink-secondary" role="status" aria-live="polite">
              {dictation === "recording" ? (
                <>
                  <span className="h-2 w-2 animate-pulse rounded-full bg-danger" aria-hidden="true" />
                  <span className="tabular-nums text-ink">Recording {String(Math.floor(dictSeconds / 60)).padStart(2, "0")}:{String(dictSeconds % 60).padStart(2, "0")} / 02:00</span>
                  <span className="text-ink-tertiary">Audio is sent for transcription and is not stored.</span>
                  <button type="button" className="ui-button ui-button-sm" onClick={stopRecording}>
                    Stop and transcribe
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={cancelDictation}>
                    Cancel
                  </button>
                </>
              ) : null}
              {dictation === "listening" ? (
                <>
                  <span className="h-2 w-2 animate-pulse rounded-full bg-accent" aria-hidden="true" />
                  <span className="text-ink">Listening with browser speech… The transcript goes into the text box. Nothing is sent automatically.</span>
                  <button type="button" className="ui-button ui-button-sm" onClick={cancelDictation}>
                    Stop
                  </button>
                </>
              ) : null}
              {dictation === "transcribing" ? (
                <>
                  <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-ink-tertiary border-t-transparent" aria-hidden="true" />
                  <span>Transcribing audio… The audio was not stored. Secrets are redacted from provider errors.</span>
                </>
              ) : null}
              {dictation === "starting" ? <span>Preparing the microphone…</span> : null}
            </div>
          ) : null}
          {dictError ? (
            <div className="mb-1.5 flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger" role="alert">
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1">{dictError}</span>
              <button type="button" className="shrink-0 rounded-full p-0.5 hover:bg-ink/10" onClick={() => setDictError(null)} aria-label="Dismiss dictation message">
                <X size={12} />
              </button>
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            rows={1}
            disabled={disabled}
            placeholder={disabled ? "Select a bot and thread to start chatting" : busy ? "Write a follow-up…" : "Message your bot…"}
            aria-label="Message"
            dir="auto"
            className="max-h-[200px] min-h-[24px] w-full resize-none overflow-y-auto bg-transparent px-1 text-[15px] leading-[22px] text-ink outline-none placeholder:text-ink-tertiary disabled:opacity-50"
          />
          <div className="mt-1.5 flex items-center gap-1">
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                void addFiles(files);
              }}
            />
            <button
              type="button"
              className={cn("ui-icon-button", dictation === "recording" || dictation === "listening" ? "bg-danger/15 text-danger" : "")}
              onClick={() => void startDictation()}
              disabled={disabled || uploading || dictation === "transcribing" || dictation === "starting"}
              aria-label={dictation === "recording" || dictation === "listening" ? "Stop dictation" : "Dictate a message"}
              aria-pressed={dictation === "recording" || dictation === "listening"}
              title={dictation === "recording" ? "Stop recording and transcribe" : "Dictate (speech to text). The transcript goes into the text box and is not sent."}
            >
              <Mic size={16} />
            </button>
            <button
              type="button"
              className="ui-icon-button"
              onClick={() => inputRef.current?.click()}
              disabled={disabled || uploading}
              aria-label="Attach files"
              title="Attach files"
            >
              <Paperclip size={16} />
            </button>
            {busy ? (
              <div className="ms-1 flex items-center gap-1" role="group" aria-label="Follow-up mode">
                <button
                  type="button"
                  className={cn("ui-chip h-7 cursor-pointer gap-1 px-2.5", mode === "queue" ? "border-ink text-ink" : "text-ink-secondary")}
                  aria-pressed={mode === "queue"}
                  onClick={() => setMode("queue")}
                  title="Send after the current turn ends"
                >
                  <ListPlus size={13} /> Queue
                </button>
                <button
                  type="button"
                  className={cn("ui-chip h-7 cursor-pointer gap-1 px-2.5", mode === "steer" ? "border-ink text-ink" : "text-ink-secondary")}
                  aria-pressed={mode === "steer"}
                  onClick={() => setMode("steer")}
                  title="Add an instruction at the next model or tool step"
                >
                  <CornerDownRight size={13} /> Steer
                </button>
              </div>
            ) : (
              <span className="ms-2 hidden text-[12px] text-ink-tertiary sm:inline">Enter to send · Shift+Enter for a new line</span>
            )}
            <div className="ms-auto flex items-center gap-1.5">
              {busy ? (
                <button type="button" className="ui-icon-button" onClick={onStop} aria-label="Stop turn" title="Stop turn">
                  <Square size={14} fill="currentColor" />
                </button>
              ) : null}
              <button
                type="button"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-app transition-opacity disabled:opacity-30"
                onClick={send}
                disabled={!canSend}
                aria-label={busy ? (mode === "steer" ? "Steer" : "Queue message") : "Send message"}
                title={busy ? (mode === "steer" ? "Steer" : "Queue message") : "Send message"}
              >
                <ArrowUp size={18} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
