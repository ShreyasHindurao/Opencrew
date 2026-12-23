import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import { redactAll } from "./logger.ts";

type Row = Record<string, any>;

export interface AuditRecordInput {
  actor?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  summary?: string;
  before?: unknown;
  after?: unknown;
  requestId?: string;
  sourceIp?: string;
  sourceId?: string;
  ts?: number;
}

function cleanText(value: unknown, max = 4000): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return redactAll(raw ?? "").slice(0, max);
}

/**
 * Append-only, hash-chained audit log of sensitive actions.
 * It is tamper-evident for rows written through this service; a host-level
 * attacker who rewrites the whole chain can still forge it (documented limit).
 */
export class AuditLogService {
  db: DatabaseSync;
  events: EventHub;

  constructor(deps: { db: DatabaseSync; events: EventHub }) {
    this.db = deps.db;
    this.events = deps.events;
  }

  private computeHash(prevHash: string, seq: number, ts: number, actor: string, action: string, targetType: string, targetId: string, summary: string, before: string, after: string): string {
    return createHash("sha256")
      .update([prevHash, String(seq), String(ts), actor, action, targetType, targetId, summary, before, after].join("|"), "utf8")
      .digest("hex");
  }

  private last(): { seq: number; hash: string } | null {
    const row = this.db.prepare(`SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1`).get() as Row | undefined;
    return row ? { seq: Number(row.seq), hash: String(row.hash) } : null;
  }

  record(input: AuditRecordInput): Record<string, any> | null {
    const action = String(input.action ?? "").trim().slice(0, 120);
    if (!action) throw new AppError(400, "An audit record needs an action.");
    if (input.sourceId) {
      const existing = this.db.prepare(`SELECT * FROM audit_log WHERE source_id = ?`).get(input.sourceId) as Row | undefined;
      if (existing) return this.view(existing);
    }
    const ts = Number(input.ts) || Date.now();
    const actor = String(input.actor ?? "owner").slice(0, 80) || "owner";
    const targetType = String(input.targetType ?? "").slice(0, 80);
    const targetId = String(input.targetId ?? "").slice(0, 160);
    const summary = cleanText(input.summary ?? "", 1000);
    const before = input.before === undefined ? "" : cleanText(input.before);
    const after = input.after === undefined ? "" : cleanText(input.after);
    const last = this.last();
    const seq = (last?.seq ?? 0) + 1;
    const prevHash = last?.hash ?? "GENESIS";
    const hash = this.computeHash(prevHash, seq, ts, actor, action, targetType, targetId, summary, before, after);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO audit_log (seq, id, ts, actor, action, target_type, target_id, summary, before_summary, after_summary, request_id, source_ip, source_id, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(seq, id, ts, actor, action, targetType, targetId, summary, before.slice(0, 2000), after.slice(0, 4000), String(input.requestId ?? "").slice(0, 80), String(input.sourceIp ?? "").slice(0, 80), input.sourceId ?? null, prevHash, hash);
    try {
      this.events.publish("audit.updated", { id, action });
    } catch {
      // event publish failure must not lose the audit row
    }
    return this.get(id);
  }

  /** Import legacy audit_events rows that are not yet in the append-only chain. */
  sync(): number {
    const rows = this.db
      .prepare(`SELECT a.* FROM audit_events a LEFT JOIN audit_log l ON l.source_id = a.id WHERE l.id IS NULL ORDER BY a.created_at ASC, a.rowid ASC LIMIT 500`)
      .all() as Row[];
    let added = 0;
    for (const r of rows) {
      let data: Record<string, any> = {};
      try {
        data = JSON.parse(r.data ?? "{}");
      } catch {
        data = {};
      }
      const targetType = data.botId ? "bot" : data.threadId ? "thread" : data.routineId ? "routine" : data.triggerId ? "webhook" : data.environmentId ? "environment" : data.credentialId ? "credential" : data.accountId ? "app_account" : data.routineId ? "routine" : "";
      const targetId = String(data.botId ?? data.threadId ?? data.routineId ?? data.triggerId ?? data.environmentId ?? data.credentialId ?? data.accountId ?? "");
      const before = this.record({
        actor: String(r.actor ?? "owner"),
        action: String(r.type ?? "audit.event"),
        targetType,
        targetId,
        summary: String(r.summary ?? ""),
        after: data,
        sourceId: String(r.id),
        ts: Number(r.created_at) || Date.now(),
      });
      if (before) added++;
    }
    return added;
  }

  view(r: Row): Record<string, any> {
    return {
      seq: Number(r.seq),
      id: r.id,
      ts: Number(r.ts),
      actor: r.actor,
      action: r.action,
      targetType: r.target_type ?? "",
      targetId: r.target_id ?? "",
      summary: r.summary ?? "",
      before: r.before_summary ?? "",
      after: r.after_summary ?? "",
      requestId: r.request_id ?? "",
      sourceIp: r.source_ip ?? "",
      prevHash: r.prev_hash ?? "",
      hash: r.hash,
    };
  }

  get(id: string): Record<string, any> | null {
    const row = this.db.prepare(`SELECT * FROM audit_log WHERE id = ?`).get(id) as Row | undefined;
    return row ? this.view(row) : null;
  }

  list(filter: { q?: string; actor?: string; action?: string; targetType?: string; targetId?: string; from?: number; to?: number; limit?: number; offset?: number } = {}): { entries: Record<string, any>[]; total: number } {
    this.sync();
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.q) {
      where.push(`(action LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR target_id LIKE ? ESCAPE '\\' OR target_type LIKE ? ESCAPE '\\' OR after_summary LIKE ? ESCAPE '\\')`);
      const like = `%${String(filter.q).replace(/[%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like, like, like);
    }
    if (filter.actor) {
      where.push(`actor = ?`);
      params.push(filter.actor);
    }
    if (filter.action) {
      where.push(`action LIKE ? ESCAPE '\\'`);
      params.push(`%${String(filter.action).replace(/[%_]/g, (c) => `\\${c}`)}%`);
    }
    if (filter.targetType) {
      where.push(`target_type = ?`);
      params.push(filter.targetType);
    }
    if (filter.targetId) {
      where.push(`target_id = ?`);
      params.push(filter.targetId);
    }
    if (filter.from) {
      where.push(`ts >= ?`);
      params.push(filter.from);
    }
    if (filter.to) {
      where.push(`ts <= ?`);
      params.push(filter.to);
    }
    const wsql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${wsql}`).get(...params) as Row).c);
    const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), 500);
    const offset = Math.max(Number(filter.offset) || 0, 0);
    const rows = this.db.prepare(`SELECT * FROM audit_log ${wsql} ORDER BY seq DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Row[];
    return { entries: rows.map((r) => this.view(r)), total };
  }

  integrity(): { ok: boolean; count: number; brokenAt: number | null; reason: string; lastHash: string; checkedAt: number } {
    const rows = this.db.prepare(`SELECT * FROM audit_log ORDER BY seq ASC`).all() as Row[];
    let prevHash = "GENESIS";
    let expectedSeq = 1;
    for (const r of rows) {
      if (Number(r.seq) !== expectedSeq) return { ok: false, count: rows.length, brokenAt: expectedSeq, reason: "A sequence number is missing.", lastHash: prevHash, checkedAt: Date.now() };
      if (String(r.prev_hash) !== prevHash) return { ok: false, count: rows.length, brokenAt: Number(r.seq), reason: "The previous hash link does not match.", lastHash: prevHash, checkedAt: Date.now() };
      const h = this.computeHash(prevHash, Number(r.seq), Number(r.ts), String(r.actor), String(r.action), String(r.target_type ?? ""), String(r.target_id ?? ""), String(r.summary ?? ""), String(r.before_summary ?? ""), String(r.after_summary ?? ""));
      if (h !== String(r.hash)) return { ok: false, count: rows.length, brokenAt: Number(r.seq), reason: "The record hash does not match its content.", lastHash: prevHash, checkedAt: Date.now() };
      prevHash = h;
      expectedSeq++;
    }
    return { ok: true, count: rows.length, brokenAt: null, reason: "The hash chain is intact.", lastHash: prevHash, checkedAt: Date.now() };
  }

  export(format: "json" | "csv", filter: { from?: number; to?: number; actor?: string; action?: string; targetType?: string; targetId?: string; q?: string } = {}): { format: string; mime: string; filename: string; content: string } {
    const { entries } = this.list({ ...filter, limit: 500, offset: 0 });
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "csv") {
      const cols = ["seq", "ts", "actor", "action", "targetType", "targetId", "summary", "before", "after", "hash"];
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = [cols.join(","), ...entries.map((e) => cols.map((c) => esc(e[c])).join(","))];
      return { format: "csv", mime: "text/csv; charset=utf-8", filename: `opencrew-audit-${stamp}.csv`, content: lines.join("\n") };
    }
    return { format: "json", mime: "application/json; charset=utf-8", filename: `opencrew-audit-${stamp}.json`, content: JSON.stringify({ exportedAt: Date.now(), integrity: this.integrity(), entries }, null, 2) };
  }
}
