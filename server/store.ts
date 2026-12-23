import { randomUUID, randomBytes, createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  Attachment,
  Bot,
  BotVersion,
  Message,
  SearchHit,
  ShareSnapshot,
  Thread,
} from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import { ensureBotWorkspace } from "./tools.ts";
import { redactSecrets } from "./redact.ts";
import { deleteAttachmentFile } from "./attachments.ts";

export const AVATAR_COLORS = ["blue", "green", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"] as const;

export class AppError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Row = Record<string, any>;

function botFromRow(r: Row): Bot {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    description: r.description,
    personality: r.personality,
    soul: r.soul,
    avatarType: r.avatar_type,
    avatarColor: r.avatar_color,
    avatarPath: r.avatar_path,
    model: r.model,
    pinned: Boolean(r.pinned),
    unread: Boolean(r.unread),
    hidden: Boolean(r.hidden),
    archived: Boolean(r.archived),
    deletedAt: r.deleted_at ?? null,
    isChief: Boolean(r.is_chief),
    managerBotId: r.manager_bot_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function threadFromRow(r: Row): Thread {
  return {
    id: r.id,
    botId: r.bot_id,
    title: r.title,
    activeLeafId: r.active_leaf_id ?? null,
    modelOverride: r.model_override ?? null,
    archived: Boolean(r.archived),
    pinned: Boolean(r.pinned),
    unread: Boolean(r.unread),
    folderId: r.folder_id ?? null,
    roomId: r.room_id ?? null,
    projectId: r.project_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function attachmentFromRow(r: Row): Attachment {
  return {
    id: r.id,
    messageId: r.message_id ?? null,
    botId: r.bot_id,
    threadId: r.thread_id ?? null,
    filename: r.filename,
    storedName: r.stored_name,
    mime: r.mime,
    size: r.size,
    createdAt: r.created_at,
  };
}

export class Store {
  db: DatabaseSync;
  dataDir: string;
  events: EventHub;

  constructor(db: DatabaseSync, dataDir: string, events: EventHub) {
    this.db = db;
    this.dataDir = dataDir;
    this.events = events;
  }

  // ── Settings ────────────────────────────────────────────────
  getSetting(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, value);
  }

  // ── Bots ────────────────────────────────────────────────────
  listBots(opts: { hidden?: boolean; archived?: boolean; deleted?: boolean } = {}): Bot[] {
    const rows = this.db.prepare(`SELECT * FROM bots ORDER BY pinned DESC, updated_at DESC`).all() as Row[];
    return rows
      .map(botFromRow)
      .filter((b) => (b.deletedAt ? opts.deleted : true))
      .filter((b) => (b.archived ? opts.archived : true))
      .filter((b) => (b.hidden ? opts.hidden : true));
  }

  getBot(id: string): Bot {
    const row = this.db.prepare(`SELECT * FROM bots WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Bot not found.");
    return botFromRow(row);
  }

  createBot(input: Partial<Bot> & { name: string }): Bot {
    const name = String(input.name ?? "").trim();
    if (!name) throw new AppError(400, "A bot needs a name.");
    if (name.length > 80) throw new AppError(400, "Use a shorter name (80 characters or less).");
    const id = randomUUID();
    const now = Date.now();
    const color =
      input.avatarColor && (AVATAR_COLORS as readonly string[]).includes(input.avatarColor)
        ? input.avatarColor
        : AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
    const soul = String(input.soul ?? "");
    this.db
      .prepare(
        `INSERT INTO bots (id, name, role, description, personality, soul, avatar_type, avatar_color, avatar_path, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        String(input.role ?? "").trim(),
        String(input.description ?? "").trim(),
        String(input.personality ?? "").trim(),
        soul,
        input.avatarType === "image" ? "image" : "initial",
        color,
        input.avatarPath ?? null,
        input.model ? String(input.model) : null,
        now,
        now,
      );
    if (soul.trim()) this.addVersion(id, soul, now);
    ensureBotWorkspace(this.dataDir, id, name);
    const bot = this.getBot(id);
    this.events.publish("bot.created", { bot });
    return bot;
  }

  updateBot(id: string, patch: Partial<Bot>): Bot {
    const bot = this.getBot(id);
    const next: Bot = {
      ...bot,
      name: patch.name !== undefined ? String(patch.name).trim() : bot.name,
      role: patch.role !== undefined ? String(patch.role).trim() : bot.role,
      description: patch.description !== undefined ? String(patch.description).trim() : bot.description,
      personality: patch.personality !== undefined ? String(patch.personality) : bot.personality,
      soul: patch.soul !== undefined ? String(patch.soul) : bot.soul,
      avatarType: patch.avatarType ?? bot.avatarType,
      avatarColor:
        patch.avatarColor && (AVATAR_COLORS as readonly string[]).includes(patch.avatarColor)
          ? patch.avatarColor
          : bot.avatarColor,
      avatarPath: patch.avatarPath !== undefined ? patch.avatarPath : bot.avatarPath,
      model: patch.model !== undefined ? (patch.model ? String(patch.model) : null) : bot.model,
      pinned: patch.pinned ?? bot.pinned,
      unread: patch.unread ?? bot.unread,
      hidden: patch.hidden ?? bot.hidden,
      archived: patch.archived ?? bot.archived,
      isChief: patch.isChief ?? bot.isChief,
      managerBotId: patch.managerBotId !== undefined ? (patch.managerBotId ? String(patch.managerBotId) : null) : bot.managerBotId,
    };
    if (!next.name) throw new AppError(400, "A bot needs a name.");
    if (next.managerBotId) {
      if (next.managerBotId === id) throw new AppError(400, "A bot cannot report to itself.");
      this.getBot(next.managerBotId);
      // Reject reporting cycles.
      let cursor: string | null = next.managerBotId;
      const seen = new Set<string>();
      while (cursor) {
        if (cursor === id) throw new AppError(400, "That reporting line would create a cycle.");
        if (seen.has(cursor)) break;
        seen.add(cursor);
        const row = this.db.prepare(`SELECT manager_bot_id FROM bots WHERE id = ?`).get(cursor) as { manager_bot_id: string | null } | undefined;
        cursor = row?.manager_bot_id ?? null;
      }
    }
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE bots SET name=?, role=?, description=?, personality=?, soul=?, avatar_type=?, avatar_color=?, avatar_path=?, model=?, pinned=?, unread=?, hidden=?, archived=?, is_chief=?, manager_bot_id=?, updated_at=? WHERE id=?`,
      )
      .run(
        next.name,
        next.role,
        next.description,
        next.personality,
        next.soul,
        next.avatarType,
        next.avatarColor,
        next.avatarPath,
        next.model,
        next.pinned ? 1 : 0,
        next.unread ? 1 : 0,
        next.hidden ? 1 : 0,
        next.archived ? 1 : 0,
        next.isChief ? 1 : 0,
        next.managerBotId,
        now,
        id,
      );
    if (patch.soul !== undefined && patch.soul !== bot.soul) this.addVersion(id, next.soul, now);
    const updated = this.getBot(id);
    this.events.publish("bot.updated", { bot: updated });
    return updated;
  }

  private addVersion(botId: string, soul: string, createdAt: number): void {
    this.db
      .prepare(`INSERT INTO bot_versions (id, bot_id, soul, created_at) VALUES (?, ?, ?, ?)`)
      .run(randomUUID(), botId, soul, createdAt);
  }

  listVersions(botId: string): BotVersion[] {
    const rows = this.db
      .prepare(`SELECT id, bot_id, soul, created_at FROM bot_versions WHERE bot_id = ? ORDER BY created_at DESC`)
      .all(botId) as Row[];
    return rows.map((r) => ({ id: r.id, botId: r.bot_id, soul: r.soul, createdAt: r.created_at }));
  }

  botAction(id: string, action: string, body: { includeTranscripts?: boolean } = {}): { bot?: Bot; ok?: boolean; threadId?: string } {
    const bot = this.getBot(id);
    const now = Date.now();
    switch (action) {
      case "pin":
        return { bot: this.updateBot(id, { pinned: !bot.pinned }) };
      case "unread":
        return { bot: this.updateBot(id, { unread: !bot.unread }) };
      case "hide":
        return { bot: this.updateBot(id, { hidden: !bot.hidden }) };
      case "archive":
        return { bot: this.updateBot(id, { archived: !bot.archived }) };
      case "restore":
        if (bot.deletedAt) {
          this.db.prepare(`UPDATE bots SET deleted_at = NULL, updated_at = ? WHERE id = ?`).run(now, id);
        }
        return { bot: this.updateBot(id, { archived: false }) };
      case "delete": {
        this.db.prepare(`UPDATE bots SET deleted_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id);
        const updated = this.getBot(id);
        this.db.prepare(`UPDATE bots SET manager_bot_id = NULL WHERE manager_bot_id = ?`).run(id);
        this.events.publish("bot.deleted", { id, soft: true });
        return { bot: updated };
      }
      case "delete_permanent": {
        if (!bot.deletedAt) throw new AppError(400, "Delete the bot first, then remove it permanently.");
        const threads = this.db.prepare(`SELECT id FROM threads WHERE bot_id = ?`).all(id) as { id: string }[];
        for (const t of threads) this.deleteThread(t.id);
        this.db.prepare(`DELETE FROM bot_versions WHERE bot_id = ?`).run(id);
        this.db.prepare(`DELETE FROM bots WHERE id = ?`).run(id);
        this.events.publish("bot.deleted", { id, soft: false });
        return { ok: true };
      }
      case "duplicate": {
        const name = `${bot.name} copy`.slice(0, 80);
        const copy = this.createBot({
          name,
          role: bot.role,
          description: bot.description,
          personality: bot.personality,
          soul: bot.soul,
          avatarType: bot.avatarType,
          avatarColor: bot.avatarColor,
          avatarPath: bot.avatarPath,
          model: bot.model,
        });
        if (body.includeTranscripts) {
          const threads = this.db.prepare(`SELECT * FROM threads WHERE bot_id = ? AND archived = 0`).all(id) as Row[];
          for (const t of threads) this.copyThread(threadFromRow(t), copy.id);
        }
        return { bot: this.getBot(copy.id) };
      }
      default:
        throw new AppError(400, `Unknown bot action: ${action}`);
    }
  }

  private copyThread(thread: Thread, newBotId: string): Thread {
    const newThread = this.createThread(newBotId, thread.title);
    const rows = this.db.prepare(`SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC`).all(thread.id) as Row[];
    const idMap = new Map<string, string>();
    let leaf: string | null = null;
    for (const r of rows) {
      if (r.status === "queued") continue;
      const newId = randomUUID();
      idMap.set(r.id, newId);
      const parent = r.parent_id ? idMap.get(r.parent_id) ?? null : null;
      this.db
        .prepare(
          `INSERT INTO messages (id, thread_id, parent_id, role, kind, content, status, tool_name, tool_state, tool_duration_ms, tool_summary, tool_output, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(newId, newThread.id, parent, r.role, r.kind, r.content, r.tool_name, r.tool_state, r.tool_duration_ms, r.tool_summary, r.tool_output, r.created_at, r.updated_at);
      if (r.role !== "tool" && (r.kind === "text" || r.kind === "attachment")) {
        this.ftsUpsert(newId, newThread.id, newBotId, r.role, r.content, r.created_at);
      }
      leaf = newId;
    }
    if (leaf) this.db.prepare(`UPDATE threads SET active_leaf_id = ? WHERE id = ?`).run(leaf, newThread.id);
    return this.getThread(newThread.id);
  }

  // ── Threads ─────────────────────────────────────────────────
  listThreads(botId: string): Thread[] {
    this.getBot(botId);
    const rows = this.db
      .prepare(`SELECT * FROM threads WHERE bot_id = ? ORDER BY pinned DESC, updated_at DESC`)
      .all(botId) as Row[];
    return rows.map(threadFromRow);
  }

  getThread(id: string): Thread {
    const row = this.db.prepare(`SELECT * FROM threads WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Thread not found.");
    return threadFromRow(row);
  }

  createThread(botId: string, title = "New thread", roomId: string | null = null): Thread {
    const bot = this.getBot(botId);
    if (bot.deletedAt) throw new AppError(400, "Restore this bot before adding threads.");
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO threads (id, bot_id, title, room_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, botId, title.trim().slice(0, 120) || "New thread", roomId, now, now);
    const thread = this.getThread(id);
    this.events.publish("thread.created", { thread });
    return thread;
  }

  updateThread(id: string, patch: Partial<Thread>): Thread {
    const t = this.getThread(id);
    const next = {
      title: patch.title !== undefined ? (String(patch.title).trim().slice(0, 120) || t.title) : t.title,
      archived: patch.archived ?? t.archived,
      pinned: patch.pinned ?? t.pinned,
      unread: patch.unread ?? t.unread,
      modelOverride: patch.modelOverride !== undefined ? patch.modelOverride : t.modelOverride,
      folderId: patch.folderId !== undefined ? patch.folderId : t.folderId,
      projectId: patch.projectId !== undefined ? patch.projectId : t.projectId,
    };
    const now = Date.now();
    this.db
      .prepare(`UPDATE threads SET title=?, archived=?, pinned=?, unread=?, model_override=?, folder_id=?, project_id=?, updated_at=? WHERE id=?`)
      .run(next.title, next.archived ? 1 : 0, next.pinned ? 1 : 0, next.unread ? 1 : 0, next.modelOverride, next.folderId, next.projectId, now, id);
    const updated = this.getThread(id);
    this.events.publish("thread.updated", { thread: updated });
    return updated;
  }

  deleteThread(id: string): void {
    this.getThread(id);
    const atts = this.db.prepare(`SELECT * FROM attachments WHERE thread_id = ?`).all(id) as Row[];
    for (const a of atts) {
      deleteAttachmentFile(this.dataDir, attachmentFromRow(a));
    }
    this.db.prepare(`DELETE FROM attachments WHERE thread_id = ?`).run(id);
    this.db.prepare(`DELETE FROM messages WHERE thread_id = ?`).run(id);
    this.db.prepare(`DELETE FROM turn_jobs WHERE thread_id = ?`).run(id);
    this.db.prepare(`DELETE FROM messages_fts WHERE thread_id = ?`).run(id);
    this.db.prepare(`DELETE FROM threads WHERE id = ?`).run(id);
    this.events.publish("thread.deleted", { id });
  }

  // ── Messages ────────────────────────────────────────────────
  ftsUpsert(messageId: string, threadId: string, botId: string, role: string, content: string, createdAt: number): void {
    this.db.prepare(`DELETE FROM messages_fts WHERE message_id = ?`).run(messageId);
    if (!content.trim()) return;
    this.db
      .prepare(`INSERT INTO messages_fts (content, message_id, thread_id, bot_id, role, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(content, messageId, threadId, botId, role, createdAt);
  }

  ftsDelete(messageId: string): void {
    this.db.prepare(`DELETE FROM messages_fts WHERE message_id = ?`).run(messageId);
  }

  getMessageRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Message not found.");
    return row;
  }

  insertMessage(input: {
    id?: string;
    threadId: string;
    parentId: string | null;
    role: string;
    kind?: string;
    content?: string;
    status?: string;
    toolName?: string | null;
    toolState?: string | null;
  }): Row {
    const id = input.id ?? randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO messages (id, thread_id, parent_id, role, kind, content, status, tool_name, tool_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.parentId,
        input.role,
        input.kind ?? "text",
        input.content ?? "",
        input.status ?? "complete",
        input.toolName ?? null,
        input.toolState ?? null,
        now,
        now,
      );
    return this.getMessageRow(id);
  }

  toMessage(row: Row): Message {
    const ts = this.db.prepare(`SELECT * FROM threads WHERE id = ?`).get(row.thread_id) as Row;
    const botId = (this.db.prepare(`SELECT bot_id FROM threads WHERE id = ?`).get(row.thread_id) as { bot_id: string }).bot_id;
    const siblings = this.db
      .prepare(`SELECT id FROM messages WHERE thread_id = ? AND parent_id IS ? AND status != 'queued' ORDER BY created_at ASC`)
      .all(row.thread_id, row.parent_id ?? null) as { id: string }[];
    const reactions = this.db
      .prepare(`SELECT emoji, COUNT(*) AS count FROM message_reactions WHERE message_id = ? GROUP BY emoji`)
      .all(row.id) as { emoji: string; count: number }[];
    const attachments = this.db
      .prepare(`SELECT * FROM attachments WHERE message_id = ? ORDER BY created_at ASC`)
      .all(row.id) as Row[];
    void ts;
    void botId;
    return {
      id: row.id,
      threadId: row.thread_id,
      parentId: row.parent_id ?? null,
      role: row.role,
      kind: row.kind,
      content: row.content,
      status: row.status,
      toolName: row.tool_name ?? null,
      toolState: row.tool_state ?? null,
      toolDurationMs: row.tool_duration_ms ?? null,
      toolSummary: row.tool_summary ?? null,
      toolOutput: row.tool_output ?? null,
      toolInput: row.tool_input ?? null,
      editedAt: row.edited_at ?? null,
      pinned: Boolean(row.pinned),
      reactions: reactions.map((r) => ({ emoji: r.emoji, count: r.count, mine: true })),
      attachments: attachments.map(attachmentFromRow),
      siblingIds: siblings.map((s) => s.id),
      tokenUsage: row.token_usage ? JSON.parse(row.token_usage) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getMessage(id: string): Message {
    return this.toMessage(this.getMessageRow(id));
  }

  getThreadMessages(threadId: string): { thread: Thread; messages: Message[] } {
    const thread = this.getThread(threadId);
    const path: Row[] = [];
    let cursor = thread.activeLeafId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const row = this.db.prepare(`SELECT * FROM messages WHERE id = ? AND thread_id = ?`).get(cursor, threadId) as Row | undefined;
      if (!row) break;
      path.push(row);
      cursor = row.parent_id ?? null;
    }
    path.reverse();
    const queued = this.db
      .prepare(`SELECT * FROM messages WHERE thread_id = ? AND status = 'queued' ORDER BY created_at ASC`)
      .all(threadId) as Row[];
    return {
      thread,
      messages: [...path, ...queued].map((r) => this.toMessage(r)),
    };
  }

  createUserMessage(threadId: string, content: string, attachmentIds: string[] = [], status = "complete"): Row {
    const thread = this.getThread(threadId);
    const row = this.insertMessage({
      threadId,
      parentId: thread.activeLeafId,
      role: "user",
      kind: "text",
      content,
      status,
    });
    const now = Date.now();
    this.linkAttachments(row.id, thread.botId, threadId, attachmentIds);
    if (status === "complete") {
      this.db.prepare(`UPDATE threads SET active_leaf_id = ?, unread = 0, updated_at = ? WHERE id = ?`).run(row.id, now, threadId);
      this.ftsUpsert(row.id, threadId, thread.botId, "user", content, now);
    }
    this.db.prepare(`UPDATE threads SET updated_at = ? WHERE id = ?`).run(now, threadId);
    this.events.publish("message.created", { message: this.toMessage(this.getMessageRow(row.id)) });
    return row;
  }

  linkAttachments(messageId: string, botId: string, threadId: string | null, ids: string[]): void {
    if (!ids.length) return;
    for (const id of ids) {
      const att = this.db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as Row | undefined;
      if (!att || att.bot_id !== botId) throw new AppError(400, "Attachment not found for this bot.");
      this.db.prepare(`UPDATE attachments SET message_id = ?, thread_id = COALESCE(thread_id, ?) WHERE id = ?`).run(messageId, threadId, id);
      this.db.prepare(`UPDATE messages SET kind = 'attachment' WHERE id = ?`).run(messageId);
    }
  }

  editMessage(messageId: string, content: string): Message {
    return this.branchMessage(messageId, content, true);
  }

  branchMessage(messageId: string, content?: string, edited = false): Message {
    const orig = this.getMessageRow(messageId);
    const thread = this.getThread(orig.thread_id);
    if (orig.status === "streaming" || orig.status === "queued") throw new AppError(400, "Wait for the message to finish first.");
    const now = Date.now();
    const newRow = this.insertMessage({
      threadId: orig.thread_id,
      parentId: orig.parent_id ?? null,
      role: orig.role,
      kind: orig.kind,
      content: content !== undefined ? content : orig.content,
      status: "complete",
    });
    if (edited) this.db.prepare(`UPDATE messages SET edited_at = ? WHERE id = ?`).run(now, newRow.id);
    this.ftsUpsert(newRow.id, orig.thread_id, thread.botId, orig.role, content !== undefined ? content : orig.content, now);
    this.db.prepare(`UPDATE threads SET active_leaf_id = ?, updated_at = ? WHERE id = ?`).run(newRow.id, now, orig.thread_id);
    const msg = this.getMessage(newRow.id);
    this.events.publish("message.created", { message: msg });
    this.events.publish("thread.updated", { thread: this.getThread(orig.thread_id) });
    return msg;
  }

  rewindTo(messageId: string): Thread {
    const orig = this.getMessageRow(messageId);
    const now = Date.now();
    this.db.prepare(`UPDATE threads SET active_leaf_id = ?, updated_at = ? WHERE id = ?`).run(orig.id, now, orig.thread_id);
    const thread = this.getThread(orig.thread_id);
    this.events.publish("thread.updated", { thread });
    return thread;
  }

  togglePin(messageId: string): Message {
    const row = this.getMessageRow(messageId);
    this.db.prepare(`UPDATE messages SET pinned = ?, updated_at = ? WHERE id = ?`).run(row.pinned ? 0 : 1, Date.now(), messageId);
    const msg = this.getMessage(messageId);
    this.events.publish("message.updated", { message: msg });
    return msg;
  }

  toggleReaction(messageId: string, emoji: string): Message {
    if (typeof emoji !== "string" || emoji.length === 0 || emoji.length > 16) throw new AppError(400, "Invalid reaction.");
    this.getMessageRow(messageId);
    const existing = this.db
      .prepare(`SELECT 1 AS x FROM message_reactions WHERE message_id = ? AND emoji = ?`)
      .get(messageId, emoji);
    if (existing) this.db.prepare(`DELETE FROM message_reactions WHERE message_id = ? AND emoji = ?`).run(messageId, emoji);
    else this.db.prepare(`INSERT INTO message_reactions (message_id, emoji, created_at) VALUES (?, ?, ?)`).run(messageId, emoji, Date.now());
    const msg = this.getMessage(messageId);
    this.events.publish("message.updated", { message: msg });
    return msg;
  }

  exportThreadMarkdown(threadId: string): string {
    const { thread, messages } = this.getThreadMessages(threadId);
    const bot = this.getBot(thread.botId);
    const lines: string[] = [`# ${thread.title}`, "", `Bot: ${bot.name}${bot.role ? ` (${bot.role})` : ""}`, ""];
    for (const m of messages) {
      if (m.status === "queued") continue;
      if (m.kind === "tool" || m.role === "system" || m.role === "tool") continue;
      if (!m.content.trim() && m.attachments.length === 0) continue;
      const who = m.role === "user" ? "You" : bot.name;
      lines.push(`## ${who}`);
      lines.push(redactSecrets(m.content));
      for (const a of m.attachments) lines.push(`- Attachment: ${a.filename}`);
      lines.push("");
    }
    return lines.join("\n");
  }

  // ── Search ──────────────────────────────────────────────────
  searchMessages(params: {
    q: string;
    botId?: string;
    threadId?: string;
    role?: string;
    from?: number;
    to?: number;
  }): SearchHit[] {
    const q = (params.q ?? "").trim();
    if (!q) return [];
    const ftsFilters: string[] = [];
    const likeFilters: string[] = [];
    const args: any[] = [];
    if (params.botId) {
      ftsFilters.push(`f.bot_id = ?`);
      likeFilters.push(`t.bot_id = ?`);
      args.push(params.botId);
    }
    if (params.threadId) {
      ftsFilters.push(`f.thread_id = ?`);
      likeFilters.push(`m.thread_id = ?`);
      args.push(params.threadId);
    }
    if (params.role) {
      ftsFilters.push(`f.role = ?`);
      likeFilters.push(`m.role = ?`);
      args.push(params.role);
    }
    if (params.from) {
      ftsFilters.push(`f.created_at >= ?`);
      likeFilters.push(`m.created_at >= ?`);
      args.push(params.from);
    }
    if (params.to) {
      ftsFilters.push(`f.created_at <= ?`);
      likeFilters.push(`m.created_at <= ?`);
      args.push(params.to);
    }
    const filterSql = ftsFilters.length ? ` AND ${ftsFilters.join(" AND ")}` : "";
    const likeFilterSql = likeFilters.length ? ` AND ${likeFilters.join(" AND ")}` : "";
    const tokens = q
      .split(/\s+/)
      .map((t) => t.replace(/["'()*:^]/g, ""))
      .filter(Boolean);
    let rows: Row[] = [];
    if (tokens.length) {
      const match = tokens.map((t) => `"${t}"*`).join(" ");
      try {
        rows = this.db
          .prepare(
            `SELECT f.message_id, f.thread_id, f.bot_id, f.role, f.created_at,
                    snippet(messages_fts, 0, '<mark>', '</mark>', '…', 24) AS snippet
             FROM messages_fts f WHERE messages_fts MATCH ?${filterSql} ORDER BY f.created_at DESC LIMIT 60`,
          )
          .all(match, ...args) as Row[];
      } catch {
        rows = [];
      }
    }
    if (rows.length === 0 && q.length >= 2) {
      rows = this.db
        .prepare(
          `SELECT m.id AS message_id, m.thread_id, t.bot_id, m.role, m.created_at,
                  substr(m.content, 1, 220) AS snippet
           FROM messages m JOIN threads t ON t.id = m.thread_id
           WHERE m.content LIKE ? ESCAPE '\\' AND m.status = 'complete'${likeFilterSql} ORDER BY m.created_at DESC LIMIT 60`,
        )
        .all(`%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`, ...args) as Row[];
    }
    return rows.map((r) => {
      let threadTitle = "";
      let botName = "";
      try {
        const t = this.getThread(r.thread_id);
        threadTitle = t.title;
        botName = this.getBot(t.botId).name;
      } catch {
        // orphaned
      }
      let snippet = String(r.snippet ?? "");
      if (!snippet.includes("<mark>")) {
        const idx = snippet.toLowerCase().indexOf(q.toLowerCase());
        if (idx >= 0) {
          snippet = `${snippet.slice(0, idx)}<mark>${snippet.slice(idx, idx + q.length)}</mark>${snippet.slice(idx + q.length)}`;
        }
      }
      return {
        messageId: r.message_id,
        threadId: r.thread_id,
        threadTitle,
        botId: r.bot_id,
        botName,
        role: r.role,
        snippet,
        createdAt: r.created_at,
      };
    });
  }

  // ── Shares ──────────────────────────────────────────────────
  createShare(threadId: string, expiresInHours = 24): ShareSnapshot {
    const { thread, messages } = this.getThreadMessages(threadId);
    const bot = this.getBot(thread.botId);
    const token = randomBytes(24).toString("base64url");
    const id = randomUUID();
    const now = Date.now();
    const expiresAt = now + Math.max(1, Math.min(24 * 30, Number(expiresInHours) || 24)) * 3600_000;
    const snapshot: ShareSnapshot = {
      id,
      threadTitle: thread.title,
      botName: bot.name,
      messages: messages
        .filter((m) => m.status === "complete")
        .filter((m) => (m.role === "user" || m.role === "assistant") && (m.kind === "text" || m.kind === "attachment"))
        .filter((m) => m.content.trim().length > 0)
        .map((m) => ({ role: m.role, content: redactSecrets(m.content), createdAt: m.createdAt })),
      createdAt: now,
      expiresAt,
    };
    this.db
      .prepare(`INSERT INTO shares (id, token_hash, thread_id, snapshot, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, createHash("sha256").update(token).digest("hex"), threadId, JSON.stringify(snapshot), expiresAt, now);
    return { ...snapshot, token };
  }

  getShareByToken(token: string): ShareSnapshot | null {
    const row = this.db
      .prepare(`SELECT snapshot, expires_at, revoked FROM shares WHERE token_hash = ?`)
      .get(createHash("sha256").update(token).digest("hex")) as Row | undefined;
    if (!row || row.revoked || row.expires_at < Date.now()) return null;
    return JSON.parse(row.snapshot) as ShareSnapshot;
  }

  revokeShare(id: string): void {
    const res = this.db.prepare(`UPDATE shares SET revoked = 1 WHERE id = ?`).run(id);
    if (res.changes === 0) throw new AppError(404, "Share link not found.");
  }

  listSharesForThread(threadId: string): { id: string; createdAt: number; expiresAt: number; revoked: boolean }[] {
    const rows = this.db
      .prepare(`SELECT id, created_at, expires_at, revoked FROM shares WHERE thread_id = ? ORDER BY created_at DESC`)
      .all(threadId) as Row[];
    return rows.map((r) => ({ id: r.id, createdAt: r.created_at, expiresAt: r.expires_at, revoked: Boolean(r.revoked) }));
  }
}
