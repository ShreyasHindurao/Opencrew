import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Approval, ToolRisk } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";

interface ApprovalRow {
  id: string;
  thread_id: string;
  turn_job_id: string | null;
  run_id: string | null;
  tool_call_id: string;
  tool_name: string;
  arguments: string;
  risk: ToolRisk;
  status: Approval["status"];
  note: string;
  tool_message_id: string | null;
  resume_state: string | null;
  created_at: number;
  decided_at: number | null;
  expires_at: number | null;
}

export interface ApprovalCardContent {
  approvalId: string;
  toolName: string;
  risk: ToolRisk;
  preview: string;
  arguments: Record<string, unknown>;
  status: string;
  note: string;
  createdAt: number;
  decidedAt: number | null;
}

export function approvalPreview(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "shell_exec") return String(args.command ?? "");
  if (toolName === "code_run") {
    const extra = Array.isArray(args.args) ? ` ${args.args.map(String).join(" ")}` : "";
    return `${String(args.file ?? "")}${extra}`;
  }
  if (toolName === "file_write") {
    const content = String(args.content ?? "");
    return `${String(args.path ?? "")} (${content.length} bytes)`;
  }
  if (toolName === "file_patch") return String(args.path ?? "");
  if (toolName === "file_delete") return String(args.path ?? "");
  const compact = JSON.stringify(args ?? {});
  return compact.length > 300 ? `${compact.slice(0, 300)}…` : compact;
}

export class ApprovalService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;

  constructor(db: DatabaseSync, store: Store, events: EventHub) {
    this.db = db;
    this.store = store;
    this.events = events;
  }

  private rowToApproval(r: ApprovalRow): Approval {
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(r.arguments || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      args = {};
    }
    return {
      id: r.id,
      threadId: r.thread_id,
      turnJobId: r.turn_job_id,
      toolCallId: r.tool_call_id,
      toolName: r.tool_name,
      arguments: args,
      risk: r.risk,
      status: r.status,
      note: r.note,
      toolMessageId: r.tool_message_id,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
      expiresAt: r.expires_at,
    };
  }

  getRow(id: string): ApprovalRow {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as ApprovalRow | undefined;
    if (!row) throw new AppError(404, "Approval not found.");
    return row;
  }

  get(id: string): Approval {
    return this.rowToApproval(this.getRow(id));
  }

  getResumeState<T = unknown>(id: string): T | null {
    const row = this.getRow(id);
    if (!row.resume_state) return null;
    try {
      return JSON.parse(row.resume_state) as T;
    } catch {
      return null;
    }
  }

  list(opts: { status?: string; threadId?: string; limit?: number } = {}): Approval[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.status) {
      where.push(`status = ?`);
      args.push(opts.status);
    }
    if (opts.threadId) {
      where.push(`thread_id = ?`);
      args.push(opts.threadId);
    }
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const sql = `SELECT * FROM approvals${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ${limit}`;
    return (this.db.prepare(sql).all(...(args as any[])) as unknown as ApprovalRow[]).map((r) => this.rowToApproval(r));
  }

  /** Create the approval record and its persistent card message. */
  create(input: {
    threadId: string;
    turnJobId: string | null;
    runId: string | null;
    toolCallId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    risk: ToolRisk;
    parentId: string | null;
    resumeState: unknown;
    ttlMs?: number;
  }): { approval: Approval; messageId: string } {
    const id = randomUUID();
    const now = Date.now();
    const expiresAt = input.ttlMs ? now + input.ttlMs : null;
    const preview = approvalPreview(input.toolName, input.arguments);
    const card: ApprovalCardContent = {
      approvalId: id,
      toolName: input.toolName,
      risk: input.risk,
      preview,
      arguments: input.arguments,
      status: "pending",
      note: "",
      createdAt: now,
      decidedAt: null,
    };
    const msg = this.store.insertMessage({
      threadId: input.threadId,
      parentId: input.parentId,
      role: "assistant",
      kind: "approval",
      content: JSON.stringify(card),
      status: "complete",
      toolName: input.toolName,
      toolState: "waiting",
    });
    this.db
      .prepare(
        `INSERT INTO approvals (id, thread_id, turn_job_id, run_id, tool_call_id, tool_name, arguments, risk, status, note, tool_message_id, resume_state, created_at, decided_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.turnJobId,
        input.runId,
        input.toolCallId,
        input.toolName,
        JSON.stringify(input.arguments ?? {}),
        input.risk,
        msg.id,
        JSON.stringify(input.resumeState ?? null),
        now,
        expiresAt,
      );
    this.db
      .prepare(`UPDATE messages SET tool_summary = ?, updated_at = ? WHERE id = ?`)
      .run(`Waiting for approval: ${input.toolName}`, now, msg.id);
    this.events.publish("approval.requested", {
      approvalId: id,
      threadId: input.threadId,
      messageId: msg.id,
      toolName: input.toolName,
      risk: input.risk,
      preview,
    });
    return { approval: this.get(id), messageId: msg.id };
  }

  /** Atomically decide a pending approval. A second decision throws 409. */
  decide(id: string, decision: "allow" | "deny", note = ""): { approval: Approval; changed: boolean } {
    const row = this.getRow(id);
    if (row.status !== "pending") {
      throw new AppError(409, "This approval was already decided.");
    }
    const now = Date.now();
    if (row.expires_at !== null && row.expires_at < now) {
      this.db.prepare(`UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'`).run(now, id);
      throw new AppError(409, "This approval has expired. Send a new message to try again.");
    }
    const status = decision === "allow" ? "allowed" : "denied";
    const res = this.db
      .prepare(`UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'`)
      .run(status, String(note ?? "").slice(0, 500), now, id);
    if (Number(res.changes) === 0) throw new AppError(409, "This approval was already decided.");
    this.db
      .prepare(`INSERT INTO approval_decisions (id, approval_id, decision, note, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(randomUUID(), id, decision, String(note ?? "").slice(0, 500), now);
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'approval.decided', 'owner', ?, ?, ?)`)
      .run(randomUUID(), `Approval ${decision === "allow" ? "allowed" : "denied"}: ${row.tool_name}`, JSON.stringify({ approvalId: id, decision }), now);
    const approval = this.get(id);
    if (row.tool_message_id) {
      const card: ApprovalCardContent = {
        approvalId: id,
        toolName: row.tool_name,
        risk: row.risk,
        preview: approvalPreview(row.tool_name, approval.arguments),
        arguments: approval.arguments,
        status,
        note: approval.note,
        createdAt: row.created_at,
        decidedAt: now,
      };
      this.db
        .prepare(`UPDATE messages SET content = ?, tool_summary = ?, updated_at = ? WHERE id = ?`)
        .run(
          JSON.stringify(card),
          status === "allowed" ? `Approved: ${row.tool_name}` : `Denied: ${row.tool_name}`,
          now,
          row.tool_message_id,
        );
      try {
        this.events.publish("message.updated", { message: this.store.getMessage(row.tool_message_id) });
      } catch {
        // thread may be gone
      }
    }
    this.events.publish("approval.decided", { approvalId: id, threadId: row.thread_id, decision: status });
    return { approval, changed: true };
  }

  cancelPendingForThread(threadId: string, onlyId?: string): number {
    const rows = (
      onlyId
        ? this.db.prepare(`SELECT * FROM approvals WHERE id = ? AND status = 'pending'`).all(onlyId)
        : this.db.prepare(`SELECT * FROM approvals WHERE thread_id = ? AND status = 'pending'`).all(threadId)
    ) as unknown as ApprovalRow[];
    const now = Date.now();
    for (const row of rows) {
      const res = this.db
        .prepare(`UPDATE approvals SET status = 'cancelled', note = ?, decided_at = ? WHERE id = ? AND status = 'pending'`)
        .run("Turn stopped.", now, row.id);
      if (Number(res.changes) === 0) continue;
      this.db
        .prepare(`INSERT INTO approval_decisions (id, approval_id, decision, note, created_at) VALUES (?, ?, 'cancel', ?, ?)`)
        .run(randomUUID(), row.id, "Turn stopped.", now);
      if (row.tool_message_id) {
        const args = (() => {
          try {
            return JSON.parse(row.arguments || "{}") as Record<string, unknown>;
          } catch {
            return {};
          }
        })();
        const card: ApprovalCardContent = {
          approvalId: row.id,
          toolName: row.tool_name,
          risk: row.risk,
          preview: approvalPreview(row.tool_name, args),
          arguments: args,
          status: "cancelled",
          note: "Turn stopped.",
          createdAt: row.created_at,
          decidedAt: now,
        };
        this.db
          .prepare(`UPDATE messages SET content = ?, tool_state = 'error', tool_summary = ?, updated_at = ? WHERE id = ?`)
          .run(JSON.stringify(card), "Cancelled: turn stopped.", now, row.tool_message_id);
        try {
          this.events.publish("message.updated", { message: this.store.getMessage(row.tool_message_id) });
        } catch {
          // ignore
        }
      }
      this.events.publish("approval.decided", { approvalId: row.id, threadId: row.thread_id, decision: "cancelled" });
    }
    return rows.length;
  }

  /** Update the card message after the approved or denied tool runs (or fails). */
  finishToolMessage(
    messageId: string,
    patch: { toolState: "done" | "error"; toolOutput: string; toolSummary: string; durationMs?: number },
  ): void {
    this.db
      .prepare(`UPDATE messages SET tool_state = ?, tool_output = ?, tool_summary = ?, tool_duration_ms = ?, updated_at = ? WHERE id = ?`)
      .run(patch.toolState, patch.toolOutput, patch.toolSummary.slice(0, 300), patch.durationMs ?? null, Date.now(), messageId);
    try {
      this.events.publish("message.updated", { message: this.store.getMessage(messageId) });
    } catch {
      // ignore
    }
  }
}
