import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { TurnRuntime } from "./runtime.ts";
import type { RunReceiptService } from "./receipts.ts";
import type { RemoteAccessService } from "./remote.ts";
import { redactAll } from "./logger.ts";

type Row = Record<string, any>;

export const BOT_API_SCOPES = ["messages:write", "threads:read", "messages:read", "runs:read"] as const;
export type BotApiScope = (typeof BOT_API_SCOPES)[number];

export function hashApiKey(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Non-loopback callers need a configured https public origin. */
export function botApiTransportAllowed(remote: RemoteAccessService, req: IncomingMessage): { ok: boolean; reason: string; localOnly: boolean } {
  const info = remote.resolveClient(req);
  const isLoopback = info.clientIp.startsWith("127.") || info.clientIp === "::1" || info.clientIp === "localhost" || req.socket.remoteAddress === "::1";
  if (isLoopback) return { ok: true, reason: "", localOnly: true };
  const base = remote.publicBaseUrl();
  if (!base) return { ok: false, reason: "The Bot API is local-only until you configure a valid https public URL in Settings → Remote access. External requests are blocked.", localOnly: true };
  if (!info.secure) return { ok: false, reason: "External Bot API requests must arrive over https through your trusted reverse proxy.", localOnly: false };
  return { ok: true, reason: "", localOnly: false };
}

export interface ApiKeyView {
  id: string;
  botId: string;
  label: string;
  prefix: string;
  scopes: string[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  active: boolean;
  expired: boolean;
}

interface KeyRow {
  id: string;
  bot_id: string;
  label: string;
  prefix: string;
  key_hash: string;
  scopes: string;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export interface BotApiDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: TurnRuntime;
  receipts: RunReceiptService;
  remote: RemoteAccessService;
  port: number;
  audit?: (action: string, summary: string, data?: Record<string, unknown>) => void;
  secretValues?: () => string[];
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
}

export class BotApiService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: TurnRuntime;
  receipts: RunReceiptService;
  remote: RemoteAccessService;
  port: number;
  private audit?: BotApiDeps["audit"];
  private secretValues: () => string[];
  private logger?: BotApiDeps["logger"];

  constructor(deps: BotApiDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.runtime = deps.runtime;
    this.receipts = deps.receipts;
    this.remote = deps.remote;
    this.port = deps.port;
    this.audit = deps.audit;
    this.secretValues = deps.secretValues ?? (() => []);
    this.logger = deps.logger;
  }

  private keyView(row: KeyRow): ApiKeyView {
    let scopes: string[] = [];
    try {
      scopes = JSON.parse(row.scopes || "[]");
    } catch {
      scopes = [];
    }
    const now = Date.now();
    return {
      id: row.id,
      botId: row.bot_id,
      label: row.label,
      prefix: row.prefix,
      scopes,
      expiresAt: row.expires_at ?? null,
      lastUsedAt: row.last_used_at ?? null,
      revokedAt: row.revoked_at ?? null,
      createdAt: row.created_at,
      active: !row.revoked_at && (!row.expires_at || row.expires_at > now),
      expired: Boolean(row.expires_at && row.expires_at <= now),
    };
  }

  private clean(scopeKey?: string): string {
    return redactAll(String(scopeKey ?? ""), this.secretValues());
  }

  createKey(botId: string, input: Record<string, unknown>): { key: ApiKeyView; secret: string; warning: string } {
    const bot = this.store.getBot(botId);
    if (bot.deletedAt) throw new AppError(400, "Restore this bot before creating API keys.");
    const label = String(input.label ?? "").trim().slice(0, 80) || "Bot API key";
    let scopes: string[];
    if (input.scopes === undefined || input.scopes === null) scopes = [...BOT_API_SCOPES];
    else if (Array.isArray(input.scopes)) scopes = [...new Set(input.scopes.map(String))];
    else scopes = [...new Set(String(input.scopes).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
    const bad = scopes.filter((s) => !BOT_API_SCOPES.includes(s as BotApiScope));
    if (bad.length) throw new AppError(400, `Unknown scope: ${bad.join(", ")}. Allowed scopes: ${BOT_API_SCOPES.join(", ")}.`);
    if (!scopes.length) throw new AppError(400, "Choose at least one scope for this key.");
    let expiresAt: number | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
      const n = Number(input.expiresAt);
      if (!Number.isFinite(n) || n <= Date.now()) throw new AppError(400, "The expiry time must be in the future.");
      if (n > Date.now() + 5 * 365 * 86_400_000) throw new AppError(400, "The expiry time is too far in the future (5 years max).");
      expiresAt = Math.round(n);
    }
    const prefix = randomBytes(4).toString("hex");
    const secret = `ocb_${prefix}_${randomBytes(24).toString("base64url")}`;
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO bot_api_keys (id, bot_id, label, prefix, key_hash, scopes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, botId, label, prefix, hashApiKey(secret), JSON.stringify(scopes), expiresAt, Date.now());
    this.audit?.("bot_api.key_created", `Bot API key “${label}” created for ${bot.name}.`, { keyId: id, botId, prefix, scopes, expiresAt });
    this.events.publish("botapi.updated", { botId });
    this.logger?.info("Bot API key created", { botId, keyId: id, prefix });
    const row = this.db.prepare(`SELECT * FROM bot_api_keys WHERE id = ?`).get(id) as unknown as KeyRow;
    return { key: this.keyView(row), secret, warning: "Copy this key now. It is shown once and cannot be recovered." };
  }

  listKeys(botId: string): ApiKeyView[] {
    this.store.getBot(botId);
    const rows = this.db.prepare(`SELECT * FROM bot_api_keys WHERE bot_id = ? ORDER BY created_at DESC`).all(botId) as unknown as KeyRow[];
    return rows.map((r) => this.keyView(r));
  }

  revokeKey(botId: string, keyId: string): { key: ApiKeyView } {
    const row = this.db.prepare(`SELECT * FROM bot_api_keys WHERE id = ? AND bot_id = ?`).get(keyId, botId) as unknown as KeyRow | undefined;
    if (!row) throw new AppError(404, "Bot API key not found.");
    if (!row.revoked_at) {
      this.db.prepare(`UPDATE bot_api_keys SET revoked_at = ? WHERE id = ?`).run(Date.now(), keyId);
      this.audit?.("bot_api.key_revoked", `Bot API key “${row.label}” revoked.`, { keyId, botId, prefix: row.prefix });
      this.events.publish("botapi.updated", { botId });
    }
    const fresh = this.db.prepare(`SELECT * FROM bot_api_keys WHERE id = ?`).get(keyId) as unknown as KeyRow;
    return { key: this.keyView(fresh) };
  }

  authenticate(req: IncomingMessage): { key: ApiKeyView; row: KeyRow; botId: string } {
    const auth = String(req.headers.authorization ?? "");
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? "";
    const alt = String(req.headers["x-api-key"] ?? "").trim();
    const secret = bearer || alt;
    if (!secret) throw new AppError(401, "Provide a Bot API key in the Authorization: Bearer header.");
    const row = this.db.prepare(`SELECT * FROM bot_api_keys WHERE key_hash = ?`).get(hashApiKey(secret)) as unknown as KeyRow | undefined;
    if (!row) throw new AppError(401, "This Bot API key is not valid.");
    if (row.revoked_at) throw new AppError(401, "This Bot API key was revoked.");
    if (row.expires_at && row.expires_at <= Date.now()) throw new AppError(401, "This Bot API key has expired.");
    const bot = this.store.getBot(row.bot_id);
    if (bot.deletedAt) throw new AppError(401, "The bot for this key is deleted.");
    this.db.prepare(`UPDATE bot_api_keys SET last_used_at = ? WHERE id = ?`).run(Date.now(), row.id);
    return { key: this.keyView(row), row, botId: row.bot_id };
  }

  private requireScope(key: ApiKeyView, scope: BotApiScope): void {
    if (!key.scopes.includes(scope)) throw new AppError(403, `This key does not have the “${scope}” scope.`);
  }

  rateLimitStatus(keyId: string): { limit: number; used: number; remaining: number } {
    const raw = Number(this.store.getSetting("botapi.rate_limit_per_min"));
    const limit = Number.isFinite(raw) && raw >= 1 ? Math.min(600, Math.round(raw)) : 60;
    const used = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM api_request_log WHERE key_id = ? AND created_at > ?`).get(keyId, Date.now() - 60_000) as Row).c);
    return { limit, used, remaining: Math.max(0, limit - used) };
  }

  checkRateLimit(keyId: string): void {
    const status = this.rateLimitStatus(keyId);
    if (status.used >= status.limit) throw new AppError(429, `Rate limit reached for this Bot API key (${status.limit} requests per minute). Try again shortly.`);
  }

  logRequest(input: {
    keyId: string | null;
    botId: string | null;
    method: string;
    path: string;
    status: number;
    idempotencyKey?: string | null;
    requestHash?: string;
    responseSummary?: unknown;
  }): void {
    const summary = input.responseSummary === undefined ? "" : this.clean(JSON.stringify(input.responseSummary)).slice(0, 4000);
    try {
      this.db
        .prepare(`INSERT INTO api_request_log (id, key_id, bot_id, method, path, status, idempotency_key, request_hash, response_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), input.keyId, input.botId, input.method.slice(0, 10), input.path.slice(0, 300), input.status, input.status >= 200 && input.status < 300 ? input.idempotencyKey ?? null : null, input.requestHash ?? "", input.status >= 200 && input.status < 300 ? summary : "", Date.now());
    } catch (err) {
      // A duplicate idempotency row or logging error must not break the caller's response.
      if (!(err instanceof Error && /UNIQUE/i.test(err.message))) this.logger?.warn("Bot API request log failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private existingIdempotent(keyId: string, idempotencyKey: string): Row | null {
    const row = this.db.prepare(`SELECT response_summary FROM api_request_log WHERE key_id = ? AND idempotency_key = ? AND status >= 200 AND status < 300 LIMIT 1`).get(keyId, idempotencyKey) as Row | undefined;
    if (!row?.response_summary) return null;
    try {
      return JSON.parse(row.response_summary);
    } catch {
      return null;
    }
  }

  private publicMessage(m: Row): Row {
    return { id: m.id, role: m.role, kind: m.kind, content: this.clean(m.content ?? ""), status: m.status, toolName: m.toolName ?? null, createdAt: m.createdAt, attachments: (m.attachments ?? []).map((a: Row) => ({ id: a.id, filename: a.filename, mime: a.mime, size: a.size })) };
  }

  async sendMessage(key: ApiKeyView, botId: string, input: Record<string, unknown>, opts: { idempotencyKey?: string } = {}): Promise<Row> {
    if (botId !== key.botId) throw new AppError(403, "This key is scoped to a different bot.");
    this.requireScope(key, "messages:write");
    const content = String(input.content ?? "").trim();
    if (!content) throw new AppError(400, "Write a message in the content field.");
    if (content.length > 32_000) throw new AppError(400, "The message is too long (32,000 characters max).");
    const idem = String(opts.idempotencyKey ?? input.idempotencyKey ?? "").trim().slice(0, 120) || null;
    if (idem) {
      const existing = this.existingIdempotent(key.id, idem);
      if (existing) return { ...existing, idempotentReplay: true };
    }
    let threadId = input.threadId ? String(input.threadId) : "";
    if (threadId) {
      const th = this.store.getThread(threadId);
      if (th.botId !== botId) throw new AppError(403, "This key cannot access a thread that belongs to another bot.");
    } else {
      const title = String(input.title ?? "").trim() || "API thread";
      const thread = this.store.createThread(botId, title);
      threadId = thread.id;
    }
    let userMessageId = "";
    try {
      const out = this.runtime.enqueueUserMessage({ threadId, content, mode: "send" }) as Row;
      userMessageId = out.message?.id ?? "";
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(400, err instanceof Error ? err.message : "Could not send the message.");
    }
    const wait = input.wait === true || input.wait === "true" || input.wait === "1";
    let status = "accepted";
    let assistant: Row | null = null;
    if (wait) {
      const rawTimeout = Number(this.store.getSetting("botapi.wait_timeout_ms"));
      const timeoutMs = Math.max(1000, Math.min(120_000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 30_000));
      const started = Date.now();
      let jobStatus = "queued";
      while (Date.now() - started < timeoutMs) {
        const job = this.db.prepare(`SELECT status FROM turn_jobs WHERE thread_id = ? AND message_id = ? ORDER BY created_at DESC LIMIT 1`).get(threadId, userMessageId) as { status: string } | undefined;
        if (job) jobStatus = job.status;
        const busy = this.runtime.isBusy(threadId);
        const msgs = this.store.getThreadMessages(threadId).messages as unknown as Row[];
        const found = [...msgs].reverse().find((m) => m.role === "assistant" && m.id !== userMessageId && m.createdAt >= (msgs.find((x) => x.id === userMessageId)?.createdAt ?? 0) && (m.kind === "text" || m.kind === "tool"));
        const reply = [...msgs].reverse().find((m) => m.id === found?.id && m.kind === "text") ?? null;
        if (jobStatus === "done" || jobStatus === "failed" || jobStatus === "cancelled") {
          if (reply) assistant = this.publicMessage(reply);
          status = jobStatus === "done" ? "completed" : jobStatus;
          break;
        }
        if (!busy && !job && msgs.some((m) => m.id === userMessageId)) {
          status = "completed";
          break;
        }
        await sleep(40);
      }
      if (status === "accepted") status = "running";
    }
    const response: Row = { threadId, userMessageId, status, message: assistant };
    return response;
  }

  listThreads(key: ApiKeyView, botId: string): Row {
    if (botId !== key.botId) throw new AppError(403, "This key is scoped to a different bot.");
    this.requireScope(key, "threads:read");
    return {
      threads: this.store.listThreads(botId).map((t) => ({ id: t.id, title: t.title, pinned: t.pinned, archived: t.archived, createdAt: t.createdAt, updatedAt: t.updatedAt })),
    };
  }

  threadMessages(key: ApiKeyView, threadId: string): Row {
    this.requireScope(key, "messages:read");
    const thread = this.store.getThread(threadId);
    if (thread.botId !== key.botId) throw new AppError(403, "This key cannot access a thread that belongs to another bot.");
    const data = this.store.getThreadMessages(threadId);
    return {
      thread: { id: thread.id, title: thread.title, botId: thread.botId },
      messages: (data.messages as unknown as Row[]).filter((m) => m.kind !== "tool" || m.status).map((m) => this.publicMessage(m)),
    };
  }

  getRun(key: ApiKeyView, runId: string): Row {
    this.requireScope(key, "runs:read");
    let receipt: Row;
    try {
      receipt = this.receipts.get(runId);
    } catch {
      throw new AppError(404, "Run not found.");
    }
    let belongs = receipt.botId === key.botId;
    if (!belongs && receipt.threadId) {
      try {
        belongs = this.store.getThread(receipt.threadId).botId === key.botId;
      } catch {
        belongs = false;
      }
    }
    if (!belongs) throw new AppError(403, "This key cannot access a run that belongs to another bot.");
    return {
      run: {
        id: receipt.id,
        threadId: receipt.threadId,
        botId: receipt.botId,
        triggerType: receipt.triggerType,
        triggerName: receipt.triggerName,
        status: receipt.status,
        model: receipt.model,
        startedAt: receipt.startedAt,
        finishedAt: receipt.finishedAt,
        durationMs: receipt.durationMs,
        tokens: receipt.tokens,
        costUsd: receipt.costUsd,
        costKnown: receipt.costKnown,
        costLabel: receipt.costKnown ? "recorded (price table)" : "unknown (no price row)",
        errorSummary: this.clean(receipt.errorSummary ?? ""),
        artifactIds: receipt.artifactIds,
      },
    };
  }

  endpointInfo(botId: string): Row {
    this.store.getBot(botId);
    const publicBase = this.remote.publicBaseUrl();
    const localBase = this.remote.localBaseUrl();
    const base = publicBase ?? localBase;
    return {
      botId,
      localBaseUrl: localBase,
      publicBaseUrl: publicBase,
      activeBaseUrl: base,
      localOnly: !publicBase,
      warning: publicBase
        ? "Public HTTPS origin is configured. Share this base URL with external clients."
        : "Local-only endpoint. External use needs an https public URL in Settings → Remote access.",
      endpoints: {
        sendMessage: `POST ${base}/api/v1/bots/${botId}/messages`,
        listThreads: `GET ${base}/api/v1/bots/${botId}/threads`,
        readMessages: `GET ${base}/api/v1/threads/:threadId/messages`,
        getRun: `GET ${base}/api/v1/runs/:runId`,
      },
      auth: "Send the key as Authorization: Bearer <key>. Keys are scoped to this bot only.",
      scopes: [...BOT_API_SCOPES],
      limits: { bodyBytes: 1024 * 1024, ratePerMinute: this.rateLimitStatus("").limit },
      examples: {
        curl: `curl -X POST "${base}/api/v1/bots/${botId}/messages" \\\n  -H "Authorization: Bearer <key>" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: my-request-1" \\\n  -d '{"content":"Hello","wait":true}'`,
        javascript: `const res = await fetch("${base}/api/v1/bots/${botId}/messages", {\n  method: "POST",\n  headers: { Authorization: "Bearer <key>", "Content-Type": "application/json", "Idempotency-Key": "my-request-1" },\n  body: JSON.stringify({ content: "Hello", wait: true }),\n});\nconst data = await res.json();`,
      },
      notes: [
        "No admin, credential, settings or computer access is available through the Bot API.",
        "Requests are rate limited per key. Bodies over 1 MB are rejected.",
        "Idempotency-Key repeats return the first successful response without starting a second turn.",
      ],
    };
  }

  openapi(botId = ":botId"): Row {
    return {
      openapi: "3.1.0",
      info: { title: "OpenCrew Bot API", version: "1.0.0", description: "Scoped Bot API. Authentication is a per-bot key in Authorization: Bearer." },
      servers: [{ url: this.remote.publicBaseUrl() ?? this.remote.localBaseUrl() }],
      components: {
        securitySchemes: { botKey: { type: "http", scheme: "bearer" } },
      },
      security: [{ botKey: [] }],
      paths: {
        [`/api/v1/bots/${botId}/messages`]: {
          post: {
            summary: "Send a message to a bot and optionally wait for the reply",
            parameters: [
              { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 120 } },
              { name: "botId", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["content"], properties: { content: { type: "string", maxLength: 32000 }, threadId: { type: "string" }, title: { type: "string" }, wait: { type: "boolean" } } } } } },
            responses: { "200": { description: "Accepted or completed" }, "400": { description: "Bad request" }, "401": { description: "Invalid key" }, "403": { description: "Scope or bot mismatch" }, "429": { description: "Rate limited" } },
          },
        },
        [`/api/v1/bots/${botId}/threads`]: { get: { summary: "List threads for the key's bot", responses: { "200": { description: "Threads" } } } },
        "/api/v1/threads/{threadId}/messages": { get: { summary: "Read messages in one of the key's bot's threads", responses: { "200": { description: "Messages" } } } },
        "/api/v1/runs/{runId}": { get: { summary: "Read a run receipt for the key's bot", responses: { "200": { description: "Run" } } } },
      },
    };
  }
}
