import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AlwaysAllowRule,
  ApprovalLevel,
  ApprovalPolicyView,
  ApprovalRiskAction,
  BotPermissionsView,
  ToolRisk,
} from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import { BUILTIN_TOOLS, TOOL_GROUPS } from "./broker.ts";
import type { ProviderRegistry } from "./providers.ts";
import type { Logger } from "./logger.ts";

export const RISKS: ToolRisk[] = ["read", "write", "execute", "network", "destructive"];
const DEFAULT_CUSTOM: Record<ToolRisk, ApprovalRiskAction> = {
  read: "auto",
  write: "ask",
  execute: "ask",
  network: "ask",
  destructive: "ask",
};
const MAX_ACTIVE_RULES = 200;
const BUILTIN_NAMES = new Set(BUILTIN_TOOLS.map((t) => t.name));
const BUILTIN_RISK = new Map(BUILTIN_TOOLS.map((t) => [t.name, t.risk as ToolRisk]));

export interface PolicyDecision {
  action: "auto" | "ask" | "deny";
  reason: string;
  ruleId?: string;
}

function clampLimit(v: unknown, min: number, max: number, label: string): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new AppError(400, `${label} must be a whole number from ${min} to ${max}, or empty.`);
  }
  return n;
}

/** Text that a rule pattern is compared against for one tool call. */
export function ruleMatchText(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "shell_exec") return String(args.command ?? "").trim();
  if (toolName === "code_run") {
    const extra = Array.isArray(args.args) ? args.args.map(String).join(" ") : "";
    return `${String(args.file ?? "").trim()}${extra ? ` ${extra}` : ""}`.trim();
  }
  if (toolName === "file_write" || toolName === "file_patch" || toolName === "file_delete" || toolName === "workspace_read" || toolName === "memory_write" || toolName === "memory_search") {
    return String(args.path ?? "").trim();
  }
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return "";
  }
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function patternMatches(pattern: string, text: string, allowWildcard: boolean): boolean {
  const p = pattern.trim();
  if (!p) return true;
  if (allowWildcard && (p.includes("*") || p.includes("?"))) return globToRegex(p).test(text);
  return p === text;
}

function normalizePathPrefix(prefix: string): string {
  const clean = prefix.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean) return "";
  if (clean.startsWith("/") || /^[a-zA-Z]:/.test(clean) || clean.split("/").includes("..")) {
    throw new AppError(400, "A path prefix must be a relative path inside the workspace, without ..");
  }
  return clean;
}

export class PolicyService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  providers: ProviderRegistry;
  logger: Logger;

  constructor(opts: { db: DatabaseSync; store: Store; events: EventHub; providers: ProviderRegistry; logger: Logger }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.providers = opts.providers;
    this.logger = opts.logger;
  }

  private audit(type: string, summary: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
  }

  // ── Approval policy ───────────────────────────────────────────

  getPolicy(botId: string): ApprovalPolicyView {
    this.store.getBot(botId);
    const row = this.db.prepare(`SELECT level, custom, updated_at FROM approval_policies WHERE bot_id = ?`).get(botId) as
      | { level: string; custom: string; updated_at: number }
      | undefined;
    let custom: Record<string, ApprovalRiskAction> = { ...DEFAULT_CUSTOM };
    if (row) {
      try {
        const parsed = JSON.parse(row.custom || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const r of RISKS) {
            const v = (parsed as Record<string, unknown>)[r];
            if (v === "auto" || v === "ask" || v === "deny") custom[r] = v;
          }
        }
      } catch {
        // keep defaults
      }
    }
    return {
      botId,
      level: (row?.level as ApprovalLevel) ?? "ask",
      custom: custom as ApprovalPolicyView["custom"],
      updatedAt: row?.updated_at ?? 0,
    };
  }

  setPolicy(botId: string, input: { level?: string; custom?: Record<string, unknown>; confirmFull?: boolean }): ApprovalPolicyView {
    this.store.getBot(botId);
    const current = this.getPolicy(botId);
    const level = (input.level ?? current.level) as ApprovalLevel;
    if (!["ask", "auto_edits", "full", "custom"].includes(level)) {
      throw new AppError(400, "Approval level must be ask, auto_edits, full or custom.");
    }
    if (level === "full" && current.level !== "full" && input.confirmFull !== true) {
      throw new AppError(
        400,
        "Full access runs every tool — including shell commands and file deletes — without asking. Send confirmFull: true to accept this risk.",
      );
    }
    const custom: Record<string, ApprovalRiskAction> = { ...DEFAULT_CUSTOM };
    const source = input.custom ?? current.custom;
    for (const r of RISKS) {
      const v = (source as Record<string, unknown>)[r];
      if (v !== undefined) {
        if (v !== "auto" && v !== "ask" && v !== "deny") throw new AppError(400, `Custom action for ${r} must be auto, ask or deny.`);
        custom[r] = v;
      }
    }
    this.db
      .prepare(
        `INSERT INTO approval_policies (bot_id, level, custom, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET level = excluded.level, custom = excluded.custom, updated_at = excluded.updated_at`,
      )
      .run(botId, level, JSON.stringify(custom), Date.now());
    this.audit("approval.policy_changed", `Approval level set to ${level}.`, { botId, level, custom });
    this.logger.info("Approval policy changed", { botId, level });
    this.events.publish("policy.updated", { botId });
    return this.getPolicy(botId);
  }

  // ── Always-allow rules ────────────────────────────────────────

  private toolRisk(toolName: string): ToolRisk {
    const known = BUILTIN_RISK.get(toolName);
    if (known) return known;
    const mcp = this.db.prepare(`SELECT risk FROM tools WHERE name = ?`).get(toolName) as { risk: ToolRisk } | undefined;
    if (mcp) return mcp.risk;
    if (toolName.startsWith("mcp_")) return "network";
    throw new AppError(400, "Unknown tool name.");
  }

  private validateRuleFields(toolName: string, pattern: string, pathPrefix: string): { pattern: string; pathPrefix: string } {
    if (!BUILTIN_NAMES.has(toolName) && !toolName.startsWith("mcp_")) {
      throw new AppError(400, "Unknown tool name.");
    }
    const risk = this.toolRisk(toolName);
    const pat = String(pattern ?? "").trim();
    if (pat.length > 500) throw new AppError(400, "The pattern is too long.");
    const executeLike = risk === "execute" || risk === "destructive";
    if (executeLike) {
      if (!pat) {
        throw new AppError(400, "An always-allow rule for a command or delete tool needs an exact command pattern. Wildcards are not allowed.");
      }
      if (/[*?]/.test(pat)) {
        throw new AppError(400, "Wildcards are not allowed for command and delete tools. Use the exact command or path.");
      }
    }
    const prefix = normalizePathPrefix(String(pathPrefix ?? ""));
    if (prefix && !["file_write", "file_patch", "file_delete", "workspace_read", "memory_write", "memory_search", "publish_artifact"].includes(toolName)) {
      throw new AppError(400, "A path prefix only applies to file tools.");
    }
    return { pattern: pat, pathPrefix: prefix };
  }

  private rowToRule(r: Record<string, any>, now = Date.now()): AlwaysAllowRule {
    const expired = r.expires_at !== null && r.expires_at !== undefined && r.expires_at <= now;
    const status: AlwaysAllowRule["status"] = r.revoked_at ? "revoked" : expired ? "expired" : "active";
    let botName: string | null = null;
    if (r.bot_id) {
      try {
        botName = this.store.getBot(r.bot_id).name;
      } catch {
        botName = null;
      }
    }
    return {
      id: r.id,
      botId: r.bot_id ?? null,
      botName,
      threadId: r.thread_id ?? null,
      toolName: r.tool_name,
      pattern: r.pattern ?? "",
      pathPrefix: r.path_prefix ?? "",
      createdAt: r.created_at,
      expiresAt: r.expires_at ?? null,
      revokedAt: r.revoked_at ?? null,
      status,
    };
  }

  listRules(opts: { botId?: string; threadId?: string; search?: string; includeInactive?: boolean } = {}): AlwaysAllowRule[] {
    const where: string[] = [];
    const args: any[] = [];
    if (opts.botId) {
      where.push(`(bot_id = ? OR bot_id IS NULL)`);
      args.push(opts.botId);
    }
    if (opts.threadId) {
      where.push(`(thread_id = ? OR thread_id IS NULL)`);
      args.push(opts.threadId);
    }
    if (!opts.includeInactive) where.push(`revoked_at IS NULL`);
    const sql = `SELECT * FROM always_allow_rules${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 500`;
    const now = Date.now();
    let rules = (this.db.prepare(sql).all(...args) as Record<string, any>[]).map((r) => this.rowToRule(r, now));
    if (!opts.includeInactive) rules = rules.filter((r) => r.status !== "expired" || true);
    const q = (opts.search ?? "").trim().toLowerCase();
    if (q) rules = rules.filter((r) => `${r.toolName} ${r.pattern} ${r.pathPrefix} ${r.botName ?? ""}`.toLowerCase().includes(q));
    return rules;
  }

  createRule(input: {
    botId?: string | null;
    threadId?: string | null;
    toolName?: string;
    pattern?: string;
    pathPrefix?: string;
    expiresAt?: number | null;
  }): AlwaysAllowRule {
    const toolName = String(input.toolName ?? "").trim();
    if (!toolName) throw new AppError(400, "toolName is required.");
    let botId: string | null = input.botId ? String(input.botId) : null;
    let threadId: string | null = input.threadId ? String(input.threadId) : null;
    if (botId) this.store.getBot(botId);
    if (threadId) {
      const thread = this.store.getThread(threadId);
      if (!botId) botId = thread.botId;
    }
    const { pattern, pathPrefix } = this.validateRuleFields(toolName, String(input.pattern ?? ""), String(input.pathPrefix ?? ""));
    let expiresAt: number | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const n = Number(input.expiresAt);
      if (!Number.isFinite(n) || n <= Date.now()) throw new AppError(400, "The expiry time must be in the future.");
      expiresAt = Math.floor(n);
    }
    const now = Date.now();
    const active = (this.db
      .prepare(`SELECT COUNT(*) AS c FROM always_allow_rules WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`)
      .get(now) as { c: number }).c;
    if (active >= MAX_ACTIVE_RULES) throw new AppError(400, `The limit is ${MAX_ACTIVE_RULES} active always-allow rules. Revoke one first.`);
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO always_allow_rules (id, bot_id, thread_id, tool_name, pattern, path_prefix, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, botId, threadId, toolName, pattern, pathPrefix, now, expiresAt);
    this.audit("approval.rule_created", `Always-allow rule added for ${toolName}.`, { id, botId, threadId, toolName, pattern, pathPrefix, expiresAt });
    this.logger.info("Always-allow rule created", { id, toolName, botId, threadId });
    this.events.publish("always_allow.updated", { botId, threadId });
    return this.rowToRule(this.db.prepare(`SELECT * FROM always_allow_rules WHERE id = ?`).get(id) as Record<string, any>);
  }

  updateRule(id: string, patch: { pattern?: string; pathPrefix?: string; expiresAt?: number | null; botId?: string | null; threadId?: string | null }): AlwaysAllowRule {
    const row = this.db.prepare(`SELECT * FROM always_allow_rules WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Always-allow rule not found.");
    if (row.revoked_at) throw new AppError(409, "This rule was revoked. Create a new one instead.");
    const pattern = patch.pattern !== undefined ? String(patch.pattern) : String(row.pattern);
    const pathPrefix = patch.pathPrefix !== undefined ? String(patch.pathPrefix) : String(row.path_prefix);
    const validated = this.validateRuleFields(String(row.tool_name), pattern, pathPrefix);
    let expiresAt: number | null = row.expires_at ?? null;
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === null) expiresAt = null;
      else {
        const n = Number(patch.expiresAt);
        if (!Number.isFinite(n) || n <= Date.now()) throw new AppError(400, "The expiry time must be in the future.");
        expiresAt = Math.floor(n);
      }
    }
    const botId = patch.botId !== undefined ? (patch.botId ? String(patch.botId) : null) : (row.bot_id ?? null);
    const threadId = patch.threadId !== undefined ? (patch.threadId ? String(patch.threadId) : null) : (row.thread_id ?? null);
    if (botId) this.store.getBot(botId);
    if (threadId) this.store.getThread(threadId);
    this.db
      .prepare(`UPDATE always_allow_rules SET pattern = ?, path_prefix = ?, expires_at = ?, bot_id = ?, thread_id = ? WHERE id = ?`)
      .run(validated.pattern, validated.pathPrefix, expiresAt, botId, threadId, id);
    this.audit("approval.rule_updated", `Always-allow rule updated for ${row.tool_name}.`, { id, pattern: validated.pattern, pathPrefix: validated.pathPrefix, expiresAt });
    this.events.publish("always_allow.updated", { botId, threadId });
    return this.rowToRule(this.db.prepare(`SELECT * FROM always_allow_rules WHERE id = ?`).get(id) as Record<string, any>);
  }

  revokeRule(id: string): { ok: boolean } {
    const row = this.db.prepare(`SELECT * FROM always_allow_rules WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Always-allow rule not found.");
    if (!row.revoked_at) {
      this.db.prepare(`UPDATE always_allow_rules SET revoked_at = ? WHERE id = ?`).run(Date.now(), id);
      this.audit("approval.rule_revoked", `Always-allow rule revoked for ${row.tool_name}.`, { id, botId: row.bot_id ?? null, threadId: row.thread_id ?? null });
      this.logger.info("Always-allow rule revoked", { id, toolName: row.tool_name });
      this.events.publish("always_allow.updated", { botId: row.bot_id ?? null, threadId: row.thread_id ?? null });
    }
    return { ok: true };
  }

  revokeAllRules(opts: { botId?: string | null; threadId?: string | null } = {}): { revoked: number } {
    const where: string[] = [`revoked_at IS NULL`];
    const args: any[] = [];
    if (opts.botId) {
      where.push(`bot_id = ?`);
      args.push(opts.botId);
    }
    if (opts.threadId) {
      where.push(`thread_id = ?`);
      args.push(opts.threadId);
    }
    if (!opts.botId && !opts.threadId) throw new AppError(400, "Choose a bot or thread scope to revoke rules.");
    const now = Date.now();
    const res = this.db.prepare(`UPDATE always_allow_rules SET revoked_at = ? WHERE ${where.join(" AND ")}`).run(now, ...args);
    const revoked = Number(res.changes);
    this.audit("approval.rules_revoked_all", `${revoked} always-allow rules revoked.`, { botId: opts.botId ?? null, threadId: opts.threadId ?? null, revoked });
    this.events.publish("always_allow.updated", { botId: opts.botId ?? null, threadId: opts.threadId ?? null });
    return { revoked };
  }

  private findMatchingRule(botId: string, threadId: string | null, toolName: string, risk: ToolRisk, args: Record<string, unknown>, now: number): AlwaysAllowRule | null {
    const rows = this.db
      .prepare(
        `SELECT * FROM always_allow_rules
         WHERE tool_name = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           AND (bot_id IS NULL OR bot_id = ?) AND (thread_id IS NULL OR thread_id = ?)
         ORDER BY created_at DESC`,
      )
      .all(toolName, now, botId, threadId) as Record<string, any>[];
    if (rows.length === 0) return null;
    const allowWildcard = risk !== "execute" && risk !== "destructive";
    const text = ruleMatchText(toolName, args);
    const argPath = typeof args.path === "string" ? args.path.replace(/\\/g, "/").replace(/^\.\//, "").trim() : "";
    for (const r of rows) {
      const pattern = String(r.pattern ?? "");
      const prefix = String(r.path_prefix ?? "");
      if (prefix) {
        if (!argPath) continue;
        if (!(argPath === prefix || argPath.startsWith(`${prefix}/`))) continue;
      }
      if (!patternMatches(pattern, text, allowWildcard)) continue;
      return this.rowToRule(r, now);
    }
    return null;
  }

  /** Central policy decision for one allowed tool call. Always reads the live rules and policy. */
  evaluate(botId: string, threadId: string | null, toolName: string, risk: ToolRisk, args: Record<string, unknown>): PolicyDecision {
    const now = Date.now();
    const rule = this.findMatchingRule(botId, threadId, toolName, risk, args, now);
    if (rule) return { action: "auto", reason: `Always-allow rule matches ${toolName}.`, ruleId: rule.id };
    const policy = this.getPolicy(botId);
    if (policy.level === "full") return { action: "auto", reason: "Full access is enabled for this bot." };
    if (policy.level === "auto_edits") {
      if (risk === "read" || risk === "write") return { action: "auto", reason: "File edits and reads run without asking." };
      return { action: "ask", reason: `Approval level “File edits only” still asks for ${risk} tools.` };
    }
    if (policy.level === "custom") {
      const action = policy.custom[risk] ?? (risk === "read" ? "auto" : "ask");
      return { action, reason: `Custom policy sets ${risk} tools to ${action}.` };
    }
    if (risk === "read") return { action: "auto", reason: "Read-only tools run without asking." };
    return { action: "ask", reason: "Approval level “Ask first” asks before changing or running tools." };
  }

  // ── Per-bot permissions ───────────────────────────────────────

  private emptyPermissions(botId: string): BotPermissionsView {
    return {
      botId,
      toolGroups: [],
      modelAllowlist: [],
      providerAllowlist: [],
      maxTurns: null,
      maxToolCalls: null,
      maxTurnMs: null,
      updatedAt: 0,
    };
  }

  private parseList(text: string): string[] {
    try {
      const parsed = JSON.parse(text || "[]");
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  getPermissions(botId: string): BotPermissionsView {
    this.store.getBot(botId);
    const row = this.db.prepare(`SELECT * FROM bot_permissions WHERE bot_id = ?`).get(botId) as Record<string, any> | undefined;
    if (!row) return this.emptyPermissions(botId);
    return {
      botId,
      toolGroups: this.parseList(row.tool_groups),
      modelAllowlist: this.parseList(row.model_allowlist),
      providerAllowlist: this.parseList(row.provider_allowlist),
      maxTurns: row.max_turns ?? null,
      maxToolCalls: row.max_tool_calls ?? null,
      maxTurnMs: row.max_turn_ms ?? null,
      updatedAt: row.updated_at,
    };
  }

  setPermissions(botId: string, patch: Record<string, unknown>): BotPermissionsView {
    this.store.getBot(botId);
    const cur = this.getPermissions(botId);
    let toolGroups = cur.toolGroups;
    if (patch.toolGroups !== undefined) {
      if (!Array.isArray(patch.toolGroups)) throw new AppError(400, "toolGroups must be an array.");
      const valid = new Set(TOOL_GROUPS.map((g) => g.id));
      const list = [...new Set(patch.toolGroups.map(String))];
      for (const g of list) if (!valid.has(g)) throw new AppError(400, `Unknown tool group: ${g}`);
      toolGroups = list;
    }
    let modelAllowlist = cur.modelAllowlist;
    if (patch.modelAllowlist !== undefined) {
      if (!Array.isArray(patch.modelAllowlist)) throw new AppError(400, "modelAllowlist must be an array.");
      const out: string[] = [];
      for (const raw of patch.modelAllowlist) {
        const ref = String(raw ?? "").trim();
        if (!ref) continue;
        const resolved = this.providers.resolveRef(ref);
        if (!resolved) throw new AppError(400, `Model is not in the catalog: ${ref}`);
        if (!out.includes(resolved.ref)) out.push(resolved.ref);
      }
      modelAllowlist = out;
    }
    let providerAllowlist = cur.providerAllowlist;
    if (patch.providerAllowlist !== undefined) {
      if (!Array.isArray(patch.providerAllowlist)) throw new AppError(400, "providerAllowlist must be an array.");
      const out: string[] = [];
      for (const raw of patch.providerAllowlist) {
        const id = String(raw ?? "").trim();
        if (!id) continue;
        this.providers.getProvider(id);
        if (!out.includes(id)) out.push(id);
      }
      providerAllowlist = out;
    }
    const maxTurns = patch.maxTurns !== undefined ? clampLimit(patch.maxTurns, 1, 50, "Max turns") : cur.maxTurns;
    const maxToolCalls = patch.maxToolCalls !== undefined ? clampLimit(patch.maxToolCalls, 1, 500, "Max tool calls") : cur.maxToolCalls;
    const maxTurnMs = patch.maxTurnMs !== undefined ? clampLimit(patch.maxTurnMs, 1000, 3_600_000, "Max turn time") : cur.maxTurnMs;
    this.db
      .prepare(
        `INSERT INTO bot_permissions (bot_id, tool_groups, model_allowlist, provider_allowlist, max_turns, max_tool_calls, max_turn_ms, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET tool_groups = excluded.tool_groups, model_allowlist = excluded.model_allowlist,
           provider_allowlist = excluded.provider_allowlist, max_turns = excluded.max_turns, max_tool_calls = excluded.max_tool_calls,
           max_turn_ms = excluded.max_turn_ms, updated_at = excluded.updated_at`,
      )
      .run(botId, JSON.stringify(toolGroups), JSON.stringify(modelAllowlist), JSON.stringify(providerAllowlist), maxTurns, maxToolCalls, maxTurnMs, Date.now());
    this.audit("permission.changed", `Permissions changed for bot ${botId}.`, { botId, toolGroups, modelAllowlist, providerAllowlist, maxTurns, maxToolCalls, maxTurnMs });
    this.logger.info("Bot permissions changed", { botId, toolGroups, modelAllowlist, providerAllowlist, maxTurns, maxToolCalls, maxTurnMs });
    this.events.publish("bot.permissions_updated", { botId });
    return this.getPermissions(botId);
  }

  /** Group gate used by the permission broker for every tool path. */
  groupAllowed(botId: string, group: string): boolean {
    try {
      const row = this.db.prepare(`SELECT tool_groups FROM bot_permissions WHERE bot_id = ?`).get(botId) as { tool_groups: string } | undefined;
      if (!row) return true;
      const groups = this.parseList(row.tool_groups);
      if (groups.length === 0) return true;
      return groups.includes(group);
    } catch {
      return true;
    }
  }

  /** Limits enforced by the turn runtime. */
  limits(botId: string): { maxTurns: number | null; maxToolCalls: number | null; maxTurnMs: number | null } {
    const p = this.getPermissions(botId);
    return { maxTurns: p.maxTurns, maxToolCalls: p.maxToolCalls, maxTurnMs: p.maxTurnMs };
  }
}
