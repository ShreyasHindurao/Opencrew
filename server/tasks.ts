import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  Handoff,
  Task,
  TaskAssignment,
  TaskCandidate,
  TaskCheckpoint,
  TaskReview,
  TaskStatus,
} from "../shared/types.ts";
import { AppError, Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { ActivityService } from "./activity.ts";
import { redactSecrets } from "./redact.ts";

type Row = Record<string, any>;

export const MAX_PLAN_TASKS = 25;
export const MAX_TASK_DEPTH = 4;
export const DEFAULT_REWORK_LIMIT = 2;

const TASK_STATUSES: TaskStatus[] = ["pending", "ready", "running", "review", "done", "failed", "cancelled", "recovering"];

export interface PlanTaskInput {
  title: string;
  objective: string;
  acceptanceCriteria: string;
  assigneeBotId: string | null;
  dependsOn: number[];
  priority: number;
}

export interface ParsedPlan {
  tasks: PlanTaskInput[];
}

export function validatePlan(raw: unknown): ParsedPlan {
  if (!raw || typeof raw !== "object") throw new AppError(400, "The plan must be a JSON object with a tasks array.");
  const obj = raw as { tasks?: unknown };
  const list = Array.isArray(raw) ? (raw as unknown[]) : Array.isArray(obj.tasks) ? obj.tasks : null;
  if (!list || list.length === 0) throw new AppError(400, "The plan needs at least one task.");
  if (list.length > MAX_PLAN_TASKS) throw new AppError(400, `The plan has too many tasks (limit ${MAX_PLAN_TASKS}).`);
  const out: PlanTaskInput[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object") throw new AppError(400, `Plan task ${i + 1} is not an object.`);
    const title = String(item.title ?? "").trim();
    const objective = String(item.objective ?? item.description ?? "").trim();
    if (!title) throw new AppError(400, `Plan task ${i + 1} needs a title.`);
    if (title.length > 160) throw new AppError(400, `Plan task ${i + 1} has a title that is too long.`);
    if (!objective) throw new AppError(400, `Plan task ${i + 1} needs an objective.`);
    const rawDeps = Array.isArray(item.dependsOn) ? item.dependsOn : Array.isArray(item.depends_on) ? item.depends_on : [];
    const deps: number[] = [];
    for (const d of rawDeps) {
      if (typeof d === "string" && /^\d+$/.test(d)) {
        deps.push(Number(d));
      } else if (typeof d === "number" && Number.isInteger(d)) {
        deps.push(d);
      } else {
        throw new AppError(400, `Plan task ${i + 1} has an invalid dependency. Use task indexes (0-based numbers).`);
      }
    }
    for (const d of deps) {
      if (d < 0 || d >= list.length) throw new AppError(400, `Plan task ${i + 1} depends on a task that is not in the plan.`);
      if (d === i) throw new AppError(400, `Plan task ${i + 1} depends on itself.`);
    }
    const priorityRaw = Number(item.priority ?? 2);
    const priority = Number.isFinite(priorityRaw) ? Math.max(1, Math.min(3, Math.round(priorityRaw))) : 2;
    out.push({
      title,
      objective,
      acceptanceCriteria: String(item.acceptanceCriteria ?? item.acceptance_criteria ?? "").trim(),
      assigneeBotId: typeof item.assigneeBotId === "string" && item.assigneeBotId.trim() ? item.assigneeBotId.trim() : null,
      dependsOn: [...new Set(deps)].sort((a, b) => a - b),
      priority,
    });
  }
  // Cycle detection (DFS with colours).
  const state = new Array<number>(out.length).fill(0);
  const visit = (i: number) => {
    if (state[i] === 1) throw new AppError(400, "The plan has a dependency cycle.");
    if (state[i] === 2) return;
    state[i] = 1;
    for (const d of out[i].dependsOn) visit(d);
    state[i] = 2;
  };
  for (let i = 0; i < out.length; i++) visit(i);
  return { tasks: out };
}

export function parsePlanJson(text: string): ParsedPlan {
  const raw = String(text ?? "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const fenced = raw.replace(/```(?:json)?/gi, "").trim();
    const start = fenced.indexOf("{");
    const end = fenced.lastIndexOf("}");
    if (start < 0 || end <= start) throw new AppError(400, "The model did not return valid JSON for the plan.");
    try {
      parsed = JSON.parse(fenced.slice(start, end + 1));
    } catch {
      throw new AppError(400, "The model did not return valid JSON for the plan.");
    }
  }
  return validatePlan(parsed);
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "you", "are", "not", "use", "using",
  "task", "make", "write", "create", "about", "all", "per", "one", "two", "have", "has", "will", "can",
  "should", "must", "then", "than", "also", "each", "their", "there", "when", "what", "who", "how", "why",
]);

export function tokenize(text: string): Set<string> {
  return new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 2 && !STOP_WORDS.has(t)),
  );
}

function sanitizeState(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeState);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/password|secret|apikey|api_key|token|authorization|credential/i.test(k)) continue;
      out[k] = sanitizeState(v);
    }
    return out;
  }
  return value;
}

export class TaskService {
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

  // ── Reads ───────────────────────────────────────────────────
  private dependsOn(taskId: string): string[] {
    const rows = this.db.prepare(`SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ? ORDER BY depends_on_task_id ASC`).all(taskId) as {
      depends_on_task_id: string;
    }[];
    return rows.map((r) => r.depends_on_task_id);
  }

  toTask(r: Row): Task {
    return {
      id: r.id,
      title: r.title,
      objective: r.objective,
      acceptanceCriteria: r.acceptance_criteria,
      status: r.status,
      priority: r.priority,
      dueAt: r.due_at ?? null,
      parentTaskId: r.parent_task_id ?? null,
      rootTaskId: r.root_task_id,
      depth: r.depth,
      roomId: r.room_id ?? null,
      departmentId: r.department_id ?? null,
      projectId: r.project_id ?? null,
      assigneeBotId: r.assignee_bot_id ?? null,
      reviewerBotId: r.reviewer_bot_id ?? null,
      authorBotId: r.author_bot_id ?? null,
      threadId: r.thread_id ?? null,
      result: r.result ?? "",
      error: r.error ?? "",
      reworkCount: r.rework_count,
      reworkLimit: r.rework_limit,
      waiveReview: Boolean(r.waive_review),
      dependsOn: this.dependsOn(r.id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      startedAt: r.started_at ?? null,
      completedAt: r.completed_at ?? null,
    };
  }

  getTaskRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Task not found.");
    return row;
  }

  getTask(id: string): Task {
    return this.toTask(this.getTaskRow(id));
  }

  listTasks(filters: {
    rootId?: string;
    status?: string;
    assigneeBotId?: string;
    roomId?: string;
    departmentId?: string;
    projectId?: string;
    parentTaskId?: string;
    limit?: number;
  } = {}): Task[] {
    const where: string[] = [];
    const args: any[] = [];
    if (filters.rootId) {
      where.push(`root_task_id = ?`);
      args.push(filters.rootId);
    }
    if (filters.status) {
      const statuses = filters.status.split(",").map((s) => s.trim()).filter(Boolean);
      if (statuses.length) {
        where.push(`status IN (${statuses.map(() => "?").join(",")})`);
        args.push(...statuses);
      }
    }
    if (filters.assigneeBotId) {
      where.push(`assignee_bot_id = ?`);
      args.push(filters.assigneeBotId);
    }
    if (filters.roomId) {
      where.push(`room_id = ?`);
      args.push(filters.roomId);
    }
    if (filters.departmentId) {
      where.push(`department_id = ?`);
      args.push(filters.departmentId);
    }
    if (filters.projectId) {
      where.push(`project_id = ?`);
      args.push(filters.projectId);
    }
    if (filters.parentTaskId) {
      where.push(`parent_task_id = ?`);
      args.push(filters.parentTaskId);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(300, Number(filters.limit) || 200));
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${whereSql} ORDER BY priority DESC, created_at ASC LIMIT ?`)
      .all(...args, limit) as Row[];
    return rows.map((r) => this.toTask(r));
  }

  childrenOf(taskId: string): Task[] {
    return this.listTasks({ parentTaskId: taskId });
  }

  // ── Create / update ─────────────────────────────────────────
  createTask(input: {
    title: string;
    objective?: string;
    acceptanceCriteria?: string;
    assigneeBotId?: string | null;
    reviewerBotId?: string | null;
    priority?: number;
    dueAt?: number | null;
    parentTaskId?: string | null;
    roomId?: string | null;
    departmentId?: string | null;
    authorBotId?: string | null;
    reworkLimit?: number;
    waiveReview?: boolean;
    dependsOn?: string[];
    status?: TaskStatus;
  }): Task {
    const title = String(input.title ?? "").trim();
    if (!title) throw new AppError(400, "A task needs a title.");
    if (title.length > 160) throw new AppError(400, "Use a shorter task title (160 characters or less).");
    const objective = String(input.objective ?? title).trim() || title;
    const parent = input.parentTaskId ? this.getTaskRow(input.parentTaskId) : null;
    const id = randomUUID();
    const rootTaskId = parent ? parent.root_task_id : id;
    const depth = parent ? Number(parent.depth) + 1 : 0;
    if (depth > MAX_TASK_DEPTH) throw new AppError(400, `Task plans can be nested ${MAX_TASK_DEPTH} levels deep at most.`);
    if (parent) {
      const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE root_task_id = ?`).get(rootTaskId) as { c: number }).c;
      if (count >= MAX_PLAN_TASKS) throw new AppError(400, `This plan already has ${MAX_PLAN_TASKS} tasks. Split it into a new goal.`);
    }
    const assigneeBotId = input.assigneeBotId ? String(input.assigneeBotId) : null;
    let reviewerBotId = input.reviewerBotId ? String(input.reviewerBotId) : null;
    if (assigneeBotId) this.requireActiveBot(assigneeBotId);
    if (reviewerBotId) this.requireActiveBot(reviewerBotId);
    if (reviewerBotId && assigneeBotId && reviewerBotId === assigneeBotId && !input.waiveReview) {
      reviewerBotId = null;
    }
    const dependsOn = [...new Set((input.dependsOn ?? []).map(String))];
    for (const dep of dependsOn) {
      if (dep === id) throw new AppError(400, "A task cannot depend on itself.");
      this.getTaskRow(dep);
    }
    if (this.wouldCreateCycle(id, dependsOn)) throw new AppError(400, "That dependency would create a cycle.");
    const deps = dependsOn.map((d) => this.getTaskRow(d));
    const status: TaskStatus = input.status ?? (deps.every((d) => d.status === "done") ? "ready" : "pending");
    const now = Date.now();
    const priorityRaw = Number(input.priority ?? 2);
    const priority = Number.isFinite(priorityRaw) ? Math.max(1, Math.min(3, Math.round(priorityRaw))) : 2;
    const reworkLimitRaw = Number(input.reworkLimit ?? DEFAULT_REWORK_LIMIT);
    const reworkLimit = Number.isFinite(reworkLimitRaw) ? Math.max(0, Math.min(10, Math.round(reworkLimitRaw))) : DEFAULT_REWORK_LIMIT;
    const roomId = input.roomId ?? (parent ? parent.room_id : null) ?? null;
    const departmentId = input.departmentId ?? (parent ? parent.department_id : null) ?? null;
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, objective, acceptance_criteria, status, priority, due_at, parent_task_id, root_task_id, depth,
          room_id, department_id, assignee_bot_id, reviewer_bot_id, author_bot_id, rework_limit, waive_review, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        objective,
        String(input.acceptanceCriteria ?? "").trim(),
        status,
        priority,
        input.dueAt ?? null,
        parent ? parent.id : null,
        rootTaskId,
        depth,
        roomId,
        departmentId,
        assigneeBotId,
        reviewerBotId,
        input.authorBotId ?? null,
        reworkLimit,
        input.waiveReview ? 1 : 0,
        now,
        now,
      );
    for (const dep of dependsOn) {
      this.db.prepare(`INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)`).run(id, dep);
    }
    const task = this.getTask(id);
    this.events.publish("task.created", { task });
    this.activity.log({
      type: "task.created",
      actorBotId: input.authorBotId ?? null,
      taskId: id,
      roomId,
      summary: `Task created: ${title}`,
      data: { status },
    });
    return task;
  }

  private requireActiveBot(botId: string): void {
    const bot = this.store.getBot(botId);
    if (bot.deletedAt || bot.archived) throw new AppError(400, `${bot.name} is not available for work.`);
  }

  updateTask(
    id: string,
    patch: Partial<
      Pick<
        Task,
        | "title"
        | "objective"
        | "acceptanceCriteria"
        | "status"
        | "priority"
        | "dueAt"
        | "assigneeBotId"
        | "reviewerBotId"
        | "result"
        | "error"
        | "threadId"
        | "waiveReview"
        | "reworkLimit"
        | "reworkCount"
        | "roomId"
        | "departmentId"
      >
    >,
  ): Task {
    const task = this.getTask(id);
    const status = patch.status !== undefined ? patch.status : task.status;
    if (!TASK_STATUSES.includes(status)) throw new AppError(400, "Unknown task status.");
    const title = patch.title !== undefined ? String(patch.title).trim() : task.title;
    if (!title) throw new AppError(400, "A task needs a title.");
    let assigneeBotId = patch.assigneeBotId !== undefined ? (patch.assigneeBotId ? String(patch.assigneeBotId) : null) : task.assigneeBotId;
    let reviewerBotId = patch.reviewerBotId !== undefined ? (patch.reviewerBotId ? String(patch.reviewerBotId) : null) : task.reviewerBotId;
    if (assigneeBotId) this.requireActiveBot(assigneeBotId);
    if (reviewerBotId) this.requireActiveBot(reviewerBotId);
    const waiveReview = patch.waiveReview ?? task.waiveReview;
    const reworkCount = patch.reworkCount !== undefined ? Math.max(0, Math.round(Number(patch.reworkCount) || 0)) : task.reworkCount;
    if (reviewerBotId && assigneeBotId && reviewerBotId === assigneeBotId) {
      if (waiveReview) {
        // Explicit waiver allows the same bot to review.
      } else if (patch.assigneeBotId !== undefined) {
        reviewerBotId = null;
      } else if (patch.reviewerBotId !== undefined) {
        throw new AppError(400, "The reviewer must be a different bot from the assignee.");
      }
    }
    const now = Date.now();
    let startedAt = task.startedAt;
    let completedAt = task.completedAt;
    if (status === "running" && task.status !== "running") startedAt = now;
    if ((status === "done" || status === "failed" || status === "cancelled") && task.status !== status) completedAt = now;
    if (status !== "done" && status !== "failed" && status !== "cancelled") completedAt = null;
    this.db
      .prepare(
        `UPDATE tasks SET title=?, objective=?, acceptance_criteria=?, status=?, priority=?, due_at=?, assignee_bot_id=?, reviewer_bot_id=?,
          result=?, error=?, thread_id=?, waive_review=?, rework_limit=?, rework_count=?, room_id=?, department_id=?, started_at=?, completed_at=?, updated_at=? WHERE id=?`,
      )
      .run(
        title,
        patch.objective !== undefined ? String(patch.objective) : task.objective,
        patch.acceptanceCriteria !== undefined ? String(patch.acceptanceCriteria) : task.acceptanceCriteria,
        status,
        patch.priority !== undefined ? Math.max(1, Math.min(3, Math.round(Number(patch.priority) || 2))) : task.priority,
        patch.dueAt !== undefined ? patch.dueAt : task.dueAt,
        assigneeBotId,
        reviewerBotId,
        patch.result !== undefined ? String(patch.result) : task.result,
        patch.error !== undefined ? String(patch.error) : task.error,
        patch.threadId !== undefined ? patch.threadId : task.threadId,
        waiveReview ? 1 : 0,
        patch.reworkLimit !== undefined ? Math.max(0, Math.min(10, Math.round(Number(patch.reworkLimit) || 0))) : task.reworkLimit,
        reworkCount,
        patch.roomId !== undefined ? patch.roomId : task.roomId,
        patch.departmentId !== undefined ? patch.departmentId : task.departmentId,
        startedAt,
        completedAt,
        now,
        id,
      );
    const updated = this.getTask(id);
    this.events.publish("task.updated", { task: updated });
    if (patch.status !== undefined && patch.status !== task.status) {
      this.activity.log({
        type: `task.${patch.status}`,
        actorBotId: null,
        taskId: id,
        roomId: updated.roomId,
        summary: `Task “${updated.title}” is now ${updated.status}.`,
        data: { from: task.status, to: updated.status },
      });
    }
    if (patch.assigneeBotId !== undefined && patch.assigneeBotId !== task.assigneeBotId) {
      const name = assigneeBotId ? this.botName(assigneeBotId) : "nobody";
      this.activity.log({
        type: "task.assigned",
        actorBotId: null,
        taskId: id,
        roomId: updated.roomId,
        summary: `Task “${updated.title}” assigned to ${name}.`,
        data: { assigneeBotId },
      });
    }
    return updated;
  }

  private botName(botId: string): string {
    try {
      return this.store.getBot(botId).name;
    } catch {
      return "Unknown bot";
    }
  }

  // ── Dependencies ────────────────────────────────────────────
  wouldCreateCycle(taskId: string, newDeps: string[]): boolean {
    if (newDeps.includes(taskId)) return true;
    const stack = [...newDeps];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === taskId) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const rows = this.db.prepare(`SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?`).all(cur) as {
        depends_on_task_id: string;
      }[];
      for (const r of rows) stack.push(r.depends_on_task_id);
    }
    return false;
  }

  addDependency(taskId: string, dependsOnTaskId: string): Task {
    const task = this.getTask(taskId);
    if (taskId === dependsOnTaskId) throw new AppError(400, "A task cannot depend on itself.");
    this.getTask(dependsOnTaskId);
    if (this.wouldCreateCycle(taskId, [dependsOnTaskId])) throw new AppError(400, "That dependency would create a cycle.");
    this.db.prepare(`INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)`).run(taskId, dependsOnTaskId);
    const deps = this.dependsOn(taskId);
    const allDone = deps.every((d) => this.getTaskRow(d).status === "done");
    if (task.status === "pending" && allDone) return this.updateTask(taskId, { status: "ready" });
    const updated = this.getTask(taskId);
    this.events.publish("task.updated", { task: updated });
    return updated;
  }

  removeDependency(taskId: string, dependsOnTaskId: string): Task {
    this.getTask(taskId);
    this.db.prepare(`DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?`).run(taskId, dependsOnTaskId);
    const task = this.getTask(taskId);
    const deps = task.dependsOn.map((d) => this.getTaskRow(d));
    if (task.status === "pending" && deps.every((d) => d.status === "done")) return this.updateTask(taskId, { status: "ready" });
    this.events.publish("task.updated", { task });
    return task;
  }

  /** Blocked dependencies that are not done yet, with reasons. */
  blockedBy(task: Task): { id: string; title: string; status: string }[] {
    const out: { id: string; title: string; status: string }[] = [];
    for (const d of task.dependsOn) {
      try {
        const t = this.getTask(d);
        if (t.status !== "done") out.push({ id: t.id, title: t.title, status: t.status });
      } catch {
        // Missing dependency rows are ignored.
      }
    }
    return out;
  }

  // ── Selection ───────────────────────────────────────────────
  rankCandidates(
    task: { title: string; objective: string; acceptanceCriteria?: string; departmentId?: string | null; roomId?: string | null },
    opts: { excludeBotIds?: string[]; allowChief?: boolean } = {},
  ): TaskCandidate[] {
    const exclude = new Set(opts.excludeBotIds ?? []);
    const bots = this.store.listBots().filter((b) => !b.deletedAt && !b.archived);
    let departmentId = task.departmentId ?? null;
    if (!departmentId && task.roomId) {
      const room = this.db.prepare(`SELECT department_id FROM rooms WHERE id = ?`).get(task.roomId) as { department_id: string | null } | undefined;
      departmentId = room?.department_id ?? null;
    }
    const deptBots = new Set<string>();
    if (departmentId) {
      const rows = this.db.prepare(`SELECT bot_id FROM department_members WHERE department_id = ?`).all(departmentId) as { bot_id: string }[];
      for (const r of rows) deptBots.add(r.bot_id);
    }
    const taskText = `${task.title} ${task.objective} ${task.acceptanceCriteria ?? ""}`;
    const taskTokens = tokenize(taskText);
    const taskLower = taskText.toLowerCase();
    const fileIntent = /\b(file|files|read|notes|workspace|document|documents)\b/.test(taskLower);
    const candidates: TaskCandidate[] = [];
    for (const bot of bots) {
      if (exclude.has(bot.id)) continue;
      if (bot.isChief && !opts.allowChief) continue;
      let score = 0;
      const reasons: string[] = [];
      const roleTokens = tokenize(`${bot.role} ${bot.name}`);
      const roleHits = [...roleTokens].filter((t) => taskTokens.has(t));
      if (roleHits.length) {
        score += Math.min(8, roleHits.length * 4);
        reasons.push(`Role matches: ${roleHits.slice(0, 3).join(", ")}`);
      }
      const skillTokens = tokenize(`${bot.description} ${bot.personality} ${bot.soul}`);
      const skillHits = [...skillTokens].filter((t) => taskTokens.has(t));
      if (skillHits.length) {
        score += Math.min(6, skillHits.length * 2);
        reasons.push(`Skills mention: ${skillHits.slice(0, 3).join(", ")}`);
      }
      if (deptBots.has(bot.id)) {
        score += 3;
        reasons.push("In the task department");
      }
      if (fileIntent) {
        score += 1;
        reasons.push("Can use the workspace file tool");
      }
      if (bot.model) {
        score += 1;
        reasons.push("Has a model override");
      }
      const running = (
        this.db
          .prepare(`SELECT COUNT(*) AS c FROM tasks WHERE assignee_bot_id = ? AND status IN ('running','review','recovering')`)
          .get(bot.id) as { c: number }
      ).c;
      const waiting = (
        this.db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE assignee_bot_id = ? AND status IN ('ready','pending')`).get(bot.id) as { c: number }
      ).c;
      if (running > 0) {
        score -= Math.min(6, running * 4);
        reasons.push(`Busy with ${running} task${running === 1 ? "" : "s"}`);
      } else {
        score += 2;
        reasons.push("Available now");
      }
      if (waiting > 0) {
        score -= Math.min(2, waiting);
        reasons.push(`${waiting} waiting task${waiting === 1 ? "" : "s"}`);
      }
      candidates.push({ botId: bot.id, name: bot.name, role: bot.role, score, reasons });
    }
    candidates.sort((a, b) => b.score - a.score || a.botId.localeCompare(b.botId));
    return candidates;
  }

  recordAssignments(taskId: string, candidates: TaskCandidate[], chosenId: string | null): void {
    const now = Date.now();
    const insert = this.db.prepare(
      `INSERT INTO task_assignments (id, task_id, bot_id, score, reasons, chosen, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of candidates) {
      insert.run(randomUUID(), taskId, c.botId, c.score, JSON.stringify(c.reasons), c.botId === chosenId ? 1 : 0, now);
    }
  }

  listAssignments(taskId: string): TaskAssignment[] {
    const rows = this.db.prepare(`SELECT * FROM task_assignments WHERE task_id = ? ORDER BY chosen DESC, created_at DESC, rowid DESC`).all(taskId) as Row[];
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      botId: r.bot_id,
      score: r.score,
      reasons: JSON.parse(r.reasons ?? "[]"),
      chosen: Boolean(r.chosen),
      createdAt: r.created_at,
    }));
  }

  setAssignee(taskId: string, botId: string, opts: { manual?: boolean; candidates?: TaskCandidate[] } = {}): Task {
    const task = this.getTask(taskId);
    this.requireActiveBot(botId);
    const candidates = opts.candidates ?? this.rankCandidates(task, { allowChief: true });
    let list = candidates;
    let chosen = candidates.find((c) => c.botId === botId);
    if (!chosen) {
      chosen = { botId, name: this.botName(botId), role: "", score: 0, reasons: ["Manual override"] };
      list = [...candidates, chosen];
    } else if (opts.manual) {
      chosen = { ...chosen, reasons: ["Manual override", ...chosen.reasons.filter((r) => r !== "Manual override")] };
      list = candidates.map((c) => (c.botId === botId ? chosen! : c));
    }
    this.recordAssignments(taskId, list, botId);
    const updated = this.updateTask(taskId, { assigneeBotId: botId });
    this.activity.log({
      type: "task.assigned",
      actorBotId: null,
      taskId,
      roomId: updated.roomId,
      summary: `${opts.manual ? "Manual override: " : ""}Assigned “${updated.title}” to ${chosen?.name ?? this.botName(botId)}${
        chosen?.reasons?.length ? ` (${chosen.reasons.join("; ")})` : ""
      }.`,
      data: { assigneeBotId: botId, reasons: chosen?.reasons ?? [], manual: Boolean(opts.manual) },
    });
    return updated;
  }

  autoAssign(task: Task): Task | null {
    const candidates = this.rankCandidates(task);
    if (candidates.length === 0) return null;
    const chosen = candidates[0];
    this.recordAssignments(task.id, candidates, chosen.botId);
    const updated = this.updateTask(task.id, { assigneeBotId: chosen.botId });
    this.activity.log({
      type: "task.assigned",
      actorBotId: null,
      taskId: task.id,
      roomId: updated.roomId,
      summary: `Selected ${chosen.name} for “${updated.title}”: ${chosen.reasons.join("; ") || "best available score"}.`,
      data: { assigneeBotId: chosen.botId, score: chosen.score, reasons: chosen.reasons, candidates: candidates.map((c) => ({ botId: c.botId, score: c.score })) },
    });
    return updated;
  }

  // ── Checkpoints ─────────────────────────────────────────────
  saveCheckpoint(taskId: string, runId: string, step: string, state: Record<string, unknown>): TaskCheckpoint {
    const safe = sanitizeState(state ?? {});
    const text = redactSecrets(JSON.stringify(safe));
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO task_checkpoints (id, task_id, run_id, step, state, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, taskId, runId, step, text, now);
    return { id, taskId, runId, step, state: JSON.parse(text) as Record<string, unknown>, createdAt: now };
  }

  listCheckpoints(taskId: string): TaskCheckpoint[] {
    const rows = this.db.prepare(`SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100`).all(taskId) as Row[];
    return rows.map((r) => {
      let state: Record<string, unknown> = {};
      try {
        state = JSON.parse(r.state ?? "{}");
      } catch {
        state = {};
      }
      return { id: r.id, taskId: r.task_id, runId: r.run_id, step: r.step, state, createdAt: r.created_at };
    });
  }

  /** Side-effect ledger for a task thread. Read-only tools are safe to replay. */
  toolLedger(threadId: string | null): { name: string; state: string; sideEffect: "read" | "write" | "uncertain" }[] {
    if (!threadId) return [];
    const rows = this.db
      .prepare(`SELECT tool_name, tool_state FROM messages WHERE thread_id = ? AND kind = 'tool' ORDER BY created_at ASC`)
      .all(threadId) as { tool_name: string | null; tool_state: string | null }[];
    const readOnly = new Set(["workspace_read", "list_team", "create_task_plan", "ask_user", "list_tasks", "get_task", "search_tools", "list_project_files", "read_team_file", "memory_search"]);
    return rows.map((r) => ({
      name: r.tool_name ?? "unknown",
      state: r.tool_state ?? "unknown",
      sideEffect: readOnly.has(r.tool_name ?? "") ? "read" : "write",
    }));
  }

  // ── Reviews ─────────────────────────────────────────────────
  addReview(
    taskId: string,
    input: { reviewerBotId?: string | null; verdict: string; rubric?: Record<string, number> | null; comments?: string },
  ): TaskReview {
    this.getTaskRow(taskId);
    if (!["pass", "rework", "fail"].includes(input.verdict)) throw new AppError(400, "Review verdict must be pass, rework or fail.");
    const id = randomUUID();
    const now = Date.now();
    const rubric = input.rubric ?? null;
    this.db
      .prepare(`INSERT INTO task_reviews (id, task_id, reviewer_bot_id, verdict, rubric, comments, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, taskId, input.reviewerBotId ?? null, input.verdict, rubric ? JSON.stringify(rubric) : null, String(input.comments ?? ""), now);
    const review: TaskReview = {
      id,
      taskId,
      reviewerBotId: input.reviewerBotId ?? null,
      verdict: input.verdict as TaskReview["verdict"],
      rubric,
      comments: String(input.comments ?? ""),
      createdAt: now,
    };
    this.events.publish("task.reviewed", { review });
    this.activity.log({
      type: "review.completed",
      actorBotId: input.reviewerBotId ?? null,
      taskId,
      summary: `Review verdict: ${review.verdict}.`,
      data: { reviewId: id, verdict: review.verdict, rubric, comments: review.comments.slice(0, 500) },
    });
    return review;
  }

  listReviews(taskId: string): TaskReview[] {
    const rows = this.db.prepare(`SELECT * FROM task_reviews WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`).all(taskId) as Row[];
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      reviewerBotId: r.reviewer_bot_id ?? null,
      verdict: r.verdict,
      rubric: r.rubric ? JSON.parse(r.rubric) : null,
      comments: r.comments,
      createdAt: r.created_at,
    }));
  }

  // ── Handoffs ────────────────────────────────────────────────
  private handoffFromRow(r: Row): Handoff {
    return {
      id: r.id,
      taskId: r.task_id,
      taskTitle: r.task_title ?? undefined,
      fromBotId: r.from_bot_id,
      toBotId: r.to_bot_id,
      mode: r.mode,
      status: r.status,
      message: r.message ?? "",
      parentThreadId: r.parent_thread_id ?? null,
      childThreadId: r.child_thread_id ?? null,
      result: r.result ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  createHandoff(input: {
    taskId: string;
    fromBotId: string;
    toBotId: string;
    mode: "delegate" | "handoff";
    status: Handoff["status"];
    message?: string;
    parentThreadId?: string | null;
  }): Handoff {
    this.getTaskRow(input.taskId);
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO handoffs (id, task_id, from_bot_id, to_bot_id, mode, status, message, parent_thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.taskId, input.fromBotId, input.toBotId, input.mode, input.status, input.message ?? "", input.parentThreadId ?? null, now, now);
    const handoff = this.getHandoff(id);
    this.events.publish("handoff.created", { handoff });
    this.activity.log({
      type: input.mode === "delegate" ? "task.delegated" : "task.handoff",
      actorBotId: input.fromBotId,
      taskId: input.taskId,
      threadId: input.parentThreadId ?? null,
      summary:
        input.mode === "delegate"
          ? `${this.botName(input.fromBotId)} delegated “${handoff.taskTitle ?? "a task"}” to ${this.botName(input.toBotId)}.`
          : `${this.botName(input.fromBotId)} offered a handoff of “${handoff.taskTitle ?? "a task"}” to ${this.botName(input.toBotId)}.`,
      data: { handoffId: id, mode: input.mode, status: input.status },
    });
    return handoff;
  }

  getHandoff(id: string): Handoff {
    const row = this.db
      .prepare(
        `SELECT h.*, t.title AS task_title FROM handoffs h LEFT JOIN tasks t ON t.id = h.task_id WHERE h.id = ?`,
      )
      .get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Handoff not found.");
    return this.handoffFromRow(row);
  }

  updateHandoff(
    id: string,
    patch: { status?: Handoff["status"]; result?: string | null; childThreadId?: string | null },
  ): Handoff {
    const h = this.getHandoff(id);
    const status = patch.status ?? h.status;
    if (!["offered", "accepted", "running", "returned", "declined", "failed"].includes(status)) {
      throw new AppError(400, "Unknown handoff status.");
    }
    this.db
      .prepare(`UPDATE handoffs SET status=?, result=?, child_thread_id=?, updated_at=? WHERE id=?`)
      .run(
        status,
        patch.result !== undefined ? patch.result : h.result,
        patch.childThreadId !== undefined ? patch.childThreadId : h.childThreadId,
        Date.now(),
        id,
      );
    const updated = this.getHandoff(id);
    this.events.publish("handoff.updated", { handoff: updated });
    return updated;
  }

  listHandoffs(filters: { threadId?: string; taskId?: string; status?: string; limit?: number } = {}): Handoff[] {
    const where: string[] = [];
    const args: any[] = [];
    if (filters.threadId) {
      where.push(`h.parent_thread_id = ?`);
      args.push(filters.threadId);
    }
    if (filters.taskId) {
      where.push(`h.task_id = ?`);
      args.push(filters.taskId);
    }
    if (filters.status) {
      const statuses = filters.status.split(",").map((s) => s.trim()).filter(Boolean);
      if (statuses.length) {
        where.push(`h.status IN (${statuses.map(() => "?").join(",")})`);
        args.push(...statuses);
      }
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Number(filters.limit) || 100));
    const rows = this.db
      .prepare(`SELECT h.*, t.title AS task_title FROM handoffs h LEFT JOIN tasks t ON t.id = h.task_id ${whereSql} ORDER BY h.created_at DESC LIMIT ?`)
      .all(...args, limit) as Row[];
    return rows.map((r) => this.handoffFromRow(r));
  }
}
