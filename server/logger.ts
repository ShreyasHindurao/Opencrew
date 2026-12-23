import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { LogEntry } from "../shared/types.ts";
import { redactSecrets } from "./redact.ts";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 4;
const RING_SIZE = 2000;

export function redactAll(text: string, secretValues: string[] = []): string {
  let out = String(text ?? "");
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]");
  out = redactSecrets(out);
  out = out.replace(/\b(?:cookie|set-cookie)\s*:\s*[^\r\n]+/gi, "[redacted cookie]");
  out = out.replace(/\bauthorization\s*:\s*[^\r\n]+/gi, "[redacted authorization]");
  out = out.replace(/([?&](?:api_key|apikey|key|token|secret|password|access_token|refresh_token)=)[^&\s"']+/gi, "$1[redacted]");
  // JSON-style secret fields (for example {"password":"..."}) in summaries and metadata.
  out = out.replace(/\\?"(?:password|passphrase|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|cookie|credential|session)\\?"\s*:\s*\\?"(?:[^"\\]|\\.)*\\?"/gi, (m) => {
    const idx = m.indexOf(":");
    return `${m.slice(0, idx + 1)}"[redacted]"`;
  });
  // key=value or key: value forms outside JSON.
  out = out.replace(/\b(password|passphrase|secret|token|api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?token|refresh[_-]?token)(\s*[:=]\s*)[^\s"',;}\]]+/gi, "$1$2[redacted]");
  for (const secret of secretValues) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * Structured JSON logger with redaction, a bounded ring buffer and rotating files
 * under `<dataDir>/logs/app.log`. Secrets are removed before anything is stored.
 */
export class Logger {
  dataDir: string;
  logDir: string;
  logFile: string;
  level: LogLevel;
  private ring: LogEntry[] = [];
  private secretValues: () => string[] = () => [];
  private writeFailed = false;

  constructor(dataDir: string, opts: { level?: string; secretValues?: () => string[] } = {}) {
    this.dataDir = dataDir;
    this.logDir = join(dataDir, "logs");
    this.logFile = join(this.logDir, "app.log");
    const envLevel = (process.env.OPENCREW_LOG_LEVEL ?? "").toLowerCase();
    const picked = opts.level ?? (envLevel in LEVELS ? envLevel : "info");
    this.level = (picked in LEVELS ? picked : "info") as LogLevel;
    if (opts.secretValues) this.secretValues = opts.secretValues;
    try {
      mkdirSync(this.logDir, { recursive: true });
      this.loadTail();
    } catch {
      // Logging must not stop the server from booting.
    }
  }

  setSecretValues(fn: () => string[]): void {
    this.secretValues = fn;
  }

  private loadTail(): void {
    if (!existsSync(this.logFile)) return;
    try {
      const size = statSync(this.logFile).size;
      const buf = readFileSync(this.logFile);
      const slice = buf.subarray(Math.max(0, size - 256 * 1024)).toString("utf8");
      const lines = slice.split("\n").filter(Boolean).slice(-400);
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as LogEntry;
          if (entry && typeof entry.msg === "string") this.ring.push(entry);
        } catch {
          // skip malformed lines
        }
      }
      if (this.ring.length > RING_SIZE) this.ring = this.ring.slice(-RING_SIZE);
    } catch {
      // ignore
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (!existsSync(this.logFile) || statSync(this.logFile).size < MAX_FILE_BYTES) return;
      for (let i = MAX_FILES; i >= 1; i--) {
        const older = i === 1 ? this.logFile : `${this.logFile}.${i - 1}`;
        const next = `${this.logFile}.${i}`;
        if (existsSync(older)) {
          if (i === MAX_FILES && existsSync(next)) {
            try {
              unlinkSync(next);
            } catch {
              // ignore
            }
          }
          renameSync(older, next);
        }
      }
    } catch {
      // ignore rotation errors
    }
  }

  log(level: LogLevel, msg: string, meta: Record<string, unknown> = {}): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const cleanMsg = redactAll(String(msg), this.secretValues());
    let cleanMeta: Record<string, unknown> = {};
    try {
      const raw = JSON.stringify(meta);
      cleanMeta = JSON.parse(redactAll(raw, this.secretValues()) || "{}");
    } catch {
      cleanMeta = {};
    }
    const entry: LogEntry = { ts: Date.now(), level, msg: cleanMsg, meta: cleanMeta };
    this.ring.push(entry);
    if (this.ring.length > RING_SIZE) this.ring.splice(0, this.ring.length - RING_SIZE);
    if (this.writeFailed) return;
    try {
      this.rotateIfNeeded();
      appendFileSync(this.logFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      this.writeFailed = true;
    }
  }

  debug(msg: string, meta?: Record<string, unknown>): void {
    this.log("debug", msg, meta);
  }
  info(msg: string, meta?: Record<string, unknown>): void {
    this.log("info", msg, meta);
  }
  warn(msg: string, meta?: Record<string, unknown>): void {
    this.log("warn", msg, meta);
  }
  error(msg: string, meta?: Record<string, unknown>): void {
    this.log("error", msg, meta);
  }

  query(opts: { level?: string; q?: string; limit?: number } = {}): { entries: LogEntry[]; total: number; counts: Record<string, number> } {
    const minLevel = opts.level && opts.level in LEVELS ? LEVELS[opts.level as LogLevel] : LEVELS.debug;
    const q = (opts.q ?? "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    const counts: Record<string, number> = { debug: 0, info: 0, warn: 0, error: 0 };
    const filtered: LogEntry[] = [];
    for (const e of this.ring) {
      counts[e.level] = (counts[e.level] ?? 0) + 1;
      if (LEVELS[e.level] < minLevel) continue;
      if (q) {
        const hay = `${e.msg} ${JSON.stringify(e.meta)}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      filtered.push(e);
    }
    const entries = filtered.slice(-limit).map((e) => ({
      ts: e.ts,
      level: e.level,
      msg: redactAll(e.msg, this.secretValues()),
      meta: JSON.parse(redactAll(JSON.stringify(e.meta), this.secretValues()) || "{}"),
    }));
    return { entries, total: filtered.length, counts };
  }

  ringSize(): number {
    return this.ring.length;
  }
}
