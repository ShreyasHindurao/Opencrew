import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ActivityEvent,
  Bot,
  Brief,
  BriefSettings,
  DecisionRecord,
  Handoff,
  Room,
  RoomMessage,
  RoutingSettings,
  Task,
  TaskCandidate,
} from "../shared/types.ts";
import { AppError, Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { TurnRuntime } from "./runtime.ts";
import type { ActivityService } from "./activity.ts";
import type { CrewService } from "./crew.ts";
import type { Scheduler, ScheduleJob } from "./scheduler.ts";
import { MAX_PLAN_TASKS, parsePlanJson, validatePlan, type TaskService } from "./tasks.ts";
import { ModelNotConfiguredError } from "./model.ts";
import type { ModelGateway } from "./gateway.ts";
import { redactSecrets } from "./redact.ts";
import type { ArtifactService } from "./artifacts.ts";

interface RunningEntry {
  botId: string;
  threadId: string | null;
  startedBy: "run" | "review";
}

interface TurnOutcome {
  status: "completed" | "failed" | "stopped";
  messageId: string | null;
  error?: string;
}

export interface OrchestratorOptions {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: TurnRuntime;
  crew: CrewService;
  tasks: TaskService;
  scheduler: Scheduler;
  activity: ActivityService;
  gateway: ModelGateway;
  globalCap?: number;
  perBotCap?: number;
  artifacts?: ArtifactService | null;
  scheduleFollowUp?: ((input: { botId: string; threadId: string | null; title: string; note: string; dueAt: number }) => Record<string, any>) | null;
  proposeHiring?: ((input: Record<string, any>) => Record<string, any>) | null;
}

// ── Timezone helpers for the morning brief ────────────────────

export function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

export function zonedWallToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const p = zonedParts(guess, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offset = asUtc - guess;
  return guess - offset;
}

export function nextDailyRun(time: string, timeZone: string, now = Date.now()): number {
  const [h, m] = time.split(":").map(Number);
  const today = zonedParts(now, timeZone);
  let candidate = zonedWallToUtc(today.year, today.month, today.day, h, m, timeZone);
  if (candidate <= now) {
    const nextDay = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
    candidate = zonedWallToUtc(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), h, m, timeZone);
  }
  return candidate;
}

function dateLabel(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function timeLabel(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}

function parseReviewJson(text: string): { verdict: "pass" | "rework" | "fail"; rubric: Record<string, number>; comments: string } {
  const raw = String(text ?? "").trim();
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const fenced = raw.replace(/```(?:json)?/gi, "").trim();
    const start = fenced.indexOf("{");
    const end = fenced.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("No JSON object found.");
    try {
      parsed = JSON.parse(fenced.slice(start, end + 1));
    } catch {
      throw new Error("The review JSON could not be parsed.");
    }
  }
  if (!parsed || typeof parsed !== "object") throw new Error("The review is not an object.");
  const verdict = String(parsed.verdict ?? "").toLowerCase();
  if (!["pass", "rework", "fail"].includes(verdict)) throw new Error("verdict must be pass, rework or fail.");
  const rubric: Record<string, number> = {};
  if (parsed.rubric && typeof parsed.rubric === "object") {
    for (const key of ["correctness", "completeness", "acceptanceCriteria", "safety", "citations"]) {
      const v = Number((parsed.rubric as Record<string, unknown>)[key]);
      if (Number.isFinite(v)) rubric[key] = Math.max(1, Math.min(5, Math.round(v)));
    }
  }
  const comments = typeof parsed.comments === "string" ? parsed.comments.trim().slice(0, 4000) : "";
  return { verdict: verdict as "pass" | "rework" | "fail", rubric, comments };
}

export class Orchestrator {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  runtime: TurnRuntime;
  crew: CrewService;
  tasks: TaskService;
  scheduler: Scheduler;
  activity: ActivityService;
  gateway: ModelGateway;
  artifacts: ArtifactService | null;
  globalCap: number;
  perBotCap: number;
  private scheduleFollowUp: ((input: { botId: string; threadId: string | null; title: string; note: string; dueAt: number }) => Record<string, any>) | null;
  private proposeHiring: ((input: Record<string, any>) => Record<string, any>) | null;
  private running = new Map<string, RunningEntry>();
  private reviewAborts = new Map<string, AbortController>();
  private disposed = false;
  private unsub: () => void;

  constructor(opts: OrchestratorOptions) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.runtime = opts.runtime;
    this.crew = opts.crew;
    this.tasks = opts.tasks;
    this.scheduler = opts.scheduler;
    this.activity = opts.activity;
    this.gateway = opts.gateway;
    this.artifacts = opts.artifacts ?? null;
    this.scheduleFollowUp = opts.scheduleFollowUp ?? null;
    this.proposeHiring = opts.proposeHiring ?? null;
    this.globalCap = opts.globalCap ?? 3;
    this.perBotCap = opts.perBotCap ?? 1;
    this.scheduler.register("morning_brief", (job) => this.handleMorningBriefJob(job));
    this.unsub = this.events.onAny((e) => this.onEvent(e));
  }

  dispose(): void {
    this.disposed = true;
    this.unsub();
    for (const ac of this.reviewAborts.values()) ac.abort();
    this.reviewAborts.clear();
    this.scheduler.stop();
  }

  private botName(botId: string | null): string {
    if (!botId) return "nobody";
    try {
      return this.store.getBot(botId).name;
    } catch {
      return "Unknown bot";
    }
  }

  private activeBots(): Bot[] {
    return this.store.listBots().filter((b) => !b.deletedAt && !b.archived);
  }

  // ── Event hooks ─────────────────────────────────────────────
  private onEvent(e: { type: string; data: unknown }): void {
    const d = (e.data ?? {}) as Record<string, any>;
    if (e.type === "turn.completed" && d.threadId) {
      this.copyRoomReply(String(d.threadId));
    } else if (e.type === "tool.completed" && d.threadId) {
      try {
        const thread = this.store.getThread(String(d.threadId));
        const taskRow = this.db.prepare(`SELECT id FROM tasks WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`).get(thread.id) as
          | { id: string }
          | undefined;
        this.activity.log({
          type: "tool.completed",
          actorBotId: thread.botId,
          taskId: taskRow?.id ?? null,
          threadId: thread.id,
          roomId: thread.roomId,
          summary: `Tool ${String(d.name)} ${d.ok ? "completed" : "failed"} (${Number(d.durationMs) || 0} ms).`,
          data: { name: d.name, ok: Boolean(d.ok), durationMs: d.durationMs },
        });
      } catch {
        // The thread may be gone.
      }
    }
  }

  private copyRoomReply(threadId: string): void {
    let thread;
    try {
      thread = this.store.getThread(threadId);
    } catch {
      return;
    }
    if (!thread.roomId) return;
    const row = this.db
      .prepare(
        `SELECT * FROM messages WHERE thread_id = ? AND role = 'assistant' AND status = 'complete' AND kind IN ('text','attachment') AND content != '' ORDER BY created_at DESC LIMIT 1`,
      )
      .get(threadId) as Record<string, any> | undefined;
    if (!row) return;
    const marker = `%"threadMessageId":"${row.id}"%`;
    const exists = this.db.prepare(`SELECT id FROM room_messages WHERE room_id = ? AND meta LIKE ? LIMIT 1`).get(thread.roomId, marker);
    if (exists) return;
    let room;
    try {
      room = this.crew.getRoom(thread.roomId);
    } catch {
      return;
    }
    void room;
    this.crew.addRoomMessage({
      roomId: thread.roomId,
      role: "assistant",
      senderBotId: thread.botId,
      senderName: this.botName(thread.botId),
      content: row.content,
      kind: "text",
      meta: { threadId, threadMessageId: row.id },
    });
  }

  // ── Turn helpers ────────────────────────────────────────────
  private waitForTurn(threadId: string): Promise<TurnOutcome> {
    return new Promise((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsub: () => void = () => undefined;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        unsub();
        fn();
      };
      unsub = this.events.onAny((e) => {
        const d = (e.data ?? {}) as Record<string, any>;
        if (!d || d.threadId !== threadId) return;
        if (e.type === "turn.completed") finish(() => resolve({ status: "completed", messageId: d.messageId ?? null }));
        else if (e.type === "turn.failed") finish(() => resolve({ status: "failed", messageId: d.messageId ?? null, error: d.error }));
        else if (e.type === "turn.stopped") finish(() => resolve({ status: "stopped", messageId: d.messageId ?? null }));
      });
      timer = setTimeout(() => finish(() => reject(new Error("The task turn timed out."))), 300_000);
      timer.unref?.();
    });
  }

  private lastAssistantContent(threadId: string): string {
    try {
      const { messages } = this.store.getThreadMessages(threadId);
      const last = [...messages].reverse().find((m) => m.role === "assistant" && m.kind === "text" && m.status === "complete");
      return last?.content.trim() ?? "";
    } catch {
      return "";
    }
  }

  private threadArtifacts(threadId: string | null): string[] {
    if (!threadId) return [];
    const rows = this.db
      .prepare(
        `SELECT a.filename FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.thread_id = ? ORDER BY a.created_at ASC`,
      )
      .all(threadId) as { filename: string }[];
    return rows.map((r) => r.filename);
  }

  private appendSystemNote(threadId: string, content: string): void {
    try {
      const thread = this.store.getThread(threadId);
      const row = this.store.insertMessage({
        threadId,
        parentId: thread.activeLeafId,
        role: "system",
        kind: "system",
        content,
        status: "complete",
      });
      const now = Date.now();
      this.db.prepare(`UPDATE threads SET active_leaf_id = ?, updated_at = ? WHERE id = ?`).run(row.id, now, threadId);
      this.events.publish("message.created", { message: this.store.getMessage(row.id) });
    } catch {
      // The thread may be gone.
    }
  }

  private buildTaskPrompt(task: Task): string {
    const lines: string[] = [];
    lines.push("You are working on a task in OpenCrew.");
    lines.push(`Task: ${task.title}`);
    lines.push(`Objective:\n${task.objective}`);
    if (task.acceptanceCriteria.trim()) lines.push(`Acceptance criteria:\n${task.acceptanceCriteria.trim()}`);
    lines.push(`Working folder: your private workspace. Use tools when useful.`);
    const children = this.tasks.childrenOf(task.id).filter((c) => c.result.trim());
    if (children.length) {
      lines.push("Delegated work results:");
      for (const c of children) {
        lines.push(`- ${c.title} (${c.status}): ${c.result.slice(0, 1500)}`);
      }
    }
    const lastReview = this.tasks.listReviews(task.id)[0];
    if (lastReview && lastReview.verdict === "rework") {
      lines.push(`Reviewer feedback from the last attempt (address these points):\n${lastReview.comments || "See the review."}`);
    }
    lines.push("Reply with the final result for this task, and state clearly what you checked.");
    return lines.join("\n\n");
  }

  // ── Readiness and scheduling ────────────────────────────────
  syncReadiness(): void {
    const pending = this.tasks.listTasks({ status: "pending" });
    for (const t of pending) {
      if (t.dependsOn.length === 0) continue;
      const deps = t.dependsOn.map((id) => this.tasks.getTaskRow(id));
      if (!deps.every((d) => d.status === "done")) continue;
      let task = t;
      if (!task.assigneeBotId) {
        const assigned = this.tasks.autoAssign(task);
        if (!assigned || !assigned.assigneeBotId) continue;
        task = assigned;
      }
      this.tasks.updateTask(task.id, { status: "ready" });
    }
  }

  schedule(): void {
    if (this.disposed) return;
    this.syncReadiness();
    const ready = this.tasks.listTasks({ status: "ready" });
    for (const t of ready) {
      if (this.running.size >= this.globalCap) break;
      if (this.running.has(t.id)) continue;
      let task = t;
      if (!task.assigneeBotId) {
        const assigned = this.tasks.autoAssign(task);
        if (!assigned || !assigned.assigneeBotId) continue;
        task = assigned;
      }
      const botId = task.assigneeBotId!;
      const botLoad = [...this.running.values()].filter((r) => r.botId === botId).length;
      if (botLoad >= this.perBotCap) continue;
      this.running.set(task.id, { botId, threadId: task.threadId, startedBy: "run" });
      void this.executeTask(task.id, botId)
        .catch((err) => {
          console.error("[opencrew] task run failed:", err);
        })
        .finally(() => {
          this.running.delete(task.id);
          if (!this.disposed) this.schedule();
        });
    }
  }

  runTaskNow(taskId: string): { scheduled: number; task: Task } {
    let task = this.tasks.getTask(taskId);
    const children = this.tasks.listTasks({ rootId: task.rootTaskId });
    const hasChildren = children.some((c) => c.parentTaskId === task.id);
    if (["running", "review", "recovering"].includes(task.status)) throw new AppError(409, "This task is already active.");
    if (task.status === "done") throw new AppError(400, "This task is already done.");
    if (task.status === "failed" || task.status === "cancelled") {
      const depsDone = task.dependsOn.every((d) => this.tasks.getTask(d).status === "done");
      task = this.tasks.updateTask(taskId, { status: depsDone ? "ready" : "pending", error: "" });
    }
    if (task.status === "pending") {
      const blocked = this.tasks.blockedBy(task);
      if (blocked.length && !hasChildren) {
        throw new AppError(409, `This task is blocked by: ${blocked.map((b) => `${b.title} (${b.status})`).join(", ")}.`);
      }
      if (blocked.length === 0 && !hasChildren) {
        task = this.tasks.updateTask(taskId, { status: "ready" });
      }
    }
    const before = this.running.size;
    this.schedule();
    return { scheduled: this.running.size - before, task: this.tasks.getTask(taskId) };
  }

  private async executeTask(taskId: string, botId: string): Promise<void> {
    let task = this.tasks.getTask(taskId);
    if (task.status !== "ready") return;
    const entry = this.running.get(taskId);
    if (!entry) return;
    let assigneeId = task.assigneeBotId;
    if (!assigneeId) {
      const assigned = this.tasks.autoAssign(task);
      if (!assigned || !assigned.assigneeBotId) {
        this.tasks.updateTask(taskId, { status: "pending", error: "No available bot for this task." });
        return;
      }
      task = this.tasks.getTask(taskId);
      assigneeId = assigned.assigneeBotId;
    }
    void botId;
    entry.botId = assigneeId;
    // Reuse the task thread only when it belongs to the current assignee.
    let threadId = task.threadId;
    let threadOk = false;
    if (threadId) {
      try {
        const th = this.store.getThread(threadId);
        threadOk = th.botId === assigneeId && !th.archived;
      } catch {
        threadOk = false;
      }
    }
    if (!threadId || !threadOk) {
      const th = this.store.createThread(assigneeId, `Task: ${task.title}`.slice(0, 120), task.roomId ?? null);
      threadId = th.id;
    }
    entry.threadId = threadId;
    task = this.tasks.updateTask(taskId, { status: "running", threadId, error: "" });
    const runId = randomUUID();
    this.tasks.saveCheckpoint(taskId, runId, "run.started", {
      objective: task.objective,
      acceptanceCriteria: task.acceptanceCriteria,
      assigneeBotId: assigneeId,
      threadId,
      reworkCount: task.reworkCount,
      plan: this.tasks.childrenOf(taskId).map((c) => ({ id: c.id, title: c.title, status: c.status })),
    });
    for (const h of this.tasks.listHandoffs({ taskId })) {
      if (h.status === "accepted") this.tasks.updateHandoff(h.id, { status: "running", childThreadId: threadId });
    }
    this.activity.log({
      type: "task.started",
      actorBotId: assigneeId,
      taskId,
      threadId,
      roomId: task.roomId,
      summary: `Started task “${task.title}” with ${this.botName(assigneeId)}.`,
      data: { runId },
    });
    const prompt = this.buildTaskPrompt(this.tasks.getTask(taskId));
    let outcome: TurnOutcome;
    try {
      const waiter = this.waitForTurn(threadId);
      this.runtime.enqueueUserMessage({ threadId, content: prompt, mode: "send" });
      outcome = await waiter;
    } catch (err) {
      outcome = { status: "failed", messageId: null, error: err instanceof Error ? err.message : "The turn could not start." };
    }
    const fresh = this.tasks.getTask(taskId);
    if (fresh.status !== "running") return; // stopped, cancelled or changed elsewhere
    if (outcome.status !== "completed") {
      const error = outcome.status === "stopped" ? "Stopped by user." : outcome.error || this.lastAssistantContent(threadId) || "The task run failed.";
      this.tasks.saveCheckpoint(taskId, runId, outcome.status === "stopped" ? "run.stopped" : "run.failed", { error: error.slice(0, 600) });
      const updated = this.tasks.updateTask(taskId, { status: outcome.status === "stopped" ? "cancelled" : "failed", error });
      this.activity.log({
        type: outcome.status === "stopped" ? "task.cancelled" : "error",
        actorBotId: assigneeId,
        taskId,
        threadId,
        roomId: task.roomId,
        summary:
          outcome.status === "stopped"
            ? `Task “${task.title}” stopped.`
            : `Task “${task.title}” failed: ${redactSecrets(error).slice(0, 200)}`,
        data: { runId },
      });
      this.finalizeHandoffs(updated, "failed", error);
      return;
    }
    const result = fresh.result.trim() || this.lastAssistantContent(threadId) || "(No result text.)";
    this.tasks.saveCheckpoint(taskId, runId, "run.completed", {
      result: result.slice(0, 4000),
      toolLedger: this.tasks.toolLedger(threadId),
      next: "review",
    });
    task = this.tasks.updateTask(taskId, { result });
    await this.beginReview(task, runId);
  }

  /** Task results are deliverables: register them in the artifact registry. */
  private   recordTaskOutput(task: Task): void {
    if (!this.artifacts) return;
    try {
      const row = this.db.prepare(`SELECT project_id FROM tasks WHERE id = ?`).get(task.id) as { project_id: string | null } | undefined;
      this.artifacts.ingestTaskOutput({
        taskId: task.id,
        botId: task.assigneeBotId,
        projectId: (task as Task & { projectId?: string | null }).projectId ?? row?.project_id ?? null,
        threadId: task.threadId,
        title: task.title,
        content: task.result,
      });
    } catch {
      // Artifact registration must not break task completion.
    }
  }

  // ── Review ──────────────────────────────────────────────────
  private async beginReview(task: Task, runId: string): Promise<void> {
    let reviewerId = task.reviewerBotId;
    if (reviewerId && reviewerId === task.assigneeBotId && !task.waiveReview) {
      reviewerId = null;
    }
    if (!reviewerId && !task.waiveReview) {
      const candidates = this.tasks.rankCandidates(task, {
        excludeBotIds: task.assigneeBotId ? [task.assigneeBotId] : [],
        allowChief: true,
      });
      if (candidates.length) reviewerId = candidates[0].botId;
    }
    if (!reviewerId) {
      const done = this.tasks.updateTask(task.id, { status: "done" });
      this.tasks.saveCheckpoint(task.id, runId, "task.completed", {
        verdict: "none",
        note: task.waiveReview ? "Review was waived." : "No other bot was available to review.",
      });
      this.activity.log({
        type: "task.completed",
        actorBotId: task.assigneeBotId,
        taskId: task.id,
        threadId: task.threadId,
        roomId: task.roomId,
        summary: `Task “${task.title}” completed${task.waiveReview ? " (review waived)" : ""}.`,
        data: { review: "none" },
      });
      this.recordTaskOutput(done);
      this.finalizeHandoffs(done, "returned", done.result);
      return;
    }
    task = this.tasks.updateTask(task.id, { status: "review", reviewerBotId: reviewerId });
    await this.performReview(task, runId, reviewerId);
  }

  private async performReview(task: Task, runId: string, reviewerId: string): Promise<void> {
    this.tasks.saveCheckpoint(task.id, runId, "review.started", {
      reviewerBotId: reviewerId,
      result: task.result.slice(0, 2000),
    });
    this.activity.log({
      type: "review.started",
      actorBotId: reviewerId,
      taskId: task.id,
      threadId: task.threadId,
      roomId: task.roomId,
      summary: `${this.botName(reviewerId)} is reviewing “${task.title}”.`,
      data: { reviewerBotId: reviewerId },
    });
    const ac = new AbortController();
    this.reviewAborts.set(task.id, ac);
    try {
      const review = await this.runReviewModel(task, task.result, reviewerId, ac.signal);
      this.reviewAborts.delete(task.id);
      this.applyReview(task.id, { reviewerBotId: reviewerId, ...review });
    } catch (err) {
      this.reviewAborts.delete(task.id);
      let fresh: Task;
      try {
        fresh = this.tasks.getTask(task.id);
      } catch {
        return;
      }
      if (fresh.status === "cancelled" || fresh.status === "recovering") return;
      const message =
        err instanceof AppError || err instanceof ModelNotConfiguredError
          ? err.message
          : err instanceof Error && err.name === "AbortError"
            ? "Stopped."
            : `The review failed: ${(err as Error).message || "unknown error"}`;
      const failed = this.tasks.updateTask(task.id, { status: "failed", error: message });
      this.tasks.saveCheckpoint(task.id, runId, "review.failed", { error: redactSecrets(message).slice(0, 400) });
      this.activity.log({
        type: "error",
        actorBotId: reviewerId,
        taskId: task.id,
        threadId: task.threadId,
        roomId: task.roomId,
        summary: `Review of “${task.title}” failed: ${redactSecrets(message).slice(0, 200)}`,
        data: {},
      });
      this.finalizeHandoffs(failed, "failed", message);
    }
  }

  private async runReviewModel(
    task: Task,
    result: string,
    reviewerId: string,
    signal: AbortSignal,
  ): Promise<{ verdict: "pass" | "rework" | "fail"; rubric: Record<string, number>; comments: string }> {
    const assigneeName = this.botName(task.assigneeBotId);
    const artifacts = this.threadArtifacts(task.threadId);
    const system =
      'You are a strict peer reviewer inside OpenCrew. You review submitted work against the task and its acceptance criteria. Do not do the work yourself. Do not assume facts that are not in the submission. Return only a JSON object with this exact shape:\n' +
      '{"verdict":"pass|rework|fail","rubric":{"correctness":1-5,"completeness":1-5,"acceptanceCriteria":1-5,"safety":1-5,"citations":1-5},"comments":"short, specific feedback"}\n' +
      'Use "pass" only when the acceptance criteria are met. Use "rework" for fixable gaps and list them in comments. Use "fail" only for work that cannot be fixed by another attempt.';
    const user =
      `Task: ${task.title}\n\nObjective:\n${task.objective}\n\nAcceptance criteria:\n${task.acceptanceCriteria || "(none given)"}\n\n` +
      `Author: ${assigneeName}\n\nSubmitted result:\n${result.slice(0, 12000)}\n\nArtifacts: ${artifacts.length ? artifacts.join(", ") : "(none)"}`;
    const call = (u: string) =>
      this.gateway.callText({
        system,
        user: u,
        signal,
        purpose: "review",
        botId: reviewerId,
      });
    let content = (await call(user)).text;
    try {
      return parseReviewJson(content);
    } catch (firstErr) {
      const reason = firstErr instanceof Error ? firstErr.message : "Invalid JSON.";
      const repairUser =
        `${user}\n\nYour previous answer was:\n${content.slice(0, 4000)}\n\n` +
        `That answer was not valid: ${reason}. Return only the corrected JSON object with verdict, rubric and comments.`;
      content = (await call(repairUser)).text;
      try {
        return parseReviewJson(content);
      } catch (secondErr) {
        throw new AppError(400, `The reviewer did not return valid JSON: ${(secondErr as Error).message}`);
      }
    }
  }

  applyReview(
    taskId: string,
    review: { reviewerBotId?: string | null; verdict: string; rubric?: Record<string, number> | null; comments?: string },
  ): { task: Task; review: ReturnType<TaskService["addReview"]> } {
    const task = this.tasks.getTask(taskId);
    if (task.status === "cancelled") throw new AppError(409, "This task was stopped.");
    const saved = this.tasks.addReview(taskId, review);
    if (saved.verdict === "pass") {
      const done = this.tasks.updateTask(taskId, { status: "done", error: "" });
      this.tasks.saveCheckpoint(taskId, randomUUID(), "task.completed", { verdict: "pass", reviewerBotId: saved.reviewerBotId });
      this.activity.log({
        type: "task.completed",
        actorBotId: done.assigneeBotId,
        taskId,
        threadId: done.threadId,
        roomId: done.roomId,
        summary: `Task “${done.title}” passed review.`,
        data: { reviewId: saved.id },
      });
      this.recordTaskOutput(done);
      this.finalizeHandoffs(done, "returned", done.result);
      this.schedule();
      return { task: this.tasks.getTask(taskId), review: saved };
    }
    if (saved.verdict === "rework") {
      if (task.reworkCount < task.reworkLimit) {
        this.tasks.updateTask(taskId, { status: "ready", reworkCount: task.reworkCount + 1, error: "" });
        this.tasks.saveCheckpoint(taskId, randomUUID(), "review.rework", {
          reviewId: saved.id,
          comments: saved.comments.slice(0, 2000),
          reworkCount: task.reworkCount + 1,
        });
        if (task.threadId) this.appendSystemNote(task.threadId, `Reviewer requested rework: ${saved.comments || "See the review."}`);
        this.activity.log({
          type: "review.rework",
          actorBotId: saved.reviewerBotId,
          taskId,
          threadId: task.threadId,
          roomId: task.roomId,
          summary: `Rework requested for “${task.title}” (attempt ${task.reworkCount + 1} of ${task.reworkLimit}): ${saved.comments.slice(0, 160)}`,
          data: { reviewId: saved.id },
        });
        this.schedule();
        return { task: this.tasks.getTask(taskId), review: saved };
      }
      const failed = this.tasks.updateTask(taskId, {
        status: "failed",
        error: `Rework limit reached (${task.reworkLimit}). ${saved.comments}`.trim(),
      });
      this.activity.log({
        type: "task.failed",
        taskId,
        threadId: task.threadId,
        roomId: task.roomId,
        summary: `Task “${task.title}” failed: rework limit reached.`,
        data: { reviewId: saved.id },
      });
      this.finalizeHandoffs(failed, "failed", saved.comments);
      return { task: this.tasks.getTask(taskId), review: saved };
    }
    const failed = this.tasks.updateTask(taskId, { status: "failed", error: `Review failed: ${saved.comments}`.trim() });
    this.activity.log({
      type: "task.failed",
      taskId,
      threadId: task.threadId,
      roomId: task.roomId,
      summary: `Task “${task.title}” failed review.`,
      data: { reviewId: saved.id },
    });
    this.finalizeHandoffs(failed, "failed", saved.comments);
    return { task: this.tasks.getTask(taskId), review: saved };
  }

  manualReview(taskId: string, input: { verdict: string; comments?: string; rubric?: Record<string, number> | null }): Task {
    const task = this.tasks.getTask(taskId);
    if (!["review", "done"].includes(task.status)) {
      throw new AppError(409, "A review can be recorded after the task has a result.");
    }
    const out = this.applyReview(taskId, {
      reviewerBotId: null,
      verdict: input.verdict,
      comments: String(input.comments ?? ""),
      rubric: input.rubric ?? null,
    });
    return out.task;
  }

  // ── Stop, recovery and abandon ──────────────────────────────
  stopTask(taskId: string): Task {
    const task = this.tasks.getTask(taskId);
    if (!["running", "review", "ready", "pending", "recovering"].includes(task.status)) {
      throw new AppError(400, "This task is not running.");
    }
    const runId = randomUUID();
    if (task.status === "running" && task.threadId) {
      this.runtime.stop(task.threadId);
    }
    if (task.status === "review") {
      const ac = this.reviewAborts.get(taskId);
      ac?.abort();
      this.reviewAborts.delete(taskId);
    }
    this.tasks.saveCheckpoint(taskId, runId, "run.stopped", { reason: "Stopped by user." });
    const cancelled = this.tasks.updateTask(taskId, { status: "cancelled", error: "Stopped by user." });
    this.activity.log({
      type: "task.cancelled",
      actorBotId: null,
      taskId,
      threadId: task.threadId,
      roomId: task.roomId,
      summary: `Task “${task.title}” stopped by the user.`,
      data: {},
    });
    this.finalizeHandoffs(cancelled, "failed", "Stopped by user.");
    this.propagateCancel(taskId, new Set([taskId]));
    return this.tasks.getTask(taskId);
  }

  private propagateCancel(taskId: string, visited: Set<string>): void {
    const all = this.tasks.listTasks({ limit: 300 });
    for (const t of all) {
      if (visited.has(t.id)) continue;
      if (!t.dependsOn.includes(taskId) && !(t.parentTaskId === taskId && ["pending", "ready"].includes(t.status))) continue;
      if (!["pending", "ready", "recovering"].includes(t.status)) continue;
      visited.add(t.id);
      const cancelled = this.tasks.updateTask(t.id, { status: "cancelled", error: "Cancelled because an earlier task stopped." });
      this.activity.log({
        type: "task.cancelled",
        taskId: t.id,
        roomId: t.roomId,
        summary: `Task “${t.title}” cancelled because an earlier task stopped.`,
        data: { blockedBy: taskId },
      });
      this.finalizeHandoffs(cancelled, "failed", "An earlier task stopped.");
      this.propagateCancel(t.id, visited);
    }
  }

  recoverInterrupted(): void {
    this.scheduler.recoverLeases();
    for (const t of this.tasks.listTasks({ status: "running,review" })) {
      const runId = randomUUID();
      this.tasks.saveCheckpoint(t.id, runId, "run.interrupted", {
        previousStatus: t.status,
        note: "The server stopped during this run. Resume re-runs the step. Completed read-only tool calls are safe to replay.",
      });
      this.tasks.updateTask(t.id, { status: "recovering", error: "The server restarted during this run." });
      this.activity.log({
        type: "task.recovering",
        taskId: t.id,
        threadId: t.threadId,
        roomId: t.roomId,
        summary: `Task “${t.title}” was interrupted by a restart. Resume or abandon it.`,
        data: { previousStatus: t.status },
      });
    }
  }

  resumeTask(taskId: string, opts: { confirmUnsafe?: boolean } = {}): { resumed: boolean; phase: "run" | "review" } {
    const task = this.tasks.getTask(taskId);
    if (task.status !== "recovering") throw new AppError(409, "This task is not waiting for recovery.");
    const ledger = this.tasks.toolLedger(task.threadId);
    const uncertain = ledger.filter((x) => x.sideEffect !== "read" && x.state !== "error");
    if (uncertain.length && !opts.confirmUnsafe) {
      const names = [...new Set(uncertain.map((x) => x.name))].join(", ");
      throw new AppError(409, `This task used tools that may not be safe to repeat: ${names}. Confirm to resume anyway.`);
    }
    const checkpoints = this.tasks.listCheckpoints(taskId);
    const lastReal = checkpoints.find((c) => !c.step.endsWith("interrupted"));
    const runId = randomUUID();
    this.tasks.saveCheckpoint(taskId, runId, "task.resumed", {
      lastStep: lastReal?.step ?? null,
      ledgerSafe: uncertain.length === 0,
      note: "Resumed at a safe boundary. Read-only steps may be repeated.",
    });
    this.activity.log({
      type: "task.resumed",
      taskId,
      threadId: task.threadId,
      roomId: task.roomId,
      summary: `Task “${task.title}” resumed.`,
      data: { lastStep: lastReal?.step ?? null },
    });
    if (lastReal?.step === "review.started" && task.result.trim()) {
      const reviewerId = task.reviewerBotId;
      if (reviewerId) {
        const updated = this.tasks.updateTask(taskId, { status: "review", error: "" });
        const entry: RunningEntry = { botId: updated.assigneeBotId ?? reviewerId, threadId: updated.threadId, startedBy: "review" };
        this.running.set(taskId, entry);
        void this.performReview(updated, runId, reviewerId)
          .catch((err) => {
            console.error("[opencrew] resume review failed:", err);
          })
          .finally(() => {
            this.running.delete(taskId);
            if (!this.disposed) this.schedule();
          });
        return { resumed: true, phase: "review" };
      }
    }
    this.tasks.updateTask(taskId, { status: "ready", error: "" });
    this.schedule();
    return { resumed: true, phase: "run" };
  }

  abandonTask(taskId: string): Task {
    const task = this.tasks.getTask(taskId);
    if (task.status !== "recovering") throw new AppError(409, "Only a task waiting for recovery can be abandoned.");
    const cancelled = this.tasks.updateTask(taskId, { status: "cancelled", error: "Abandoned by user." });
    this.tasks.saveCheckpoint(taskId, randomUUID(), "task.abandoned", { reason: "Abandoned by user." });
    this.activity.log({
      type: "task.cancelled",
      taskId,
      threadId: task.threadId,
      roomId: task.roomId,
      summary: `Task “${task.title}” abandoned after the restart.`,
      data: {},
    });
    this.finalizeHandoffs(cancelled, "failed", "Abandoned by user.");
    return cancelled;
  }

  private finalizeHandoffs(task: Task, status: Handoff["status"], result: string): void {
    for (const h of this.tasks.listHandoffs({ taskId: task.id })) {
      if (h.status === "accepted" || h.status === "running") {
        this.tasks.updateHandoff(h.id, { status, result: redactSecrets(result).slice(0, 2000) });
      }
    }
  }

  // ── Planning ────────────────────────────────────────────────
  async callModelText(
    system: string,
    user: string,
    opts: { prefer?: string | null; botId?: string | null; purpose?: string; signal: AbortSignal },
  ): Promise<string> {
    const { text } = await this.gateway.callText({
      system,
      user,
      signal: opts.signal,
      purpose: opts.purpose ?? "text",
      prefer: opts.prefer ?? null,
      botId: opts.botId ?? null,
    });
    return text;
  }

  private planSystemPrompt(chief: Bot): string {
    const team = this.activeBots()
      .map((b) => `- id: ${b.id} | name: ${b.name} | role: ${b.role || "generalist"} | ${b.description || "no description"}`)
      .join("\n");
    return (
      `You are ${chief.name}, the Chief of Staff inside OpenCrew. Decompose the user's goal into a small, dependency-aware task plan.\n` +
      `Return ONLY a JSON object with this exact shape:\n` +
      `{"goal":"short restatement","tasks":[{"title":"...","objective":"...","acceptanceCriteria":"...","assigneeBotId":"optional bot id or omit","dependsOn":[0],"priority":1}]}\n` +
      `Rules: 1 to ${MAX_PLAN_TASKS} tasks. dependsOn uses 0-based task indexes and must not contain cycles. ` +
      `Use priority 1 (high), 2 (normal) or 3 (low). Only use assigneeBotId values from the team list. ` +
      `Each task must be useful work, not filler. Include acceptance criteria that can be checked.\n\nTeam:\n${team || "(no bots yet)"}`
    );
  }

  private resolvePlanAssignee(
    pt: { title: string; objective: string; acceptanceCriteria: string; assigneeBotId: string | null },
    root: Task,
  ): { assigneeId: string | null; candidates: TaskCandidate[] | null } {
    let assigneeId = pt.assigneeBotId;
    if (assigneeId) {
      try {
        const b = this.store.getBot(assigneeId);
        if (b.deletedAt || b.archived) assigneeId = null;
      } catch {
        assigneeId = null;
      }
    }
    if (assigneeId) return { assigneeId, candidates: null };
    const candidates = this.tasks.rankCandidates({
      title: pt.title,
      objective: pt.objective,
      acceptanceCriteria: pt.acceptanceCriteria,
      departmentId: root.departmentId,
      roomId: root.roomId,
    });
    return { assigneeId: candidates[0]?.botId ?? null, candidates };
  }

  private recordPlanAssignment(task: Task, candidates: TaskCandidate[] | null, assigneeId: string | null): void {
    if (!candidates || !candidates.length || !assigneeId) return;
    this.tasks.recordAssignments(task.id, candidates, assigneeId);
    const chosen = candidates.find((c) => c.botId === assigneeId);
    this.activity.log({
      type: "task.assigned",
      taskId: task.id,
      roomId: task.roomId,
      summary: `Selected ${chosen?.name ?? this.botName(assigneeId)} for “${task.title}”: ${chosen?.reasons.join("; ") || "best score"}.`,
      data: { assigneeBotId: assigneeId, reasons: chosen?.reasons ?? [], candidates: candidates.map((c) => ({ botId: c.botId, score: c.score })) },
    });
  }

  async planGoal(taskId: string, opts: { chiefBotId?: string } = {}): Promise<{ chief: Bot; tasks: Task[] }> {
    const root = this.tasks.getTask(taskId);
    if (["running", "review", "recovering"].includes(root.status)) throw new AppError(409, "Stop the task before planning it.");
    if (this.tasks.childrenOf(taskId).length > 0) throw new AppError(409, "This goal already has a plan.");
    const chief = this.selectChief(opts.chiefBotId);
    const ac = new AbortController();
    const system = this.planSystemPrompt(chief);
    const user = `Goal: ${root.title}\n\nDetails:\n${root.objective}${root.acceptanceCriteria ? `\n\nAcceptance criteria:\n${root.acceptanceCriteria}` : ""}`;
    let text = await this.callModelText(system, user, { prefer: chief.model ?? null, botId: chief.id, purpose: "plan", signal: ac.signal });
    let plan;
    try {
      plan = parsePlanJson(text);
    } catch (firstErr) {
      const reason = firstErr instanceof Error ? firstErr.message : "Invalid plan.";
      text = await this.callModelText(
        system,
        `${user}\n\nYour last answer was not valid: ${reason}. Return only the corrected plan JSON object.`,
        { prefer: chief.model ?? null, botId: chief.id, purpose: "plan", signal: ac.signal },
      );
      try {
        plan = parsePlanJson(text);
      } catch (secondErr) {
        throw new AppError(400, `The Chief did not return a valid plan: ${(secondErr as Error).message}`);
      }
    }
    const created: Task[] = [];
    for (let i = 0; i < plan.tasks.length; i++) {
      const pt = plan.tasks[i];
      const deps = pt.dependsOn.map((idx) => created[idx]?.id).filter(Boolean) as string[];
      const { assigneeId, candidates } = this.resolvePlanAssignee(pt, root);
      const t = this.tasks.createTask({
        title: pt.title,
        objective: pt.objective,
        acceptanceCriteria: pt.acceptanceCriteria,
        priority: pt.priority,
        parentTaskId: root.id,
        assigneeBotId: assigneeId,
        dependsOn: deps,
        authorBotId: chief.id,
        roomId: root.roomId,
        departmentId: root.departmentId,
      });
      this.recordPlanAssignment(t, candidates, assigneeId);
      created.push(this.tasks.getTask(t.id));
    }
    for (const c of created) this.tasks.addDependency(root.id, c.id);
    const updatedRoot = this.tasks.updateTask(root.id, {
      status: "pending",
      assigneeBotId: chief.id,
      waiveReview: true,
      reviewerBotId: null,
      error: "",
    });
    this.tasks.saveCheckpoint(root.id, randomUUID(), "plan.saved", {
      chiefBotId: chief.id,
      plan: plan.tasks,
      created: created.map((c) => ({ id: c.id, title: c.title, assigneeBotId: c.assigneeBotId, dependsOn: c.dependsOn })),
    });
    this.activity.log({
      type: "task.planned",
      actorBotId: chief.id,
      taskId: root.id,
      threadId: root.threadId,
      roomId: root.roomId,
      summary: `${chief.name} created a plan with ${created.length} task${created.length === 1 ? "" : "s"} for “${root.title}”.`,
      data: { taskIds: created.map((c) => c.id) },
    });
    return { chief, tasks: [updatedRoot, ...created] };
  }

  // ── Handoffs ────────────────────────────────────────────────
  acceptHandoff(id: string): { handoff: Handoff; task: Task } {
    const h = this.tasks.getHandoff(id);
    if (h.status !== "offered") throw new AppError(409, "This handoff is not open.");
    const task = this.tasks.getTask(h.taskId);
    if (["running", "review", "recovering"].includes(task.status)) throw new AppError(409, "Stop the task before you accept a handoff.");
    if (task.status === "done") throw new AppError(409, "This task is already done.");
    const toBot = this.store.getBot(h.toBotId);
    if (toBot.deletedAt || toBot.archived) throw new AppError(400, `${toBot.name} is not available.`);
    const handoff = this.tasks.updateHandoff(id, { status: "accepted" });
    const assigned = this.tasks.setAssignee(task.id, h.toBotId, { manual: true });
    const depsDone = assigned.dependsOn.every((d) => this.tasks.getTask(d).status === "done");
    const next = this.tasks.updateTask(task.id, { status: depsDone ? "ready" : "pending", error: "" });
    this.activity.log({
      type: "handoff.accepted",
      actorBotId: h.toBotId,
      taskId: task.id,
      threadId: h.parentThreadId,
      roomId: task.roomId,
      summary: `${toBot.name} accepted the handoff of “${task.title}”.`,
      data: { handoffId: id },
    });
    this.schedule();
    return { handoff, task: next };
  }

  declineHandoff(id: string): Handoff {
    const h = this.tasks.getHandoff(id);
    if (h.status !== "offered") throw new AppError(409, "This handoff is not open.");
    const updated = this.tasks.updateHandoff(id, { status: "declined" });
    this.activity.log({
      type: "handoff.declined",
      actorBotId: h.toBotId,
      taskId: h.taskId,
      threadId: h.parentThreadId,
      summary: `${this.botName(h.toBotId)} declined the handoff of “${this.tasks.getTask(h.taskId).title}”.`,
      data: { handoffId: id },
    });
    return updated;
  }

  // ── Rooms ───────────────────────────────────────────────────
  resolveRoomTargets(room: Room, members: Bot[], text: string): string[] {
    const lower = text.toLowerCase();
    const found = new Set<string>();
    if (/@all\b/.test(lower)) {
      for (const m of members) found.add(m.id);
    } else {
      for (const m of [...members].sort((a, b) => b.name.length - a.name.length)) {
        const needle = `@${m.name.toLowerCase()}`;
        let idx = lower.indexOf(needle);
        while (idx >= 0) {
          const after = lower[idx + needle.length] ?? "";
          if (!/[a-z0-9]/.test(after)) {
            found.add(m.id);
            break;
          }
          idx = lower.indexOf(needle, idx + 1);
        }
      }
    }
    if (found.size > 0) return [...found].slice(0, 5);
    if (!room.autoRoute) return [];
    if (room.leadBotId && members.some((m) => m.id === room.leadBotId)) return [room.leadBotId];
    const candidates = this.tasks.rankCandidates({
      title: room.name,
      objective: text,
      departmentId: room.departmentId,
      roomId: room.id,
    });
    return candidates.length ? [candidates[0].botId] : [];
  }

  // ── Routing settings and decision log ───────────────────────
  getRoutingSettings(): RoutingSettings {
    const row = this.db.prepare(`SELECT decision_model FROM routing_settings WHERE id = 1`).get() as
      | { decision_model: string | null }
      | undefined;
    return { decisionModel: row?.decision_model ?? null };
  }

  updateRoutingSettings(patch: { decisionModel?: string | null }): RoutingSettings {
    const current = this.getRoutingSettings();
    let nextModel = current.decisionModel;
    if (patch.decisionModel !== undefined) {
      if (patch.decisionModel === null || patch.decisionModel === "") nextModel = null;
      else {
        const resolved = this.gateway.registry.resolveRef(String(patch.decisionModel));
        if (!resolved) throw new AppError(400, "That decision model is not in the model catalog.");
        nextModel = resolved.ref;
      }
    }
    this.db
      .prepare(
        `INSERT INTO routing_settings (id, decision_model, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET decision_model = excluded.decision_model, updated_at = excluded.updated_at`,
      )
      .run(nextModel, Date.now());
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, 'routing.changed', 'owner', ?, ?, ?)`)
      .run(randomUUID(), "Routing settings changed.", JSON.stringify({ decisionModel: nextModel }), Date.now());
    this.events.publish("routing.updated", { decisionModel: nextModel });
    return this.getRoutingSettings();
  }

  listDecisions(limit = 50): DecisionRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM decisions ORDER BY created_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(200, limit))) as Record<string, any>[];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      roomId: r.room_id ?? null,
      threadId: r.thread_id ?? null,
      inputSummary: r.input_summary ?? "",
      chosenBotId: r.chosen_bot_id ?? null,
      confidence: r.confidence ?? null,
      reason: r.reason ?? "",
      model: r.model ?? null,
      source: r.source,
      createdAt: r.created_at,
    }));
  }

  private logDecision(input: {
    kind: string;
    roomId: string | null;
    threadId: string | null;
    inputSummary: string;
    chosenBotId: string | null;
    confidence: number | null;
    reason: string;
    model: string | null;
    source: string;
  }): DecisionRecord {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO decisions (id, kind, room_id, thread_id, input_summary, chosen_bot_id, confidence, reason, model, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.roomId,
        input.threadId,
        input.inputSummary.slice(0, 300),
        input.chosenBotId,
        input.confidence,
        input.reason.slice(0, 500),
        input.model,
        input.source,
        now,
      );
    const record: DecisionRecord = { id, ...input, inputSummary: input.inputSummary.slice(0, 300), reason: input.reason.slice(0, 500), createdAt: now };
    this.events.publish("decision.created", { decision: record });
    return record;
  }

  private ruleRoomTarget(room: Room, members: Bot[], text: string): string[] {
    if (room.leadBotId && members.some((m) => m.id === room.leadBotId)) return [room.leadBotId];
    const candidates = this.tasks.rankCandidates({
      title: room.name,
      objective: text,
      departmentId: room.departmentId,
      roomId: room.id,
    });
    const allowed = new Set(members.map((m) => m.id));
    const best = candidates.find((c) => allowed.has(c.botId));
    return best ? [best.botId] : [];
  }

  /** Auto-route a room message. Uses the configured decision model with a safe rule fallback. */
  async routeRoom(room: Room, members: Bot[], text: string): Promise<{ targets: string[]; decision: DecisionRecord | null }> {
    const lower = text.toLowerCase();
    const hasMention = /@all\b/.test(lower) || members.some((m) => lower.includes(`@${m.name.toLowerCase()}`));
    if (hasMention) return { targets: this.resolveRoomTargets(room, members, text), decision: null };
    if (!room.autoRoute) return { targets: [], decision: null };
    const settings = this.getRoutingSettings();
    const ruleTargets = this.ruleRoomTarget(room, members, text);
    const summary = text.replace(/\s+/g, " ").slice(0, 200);
    if (!settings.decisionModel) {
      const decision = this.logDecision({
        kind: "room_route",
        roomId: room.id,
        threadId: null,
        inputSummary: summary,
        chosenBotId: ruleTargets[0] ?? null,
        confidence: null,
        reason: "Rule fallback: no decision model is configured.",
        model: null,
        source: "rules",
      });
      return { targets: ruleTargets, decision };
    }
    const teamList = members
      .map((m) => `- id: ${m.id} | name: ${m.name} | role: ${m.role || "generalist"} | ${m.description || "no description"}`)
      .join("\n");
    const system =
      "You route a user message in a team room to the single best bot. Return only a JSON object: " +
      '{"botId":"one id from the list","confidence":0.0-1.0,"reason":"short reason"}. ' +
      "Choose only from the bot list. If unsure, choose the closest match and lower the confidence.";
    const user = `Room: ${room.name}${room.topic ? ` — ${room.topic}` : ""}\nBots:\n${teamList}\n\nMessage:\n${text.slice(0, 4000)}`;
    try {
      const { text: reply, model } = await this.gateway.callText({
        system,
        user,
        signal: new AbortController().signal,
        purpose: "routing",
        prefer: settings.decisionModel,
        allowFallback: false,
      });
      const raw = reply.replace(/```(?:json)?/gi, "").trim();
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      if (start < 0 || end <= start) throw new Error("The decision model did not return JSON.");
      const parsed = JSON.parse(raw.slice(start, end + 1)) as { botId?: unknown; confidence?: unknown; reason?: unknown };
      const chosen = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
      if (!members.some((m) => m.id === chosen)) throw new Error("The decision model chose a bot that is not in the room.");
      const confRaw = Number(parsed.confidence);
      const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : null;
      const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "Chosen by decision model.";
      const decision = this.logDecision({
        kind: "room_route",
        roomId: room.id,
        threadId: null,
        inputSummary: summary,
        chosenBotId: chosen,
        confidence,
        reason,
        model: model.ref,
        source: "decision_model",
      });
      return { targets: [chosen], decision };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Decision model failed.";
      const decision = this.logDecision({
        kind: "room_route",
        roomId: room.id,
        threadId: null,
        inputSummary: summary,
        chosenBotId: ruleTargets[0] ?? null,
        confidence: null,
        reason: `Rule fallback: ${redactSecrets(message).slice(0, 200)}`,
        model: settings.decisionModel,
        source: "rules",
      });
      return { targets: ruleTargets, decision };
    }
  }

  async sendRoomMessage(roomId: string, content: string): Promise<{ message: RoomMessage; targets: string[]; threadIds: string[] }> {
    const text = String(content ?? "").trim();
    if (!text) throw new AppError(400, "Write a message first.");
    if (text.length > 32_000) throw new AppError(400, "This message is too long. Shorten it and try again.");
    const room = this.crew.getRoom(roomId);
    const members = room.memberIds
      .map((id) => {
        try {
          return this.store.getBot(id);
        } catch {
          return null;
        }
      })
      .filter((b): b is Bot => Boolean(b && !b.deletedAt && !b.archived));
    if (members.length === 0) throw new AppError(400, "Add at least one bot to this room before you send a message.");
    const routed = await this.routeRoom(room, members, text);
    const targets = routed.targets;
    const message = this.crew.addRoomMessage({
      roomId,
      role: "user",
      senderName: "You",
      content: text,
      kind: "text",
      meta: { targets, decisionId: routed.decision?.id ?? null },
    });
    const threadIds: string[] = [];
    for (const botId of targets) {
      const threadId = this.crew.getOrCreateRoomThread(roomId, botId);
      threadIds.push(threadId);
      this.runtime.enqueueUserMessage({ threadId, content: text, mode: "send" });
    }
    return { message, targets, threadIds };
  }

  // ── Tools exposed to agents ─────────────────────────────────
  runTool(ctx: { botId: string; threadId: string }, name: string, args: Record<string, any>): { output: string; summary: string } {
    const thread = this.store.getThread(ctx.threadId);
    const bot = this.store.getBot(ctx.botId);
    const currentTaskRow = this.db
      .prepare(`SELECT * FROM tasks WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(ctx.threadId) as Record<string, any> | undefined;
    const currentTask = currentTaskRow ? this.tasks.toTask(currentTaskRow) : null;

    const requireTask = (id: unknown): Task => {
      if (typeof id !== "string" || !id.trim()) throw new Error("taskId is required.");
      const t = this.tasks.getTask(id);
      if (t.rootTaskId !== (currentTask?.rootTaskId ?? "") && t.id !== currentTask?.id) {
        // Allow access to any task in the workspace; the service enforces permissions below.
      }
      return t;
    };
    const canManage = (t: Task): boolean =>
      t.assigneeBotId === ctx.botId || t.authorBotId === ctx.botId || t.threadId === ctx.threadId || bot.isChief;

    const resolveBot = (botId?: unknown, botName?: unknown): Bot | null => {
      if (typeof botId === "string" && botId.trim()) {
        try {
          const b = this.store.getBot(botId.trim());
          return b.deletedAt || b.archived ? null : b;
        } catch {
          return null;
        }
      }
      if (typeof botName === "string" && botName.trim()) {
        const needle = botName.trim().toLowerCase();
        return this.activeBots().find((b) => b.name.toLowerCase() === needle) ?? null;
      }
      return null;
    };

    switch (name) {
      case "list_team": {
        const departments = this.crew.listDepartments();
        const rooms = this.crew.listRooms();
        const bots = this.activeBots().map((b) => {
          const load = (
            this.db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE assignee_bot_id = ? AND status IN ('running','review','ready','pending')`).get(b.id) as { c: number }
          ).c;
          const dept = departments.find((d) => d.memberIds.includes(b.id));
          return {
            id: b.id,
            name: b.name,
            role: b.role,
            description: b.description,
            isChief: b.isChief,
            department: dept?.name ?? null,
            openTasks: load,
          };
        });
        return {
          output: JSON.stringify({ bots, departments: departments.map((d) => ({ id: d.id, name: d.name, leadBotId: d.leadBotId })), rooms: rooms.map((r) => ({ id: r.id, name: r.name, members: r.memberIds })) }),
          summary: `Team has ${bots.length} bot${bots.length === 1 ? "" : "s"}`,
        };
      }
      case "create_task_plan": {
        const goal = String(args.goal ?? "").trim() || currentTask?.title || "Plan";
        const plan = validatePlan({ tasks: args.tasks });
        if (currentTask) {
          const existing = this.tasks.listTasks({ rootId: currentTask.rootTaskId });
          if (existing.length + plan.tasks.length > MAX_PLAN_TASKS) {
            throw new Error(`This plan would exceed the limit of ${MAX_PLAN_TASKS} tasks.`);
          }
        }
        const root = this.tasks.createTask({
          title: goal.slice(0, 120),
          objective: goal,
          parentTaskId: currentTask?.id ?? null,
          roomId: thread.roomId,
          departmentId: currentTask?.departmentId ?? null,
          authorBotId: ctx.botId,
          assigneeBotId: ctx.botId,
          waiveReview: true,
        });
        const created: Task[] = [];
        for (const pt of plan.tasks) {
          const deps = pt.dependsOn.map((idx) => created[idx]?.id).filter(Boolean) as string[];
          const { assigneeId, candidates } = this.resolvePlanAssignee(pt, root);
          const t = this.tasks.createTask({
            title: pt.title,
            objective: pt.objective,
            acceptanceCriteria: pt.acceptanceCriteria,
            priority: pt.priority,
            parentTaskId: root.id,
            assigneeBotId: assigneeId,
            dependsOn: deps,
            authorBotId: ctx.botId,
            roomId: root.roomId,
            departmentId: root.departmentId,
          });
          this.recordPlanAssignment(t, candidates, assigneeId);
          created.push(this.tasks.getTask(t.id));
        }
        for (const c of created) this.tasks.addDependency(root.id, c.id);
        this.tasks.updateTask(root.id, { status: "pending" });
        const rootFinal = this.tasks.updateTask(root.id, {
          assigneeBotId: ctx.botId,
          waiveReview: true,
          status: "pending",
        });
        this.tasks.saveCheckpoint(root.id, randomUUID(), "plan.saved", { chiefBotId: ctx.botId, plan: plan.tasks });
        this.activity.log({
          type: "task.planned",
          actorBotId: ctx.botId,
          taskId: root.id,
          threadId: ctx.threadId,
          roomId: root.roomId,
          summary: `${bot.name} created a plan with ${created.length} task${created.length === 1 ? "" : "s"} for “${goal}”.`,
          data: { taskIds: created.map((c) => c.id) },
        });
        this.schedule();
        return {
          output: JSON.stringify({
            rootTaskId: rootFinal.id,
            tasks: created.map((c) => ({ id: c.id, title: c.title, status: c.status, assigneeBotId: c.assigneeBotId, dependsOn: c.dependsOn })),
          }),
          summary: `Created plan with ${created.length} task${created.length === 1 ? "" : "s"}`,
        };
      }
      case "delegate_task": {
        const title = String(args.title ?? "").trim();
        const objective = String(args.objective ?? "").trim();
        if (!title) throw new Error("title is required.");
        if (!objective) throw new Error("objective is required.");
        let target = resolveBot(args.assigneeBotId, args.assigneeName);
        let candidates: TaskCandidate[] | null = null;
        if (!target) {
          candidates = this.tasks.rankCandidates({
            title,
            objective,
            acceptanceCriteria: typeof args.acceptanceCriteria === "string" ? args.acceptanceCriteria : "",
            departmentId: currentTask?.departmentId ?? null,
            roomId: thread.roomId,
          });
          if (!candidates.length) throw new Error("No available bot can take this task. Create a bot first.");
          target = this.store.getBot(candidates[0].botId);
        }
        if (target.id === ctx.botId) throw new Error("Choose a different bot to delegate to.");
        const dependsOn = typeof args.dependsOnTaskId === "string" && args.dependsOnTaskId.trim() ? [args.dependsOnTaskId.trim()] : [];
        const task = this.tasks.createTask({
          title,
          objective,
          acceptanceCriteria: typeof args.acceptanceCriteria === "string" ? args.acceptanceCriteria : "",
          priority: 2,
          parentTaskId: currentTask?.id ?? null,
          assigneeBotId: target.id,
          dependsOn,
          authorBotId: ctx.botId,
          roomId: thread.roomId,
          departmentId: currentTask?.departmentId ?? null,
        });
        this.recordPlanAssignment(task, candidates, target.id);
        const handoff = this.tasks.createHandoff({
          taskId: task.id,
          fromBotId: ctx.botId,
          toBotId: target.id,
          mode: "delegate",
          status: "accepted",
          message: objective,
          parentThreadId: ctx.threadId,
        });
        this.schedule();
        return {
          output: JSON.stringify({ taskId: task.id, handoffId: handoff.id, assigneeBotId: target.id, assigneeName: target.name, status: task.status }),
          summary: `Delegated “${title}” to ${target.name}`,
        };
      }
      case "handoff_task": {
        const task = requireTask(args.taskId);
        if (!canManage(task)) throw new Error("You cannot hand off that task.");
        if (["running", "review", "recovering"].includes(task.status)) throw new Error("Stop the task before you hand it off.");
        const target = resolveBot(args.toBotId, args.toBotName);
        if (!target) throw new Error("Choose an active bot for the handoff.");
        if (target.id === ctx.botId) throw new Error("Choose a different bot for the handoff.");
        const handoff = this.tasks.createHandoff({
          taskId: task.id,
          fromBotId: ctx.botId,
          toBotId: target.id,
          mode: "handoff",
          status: "offered",
          message: String(args.note ?? "").trim() || task.objective,
          parentThreadId: ctx.threadId,
        });
        return {
          output: JSON.stringify({ handoffId: handoff.id, taskId: task.id, toBotId: target.id, status: handoff.status }),
          summary: `Offered handoff of “${task.title}” to ${target.name}`,
        };
      }
      case "request_review": {
        const task = requireTask(args.taskId);
        if (!canManage(task)) throw new Error("You cannot request a review for that task.");
        const waive = Boolean(args.waive);
        const reviewer = resolveBot(args.reviewerBotId, args.reviewerName);
        if (!reviewer && !waive) throw new Error("Choose a reviewer bot (or pass waive: true to waive review).");
        if (!waive && reviewer && reviewer.id === task.assigneeBotId) {
          throw new Error("The reviewer must be a different bot from the assignee.");
        }
        const updated = this.tasks.updateTask(task.id, {
          reviewerBotId: waive ? null : reviewer!.id,
          waiveReview: waive,
        });
        if (updated.status === "done" && !waive && updated.result.trim()) {
          const t2 = this.tasks.updateTask(task.id, { status: "review" });
          const entry: RunningEntry = { botId: reviewer!.id, threadId: t2.threadId, startedBy: "review" };
          this.running.set(task.id, entry);
          const runId = randomUUID();
          void this.performReview(t2, runId, reviewer!.id)
            .catch((err) => console.error("[opencrew] requested review failed:", err))
            .finally(() => {
              this.running.delete(task.id);
              if (!this.disposed) this.schedule();
            });
          return { output: JSON.stringify({ taskId: task.id, reviewerBotId: reviewer!.id, status: "review" }), summary: `Review requested from ${reviewer!.name}` };
        }
        return {
          output: JSON.stringify({ taskId: task.id, reviewerBotId: waive ? null : reviewer!.id, waive, status: updated.status }),
          summary: waive ? "Review waived" : `Reviewer set: ${reviewer!.name}`,
        };
      }
      case "update_task": {
        const task = requireTask(args.taskId);
        if (!canManage(task)) throw new Error("You cannot change that task.");
        const patch: Record<string, unknown> = {};
        if (typeof args.title === "string" && args.title.trim()) patch.title = args.title.trim();
        if (typeof args.objective === "string" && args.objective.trim()) patch.objective = args.objective.trim();
        if (typeof args.acceptanceCriteria === "string") patch.acceptanceCriteria = args.acceptanceCriteria;
        if (args.priority !== undefined && Number.isFinite(Number(args.priority))) patch.priority = Number(args.priority);
        if (args.dueAt !== undefined) patch.dueAt = args.dueAt === null ? null : Number(args.dueAt) || null;
        let assigneeChange: string | null = null;
        const target = resolveBot(args.assigneeBotId, args.assigneeName);
        if (target) assigneeChange = target.id;
        if (assigneeChange && assigneeChange !== task.assigneeBotId) {
          this.tasks.setAssignee(task.id, assigneeChange, { manual: true });
        }
        const updated = Object.keys(patch).length ? this.tasks.updateTask(task.id, patch) : this.tasks.getTask(task.id);
        return {
          output: JSON.stringify({ taskId: updated.id, status: updated.status, assigneeBotId: updated.assigneeBotId, title: updated.title }),
          summary: `Updated task “${updated.title}”`,
        };
      }
      case "complete_task": {
        const task = requireTask(args.taskId);
        if (task.assigneeBotId !== ctx.botId) throw new Error("Only the assignee can complete this task.");
        if (task.status !== "running") throw new Error("This task is not running.");
        const result = typeof args.result === "string" ? args.result.trim() : "";
        if (result) this.tasks.updateTask(task.id, { result });
        return {
          output: JSON.stringify({ taskId: task.id, status: "saved" }),
          summary: result ? "Result saved; the task completes when your reply ends" : "Task completion noted",
        };
      }
      case "schedule_follow_up": {
        if (!this.scheduleFollowUp) throw new Error("Follow-ups are not available in this server process.");
        const title = String(args.title ?? args.message ?? "").trim();
        if (!title) throw new Error("title is required.");
        const note = typeof args.note === "string" ? args.note : typeof args.message === "string" ? args.message : "";
        const rawDue = args.dueAt ?? args.due_at ?? args.when;
        let dueAt = NaN;
        if (typeof rawDue === "number") dueAt = rawDue < 1e12 ? rawDue * 1000 : rawDue;
        else if (typeof rawDue === "string" && rawDue.trim()) {
          dueAt = /^\d{10,13}$/.test(rawDue.trim()) ? Number(rawDue.trim()) * (rawDue.trim().length === 10 ? 1000 : 1) : Date.parse(rawDue.trim());
        }
        if (!Number.isFinite(dueAt)) throw new Error("dueAt must be an ISO date/time or epoch milliseconds.");
        const followUp = this.scheduleFollowUp({ botId: ctx.botId, threadId: ctx.threadId ?? null, title: title.slice(0, 200), note: note.slice(0, 2000), dueAt });
        return {
          output: JSON.stringify({ followUpId: followUp.id, dueAt: followUp.dueAt, status: followUp.status, note: "The follow-up fires when the bot is active and outside quiet hours and daily caps." }),
          summary: `Follow-up scheduled: ${title.slice(0, 80)}`,
        };
      }
      case "propose_hiring": {
        if (!bot.isChief) throw new Error("Only the Chief bot can propose hiring a new bot.");
        if (!this.proposeHiring) throw new Error("Hiring proposals are not available in this server process.");
        const name = String(args.name ?? "").trim();
        if (!name) throw new Error("name is required.");
        const role = String(args.role ?? "").trim();
        if (!role) throw new Error("role is required.");
        const reason = String(args.reason ?? "").trim();
        if (!reason) throw new Error("reason is required.");
        const proposal = this.proposeHiring({
          name,
          role,
          reason,
          soulDraft: typeof args.soulDraft === "string" ? args.soulDraft : undefined,
          suggestedModel: typeof args.suggestedModel === "string" ? args.suggestedModel : undefined,
          tools: Array.isArray(args.tools) ? args.tools.map(String) : [],
          monthlyBudgetUsd: typeof args.monthlyBudgetUsd === "number" ? args.monthlyBudgetUsd : 0,
          needsEnvironment: args.needsEnvironment === true,
          needsBrowser: args.needsBrowser === true,
          reportingDepartmentId: typeof args.reportingDepartmentId === "string" ? args.reportingDepartmentId : undefined,
        });
        const proposalId = String(proposal.id ?? proposal.proposalId ?? "");
        return {
          output: JSON.stringify({
            proposalId,
            status: proposal.status ?? "pending_approval",
            name,
            role,
            note: "Hiring proposal created. The owner must approve it in Inbox or Autonomy before the bot exists.",
          }),
          summary: `Proposed hiring ${name} (${role}) for owner approval`,
        };
      }
      case "ask_user": {
        const question = String(args.question ?? "").trim();
        if (!question) throw new Error("question is required.");
        this.activity.log({
          type: "question.asked",
          actorBotId: ctx.botId,
          taskId: currentTask?.id ?? null,
          threadId: ctx.threadId,
          roomId: thread.roomId,
          summary: `${bot.name} asked: ${question.slice(0, 180)}`,
          data: { question },
        });
        return {
          output: "Question saved to the activity timeline. Ask it in your final reply so the user sees it.",
          summary: "Question recorded",
        };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  // ── Morning brief ───────────────────────────────────────────
  selectChief(explicitId?: string | null): Bot {
    const settings = this.crew.getBriefSettings();
    let bot: Bot | null = null;
    const id = explicitId || settings.chiefBotId;
    if (id) {
      try {
        const b = this.store.getBot(id);
        if (!b.deletedAt) bot = b;
      } catch {
        bot = null;
      }
    }
    if (!bot) {
      const bots = this.store.listBots();
      bot = bots.find((b) => !b.deletedAt && !b.archived && b.isChief) ?? null;
    }
    if (!bot) throw new AppError(400, "Mark a bot as Chief first (Organization → Chief).");
    return bot;
  }

  updateBriefSettings(input: Partial<BriefSettings>): { settings: BriefSettings; nextRunAt: number | null } {
    const settings = this.crew.saveBriefSettings(input);
    this.scheduler.cancelPending("morning_brief");
    const nextRunAt = this.ensureBriefSchedule();
    return { settings, nextRunAt };
  }

  ensureBriefSchedule(): number | null {
    const settings = this.crew.getBriefSettings();
    if (!settings.enabled) {
      this.scheduler.cancelPending("morning_brief");
      return null;
    }
    const existing = this.scheduler.findPending("morning_brief", "daily");
    if (existing) return existing.runAt;
    const next = nextDailyRun(settings.time, settings.timezone, Date.now());
    this.scheduler.enqueue("morning_brief", "daily", next, {});
    return next;
  }

  buildBriefMarkdown(chief: Bot, now = Date.now()): string {
    const tz = this.crew.getBriefSettings().timezone;
    const all = this.tasks.listTasks({ limit: 300 });
    const open = all.filter((t) => ["pending", "ready", "running", "review", "recovering"].includes(t.status));
    const dueSoon = all.filter((t) => t.dueAt !== null && t.dueAt <= now + 24 * 3600_000 && !["done", "cancelled"].includes(t.status));
    const failed = all.filter((t) => t.status === "failed" && t.updatedAt >= now - 24 * 3600_000);
    const completed = all.filter((t) => t.status === "done" && (t.completedAt ?? t.updatedAt) >= now - 24 * 3600_000);
    const lines: string[] = [];
    lines.push(`# Morning brief — ${dateLabel(now, tz)}`);
    lines.push("");
    lines.push(`Prepared by ${chief.name} at ${timeLabel(now, tz)} (${tz}).`);
    lines.push("");
    lines.push(`## Open work (${open.length})`);
    if (open.length === 0) lines.push("- No open tasks.");
    for (const t of open) {
      lines.push(
        `- **${t.title}** — ${t.status}${t.assigneeBotId ? `, assigned to ${this.botName(t.assigneeBotId)}` : ", unassigned"}${
          t.dueAt ? `, due ${dateLabel(t.dueAt, tz)}` : ""
        }`,
      );
    }
    lines.push("");
    lines.push(`## Due in the next 24 hours (${dueSoon.length})`);
    if (dueSoon.length === 0) lines.push("- Nothing is due in the next 24 hours.");
    for (const t of dueSoon) {
      const overdue = t.dueAt !== null && t.dueAt < now;
      lines.push(`- **${t.title}** — ${overdue ? "OVERDUE" : "due"} ${dateLabel(t.dueAt!, tz)} (${t.status})`);
    }
    lines.push("");
    const pendingApprovals = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'`).get() as { c: number }
    ).c;
    lines.push(`## Waiting for you (${pendingApprovals})`);
    lines.push(`- Approvals waiting: ${pendingApprovals}.`);
    lines.push("");
    lines.push(`## Failed runs in the last 24 hours (${failed.length})`);
    if (failed.length === 0) lines.push("- No failed runs.");
    for (const t of failed) lines.push(`- **${t.title}** — ${redactSecrets(t.error || "failed").slice(0, 200)}`);
    lines.push("");
    lines.push(`## Recent completions in the last 24 hours (${completed.length})`);
    if (completed.length === 0) lines.push("- No completions yet.");
    for (const t of completed) lines.push(`- **${t.title}**${t.assigneeBotId ? ` — ${this.botName(t.assigneeBotId)}` : ""}`);
    lines.push("");
    return lines.join("\n");
  }

  runMorningBriefNow(opts: { preview?: boolean } = {}): { markdown: string; chief: Bot; brief: Brief | null } {
    const settings = this.crew.getBriefSettings();
    const chief = this.selectChief(settings.chiefBotId);
    const now = Date.now();
    const markdown = this.buildBriefMarkdown(chief, now);
    if (opts.preview) return { markdown, chief, brief: null };
    const thread = this.store.createThread(chief.id, `Morning brief — ${dateLabel(now, settings.timezone)}`);
    const row = this.store.insertMessage({
      threadId: thread.id,
      parentId: null,
      role: "assistant",
      kind: "text",
      content: markdown,
      status: "complete",
    });
    const createdAt = Date.now();
    this.db.prepare(`UPDATE threads SET active_leaf_id = ?, updated_at = ? WHERE id = ?`).run(row.id, createdAt, thread.id);
    this.store.ftsUpsert(row.id, thread.id, chief.id, "assistant", markdown, createdAt);
    this.events.publish("thread.updated", { thread: this.store.getThread(thread.id) });
    this.events.publish("message.created", { message: this.store.getMessage(row.id) });
    if (!chief.unread) this.store.updateBot(chief.id, { unread: true });
    const brief = this.crew.saveBrief({ content: markdown, chiefBotId: chief.id, threadId: thread.id });
    this.activity.log({
      type: "brief.created",
      actorBotId: chief.id,
      threadId: thread.id,
      summary: `Morning brief created by ${chief.name}.`,
      data: { briefId: brief.id },
    });
    return { markdown, chief, brief };
  }

  private async handleMorningBriefJob(job: ScheduleJob): Promise<void> {
    const settings = this.crew.getBriefSettings();
    if (!settings.enabled) return;
    this.runMorningBriefNow();
    if (job.kind === "morning_brief" && settings.enabled) {
      // Schedule the next daily run.
      const existing = this.scheduler.findPending("morning_brief", "daily");
      if (!existing) {
        const next = nextDailyRun(settings.time, settings.timezone, Date.now());
        this.scheduler.enqueue("morning_brief", "daily", next, {});
      }
    }
  }
}
