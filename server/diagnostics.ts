import { existsSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { DiagnosticsCheck, DiagnosticsReport, LogEntry } from "../shared/types.ts";
import type { Store } from "./store.ts";
import type { Vault } from "./vault.ts";
import type { ProviderRegistry } from "./providers.ts";
import type { McpService } from "./mcp.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Logger } from "./logger.ts";
import { redactAll } from "./logger.ts";
import type { PermissionBroker } from "./broker.ts";
import type { PolicyService } from "./policy.ts";
import { createZipFiles } from "./zip.ts";

function safeStatfs(dir: string): { free: number; total: number } | null {
  try {
    const st = statfsSync(dir);
    return { free: Number(st.bavail) * Number(st.bsize), total: Number(st.blocks) * Number(st.bsize) };
  } catch {
    return null;
  }
}

export class DiagnosticsService {
  db: DatabaseSync;
  store: Store;
  dataDir: string;
  vault: Vault;
  providers: ProviderRegistry;
  mcp: McpService;
  scheduler: Scheduler;
  logger: Logger;
  broker: PermissionBroker;
  policy: PolicyService;

  constructor(opts: {
    db: DatabaseSync;
    store: Store;
    dataDir: string;
    vault: Vault;
    providers: ProviderRegistry;
    mcp: McpService;
    scheduler: Scheduler;
    logger: Logger;
    broker: PermissionBroker;
    policy: PolicyService;
  }) {
    this.db = opts.db;
    this.store = opts.store;
    this.dataDir = opts.dataDir;
    this.vault = opts.vault;
    this.providers = opts.providers;
    this.mcp = opts.mcp;
    this.scheduler = opts.scheduler;
    this.logger = opts.logger;
    this.broker = opts.broker;
    this.policy = opts.policy;
  }

  private schemaVersion(): number {
    const row = this.db.prepare(`SELECT MAX(id) AS v FROM schema_migrations`).get() as { v: number | null };
    return Number(row?.v ?? 0);
  }

  report(): DiagnosticsReport {
    const checks: DiagnosticsCheck[] = [];
    // Database
    try {
      this.db.prepare(`SELECT 1 AS ok`).get();
      const tables = (this.db.prepare(`SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'`).get() as { c: number }).c;
      checks.push({ id: "database", label: "Database", status: "ok", message: `SQLite is readable. Schema version ${this.schemaVersion()}. ${tables} tables.` });
    } catch (err) {
      checks.push({ id: "database", label: "Database", status: "fail", message: `Database check failed: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    // Data folder writable
    try {
      const probe = join(this.dataDir, `.diag-${randomUUID().slice(0, 8)}`);
      writeFileSync(probe, "ok", "utf8");
      unlinkSync(probe);
      checks.push({ id: "dataDir", label: "Data folder", status: "ok", message: "The data folder is writable." });
    } catch (err) {
      checks.push({ id: "dataDir", label: "Data folder", status: "fail", message: `The data folder is not writable: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    // Master key
    try {
      const mk = this.vault.status();
      if (mk.source === "env") {
        checks.push({ id: "masterKey", label: "Master key", status: "ok", message: "The master key comes from OPENCREW_MASTER_KEY." });
      } else if (!mk.filePresent) {
        checks.push({ id: "masterKey", label: "Master key", status: "fail", message: "The master key file is missing. Saved provider keys cannot be read." });
      } else if (mk.warnings.length > 0) {
        checks.push({ id: "masterKey", label: "Master key", status: "warn", message: mk.warnings.join(" ") });
      } else {
        checks.push({ id: "masterKey", label: "Master key", status: "ok", message: `Master key file is present (version ${mk.keyVersion}).` });
      }
    } catch (err) {
      checks.push({ id: "masterKey", label: "Master key", status: "fail", message: `Master key check failed: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    // Providers
    try {
      const providers = this.providers.listProviders();
      const enabled = providers.filter((p) => p.enabled);
      const bad = enabled.filter((p) => p.health && ["auth_failed", "unreachable", "rate_limited", "error"].includes(p.health.status));
      if (providers.length === 0) {
        checks.push({ id: "providers", label: "Model providers", status: "warn", message: "No provider is configured. Add one in Settings → Providers." });
      } else if (bad.length > 0) {
        checks.push({ id: "providers", label: "Model providers", status: "warn", message: `${bad.length} of ${enabled.length} enabled provider(s) report a problem: ${bad.map((p) => `${p.name} (${p.health!.status})`).join(", ")}.`, data: { providers: enabled.map((p) => ({ name: p.name, status: p.health?.status ?? "unchecked" })) } });
      } else {
        checks.push({ id: "providers", label: "Model providers", status: "ok", message: `${enabled.length} enabled provider(s), no reported problems.`, data: { providers: enabled.map((p) => ({ name: p.name, status: p.health?.status ?? "unchecked" })) } });
      }
    } catch (err) {
      checks.push({ id: "providers", label: "Model providers", status: "warn", message: `Provider check failed: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    // MCP
    try {
      const servers = this.mcp.listServers();
      const failing = servers.filter((s) => s.enabled && (s.status === "failing" || s.status === "auth_needed"));
      checks.push({
        id: "mcp",
        label: "MCP servers",
        status: failing.length > 0 ? "warn" : "ok",
        message: servers.length === 0 ? "No MCP servers configured." : failing.length > 0 ? `${failing.length} MCP server(s) need attention.` : `${servers.filter((s) => s.enabled).length} enabled MCP server(s) look fine.`,
      });
    } catch (err) {
      checks.push({ id: "mcp", label: "MCP servers", status: "warn", message: `MCP check failed: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    // Scheduler
    try {
      const pending = (this.db.prepare(`SELECT COUNT(*) AS c FROM job_schedule WHERE status = 'pending'`).get() as { c: number }).c;
      const failedJobs = (this.db.prepare(`SELECT COUNT(*) AS c FROM job_schedule WHERE status = 'failed'`).get() as { c: number }).c;
      checks.push({
        id: "scheduler",
        label: "Scheduler",
        status: failedJobs > 0 ? "warn" : "ok",
        message: `${pending} pending job(s), ${failedJobs} failed job(s).`,
        data: { pending, failed: failedJobs },
      });
    } catch (err) {
      checks.push({ id: "scheduler", label: "Scheduler", status: "warn", message: `Scheduler check failed: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    // Disk space
    const fs = safeStatfs(this.dataDir);
    if (!fs) {
      checks.push({ id: "disk", label: "Disk space", status: "warn", message: "Free disk space could not be read on this system." });
    } else {
      const freeMb = Math.round(fs.free / (1024 * 1024));
      const status: DiagnosticsCheck["status"] = fs.free < 10 * 1024 * 1024 ? "fail" : fs.free < 100 * 1024 * 1024 ? "warn" : "ok";
      checks.push({
        id: "disk",
        label: "Disk space",
        status,
        message: `${freeMb} MB free.`,
        data: { freeBytes: fs.free, totalBytes: fs.total },
      });
    }
    // Logs
    try {
      const q = this.logger.query({ limit: 1 });
      const errors = q.counts.error ?? 0;
      checks.push({ id: "logs", label: "Logs", status: "ok", message: `${this.logger.ringSize()} recent log entries in memory; ${errors} error entries.`, data: { counts: q.counts } });
    } catch (err) {
      checks.push({ id: "logs", label: "Logs", status: "warn", message: `Log check failed: ${err instanceof Error ? err.message : "unknown error"}` });
    }
    const logCounts = this.logger.query({ limit: 1 });
    return {
      generatedAt: Date.now(),
      ok: checks.every((c) => c.status !== "fail"),
      schemaVersion: this.schemaVersion(),
      checks,
      logs: { total: this.logger.ringSize(), errors: logCounts.counts.error ?? 0 },
    };
  }

  /** Test button: applies the real permission and approval policy to a tool call without running it. */
  testTool(botId: string, toolName: string, args: Record<string, unknown> = {}): {
    allowed: boolean;
    risk: string;
    action: string;
    reason: string;
    requiresApproval: boolean;
    ruleId?: string;
  } {
    this.store.getBot(botId);
    const resolved = this.broker.check(botId, toolName, args);
    if (!resolved.allowed) {
      return { allowed: false, risk: resolved.risk, action: "deny", reason: resolved.reason ?? "Tool is not allowed for this bot.", requiresApproval: false };
    }
    const decision = this.policy.evaluate(botId, null, resolved.effectiveName, resolved.risk, resolved.effectiveArgs);
    return {
      allowed: decision.action !== "deny",
      risk: resolved.risk,
      action: decision.action,
      reason: decision.reason,
      requiresApproval: decision.action === "ask",
      ruleId: decision.ruleId,
    };
  }

  logs(opts: { level?: string; q?: string; limit?: number } = {}): { entries: LogEntry[]; total: number; counts: Record<string, number> } {
    return this.logger.query(opts);
  }

  secretValues(): string[] {
    try {
      return this.vault.allSecretValues();
    } catch {
      return [];
    }
  }

  exportBundle(opts: { includeTranscripts?: boolean } = {}): { buffer: Buffer; fileName: string; entries: string[]; redacted: boolean } {
    const secrets = this.secretValues();
    const redact = (text: string) => redactAll(text, secrets);
    const files: { path: string; data: Buffer }[] = [];
    const report = this.report();
    const diagnosticsRedacted = JSON.parse(redact(JSON.stringify(report))) as unknown;
    files.push({ path: "diagnostics.json", data: Buffer.from(JSON.stringify(diagnosticsRedacted, null, 2), "utf8") });
    const logs = this.logger.query({ limit: 500 }).entries;
    files.push({
      path: "logs/recent.jsonl",
      data: Buffer.from(logs.map((l) => redact(JSON.stringify(l))).join("\n") + (logs.length ? "\n" : ""), "utf8"),
    });
    const audits = this.db.prepare(`SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 1000`).all() as Record<string, unknown>[];
    files.push({ path: "audit/events.json", data: Buffer.from(redact(JSON.stringify(audits, null, 2)), "utf8") });
    const entries = ["diagnostics.json", "logs/recent.jsonl", "audit/events.json", "manifest.json"];
    if (opts.includeTranscripts) {
      const threads = this.db.prepare(`SELECT id, bot_id, title, created_at FROM threads ORDER BY updated_at DESC LIMIT 200`).all() as { id: string; bot_id: string; title: string; created_at: number }[];
      const dump = threads.map((t) => {
        const msgs = this.db.prepare(`SELECT role, kind, content, status, tool_name, tool_summary, tool_output, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC`).all(t.id);
        return { ...t, messages: msgs };
      });
      files.push({ path: "transcripts/threads.json", data: Buffer.from(redact(JSON.stringify(dump, null, 2)), "utf8") });
      entries.push("transcripts/threads.json");
    }
    const manifest = {
      app: "opencrew",
      createdAt: Date.now(),
      includesTranscripts: Boolean(opts.includeTranscripts),
      redacted: true,
      note: "All files were passed through secret redaction. Raw transcript is included only when selected.",
      files: entries,
    };
    files.push({ path: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") });
    const buffer = createZipFiles(files);
    const fileName = `opencrew-diagnostics-${new Date().toISOString().slice(0, 10)}.zip`;
    this.logger.info("Diagnostics exported", { entries: entries.length, includeTranscripts: Boolean(opts.includeTranscripts) });
    return { buffer, fileName, entries, redacted: true };
  }
}
