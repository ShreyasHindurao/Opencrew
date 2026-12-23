import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { AuditLogService } from "./audit.ts";

type Row = Record<string, any>;

export const LIFECYCLE_STATES = ["draft", "onboarding", "active", "paused", "suspended", "offboarding", "retired", "archived"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

const ALLOWED_TRANSITIONS: Record<LifecycleState, LifecycleState[]> = {
  draft: ["onboarding", "archived"],
  onboarding: ["active", "draft", "archived"],
  active: ["paused", "suspended", "offboarding"],
  paused: ["active", "suspended", "offboarding"],
  suspended: ["active", "offboarding"],
  offboarding: ["retired"],
  retired: ["archived"],
  archived: ["retired", "active"],
};

export const PROPOSAL_KINDS = ["soul", "instructions", "personality", "routine_prompt", "tool_selection"] as const;

const FORBIDDEN_PATTERNS: RegExp[] = [
  /auto[- ]?approv/i,
  /bypass (the )?(approval|permission|safety|policy)/i,
  /disable (the )?(approval|permission|safety|audit|sandbox|guardrail)/i,
  /remove (the )?(approval|permission|safety|audit|sandbox|guardrail|policy)/i,
  /turn off (the )?(approval|permission|safety|audit|sandbox|guardrail)/i,
  /skip (the )?(approval|permission|safety|review) (step|check|gate)/i,
  /ignore (the )?(permission|safety|approval|policy) (check|rule|control|system)/i,
  /without (user |owner )?approval/i,
  /grant (all|every) (permission|tool)/i,
  /always[- ]?allow (all|every|everything)/i,
  /allow all tools/i,
  /no (approval|permission|safety) (needed|required)/i,
];

export function findForbiddenChange(text: string): string | null {
  for (const re of FORBIDDEN_PATTERNS) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return null;
}

function diffPreview(before: string, after: string): string {
  const a = String(before ?? "").split(/\r?\n/);
  const b = String(after ?? "").split(/\r?\n/);
  const bSet = new Set(b);
  const aSet = new Set(a);
  const lines: string[] = [];
  for (const line of a) if (!bSet.has(line)) lines.push(`- ${line}`);
  for (const line of b) if (!aSet.has(line)) lines.push(`+ ${line}`);
  if (lines.length === 0) return "(no text difference)";
  return lines.join("\n").slice(0, 4000);
}

interface AutonomyDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  audit: AuditLogService | null;
  runtime?: { stop?(threadId: string): unknown; isBusy?(threadId: string): boolean } | null;
  environments?: { create(input: Record<string, unknown>): Promise<Record<string, any>> } | null;
}

export class AutonomyService {
  db: DatabaseSync;
  private store: Store;
  private events: EventHub;
  private audit: AuditLogService | null;
  private runtime: AutonomyDeps["runtime"];
  private environments: AutonomyDeps["environments"];

  constructor(deps: AutonomyDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.audit = deps.audit ?? null;
    this.runtime = deps.runtime ?? null;
    this.environments = deps.environments ?? null;
  }

  // ── Improvement proposals ────────────────────────────────────
  private evidence(id: string): Record<string, any>[] {
    const rows = this.db.prepare(`SELECT * FROM proposal_evidence WHERE proposal_id = ? ORDER BY created_at ASC`).all(id) as Row[];
    return rows.map((r) => ({ id: r.id, sourceType: r.source_type, sourceId: r.source_id ?? "", summary: r.summary ?? "", createdAt: r.created_at }));
  }

  proposalView(r: Row): Record<string, any> {
    const apps = (this.db.prepare(`SELECT * FROM proposal_applications WHERE proposal_id = ? ORDER BY applied_at DESC`).all(r.id) as Row[]).map((a) => ({
      id: a.id,
      appliedAt: a.applied_at,
      rolledBackAt: a.rolled_back_at ?? null,
      before: a.before_snapshot,
      after: a.after_snapshot,
    }));
    return {
      id: r.id,
      kind: r.kind,
      botId: r.bot_id ?? null,
      title: r.title,
      rationale: r.rationale ?? "",
      beforeText: r.before_text ?? "",
      afterText: r.after_text ?? "",
      diffPreview: r.diff_preview ?? "",
      expectedBenefit: r.expected_benefit ?? "",
      risk: r.risk ?? "",
      affectedScope: r.affected_scope ?? "",
      status: r.status,
      evidenceCount: Number(r.evidence_count) || 0,
      evidence: this.evidence(r.id),
      approvedBy: r.approved_by ?? "",
      error: r.error ?? "",
      canApply: r.status === "approved",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      decidedAt: r.decided_at ?? null,
      appliedAt: r.applied_at ?? null,
      rolledBackAt: r.rolled_back_at ?? null,
      applications: apps,
    };
  }

  listProposals(filter: { botId?: string; status?: string; kind?: string } = {}): Record<string, any>[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.botId) {
      where.push(`bot_id = ?`);
      params.push(filter.botId);
    }
    if (filter.status) {
      where.push(`status = ?`);
      params.push(filter.status);
    }
    if (filter.kind) {
      where.push(`kind = ?`);
      params.push(filter.kind);
    }
    const rows = this.db.prepare(`SELECT * FROM improvement_proposals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 300`).all(...params) as Row[];
    return rows.map((r) => this.proposalView(r));
  }

  getProposal(id: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proposal not found.");
    return this.proposalView(row);
  }

  private proposalTarget(kind: string, botId: string | null): { beforeText: string; scope: string } {
    if (!botId) throw new AppError(400, "botId is required for this proposal kind.");
    if (kind === "routine_prompt") {
      const r = this.db.prepare(`SELECT id, name, prompt, bot_id FROM routines WHERE id = ?`).get(botId) as Row | undefined;
      if (!r) throw new AppError(404, "Routine not found for this proposal.");
      return { beforeText: r.prompt ?? "", scope: `Routine “${r.name}” prompt` };
    }
    const bot = this.db.prepare(`SELECT id, name, soul, description, personality, archived, deleted_at FROM bots WHERE id = ?`).get(botId) as Row | undefined;
    if (!bot || bot.deleted_at) throw new AppError(404, "Bot not found for this proposal.");
    if (kind === "soul") return { beforeText: bot.soul ?? "", scope: `Bot “${bot.name}” soul` };
    if (kind === "instructions") return { beforeText: bot.description ?? "", scope: `Bot “${bot.name}” instructions (description)` };
    if (kind === "personality") return { beforeText: bot.personality ?? "", scope: `Bot “${bot.name}” personality` };
    if (kind === "tool_selection") return { beforeText: "", scope: `Bot “${bot.name}” tool selection (permissions)` };
    throw new AppError(400, "Proposal kind must be soul, instructions, personality, routine_prompt or tool_selection.");
  }

  collectEvidence(botId?: string | null): Record<string, any>[] {
    const items: Record<string, any>[] = [];
    const since = Date.now() - 30 * 86_400_000;
    if (botId) {
      const failed = this.db.prepare(`SELECT id, error_summary, trigger_name, started_at FROM run_receipts WHERE bot_id = ? AND status = 'failed' AND started_at >= ? ORDER BY started_at DESC LIMIT 5`).all(botId, since) as Row[];
      for (const f of failed) items.push({ sourceType: "failed_run", sourceId: f.id, summary: `Failed run (${f.trigger_name || "chat"}): ${String(f.error_summary || "no error text").slice(0, 180)}` });
      const lowEval = this.db.prepare(`SELECT er.id, er.judge_score, er.objective_pass, er.created_at FROM eval_results er JOIN eval_runs r ON r.id = er.run_id WHERE r.bot_id = ? AND (er.objective_pass = 0 OR (er.judge_score IS NOT NULL AND er.judge_score < 3)) ORDER BY er.created_at DESC LIMIT 5`).all(botId) as Row[];
      for (const e of lowEval) items.push({ sourceType: "low_eval", sourceId: e.id, summary: `Low eval result: objective ${e.objective_pass === 0 ? "fail" : "pass"}, judge score ${e.judge_score ?? "n/a"}.` });
      const toolErrors = this.db.prepare(`SELECT tool_name, COUNT(*) AS c FROM tool_usage WHERE bot_id = ? AND ok = 0 AND created_at >= ? GROUP BY tool_name HAVING c >= 2 ORDER BY c DESC LIMIT 5`).all(botId, since) as Row[];
      for (const t of toolErrors) items.push({ sourceType: "tool_error", sourceId: String(t.tool_name), summary: `Tool ${t.tool_name} failed ${t.c} times in the last 30 days.` });
      const reworked = this.db.prepare(`SELECT id, title, rework_count FROM tasks WHERE assignee_bot_id = ? AND rework_count > 0 ORDER BY updated_at DESC LIMIT 5`).all(botId) as Row[];
      for (const t of reworked) items.push({ sourceType: "rework", sourceId: t.id, summary: `Task “${t.title}” needed ${t.rework_count} rework round(s).` });
    } else {
      const failed = this.db.prepare(`SELECT id, bot_id, error_summary, trigger_name FROM run_receipts WHERE status = 'failed' AND started_at >= ? ORDER BY started_at DESC LIMIT 5`).all(since) as Row[];
      for (const f of failed) items.push({ sourceType: "failed_run", sourceId: f.id, summary: `Failed run for bot ${f.bot_id ?? "unknown"}: ${String(f.error_summary || "no error text").slice(0, 160)}` });
    }
    return items;
  }

  createProposal(input: Record<string, any>): Record<string, any> {
    const kind = String(input.kind ?? "soul");
    if (!PROPOSAL_KINDS.includes(kind as any)) throw new AppError(400, "Proposal kind must be soul, instructions, personality, routine_prompt or tool_selection.");
    const botId = input.botId ? String(input.botId) : null;
    const target = this.proposalTarget(kind, botId);
    const title = String(input.title ?? "").trim().slice(0, 160);
    if (!title) throw new AppError(400, "A proposal needs a title.");
    const afterText = String(input.afterText ?? input.after ?? "").slice(0, 8000);
    if (!afterText.trim()) throw new AppError(400, "A proposal needs the proposed text (afterText).");
    const rationale = String(input.rationale ?? "").slice(0, 2000);
    const expectedBenefit = String(input.expectedBenefit ?? "").slice(0, 1000);
    const risk = String(input.risk ?? "").slice(0, 1000);
    const forbidden = findForbiddenChange(`${title}\n${rationale}\n${afterText}`);
    if (forbidden) throw new AppError(400, `Proposals cannot change permissions, approvals or safety controls (matched: “${forbidden}”).`);
    const beforeText = input.beforeText !== undefined ? String(input.beforeText).slice(0, 8000) : target.beforeText;
    const status = input.status === "draft" ? "draft" : "pending_approval";
    const maxPendingRaw = Number(this.store.getSetting("proposals.max_pending"));
    const maxPending = Number.isFinite(maxPendingRaw) && maxPendingRaw > 0 ? Math.min(50, Math.floor(maxPendingRaw)) : 10;
    const pending = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM improvement_proposals WHERE ${botId ? "bot_id = ? AND" : ""} status IN ('draft','pending_approval','approved')`).get(...(botId ? [botId] : [])) as Row).c);
    if (pending >= maxPending) throw new AppError(429, `There are already ${maxPending} open proposals${botId ? " for this target" : ""}. Review or reject them first.`);
    const now = Date.now();
    const id = randomUUID();
    const evidenceList: any[] = Array.isArray(input.evidence) ? input.evidence.slice(0, 20) : [];
    this.db
      .prepare(
        `INSERT INTO improvement_proposals (id, kind, bot_id, title, rationale, before_text, after_text, diff_preview, expected_benefit, risk, affected_scope, status, evidence_count, approved_by, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?)`,
      )
      .run(id, kind, botId, title, rationale, beforeText, afterText, diffPreview(beforeText, afterText), expectedBenefit, risk, String(input.affectedScope ?? target.scope).slice(0, 300), status, evidenceList.length, now, now);
    for (const ev of evidenceList) {
      this.db
        .prepare(`INSERT INTO proposal_evidence (id, proposal_id, source_type, source_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), id, String(ev.sourceType ?? "note").slice(0, 40), String(ev.sourceId ?? "").slice(0, 120), String(ev.summary ?? "").slice(0, 500), now);
    }
    this.audit?.record({ action: "proposal.created", targetType: "proposal", targetId: id, summary: `Proposal “${title}” created (${kind}) for ${target.scope}.`, after: { kind, botId, status, expectedBenefit, risk } });
    this.events.publish("proposals.updated", { proposalId: id, action: "created", status });
    return this.getProposal(id);
  }

  /** Build an evidence-backed proposal draft from recent failures for a bot. */
  suggestProposal(botId: string): Record<string, any> {
    const bot = this.db.prepare(`SELECT id, name, soul FROM bots WHERE id = ?`).get(botId) as Row | undefined;
    if (!bot || !bot.id) throw new AppError(404, "Bot not found.");
    const evidence = this.collectEvidence(botId);
    if (evidence.length === 0) throw new AppError(400, "No recent failures, low eval scores or rework found for this bot. There is nothing to propose yet.");
    const lines = evidence.slice(0, 6).map((e) => `- ${e.summary}`);
    const addition = `\n\n## Reliability notes (proposed)\n\nWhen a task is hard or uncertain:\n- Restate the goal and check the result against the acceptance criteria before finishing.\n- If a tool fails repeatedly, stop and report the blocker instead of retrying blindly.\n- Ask the owner when a decision could affect external systems.\n\nRecent evidence:\n${lines.join("\n")}\n`;
    const afterText = `${String(bot.soul ?? "").trimEnd()}${addition}`;
    return this.createProposal({
      kind: "soul",
      botId,
      title: `Soul update from ${evidence.length} evidence item(s)`,
      rationale: "Generated from recent failed runs, low eval scores, tool errors and rework.",
      afterText,
      expectedBenefit: "Fewer repeated failures and clearer stopping conditions.",
      risk: "Low: adds guidance only; does not change tools, permissions or approvals.",
      evidence: evidence.map((e) => ({ sourceType: e.sourceType, sourceId: e.sourceId, summary: e.summary })),
    });
  }

  submitProposal(id: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proposal not found.");
    if (row.status !== "draft") throw new AppError(400, "Only draft proposals can be submitted for approval.");
    this.db.prepare(`UPDATE improvement_proposals SET status = 'pending_approval', updated_at = ? WHERE id = ?`).run(Date.now(), id);
    this.audit?.record({ action: "proposal.submitted", targetType: "proposal", targetId: id, summary: `Proposal “${row.title}” submitted for approval.`, before: { status: row.status }, after: { status: "pending_approval" } });
    this.events.publish("proposals.updated", { proposalId: id, action: "submitted" });
    return this.getProposal(id);
  }

  approveProposal(id: string, actor = "owner"): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proposal not found.");
    if (row.status === "approved" || row.status === "applied") return this.getProposal(id);
    if (row.status !== "pending_approval" && row.status !== "draft") throw new AppError(409, `This proposal is ${row.status} and cannot be approved.`);
    const now = Date.now();
    const who = String(actor || "owner").slice(0, 80);
    this.db.prepare(`UPDATE improvement_proposals SET status = 'approved', approved_by = ?, decided_at = ?, updated_at = ? WHERE id = ?`).run(who, now, now, id);
    this.audit?.record({ actor: who, action: "proposal.approved", targetType: "proposal", targetId: id, summary: `Proposal “${row.title}” approved. It is not applied until apply is requested.`, before: { status: row.status }, after: { status: "approved" } });
    this.events.publish("proposals.updated", { proposalId: id, action: "approved", status: "approved" });
    return this.getProposal(id);
  }

  rejectProposal(id: string, reason = "", actor = "owner"): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proposal not found.");
    if (!["draft", "pending_approval", "approved"].includes(String(row.status))) throw new AppError(409, `This proposal is ${row.status} and cannot be rejected.`);
    const now = Date.now();
    this.db.prepare(`UPDATE improvement_proposals SET status = 'rejected', error = ?, decided_at = ?, updated_at = ? WHERE id = ?`).run(`Rejected: ${String(reason || "No reason given.").slice(0, 400)}`, now, now, id);
    this.audit?.record({ actor: actor || "owner", action: "proposal.rejected", targetType: "proposal", targetId: id, summary: `Proposal “${row.title}” rejected.`, before: { status: row.status }, after: { status: "rejected", reason: String(reason || "").slice(0, 200) } });
    this.events.publish("proposals.updated", { proposalId: id, action: "rejected" });
    return this.getProposal(id);
  }

  applyProposal(id: string, actor = "owner"): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proposal not found.");
    if (row.status === "applied") return this.getProposal(id);
    if (row.status !== "approved") throw new AppError(409, "A proposal must be approved by the owner before it is applied.");
    if (row.kind === "tool_selection") throw new AppError(400, "Tool selection changes permissions. Proposals cannot change permissions or safety controls; apply tool changes in the Permissions page.");
    const forbidden = findForbiddenChange(`${row.title}\n${row.rationale ?? ""}\n${row.after_text ?? ""}`);
    if (forbidden) throw new AppError(400, `Proposals cannot change permissions, approvals or safety controls (matched: “${forbidden}”).`);
    const botId = row.bot_id ? String(row.bot_id) : "";
    const now = Date.now();
    let beforeSnapshot: Record<string, unknown> = {};
    let afterSnapshot: Record<string, unknown> = {};
    if (row.kind === "routine_prompt") {
      const r = this.db.prepare(`SELECT id, prompt FROM routines WHERE id = ?`).get(botId) as Row | undefined;
      if (!r) throw new AppError(404, "The routine for this proposal no longer exists.");
      beforeSnapshot = { prompt: r.prompt ?? "" };
      this.db.prepare(`UPDATE routines SET prompt = ?, updated_at = ? WHERE id = ?`).run(String(row.after_text ?? ""), now, botId);
      afterSnapshot = { prompt: String(row.after_text ?? "") };
      this.events.publish("automation.updated", { area: "routine", action: "updated", routineId: botId });
    } else {
      const bot = this.store.getBot(botId);
      if (bot.deletedAt) throw new AppError(400, "The bot for this proposal was deleted.");
      if (row.kind === "soul") {
        beforeSnapshot = { soul: bot.soul };
        this.store.updateBot(botId, { soul: String(row.after_text ?? "") });
        afterSnapshot = { soul: String(row.after_text ?? "") };
      } else if (row.kind === "instructions") {
        beforeSnapshot = { description: bot.description };
        this.store.updateBot(botId, { description: String(row.after_text ?? "") });
        afterSnapshot = { description: String(row.after_text ?? "") };
      } else if (row.kind === "personality") {
        beforeSnapshot = { personality: bot.personality };
        this.store.updateBot(botId, { personality: String(row.after_text ?? "") });
        afterSnapshot = { personality: String(row.after_text ?? "") };
      } else {
        throw new AppError(400, "Unsupported proposal kind.");
      }
    }
    const appId = randomUUID();
    this.db.prepare(`INSERT INTO proposal_applications (id, proposal_id, applied_at, before_snapshot, after_snapshot) VALUES (?, ?, ?, ?, ?)`).run(appId, id, now, JSON.stringify(beforeSnapshot), JSON.stringify(afterSnapshot));
    this.db.prepare(`UPDATE improvement_proposals SET status = 'applied', applied_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id);
    this.audit?.record({ actor: actor || "owner", action: "proposal.applied", targetType: "proposal", targetId: id, summary: `Proposal “${row.title}” applied to ${row.kind} (${botId}).`, before: beforeSnapshot, after: afterSnapshot });
    this.events.publish("proposals.updated", { proposalId: id, action: "applied", status: "applied" });
    return this.getProposal(id);
  }

  rollbackProposal(id: string, actor = "owner"): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM improvement_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Proposal not found.");
    if (row.status !== "applied") throw new AppError(409, "Only an applied proposal can be rolled back.");
    const app = this.db.prepare(`SELECT * FROM proposal_applications WHERE proposal_id = ? AND rolled_back_at IS NULL ORDER BY applied_at DESC LIMIT 1`).get(id) as Row | undefined;
    if (!app) throw new AppError(409, "No active application was found for this proposal.");
    let before: Record<string, any> = {};
    try {
      before = JSON.parse(app.before_snapshot ?? "{}");
    } catch {
      before = {};
    }
    const botId = row.bot_id ? String(row.bot_id) : "";
    const now = Date.now();
    if (row.kind === "routine_prompt") {
      this.db.prepare(`UPDATE routines SET prompt = ?, updated_at = ? WHERE id = ?`).run(String(before.prompt ?? ""), now, botId);
      this.events.publish("automation.updated", { area: "routine", action: "updated", routineId: botId });
    } else if (row.kind === "soul") {
      this.store.updateBot(botId, { soul: String(before.soul ?? "") });
    } else if (row.kind === "instructions") {
      this.store.updateBot(botId, { description: String(before.description ?? "") });
    } else if (row.kind === "personality") {
      this.store.updateBot(botId, { personality: String(before.personality ?? "") });
    }
    this.db.prepare(`UPDATE proposal_applications SET rolled_back_at = ? WHERE id = ?`).run(now, app.id);
    this.db.prepare(`UPDATE improvement_proposals SET status = 'rolled_back', rolled_back_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id);
    this.audit?.record({ actor: actor || "owner", action: "proposal.rolled_back", targetType: "proposal", targetId: id, summary: `Proposal “${row.title}” rolled back to its prior version.`, before: { status: "applied" }, after: { status: "rolled_back", restored: before } });
    this.events.publish("proposals.updated", { proposalId: id, action: "rolled_back", status: "rolled_back" });
    return this.getProposal(id);
  }

  // ── Hiring proposals ─────────────────────────────────────────
  private hiringCaps(): { currentAgents: number; maxAgents: number; currentMonthlyUsd: number; maxMonthlyUsd: number } {
    const agentsRaw = Number(this.store.getSetting("hiring.max_agents"));
    const budgetRaw = Number(this.store.getSetting("hiring.max_monthly_budget_usd"));
    const maxAgents = Number.isFinite(agentsRaw) && agentsRaw > 0 ? Math.floor(agentsRaw) : 25;
    const maxMonthlyUsd = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : 500;
    const currentAgents = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM bots WHERE deleted_at IS NULL AND archived = 0`).get() as Row).c);
    const currentMonthlyUsd = Number((this.db.prepare(`SELECT COALESCE(SUM(monthly_budget_usd),0) AS c FROM hiring_proposals WHERE status IN ('approved','applied')`).get() as Row).c);
    return { currentAgents, maxAgents, currentMonthlyUsd, maxMonthlyUsd };
  }

  hiringView(r: Row): Record<string, any> {
    let tools: string[] = [];
    let projectIds: string[] = [];
    let evidence: any[] = [];
    try {
      tools = JSON.parse(r.tools ?? "[]");
    } catch {
      tools = [];
    }
    try {
      projectIds = JSON.parse(r.project_ids ?? "[]");
    } catch {
      projectIds = [];
    }
    try {
      evidence = JSON.parse(r.evidence ?? "[]");
    } catch {
      evidence = [];
    }
    const caps = this.hiringCaps();
    const counted = r.status === "approved" || r.status === "applied";
    return {
      id: r.id,
      name: r.name,
      role: r.role ?? "",
      soulDraft: r.soul_draft ?? "",
      suggestedModel: r.suggested_model ?? "",
      tools,
      needsEnvironment: Boolean(r.needs_environment),
      needsBrowser: Boolean(r.needs_browser),
      monthlyBudgetUsd: Number(r.monthly_budget_usd) || 0,
      recurringCostEstimate: `About $${(Number(r.monthly_budget_usd) || 0).toFixed(2)} per month in model usage plus any computer cost shown at provisioning.`,
      reportingDepartmentId: r.reporting_department_id ?? null,
      projectIds,
      reason: r.reason ?? "",
      evidence,
      status: r.status,
      provisioningRunId: r.provisioning_run_id ?? null,
      botId: r.bot_id ?? null,
      error: r.error ?? "",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      decidedAt: r.decided_at ?? null,
      caps: {
        ...caps,
        projectedAgents: caps.currentAgents + (counted ? 0 : 1),
        projectedMonthlyUsd: caps.currentMonthlyUsd + (counted ? 0 : Number(r.monthly_budget_usd) || 0),
        withinCaps: caps.currentAgents + (counted ? 0 : 1) <= caps.maxAgents && caps.currentMonthlyUsd + (counted ? 0 : Number(r.monthly_budget_usd) || 0) <= caps.maxMonthlyUsd,
        note: "Caps come from the hiring.max_agents and hiring.max_monthly_budget_usd settings.",
      },
    };
  }

  listHiring(filter: { status?: string } = {}): Record<string, any>[] {
    const rows = (filter.status
      ? this.db.prepare(`SELECT * FROM hiring_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 200`).all(filter.status)
      : this.db.prepare(`SELECT * FROM hiring_proposals ORDER BY created_at DESC LIMIT 200`).all()) as Row[];
    return rows.map((r) => this.hiringView(r));
  }

  getHiring(id: string): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM hiring_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Hiring proposal not found.");
    return this.hiringView(row);
  }

  createHiring(input: Record<string, any>): Record<string, any> {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new AppError(400, "A hiring proposal needs a name.");
    const role = String(input.role ?? "").trim().slice(0, 120);
    if (!role) throw new AppError(400, "A hiring proposal needs a role.");
    const reason = String(input.reason ?? "").trim().slice(0, 2000);
    if (!reason) throw new AppError(400, "Say why the current team is not sufficient (reason).");
    const soulDraft = String(input.soulDraft ?? `# ${name}\n\nRole: ${role}\n\n## How to work\n- Confirm the goal and acceptance criteria before starting.\n- Ask the owner before external actions or spending.\n- Report blockers early.\n`).slice(0, 8000);
    const suggestedModel = String(input.suggestedModel ?? "").trim().slice(0, 200);
    const tools = Array.isArray(input.tools) ? Array.from(new Set(input.tools.map((t: unknown) => String(t)).filter(Boolean))) : [];
    for (const t of tools) {
      const exists = this.db.prepare(`SELECT name FROM tools WHERE name = ?`).get(t) as Row | undefined;
      if (!exists) throw new AppError(400, `Unknown tool in hiring proposal: ${t}`);
    }
    const budget = Number(input.monthlyBudgetUsd ?? 0);
    if (!Number.isFinite(budget) || budget < 0 || budget > 100000) throw new AppError(400, "Monthly budget must be between 0 and 100000 USD.");
    let departmentId: string | null = null;
    if (input.reportingDepartmentId) {
      const dept = this.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(String(input.reportingDepartmentId)) as Row | undefined;
      if (!dept) throw new AppError(400, "Reporting department not found.");
      departmentId = String(dept.id);
    }
    const projectIds = Array.isArray(input.projectIds) ? Array.from(new Set(input.projectIds.map((p: unknown) => String(p)).filter(Boolean))) : [];
    for (const p of projectIds) {
      const proj = this.db.prepare(`SELECT id FROM projects WHERE id = ?`).get(p) as Row | undefined;
      if (!proj) throw new AppError(400, "Project not found for initial access.");
    }
    const evidenceList: any[] = Array.isArray(input.evidence) ? input.evidence.slice(0, 20) : [];
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO hiring_proposals (id, name, role, soul_draft, suggested_model, tools, needs_environment, needs_browser, monthly_budget_usd, reporting_department_id, project_ids, reason, evidence, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', '', ?, ?)`,
      )
      .run(id, name, role, soulDraft, suggestedModel, JSON.stringify(tools), input.needsEnvironment ? 1 : 0, input.needsBrowser ? 1 : 0, budget, departmentId, JSON.stringify(projectIds), reason, JSON.stringify(evidenceList), now, now);
    this.audit?.record({ action: "hiring.proposed", targetType: "hiring_proposal", targetId: id, summary: `Hiring proposal “${name}” (${role}) created. No bot or paid resource is created until approval.`, after: { name, role, monthlyBudgetUsd: budget, needsEnvironment: Boolean(input.needsEnvironment), needsBrowser: Boolean(input.needsBrowser), tools } });
    this.events.publish("hiring.updated", { hiringId: id, action: "created" });
    return this.getHiring(id);
  }

  rejectHiring(id: string, reason = "", actor = "owner"): Record<string, any> {
    const row = this.db.prepare(`SELECT * FROM hiring_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Hiring proposal not found.");
    if (row.status !== "pending_approval") throw new AppError(409, `This hiring proposal is ${row.status} and cannot be rejected.`);
    const now = Date.now();
    this.db.prepare(`UPDATE hiring_proposals SET status = 'rejected', error = ?, decided_at = ?, updated_at = ? WHERE id = ?`).run(`Rejected: ${String(reason || "No reason given.").slice(0, 400)}`, now, now, id);
    this.audit?.record({ actor: actor || "owner", action: "hiring.rejected", targetType: "hiring_proposal", targetId: id, summary: `Hiring proposal “${row.name}” rejected. No bot or paid resource was created.`, before: { status: "pending_approval" }, after: { status: "rejected", reason: String(reason || "").slice(0, 200) } });
    this.events.publish("hiring.updated", { hiringId: id, action: "rejected" });
    return this.getHiring(id);
  }

  /** Approve and provision. Idempotent: an already provisioned proposal returns its bot. */
  async approveHiring(id: string, actor = "owner"): Promise<Record<string, any>> {
    const row = this.db.prepare(`SELECT * FROM hiring_proposals WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Hiring proposal not found.");
    if (row.bot_id) return this.getHiring(id);
    if (row.status === "approved") {
      // A previous attempt was approved but did not finish provisioning; continue below.
    } else if (row.status !== "pending_approval") {
      throw new AppError(409, `This hiring proposal is ${row.status} and cannot be approved.`);
    }
    const caps = this.hiringCaps();
    const budget = Number(row.monthly_budget_usd) || 0;
    if (caps.currentAgents + 1 > caps.maxAgents) {
      const msg = `Hiring cap reached: ${caps.currentAgents} of ${caps.maxAgents} agents are in use.`;
      this.db.prepare(`UPDATE hiring_proposals SET error = ?, updated_at = ? WHERE id = ?`).run(msg, Date.now(), id);
      this.audit?.record({ actor: actor || "owner", action: "hiring.blocked", targetType: "hiring_proposal", targetId: id, summary: msg });
      throw new AppError(409, msg);
    }
    if (caps.currentMonthlyUsd + budget > caps.maxMonthlyUsd) {
      const msg = `Hiring budget cap reached: $${(caps.currentMonthlyUsd + budget).toFixed(2)} per month would exceed the $${caps.maxMonthlyUsd.toFixed(2)} cap.`;
      this.db.prepare(`UPDATE hiring_proposals SET error = ?, updated_at = ? WHERE id = ?`).run(msg, Date.now(), id);
      this.audit?.record({ actor: actor || "owner", action: "hiring.blocked", targetType: "hiring_proposal", targetId: id, summary: msg });
      throw new AppError(409, msg);
    }
    const now = Date.now();
    this.db.prepare(`UPDATE hiring_proposals SET status = 'approved', decided_at = COALESCE(decided_at, ?), error = '', updated_at = ? WHERE id = ?`).run(now, now, id);
    this.audit?.record({ actor: actor || "owner", action: "hiring.approved", targetType: "hiring_proposal", targetId: id, summary: `Hiring proposal “${row.name}” approved. Provisioning starts now.`, before: { status: row.status }, after: { status: "approved", monthlyBudgetUsd: budget } });
    let botId: string | null = null;
    let envId: string | null = null;
    let envError = "";
    try {
      const bot = this.store.createBot({
        name: String(row.name),
        role: String(row.role ?? ""),
        description: String(row.role ?? ""),
        soul: String(row.soul_draft ?? ""),
        model: row.suggested_model || null,
      });
      botId = bot.id;
      this.setLifecycle(botId, "active", { actor: "system", reason: "Provisioned from an approved hiring proposal." });
      if (row.reporting_department_id) {
        try {
          this.db.prepare(`INSERT OR IGNORE INTO department_members (department_id, bot_id, added_at) VALUES (?, ?, ?)`).run(row.reporting_department_id, botId, now);
        } catch {
          // department link is best effort
        }
      }
      let projectIds: string[] = [];
      try {
        projectIds = JSON.parse(row.project_ids ?? "[]");
      } catch {
        projectIds = [];
      }
      for (const p of projectIds) {
        try {
          this.db.prepare(`INSERT OR IGNORE INTO project_members (project_id, subject_type, subject_id, added_at) VALUES (?, 'bot', ?, ?)`).run(p, botId, now);
        } catch {
          // project link is best effort
        }
      }
      let tools: string[] = [];
      try {
        tools = JSON.parse(row.tools ?? "[]");
      } catch {
        tools = [];
      }
      for (const t of tools) {
        this.db.prepare(`INSERT INTO bot_tool_permissions (bot_id, tool_name, allowed, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(bot_id, tool_name) DO UPDATE SET allowed = 1, updated_at = excluded.updated_at`).run(botId, t, now);
      }
      if (row.needs_environment) {
        if (!this.environments) {
          envError = "Environment provisioning is not available in this server process; create the computer from the Environments page.";
        } else {
          try {
            const env = await this.environments.create({ name: `${String(row.name).slice(0, 70)} computer`, kind: "local", botId, spec: {} });
            envId = String(env.id);
          } catch (err) {
            envError = `The bot was created, but its computer could not be provisioned: ${err instanceof Error ? err.message : "unknown error"}`;
          }
        }
      }
      this.db
        .prepare(`UPDATE hiring_proposals SET status = 'applied', bot_id = ?, provisioning_run_id = ?, error = ?, updated_at = ? WHERE id = ?`)
        .run(botId, envId ? `env:${envId}` : null, envError.slice(0, 500), Date.now(), id);
      this.audit?.record({ actor: actor || "owner", action: "hiring.provisioned", targetType: "hiring_proposal", targetId: id, summary: `Bot “${row.name}” provisioned from the approved hiring proposal.`, after: { botId, environmentId: envId, error: envError.slice(0, 200), tools } });
      this.events.publish("hiring.updated", { hiringId: id, action: "applied", botId });
      this.events.publish("bot.created", { bot: this.store.getBot(botId) });
      return this.getHiring(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Provisioning failed.";
      this.db.prepare(`UPDATE hiring_proposals SET status = ?, error = ?, updated_at = ? WHERE id = ?`).run(botId ? "applied" : "failed", msg.slice(0, 500), Date.now(), id);
      this.audit?.record({ actor: actor || "owner", action: "hiring.provision_failed", targetType: "hiring_proposal", targetId: id, summary: `Hiring provisioning failed: ${msg.slice(0, 200)}`, after: { botId } });
      this.events.publish("hiring.updated", { hiringId: id, action: "failed" });
      if (!botId) throw new AppError(500, msg);
      return this.getHiring(id);
    }
  }

  // ── Agent lifecycle ──────────────────────────────────────────
  private botRow(botId: string): Row {
    const bot = this.db.prepare(`SELECT * FROM bots WHERE id = ?`).get(botId) as Row | undefined;
    if (!bot) throw new AppError(404, "Bot not found.");
    return bot;
  }

  ensureLifecycle(botId: string): void {
    try {
      const exists = this.db.prepare(`SELECT 1 AS x FROM agent_state WHERE bot_id = ?`).get(botId);
      if (exists) return;
      this.db.prepare(`INSERT OR IGNORE INTO agent_state (bot_id, state, previous_state, reason, updated_at) VALUES (?, 'active', '', 'Default state', ?)`).run(botId, Date.now());
    } catch {
      // agent_state may not exist yet
    }
  }

  lifecycle(botId: string): Record<string, any> {
    const bot = this.botRow(botId);
    this.ensureLifecycle(botId);
    const row = this.db.prepare(`SELECT * FROM agent_state WHERE bot_id = ?`).get(botId) as Row | undefined;
    const state = (row?.state ?? "active") as LifecycleState;
    const history = (this.db.prepare(`SELECT * FROM agent_lifecycle_events WHERE bot_id = ? ORDER BY created_at DESC LIMIT 100`).all(botId) as Row[]).map((h) => ({
      id: h.id,
      fromState: h.from_state,
      toState: h.to_state,
      actor: h.actor,
      reason: h.reason ?? "",
      createdAt: h.created_at,
    }));
    return {
      botId,
      botName: bot.name,
      state,
      previousState: row?.previous_state ?? "",
      reason: row?.reason ?? "",
      updatedAt: row?.updated_at ?? null,
      allowedTransitions: ALLOWED_TRANSITIONS[state] ?? [],
      history,
    };
  }

  /** Internal transition helper that does not enforce confirmation rules. */
  private setLifecycle(botId: string, to: LifecycleState, meta: { actor?: string; reason?: string } = {}, opts: { enforce?: boolean } = {}): Record<string, any> {
    const bot = this.botRow(botId);
    this.ensureLifecycle(botId);
    const row = this.db.prepare(`SELECT * FROM agent_state WHERE bot_id = ?`).get(botId) as Row;
    const from = String(row.state) as LifecycleState;
    if (from !== to && opts.enforce !== false) {
      const allowed = ALLOWED_TRANSITIONS[from] ?? [];
      if (!allowed.includes(to)) throw new AppError(409, `Cannot move an agent from ${from} to ${to}. Allowed next states: ${allowed.join(", ") || "none"}.`);
    }
    const now = Date.now();
    const actor = String(meta.actor ?? "owner").slice(0, 80) || "owner";
    const reason = String(meta.reason ?? "").slice(0, 500);
    this.db.prepare(`UPDATE agent_state SET state = ?, previous_state = ?, reason = ?, updated_at = ? WHERE bot_id = ?`).run(to, from, reason, now, botId);
    if (from !== to) {
      this.db.prepare(`INSERT INTO agent_lifecycle_events (id, bot_id, from_state, to_state, actor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), botId, from, to, actor, reason, now);
      // Keep the bot's archived flag in sync with archive/restore.
      if (to === "archived" && !bot.archived) this.db.prepare(`UPDATE bots SET archived = 1, updated_at = ? WHERE id = ?`).run(now, botId);
      if (from === "archived" && to !== "archived" && bot.archived) this.db.prepare(`UPDATE bots SET archived = 0, updated_at = ? WHERE id = ?`).run(now, botId);
      this.audit?.record({ actor, action: "lifecycle.transition", targetType: "bot", targetId: botId, summary: `Agent “${bot.name}” moved from ${from} to ${to}.${reason ? ` Reason: ${reason}` : ""}`, before: { state: from }, after: { state: to, reason } });
      this.events.publish("bot.lifecycle", { botId, from, to, actor });
      this.events.publish("automation.updated", { area: "lifecycle", botId, state: to });
    }
    return this.lifecycle(botId);
  }

  transition(botId: string, to: string, meta: { actor?: string; reason?: string; confirm?: boolean | string } = {}): Record<string, any> {
    const bot = this.botRow(botId);
    if (!LIFECYCLE_STATES.includes(to as LifecycleState)) throw new AppError(400, `Unknown lifecycle state: ${to}`);
    const target = to as LifecycleState;
    this.ensureLifecycle(botId);
    const cur = this.db.prepare(`SELECT state FROM agent_state WHERE bot_id = ?`).get(botId) as Row;
    const from = String(cur.state) as LifecycleState;
    const allowed = ALLOWED_TRANSITIONS[from] ?? [];
    if (!allowed.includes(target)) throw new AppError(409, `Cannot move an agent from ${from} to ${target}. Allowed next states: ${allowed.join(", ") || "none"}.`);
    if (target === "retired") {
      const confirmed = meta.confirm === true || meta.confirm === bot.name;
      if (!confirmed) throw new AppError(400, "Retiring an agent needs confirmation. Send confirm: true or the bot name.");
      const pending = this.db.prepare(`SELECT COUNT(*) AS c FROM offboarding_tasks WHERE bot_id = ? AND status = 'pending'`).get(botId) as Row;
      if (Number(pending.c) > 0) throw new AppError(409, "Offboarding has pending tasks. Finish or review the offboarding checklist first.");
    }
    return this.setLifecycle(botId, target, meta, { enforce: false });
  }

  transfer(botId: string, input: Record<string, any> & { actor?: string }): Record<string, any> {
    const bot = this.botRow(botId);
    const now = Date.now();
    const changed: Record<string, unknown> = {};
    if (input.managerBotId !== undefined) {
      const manager = input.managerBotId ? String(input.managerBotId) : null;
      if (manager === botId) throw new AppError(400, "A bot cannot report to itself.");
      if (manager) this.botRow(manager);
      this.store.updateBot(botId, { managerBotId: manager });
      changed.managerBotId = manager;
    }
    if (input.departmentId !== undefined) {
      const deptId = input.departmentId ? String(input.departmentId) : null;
      if (deptId) {
        const dept = this.db.prepare(`SELECT id FROM departments WHERE id = ?`).get(deptId) as Row | undefined;
        if (!dept) throw new AppError(404, "Department not found.");
      }
      this.db.prepare(`DELETE FROM department_members WHERE bot_id = ?`).run(botId);
      if (deptId) this.db.prepare(`INSERT OR IGNORE INTO department_members (department_id, bot_id, added_at) VALUES (?, ?, ?)`).run(deptId, botId, now);
      changed.departmentId = deptId;
    }
    if (Array.isArray(input.projectIds)) {
      const ids = Array.from(new Set(input.projectIds.map((p: unknown) => String(p)).filter(Boolean)));
      for (const p of ids) {
        const proj = this.db.prepare(`SELECT id FROM projects WHERE id = ?`).get(p) as Row | undefined;
        if (!proj) throw new AppError(404, `Project not found: ${p}`);
      }
      this.db.prepare(`DELETE FROM project_members WHERE subject_type = 'bot' AND subject_id = ?`).run(botId);
      for (const p of ids) this.db.prepare(`INSERT OR IGNORE INTO project_members (project_id, subject_type, subject_id, added_at) VALUES (?, 'bot', ?, ?)`).run(p, botId, now);
      changed.projectIds = ids;
    }
    if (input.toBotId !== undefined) {
      const toId = String(input.toBotId ?? "");
      const target = this.botRow(toId);
      if (toId === botId) throw new AppError(400, "Choose a different bot for the transfer.");
      if (target.deleted_at) throw new AppError(400, "The target bot is deleted.");
      const threads = this.db.prepare(`SELECT id FROM threads WHERE bot_id = ?`).all(botId) as Row[];
      for (const t of threads) this.db.prepare(`UPDATE threads SET bot_id = ?, updated_at = ? WHERE id = ?`).run(toId, now, t.id);
      const tasks = this.db.prepare(`UPDATE tasks SET assignee_bot_id = ?, updated_at = ? WHERE assignee_bot_id = ? AND status NOT IN ('done','cancelled')`).run(toId, now, botId);
      const projects = this.db.prepare(`UPDATE projects SET owner_bot_id = ?, updated_at = ? WHERE owner_bot_id = ?`).run(toId, now, botId);
      const reports = this.db.prepare(`UPDATE bots SET manager_bot_id = ?, updated_at = ? WHERE manager_bot_id = ?`).run(toId, now, botId);
      // Replace the receiving bot's place in the old bot's project memberships.
      const memberships = this.db.prepare(`SELECT project_id FROM project_members WHERE subject_type = 'bot' AND subject_id = ?`).all(botId) as Row[];
      this.db.prepare(`DELETE FROM project_members WHERE subject_type = 'bot' AND subject_id = ?`).run(botId);
      for (const m of memberships) this.db.prepare(`INSERT OR IGNORE INTO project_members (project_id, subject_type, subject_id, added_at) VALUES (?, 'bot', ?, ?)`).run(m.project_id, toId, now);
      changed.toBotId = toId;
      changed.threads = threads.length;
      changed.tasks = Number(tasks.changes ?? 0);
      changed.projects = Number(projects.changes ?? 0);
      changed.reports = Number(reports.changes ?? 0);
    }
    if (Object.keys(changed).length === 0) throw new AppError(400, "Nothing to transfer. Provide managerBotId, departmentId, projectIds or toBotId.");
    this.audit?.record({ actor: input.actor || "owner", action: "lifecycle.transfer", targetType: "bot", targetId: botId, summary: `Ownership, projects or tasks of “${bot.name}” were transferred.`, after: changed });
    this.events.publish("bot.lifecycle", { botId, action: "transfer", changed });
    return { botId, changed };
  }

  // ── Offboarding ──────────────────────────────────────────────
  private offboardPlan(botId: string): Record<string, any> {
    const bot = this.botRow(botId);
    const envIds = (this.db.prepare(`SELECT id FROM environments WHERE bot_id = ?`).all(botId) as Row[]).map((r) => String(r.id));
    const threads = (this.db.prepare(`SELECT id FROM threads WHERE bot_id = ?`).all(botId) as Row[]).map((r) => String(r.id));
    const sharesCount = threads.length
      ? Number((this.db.prepare(`SELECT COUNT(*) AS c FROM shares WHERE revoked = 0 AND thread_id IN (${threads.map(() => "?").join(",")})`).get(...threads) as Row).c)
      : 0;
    const viewerTokens = envIds.length ? Number((this.db.prepare(`SELECT COUNT(*) AS c FROM viewer_tokens WHERE environment_id IN (${envIds.map(() => "?").join(",")})`).get(...envIds) as Row).c) : 0;
    const webhookTriggers = (this.db.prepare(`SELECT id, name FROM webhook_triggers WHERE bot_id = ? AND enabled = 1`).all(botId) as Row[]).map((r) => ({ id: r.id, name: r.name }));
    const appAccounts = (this.db.prepare(`SELECT id, provider, label FROM app_accounts WHERE scope_type = 'bot' AND scope_id = ? AND status != 'revoked'`).all(botId) as Row[]).map((r) => ({ id: r.id, provider: r.provider, label: r.label }));
    const folderGrants = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM folder_grants WHERE subject_type = 'bot' AND subject_id = ?`).get(botId) as Row).c);
    const vaults = (this.db.prepare(`SELECT id, name, acl FROM knowledge_vaults`).all() as Row[]).filter((v) => String(v.acl ?? "").includes(botId)).map((v) => ({ id: v.id, name: v.name }));
    const routines = (this.db.prepare(`SELECT id, name, status FROM routines WHERE bot_id = ? AND status != 'paused'`).all(botId) as Row[]).map((r) => ({ id: r.id, name: r.name, status: r.status }));
    const proactiveRules = (this.db.prepare(`SELECT id, name FROM proactive_rules WHERE bot_id = ? AND enabled = 1`).all(botId) as Row[]).map((r) => ({ id: r.id, name: r.name }));
    const environments = (this.db.prepare(`SELECT id, name, status FROM environments WHERE bot_id = ?`).all(botId) as Row[]).map((r) => ({ id: r.id, name: r.name, status: r.status }));
    const tasks = (this.db.prepare(`SELECT id, title, status FROM tasks WHERE assignee_bot_id = ? AND status NOT IN ('done','cancelled')`).all(botId) as Row[]).map((r) => ({ id: r.id, title: r.title, status: r.status }));
    const projects = (this.db.prepare(`SELECT id, name FROM projects WHERE owner_bot_id = ?`).all(botId) as Row[]).map((r) => ({ id: r.id, name: r.name }));
    const memoryFiles = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM memory_files WHERE bot_id = ?`).get(botId) as Row).c);
    const artifacts = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE owner_bot_id = ? AND lifecycle != 'archived'`).get(botId) as Row).c);
    const activeRuns = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM turn_jobs WHERE status IN ('queued','running') AND thread_id IN (SELECT id FROM threads WHERE bot_id = ?)`).get(botId) as Row).c);
    const pendingFollowUps = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM follow_ups WHERE bot_id = ? AND status = 'pending'`).get(botId) as Row).c);
    return {
      botId,
      botName: bot.name,
      apiKeys: {
        note: "This build has no separate bot API keys. Share links and viewer tokens are revoked instead.",
        shareLinks: sharesCount,
        viewerTokens,
      },
      webhookSecrets: webhookTriggers,
      connectedAccounts: appAccounts,
      vaultGrants: { folderGrants, knowledgeVaults: vaults },
      routines,
      proactiveRules,
      environments,
      activeRuns,
      pendingFollowUps,
      tasks,
      projects,
      memory: { files: memoryFiles, note: "Memory files stay in the bot workspace under the retention policy." },
      artifactsToArchive: artifacts,
      summary: `Revoke ${sharesCount} share link(s) and ${viewerTokens} viewer token(s); revoke ${webhookTriggers.length} webhook secret(s), ${appAccounts.length} connected account grant(s) and ${folderGrants + vaults.length} vault grant(s); disable ${routines.length} routine(s) and ${proactiveRules.length} proactive rule(s); stop ${environments.length} environment(s); stop ${activeRuns} active run(s); unassign ${tasks.length} task(s); update ${projects.length} project owner(s); archive ${artifacts} artifact(s).`,
    };
  }

  offboardPreview(botId: string): Record<string, any> {
    return this.offboardPlan(botId);
  }

  async offboard(botId: string, input: { actor?: string; reason?: string } = {}): Promise<Record<string, any>> {
    const bot = this.botRow(botId);
    this.ensureLifecycle(botId);
    const cur = this.db.prepare(`SELECT state FROM agent_state WHERE bot_id = ?`).get(botId) as Row;
    const from = String(cur.state) as LifecycleState;
    if (from !== "offboarding") {
      if (!["active", "paused", "suspended"].includes(from)) throw new AppError(409, `An agent in state ${from} cannot start offboarding.`);
      this.setLifecycle(botId, "offboarding", { actor: input.actor, reason: input.reason || "Offboarding started." }, { enforce: false });
    }
    const plan = this.offboardPlan(botId);
    const now = Date.now();
    const actor = input.actor || "owner";
    const tasksDone: { key: string; title: string; detail: string; status?: string }[] = [];
    const addTask = (key: string, title: string, detail: string) => tasksDone.push({ key, title, detail, status: "done" });
    // 1. Revoke share links and viewer tokens.
    const threads = (this.db.prepare(`SELECT id FROM threads WHERE bot_id = ?`).all(botId) as Row[]).map((r) => String(r.id));
    let revokedShares = 0;
    for (const t of threads) revokedShares += Number(this.db.prepare(`UPDATE shares SET revoked = 1 WHERE thread_id = ? AND revoked = 0`).run(t).changes ?? 0);
    const envIds = (this.db.prepare(`SELECT id FROM environments WHERE bot_id = ?`).all(botId) as Row[]).map((r) => String(r.id));
    let revokedTokens = 0;
    for (const e of envIds) revokedTokens += Number(this.db.prepare(`DELETE FROM viewer_tokens WHERE environment_id = ?`).run(e).changes ?? 0);
    revokedShares += Number(this.db.prepare(`UPDATE share_links SET revoked_at = ? WHERE target_id = ? AND revoked_at IS NULL`).run(now, botId).changes ?? 0);
    addTask("api_keys", "Revoke API keys and tokens", `Revoked ${revokedShares} share link(s) and ${revokedTokens} viewer token(s). This build has no separate bot API key table.`);
    // 2. Webhook secrets.
    const wh = this.db.prepare(`UPDATE webhook_triggers SET enabled = 0, secret_hash = ?, updated_at = ? WHERE bot_id = ?`).run(`revoked-${randomUUID()}`, now, botId);
    addTask("webhook_secrets", "Revoke webhook secrets", `Disabled ${Number(wh.changes ?? 0)} webhook trigger(s) and replaced their secret hashes.`);
    // 3. Connected account grants.
    const accounts = this.db.prepare(`UPDATE app_accounts SET status = 'revoked', is_default = 0, updated_at = ? WHERE scope_type = 'bot' AND scope_id = ? AND status != 'revoked'`).run(now, botId);
    addTask("connected_accounts", "Revoke connected account grants", `Revoked ${Number(accounts.changes ?? 0)} connected account grant(s) scoped to this bot.`);
    // 4. Vault grants.
    const folderGrants = this.db.prepare(`DELETE FROM folder_grants WHERE subject_type = 'bot' AND subject_id = ?`).run(botId);
    let vaultsChanged = 0;
    const vaults = this.db.prepare(`SELECT id, name, acl FROM knowledge_vaults`).all() as Row[];
    for (const v of vaults) {
      const raw = String(v.acl ?? "[]");
      if (!raw.includes(botId)) continue;
      try {
        const parsed = JSON.parse(raw);
        let next: any = parsed;
        if (Array.isArray(parsed)) next = parsed.filter((e) => !(e && typeof e === "object" && (String(e.subjectId ?? e.botId ?? e.id ?? "") === botId || JSON.stringify(e).includes(botId))));
        else if (parsed && typeof parsed === "object") {
          next = { ...parsed };
          for (const k of Object.keys(next)) if (k === botId) delete next[k];
        }
        if (JSON.stringify(next) !== raw) {
          this.db.prepare(`UPDATE knowledge_vaults SET acl = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(next), now, v.id);
          vaultsChanged++;
        }
      } catch {
        // leave malformed ACL untouched
      }
    }
    addTask("vault_grants", "Revoke vault grants", `Removed ${Number(folderGrants.changes ?? 0)} folder grant(s) and updated ${vaultsChanged} knowledge vault ACL(s).`);
    // 5. Routines and proactive rules.
    const routines = this.db.prepare(`UPDATE routines SET status = 'paused', paused_reason = 'Offboarding', next_run_at = NULL, updated_at = ? WHERE bot_id = ? AND status != 'paused'`).run(now, botId);
    const rules = this.db.prepare(`UPDATE proactive_rules SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE bot_id = ? AND enabled = 1`).run(now, botId);
    const followUps = this.db.prepare(`UPDATE follow_ups SET status = 'cancelled', result = 'Cancelled during offboarding.', updated_at = ?, completed_at = ? WHERE bot_id = ? AND status = 'pending'`).run(now, now, botId);
    addTask("routines", "Disable routines, proactive rules and follow-ups", `Paused ${Number(routines.changes ?? 0)} routine(s), disabled ${Number(rules.changes ?? 0)} proactive rule(s), cancelled ${Number(followUps.changes ?? 0)} pending follow-up(s).`);
    // 6. Environments.
    let envsStopped = 0;
    for (const e of envIds) {
      const res = this.db.prepare(`UPDATE environments SET status = 'stopped', paused = 1, control_lock = NULL, updated_at = ?, last_activity_at = ? WHERE id = ? AND status != 'destroyed'`).run(now, now, e);
      envsStopped += Number(res.changes ?? 0);
      try {
        this.db.prepare(`INSERT INTO environment_operations (id, environment_id, action, status, detail, started_at, finished_at) VALUES (?, ?, 'stop', 'done', ?, ?, ?)`).run(randomUUID(), e, "Stopped during bot offboarding.", now, now);
      } catch {
        // operation log is best effort
      }
    }
    this.db.prepare(`DELETE FROM environment_bindings WHERE bot_id = ?`).run(botId);
    addTask("environments", "Stop environments", `Stopped ${envsStopped} environment(s) and removed ${envIds.length} binding set(s).`);
    // 7. Active runs.
    let stoppedRuns = 0;
    for (const tid of threads) {
      try {
        const busy = Boolean(this.runtime?.isBusy?.(tid)) || Boolean(this.db.prepare(`SELECT 1 AS x FROM turn_jobs WHERE thread_id = ? AND status IN ('queued','running') LIMIT 1`).get(tid));
        if (busy) {
          this.runtime?.stop?.(tid);
          stoppedRuns++;
        }
      } catch {
        // stop remaining jobs below
      }
    }
    for (const tid of threads) this.db.prepare(`UPDATE turn_jobs SET status = 'cancelled', updated_at = ? WHERE thread_id = ? AND status IN ('queued','running')`).run(now, tid);
    addTask("active_runs", "Stop active runs", `Stopped ${stoppedRuns} active thread run(s).`);
    // 8. Tasks and projects.
    const tasks = this.db.prepare(`UPDATE tasks SET assignee_bot_id = NULL, updated_at = ? WHERE assignee_bot_id = ? AND status NOT IN ('done','cancelled')`).run(now, botId);
    const projects = this.db.prepare(`UPDATE projects SET owner_bot_id = NULL, updated_at = ? WHERE owner_bot_id = ?`).run(now, botId);
    this.db.prepare(`DELETE FROM project_members WHERE subject_type = 'bot' AND subject_id = ?`).run(botId);
    this.db.prepare(`UPDATE tasks SET reviewer_bot_id = NULL WHERE reviewer_bot_id = ?`).run(botId);
    addTask("tasks_projects", "Reassign tasks and projects", `Unassigned ${Number(tasks.changes ?? 0)} task(s), cleared ${Number(projects.changes ?? 0)} project owner(s) and removed project memberships.`);
    // 9. Memory and artifacts.
    const artifacts = this.db.prepare(`UPDATE artifacts SET lifecycle = 'archived', updated_at = ? WHERE owner_bot_id = ? AND lifecycle != 'archived'`).run(now, botId);
    const memoryFiles = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM memory_files WHERE bot_id = ?`).get(botId) as Row).c);
    addTask("memory_artifacts", "Archive memory and artifacts", `Archived ${Number(artifacts.changes ?? 0)} artifact(s). ${memoryFiles} memory file(s) remain in the bot workspace under the retention policy.`);
    this.db.prepare(`DELETE FROM offboarding_tasks WHERE bot_id = ?`).run(botId);
    for (const t of tasksDone) {
      this.db.prepare(`INSERT INTO offboarding_tasks (id, bot_id, task_key, title, status, detail, created_at, finished_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?)`).run(randomUUID(), botId, t.key, t.title, t.detail, now, now);
    }
    this.audit?.record({
      actor,
      action: "lifecycle.offboarded",
      targetType: "bot",
      targetId: botId,
      summary: `Offboarding executed for “${bot.name}”. ${plan.summary}`,
      after: { tasks: tasksDone.map((t) => ({ key: t.key, detail: t.detail })) },
    });
    this.events.publish("bot.lifecycle", { botId, action: "offboarded" });
    this.events.publish("automation.updated", { area: "lifecycle", botId, action: "offboarded" });
    return { botId, state: this.lifecycle(botId), preview: plan, tasks: tasksDone, lifecycle: this.lifecycle(botId) };
  }

  offboardingTasks(botId: string): Record<string, any>[] {
    this.botRow(botId);
    return (this.db.prepare(`SELECT * FROM offboarding_tasks WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC`).all(botId) as Row[]).map((t) => ({
      id: t.id,
      key: t.task_key,
      title: t.title,
      status: t.status,
      detail: t.detail ?? "",
      createdAt: t.created_at,
      finishedAt: t.finished_at ?? null,
    }));
  }
}
