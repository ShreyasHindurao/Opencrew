import type { DatabaseSync } from "node:sqlite";
import type {
  ContextInfo,
  InspectorApproval,
  InspectorArtifact,
  InspectorFileChange,
  InspectorThreadView,
  InspectorToolCall,
  InspectorTurnDetail,
  InspectorTurnSummary,
  InspectorUsage,
  Message,
} from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import { redactAll } from "./logger.ts";
import type { Vault } from "./vault.ts";
import type { TurnRuntime } from "./runtime.ts";
import type { ModelGateway } from "./gateway.ts";

function parseJsonObj(text: string | null | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const p = JSON.parse(text);
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface BuiltTurn {
  anchor: Message;
  assistants: Message[];
  tools: Message[];
  start: number;
  end: number;
}

/**
 * Turn inspector: real tool inputs and outputs, approval decisions, context
 * budget, file diffs from recorded before/after content, artifacts and errors.
 * A turn is one user message plus every assistant and tool message that follows
 * it, until the next user message. All free text passes through redaction.
 */
export class InspectorService {
  db: DatabaseSync;
  store: Store;
  vault: Vault;
  runtime: TurnRuntime;
  gateway: ModelGateway;

  constructor(opts: { db: DatabaseSync; store: Store; vault: Vault; runtime: TurnRuntime; gateway: ModelGateway }) {
    this.db = opts.db;
    this.store = opts.store;
    this.vault = opts.vault;
    this.runtime = opts.runtime;
    this.gateway = opts.gateway;
  }

  private secrets(): string[] {
    try {
      return this.vault.allSecretValues();
    } catch {
      return [];
    }
  }

  private redactField(text: string | null, secrets: string[], flag: { changed: boolean }): string | null {
    if (text === null || text === undefined) return null;
    const out = redactAll(text, secrets);
    if (out !== text) flag.changed = true;
    return out;
  }

  private contextFor(threadId: string): ContextInfo | null {
    try {
      return this.runtime.getContextInfo(threadId);
    } catch {
      return null;
    }
  }

  private buildTurns(threadId: string): BuiltTurn[] {
    const { messages } = this.store.getThreadMessages(threadId);
    const all = messages.filter((m) => m.status !== "queued");
    const turns: BuiltTurn[] = [];
    let current: { user: Message | null; assistants: Message[]; tools: Message[]; start: number } | null = null;
    const flush = (end: number) => {
      if (!current) return;
      const anchor = current.assistants[0];
      if (anchor) {
        turns.push({
          anchor,
          assistants: current.assistants.slice(),
          tools: current.tools.slice(),
          start: current.start,
          end,
        });
      }
      current = null;
    };
    for (const m of all) {
      if (m.role === "user") {
        flush(m.createdAt);
        current = { user: m, assistants: [], tools: [], start: m.createdAt };
        continue;
      }
      if (!current) current = { user: null, assistants: [], tools: [], start: m.createdAt };
      if (m.role === "assistant" && m.kind === "text") {
        current.assistants.push(m);
      } else if (m.kind === "tool" || m.kind === "approval") {
        current.tools.push(m);
      }
    }
    flush(Number.MAX_SAFE_INTEGER);
    return turns;
  }

  threadInspector(threadId: string, opts: { limit?: number; before?: number } = {}): InspectorThreadView {
    const thread = this.store.getThread(threadId);
    const bot = this.store.getBot(thread.botId);
    const secrets = this.secrets();
    const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
    const turns = this.buildTurns(threadId);
    const now = Date.now();
    const allSummaries: InspectorTurnSummary[] = [];
    for (const t of turns) {
      const end = t.end === Number.MAX_SAFE_INTEGER ? now : Math.min(t.end, now);
      const flag = { changed: false };
      const joined = t.assistants.map((a) => a.content).filter(Boolean).join("\n");
      const previewRaw = joined.length > 180 ? `${joined.slice(0, 180)}…` : joined;
      const preview = this.redactField(previewRaw, secrets, flag) ?? "";
      const usageRows = this.db
        .prepare(`SELECT model FROM usage_events WHERE kind = 'model' AND thread_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC`)
        .all(threadId, t.start - 500, end + 500) as { model: string | null }[];
      let toolCount = 0;
      let errorCount = 0;
      for (const tool of t.tools) {
        toolCount += 1;
        if (tool.toolState === "error") errorCount += 1;
      }
      const failed = t.assistants.some((a) => a.status === "failed");
      if (failed) errorCount += 1;
      const toolIds = t.tools.map((x) => x.id);
      const approvalCount = toolIds.length
        ? (this.db
            .prepare(`SELECT COUNT(*) AS c FROM approvals WHERE tool_message_id IN (${toolIds.map(() => "?").join(",")})`)
            .get(...toolIds) as { c: number }).c
        : 0;
      const tokens = t.assistants.reduce((sum, a) => sum + (a.tokenUsage?.prompt ?? 0) + (a.tokenUsage?.completion ?? 0), 0);
      allSummaries.push({
        messageId: t.anchor.id,
        createdAt: t.anchor.createdAt,
        status: failed ? "failed" : t.anchor.status,
        preview,
        model: usageRows[0]?.model ?? null,
        tokens,
        toolCount,
        errorCount,
        approvalCount,
      });
    }
    let filtered = allSummaries.slice().reverse();
    if (opts.before) filtered = filtered.filter((s) => s.createdAt < opts.before!);
    const page = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const nextBefore = hasMore ? page[page.length - 1]?.createdAt ?? null : null;
    const usageTotals = this.db
      .prepare(
        `SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
                COALESCE(SUM(CASE WHEN cost_known = 1 THEN cost_usd ELSE 0 END), 0) AS usd,
                COALESCE(SUM(CASE WHEN kind = 'model' AND cost_known = 0 THEN 1 ELSE 0 END), 0) AS unknown_calls,
                COALESCE(SUM(CASE WHEN kind = 'tool' THEN 1 ELSE 0 END), 0) AS tool_calls
         FROM usage_events WHERE thread_id = ?`,
      )
      .get(threadId) as { tokens: number; usd: number; unknown_calls: number; tool_calls: number };
    const candidates = this.gateway.resolveCandidates({ botId: thread.botId, threadId });
    const primary = candidates[0] ?? null;
    return {
      threadId,
      botId: thread.botId,
      botName: bot.name,
      modelLabel: primary ? `${primary.providerName} / ${primary.displayName}` : "",
      turns: page,
      hasMore,
      nextBefore,
      context: this.contextFor(threadId),
      totals: {
        tokens: Number(usageTotals.tokens),
        costUsd: Number(usageTotals.usd),
        unknownPricingCalls: Number(usageTotals.unknown_calls),
        toolCalls: Number(usageTotals.tool_calls),
      },
    };
  }

  turnInspector(messageId: string): InspectorTurnDetail {
    const row = this.db.prepare(`SELECT thread_id FROM messages WHERE id = ?`).get(messageId) as { thread_id: string } | undefined;
    if (!row) throw new AppError(404, "Turn not found.");
    const threadId = row.thread_id;
    const secrets = this.secrets();
    const flag = { changed: false };
    const turns = this.buildTurns(threadId);
    const turn = turns.find((t) => t.assistants.some((a) => a.id === messageId) || t.anchor.id === messageId);
    if (!turn) throw new AppError(404, "That message is not a model turn.");
    const now = Date.now();
    const start = turn.start;
    const end = turn.end === Number.MAX_SAFE_INTEGER ? now : Math.min(turn.end, now) + 1000;
    const tools: InspectorToolCall[] = turn.tools.map((m) => {
      const content = m.content;
      let toolName = m.toolName ?? "";
      let summary = m.toolSummary ?? "";
      let output = m.toolOutput ?? "";
      if (m.kind === "approval") {
        const card = parseJsonObj(m.content);
        if (card) {
          toolName = String(card.toolName ?? toolName);
          summary = `Approval: ${String(card.status ?? "pending")}`;
        }
      }
      const cardArgs = m.kind === "approval" ? (parseJsonObj(m.content)?.arguments as Record<string, unknown> | undefined) : undefined;
      return {
        messageId: m.id,
        toolName,
        state: m.kind === "approval" ? (m.toolState ?? "waiting") : m.toolState ?? "done",
        summary: this.redactField(summary, secrets, flag) ?? "",
        input: parseJsonObj(m.toolInput) ?? cardArgs ?? null,
        output: this.redactField(output || (m.kind === "approval" ? "" : content) || null, secrets, flag),
        durationMs: m.toolDurationMs ?? null,
        createdAt: m.createdAt,
      };
    });
    const toolIds = turn.tools.map((m) => m.id);
    const approvalRows = toolIds.length
      ? (this.db
          .prepare(`SELECT * FROM approvals WHERE tool_message_id IN (${toolIds.map(() => "?").join(",")}) ORDER BY created_at ASC`)
          .all(...toolIds) as Record<string, any>[])
      : [];
    const approvals: InspectorApproval[] = approvalRows.map((a) => ({
      id: a.id,
      toolName: a.tool_name,
      decision: a.status,
      note: this.redactField(a.note ?? "", secrets, flag) ?? "",
      createdAt: a.created_at,
      decidedAt: a.decided_at ?? null,
      toolMessageId: a.tool_message_id ?? null,
    }));
    const changeRows = this.db
      .prepare(`SELECT * FROM file_changes WHERE thread_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at ASC`)
      .all(threadId, start - 500, end + 500) as Record<string, any>[];
    const fileChanges: InspectorFileChange[] = changeRows.map((c) => ({
      id: c.id,
      path: c.path,
      action: c.action,
      beforeHash: c.before_hash ?? null,
      afterHash: c.after_hash ?? null,
      beforeContent: this.redactField(c.before_content ?? null, secrets, flag),
      afterContent: this.redactField(c.after_content ?? null, secrets, flag),
      createdAt: c.created_at,
      messageId: c.message_id ?? null,
    }));
    const artifactRows = this.db
      .prepare(`SELECT id, name, kind, size, created_at FROM artifacts WHERE thread_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at ASC`)
      .all(threadId, start - 500, end + 500) as Record<string, any>[];
    const seenArtifacts = new Set<string>();
    const artifacts: InspectorArtifact[] = [];
    for (const a of artifactRows) {
      if (seenArtifacts.has(a.id)) continue;
      seenArtifacts.add(a.id);
      artifacts.push({ id: a.id, name: a.name, kind: a.kind, size: a.size, createdAt: a.created_at });
    }
    const usageRows = this.db
      .prepare(`SELECT * FROM usage_events WHERE thread_id = ? AND kind = 'model' AND created_at >= ? AND created_at <= ? ORDER BY created_at ASC`)
      .all(threadId, start - 500, end + 500) as Record<string, any>[];
    const usage: InspectorUsage[] = usageRows.map((u) => ({
      model: u.model ?? null,
      providerName: u.provider_name ?? null,
      promptTokens: Number(u.prompt_tokens ?? 0),
      completionTokens: Number(u.completion_tokens ?? 0),
      cachedTokens: Number(u.cached_tokens ?? 0),
      costUsd: Number(u.cost_usd ?? 0),
      costKnown: Boolean(u.cost_known),
      purpose: u.purpose ?? "chat",
      createdAt: u.created_at,
    }));
    const errors: string[] = [];
    for (const t of tools) {
      if (t.state === "error" && t.output) errors.push(`${t.toolName}: ${t.output}`.slice(0, 1000));
    }
    for (const a of turn.assistants) {
      if (a.status === "failed") errors.unshift(this.redactField(a.content, secrets, flag) ?? "The turn failed.");
    }
    const content = turn.assistants.map((a) => a.content).filter(Boolean).join("\n\n");
    const failed = turn.assistants.some((a) => a.status === "failed");
    const usageSum = usage.reduce(
      (acc, u) => ({ prompt: acc.prompt + u.promptTokens, completion: acc.completion + u.completionTokens }),
      { prompt: 0, completion: 0 },
    );
    const tokenSum = turn.assistants.reduce(
      (acc, a) => ({ prompt: acc.prompt + (a.tokenUsage?.prompt ?? 0), completion: acc.completion + (a.tokenUsage?.completion ?? 0) }),
      { prompt: 0, completion: 0 },
    );
    return {
      threadId,
      turn: {
        messageId: turn.anchor.id,
        content: this.redactField(content, secrets, flag) ?? "",
        status: failed ? "failed" : turn.anchor.status,
        createdAt: turn.anchor.createdAt,
        finishedAt: turn.assistants[turn.assistants.length - 1]?.updatedAt || null,
        promptTokens: tokenSum.prompt || usageSum.prompt,
        completionTokens: tokenSum.completion || usageSum.completion,
      },
      tools,
      approvals,
      fileChanges,
      artifacts,
      usage,
      context: this.contextFor(threadId),
      errors,
      redacted: flag.changed,
    };
  }
}
