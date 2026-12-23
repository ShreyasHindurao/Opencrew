import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ChatMessage, ToolCall, ToolDef } from "./model.ts";
import { ModelNotConfiguredError } from "./model.ts";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { ToolOrchestrator } from "./tools.ts";
import type { ModelGateway } from "./gateway.ts";
import type { ResolvedModel } from "./providers.ts";
import type { PermissionBroker, ResolvedToolCall } from "./broker.ts";
import type { ApprovalService } from "./approvals.ts";
import type { ContextStore, ContextItem } from "./context.ts";
import {
  planBudget,
  selectHistory,
  summarySystemPrompt,
  summaryUserPrompt,
} from "./context.ts";
import type { ContextInfo, ContextSummary, Message } from "../shared/types.ts";
import {
  executeToolCall,
  searchToolsOutput,
  MAX_TOOL_OUTPUT_CHARS,
  type McpCallSource,
  type SkillToolSource,
  type EnvironmentToolSource,
  type WebToolSource,
  type ConnectorToolSource,
  type KnowledgeVaultToolSource,
} from "./toolRuntime.ts";
import type { MemoryService } from "./memory.ts";
import type { ArtifactService } from "./artifacts.ts";
import type { ProjectService } from "./projects.ts";
import type { FileService } from "./files.ts";
import { resolveEffectiveRoot } from "./files.ts";
import { resolveInsideRoot } from "./tools.ts";
import type { PolicyService } from "./policy.ts";
import type { UsageService } from "./usage.ts";
import type { Logger } from "./logger.ts";
import { existsSync, readFileSync, statSync } from "node:fs";

interface ApprovalDecision {
  allow: boolean;
  cancelled?: boolean;
  note?: string;
}

interface ActiveTurn {
  jobId: string;
  abort: AbortController;
  steer: string[];
  assistantMessageId: string | null;
  waiters: Map<string, (d: ApprovalDecision) => void>;
  modelRef: string | null;
  turnStartedAt: number;
  toolCallCount: number;
}

function newActiveTurn(jobId: string): ActiveTurn {
  return {
    jobId,
    abort: new AbortController(),
    steer: [],
    assistantMessageId: null,
    waiters: new Map(),
    modelRef: null,
    turnStartedAt: Date.now(),
    toolCallCount: 0,
  };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface PendingApprovalResume {
  call: ToolCall;
  resolved: {
    effectiveName: string;
    effectiveArgs: Record<string, unknown>;
    risk: string;
    source: string;
    serverId?: string;
    mcpToolName?: string;
    permissionKey: string;
  };
}

interface ResumeState {
  convo: ChatMessage[];
  remainingCalls: ToolCall[];
  currentLeaf: string;
  round: number;
  pending: PendingApprovalResume;
}

interface TurnState {
  threadId: string;
  botId: string;
  jobId: string;
  runId: string;
  convo: ChatMessage[];
  currentLeaf: string;
  round: number;
  active: ActiveTurn;
  candidates: ResolvedModel[];
  toolExecuted: boolean;
  finished: boolean;
  continuation: boolean;
  lastAssistantId?: string | null;
  activeToolMessageId?: string | null;
}

const MAX_TOOL_ROUNDS = 6;
const SUMMARY_BLOCK_PREFIX = "Earlier conversation summary";

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: string }).name === "AbortError");
}

function attachmentsSuffix(m: Message): string {
  if (!m.attachments.length) return "";
  return `${m.content ? "\n" : ""}[Attached: ${m.attachments.map((a) => a.filename).join(", ")}]`;
}

export class TurnRuntime {
  private db: DatabaseSync;
  private store: Store;
  private events: EventHub;
  private dataDir: string;
  private gateway: ModelGateway;
  private broker: PermissionBroker;
  private approvals: ApprovalService;
  private contextStore: ContextStore;
  private skills: SkillToolSource | null;
  private mcp: McpCallSource | null;
  private memory: MemoryService | null;
  private projects: ProjectService | null;
  private artifacts: ArtifactService | null;
  private files: FileService | null;
  private environments: EnvironmentToolSource | null;
  private web: WebToolSource | null;
  private connectors: ConnectorToolSource | null;
  private vaults: KnowledgeVaultToolSource | null;
  private apps: { runTool(input: Record<string, unknown>): Promise<Record<string, unknown>> } | null;
  private policy: PolicyService | null;
  private usage: UsageService | null;
  private logger: Logger | null;
  private active = new Map<string, ActiveTurn>();
  private orchestrator: ToolOrchestrator | null = null;
  private pauseCheck: ((botId: string) => { paused: boolean; reason: string }) | null;
  private receipts: { begin(input: { runId: string; threadId?: string | null; inputSummary?: string; startedAt?: number }): unknown; finish(runId: string, input: { status: "done" | "failed" | "cancelled"; error?: string; model?: string | null }): unknown; log(runId: string, line: string): void } | null;
  private channelContext: ((threadId: string) => { text: string; workingFolder: string } | null) | null;
  private onScreenshot: ((input: { botId: string; threadId: string; toolName: string; output: string }) => void) | null;
  private closed = false;

  constructor(opts: {
    db: DatabaseSync;
    store: Store;
    events: EventHub;
    dataDir: string;
    gateway: ModelGateway;
    broker: PermissionBroker;
    approvals: ApprovalService;
    contextStore: ContextStore;
    skills?: SkillToolSource | null;
    mcp?: McpCallSource | null;
    memory?: MemoryService | null;
    projects?: ProjectService | null;
    artifacts?: ArtifactService | null;
    files?: FileService | null;
    environments?: EnvironmentToolSource | null;
    web?: WebToolSource | null;
    connectors?: ConnectorToolSource | null;
    vaults?: KnowledgeVaultToolSource | null;
    apps?: { runTool(input: Record<string, unknown>): Promise<Record<string, unknown>> } | null;
    policy?: PolicyService | null;
    usage?: UsageService | null;
    logger?: Logger | null;
    pauseCheck?: ((botId: string) => { paused: boolean; reason: string }) | null;
    receipts?: { begin(input: { runId: string; threadId?: string | null; inputSummary?: string; startedAt?: number }): unknown; finish(runId: string, input: { status: "done" | "failed" | "cancelled"; error?: string; model?: string | null }): unknown; log(runId: string, line: string): void } | null;
    channelContext?: ((threadId: string) => { text: string; workingFolder: string } | null) | null;
    onScreenshot?: ((input: { botId: string; threadId: string; toolName: string; output: string }) => void) | null;
  }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.dataDir = opts.dataDir;
    this.gateway = opts.gateway;
    this.broker = opts.broker;
    this.approvals = opts.approvals;
    this.contextStore = opts.contextStore;
    this.skills = opts.skills ?? null;
    this.mcp = opts.mcp ?? null;
    this.memory = opts.memory ?? null;
    this.projects = opts.projects ?? null;
    this.artifacts = opts.artifacts ?? null;
    this.files = opts.files ?? null;
    this.environments = opts.environments ?? null;
    this.web = opts.web ?? null;
    this.connectors = opts.connectors ?? null;
    this.vaults = opts.vaults ?? null;
    this.apps = opts.apps ?? null;
    this.policy = opts.policy ?? null;
    this.usage = opts.usage ?? null;
    this.logger = opts.logger ?? null;
    this.pauseCheck = opts.pauseCheck ?? null;
    this.receipts = opts.receipts ?? null;
    this.channelContext = opts.channelContext ?? null;
    this.onScreenshot = opts.onScreenshot ?? null;
  }

  /** Active model for a running turn and the model the next turn will use. */
  getActiveModel(threadId: string): { threadId: string; busy: boolean; activeModel: string | null; nextModel: string | null } {
    const thread = this.store.getThread(threadId);
    const active = this.active.get(threadId) ?? null;
    const next = this.gateway.resolveCandidates({ botId: thread.botId, threadId });
    return {
      threadId,
      busy: Boolean(active),
      activeModel: active?.modelRef ?? null,
      nextModel: next[0]?.ref ?? null,
    };
  }

  setOrchestrator(orchestrator: ToolOrchestrator): void {
    this.orchestrator = orchestrator;
  }

  dispose(): void {
    this.closed = true;
    for (const active of this.active.values()) {
      active.abort.abort();
      for (const resolve of active.waiters.values()) resolve({ allow: false, cancelled: true });
      active.waiters.clear();
    }
  }

  isBusy(threadId: string): boolean {
    return this.active.has(threadId);
  }

  recoverInterrupted(): void {
    const now = Date.now();
    this.db.prepare(`UPDATE messages SET status = 'cancelled', updated_at = ? WHERE status = 'streaming'`).run(now);
    this.db.prepare(`UPDATE messages SET tool_state = 'error', tool_summary = ?, updated_at = ? WHERE tool_state = 'running'`).run(
      "Interrupted by restart.",
      now,
    );
    this.db.prepare(`UPDATE turn_jobs SET status = 'failed', updated_at = ? WHERE status = 'running'`).run(now);
    // Pending approvals stay pending so the owner can still decide after a restart.
    const threads = this.db
      .prepare(`SELECT DISTINCT thread_id FROM turn_jobs WHERE status = 'queued'`)
      .all() as { thread_id: string }[];
    for (const t of threads) setImmediate(() => this.pump(t.thread_id));
  }

  // ── Message enqueue / control ────────────────────────────────

  enqueueUserMessage(opts: {
    threadId: string;
    content: string;
    attachmentIds?: string[];
    mode?: "send" | "queue" | "steer";
  }): { message?: unknown; queued?: boolean; steered?: boolean } {
    const { threadId } = opts;
    const content = String(opts.content ?? "").trim();
    const attachmentIds = opts.attachmentIds ?? [];
    if (!content && attachmentIds.length === 0) throw new Error("Write a message or attach a file first.");
    if (content.length > 32_000) throw new Error("This message is too long. Shorten it and try again.");
    const threadForPause = this.store.getThread(threadId);
    const pause = this.pauseCheck?.(threadForPause.botId);
    if (pause?.paused) {
      const err = new AppError(409, pause.reason || "This bot is paused. Resume it before sending messages.");
      (err as { code?: string }).code = "bot_paused";
      throw err;
    }
    const active = this.active.get(threadId);
    const mode = opts.mode ?? "send";
    if (active && mode === "steer") {
      const text = content;
      if (!text) throw new Error("Write an instruction to steer.");
      active.steer.push(text);
      const existing = this.db.prepare(`SELECT steer_text, id FROM turn_jobs WHERE id = ?`).get(active.jobId) as
        | { steer_text: string | null; id: string }
        | undefined;
      const combined = existing?.steer_text ? `${existing.steer_text}\n${text}` : text;
      this.db.prepare(`UPDATE turn_jobs SET steer_text = ?, updated_at = ? WHERE id = ?`).run(combined, Date.now(), active.jobId);
      this.events.publish("turn.steer", { threadId, text });
      return { steered: true };
    }
    if (active) {
      const row = this.store.createUserMessage(threadId, content, attachmentIds, "queued");
      const now = Date.now();
      this.db
        .prepare(`INSERT INTO turn_jobs (id, thread_id, message_id, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)`)
        .run(randomUUID(), threadId, row.id, now, now);
      this.events.publish("turn.queued", { threadId, messageId: row.id });
      return { queued: true, message: this.store.getMessage(row.id) };
    }
    const row = this.store.createUserMessage(threadId, content, attachmentIds, "complete");
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO turn_jobs (id, thread_id, message_id, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)`)
      .run(randomUUID(), threadId, row.id, now, now);
    this.pump(threadId);
    return { message: this.store.getMessage(row.id) };
  }

  steer(threadId: string, text: string): { ok: boolean } {
    const active = this.active.get(threadId);
    const trimmed = String(text ?? "").trim();
    if (!trimmed) throw new Error("Write an instruction to steer.");
    if (!active) throw new Error("No turn is running in this thread.");
    active.steer.push(trimmed);
    const existing = this.db.prepare(`SELECT steer_text FROM turn_jobs WHERE id = ?`).get(active.jobId) as
      | { steer_text: string | null }
      | undefined;
    const combined = existing?.steer_text ? `${existing.steer_text}\n${trimmed}` : trimmed;
    this.db.prepare(`UPDATE turn_jobs SET steer_text = ?, updated_at = ? WHERE id = ?`).run(combined, Date.now(), active.jobId);
    this.events.publish("turn.steer", { threadId, text: trimmed });
    return { ok: true };
  }

  stop(threadId: string): { stopped: boolean } {
    this.store.getThread(threadId);
    const active = this.active.get(threadId);
    const queuedJobs = this.db
      .prepare(`SELECT id, message_id FROM turn_jobs WHERE thread_id = ? AND status = 'queued'`)
      .all(threadId) as { id: string; message_id: string }[];
    for (const j of queuedJobs) {
      this.db.prepare(`UPDATE turn_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(Date.now(), j.id);
      const msg = this.db.prepare(`SELECT status FROM messages WHERE id = ?`).get(j.message_id) as { status: string } | undefined;
      if (msg?.status === "queued") {
        this.db.prepare(`DELETE FROM messages WHERE id = ?`).run(j.message_id);
        this.events.publish("message.deleted", { id: j.message_id, threadId });
      }
    }
    // Pending approvals for this thread are cancelled when a turn is stopped.
    this.approvals.cancelPendingForThread(threadId);
    if (!active) return { stopped: false };
    active.abort.abort();
    for (const resolve of active.waiters.values()) resolve({ allow: false, cancelled: true });
    active.waiters.clear();
    return { stopped: true };
  }

  removeQueued(threadId: string, messageId: string): { ok: boolean } {
    const job = this.db
      .prepare(`SELECT id, status FROM turn_jobs WHERE thread_id = ? AND message_id = ?`)
      .get(threadId, messageId) as { id: string; status: string } | undefined;
    if (!job || job.status !== "queued") throw new Error("That message is already running or gone.");
    this.db.prepare(`UPDATE turn_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(Date.now(), job.id);
    this.db.prepare(`DELETE FROM messages WHERE id = ?`).run(messageId);
    this.events.publish("message.deleted", { id: messageId, threadId });
    return { ok: true };
  }

  // ── Approval decisions ───────────────────────────────────────

  async decideApproval(
    approvalId: string,
    decision: "allow" | "deny",
    note = "",
  ): Promise<{ approval: unknown; resumed: boolean; messageId: string | null }> {
    const row = this.approvals.getRow(approvalId);
    if (row.status !== "pending") throw new AppError(409, "This approval was already decided.");
    let waiter: ((d: ApprovalDecision) => void) | null = null;
    for (const a of this.active.values()) {
      const w = a.waiters.get(approvalId);
      if (w) {
        waiter = w;
        break;
      }
    }
    if (!waiter && this.active.has(row.thread_id)) {
      // The thread is busy with a newer turn. Decide the old card without resuming automatically.
      const res = this.approvals.decide(approvalId, decision, note);
      return { approval: res.approval, resumed: false, messageId: row.tool_message_id };
    }
    const res = this.approvals.decide(approvalId, decision, note);
    if (waiter) {
      waiter({ allow: decision === "allow", note: String(note ?? "") });
      return { approval: res.approval, resumed: true, messageId: row.tool_message_id };
    }
    // Durable resume after a restart: continue the paused turn from stored state.
    const resume = this.approvals.getResumeState<ResumeState>(approvalId);
    if (!resume) return { approval: res.approval, resumed: false, messageId: row.tool_message_id };
    const resumeMessageId = row.tool_message_id;
    const thread = this.store.getThread(row.thread_id);
    const jobId = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO turn_jobs (id, thread_id, message_id, status, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)`)
      .run(jobId, thread.id, row.tool_message_id ?? resume.currentLeaf, now, now);
    const active: ActiveTurn = newActiveTurn(jobId);
    this.active.set(thread.id, active);
    const resumeCandidates = this.gateway.resolveCandidates({ botId: thread.botId, threadId: thread.id });
    active.modelRef = resumeCandidates[0]?.ref ?? null;
    const state: TurnState = {
      threadId: thread.id,
      botId: thread.botId,
      jobId,
      runId: jobId,
      convo: resume.convo,
      currentLeaf: resume.currentLeaf,
      round: resume.round,
      active,
      candidates: resumeCandidates,
      toolExecuted: true,
      finished: false,
      continuation: true,
    };
    void this.runContinuation(state, resume, decision === "allow", String(note ?? ""), resumeMessageId).catch((err) => {
      console.error("[opencrew] approval continuation failed", err);
    });
    return { approval: res.approval, resumed: true, messageId: row.tool_message_id };
  }

  private async runContinuation(
    state: TurnState,
    resume: ResumeState,
    allow: boolean,
    note: string,
    toolMessageId: string | null,
  ): Promise<void> {
    try {
      if (!toolMessageId) throw new Error("The paused tool card is no longer available.");
      const effectiveName = resume.pending.resolved.effectiveName;
      let output: string;
      let ok: boolean;
      if (allow) {
        this.assertToolBudget(state);
        state.active.toolCallCount += 1;
        const started = Date.now();
        state.activeToolMessageId = toolMessageId;
        try {
          const res = await this.executeResolved(state, effectiveName, resume.pending.resolved.effectiveArgs);
          output = res.output;
          ok = true;
          state.activeToolMessageId = null;
          this.approvals.finishToolMessage(toolMessageId, {
            toolState: "done",
            toolOutput: output,
            toolSummary: res.summary,
            durationMs: Date.now() - started,
          });
        } catch (err) {
          if (isAbortError(err)) throw err;
          ok = false;
          output = err instanceof Error ? err.message : "Tool failed.";
          this.approvals.finishToolMessage(toolMessageId, {
            toolState: "error",
            toolOutput: output,
            toolSummary: output.slice(0, 200),
            durationMs: Date.now() - started,
          });
        }
      } else {
        ok = false;
        output = `Denied by user.${note ? ` Note: ${note}` : ""}`;
        this.approvals.finishToolMessage(toolMessageId, { toolState: "error", toolOutput: output, toolSummary: "Denied by user." });
      }
      state.toolExecuted = true;
      state.convo.push({ role: "tool", tool_call_id: resume.pending.call.id, content: ok ? output : `Error: ${output}` });
      await this.processToolCalls(state, resume.remainingCalls, 1);
      await this.runAssistantLoop(state, state.round + 1);
    } catch (err) {
      this.handleTurnError(state, err, null, "");
    } finally {
      this.finishActive(state.threadId, state.active);
    }
  }

  // ── Prompt helpers ───────────────────────────────────────────

  private buildSystemPrompt(
    bot: { id: string; name: string; role: string; description: string; personality: string; soul: string },
    room: { name: string; topic: string; instructions: string } | null = null,
  ): string {
    const parts: string[] = [];
    parts.push(`You are ${bot.name}${bot.role ? `, ${bot.role}` : ""}. You work inside OpenCrew.`);
    if (bot.description) parts.push(`About you: ${bot.description}`);
    if (bot.personality) parts.push(`Personality: ${bot.personality}`);
    if (bot.soul.trim()) parts.push(`Your soul and instructions:\n${bot.soul.trim()}`);
    if (room) {
      parts.push(
        `You are in the room “${room.name}”.${room.topic ? ` Topic: ${room.topic}.` : ""}${
          room.instructions.trim() ? `\nRoom instructions:\n${room.instructions.trim()}` : ""
        }\nYour reply is shown in the room to the user and other bots.`,
      );
    }
    // Assigned skills are instructions, not permissions. Keep the block bounded.
    if (this.skills) {
      try {
        const list = this.skills.listForBot(bot.id);
        if (list.length > 0) {
          const chunks: string[] = [];
          let used = 0;
          for (const s of list) {
            const body = s.content.slice(0, 3000);
            const block = `### ${s.name} (v${s.version})\n${s.description ? `${s.description}\n` : ""}${
              s.useWhen ? `Use when: ${s.useWhen}\n` : ""
            }${body}`;
            if (used + block.length > 6000) break;
            chunks.push(block);
            used += block.length;
          }
          if (chunks.length) {
            parts.push(
              `Assigned skills (instructions only — they do not grant tool permissions; ask for approval tools normally):\n${chunks.join("\n\n")}`,
            );
          }
        }
      } catch {
        // Skills are optional.
      }
    }
    parts.push(
      `Use only the tools enabled for you. Tool calls that change files, run commands, delete files or call MCP servers pause for the user's approval, and the user may deny them. ` +
        `Denied or disabled tool calls come back as tool results; do not claim a tool ran unless it succeeded. ` +
        `Today is ${new Date().toISOString().slice(0, 10)}.`,
    );
    return parts.join("\n\n");
  }

  private summaryMessageText(summary: ContextSummary): string {
    return `${SUMMARY_BLOCK_PREFIX} (ID ${summary.id}; compressed record, not raw user facts; ${summary.messageCount} older messages):\n${summary.summary}`;
  }

  /** Drop messages already covered by the latest summary, but always keep pinned messages. */
  private applySummaryWindow(items: ContextItem[], previous: ContextSummary | null): ContextItem[] {
    if (!previous?.sourceEndMessageId) return items;
    const idx = items.findIndex((i) => i.id === previous.sourceEndMessageId);
    if (idx < 0) return items;
    const pinnedOlder = items.slice(0, idx + 1).filter((i) => i.pinned);
    return [...pinnedOlder, ...items.slice(idx + 1)];
  }

  private contextItemsFromPath(threadId: string): ContextItem[] {
    const { messages: pathMessages } = this.store.getThreadMessages(threadId);
    return pathMessages
      .filter((m) => m.status === "complete")
      .filter((m) => (m.role === "user" || m.role === "assistant") && (m.kind === "text" || m.kind === "attachment"))
      .map((m) => ({ id: m.id, role: m.role === "user" ? ("user" as const) : ("assistant" as const), content: `${m.content}${attachmentsSuffix(m)}`, pinned: m.pinned }))
      .filter((m) => m.content.trim().length > 0);
  }

  private async summarizeAndSave(opts: {
    botId: string;
    threadId: string;
    items: ContextItem[];
    previous: ContextSummary | null;
    signal: AbortSignal;
    strict: boolean;
  }): Promise<ContextSummary | null> {
    if (opts.items.length === 0) return opts.previous;
    const first = opts.items[0].id;
    const last = opts.items[opts.items.length - 1].id;
    const startId = opts.previous?.sourceStartMessageId ?? first;
    try {
      const { text, model } = await this.gateway.callText({
        system: summarySystemPrompt(),
        user: summaryUserPrompt(opts.previous?.summary ?? null, opts.items),
        signal: opts.signal,
        purpose: "compaction",
        botId: opts.botId,
        threadId: opts.threadId,
        helper: true,
      });
      const summary = text.trim().slice(0, 6000);
      if (!summary) throw new Error("The summary was empty.");
      const saved = this.contextStore.save({
        threadId: opts.threadId,
        summary,
        sourceStartMessageId: startId,
        sourceEndMessageId: last,
        messageCount: (opts.previous?.messageCount ?? 0) + opts.items.length,
        model: model.ref,
      });
      this.afterCompaction(opts.threadId, saved);
      return saved;
    } catch (err) {
      if (opts.signal.aborted || isAbortError(err)) throw err;
      if (opts.strict) {
        const msg = err instanceof Error ? err.message : "Compaction failed.";
        throw new AppError(502, `Could not compact the conversation: ${msg}`);
      }
      // Fallback: store a bounded extractive note so the prompt still records what left.
      const excerpts = opts.items
        .slice(-4)
        .map((it) => `${it.role === "user" ? "User" : "Assistant"}: ${it.content.replace(/\s+/g, " ").slice(0, 160)}`)
        .join("\n");
      const prev = opts.previous?.summary ? `${opts.previous.summary}\n` : "";
      const summary = `${prev}[${opts.items.length} older messages were left out of the prompt because of the context budget. The model summary was not available. Short excerpts (not raw facts):\n${excerpts}]`.slice(
        0,
        6000,
      );
      const saved = this.contextStore.save({
        threadId: opts.threadId,
        summary,
        sourceStartMessageId: startId,
        sourceEndMessageId: last,
        messageCount: (opts.previous?.messageCount ?? 0) + opts.items.length,
        model: "trim-fallback",
      });
      this.afterCompaction(opts.threadId, saved);
      return saved;
    }
  }

  private afterCompaction(threadId: string, summary: ContextSummary): void {
    this.events.publish("context.compacted", {
      threadId,
      summaryId: summary.id,
      messageCount: summary.messageCount,
      tokens: summary.tokens,
    });
  }

  getContextInfo(threadId: string): ContextInfo {
    const thread = this.store.getThread(threadId);
    const candidates = this.gateway.resolveCandidates({ botId: thread.botId, threadId });
    const primary = candidates[0] ?? null;
    return this.contextStore.info(threadId, {
      modelLabel: primary ? `${primary.providerName} / ${primary.displayName}` : "",
      contextWindow: primary?.contextWindow ?? null,
      maxOutput: primary?.maxOutput ?? null,
    });
  }

  async compactThread(threadId: string): Promise<ContextInfo> {
    const thread = this.store.getThread(threadId);
    const bot = this.store.getBot(thread.botId);
    const previous = this.contextStore.latest(threadId);
    const remaining = this.applySummaryWindow(this.contextItemsFromPath(threadId), previous);
    const selection = selectHistory(remaining, 0, 4);
    if (selection.toSummarize.length === 0) {
      throw new AppError(400, "There are no older unprotected messages to compact yet.");
    }
    const ac = new AbortController();
    await this.summarizeAndSave({
      botId: bot.id,
      threadId,
      items: selection.toSummarize,
      previous,
      signal: ac.signal,
      strict: true,
    });
    this.events.publish("thread.context_updated", { threadId });
    return this.getContextInfo(threadId);
  }

  // ── Turn execution ───────────────────────────────────────────

  private setThreadLeaf(threadId: string, leafId: string): void {
    this.db.prepare(`UPDATE threads SET active_leaf_id = ?, updated_at = ? WHERE id = ?`).run(leafId, Date.now(), threadId);
  }

  private pump(threadId: string): void {
    if (this.closed) return;
    if (this.active.has(threadId)) return;
    const job = this.db
      .prepare(`SELECT id, thread_id, message_id, steer_text FROM turn_jobs WHERE thread_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1`)
      .get(threadId) as { id: string; thread_id: string; message_id: string; steer_text: string | null } | undefined;
    if (!job) return;
    const now = Date.now();
    this.db.prepare(`UPDATE turn_jobs SET status = 'running', updated_at = ? WHERE id = ?`).run(now, job.id);
    const active: ActiveTurn = newActiveTurn(job.id);
    this.active.set(threadId, active);
    try {
      this.receipts?.begin({ runId: job.id, threadId, inputSummary: job.steer_text ?? "", startedAt: now });
    } catch {
      // receipt start failure must not block the turn
    }
    void this.runJob(job, active).catch((err) => {
      console.error("[opencrew] unexpected turn error", err);
      this.finishActive(threadId, active);
    });
  }

  private finishActive(threadId: string, active: ActiveTurn): void {
    if (this.active.get(threadId) === active) this.active.delete(threadId);
    if (!this.closed) setImmediate(() => this.pump(threadId));
  }

  private async runJob(
    job: { id: string; thread_id: string; message_id: string; steer_text: string | null },
    active: ActiveTurn,
  ): Promise<void> {
    const threadId = job.thread_id;
    const store = this.store;
    const currentLeaf = job.message_id;
    let state: TurnState | null = null;
    let failureNote = "";
    try {
      const thread = store.getThread(threadId);
      const bot = store.getBot(thread.botId);
      const pausedNow = this.pauseCheck?.(thread.botId);
      if (pausedNow?.paused) {
        const err = new AppError(409, pausedNow.reason || "This bot is paused. Resume it before sending messages.");
        (err as { code?: string }).code = "bot_paused";
        throw err;
      }
      let room: { name: string; topic: string; instructions: string } | null = null;
      if (thread.roomId) {
        const roomRow = this.db.prepare(`SELECT name, topic, instructions FROM rooms WHERE id = ?`).get(thread.roomId) as
          | { name: string; topic: string; instructions: string }
          | undefined;
        room = roomRow ?? null;
      }
      const userRow = store.getMessageRow(job.message_id);
      if (userRow.status === "queued") {
        this.db
          .prepare(`UPDATE messages SET parent_id = ?, status = 'complete', updated_at = ? WHERE id = ?`)
          .run(thread.activeLeafId ?? null, Date.now(), job.message_id);
        store.ftsUpsert(job.message_id, threadId, thread.botId, "user", userRow.content, userRow.created_at);
        this.events.publish("message.updated", { message: store.getMessage(job.message_id) });
      }
      this.setThreadLeaf(threadId, currentLeaf);

      const candidates = this.gateway.resolveCandidates({ botId: thread.botId, threadId });
      const primary = candidates[0] ?? null;
      active.modelRef = primary?.ref ?? null;
      const tools: ToolDef[] = this.broker.toolsForBot(thread.botId);
      // Project instructions apply only to member bots. Memory recall uses the user text plus the thread title.
      const extraBlocks: string[] = [];
      if (this.channelContext) {
        try {
          const ch = this.channelContext(threadId);
          if (ch?.text) extraBlocks.push(`[Channel context]\n${ch.text}${ch.workingFolder ? `\nWorking folder: ${ch.workingFolder}` : ""}`);
        } catch {
          // Channel context is optional.
        }
      }
      if (this.projects) {
        try {
          const projectText = this.projects.instructionsForThread(threadId, bot.id);
          if (projectText) extraBlocks.push(projectText);
        } catch {
          // Project context is optional.
        }
      }
      if (this.memory) {
        try {
          const userText = String(userRow.content ?? "");
          const query = `${userText}\n${thread.title}`.slice(0, 1200);
          const recalled = this.memory.recall(bot.id, query, { threadId, messageId: job.message_id });
          if (recalled.prompt) {
            extraBlocks.push(recalled.prompt);
            if (recalled.items.length > 0) {
              this.events.publish("memory.recalled", {
                threadId,
                messageId: job.message_id,
                recallId: recalled.recordId,
                items: recalled.items,
                tokens: recalled.tokens,
              });
            }
          }
        } catch {
          // Recall failure must not block the turn.
        }
      }
      const systemPrompt = [this.buildSystemPrompt(bot, room), ...extraBlocks].join("\n\n");

      // Build history within the context budget, compacting older turns when needed.
      const previous = this.contextStore.latest(threadId);
      const items = this.applySummaryWindow(this.contextItemsFromPath(threadId), previous);
      const existingSummaryText = previous ? this.summaryMessageText(previous) : null;
      const budget = planBudget({
        contextWindow: primary?.contextWindow ?? null,
        maxOutput: primary?.maxOutput ?? null,
        systemPrompt,
        tools: primary?.supportsTools === false ? [] : tools,
        summaryText: existingSummaryText,
      });
      const selection = selectHistory(items, budget.historyBudget, 4);
      let activeSummary = previous;
      if (selection.toSummarize.length > 0) {
        activeSummary = await this.summarizeAndSave({
          botId: thread.botId,
          threadId,
          items: selection.toSummarize,
          previous,
          signal: active.abort.signal,
          strict: false,
        });
        if (active.abort.signal.aborted) throw new DOMException("Aborted", "AbortError");
      }
      const convo: ChatMessage[] = [{ role: "system", content: systemPrompt }];
      if (activeSummary) convo.push({ role: "system", content: this.summaryMessageText(activeSummary) });
      for (const it of selection.picked) {
        convo.push({ role: it.role === "user" ? "user" : "assistant", content: it.content });
      }

      state = {
        threadId,
        botId: thread.botId,
        jobId: job.id,
        runId: job.id,
        convo,
        currentLeaf,
        round: 0,
        active,
        candidates,
        toolExecuted: false,
        finished: false,
        continuation: false,
      };
      await this.runAssistantLoop(state, 0);
    } catch (err) {
      failureNote = err instanceof Error ? err.message : "Turn failed.";
      this.handleTurnError(state ?? this.fallbackState(job, active, threadId, currentLeaf), err, active.assistantMessageId, "");
    } finally {
      try {
        if (this.receipts) {
          const jr = this.db.prepare(`SELECT status FROM turn_jobs WHERE id = ?`).get(job.id) as { status?: string } | undefined;
          const jstatus = String(jr?.status ?? "failed");
          const finalStatus: "done" | "failed" | "cancelled" = jstatus === "done" ? "done" : jstatus === "cancelled" ? "cancelled" : "failed";
          let errText = failureNote;
          if (!errText && finalStatus === "failed") errText = "The turn failed.";
          this.receipts.finish(job.id, { status: finalStatus, error: errText, model: active.modelRef });
        }
      } catch {
        // receipt finalization failure must not break the turn
      }
      this.finishActive(threadId, active);
    }
  }

  private fallbackState(job: { id: string; thread_id: string }, active: ActiveTurn, threadId: string, leaf: string): TurnState {
    let botId = "";
    try {
      botId = this.store.getThread(threadId).botId;
    } catch {
      botId = "";
    }
    return {
      threadId,
      botId,
      jobId: job.id,
      runId: job.id,
      convo: [],
      currentLeaf: leaf,
      round: 0,
      active,
      candidates: [],
      toolExecuted: false,
      finished: false,
      continuation: false,
    };
  }

  private async appendSteering(state: TurnState): Promise<void> {
    const active = state.active;
    if (active.steer.length === 0) return;
    const steerText = active.steer.splice(0).join("\n");
    const steerRow = this.store.insertMessage({
      threadId: state.threadId,
      parentId: state.currentLeaf,
      role: "user",
      kind: "text",
      content: steerText,
      status: "complete",
    });
    state.currentLeaf = steerRow.id;
    this.setThreadLeaf(state.threadId, state.currentLeaf);
    this.store.ftsUpsert(steerRow.id, state.threadId, state.botId, "user", steerText, steerRow.created_at);
    this.db.prepare(`UPDATE threads SET updated_at = ? WHERE id = ?`).run(Date.now(), state.threadId);
    this.events.publish("message.created", { message: this.store.getMessage(steerRow.id) });
    state.convo.push({ role: "user", content: steerText });
    this.db.prepare(`UPDATE turn_jobs SET steer_text = NULL WHERE id = ?`).run(state.jobId);
  }

  private async runAssistantLoop(state: TurnState, startRound: number): Promise<void> {
    const { threadId, botId, active } = state;
    const store = this.store;
    const events = this.events;
    let finished = false;
    for (let round = startRound; round < MAX_TOOL_ROUNDS; round++) {
      state.round = round;
      this.assertRoundBudget(state, round + 1);
      await this.appendSteering(state);
      if (active.abort.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const assistantRow = store.insertMessage({
        threadId,
        parentId: state.currentLeaf,
        role: "assistant",
        kind: "text",
        content: "",
        status: "streaming",
      });
      const msgId = assistantRow.id;
      state.lastAssistantId = msgId;
      active.assistantMessageId = msgId;
      state.currentLeaf = msgId;
      this.setThreadLeaf(threadId, state.currentLeaf);
      events.publish("message.created", { message: store.getMessage(msgId) });
      events.publish("turn.started", { threadId, messageId: msgId });

      let streamedContent = "";
      let lastFlush = 0;
      const flush = (force: boolean) => {
        const now = Date.now();
        if (!force && now - lastFlush < 60) return;
        lastFlush = now;
        this.db.prepare(`UPDATE messages SET content = ?, updated_at = ? WHERE id = ?`).run(streamedContent, now, msgId);
        events.publish("message.delta", { messageId: msgId, threadId, content: streamedContent });
      };

      const primary = state.candidates[0] ?? null;
      const tools: ToolDef[] = primary?.supportsTools === false ? [] : this.broker.toolsForBot(botId);
      let result;
      try {
        const out = await this.gateway.streamChat({
          candidates: state.candidates,
          messages: state.convo,
          tools: tools.length ? tools : undefined,
          signal: active.abort.signal,
          onDelta: (delta) => {
            streamedContent += delta;
            flush(false);
          },
          purpose: "chat",
          botId,
          threadId,
          allowFallback: !state.toolExecuted,
        });
        result = out.result;
        active.modelRef = out.model.ref;
        // Prefer the model that answered for the next round (fallback stays sticky).
        if (out.model.ref !== state.candidates[0]?.ref) {
          state.candidates = [out.model, ...state.candidates.filter((c) => c.ref !== out.model.ref)];
        }
      } catch (err) {
        // Mark this assistant message failed/cancelled in handleTurnError through active.assistantMessageId.
        this.db
          .prepare(`UPDATE messages SET content = ?, status = ?, updated_at = ? WHERE id = ?`)
          .run(streamedContent, active.abort.signal.aborted ? "cancelled" : "failed", Date.now(), msgId);
        throw err;
      }
      streamedContent = result.content;
      const now = Date.now();
      this.db
        .prepare(`UPDATE messages SET content = ?, status = 'complete', token_usage = ?, updated_at = ? WHERE id = ?`)
        .run(streamedContent, result.usage ? JSON.stringify(result.usage) : null, now, msgId);
      flush(true);
      store.ftsUpsert(msgId, threadId, botId, "assistant", streamedContent, now);
      events.publish("message.updated", { message: store.getMessage(msgId) });

      state.convo.push({
        role: "assistant",
        content: streamedContent,
        ...(result.toolCalls.length
          ? {
              tool_calls: result.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.name, arguments: tc.arguments },
              })),
            }
          : {}),
      });

      if (result.toolCalls.length === 0) {
        if (active.steer.length > 0 && round < MAX_TOOL_ROUNDS - 1) continue;
        finished = true;
        break;
      }
      await this.processToolCalls(state, result.toolCalls, 0);
    }

    if (!finished) {
      const note = store.insertMessage({
        threadId,
        parentId: state.currentLeaf,
        role: "assistant",
        kind: "text",
        content: "I stopped after several tool steps. Ask me to continue if you need more.",
        status: "complete",
      });
      state.currentLeaf = note.id;
      this.setThreadLeaf(threadId, state.currentLeaf);
      events.publish("message.created", { message: store.getMessage(note.id) });
    }
    state.finished = true;
    this.db.prepare(`UPDATE turn_jobs SET status = 'done', updated_at = ? WHERE id = ?`).run(Date.now(), state.jobId);
    this.logger?.info("Turn completed", { threadId, botId, jobId: state.jobId, model: state.active.modelRef });
    events.publish("turn.completed", { threadId, messageId: state.currentLeaf });
  }

  /** Stop a turn when caps, turn count, tool count or wall-clock limits are reached. */
  private assertRoundBudget(state: TurnState, nextRound: number): void {
    if (this.usage) {
      const cap = this.usage.checkCaps({ botId: state.botId, threadId: state.threadId });
      if (cap.blocked) {
        this.events.publish("usage.cap_blocked", { threadId: state.threadId, botId: state.botId, reason: cap.reason });
        throw new AppError(429, cap.reason ?? "A usage cap stopped this turn.");
      }
    }
    const limits = this.policy ? this.policy.limits(state.botId) : { maxTurns: null, maxToolCalls: null, maxTurnMs: null };
    if (limits.maxTurns !== null && nextRound > limits.maxTurns) {
      throw new AppError(429, `Stopped: this bot reached its turn limit (${limits.maxTurns} model turns).`);
    }
    if (limits.maxTurnMs !== null && Date.now() - state.active.turnStartedAt > limits.maxTurnMs) {
      throw new AppError(429, `Stopped: this turn passed its time limit (${Math.round(limits.maxTurnMs / 1000)} seconds).`);
    }
  }

  private assertToolBudget(state: TurnState): void {
    if (this.usage) {
      const cap = this.usage.checkCaps({ botId: state.botId, threadId: state.threadId });
      if (cap.blocked) {
        this.events.publish("usage.cap_blocked", { threadId: state.threadId, botId: state.botId, reason: cap.reason });
        throw new AppError(429, cap.reason ?? "A usage cap stopped this turn.");
      }
    }
    const limits = this.policy ? this.policy.limits(state.botId) : { maxTurns: null, maxToolCalls: null, maxTurnMs: null };
    if (limits.maxTurnMs !== null && Date.now() - state.active.turnStartedAt > limits.maxTurnMs) {
      throw new AppError(429, `Stopped: this turn passed its time limit (${Math.round(limits.maxTurnMs / 1000)} seconds).`);
    }
    if (limits.maxToolCalls !== null && state.active.toolCallCount + 1 > limits.maxToolCalls) {
      throw new AppError(429, `Stopped: this bot reached its tool-call limit (${limits.maxToolCalls} tool calls).`);
    }
  }

  private async executeResolved(state: TurnState, name: string, args: Record<string, unknown>): Promise<{ output: string; summary: string }> {
    // File diffs: record before/after content for file tools inside the workspace root.
    let diffRoot: string | null = null;
    let diffRel = "";
    let beforeContent: string | null = null;
    if ((name === "file_write" || name === "file_patch" || name === "file_delete") && this.files) {
      try {
        const eff = resolveEffectiveRoot(this.db, this.dataDir, state.botId, state.threadId);
        diffRoot = eff.root;
        diffRel = String(args.path ?? "").trim();
        const full = resolveInsideRoot(diffRoot, diffRel);
        if (existsSync(full) && statSync(full).isFile()) beforeContent = readFileSync(full, "utf8").slice(0, 40_000);
      } catch {
        diffRoot = null;
      }
    }
    const res = await executeToolCall(
      {
        db: this.db,
        dataDir: this.dataDir,
        botId: state.botId,
        threadId: state.threadId,
        signal: state.active.abort.signal,
        orchestrator: this.orchestrator ?? undefined,
        skills: this.skills ?? undefined,
        mcp: this.mcp ?? undefined,
        memory: this.memory ?? undefined,
        artifacts: this.artifacts ?? undefined,
        projects: this.projects ?? undefined,
        files: this.files ?? undefined,
        environments: this.environments ?? undefined,
        web: this.web ?? undefined,
        connectors: this.connectors ?? undefined,
        vaults: this.vaults ?? undefined,
        apps: this.apps ?? undefined,
      },
      name,
      args,
    );
    // Files written by tools are deliverables: register them in the artifact hub.
    if ((name === "file_write" || name === "file_patch") && this.artifacts) {
      try {
        const eff = resolveEffectiveRoot(this.db, this.dataDir, state.botId, state.threadId);
        this.artifacts.ingestToolFile({
          botId: state.botId,
          threadId: this.stateThreadId(state),
          relativePath: String(args.path ?? ""),
          root: eff.root,
        });
      } catch {
        // Artifact indexing must not fail the tool result.
      }
    }
    if (diffRoot && diffRel && this.files) {
      try {
        const full = resolveInsideRoot(diffRoot, diffRel);
        let afterContent: string | null = null;
        if (existsSync(full) && statSync(full).isFile()) afterContent = readFileSync(full, "utf8").slice(0, 40_000);
        this.db
          .prepare(
            `INSERT INTO file_changes (id, thread_id, message_id, bot_id, path, action, before_hash, after_hash, before_content, after_content, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            state.threadId,
            state.activeToolMessageId ?? null,
            state.botId,
            diffRel,
            name === "file_delete" ? "delete" : beforeContent === null ? "create" : "update",
            beforeContent === null ? null : sha256Text(beforeContent),
            afterContent === null ? null : sha256Text(afterContent),
            beforeContent,
            afterContent,
            Date.now(),
          );
      } catch {
        // Diff recording must not fail the tool result.
      }
    }
    if ((name === "computer_screenshot" || name === "browser_screenshot") && this.onScreenshot) {
      try {
        this.onScreenshot({ botId: state.botId, threadId: state.threadId, toolName: name, output: String((res as { output?: string }).output ?? "") });
      } catch {
        // Screenshot cards must not fail the tool result.
      }
    }
    return res;
  }

  private stateThreadId(state: TurnState): string {
    return state.threadId;
  }

  private async processToolCalls(state: TurnState, calls: ToolCall[], startIndex: number): Promise<void> {
    const { threadId, botId, active } = state;
    const store = this.store;
    const events = this.events;
    for (let i = startIndex; i < calls.length; i++) {
      if (active.abort.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const tc = calls[i];
      const resolved: ResolvedToolCall = this.broker.check(botId, tc.name, tc.arguments);
      if (!resolved.allowed) {
        const toolRow = store.insertMessage({
          threadId,
          parentId: state.currentLeaf,
          role: "tool",
          kind: "tool",
          content: "",
          status: "complete",
          toolName: tc.name,
          toolState: "error",
        });
        state.currentLeaf = toolRow.id;
        this.setThreadLeaf(threadId, state.currentLeaf);
        const reason = resolved.reason ?? "Tool is not allowed.";
        this.db
          .prepare(`UPDATE messages SET tool_output = ?, tool_summary = ?, tool_input = ?, updated_at = ? WHERE id = ?`)
          .run(reason, "Denied", JSON.stringify(tc.arguments ?? "{}"), Date.now(), toolRow.id);
        events.publish("message.created", { message: store.getMessage(toolRow.id) });
        state.convo.push({ role: "tool", tool_call_id: tc.id, content: `Error: ${reason}` });
        continue;
      }

      // Tool catalog bridge search never changes state and needs no approval.
      if (resolved.effectiveName === "search_tools") {
        const toolRow = store.insertMessage({
          threadId,
          parentId: state.currentLeaf,
          role: "tool",
          kind: "tool",
          content: "",
          status: "complete",
          toolName: "search_tools",
          toolState: "running",
        });
        state.currentLeaf = toolRow.id;
        this.setThreadLeaf(threadId, state.currentLeaf);
        events.publish("message.created", { message: store.getMessage(toolRow.id) });
        const started = Date.now();
        const res = searchToolsOutput(this.broker, botId, resolved.effectiveArgs);
        let output = res.output.slice(0, MAX_TOOL_OUTPUT_CHARS);
        this.db
          .prepare(`UPDATE messages SET tool_state = 'done', tool_duration_ms = ?, tool_summary = ?, tool_output = ?, tool_input = ?, updated_at = ? WHERE id = ?`)
          .run(Date.now() - started, res.summary, output, JSON.stringify(resolved.effectiveArgs), Date.now(), toolRow.id);
        events.publish("message.updated", { message: store.getMessage(toolRow.id) });
        this.gateway.recordToolUsage({ botId, threadId, toolName: "search_tools", durationMs: Date.now() - started, ok: true });
        state.convo.push({ role: "tool", tool_call_id: tc.id, content: output });
        continue;
      }

      // Approval policy and live always-allow rules decide whether to ask, run or deny.
      const decision = this.policy
        ? this.policy.evaluate(botId, threadId, resolved.effectiveName, resolved.risk, resolved.effectiveArgs)
        : { action: resolved.requiresApproval ? ("ask" as const) : ("auto" as const), reason: "", ruleId: undefined as string | undefined };
      if (decision.action === "deny") {
        const toolRow = store.insertMessage({
          threadId,
          parentId: state.currentLeaf,
          role: "tool",
          kind: "tool",
          content: "",
          status: "complete",
          toolName: resolved.effectiveName,
          toolState: "error",
        });
        state.currentLeaf = toolRow.id;
        this.setThreadLeaf(threadId, state.currentLeaf);
        const reason = `Denied by the approval policy: ${decision.reason}`;
        this.db
          .prepare(`UPDATE messages SET tool_output = ?, tool_summary = 'Denied by policy', tool_input = ?, updated_at = ? WHERE id = ?`)
          .run(reason, JSON.stringify(resolved.effectiveArgs), Date.now(), toolRow.id);
        events.publish("message.created", { message: store.getMessage(toolRow.id) });
        state.convo.push({ role: "tool", tool_call_id: tc.id, content: `Error: ${reason}` });
        continue;
      }

      if (decision.action === "ask") {
        const resumeState: ResumeState = {
          convo: state.convo.map((m) => ({ ...m })),
          remainingCalls: calls.slice(i),
          currentLeaf: state.currentLeaf,
          round: state.round,
          pending: {
            call: tc,
            resolved: {
              effectiveName: resolved.effectiveName,
              effectiveArgs: resolved.effectiveArgs,
              risk: resolved.risk,
              source: resolved.source,
              serverId: resolved.serverId,
              mcpToolName: resolved.mcpToolName,
              permissionKey: resolved.permissionKey,
            },
          },
        };
        const { approval, messageId } = this.approvals.create({
          threadId,
          turnJobId: state.jobId,
          runId: state.runId,
          toolCallId: tc.id,
          toolName: resolved.effectiveName,
          arguments: resolved.effectiveArgs,
          risk: resolved.risk,
          parentId: state.currentLeaf,
          resumeState,
        });
        state.currentLeaf = messageId;
        this.setThreadLeaf(threadId, state.currentLeaf);
        this.db
          .prepare(`UPDATE messages SET tool_input = ? WHERE id = ?`)
          .run(JSON.stringify(resolved.effectiveArgs), messageId);
        // The paused turn resumes from the approval card itself so the visible path stays intact.
        const fixedResume: ResumeState = { ...resumeState, currentLeaf: messageId };
        this.db
          .prepare(`UPDATE approvals SET resume_state = ? WHERE id = ?`)
          .run(JSON.stringify(fixedResume), approval.id);
        events.publish("message.created", { message: store.getMessage(messageId) });
        const decision = await new Promise<ApprovalDecision>((resolve) => {
          if (active.abort.signal.aborted) {
            resolve({ allow: false, cancelled: true });
            return;
          }
          active.waiters.set(approval.id, resolve);
        });
        active.waiters.delete(approval.id);
        if (decision.cancelled || active.abort.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (decision.allow) {
          this.assertToolBudget(state);
          state.active.toolCallCount += 1;
          const started = Date.now();
          state.activeToolMessageId = messageId;
          try {
            const res = await this.executeResolved(state, resolved.effectiveName, resolved.effectiveArgs);
            const duration = Date.now() - started;
            this.approvals.finishToolMessage(messageId, {
              toolState: "done",
              toolOutput: res.output,
              toolSummary: res.summary,
              durationMs: duration,
            });
            this.gateway.recordToolUsage({ botId, threadId, toolName: resolved.effectiveName, durationMs: duration, ok: true });
            events.publish("tool.completed", { threadId, messageId, name: resolved.effectiveName, ok: true, durationMs: duration });
            state.convo.push({ role: "tool", tool_call_id: tc.id, content: res.output });
          } catch (err) {
            if (isAbortError(err)) {
              this.approvals.finishToolMessage(messageId, { toolState: "error", toolOutput: "", toolSummary: "Stopped.", durationMs: Date.now() - started });
              throw err;
            }
            const message = err instanceof Error ? err.message : "Tool failed.";
            const duration = Date.now() - started;
            this.approvals.finishToolMessage(messageId, {
              toolState: "error",
              toolOutput: message,
              toolSummary: message.slice(0, 200),
              durationMs: duration,
            });
            this.gateway.recordToolUsage({ botId, threadId, toolName: resolved.effectiveName, durationMs: duration, ok: false, error: message });
            events.publish("tool.completed", { threadId, messageId, name: resolved.effectiveName, ok: false, durationMs: duration });
            state.convo.push({ role: "tool", tool_call_id: tc.id, content: `Error: ${message}` });
          }
        } else {
          const denial = `Denied by user.${decision.note ? ` Note: ${decision.note}` : ""}`;
          this.approvals.finishToolMessage(messageId, { toolState: "error", toolOutput: denial, toolSummary: "Denied by user." });
          events.publish("tool.completed", { threadId, messageId, name: resolved.effectiveName, ok: false, durationMs: 0 });
          state.convo.push({ role: "tool", tool_call_id: tc.id, content: `Error: ${denial}` });
        }
        state.toolExecuted = true;
        continue;
      }

      // Policy allows this call to run without asking.
      this.assertToolBudget(state);
      state.active.toolCallCount += 1;
      const toolRow = store.insertMessage({
        threadId,
        parentId: state.currentLeaf,
        role: "tool",
        kind: "tool",
        content: "",
        status: "complete",
        toolName: resolved.effectiveName,
        toolState: "running",
      });
      const messageId = toolRow.id;
      state.currentLeaf = messageId;
      this.setThreadLeaf(threadId, state.currentLeaf);
      events.publish("message.created", { message: store.getMessage(messageId) });
      events.publish("tool.started", { threadId, messageId, name: resolved.effectiveName });
      const started = Date.now();
      let output = "";
      let summary = "";
      let ok = true;
      state.activeToolMessageId = messageId;
      try {
        const res = await this.executeResolved(state, resolved.effectiveName, resolved.effectiveArgs);
        output = res.output;
        summary = res.summary;
      } catch (err) {
        if (isAbortError(err)) {
          this.db
            .prepare(`UPDATE messages SET tool_state = 'error', tool_summary = 'Stopped.', updated_at = ? WHERE id = ?`)
            .run(Date.now(), messageId);
          throw err;
        }
        ok = false;
        output = err instanceof Error ? err.message : "Tool failed.";
        summary = output;
      }
      if (output.length > MAX_TOOL_OUTPUT_CHARS) output = output.slice(0, MAX_TOOL_OUTPUT_CHARS) + "\n[truncated]";
      const duration = Date.now() - started;
      this.db
        .prepare(`UPDATE messages SET tool_state = ?, tool_duration_ms = ?, tool_summary = ?, tool_output = ?, tool_input = ?, updated_at = ? WHERE id = ?`)
        .run(ok ? "done" : "error", duration, summary.slice(0, 300), output, JSON.stringify(resolved.effectiveArgs), Date.now(), messageId);
      state.activeToolMessageId = null;
      events.publish("message.updated", { message: store.getMessage(messageId) });
      events.publish("tool.completed", { threadId, messageId, name: resolved.effectiveName, ok, durationMs: duration });
      this.gateway.recordToolUsage({
        botId,
        threadId,
        toolName: resolved.effectiveName,
        durationMs: duration,
        ok,
        error: ok ? "" : output,
      });
      state.convo.push({ role: "tool", tool_call_id: tc.id, content: ok ? output : `Error: ${output}` });
      state.toolExecuted = true;
    }
  }

  private handleTurnError(state: TurnState, err: unknown, assistantIdOverride: string | null, _extra: string): void {
    if (this.closed) return;
    const now = Date.now();
    const active = state.active;
    const assistantId = active.assistantMessageId ?? assistantIdOverride;
    const aborted = active.abort.signal.aborted || isAbortError(err);
    if (aborted) {
      if (assistantId) {
        const row = this.db.prepare(`SELECT content, status FROM messages WHERE id = ?`).get(assistantId) as
          | { content: string; status: string }
          | undefined;
        if (row && row.status === "streaming") {
          this.db
            .prepare(`UPDATE messages SET status = 'cancelled', updated_at = ? WHERE id = ?`)
            .run(now, assistantId);
        }
        this.events.publish("message.updated", { message: this.store.getMessage(assistantId) });
      }
      this.approvals.cancelPendingForThread(state.threadId);
      this.db.prepare(`UPDATE turn_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(now, state.jobId);
      this.events.publish("turn.stopped", { threadId: state.threadId, messageId: assistantId });
      return;
    }
    this.logger?.error("Turn failed", { threadId: state.threadId, botId: state.botId, error: err instanceof Error ? err.message : String(err) });
    const message =
      err instanceof ModelNotConfiguredError
        ? err.message
        : (err as { status?: number }).status && err instanceof AppError
          ? err.message
          : err instanceof Error && (err as { status?: number }).status
            ? err.message
            : `The turn failed: ${(err as Error).message || "unknown error"}. Check the model settings and try again.`;
    // Update the streaming/failed assistant message written by the loop, or create one if none exists yet.
    const target = assistantId ?? null;
    if (target) {
      const row = this.db.prepare(`SELECT content, status FROM messages WHERE id = ?`).get(target) as
        | { content: string; status: string }
        | undefined;
      const existing = row?.content ?? "";
      this.db
        .prepare(`UPDATE messages SET content = ?, status = 'failed', tool_state = NULL, updated_at = ? WHERE id = ?`)
        .run(existing ? `${existing}\n\n${message}` : message, now, target);
      this.events.publish("message.updated", { message: this.store.getMessage(target) });
    } else {
      try {
        const row = this.store.insertMessage({
          threadId: state.threadId,
          parentId: state.currentLeaf,
          role: "assistant",
          kind: "text",
          content: message,
          status: "failed",
        });
        state.currentLeaf = row.id;
        this.setThreadLeaf(state.threadId, state.currentLeaf);
        this.events.publish("message.created", { message: this.store.getMessage(row.id) });
      } catch {
        // thread may be gone
      }
    }
    this.db.prepare(`UPDATE turn_jobs SET status = 'failed', updated_at = ? WHERE id = ?`).run(now, state.jobId);
    this.events.publish("turn.failed", { threadId: state.threadId, messageId: assistantId, error: message });
  }
}
