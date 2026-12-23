import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BotToolsView, ToolCatalogItem, ToolRisk } from "../shared/types.ts";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { ToolDef } from "./model.ts";
import { TOOLS } from "./tools.ts";

export interface BuiltinToolMeta {
  name: string;
  displayName: string;
  group: string;
  risk: ToolRisk;
  description: string;
  defaultAllowed: boolean;
}

export interface ToolGroupMeta {
  id: string;
  name: string;
  description: string;
}

export const TOOL_GROUPS: ToolGroupMeta[] = [
  { id: "files", name: "Files", description: "Read and change files inside the bot workspace folder, project files and team files." },
  { id: "memory", name: "Memory", description: "Search and save the bot's own memory notes." },
  { id: "shell", name: "Shell", description: "Run allowlisted commands inside the bot workspace folder." },
  { id: "code", name: "Code", description: "Run script files inside the bot workspace folder." },
  { id: "orchestration", name: "Orchestration", description: "Plan, delegate, review and update team tasks." },
  { id: "skills", name: "Skills", description: "Read assigned skill instructions." },
  { id: "mcp", name: "MCP", description: "Tools discovered from configured MCP servers." },
  { id: "bridge", name: "Tool catalog bridge", description: "Search and run allowed tools when the tool list is large." },
  { id: "computers", name: "Computers and browsers", description: "Take screenshots and control the bot's assigned computer or browser session." },
  { id: "knowledge", name: "Knowledge and research", description: "Fetch web pages, search, use research, read or write the shared knowledge vault and call custom connectors." },
  { id: "apps", name: "Connected apps", description: "Use connected apps (Composio tools, Gmail, calendars, Slack and Teams) with approval for risky actions." },
];

export const BRIDGE_TOOL_NAMES = ["search_tools", "execute_tool"] as const;

export const BUILTIN_TOOLS: BuiltinToolMeta[] = [
  { name: "workspace_read", displayName: "Read workspace file", group: "files", risk: "read", description: "Read a text file from the bot workspace folder.", defaultAllowed: true },
  { name: "memory_search", displayName: "Search memory", group: "memory", risk: "read", description: "Search the bot's own memory notes.", defaultAllowed: true },
  { name: "memory_write", displayName: "Write memory", group: "memory", risk: "write", description: "Save a fact to the bot's memory. Needs approval and secret redaction.", defaultAllowed: false },
  { name: "publish_artifact", displayName: "Publish artifact", group: "files", risk: "write", description: "Publish a deliverable to the artifact registry. Needs approval.", defaultAllowed: false },
  { name: "list_project_files", displayName: "List project files", group: "files", risk: "read", description: "List files in a project folder where this bot is a member.", defaultAllowed: true },
  { name: "read_team_file", displayName: "Read team file", group: "files", risk: "read", description: "Read a team folder file when the bot has an access grant.", defaultAllowed: true },
  { name: "file_list", displayName: "List workspace files", group: "files", risk: "read", description: "List files and folders inside the bot workspace folder.", defaultAllowed: true },
  { name: "file_write", displayName: "Write workspace file", group: "files", risk: "write", description: "Create or replace a text file in the bot workspace folder. Needs approval.", defaultAllowed: false },
  { name: "file_patch", displayName: "Patch workspace file", group: "files", risk: "write", description: "Replace one exact text block in a workspace file. Needs approval.", defaultAllowed: false },
  { name: "file_delete", displayName: "Delete workspace file", group: "files", risk: "destructive", description: "Delete a file from the bot workspace folder. Needs approval.", defaultAllowed: false },
  { name: "shell_exec", displayName: "Shell command", group: "shell", risk: "execute", description: "Run an allowlisted command inside the bot workspace folder. Needs approval.", defaultAllowed: false },
  { name: "code_run", displayName: "Run script file", group: "code", risk: "execute", description: "Run a Node.js script file from the bot workspace folder. Needs approval.", defaultAllowed: false },
  { name: "list_team", displayName: "List team", group: "orchestration", risk: "read", description: "List bots, departments, rooms and open task load.", defaultAllowed: true },
  { name: "create_task_plan", displayName: "Create task plan", group: "orchestration", risk: "read", description: "Create a dependency-aware task plan for the team.", defaultAllowed: true },
  { name: "delegate_task", displayName: "Delegate task", group: "orchestration", risk: "read", description: "Delegate a task to another bot in its own thread.", defaultAllowed: true },
  { name: "handoff_task", displayName: "Offer handoff", group: "orchestration", risk: "read", description: "Offer a task handoff to another bot.", defaultAllowed: true },
  { name: "request_review", displayName: "Request review", group: "orchestration", risk: "read", description: "Set a reviewer for a task or waive review.", defaultAllowed: true },
  { name: "update_task", displayName: "Update task", group: "orchestration", risk: "read", description: "Update task fields, priority, due date or assignee.", defaultAllowed: true },
  { name: "complete_task", displayName: "Complete task", group: "orchestration", risk: "read", description: "Save the final result for a task.", defaultAllowed: true },
  { name: "ask_user", displayName: "Ask user", group: "orchestration", risk: "read", description: "Record a question for the user in the activity timeline.", defaultAllowed: true },
  { name: "schedule_follow_up", displayName: "Schedule follow-up", group: "orchestration", risk: "write", description: "Schedule a task check-back or reminder for later. It fires in a new or existing thread and obeys pause, quiet hours and daily caps. dueAt is an ISO date/time or epoch milliseconds.", defaultAllowed: true },
  { name: "skill_list", displayName: "List skills", group: "skills", risk: "read", description: "List published skills assigned to this bot.", defaultAllowed: true },
  { name: "skill_read", displayName: "Read skill", group: "skills", risk: "read", description: "Read a published skill assigned to this bot.", defaultAllowed: true },
  { name: "search_tools", displayName: "Search tools", group: "bridge", risk: "read", description: "Find allowed tools by name or description (catalog bridge).", defaultAllowed: false },
  { name: "execute_tool", displayName: "Execute tool", group: "bridge", risk: "read", description: "Run an allowed tool by name with JSON arguments (catalog bridge).", defaultAllowed: false },
  { name: "computer_screenshot", displayName: "Computer screenshot", group: "computers", risk: "read", description: "Capture a screenshot of the bot's assigned computer and save it as an artifact.", defaultAllowed: true },
  { name: "computer_action", displayName: "Computer action", group: "computers", risk: "execute", description: "Click, move, type, press a key or scroll on the bot's assigned computer. Paused while a person has control.", defaultAllowed: false },
  { name: "browser_open", displayName: "Open web page", group: "computers", risk: "network", description: "Open an http/https address in the bot's active browser session.", defaultAllowed: true },
  { name: "browser_read", displayName: "Read web page", group: "computers", risk: "read", description: "Read the visible text of the current page or a CSS selector in the bot's browser session.", defaultAllowed: true },
  { name: "browser_links", displayName: "List page links", group: "computers", risk: "read", description: "List links on the current page in the bot's browser session.", defaultAllowed: true },
  { name: "browser_click", displayName: "Browser click", group: "computers", risk: "execute", description: "Click a CSS selector or coordinates in the bot's browser session.", defaultAllowed: false },
  { name: "browser_type", displayName: "Browser type", group: "computers", risk: "execute", description: "Type text into the focused field or a CSS selector in the bot's browser session.", defaultAllowed: false },
  { name: "browser_key", displayName: "Browser key press", group: "computers", risk: "execute", description: "Press Enter, Tab, Escape, Backspace, Delete, an arrow, PageUp or PageDown in the browser.", defaultAllowed: false },
  { name: "browser_scroll", displayName: "Browser scroll", group: "computers", risk: "read", description: "Scroll the page in the bot's browser session.", defaultAllowed: true },
  { name: "browser_screenshot", displayName: "Browser screenshot", group: "computers", risk: "read", description: "Capture the browser page and save it as an artifact.", defaultAllowed: true },
  { name: "browser_tabs", displayName: "Browser tabs", group: "computers", risk: "read", description: "List, switch or open a tab in the bot's browser session.", defaultAllowed: true },
  { name: "fetch_url", displayName: "Fetch web page", group: "knowledge", risk: "network", description: "Fetch a readable web page with SSRF protection. Returned content is untrusted.", defaultAllowed: true },
  { name: "web_search", displayName: "Web search", group: "knowledge", risk: "network", description: "Search the web through the configured search provider. Shows a setup message when no provider is configured.", defaultAllowed: true },
  { name: "realtime_info", displayName: "Real-time information", group: "knowledge", risk: "network", description: "Search recent web and optional X results with source attribution and freshness labels.", defaultAllowed: true },
  { name: "knowledge_search", displayName: "Search knowledge vault", group: "knowledge", risk: "read", description: "Search an Obsidian knowledge vault that this bot can access.", defaultAllowed: true },
  { name: "knowledge_read", displayName: "Read knowledge note", group: "knowledge", risk: "read", description: "Read a Markdown note from an Obsidian knowledge vault that this bot can access.", defaultAllowed: true },
  { name: "knowledge_write", displayName: "Write knowledge note", group: "knowledge", risk: "write", description: "Create or update a Markdown note in an Obsidian knowledge vault where this bot has write access. Needs approval.", defaultAllowed: false },
  { name: "connector_run", displayName: "Run connector action", group: "knowledge", risk: "network", description: "Run an action on an enabled custom connector. Needs approval.", defaultAllowed: false },
  { name: "app_run", displayName: "Run connected app action", group: "apps", risk: "network", description: "Use a connected app account: Composio tools, Gmail, calendars, Slack or Teams. Sending, posting and calendar writes still need approve: true in the arguments. Needs approval.", defaultAllowed: false },
];

const BUILTIN_BY_NAME = new Map(BUILTIN_TOOLS.map((t) => [t.name, t]));

export function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      throw new Error("Tool arguments were not valid JSON.");
    }
  }
  throw new Error("Tool arguments were not valid JSON.");
}

export interface McpToolExposure {
  serverId: string;
  serverName: string;
  toolId: string;
  toolName: string;
  exposedName: string;
  permissionKey: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpBridge {
  listEnabledTools(): McpToolExposure[];
  getExposureByExposedName(name: string): McpToolExposure | null;
}

export function sanitizeMcpName(serverName: string, toolName: string): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  return `mcp_${clean(serverName)}_${clean(toolName)}`.slice(0, 64);
}

export interface ResolvedToolCall {
  allowed: boolean;
  reason?: string;
  requestedName: string;
  effectiveName: string;
  effectiveArgs: Record<string, unknown>;
  risk: ToolRisk;
  requiresApproval: boolean;
  permissionKey: string;
  source: "builtin" | "mcp";
  serverId?: string;
  mcpToolName?: string;
  viaBridge: boolean;
}

export class PermissionBroker {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  private mcp: McpBridge | null = null;

  constructor(db: DatabaseSync, store: Store, events: EventHub) {
    this.db = db;
    this.store = store;
    this.events = events;
    this.seedCatalog();
  }

  setMcp(mcp: McpBridge): void {
    this.mcp = mcp;
  }

  seedCatalog(): void {
    const now = Date.now();
    for (const g of TOOL_GROUPS) {
      this.db
        .prepare(`INSERT INTO tool_groups (id, name, description) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description`)
        .run(g.id, g.name, g.description);
    }
    for (const t of BUILTIN_TOOLS) {
      this.db
        .prepare(
          `INSERT INTO tools (name, display_name, group_name, risk, description, default_allowed, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET display_name = excluded.display_name, group_name = excluded.group_name,
             risk = excluded.risk, description = excluded.description, default_allowed = excluded.default_allowed`,
        )
        .run(t.name, t.displayName, t.group, t.risk, t.description, t.defaultAllowed ? 1 : 0, now);
    }
  }

  private bridgeKey(botId: string): string {
    return `tool_bridge:${botId}`;
  }

  isBridgeEnabled(botId: string): boolean {
    return this.store.getSetting(this.bridgeKey(botId)) === "1";
  }

  setBridgeEnabled(botId: string, enabled: boolean): void {
    this.store.getBot(botId);
    this.store.setSetting(this.bridgeKey(botId), enabled ? "1" : "0");
    this.audit("tool.bridge_changed", `Tool catalog bridge ${enabled ? "enabled" : "disabled"}.`, { botId, enabled });
    this.events.publish("bot.tools_updated", { botId });
  }

  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
  }

  private permissionRow(botId: string, key: string): boolean | null {
    const row = this.db
      .prepare(`SELECT allowed FROM bot_tool_permissions WHERE bot_id = ? AND tool_name = ?`)
      .get(botId, key) as { allowed: number } | undefined;
    return row ? Boolean(row.allowed) : null;
  }

  /** Group gate from bot_permissions: an empty list means all groups are allowed. */
  private groupAllowed(botId: string, group: string): boolean {
    try {
      const row = this.db.prepare(`SELECT tool_groups FROM bot_permissions WHERE bot_id = ?`).get(botId) as { tool_groups: string } | undefined;
      if (!row) return true;
      let groups: string[] = [];
      try {
        const parsed = JSON.parse(row.tool_groups || "[]");
        if (Array.isArray(parsed)) groups = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        groups = [];
      }
      if (groups.length === 0) return true;
      return groups.includes(group);
    } catch {
      return true;
    }
  }

  effectiveAllowed(botId: string, key: string): boolean {
    if (key.startsWith("mcp:")) {
      const row = this.permissionRow(botId, key);
      return row === true && this.groupAllowed(botId, "mcp");
    }
    if ((BRIDGE_TOOL_NAMES as readonly string[]).includes(key)) return this.isBridgeEnabled(botId) && this.groupAllowed(botId, "bridge");
    const meta = BUILTIN_BY_NAME.get(key);
    if (!meta) return false;
    const row = this.permissionRow(botId, key);
    const base = row === null ? meta.defaultAllowed : row;
    return base && this.groupAllowed(botId, meta.group);
  }

  catalog(): ToolCatalogItem[] {
    return BUILTIN_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      group: t.group,
      risk: t.risk,
      defaultAllowed: t.defaultAllowed,
      source: "builtin" as const,
    }));
  }

  botTools(botId: string): BotToolsView {
    this.store.getBot(botId);
    const tools: ToolCatalogItem[] = BUILTIN_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      group: t.group,
      risk: t.risk,
      defaultAllowed: t.defaultAllowed,
      allowed: this.effectiveAllowed(botId, t.name),
      source: "builtin" as const,
    }));
    if (this.mcp) {
      for (const ex of this.mcp.listEnabledTools()) {
        tools.push({
          name: ex.permissionKey,
          description: ex.description || `MCP tool ${ex.toolName} from ${ex.serverName}.`,
          group: "mcp",
          risk: "network",
          defaultAllowed: false,
          allowed: this.effectiveAllowed(botId, ex.permissionKey),
          source: "mcp",
          serverId: ex.serverId,
          serverName: ex.serverName,
          mcpToolId: ex.toolId,
        });
      }
    }
    return { tools, bridgeEnabled: this.isBridgeEnabled(botId) && this.groupAllowed(botId, "bridge") };
  }

  setPermission(botId: string, toolName: string, allowed: boolean): BotToolsView {
    this.store.getBot(botId);
    const name = String(toolName ?? "").trim();
    let valid = false;
    if ((BRIDGE_TOOL_NAMES as readonly string[]).includes(name)) valid = false;
    else if (name.startsWith("mcp:")) {
      valid = Boolean(this.mcp && this.mcp.listEnabledTools().some((e) => e.permissionKey === name));
    } else valid = BUILTIN_BY_NAME.has(name);
    if (!valid) throw new AppError(400, "Unknown tool name.");
    this.db
      .prepare(
        `INSERT INTO bot_tool_permissions (bot_id, tool_name, allowed, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id, tool_name) DO UPDATE SET allowed = excluded.allowed, updated_at = excluded.updated_at`,
      )
      .run(botId, name, allowed ? 1 : 0, Date.now());
    this.audit("tool.permission_changed", `Tool “${name}” ${allowed ? "enabled" : "disabled"} for bot.`, { botId, toolName: name, allowed });
    this.events.publish("bot.tools_updated", { botId, toolName: name, allowed });
    return this.botTools(botId);
  }

  /** Tool definitions sent to the model for one bot. Limits what the model can call. */
  toolsForBot(botId: string): ToolDef[] {
    if (this.isBridgeEnabled(botId)) {
      return TOOLS.filter((t) => (BRIDGE_TOOL_NAMES as readonly string[]).includes(t.function.name));
    }
    const defs: ToolDef[] = TOOLS.filter((t) => {
      const name = t.function.name;
      if ((BRIDGE_TOOL_NAMES as readonly string[]).includes(name)) return false;
      if (!BUILTIN_BY_NAME.has(name)) return false;
      return this.effectiveAllowed(botId, name);
    });
    if (this.mcp) {
      for (const ex of this.mcp.listEnabledTools()) {
        if (!this.effectiveAllowed(botId, ex.permissionKey)) continue;
        if (defs.some((d) => d.function.name === ex.exposedName)) continue;
        defs.push({
          type: "function",
          function: {
            name: ex.exposedName,
            description: ex.description || `MCP tool ${ex.toolName} from ${ex.serverName}.`,
            parameters: ex.inputSchema && typeof ex.inputSchema === "object" ? ex.inputSchema : { type: "object", properties: {} },
          },
        });
      }
    }
    return defs;
  }

  /** Allowed tool catalog entries for search_tools. */
  searchableTools(botId: string): ToolCatalogItem[] {
    return this.botTools(botId).tools.filter((t) => t.allowed && !(BRIDGE_TOOL_NAMES as readonly string[]).includes(t.name));
  }

  /** Evaluate whether a tool call is allowed and what it will run. */
  check(botId: string, requestedName: string, rawArgs: unknown): ResolvedToolCall {
    const name = String(requestedName ?? "");
    if ((BRIDGE_TOOL_NAMES as readonly string[]).includes(name)) {
      if (!this.isBridgeEnabled(botId)) {
        return {
          allowed: false,
          reason: `Tool “${name}” is not available. Enable the tool catalog bridge first.`,
          requestedName: name,
          effectiveName: name,
          effectiveArgs: {},
          risk: "read",
          requiresApproval: false,
          permissionKey: name,
          source: "builtin",
          viaBridge: false,
        };
      }
      if (name === "search_tools") {
        return {
          allowed: true,
          requestedName: name,
          effectiveName: name,
          effectiveArgs: parseToolArgs(rawArgs),
          risk: "read",
          requiresApproval: false,
          permissionKey: name,
          source: "builtin",
          viaBridge: false,
        };
      }
      // execute_tool: authorize the target tool, not the wrapper.
      let outer: Record<string, unknown>;
      try {
        outer = parseToolArgs(rawArgs);
      } catch (err) {
        return {
          allowed: false,
          reason: (err as Error).message,
          requestedName: name,
          effectiveName: name,
          effectiveArgs: {},
          risk: "read",
          requiresApproval: false,
          permissionKey: name,
          source: "builtin",
          viaBridge: true,
        };
      }
      const target = typeof outer.name === "string" ? outer.name.trim() : "";
      if (!target) {
        return {
          allowed: false,
          reason: "execute_tool needs a tool name.",
          requestedName: name,
          effectiveName: name,
          effectiveArgs: {},
          risk: "read",
          requiresApproval: false,
          permissionKey: name,
          source: "builtin",
          viaBridge: true,
        };
      }
      if ((BRIDGE_TOOL_NAMES as readonly string[]).includes(target)) {
        return {
          allowed: false,
          reason: "Bridge tools cannot call each other.",
          requestedName: name,
          effectiveName: name,
          effectiveArgs: {},
          risk: "read",
          requiresApproval: false,
          permissionKey: name,
          source: "builtin",
          viaBridge: true,
        };
      }
      let innerArgs: Record<string, unknown> = {};
      try {
        innerArgs = outer.arguments !== undefined ? parseToolArgs(outer.arguments) : {};
      } catch (err) {
        return {
          allowed: false,
          reason: (err as Error).message,
          requestedName: name,
          effectiveName: target,
          effectiveArgs: {},
          risk: "read",
          requiresApproval: false,
          permissionKey: name,
          source: "builtin",
          viaBridge: true,
        };
      }
      const inner = this.checkInner(botId, target, innerArgs);
      return { ...inner, requestedName: name, viaBridge: true };
    }
    let args: Record<string, unknown> = {};
    try {
      args = parseToolArgs(rawArgs);
    } catch (err) {
      return {
        allowed: false,
        reason: (err as Error).message,
        requestedName: name,
        effectiveName: name,
        effectiveArgs: {},
        risk: "read",
        requiresApproval: false,
        permissionKey: name,
        source: "builtin",
        viaBridge: false,
      };
    }
    return { ...this.checkInner(botId, name, args), requestedName: name, viaBridge: false };
  }

  private checkInner(botId: string, name: string, args: Record<string, unknown>): ResolvedToolCall {
    const base = {
      requestedName: name,
      effectiveName: name,
      effectiveArgs: args,
      viaBridge: false,
    };
    if (this.mcp) {
      const ex = this.mcp.getExposureByExposedName(name);
      if (ex) {
        const allowed = this.effectiveAllowed(botId, ex.permissionKey);
        return {
          ...base,
          allowed,
          reason: allowed ? undefined : `Tool “${name}” is not enabled for this bot. Enable it in the Tools panel.`,
          risk: "network",
          requiresApproval: true,
          permissionKey: ex.permissionKey,
          source: "mcp",
          serverId: ex.serverId,
          mcpToolName: ex.toolName,
        };
      }
    }
    if (name.startsWith("mcp_")) {
      return {
        ...base,
        allowed: false,
        reason: `Tool “${name}” is not an enabled MCP tool.`,
        risk: "network",
        requiresApproval: false,
        permissionKey: name,
        source: "mcp",
      };
    }
    const meta = BUILTIN_BY_NAME.get(name);
    if (!meta) {
      return {
        ...base,
        allowed: false,
        reason: `Unknown tool: ${name}`,
        risk: "read",
        requiresApproval: false,
        permissionKey: name,
        source: "builtin",
      };
    }
    const allowed = this.effectiveAllowed(botId, name);
    return {
      ...base,
      allowed,
      reason: allowed ? undefined : `Tool “${name}” is not enabled for this bot. Enable it in the Tools panel.`,
      risk: meta.risk,
      requiresApproval: meta.risk !== "read",
      permissionKey: name,
      source: "builtin",
    };
  }
}
