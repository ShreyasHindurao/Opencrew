import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConnectorAction, ConnectorView } from "../shared/types.ts";
import type { EventHub } from "./events.ts";
import { AppError, type Store } from "./store.ts";
import type { Vault } from "./vault.ts";
import type { VaultCenterService } from "./secretsCenter.ts";
import { redactSecrets } from "./redact.ts";

type Row = Record<string, any>;

const AUTH_TYPES = ["none", "api_key", "bearer", "oauth2"] as const;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const RISKS = ["read", "write", "destructive"] as const;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_ACTIONS = 40;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authorization"]);

function safeJson<T>(text: unknown, fallback: T): T {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function normalizeUrl(raw: unknown, label: string): URL {
  let u: URL;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new AppError(400, `${label} is not a valid URL.`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new AppError(400, `${label} must use http or https.`);
  if (u.username || u.password) throw new AppError(400, `${label} must not contain credentials.`);
  if (u.hostname === "169.254.169.254" || u.hostname.toLowerCase() === "metadata.google.internal") {
    throw new AppError(400, `${label} points to a cloud metadata address, which is not allowed.`);
  }
  return u;
}

function normalizeHostPattern(raw: string): string {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value || value.length > 200 || /[\s/\\@]/.test(value) || value.includes("://")) {
    throw new AppError(400, `Allowed host is not valid: ${value.slice(0, 60)}`);
  }
  if (value.startsWith("*.")) {
    const rest = value.slice(2);
    if (!/^[a-z0-9.-]+(?::\d+)?$/.test(rest)) throw new AppError(400, `Allowed host is not valid: ${value}`);
  } else if (!/^[a-z0-9.-]+(?::\d+)?$/.test(value) && !/^\[[0-9a-f:]+\](?::\d+)?$/.test(value)) {
    throw new AppError(400, `Allowed host is not valid: ${value.slice(0, 60)}`);
  }
  return value;
}

function hostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase();
  const hostname = h.replace(/:\d+$/, "");
  if (hostname === "169.254.169.254" || hostname === "metadata.google.internal") return false;
  for (const pattern of allowed) {
    const p = pattern.toLowerCase();
    if (p === h) return true;
    if (p.startsWith("*.")) {
      const suffix = p.slice(1); // ".example.com"
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) return true;
    } else if (!p.includes(":") && p === hostname) return true;
  }
  return false;
}

function normalizeParameters(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return { type: "object", properties: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new AppError(400, "Action parameters must be a JSON schema object.");
  const obj = raw as Record<string, unknown>;
  const propertiesRaw = obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties) ? (obj.properties as Record<string, unknown>) : {};
  const properties: Record<string, unknown> = {};
  const entries = Object.entries(propertiesRaw).slice(0, 40);
  for (const [name, def] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,49}$/.test(name)) throw new AppError(400, `Invalid parameter name: ${name.slice(0, 40)}`);
    const d = def && typeof def === "object" && !Array.isArray(def) ? (def as Record<string, unknown>) : {};
    const type = ["string", "number", "integer", "boolean"].includes(String(d.type)) ? String(d.type) : "string";
    properties[name] = { type, description: String(d.description ?? "").slice(0, 300), ...(d.enum && Array.isArray(d.enum) ? { enum: d.enum.slice(0, 30).map(String) } : {}) };
  }
  const required = Array.isArray(obj.required) ? obj.required.map(String).filter((r) => Object.prototype.hasOwnProperty.call(properties, r)) : [];
  return { type: "object", properties, required };
}

function validateAction(raw: any, index: number): {
  key: string;
  name: string;
  description: string;
  method: string;
  path: string;
  query: { name: string; param: string }[];
  headers: Record<string, string>;
  bodyTemplate: unknown;
  parameters: Record<string, unknown>;
  risk: ConnectorAction["risk"];
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AppError(400, `Action ${index + 1} must be an object.`);
  const key = String(raw.key ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(key)) throw new AppError(400, `Action ${index + 1} needs a key made of letters, numbers, _ or - (max 60).`);
  const name = String(raw.name ?? key).trim().slice(0, 100);
  const method = String(raw.method ?? "GET").toUpperCase();
  if (!METHODS.includes(method as any)) throw new AppError(400, `Action “${key}” has an unsupported method. Use GET, POST, PUT, PATCH or DELETE.`);
  const path = String(raw.path ?? "/").trim();
  if (!path.startsWith("/") || path.length > 500 || path.includes("://") || path.includes("..") || /[\u0000-\u001f]/.test(path) || /\s/.test(path)) {
    throw new AppError(400, `Action “${key}” path must be a relative path that starts with / and has no .. segments.`);
  }
  const paramNames = new Set(Object.keys(normalizeParameters(raw.parameters).properties as Record<string, unknown>));
  for (const m of path.matchAll(/\{([^}]+)\}/g)) {
    const pn = m[1];
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(pn)) throw new AppError(400, `Action “${key}” has an invalid path placeholder.`);
    if (paramNames.size && !paramNames.has(pn)) throw new AppError(400, `Action “${key}” path uses {${pn}}, but that parameter is not declared.`);
  }
  const queryRaw = Array.isArray(raw.query) ? raw.query : [];
  const query: { name: string; param: string }[] = [];
  for (const q of queryRaw.slice(0, 30)) {
    if (!q || typeof q !== "object") continue;
    const qn = String(q.name ?? "").trim();
    const qp = String(q.param ?? qn).trim();
    if (!/^[A-Za-z0-9_.-]{1,60}$/.test(qn)) throw new AppError(400, `Action “${key}” has an invalid query name.`);
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(qp)) throw new AppError(400, `Action “${key}” has an invalid query parameter name.`);
    if (paramNames.size && !paramNames.has(qp)) throw new AppError(400, `Action “${key}” query uses ${qp}, but that parameter is not declared.`);
    query.push({ name: qn, param: qp });
  }
  const headersRaw = raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers) ? (raw.headers as Record<string, unknown>) : {};
  const headers: Record<string, string> = {};
  for (const [hk, hv] of Object.entries(headersRaw).slice(0, 30)) {
    if (!HEADER_NAME_RE.test(hk) || FORBIDDEN_HEADERS.has(hk.toLowerCase())) throw new AppError(400, `Action “${key}” has an invalid header name: ${hk}`);
    const val = String(hv ?? "");
    if (val.length > 1000 || /[\r\n]/.test(val)) throw new AppError(400, `Action “${key}” has an invalid header value for ${hk}.`);
    headers[hk] = val;
  }
  let bodyTemplate: unknown = raw.bodyTemplate ?? raw.body_template ?? null;
  if (bodyTemplate !== null && bodyTemplate !== undefined) {
    if (method === "GET") throw new AppError(400, `Action “${key}” is a GET action and cannot have a body template.`);
    try {
      if (JSON.stringify(bodyTemplate).length > 20_000) throw new Error("too big");
    } catch {
      throw new AppError(400, `Action “${key}” body template is not valid JSON or is too large.`);
    }
  } else bodyTemplate = null;
  const risk = RISKS.includes(raw.risk) ? raw.risk : "read";
  const parameters = normalizeParameters(raw.parameters);
  return { key, name, description: String(raw.description ?? "").slice(0, 1000), method, path, query, headers, bodyTemplate, parameters, risk };
}

function validateValue(value: unknown, def: any, name: string): string | number | boolean {
  if (value === null || value === undefined) throw new AppError(400, `Parameter “${name}” is required.`);
  const type = def?.type ?? "string";
  if (type === "number" || type === "integer") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new AppError(400, `Parameter “${name}” must be a number.`);
    return n;
  }
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "false") return value === "true";
    throw new AppError(400, `Parameter “${name}” must be true or false.`);
  }
  const s = String(value);
  if (s.length > 4000) throw new AppError(400, `Parameter “${name}” is too long.`);
  if (Array.isArray(def?.enum) && def.enum.length && !def.enum.includes(s)) throw new AppError(400, `Parameter “${name}” must be one of: ${def.enum.join(", ")}.`);
  return s;
}

function renderTemplate(template: unknown, params: Record<string, unknown>): unknown {
  if (typeof template === "string") {
    const whole = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/.exec(template);
    if (whole) {
      if (!Object.prototype.hasOwnProperty.call(params, whole[1])) throw new AppError(400, `Missing value for {{${whole[1]}}}.`);
      return params[whole[1]];
    }
    return template.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, key) => {
      if (!Object.prototype.hasOwnProperty.call(params, key)) throw new AppError(400, `Missing value for {{${key}}}.`);
      return String(params[key]);
    });
  }
  if (Array.isArray(template)) return template.map((t) => renderTemplate(t, params));
  if (template && typeof template === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) out[k] = renderTemplate(v, params);
    return out;
  }
  return template;
}

export function sanitizeMcpAppHtml(html: string): string {
  return String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<(iframe|object|embed|form|link|meta|base|svg|math|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(iframe|object|embed|form|link|meta|base|svg|math|template)\b[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(?:href|src|action|formaction|xlink:href)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html)[^"']*\1/gi, ' href="#"')
    .replace(/javascript:/gi, "")
    .slice(0, 100_000);
}

export class ConnectorService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  vaultCenter: VaultCenterService;
  audit: (type: string, summary: string, data: Record<string, unknown>, actor?: string) => void;

  constructor(deps: {
    db: DatabaseSync;
    store: Store;
    events: EventHub;
    vault: Vault;
    vaultCenter: VaultCenterService;
    audit?: (type: string, summary: string, data: Record<string, unknown>, actor?: string) => void;
  }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.vault = deps.vault;
    this.vaultCenter = deps.vaultCenter;
    this.audit = deps.audit ?? (() => undefined);
  }

  private auditRow(type: string, summary: string, data: Record<string, unknown>, actor = "owner"): void {
    try {
      this.db
        .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), type, actor, summary, JSON.stringify(data), Date.now());
    } catch {
      // ignore audit errors
    }
    void this.audit;
  }

  private actionsOf(connectorId: string): ConnectorAction[] {
    return (this.db.prepare(`SELECT * FROM connector_actions WHERE connector_id = ? ORDER BY created_at ASC`).all(connectorId) as Row[]).map((a) => ({
      id: a.id,
      connectorId: a.connector_id,
      key: a.action_key,
      name: a.name,
      description: a.description ?? "",
      method: a.method,
      path: a.path,
      query: safeJson(a.query, []),
      headers: safeJson(a.headers, {}),
      bodyTemplate: a.body_template === null || a.body_template === undefined ? null : safeJson(a.body_template, null),
      parameters: safeJson(a.parameters, { type: "object", properties: {} }),
      risk: a.risk,
    }));
  }

  private accountFor(connectorId: string): Row | undefined {
    return this.db.prepare(`SELECT * FROM connector_accounts WHERE connector_id = ? ORDER BY created_at ASC LIMIT 1`).get(connectorId) as Row | undefined;
  }

  private hasAuth(connectorId: string, row: Row): boolean {
    if (row.auth_type === "none") return true;
    if (row.auth_type === "oauth2") return this.vault.hasSecret(`connector:${connectorId}:oauth:token`);
    const cfg = safeJson(row.auth_config, {}) as Record<string, any>;
    if (cfg.secretRef) return true;
    return this.vault.hasSecret(`connector:${connectorId}:auth`);
  }

  private view(row: Row): ConnectorView {
    const oauthCfg = safeJson(row.oauth_config, {}) as Record<string, any>;
    const authCfg = safeJson(row.auth_config, {}) as Record<string, any>;
    const account = this.accountFor(row.id);
    const oauthPublic: ConnectorView["oauth"] = {
      authorizeUrl: oauthCfg.authorizeUrl || undefined,
      tokenUrl: oauthCfg.tokenUrl || undefined,
      clientId: oauthCfg.clientId || undefined,
      scopes: Array.isArray(oauthCfg.scopes) ? oauthCfg.scopes.map(String) : [],
      redirectUri: oauthCfg.redirectUri || undefined,
      configured: Boolean(oauthCfg.authorizeUrl && oauthCfg.tokenUrl && oauthCfg.clientId),
    };
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? "",
      authType: row.auth_type,
      baseUrl: row.base_url,
      allowedHosts: safeJson(row.allowed_hosts, []),
      configured: this.hasAuth(row.id, row),
      hasAccount: row.auth_type === "none" ? true : this.hasAuth(row.id, row),
      enabled: Boolean(row.enabled),
      status: row.status,
      lastError: row.last_error ?? "",
      lastChecked: row.last_checked ?? null,
      scopes: account ? safeJson(account.scopes, []) : [],
      actions: this.actionsOf(row.id),
      oauth: oauthPublic,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private raw(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM connectors WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Connector not found.");
    return row;
  }

  listConnectors(): ConnectorView[] {
    return (this.db.prepare(`SELECT * FROM connectors ORDER BY created_at ASC`).all() as Row[]).map((r) => this.view(r));
  }

  getConnector(id: string): ConnectorView {
    return this.view(this.raw(id));
  }

  private validateOAuthConfig(raw: unknown, existing?: Record<string, any>): Record<string, any> {
    if (raw === undefined || raw === null) return existing ?? {};
    if (typeof raw !== "object" || Array.isArray(raw)) throw new AppError(400, "OAuth settings must be an object.");
    const o = raw as Record<string, any>;
    const out: Record<string, any> = { ...(existing ?? {}) };
    if (o.authorizeUrl !== undefined) {
      const u = normalizeUrl(o.authorizeUrl, "OAuth authorize URL");
      out.authorizeUrl = u.toString();
    }
    if (o.tokenUrl !== undefined) {
      const u = normalizeUrl(o.tokenUrl, "OAuth token URL");
      out.tokenUrl = u.toString();
    }
    if (o.clientId !== undefined) out.clientId = String(o.clientId ?? "").trim().slice(0, 300);
    if (o.redirectUri !== undefined) {
      const rawUri = String(o.redirectUri ?? "").trim();
      if (rawUri) {
        const u = normalizeUrl(rawUri, "OAuth redirect URI");
        if (u.hash) throw new AppError(400, "OAuth redirect URI must not have a fragment.");
        out.redirectUri = u.toString();
      } else out.redirectUri = "";
    }
    if (o.scopes !== undefined) out.scopes = Array.isArray(o.scopes) ? o.scopes.map((s: any) => String(s).slice(0, 80)).filter(Boolean).slice(0, 30) : String(o.scopes ?? "").split(/[\s,]+/).filter(Boolean).slice(0, 30);
    out.pkce = o.pkce !== false;
    return out;
  }

  private replaceActions(connectorId: string, actionsRaw: unknown): void {
    if (actionsRaw === undefined) return;
    if (!Array.isArray(actionsRaw)) throw new AppError(400, "actions must be a list.");
    if (actionsRaw.length > MAX_ACTIONS) throw new AppError(400, `A connector can have at most ${MAX_ACTIONS} actions.`);
    const validated = actionsRaw.map((a, i) => validateAction(a, i));
    const keys = new Set<string>();
    for (const a of validated) {
      if (keys.has(a.key)) throw new AppError(400, `Duplicate action key “${a.key}”.`);
      keys.add(a.key);
    }
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`DELETE FROM connector_actions WHERE connector_id = ?`).run(connectorId);
      for (const a of validated) {
        this.db
          .prepare(
            `INSERT INTO connector_actions (id, connector_id, action_key, name, description, method, path, query, headers, body_template, parameters, risk, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            connectorId,
            a.key,
            a.name,
            a.description,
            a.method,
            a.path,
            JSON.stringify(a.query),
            JSON.stringify(a.headers),
            a.bodyTemplate === null ? null : JSON.stringify(a.bodyTemplate),
            JSON.stringify(a.parameters),
            a.risk,
            now,
          );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private saveAuthInput(connectorId: string, authType: string, authConfigRaw: unknown): Record<string, any> {
    if (authConfigRaw === undefined || authConfigRaw === null) return {};
    if (typeof authConfigRaw !== "object" || Array.isArray(authConfigRaw)) throw new AppError(400, "authConfig must be an object.");
    const input = authConfigRaw as Record<string, any>;
    const out: Record<string, any> = {};
    if (input.headerName !== undefined) {
      const h = String(input.headerName).trim();
      if (h && (!HEADER_NAME_RE.test(h) || FORBIDDEN_HEADERS.has(h.toLowerCase()))) throw new AppError(400, "authConfig headerName is not a valid header name.");
      out.headerName = h;
    }
    if (input.prefix !== undefined) out.prefix = String(input.prefix ?? "").slice(0, 40);
    if (input.queryParam !== undefined) {
      const q = String(input.queryParam ?? "").trim();
      if (q && !/^[A-Za-z0-9_.-]{1,60}$/.test(q)) throw new AppError(400, "authConfig queryParam is not valid.");
      out.queryParam = q;
    }
    if (input.secretRef !== undefined) {
      const ref = String(input.secretRef ?? "").trim();
      if (ref) out.secretRef = ref.slice(0, 100);
      else delete out.secretRef;
    }
    if ((authType === "api_key" || authType === "bearer") && typeof input.value === "string" && input.value) {
      if (input.value.length > 8000) throw new AppError(400, "The connector credential is too long.");
      this.vault.setSecret(`connector:${connectorId}:auth`, JSON.stringify({ value: input.value }));
      out.storedInVault = true;
    }
    if (input.clear === true) {
      this.vault.deleteSecret(`connector:${connectorId}:auth`);
      delete out.storedInVault;
    }
    return out;
  }

  createConnector(input: Record<string, any>): ConnectorView {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new AppError(400, "A connector needs a name.");
    const authType = AUTH_TYPES.includes(input.authType) ? input.authType : "none";
    const baseUrl = normalizeUrl(input.baseUrl, "Connector base URL").toString().replace(/\/+$/, "");
    const allowedRaw = Array.isArray(input.allowedHosts) && input.allowedHosts.length ? input.allowedHosts : [new URL(baseUrl).host];
    const allowedHosts = [...new Set(allowedRaw.map((h: unknown) => normalizeHostPattern(String(h))))].slice(0, 20);
    if (!hostAllowed(new URL(baseUrl).host, allowedHosts)) throw new AppError(400, "allowedHosts must include the connector base host.");
    const id = randomUUID();
    const now = Date.now();
    let authConfig: Record<string, any> = {};
    let oauthConfig: Record<string, any> = {};
    try {
      oauthConfig = authType === "oauth2" ? this.validateOAuthConfig(input.oauth ?? input.oauthConfig ?? {}) : this.validateOAuthConfig(input.oauth ?? input.oauthConfig ?? {}, undefined);
      if (authType === "oauth2") {
        const cfg = oauthConfig;
        if (!cfg.authorizeUrl || !cfg.tokenUrl || !cfg.clientId) throw new AppError(400, "OAuth2 needs authorizeUrl, tokenUrl and clientId.");
        const clientSecret = input.oauth?.clientSecret ?? input.clientSecret;
        if (typeof clientSecret === "string" && clientSecret) this.vault.setSecret(`connector:${id}:client_secret`, clientSecret);
      }
      authConfig = this.saveAuthInput(id, authType, input.authConfig);
      this.db
        .prepare(
          `INSERT INTO connectors (id, name, description, auth_type, base_url, allowed_hosts, auth_config, oauth_config, enabled, status, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, '', ?, ?)`,
        )
        .run(id, name, String(input.description ?? "").slice(0, 1000), authType, baseUrl, JSON.stringify(allowedHosts), JSON.stringify(authConfig), JSON.stringify(oauthConfig), authType === "none" ? "untested" : "unconfigured", now, now);
      this.replaceActions(id, input.actions ?? []);
      if (authType === "none" || this.hasAuth(id, this.raw(id))) {
        if (authType === "none") {
          this.db.prepare(`INSERT INTO connector_accounts (id, connector_id, label, auth_type, status, scopes, created_at, updated_at) VALUES (?, ?, 'default', 'none', 'connected', '[]', ?, ?)`).run(randomUUID(), id, now, now);
        }
      }
    } catch (err) {
      this.vault.deleteSecret(`connector:${id}:auth`);
      this.vault.deleteSecret(`connector:${id}:client_secret`);
      throw err;
    }
    this.auditRow("connector.created", `Connector “${name}” created (${authType}).`, { connectorId: id, authType, baseUrl: new URL(baseUrl).origin });
    this.events.publish("knowledge.updated", { area: "connectors", action: "created", connectorId: id });
    return this.getConnector(id);
  }

  updateConnector(id: string, patch: Record<string, any>): ConnectorView {
    const row = this.raw(id);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || row.name : row.name;
    const description = patch.description !== undefined ? String(patch.description).slice(0, 1000) : row.description;
    const authType = patch.authType !== undefined ? (AUTH_TYPES.includes(patch.authType) ? patch.authType : row.auth_type) : row.auth_type;
    const baseUrl = patch.baseUrl !== undefined ? normalizeUrl(patch.baseUrl, "Connector base URL").toString().replace(/\/+$/, "") : row.base_url;
    const existingAllowed = safeJson(row.allowed_hosts, []) as string[];
    const allowedHosts = patch.allowedHosts !== undefined
      ? [...new Set((Array.isArray(patch.allowedHosts) ? patch.allowedHosts : [baseUrl ? new URL(baseUrl).host : ""]).map((h: unknown) => normalizeHostPattern(String(h))))].slice(0, 20)
      : existingAllowed;
    if (!allowedHosts.length) allowedHosts.push(new URL(baseUrl).host);
    if (!hostAllowed(new URL(baseUrl).host, allowedHosts)) throw new AppError(400, "allowedHosts must include the connector base host.");
    const existingOAuth = safeJson(row.oauth_config, {}) as Record<string, any>;
    let oauthConfig = existingOAuth;
    if (patch.oauth !== undefined || patch.oauthConfig !== undefined) {
      oauthConfig = this.validateOAuthConfig(patch.oauth ?? patch.oauthConfig, existingOAuth);
    }
    if (authType === "oauth2" && (!oauthConfig.authorizeUrl || !oauthConfig.tokenUrl || !oauthConfig.clientId)) {
      throw new AppError(400, "OAuth2 needs authorizeUrl, tokenUrl and clientId.");
    }
    const clientSecret = patch.oauth?.clientSecret ?? patch.clientSecret;
    if (typeof clientSecret === "string" && clientSecret) this.vault.setSecret(`connector:${id}:client_secret`, clientSecret);
    let authConfig = safeJson(row.auth_config, {}) as Record<string, any>;
    if (patch.authConfig !== undefined) {
      authConfig = { ...this.saveAuthInput(id, authType, patch.authConfig), ...(safeJson(row.auth_config, {}) as Record<string, any>) };
      if (patch.authConfig && patch.authConfig.secretRef !== undefined && patch.authConfig.secretRef) authConfig.secretRef = String(patch.authConfig.secretRef).slice(0, 100);
      if (patch.authConfig && patch.authConfig.clear === true) authConfig = {};
      for (const k of ["headerName", "prefix", "queryParam"]) {
        if (patch.authConfig && patch.authConfig[k] !== undefined) authConfig[k] = this.saveAuthInput(id, authType, { [k]: patch.authConfig[k] })[k] ?? authConfig[k];
      }
    }
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
    this.db
      .prepare(`UPDATE connectors SET name = ?, description = ?, auth_type = ?, base_url = ?, allowed_hosts = ?, auth_config = ?, oauth_config = ?, enabled = ?, updated_at = ? WHERE id = ?`)
      .run(name, description, authType, baseUrl, JSON.stringify(allowedHosts), JSON.stringify(authConfig), JSON.stringify(oauthConfig), enabled, Date.now(), id);
    this.replaceActions(id, patch.actions);
    if (authType !== "none" && this.hasAuth(id, this.raw(id)) && !this.accountFor(id)) {
      const now = Date.now();
      this.db.prepare(`INSERT INTO connector_accounts (id, connector_id, label, auth_type, status, scopes, created_at, updated_at) VALUES (?, ?, 'default', ?, 'connected', '[]', ?, ?)`).run(randomUUID(), id, authType, now, now);
    }
    this.auditRow("connector.updated", `Connector “${name}” updated.`, { connectorId: id });
    this.events.publish("knowledge.updated", { area: "connectors", action: "updated", connectorId: id });
    return this.getConnector(id);
  }

  deleteConnector(id: string): { ok: true } {
    const row = this.raw(id);
    for (const suffix of ["auth", "client_secret", "oauth:token"]) this.vault.deleteSecret(`connector:${id}:${suffix}`);
    this.db.prepare(`DELETE FROM connector_actions WHERE connector_id = ?`).run(id);
    this.db.prepare(`DELETE FROM connector_accounts WHERE connector_id = ?`).run(id);
    this.db.prepare(`DELETE FROM connector_oauth_states WHERE connector_id = ?`).run(id);
    this.db.prepare(`DELETE FROM connectors WHERE id = ?`).run(id);
    this.auditRow("connector.deleted", `Connector “${row.name}” removed.`, { connectorId: id });
    this.events.publish("knowledge.updated", { area: "connectors", action: "deleted", connectorId: id });
    return { ok: true };
  }

  private async authFor(row: Row): Promise<{ headers: Record<string, string>; query: Record<string, string> }> {
    if (row.auth_type === "none") return { headers: {}, query: {} };
    if (row.auth_type === "oauth2") {
      const token = await this.oauthToken(row);
      return { headers: { Authorization: `Bearer ${token}` }, query: {} };
    }
    const cfg = safeJson(row.auth_config, {}) as Record<string, any>;
    let value: string | null = null;
    if (cfg.secretRef) value = await this.vaultCenter.resolveRef(String(cfg.secretRef));
    else {
      const raw = this.vault.getSecret(`connector:${row.id}:auth`);
      if (raw) {
        const parsed = safeJson(raw, null) as any;
        value = parsed && typeof parsed === "object" && typeof parsed.value === "string" ? parsed.value : raw;
      }
    }
    if (!value) throw new AppError(400, "This connector needs an API key or token. Add it in the connector settings.");
    if (row.auth_type === "bearer") return { headers: { Authorization: `Bearer ${value}` }, query: {} };
    const prefix = cfg.prefix ? String(cfg.prefix) : "";
    if (cfg.queryParam) return { headers: {}, query: { [String(cfg.queryParam)]: `${prefix}${value}` } };
    const headerName = cfg.headerName ? String(cfg.headerName) : "X-API-Key";
    if (!HEADER_NAME_RE.test(headerName) || FORBIDDEN_HEADERS.has(headerName.toLowerCase())) throw new AppError(400, "The connector auth header name is not valid.");
    return { headers: { [headerName]: `${prefix}${value}` }, query: {} };
  }

  private async oauthToken(row: Row): Promise<string> {
    const raw = this.vault.getSecret(`connector:${row.id}:oauth:token`);
    if (!raw) throw new AppError(400, "Connect this connector with OAuth first.");
    let token = safeJson(raw, {}) as { accessToken?: string; refreshToken?: string; expiresAt?: number };
    if (!token.accessToken) throw new AppError(400, "Connect this connector with OAuth first.");
    if (token.expiresAt && token.expiresAt < Date.now() + 60_000 && token.refreshToken) {
      const cfg = safeJson(row.oauth_config, {}) as Record<string, any>;
      const clientSecret = this.vault.getSecret(`connector:${row.id}:client_secret`) ?? "";
      const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refreshToken, client_id: String(cfg.clientId ?? "") });
      if (clientSecret) form.set("client_secret", clientSecret);
      const res = await fetch(String(cfg.tokenUrl), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new AppError(401, `OAuth token refresh failed with HTTP ${res.status}. Reconnect the connector.`);
      const data: any = await res.json().catch(() => ({}));
      if (typeof data?.access_token !== "string" || !data.access_token) throw new AppError(401, "OAuth token refresh did not return an access token. Reconnect the connector.");
      token = {
        accessToken: String(data.access_token),
        refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : token.refreshToken,
        expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : undefined,
      };
      this.vault.setSecret(`connector:${row.id}:oauth:token`, JSON.stringify(token));
    }
    const access = token.accessToken;
    if (!access) throw new AppError(400, "Connect this connector with OAuth first.");
    return access;
  }

  oauthStart(id: string): { authorizeUrl: string; state: string; redirectUri: string } {
    const row = this.raw(id);
    if (row.auth_type !== "oauth2") throw new AppError(400, "This connector does not use OAuth2.");
    const cfg = safeJson(row.oauth_config, {}) as Record<string, any>;
    if (!cfg.authorizeUrl || !cfg.tokenUrl || !cfg.clientId) throw new AppError(400, "OAuth2 is not configured for this connector.");
    if (!cfg.redirectUri) throw new AppError(400, "Add an OAuth redirect URI in the connector settings before you connect.");
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const stateId = randomUUID();
    const now = Date.now();
    this.vault.setSecret(`connector:oauth:${stateId}:verifier`, verifier);
    this.db
      .prepare(`INSERT INTO connector_oauth_states (id, connector_id, state_hash, verifier_secret_id, redirect_uri, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(stateId, id, createHash("sha256").update(state).digest("hex"), `connector:oauth:${stateId}:verifier`, cfg.redirectUri, now + 10 * 60_000, now);
    let authorize: URL;
    try {
      authorize = new URL(String(cfg.authorizeUrl));
    } catch {
      throw new AppError(400, "OAuth authorize URL is not valid.");
    }
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", String(cfg.clientId));
    authorize.searchParams.set("redirect_uri", String(cfg.redirectUri));
    authorize.searchParams.set("state", state);
    if (Array.isArray(cfg.scopes) && cfg.scopes.length) authorize.searchParams.set("scope", cfg.scopes.join(" "));
    if (cfg.pkce !== false) {
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("code_challenge_method", "S256");
    }
    this.auditRow("connector.oauth_started", `OAuth started for connector “${row.name}”.`, { connectorId: id });
    return { authorizeUrl: authorize.toString(), state, redirectUri: String(cfg.redirectUri) };
  }

  async oauthCallback(code: string, state: string): Promise<ConnectorView> {
    if (!code || !state) throw new AppError(400, "OAuth callback needs code and state.");
    const hash = createHash("sha256").update(state).digest("hex");
    const stateRow = this.db.prepare(`SELECT * FROM connector_oauth_states WHERE state_hash = ?`).get(hash) as Row | undefined;
    if (!stateRow) throw new AppError(400, "OAuth state is not valid. Start the connection again.");
    if (stateRow.used_at) throw new AppError(400, "OAuth state was already used. Start the connection again.");
    if (stateRow.expires_at <= Date.now()) throw new AppError(400, "OAuth state has expired. Start the connection again.");
    this.db.prepare(`UPDATE connector_oauth_states SET used_at = ? WHERE id = ?`).run(Date.now(), stateRow.id);
    const row = this.raw(stateRow.connector_id);
    const cfg = safeJson(row.oauth_config, {}) as Record<string, any>;
    const clientSecret = this.vault.getSecret(`connector:${row.id}:client_secret`) ?? "";
    const verifier = this.vault.getSecret(stateRow.verifier_secret_id);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: stateRow.redirect_uri,
      client_id: String(cfg.clientId ?? ""),
    });
    if (verifier) form.set("code_verifier", verifier);
    if (clientSecret) form.set("client_secret", clientSecret);
    let res: Response;
    try {
      res = await fetch(String(cfg.tokenUrl), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new AppError(502, `Could not reach the OAuth token endpoint: ${redactSecrets(err instanceof Error ? err.message : "network error").slice(0, 200)}`);
    }
    const text = await res.text();
    if (!res.ok) throw new AppError(502, `OAuth token exchange failed with HTTP ${res.status}: ${redactSecrets(text.slice(0, 200))}`);
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new AppError(502, "OAuth token endpoint did not return JSON.");
    }
    if (typeof data?.access_token !== "string" || !data.access_token) throw new AppError(502, "OAuth token endpoint did not return an access token.");
    const token = {
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
      expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : undefined,
      tokenType: typeof data.token_type === "string" ? data.token_type : "Bearer",
    };
    this.vault.setSecret(`connector:${row.id}:oauth:token`, JSON.stringify(token));
    const scopes = typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : Array.isArray(cfg.scopes) ? cfg.scopes : [];
    const existing = this.accountFor(row.id);
    const now = Date.now();
    if (existing) {
      this.db.prepare(`UPDATE connector_accounts SET status = 'connected', scopes = ?, expires_at = ?, last_error = '', updated_at = ? WHERE id = ?`).run(JSON.stringify(scopes), token.expiresAt ?? null, now, existing.id);
    } else {
      this.db.prepare(`INSERT INTO connector_accounts (id, connector_id, label, auth_type, status, scopes, expires_at, created_at, updated_at) VALUES (?, ?, 'default', 'oauth2', 'connected', ?, ?, ?, ?)`).run(randomUUID(), row.id, JSON.stringify(scopes), token.expiresAt ?? null, now, now);
    }
    this.db.prepare(`UPDATE connectors SET status = 'untested', last_error = '', updated_at = ? WHERE id = ?`).run(now, row.id);
    this.auditRow("connector.oauth_connected", `OAuth connected for connector “${row.name}”.`, { connectorId: row.id });
    this.events.publish("knowledge.updated", { area: "connectors", action: "oauth_connected", connectorId: row.id });
    return this.getConnector(row.id);
  }

  private async readBounded(res: Response, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }> {
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    const reader = res.body?.getReader();
    if (!reader) {
      const ab = Buffer.from(await res.arrayBuffer());
      return ab.length > maxBytes ? { data: ab.subarray(0, maxBytes), truncated: true } : { data: ab, truncated: false };
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > maxBytes) {
        const keep = Math.max(0, maxBytes - (total - value.length));
        if (keep > 0) chunks.push(Buffer.from(value.subarray(0, keep)));
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        break;
      }
      chunks.push(Buffer.from(value));
    }
    return { data: Buffer.concat(chunks), truncated };
  }

  private redactBody(body: string): string {
    let out = redactSecrets(body);
    try {
      const secrets = this.vault.allSecretValues().filter((s) => s && s.length >= 4).sort((a, b) => b.length - a.length);
      for (const secret of secrets) {
        // Avoid replacing JSON-encoded values incorrectly: replace raw and JSON-escaped forms.
        for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
          if (form && form.length >= 4) out = out.split(form).join("[redacted]");
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  private async executeRequest(row: Row, action: ConnectorAction | null, params: Record<string, unknown>, opts: { method?: string; path?: string; test?: boolean; signal?: AbortSignal } = {}): Promise<{ status: number; ok: boolean; contentType: string; body: unknown; truncated: boolean; durationMs: number }> {
    const base = new URL(row.base_url);
    const allowed = safeJson(row.allowed_hosts, []) as string[];
    const method = (opts.method ?? action?.method ?? "GET").toUpperCase();
    const pathTemplate = opts.path ?? action?.path ?? "/";
    const parameters = action ? (action.parameters as any) : { type: "object", properties: {}, required: [] };
    const props = parameters?.properties && typeof parameters.properties === "object" ? parameters.properties : {};
    const required: string[] = Array.isArray(parameters?.required) ? parameters.required : [];
    const cleanParams: Record<string, unknown> = {};
    const providedKeys = Object.keys(params ?? {});
    for (const key of providedKeys) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) throw new AppError(400, `Unknown parameter: ${key}`);
    }
    for (const [name, def] of Object.entries(props)) {
      if (params && params[name] !== undefined && params[name] !== null && params[name] !== "") cleanParams[name] = validateValue(params[name], def, name);
      else if (required.includes(name)) throw new AppError(400, `Parameter “${name}” is required.`);
    }
    // Render path placeholders with URL-encoded values.
    const renderedPath = pathTemplate.replace(/\{([^}]+)\}/g, (_, key) => {
      if (!Object.prototype.hasOwnProperty.call(cleanParams, key)) throw new AppError(400, `Missing path parameter: ${key}`);
      return encodeURIComponent(String(cleanParams[key]));
    });
    const url = new URL(`${row.base_url}${renderedPath.startsWith("/") ? renderedPath : `/${renderedPath}`}`);
    const basePath = base.pathname.replace(/\/+$/, "");
    if (basePath && !(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) {
      throw new AppError(400, "The action path escapes the connector base URL path.");
    }
    if (!hostAllowed(url.host, allowed)) throw new AppError(400, `Host ${url.host} is not in the connector allowed hosts list.`);
    if (url.username || url.password) throw new AppError(400, "Connector URL must not contain credentials.");
    const auth = await this.authFor(row);
    for (const [name, value] of Object.entries(auth.query)) url.searchParams.set(name, value);
    for (const q of action?.query ?? []) {
      if (Object.prototype.hasOwnProperty.call(cleanParams, q.param)) url.searchParams.set(q.name, String(cleanParams[q.param]));
    }
    const headers: Record<string, string> = { Accept: "application/json, text/plain;q=0.9, */*;q=0.5", "User-Agent": "OpenCrew-Connector/1.0", ...(action?.headers ?? {}), ...auth.headers };
    for (const [k, v] of Object.entries(headers)) {
      if (!HEADER_NAME_RE.test(k) || FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new AppError(400, `Invalid request header: ${k}`);
      if (/[\r\n]/.test(v)) throw new AppError(400, `Invalid value for header: ${k}`);
    }
    let body: string | undefined;
    if (action && action.bodyTemplate !== null && action.bodyTemplate !== undefined && method !== "GET" && method !== "HEAD") {
      const rendered = renderTemplate(action.bodyTemplate, cleanParams);
      body = JSON.stringify(rendered);
      headers["Content-Type"] = headers["Content-Type"] ?? headers["content-type"] ?? "application/json";
    }
    const started = Date.now();
    let currentUrl = url;
    let res: Response | null = null;
    for (let redirects = 0; redirects <= 2; redirects++) {
      let raw: Response;
      try {
        raw = await fetch(currentUrl.toString(), {
          method,
          headers,
          body,
          redirect: "manual",
          signal: opts.signal ?? AbortSignal.timeout(20_000),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "network error";
        if (/abort/i.test(msg)) throw new AppError(499, "The connector request was stopped.");
        throw new AppError(502, `Could not reach the connector endpoint: ${redactSecrets(msg).slice(0, 200)}`);
      }
      if (raw.status >= 300 && raw.status < 400 && raw.headers.get("location")) {
        const next = new URL(raw.headers.get("location")!, currentUrl);
        if (!hostAllowed(next.host, allowed) || (next.protocol !== "http:" && next.protocol !== "https:")) {
          throw new AppError(400, "The connector endpoint redirected to a host that is not allowed.");
        }
        // Only follow same-origin redirects; otherwise require explicit host permission and forbid credential leaks.
        if (next.origin !== currentUrl.origin) throw new AppError(400, "The connector endpoint redirected to another origin. Add that host and call the new URL directly instead.");
        currentUrl = next;
        continue;
      }
      res = raw;
      break;
    }
    if (!res) throw new AppError(502, "Too many redirects from the connector endpoint.");
    const contentType = String(res.headers.get("content-type") ?? "");
    const { data, truncated } = await this.readBounded(res, MAX_RESPONSE_BYTES);
    const text = this.redactBody(data.toString("utf8"));
    let parsed: unknown = text;
    if (contentType.includes("json") && !truncated) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, ok: res.ok, contentType, body: parsed, truncated, durationMs: Date.now() - started };
  }

  async testConnector(id: string): Promise<{ connector: ConnectorView; test: { status: string; httpStatus: number | null; message: string } }> {
    const row = this.raw(id);
    const now = Date.now();
    let status = "failing";
    let message = "";
    let httpStatus: number | null = null;
    try {
      const result = await this.executeRequest(row, null, {}, { method: "GET", path: "/", test: true });
      httpStatus = result.status;
      if (result.status === 401 || result.status === 403) {
        status = "auth_needed";
        message = `The endpoint answered HTTP ${result.status}. Check the credentials or reconnect the account.`;
      } else if (result.status >= 500) {
        status = "failing";
        message = `The endpoint answered HTTP ${result.status}.`;
      } else {
        status = "healthy";
        message = `Connection works (HTTP ${result.status}).`;
      }
    } catch (err) {
      const e = err as AppError;
      status = e.status === 400 && /needs an API key|OAuth/.test(e.message) ? "auth_needed" : "failing";
      message = redactSecrets(e.message || "Connection test failed.").slice(0, 400);
    }
    this.db.prepare(`UPDATE connectors SET status = ?, last_error = ?, last_checked = ?, updated_at = ? WHERE id = ?`).run(status, status === "healthy" ? "" : message, now, now, id);
    const account = this.accountFor(id);
    if (account) this.db.prepare(`UPDATE connector_accounts SET status = ?, last_error = ?, updated_at = ? WHERE id = ?`).run(status === "healthy" ? "connected" : status, status === "healthy" ? "" : message, now, account.id);
    this.auditRow("connector.tested", `Connector “${row.name}” tested: ${status}.`, { connectorId: id, status, httpStatus });
    this.events.publish("knowledge.updated", { area: "connectors", action: "tested", connectorId: id });
    return { connector: this.getConnector(id), test: { status, httpStatus, message } };
  }

  async runAction(id: string, actionKey: string, params: Record<string, unknown> = {}, opts: { actor?: string; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    const row = this.raw(id);
    if (!row.enabled) throw new AppError(400, "This connector is disabled.");
    const actions = this.actionsOf(id);
    const action = actions.find((a) => a.key === actionKey);
    if (!action) throw new AppError(404, `Action not found: ${actionKey}`);
    if (params && (typeof params !== "object" || Array.isArray(params))) throw new AppError(400, "Connector parameters must be an object.");
    const result = await this.executeRequest(row, action, params ?? {}, { signal: opts.signal });
    if (result.status === 401 || result.status === 403) {
      this.db.prepare(`UPDATE connectors SET status = 'auth_needed', last_error = ?, last_checked = ?, updated_at = ? WHERE id = ?`).run(`Action ${action.key} returned HTTP ${result.status}.`, Date.now(), Date.now(), id);
    }
    this.auditRow(
      "connector.action_run",
      `Connector “${row.name}” action “${action.key}” ran with HTTP ${result.status}.`,
      { connectorId: id, action: action.key, risk: action.risk, status: result.status, actor: opts.actor ?? "owner" },
      opts.actor ?? "owner",
    );
    return {
      connectorId: id,
      action: action.key,
      risk: action.risk,
      status: result.status,
      ok: result.ok,
      contentType: result.contentType,
      truncated: result.truncated,
      durationMs: result.durationMs,
      body: result.body,
    };
  }

  async runActionForTool(args: Record<string, unknown>, opts: { actor?: string; signal?: AbortSignal } = {}): Promise<string> {
    const key = String(args.connectorId ?? args.connector ?? "").trim();
    if (!key) throw new Error("connectorId or connector name is required.");
    let row = this.db.prepare(`SELECT * FROM connectors WHERE id = ?`).get(key) as Row | undefined;
    if (!row) row = this.db.prepare(`SELECT * FROM connectors WHERE LOWER(name) = LOWER(?) ORDER BY created_at ASC LIMIT 1`).get(key) as Row | undefined;
    if (!row) throw new Error("Connector not found.");
    const action = String(args.action ?? args.actionKey ?? "").trim();
    if (!action) throw new Error("action is required.");
    const params = args.params && typeof args.params === "object" && !Array.isArray(args.params) ? (args.params as Record<string, unknown>) : {};
    const result = await this.runAction(row.id, action, params, { actor: opts.actor, signal: opts.signal });
    return JSON.stringify(result).slice(0, 20_000);
  }

  // ── MCP app cards ────────────────────────────────────────────
  listMcpApps(serverId?: string): Record<string, unknown>[] {
    const rows = (serverId
      ? this.db.prepare(`SELECT a.*, s.name AS server_name FROM mcp_apps a JOIN mcp_servers s ON s.id = a.server_id WHERE a.server_id = ? ORDER BY a.discovered_at DESC`).all(serverId)
      : this.db.prepare(`SELECT a.*, s.name AS server_name FROM mcp_apps a JOIN mcp_servers s ON s.id = a.server_id ORDER BY a.discovered_at DESC`).all()) as Row[];
    return rows.map((r) => ({
      id: r.id,
      serverId: r.server_id,
      serverName: r.server_name,
      uri: r.uri,
      name: r.name,
      description: r.description,
      mimeType: r.mime_type,
      html: sanitizeMcpAppHtml(r.html),
      discoveredAt: r.discovered_at,
      sandbox: "sandboxed (no scripts)",
    }));
  }

  getMcpApp(id: string): Record<string, unknown> {
    const row = this.db.prepare(`SELECT a.*, s.name AS server_name FROM mcp_apps a JOIN mcp_servers s ON s.id = a.server_id WHERE a.id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "MCP app card not found.");
    return {
      id: row.id,
      serverId: row.server_id,
      serverName: row.server_name,
      uri: row.uri,
      name: row.name,
      description: row.description,
      mimeType: row.mime_type,
      html: sanitizeMcpAppHtml(row.html),
      discoveredAt: row.discovered_at,
      sandbox: "sandboxed (no scripts)",
    };
  }
}
