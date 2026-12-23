import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ModelNotConfiguredError, ProviderError, type ChatMessage, type StreamResult, type ToolDef } from "./model.ts";
import type { Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import { streamWithProvider, type ProviderRegistry, type ResolvedModel } from "./providers.ts";
import type { ThreadModelSettings } from "../shared/types.ts";
import { AppError } from "./store.ts";
import type { UsageService } from "./usage.ts";

export interface UsageRecord {
  botId?: string | null;
  threadId?: string | null;
  taskId?: string | null;
  purpose: string;
  model: ResolvedModel;
  prompt: number;
  completion: number;
  cachedTokens?: number;
}

export interface ToolUsageRecord {
  botId?: string | null;
  threadId?: string | null;
  taskId?: string | null;
  toolName: string;
  durationMs: number;
  ok: boolean;
  error?: string;
}

export interface CandidateQuery {
  botId?: string | null;
  threadId?: string | null;
  helper?: boolean;
  prefer?: string | null;
}

export class ModelGateway {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  registry: ProviderRegistry;
  usage: UsageService | null;

  constructor(opts: { db: DatabaseSync; store: Store; events: EventHub; registry: ProviderRegistry; usage?: UsageService | null }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.registry = opts.registry;
    this.usage = opts.usage ?? null;
  }

  setUsage(usage: UsageService): void {
    this.usage = usage;
  }

  private botAllowlist(botId: string): { models: string[]; providers: string[] } {
    try {
      const row = this.db.prepare(`SELECT model_allowlist, provider_allowlist FROM bot_permissions WHERE bot_id = ?`).get(botId) as
        | { model_allowlist: string; provider_allowlist: string }
        | undefined;
      if (!row) return { models: [], providers: [] };
      const parse = (s: string): string[] => {
        try {
          const p = JSON.parse(s || "[]");
          return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
        } catch {
          return [];
        }
      };
      return { models: parse(row.model_allowlist), providers: parse(row.provider_allowlist) };
    } catch {
      return { models: [], providers: [] };
    }
  }

  getThreadModelSettings(threadId: string): ThreadModelSettings {
    const row = this.db.prepare(`SELECT * FROM thread_model_settings WHERE thread_id = ?`).get(threadId) as
      | { thread_id: string; model: string | null; helper_model: string | null; fallback_models: string }
      | undefined;
    if (!row) return { threadId, model: null, helperModel: null, fallbackModels: [] };
    let fallbackModels: string[] = [];
    try {
      const parsed = JSON.parse(row.fallback_models || "[]");
      if (Array.isArray(parsed)) fallbackModels = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      fallbackModels = [];
    }
    return { threadId, model: row.model ?? null, helperModel: row.helper_model ?? null, fallbackModels };
  }

  saveThreadModelSettings(
    threadId: string,
    patch: { model?: string | null; helperModel?: string | null; fallbackModels?: string[] },
  ): ThreadModelSettings {
    this.store.getThread(threadId);
    const current = this.getThreadModelSettings(threadId);
    const next: ThreadModelSettings = {
      threadId,
      model: patch.model !== undefined ? this.validateRefOrNull(patch.model) : current.model,
      helperModel: patch.helperModel !== undefined ? this.validateRefOrNull(patch.helperModel) : current.helperModel,
      fallbackModels:
        patch.fallbackModels !== undefined
          ? this.validateFallbackList(patch.fallbackModels, patch.model !== undefined ? patch.model : current.model)
          : current.fallbackModels,
    };
    this.db
      .prepare(
        `INSERT INTO thread_model_settings (thread_id, model, helper_model, fallback_models, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET model = excluded.model, helper_model = excluded.helper_model,
           fallback_models = excluded.fallback_models, updated_at = excluded.updated_at`,
      )
      .run(threadId, next.model, next.helperModel, JSON.stringify(next.fallbackModels), Date.now());
    // Mirror the main model to the legacy thread column used by older UI pieces.
    this.db.prepare(`UPDATE threads SET model_override = ? WHERE id = ?`).run(next.model, threadId);
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'model.settings_changed', 'owner', ?, ?, ?)`)
      .run(
        randomUUID(),
        `Thread model settings changed for thread ${threadId}.`,
        JSON.stringify({ threadId, model: next.model, helperModel: next.helperModel, fallbackModels: next.fallbackModels }),
        Date.now(),
      );
    this.events.publish("thread.model_settings", { threadId, settings: next });
    return next;
  }

  private validateRefOrNull(ref: string | null | undefined): string | null {
    if (ref === null || ref === undefined || ref === "") return null;
    const text = String(ref).trim();
    const resolved = this.registry.resolveRef(text);
    if (!resolved) throw new AppError(400, "That model is not in the model catalog. Refresh the provider models and try again.");
    return resolved.ref;
  }

  private validateFallbackList(list: string[], mainModel: string | null | undefined): string[] {
    if (!Array.isArray(list)) throw new AppError(400, "fallbackModels must be an array.");
    const out: string[] = [];
    const main = mainModel ? this.registry.resolveRef(String(mainModel))?.ref ?? null : null;
    for (const raw of list.slice(0, 8)) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const resolved = this.registry.resolveRef(raw);
      if (!resolved) throw new AppError(400, `Fallback model is not in the catalog: ${raw}`);
      if (resolved.ref === main) continue;
      if (!out.includes(resolved.ref)) out.push(resolved.ref);
    }
    return out;
  }

  /** Ordered model candidates for a turn: explicit preference, thread override, bot model, workspace default, then fallbacks. */
  resolveCandidates(q: CandidateQuery): ResolvedModel[] {
    const refs: string[] = [];
    if (q.prefer) refs.push(q.prefer);
    const ts = q.threadId ? this.getThreadModelSettings(q.threadId) : null;
    if (q.helper) {
      if (ts?.helperModel) refs.push(ts.helperModel);
      else if (ts?.model) refs.push(ts.model);
    } else if (ts?.model) {
      refs.push(ts.model);
    } else if (q.threadId) {
      try {
        const legacy = this.store.getThread(q.threadId).modelOverride;
        if (legacy) refs.push(legacy);
      } catch {
        // thread may be gone
      }
    }
    let botModel: string | null = null;
    if (q.botId) {
      try {
        botModel = this.store.getBot(q.botId).model ?? null;
      } catch {
        botModel = null;
      }
    }
    if (botModel) refs.push(botModel);
    const def = this.store.getSetting("default_model");
    if (def) refs.push(def);
    if (ts && !q.helper) {
      for (const fb of ts.fallbackModels) refs.push(fb);
    }
    const out: ResolvedModel[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const resolved = this.registry.resolveRef(ref);
      if (!resolved) continue;
      if (seen.has(resolved.ref)) continue;
      seen.add(resolved.ref);
      out.push(resolved);
    }
    // Per-bot allowlists are enforced for every model path, including helper and background calls.
    if (q.botId) {
      const allow = this.botAllowlist(q.botId);
      if (allow.models.length > 0 || allow.providers.length > 0) {
        return out.filter((m) => {
          if (allow.providers.length > 0 && !allow.providers.includes(m.providerId)) return false;
          if (allow.models.length > 0 && !allow.models.includes(m.ref)) return false;
          return true;
        });
      }
    }
    return out;
  }

  modelLabel(ref: string | null | undefined): string {
    if (!ref) return "";
    const r = this.registry.resolveRef(ref);
    return r ? r.displayName : ref;
  }

  recordUsage(u: UsageRecord): void {
    const prompt = Math.max(0, Math.round(u.prompt || 0));
    const completion = Math.max(0, Math.round(u.completion || 0));
    const m = u.model;
    // With a usage service the ledger write is required and throws on failure (fail closed).
    if (this.usage) {
      this.usage.recordModelCall({
        botId: u.botId ?? null,
        threadId: u.threadId ?? null,
        taskId: u.taskId ?? null,
        purpose: u.purpose,
        model: m,
        prompt,
        completion,
        cachedTokens: u.cachedTokens ?? 0,
      });
      return;
    }
    const hasPrice = m.inputPrice !== null || m.outputPrice !== null;
    const cost = ((prompt * (m.inputPrice ?? 0)) + (completion * (m.outputPrice ?? 0))) / 1_000_000;
    try {
      this.db
        .prepare(
          `INSERT INTO usage_events (id, bot_id, thread_id, model, prompt_tokens, completion_tokens, cost_usd, created_at,
             provider_id, provider_name, purpose, cost_known)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          u.botId ?? null,
          u.threadId ?? null,
          m.modelId,
          prompt,
          completion,
          hasPrice ? cost : 0,
          Date.now(),
          m.providerId,
          m.providerName,
          u.purpose,
          hasPrice ? 1 : 0,
        );
    } catch {
      // Legacy path without a usage service.
    }
  }

  recordToolUsage(u: ToolUsageRecord): void {
    if (this.usage) {
      this.usage.recordToolCall({
        botId: u.botId ?? null,
        threadId: u.threadId ?? null,
        taskId: u.taskId ?? null,
        toolName: u.toolName,
        durationMs: u.durationMs,
        ok: u.ok,
      });
    }
    try {
      this.db
        .prepare(
          `INSERT INTO tool_usage (id, bot_id, thread_id, task_id, tool_name, duration_ms, ok, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          u.botId ?? null,
          u.threadId ?? null,
          u.taskId ?? null,
          u.toolName,
          Math.max(0, Math.round(u.durationMs)),
          u.ok ? 1 : 0,
          (u.error ?? "").slice(0, 500),
          Date.now(),
        );
    } catch {
      // Detailed tool usage table is best effort.
    }
  }

  async streamChat(opts: {
    candidates: ResolvedModel[];
    messages: ChatMessage[];
    tools?: ToolDef[];
    signal: AbortSignal;
    onDelta: (delta: string) => void;
    timeoutMs?: number;
    purpose: string;
    botId?: string | null;
    threadId?: string | null;
    allowFallback?: boolean;
  }): Promise<{ result: StreamResult; model: ResolvedModel; attempts: { ref: string; error: string }[] }> {
    const candidates = opts.candidates;
    if (candidates.length === 0) {
      throw new ModelNotConfiguredError(
        "No model is configured. Add a provider and a model in Settings → Providers and choose a default model.",
      );
    }
    const attempts: { ref: string; error: string }[] = [];
    const max = opts.allowFallback === false ? 1 : candidates.length;
    let lastErr: unknown = null;
    for (let i = 0; i < max; i++) {
      const model = candidates[i];
      if (opts.signal.aborted) throw new DOMException("Aborted", "AbortError");
      // Cap check before every provider call, including background and scheduled runs.
      if (this.usage) {
        const cap = this.usage.checkCaps({ botId: opts.botId ?? null, threadId: opts.threadId ?? null });
        if (cap.blocked) {
          this.events.publish("usage.cap_blocked", { threadId: opts.threadId ?? null, botId: opts.botId ?? null, reason: cap.reason });
          throw new AppError(429, cap.reason ?? "A usage cap stopped this call.");
        }
      }
      try {
        const result = await streamWithProvider({
          model,
          messages: opts.messages,
          tools: opts.tools,
          signal: opts.signal,
          onDelta: i === 0 ? opts.onDelta : () => undefined,
          timeoutMs: opts.timeoutMs,
        });
        if (i > 0) {
          // Replay content that the fallback produced for consumers that did not see earlier deltas.
          if (result.content) opts.onDelta(result.content);
          this.events.publish("model.fallback", {
            threadId: opts.threadId ?? null,
            from: attempts[attempts.length - 1]?.ref ?? candidates[0].ref,
            to: model.ref,
            reason: attempts[attempts.length - 1]?.error ?? "",
          });
        }
        const usageRecord = result.usage as { prompt?: number; completion?: number; cached?: number } | undefined;
        this.recordUsage({
          botId: opts.botId ?? null,
          threadId: opts.threadId ?? null,
          purpose: opts.purpose,
          model,
          prompt: usageRecord?.prompt ?? 0,
          completion: usageRecord?.completion ?? 0,
          cachedTokens: usageRecord?.cached ?? 0,
        });
        return { result, model, attempts };
      } catch (err) {
        if (opts.signal.aborted) throw err;
        lastErr = err;
        // Config problems should not trigger fallback; provider errors may.
        if (err instanceof ModelNotConfiguredError) throw err;
        const message = err instanceof Error ? err.message : "Provider call failed.";
        attempts.push({ ref: model.ref, error: message });
        if (!(err instanceof ProviderError)) throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new ProviderError("The model provider call failed.");
  }

  async callText(opts: {
    system: string;
    user: string;
    signal: AbortSignal;
    purpose: string;
    botId?: string | null;
    threadId?: string | null;
    helper?: boolean;
    prefer?: string | null;
    allowFallback?: boolean;
  }): Promise<{ text: string; model: ResolvedModel }> {
    const candidates = this.resolveCandidates({
      botId: opts.botId ?? null,
      threadId: opts.threadId ?? null,
      helper: opts.helper,
      prefer: opts.prefer ?? null,
    });
    const messages: ChatMessage[] = [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ];
    const { result, model } = await this.streamChat({
      candidates,
      messages,
      signal: opts.signal,
      onDelta: () => undefined,
      timeoutMs: 90_000,
      purpose: opts.purpose,
      botId: opts.botId ?? null,
      threadId: opts.threadId ?? null,
      allowFallback: opts.allowFallback,
    });
    return { text: result.content, model };
  }
}
