import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";

type Row = Record<string, any>;

export interface AnalyticsFilter {
  from?: number;
  to?: number;
  botId?: string;
  departmentId?: string;
  projectId?: string;
  bucket?: "hour" | "day";
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function round(n: number, digits = 4): number {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

/**
 * Privacy-preserving observability: only aggregates and metadata are returned.
 * Message and transcript content is never selected by these queries.
 */
export class AnalyticsService {
  private db: DatabaseSync;
  private store: Store;

  constructor(deps: { db: DatabaseSync; store: Store }) {
    this.db = deps.db;
    this.store = deps.store;
  }

  private window(filter: AnalyticsFilter): { from: number; to: number } {
    const to = Number(filter.to) || Date.now();
    const fromDefault = to - 7 * 86_400_000;
    const from = Number(filter.from) || fromDefault;
    if (from > to) throw new AppError(400, "The start of the time window must be before the end.");
    if (to - from > 366 * 86_400_000) throw new AppError(400, "Choose a time window of one year or less.");
    return { from, to };
  }

  private botScope(filter: AnalyticsFilter): string[] | null {
    if (filter.botId) return [filter.botId];
    if (filter.departmentId) {
      const rows = this.db.prepare(`SELECT bot_id FROM department_members WHERE department_id = ?`).all(filter.departmentId) as Row[];
      return rows.map((r) => String(r.bot_id));
    }
    return null;
  }

  private inClause(ids: string[]): string {
    return ids.length ? ids.map(() => "?").join(",") : "''";
  }

  overview(filter: AnalyticsFilter = {}): Record<string, any> {
    const { from, to } = this.window(filter);
    const bots = this.botScope(filter);
    const projectId = filter.projectId || null;
    // Receipts query.
    const rWhere: string[] = [`started_at >= ?`, `started_at <= ?`];
    const rParams: (string | number)[] = [from, to];
    if (bots) {
      rWhere.push(`bot_id IN (${this.inClause(bots)})`);
      rParams.push(...bots);
    }
    if (projectId) {
      rWhere.push(`(thread_id IN (SELECT thread_id FROM project_threads WHERE project_id = ?) OR thread_id IN (SELECT id FROM threads WHERE project_id = ?))`);
      rParams.push(projectId, projectId);
    }
    const receipts = this.db.prepare(`SELECT * FROM run_receipts WHERE ${rWhere.join(" AND ")} ORDER BY started_at ASC`).all(...rParams) as Row[];
    const statuses: Record<string, number> = { running: 0, done: 0, failed: 0, cancelled: 0 };
    const durations: number[] = [];
    let tokens = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let costUsd = 0;
    let unknownCostRuns = 0;
    let toolCalls = 0;
    let failedTools = 0;
    let retries = 0;
    let approvalsInRuns = 0;
    const byBot = new Map<string, { botId: string; runs: number; failed: number; tokens: number; costUsd: number; durationMs: number }>();
    for (const r of receipts) {
      const st = String(r.status);
      statuses[st] = (statuses[st] ?? 0) + 1;
      if (r.finished_at && r.duration_ms !== null && r.status !== "running") durations.push(Number(r.duration_ms) || 0);
      promptTokens += Number(r.prompt_tokens) || 0;
      completionTokens += Number(r.completion_tokens) || 0;
      tokens += (Number(r.prompt_tokens) || 0) + (Number(r.completion_tokens) || 0);
      costUsd += Number(r.cost_usd) || 0;
      if (r.cost_known === 0) unknownCostRuns++;
      toolCalls += Number(r.tool_calls) || 0;
      failedTools += Number(r.failed_tools) || 0;
      retries += Number(r.retries) || 0;
      approvalsInRuns += Number(r.approval_count) || 0;
      if (r.bot_id) {
        const key = String(r.bot_id);
        const cur = byBot.get(key) ?? { botId: key, runs: 0, failed: 0, tokens: 0, costUsd: 0, durationMs: 0 };
        cur.runs++;
        if (st === "failed") cur.failed++;
        cur.tokens += (Number(r.prompt_tokens) || 0) + (Number(r.completion_tokens) || 0);
        cur.costUsd += Number(r.cost_usd) || 0;
        cur.durationMs += Number(r.duration_ms) || 0;
        byBot.set(key, cur);
      }
    }
    durations.sort((a, b) => a - b);
    const totalRuns = receipts.length;
    const terminal = statuses.done + statuses.failed + statuses.cancelled;
    const successRate = terminal > 0 ? statuses.done / terminal : null;

    // Usage by model (usage_events includes all model calls, including non-chat helpers).
    const uWhere: string[] = [`created_at >= ?`, `created_at <= ?`];
    const uParams: (string | number)[] = [from, to];
    if (bots) {
      uWhere.push(`bot_id IN (${this.inClause(bots)})`);
      uParams.push(...bots);
    }
    if (projectId) {
      uWhere.push(`(project_id = ? OR thread_id IN (SELECT thread_id FROM project_threads WHERE project_id = ?))`);
      uParams.push(projectId, projectId);
    }
    const usageRows = this.db.prepare(`SELECT model, COUNT(*) AS calls, COALESCE(SUM(prompt_tokens),0) AS prompt, COALESCE(SUM(completion_tokens),0) AS completion, COALESCE(SUM(cost_usd),0) AS cost FROM usage_events WHERE ${uWhere.join(" AND ")} GROUP BY model ORDER BY cost DESC LIMIT 20`).all(...uParams) as Row[];
    const usageTotal = this.db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(prompt_tokens),0) AS prompt, COALESCE(SUM(completion_tokens),0) AS completion, COALESCE(SUM(cost_usd),0) AS cost, COALESCE(SUM(CASE WHEN cost_known = 0 THEN 1 ELSE 0 END),0) AS unknown FROM usage_events WHERE ${uWhere.join(" AND ")}`).get(...uParams) as Row;

    // Tool failure rate from tool_usage.
    const tWhere: string[] = [`created_at >= ?`, `created_at <= ?`];
    const tParams: (string | number)[] = [from, to];
    if (bots) {
      tWhere.push(`bot_id IN (${this.inClause(bots)})`);
      tParams.push(...bots);
    }
    if (projectId) {
      tWhere.push(`(thread_id IN (SELECT thread_id FROM project_threads WHERE project_id = ?) OR task_id IN (SELECT task_id FROM project_tasks WHERE project_id = ?))`);
      tParams.push(projectId, projectId);
    }
    const toolAgg = this.db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS failed, COALESCE(AVG(duration_ms),0) AS avg_ms FROM tool_usage WHERE ${tWhere.join(" AND ")}`).get(...tParams) as Row;
    const toolByTool = this.db.prepare(`SELECT tool_name, COUNT(*) AS calls, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS failed FROM tool_usage WHERE ${tWhere.join(" AND ")} GROUP BY tool_name ORDER BY failed DESC, calls DESC LIMIT 10`).all(...tParams) as Row[];

    // Approvals.
    const aWhere: string[] = [`created_at >= ?`, `created_at <= ?`];
    const aParams: (string | number)[] = [from, to];
    if (bots) {
      aWhere.push(`thread_id IN (SELECT id FROM threads WHERE bot_id IN (${this.inClause(bots)}))`);
      aParams.push(...bots);
    }
    if (projectId) {
      aWhere.push(`thread_id IN (SELECT thread_id FROM project_threads WHERE project_id = ?)`);
      aParams.push(projectId);
    }
    const approvalRows = this.db.prepare(`SELECT status, created_at, decided_at FROM approvals WHERE ${aWhere.join(" AND ")}`).all(...aParams) as Row[];
    const approvalWaits: number[] = [];
    let pendingApprovals = 0;
    for (const a of approvalRows) {
      if (a.status === "pending") pendingApprovals++;
      if (a.decided_at) approvalWaits.push(Math.max(0, Number(a.decided_at) - Number(a.created_at)));
    }
    approvalWaits.sort((a, b) => a - b);

    // Messages / memory recall counts (counts only; no content).
    let recalls = 0;
    try {
      if (bots) recalls = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM memory_recalls WHERE created_at >= ? AND created_at <= ? AND bot_id IN (${this.inClause(bots)})`).get(from, to, ...bots) as Row).c);
      else recalls = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM memory_recalls WHERE created_at >= ? AND created_at <= ?`).get(from, to) as Row).c);
    } catch {
      recalls = 0;
    }

    // Evaluation scores over the same window.
    let evalRuns = 0;
    let evalObjectivePass = 0;
    let evalObjectiveScored = 0;
    let evalJudgeSum = 0;
    let evalJudgeCount = 0;
    try {
      const eWhere: string[] = [`r.started_at >= ?`, `r.started_at <= ?`];
      const eParams: (string | number)[] = [from, to];
      if (bots) {
        eWhere.push(`r.bot_id IN (${this.inClause(bots)})`);
        eParams.push(...bots);
      }
      const evalRows = this.db.prepare(`SELECT r.id, er.objective_pass, er.judge_score FROM eval_runs r LEFT JOIN eval_results er ON er.run_id = r.id WHERE ${eWhere.join(" AND ")}`).all(...eParams) as Row[];
      const runSet = new Set<string>();
      for (const e of evalRows) {
        runSet.add(String(e.id));
        if (e.objective_pass !== null && e.objective_pass !== undefined) {
          evalObjectiveScored++;
          if (e.objective_pass) evalObjectivePass++;
        }
        if (e.judge_score !== null && e.judge_score !== undefined) {
          evalJudgeCount++;
          evalJudgeSum += Number(e.judge_score);
        }
      }
      evalRuns = runSet.size;
    } catch {
      // eval tables may be empty
    }

    // Environment uptime / idle snapshot.
    const envs = this.db.prepare(`SELECT status, COUNT(*) AS c FROM environments GROUP BY status`).all() as Row[];
    const envCounts: Record<string, number> = {};
    for (const e of envs) envCounts[String(e.status)] = Number(e.c);

    // Live status.
    const totalAgents = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM bots WHERE deleted_at IS NULL AND archived = 0`).get() as Row).c);
    const busyJobs = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM turn_jobs WHERE status = 'running'`).get() as Row).c);
    const queuedJobs = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM turn_jobs WHERE status = 'queued'`).get() as Row).c);
    const activeRoutines = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM routines WHERE status = 'active'`).get() as Row).c);
    const pendingProposals = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM improvement_proposals WHERE status = 'pending_approval'`).get() as Row).c);
    const pendingHiring = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM hiring_proposals WHERE status = 'pending_approval'`).get() as Row).c);
    const pausedBotIds = bots ? bots : (this.db.prepare(`SELECT bot_id FROM agent_state WHERE state IN ('paused','suspended','offboarding','retired','archived')`).all() as Row[]).map((r) => String(r.bot_id));
    const pausedAgents = pausedBotIds.filter((id) => {
      const st = this.db.prepare(`SELECT state FROM agent_state WHERE bot_id = ?`).get(id) as Row | undefined;
      return st && ["paused", "suspended", "offboarding", "retired", "archived"].includes(String(st.state));
    }).length;

    return {
      window: { from, to },
      filter: { botId: filter.botId ?? null, departmentId: filter.departmentId ?? null, projectId },
      privacy: { transcriptContent: false, note: "Metrics use counts, timings and usage records only. Message and transcript content is not included." },
      live: {
        totalAgents,
        pausedAgents,
        busyJobs,
        queuedJobs,
        pendingApprovals,
        activeRoutines,
        pendingProposals,
        pendingHiring,
        environments: { running: envCounts.running ?? 0, stopped: envCounts.stopped ?? 0, error: envCounts.error ?? 0, idleRunning: Math.max(0, (envCounts.running ?? 0)) },
      },
      runs: {
        total: totalRuns,
        done: statuses.done,
        failed: statuses.failed,
        cancelled: statuses.cancelled,
        running: statuses.running,
        successRate: successRate === null ? null : round(successRate),
        latencyMs: { p50: percentile(durations, 50), p95: percentile(durations, 95), avg: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null },
        tokens,
        promptTokens,
        completionTokens,
        costUsd: round(costUsd),
        costEstimated: true,
        costSource: "Estimated from the model price table and token usage. Unknown prices make cost incomplete.",
        unknownCostRuns,
        retries,
        toolCalls,
        failedTools,
        toolFailureRate: toolCalls > 0 ? round(failedTools / toolCalls) : null,
        approvalsInRuns,
      },
      usage: {
        calls: Number(usageTotal.calls) || 0,
        promptTokens: Number(usageTotal.prompt) || 0,
        completionTokens: Number(usageTotal.completion) || 0,
        costUsd: round(Number(usageTotal.cost) || 0),
        costEstimated: true,
        costSource: "Estimated from the model price table.",
        unknownCostCalls: Number(usageTotal.unknown) || 0,
        byModel: usageRows.map((u) => ({ model: u.model ?? "(unknown)", calls: Number(u.calls) || 0, promptTokens: Number(u.prompt) || 0, completionTokens: Number(u.completion) || 0, costUsd: round(Number(u.cost) || 0) })),
      },
      tools: {
        calls: Number(toolAgg.calls) || 0,
        failed: Number(toolAgg.failed) || 0,
        failureRate: Number(toolAgg.calls) > 0 ? round(Number(toolAgg.failed) / Number(toolAgg.calls)) : null,
        avgDurationMs: Math.round(Number(toolAgg.avg_ms) || 0),
        topFailing: toolByTool.map((t) => ({ name: t.tool_name, calls: Number(t.calls) || 0, failed: Number(t.failed) || 0 })),
      },
      approvals: {
        total: approvalRows.length,
        pending: pendingApprovals,
        avgWaitMs: approvalWaits.length ? Math.round(approvalWaits.reduce((a, b) => a + b, 0) / approvalWaits.length) : null,
        p95WaitMs: percentile(approvalWaits, 95),
      },
      agents: Array.from(byBot.values())
        .map((b) => {
          let name = b.botId;
          try {
            name = this.store.getBot(b.botId).name;
          } catch {
            name = "(deleted bot)";
          }
          return { botId: b.botId, name, runs: b.runs, failed: b.failed, tokens: b.tokens, costUsd: round(b.costUsd), avgDurationMs: b.runs ? Math.round(b.durationMs / b.runs) : null };
        })
        .sort((a, b) => b.runs - a.runs)
        .slice(0, 25),
      memory: { recalls },
      evaluations: {
        runs: evalRuns,
        objectivePassRate: evalObjectiveScored > 0 ? round(evalObjectivePass / evalObjectiveScored) : null,
        objectiveScored: evalObjectiveScored,
        averageJudgeScore: evalJudgeCount > 0 ? round(evalJudgeSum / evalJudgeCount, 2) : null,
        judgeScored: evalJudgeCount,
        note: "Objective pass rates and judge scores come from evaluation runs in this window and are benchmark-specific.",
      },
      environments: envCounts,
      generatedAt: Date.now(),
    };
  }

  timeseries(filter: AnalyticsFilter = {}): Record<string, any> {
    const { from, to } = this.window(filter);
    const bucket = filter.bucket === "day" ? "day" : "hour";
    const step = bucket === "day" ? 86_400_000 : 3_600_000;
    const start = Math.floor(from / step) * step;
    const bots = this.botScope(filter);
    const projectId = filter.projectId || null;
    const points: { start: number; end: number; runs: number; done: number; failed: number; cancelled: number; tokens: number; costUsd: number; toolCalls: number; failedTools: number }[] = [];
    for (let t = start; t <= to && points.length < 1000; t += step) {
      points.push({ start: t, end: t + step - 1, runs: 0, done: 0, failed: 0, cancelled: 0, tokens: 0, costUsd: 0, toolCalls: 0, failedTools: 0 });
    }
    if (points.length === 0) throw new AppError(400, "The time window is too small for this bucket size.");
    const index = (ts: number) => Math.floor((ts - start) / step);
    const rWhere: string[] = [`started_at >= ?`, `started_at <= ?`];
    const rParams: (string | number)[] = [from, to];
    if (bots) {
      rWhere.push(`bot_id IN (${this.inClause(bots)})`);
      rParams.push(...bots);
    }
    if (projectId) {
      rWhere.push(`thread_id IN (SELECT thread_id FROM project_threads WHERE project_id = ?)`);
      rParams.push(projectId);
    }
    const receipts = this.db.prepare(`SELECT started_at, status, prompt_tokens, completion_tokens, cost_usd, tool_calls, failed_tools FROM run_receipts WHERE ${rWhere.join(" AND ")}`).all(...rParams) as Row[];
    for (const r of receipts) {
      const i = index(Number(r.started_at));
      const p = points[i];
      if (!p) continue;
      p.runs++;
      if (r.status === "done") p.done++;
      else if (r.status === "failed") p.failed++;
      else if (r.status === "cancelled") p.cancelled++;
      p.tokens += (Number(r.prompt_tokens) || 0) + (Number(r.completion_tokens) || 0);
      p.costUsd += Number(r.cost_usd) || 0;
      p.toolCalls += Number(r.tool_calls) || 0;
      p.failedTools += Number(r.failed_tools) || 0;
    }
    for (const p of points) p.costUsd = round(p.costUsd);
    return {
      window: { from, to },
      bucket,
      points,
      privacy: { transcriptContent: false },
      costEstimated: true,
      costSource: "Estimated from the model price table.",
      generatedAt: Date.now(),
    };
  }

  export(filter: AnalyticsFilter = {}, format: "json" | "csv" = "json"): { format: string; mime: string; filename: string; content: string } {
    const overview = this.overview(filter);
    const series = this.timeseries({ ...filter, bucket: filter.bucket === "day" ? "day" : "hour" });
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "csv") {
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = ["opencrew analytics export"];
      lines.push(`generatedAt,${overview.generatedAt}`);
      lines.push(`windowFrom,${overview.window.from}`);
      lines.push(`windowTo,${overview.window.to}`);
      lines.push(`note,${esc("Cost is estimated from the price table. Transcript content is not included.")}`);
      lines.push("");
      lines.push("metric,value");
      const flat: [string, unknown][] = [
        ["runs.total", overview.runs.total],
        ["runs.done", overview.runs.done],
        ["runs.failed", overview.runs.failed],
        ["runs.cancelled", overview.runs.cancelled],
        ["runs.successRate", overview.runs.successRate],
        ["runs.latencyP50Ms", overview.runs.latencyMs.p50],
        ["runs.latencyP95Ms", overview.runs.latencyMs.p95],
        ["runs.tokens", overview.runs.tokens],
        ["runs.costUsdEstimated", overview.runs.costUsd],
        ["tools.calls", overview.tools.calls],
        ["tools.failed", overview.tools.failed],
        ["tools.failureRate", overview.tools.failureRate],
        ["approvals.total", overview.approvals.total],
        ["approvals.avgWaitMs", overview.approvals.avgWaitMs],
        ["evaluations.runs", overview.evaluations.runs],
        ["evaluations.objectivePassRate", overview.evaluations.objectivePassRate],
        ["evaluations.averageJudgeScore", overview.evaluations.averageJudgeScore],
        ["memory.recalls", overview.memory.recalls],
        ["live.totalAgents", overview.live.totalAgents],
        ["live.busyJobs", overview.live.busyJobs],
      ];
      for (const [k, v] of flat) lines.push(`${k},${esc(v)}`);
      lines.push("");
      lines.push("bucketStart,runs,done,failed,cancelled,tokens,costUsdEstimated,toolCalls,failedTools");
      for (const p of series.points) lines.push([p.start, p.runs, p.done, p.failed, p.cancelled, p.tokens, p.costUsd, p.toolCalls, p.failedTools].join(","));
      return { format: "csv", mime: "text/csv; charset=utf-8", filename: `opencrew-analytics-${stamp}.csv`, content: lines.join("\n") };
    }
    return { format: "json", mime: "application/json; charset=utf-8", filename: `opencrew-analytics-${stamp}.json`, content: JSON.stringify({ exportedAt: Date.now(), overview, timeseries: series }, null, 2) };
  }

  /** Recompute and store hourly rollups for the last 48 hours (best-effort cache). */
  rollup(now = Date.now()): number {
    const step = 3_600_000;
    const start = Math.floor((now - 48 * step) / step) * step;
    const points = this.timeseries({ from: start, to: now, bucket: "hour" }).points;
    let count = 0;
    for (const p of points) {
      const metrics: [string, number][] = [
        ["runs", p.runs],
        ["failed", p.failed],
        ["tokens", p.tokens],
        ["cost_usd", p.costUsd],
        ["tool_calls", p.toolCalls],
        ["failed_tools", p.failedTools],
      ];
      for (const [metric, value] of metrics) {
        this.db
          .prepare(`INSERT INTO metrics_rollups (id, bucket_start, bucket, metric, value, created_at) VALUES (?, ?, 'hour', ?, ?, ?) ON CONFLICT(bucket_start, bucket, metric) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`)
          .run(`${p.start}:${metric}`, p.start, metric, value, now);
        count++;
      }
    }
    return count;
  }
}
