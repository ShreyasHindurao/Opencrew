import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { CrewService } from "./crew.ts";
import type { TaskService } from "./tasks.ts";
import type { ArtifactService } from "./artifacts.ts";
import type { EnvironmentService } from "./environments.ts";
import type { ApprovalService } from "./approvals.ts";
import type { ProactiveService } from "./proactive.ts";
import type { AutonomyService } from "./autonomy.ts";
import type { Logger } from "./logger.ts";
import { redactAll } from "./logger.ts";
import { inQuietHours, type WebPushService } from "./push.ts";

type Row = Record<string, any>;

// ── Channels ────────────────────────────────────────────────

export interface InstructionSource {
  source: "channel" | "room" | "bot";
  label: string;
  text: string;
}

/** Combine channel, room and bot instructions in a fixed precedence: channel → room → bot. */
export function composeChannelInstructions(parts: {
  channel?: { name?: string; instructions?: string } | null;
  room?: { name?: string; instructions?: string } | null;
  bot?: { name?: string; soul?: string; personality?: string } | null;
}): { text: string; sources: InstructionSource[] } {
  const sources: InstructionSource[] = [];
  const channelText = String(parts.channel?.instructions ?? "").trim();
  if (channelText) sources.push({ source: "channel", label: `Channel: ${parts.channel?.name || "Channel"}`, text: channelText });
  const roomText = String(parts.room?.instructions ?? "").trim();
  if (roomText) sources.push({ source: "room", label: `Room: ${parts.room?.name || "Room"}`, text: roomText });
  const botParts = [String(parts.bot?.personality ?? "").trim(), String(parts.bot?.soul ?? "").trim()].filter(Boolean);
  if (botParts.length) sources.push({ source: "bot", label: `Bot: ${parts.bot?.name || "Bot"}`, text: botParts.join("\n\n") });
  const text = sources.map((s) => `[${s.label}]\n${s.text}`).join("\n\n");
  return { text, sources };
}

const KNOWLEDGE_SCOPES = ["none", "project", "vault", "memory"];

// ── Team Board ──────────────────────────────────────────────

export type BoardColumnKey = "backlog" | "ready" | "doing" | "review" | "done" | "failed";

export const BOARD_COLUMNS: { key: BoardColumnKey; label: string; statuses: string[]; hint: string }[] = [
  { key: "backlog", label: "Backlog", statuses: ["pending"], hint: "Not ready yet or waiting for dependencies." },
  { key: "ready", label: "Ready", statuses: ["ready"], hint: "Ready to be picked up." },
  { key: "doing", label: "Doing", statuses: ["running", "recovering"], hint: "In progress." },
  { key: "review", label: "Review", statuses: ["review"], hint: "Waiting for a review." },
  { key: "done", label: "Done", statuses: ["done"], hint: "Finished." },
  { key: "failed", label: "Failed", statuses: ["failed", "cancelled"], hint: "Failed or stopped." },
];

export const BOARD_TRANSITIONS: Record<BoardColumnKey, BoardColumnKey[]> = {
  backlog: ["backlog", "ready"],
  ready: ["backlog", "ready", "doing", "failed"],
  doing: ["doing", "ready", "review", "done", "failed"],
  review: ["review", "doing", "done", "failed"],
  done: ["done", "review"],
  failed: ["failed", "backlog", "ready"],
};

export function boardColumnForStatus(status: string): BoardColumnKey {
  for (const col of BOARD_COLUMNS) if (col.statuses.includes(status)) return col.key;
  return "backlog";
}

export function boardStatusForColumn(column: string): string {
  const key = String(column) as BoardColumnKey;
  if (key === "backlog") return "pending";
  if (key === "doing") return "running";
  if (["ready", "review", "done", "failed"].includes(key)) return key;
  throw new AppError(400, "Unknown board column.");
}

export function canMoveBoardColumn(from: string, to: string): boolean {
  const f = from as BoardColumnKey;
  const t = to as BoardColumnKey;
  return Boolean(BOARD_TRANSITIONS[f]?.includes(t));
}

// ── Layout ──────────────────────────────────────────────────

export type LayoutTabType = "thread" | "room" | "artifact" | "inspector" | "inbox";
export interface LayoutTab {
  id: string;
  type: LayoutTabType;
  refId: string;
  title: string;
}
export interface LayoutPane {
  type: LayoutTabType;
  refId: string;
  title: string;
}
export interface LayoutState {
  pinnedThreadIds: string[];
  tabs: LayoutTab[];
  activeTabId: string | null;
  splitPane: LayoutPane | null;
  pinnedPanel: "inspector" | "artifacts" | "team" | "inbox" | null;
  sidebarWidth: number;
}

export const LAYOUT_TAB_TYPES: LayoutTabType[] = ["thread", "room", "artifact", "inspector", "inbox"];
export const PINNED_PANELS = ["inspector", "artifacts", "team", "inbox"];

export function defaultLayout(): LayoutState {
  return { pinnedThreadIds: [], tabs: [], activeTabId: null, splitPane: null, pinnedPanel: null, sidebarWidth: 272 };
}

export function sanitizeLayout(raw: unknown, valid: { threads: Set<string>; rooms: Set<string>; artifacts: Set<string> }): LayoutState {
  const base = defaultLayout();
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const seenIds = new Set<string>();
  const tabs: LayoutTab[] = [];
  if (Array.isArray(input.tabs)) {
    for (const t of input.tabs.slice(0, 12)) {
      if (!t || typeof t !== "object") continue;
      const tab = t as Record<string, unknown>;
      const type = String(tab.type ?? "") as LayoutTabType;
      if (!LAYOUT_TAB_TYPES.includes(type)) continue;
      let refId = String(tab.refId ?? tab.ref ?? "").trim();
      if (type === "inspector" || type === "inbox") refId = "";
      if (type === "thread" && !valid.threads.has(refId)) continue;
      if (type === "room" && !valid.rooms.has(refId)) continue;
      if (type === "artifact" && !valid.artifacts.has(refId)) continue;
      let title = String(tab.title ?? "").trim().slice(0, 80);
      if (!title) title = type === "thread" ? "Thread" : type === "room" ? "Room" : type === "artifact" ? "Artifact" : type === "inspector" ? "Inspector" : "Inbox";
      let id = String(tab.id ?? "").trim().slice(0, 80);
      if (!id || seenIds.has(id)) id = `${type}:${refId || "default"}`;
      if (seenIds.has(id)) id = `${id}-${tabs.length + 1}`;
      seenIds.add(id);
      tabs.push({ id, type, refId, title });
    }
  }
  const pane = (value: unknown): LayoutPane | null => {
    if (!value || typeof value !== "object") return null;
    const p = value as Record<string, unknown>;
    const type = String(p.type ?? "") as LayoutTabType;
    if (!["thread", "room", "artifact", "inspector", "inbox"].includes(type)) return null;
    let refId = String(p.refId ?? "").trim();
    if (type === "inspector" || type === "inbox") refId = "";
    if (type === "thread" && !valid.threads.has(refId)) return null;
    if (type === "room" && !valid.rooms.has(refId)) return null;
    if (type === "artifact" && !valid.artifacts.has(refId)) return null;
    const title = String(p.title ?? "").trim().slice(0, 80) || (type === "thread" ? "Thread" : type === "room" ? "Room" : type === "artifact" ? "Artifact" : type === "inspector" ? "Inspector" : "Inbox");
    return { type, refId, title };
  };
  const pinnedThreadIds: string[] = [];
  if (Array.isArray(input.pinnedThreadIds)) {
    for (const id of input.pinnedThreadIds.slice(0, 30)) {
      const tid = String(id ?? "");
      if (valid.threads.has(tid) && !pinnedThreadIds.includes(tid)) pinnedThreadIds.push(tid);
    }
  }
  const activeTabId = typeof input.activeTabId === "string" && tabs.some((t) => t.id === input.activeTabId) ? input.activeTabId : (tabs[0]?.id ?? null);
  const pinnedPanel = typeof input.pinnedPanel === "string" && PINNED_PANELS.includes(input.pinnedPanel) ? (input.pinnedPanel as LayoutState["pinnedPanel"]) : null;
  const rawWidth = Number(input.sidebarWidth);
  const sidebarWidth = Number.isFinite(rawWidth) ? Math.max(220, Math.min(420, Math.round(rawWidth))) : base.sidebarWidth;
  return { pinnedThreadIds, tabs, activeTabId, splitPane: pane(input.splitPane), pinnedPanel, sidebarWidth };
}

// ── Costs ───────────────────────────────────────────────────

export interface MoneyBucket {
  key: string;
  label: string;
  tokens: number;
  costUsd: number;
  unknownCalls: number;
  unknownTokens: number;
  calls: number;
  toolCalls: number;
  costLabel: string;
}

function costLabel(costUsd: number, unknownCalls: number): string {
  if (unknownCalls === 0) return "recorded (price table)";
  return costUsd > 0 ? "partial (some prices unknown)" : "unknown (no price row)";
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  if (!rows.length) return "";
  const cols = columns ?? Object.keys(rows[0]);
  return [cols.map(csvCell).join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\r\n");
}

// ── Inbox ───────────────────────────────────────────────────

export type InboxFilter = "needs_you" | "for_info" | "done" | "all";

export interface InboxCandidate {
  type: "needs_you" | "for_info";
  kind: string;
  dedupeKey: string;
  title: string;
  body: string;
  deepLink: Record<string, unknown>;
}

// ── Workspace Service ───────────────────────────────────────

export interface WorkspaceDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  crew: CrewService;
  tasks: TaskService;
  artifacts: ArtifactService;
  environments?: EnvironmentService;
  approvals?: ApprovalService;
  proactive?: ProactiveService;
  autonomy?: AutonomyService;
  push?: WebPushService;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  audit?: (action: string, summary: string, data?: Record<string, unknown>) => void;
}

export class WorkspaceService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  crew: CrewService;
  tasks: TaskService;
  artifacts: ArtifactService;
  environments?: EnvironmentService;
  approvals?: ApprovalService;
  proactive?: ProactiveService;
  autonomy?: AutonomyService;
  push?: WebPushService;
  private logger?: Logger;
  private audit?: WorkspaceDeps["audit"];
  private syncing: Promise<unknown> | null = null;
  private lastNotificationAt = 0;

  constructor(deps: WorkspaceDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.dataDir = deps.dataDir;
    this.crew = deps.crew;
    this.tasks = deps.tasks;
    this.artifacts = deps.artifacts;
    this.environments = deps.environments;
    this.approvals = deps.approvals;
    this.proactive = deps.proactive;
    this.autonomy = deps.autonomy;
    this.push = deps.push;
    this.logger = deps.logger;
    this.audit = deps.audit;
    this.ensureDefaultChannel();
  }

  // ── Channels ───────────────────────────────────────────────

  private channelRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM channels WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Channel not found.");
    return row;
  }

  private channelView(row: Row): Row {
    const memberIds = (this.db.prepare(`SELECT bot_id FROM channel_members WHERE channel_id = ? ORDER BY added_at ASC`).all(row.id) as Row[]).map((r) => r.bot_id);
    const rooms = this.db
      .prepare(`SELECT r.id, r.name FROM channel_rooms cr JOIN rooms r ON r.id = cr.room_id WHERE cr.channel_id = ? ORDER BY r.name ASC`)
      .all(row.id) as Row[];
    const knowledge = (this.db.prepare(`SELECT kind, ref_id, label FROM channel_knowledge WHERE channel_id = ? ORDER BY created_at ASC`).all(row.id) as Row[]).map((k) => ({ kind: k.kind, refId: k.ref_id, label: k.label }));
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      instructions: row.instructions,
      workingFolder: row.working_folder,
      departmentId: row.department_id ?? null,
      projectId: row.project_id ?? null,
      knowledgeScope: row.knowledge_scope,
      knowledgeRef: row.knowledge_ref,
      archived: Boolean(row.archived),
      isDefault: Boolean(row.is_default),
      memberIds,
      roomIds: rooms.map((r) => r.id),
      rooms: rooms.map((r) => ({ id: r.id, name: r.name })),
      knowledge,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  ensureDefaultChannel(): string {
    const existing = this.db.prepare(`SELECT id FROM channels WHERE is_default = 1 LIMIT 1`).get() as { id: string } | undefined;
    if (existing) return existing.id;
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare(`INSERT INTO channels (id, name, description, instructions, working_folder, is_default, created_at, updated_at) VALUES (?, 'General', 'Default channel for rooms without a channel.', '', '', 1, ?, ?)`).run(id, now, now);
    return id;
  }

  listChannels(includeArchived = false): Row[] {
    this.ensureDefaultChannel();
    const rows = this.db.prepare(`SELECT * FROM channels ${includeArchived ? "" : "WHERE archived = 0"} ORDER BY is_default DESC, name COLLATE NOCASE ASC`).all() as Row[];
    return rows.map((r) => this.channelView(r));
  }

  getChannel(id: string): Row {
    return this.channelView(this.channelRow(id));
  }

  createChannel(input: Record<string, unknown>): Row {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A channel needs a name.");
    if (name.length > 80) throw new AppError(400, "Use a shorter channel name (80 characters or less).");
    const instructions = String(input.instructions ?? "").slice(0, 20000);
    const description = String(input.description ?? "").slice(0, 500);
    const workingFolder = String(input.workingFolder ?? "").trim().slice(0, 500);
    const departmentId = input.departmentId ? String(input.departmentId) : null;
    const projectId = input.projectId ? String(input.projectId) : null;
    const knowledgeScope = String(input.knowledgeScope ?? "none");
    if (!KNOWLEDGE_SCOPES.includes(knowledgeScope)) throw new AppError(400, "Knowledge scope must be none, project, vault or memory.");
    const knowledgeRef = String(input.knowledgeRef ?? "").trim().slice(0, 200);
    if (departmentId && !this.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(departmentId)) throw new AppError(400, "The department does not exist.");
    if (projectId && !this.db.prepare(`SELECT id FROM projects WHERE id = ?`).get(projectId)) throw new AppError(400, "The project does not exist.");
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO channels (id, name, description, instructions, working_folder, department_id, project_id, knowledge_scope, knowledge_ref, archived, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, name, description, instructions, workingFolder, departmentId, projectId, knowledgeScope, knowledgeRef, input.archived ? 1 : 0, now, now);
    if (Array.isArray(input.botIds)) this.setMembers(id, input.botIds.map(String), { silent: true });
    if (Array.isArray(input.roomIds)) for (const roomId of input.roomIds.map(String)) this.addRoom(id, roomId, { silent: true });
    if (Array.isArray(input.knowledge)) for (const k of input.knowledge) if (k && typeof k === "object") this.addKnowledge(id, k as Record<string, unknown>, { silent: true });
    if (knowledgeScope !== "none" && knowledgeRef) this.addKnowledge(id, { kind: knowledgeScope === "vault" ? "vault" : knowledgeScope, refId: knowledgeRef, label: knowledgeRef }, { silent: true });
    this.emitChannels("channel.created");
    this.audit?.("channel.created", `Channel “${name}” created.`, { id });
    return this.getChannel(id);
  }

  updateChannel(id: string, patch: Record<string, unknown>): Row {
    const row = this.channelRow(id);
    const name = patch.name !== undefined ? String(patch.name).trim() : row.name;
    if (!name) throw new AppError(400, "A channel needs a name.");
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : row.archived;
    if (row.is_default && archived) throw new AppError(400, "The default channel cannot be archived.");
    const knowledgeScope = patch.knowledgeScope !== undefined ? String(patch.knowledgeScope) : row.knowledge_scope;
    if (!KNOWLEDGE_SCOPES.includes(knowledgeScope)) throw new AppError(400, "Knowledge scope must be none, project, vault or memory.");
    const departmentId = patch.departmentId !== undefined ? (patch.departmentId ? String(patch.departmentId) : null) : row.department_id;
    const projectId = patch.projectId !== undefined ? (patch.projectId ? String(patch.projectId) : null) : row.project_id;
    if (departmentId && !this.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(departmentId)) throw new AppError(400, "The department does not exist.");
    if (projectId && !this.db.prepare(`SELECT id FROM projects WHERE id = ?`).get(projectId)) throw new AppError(400, "The project does not exist.");
    this.db
      .prepare(
        `UPDATE channels SET name = ?, description = ?, instructions = ?, working_folder = ?, department_id = ?, project_id = ?, knowledge_scope = ?, knowledge_ref = ?, archived = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        name,
        patch.description !== undefined ? String(patch.description).slice(0, 500) : row.description,
        patch.instructions !== undefined ? String(patch.instructions).slice(0, 20000) : row.instructions,
        patch.workingFolder !== undefined ? String(patch.workingFolder).trim().slice(0, 500) : row.working_folder,
        departmentId,
        projectId,
        knowledgeScope,
        patch.knowledgeRef !== undefined ? String(patch.knowledgeRef).trim().slice(0, 200) : row.knowledge_ref,
        archived,
        Date.now(),
        id,
      );
    if (Array.isArray(patch.botIds)) this.setMembers(id, patch.botIds.map(String), { silent: true });
    this.emitChannels("channel.updated");
    this.audit?.("channel.updated", `Channel “${name}” updated.`, { id });
    return this.getChannel(id);
  }

  deleteChannel(id: string): { ok: boolean; movedRoomsTo: string } {
    const row = this.channelRow(id);
    if (row.is_default) throw new AppError(400, "The default channel cannot be deleted.");
    const fallback = this.ensureDefaultChannel();
    this.db.prepare(`DELETE FROM channel_rooms WHERE channel_id = ?`).run(id);
    this.db.prepare(`DELETE FROM channel_members WHERE channel_id = ?`).run(id);
    this.db.prepare(`DELETE FROM channel_knowledge WHERE channel_id = ?`).run(id);
    this.db.prepare(`UPDATE threads SET channel_id = NULL WHERE channel_id = ?`).run(id);
    this.db.prepare(`DELETE FROM channels WHERE id = ?`).run(id);
    this.emitChannels("channel.deleted");
    this.audit?.("channel.deleted", `Channel “${row.name}” deleted. Its rooms now use the default channel.`, { id });
    return { ok: true, movedRoomsTo: fallback };
  }

  channelForRoomRow(roomId: string | null | undefined): Row | null {
    if (!roomId) return null;
    const mapped = this.db.prepare(`SELECT c.* FROM channel_rooms cr JOIN channels c ON c.id = cr.channel_id WHERE cr.room_id = ?`).get(roomId) as Row | undefined;
    if (mapped) return mapped;
    const fallback = this.db.prepare(`SELECT * FROM channels WHERE is_default = 1 LIMIT 1`).get() as Row | undefined;
    return fallback ?? null;
  }

  addRoom(channelId: string, roomId: string, opts: { silent?: boolean } = {}): Row {
    this.channelRow(channelId);
    try {
      this.crew.getRoom(roomId);
    } catch {
      throw new AppError(404, "Room not found.");
    }
    const existing = this.db.prepare(`SELECT channel_id FROM channel_rooms WHERE room_id = ?`).get(roomId) as { channel_id: string } | undefined;
    if (existing && existing.channel_id !== channelId) {
      const other = this.channelRow(existing.channel_id);
      throw new AppError(409, `This room already belongs to the channel “${other.name}”. A room can belong to one channel only.`);
    }
    if (!existing) this.db.prepare(`INSERT INTO channel_rooms (channel_id, room_id, added_at) VALUES (?, ?, ?)`).run(channelId, roomId, Date.now());
    if (!opts.silent) this.emitChannels("channel.updated");
    return this.getChannel(channelId);
  }

  removeRoom(channelId: string, roomId: string): Row {
    this.channelRow(channelId);
    this.db.prepare(`DELETE FROM channel_rooms WHERE channel_id = ? AND room_id = ?`).run(channelId, roomId);
    this.emitChannels("channel.updated");
    return this.getChannel(channelId);
  }

  setMembers(channelId: string, botIds: string[], opts: { silent?: boolean } = {}): Row {
    this.channelRow(channelId);
    const unique = [...new Set(botIds.map(String))];
    for (const botId of unique) {
      const bot = this.store.getBot(botId);
      if (bot.deletedAt) throw new AppError(400, `${bot.name} is deleted and cannot join a channel.`);
    }
    this.db.prepare(`DELETE FROM channel_members WHERE channel_id = ?`).run(channelId);
    const now = Date.now();
    for (const botId of unique) this.db.prepare(`INSERT INTO channel_members (channel_id, bot_id, added_at) VALUES (?, ?, ?)`).run(channelId, botId, now);
    if (!opts.silent) this.emitChannels("channel.updated");
    return this.getChannel(channelId);
  }

  addMember(channelId: string, botId: string): Row {
    const cur = this.getChannel(channelId);
    return this.setMembers(channelId, [...cur.memberIds, botId]);
  }

  removeMember(channelId: string, botId: string): Row {
    const cur = this.getChannel(channelId);
    return this.setMembers(channelId, cur.memberIds.filter((id: string) => id !== botId));
  }

  addKnowledge(channelId: string, input: Record<string, unknown>, opts: { silent?: boolean } = {}): Row {
    this.channelRow(channelId);
    const kind = String(input.kind ?? "");
    if (!KNOWLEDGE_SCOPES.includes(kind) || kind === "none") throw new AppError(400, "Knowledge kind must be project, vault or memory.");
    const refId = String(input.refId ?? "").trim().slice(0, 200);
    if (!refId) throw new AppError(400, "Knowledge links need a reference.");
    if (kind === "project" && !this.db.prepare(`SELECT id FROM projects WHERE id = ?`).get(refId)) throw new AppError(400, "The project does not exist.");
    const label = String(input.label ?? refId).trim().slice(0, 120) || refId;
    this.db.prepare(`INSERT OR IGNORE INTO channel_knowledge (channel_id, kind, ref_id, label, created_at) VALUES (?, ?, ?, ?, ?)`).run(channelId, kind, refId, label, Date.now());
    if (!opts.silent) this.emitChannels("channel.updated");
    return this.getChannel(channelId);
  }

  removeKnowledge(channelId: string, kind: string, refId: string): Row {
    this.channelRow(channelId);
    this.db.prepare(`DELETE FROM channel_knowledge WHERE channel_id = ? AND kind = ? AND ref_id = ?`).run(channelId, kind, refId);
    this.emitChannels("channel.updated");
    return this.getChannel(channelId);
  }

  private emitChannels(type: string): void {
    this.events.publish("channels.updated", {});
    this.events.publish(type, {});
  }

  /** Effective context for a thread, room, channel and bot. Enforces roster access to channel context. */
  resolveContext(input: { threadId?: string | null; roomId?: string | null; channelId?: string | null; botId?: string | null }): Row {
    let roomId = input.roomId ?? null;
    let channelId = input.channelId ?? null;
    let botId = input.botId ?? null;
    let thread: Row | null = null;
    if (input.threadId) {
      const t = this.db.prepare(`SELECT * FROM threads WHERE id = ?`).get(input.threadId) as Row | undefined;
      if (t) {
        thread = t;
        roomId = roomId ?? t.room_id ?? null;
        channelId = channelId ?? t.channel_id ?? null;
        botId = botId ?? t.bot_id ?? null;
      }
    }
    let room: Row | null = null;
    if (roomId) room = this.db.prepare(`SELECT * FROM rooms WHERE id = ?`).get(roomId) as Row | undefined ?? null;
    let channelRow: Row | null = null;
    if (channelId) {
      channelRow = this.db.prepare(`SELECT * FROM channels WHERE id = ?`).get(channelId) as Row | undefined ?? null;
    } else if (roomId) {
      channelRow = this.channelForRoomRow(roomId);
      if (channelRow) channelId = channelRow.id;
    }
    let bot: Row | null = null;
    if (botId) {
      try {
        bot = this.store.getBot(botId) as unknown as Row;
      } catch {
        bot = null;
      }
    }
    const channel = channelRow ? this.channelView(channelRow) : null;
    const roster: string[] = channel?.memberIds ?? [];
    const inRoster = !channel || roster.length === 0 || (botId ? roster.includes(botId) : false);
    const channelApplies = Boolean(channel && (roster.length === 0 || !botId || inRoster));
    const folderGranted = Boolean(channel?.workingFolder && channelApplies);
    const composed = composeChannelInstructions({
      channel: channelApplies && channel ? { name: channel.name, instructions: channel.instructions } : null,
      room: room ? { name: room.name, instructions: room.instructions } : null,
      bot: bot ? { name: bot.name, personality: bot.personality, soul: bot.soul } : null,
    });
    const restricted = Boolean(channel && roster.length > 0 && botId && !inRoster);
    return {
      channel: channel ? { id: channel.id, name: channel.name, workingFolder: channel.workingFolder, instructionsApplied: channelApplies, isDefault: channel.isDefault } : null,
      room: room ? { id: room.id, name: room.name, instructions: room.instructions } : null,
      bot: bot ? { id: bot.id, name: bot.name } : null,
      roster,
      inRoster,
      restricted,
      folderGranted,
      workingFolder: folderGranted ? channel!.workingFolder : "",
      knowledge: channelApplies && channel ? channel.knowledge : [],
      knowledgeScope: channelApplies && channel ? { scope: channel.knowledgeScope, ref: channel.knowledgeRef } : { scope: "none", ref: "" },
      projectId: (channelApplies && channel?.projectId) || thread?.project_id || null,
      instructions: composed.text,
      sources: composed.sources,
      reason: restricted ? `This bot is not in the roster of channel “${channel!.name}”, so the channel instructions and folder do not apply.` : "",
    };
  }

  /** Throw 403 if the bot is outside the channel roster. */
  enforceChannelAccess(input: { threadId?: string | null; roomId?: string | null; channelId?: string | null; botId?: string | null }): Row {
    const ctx = this.resolveContext(input);
    if (ctx.restricted) throw new AppError(403, ctx.reason);
    return ctx;
  }

  // ── Team Board ─────────────────────────────────────────────

  board(filters: { departmentId?: string; roomId?: string; projectId?: string; assigneeBotId?: string; priority?: number; channelId?: string; q?: string } = {}): Row {
    const tasks = this.tasks.listTasks({
      departmentId: filters.departmentId,
      roomId: filters.roomId,
      projectId: filters.projectId,
      assigneeBotId: filters.assigneeBotId,
      limit: 300,
    });
    const q = String(filters.q ?? "").trim().toLowerCase();
    const roomChannel = new Map<string, string>();
    const channelRooms = this.db.prepare(`SELECT channel_id, room_id FROM channel_rooms`).all() as Row[];
    for (const r of channelRooms) roomChannel.set(r.room_id, r.channel_id);
    const defaultChannel = this.ensureDefaultChannel();
    const costMap = this.costs({}).taskMap as Record<string, any>;
    const cards: Row[] = [];
    for (const task of tasks) {
      if (filters.priority !== undefined && task.priority !== filters.priority) continue;
      if (q && !`${task.title} ${task.objective}`.toLowerCase().includes(q)) continue;
      const chId = task.roomId ? roomChannel.get(task.roomId) ?? defaultChannel : defaultChannel;
      if (filters.channelId && chId !== filters.channelId) continue;
      const blockedBy = this.tasks.blockedBy(task);
      const cost = costMap[task.id] ?? { ownUsd: 0, rollupUsd: 0, tokens: 0, unknownCalls: 0 };
      cards.push({
        ...task,
        column: boardColumnForStatus(task.status),
        blockedBy,
        blocked: blockedBy.length > 0 && task.status !== "done" && task.status !== "cancelled",
        channelId: chId,
        cost: { ownUsd: cost.ownUsd, rollupUsd: cost.rollupUsd, tokens: cost.rollupTokens, unknownCalls: cost.unknownCalls, estimated: cost.unknownCalls > 0 },
      });
    }
    const columns = BOARD_COLUMNS.map((col) => ({ ...col, cards: cards.filter((c) => c.column === col.key) }));
    const bots = this.store.listBots({}).filter((b) => !b.deletedAt && !b.archived).map((b) => ({ id: b.id, name: b.name, role: b.role }));
    const rooms = this.crew.listRooms().map((r) => ({ id: r.id, name: r.name }));
    return {
      columns,
      total: cards.length,
      filters: { bots, rooms, channels: this.listChannels().map((c: Row) => ({ id: c.id, name: c.name })) },
      note: "Board columns map to task statuses. Moving a card updates the real task through the task service.",
    };
  }

  moveBoardCard(taskId: string, input: { column?: string; status?: string; assigneeBotId?: string | null }): Row {
    const task = this.tasks.getTask(taskId);
    const fromCol = boardColumnForStatus(task.status);
    const toCol = input.column ? (String(input.column) as BoardColumnKey) : input.status ? boardColumnForStatus(String(input.status)) : fromCol;
    if (!BOARD_COLUMNS.some((c) => c.key === toCol)) throw new AppError(400, "Unknown board column.");
    if (input.status && !input.column) {
      // Direct status moves must still respect the board transition rules.
    }
    if (!canMoveBoardColumn(fromCol, toCol)) {
      throw new AppError(400, `A task cannot move from ${fromCol} to ${toCol} on the board.`);
    }
    const targetStatus = input.column ? boardStatusForColumn(toCol) : input.status ?? boardStatusForColumn(toCol);
    if (toCol === "ready" || toCol === "doing") {
      const blocked = this.tasks.blockedBy(task);
      if (blocked.length) throw new AppError(400, `This task is blocked by: ${blocked.map((b) => b.title).join(", ")}. Finish those tasks first.`);
    }
    const patch: Record<string, unknown> = {};
    if (targetStatus !== task.status) patch.status = targetStatus;
    if (input.assigneeBotId !== undefined) patch.assigneeBotId = input.assigneeBotId || null;
    if (!Object.keys(patch).length) return this.tasks.getTask(taskId) as unknown as Row;
    const updated = this.tasks.updateTask(taskId, patch);
    this.events.publish("board.updated", { taskId, column: toCol });
    this.audit?.("board.moved", `Task “${updated.title}” moved from ${fromCol} to ${toCol}.`, { taskId, from: fromCol, to: toCol, status: updated.status });
    return updated as unknown as Row;
  }

  // ── Team Map ───────────────────────────────────────────────

  teamMap(): Row {
    const departments = this.crew.listDepartments();
    const bots = this.store.listBots({}).filter((b) => !b.deletedAt && !b.archived);
    const now = Date.now();
    const openTaskRows = this.db
      .prepare(`SELECT assignee_bot_id, status, COUNT(*) AS c FROM tasks WHERE assignee_bot_id IS NOT NULL AND status IN ('pending','ready','running','recovering','review') GROUP BY assignee_bot_id, status`)
      .all() as Row[];
    const taskCounts = new Map<string, { open: number; running: number }>();
    for (const r of openTaskRows) {
      const cur = taskCounts.get(r.assignee_bot_id) ?? { open: 0, running: 0 };
      cur.open += Number(r.c);
      if (r.status === "running" || r.status === "recovering") cur.running += Number(r.c);
      taskCounts.set(r.assignee_bot_id, cur);
    }
    const approvalRows = this.db
      .prepare(`SELECT t.bot_id AS bot_id, COUNT(*) AS c FROM approvals a JOIN threads t ON t.id = a.thread_id WHERE a.status = 'pending' GROUP BY t.bot_id`)
      .all() as Row[];
    const approvalByBot = new Map<string, number>(approvalRows.map((r) => [r.bot_id, Number(r.c)]));
    const jobRows = this.db
      .prepare(`SELECT t.bot_id AS bot_id, COUNT(*) AS c FROM turn_jobs j JOIN threads t ON t.id = j.thread_id WHERE j.status IN ('queued','running') GROUP BY t.bot_id`)
      .all() as Row[];
    const jobsByBot = new Map<string, number>(jobRows.map((r) => [r.bot_id, Number(r.c)]));
    const deptMembership = new Map<string, string[]>();
    for (const d of departments) for (const m of d.memberIds) deptMembership.set(m, [...(deptMembership.get(m) ?? []), d.id]);
    const nodes = bots.map((b) => {
      const counts = taskCounts.get(b.id) ?? { open: 0, running: 0 };
      const pendingApprovals = approvalByBot.get(b.id) ?? 0;
      const activeRuns = jobsByBot.get(b.id) ?? 0;
      let key = "active";
      let label = "Active";
      if (counts.running >= 3 || counts.open >= 6) {
        key = "overloaded";
        label = "Overloaded";
      } else if (pendingApprovals > 0) {
        key = "waiting";
        label = "Waiting for you";
      } else if (counts.running > 0 || activeRuns > 0) {
        key = "busy";
        label = "Busy";
      }
      return {
        id: b.id,
        name: b.name,
        role: b.role,
        avatarColor: b.avatarColor,
        managerBotId: b.managerBotId,
        isChief: b.isChief,
        departmentIds: deptMembership.get(b.id) ?? [],
        status: { key, label, openTasks: counts.open, runningTasks: counts.running, pendingApprovals, activeRuns },
        summary: {
          description: b.description,
          soulPreview: (b.soul || "").slice(0, 240),
          model: b.model,
          threadCount: this.store.listThreads(b.id).length,
          updatedAt: b.updatedAt,
        },
      };
    });
    const edges: { from: string; to: string; kind: "reports_to" | "leads" }[] = [];
    for (const b of bots) if (b.managerBotId) edges.push({ from: b.id, to: b.managerBotId, kind: "reports_to" });
    for (const d of departments) if (d.leadBotId) edges.push({ from: d.leadBotId, to: d.id, kind: "leads" });
    const deptNodes = departments.map((d) => ({ id: d.id, name: d.name, description: d.description, color: d.color, parentId: d.parentId, leadBotId: d.leadBotId, memberIds: d.memberIds }));
    return {
      generatedAt: now,
      departments: deptNodes,
      bots: nodes,
      edges,
      notes: ["Team Map reads real departments, reporting lines and live workload. Edit reporting lines here; department edits use the Organization page."],
    };
  }

  setReportingLine(botId: string, managerBotId: string | null): Row {
    const bot = this.store.getBot(botId);
    if (bot.deletedAt) throw new AppError(400, `${bot.name} is deleted.`);
    const manager = managerBotId ? this.store.getBot(managerBotId) : null;
    if (manager && manager.deletedAt) throw new AppError(400, `${manager.name} is deleted.`);
    const updated = this.store.updateBot(botId, { managerBotId: managerBotId || null });
    this.audit?.("team.reporting_changed", `${bot.name} now reports to ${manager ? manager.name : "nobody"}.`, { botId, managerBotId: managerBotId || null });
    this.events.publish("team.updated", { botId });
    return { bot: updated, map: this.teamMap() };
  }

  // ── Layout ─────────────────────────────────────────────────

  private validLayoutRefs(): { threads: Set<string>; rooms: Set<string>; artifacts: Set<string> } {
    const threads = new Set((this.db.prepare(`SELECT id FROM threads`).all() as Row[]).map((r) => r.id));
    const rooms = new Set((this.db.prepare(`SELECT id FROM rooms`).all() as Row[]).map((r) => r.id));
    const artifacts = new Set((this.db.prepare(`SELECT id FROM artifacts WHERE lifecycle != 'deleted'`).all() as Row[]).map((r) => r.id));
    return { threads, rooms, artifacts };
  }

  getLayout(userId: string): LayoutState {
    const row = this.db.prepare(`SELECT layout FROM ui_layouts WHERE user_id = ?`).get(userId) as { layout: string } | undefined;
    let parsed: unknown = {};
    if (row) {
      try {
        parsed = JSON.parse(row.layout);
      } catch {
        parsed = {};
      }
    }
    const cleaned = sanitizeLayout(parsed, this.validLayoutRefs());
    if (row && JSON.stringify(cleaned) !== JSON.stringify(parsed)) this.persistLayout(userId, cleaned);
    return cleaned;
  }

  private persistLayout(userId: string, layout: LayoutState): void {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO ui_layouts (user_id, layout, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at`)
      .run(userId, JSON.stringify(layout), now);
    this.db.prepare(`DELETE FROM pinned_threads WHERE user_id = ?`).run(userId);
    for (const threadId of layout.pinnedThreadIds) {
      this.db.prepare(`INSERT OR IGNORE INTO pinned_threads (user_id, thread_id, pinned_at) VALUES (?, ?, ?)`).run(userId, threadId, now);
    }
  }

  saveLayout(userId: string, patch: Record<string, unknown>): LayoutState {
    const current = this.getLayout(userId);
    const merged: Record<string, unknown> = {
      pinnedThreadIds: patch.pinnedThreadIds !== undefined ? patch.pinnedThreadIds : current.pinnedThreadIds,
      tabs: patch.tabs !== undefined ? patch.tabs : current.tabs,
      activeTabId: patch.activeTabId !== undefined ? patch.activeTabId : current.activeTabId,
      splitPane: patch.splitPane !== undefined ? patch.splitPane : current.splitPane,
      pinnedPanel: patch.pinnedPanel !== undefined ? patch.pinnedPanel : current.pinnedPanel,
      sidebarWidth: patch.sidebarWidth !== undefined ? patch.sidebarWidth : current.sidebarWidth,
    };
    const cleaned = sanitizeLayout(merged, this.validLayoutRefs());
    this.persistLayout(userId, cleaned);
    this.events.publish("layout.updated", { layout: cleaned });
    return cleaned;
  }

  setPinnedThread(userId: string, threadId: string, pinned: boolean): LayoutState {
    const cur = this.getLayout(userId);
    const next = pinned ? [...new Set([...cur.pinnedThreadIds, threadId])] : cur.pinnedThreadIds.filter((id) => id !== threadId);
    return this.saveLayout(userId, { pinnedThreadIds: next });
  }

  // ── Costs ──────────────────────────────────────────────────

  costs(filters: { from?: number; to?: number; botId?: string; roomId?: string; projectId?: string; taskId?: string; channelId?: string; threadId?: string } = {}): Row {
    const where: string[] = [];
    const args: any[] = [];
    if (filters.threadId) {
      where.push(`thread_id = ?`);
      args.push(filters.threadId);
    }
    if (filters.from) {
      where.push(`created_at >= ?`);
      args.push(filters.from);
    }
    if (filters.to) {
      where.push(`created_at <= ?`);
      args.push(filters.to);
    }
    if (filters.botId) {
      where.push(`bot_id = ?`);
      args.push(filters.botId);
    }
    const events = this.db.prepare(`SELECT * FROM usage_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC LIMIT 100000`).all(...args) as Row[];
    const threadRows = this.db.prepare(`SELECT id, bot_id, room_id, project_id, channel_id, title FROM threads`).all() as Row[];
    const threadMap = new Map<string, Row>(threadRows.map((t) => [t.id, t]));
    const taskRows = this.db.prepare(`SELECT id, title, parent_task_id, root_task_id, room_id, project_id, department_id, assignee_bot_id, thread_id, depth FROM tasks`).all() as Row[];
    const taskMap = new Map<string, Row>(taskRows.map((t) => [t.id, t]));
    const taskByThread = new Map<string, string>();
    for (const t of taskRows) {
      if (t.thread_id && (!taskByThread.has(t.thread_id) || Number(t.depth) === 0)) taskByThread.set(t.thread_id, t.id);
    }
    const botNames = new Map<string, string>(this.store.listBots({ deleted: true, archived: true }).map((b) => [b.id, b.name]));
    const roomNames = new Map<string, string>(this.crew.listRooms().map((r) => [r.id, r.name]));
    const projectRows = this.db.prepare(`SELECT id, name FROM projects`).all() as Row[];
    const projectNames = new Map<string, string>(projectRows.map((p) => [p.id, p.name]));
    const channelRows = this.db.prepare(`SELECT id, name FROM channels`).all() as Row[];
    const channelNames = new Map<string, string>(channelRows.map((c) => [c.id, c.name]));
    const roomChannel = new Map<string, string>();
    for (const r of this.db.prepare(`SELECT channel_id, room_id FROM channel_rooms`).all() as Row[]) roomChannel.set(r.room_id, r.channel_id);
    const defaultChannelId = this.ensureDefaultChannel();
    const channelOfRoom = (roomId: string | null | undefined): string => (roomId ? roomChannel.get(roomId) ?? defaultChannelId : defaultChannelId);

    const empty = (key: string, label: string): MoneyBucket => ({ key, label, tokens: 0, costUsd: 0, unknownCalls: 0, unknownTokens: 0, calls: 0, toolCalls: 0, costLabel: "recorded (price table)" });
    const buckets = {
      byBot: new Map<string, MoneyBucket>(),
      byRoom: new Map<string, MoneyBucket>(),
      byProject: new Map<string, MoneyBucket>(),
      byChannel: new Map<string, MoneyBucket>(),
      byModel: new Map<string, MoneyBucket>(),
    };
    const taskOwn = new Map<string, { ownUsd: number; ownTokens: number; rollupUsd: number; rollupTokens: number; ownCalls: number; rollupCalls: number; unknownCalls: number; rollupUnknownCalls: number }>();
    const touch = (map: Map<string, MoneyBucket>, key: string, label: string): MoneyBucket => {
      let b = map.get(key);
      if (!b) {
        b = empty(key, label);
        map.set(key, b);
      }
      return b;
    };
    const totals: MoneyBucket = empty("total", "All");
    let included = 0;

    for (const ev of events) {
      const isModel = ev.kind === "model" || !ev.kind;
      const thread = ev.thread_id ? threadMap.get(ev.thread_id) : undefined;
      const taskId: string | null = ev.task_id || (ev.thread_id ? taskByThread.get(ev.thread_id) : null) || null;
      const task = taskId ? taskMap.get(taskId) : undefined;
      const roomId: string | null = ev.room_id || thread?.room_id || task?.room_id || null;
      const projectId: string | null = ev.project_id || thread?.project_id || task?.project_id || null;
      const botId: string | null = ev.bot_id || thread?.bot_id || task?.assignee_bot_id || null;
      const chId = thread?.channel_id || channelOfRoom(roomId);
      if (filters.roomId && roomId !== filters.roomId) continue;
      if (filters.projectId && projectId !== filters.projectId) continue;
      if (filters.channelId && chId !== filters.channelId) continue;
      if (filters.taskId) {
        // Include the selected task and its descendants.
        let cursor: Row | undefined = task;
        let belongs = false;
        while (cursor) {
          if (cursor.id === filters.taskId) {
            belongs = true;
            break;
          }
          cursor = cursor.parent_task_id ? taskMap.get(cursor.parent_task_id) : undefined;
        }
        if (!belongs) continue;
      }
      included++;
      const tokens = isModel ? Number(ev.prompt_tokens || 0) + Number(ev.completion_tokens || 0) : 0;
      const known = isModel ? Number(ev.cost_known) === 1 : true;
      const cost = isModel ? (known ? Number(ev.cost_usd || 0) : 0) : 0;
      const unknownCalls = isModel && !known ? 1 : 0;
      const unknownTokens = isModel && !known ? tokens : 0;
      const apply = (b: MoneyBucket) => {
        b.tokens += tokens;
        b.costUsd += cost;
        b.unknownCalls += unknownCalls;
        b.unknownTokens += unknownTokens;
        b.calls += 1;
        if (!isModel) b.toolCalls += 1;
      };
      apply(totals);
      apply(touch(buckets.byBot, botId ?? "__none", botId ? botNames.get(botId) ?? botId : "No bot"));
      apply(touch(buckets.byRoom, roomId ?? "__none", roomId ? roomNames.get(roomId) ?? roomId : "No room"));
      apply(touch(buckets.byProject, projectId ?? "__none", projectId ? projectNames.get(projectId) ?? projectId : "No project"));
      apply(touch(buckets.byChannel, chId ?? "__none", chId ? channelNames.get(chId) ?? chId : "No channel"));
      apply(touch(buckets.byModel, isModel ? String(ev.model ?? "unknown") : `tool:${ev.tool_name ?? "tool"}`, isModel ? String(ev.model ?? "unknown") : `Tool: ${ev.tool_name ?? "tool"}`));
      if (taskId && task) {
        let cur: Row | undefined = task;
        const seen = new Set<string>();
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          let bucket = taskOwn.get(cur.id);
          if (!bucket) {
            bucket = { ownUsd: 0, ownTokens: 0, rollupUsd: 0, rollupTokens: 0, ownCalls: 0, rollupCalls: 0, unknownCalls: 0, rollupUnknownCalls: 0 };
            taskOwn.set(cur.id, bucket);
          }
          bucket.rollupUsd += cost;
          bucket.rollupTokens += tokens;
          bucket.rollupCalls += 1;
          bucket.rollupUnknownCalls += unknownCalls;
          if (cur.id === task.id) {
            bucket.ownUsd += cost;
            bucket.ownTokens += tokens;
            bucket.ownCalls += 1;
            bucket.unknownCalls += unknownCalls;
          }
          cur = cur.parent_task_id ? taskMap.get(cur.parent_task_id) : undefined;
        }
      }
    }

    const finish = (map: Map<string, MoneyBucket>): MoneyBucket[] =>
      [...map.values()].map((b) => ({ ...b, costLabel: costLabel(b.costUsd, b.unknownCalls) })).sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
    const byTaskArr: Row[] = [...taskOwn.entries()]
      .map(([id, c]) => {
        const t = taskMap.get(id)!;
        return {
          taskId: id,
          title: t.title,
          parentTaskId: t.parent_task_id ?? null,
          rootTaskId: t.root_task_id,
          ownUsd: c.ownUsd,
          ownTokens: c.ownTokens,
          ownCalls: c.ownCalls,
          rollupUsd: c.rollupUsd,
          rollupTokens: c.rollupTokens,
          rollupCalls: c.rollupCalls,
          unknownCalls: c.unknownCalls,
          rollupUnknownCalls: c.rollupUnknownCalls,
          costLabel: costLabel(c.rollupUsd, c.rollupUnknownCalls),
          note: c.rollupCalls > c.ownCalls ? "Includes delegated child tasks" : "Own cost only",
        };
      })
      .sort((a, b) => b.rollupUsd - a.rollupUsd || b.ownUsd - a.ownUsd);
    const byTask: Record<string, Row> = {};
    for (const row of byTaskArr) byTask[String(row.taskId)] = row;

    return {
      currency: "USD",
      priceSource: "Saved price table (usage events). Tool calls have no direct price.",
      costNote: "Costs are recorded from the price table. Models without a price row are counted in unknown calls and never guessed. Rollup includes delegated child tasks; own excludes them.",
      filters: { ...filters },
      includedEvents: included,
      totals: { ...totals, costLabel: costLabel(totals.costUsd, totals.unknownCalls), estimated: totals.unknownCalls > 0 },
      byBot: finish(buckets.byBot),
      byRoom: finish(buckets.byRoom),
      byProject: finish(buckets.byProject),
      byChannel: finish(buckets.byChannel),
      byModel: finish(buckets.byModel),
      byTask: byTaskArr.map((r) => ({ ...r })),
      taskMap: byTask,
    };
  }

  costEvents(filters: { from?: number; to?: number; botId?: string; roomId?: string; projectId?: string; taskId?: string; limit?: number; offset?: number } = {}): Row {
    const where: string[] = [];
    const args: any[] = [];
    if (filters.from) {
      where.push(`e.created_at >= ?`);
      args.push(filters.from);
    }
    if (filters.to) {
      where.push(`e.created_at <= ?`);
      args.push(filters.to);
    }
    if (filters.botId) {
      where.push(`e.bot_id = ?`);
      args.push(filters.botId);
    }
    if (filters.roomId) {
      where.push(`COALESCE(e.room_id, t.room_id) = ?`);
      args.push(filters.roomId);
    }
    if (filters.projectId) {
      where.push(`COALESCE(e.project_id, t.project_id) = ?`);
      args.push(filters.projectId);
    }
    const limit = Math.max(1, Math.min(500, Number(filters.limit) || 100));
    const offset = Math.max(0, Number(filters.offset) || 0);
    const rows = this.db
      .prepare(
        `SELECT e.*, t.title AS thread_title, b.name AS bot_name, r.name AS room_name, p.name AS project_name, tk.title AS task_title
         FROM usage_events e
         LEFT JOIN threads t ON t.id = e.thread_id
         LEFT JOIN bots b ON b.id = e.bot_id
         LEFT JOIN rooms r ON r.id = COALESCE(e.room_id, t.room_id)
         LEFT JOIN projects p ON p.id = COALESCE(e.project_id, t.project_id)
         LEFT JOIN tasks tk ON tk.id = e.task_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY e.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Row[];
    let list = rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      kind: r.kind || "model",
      purpose: r.purpose,
      model: r.model,
      toolName: r.tool_name,
      botId: r.bot_id,
      botName: r.bot_name,
      threadId: r.thread_id,
      threadTitle: r.thread_title,
      taskId: r.task_id,
      taskTitle: r.task_title,
      roomId: r.room_id ?? null,
      roomName: r.room_name,
      projectId: r.project_id ?? null,
      projectName: r.project_name,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      tokens: Number(r.prompt_tokens || 0) + Number(r.completion_tokens || 0),
      costUsd: r.cost_known ? Number(r.cost_usd || 0) : 0,
      costKnown: Boolean(r.cost_known),
      costLabel: r.kind === "tool" ? "no direct price" : r.cost_known ? "recorded (price table)" : "unknown (no price row)",
      estimated: !r.cost_known,
    }));
    if (filters.taskId) {
      const task = this.db.prepare(`SELECT id, root_task_id FROM tasks WHERE id = ?`).get(filters.taskId) as Row | undefined;
      if (task) {
        const ids = new Set<string>([task.id]);
        const all = this.db.prepare(`SELECT id, parent_task_id, thread_id FROM tasks`).all() as Row[];
        let changed = true;
        while (changed) {
          changed = false;
          for (const t of all) if (t.parent_task_id && ids.has(t.parent_task_id) && !ids.has(t.id)) {
            ids.add(t.id);
            changed = true;
          }
        }
        const threadsWithTask = new Set(all.filter((t) => ids.has(t.id) && t.thread_id).map((t) => t.thread_id));
        list = list.filter((r) => (r.taskId && ids.has(r.taskId)) || (r.threadId && threadsWithTask.has(r.threadId)));
      }
    }
    return { events: list, limit, offset, currency: "USD" };
  }

  exportCosts(format: "json" | "csv", filters: Parameters<WorkspaceService["costs"]>[0] = {}): { format: string; filename: string; mime: string; content: string } {
    const report = this.costs(filters);
    const flat: Record<string, unknown>[] = [];
    for (const b of report.byTask) {
      flat.push({
        scope: "task",
        key: b.taskId,
        label: b.title,
        ownTokens: b.ownTokens,
        ownUsd: b.ownUsd.toFixed(6),
        rollupTokens: b.rollupTokens,
        rollupUsd: b.rollupUsd.toFixed(6),
        unknownCalls: b.rollupUnknownCalls,
        costLabel: b.costLabel,
        note: b.note,
      });
    }
    for (const scope of ["byRoom", "byBot", "byProject", "byChannel", "byModel"] as const) {
      for (const b of report[scope]) {
        flat.push({
          scope: scope.replace(/^by/, "").toLowerCase(),
          key: b.key,
          label: b.label,
          ownTokens: b.tokens,
          ownUsd: b.costUsd.toFixed(6),
          rollupTokens: b.tokens,
          rollupUsd: b.costUsd.toFixed(6),
          unknownCalls: b.unknownCalls,
          costLabel: b.costLabel,
          note: "",
        });
      }
    }
    if (format === "csv") {
      const columns = ["scope", "key", "label", "ownTokens", "ownUsd", "rollupTokens", "rollupUsd", "unknownCalls", "costLabel", "note"];
      return { format: "csv", filename: "opencrew-costs.csv", mime: "text/csv; charset=utf-8", content: toCsv(flat, columns) };
    }
    return { format: "json", filename: "opencrew-costs.json", mime: "application/json; charset=utf-8", content: JSON.stringify({ currency: report.currency, priceSource: report.priceSource, costNote: report.costNote, generatedAt: Date.now(), totals: report.totals, byTask: report.byTask, byRoom: report.byRoom, byBot: report.byBot, byProject: report.byProject, byChannel: report.byChannel, byModel: report.byModel }, null, 2) };
  }

  // ── Inbox ──────────────────────────────────────────────────

  private collectInboxCandidates(now: number): InboxCandidate[] {
    const out: InboxCandidate[] = [];
    const botName = (botId: string | null | undefined): string => {
      if (!botId) return "A bot";
      try {
        return this.store.getBot(botId).name;
      } catch {
        return "A bot";
      }
    };
    const threadInfo = (threadId: string): Row | undefined => this.db.prepare(`SELECT id, bot_id, title FROM threads WHERE id = ?`).get(threadId) as Row | undefined;

    // Pending approvals.
    if (this.approvals) {
      for (const a of this.approvals.list({ status: "pending", limit: 200 }) as Row[]) {
        const th = threadInfo(a.threadId);
        out.push({
          type: "needs_you",
          kind: "approval",
          dedupeKey: `approval:${a.id}`,
          title: `Approval needed: ${a.toolName}`,
          body: `“${botName(th?.bot_id)}” is waiting for your decision on a ${a.risk} action.`,
          deepLink: { view: "chat", threadId: a.threadId, approvalId: a.id, botId: th?.bot_id ?? null },
        });
      }
    }

    // Failed chat turns (last 7 days).
    for (const r of this.db.prepare(`SELECT j.id, j.thread_id, j.updated_at, t.title, t.bot_id FROM turn_jobs j JOIN threads t ON t.id = j.thread_id WHERE j.status = 'failed' AND j.updated_at >= ? ORDER BY j.updated_at DESC LIMIT 50`).all(now - 7 * 86_400_000) as Row[]) {
      out.push({
        type: "needs_you",
        kind: "failed_run",
        dedupeKey: `turn_failed:${r.id}`,
        title: `Run failed in “${r.title}”`,
        body: `“${botName(r.bot_id)}” stopped with an error. Open the thread to look at it or try again.`,
        deepLink: { view: "chat", threadId: r.thread_id, botId: r.bot_id, jobId: r.id },
      });
    }

    // Failed routines (last 7 days).
    for (const r of this.db.prepare(`SELECT rr.id, rr.routine_id, rr.thread_id, rr.error, rr.finished_at, rt.name, rt.bot_id FROM routine_runs rr LEFT JOIN routines rt ON rt.id = rr.routine_id WHERE rr.status = 'failed' AND COALESCE(rr.finished_at, rr.created_at) >= ? ORDER BY rr.created_at DESC LIMIT 50`).all(now - 7 * 86_400_000) as Row[]) {
      out.push({
        type: "needs_you",
        kind: "failed_run",
        dedupeKey: `routine_failed:${r.id}`,
        title: `Routine failed: ${r.name || r.routine_id}`,
        body: redactAll(String(r.error || "The routine stopped with an error.")).slice(0, 240),
        deepLink: { view: "automation", routineId: r.routine_id, runId: r.id, threadId: r.thread_id ?? null, tab: "runs" },
      });
    }

    // Missed routines (last 30 days, not acknowledged).
    for (const r of this.db.prepare(`SELECT rm.id, rm.routine_id, rm.scheduled_for, rm.detected_at, rm.action, rt.name FROM routine_misses rm LEFT JOIN routines rt ON rt.id = rm.routine_id WHERE rm.acknowledged = 0 AND rm.detected_at >= ? ORDER BY rm.detected_at DESC LIMIT 50`).all(now - 30 * 86_400_000) as Row[]) {
      out.push({
        type: "for_info",
        kind: "missed_routine",
        dedupeKey: `routine_miss:${r.id}`,
        title: `Routine missed: ${r.name || r.routine_id}`,
        body: `A scheduled run at ${new Date(Number(r.scheduled_for) || Number(r.detected_at)).toLocaleString()} was ${r.action === "skipped" ? "skipped" : "handled as missed"}. Open Automation to review it.`,
        deepLink: { view: "automation", routineId: r.routine_id, missId: r.id, tab: "runs" },
      });
    }

    // Follow-ups that are due.
    if (this.proactive) {
      for (const f of this.proactive.listFollowUps({ status: "pending", limit: 200 }) as Row[]) {
        if (Number(f.dueAt ?? f.due_at ?? 0) <= now) {
          const id = String(f.id);
          const botId = f.botId ?? f.bot_id ?? null;
          out.push({
            type: "needs_you",
            kind: "follow_up",
            dedupeKey: `follow_up:${id}`,
            title: `Follow-up due: ${String(f.title ?? "Follow-up")}`,
            body: `“${botName(botId)}” planned to follow up on this. Open it to review or mark it done.`,
            deepLink: { view: "autonomy", followUpId: id, botId, threadId: f.threadId ?? f.thread_id ?? null, tab: "proactive" },
          });
        }
      }
    }

    // Proposals and hiring that wait for approval.
    if (this.autonomy) {
      for (const p of this.autonomy.listProposals({ status: "pending_approval" }) as Row[]) {
        out.push({
          type: "needs_you",
          kind: "proposal",
          dedupeKey: `proposal:${p.id}`,
          title: `Proposal needs approval: ${String(p.title ?? "Improvement")}`,
          body: `An improvement proposal for ${String(p.kind ?? "bot")} waits for your review. Nothing changes until you approve and apply it.`,
          deepLink: { view: "autonomy", proposalId: p.id, botId: p.botId ?? p.bot_id ?? null, tab: "proposals" },
        });
      }
      for (const h of this.autonomy.listHiring({ status: "pending_approval" }) as Row[]) {
        out.push({
          type: "needs_you",
          kind: "hiring",
          dedupeKey: `hiring:${h.id}`,
          title: `Hiring needs approval: ${String(h.name ?? "New bot")}`,
          body: `A hiring proposal for ${String(h.role ?? "a new role")} waits for your approval. No bot or paid computer is created before you approve it.`,
          deepLink: { view: "autonomy", hiringId: h.id, tab: "hiring" },
        });
      }
    }

    // Tasks waiting for review.
    for (const t of this.db.prepare(`SELECT id, title, assignee_bot_id, room_id, project_id FROM tasks WHERE status = 'review' ORDER BY updated_at DESC LIMIT 100`).all() as Row[]) {
      out.push({
        type: "needs_you",
        kind: "review_request",
        dedupeKey: `task_review:${t.id}`,
        title: `Review: ${t.title}`,
        body: `“${botName(t.assignee_bot_id)}” finished the work and it is waiting in Review.`,
        deepLink: { view: "tasks", taskId: t.id, tab: "board" },
      });
    }

    // Routine reports (finished runs with a thread, last 3 days).
    for (const r of this.db.prepare(`SELECT rr.id, rr.routine_id, rr.thread_id, rr.finished_at, rt.name, rt.bot_id FROM routine_runs rr LEFT JOIN routines rt ON rt.id = rr.routine_id WHERE rr.status = 'done' AND rr.thread_id IS NOT NULL AND COALESCE(rr.finished_at, rr.created_at) >= ? ORDER BY rr.created_at DESC LIMIT 30`).all(now - 3 * 86_400_000) as Row[]) {
      out.push({
        type: "for_info",
        kind: "routine_report",
        dedupeKey: `routine_report:${r.id}`,
        title: `Routine finished: ${r.name || r.routine_id}`,
        body: `The routine posted its result in the thread.`,
        deepLink: { view: "chat", threadId: r.thread_id, botId: r.bot_id ?? null, routineId: r.routine_id },
      });
    }

    // Chat mentions linked to tasks (last 7 days).
    for (const m of this.db.prepare(`SELECT l.id, l.channel_id, l.task_id, l.created_at, c.name AS channel_name, t.title AS task_title FROM chat_mention_links l LEFT JOIN chat_channels c ON c.id = l.channel_id LEFT JOIN tasks t ON t.id = l.task_id WHERE l.created_at >= ? ORDER BY l.created_at DESC LIMIT 50`).all(now - 7 * 86_400_000) as Row[]) {
      out.push({
        type: "for_info",
        kind: "mention",
        dedupeKey: `mention:${m.id}`,
        title: `Mention in ${m.channel_name || "a chat channel"}`,
        body: m.task_title ? `A chat mention was linked to the task “${m.task_title}”.` : "A chat mention was recorded.",
        deepLink: { view: "tasks", taskId: m.task_id ?? null, tab: "board" },
      });
    }

    // Provider / credential health failures.
    for (const p of this.db.prepare(`SELECT provider_id, status, message, checked_at FROM provider_health WHERE lower(status) NOT IN ('ok','healthy','up','ready')`).all() as Row[]) {
      let providerName = String(p.provider_id);
      try {
        const row = this.db.prepare(`SELECT name FROM providers WHERE id = ?`).get(p.provider_id) as { name: string } | undefined;
        if (row?.name) providerName = row.name;
      } catch {
        // keep id
      }
      out.push({
        type: "needs_you",
        kind: "provider_failure",
        dedupeKey: `provider_health:${p.provider_id}`,
        title: `Provider problem: ${providerName}`,
        body: redactAll(String(p.message || `The provider reported status “${p.status}”.`)).slice(0, 240),
        deepLink: { view: "settings", providerId: p.provider_id, tab: "providers" },
      });
    }
    return out;
  }

  /** Rebuild inbox items from approvals, failed runs, routines, follow-ups, proposals, reviews, mentions and provider health. */
  async syncInbox(now = Date.now()): Promise<{ created: number; reopened: number; resolved: number; changed: boolean }> {
    if (this.syncing) await this.syncing.catch(() => undefined);
    const run = this.doSyncInbox(now);
    this.syncing = run;
    try {
      return await run;
    } finally {
      if (this.syncing === run) this.syncing = null;
    }
  }

  private async doSyncInbox(now: number): Promise<{ created: number; reopened: number; resolved: number; changed: boolean }> {
    const candidates = this.collectInboxCandidates(now);
    let created = 0;
    let reopened = 0;
    let resolved = 0;
    const activeKeys = new Set(candidates.map((c) => c.dedupeKey));
    const newActive: { id: string; title: string; kind: string; deepLink: Record<string, unknown> }[] = [];
    for (const c of candidates) {
      const existing = this.db.prepare(`SELECT * FROM inbox_items WHERE dedupe_key = ?`).get(c.dedupeKey) as Row | undefined;
      if (!existing) {
        const id = randomUUID();
        this.db
          .prepare(
            `INSERT INTO inbox_items (id, user_id, type, kind, dedupe_key, title, body, deep_link, created_at, updated_at) VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, c.type, c.kind, c.dedupeKey, c.title.slice(0, 200), c.body.slice(0, 500), JSON.stringify(c.deepLink), now, now);
        created++;
        newActive.push({ id, title: c.title, kind: c.kind, deepLink: c.deepLink });
      } else {
        const wasResolved = existing.resolved_at !== null && existing.resolved_at !== undefined;
        const titleChanged = existing.title !== c.title || existing.body !== c.body || existing.type !== c.type || existing.deep_link !== JSON.stringify(c.deepLink);
        if (wasResolved) {
          this.db.prepare(`UPDATE inbox_items SET resolved_at = NULL, done_at = NULL, dismissed_at = NULL, type = ?, title = ?, body = ?, deep_link = ?, updated_at = ? WHERE id = ?`).run(c.type, c.title.slice(0, 200), c.body.slice(0, 500), JSON.stringify(c.deepLink), now, existing.id);
          reopened++;
          newActive.push({ id: existing.id, title: c.title, kind: c.kind, deepLink: c.deepLink });
        } else if (titleChanged) {
          this.db.prepare(`UPDATE inbox_items SET type = ?, title = ?, body = ?, deep_link = ?, updated_at = ? WHERE id = ?`).run(c.type, c.title.slice(0, 200), c.body.slice(0, 500), JSON.stringify(c.deepLink), now, existing.id);
        }
      }
    }
    // Resolve items whose source condition is gone.
    const open = this.db.prepare(`SELECT id, dedupe_key, done_at, resolved_at, notified_at, type, title, deep_link FROM inbox_items WHERE resolved_at IS NULL`).all() as Row[];
    for (const row of open) {
      if (!activeKeys.has(row.dedupe_key)) {
        this.db.prepare(`UPDATE inbox_items SET resolved_at = ?, done_at = COALESCE(done_at, ?), updated_at = ? WHERE id = ?`).run(now, now, now, row.id);
        resolved++;
      }
    }
    const changed = created > 0 || reopened > 0 || resolved > 0;
    const counts = this.inboxCounts();
    if (changed) this.events.publish("inbox.updated", { counts, newItems: newActive.slice(0, 10) });
    // Push notifications: only opt-in, not in quiet hours, minimal payload, no secrets.
    if (this.push && changed) {
      try {
        const prefs = this.getNotificationPreferences();
        if (prefs.push) {
          const quiet = inQuietHours(now, prefs.quietStart, prefs.quietEnd);
          if (!quiet) {
            const subs = this.push.listSubscriptions().filter((s) => s.active);
            if (subs.length) {
              const due = this.db.prepare(`SELECT id, kind, title, deep_link, type FROM inbox_items WHERE type = 'needs_you' AND notified_at IS NULL AND resolved_at IS NULL AND done_at IS NULL AND dismissed_at IS NULL LIMIT 10`).all() as Row[];
              for (const item of due) {
                let deepLink: Record<string, unknown> = {};
                try {
                  deepLink = JSON.parse(item.deep_link);
                } catch {
                  deepLink = {};
                }
                await this.push.send({ id: item.id, type: "needs_you", kind: item.kind, title: redactAll(item.title).slice(0, 120), deepLink: { view: deepLink.view ?? "inbox", threadId: deepLink.threadId ?? null, tab: deepLink.tab ?? null } });
                this.db.prepare(`UPDATE inbox_items SET notified_at = ? WHERE id = ?`).run(Date.now(), item.id);
              }
            }
          }
        }
      } catch (err) {
        this.logger?.warn("Inbox push notification failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { created, reopened, resolved, changed };
  }

  private inboxView(row: Row): Row {
    let deepLink: Record<string, unknown> = {};
    try {
      deepLink = JSON.parse(row.deep_link || "{}");
    } catch {
      deepLink = {};
    }
    return {
      id: row.id,
      type: row.type,
      kind: row.kind,
      title: row.title,
      body: row.body,
      deepLink,
      read: Boolean(row.read_at),
      done: Boolean(row.done_at),
      dismissed: Boolean(row.dismissed_at),
      resolved: Boolean(row.resolved_at),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      readAt: row.read_at ?? null,
      doneAt: row.done_at ?? null,
      resolvedAt: row.resolved_at ?? null,
    };
  }

  private inboxCounts(): { needsYou: number; forInfo: number; done: number; unread: number; unreadNeedsYou: number; total: number } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'needs_you' AND done_at IS NULL THEN 1 ELSE 0 END), 0) AS needs_you,
           COALESCE(SUM(CASE WHEN type = 'for_info' AND done_at IS NULL THEN 1 ELSE 0 END), 0) AS for_info,
           COALESCE(SUM(CASE WHEN done_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS done,
           COALESCE(SUM(CASE WHEN read_at IS NULL AND done_at IS NULL THEN 1 ELSE 0 END), 0) AS unread,
           COALESCE(SUM(CASE WHEN read_at IS NULL AND done_at IS NULL AND type = 'needs_you' THEN 1 ELSE 0 END), 0) AS unread_needs_you,
           COUNT(*) AS total
         FROM inbox_items WHERE dismissed_at IS NULL`,
      )
      .get() as Row;
    return { needsYou: Number(row.needs_you), forInfo: Number(row.for_info), done: Number(row.done), unread: Number(row.unread), unreadNeedsYou: Number(row.unread_needs_you), total: Number(row.total) };
  }

  async listInbox(filter: InboxFilter = "needs_you", limit = 100, opts: { sync?: boolean } = {}): Promise<Row> {
    if (opts.sync !== false) await this.syncInbox();
    const f = ["needs_you", "for_info", "done", "all"].includes(filter) ? filter : "needs_you";
    const lim = Math.max(1, Math.min(300, Number(limit) || 100));
    const where: string[] = [`dismissed_at IS NULL`];
    if (f === "needs_you") where.push(`type = 'needs_you' AND done_at IS NULL`);
    else if (f === "for_info") where.push(`type = 'for_info' AND done_at IS NULL`);
    else if (f === "done") where.push(`done_at IS NOT NULL`);
    const rows = this.db
      .prepare(`SELECT * FROM inbox_items WHERE ${where.join(" AND ")} ORDER BY (CASE WHEN done_at IS NULL THEN 0 ELSE 1 END), updated_at DESC LIMIT ?`)
      .all(lim) as Row[];
    return { items: rows.map((r) => this.inboxView(r)), counts: this.inboxCounts(), filter: f, types: ["needs_you", "for_info", "done", "all"] };
  }

  private inboxRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM inbox_items WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Inbox item not found.");
    return row;
  }

  inboxAction(id: string, action: "read" | "unread" | "done" | "restore" | "dismiss"): Row {
    const row = this.inboxRow(id);
    const now = Date.now();
    if (action === "read") this.db.prepare(`UPDATE inbox_items SET read_at = COALESCE(read_at, ?), updated_at = ? WHERE id = ?`).run(now, now, id);
    else if (action === "unread") this.db.prepare(`UPDATE inbox_items SET read_at = NULL, updated_at = ? WHERE id = ?`).run(now, id);
    else if (action === "done") this.db.prepare(`UPDATE inbox_items SET done_at = COALESCE(done_at, ?), read_at = COALESCE(read_at, ?), updated_at = ? WHERE id = ?`).run(now, now, now, id);
    else if (action === "restore") this.db.prepare(`UPDATE inbox_items SET done_at = NULL, dismissed_at = NULL, updated_at = ? WHERE id = ?`).run(now, id);
    else if (action === "dismiss") this.db.prepare(`UPDATE inbox_items SET dismissed_at = ?, read_at = COALESCE(read_at, ?), updated_at = ? WHERE id = ?`).run(now, now, now, id);
    this.events.publish("inbox.updated", { counts: this.inboxCounts(), itemId: id, action });
    this.audit?.("inbox.item_updated", `Inbox item marked ${action}.`, { id, action, kind: row.kind });
    return this.inboxView(this.inboxRow(id));
  }

  getNotificationPreferences(): { inApp: boolean; browser: boolean; push: boolean; quietStart: string; quietEnd: string; types: Record<string, boolean>; updatedAt: number | null } {
    const row = this.db.prepare(`SELECT * FROM notification_preferences WHERE user_id = ''`).get() as Row | undefined;
    if (!row) return { inApp: true, browser: true, push: false, quietStart: "", quietEnd: "", types: {}, updatedAt: null };
    let types: Record<string, boolean> = {};
    try {
      types = JSON.parse(row.types || "{}");
    } catch {
      types = {};
    }
    return { inApp: Boolean(row.in_app), browser: Boolean(row.browser), push: Boolean(row.push), quietStart: row.quiet_start, quietEnd: row.quiet_end, types, updatedAt: row.updated_at };
  }

  updateNotificationPreferences(patch: Record<string, unknown>): Row {
    const cur = this.getNotificationPreferences();
    const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
    const hhmm = (v: unknown, fallback: string, label: string) => {
      if (v === undefined) return fallback;
      const s = String(v ?? "").trim();
      if (!s) return "";
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new AppError(400, `${label} must be a time like 22:00, or empty.`);
      return s;
    };
    const inApp = bool(patch.inApp, cur.inApp);
    const browser = bool(patch.browser, cur.browser);
    const push = bool(patch.push, cur.push);
    const quietStart = hhmm(patch.quietStart, cur.quietStart, "Quiet start");
    const quietEnd = hhmm(patch.quietEnd, cur.quietEnd, "Quiet end");
    let types = cur.types;
    if (patch.types && typeof patch.types === "object") {
      types = {};
      for (const [k, v] of Object.entries(patch.types as Record<string, unknown>)) types[String(k).slice(0, 40)] = Boolean(v);
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO notification_preferences (user_id, in_app, browser, push, quiet_start, quiet_end, types, updated_at) VALUES ('', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET in_app = excluded.in_app, browser = excluded.browser, push = excluded.push, quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, types = excluded.types, updated_at = excluded.updated_at`,
      )
      .run(inApp ? 1 : 0, browser ? 1 : 0, push ? 1 : 0, quietStart, quietEnd, JSON.stringify(types), now);
    this.events.publish("notifications.updated", { area: "preferences" });
    this.audit?.("notifications.preferences_updated", "Notification preferences saved.", { inApp, browser, push, quietStart, quietEnd });
    return this.getNotificationPreferences();
  }

  // ── Screenshots ────────────────────────────────────────────

  private screenshotView(row: Row, botId?: string | null): Row {
    const artifactId = row.artifact_id ?? null;
    return {
      id: row.id,
      threadId: row.thread_id ?? null,
      messageId: row.message_id ?? null,
      botId: row.bot_id,
      artifactId,
      artifactName: row.artifact_name ?? null,
      environmentId: row.environment_id ?? null,
      source: row.source,
      url: row.url,
      capturedAt: row.captured_at,
      viewport: row.viewport,
      sensitive: Boolean(row.sensitive),
      redacted: Boolean(row.redacted),
      capturedBy: row.captured_by,
      previewUrl: artifactId ? `/api/artifacts/${encodeURIComponent(artifactId)}/download?inline=1${botId ? `&botId=${encodeURIComponent(botId)}` : ""}` : null,
      artifactUrl: artifactId ? `/api/artifacts/${encodeURIComponent(artifactId)}/download` : null,
      warning: "Screenshots can contain secrets, private messages or personal data. Review before you share them.",
      takeoverUrl: row.environment_id ? `/api/environments/${encodeURIComponent(row.environment_id)}/takeover` : null,
    };
  }

  recordScreenshot(input: {
    botId: string;
    threadId: string;
    artifactId: string | null;
    artifactName?: string | null;
    environmentId?: string | null;
    source: string;
    url?: string;
    label?: string;
    viewport?: string;
    capturedAt?: number;
    redacted?: boolean;
    capturedBy?: string;
    messageId?: string | null;
    createMessage?: boolean;
  }): Row {
    const thread = this.store.getThread(input.threadId);
    if (thread.botId !== input.botId) throw new AppError(403, "This bot does not own that thread.");
    let artifactName = input.artifactName ?? null;
    if (input.artifactId) {
      try {
        const art = this.artifacts.get(input.artifactId);
        artifactName = artifactName ?? art.name;
      } catch {
        throw new AppError(404, "The screenshot artifact was not found.");
      }
    }
    const now = Date.now();
    const id = randomUUID();
    let messageId = input.messageId ?? null;
    if (!messageId && input.createMessage !== false) {
      const parent = thread.activeLeafId ?? null;
      const label = String(input.label ?? artifactName ?? "Screenshot").slice(0, 120);
      const msg = this.store.insertMessage({
        threadId: thread.id,
        parentId: parent,
        role: "assistant",
        kind: "attachment",
        content: `Screenshot: ${label}`,
        status: "complete",
      });
      messageId = msg.id;
      this.db.prepare(`UPDATE threads SET active_leaf_id = ?, updated_at = ? WHERE id = ?`).run(msg.id, now, thread.id);
      this.events.publish("message.created", { message: this.store.getMessage(msg.id) });
    }
    this.db
      .prepare(
        `INSERT INTO screenshots (id, thread_id, message_id, bot_id, artifact_id, artifact_name, environment_id, source, url, captured_at, viewport, sensitive, redacted, captured_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(id, thread.id, messageId, input.botId, input.artifactId, artifactName, input.environmentId ?? null, input.source, input.url ?? "", input.capturedAt ?? now, input.viewport ?? "", input.redacted ? 1 : 0, input.capturedBy ?? "bot", now);
    this.events.publish("screenshots.updated", { threadId: thread.id, id });
    this.audit?.("screenshot.captured", `Screenshot captured in thread “${thread.title}”.`, { threadId: thread.id, botId: input.botId, source: input.source, environmentId: input.environmentId ?? null, artifactId: input.artifactId });
    const row = this.db.prepare(`SELECT * FROM screenshots WHERE id = ?`).get(id) as Row;
    return { screenshot: this.screenshotView(row, input.botId), message: messageId ? this.store.getMessage(messageId) : null };
  }

  /** Runtime hook: turn a computer_screenshot / browser_screenshot tool result into a chat screenshot card. */
  recordToolScreenshot(input: { botId: string; threadId: string; toolName: string; output: string; environmentId?: string | null }): Row | null {
    if (input.toolName !== "computer_screenshot" && input.toolName !== "browser_screenshot") return null;
    let parsed: Row = {};
    try {
      parsed = JSON.parse(input.output || "{}");
    } catch {
      return null;
    }
    const artifactId = parsed.artifactId ? String(parsed.artifactId) : null;
    if (!artifactId) return null;
    let envId = input.environmentId ?? null;
    if (!envId && input.toolName === "computer_screenshot") {
      try {
        const binding = this.db.prepare(`SELECT environment_id FROM environment_bindings WHERE bot_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1`).get(input.botId) as Row | undefined;
        envId = binding?.environment_id ?? null;
      } catch {
        envId = null;
      }
    }
    return this.recordScreenshot({
      botId: input.botId,
      threadId: input.threadId,
      artifactId,
      artifactName: parsed.artifactName ? String(parsed.artifactName) : null,
      environmentId: envId,
      source: input.toolName === "browser_screenshot" ? "browser" : "computer",
      capturedBy: "bot",
    });
  }

  /** Owner or agent request: capture a screenshot from an environment and post it into a thread. */
  async captureForThread(threadId: string, input: { botId?: string; environmentId?: string; label?: string; redact?: boolean } = {}): Promise<Row> {
    if (!this.environments) throw new AppError(400, "The Environments service is not available.");
    const thread = this.store.getThread(threadId);
    const botId = thread.botId;
    if (input.botId && input.botId !== botId) throw new AppError(403, "This bot does not own that thread.");
    let envId = input.environmentId ? String(input.environmentId) : "";
    if (envId) {
      const bound = this.db
        .prepare(`SELECT 1 AS ok FROM environment_bindings WHERE environment_id = ? AND bot_id = ? UNION SELECT 1 AS ok FROM environments WHERE id = ? AND bot_id = ?`)
        .get(envId, botId, envId, botId) as Row | undefined;
      if (!bound) throw new AppError(403, "This bot is not assigned to that environment. Bind the computer to the bot first.");
    } else {
      const binding = this.db.prepare(`SELECT environment_id FROM environment_bindings WHERE bot_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1`).get(botId) as Row | undefined;
      const direct = this.db.prepare(`SELECT id FROM environments WHERE bot_id = ? ORDER BY created_at DESC LIMIT 1`).get(botId) as Row | undefined;
      envId = binding?.environment_id ?? direct?.id ?? "";
      if (!envId) throw new AppError(400, "This bot has no assigned computer. Create one on the Computers page and bind it to the bot.");
    }
    const shot = await this.environments.screenshot(envId);
    const label = String(input.label ?? "Screenshot").trim().slice(0, 80) || "Screenshot";
    const saved = this.environments.saveScreenshotArtifact({ botId, dataUrl: shot.dataUrl, label, environmentId: envId, threadId });
    const viewport = shot.width && shot.height ? `${shot.width}x${shot.height}` : "";
    let url = "";
    try {
      const detail = this.environments.detail(envId) as Row;
      url = String(detail?.environment?.previewUrl ?? detail?.environment?.url ?? detail?.previewUrl ?? "");
    } catch {
      url = "";
    }
    return this.recordScreenshot({
      botId,
      threadId,
      artifactId: saved?.id ?? null,
      artifactName: saved?.name ?? null,
      environmentId: envId,
      source: "computer",
      url,
      label,
      viewport,
      capturedAt: shot.capturedAt ?? Date.now(),
      redacted: input.redact === true,
      capturedBy: "owner",
    });
  }

  screenshotsForThread(threadId: string): Row[] {
    const rows = this.db.prepare(`SELECT * FROM screenshots WHERE thread_id = ? ORDER BY created_at ASC`).all(threadId) as Row[];
    return rows.map((r) => this.screenshotView(r));
  }

  captureFromToolHook(botId: string, threadId: string, toolName: string, output: string): Row | null {
    return this.recordToolScreenshot({ botId, threadId, toolName, output });
  }

  /** Attach screenshot metadata to thread messages for the chat view. */
  decorateMessages(threadId: string, messages: Row[]): Row[] {
    const byMessage = new Map<string, Row[]>();
    for (const s of this.screenshotsForThread(threadId)) {
      if (!s.messageId) continue;
      byMessage.set(s.messageId, [...(byMessage.get(s.messageId) ?? []), s]);
    }
    return messages.map((m) => ({ ...m, screenshots: byMessage.get(m.id) ?? [] }));
  }
}
