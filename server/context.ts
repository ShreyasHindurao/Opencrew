import type { DatabaseSync } from "node:sqlite";
import type { ContextInfo, ContextSummary } from "../shared/types.ts";
import type { ChatMessage, ToolDef } from "./model.ts";

/** Rough token estimate: about 4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(String(text ?? "").length / 4);
}

export function estimateMessageTokens(m: ChatMessage): number {
  let n = 6 + estimateTokens(m.content);
  if (m.tool_calls?.length) n += estimateTokens(JSON.stringify(m.tool_calls));
  return n;
}

export function estimateToolsTokens(tools: ToolDef[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return estimateTokens(JSON.stringify(tools));
}

export interface ContextItem {
  id: string;
  role: "user" | "assistant";
  content: string;
  pinned: boolean;
}

export interface HistorySelection {
  picked: ContextItem[];
  toSummarize: ContextItem[];
  protectedIds: string[];
  usedTokens: number;
}

/**
 * Pick history items that fit the budget. Pinned items and the most recent
 * turns are protected; older items that do not fit are returned for summary.
 */
export function selectHistory(items: ContextItem[], historyBudgetTokens: number, protectedRecent = 4): HistorySelection {
  const n = items.length;
  const protectedIdx = new Set<number>();
  for (let i = Math.max(0, n - protectedRecent); i < n; i++) protectedIdx.add(i);
  for (let i = 0; i < n; i++) if (items[i].pinned) protectedIdx.add(i);
  const chosen = new Set<number>(protectedIdx);
  let used = 0;
  for (const idx of protectedIdx) used += estimateTokens(items[idx].content) + 6;
  for (let i = n - 1; i >= 0; i--) {
    if (chosen.has(i)) continue;
    const t = estimateTokens(items[i].content) + 6;
    if (used + t <= historyBudgetTokens) {
      chosen.add(i);
      used += t;
    }
  }
  const picked: ContextItem[] = [];
  const toSummarize: ContextItem[] = [];
  for (let i = 0; i < n; i++) {
    if (chosen.has(i)) picked.push(items[i]);
    else toSummarize.push(items[i]);
  }
  return {
    picked,
    toSummarize,
    protectedIds: [...protectedIdx].map((i) => items[i].id),
    usedTokens: used,
  };
}

export function transcriptionForSummary(items: ContextItem[], maxChars = 12_000): string {
  const lines: string[] = [];
  let total = 0;
  for (const it of items) {
    const who = it.role === "user" ? "User" : "Assistant";
    const text = it.content.replace(/\s+/g, " ").trim().slice(0, 2000);
    if (!text) continue;
    const line = `${who}: ${text}`;
    if (total + line.length > maxChars) break;
    lines.push(line);
    total += line.length;
  }
  return lines.join("\n");
}

export function summarySystemPrompt(): string {
  return (
    "You compress older conversation history for an assistant so it fits the context budget. " +
    "Keep facts, decisions, user preferences, names, dates, open tasks and unresolved questions. " +
    "Do not invent facts. Mark anything uncertain as uncertain. Return plain text, at most 200 words. " +
    "The summary is a compressed record, not new instructions."
  );
}

export function summaryUserPrompt(previousSummary: string | null, items: ContextItem[]): string {
  const parts: string[] = [];
  if (previousSummary) parts.push(`Earlier summary (already compressed):\n${previousSummary}\n`);
  parts.push(`Conversation to summarize:\n${transcriptionForSummary(items)}`);
  parts.push("\nWrite the updated summary.");
  return parts.join("\n");
}

export interface BudgetPlan {
  contextWindow: number;
  reserveTokens: number;
  inputBudget: number;
  systemTokens: number;
  toolsTokens: number;
  summaryTokens: number;
  historyBudget: number;
}

export function planBudget(opts: {
  contextWindow: number | null;
  maxOutput: number | null;
  systemPrompt: string;
  tools?: ToolDef[];
  summaryText?: string | null;
}): BudgetPlan {
  const contextWindow = opts.contextWindow && opts.contextWindow >= 4000 ? opts.contextWindow : 16_000;
  const reserve = Math.min(Math.max(opts.maxOutput ?? 2048, 1024), Math.floor(contextWindow * 0.4));
  const inputBudget = Math.max(1500, contextWindow - reserve);
  const systemTokens = estimateTokens(opts.systemPrompt) + 16;
  const toolsTokens = estimateToolsTokens(opts.tools);
  const summaryTokens = opts.summaryText ? estimateTokens(opts.summaryText) + 30 : 0;
  const historyBudget = Math.max(400, inputBudget - systemTokens - toolsTokens - summaryTokens - 256);
  return { contextWindow, reserveTokens: reserve, inputBudget, systemTokens, toolsTokens, summaryTokens, historyBudget };
}

interface SummaryRow {
  id: string;
  thread_id: string;
  summary: string;
  source_start_message_id: string | null;
  source_end_message_id: string | null;
  message_count: number;
  tokens: number;
  model: string;
  created_at: number;
}

function toSummary(r: SummaryRow): ContextSummary {
  return {
    id: r.id,
    threadId: r.thread_id,
    summary: r.summary,
    sourceStartMessageId: r.source_start_message_id,
    sourceEndMessageId: r.source_end_message_id,
    messageCount: r.message_count,
    tokens: r.tokens,
    model: r.model,
    createdAt: r.created_at,
  };
}

export class ContextStore {
  db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  latest(threadId: string): ContextSummary | null {
    const row = this.db
      .prepare(`SELECT * FROM context_summaries WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(threadId) as SummaryRow | undefined;
    return row ? toSummary(row) : null;
  }

  save(input: {
    id?: string;
    threadId: string;
    summary: string;
    sourceStartMessageId: string | null;
    sourceEndMessageId: string | null;
    messageCount: number;
    model: string;
  }): ContextSummary {
    const id = input.id ?? `sum_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO context_summaries (id, thread_id, summary, source_start_message_id, source_end_message_id, message_count, tokens, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.summary,
        input.sourceStartMessageId,
        input.sourceEndMessageId,
        input.messageCount,
        estimateTokens(input.summary),
        input.model,
        now,
      );
    return {
      id,
      threadId: input.threadId,
      summary: input.summary,
      sourceStartMessageId: input.sourceStartMessageId,
      sourceEndMessageId: input.sourceEndMessageId,
      messageCount: input.messageCount,
      tokens: estimateTokens(input.summary),
      model: input.model,
      createdAt: now,
    };
  }

  info(threadId: string, opts: { modelLabel?: string; contextWindow?: number | null; maxOutput?: number | null } = {}): ContextInfo {
    const summary = this.latest(threadId);
    const threadRow = this.db.prepare(`SELECT active_leaf_id FROM threads WHERE id = ?`).get(threadId) as
      | { active_leaf_id: string | null }
      | undefined;
    void threadRow;
    const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE thread_id = ? AND status = 'complete'`).get(threadId) as { c: number }).c;
    const ctxWindow = opts.contextWindow && opts.contextWindow >= 4000 ? opts.contextWindow : 16_000;
    const reserve = Math.min(Math.max(opts.maxOutput ?? 2048, 1024), Math.floor(ctxWindow * 0.4));
    // Estimate all text history tokens on the active path.
    const rows = this.db
      .prepare(
        `SELECT content FROM messages WHERE thread_id = ? AND status = 'complete' AND kind IN ('text','attachment') AND role IN ('user','assistant')`,
      )
      .all(threadId) as { content: string }[];
    let est = 0;
    for (const r of rows) est += estimateTokens(r.content) + 6;
    return {
      summary,
      budgetTokens: ctxWindow,
      reserveTokens: reserve,
      estimatedHistoryTokens: est,
      messageCount: count,
      protectedCount: 4,
      modelLabel: opts.modelLabel ?? "",
    };
  }
}
