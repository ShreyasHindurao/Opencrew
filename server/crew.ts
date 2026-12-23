import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Brief, BriefSettings, Department, Room, RoomMessage } from "../shared/types.ts";
import { AppError, Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { ActivityService } from "./activity.ts";

type Row = Record<string, any>;

const COLORS = ["blue", "green", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"];

function deptFromRow(db: DatabaseSync, r: Row): Department {
  const members = db.prepare(`SELECT bot_id FROM department_members WHERE department_id = ? ORDER BY added_at ASC`).all(r.id) as { bot_id: string }[];
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    leadBotId: r.lead_bot_id ?? null,
    parentId: r.parent_id ?? null,
    instructions: r.instructions,
    color: r.color,
    memberIds: members.map((m) => m.bot_id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function roomFromRow(db: DatabaseSync, r: Row): Room {
  const members = db.prepare(`SELECT bot_id FROM room_members WHERE room_id = ? ORDER BY added_at ASC`).all(r.id) as { bot_id: string }[];
  return {
    id: r.id,
    name: r.name,
    topic: r.topic,
    instructions: r.instructions,
    leadBotId: r.lead_bot_id ?? null,
    departmentId: r.department_id ?? null,
    autoRoute: Boolean(r.auto_route),
    memberIds: members.map((m) => m.bot_id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function roomMessageFromRow(r: Row): RoomMessage {
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(r.meta ?? "{}");
  } catch {
    meta = {};
  }
  return {
    id: r.id,
    roomId: r.room_id,
    role: r.role,
    senderBotId: r.sender_bot_id ?? null,
    senderName: r.sender_name ?? "",
    content: r.content,
    kind: r.kind,
    meta,
    createdAt: r.created_at,
  };
}

export const DEFAULT_BRIEF_SETTINGS: BriefSettings = {
  enabled: false,
  time: "08:00",
  timezone: "UTC",
  chiefBotId: null,
};

export function validateBriefSettings(input: Partial<BriefSettings>): BriefSettings {
  const time = String(input.time ?? DEFAULT_BRIEF_SETTINGS.time).trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new AppError(400, "Use a 24-hour time like 08:00.");
  const timezone = String(input.timezone ?? DEFAULT_BRIEF_SETTINGS.timezone).trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
  } catch {
    throw new AppError(400, "That timezone is not valid. Use a name like Europe/Paris or UTC.");
  }
  return {
    enabled: Boolean(input.enabled),
    time,
    timezone,
    chiefBotId: input.chiefBotId ? String(input.chiefBotId) : null,
  };
}

export class CrewService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  activity: ActivityService;

  constructor(db: DatabaseSync, store: Store, events: EventHub, activity: ActivityService) {
    this.db = db;
    this.store = store;
    this.events = events;
    this.activity = activity;
  }

  private requireActiveBot(botId: string): void {
    const bot = this.store.getBot(botId);
    if (bot.deletedAt) throw new AppError(400, `${bot.name} is in Trash. Restore it first.`);
  }

  // ── Departments ─────────────────────────────────────────────
  listDepartments(): Department[] {
    const rows = this.db.prepare(`SELECT * FROM departments ORDER BY created_at ASC`).all() as Row[];
    return rows.map((r) => deptFromRow(this.db, r));
  }

  getDepartment(id: string): Department {
    const row = this.db.prepare(`SELECT * FROM departments WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Department not found.");
    return deptFromRow(this.db, row);
  }

  private checkDepartmentParent(id: string | null, parentId: string | null): string | null {
    if (!parentId) return null;
    if (parentId === id) throw new AppError(400, "A department cannot be its own parent.");
    this.getDepartment(parentId);
    let cursor: string | null = parentId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === id) throw new AppError(400, "That parent would create a department cycle.");
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const row = this.db.prepare(`SELECT parent_id FROM departments WHERE id = ?`).get(cursor) as { parent_id: string | null } | undefined;
      cursor = row?.parent_id ?? null;
    }
    return parentId;
  }

  createDepartment(input: Partial<Department> & { name: string }): Department {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A department needs a name.");
    if (name.length > 80) throw new AppError(400, "Use a shorter department name.");
    const id = randomUUID();
    const now = Date.now();
    const parentId = this.checkDepartmentParent(id, input.parentId ?? null);
    let leadBotId: string | null = input.leadBotId ? String(input.leadBotId) : null;
    if (leadBotId) this.requireActiveBot(leadBotId);
    const color = input.color && COLORS.includes(input.color) ? input.color : "blue";
    this.db
      .prepare(
        `INSERT INTO departments (id, name, description, lead_bot_id, parent_id, instructions, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, String(input.description ?? "").trim(), leadBotId, parentId, String(input.instructions ?? ""), color, now, now);
    if (leadBotId) this.db.prepare(`INSERT OR IGNORE INTO department_members (department_id, bot_id, added_at) VALUES (?, ?, ?)`).run(id, leadBotId, now);
    void leadBotId;
    const dept = this.getDepartment(id);
    this.events.publish("department.created", { department: dept });
    this.activity.log({ type: "department.created", summary: `Department created: ${name}`, data: { departmentId: id } });
    return dept;
  }

  updateDepartment(id: string, patch: Partial<Department>): Department {
    const dept = this.getDepartment(id);
    const name = patch.name !== undefined ? String(patch.name).trim() : dept.name;
    if (!name) throw new AppError(400, "A department needs a name.");
    const parentId = patch.parentId !== undefined ? this.checkDepartmentParent(id, patch.parentId || null) : dept.parentId;
    let leadBotId = patch.leadBotId !== undefined ? (patch.leadBotId ? String(patch.leadBotId) : null) : dept.leadBotId;
    if (leadBotId) this.requireActiveBot(leadBotId);
    const color = patch.color && COLORS.includes(patch.color) ? patch.color : dept.color;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE departments SET name=?, description=?, lead_bot_id=?, parent_id=?, instructions=?, color=?, updated_at=? WHERE id=?`,
      )
      .run(
        name,
        patch.description !== undefined ? String(patch.description).trim() : dept.description,
        leadBotId,
        parentId,
        patch.instructions !== undefined ? String(patch.instructions) : dept.instructions,
        color,
        now,
        id,
      );
    if (leadBotId) this.db.prepare(`INSERT OR IGNORE INTO department_members (department_id, bot_id, added_at) VALUES (?, ?, ?)`).run(id, leadBotId, now);
    const updated = this.getDepartment(id);
    this.events.publish("department.updated", { department: updated });
    return updated;
  }

  deleteDepartment(id: string): void {
    this.getDepartment(id);
    this.db.prepare(`UPDATE departments SET parent_id = NULL WHERE parent_id = ?`).run(id);
    this.db.prepare(`UPDATE rooms SET department_id = NULL WHERE department_id = ?`).run(id);
    this.db.prepare(`DELETE FROM department_members WHERE department_id = ?`).run(id);
    this.db.prepare(`DELETE FROM departments WHERE id = ?`).run(id);
    this.events.publish("department.deleted", { id });
  }

  addDepartmentMember(id: string, botId: string): Department {
    this.getDepartment(id);
    this.requireActiveBot(botId);
    this.db.prepare(`INSERT OR IGNORE INTO department_members (department_id, bot_id, added_at) VALUES (?, ?, ?)`).run(id, botId, Date.now());
    const dept = this.getDepartment(id);
    this.events.publish("department.updated", { department: dept });
    return dept;
  }

  removeDepartmentMember(id: string, botId: string): Department {
    const dept = this.getDepartment(id);
    this.db.prepare(`DELETE FROM department_members WHERE department_id = ? AND bot_id = ?`).run(id, botId);
    if (dept.leadBotId === botId) this.db.prepare(`UPDATE departments SET lead_bot_id = NULL WHERE id = ?`).run(id);
    const updated = this.getDepartment(id);
    this.events.publish("department.updated", { department: updated });
    return updated;
  }

  // ── Rooms ───────────────────────────────────────────────────
  listRooms(): Room[] {
    const rows = this.db.prepare(`SELECT * FROM rooms ORDER BY updated_at DESC`).all() as Row[];
    return rows.map((r) => roomFromRow(this.db, r));
  }

  getRoom(id: string): Room {
    const row = this.db.prepare(`SELECT * FROM rooms WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Room not found.");
    return roomFromRow(this.db, row);
  }

  createRoom(input: Partial<Room> & { name: string }): Room {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A room needs a name.");
    if (name.length > 80) throw new AppError(400, "Use a shorter room name.");
    const id = randomUUID();
    const now = Date.now();
    if (input.departmentId) this.getDepartment(input.departmentId);
    let leadBotId: string | null = input.leadBotId ? String(input.leadBotId) : null;
    if (leadBotId) this.requireActiveBot(leadBotId);
    const memberIds = Array.isArray(input.memberIds) ? [...new Set(input.memberIds.map(String))] : [];
    for (const botId of memberIds) this.requireActiveBot(botId);
    if (leadBotId && !memberIds.includes(leadBotId)) memberIds.push(leadBotId);
    this.db
      .prepare(
        `INSERT INTO rooms (id, name, topic, instructions, lead_bot_id, department_id, auto_route, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        String(input.topic ?? "").trim(),
        String(input.instructions ?? ""),
        leadBotId,
        input.departmentId ?? null,
        input.autoRoute ? 1 : 0,
        now,
        now,
      );
    for (const botId of memberIds) {
      this.db.prepare(`INSERT OR IGNORE INTO room_members (room_id, bot_id, added_at) VALUES (?, ?, ?)`).run(id, botId, now);
    }
    const room = this.getRoom(id);
    this.events.publish("room.created", { room });
    this.activity.log({ type: "room.created", roomId: id, summary: `Room created: ${name}`, data: { roomId: id } });
    return room;
  }

  updateRoom(id: string, patch: Partial<Room>): Room {
    const room = this.getRoom(id);
    const name = patch.name !== undefined ? String(patch.name).trim() : room.name;
    if (!name) throw new AppError(400, "A room needs a name.");
    const departmentId = patch.departmentId !== undefined ? (patch.departmentId ? String(patch.departmentId) : null) : room.departmentId;
    if (departmentId) this.getDepartment(departmentId);
    const leadBotId = patch.leadBotId !== undefined ? (patch.leadBotId ? String(patch.leadBotId) : null) : room.leadBotId;
    if (leadBotId) {
      this.requireActiveBot(leadBotId);
      if (!room.memberIds.includes(leadBotId)) {
        this.db.prepare(`INSERT OR IGNORE INTO room_members (room_id, bot_id, added_at) VALUES (?, ?, ?)`).run(id, leadBotId, Date.now());
      }
    }
    const now = Date.now();
    this.db
      .prepare(`UPDATE rooms SET name=?, topic=?, instructions=?, lead_bot_id=?, department_id=?, auto_route=?, updated_at=? WHERE id=?`)
      .run(
        name,
        patch.topic !== undefined ? String(patch.topic).trim() : room.topic,
        patch.instructions !== undefined ? String(patch.instructions) : room.instructions,
        leadBotId,
        departmentId,
        (patch.autoRoute ?? room.autoRoute) ? 1 : 0,
        now,
        id,
      );
    const updated = this.getRoom(id);
    this.events.publish("room.updated", { room: updated });
    return updated;
  }

  deleteRoom(id: string): void {
    this.getRoom(id);
    this.db.prepare(`UPDATE threads SET room_id = NULL WHERE room_id = ?`).run(id);
    this.db.prepare(`DELETE FROM room_members WHERE room_id = ?`).run(id);
    this.db.prepare(`DELETE FROM room_messages WHERE room_id = ?`).run(id);
    this.db.prepare(`DELETE FROM rooms WHERE id = ?`).run(id);
    this.events.publish("room.deleted", { id });
  }

  addRoomMember(id: string, botId: string): Room {
    this.getRoom(id);
    this.requireActiveBot(botId);
    this.db.prepare(`INSERT OR IGNORE INTO room_members (room_id, bot_id, added_at) VALUES (?, ?, ?)`).run(id, botId, Date.now());
    const room = this.getRoom(id);
    this.events.publish("room.updated", { room });
    return room;
  }

  removeRoomMember(id: string, botId: string): Room {
    const room = this.getRoom(id);
    this.db.prepare(`DELETE FROM room_members WHERE room_id = ? AND bot_id = ?`).run(id, botId);
    if (room.leadBotId === botId) this.db.prepare(`UPDATE rooms SET lead_bot_id = NULL WHERE id = ?`).run(id);
    const updated = this.getRoom(id);
    this.events.publish("room.updated", { room: updated });
    return updated;
  }

  listRoomMessages(roomId: string): RoomMessage[] {
    this.getRoom(roomId);
    const rows = this.db.prepare(`SELECT * FROM room_messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC`).all(roomId) as Row[];
    return rows.map(roomMessageFromRow);
  }

  addRoomMessage(input: {
    roomId: string;
    role: RoomMessage["role"];
    senderBotId?: string | null;
    senderName?: string;
    content: string;
    kind?: RoomMessage["kind"];
    meta?: Record<string, unknown>;
  }): RoomMessage {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO room_messages (id, room_id, role, sender_bot_id, sender_name, content, kind, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.roomId,
        input.role,
        input.senderBotId ?? null,
        input.senderName ?? "",
        input.content,
        input.kind ?? "text",
        JSON.stringify(input.meta ?? {}),
        now,
      );
    const row = this.db.prepare(`SELECT * FROM room_messages WHERE id = ?`).get(id) as Row;
    const message = roomMessageFromRow(row);
    this.events.publish("room.message", { message });
    return message;
  }

  /** Return the room-bound thread for a bot, creating it on first use. */
  getOrCreateRoomThread(roomId: string, botId: string): string {
    const room = this.getRoom(roomId);
    const row = this.db
      .prepare(`SELECT id FROM threads WHERE room_id = ? AND bot_id = ? AND archived = 0 ORDER BY created_at ASC LIMIT 1`)
      .get(roomId, botId) as { id: string } | undefined;
    if (row) return row.id;
    const thread = this.store.createThread(botId, `Room: ${room.name}`, roomId);
    return thread.id;
  }

  // ── Briefs ──────────────────────────────────────────────────
  getBriefSettings(): BriefSettings {
    const raw = this.store.getSetting("brief_settings");
    if (!raw) return { ...DEFAULT_BRIEF_SETTINGS };
    try {
      return { ...DEFAULT_BRIEF_SETTINGS, ...(JSON.parse(raw) as Partial<BriefSettings>) };
    } catch {
      return { ...DEFAULT_BRIEF_SETTINGS };
    }
  }

  saveBriefSettings(input: Partial<BriefSettings>): BriefSettings {
    const current = this.getBriefSettings();
    const next = validateBriefSettings({ ...current, ...input });
    if (next.chiefBotId) {
      const bot = this.store.getBot(next.chiefBotId);
      if (bot.deletedAt) throw new AppError(400, "Restore the Chief bot first.");
    }
    this.store.setSetting("brief_settings", JSON.stringify(next));
    return next;
  }

  saveBrief(input: { content: string; chiefBotId: string; threadId?: string | null }): Brief {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO briefs (id, content, chief_bot_id, thread_id, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, input.content, input.chiefBotId, input.threadId ?? null, now);
    const row = this.db.prepare(`SELECT * FROM briefs WHERE id = ?`).get(id) as Row;
    const brief = this.briefFromRow(row);
    this.events.publish("brief.created", { brief });
    return brief;
  }

  private briefFromRow(r: Row): Brief {
    let name = "";
    try {
      name = this.store.getBot(r.chief_bot_id).name;
    } catch {
      name = "Chief";
    }
    return {
      id: r.id,
      content: r.content,
      chiefBotId: r.chief_bot_id,
      chiefName: name,
      threadId: r.thread_id ?? null,
      createdAt: r.created_at,
    };
  }

  listBriefs(limit = 20): Brief[] {
    const rows = this.db.prepare(`SELECT * FROM briefs ORDER BY created_at DESC LIMIT ?`).all(limit) as Row[];
    return rows.map((r) => this.briefFromRow(r));
  }
}
