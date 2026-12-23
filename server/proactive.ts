import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import { validateTimezone } from "./automation.ts";
import type { AuditLogService } from "./audit.ts";
import type { RunReceiptService } from "./receipts.ts";

type Row = Record<string, any>;

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** UTC offset (ms) of a timezone at a given instant. */
export function tzOffsetMs(timezone: string, ts: number): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ts));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    return asUtc - Math.floor(ts / 1000) * 1000;
  } catch {
    return 0;
  }
}

export function dayKey(timezone: string, ts: number): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

export function localTime(timezone: string, ts: number): string {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 16);
  }
}

export function dayStartMs(timezone: string, ts: number): number {
  const key = dayKey(timezone, ts);
  const approx = Date.parse(`${key}T00:00:00Z`);
  return approx - tzOffsetMs(timezone, ts);
}

function minuteOfDay(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function inQuietHours(timezone: string, quietStart: string, quietEnd: string, ts: number): boolean {
  if (!quietStart || !quietEnd || !TIME_RE.test(quietStart) || !TIME_RE.test(quietEnd)) return false;
  const nowMin = minuteOfDay(localTime(timezone, ts));
  const start = minuteOfDay(quietStart);
  const end = minuteOfDay(quietEnd);
  if (start === end) return false;
  return start < end ? nowMin >= start && nowMin < end : nowMin >= start || nowMin < end;
}

interface ProactiveDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: { enqueueUserMessage(opts: { threadId: string; content: string; mode?: string }): unknown };
  pauseCheck: (botId: string) => { paused: boolean; reason: string };
  audit: AuditLogService | null;
  receipts: RunReceiptService | null;
}

/**
 * Proactive rules (opt-in routine checks with guardrails) and follow-ups
 * created by agents (`schedule_follow_up`) or by the owner.
 */
export class ProactiveService {
  db: DatabaseSync;
  private store: Store;
  private events: EventHub;
  private runtime: ProactiveDeps["runtime"];
  private pauseCheck: ProactiveDeps["pauseCheck"];
  private audit: AuditLogService | null;
  private receipts: RunReceiptService | null;

  constructor(deps: ProactiveDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.runtime = deps.runtime;
    this.pauseCheck = deps.pauseCheck;
    this.audit = deps.audit;
    this.receipts = deps.receipts;
  }

  // ── Proactive rules ──────────────────────────────────────────
  private botExists(botId: string): Row {
    const bot = this.db.prepare(`SELECT id, name, archived, deleted_at FROM bots WHERE id = ?`).get(botId) as Row | undefined;
    if (!bot) throw new AppError(404, "Bot not found.");
    if (bot.archived || bot.deleted_at) throw new AppError(400, "This bot is archived or deleted.");
    return bot;
  }

  ruleView(r: Row): Record<string, any> {
    return {
      id: r.id,
      botId: r.bot_id,
      name: r.name,
      prompt: r.prompt,
      enabled: Boolean(r.enabled),
      intervalMinutes: Number(r.interval_minutes) || 60,
      timezone: r.timezone || "UTC",
      quietStart: r.quiet_start || "",
      quietEnd: r.quiet_end || "",
      quietHours: Boolean(r.quiet_start && r.quiet_end),
      maxActionsPerDay: Number(r.max_actions_per_day) || 6,
      budgetUsdPerDay: r.budget_usd_per_day === null || r.budget_usd_per_day === undefined ? null : Number(r.budget_usd_per_day),
      nextRunAt: r.next_run_at ?? null,
      lastRunAt: r.last_run_at ?? null,
      actionsToday: r.actions_day === dayKey(r.timezone || "UTC", Date.now()) ? Number(r.actions_today) || 0 : 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listRules(botId?: string): Record<string, any>[] {
    const rows = (botId
      ? this.db.prepare(`SELECT * FROM proactive_rules WHERE bot_id = ? ORDER BY created_at ASC`).all(botId)
      : this.db.prepare(`SELECT * FROM proactive_rules ORDER BY created_at ASC`).all()) as Row[];
    return rows.map((r) => this.ruleView(r));
  }

  getRule(id: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM proactive_rules WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proactive rule not found.");
    return this.ruleView(row);
  }

  createRule(input: Record<string, any>): Record<string, any> {
    const botId = String(input.botId ?? "").trim();
    if (!botId) throw new AppError(400, "botId is required.");
    this.botExists(botId);
    const name = String(input.name ?? "").trim().slice(0, 120);
    if (!name) throw new AppError(400, "A proactive rule needs a name.");
    const prompt = String(input.prompt ?? "").trim().slice(0, 4000);
    if (!prompt) throw new AppError(400, "A proactive rule needs a prompt.");
    const interval = Number(input.intervalMinutes ?? 60);
    if (!Number.isFinite(interval) || interval < 5 || interval > 10080) throw new AppError(400, "Interval must be between 5 and 10080 minutes.");
    const timezone = validateTimezone(String(input.timezone ?? "UTC"));
    const quietStart = String(input.quietStart ?? "").trim();
    const quietEnd = String(input.quietEnd ?? "").trim();
    if ((quietStart && !TIME_RE.test(quietStart)) || (quietEnd && !TIME_RE.test(quietEnd))) throw new AppError(400, "Quiet hours must use HH:MM (24h).");
    if (Boolean(quietStart) !== Boolean(quietEnd)) throw new AppError(400, "Set both quiet start and quiet end, or leave both empty.");
    const maxActionsRaw = input.maxActionsPerDay ?? 6;
    const maxActions = Number(maxActionsRaw);
    if (!Number.isFinite(maxActions) || maxActions < 1 || maxActions > 100) throw new AppError(400, "Max actions per day must be between 1 and 100.");
    let budget: number | null = null;
    if (input.budgetUsdPerDay !== undefined && input.budgetUsdPerDay !== null && input.budgetUsdPerDay !== "") {
      budget = Number(input.budgetUsdPerDay);
      if (!Number.isFinite(budget) || budget < 0) throw new AppError(400, "Budget cap must be a positive number.");
    }
    const now = Date.now();
    const id = randomUUID();
    const enabled = input.enabled === false ? 0 : 1;
    this.db
      .prepare(
        `INSERT INTO proactive_rules (id, bot_id, name, prompt, enabled, interval_minutes, timezone, quiet_start, quiet_end, max_actions_per_day, budget_usd_per_day, next_run_at, actions_day, actions_today, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, ?)`,
      )
      .run(id, botId, name, prompt, enabled, Math.floor(interval), timezone, quietStart, quietEnd, Math.floor(maxActions), budget, enabled ? now + Math.floor(interval) * 60_000 : null, now, now);
    this.audit?.record({ action: "proactive_rule.created", targetType: "proactive_rule", targetId: id, summary: `Proactive rule “${name}” created for bot ${botId}.`, after: { name, intervalMinutes: interval, timezone, quietStart, quietEnd, maxActionsPerDay: maxActions, budgetUsdPerDay: budget, enabled: Boolean(enabled) } });
    this.events.publish("proactive.updated", { ruleId: id, action: "created" });
    return this.getRule(id);
  }

  updateRule(id: string, patch: Record<string, any>): Record<string, any> {
    const cur = this.db.prepare(`SELECT * FROM proactive_rules WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw new AppError(404, "Proactive rule not found.");
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 120) : cur.name;
    if (!name) throw new AppError(400, "A proactive rule needs a name.");
    const prompt = patch.prompt !== undefined ? String(patch.prompt).trim().slice(0, 4000) : cur.prompt;
    if (!prompt) throw new AppError(400, "A proactive rule needs a prompt.");
    const interval = patch.intervalMinutes !== undefined ? Number(patch.intervalMinutes) : cur.interval_minutes;
    if (!Number.isFinite(interval) || interval < 5 || interval > 10080) throw new AppError(400, "Interval must be between 5 and 10080 minutes.");
    const timezone = patch.timezone !== undefined ? validateTimezone(String(patch.timezone)) : cur.timezone;
    const quietStart = patch.quietStart !== undefined ? String(patch.quietStart ?? "").trim() : cur.quiet_start;
    const quietEnd = patch.quietEnd !== undefined ? String(patch.quietEnd ?? "").trim() : cur.quiet_end;
    if ((quietStart && !TIME_RE.test(quietStart)) || (quietEnd && !TIME_RE.test(quietEnd))) throw new AppError(400, "Quiet hours must use HH:MM (24h).");
    if (Boolean(quietStart) !== Boolean(quietEnd)) throw new AppError(400, "Set both quiet start and quiet end, or leave both empty.");
    const maxActions = patch.maxActionsPerDay !== undefined ? Number(patch.maxActionsPerDay) : cur.max_actions_per_day;
    if (!Number.isFinite(maxActions) || maxActions < 1 || maxActions > 100) throw new AppError(400, "Max actions per day must be between 1 and 100.");
    let budget: number | null = cur.budget_usd_per_day === null || cur.budget_usd_per_day === undefined ? null : Number(cur.budget_usd_per_day);
    if (patch.budgetUsdPerDay !== undefined) {
      if (patch.budgetUsdPerDay === null || patch.budgetUsdPerDay === "") budget = null;
      else {
        budget = Number(patch.budgetUsdPerDay);
        if (!Number.isFinite(budget) || budget < 0) throw new AppError(400, "Budget cap must be a positive number.");
      }
    }
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled;
    const now = Date.now();
    let nextRunAt: number | null = cur.next_run_at;
    if (enabled && !cur.enabled) nextRunAt = now + Math.floor(interval) * 60_000;
    if (!enabled) nextRunAt = null;
    this.db
      .prepare(
        `UPDATE proactive_rules SET name = ?, prompt = ?, enabled = ?, interval_minutes = ?, timezone = ?, quiet_start = ?, quiet_end = ?, max_actions_per_day = ?, budget_usd_per_day = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(name, prompt, enabled, Math.floor(interval), timezone, quietStart, quietEnd, Math.floor(maxActions), budget, nextRunAt, now, id);
    this.audit?.record({ action: "proactive_rule.updated", targetType: "proactive_rule", targetId: id, summary: `Proactive rule “${name}” updated.`, before: { enabled: Boolean(cur.enabled), intervalMinutes: cur.interval_minutes, quietStart: cur.quiet_start, quietEnd: cur.quiet_end, maxActionsPerDay: cur.max_actions_per_day }, after: { enabled: Boolean(enabled), intervalMinutes: Math.floor(interval), quietStart, quietEnd, maxActionsPerDay: Math.floor(maxActions), budgetUsdPerDay: budget } });
    this.events.publish("proactive.updated", { ruleId: id, action: "updated" });
    return this.getRule(id);
  }

  removeRule(id: string): void {
    const cur = this.db.prepare(`SELECT * FROM proactive_rules WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw new AppError(404, "Proactive rule not found.");
    this.db.prepare(`DELETE FROM proactive_rules WHERE id = ?`).run(id);
    this.audit?.record({ action: "proactive_rule.deleted", targetType: "proactive_rule", targetId: id, summary: `Proactive rule “${cur.name}” deleted.`, before: { name: cur.name, botId: cur.bot_id } });
    this.events.publish("proactive.updated", { ruleId: id, action: "deleted" });
  }

  private triggerEvent(triggerType: string, triggerId: string, action: string, summary: string, data: Record<string, unknown>): void {
    try {
      this.db.prepare(`INSERT INTO trigger_events (id, trigger_type, trigger_id, action, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), triggerType, triggerId, action, summary, JSON.stringify(data), Date.now());
    } catch {
      // trigger log is best effort
    }
  }

  private advance(rule: Row, now: number, extra?: Record<string, unknown>): void {
    const interval = Math.max(5, Number(rule.interval_minutes) || 60);
    this.db.prepare(`UPDATE proactive_rules SET next_run_at = ?, updated_at = ? WHERE id = ?`).run(now + interval * 60_000, now, rule.id);
    if (extra) {
      const keys = Object.keys(extra);
      this.db.prepare(`UPDATE proactive_rules SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => extra[k] as any), rule.id);
    }
  }

  /** Run one scheduler pass for proactive rules and due follow-ups. */
  tick(now = Date.now()): { fired: number; skipped: number; followUps: number } {
    let fired = 0;
    let skipped = 0;
    const rules = this.db.prepare(`SELECT * FROM proactive_rules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 20`).all(now) as Row[];
    for (const rule of rules) {
      const timezone = rule.timezone || "UTC";
      const day = dayKey(timezone, now);
      const todayCount = rule.actions_day === day ? Number(rule.actions_today) || 0 : 0;
      let action = "fired";
      let reason = "";
      let nextAt: number | null = now + Math.max(5, Number(rule.interval_minutes) || 60) * 60_000;
      const bot = this.db.prepare(`SELECT id, name, archived, deleted_at FROM bots WHERE id = ?`).get(rule.bot_id) as Row | undefined;
      if (!bot || bot.archived || bot.deleted_at) {
        action = "skipped";
        reason = "The bot is archived, deleted or missing.";
        this.db.prepare(`UPDATE proactive_rules SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?`).run(now, rule.id);
        nextAt = null;
      } else {
        const paused = this.pauseCheck(rule.bot_id);
        if (paused.paused) {
          action = "skipped";
          reason = `Paused: ${paused.reason}`;
        } else if (inQuietHours(timezone, rule.quiet_start, rule.quiet_end, now)) {
          action = "skipped";
          reason = "Quiet hours.";
        } else if (todayCount >= (Number(rule.max_actions_per_day) || 6)) {
          action = "skipped";
          reason = "Daily action cap reached.";
          nextAt = dayStartMs(timezone, now) + 86_400_000;
        } else if (rule.budget_usd_per_day !== null && rule.budget_usd_per_day !== undefined) {
          const start = dayStartMs(timezone, now);
          const spent = Number((this.db.prepare(`SELECT COALESCE(SUM(cost_usd),0) AS c FROM run_receipts WHERE bot_id = ? AND started_at >= ?`).get(rule.bot_id, start) as Row).c);
          if (spent >= Number(rule.budget_usd_per_day)) {
            action = "skipped";
            reason = `Daily budget cap reached ($${spent.toFixed(4)} of $${Number(rule.budget_usd_per_day).toFixed(4)}).`;
            nextAt = start + 86_400_000;
          }
        }
      }
      if (action === "fired") {
        try {
          const title = `Proactive: ${String(rule.name).slice(0, 80)}`;
          const thread = this.store.createThread(rule.bot_id, title);
          this.receipts?.tagThread(thread.id, { triggerType: "proactive", triggerId: rule.id, triggerName: rule.name, snapshot: { lane: "background" } });
          this.db
            .prepare(`UPDATE proactive_rules SET next_run_at = ?, last_run_at = ?, actions_day = ?, actions_today = ?, updated_at = ? WHERE id = ?`)
            .run(nextAt, now, day, todayCount + 1, now, rule.id);
          this.runtime.enqueueUserMessage({
            threadId: thread.id,
            content: `[Proactive check: ${rule.name}]\n\n${rule.prompt}\n\nGuardrails: do not take external actions (send email, post messages, change calendars or files outside your workspace) without the owner approving them. If nothing useful needs doing, reply briefly that no action is needed.`,
          });
          this.triggerEvent("proactive", rule.id, "fired", `Proactive rule “${rule.name}” fired`, { ruleId: rule.id, threadId: thread.id });
          fired++;
          this.events.publish("proactive.updated", { ruleId: rule.id, action: "fired", threadId: thread.id });
        } catch (err) {
          action = "skipped";
          reason = err instanceof Error ? err.message : "Could not start the proactive run.";
          this.db.prepare(`UPDATE proactive_rules SET next_run_at = ?, updated_at = ? WHERE id = ?`).run(nextAt, now, rule.id);
          this.triggerEvent("proactive", rule.id, "skipped", `Proactive rule “${rule.name}” skipped: ${reason}`, { ruleId: rule.id, reason });
          skipped++;
        }
      } else {
        this.db.prepare(`UPDATE proactive_rules SET next_run_at = ?, updated_at = ? WHERE id = ?`).run(nextAt, now, rule.id);
        this.triggerEvent("proactive", rule.id, "skipped", `Proactive rule “${rule.name}” skipped: ${reason}`, { ruleId: rule.id, reason });
        this.events.publish("proactive.updated", { ruleId: rule.id, action: "skipped", reason });
        skipped++;
      }
    }
    const followUps = this.processFollowUps(now);
    if (fired > 0 || followUps > 0) this.events.publish("automation.updated", { area: "proactive", fired, skipped, followUps });
    return { fired, skipped, followUps };
  }

  // ── Follow-ups ───────────────────────────────────────────────
  followUpView(r: Row): Record<string, any> {
    return {
      id: r.id,
      botId: r.bot_id,
      threadId: r.thread_id ?? null,
      title: r.title,
      note: r.note ?? "",
      dueAt: r.due_at,
      status: r.status,
      createdBy: r.created_by ?? "owner",
      result: r.result ?? "",
      overdue: r.status === "pending" && Number(r.due_at) <= Date.now(),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      completedAt: r.completed_at ?? null,
    };
  }

  listFollowUps(filter: { botId?: string; status?: string; threadId?: string; limit?: number } = {}): Record<string, any>[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.botId) {
      where.push(`bot_id = ?`);
      params.push(filter.botId);
    }
    if (filter.status) {
      where.push(`status = ?`);
      params.push(filter.status);
    }
    if (filter.threadId) {
      where.push(`thread_id = ?`);
      params.push(filter.threadId);
    }
    const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), 500);
    const rows = this.db.prepare(`SELECT * FROM follow_ups ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY (CASE WHEN status = 'pending' THEN 0 ELSE 1 END), due_at ASC LIMIT ?`).all(...params, limit) as Row[];
    return rows.map((r) => this.followUpView(r));
  }

  getFollowUp(id: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM follow_ups WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Follow-up not found.");
    return this.followUpView(row);
  }

  createFollowUp(input: Record<string, any>): Record<string, any> {
    const botId = String(input.botId ?? "").trim();
    if (!botId) throw new AppError(400, "botId is required.");
    this.botExists(botId);
    let threadId: string | null = null;
    if (input.threadId) {
      const t = this.db.prepare(`SELECT id, bot_id FROM threads WHERE id = ?`).get(String(input.threadId)) as Row | undefined;
      if (!t) throw new AppError(404, "Thread not found for this follow-up.");
      if (String(t.bot_id) !== botId) throw new AppError(400, "The thread belongs to another bot.");
      threadId = String(t.id);
    }
    const title = String(input.title ?? "").trim().slice(0, 200);
    if (!title) throw new AppError(400, "A follow-up needs a title.");
    const note = String(input.note ?? "").trim().slice(0, 2000);
    const dueAt = Number(input.dueAt);
    if (!Number.isFinite(dueAt) || dueAt <= 0) throw new AppError(400, "dueAt must be a valid date and time.");
    const createdBy = String(input.createdBy ?? "owner");
    const now = Date.now();
    if (createdBy === "agent") {
      const maxDaysRaw = Number(this.store.getSetting("followups.max_days"));
      const maxDays = Number.isFinite(maxDaysRaw) && maxDaysRaw > 0 ? Math.min(365, maxDaysRaw) : 90;
      if (dueAt > now + maxDays * 86_400_000) throw new AppError(400, `Follow-ups can be scheduled at most ${maxDays} days ahead.`);
      if (dueAt < now - 60_000) throw new AppError(400, "Follow-up due time must not be in the past.");
      const maxPendingRaw = Number(this.store.getSetting("followups.max_pending"));
      const maxPending = Number.isFinite(maxPendingRaw) && maxPendingRaw > 0 ? Math.min(100, Math.floor(maxPendingRaw)) : 20;
      const pending = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM follow_ups WHERE bot_id = ? AND status = 'pending' AND created_by = 'agent'`).get(botId) as Row).c);
      if (pending >= maxPending) throw new AppError(400, `This bot already has ${maxPending} pending follow-ups.`);
    }
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO follow_ups (id, bot_id, thread_id, title, note, due_at, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(id, botId, threadId, title, note, Math.floor(dueAt), createdBy.slice(0, 40), now, now);
    this.events.publish("followup.updated", { followUpId: id, action: "created" });
    return this.getFollowUp(id);
  }

  updateFollowUp(id: string, patch: Record<string, any>): Record<string, any> {
    const cur = this.db.prepare(`SELECT * FROM follow_ups WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw new AppError(404, "Follow-up not found.");
    if (cur.status !== "pending") throw new AppError(400, "Only pending follow-ups can be changed.");
    const title = patch.title !== undefined ? String(patch.title).trim().slice(0, 200) : cur.title;
    if (!title) throw new AppError(400, "A follow-up needs a title.");
    const note = patch.note !== undefined ? String(patch.note).trim().slice(0, 2000) : cur.note;
    const dueAt = patch.dueAt !== undefined ? Number(patch.dueAt) : cur.due_at;
    if (!Number.isFinite(dueAt) || dueAt <= 0) throw new AppError(400, "dueAt must be a valid date and time.");
    const now = Date.now();
    this.db.prepare(`UPDATE follow_ups SET title = ?, note = ?, due_at = ?, updated_at = ? WHERE id = ?`).run(title, note, Math.floor(dueAt), now, id);
    this.events.publish("followup.updated", { followUpId: id, action: "updated" });
    return this.getFollowUp(id);
  }

  cancelFollowUp(id: string): Record<string, any> {
    const cur = this.db.prepare(`SELECT * FROM follow_ups WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw new AppError(404, "Follow-up not found.");
    if (cur.status !== "pending") throw new AppError(400, "Only pending follow-ups can be cancelled.");
    const now = Date.now();
    this.db.prepare(`UPDATE follow_ups SET status = 'cancelled', result = ?, updated_at = ?, completed_at = ? WHERE id = ?`).run("Cancelled by the owner.", now, now, id);
    this.events.publish("followup.updated", { followUpId: id, action: "cancelled" });
    return this.getFollowUp(id);
  }

  completeFollowUp(id: string, result = ""): Record<string, any> {
    const cur = this.db.prepare(`SELECT * FROM follow_ups WHERE id = ?`).get(id) as Row | undefined;
    if (!cur) throw new AppError(404, "Follow-up not found.");
    if (cur.status !== "pending") throw new AppError(400, "Only pending follow-ups can be completed.");
    const now = Date.now();
    this.db.prepare(`UPDATE follow_ups SET status = 'done', result = ?, updated_at = ?, completed_at = ? WHERE id = ?`).run(String(result).slice(0, 1000), now, now, id);
    this.events.publish("followup.updated", { followUpId: id, action: "done" });
    return this.getFollowUp(id);
  }

  private quietForBot(botId: string, now: number): { quiet: boolean; timezone: string; reason: string } {
    const rule = this.db.prepare(`SELECT * FROM proactive_rules WHERE bot_id = ? AND enabled = 1 AND quiet_start != '' AND quiet_end != '' ORDER BY updated_at DESC LIMIT 1`).get(botId) as Row | undefined;
    if (!rule) return { quiet: false, timezone: "UTC", reason: "" };
    const timezone = rule.timezone || "UTC";
    if (inQuietHours(timezone, rule.quiet_start, rule.quiet_end, now)) return { quiet: true, timezone, reason: `Quiet hours (${rule.quiet_start}–${rule.quiet_end} ${timezone}).` };
    return { quiet: false, timezone, reason: "" };
  }

  private processFollowUps(now: number): number {
    const due = this.db.prepare(`SELECT * FROM follow_ups WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT 20`).all(now) as Row[];
    let triggered = 0;
    for (const f of due) {
      const bot = this.db.prepare(`SELECT id, name, archived, deleted_at FROM bots WHERE id = ?`).get(f.bot_id) as Row | undefined;
      if (!bot || bot.archived || bot.deleted_at) {
        this.db.prepare(`UPDATE follow_ups SET status = 'cancelled', result = ?, updated_at = ?, completed_at = ? WHERE id = ?`).run("Bot is archived, deleted or missing.", now, now, f.id);
        continue;
      }
      const paused = this.pauseCheck(f.bot_id);
      if (paused.paused) {
        // Defer while paused; a later tick delivers it after resume.
        this.triggerEvent("follow_up", f.id, "deferred", `Follow-up deferred: ${paused.reason}`, { followUpId: f.id, reason: "paused" });
        continue;
      }
      const quiet = this.quietForBot(f.bot_id, now);
      if (quiet.quiet) {
        this.triggerEvent("follow_up", f.id, "deferred", `Follow-up deferred: ${quiet.reason}`, { followUpId: f.id, reason: "quiet_hours" });
        continue;
      }
      // Caps: the bot's daily action cap, or the global follow-up cap when no rule is set.
      const rule = this.db.prepare(`SELECT * FROM proactive_rules WHERE bot_id = ? AND enabled = 1 ORDER BY updated_at DESC LIMIT 1`).get(f.bot_id) as Row | undefined;
      if (rule) {
        const timezone = rule.timezone || "UTC";
        const day = dayKey(timezone, now);
        const todayCount = rule.actions_day === day ? Number(rule.actions_today) || 0 : 0;
        if (todayCount >= (Number(rule.max_actions_per_day) || 6)) {
          this.triggerEvent("follow_up", f.id, "deferred", "Follow-up deferred: daily action cap reached.", { followUpId: f.id, reason: "cap" });
          continue;
        }
        this.db.prepare(`UPDATE proactive_rules SET actions_day = ?, actions_today = ?, updated_at = ? WHERE id = ?`).run(day, todayCount + 1, now, rule.id);
      } else {
        const capRaw = Number(this.store.getSetting("followups.max_per_day"));
        const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : 10;
        const start = dayStartMs("UTC", now);
        const firedToday = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM follow_ups WHERE bot_id = ? AND status = 'triggered' AND completed_at >= ?`).get(f.bot_id, start) as Row).c);
        if (firedToday >= cap) {
          this.triggerEvent("follow_up", f.id, "deferred", "Follow-up deferred: daily follow-up cap reached.", { followUpId: f.id, reason: "cap" });
          continue;
        }
      }
      try {
        let threadId: string | null = f.thread_id ?? null;
        if (threadId) {
          const t = this.db.prepare(`SELECT id FROM threads WHERE id = ?`).get(threadId) as Row | undefined;
          if (!t) threadId = null;
        }
        if (!threadId) {
          const thread = this.store.createThread(f.bot_id, `Follow-up: ${String(f.title).slice(0, 80)}`);
          threadId = thread.id;
        }
        this.receipts?.tagThread(threadId, { triggerType: "follow_up", triggerId: f.id, triggerName: f.title, snapshot: { lane: "routine" } });
        this.db.prepare(`UPDATE follow_ups SET status = 'triggered', thread_id = ?, result = ?, updated_at = ?, completed_at = ? WHERE id = ?`).run(threadId, `Triggered in thread ${threadId}.`, now, now, f.id);
        this.runtime.enqueueUserMessage({
          threadId,
          content: `[Follow-up due: ${f.title}]\n\n${f.note || "Check whether the earlier task is complete and report what is still open."}`,
        });
        this.triggerEvent("follow_up", f.id, "triggered", `Follow-up “${f.title}” triggered`, { followUpId: f.id, threadId });
        this.events.publish("followup.updated", { followUpId: f.id, action: "triggered", threadId });
        triggered++;
      } catch (err) {
        const reason = err instanceof Error ? err.message : "Could not trigger the follow-up.";
        this.triggerEvent("follow_up", f.id, "deferred", `Follow-up deferred: ${reason}`, { followUpId: f.id, reason });
      }
    }
    return triggered;
  }
}
