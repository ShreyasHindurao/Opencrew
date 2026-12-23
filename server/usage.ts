import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  PriceRow,
  UsageCap,
  UsageCapState,
  UsageLedgerRow,
  UsageSummary,
} from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { ProviderRegistry, ResolvedModel } from "./providers.ts";
import type { Logger } from "./logger.ts";

export interface CapCheckResult {
  blocked: boolean;
  reason?: string;
  cap?: UsageCapState;
  warnings: UsageCapState[];
}

interface CapRow {
  id: string;
  scope: string;
  scope_id: string;
  period: string;
  token_limit: number | null;
  usd_limit: number | null;
  warn_percent: number;
  hard_stop: number;
  created_at: number;
  updated_at: number;
}

function periodBounds(period: "daily" | "monthly", now = Date.now()): { start: number; end: number; label: string } {
  const d = new Date(now);
  if (period === "daily") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { start, end: start + 86400_000, label: new Date(start).toISOString().slice(0, 10) };
  }
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, end, label: new Date(start).toISOString().slice(0, 7) };
}

export class UsageService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  logger: Logger;
  providers: ProviderRegistry;

  constructor(opts: { db: DatabaseSync; store: Store; events: EventHub; providers: ProviderRegistry; logger: Logger }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.providers = opts.providers;
    this.logger = opts.logger;
  }

  private audit(type: string, summary: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
  }

  // ── Pricing ───────────────────────────────────────────────────

  private overridePrice(modelRef: string, modelId?: string): { input: number | null; output: number | null; found: boolean } {
    const refs = modelId && modelId !== modelRef ? [modelRef, modelId] : [modelRef];
    for (const key of refs) {
      const row = this.db.prepare(`SELECT input_price, output_price FROM price_table WHERE model_ref = ?`).get(key) as
        | { input_price: number | null; output_price: number | null }
        | undefined;
      if (row) return { input: row.input_price, output: row.output_price, found: true };
    }
    return { input: null, output: null, found: false };
  }

  resolvePrice(model: ResolvedModel): { input: number | null; output: number | null; known: boolean } {
    const override = this.overridePrice(model.ref, model.modelId);
    if (override.found) {
      const input = override.input ?? model.inputPrice;
      const output = override.output ?? model.outputPrice;
      return { input, output, known: input !== null || output !== null };
    }
    return { input: model.inputPrice, output: model.outputPrice, known: model.inputPrice !== null || model.outputPrice !== null };
  }

  prices(): PriceRow[] {
    const models = this.providers.listModels({ requireTools: false });
    const seen = new Set<string>();
    const out: PriceRow[] = [];
    for (const m of models) {
      const ref = `${m.providerId}|${m.modelId}`;
      seen.add(ref);
      const o = this.overridePrice(ref);
      out.push({
        modelRef: ref,
        displayName: `${m.providerName} / ${m.displayName}`,
        inputPrice: o.found ? (o.input ?? m.inputPrice) : m.inputPrice,
        outputPrice: o.found ? (o.output ?? m.outputPrice) : m.outputPrice,
        source: o.found ? "override" : "model",
        updatedAt: null,
      });
    }
    const rows = this.db.prepare(`SELECT * FROM price_table ORDER BY model_ref ASC`).all() as
      | { model_ref: string; input_price: number | null; output_price: number | null; updated_at: number }[];
    for (const r of rows) {
      if (seen.has(r.model_ref)) {
        const hit = out.find((x) => x.modelRef === r.model_ref);
        if (hit) hit.updatedAt = r.updated_at;
        continue;
      }
      out.push({
        modelRef: r.model_ref,
        displayName: r.model_ref,
        inputPrice: r.input_price,
        outputPrice: r.output_price,
        source: "override",
        updatedAt: r.updated_at,
      });
    }
    return out;
  }

  setPrices(rows: { modelRef: string; inputPrice: number | null; outputPrice: number | null }[]): PriceRow[] {
    if (!Array.isArray(rows)) throw new AppError(400, "Send a list of price rows.");
    const clean = (v: unknown, label: string): number | null => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 10_000) throw new AppError(400, `${label} must be a number from 0 to 10000 (USD per million tokens), or empty.`);
      return n;
    };
    const now = Date.now();
    for (const r of rows.slice(0, 200)) {
      const ref = String(r.modelRef ?? "").trim();
      if (!ref) continue;
      const input = clean(r.inputPrice, "Input price");
      const output = clean(r.outputPrice, "Output price");
      if (input === null && output === null) {
        this.db.prepare(`DELETE FROM price_table WHERE model_ref = ?`).run(ref);
      } else {
        this.db
          .prepare(
            `INSERT INTO price_table (model_ref, input_price, output_price, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(model_ref) DO UPDATE SET input_price = excluded.input_price, output_price = excluded.output_price, updated_at = excluded.updated_at`,
          )
          .run(ref, input, output, now);
      }
    }
    this.audit("usage.prices_changed", `Price table updated (${rows.length} entries).`, { count: rows.length });
    this.events.publish("usage.updated", {});
    return this.prices();
  }

  // ── Ledger writes ─────────────────────────────────────────────

  /**
   * Record one model call. Throws when the ledger write fails, so a turn stops
   * instead of spending without metering.
   */
  recordModelCall(input: {
    botId?: string | null;
    threadId?: string | null;
    taskId?: string | null;
    purpose: string;
    model: ResolvedModel;
    prompt: number;
    completion: number;
    cachedTokens?: number;
  }): { id: string; costUsd: number; costKnown: boolean } {
    const prompt = Math.max(0, Math.round(input.prompt || 0));
    const completion = Math.max(0, Math.round(input.completion || 0));
    const cached = Math.max(0, Math.round(input.cachedTokens || 0));
    const price = this.resolvePrice(input.model);
    const cost = price.known ? (prompt * (price.input ?? 0) + completion * (price.output ?? 0)) / 1_000_000 : 0;
    let roomId: string | null = null;
    let projectId: string | null = null;
    let botId = input.botId ?? null;
    if (input.threadId) {
      try {
        const t = this.db.prepare(`SELECT bot_id, room_id, project_id FROM threads WHERE id = ?`).get(input.threadId) as
          | { bot_id: string; room_id: string | null; project_id: string | null }
          | undefined;
        if (t) {
          roomId = t.room_id ?? null;
          projectId = t.project_id ?? null;
          if (!botId) botId = t.bot_id;
        }
      } catch {
        // keep nulls
      }
    }
    const id = randomUUID();
    try {
      this.db
        .prepare(
          `INSERT INTO usage_events (id, bot_id, thread_id, model, prompt_tokens, completion_tokens, cost_usd, created_at,
             provider_id, provider_name, purpose, cost_known, task_id, room_id, project_id, cached_tokens, kind, tool_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'model', NULL)`,
        )
        .run(
          id,
          botId,
          input.threadId ?? null,
          input.model.modelId,
          prompt,
          completion,
          cost,
          Date.now(),
          input.model.providerId,
          input.model.providerName,
          input.purpose,
          price.known ? 1 : 0,
          input.taskId ?? null,
          roomId,
          projectId,
          cached,
        );
    } catch (err) {
      throw new AppError(500, `Usage metering failed, so the turn stopped to prevent uncapped spend: ${err instanceof Error ? err.message : "database error"}`);
    }
    return { id, costUsd: cost, costKnown: price.known };
  }

  recordToolCall(input: {
    botId?: string | null;
    threadId?: string | null;
    taskId?: string | null;
    toolName: string;
    durationMs?: number;
    ok?: boolean;
  }): { id: string } {
    let roomId: string | null = null;
    let projectId: string | null = null;
    if (input.threadId) {
      try {
        const t = this.db.prepare(`SELECT room_id, project_id FROM threads WHERE id = ?`).get(input.threadId) as
          | { room_id: string | null; project_id: string | null }
          | undefined;
        if (t) {
          roomId = t.room_id ?? null;
          projectId = t.project_id ?? null;
        }
      } catch {
        // ignore
      }
    }
    const id = randomUUID();
    try {
      this.db
        .prepare(
          `INSERT INTO usage_events (id, bot_id, thread_id, model, prompt_tokens, completion_tokens, cost_usd, created_at,
             provider_id, provider_name, purpose, cost_known, task_id, room_id, project_id, cached_tokens, kind, tool_name)
           VALUES (?, ?, ?, NULL, 0, 0, 0, ?, NULL, NULL, 'tool', 1, ?, ?, ?, 0, 'tool', ?)`,
        )
        .run(id, input.botId ?? null, input.threadId ?? null, Date.now(), input.taskId ?? null, roomId, projectId, input.toolName);
    } catch (err) {
      throw new AppError(500, `Usage metering failed, so the turn stopped: ${err instanceof Error ? err.message : "database error"}`);
    }
    return { id };
  }

  // ── Caps ──────────────────────────────────────────────────────

  private scopeName(scope: string, scopeId: string): string {
    if (scope === "workspace") return "Workspace";
    if (scope === "bot") {
      try {
        return this.store.getBot(scopeId).name;
      } catch {
        return "Unknown bot";
      }
    }
    if (scope === "thread") {
      try {
        return this.store.getThread(scopeId).title;
      } catch {
        return "Unknown thread";
      }
    }
    return scopeId;
  }

  private rowToCap(r: CapRow): UsageCap {
    return {
      id: r.id,
      scope: r.scope as UsageCap["scope"],
      scopeId: r.scope_id,
      scopeName: this.scopeName(r.scope, r.scope_id),
      period: r.period as UsageCap["period"],
      tokenLimit: r.token_limit ?? null,
      usdLimit: r.usd_limit ?? null,
      warnPercent: r.warn_percent,
      hardStop: Boolean(r.hard_stop),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listCaps(): UsageCap[] {
    const rows = this.db.prepare(`SELECT * FROM usage_caps ORDER BY scope ASC, created_at ASC`).all() as unknown as CapRow[];
    return rows.map((r) => this.rowToCap(r));
  }

  upsertCap(input: Record<string, unknown>): UsageCap {
    const scope = String(input.scope ?? "") as UsageCap["scope"];
    const period = String(input.period ?? "") as UsageCap["period"];
    if (!["workspace", "bot", "thread"].includes(scope)) throw new AppError(400, "Scope must be workspace, bot or thread.");
    if (!["daily", "monthly"].includes(period)) throw new AppError(400, "Period must be daily or monthly.");
    let scopeId = String(input.scopeId ?? "").trim();
    if (scope === "workspace") scopeId = "";
    else {
      if (!scopeId) throw new AppError(400, `Choose a ${scope} for this cap.`);
      if (scope === "bot") this.store.getBot(scopeId);
      if (scope === "thread") this.store.getThread(scopeId);
    }
    const numOrNull = (v: unknown, label: string, max: number): number | null => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0 || n > max) throw new AppError(400, `${label} must be a positive number up to ${max}, or empty.`);
      return n;
    };
    const tokenLimit = numOrNull(input.tokenLimit, "Token limit", 1e12);
    const usdLimit = numOrNull(input.usdLimit, "USD limit", 1e7);
    if (tokenLimit === null && usdLimit === null) throw new AppError(400, "Add a token limit, a USD limit, or both.");
    let warnPercent = 80;
    if (input.warnPercent !== undefined && input.warnPercent !== null && input.warnPercent !== "") {
      const w = Number(input.warnPercent);
      if (!Number.isFinite(w) || w < 0 || w > 100) throw new AppError(400, "Warning threshold must be from 0 to 100.");
      warnPercent = Math.round(w);
    }
    const hardStop = input.hardStop !== false;
    const now = Date.now();
    const existing = this.db
      .prepare(`SELECT id, created_at FROM usage_caps WHERE scope = ? AND scope_id = ? AND period = ?`)
      .get(scope, scopeId, period) as { id: string; created_at: number } | undefined;
    const id = existing?.id ?? randomUUID();
    if (existing) {
      this.db
        .prepare(`UPDATE usage_caps SET token_limit = ?, usd_limit = ?, warn_percent = ?, hard_stop = ?, updated_at = ? WHERE id = ?`)
        .run(tokenLimit, usdLimit, warnPercent, hardStop ? 1 : 0, now, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO usage_caps (id, scope, scope_id, period, token_limit, usd_limit, warn_percent, hard_stop, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, scope, scopeId, period, tokenLimit, usdLimit, warnPercent, hardStop ? 1 : 0, now, now);
    }
    this.audit("usage.cap_changed", `${period} ${scope} cap saved.`, { id, scope, scopeId, period, tokenLimit, usdLimit, warnPercent, hardStop });
    this.events.publish("usage.updated", {});
    return this.rowToCap(this.db.prepare(`SELECT * FROM usage_caps WHERE id = ?`).get(id) as unknown as CapRow);
  }

  deleteCap(id: string): { ok: boolean } {
    const row = this.db.prepare(`SELECT * FROM usage_caps WHERE id = ?`).get(id) as CapRow | undefined;
    if (!row) throw new AppError(404, "Usage cap not found.");
    this.db.prepare(`DELETE FROM usage_caps WHERE id = ?`).run(id);
    this.audit("usage.cap_deleted", `Usage cap removed for ${row.scope}.`, { id, scope: row.scope, scopeId: row.scope_id, period: row.period });
    this.events.publish("usage.updated", {});
    return { ok: true };
  }

  private usageTotals(where: string, args: any[]): { tokens: number; usd: number; unknownPricingCalls: number; calls: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
                COALESCE(SUM(CASE WHEN cost_known = 1 THEN cost_usd ELSE 0 END), 0) AS usd,
                COALESCE(SUM(CASE WHEN cost_known = 0 THEN 1 ELSE 0 END), 0) AS unknown_calls,
                COUNT(*) AS calls
         FROM usage_events WHERE kind = 'model'${where ? ` AND ${where}` : ""}`,
      )
      .get(...args) as { tokens: number; usd: number; unknown_calls: number; calls: number };
    return { tokens: Number(row.tokens), usd: Number(row.usd), unknownPricingCalls: Number(row.unknown_calls), calls: Number(row.calls) };
  }

  private capUsage(cap: UsageCap, now = Date.now()): { tokens: number; usd: number; unknownPricingCalls: number; resetAt: number; periodLabel: string } {
    const bounds = periodBounds(cap.period, now);
    const where: string[] = [`created_at >= ? AND created_at < ?`];
    const args: any[] = [bounds.start, bounds.end];
    if (cap.scope === "bot") {
      where.push(`bot_id = ?`);
      args.push(cap.scopeId);
    } else if (cap.scope === "thread") {
      where.push(`thread_id = ?`);
      args.push(cap.scopeId);
    }
    const t = this.usageTotals(where.join(" AND "), args);
    return { tokens: t.tokens, usd: t.usd, unknownPricingCalls: t.unknownPricingCalls, resetAt: bounds.end, periodLabel: bounds.label };
  }

  capState(cap: UsageCap, now = Date.now()): UsageCapState {
    const u = this.capUsage(cap, now);
    const tokenPercent = cap.tokenLimit !== null ? Math.round((u.tokens / cap.tokenLimit) * 1000) / 10 : null;
    const usdPercent = cap.usdLimit !== null ? Math.round((u.usd / cap.usdLimit) * 1000) / 10 : null;
    const tokenReached = cap.tokenLimit !== null && u.tokens >= cap.tokenLimit;
    const usdReached = cap.usdLimit !== null && u.usd >= cap.usdLimit;
    const reached = tokenReached || usdReached;
    const maxPercent = Math.max(tokenPercent ?? 0, usdPercent ?? 0);
    let state: UsageCapState["state"] = "ok";
    if (reached) state = cap.hardStop ? "blocked" : "warning";
    else if (maxPercent >= cap.warnPercent) state = "warning";
    const resets = new Date(u.resetAt).toISOString();
    let message = "";
    if (state === "blocked") {
      const why = tokenReached
        ? `${u.tokens} of ${cap.tokenLimit} tokens`
        : `$${u.usd.toFixed(4)} of $${cap.usdLimit!.toFixed(2)}`;
      message = `Limit reached (${why}). Work stops until this ${cap.period} period resets at ${resets}.`;
    } else if (state === "warning") {
      message = reached
        ? `Limit reached (${maxPercent}%). Work continues because hard stop is off. Period resets at ${resets}.`
        : `Warning: ${maxPercent}% of the limit is used. Hard stop applies at 100%. Period resets at ${resets}.`;
    } else {
      message = `${maxPercent}% used. Period resets at ${resets}.`;
    }
    if (u.unknownPricingCalls > 0 && cap.usdLimit !== null) {
      message += ` ${u.unknownPricingCalls} model call${u.unknownPricingCalls === 1 ? " has" : "s have"} unknown pricing and are not counted in the USD total.`;
    }
    return {
      cap,
      tokens: u.tokens,
      usd: u.usd,
      unknownPricingCalls: u.unknownPricingCalls,
      tokenPercent,
      usdPercent,
      state,
      message,
    };
  }

  /** Server-side cap check. Called before every model call and every tool step. */
  checkCaps(scope: { botId?: string | null; threadId?: string | null }, now = Date.now()): CapCheckResult {
    const caps = this.listCaps().filter((c) => {
      if (c.scope === "workspace") return true;
      if (c.scope === "bot") return Boolean(scope.botId) && c.scopeId === scope.botId;
      if (c.scope === "thread") return Boolean(scope.threadId) && c.scopeId === scope.threadId;
      return false;
    });
    const warnings: UsageCapState[] = [];
    for (const cap of caps) {
      const st = this.capState(cap, now);
      if (st.state === "blocked" && cap.hardStop) {
        return { blocked: true, reason: st.message, cap: st, warnings };
      }
      if (st.state === "warning") warnings.push(st);
    }
    return { blocked: false, warnings };
  }

  summary(opts: { period?: "daily" | "monthly" } = {}): UsageSummary {
    const now = Date.now();
    const period = opts.period === "monthly" ? "monthly" : "daily";
    const bounds = periodBounds(period, now);
    const totals = this.usageTotals(`created_at >= ? AND created_at < ?`, [bounds.start, bounds.end]);
    const toolRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM usage_events WHERE kind = 'tool' AND created_at >= ? AND created_at < ?`)
      .get(bounds.start, bounds.end) as { c: number };
    const byBotRows = this.db
      .prepare(
        `SELECT bot_id, SUM(prompt_tokens + completion_tokens) AS tokens,
                SUM(CASE WHEN cost_known = 1 THEN cost_usd ELSE 0 END) AS usd, COUNT(*) AS calls
         FROM usage_events WHERE kind = 'model' AND created_at >= ? AND created_at < ? GROUP BY bot_id ORDER BY tokens DESC LIMIT 50`,
      )
      .all(bounds.start, bounds.end) as { bot_id: string | null; tokens: number; usd: number; calls: number }[];
    const byBot = byBotRows.map((r) => {
      let botName = "Workspace";
      if (r.bot_id) {
        try {
          botName = this.store.getBot(r.bot_id).name;
        } catch {
          botName = "Deleted bot";
        }
      }
      return { botId: r.bot_id, botName, tokens: Number(r.tokens), usd: Number(r.usd), calls: Number(r.calls) };
    });
    const caps = this.listCaps().map((c) => this.capState(c, now));
    const recentRows = this.db
      .prepare(`SELECT * FROM usage_events WHERE kind IN ('model','tool') ORDER BY created_at DESC LIMIT 60`)
      .all() as Record<string, any>[];
    const recent: UsageLedgerRow[] = recentRows.map((r) => {
      let botName = "";
      if (r.bot_id) {
        try {
          botName = this.store.getBot(r.bot_id).name;
        } catch {
          botName = "Deleted bot";
        }
      }
      return {
        id: r.id,
        kind: r.kind === "tool" ? "tool" : "model",
        botId: r.bot_id ?? null,
        botName,
        threadId: r.thread_id ?? null,
        taskId: r.task_id ?? null,
        roomId: r.room_id ?? null,
        projectId: r.project_id ?? null,
        providerName: r.provider_name ?? null,
        model: r.model ?? null,
        toolName: r.tool_name ?? null,
        promptTokens: Number(r.prompt_tokens ?? 0),
        completionTokens: Number(r.completion_tokens ?? 0),
        cachedTokens: Number(r.cached_tokens ?? 0),
        costUsd: Number(r.cost_usd ?? 0),
        costKnown: Boolean(r.cost_known),
        purpose: r.purpose ?? "chat",
        createdAt: r.created_at,
      };
    });
    return {
      generatedAt: now,
      period,
      totals: {
        calls: totals.calls,
        toolCalls: Number(toolRow.c),
        promptTokens: 0,
        completionTokens: 0,
        tokens: totals.tokens,
        usd: totals.usd,
        unknownPricingCalls: totals.unknownPricingCalls,
      },
      caps,
      byBot,
      recent,
    };
  }
}
