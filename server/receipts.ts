import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import { redactAll } from "./logger.ts";

type Row = Record<string, any>;

const MAX_LOG_BYTES = 1024 * 1024;

export interface ReceiptBeginInput {
  runId: string;
  threadId?: string | null;
  botId?: string | null;
  inputSummary?: string;
  idempotencyKey?: string;
  startedAt?: number;
}

export interface ReceiptFinishInput {
  status: "done" | "failed" | "cancelled";
  error?: string;
  model?: string | null;
  finishedAt?: number;
  eventPointer?: number | null;
}

export interface ThreadTriggerTag {
  triggerType: string;
  triggerId: string;
  triggerName: string;
  snapshot?: Record<string, unknown>;
}

function safeId(id: string): string {
  return String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120) || "run";
}

/**
 * Immutable per-run receipts with append-only per-run log files.
 * A receipt is written when the turn starts and finalized once; later finalize
 * calls return the stored receipt unchanged.
 */
export class RunReceiptService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runsDir: string;
  private triggers = new Map<string, ThreadTriggerTag>();
  private logSizes = new Map<string, number>();

  constructor(deps: { db: DatabaseSync; store: Store; events: EventHub; dataDir: string }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.runsDir = join(deps.dataDir, "logs", "runs");
    try {
      mkdirSync(this.runsDir, { recursive: true });
    } catch {
      // directory creation failure is reported on first log write
    }
  }

  /** Tag the next run in a thread with its trigger (used before enqueueing the turn). */
  tagThread(threadId: string, tag: ThreadTriggerTag): void {
    this.triggers.set(threadId, tag);
  }

  private logPath(runId: string): string {
    return join(this.runsDir, `${safeId(runId)}.log`);
  }

  private lookupTrigger(threadId: string | null | undefined): ThreadTriggerTag {
    if (threadId) {
      const cached = this.triggers.get(threadId);
      if (cached) {
        this.triggers.delete(threadId);
        return cached;
      }
      const routineRun = this.db.prepare(`SELECT rr.routine_id, rr.trigger, r.name, r.kind, r.lane, r.environment_id, r.model_selection, r.schedule, r.timezone FROM routine_runs rr LEFT JOIN routines r ON r.id = rr.routine_id WHERE rr.thread_id = ? ORDER BY rr.created_at DESC LIMIT 1`).get(threadId) as Row | undefined;
      if (routineRun) {
        return {
          triggerType: "routine",
          triggerId: String(routineRun.routine_id ?? ""),
          triggerName: String(routineRun.name ?? "Routine"),
          snapshot: {
            runTrigger: routineRun.trigger ?? "schedule",
            kind: routineRun.kind ?? "",
            schedule: routineRun.schedule ?? "",
            timezone: routineRun.timezone ?? "",
            lane: routineRun.lane ?? "routine",
            environmentId: routineRun.environment_id ?? null,
            modelSelection: routineRun.model_selection ?? "",
          },
        };
      }
      const delivery = this.db.prepare(`SELECT wd.trigger_id, wd.id AS delivery_id, wt.name FROM webhook_deliveries wd LEFT JOIN webhook_triggers wt ON wt.id = wd.trigger_id WHERE wd.thread_id = ? ORDER BY wd.created_at DESC LIMIT 1`).get(threadId) as Row | undefined;
      if (delivery) {
        return {
          triggerType: "webhook",
          triggerId: String(delivery.trigger_id ?? ""),
          triggerName: String(delivery.name ?? "Webhook"),
          snapshot: { deliveryId: delivery.delivery_id },
        };
      }
    }
    return { triggerType: "chat", triggerId: "", triggerName: "Chat", snapshot: {} };
  }

  private botVersion(botId: string | null | undefined): number {
    if (!botId) return 0;
    try {
      return Number((this.db.prepare(`SELECT COUNT(*) AS c FROM bot_versions WHERE bot_id = ?`).get(botId) as Row).c);
    } catch {
      return 0;
    }
  }

  begin(input: ReceiptBeginInput): Record<string, any> {
    const existing = this.db.prepare(`SELECT * FROM run_receipts WHERE id = ?`).get(input.runId) as Row | undefined;
    if (existing) return this.view(existing);
    if (input.idempotencyKey) {
      const dup = this.db.prepare(`SELECT * FROM run_receipts WHERE idempotency_key = ?`).get(input.idempotencyKey) as Row | undefined;
      if (dup) return this.view(dup);
    }
    let threadRow: Row | undefined;
    if (input.threadId) threadRow = this.db.prepare(`SELECT bot_id, room_id, project_id FROM threads WHERE id = ?`).get(input.threadId) as Row | undefined;
    const botId = input.botId ?? threadRow?.bot_id ?? null;
    const trigger = this.lookupTrigger(input.threadId);
    const startTag = new Date();
    const startedAt = Number(input.startedAt) || startTag.getTime();
    const snapshot = trigger.snapshot ?? {};
    const lane = String(snapshot.lane ?? (trigger.triggerType === "routine" ? "routine" : "interactive"));
    const row = {
      id: input.runId,
      thread_id: input.threadId ?? null,
      bot_id: botId,
      bot_version: this.botVersion(botId),
      trigger_type: trigger.triggerType,
      trigger_id: trigger.triggerId,
      trigger_name: trigger.triggerName,
      trigger_snapshot: JSON.stringify(snapshot),
      model: "",
      environment_id: snapshot.environmentId ? String(snapshot.environmentId) : null,
      lane,
      status: "running",
      started_at: startedAt,
      input_summary: redactAll(String(input.inputSummary ?? "")).slice(0, 600),
      idempotency_key: input.idempotencyKey ? String(input.idempotencyKey).slice(0, 160) : null,
    };
    try {
      this.db
        .prepare(
          `INSERT INTO run_receipts (id, thread_id, bot_id, bot_version, trigger_type, trigger_id, trigger_name, trigger_snapshot, model, environment_id, lane, status, started_at, input_summary, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'running', ?, ?, ?, ?)`,
        )
        .run(row.id, row.thread_id, row.bot_id, row.bot_version, row.trigger_type, row.trigger_id, row.trigger_name, row.trigger_snapshot, row.environment_id, row.lane, row.started_at, row.input_summary, row.idempotency_key, Date.now());
    } catch (err) {
      // Idempotency race: return the winner.
      if (input.idempotencyKey) {
        const dup = this.db.prepare(`SELECT * FROM run_receipts WHERE idempotency_key = ?`).get(input.idempotencyKey) as Row | undefined;
        if (dup) return this.view(dup);
      }
      throw err;
    }
    this.log(input.runId, `Run started (${trigger.triggerType}: ${trigger.triggerName})`);
    try {
      this.events.publish("runs.updated", { runId: input.runId, status: "running" });
    } catch {
      // ignore
    }
    return this.get(input.runId);
  }

  log(runId: string, line: string): void {
    const text = redactAll(String(line ?? "")).slice(0, 4000);
    const now = Date.now();
    const stamp = new Date(now).toISOString();
    try {
      const file = this.logPath(runId);
      let size = this.logSizes.get(runId);
      if (size === undefined) size = existsSync(file) ? statSync(file).size : 0;
      if (size + text.length > MAX_LOG_BYTES) {
        if (existsSync(file)) {
          try {
            renameSync(file, `${file}.1`);
          } catch {
            // ignore rotation failure
          }
        }
        size = 0;
      }
      appendFileSync(file, `${stamp} ${text}\n`, "utf8");
      size += text.length + stamp.length + 2;
      this.logSizes.set(runId, size);
      this.db.prepare(`INSERT INTO run_logs (run_id, line, created_at) VALUES (?, ?, ?)`).run(runId, text, now);
      this.db.prepare(`UPDATE run_receipts SET log_bytes = log_bytes + ? WHERE id = ?`).run(text.length + stamp.length + 2, runId);
    } catch {
      try {
        this.db.prepare(`INSERT INTO run_logs (run_id, line, created_at) VALUES (?, ?, ?)`).run(runId, text, now);
      } catch {
        // logging must never break a turn
      }
    }
  }

  finish(runId: string, input: ReceiptFinishInput): Record<string, any> | null {
    let row = this.db.prepare(`SELECT * FROM run_receipts WHERE id = ?`).get(runId) as Row | undefined;
    if (row && row.status !== "running") return this.view(row);
    if (!row) {
      // Turns that started without a receipt (for example after an upgrade) still get one.
      this.begin({ runId, startedAt: input.finishedAt ?? Date.now() });
      row = this.db.prepare(`SELECT * FROM run_receipts WHERE id = ?`).get(runId) as Row | undefined;
      if (!row || row.status !== "running") return row ? this.view(row) : null;
    }
    const finishedAt = Number(input.finishedAt) || Date.now();
    const startedAt = Number(row.started_at) || finishedAt;
    const duration = Math.max(0, finishedAt - startedAt);
    const threadId = row.thread_id as string | null;
    let promptTokens = 0;
    let completionTokens = 0;
    let costUsd = 0;
    let costKnown = 1;
    if (threadId) {
      const usage = this.db
        .prepare(`SELECT COALESCE(SUM(prompt_tokens),0) AS p, COALESCE(SUM(completion_tokens),0) AS c, COALESCE(SUM(cost_usd),0) AS cost, COALESCE(SUM(CASE WHEN cost_known = 0 THEN 1 ELSE 0 END),0) AS unknown FROM usage_events WHERE thread_id = ? AND created_at >= ? AND created_at <= ? AND kind = 'model'`)
        .get(threadId, startedAt - 1000, finishedAt + 1000) as Row;
      promptTokens = Number(usage.p ?? 0);
      completionTokens = Number(usage.c ?? 0);
      costUsd = Number(usage.cost ?? 0);
      costKnown = Number(usage.unknown ?? 0) > 0 ? 0 : 1;
    }
    let toolCalls = 0;
    let failedTools = 0;
    let approvalCount = 0;
    let retries = 0;
    let artifactIds: string[] = [];
    if (threadId) {
      const tools = this.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS failed FROM tool_usage WHERE thread_id = ? AND created_at >= ? AND created_at <= ?`).get(threadId, startedAt - 1000, finishedAt + 1000) as Row;
      toolCalls = Number(tools.total ?? 0);
      failedTools = Number(tools.failed ?? 0);
      const appr = this.db.prepare(`SELECT COUNT(*) AS c FROM approvals WHERE thread_id = ? AND created_at >= ? AND created_at <= ?`).get(threadId, startedAt - 1000, finishedAt + 1000) as Row;
      approvalCount = Number(appr.c ?? 0);
      retries = (this.db.prepare(`SELECT COUNT(*) AS c FROM tool_usage WHERE thread_id = ? AND ok = 0 AND created_at >= ? AND created_at <= ?`).get(threadId, startedAt - 1000, finishedAt + 1000) as Row).c ? Math.max(0, failedTools - 1) : 0;
      artifactIds = (this.db.prepare(`SELECT id FROM artifacts WHERE thread_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at ASC LIMIT 50`).all(threadId, startedAt - 1000, finishedAt + 1000) as Row[]).map((a) => String(a.id));
    }
    const eventPointer = input.eventPointer ?? Number((this.db.prepare(`SELECT COALESCE(MAX(id),0) AS m FROM events`).get() as Row).m);
    const errorSummary = input.error ? redactAll(String(input.error)).slice(0, 600) : "";
    const model = String(input.model ?? row.model ?? "").slice(0, 200);
    const res = this.db
      .prepare(
        `UPDATE run_receipts SET status = ?, finished_at = ?, duration_ms = ?, prompt_tokens = ?, completion_tokens = ?, cost_usd = ?, cost_known = ?, retries = ?, tool_calls = ?, failed_tools = ?, approval_count = ?, error_summary = ?, artifact_ids = ?, event_log_pointer = ?, model = ? WHERE id = ? AND status = 'running'`,
      )
      .run(input.status, finishedAt, duration, promptTokens, completionTokens, costUsd, costKnown, retries, toolCalls, failedTools, approvalCount, errorSummary, JSON.stringify(artifactIds), eventPointer, model, runId);
    if (Number(res.changes) === 0) {
      const current = this.db.prepare(`SELECT * FROM run_receipts WHERE id = ?`).get(runId) as Row | undefined;
      return current ? this.view(current) : null;
    }
    this.log(runId, `Run ${input.status}${errorSummary ? `: ${errorSummary}` : ""} (${duration} ms, ${promptTokens + completionTokens} tokens)`);
    try {
      this.events.publish("runs.updated", { runId, status: input.status });
    } catch {
      // ignore
    }
    return this.get(runId);
  }

  view(r: Row): Record<string, any> {
    let snapshot: Record<string, any> = {};
    let artifactIds: string[] = [];
    try {
      snapshot = JSON.parse(r.trigger_snapshot ?? "{}");
    } catch {
      snapshot = {};
    }
    try {
      artifactIds = JSON.parse(r.artifact_ids ?? "[]");
    } catch {
      artifactIds = [];
    }
    return {
      id: r.id,
      threadId: r.thread_id ?? null,
      botId: r.bot_id ?? null,
      botVersion: Number(r.bot_version) || 0,
      triggerType: r.trigger_type,
      triggerId: r.trigger_id ?? "",
      triggerName: r.trigger_name ?? "",
      triggerSnapshot: snapshot,
      model: r.model ?? "",
      environmentId: r.environment_id ?? null,
      lane: r.lane ?? "interactive",
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at ?? null,
      durationMs: r.duration_ms ?? null,
      promptTokens: Number(r.prompt_tokens) || 0,
      completionTokens: Number(r.completion_tokens) || 0,
      tokens: (Number(r.prompt_tokens) || 0) + (Number(r.completion_tokens) || 0),
      costUsd: Number(r.cost_usd) || 0,
      costKnown: Boolean(r.cost_known),
      costSource: r.cost_known ? "estimated from the model price table" : "price unknown for at least one model",
      retries: Number(r.retries) || 0,
      toolCalls: Number(r.tool_calls) || 0,
      failedTools: Number(r.failed_tools) || 0,
      approvalCount: Number(r.approval_count) || 0,
      errorSummary: r.error_summary ?? "",
      artifactIds,
      eventLogPointer: r.event_log_pointer ?? null,
      inputSummary: r.input_summary ?? "",
      idempotencyKey: r.idempotency_key ?? null,
      logBytes: Number(r.log_bytes) || 0,
      createdAt: r.created_at,
    };
  }

  get(runId: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM run_receipts WHERE id = ?`).get(runId) as Row | undefined;
    if (!row) throw new AppError(404, "Run receipt not found.");
    return this.view(row);
  }

  list(filter: { botId?: string; threadId?: string; status?: string; triggerType?: string; from?: number; to?: number; q?: string; limit?: number; offset?: number } = {}): { runs: Record<string, any>[]; total: number } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.botId) {
      where.push(`bot_id = ?`);
      params.push(filter.botId);
    }
    if (filter.threadId) {
      where.push(`thread_id = ?`);
      params.push(filter.threadId);
    }
    if (filter.status) {
      where.push(`status = ?`);
      params.push(filter.status);
    }
    if (filter.triggerType) {
      where.push(`trigger_type = ?`);
      params.push(filter.triggerType);
    }
    if (filter.from) {
      where.push(`started_at >= ?`);
      params.push(filter.from);
    }
    if (filter.to) {
      where.push(`started_at <= ?`);
      params.push(filter.to);
    }
    if (filter.q) {
      where.push(`(id LIKE ? ESCAPE '\\' OR trigger_name LIKE ? ESCAPE '\\' OR error_summary LIKE ? ESCAPE '\\' OR input_summary LIKE ? ESCAPE '\\')`);
      const like = `%${String(filter.q).replace(/[%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like, like);
    }
    const wsql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM run_receipts ${wsql}`).get(...params) as Row).c);
    const limit = Math.min(Math.max(Number(filter.limit) || 50, 1), 200);
    const offset = Math.max(Number(filter.offset) || 0, 0);
    const rows = this.db.prepare(`SELECT * FROM run_receipts ${wsql} ORDER BY started_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Row[];
    return { runs: rows.map((r) => this.view(r)), total };
  }

  logText(runId: string, opts: { tailBytes?: number } = {}): { runId: string; log: string; lines: number; rotated: boolean } {
    this.get(runId);
    const file = this.logPath(runId);
    let text = "";
    if (existsSync(file)) {
      const buf = readFileSync(file);
      const tail = Math.min(Math.max(Number(opts.tailBytes) || 128 * 1024, 1024), 2 * 1024 * 1024);
      text = buf.subarray(Math.max(0, buf.length - tail)).toString("utf8");
    } else {
      const rows = this.db.prepare(`SELECT line FROM run_logs WHERE run_id = ? ORDER BY id ASC`).all(runId) as Row[];
      text = rows.map((r) => String(r.line)).join("\n");
    }
    return { runId, log: text, lines: text ? text.split("\n").filter(Boolean).length : 0, rotated: existsSync(`${file}.1`) };
  }

  exportReceipt(runId: string): Record<string, any> {
    return { exportedAt: Date.now(), receipt: this.get(runId), log: this.logText(runId).log };
  }

  prune(now = Date.now()): number {
    const daysRaw = Number(this.store.getSetting("receipts.retention_days"));
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.max(1, Math.min(3650, daysRaw)) : 90;
    const cutoff = now - days * 86_400_000;
    const rows = this.db.prepare(`SELECT id FROM run_receipts WHERE COALESCE(finished_at, started_at) < ?`).all(cutoff) as Row[];
    for (const r of rows) {
      try {
        rmSync(this.logPath(String(r.id)), { force: true });
        rmSync(`${this.logPath(String(r.id))}.1`, { force: true });
      } catch {
        // ignore file cleanup errors
      }
      this.db.prepare(`DELETE FROM run_logs WHERE run_id = ?`).run(String(r.id));
      this.db.prepare(`DELETE FROM run_receipts WHERE id = ?`).run(String(r.id));
    }
    return rows.length;
  }
}
