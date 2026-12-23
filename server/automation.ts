import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import { redactSecrets } from "./redact.ts";

type Row = Record<string, any>;

const MIN_INTERVAL_MINUTES = 5;
const WEEKDAY_NAMES: Record<string, number> = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
const MONTH_NAMES: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

export const SCHEDULE_KINDS = ["once", "weekdays", "interval", "cron"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export interface NormalizedSchedule {
  kind: ScheduleKind;
  runAt: number | null;
  weekdays: number[];
  time: string;
  intervalMinutes: number;
  cron: string;
  timezone: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function validateTimezone(tz: string): string {
  const value = String(tz ?? "").trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
  } catch {
    throw new AppError(400, `Unknown timezone “${value.slice(0, 60)}”. Use an IANA name such as Europe/Berlin or America/New_York.`);
  }
  return value;
}

export function zonedParts(ms: number, tz: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  return { year, month, day, hour, minute, second, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

function tzOffsetMs(utcMs: number, tz: string): number {
  const p = zonedParts(utcMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Convert a wall-clock date/time in an IANA timezone to a UTC timestamp. During a DST gap it moves forward to a valid time. */
export function wallTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): { utc: number; adjusted: boolean } {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const off = tzOffsetMs(guess, tz);
    const next = target - off;
    if (next === guess) break;
    guess = next;
  }
  const p = zonedParts(guess, tz);
  if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
    return { utc: guess, adjusted: false };
  }
  // DST gap: the wall time does not exist. Shift it forward by the size of the UTC offset change (for example 02:30 → 03:30).
  const offBefore = tzOffsetMs(guess - 6 * 3600_000, tz);
  const offAfter = tzOffsetMs(guess + 6 * 3600_000, tz);
  let delta = offAfter - offBefore;
  if (delta <= 0) delta = 3600_000;
  return { utc: target + delta - offAfter, adjusted: true };
}

function normalizeTime(raw: unknown): string {
  const text = String(raw ?? "").trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) throw new AppError(400, "Time must use 24-hour HH:MM, for example 09:30.");
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) throw new AppError(400, "Time must be between 00:00 and 23:59.");
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
}

function normalizeWeekdays(raw: unknown): number[] {
  let list: unknown[];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === "string") list = raw.split(/[\s,]+/).filter(Boolean);
  else if (typeof raw === "number") list = [raw];
  else list = [];
  const out: number[] = [];
  for (const item of list) {
    const text = String(item).trim().toLowerCase();
    let n: number;
    if (Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, text)) n = WEEKDAY_NAMES[text];
    else n = Number(text);
    if (!Number.isInteger(n) || n < 0 || n > 6) throw new AppError(400, "Weekdays must be numbers from 0 (Sunday) to 6 (Saturday).");
    if (!out.includes(n)) out.push(n);
  }
  if (!out.length) throw new AppError(400, "Choose at least one weekday.");
  return out.sort();
}

export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseCronField(raw: string, min: number, max: number, names?: Record<string, number>, isDow = false): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) throw new AppError(400, "Cron expressions cannot have empty fields.");
    const [rangePart, stepPart] = token.split("/");
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) throw new AppError(400, `Invalid cron step “${token}”.`);
      step = Number(stepPart);
    }
    const resolve = (s: string): number => {
      if (names && Object.prototype.hasOwnProperty.call(names, s)) return names[s];
      if (!/^\d+$/.test(s)) throw new AppError(400, `Invalid cron value “${s}”.`);
      return Number(s);
    };
    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) out.add(v);
      continue;
    }
    if (rangePart.includes("-")) {
      const [aRaw, bRaw] = rangePart.split("-");
      if (aRaw === undefined || bRaw === undefined) throw new AppError(400, `Invalid cron range “${token}”.`);
      const a = resolve(aRaw);
      const b = resolve(bRaw);
      if (a < min || b > max || a > b) throw new AppError(400, `Cron range “${token}” is outside ${min}-${max}.`);
      for (let v = a; v <= b; v += step) out.add(v);
      continue;
    }
    const value = resolve(rangePart);
    if (value < min || value > max) throw new AppError(400, `Cron value “${rangePart}” is outside ${min}-${max}.`);
    if (stepPart !== undefined) {
      for (let v = value; v <= max; v += step) out.add(v);
    } else out.add(isDow && value === 7 ? 0 : value);
  }
  if (isDow && out.has(7)) {
    out.delete(7);
    out.add(0);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const text = String(expr ?? "").trim().replace(/\s+/g, " ");
  const fields = text.split(" ");
  if (fields.length !== 5) throw new AppError(400, "Cron expressions need 5 fields: minute hour day-of-month month day-of-week.");
  const [mi, hr, dom, mon, dow] = fields;
  return {
    minutes: parseCronField(mi, 0, 59),
    hours: parseCronField(hr, 0, 23),
    doms: parseCronField(dom, 1, 31),
    months: parseCronField(mon, 1, 12, MONTH_NAMES),
    dows: parseCronField(dow, 0, 7, WEEKDAY_NAMES, true),
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  };
}

/** Next matching minute strictly after afterMs, tested in the schedule timezone. */
export function nextCronRun(expr: string, tzRaw: string, afterMs: number): number {
  const tz = validateTimezone(tzRaw);
  const spec = parseCron(expr);
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = start + 400 * 24 * 60 * 60_000;
  for (let ms = start; ms <= limit; ms += 60_000) {
    const p = zonedParts(ms, tz);
    if (!spec.months.has(p.month)) continue;
    if (!spec.hours.has(p.hour)) continue;
    if (!spec.minutes.has(p.minute)) continue;
    const domOk = spec.doms.has(p.day);
    const dowOk = spec.dows.has(p.weekday);
    const dayOk = spec.domRestricted && spec.dowRestricted ? domOk || dowOk : spec.domRestricted ? domOk : spec.dowRestricted ? dowOk : true;
    if (!dayOk) continue;
    return ms;
  }
  throw new AppError(400, "This cron expression has no run time in the next 400 days.");
}

export function nextWeekdayRun(afterMs: number, weekdays: number[], time: string, tzRaw: string): { utc: number; adjusted: boolean } | null {
  const tz = validateTimezone(tzRaw);
  const [h, mi] = normalizeTime(time).split(":").map(Number);
  const p = zonedParts(afterMs, tz);
  const baseDay = Date.UTC(p.year, p.month - 1, p.day);
  for (let add = 0; add <= 8; add++) {
    const d = new Date(baseDay + add * 86_400_000);
    if (!weekdays.includes(d.getUTCDay())) continue;
    const cand = wallTimeToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, mi, tz);
    if (cand.utc > afterMs) return cand;
  }
  return null;
}

/** Accept both the new structured schedule fields and legacy text schedules imported from team files. */
export function normalizeScheduleInput(input: Record<string, unknown>): NormalizedSchedule {
  const timezone = validateTimezone(String(input.timezone ?? "UTC"));
  let kindRaw = String(input.kind ?? "").trim().toLowerCase();
  let legacySchedule = "";
  if (!kindRaw && typeof input.schedule === "string" && input.schedule.trim()) {
    legacySchedule = input.schedule.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(legacySchedule) || /^\d{10,13}$/.test(legacySchedule)) kindRaw = "once";
    else if (legacySchedule.split(/\s+/).length === 5) kindRaw = "cron";
    else if (/^\d{1,2}:\d{2}$/.test(legacySchedule)) kindRaw = "weekdays";
    else kindRaw = "cron";
  }
  if (!kindRaw) {
    if (input.cron) kindRaw = "cron";
    else if (Array.isArray(input.weekdays)) kindRaw = "weekdays";
    else if (input.runAt !== undefined && input.runAt !== null && input.runAt !== "") kindRaw = "once";
    else if (input.intervalMinutes !== undefined) kindRaw = "interval";
  }
  const kind = kindRaw as ScheduleKind;
  if (!SCHEDULE_KINDS.includes(kind)) throw new AppError(400, "Schedule kind must be once, weekdays, interval or cron.");

  if (kind === "once") {
    const raw = input.runAt ?? legacySchedule ?? input.schedule;
    let runAt: number | null = null;
    if (typeof raw === "number") runAt = raw < 1e12 ? raw * 1000 : raw;
    else if (typeof raw === "string" && raw.trim()) {
      const t = raw.trim();
      if (/^\d{10,13}$/.test(t)) runAt = t.length === 10 ? Number(t) * 1000 : Number(t);
      else runAt = Date.parse(t);
    }
    if (runAt === null || !Number.isFinite(runAt)) throw new AppError(400, "A one-time routine needs a valid runAt date and time.");
    return { kind, runAt: Math.floor(runAt), weekdays: [], time: "", intervalMinutes: 0, cron: "", timezone };
  }
  if (kind === "weekdays") {
    const weekdays = normalizeWeekdays(input.weekdays);
    const time = normalizeTime(input.time ?? input.at ?? legacySchedule ?? (/^\d{1,2}:\d{2}$/.test(String(input.schedule ?? "")) ? input.schedule : "09:00"));
    return { kind, runAt: null, weekdays, time, intervalMinutes: 0, cron: "", timezone };
  }
  if (kind === "interval") {
    const n = Number(input.intervalMinutes ?? 60);
    if (!Number.isFinite(n) || n < MIN_INTERVAL_MINUTES || n > 43_200) throw new AppError(400, `Interval must be between ${MIN_INTERVAL_MINUTES} and 43200 minutes.`);
    return { kind, runAt: null, weekdays: [], time: "", intervalMinutes: Math.floor(n), cron: "", timezone };
  }
  const cron = String(input.cron ?? legacySchedule ?? input.schedule ?? "").trim();
  parseCron(cron);
  return { kind: "cron", runAt: null, weekdays: [], time: "", intervalMinutes: 0, cron, timezone };
}

/** Next occurrence strictly after afterMs. For interval schedules, anchor keeps the cadence stable. */
export function computeNextRun(s: NormalizedSchedule, afterMs: number, anchorMs?: number | null): { next: number | null; dstAdjusted: boolean } {
  if (s.kind === "once") {
    if (s.runAt === null) return { next: null, dstAdjusted: false };
    return { next: s.runAt > afterMs ? s.runAt : null, dstAdjusted: false };
  }
  if (s.kind === "weekdays") {
    const r = nextWeekdayRun(afterMs, s.weekdays, s.time, s.timezone);
    return r ? { next: r.utc, dstAdjusted: r.adjusted } : { next: null, dstAdjusted: false };
  }
  if (s.kind === "interval") {
    const step = s.intervalMinutes * 60_000;
    if (anchorMs && anchorMs > 0) {
      const k = Math.floor((afterMs - anchorMs) / step) + 1;
      return { next: anchorMs + Math.max(1, k) * step, dstAdjusted: false };
    }
    return { next: afterMs + step, dstAdjusted: false };
  }
  return { next: nextCronRun(s.cron, s.timezone, afterMs), dstAdjusted: false };
}

export interface PauseCallback {
  stopBot?: (botId: string) => void;
}

export class PauseService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  constructor(deps: { db: DatabaseSync; store: Store; events: EventHub; audit?: (type: string, summary: string, data: Record<string, unknown>) => void }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
  }
  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    try {
      this.db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
    } catch {
      // audit failure must not break pause
    }
  }
  private raw(scope: string, scopeId: string): Row | undefined {
    return this.db.prepare(`SELECT * FROM pause_states WHERE scope = ? AND scope_id = ?`).get(scope, scopeId) as Row | undefined;
  }
  private isPaused(scope: string, scopeId: string): Row | null {
    const row = this.raw(scope, scopeId);
    return row && Number(row.paused) === 1 ? row : null;
  }
  effective(botId: string): { paused: boolean; scope: "all" | "department" | "bot" | null; scopeId: string; reason: string } {
    try {
      const lifecycle = this.db.prepare(`SELECT state, reason FROM agent_state WHERE bot_id = ?`).get(botId) as Row | undefined;
      if (lifecycle && ["paused", "suspended", "offboarding", "retired", "archived"].includes(String(lifecycle.state))) {
        return { paused: true, scope: "bot", scopeId: botId, reason: lifecycle.reason || `Agent state is ${lifecycle.state}.` };
      }
    } catch {
      // agent_state table may not exist during early migration
    }
    const all = this.isPaused("all", "");
    if (all) return { paused: true, scope: "all", scopeId: "", reason: all.reason || "All bots are paused by the owner." };
    const depts = this.db.prepare(`SELECT department_id FROM department_members WHERE bot_id = ?`).all(botId) as { department_id: string }[];
    for (const d of depts) {
      const row = this.isPaused("department", d.department_id);
      if (row) {
        const dept = this.db.prepare(`SELECT name FROM departments WHERE id = ?`).get(d.department_id) as { name: string } | undefined;
        return { paused: true, scope: "department", scopeId: d.department_id, reason: row.reason || `Department ${dept?.name ?? ""} is paused.` };
      }
    }
    const bot = this.isPaused("bot", botId);
    if (bot) {
      const b = this.db.prepare(`SELECT name FROM bots WHERE id = ?`).get(botId) as { name: string } | undefined;
      return { paused: true, scope: "bot", scopeId: botId, reason: bot.reason || `${b?.name ?? "This bot"} is paused.` };
    }
    return { paused: false, scope: null, scopeId: "", reason: "" };
  }
  states(): Record<string, unknown> {
    const rows = (this.db.prepare(`SELECT * FROM pause_states ORDER BY paused_at DESC`).all() as Row[]).map((r) => ({
      id: r.id,
      scope: r.scope,
      scopeId: r.scope_id ?? "",
      paused: Number(r.paused) === 1,
      reason: r.reason ?? "",
      pausedBy: r.paused_by ?? "owner",
      pausedAt: r.paused_at,
      resumedAt: r.resumed_at ?? null,
    }));
    const all = this.isPaused("all", "");
    const bots = this.store.listBots({}).map((b) => {
      const e = this.effective(b.id);
      return { botId: b.id, name: b.name, paused: e.paused, scope: e.scope, scopeId: e.scopeId, reason: e.reason };
    });
    const departments = (this.db.prepare(`SELECT id, name FROM departments`).all() as Row[]).map((d) => {
      const row = this.isPaused("department", d.id);
      return { departmentId: d.id, name: d.name, paused: Boolean(row) || Boolean(all), directPaused: Boolean(row), reason: all ? "All bots are paused." : row?.reason ?? "" };
    });
    return {
      states: rows,
      effective: {
        allPaused: Boolean(all),
        allReason: all?.reason ?? "",
        bots,
        departments,
      },
    };
  }
  set(input: { scope?: string; id?: string | null; paused?: boolean; reason?: string; stopRunning?: boolean }, cb?: PauseCallback): Record<string, unknown> {
    const scopeRaw = String(input.scope ?? "bot").toLowerCase();
    const scope = scopeRaw === "workspace" || scopeRaw === "all" ? "all" : scopeRaw;
    if (!["all", "bot", "department"].includes(scope)) throw new AppError(400, "Pause scope must be bot, department or all.");
    const id = scope === "all" ? "" : String(input.id ?? "").trim();
    if (scope !== "all" && !id) throw new AppError(400, `A ${scope} pause needs an id.`);
    let affectedBots: string[] = [];
    if (scope === "bot") {
      this.store.getBot(id);
      affectedBots = [id];
    } else if (scope === "department") {
      if (!this.db.prepare(`SELECT 1 AS x FROM departments WHERE id = ?`).get(id)) throw new AppError(404, "Department not found.");
      affectedBots = (this.db.prepare(`SELECT bot_id FROM department_members WHERE department_id = ?`).all(id) as { bot_id: string }[]).map((r) => r.bot_id);
    } else {
      affectedBots = this.store.listBots({}).map((b) => b.id);
    }
    const pause = input.paused !== false;
    const reason = String(input.reason ?? "").trim().slice(0, 300);
    const now = Date.now();
    const existing = this.raw(scope, id);
    if (existing) {
      this.db
        .prepare(`UPDATE pause_states SET paused = ?, reason = ?, paused_by = 'owner', paused_at = ?, resumed_at = ? WHERE id = ?`)
        .run(pause ? 1 : 0, pause ? reason : "", pause ? now : existing.paused_at, pause ? null : now, existing.id);
    } else {
      this.db
        .prepare(`INSERT INTO pause_states (id, scope, scope_id, paused, reason, paused_by, paused_at, resumed_at) VALUES (?, ?, ?, ?, ?, 'owner', ?, ?)`)
        .run(randomUUID(), scope, id, pause ? 1 : 0, pause ? reason : "", now, pause ? null : now);
    }
    let stopped = 0;
    if (pause && input.stopRunning !== false && cb?.stopBot) {
      for (const botId of affectedBots) {
        try {
          cb.stopBot(botId);
          stopped++;
        } catch {
          // ignore stopping errors
        }
      }
    }
    this.audit("pause.changed", pause ? `Paused ${scope}${id ? ` (${id})` : ""}.` : `Resumed ${scope}${id ? ` (${id})` : ""}.`, { scope, scopeId: id, paused: pause, stopped });
    this.db
      .prepare(`INSERT INTO trigger_events (id, trigger_type, trigger_id, action, summary, data, created_at) VALUES (?, 'pause', ?, ?, ?, ?, ?)`)
      .run(randomUUID(), id || scope, pause ? "paused" : "resumed", pause ? `${scope} paused` : `${scope} resumed`, JSON.stringify({ scope, scopeId: id, reason }), now);
    this.events.publish("pause.updated", { scope, scopeId: id, paused: pause });
    return this.states();
  }
}

export function routineView(r: Row): Record<string, any> {
  const kind = (SCHEDULE_KINDS.includes(r.kind) ? r.kind : "cron") as ScheduleKind;
  let weekdays: number[] = [];
  try {
    const parsed = JSON.parse(r.weekdays ?? "[]");
    if (Array.isArray(parsed)) weekdays = parsed.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  } catch {
    weekdays = [];
  }
  const timezone = r.timezone || "UTC";
  const schedule: NormalizedSchedule = {
    kind,
    runAt: r.run_at ?? null,
    weekdays,
    time: kind === "weekdays" ? (/^\d{2}:\d{2}$/.test(String(r.schedule ?? "")) ? String(r.schedule) : "09:00") : "",
    intervalMinutes: Number(r.interval_minutes) || 60,
    cron: r.cron || (kind === "cron" ? String(r.schedule ?? "") : ""),
    timezone,
  };
  const scheduleText =
    kind === "once" ? `Once at ${schedule.runAt ? new Date(schedule.runAt).toISOString() : "?"}` :
    kind === "weekdays" ? `Weekdays ${schedule.weekdays.map((d) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d] ?? d).join(", ")} at ${schedule.time} (${timezone})` :
    kind === "interval" ? `Every ${schedule.intervalMinutes} minutes` :
    `Cron ${schedule.cron} (${timezone})`;
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? "",
    kind,
    runAt: schedule.runAt,
    weekdays,
    time: schedule.time,
    timezone,
    intervalMinutes: schedule.intervalMinutes,
    cron: schedule.cron,
    scheduleText,
    prompt: r.prompt ?? "",
    botId: r.bot_id ?? null,
    roomId: r.room_id ?? null,
    projectId: r.project_id ?? null,
    status: r.status ?? "paused",
    enabled: r.status === "active",
    catchUp: r.catch_up ?? "none",
    overlap: r.overlap ?? "skip",
    failurePolicy: r.failure_policy ?? "retry",
    maxAttempts: Number(r.max_attempts) || 1,
    modelSelection: r.model_selection ?? "",
    environmentId: r.environment_id ?? null,
    lane: ["interactive", "routine", "background"].includes(String(r.lane)) ? String(r.lane) : "routine",
    nextRunAt: r.next_run_at ?? null,
    lastRunAt: r.last_run_at ?? null,
    pausedReason: r.paused_reason ?? "",
    owner: r.owner ?? "owner",
    source: r.source ?? "manual",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface AutomationRuntime {
  enqueueUserMessage(opts: { threadId: string; content: string; mode?: "send" | "queue" | "steer" }): unknown;
  isBusy(threadId: string): boolean;
  stop(threadId: string): { stopped: boolean };
}

async function waitForThreadIdle(db: DatabaseSync, runtime: AutomationRuntime, threadId: string, timeoutMs: number): Promise<{ jobStatus: string; error: string; assistantText: string }> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = db.prepare(`SELECT id, status FROM turn_jobs WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(threadId) as Row | undefined;
    const open = (db.prepare(`SELECT COUNT(*) AS c FROM turn_jobs WHERE thread_id = ? AND status IN ('queued','running')`).get(threadId) as { c: number }).c;
    if (!runtime.isBusy(threadId) && open === 0 && job) {
      const msg = db.prepare(`SELECT content, status FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(threadId) as Row | undefined;
      return { jobStatus: job.status, error: msg?.status === "failed" || msg?.status === "cancelled" ? String(msg?.content ?? "") : "", assistantText: msg?.status === "complete" ? String(msg?.content ?? "") : "" };
    }
    await sleep(25);
  }
  throw new Error("The run timed out before the turn finished.");
}

export class RoutineService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: AutomationRuntime;
  pauser: PauseService;
  timer: ReturnType<typeof setInterval> | null = null;
  ticking = false;
  constructor(deps: { db: DatabaseSync; store: Store; events: EventHub; runtime: AutomationRuntime; pause: PauseService }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.runtime = deps.runtime;
    this.pauser = deps.pause;
    this.normalizeLegacy();
  }
  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    try {
      this.db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
    } catch {
      // ignore audit errors
    }
  }
  private triggerEvent(action: string, routineId: string, summary: string, data: Record<string, unknown> = {}): void {
    try {
      this.db
        .prepare(`INSERT INTO trigger_events (id, trigger_type, trigger_id, action, summary, data, created_at) VALUES (?, 'routine', ?, ?, ?, ?, ?)`)
        .run(randomUUID(), routineId, action, summary, JSON.stringify(data), Date.now());
    } catch {
      // ignore
    }
  }
  private normalizeLegacy(): void {
    const rows = this.db.prepare(`SELECT id, schedule, run_at FROM routines WHERE kind = 'cron' AND cron = '' AND schedule != ''`).all() as Row[];
    for (const r of rows) {
      const s = String(r.schedule ?? "").trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(s) || /^\d{10,13}$/.test(s)) {
        const parsed = Date.parse(s);
        this.db.prepare(`UPDATE routines SET kind = 'once', run_at = ? WHERE id = ?`).run(/^\d{10,13}$/.test(s) ? (s.length === 10 ? Number(s) * 1000 : Number(s)) : parsed, r.id);
      } else if (s.split(/\s+/).length === 5) {
        this.db.prepare(`UPDATE routines SET cron = ? WHERE id = ?`).run(s, r.id);
      }
    }
  }
  private raw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM routines WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Routine not found.");
    return row;
  }
  private scheduleOf(row: Row): NormalizedSchedule {
    const v = routineView(row);
    return { kind: v.kind, runAt: v.runAt, weekdays: v.weekdays, time: v.time, intervalMinutes: v.intervalMinutes, cron: v.cron, timezone: v.timezone };
  }
  private botFor(input: { botId?: unknown; roomId?: unknown }): { botId: string | null; roomId: string | null } {
    const roomId = typeof input.roomId === "string" && input.roomId.trim() ? input.roomId.trim() : null;
    let botId = typeof input.botId === "string" && input.botId.trim() ? input.botId.trim() : null;
    if (roomId) {
      const room = this.db.prepare(`SELECT id, lead_bot_id FROM rooms WHERE id = ?`).get(roomId) as Row | undefined;
      if (!room) throw new AppError(404, "Room not found.");
      if (!botId) {
        botId = room.lead_bot_id ?? (this.db.prepare(`SELECT bot_id FROM room_members WHERE room_id = ? ORDER BY rowid ASC LIMIT 1`).get(roomId) as Row | undefined)?.bot_id ?? null;
      }
    }
    if (!botId) throw new AppError(400, "Choose a bot (or a room with a member bot) for this routine.");
    this.store.getBot(botId);
    return { botId, roomId };
  }
  private nextFor(row: Row, afterMs: number): number | null {
    try {
      const s = this.scheduleOf(row);
      return computeNextRun(s, afterMs, row.kind === "interval" ? row.run_at ?? row.created_at : null).next;
    } catch {
      return null;
    }
  }
  list(filter: { botId?: string; status?: string } = {}): Record<string, any>[] {
    const rows = this.db.prepare(`SELECT * FROM routines ORDER BY created_at DESC`).all() as Row[];
    return rows
      .filter((r) => (!filter.botId || r.bot_id === filter.botId) && (!filter.status || r.status === filter.status))
      .map((r) => {
        const v = routineView(r);
        if (r.status === "active" && v.nextRunAt === null) {
          const next = this.nextFor(r, Date.now());
          if (next !== null) {
            this.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(next, r.id);
            v.nextRunAt = next;
          }
        }
        const effective = r.bot_id ? this.pauser.effective(r.bot_id) : { paused: false, reason: "" };
        return { ...v, effectivePaused: effective.paused, effectiveReason: effective.paused ? effective.reason : "" };
      });
  }
  get(id: string): Record<string, any> {
    return routineView(this.raw(id));
  }
  preview(input: Record<string, unknown>, nowInput?: number): Record<string, unknown> {
    const parsedAfter = input.after ? Date.parse(String(input.after)) : NaN;
    const now = nowInput ?? (Number.isFinite(parsedAfter) ? parsedAfter : Date.now());
    const s = normalizeScheduleInput(input);
    const anchor = s.kind === "interval" ? now : null;
    const runs: number[] = [];
    let cursor = now;
    let adjustedAny = false;
    for (let i = 0; i < 3; i++) {
      const r = computeNextRun(s, cursor, anchor);
      if (r.dstAdjusted) adjustedAny = true;
      if (r.next === null) break;
      runs.push(r.next);
      cursor = r.next;
      if (s.kind === "once") break;
      if (s.kind === "interval") {
        // Anchor-based computeNextRun would repeat relative to now; advance manually for the preview.
        cursor = r.next;
      }
    }
    return { normalized: s, runs, runsIso: runs.map((r) => new Date(r).toISOString()), dstAdjusted: adjustedAny };
  }
  create(input: Record<string, unknown>): Record<string, any> {
    const name = String(input.name ?? "").trim().slice(0, 120);
    if (!name) throw new AppError(400, "A routine needs a name.");
    const prompt = String(input.prompt ?? input.instructions ?? "").trim();
    if (!prompt) throw new AppError(400, "A routine needs a prompt.");
    if (prompt.length > 20_000) throw new AppError(400, "The routine prompt is too long (limit 20000 characters).");
    const { botId, roomId } = this.botFor(input);
    const s = normalizeScheduleInput(input);
    if (s.kind === "once" && (s.runAt ?? 0) <= Date.now() && input.allowPast !== true) throw new AppError(400, "A one-time routine must be scheduled in the future. Use Run now to run it immediately.");
    const projectId = typeof input.projectId === "string" && input.projectId.trim() ? input.projectId.trim() : null;
    const catchUp = ["none", "latest", "all"].includes(String(input.catchUp ?? "none")) ? String(input.catchUp ?? "none") : "none";
    const overlap = String(input.overlap ?? "skip") === "allow" ? "allow" : "skip";
    const failurePolicy = ["retry", "skip"].includes(String(input.failurePolicy ?? "retry")) ? String(input.failurePolicy ?? "retry") : "retry";
    const status = input.status === "paused" || input.enabled === false ? "paused" : "active";
    const lane = ["interactive", "routine", "background"].includes(String(input.lane ?? "routine")) ? String(input.lane ?? "routine") : "routine";
    const environmentId = this.validateEnvironment(input.environmentId, botId);
    const modelSelection = String(input.modelSelection ?? "").trim().slice(0, 200);
    const now = Date.now();
    const id = randomUUID();
    const next = status === "active" ? computeNextRun(s, now).next : null;
    const scheduleText = s.kind === "weekdays" ? s.time : s.kind === "once" ? new Date(s.runAt!).toISOString() : s.kind === "interval" ? `every ${s.intervalMinutes} minutes` : s.cron;
    this.db
      .prepare(
        `INSERT INTO routines (id, name, description, schedule, timezone, prompt, bot_id, project_id, status, source, kind, run_at, weekdays, interval_minutes, cron, catch_up, overlap, failure_policy, next_run_at, owner, room_id, paused_reason, max_attempts, model_selection, environment_id, lane, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, name, String(input.description ?? "").slice(0, 2000), scheduleText, s.timezone, prompt, botId, projectId, status,
        s.kind, s.runAt, JSON.stringify(s.weekdays), s.intervalMinutes, s.cron, catchUp, overlap, failurePolicy, next, roomId, status === "paused" ? "Created paused" : "", Math.max(1, Math.min(10, Number(input.maxAttempts) || 1)), modelSelection, environmentId, lane, now, now,
      );
    this.audit("routine.created", `Routine “${name}” created (${s.kind}).`, { routineId: id, botId, kind: s.kind, status });
    this.triggerEvent("created", id, `Routine created (${status})`);
    this.events.publish("automation.updated", { area: "routine", action: "created", routineId: id });
    return this.get(id);
  }
  update(id: string, patch: Record<string, unknown>): Record<string, any> {
    const row = this.raw(id);
    const current = routineView(row);
    const name = patch.name !== undefined ? String(patch.name ?? "").trim().slice(0, 120) || current.name : current.name;
    const prompt = patch.prompt !== undefined ? String(patch.prompt ?? "").trim() : current.prompt;
    if (!prompt) throw new AppError(400, "A routine needs a prompt.");
    let botId = current.botId;
    let roomId = current.roomId;
    if (patch.botId !== undefined || patch.roomId !== undefined) {
      const resolved = this.botFor({ botId: patch.botId !== undefined ? patch.botId : botId, roomId: patch.roomId !== undefined ? patch.roomId : roomId });
      botId = resolved.botId;
      roomId = resolved.roomId;
    }
    const scheduleTouched = ["kind", "runAt", "weekdays", "time", "timezone", "intervalMinutes", "cron", "schedule"].some((k) => patch[k] !== undefined);
    const s = scheduleTouched
      ? normalizeScheduleInput({ ...(patch as Record<string, unknown>), ...(patch.kind === undefined && patch.cron === undefined && patch.weekdays === undefined && patch.runAt === undefined && patch.intervalMinutes === undefined && patch.schedule === undefined ? { kind: current.kind, cron: current.cron, weekdays: current.weekdays, time: current.time, runAt: current.runAt, intervalMinutes: current.intervalMinutes } : {}) })
      : this.scheduleOf(row);
    let status = current.status;
    if (patch.status !== undefined) status = ["active", "paused"].includes(String(patch.status)) ? String(patch.status) : status;
    if (patch.enabled !== undefined) status = patch.enabled === false ? "paused" : "active";
    if (status === "completed" && patch.status === undefined) status = "active";
    const now = Date.now();
    if (status === "active" && s.kind === "once" && (s.runAt ?? 0) <= now && current.status !== "active") {
      throw new AppError(400, "This one-time routine time has passed. Edit the time or use Run now.");
    }
    const next = status === "active" ? computeNextRun(s, now).next : null;
    const catchUp = patch.catchUp !== undefined && ["none", "latest", "all"].includes(String(patch.catchUp)) ? String(patch.catchUp) : current.catchUp;
    const overlap = patch.overlap !== undefined ? (String(patch.overlap) === "allow" ? "allow" : "skip") : current.overlap;
    const failurePolicy = patch.failurePolicy !== undefined && ["retry", "skip"].includes(String(patch.failurePolicy)) ? String(patch.failurePolicy) : current.failurePolicy;
    const lane = patch.lane !== undefined ? (["interactive", "routine", "background"].includes(String(patch.lane)) ? String(patch.lane) : current.lane) : current.lane;
    const environmentId = patch.environmentId !== undefined ? this.validateEnvironment(patch.environmentId, botId) : current.environmentId;
    const modelSelection = patch.modelSelection !== undefined ? String(patch.modelSelection ?? "").trim().slice(0, 200) : current.modelSelection;
    const maxAttempts = patch.maxAttempts !== undefined ? Math.max(1, Math.min(10, Number(patch.maxAttempts) || current.maxAttempts)) : current.maxAttempts;
    const scheduleText = s.kind === "weekdays" ? s.time : s.kind === "once" ? new Date(s.runAt!).toISOString() : s.kind === "interval" ? `every ${s.intervalMinutes} minutes` : s.cron;
    this.db
      .prepare(
        `UPDATE routines SET name = ?, description = ?, schedule = ?, timezone = ?, prompt = ?, bot_id = ?, project_id = ?, room_id = ?, status = ?, kind = ?, run_at = ?, weekdays = ?, interval_minutes = ?, cron = ?, catch_up = ?, overlap = ?, failure_policy = ?, next_run_at = ?, paused_reason = ?, max_attempts = ?, model_selection = ?, environment_id = ?, lane = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        name, patch.description !== undefined ? String(patch.description ?? "").slice(0, 2000) : current.description, scheduleText, s.timezone, prompt, botId,
        patch.projectId !== undefined ? (patch.projectId ? String(patch.projectId) : null) : current.projectId, roomId, status, s.kind, s.runAt,
        JSON.stringify(s.weekdays), s.intervalMinutes, s.cron, catchUp, overlap, failurePolicy, next, status === "paused" ? "Paused" : "", maxAttempts, modelSelection, environmentId, lane, now, id,
      );
    this.audit("routine.updated", `Routine “${name}” updated.`, { routineId: id, status, scheduleTouched });
    this.triggerEvent("updated", id, "Routine edited", { status });
    this.events.publish("automation.updated", { area: "routine", action: "updated", routineId: id });
    return this.get(id);
  }
  delete(id: string): { ok: true } {
    const row = this.raw(id);
    this.db.prepare(`DELETE FROM routines WHERE id = ?`).run(id);
    this.audit("routine.deleted", `Routine “${row.name}” deleted.`, { routineId: id });
    this.triggerEvent("deleted", id, "Routine deleted");
    this.events.publish("automation.updated", { area: "routine", action: "deleted", routineId: id });
    return { ok: true };
  }
  pause(id: string, reason = "Paused by owner"): Record<string, any> {
    this.raw(id);
    this.db.prepare(`UPDATE routines SET status = 'paused', next_run_at = NULL, paused_reason = ?, updated_at = ? WHERE id = ?`).run(reason.slice(0, 200), Date.now(), id);
    this.triggerEvent("paused", id, reason);
    this.events.publish("automation.updated", { area: "routine", action: "paused", routineId: id });
    return this.get(id);
  }
  resume(id: string): Record<string, any> {
    const row = this.raw(id);
    const s = this.scheduleOf(row);
    const now = Date.now();
    if (s.kind === "once" && (s.runAt ?? 0) <= now) throw new AppError(400, "This one-time routine time has passed. Edit the time or use Run now.");
    const next = computeNextRun(s, now).next;
    this.db.prepare(`UPDATE routines SET status = 'active', paused_reason = '', next_run_at = ?, updated_at = ? WHERE id = ?`).run(next, now, id);
    this.triggerEvent("resumed", id, "Routine resumed", { nextRunAt: next });
    this.events.publish("automation.updated", { area: "routine", action: "resumed", routineId: id });
    return this.get(id);
  }
  private validateEnvironment(value: unknown, botId: string | null): string | null {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return null;
    const env = this.db.prepare(`SELECT id, bot_id, status FROM environments WHERE id = ?`).get(raw) as Row | undefined;
    if (!env) throw new AppError(400, "Environment not found for this routine override.");
    if (env.bot_id && botId && String(env.bot_id) !== botId) throw new AppError(400, "That environment belongs to another bot.");
    if (["error", "destroyed"].includes(String(env.status))) throw new AppError(400, `That environment is not healthy (status: ${env.status}).`);
    return raw;
  }
  private laneLimit(lane: string): number {
    if (lane === "interactive") return 1000;
    const configured = Number(this.store.getSetting(`lanes.${lane}.max`));
    const fallback = lane === "background" ? 2 : 3;
    if (!Number.isFinite(configured) || configured <= 0) return fallback;
    return Math.max(1, Math.min(100, Math.floor(configured)));
  }
  private leaseMs(): number {
    const configured = Number(this.store.getSetting("routines.run_timeout_ms"));
    const base = Number.isFinite(configured) && configured >= 100 ? configured : 120_000;
    return Math.max(1000, base + 30_000);
  }
  private graceMs(): number {
    const raw = this.store.getSetting("routines.missed_grace_ms");
    if (raw === null || raw === undefined || String(raw).trim() === "") return 60_000;
    const configured = Number(raw);
    if (Number.isFinite(configured) && configured >= 0) return Math.max(0, configured);
    return 60_000;
  }
  private backoffMs(attempt: number): number {
    const baseRaw = Number(this.store.getSetting("routines.backoff_base_ms"));
    const capRaw = Number(this.store.getSetting("routines.backoff_cap_ms"));
    const base = Number.isFinite(baseRaw) && baseRaw > 0 ? baseRaw : 30_000;
    const cap = Number.isFinite(capRaw) && capRaw > 0 ? capRaw : 15 * 60_000;
    const raw = Math.min(cap, base * Math.pow(2, Math.max(0, attempt - 1)));
    const jitterSetting = this.store.getSetting("routines.backoff_jitter_ms");
    const jitterRaw = jitterSetting === null || jitterSetting === undefined || String(jitterSetting).trim() === "" ? NaN : Number(jitterSetting);
    const jitterMax = Number.isFinite(jitterRaw) && jitterRaw >= 0 ? jitterRaw : Math.floor(base * 0.1);
    return Math.round(raw + (jitterMax > 0 ? Math.random() * jitterMax : 0));
  }
  private createRunRow(
    routineId: string,
    input: { status: string; trigger: string; scheduledFor: number | null; error?: string; threadId?: string | null; attempts?: number },
    row?: Row,
  ): string {
    const id = randomUUID();
    const now = Date.now();
    const r = row ?? (this.db.prepare(`SELECT * FROM routines WHERE id = ?`).get(routineId) as Row | undefined);
    const lane = ["interactive", "routine", "background"].includes(String(r?.lane)) ? String(r?.lane) : "routine";
    this.db
      .prepare(
        `INSERT INTO routine_runs (id, routine_id, status, trigger, scheduled_for, error, thread_id, created_at, finished_at, attempts, lane, environment_id, model_selection) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, routineId, input.status, input.trigger, input.scheduledFor, input.error ?? "", input.threadId ?? null, now,
        ["done", "failed", "skipped", "cancelled"].includes(input.status) ? now : null, Number(input.attempts) || 0, lane, r?.environment_id ?? null, r?.model_selection ?? "",
      );
    return id;
  }
  private scheduleRetry(row: Row, runRow: Row, errorText: string): string | null {
    const maxAttempts = Math.max(1, Math.min(10, Number(row.max_attempts) || 1));
    const attempts = Number(runRow.attempts) || 0;
    if (row.failure_policy !== "retry" || attempts >= maxAttempts) return null;
    const now = Date.now();
    const delay = this.backoffMs(attempts);
    const retryAt = now + delay;
    const retryId = this.createRunRow(
      row.id,
      { status: "retry_wait", trigger: "retry", scheduledFor: retryAt, attempts, error: "" },
      row,
    );
    this.triggerEvent("backoff", row.id, `Run failed; retry ${attempts + 1}/${maxAttempts} scheduled in ${Math.round(delay / 1000)}s: ${errorText.slice(0, 120)}`, { runId: retryId, backoffMs: delay, attempt: attempts + 1 });
    return retryId;
  }
  runNow(id: string): Record<string, any> {
    this.raw(id);
    const now = Date.now();
    const running = this.db.prepare(`SELECT id FROM routine_runs WHERE routine_id = ? AND status IN ('queued','running') LIMIT 1`).get(id) as Row | undefined;
    if (running) {
      const runId = this.createRunRow(id, { status: "skipped", trigger: "run_now", scheduledFor: now, error: "Skipped: another run of this routine is still active." });
      return this.getRun(runId);
    }
    const runId = this.createRunRow(id, { status: "queued", trigger: "run_now", scheduledFor: now });
    this.triggerEvent("run_now", id, "Routine run requested", { runId });
    this.pumpRuns(now);
    return this.getRun(runId);
  }
  async tick(now = Date.now()): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let fired = 0;
    try {
      fired += this.recoverExpiredLeases(now);
      const grace = this.graceMs();
      const retries = this.db.prepare(`SELECT * FROM routine_runs WHERE status = 'retry_wait' AND scheduled_for IS NOT NULL AND scheduled_for <= ? ORDER BY scheduled_for ASC LIMIT 20`).all(now) as Row[];
      for (const rr of retries) {
        const row = this.db.prepare(`SELECT * FROM routines WHERE id = ?`).get(rr.routine_id) as Row | undefined;
        if (!row) {
          this.db.prepare(`UPDATE routine_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`).run("Routine was deleted.", now, rr.id);
          continue;
        }
        if (row.status !== "active") {
          this.db.prepare(`UPDATE routine_runs SET status = 'skipped', error = ?, finished_at = ? WHERE id = ?`).run("Skipped retry: the routine is paused.", now, rr.id);
          continue;
        }
        const active = this.db.prepare(`SELECT id FROM routine_runs WHERE routine_id = ? AND status IN ('queued','running') AND id != ? LIMIT 1`).get(row.id, rr.id) as Row | undefined;
        if (active && row.overlap !== "allow") {
          this.db.prepare(`UPDATE routine_runs SET status = 'skipped', error = ?, finished_at = ? WHERE id = ?`).run("Skipped retry: the previous run is still active.", now, rr.id);
          continue;
        }
        this.db.prepare(`UPDATE routine_runs SET status = 'queued' WHERE id = ? AND status = 'retry_wait'`).run(rr.id);
        fired++;
      }
      const due = this.db.prepare(`SELECT * FROM routines WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 50`).all(now) as Row[];
      for (const row of due) {
        const dueAt = Number(row.next_run_at);
        if (now - dueAt > grace) {
          fired += this.handleMissed(row, now, "tick");
          continue;
        }
        const s = this.scheduleOf(row);
        let next: number | null = null;
        let statusAfter = "active";
        if (s.kind === "once") {
          next = null;
          statusAfter = "completed";
        } else {
          next = computeNextRun(s, Math.max(now, dueAt), row.kind === "interval" ? row.run_at ?? row.created_at : null).next;
          if (s.kind === "interval" && next !== null && next <= now) next = computeNextRun(s, now, row.run_at ?? row.created_at).next;
        }
        this.db.prepare(`UPDATE routines SET next_run_at = ?, status = ?, last_run_at = ?, updated_at = ? WHERE id = ?`).run(next, statusAfter, now, now, row.id);
        fired++;
        const active = this.db.prepare(`SELECT id FROM routine_runs WHERE routine_id = ? AND status IN ('queued','running') LIMIT 1`).get(row.id) as Row | undefined;
        if (active && row.overlap !== "allow") {
          const runId = this.createRunRow(row.id, { status: "skipped", trigger: "schedule", scheduledFor: dueAt, error: "Skipped: the previous run is still active (overlap policy: skip)." }, row);
          this.triggerEvent("skipped", row.id, "Scheduled run skipped because the previous run is still active", { runId });
          continue;
        }
        const runId = this.createRunRow(row.id, { status: "queued", trigger: "schedule", scheduledFor: dueAt }, row);
        this.triggerEvent("scheduled", row.id, "Scheduled run queued", { runId, scheduledFor: dueAt });
      }
      const started = this.pumpRuns(now);
      if (fired > 0 || started > 0) this.events.publish("automation.updated", { area: "routine", action: "tick", fired, started });
    } finally {
      this.ticking = false;
    }
    return fired;
  }
  private recoverExpiredLeases(now: number): number {
    const expired = this.db.prepare(`SELECT * FROM routine_runs WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`).all(now) as Row[];
    let count = 0;
    for (const rr of expired) {
      const row = this.db.prepare(`SELECT * FROM routines WHERE id = ?`).get(rr.routine_id) as Row | undefined;
      const message = "Lease expired: the run stopped responding and was recovered.";
      this.db.prepare(`UPDATE routine_runs SET status = 'failed', error = ?, finished_at = ?, lease_expires_at = NULL WHERE id = ?`).run(message, now, rr.id);
      this.triggerEvent("failed", rr.routine_id, message, { runId: rr.id });
      if (row) this.scheduleRetry(row, rr, message);
      count++;
    }
    if (count > 0) this.events.publish("automation.updated", { area: "routine", action: "lease_recovered", count });
    return count;
  }
  private pumpRuns(now: number): number {
    const queued = this.db.prepare(`SELECT * FROM routine_runs WHERE status = 'queued' ORDER BY COALESCE(scheduled_for, created_at) ASC, created_at ASC LIMIT 50`).all() as Row[];
    const running = this.db.prepare(`SELECT id, lane, environment_id FROM routine_runs WHERE status = 'running'`).all() as Row[];
    const laneCounts = new Map<string, number>();
    const envInUse = new Set<string>();
    for (const r of running) {
      const lane = String(r.lane || "routine");
      laneCounts.set(lane, (laneCounts.get(lane) ?? 0) + 1);
      if (r.environment_id) envInUse.add(String(r.environment_id));
    }
    let started = 0;
    for (const rr of queued) {
      const row = this.db.prepare(`SELECT * FROM routines WHERE id = ?`).get(rr.routine_id) as Row | undefined;
      if (!row) {
        this.db.prepare(`UPDATE routine_runs SET status = 'failed', error = 'Routine was deleted.', finished_at = ? WHERE id = ?`).run(now, rr.id);
        continue;
      }
      const lane = ["interactive", "routine", "background"].includes(String(rr.lane || row.lane)) ? String(rr.lane || row.lane) : "routine";
      const limit = this.laneLimit(lane);
      if ((laneCounts.get(lane) ?? 0) >= limit) continue;
      const envId = rr.environment_id || row.environment_id || null;
      if (envId && envInUse.has(String(envId))) continue;
      const lease = now + this.leaseMs();
      const claim = this.db
        .prepare(`UPDATE routine_runs SET status = 'running', started_at = ?, attempts = attempts + 1, lease_expires_at = ?, worker_id = ? WHERE id = ? AND status = 'queued'`)
        .run(now, lease, `${process.pid}-${randomBytes(3).toString("hex")}`, rr.id);
      if (Number(claim.changes) === 0) continue;
      laneCounts.set(lane, (laneCounts.get(lane) ?? 0) + 1);
      if (envId) envInUse.add(String(envId));
      started++;
      this.events.publish("automation.updated", { area: "routine", action: "running", routineId: row.id, runId: rr.id });
      void this.executeRun(rr.id, row);
    }
    return started;
  }
  private handleMissed(row: Row, now: number, _source: "startup" | "tick"): number {
    const grace = this.graceMs();
    const s = this.scheduleOf(row);
    const anchor = row.kind === "interval" ? row.run_at ?? row.created_at : null;
    const missedTimes: number[] = [];
    let cursor: number | null = Number(row.next_run_at);
    for (let i = 0; i < 200 && cursor !== null; i++) {
      if (cursor > now - grace) break;
      missedTimes.push(cursor);
      if (s.kind === "once") break;
      const nextRun: number | null = computeNextRun(s, cursor, anchor).next;
      if (nextRun === null || nextRun <= cursor) break;
      cursor = nextRun;
    }
    if (missedTimes.length === 0) return 0;
    const latest = missedTimes[missedTimes.length - 1];
    const policy = ["none", "latest", "all"].includes(String(row.catch_up)) ? String(row.catch_up) : "none";
    const capRaw = Number(this.store.getSetting("routines.catch_up_max"));
    const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.max(1, Math.min(100, Math.floor(capRaw))) : 5;
    let action = "skipped";
    const runIds: string[] = [];
    if (policy === "latest") {
      action = "caught_up";
      runIds.push(this.createRunRow(row.id, { status: "queued", trigger: "catch_up", scheduledFor: latest }, row));
    } else if (policy === "all") {
      action = "caught_up";
      for (const t of missedTimes.slice(-cap)) runIds.push(this.createRunRow(row.id, { status: "queued", trigger: "catch_up", scheduledFor: t }, row));
    }
    let statusAfter = row.status;
    let nextFuture: number | null = null;
    if (s.kind === "once") {
      statusAfter = "completed";
      nextFuture = null;
    } else {
      nextFuture = computeNextRun(s, Math.max(now, latest), anchor).next;
    }
    this.db.prepare(`UPDATE routines SET next_run_at = ?, status = ?, updated_at = ? WHERE id = ?`).run(nextFuture, statusAfter, now, row.id);
    const missId = randomUUID();
    const note = `${missedTimes.length} missed run${missedTimes.length === 1 ? "" : "s"}; policy ${policy}: ${action === "caught_up" ? `queued ${runIds.length} catch-up run${runIds.length === 1 ? "" : "s"}` : "no catch-up"}.`;
    this.db.prepare(`INSERT INTO routine_misses (id, routine_id, scheduled_for, detected_at, policy, action, run_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(missId, row.id, latest, now, policy, action, runIds[0] ?? null, note);
    this.triggerEvent("missed", row.id, `Missed ${missedTimes.length} run${missedTimes.length === 1 ? "" : "s"} (${policy} -> ${action})`, { missId, count: missedTimes.length, policy, action, runIds });
    this.audit("routine.missed", `Routine “${row.name}” missed ${missedTimes.length} run${missedTimes.length === 1 ? "" : "s"}.`, { routineId: row.id, policy, action, count: missedTimes.length });
    this.events.publish("automation.updated", { area: "routine", action: "missed", routineId: row.id, missId, count: missedTimes.length });
    return runIds.length;
  }
  private async executeRun(runId: string, rowInput?: Row): Promise<void> {
    const run = this.db.prepare(`SELECT * FROM routine_runs WHERE id = ?`).get(runId) as Row | undefined;
    if (!run) return;
    const row = rowInput ?? this.raw(run.routine_id);
    const startedAt = Number(run.started_at) || Date.now();
    const paused = row.bot_id ? this.pauser.effective(row.bot_id) : { paused: false, reason: "", scope: null, scopeId: "" };
    if (paused.paused) {
      this.db.prepare(`UPDATE routine_runs SET status = 'skipped', error = ?, finished_at = ?, lease_expires_at = NULL WHERE id = ?`).run(`Paused: ${paused.reason}`, startedAt, runId);
      this.triggerEvent("skipped", row.id, `Run skipped because the bot is paused: ${paused.reason}`, { runId });
      this.events.publish("automation.updated", { area: "routine", action: "skipped", routineId: row.id, runId });
      return;
    }
    try {
      if (!row.bot_id) throw new Error("This routine has no bot to run.");
      const title = `Routine: ${String(row.name).slice(0, 80)}`;
      const thread = this.store.createThread(row.bot_id, title);
      if (row.project_id) {
        try {
          this.db.prepare(`INSERT OR IGNORE INTO project_threads (project_id, thread_id, created_at) VALUES (?, ?, ?)`).run(row.project_id, thread.id, Date.now());
        } catch {
          // project link is optional
        }
      }
      const modelSelection = String(run.model_selection ?? row.model_selection ?? "").trim();
      if (modelSelection) {
        try {
          this.db.prepare(`UPDATE threads SET model_override = ? WHERE id = ?`).run(modelSelection, thread.id);
        } catch {
          // model override is optional
        }
      }
      this.db.prepare(`UPDATE routine_runs SET thread_id = ?, lease_expires_at = ? WHERE id = ?`).run(thread.id, Date.now() + this.leaseMs(), runId);
      this.runtime.enqueueUserMessage({ threadId: thread.id, content: `[Routine: ${row.name}]\n\n${row.prompt}` });
      const timeoutMs = Math.max(1000, Number(this.store.getSetting("routines.run_timeout_ms")) || 120_000);
      const out = await waitForThreadIdle(this.db, this.runtime, thread.id, timeoutMs);
      const finished = Date.now();
      let status: string;
      if (out.jobStatus === "done") status = "done";
      else if (out.jobStatus === "cancelled") status = "cancelled";
      else status = "failed";
      const error = status === "done" ? "" : redactSecrets(out.error || `Turn ${out.jobStatus}.`).slice(0, 500);
      const summary = JSON.stringify({ threadId: thread.id, durationMs: finished - startedAt, jobStatus: out.jobStatus, outputPreview: out.assistantText.slice(0, 500) });
      this.db.prepare(`UPDATE routine_runs SET status = ?, finished_at = ?, error = ?, summary = ?, lease_expires_at = NULL WHERE id = ?`).run(status, finished, error, summary, runId);
      this.db.prepare(`UPDATE routines SET last_run_at = ?, updated_at = ? WHERE id = ?`).run(finished, finished, row.id);
      if (status === "failed") {
        const latest = this.db.prepare(`SELECT * FROM routine_runs WHERE id = ?`).get(runId) as Row | undefined;
        if (latest) this.scheduleRetry(row, latest, error || "Routine run failed.");
      }
      this.triggerEvent(status, row.id, status === "done" ? "Run finished" : `Run ${status}: ${error.slice(0, 120)}`, { runId, threadId: thread.id, status });
      this.events.publish("automation.updated", { area: "routine", action: status, routineId: row.id, runId, threadId: thread.id });
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : "Routine run failed.").slice(0, 500);
      const finished = Date.now();
      this.db.prepare(`UPDATE routine_runs SET status = 'failed', finished_at = ?, error = ?, summary = ?, lease_expires_at = NULL WHERE id = ?`).run(finished, message, JSON.stringify({ durationMs: finished - startedAt }), runId);
      this.db.prepare(`UPDATE routines SET last_run_at = ?, updated_at = ? WHERE id = ?`).run(finished, finished, row.id);
      const latest = this.db.prepare(`SELECT * FROM routine_runs WHERE id = ?`).get(runId) as Row | undefined;
      if (latest) this.scheduleRetry(row, latest, message);
      this.triggerEvent("failed", row.id, `Run failed: ${message.slice(0, 120)}`, { runId });
      this.events.publish("automation.updated", { area: "routine", action: "failed", routineId: row.id, runId });
    }
  }
  runFromRow(r: Row): Record<string, any> {
    let summary: Record<string, any> = {};
    try {
      summary = JSON.parse(r.summary ?? "{}");
    } catch {
      summary = {};
    }
    return {
      id: r.id,
      routineId: r.routine_id,
      status: r.status,
      trigger: r.trigger,
      scheduledFor: r.scheduled_for ?? null,
      startedAt: r.started_at ?? null,
      finishedAt: r.finished_at ?? null,
      error: r.error ?? "",
      threadId: r.thread_id ?? null,
      attempts: r.attempts ?? 0,
      lane: r.lane ?? "routine",
      environmentId: r.environment_id ?? null,
      modelSelection: r.model_selection ?? "",
      leaseExpiresAt: r.lease_expires_at ?? null,
      summary,
      createdAt: r.created_at,
    };
  }
  getRun(id: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM routine_runs WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Routine run not found.");
    return { ...this.runFromRow(row), routineName: (this.db.prepare(`SELECT name FROM routines WHERE id = ?`).get(row.routine_id) as Row | undefined)?.name ?? "" };
  }
  runs(filter: { routineId?: string; status?: string; from?: number; to?: number; limit?: number } = {}): Record<string, any>[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.routineId) { where.push(`routine_id = ?`); params.push(filter.routineId); }
    if (filter.status) { where.push(`status = ?`); params.push(filter.status); }
    if (filter.from) { where.push(`COALESCE(scheduled_for, created_at) >= ?`); params.push(filter.from); }
    if (filter.to) { where.push(`COALESCE(scheduled_for, created_at) <= ?`); params.push(filter.to); }
    const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), 500);
    const rows = this.db.prepare(`SELECT * FROM routine_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY COALESCE(scheduled_for, created_at) DESC LIMIT ?`).all(...params, limit) as Row[];
    const names = new Map((this.db.prepare(`SELECT id, name FROM routines`).all() as Row[]).map((r) => [r.id, r.name]));
    return rows.map((r) => ({ ...this.runFromRow(r), routineName: names.get(r.routine_id) ?? "" }));
  }
  calendar(fromInput?: number, toInput?: number): { from: number; to: number; runs: Record<string, any>[]; projected: Record<string, any>[] } {
    const now = Date.now();
    const from = Number(fromInput) || now - 7 * 86_400_000;
    const to = Math.max(from + 60_000, Number(toInput) || now + 31 * 86_400_000);
    const runs = this.runs({ from: from - 24 * 3600_000, to, limit: 500 }).filter((r) => {
      const t = r.scheduledFor ?? r.startedAt ?? r.createdAt;
      return t >= from && t <= to;
    });
    const projected: Record<string, any>[] = [];
    const routines = this.db.prepare(`SELECT * FROM routines WHERE status = 'active'`).all() as Row[];
    for (const row of routines) {
      const v = routineView(row);
      const s = this.scheduleOf(row);
      let cursor = Math.max(from - 1, now - 86_400_000);
      for (let i = 0; i < 60 && projected.length < 500; i++) {
        let next: number | null = null;
        try {
          next = computeNextRun(s, cursor, row.kind === "interval" ? row.run_at ?? row.created_at : null).next;
        } catch {
          next = null;
        }
        if (next === null || next > to) break;
        if (next >= from) {
          projected.push({ id: `projected-${row.id}-${next}`, routineId: row.id, routineName: v.name, status: "scheduled", trigger: "schedule", scheduledFor: next, projected: true, botId: v.botId });
        }
        if (s.kind === "once") break;
        cursor = next;
      }
    }
    projected.sort((a, b) => a.scheduledFor - b.scheduledFor);
    return { from, to, runs, projected };
  }
  startup(): void {
    const rows = this.db.prepare(`SELECT id, status, next_run_at, kind, schedule, cron FROM routines WHERE status = 'active'`).all() as Row[];
    for (const r of rows) {
      if (r.next_run_at) continue;
      try {
        const next = this.nextFor(r, Date.now());
        if (next !== null) this.db.prepare(`UPDATE routines SET next_run_at = ? WHERE id = ?`).run(next, r.id);
      } catch {
        // leave invalid schedules visible and paused on resume
      }
    }
    // Runs left in flight by a previous process are marked failed so they are visible in history.
    const now = Date.now();
    const stuck = this.db.prepare(`SELECT id, routine_id FROM routine_runs WHERE status IN ('queued','running')`).all() as Row[];
    this.db.prepare(`UPDATE routine_runs SET status = 'failed', error = 'Interrupted by server restart.', finished_at = ?, lease_expires_at = NULL WHERE status IN ('queued','running')`).run(now);
    for (const r of stuck) this.triggerEvent("failed", r.routine_id, "The run was interrupted by a server restart.", { runId: r.id });
    // Detect scheduled runs missed while the server was down.
    const grace = this.graceMs();
    const overdue = this.db.prepare(`SELECT * FROM routines WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at < ? ORDER BY next_run_at ASC LIMIT 100`).all(now - grace) as Row[];
    let caughtUp = 0;
    for (const row of overdue) caughtUp += this.handleMissed(row, now, "startup");
    if (caughtUp > 0) this.pumpRuns(now);
  }
  start(): void {
    this.startup();
    if (this.timer) return;
    const configured = Number(this.store.getSetting("routines.tick_ms"));
    const ms = Number.isFinite(configured) && configured >= 100 ? Math.min(configured, 60_000) : 15_000;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => console.error("[opencrew] routine tick failed:", err));
    }, ms);
    this.timer.unref?.();
  }
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function safeCompareHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function safePathValue(obj: unknown, path: string): unknown {
  let cur: any = obj;
  for (const key of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

export class WebhookService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: AutomationRuntime;
  pauser: PauseService;
  rateEvents = new Map<string, number[]>();
  constructor(deps: { db: DatabaseSync; store: Store; events: EventHub; runtime: AutomationRuntime; pause: PauseService }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.runtime = deps.runtime;
    this.pauser = deps.pause;
  }
  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    try {
      this.db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
    } catch {
      // ignore audit errors
    }
  }
  private triggerEvent(action: string, triggerId: string, summary: string, data: Record<string, unknown> = {}): void {
    try {
      this.db.prepare(`INSERT INTO trigger_events (id, trigger_type, trigger_id, action, summary, data, created_at) VALUES (?, 'webhook', ?, ?, ?, ?, ?)`).run(randomUUID(), triggerId, action, summary, JSON.stringify(data), Date.now());
    } catch {
      // ignore
    }
  }
  private publicBase(): string {
    const raw = (this.store.getSetting("remote.public_base_url") || "").trim().replace(/\/+$/, "");
    return /^https?:\/\//i.test(raw) ? raw : "";
  }
  private raw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM webhook_triggers WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Webhook trigger not found.");
    return row;
  }
  private view(r: Row): Record<string, any> {
    const base = this.publicBase();
    const last = this.db.prepare(`SELECT id, status, http_status, created_at, error FROM webhook_deliveries WHERE trigger_id = ? ORDER BY created_at DESC LIMIT 1`).get(r.id) as Row | undefined;
    const fields = (() => {
      try {
        const p = JSON.parse(r.required_fields ?? "[]");
        return Array.isArray(p) ? p.map(String) : [];
      } catch {
        return [];
      }
    })();
    return {
      id: r.id,
      publicId: r.public_id,
      name: r.name,
      botId: r.bot_id ?? null,
      roomId: r.room_id ?? null,
      projectId: r.project_id ?? null,
      prompt: r.prompt,
      promptTemplate: r.prompt_template ?? "",
      requiredFields: fields,
      enabled: Boolean(r.enabled),
      secretPrefix: r.secret_prefix ?? "",
      path: `/hooks/${r.public_id}`,
      publicUrl: base ? `${base}/hooks/${r.public_id}` : `/hooks/${r.public_id}`,
      localOnly: !base,
      note: base ? "Use the bearer secret header. The capability URL also works but puts the secret in the URL." : "Local-only endpoint: it works only from this server until a public HTTPS base URL is configured. Prefer the bearer secret header.",
      lastDeliveryAt: r.last_delivery_at ?? null,
      lastDelivery: last ? { id: last.id, status: last.status, httpStatus: last.http_status, createdAt: last.created_at, error: last.error ?? "" } : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
  private makeSecret(): string {
    return `whsec_${randomBytes(32).toString("base64url")}`;
  }
  private botFor(input: { botId?: unknown; roomId?: unknown }): { botId: string | null; roomId: string | null } {
    const roomId = typeof input.roomId === "string" && input.roomId.trim() ? input.roomId.trim() : null;
    let botId = typeof input.botId === "string" && input.botId.trim() ? input.botId.trim() : null;
    if (roomId) {
      const room = this.db.prepare(`SELECT id, lead_bot_id FROM rooms WHERE id = ?`).get(roomId) as Row | undefined;
      if (!room) throw new AppError(404, "Room not found.");
      if (!botId) botId = room.lead_bot_id ?? (this.db.prepare(`SELECT bot_id FROM room_members WHERE room_id = ? ORDER BY rowid ASC LIMIT 1`).get(roomId) as Row | undefined)?.bot_id ?? null;
    }
    if (!botId) throw new AppError(400, "A webhook trigger needs a bot.");
    this.store.getBot(botId);
    return { botId, roomId };
  }
  create(input: Record<string, unknown>): Record<string, any> {
    const name = String(input.name ?? "").trim().slice(0, 120);
    if (!name) throw new AppError(400, "A webhook trigger needs a name.");
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) throw new AppError(400, "A webhook trigger needs a prompt.");
    if (prompt.length > 20_000) throw new AppError(400, "The webhook prompt is too long (limit 20000 characters).");
    const { botId, roomId } = this.botFor(input);
    const secret = this.makeSecret();
    const publicId = `wh_${randomBytes(9).toString("base64url").replace(/[^a-zA-Z0-9_-]/g, "")}`;
    const id = randomUUID();
    const now = Date.now();
    const template = typeof input.promptTemplate === "string" ? input.promptTemplate.trim().slice(0, 20_000) : "";
    const fields = Array.isArray(input.requiredFields) ? input.requiredFields.map((f: any) => String(f ?? "").trim()).filter((f: string) => /^[A-Za-z0-9_.-]{1,80}$/.test(f)).slice(0, 30) : [];
    this.db
      .prepare(
        `INSERT INTO webhook_triggers (id, public_id, name, bot_id, room_id, project_id, prompt, secret_hash, secret_prefix, enabled, prompt_template, required_fields, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, publicId, name, botId, roomId, input.projectId ? String(input.projectId) : null, prompt, sha256Hex(secret), secret.slice(0, 10), input.enabled === false ? 0 : 1, template, JSON.stringify(fields), now, now);
    this.audit("webhook.created", `Webhook trigger “${name}” created.`, { triggerId: id, publicId });
    this.triggerEvent("created", id, "Webhook trigger created");
    this.events.publish("automation.updated", { area: "webhook", action: "created", triggerId: id });
    return this.withSecret(this.raw(id), secret);
  }
  private withSecret(row: Row, secret: string): Record<string, any> {
    const v = this.view(row);
    const base = this.publicBase();
    return {
      trigger: v,
      secret,
      secretShownOnce: true,
      bearerHeader: `Authorization: Bearer ${secret}`,
      capabilityUrl: base ? `${base}/hooks/${row.public_id}?token=${secret}` : `/hooks/${row.public_id}?token=${secret}`,
      sampleCurl: `curl -X POST ${base ? `${base}/hooks/${row.public_id}` : `\"$OPENCREW_URL/hooks/${row.public_id}\"`} -H \"Authorization: Bearer ${secret}\" -H \"Content-Type: application/json\" -d '{\"event\":\"test\"}'`,
      note: "Store this secret now. It is shown once and only a hash is kept on the server.",
    };
  }
  list(): Record<string, any>[] {
    return (this.db.prepare(`SELECT * FROM webhook_triggers ORDER BY created_at DESC`).all() as Row[]).map((r) => this.view(r));
  }
  get(id: string): Record<string, any> {
    return this.view(this.raw(id));
  }
  update(id: string, patch: Record<string, unknown>): Record<string, any> {
    const row = this.raw(id);
    const name = patch.name !== undefined ? String(patch.name ?? "").trim().slice(0, 120) || row.name : row.name;
    const prompt = patch.prompt !== undefined ? String(patch.prompt ?? "").trim() : row.prompt;
    if (!prompt) throw new AppError(400, "A webhook trigger needs a prompt.");
    let botId = row.bot_id;
    let roomId = row.room_id;
    if (patch.botId !== undefined || patch.roomId !== undefined) {
      const b = this.botFor({ botId: patch.botId !== undefined ? patch.botId : botId, roomId: patch.roomId !== undefined ? patch.roomId : roomId });
      botId = b.botId;
      roomId = b.roomId;
    }
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
    const template = patch.promptTemplate !== undefined ? String(patch.promptTemplate ?? "").trim().slice(0, 20_000) : row.prompt_template;
    const fields = patch.requiredFields !== undefined
      ? JSON.stringify((Array.isArray(patch.requiredFields) ? patch.requiredFields : []).map((f: any) => String(f ?? "").trim()).filter((f: string) => /^[A-Za-z0-9_.-]{1,80}$/.test(f)).slice(0, 30))
      : row.required_fields;
    this.db
      .prepare(`UPDATE webhook_triggers SET name = ?, prompt = ?, bot_id = ?, room_id = ?, project_id = ?, enabled = ?, prompt_template = ?, required_fields = ?, updated_at = ? WHERE id = ?`)
      .run(name, prompt, botId, roomId, patch.projectId !== undefined ? (patch.projectId ? String(patch.projectId) : null) : row.project_id, enabled, template, fields, Date.now(), id);
    this.audit("webhook.updated", `Webhook trigger “${name}” updated.`, { triggerId: id });
    this.triggerEvent("updated", id, "Webhook trigger edited");
    this.events.publish("automation.updated", { area: "webhook", action: "updated", triggerId: id });
    return this.view(this.raw(id));
  }
  rotate(id: string): Record<string, any> {
    const row = this.raw(id);
    const secret = this.makeSecret();
    const now = Date.now();
    this.db.prepare(`UPDATE webhook_triggers SET secret_hash = ?, secret_prefix = ?, updated_at = ? WHERE id = ?`).run(sha256Hex(secret), secret.slice(0, 10), now, id);
    this.audit("webhook.secret_rotated", `Webhook secret rotated for “${row.name}”.`, { triggerId: id });
    this.triggerEvent("rotated", id, "Webhook secret rotated");
    this.events.publish("automation.updated", { area: "webhook", action: "rotated", triggerId: id });
    return this.withSecret(this.raw(id), secret);
  }
  delete(id: string): { ok: true } {
    const row = this.raw(id);
    this.db.prepare(`DELETE FROM webhook_triggers WHERE id = ?`).run(id);
    this.db.prepare(`DELETE FROM webhook_deliveries WHERE trigger_id = ?`).run(id);
    this.audit("webhook.deleted", `Webhook trigger “${row.name}” deleted.`, { triggerId: id });
    this.triggerEvent("deleted", id, "Webhook trigger deleted");
    this.events.publish("automation.updated", { area: "webhook", action: "deleted", triggerId: id });
    return { ok: true };
  }
  deliveries(id: string, limit = 50): Record<string, any>[] {
    this.raw(id);
    const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return (this.db.prepare(`SELECT * FROM webhook_deliveries WHERE trigger_id = ? ORDER BY created_at DESC LIMIT ?`).all(id, max) as Row[]).map((d) => ({
      id: d.id,
      triggerId: d.trigger_id,
      deliveryKey: d.delivery_key || null,
      status: d.status,
      httpStatus: d.http_status,
      bodySize: d.body_size,
      threadId: d.thread_id ?? null,
      result: d.result ?? "",
      error: d.error ?? "",
      createdAt: d.created_at,
      finishedAt: d.finished_at ?? null,
    }));
  }
  async ingest(
    publicId: string,
    input: { method: string; headers: Record<string, string | string[] | undefined>; rawBody: Buffer; sourceIp?: string; queryToken?: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (String(input.method).toUpperCase() !== "POST") throw new AppError(405, "Webhook deliveries must use POST.");
    const row = this.db.prepare(`SELECT * FROM webhook_triggers WHERE public_id = ?`).get(publicId) as Row | undefined;
    if (!row) throw new AppError(404, "Webhook not found.");
    const authHeader = String(input.headers.authorization ?? "");
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? "";
    const candidate = bearer || String(input.queryToken ?? input.headers["x-webhook-secret"] ?? "").trim();
    if (!candidate || !safeCompareHex(sha256Hex(candidate), row.secret_hash)) throw new AppError(401, "Webhook authentication failed.");
    if (!Number(row.enabled)) throw new AppError(410, "This webhook trigger is disabled.");
    const maxBytes = Math.min(Math.max(Number(this.store.getSetting("webhooks.max_body_bytes")) || 1_048_576, 1024), 2 * 1024 * 1024);
    if (input.rawBody.length > maxBytes) throw new AppError(413, `The webhook body is too large (limit ${maxBytes} bytes).`);
    const now = Date.now();
    const limitPerMin = Math.min(Math.max(Number(this.store.getSetting("webhooks.rate_limit_per_min")) || 60, 1), 600);
    const hits = (this.rateEvents.get(publicId) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= limitPerMin) throw new AppError(429, "Too many deliveries for this webhook. Try again later.");
    hits.push(now);
    this.rateEvents.set(publicId, hits);
    const paused = row.bot_id ? this.pauser.effective(row.bot_id) : { paused: false, reason: "", scope: null, scopeId: "" };
    const contentType = String(input.headers["content-type"] ?? "").toLowerCase();
    let parsedBody: unknown = null;
    if (contentType.includes("json") || /^\s*[{[]/.test(input.rawBody.toString("utf8"))) {
      try {
        parsedBody = JSON.parse(input.rawBody.toString("utf8") || "null");
      } catch {
        throw new AppError(400, "The webhook body is not valid JSON.");
      }
    }
    if (paused.paused) {
      const deliveryId = randomUUID();
      this.db
        .prepare(`INSERT INTO webhook_deliveries (id, trigger_id, delivery_key, status, http_status, body_size, source_ip, result, error, created_at, finished_at) VALUES (?, ?, '', 'blocked_paused', 409, ?, ?, '', ?, ?, ?)`)
        .run(deliveryId, row.id, input.rawBody.length, String(input.sourceIp ?? "").slice(0, 80), `Paused: ${paused.reason}`, now, now);
      this.audit("webhook.blocked_paused", `Webhook delivery blocked because the bot is paused.`, { triggerId: row.id, deliveryId });
      return { status: 409, body: { accepted: false, paused: true, error: "The bot for this webhook is paused.", deliveryId } };
    }
    const required: string[] = (() => {
      try {
        const f = JSON.parse(row.required_fields ?? "[]");
        return Array.isArray(f) ? f.map(String) : [];
      } catch {
        return [];
      }
    })();
    if (required.length) {
      if (!parsedBody || typeof parsedBody !== "object") throw new AppError(400, "This webhook expects a JSON object with required fields.");
      for (const field of required) {
        const val = safePathValue(parsedBody, field);
        if (val === undefined || val === null || val === "") throw new AppError(400, `Missing required webhook field: ${field}.`);
      }
    }
    const rawText = input.rawBody.toString("utf8");
    const template = String(row.prompt_template ?? "").trim();
    let prompt: string;
    if (template) {
      const rendered = template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key) => {
        const val = parsedBody ? safePathValue(parsedBody, key) : undefined;
        if (val === undefined || val === null) return "";
        return typeof val === "string" ? val : JSON.stringify(val);
      });
      prompt = rendered.slice(0, 12_000);
    } else {
      prompt = `${row.prompt}\n\nWebhook payload:\n${rawText.slice(0, 8000)}`;
    }
    const deliveryKeyRaw = String(input.headers["x-idempotency-key"] ?? input.headers["x-github-delivery"] ?? (parsedBody && typeof parsedBody === "object" ? (parsedBody as any).deliveryId ?? (parsedBody as any).id : "") ?? "").trim();
    const deliveryKey = deliveryKeyRaw && typeof deliveryKeyRaw === "string" ? deliveryKeyRaw.slice(0, 160) : "";
    if (deliveryKey) {
      const existing = this.db.prepare(`SELECT id, status FROM webhook_deliveries WHERE trigger_id = ? AND delivery_key = ?`).get(row.id, deliveryKey) as Row | undefined;
      if (existing) return { status: 202, body: { accepted: true, duplicate: true, deliveryId: existing.id, status: existing.status } };
    }
    const deliveryId = randomUUID();
    try {
      this.db
        .prepare(`INSERT INTO webhook_deliveries (id, trigger_id, delivery_key, status, http_status, body_size, source_ip, result, error, created_at) VALUES (?, ?, ?, 'queued', 202, ?, ?, '', '', ?)`)
        .run(deliveryId, row.id, deliveryKey, input.rawBody.length, String(input.sourceIp ?? "").slice(0, 80), now);
    } catch {
      // Unique key race: treat as a duplicate delivery.
      const existing = this.db.prepare(`SELECT id FROM webhook_deliveries WHERE trigger_id = ? AND delivery_key = ?`).get(row.id, deliveryKey) as Row | undefined;
      if (existing) return { status: 202, body: { accepted: true, duplicate: true, deliveryId: existing.id } };
      throw new AppError(500, "Could not record the delivery.");
    }
    this.db.prepare(`UPDATE webhook_triggers SET last_delivery_at = ?, updated_at = ? WHERE id = ?`).run(now, now, row.id);
    this.audit("webhook.delivery_accepted", `Webhook “${row.name}” accepted a delivery.`, { triggerId: row.id, deliveryId, deliveryKey: deliveryKey || null });
    this.triggerEvent("delivery", row.id, "Webhook delivery accepted", { deliveryId });
    this.events.publish("automation.updated", { area: "webhook", action: "delivery", triggerId: row.id, deliveryId });
    setImmediate(() => void this.executeDelivery(deliveryId, row.id, row.bot_id, prompt).catch(() => undefined));
    return { status: 202, body: { accepted: true, deliveryId, status: "queued" } };
  }
  testTrigger(id: string, payload?: unknown): Record<string, any> {
    const row = this.raw(id);
    const now = Date.now();
    const raw = Buffer.from(JSON.stringify(payload ?? { event: "test", message: "OpenCrew webhook test" }), "utf8");
    const deliveryId = randomUUID();
    this.db
      .prepare(`INSERT INTO webhook_deliveries (id, trigger_id, delivery_key, status, http_status, body_size, source_ip, result, error, created_at) VALUES (?, ?, '', 'queued', 202, ?, 'owner-test', '', '', ?)`)
      .run(deliveryId, row.id, raw.length, now);
    const paused = row.bot_id ? this.pauser.effective(row.bot_id) : { paused: false, reason: "" };
    if (paused.paused) {
      this.db.prepare(`UPDATE webhook_deliveries SET status = 'blocked_paused', http_status = 409, error = ?, finished_at = ? WHERE id = ?`).run(`Paused: ${paused.reason}`, now, deliveryId);
      return this.deliveries(id, 1).find((d) => d.id === deliveryId) ?? {};
    }
    const prompt = row.prompt_template ? String(row.prompt_template).replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key) => String(safePathValue(payload ?? {}, key) ?? "")) : `${row.prompt}\n\nWebhook test payload:\n${raw.toString("utf8")}`;
    void this.executeDelivery(deliveryId, id, row.bot_id, prompt).catch(() => undefined);
    return this.deliveries(id, 10).find((d) => d.id === deliveryId) ?? {};
  }
  private async executeDelivery(deliveryId: string, triggerId: string, botId: string | null, prompt: string): Promise<void> {
    const started = Date.now();
    try {
      const trigger = this.raw(triggerId);
      if (!trigger.enabled) throw new Error("This webhook trigger is disabled.");
      if (!botId) throw new Error("This webhook trigger has no bot.");
      const paused = this.pauser.effective(botId);
      if (paused.paused) {
        this.db.prepare(`UPDATE webhook_deliveries SET status = 'blocked_paused', http_status = 409, error = ?, finished_at = ? WHERE id = ?`).run(`Paused: ${paused.reason}`, Date.now(), deliveryId);
        return;
      }
      const thread = this.store.createThread(botId, `Webhook: ${String(trigger.name).slice(0, 80)}`);
      if (trigger.project_id) {
        try {
          this.db.prepare(`INSERT OR IGNORE INTO project_threads (project_id, thread_id, created_at) VALUES (?, ?, ?)`).run(trigger.project_id, thread.id, Date.now());
        } catch {
          // optional
        }
      }
      this.db.prepare(`UPDATE webhook_deliveries SET thread_id = ? WHERE id = ?`).run(thread.id, deliveryId);
      this.runtime.enqueueUserMessage({ threadId: thread.id, content: `[Webhook: ${trigger.name}]\n\n${prompt}` });
      const timeoutMs = Math.max(1000, Number(this.store.getSetting("webhooks.run_timeout_ms")) || 120_000);
      const out = await waitForThreadIdle(this.db, this.runtime, thread.id, timeoutMs);
      const status = out.jobStatus === "done" ? "done" : out.jobStatus === "cancelled" ? "cancelled" : "failed";
      const finished = Date.now();
      const error = status === "done" ? "" : redactSecrets(out.error || `Turn ${out.jobStatus}.`).slice(0, 500);
      this.db.prepare(`UPDATE webhook_deliveries SET status = ?, result = ?, error = ?, finished_at = ? WHERE id = ?`).run(status, JSON.stringify({ durationMs: finished - started, threadId: thread.id, outputPreview: out.assistantText.slice(0, 500) }), error, finished, deliveryId);
      this.triggerEvent(status, triggerId, status === "done" ? "Webhook delivery finished" : `Webhook delivery ${status}`, { deliveryId, threadId: thread.id });
      this.events.publish("automation.updated", { area: "webhook", action: "delivery_finished", triggerId, deliveryId, status });
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : "Webhook delivery failed.").slice(0, 500);
      this.db.prepare(`UPDATE webhook_deliveries SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`).run(message, Date.now(), deliveryId);
      this.triggerEvent("failed", triggerId, `Webhook delivery failed: ${message.slice(0, 120)}`, { deliveryId });
      this.events.publish("automation.updated", { area: "webhook", action: "delivery_finished", triggerId, deliveryId, status: "failed" });
    }
  }
  triggerEvents(triggerType: string, triggerId: string, limit = 50): Record<string, any>[] {
    return (this.db.prepare(`SELECT * FROM trigger_events WHERE trigger_type = ? AND trigger_id = ? ORDER BY created_at DESC LIMIT ?`).all(triggerType, triggerId, Math.min(Math.max(limit, 1), 200)) as Row[]).map((e) => ({
      id: e.id,
      triggerType: e.trigger_type,
      triggerId: e.trigger_id,
      action: e.action,
      summary: e.summary,
      data: (() => { try { return JSON.parse(e.data ?? "{}"); } catch { return {}; } })(),
      createdAt: e.created_at,
    }));
  }
}
