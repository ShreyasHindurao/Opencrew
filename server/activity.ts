import type { DatabaseSync } from "node:sqlite";
import type { ActivityEvent } from "../shared/types.ts";
import type { EventHub } from "./events.ts";

type Row = Record<string, any>;

export interface ActivityInput {
  type: string;
  actorBotId?: string | null;
  taskId?: string | null;
  threadId?: string | null;
  roomId?: string | null;
  projectId?: string | null;
  summary: string;
  data?: Record<string, unknown>;
}

export interface ActivityFilters {
  actorBotId?: string;
  taskId?: string;
  roomId?: string;
  projectId?: string;
  type?: string;
  departmentId?: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
}

function toActivity(r: Row): ActivityEvent {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(r.data ?? "{}");
  } catch {
    data = {};
  }
  return {
    id: r.id,
    type: r.type,
    actorBotId: r.actor_bot_id ?? null,
    actorName: r.actor_name ?? "",
    taskId: r.task_id ?? null,
    threadId: r.thread_id ?? null,
    roomId: r.room_id ?? null,
    projectId: r.project_id ?? null,
    summary: r.summary ?? "",
    data,
    createdAt: r.created_at,
  };
}

export class ActivityService {
  db: DatabaseSync;
  events: EventHub;

  constructor(db: DatabaseSync, events: EventHub) {
    this.db = db;
    this.events = events;
  }

  log(input: ActivityInput): ActivityEvent {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO activity_events (type, actor_bot_id, task_id, thread_id, room_id, project_id, summary, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.type,
        input.actorBotId ?? null,
        input.taskId ?? null,
        input.threadId ?? null,
        input.roomId ?? null,
        input.projectId ?? null,
        input.summary.slice(0, 400),
        JSON.stringify(input.data ?? {}),
        now,
      );
    const event = this.get(Number(res.lastInsertRowid))!;
    this.events.publish("activity.created", { activity: event });
    return event;
  }

  get(id: number): ActivityEvent | null {
    const row = this.db
      .prepare(
        `SELECT a.*, b.name AS actor_name FROM activity_events a LEFT JOIN bots b ON b.id = a.actor_bot_id WHERE a.id = ?`,
      )
      .get(id) as Row | undefined;
    return row ? toActivity(row) : null;
  }

  list(filters: ActivityFilters = {}): { items: ActivityEvent[]; total: number } {
    const where: string[] = [];
    const args: any[] = [];
    if (filters.actorBotId) {
      where.push(`a.actor_bot_id = ?`);
      args.push(filters.actorBotId);
    }
    if (filters.taskId) {
      where.push(`a.task_id = ?`);
      args.push(filters.taskId);
    }
    if (filters.roomId) {
      where.push(`a.room_id = ?`);
      args.push(filters.roomId);
    }
    if (filters.type) {
      where.push(`a.type = ?`);
      args.push(filters.type);
    }
    if (filters.from) {
      where.push(`a.created_at >= ?`);
      args.push(filters.from);
    }
    if (filters.to) {
      where.push(`a.created_at <= ?`);
      args.push(filters.to);
    }
    if (filters.departmentId) {
      where.push(`EXISTS (SELECT 1 FROM tasks t WHERE t.id = a.task_id AND t.department_id = ?)`);
      args.push(filters.departmentId);
    }
    if (filters.projectId) {
      where.push(`a.project_id = ?`);
      args.push(filters.projectId);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM activity_events a ${whereSql}`).get(...args) as { c: number }).c;
    const limit = Math.max(1, Math.min(200, Number(filters.limit) || 60));
    const offset = Math.max(0, Number(filters.offset) || 0);
    const rows = this.db
      .prepare(
        `SELECT a.*, b.name AS actor_name FROM activity_events a LEFT JOIN bots b ON b.id = a.actor_bot_id
         ${whereSql} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Row[];
    return { items: rows.map(toActivity), total };
  }
}
