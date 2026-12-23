import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BitwardenConnection, VaultItem } from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import { AppError, type Store } from "./store.ts";
import type { Vault } from "./vault.ts";
import { redactSecrets } from "./redact.ts";

type Row = Record<string, any>;

const SCOPES = ["workspace", "bot", "department", "project"] as const;
const BW_CACHE_TTL_MS = 5 * 60_000;
const BW_MAX_BYTES = 2 * 1024 * 1024;

interface BwItem {
  id: string;
  key: string;
  name: string;
  value: string;
  updatedAt?: string | null;
}

interface BwCacheEntry {
  items: Map<string, BwItem>;
  fetchedAt: number;
  expiresAt: number;
}

function runCli(bin: string, args: string[], env: Record<string, string>, timeoutMs = 20_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
          USERPROFILE: process.env.USERPROFILE ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
          ...env,
        },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({ code: -1, stdout: "", stderr: err instanceof Error ? err.message : "Could not start Bitwarden CLI." });
      return;
    }
    let out = "";
    let errOut = "";
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout: out, stderr: errOut });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(-2);
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      if (out.length < BW_MAX_BYTES) out += String(d);
    });
    child.stderr.on("data", (d) => {
      if (errOut.length < 16_000) errOut += String(d);
    });
    child.on("error", (e) => {
      errOut += e.message;
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
  });
}

export class VaultCenterService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  audit: (type: string, summary: string, data: Record<string, unknown>) => void;
  private externalResolver: ((ref: string) => Promise<string | null>) | null = null;

  constructor(deps: { db: DatabaseSync; store: Store; events: EventHub; vault: Vault; audit?: (type: string, summary: string, data: Record<string, unknown>) => void }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.vault = deps.vault;
    this.audit = deps.audit ?? (() => undefined);
  }

  setExternalResolver(fn: (ref: string) => Promise<string | null>): void {
    this.externalResolver = fn;
  }

  private itemFromRow(r: Row): VaultItem {
    const meta = this.vault.secretMeta(r.ref);
    return {
      id: r.id,
      name: r.name,
      description: r.description ?? "",
      scope: r.scope,
      scopeId: r.scope_id ?? null,
      ref: r.ref,
      provider: r.provider ?? "internal",
      externalId: r.external_id ?? null,
      last4: meta.last4,
      configured: meta.configured,
      lastAccessedAt: r.last_accessed_at ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private raw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM vault_items WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Vault item not found.");
    return row;
  }

  private validateScope(scope: string, scopeId: string | null): { scope: VaultItem["scope"]; scopeId: string | null } {
    if (!SCOPES.includes(scope as any)) throw new AppError(400, "Scope must be workspace, bot, department or project.");
    if (scope === "workspace") return { scope: "workspace", scopeId: null };
    const id = String(scopeId ?? "").trim();
    if (!id) throw new AppError(400, `A ${scope}-scoped secret needs a scopeId.`);
    if (scope === "bot") {
      this.store.getBot(id);
    } else if (scope === "department") {
      const row = this.db.prepare(`SELECT 1 AS x FROM departments WHERE id = ?`).get(id);
      if (!row) throw new AppError(404, "Department not found.");
    } else if (scope === "project") {
      const row = this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ?`).get(id);
      if (!row) throw new AppError(404, "Project not found.");
    }
    return { scope: scope as VaultItem["scope"], scopeId: id };
  }

  list(filters: { scope?: string; scopeId?: string } = {}): VaultItem[] {
    let rows = this.db.prepare(`SELECT * FROM vault_items ORDER BY updated_at DESC`).all() as Row[];
    if (filters.scope) rows = rows.filter((r) => r.scope === filters.scope);
    if (filters.scopeId) rows = rows.filter((r) => r.scope_id === filters.scopeId);
    return rows.map((r) => this.itemFromRow(r));
  }

  get(id: string): VaultItem {
    return this.itemFromRow(this.raw(id));
  }

  create(input: { name?: string; description?: string; scope?: string; scopeId?: string | null; value?: string; provider?: string; externalId?: string | null }): VaultItem {
    const name = String(input.name ?? "").trim().slice(0, 100);
    if (!name) throw new AppError(400, "A vault item needs a name.");
    if (typeof input.value !== "string" || input.value.length === 0) throw new AppError(400, "A secret value is required.");
    if (input.value.length > 16_000) throw new AppError(400, "The secret value is too long.");
    const { scope, scopeId } = this.validateScope(String(input.scope ?? "workspace"), input.scopeId ?? null);
    const id = randomUUID();
    const ref = `vault:${id}`;
    const now = Date.now();
    this.vault.setSecret(ref, input.value);
    this.db
      .prepare(
        `INSERT INTO vault_items (id, name, description, scope, scope_id, ref, provider, external_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, String(input.description ?? "").slice(0, 1000), scope, scopeId, ref, input.provider ?? "internal", input.externalId ?? null, now, now);
    this.audit("vault.item_created", `Vault item “${name}” created (${scope}).`, { itemId: id, scope, scopeId });
    this.events.publish("knowledge.updated", { area: "vault", action: "created", itemId: id });
    return this.get(id);
  }

  update(id: string, patch: { name?: string; description?: string; scope?: string; scopeId?: string | null }): VaultItem {
    const row = this.raw(id);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 100) : row.name;
    if (!name) throw new AppError(400, "A vault item needs a name.");
    const { scope, scopeId } = patch.scope !== undefined || patch.scopeId !== undefined
      ? this.validateScope(String(patch.scope ?? row.scope), patch.scopeId !== undefined ? patch.scopeId : row.scope_id)
      : { scope: row.scope as VaultItem["scope"], scopeId: row.scope_id ?? null };
    const now = Date.now();
    this.db
      .prepare(`UPDATE vault_items SET name = ?, description = ?, scope = ?, scope_id = ?, updated_at = ? WHERE id = ?`)
      .run(name, patch.description !== undefined ? String(patch.description).slice(0, 1000) : row.description, scope, scopeId, now, id);
    this.audit("vault.item_updated", `Vault item “${name}” updated.`, { itemId: id, scope });
    this.events.publish("knowledge.updated", { area: "vault", action: "updated", itemId: id });
    return this.get(id);
  }

  rotate(id: string, value: unknown): VaultItem {
    const row = this.raw(id);
    if (typeof value !== "string" || !value) throw new AppError(400, "A new secret value is required.");
    if (value.length > 16_000) throw new AppError(400, "The secret value is too long.");
    this.vault.setSecret(row.ref, value);
    this.db.prepare(`UPDATE vault_items SET updated_at = ? WHERE id = ?`).run(Date.now(), id);
    this.audit("vault.item_rotated", `Vault item “${row.name}” value rotated.`, { itemId: id });
    this.events.publish("knowledge.updated", { area: "vault", action: "rotated", itemId: id });
    return this.get(id);
  }

  delete(id: string): { ok: true } {
    const row = this.raw(id);
    this.vault.deleteSecret(row.ref);
    this.db.prepare(`DELETE FROM vault_items WHERE id = ?`).run(id);
    this.audit("vault.item_deleted", `Vault item “${row.name}” deleted.`, { itemId: id });
    this.events.publish("knowledge.updated", { area: "vault", action: "deleted", itemId: id });
    return { ok: true };
  }

  /** Server-side access check without returning the value. */
  test(id: string): { ok: boolean; configured: boolean; last4: string | null; message: string } {
    const row = this.raw(id);
    try {
      const value = this.vault.getSecret(row.ref);
      if (!value) return { ok: false, configured: false, last4: null, message: "The secret value is missing. Set the value again." };
      this.db.prepare(`UPDATE vault_items SET last_accessed_at = ? WHERE id = ?`).run(Date.now(), id);
      this.audit("vault.item_tested", `Vault item “${row.name}” access checked.`, { itemId: id });
      return { ok: true, configured: true, last4: this.vault.secretMeta(row.ref).last4, message: "The secret is stored and can be read on the server." };
    } catch (err) {
      return { ok: false, configured: false, last4: null, message: redactSecrets(err instanceof Error ? err.message : "Could not decrypt the secret.") };
    }
  }

  private botCanUse(botId: string, row: Row): boolean {
    if (row.scope === "workspace") return true;
    if (row.scope === "bot") return row.scope_id === botId;
    if (row.scope === "department") {
      const m = this.db.prepare(`SELECT 1 AS x FROM department_members WHERE department_id = ? AND bot_id = ?`).get(row.scope_id, botId);
      if (m) return true;
      const lead = this.db.prepare(`SELECT 1 AS x FROM departments WHERE id = ? AND lead_bot_id = ?`).get(row.scope_id, botId);
      return Boolean(lead);
    }
    if (row.scope === "project") {
      const member = this.db.prepare(`SELECT 1 AS x FROM project_members WHERE project_id = ? AND subject_type = 'bot' AND subject_id = ?`).get(row.scope_id, botId);
      if (member) return true;
      const owner = this.db.prepare(`SELECT 1 AS x FROM projects WHERE id = ? AND owner_bot_id = ?`).get(row.scope_id, botId);
      return Boolean(owner);
    }
    return false;
  }

  /** Resolve a vault item for a bot. Enforces scope ACL and audits access without values. */
  resolveForBot(botId: string, idOrNameOrRef: string): { ref: string; value: string } {
    const key = String(idOrNameOrRef ?? "").trim();
    if (!key) throw new AppError(400, "A vault item id, name or reference is required.");
    let row = this.db.prepare(`SELECT * FROM vault_items WHERE id = ? OR ref = ?`).get(key, key) as Row | undefined;
    if (!row) row = this.db.prepare(`SELECT * FROM vault_items WHERE name = ? ORDER BY updated_at DESC LIMIT 1`).get(key) as Row | undefined;
    if (!row) throw new AppError(404, "Vault item not found.");
    if (!this.botCanUse(botId, row)) {
      this.audit("vault.access_denied", `Vault access denied for item “${row.name}”.`, { itemId: row.id, botId });
      throw new AppError(403, "This bot cannot use that vault item. Check the secret scope.");
    }
    const value = this.vault.getSecret(row.ref);
    if (value === null) throw new AppError(409, "The vault item has no stored value.");
    this.db.prepare(`UPDATE vault_items SET last_accessed_at = ? WHERE id = ?`).run(Date.now(), row.id);
    this.audit("vault.accessed", `Vault item “${row.name}” used by a bot.`, { itemId: row.id, botId, ref: row.ref });
    return { ref: row.ref, value };
  }

  /** Server-side resolution for owner-configured connectors and flows. Never send the result to a browser. */
  async resolveRef(refOrId: string): Promise<string | null> {
    const key = String(refOrId ?? "").trim();
    if (!key) return null;
    if (key.startsWith("bitwarden:")) {
      if (this.externalResolver) {
        const value = await this.externalResolver(key);
        if (value !== null) return value;
      }
      throw new AppError(400, "Bitwarden secret references must be mapped to a vault item first.");
    }
    const row = this.db.prepare(`SELECT * FROM vault_items WHERE ref = ? OR id = ?`).get(key, key) as Row | undefined;
    if (!row) throw new AppError(404, "Vault item not found.");
    const value = this.vault.getSecret(row.ref);
    if (value === null) throw new AppError(409, "The vault item has no stored value.");
    this.db.prepare(`UPDATE vault_items SET last_accessed_at = ? WHERE id = ?`).run(Date.now(), row.id);
    this.audit("vault.referenced", `Vault item “${row.name}” used as a server-side reference.`, { itemId: row.id, ref: row.ref });
    return value;
  }

  // ── Bitwarden connections ────────────────────────────────────
  private bwConnFromRow(r: Row): BitwardenConnection {
    const mode = r.mode === "cli" ? "cli" : "secrets_manager";
    const configured = mode === "cli"
      ? Boolean(r.email && (this.vault.hasSecret(`bitwarden:${r.id}:password`) || this.vault.hasSecret(`bitwarden:${r.id}:client_secret`)))
      : this.vault.hasSecret(`bitwarden:${r.id}:token`);
    return {
      id: r.id,
      name: r.name,
      mode,
      serverUrl: r.server_url ?? "",
      email: r.email ?? "",
      organizationId: r.organization_id ?? "",
      status: r.status,
      lastError: r.last_error ?? "",
      lastChecked: r.last_checked ?? null,
      configured,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private rawBw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM bitwarden_connections WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Bitwarden connection not found.");
    return row;
  }

  listBitwarden(): BitwardenConnection[] {
    return (this.db.prepare(`SELECT * FROM bitwarden_connections ORDER BY created_at ASC`).all() as Row[]).map((r) => this.bwConnFromRow(r));
  }

  getBitwarden(id: string): BitwardenConnection {
    return this.bwConnFromRow(this.rawBw(id));
  }

  private validateServerUrl(raw: string): string {
    const value = String(raw ?? "").trim().replace(/\/+$/, "");
    if (!value) return "";
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      throw new AppError(400, "Bitwarden server URL is not a valid URL.");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new AppError(400, "Bitwarden server URL must use http or https.");
    if (u.username || u.password) throw new AppError(400, "Do not put credentials in the Bitwarden server URL.");
    return u.toString().replace(/\/+$/, "");
  }

  connectBitwarden(input: {
    name?: string;
    mode?: string;
    serverUrl?: string;
    email?: string;
    organizationId?: string;
    token?: string;
    password?: string;
    clientId?: string;
    clientSecret?: string;
  }): BitwardenConnection {
    const name = String(input.name ?? "").trim().slice(0, 80) || "Bitwarden";
    const mode = input.mode === "cli" ? "cli" : "secrets_manager";
    const serverUrl = this.validateServerUrl(String(input.serverUrl ?? ""));
    const email = String(input.email ?? "").trim().slice(0, 200);
    const organizationId = String(input.organizationId ?? "").trim().slice(0, 100);
    const id = randomUUID();
    const now = Date.now();
    if (mode === "secrets_manager") {
      if (typeof input.token !== "string" || !input.token.trim()) throw new AppError(400, "A Bitwarden Secrets Manager access token is required.");
      this.vault.setSecret(`bitwarden:${id}:token`, input.token.trim());
    } else {
      if (!email) throw new AppError(400, "For the Bitwarden CLI mode, add the account email.");
      if (typeof input.password === "string" && input.password) this.vault.setSecret(`bitwarden:${id}:password`, input.password);
      if (typeof input.clientSecret === "string" && input.clientSecret) {
        this.vault.setSecret(`bitwarden:${id}:client_secret`, input.clientSecret);
        if (input.clientId) this.vault.setSecret(`bitwarden:${id}:client_id`, String(input.clientId).trim());
      }
      if (!this.vault.hasSecret(`bitwarden:${id}:password`) && !this.vault.hasSecret(`bitwarden:${id}:client_secret`)) {
        throw new AppError(400, "For the Bitwarden CLI mode, add a master password or an API key client secret.");
      }
    }
    this.db
      .prepare(
        `INSERT INTO bitwarden_connections (id, name, mode, server_url, email, organization_id, status, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unconfigured', '', ?, ?)`,
      )
      .run(id, name, mode, serverUrl, email, organizationId, now, now);
    this.audit("bitwarden.connected", `Bitwarden connection “${name}” saved (${mode}).`, { connectionId: id, mode });
    this.events.publish("knowledge.updated", { area: "vault", action: "bitwarden_connected", connectionId: id });
    return this.getBitwarden(id);
  }

  deleteBitwarden(id: string): { ok: true } {
    const row = this.rawBw(id);
    for (const suffix of ["token", "password", "client_secret", "client_id"]) this.vault.deleteSecret(`bitwarden:${id}:${suffix}`);
    this.db.prepare(`DELETE FROM bitwarden_connections WHERE id = ?`).run(id);
    this.bwCache.delete(id);
    this.audit("bitwarden.deleted", `Bitwarden connection “${row.name}” removed.`, { connectionId: id });
    this.events.publish("knowledge.updated", { area: "vault", action: "bitwarden_deleted", connectionId: id });
    return { ok: true };
  }

  private bwApiBase(row: Row): string {
    if (row.server_url) return String(row.server_url).replace(/\/+$/, "");
    return "https://api.bitwarden.com";
  }

  private async bwHttp(row: Row, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<any> {
    const token = this.vault.getSecret(`bitwarden:${row.id}:token`);
    if (!token) throw new AppError(400, "This Bitwarden connection has no stored access token.");
    let res: Response;
    try {
      res = await fetch(`${this.bwApiBase(row)}${path}`, {
        method: init.method ?? "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(init.headers ?? {}) },
        body: init.body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new Error(`Could not reach the Bitwarden server: ${err instanceof Error ? err.message : "network error"}`);
    }
    const text = await res.text();
    if (text.length > BW_MAX_BYTES) throw new Error("The Bitwarden response was too large.");
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const status = res.status === 401 || res.status === 403 ? "auth_needed" : "failing";
      const e = new Error(`Bitwarden returned HTTP ${res.status}${data?.message ? `: ${String(data.message).slice(0, 200)}` : ""}`) as Error & { bwStatus?: string };
      e.bwStatus = status;
      throw e;
    }
    return data;
  }

  private async bwSmList(row: Row): Promise<{ items: BwItem[]; partial: boolean }> {
    const items: BwItem[] = [];
    let continuationToken: string | null = null;
    let pages = 0;
    let partial = false;
    do {
      const params = new URLSearchParams();
      if (row.organization_id) params.set("organizationId", row.organization_id);
      params.set("limit", "100");
      if (continuationToken) params.set("continuationToken", continuationToken);
      const data = await this.bwHttp(row, `/secrets?${params.toString()}`);
      const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      for (const s of arr) {
        if (!s || typeof s !== "object" || typeof s.id !== "string") continue;
        items.push({
          id: s.id,
          key: String(s.key ?? s.name ?? s.id).slice(0, 200),
          name: String(s.key ?? s.name ?? s.id).slice(0, 200),
          value: typeof s.value === "string" ? s.value : "",
          updatedAt: s.revisionDate ?? null,
        });
      }
      continuationToken = data?.continuationToken ? String(data.continuationToken) : null;
      pages++;
      if (pages >= 3) {
        partial = Boolean(continuationToken);
        break;
      }
    } while (continuationToken);
    return { items, partial };
  }

  private bwSessions = new Map<string, string>();

  private async bwCliSession(row: Row): Promise<{ bin: string; session: string }> {
    if (!row.email) throw new Error("The Bitwarden CLI connection has no account email.");
    const bin = (this.store.getSetting("bitwarden.bin") || "bw").trim() || "bw";
    const ver = await runCli(bin, ["--version"], {});
    if (ver.code !== 0) {
      throw new Error(`Bitwarden CLI “${bin}” is not available. Install the bw CLI or set bitwarden.bin in settings.`);
    }
    const env: Record<string, string> = {};
    const password = this.vault.getSecret(`bitwarden:${row.id}:password`);
    const clientId = this.vault.getSecret(`bitwarden:${row.id}:client_id`);
    const clientSecret = this.vault.getSecret(`bitwarden:${row.id}:client_secret`);
    if (password) env.BW_PASSWORD = password;
    if (clientId) env.BW_CLIENTID = clientId;
    if (clientSecret) env.BW_CLIENTSECRET = clientSecret;
    const statusRes = await runCli(bin, ["status"], env);
    if (statusRes.code !== 0) throw new Error(`Bitwarden CLI status failed: ${redactSecrets(statusRes.stderr || statusRes.stdout).slice(0, 300)}`);
    let status = "unknown";
    try {
      status = String(JSON.parse(statusRes.stdout || "{}").status ?? "unknown");
    } catch {
      status = "unknown";
    }
    let session = this.bwSessions.get(row.id) ?? "";
    if (status === "unlocked" && session) return { bin, session };
    if (status === "unauthenticated") {
      const args = clientSecret ? ["login", "--apikey", "--raw"] : ["login", row.email, "--passwordenv", "BW_PASSWORD", "--raw"];
      const login = await runCli(bin, args, env);
      if (login.code !== 0) throw new Error(`Bitwarden CLI login failed: ${redactSecrets(login.stderr || login.stdout).slice(0, 300)}`);
    }
    if (status === "unlocked") {
      // Already unlocked outside this server, but no session is cached. Unlock again to get a raw session.
    }
    const unlockArgs = password ? ["unlock", "--raw", "--passwordenv", "BW_PASSWORD"] : ["unlock", "--raw"];
    const unlock = await runCli(bin, unlockArgs, env);
    if (unlock.code !== 0) throw new Error(`Bitwarden CLI unlock failed: ${redactSecrets(unlock.stderr || unlock.stdout).slice(0, 300)}`);
    session = unlock.stdout.trim().split(/\r?\n/).pop() ?? "";
    if (!session) throw new Error("Bitwarden CLI did not return a session key.");
    this.bwSessions.set(row.id, session);
    return { bin, session };
  }

  private async bwCliList(row: Row): Promise<{ items: BwItem[]; partial: boolean }> {
    const { bin, session } = await this.bwCliSession(row);
    const res = await runCli(bin, ["list", "items", "--session", session], {});
    if (res.code !== 0) throw new Error(`Bitwarden CLI list failed: ${redactSecrets(res.stderr || res.stdout).slice(0, 300)}`);
    let arr: any[];
    try {
      arr = JSON.parse(res.stdout || "[]");
    } catch {
      throw new Error("Bitwarden CLI did not return valid JSON for items.");
    }
    if (!Array.isArray(arr)) throw new Error("Bitwarden CLI returned an unexpected item list.");
    const partial = arr.length > 500;
    const items: BwItem[] = arr.slice(0, 500).map((it: any) => {
      const field = Array.isArray(it.fields) ? it.fields.find((f: any) => typeof f?.value === "string" && f.value) : null;
      const value = it.login && typeof it.login.password === "string" && it.login.password
        ? it.login.password
        : field
          ? String(field.value)
          : typeof it.notes === "string"
            ? it.notes
            : "";
      return {
        id: String(it.id ?? ""),
        key: String(it.name ?? it.id ?? "").slice(0, 200),
        name: String(it.name ?? it.id ?? "").slice(0, 200),
        value,
        updatedAt: it.revisionDate ?? null,
      };
    }).filter((it) => it.id);
    return { items, partial };
  }

  private bwCache = new Map<string, BwCacheEntry>();

  private async fetchBwItems(row: Row, force = false): Promise<{ items: BwItem[]; partial: boolean; cached: boolean }> {
    const cached = this.bwCache.get(row.id);
    if (!force && cached && cached.expiresAt > Date.now()) {
      return { items: [...cached.items.values()], partial: false, cached: true };
    }
    const result = row.mode === "cli" ? await this.bwCliList(row) : await this.bwSmList(row);
    const map = new Map<string, BwItem>();
    for (const it of result.items) map.set(it.id, it);
    this.bwCache.set(row.id, { items: map, fetchedAt: Date.now(), expiresAt: Date.now() + BW_CACHE_TTL_MS });
    return { items: result.items, partial: result.partial, cached: false };
  }

  async testBitwarden(id: string): Promise<BitwardenConnection> {
    const row = this.rawBw(id);
    try {
      const out = await this.fetchBwItems(row, true);
      const now = Date.now();
      this.db
        .prepare(`UPDATE bitwarden_connections SET status = 'healthy', last_error = '', last_checked = ?, updated_at = ? WHERE id = ?`)
        .run(now, now, id);
      this.audit("bitwarden.tested", `Bitwarden connection “${row.name}” is healthy.`, { connectionId: id, items: out.items.length });
    } catch (err) {
      const e = err as Error & { bwStatus?: string };
      const message = redactSecrets(e.message || "Bitwarden connection test failed.").slice(0, 400);
      const status = e.bwStatus === "auth_needed" ? "auth_needed" : /not available|ENOENT/i.test(message) ? "cli_missing" : "failing";
      const now = Date.now();
      this.db
        .prepare(`UPDATE bitwarden_connections SET status = ?, last_error = ?, last_checked = ?, updated_at = ? WHERE id = ?`)
        .run(status, message, now, now, id);
      this.audit("bitwarden.test_failed", `Bitwarden connection “${row.name}” test failed.`, { connectionId: id, status });
    }
    this.events.publish("knowledge.updated", { area: "vault", action: "bitwarden_tested", connectionId: id });
    return this.getBitwarden(id);
  }

  async listBitwardenItems(connectionId: string, opts: { refresh?: boolean; q?: string } = {}): Promise<{ items: { id: string; key: string; name: string; updatedAt: string | null; mapped: boolean }[]; partial: boolean; cached: boolean; connection: BitwardenConnection }> {
    const row = this.rawBw(connectionId);
    if (!this.bwConnFromRow(row).configured) throw new AppError(400, "This Bitwarden connection is not configured yet.");
    let out;
    try {
      out = await this.fetchBwItems(row, Boolean(opts.refresh));
    } catch (err) {
      const e = err as Error & { bwStatus?: string };
      const message = redactSecrets(e.message || "Could not list Bitwarden items.").slice(0, 400);
      this.db
        .prepare(`UPDATE bitwarden_connections SET status = ?, last_error = ?, last_checked = ?, updated_at = ? WHERE id = ?`)
        .run(e.bwStatus === "auth_needed" ? "auth_needed" : "failing", message, Date.now(), Date.now(), connectionId);
      throw new AppError(502, message);
    }
    const q = String(opts.q ?? "").trim().toLowerCase();
    const mappedRows = this.db.prepare(`SELECT external_id FROM vault_items WHERE provider = 'bitwarden'`).all() as { external_id: string | null }[];
    const mapped = new Set(mappedRows.map((r) => r.external_id ?? ""));
    const items = out.items
      .filter((it) => !q || `${it.key} ${it.name}`.toLowerCase().includes(q))
      .slice(0, 300)
      .map((it) => ({ id: it.id, key: it.key, name: it.name, updatedAt: it.updatedAt ?? null, mapped: mapped.has(`${connectionId}:${it.id}`) }));
    return { items, partial: out.partial, cached: out.cached, connection: this.getBitwarden(connectionId) };
  }

  async mapBitwardenItem(connectionId: string, itemId: string, input: { name?: string; description?: string; scope?: string; scopeId?: string | null } = {}): Promise<VaultItem> {
    const row = this.rawBw(connectionId);
    if (!this.bwConnFromRow(row).configured) throw new AppError(400, "This Bitwarden connection is not configured yet.");
    let out;
    try {
      out = await this.fetchBwItems(row, false);
    } catch (err) {
      throw new AppError(502, redactSecrets(err instanceof Error ? err.message : "Could not read Bitwarden items.").slice(0, 400));
    }
    const item = out.items.find((it) => it.id === itemId);
    if (!item) throw new AppError(404, "Bitwarden item not found in this connection.");
    if (!item.value) throw new AppError(400, "This Bitwarden item has no password or secret value to map.");
    const existing = this.db.prepare(`SELECT * FROM vault_items WHERE provider = 'bitwarden' AND external_id = ?`).get(`${connectionId}:${itemId}`) as Row | undefined;
    if (existing) {
      this.vault.setSecret(existing.ref, item.value);
      this.db.prepare(`UPDATE vault_items SET updated_at = ? WHERE id = ?`).run(Date.now(), existing.id);
      this.audit("bitwarden.item_remapped", `Bitwarden item “${item.name}” re-synced to a vault item.`, { connectionId, itemId, vaultItemId: existing.id });
      this.events.publish("knowledge.updated", { area: "vault", action: "updated", itemId: existing.id });
      return this.get(existing.id);
    }
    const created = this.create({
      name: input.name || item.name || item.key,
      description: input.description ?? "Mapped from Bitwarden",
      scope: input.scope ?? "workspace",
      scopeId: input.scopeId ?? null,
      value: item.value,
      provider: "bitwarden",
      externalId: `${connectionId}:${itemId}`,
    });
    this.audit("bitwarden.item_mapped", `Bitwarden item “${item.name}” mapped to a vault item.`, { connectionId, itemId, vaultItemId: created.id });
    return created;
  }

  /** Live value lookup for bitwarden:<connectionId>:<itemId> refs (owner-configured connectors only). */
  async resolveBitwardenRef(ref: string): Promise<string | null> {
    const m = /^bitwarden:([^:]+):(.+)$/.exec(ref);
    if (!m) return null;
    const row = this.rawBw(m[1]);
    const out = await this.fetchBwItems(row, false);
    const item = out.items.find((it) => it.id === m[2]);
    if (!item) throw new AppError(404, "Bitwarden item not found.");
    return item.value;
  }
}
