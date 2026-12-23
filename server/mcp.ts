import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { McpServer, McpTool } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import { validateBaseUrl } from "./providers.ts";
import { redactSecrets } from "./redact.ts";
import { sanitizeMcpName, type McpBridge, type McpToolExposure } from "./broker.ts";
import { sanitizeMcpAppHtml } from "./connectors.ts";

class McpHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface ServerRow {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  url: string;
  enabled: number;
  status: McpServer["status"];
  last_error: string;
  last_checked: number | null;
  created_at: number;
  updated_at: number;
}

interface ToolRow {
  id: string;
  server_id: string;
  name: string;
  description: string;
  input_schema: string;
  discovered_at: number;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: any;
  error?: { code?: number; message?: string };
}

interface RpcRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TIMEOUT_MS = 15_000;
const MAX_MCP_TOOLS = 200;

function killTree(child: ChildProcess): void {
  if (!child.pid || child.killed) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

function mcpEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "ComSpec", "PATHEXT", "LANG", "TMP", "TEMP"]) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
  }
  return env;
}

function stdioRpc(
  command: string,
  args: string[],
  env: Record<string, string>,
  requests: RpcRequest[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<JsonRpcResponse[]> {
  return new Promise((resolvePromise, reject) => {
    if (!command || command.includes("\u0000")) {
      reject(new Error("MCP stdio command is not valid."));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        env: mcpEnv(env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (err) {
      reject(new Error(`Could not start MCP server: ${(err as Error).message}`));
      return;
    }
    const wanted = new Set(requests.map((r) => String(r.id)));
    const responses = new Map<string, JsonRpcResponse>();
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      killTree(child);
      if (err) reject(err);
      else resolvePromise(requests.map((r) => responses.get(String(r.id)) as JsonRpcResponse));
    };
    const timer = setTimeout(() => finish(new Error(`MCP server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
    const onAbort = () => finish(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort);
    child.on("error", (err) => finish(new Error(`Could not start MCP server: ${err.message}`)));
    child.stderr?.on("data", (buf: Buffer) => {
      stderrBuf = (stderrBuf + buf.toString("utf8")).slice(-2000);
    });
    child.stdout?.on("data", (buf: Buffer) => {
      stdoutBuf += buf.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const text = line.trim();
        if (!text || !text.startsWith("{")) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(text) as JsonRpcResponse;
        } catch {
          continue;
        }
        if (msg.id !== undefined && msg.id !== null && wanted.has(String(msg.id))) {
          responses.set(String(msg.id), msg);
          if (responses.size === wanted.size) finish();
        }
      }
    });
    child.on("close", (code) => {
      if (responses.size < wanted.size) {
        const detail = redactSecrets(stderrBuf).replace(/\s+/g, " ").trim().slice(0, 300);
        finish(new Error(`MCP server stopped before it answered (exit ${code ?? "unknown"})${detail ? `: ${detail}` : "."}`));
      }
    });
    try {
      for (const r of requests) {
        child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, method: r.method, params: r.params ?? {} }) + "\n");
      }
      child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    } catch (err) {
      finish(new Error(`Could not write to MCP server: ${(err as Error).message}`));
    }
  });
}

async function httpRpc(
  url: string,
  headers: Record<string, string>,
  requests: RpcRequest[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<JsonRpcResponse[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal.aborted) ctrl.abort();
  else signal.addEventListener("abort", onAbort);
  const responses: JsonRpcResponse[] = [];
  let sessionId: string | null = null;
  try {
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i];
      const reqHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      };
      if (sessionId) reqHeaders["Mcp-Session-Id"] = sessionId;
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: r.id, method: r.method, params: r.params ?? {} }),
          signal: ctrl.signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        if (ctrl.signal.aborted) throw new Error(`MCP server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
        throw new Error("Could not reach the MCP server. Check the URL and connection.");
      }
      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      if (res.status === 401 || res.status === 403) {
        throw new McpHttpError(res.status, "MCP server needs authentication. Check the URL or headers.");
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`MCP server returned HTTP ${res.status}. ${redactSecrets(text).slice(0, 200)}`.trim());
      }
      // After initialize, send initialized notification (best effort).
      if (r.method === "initialize") {
        try {
          await fetch(url, {
            method: "POST",
            headers: { ...reqHeaders, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) },
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
            signal: ctrl.signal,
          });
        } catch {
          // Some servers reject notifications; ignore.
        }
      }
      const ctype = res.headers.get("content-type") ?? "";
      let msg: JsonRpcResponse | undefined;
      if (ctype.includes("text/event-stream")) {
        const text = await res.text();
        for (const block of text.split(/\r?\n\r?\n/)) {
          const data = block
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .join("\n");
          if (!data) continue;
          try {
            const parsed = JSON.parse(data) as JsonRpcResponse;
            if (parsed.id !== undefined && String(parsed.id) === String(r.id)) msg = parsed;
          } catch {
            // ignore non-JSON events
          }
        }
      } else {
        try {
          msg = (await res.json()) as JsonRpcResponse;
        } catch {
          msg = undefined;
        }
      }
      if (!msg) throw new Error("MCP server returned an empty or invalid response.");
      if (msg.error) throw new Error(`MCP error: ${redactSecrets(String(msg.error.message ?? "request failed")).slice(0, 300)}`);
      responses.push(msg);
      void i;
    }
    return responses;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function extractToolResult(result: any): string {
  if (result === null || result === undefined) return "";
  const content = result.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const c of content) {
      if (!c || typeof c !== "object") continue;
      if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
      else if (c.type === "resource" && typeof c.resource?.text === "string") parts.push(c.resource.text);
      else if (c.type === "resource_link" && typeof c.uri === "string") parts.push(`[resource link: ${c.uri}]`);
      else if (typeof c.type === "string") parts.push(`[${c.type} content]`);
    }
    if (parts.length) return parts.join("\n");
  }
  if (typeof result === "string") return result;
  return JSON.stringify(result).slice(0, 20_000);
}

export class McpService implements McpBridge {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;

  constructor(db: DatabaseSync, store: Store, events: EventHub, vault: Vault) {
    this.db = db;
    this.store = store;
    this.events = events;
    this.vault = vault;
  }

  private raw(id: string): ServerRow {
    const row = this.db.prepare(`SELECT * FROM mcp_servers WHERE id = ?`).get(id) as ServerRow | undefined;
    if (!row) throw new AppError(404, "MCP server not found.");
    return row;
  }

  private toolsOf(serverId: string): McpTool[] {
    const rows = this.db.prepare(`SELECT * FROM mcp_tools WHERE server_id = ? ORDER BY name ASC`).all(serverId) as unknown as ToolRow[];
    return rows.map((r) => {
      let schema: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.input_schema || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) schema = parsed as Record<string, unknown>;
      } catch {
        schema = {};
      }
      return {
        id: r.id,
        serverId: r.server_id,
        name: r.name,
        description: r.description,
        inputSchema: schema,
        discoveredAt: r.discovered_at,
      };
    });
  }

  private view(row: ServerRow): McpServer {
    return {
      id: row.id,
      name: row.name,
      transport: row.transport,
      command: row.command,
      args: this.parseArgs(row.args),
      url: row.url,
      enabled: Boolean(row.enabled),
      status: row.status,
      lastError: row.last_error,
      lastChecked: row.last_checked,
      hasEnv: this.vault.hasSecret(`mcp:${row.id}:env`),
      hasHeaders: this.vault.hasSecret(`mcp:${row.id}:headers`),
      tools: this.toolsOf(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private parseArgs(raw: string): string[] {
    try {
      const parsed = JSON.parse(raw || "[]");
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // ignore
    }
    return [];
  }

  private readSecretMap(key: string): Record<string, string> {
    const raw = this.vault.getSecret(key);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
        return out;
      }
    } catch {
      // ignore corrupt secret
    }
    return {};
  }

  private validateSecretMap(input: unknown, label: string): Record<string, string> {
    if (input === undefined || input === null) return {};
    if (typeof input !== "object" || Array.isArray(input)) throw new AppError(400, `${label} must be an object of names and values.`);
    const entries = Object.entries(input as Record<string, unknown>);
    if (entries.length > 50) throw new AppError(400, `Too many ${label} entries.`);
    const out: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k)) throw new AppError(400, `Invalid ${label} name: ${k}`);
      if (typeof v !== "string") throw new AppError(400, `${label} values must be strings.`);
      if (v.length > 4000) throw new AppError(400, `${label} value is too long.`);
      out[k] = v;
    }
    return out;
  }

  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
  }

  listServers(): McpServer[] {
    const rows = this.db.prepare(`SELECT * FROM mcp_servers ORDER BY created_at ASC`).all() as unknown as ServerRow[];
    return rows.map((r) => this.view(r));
  }

  getServer(id: string): McpServer {
    return this.view(this.raw(id));
  }

  createServer(input: {
    name?: string;
    transport?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    enabled?: boolean;
  }): McpServer {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new AppError(400, "MCP server needs a name.");
    const transport = input.transport === "http" ? "http" : "stdio";
    const command = String(input.command ?? "").trim();
    const args = Array.isArray(input.args) ? input.args.map(String).slice(0, 50) : [];
    if (args.some((a) => a.length > 500 || a.includes("\u0000"))) throw new AppError(400, "MCP arguments are not valid.");
    let url = "";
    if (transport === "stdio") {
      if (!command) throw new AppError(400, "A stdio MCP server needs a command.");
      if (command.length > 500 || command.includes("\u0000")) throw new AppError(400, "MCP command is not valid.");
    } else {
      url = validateBaseUrl(String(input.url ?? ""));
      if (!url) throw new AppError(400, "An HTTP MCP server needs a URL.");
    }
    const env = this.validateSecretMap(input.env, "env");
    const headers = this.validateSecretMap(input.headers, "header");
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO mcp_servers (id, name, transport, command, args, url, enabled, status, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'stopped', '', ?, ?)`,
      )
      .run(id, name, transport, command, JSON.stringify(args), url, input.enabled === false ? 0 : 1, now, now);
    if (Object.keys(env).length) this.vault.setSecret(`mcp:${id}:env`, JSON.stringify(env));
    if (Object.keys(headers).length) this.vault.setSecret(`mcp:${id}:headers`, JSON.stringify(headers));
    this.events.publish("mcp.updated", { serverId: id });
    this.audit("mcp.created", `MCP server “${name}” added.`, { serverId: id, transport });
    return this.getServer(id);
  }

  updateServer(
    id: string,
    patch: {
      name?: string;
      transport?: "stdio" | "http";
      command?: string;
      args?: string[];
      env?: Record<string, string> | null;
      url?: string;
      headers?: Record<string, string> | null;
      enabled?: boolean;
    },
  ): McpServer {
    const row = this.raw(id);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || row.name : row.name;
    const transport = patch.transport === "http" || patch.transport === "stdio" ? patch.transport : row.transport;
    const command = patch.command !== undefined ? String(patch.command).trim() : row.command;
    if (command.length > 500) throw new AppError(400, "MCP command is too long.");
    const args = patch.args !== undefined ? (Array.isArray(patch.args) ? patch.args.map(String).slice(0, 50) : []) : this.parseArgs(row.args);
    if (args.some((a) => a.length > 500 || a.includes("\u0000"))) throw new AppError(400, "MCP arguments are not valid.");
    let url = row.url;
    if (patch.url !== undefined) url = validateBaseUrl(String(patch.url));
    if (transport === "stdio" && !command) throw new AppError(400, "A stdio MCP server needs a command.");
    if (transport === "http" && !url) throw new AppError(400, "An HTTP MCP server needs a URL.");
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
    this.db
      .prepare(
        `UPDATE mcp_servers SET name = ?, transport = ?, command = ?, args = ?, url = ?, enabled = ?, updated_at = ? WHERE id = ?`,
      )
      .run(name, transport, command, JSON.stringify(args), url, enabled, Date.now(), id);
    if (patch.env === null) this.vault.deleteSecret(`mcp:${id}:env`);
    else if (patch.env !== undefined) {
      const env = this.validateSecretMap(patch.env, "env");
      if (Object.keys(env).length) this.vault.setSecret(`mcp:${id}:env`, JSON.stringify(env));
      else this.vault.deleteSecret(`mcp:${id}:env`);
    }
    if (patch.headers === null) this.vault.deleteSecret(`mcp:${id}:headers`);
    else if (patch.headers !== undefined) {
      const headers = this.validateSecretMap(patch.headers, "header");
      if (Object.keys(headers).length) this.vault.setSecret(`mcp:${id}:headers`, JSON.stringify(headers));
      else this.vault.deleteSecret(`mcp:${id}:headers`);
    }
    this.events.publish("mcp.updated", { serverId: id });
    this.audit("mcp.updated", `MCP server “${name}” updated.`, { serverId: id });
    return this.getServer(id);
  }

  deleteServer(id: string): void {
    const row = this.raw(id);
    this.db.prepare(`DELETE FROM mcp_tools WHERE server_id = ?`).run(id);
    this.db.prepare(`DELETE FROM mcp_apps WHERE server_id = ?`).run(id);
    this.db.prepare(`DELETE FROM mcp_servers WHERE id = ?`).run(id);
    this.db.prepare(`DELETE FROM bot_tool_permissions WHERE tool_name LIKE ?`).run(`mcp:${id}:%`);
    this.vault.deleteSecret(`mcp:${id}:env`);
    this.vault.deleteSecret(`mcp:${id}:headers`);
    this.events.publish("mcp.updated", { serverId: id, deleted: true });
    this.audit("mcp.deleted", `MCP server “${row.name}” removed.`, { serverId: id });
  }

  private async request(id: string, requests: RpcRequest[], signal: AbortSignal): Promise<JsonRpcResponse[]> {
    const row = this.raw(id);
    if (row.transport === "http") {
      const headers = this.readSecretMap(`mcp:${id}:headers`);
      return httpRpc(row.url, headers, requests, MCP_TIMEOUT_MS, signal);
    }
    const env = this.readSecretMap(`mcp:${id}:env`);
    return stdioRpc(row.command, this.parseArgs(row.args), env, requests, MCP_TIMEOUT_MS, signal);
  }

  private initRequests(extra: RpcRequest[]): RpcRequest[] {
    return [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "opencrew", version: "0.3.0" } },
      },
      ...extra,
    ];
  }

  async testServer(id: string): Promise<McpServer> {
    const row = this.raw(id);
    const now = Date.now();
    this.db.prepare(`UPDATE mcp_servers SET status = 'starting', last_error = '', updated_at = ? WHERE id = ?`).run(now, id);
    this.events.publish("mcp.updated", { serverId: id });
    const ac = new AbortController();
    try {
      const responses = await this.request(id, this.initRequests([{ id: 2, method: "tools/list", params: {} }]), ac.signal);
      const init = responses[0];
      if (init?.error) throw new Error(`MCP initialize failed: ${init.error.message ?? "error"}`);
      const listResp = responses[1];
      if (!listResp) throw new Error("MCP server did not return a tool list.");
      if (listResp.error) throw new Error(`MCP tools/list failed: ${listResp.error.message ?? "error"}`);
      const toolsRaw = Array.isArray(listResp.result?.tools) ? listResp.result.tools : [];
      const tools = toolsRaw.slice(0, MAX_MCP_TOOLS);
      const checked = Date.now();
      this.db.prepare(`DELETE FROM mcp_tools WHERE server_id = ?`).run(id);
      for (const t of tools) {
        if (!t || typeof t.name !== "string" || !t.name.trim()) continue;
        const schema = t.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : { type: "object", properties: {} };
        this.db
          .prepare(`INSERT INTO mcp_tools (id, server_id, name, description, input_schema, discovered_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(
            randomUUID(),
            id,
            t.name.trim().slice(0, 100),
            typeof t.description === "string" ? t.description.slice(0, 2000) : "",
            JSON.stringify(schema),
            checked,
          );
      }
      try {
        await this.discoverApps(id, ac.signal);
      } catch {
        // App resources are optional; a server without resource support stays healthy.
      }
      this.db
        .prepare(`UPDATE mcp_servers SET status = 'healthy', last_error = '', last_checked = ?, updated_at = ? WHERE id = ?`)
        .run(checked, checked, id);
      this.events.publish("mcp.updated", { serverId: id });
      return this.getServer(id);
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : "MCP test failed.").slice(0, 400);
      const status: McpServer["status"] = err instanceof McpHttpError && (err.status === 401 || err.status === 403) ? "auth_needed" : "failing";
      const checked = Date.now();
      this.db
        .prepare(`UPDATE mcp_servers SET status = ?, last_error = ?, last_checked = ?, updated_at = ? WHERE id = ?`)
        .run(status, message, checked, checked, id);
      this.events.publish("mcp.updated", { serverId: id });
      return this.getServer(id);
    }
  }

  /** Discover MCP app UI resources (text/html) and store strictly sanitized HTML cards. */
  private async discoverApps(id: string, signal: AbortSignal): Promise<void> {
    this.db.prepare(`DELETE FROM mcp_apps WHERE server_id = ?`).run(id);
    let listResp: JsonRpcResponse | undefined;
    try {
      const responses = await this.request(id, this.initRequests([{ id: 3, method: "resources/list", params: {} }]), signal);
      listResp = responses[1];
    } catch {
      return;
    }
    if (!listResp || listResp.error) return;
    const resources = Array.isArray(listResp.result?.resources) ? listResp.result.resources : [];
    const htmlResources = resources
      .filter((r: any) => r && typeof r.uri === "string" && /text\/html/i.test(String(r.mimeType ?? r.mime_type ?? "")))
      .slice(0, 5);
    if (!htmlResources.length) return;
    const readReqs: RpcRequest[] = htmlResources.map((r: any, i: number) => ({ id: 10 + i, method: "resources/read", params: { uri: r.uri } }));
    let readResponses: JsonRpcResponse[];
    try {
      readResponses = await this.request(id, this.initRequests(readReqs), signal);
    } catch {
      return;
    }
    const now = Date.now();
    for (let i = 0; i < htmlResources.length; i++) {
      const res = readResponses[i + 1];
      const meta = htmlResources[i] as any;
      if (!res || res.error) continue;
      const contents = Array.isArray(res.result?.contents) ? res.result.contents : [];
      const htmlRaw = contents
        .filter((c: any) => c && typeof c.text === "string" && (!c.mimeType || /text\/html/i.test(String(c.mimeType))))
        .map((c: any) => c.text)
        .join("\n");
      const html = sanitizeMcpAppHtml(htmlRaw);
      if (!html.trim()) continue;
      this.db
        .prepare(`INSERT INTO mcp_apps (id, server_id, uri, name, description, mime_type, html, discovered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          randomUUID(),
          id,
          String(meta.uri).slice(0, 500),
          String(meta.name ?? meta.title ?? meta.uri).slice(0, 120),
          String(meta.description ?? "").slice(0, 1000),
          String(meta.mimeType ?? "text/html").slice(0, 100),
          html,
          now,
        );
    }
  }

  async restartServer(id: string): Promise<McpServer> {
    this.raw(id);
    this.db.prepare(`UPDATE mcp_servers SET status = 'stopped', last_error = '' WHERE id = ?`).run(id);
    return this.testServer(id);
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const row = this.raw(serverId);
    if (!row.enabled) throw new Error("This MCP server is disabled.");
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener("abort", onAbort);
    try {
      const responses = await this.request(
        serverId,
        this.initRequests([{ id: 2, method: "tools/call", params: { name: toolName, arguments: args ?? {} } }]),
        ac.signal,
      );
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const init = responses[0];
      if (init?.error) throw new Error(`MCP initialize failed: ${init.error.message ?? "error"}`);
      const call = responses[1];
      if (!call) throw new Error("MCP server did not answer the tool call.");
      if (call.error) throw new Error(`MCP error: ${call.error.message ?? "tool call failed"}`);
      const result = call.result;
      const text = extractToolResult(result);
      if (result?.isError) throw new Error(text || "MCP tool reported an error.");
      return text || "(no output)";
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Enabled MCP tools with unique model-facing names. */
  listEnabledTools(): McpToolExposure[] {
    const servers = this.db.prepare(`SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY created_at ASC`).all() as unknown as ServerRow[];
    const used = new Set<string>();
    const out: McpToolExposure[] = [];
    for (const s of servers) {
      for (const t of this.toolsOf(s.id)) {
        let exposed = sanitizeMcpName(s.name, t.name);
        if (used.has(exposed)) exposed = `${exposed.slice(0, 54)}_${s.id.slice(0, 6)}`;
        used.add(exposed);
        out.push({
          serverId: s.id,
          serverName: s.name,
          toolId: t.id,
          toolName: t.name,
          exposedName: exposed,
          permissionKey: `mcp:${s.id}:${t.name}`,
          description: t.description || `MCP tool ${t.name} from ${s.name}. Needs approval.`,
          inputSchema: t.inputSchema,
        });
      }
    }
    return out;
  }

  private exposureMap(): Map<string, McpToolExposure> {
    const map = new Map<string, McpToolExposure>();
    for (const ex of this.listEnabledTools()) map.set(ex.exposedName, ex);
    return map;
  }

  getExposureByExposedName(name: string): McpToolExposure | null {
    return this.exposureMap().get(name) ?? null;
  }

  async callToolByExposure(exposedName: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const ex = this.exposureMap().get(exposedName);
    if (!ex) throw new Error(`Unknown or disabled MCP tool: ${exposedName}`);
    return this.callTool(ex.serverId, ex.toolName, args, signal);
  }
}
