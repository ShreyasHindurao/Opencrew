import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import { AppError } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import { redactSecrets } from "./redact.ts";
import { validateTimezone, wallTimeToUtc, zonedParts } from "./automation.ts";

type Row = Record<string, any>;

const PROVIDERS = ["google", "slack", "teams", "composio"] as const;
export type AppProvider = (typeof PROVIDERS)[number];

interface TokenBlob {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  scopes?: string[];
  token_url?: string;
  bot_user_id?: string;
  team_id?: string;
  team_name?: string;
  user_id?: string;
}

interface ProviderDefaults {
  clientIdSetting: string;
  clientSecretVault: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
}

const GOOGLE_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.labels",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
];
const SLACK_SCOPES = ["channels:history", "channels:read", "chat:write", "groups:history", "groups:read", "im:history", "users:read", "app_mentions:read"];
const TEAMS_SCOPES = ["offline_access", "User.Read", "Chat.ReadWrite", "ChannelMessage.Read.All", "ChannelMessage.Send", "Team.ReadBasic.All", "Channel.ReadBasic.All"];

function stripTrailing(url: string): string {
  return url.replace(/\/+$/, "");
}

function truncate(text: string, max = 300): string {
  const clean = redactSecrets(String(text ?? "")).replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function parseJsonSafe(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") return raw.split(/[\s,]+/).filter(Boolean);
  return [];
}

export class AppService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  port: number;
  constructor(deps: { db: DatabaseSync; store: Store; events: EventHub; vault: Vault; port?: number }) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.vault = deps.vault;
    this.port = deps.port ?? 0;
  }

  private audit(type: string, summary: string, data: Record<string, unknown>): void {
    try {
      this.db.prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`).run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
    } catch {
      // audit failure must not break the action
    }
  }

  private setting(key: string, fallback = ""): string {
    return (this.store.getSetting(key) || fallback || "").trim();
  }

  private baseUrls() {
    const googleAuth = stripTrailing(this.setting("apps.google.auth_base_url", "https://accounts.google.com"));
    const googleToken = this.setting("apps.google.token_url", "https://oauth2.googleapis.com/token");
    const googleUserinfo = this.setting("apps.google.userinfo_url", "https://openidconnect.googleapis.com/v1/userinfo");
    const gmail = stripTrailing(this.setting("apps.gmail.base_url", "https://gmail.googleapis.com/gmail/v1"));
    const gcal = stripTrailing(this.setting("apps.gcal.base_url", "https://www.googleapis.com/calendar/v3"));
    const slackOauth = stripTrailing(this.setting("apps.slack.oauth_base_url", "https://slack.com"));
    const slackApi = stripTrailing(this.setting("apps.slack.base_url", "https://slack.com/api"));
    const teamsAuth = stripTrailing(this.setting("apps.teams.auth_base_url", "https://login.microsoftonline.com"));
    const teamsGraph = stripTrailing(this.setting("apps.teams.graph_base_url", "https://graph.microsoft.com/v1.0"));
    const composio = stripTrailing(this.setting("apps.composio.base_url", "https://backend.composio.dev"));
    return { googleAuth, googleToken, googleUserinfo, gmail, gcal, slackOauth, slackApi, teamsAuth, teamsGraph, composio };
  }

  private providerConfig(provider: AppProvider): ProviderDefaults {
    const b = this.baseUrls();
    if (provider === "google") {
      return {
        clientIdSetting: "apps.google.client_id",
        clientSecretVault: "app:google:client_secret",
        authorizeUrl: `${b.googleAuth}/o/oauth2/v2/auth`,
        tokenUrl: b.googleToken,
        scopes: GOOGLE_SCOPES,
      };
    }
    if (provider === "slack") {
      return {
        clientIdSetting: "apps.slack.client_id",
        clientSecretVault: "app:slack:client_secret",
        authorizeUrl: `${b.slackOauth}/oauth/v2/authorize`,
        tokenUrl: `${b.slackOauth}/api/oauth.v2.access`,
        scopes: SLACK_SCOPES,
      };
    }
    if (provider === "teams") {
      return {
        clientIdSetting: "apps.teams.client_id",
        clientSecretVault: "app:teams:client_secret",
        authorizeUrl: `${b.teamsAuth}/common/oauth2/v2.0/authorize`,
        tokenUrl: `${b.teamsAuth}/common/oauth2/v2.0/token`,
        scopes: TEAMS_SCOPES,
      };
    }
    throw new AppError(400, "Composio uses an API key, not OAuth sign-in.");
  }

  private defaultRedirect(provider: string): string {
    return this.setting(`apps.${provider}.redirect_uri`) || `${this.setting("remote.public_base_url") || `http://127.0.0.1:${this.port}`}/api/apps/oauth/callback`;
  }

  private clientId(provider: AppProvider): string {
    return this.setting(this.providerConfig(provider).clientIdSetting);
  }

  private clientSecret(provider: AppProvider): string {
    return this.vault.getSecret(this.providerConfig(provider).clientSecretVault) ?? "";
  }

  // ---------- HTTP helpers ----------
  private async http(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; headers: Headers; text: string }> {
    const timeoutMs = init.timeoutMs ?? 20_000;
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      const text = await res.text();
      if (text.length > 2_000_000) throw new AppError(502, "The remote service returned a response that was too large.");
      return { status: res.status, headers: res.headers, text };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(502, `Could not reach the remote service: ${truncate(msg, 180)}`);
    }
  }

  private fail(service: string, res: { status: number; text: string }): never {
    const parsed = parseJsonSafe(res.text);
    const detail =
      parsed?.error?.message || parsed?.message || parsed?.error_description || parsed?.error || (typeof parsed?.error === "string" ? parsed.error : "") || truncate(res.text, 200) || `HTTP ${res.status}`;
    throw new AppError(502, `${service} request failed (HTTP ${res.status}): ${truncate(String(detail), 220)}`);
  }

  // ---------- Accounts ----------
  private accountRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM app_accounts WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Connected account not found.");
    return row;
  }

  private accountView(r: Row): Record<string, any> {
    return {
      id: r.id,
      provider: r.provider,
      toolkit: r.toolkit ?? "",
      label: r.label ?? "",
      externalAccountId: r.external_account_id ?? "",
      scopes: parseScopes((() => { try { return JSON.parse(r.scopes ?? "[]"); } catch { return []; } })()),
      scope: { type: r.scope_type ?? "workspace", id: r.scope_id ?? "" },
      status: r.status,
      isDefault: Boolean(r.is_default),
      lastError: r.last_error ?? "",
      lastUsedAt: r.last_used_at ?? null,
      canReconnect: r.provider !== "composio" || Boolean(r.toolkit),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private saveToken(accountId: string, token: TokenBlob): void {
    this.vault.setSecret(`app:${accountId}:token`, JSON.stringify(token));
  }

  private loadToken(accountId: string): TokenBlob | null {
    const raw = this.vault.getSecret(`app:${accountId}:token`);
    if (!raw) return null;
    const parsed = parseJsonSafe(raw);
    if (!parsed || typeof parsed.access_token !== "string") return null;
    return parsed as TokenBlob;
  }

  private providerStatuses(): Record<string, any>[] {
    const b = this.baseUrls();
    return [
      {
        id: "google",
        name: "Google",
        kind: "oauth",
        configured: Boolean(this.clientId("google") && this.clientSecret("google")),
        requiredSettings: ["apps.google.client_id", "apps.google.client_secret (vault)"],
        setup: "Create an OAuth client (Web application) in Google Cloud Console. Add the redirect URI shown below. Enable the Gmail API and Google Calendar API. Then save the client ID and client secret.",
        redirectUri: this.defaultRedirect("google"),
        services: ["gmail", "google_calendar"],
        baseUrl: b.googleAuth,
      },
      {
        id: "slack",
        name: "Slack",
        kind: "oauth",
        configured: Boolean(this.clientId("slack") && this.clientSecret("slack")),
        requiredSettings: ["apps.slack.client_id", "apps.slack.client_secret (vault)"],
        setup: "Create a Slack app, add bot token scopes (channels:history, channels:read, chat:write, groups:history, groups:read, app_mentions:read, users:read), add the redirect URI below, then save the client ID and client secret.",
        redirectUri: this.defaultRedirect("slack"),
        services: ["slack"],
        baseUrl: b.slackOauth,
      },
      {
        id: "teams",
        name: "Microsoft Teams",
        kind: "oauth",
        configured: Boolean(this.clientId("teams") && this.clientSecret("teams")),
        requiredSettings: ["apps.teams.client_id", "apps.teams.client_secret (vault)", "apps.teams.tenant_id (optional)"],
        setup: "Register an app in Microsoft Entra ID (Azure AD). Add the redirect URI below and delegated Microsoft Graph permissions (User.Read, Team.ReadBasic.All, Channel.ReadBasic.All, ChannelMessage.Read.All, ChannelMessage.Send). Save the client ID and client secret.",
        redirectUri: this.defaultRedirect("teams"),
        services: ["teams"],
        baseUrl: b.teamsAuth,
      },
      {
        id: "composio",
        name: "Composio",
        kind: "api_key",
        configured: Boolean(this.vault.getSecret("app:composio:api_key")),
        requiredSettings: ["apps.composio.api_key (vault)", "apps.composio.base_url (optional)"],
        setup: "Create an API key in the Composio dashboard and save it here. Uses the Composio v3 API (connected_accounts, tools, tools/execute).",
        services: ["composio"],
        baseUrl: b.composio,
      },
    ];
  }

  setupStatus(): Record<string, any> {
    return {
      providers: this.providerStatuses(),
      settings: {
        googleClientId: this.clientId("google") || null,
        slackClientId: this.clientId("slack") || null,
        teamsClientId: this.clientId("teams") || null,
        googleRedirectUri: this.defaultRedirect("google"),
        slackRedirectUri: this.defaultRedirect("slack"),
        teamsRedirectUri: this.defaultRedirect("teams"),
        composioConfigured: Boolean(this.vault.getSecret("app:composio:api_key")),
      },
    };
  }

  configure(input: Record<string, unknown>): Record<string, any> {
    const provider = String(input.provider ?? "").toLowerCase();
    if (provider === "composio") {
      const key = String(input.apiKey ?? "").trim();
      if (key) this.vault.setSecret("app:composio:api_key", key);
      if (input.baseUrl) this.store.setSetting("apps.composio.base_url", stripTrailing(String(input.baseUrl)));
      this.audit("apps.configured", "Composio API key saved.", { provider });
      this.events.publish("apps.updated", { provider });
      return { provider, configured: true };
    }
    if (!["google", "slack", "teams"].includes(provider)) throw new AppError(400, "Unknown app provider.");
    const p = provider as AppProvider;
    const clientId = String(input.clientId ?? "").trim();
    const clientSecret = String(input.clientSecret ?? "").trim();
    if (!clientId) throw new AppError(400, "Enter the OAuth client ID.");
    if (clientId.length > 300) throw new AppError(400, "The client ID is too long.");
    this.store.setSetting(this.providerConfig(p).clientIdSetting, clientId);
    if (clientSecret) this.vault.setSecret(this.providerConfig(p).clientSecretVault, clientSecret);
    if (input.redirectUri) {
      const u = String(input.redirectUri).trim();
      if (!/^https?:\/\//i.test(u)) throw new AppError(400, "The redirect URI must start with http:// or https://.");
      this.store.setSetting(`apps.${p}.redirect_uri`, u);
    }
    if (!this.vault.getSecret(this.providerConfig(p).clientSecretVault)) throw new AppError(400, "Enter the OAuth client secret.");
    this.audit("apps.configured", `${p} OAuth client saved.`, { provider: p });
    this.events.publish("apps.updated", { provider: p });
    return { provider: p, ...this.setupStatus().providers.find((x: any) => x.id === p) };
  }

  listAccounts(filter: { provider?: string } = {}): Record<string, any>[] {
    const rows = (filter.provider
      ? this.db.prepare(`SELECT * FROM app_accounts WHERE provider = ? ORDER BY is_default DESC, created_at ASC`).all(filter.provider)
      : this.db.prepare(`SELECT * FROM app_accounts ORDER BY provider ASC, is_default DESC, created_at ASC`).all()) as Row[];
    return rows.map((r) => this.accountView(r));
  }

  getAccount(id: string): Record<string, any> {
    return this.accountView(this.accountRow(id));
  }

  private setDefault(provider: string, id: string): void {
    this.db.prepare(`UPDATE app_accounts SET is_default = 0, updated_at = ? WHERE provider = ?`).run(Date.now(), provider);
    this.db.prepare(`UPDATE app_accounts SET is_default = 1, updated_at = ? WHERE id = ?`).run(Date.now(), id);
  }

  defaultAccount(provider: string, toolkit = ""): Row {
    let row = this.db.prepare(`SELECT * FROM app_accounts WHERE provider = ? AND status = 'connected' ${toolkit ? "AND toolkit = ?" : ""} ORDER BY is_default DESC, updated_at DESC LIMIT 1`).get(...(toolkit ? [provider, toolkit] : [provider])) as Row | undefined;
    if (!row && toolkit) row = this.db.prepare(`SELECT * FROM app_accounts WHERE provider = ? AND status = 'connected' ORDER BY is_default DESC, updated_at DESC LIMIT 1`).get(provider) as Row | undefined;
    if (!row) throw new AppError(400, `Connect a ${provider} account first in Connected apps.`);
    return row;
  }

  renameAccount(id: string, patch: Record<string, unknown>): Record<string, any> {
    const row = this.accountRow(id);
    const label = patch.label !== undefined ? String(patch.label ?? "").trim().slice(0, 80) : row.label;
    if (!label) throw new AppError(400, "A label is required.");
    let scopeType = row.scope_type ?? "workspace";
    let scopeId = row.scope_id ?? "";
    if (patch.scope && typeof patch.scope === "object") {
      const sc = patch.scope as Record<string, unknown>;
      if (sc.type !== undefined) scopeType = ["workspace", "bot", "department", "room"].includes(String(sc.type)) ? String(sc.type) : scopeType;
      if (sc.id !== undefined) scopeId = String(sc.id ?? "").trim().slice(0, 120);
    }
    this.db.prepare(`UPDATE app_accounts SET label = ?, scope_type = ?, scope_id = ?, updated_at = ? WHERE id = ?`).run(label, scopeType, scopeId, Date.now(), id);
    if (patch.isDefault === true) this.setDefault(row.provider, id);
    this.audit("app.account_updated", `Account “${label}” updated.`, { accountId: id, provider: row.provider });
    this.events.publish("apps.updated", { provider: row.provider, accountId: id });
    return this.getAccount(id);
  }

  revokeAccount(id: string): { ok: true; provider: string } {
    const row = this.accountRow(id);
    const token = this.loadToken(id);
    // Best-effort provider-side revocation, then always remove local access.
    try {
      if (token?.access_token && row.provider === "google") {
        const b = this.baseUrls();
        void fetch(`${b.googleAuth}/revoke?token=${encodeURIComponent(token.access_token)}`, { method: "POST", signal: AbortSignal.timeout(8000) }).catch(() => undefined);
      }
    } catch {
      // ignore
    }
    try {
      this.vault.deleteSecret(`app:${id}:token`);
    } catch {
      // ignore missing secret
    }
    this.db.prepare(`DELETE FROM app_accounts WHERE id = ?`).run(id);
    this.db.prepare(`DELETE FROM calendar_accounts WHERE account_id = ?`).run(id);
    const chats = this.db.prepare(`SELECT id FROM chat_integrations WHERE account_id = ?`).all(id) as Row[];
    for (const c of chats) {
      this.db.prepare(`DELETE FROM chat_channels WHERE integration_id = ?`).run(c.id);
      this.db.prepare(`DELETE FROM chat_integrations WHERE id = ?`).run(c.id);
    }
    if (row.provider === "composio" && row.external_account_id) {
      // Local revoke only; Composio account deletion is left to the Composio dashboard.
    }
    this.audit("app.revoked", `Account “${row.label}” (${row.provider}) revoked.`, { accountId: id, provider: row.provider });
    this.events.publish("apps.updated", { provider: row.provider, accountId: id });
    return { ok: true, provider: row.provider };
  }

  // ---------- OAuth ----------
  beginOAuth(providerRaw: string, input: Record<string, unknown> = {}): Record<string, any> {
    const provider = String(providerRaw ?? "").toLowerCase() as AppProvider;
    if (!["google", "slack", "teams"].includes(provider)) throw new AppError(400, "Use OAuth only for google, slack or teams.");
    const cfg = this.providerConfig(provider);
    const clientId = this.clientId(provider);
    const clientSecret = this.clientSecret(provider);
    if (!clientId || !clientSecret) {
      throw new AppError(400, `${provider} is not set up yet. Open Connected apps → Setup and save the OAuth client ID and client secret.`);
    }
    const redirectUri = String(input.redirectUri ?? "").trim() || this.defaultRedirect(provider);
    if (!/^https?:\/\//i.test(redirectUri)) throw new AppError(400, "The redirect URI must be an absolute URL.");
    if (input.accountId) {
      const existing = this.accountRow(String(input.accountId));
      if (existing.provider !== provider) throw new AppError(400, "That account belongs to another provider.");
    }
    const label = String(input.label ?? "").trim().slice(0, 80);
    const toolkit = String(input.toolkit ?? "").trim().slice(0, 80);
    const scopes = Array.isArray(input.scopes) && input.scopes.length ? input.scopes.map(String) : cfg.scopes;
    const stateRaw = randomBytes(24).toString("base64url");
    const stateHash = createHash("sha256").update(stateRaw, "utf8").digest("hex");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
    const stateId = randomUUID();
    const now = Date.now();
    const expiresAt = now + 10 * 60_000;
    this.db
      .prepare(`INSERT INTO app_oauth_states (id, state_hash, provider, toolkit, account_id, label, verifier_secret, redirect_uri, payload, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(stateId, stateHash, provider, toolkit, input.accountId ? String(input.accountId) : null, label, `appoauth:${stateId}`, redirectUri, JSON.stringify({ scopes, makeDefault: input.makeDefault === true }), expiresAt, now);
    this.vault.setSecret(`appoauth:${stateId}`, verifier);
    // Opportunistically clean expired states and their verifier secrets.
    const expired = this.db.prepare(`SELECT id FROM app_oauth_states WHERE expires_at < ? AND used_at IS NULL`).all(now - 86_400_000) as Row[];
    for (const e of expired) {
      try { this.vault.deleteSecret(e.verifier_secret); } catch { /* ignore */ }
      this.db.prepare(`DELETE FROM app_oauth_states WHERE id = ?`).run(e.id);
    }
    const url = new URL(cfg.authorizeUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", stateRaw);
    url.searchParams.set("scope", provider === "google" ? scopes.join(" ") : scopes.join(" "));
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (provider === "google") {
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
      url.searchParams.set("include_granted_scopes", "true");
    }
    if (provider === "teams") {
      const tenant = this.setting("apps.teams.tenant_id");
      if (tenant) url.pathname = url.pathname.replace("/common/", `/${encodeURIComponent(tenant)}/`);
    }
    return { provider, authorizeUrl: url.toString(), state: stateRaw, redirectUri, expiresAt, pkce: "S256", scopes };
  }

  private async exchangeCode(provider: AppProvider, code: string, redirectUri: string, verifier: string): Promise<TokenBlob> {
    const cfg = this.providerConfig(provider);
    const clientId = this.clientId(provider);
    const clientSecret = this.clientSecret(provider);
    const body = new URLSearchParams();
    body.set("client_id", clientId);
    body.set("client_secret", clientSecret);
    body.set("code", code);
    body.set("grant_type", "authorization_code");
    body.set("redirect_uri", redirectUri);
    body.set("code_verifier", verifier);
    const res = await this.http(cfg.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: body.toString() });
    if (res.status < 200 || res.status >= 300) this.fail(provider === "google" ? "Google token exchange" : `${provider} token exchange`, res);
    const json = parseJsonSafe(res.text);
    if (!json || typeof json !== "object") throw new AppError(502, "The token endpoint returned an invalid response.");
    if (provider === "slack") {
      if (json.ok === false) throw new AppError(502, `Slack token exchange failed: ${truncate(String(json.error ?? "unknown error"), 160)}`);
      const token = String(json.access_token ?? json.authed_user?.access_token ?? "");
      if (!token) throw new AppError(502, "Slack did not return an access token. Check the bot scopes and redirect URI.");
      return {
        access_token: token,
        scopes: parseScopes(json.scope ?? json.authed_user?.scope),
        token_url: cfg.tokenUrl,
        bot_user_id: String(json.bot_user_id ?? json.authed_user?.id ?? ""),
        team_id: String(json.team?.id ?? ""),
        team_name: String(json.team?.name ?? ""),
        user_id: String(json.authed_user?.id ?? json.user_id ?? ""),
      };
    }
    const accessToken = String(json.access_token ?? "");
    if (!accessToken) throw new AppError(502, `${provider} did not return an access token.`);
    const expiresIn = Number(json.expires_in);
    return {
      access_token: accessToken,
      refresh_token: json.refresh_token ? String(json.refresh_token) : undefined,
      expires_at: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
      scopes: parseScopes(json.scope),
      token_url: cfg.tokenUrl,
    };
  }

  private async refreshToken(account: Row): Promise<TokenBlob> {
    const provider = account.provider as AppProvider;
    const blob = this.loadToken(account.id);
    if (!blob) throw new AppError(401, `The ${provider} account has no stored token. Reconnect it.`);
    if (!blob.refresh_token || !["google", "teams"].includes(provider)) return blob;
    const cfg = this.providerConfig(provider);
    const body = new URLSearchParams();
    body.set("client_id", this.clientId(provider));
    body.set("client_secret", this.clientSecret(provider));
    body.set("refresh_token", blob.refresh_token);
    body.set("grant_type", "refresh_token");
    const res = await this.http(blob.token_url || cfg.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: body.toString() });
    if (res.status < 200 || res.status >= 300) {
      this.db.prepare(`UPDATE app_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?`).run(truncate(res.text, 200), Date.now(), account.id);
      this.events.publish("apps.updated", { provider, accountId: account.id });
      throw new AppError(401, `${provider} token refresh failed. Reconnect the account.`);
    }
    const json = parseJsonSafe(res.text);
    if (!json?.access_token) throw new AppError(401, `${provider} token refresh returned no access token. Reconnect the account.`);
    const next: TokenBlob = {
      ...blob,
      access_token: String(json.access_token),
      refresh_token: json.refresh_token ? String(json.refresh_token) : blob.refresh_token,
      expires_at: Number(json.expires_in) > 0 ? Date.now() + Number(json.expires_in) * 1000 : undefined,
      scopes: json.scope ? parseScopes(json.scope) : blob.scopes,
    };
    this.saveToken(account.id, next);
    return next;
  }

  private async accessToken(account: Row): Promise<string> {
    const blob = this.loadToken(account.id);
    if (!blob) {
      this.db.prepare(`UPDATE app_accounts SET status = 'error', last_error = 'No stored token. Reconnect the account.', updated_at = ? WHERE id = ?`).run(Date.now(), account.id);
      throw new AppError(401, "This account has no stored token. Reconnect it.");
    }
    let token = blob;
    if (blob.expires_at && blob.expires_at - 60_000 < Date.now() && blob.refresh_token) token = await this.refreshToken(account);
    this.db.prepare(`UPDATE app_accounts SET last_used_at = ? WHERE id = ?`).run(Date.now(), account.id);
    return token.access_token;
  }

  private async authorizedFetch(account: Row, url: string, init: RequestInit = {}, service = account.provider): Promise<{ status: number; headers: Headers; text: string }> {
    let token = await this.accessToken(account);
    const doFetch = (t: string) => {
      const headers = new Headers(init.headers ?? {});
      headers.set("Authorization", `Bearer ${t}`);
      headers.set("Accept", headers.get("Accept") ?? "application/json");
      return this.http(url, { ...init, headers });
    };
    let res = await doFetch(token);
    if (res.status === 401) {
      const blob = this.loadToken(account.id);
      if (blob?.refresh_token && ["google", "teams"].includes(account.provider)) {
        const fresh = await this.refreshToken(account);
        token = fresh.access_token;
        res = await doFetch(token);
      }
    }
    if (res.status === 401) {
      this.db.prepare(`UPDATE app_accounts SET status = 'error', last_error = 'Authorization failed. Reconnect the account.', updated_at = ? WHERE id = ?`).run(Date.now(), account.id);
      this.events.publish("apps.updated", { provider: account.provider, accountId: account.id });
      throw new AppError(401, `${service} rejected the stored credentials. Reconnect the account.`);
    }
    return res;
  }

  private async fetchIdentity(provider: AppProvider, token: TokenBlob): Promise<{ externalId: string; label: string }> {
    const b = this.baseUrls();
    try {
      if (provider === "google") {
        const res = await this.http(b.googleUserinfo, { headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" } });
        const json = parseJsonSafe(res.text);
        if (res.status >= 200 && res.status < 300 && json) return { externalId: String(json.sub ?? json.email ?? ""), label: String(json.email ?? json.name ?? "") };
      } else if (provider === "slack") {
        const res = await this.http(`${b.slackApi}/auth.test`, { method: "POST", headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" } });
        const json = parseJsonSafe(res.text);
        if (json?.ok) return { externalId: String(json.team_id ?? token.team_id ?? json.user_id ?? ""), label: String(json.team ?? token.team_name ?? json.user ?? "") };
      } else if (provider === "teams") {
        const res = await this.http(`${b.teamsGraph}/me`, { headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" } });
        const json = parseJsonSafe(res.text);
        if (res.status >= 200 && res.status < 300 && json) return { externalId: String(json.id ?? json.userPrincipalName ?? ""), label: String(json.mail ?? json.userPrincipalName ?? json.displayName ?? "") };
      }
    } catch {
      // Identity lookup is best-effort; the token still proves the connection.
    }
    return { externalId: token.user_id || token.team_id || "", label: token.team_name || "" };
  }

  async completeOAuth(providerRaw: string, stateRaw: string, code: string): Promise<Record<string, any>> {
    const providerInput = String(providerRaw ?? "").toLowerCase();
    if (!stateRaw || !code) throw new AppError(400, "The OAuth callback is missing the state or code parameter.");
    const stateHash = createHash("sha256").update(String(stateRaw), "utf8").digest("hex");
    const st = this.db.prepare(`SELECT * FROM app_oauth_states WHERE state_hash = ?`).get(stateHash) as Row | undefined;
    if (!st) throw new AppError(400, "This sign-in link is invalid. Start the connection again.");
    if (!["google", "slack", "teams"].includes(st.provider) || (providerInput && providerInput !== st.provider)) throw new AppError(400, "This sign-in link is invalid. Start the connection again.");
    const provider = st.provider as AppProvider;
    if (st.used_at) throw new AppError(400, "This sign-in link was already used. Start the connection again.");
    if (Number(st.expires_at) < Date.now()) throw new AppError(400, "This sign-in link has expired. Start the connection again.");
    const mark = this.db.prepare(`UPDATE app_oauth_states SET used_at = ? WHERE id = ? AND used_at IS NULL`).run(Date.now(), st.id);
    if (Number(mark.changes) !== 1) throw new AppError(400, "This sign-in link was already used. Start the connection again.");
    let verifier = "";
    try {
      verifier = this.vault.getSecret(st.verifier_secret) ?? "";
    } catch {
      verifier = "";
    }
    try { this.vault.deleteSecret(st.verifier_secret); } catch { /* ignore */ }
    if (!verifier) throw new AppError(400, "This sign-in link is invalid. Start the connection again.");
    let payload: Record<string, any> = {};
    try { payload = JSON.parse(st.payload ?? "{}"); } catch { payload = {}; }
    const token = await this.exchangeCode(provider, String(code), st.redirect_uri, verifier);
    const identity = await this.fetchIdentity(provider, token);
    if (!token.user_id && (provider === "teams" || provider === "slack")) token.user_id = identity.externalId;
    if (!token.bot_user_id && provider === "teams") token.bot_user_id = identity.externalId;
    const now = Date.now();
    let accountId: string = st.account_id ?? "";
    const label = String(st.label || identity.label || `${provider} account`).slice(0, 80);
    if (accountId) {
      const existing = this.accountRow(accountId);
      if (existing.provider !== provider) throw new AppError(400, "That account belongs to another provider.");
      this.db
        .prepare(`UPDATE app_accounts SET status = 'connected', label = ?, external_account_id = ?, scopes = ?, last_error = '', updated_at = ? WHERE id = ?`)
        .run(st.label ? label : existing.label || label, identity.externalId || existing.external_account_id, JSON.stringify(token.scopes ?? []), now, accountId);
    } else {
      accountId = randomUUID();
      const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM app_accounts WHERE provider = ? AND status = 'connected'`).get(provider) as Row).c;
      this.db
        .prepare(`INSERT INTO app_accounts (id, provider, toolkit, label, external_account_id, scopes, scope_type, scope_id, status, is_default, last_error, created_at, updated_at) VALUES (?, ?, '', ?, ?, ?, 'workspace', '', 'connected', ?, '', ?, ?)`)
        .run(accountId, provider, label, identity.externalId, JSON.stringify(token.scopes ?? []), count === 0 ? 1 : 0, now, now);
      if (payload.makeDefault) this.setDefault(provider, accountId);
    }
    this.saveToken(accountId, token);
    const account = this.accountRow(accountId);
    if (provider === "google") this.ensureGoogleCalendar(account);
    if (provider === "slack" || provider === "teams") this.ensureChatIntegration(account, token);
    this.audit("app.connected", `${provider} account “${account.label}” connected.`, { accountId, provider, scopes: token.scopes ?? [] });
    this.events.publish("apps.updated", { provider, accountId });
    return { account: this.getAccount(accountId), provider };
  }

  // ---------- Config status/run tool helper ----------
  integrationStatus(): Record<string, any> {
    const statuses = this.providerStatuses();
    const accounts = this.listAccounts();
    const chats = this.chatList();
    const calendars = this.calendarList();
    return {
      providers: statuses,
      accounts,
      gmailConnected: accounts.some((a) => a.provider === "google" && a.status === "connected"),
      calendarConnected: calendars.some((c) => c.status === "connected"),
      chatConnected: chats.some((c) => c.status === "connected"),
      composioConnected: accounts.some((a) => a.provider === "composio" && a.status === "connected"),
      note: statuses.every((s) => !s.configured) ? "No app provider is configured yet. Add keys in Connected apps → Setup." : "",
    };
  }

  // ---------- Composio ----------
  private requireComposio(): string {
    const key = this.vault.getSecret("app:composio:api_key");
    if (!key) throw new AppError(400, "Composio is not configured. Save your Composio API key in Connected apps → Setup.");
    return key;
  }

  private async composioFetch(path: string, init: RequestInit = {}): Promise<any> {
    const key = this.requireComposio();
    const headers = new Headers(init.headers ?? {});
    headers.set("x-api-key", key);
    headers.set("Accept", "application/json");
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const res = await this.http(`${this.baseUrls().composio}${path}`, { ...init, headers });
    const json = parseJsonSafe(res.text);
    if (res.status < 200 || res.status >= 300) this.fail("Composio", res);
    return json ?? {};
  }

  async composioConnectAsync(input: Record<string, unknown>): Promise<Record<string, any>> {
    this.requireComposio();
    const toolkit = String(input.toolkit ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 80);
    if (!toolkit) throw new AppError(400, "Composio needs a toolkit slug (for example gmail or github).");
    const label = String(input.label ?? toolkit).trim().slice(0, 80) || toolkit;
    let accountId = input.accountId ? String(input.accountId) : "";
    if (accountId) {
      const existing = this.accountRow(accountId);
      if (existing.provider !== "composio") throw new AppError(400, "That account is not a Composio account.");
    }
    const userId = String(input.userId ?? "opencrew-owner").trim().slice(0, 120);
    const body: Record<string, unknown> = { toolkit_slug: toolkit, user_id: userId, callback_url: `http://127.0.0.1:${this.port}/api/apps/composio/callback` };
    if (input.authConfigId) body.auth_config_id = String(input.authConfigId);
    if (input.redirectUrl && /^https?:\/\//i.test(String(input.redirectUrl))) body.callback_url = String(input.redirectUrl);
    const json = await this.composioFetch(`/api/v3/connected_accounts/link`, { method: "POST", body: JSON.stringify(body) });
    const redirectUrl = String(json.redirect_url ?? json.redirectUrl ?? json.redirect_uri ?? "");
    const externalId = String(json.id ?? json.connected_account_id ?? json.connectedAccountId ?? "");
    if (!redirectUrl) throw new AppError(502, "Composio did not return a sign-in URL. Check the toolkit slug and auth config.");
    const now = Date.now();
    const state = String(json.status ?? "pending").toLowerCase();
    const status = state.includes("active") || state.includes("connect") ? "connected" : "pending";
    if (!accountId) {
      accountId = randomUUID();
      const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM app_accounts WHERE provider = 'composio' AND status = 'connected'`).get() as Row).c;
      this.db
        .prepare(`INSERT INTO app_accounts (id, provider, toolkit, label, external_account_id, scopes, scope_type, scope_id, status, is_default, last_error, created_at, updated_at) VALUES (?, 'composio', ?, ?, ?, '[]', 'workspace', '', ?, ?, '', ?, ?)`)
        .run(accountId, toolkit, label, externalId, status, count === 0 && status === "connected" ? 1 : 0, now, now);
    } else {
      this.db.prepare(`UPDATE app_accounts SET toolkit = ?, external_account_id = ?, status = ?, last_error = '', updated_at = ? WHERE id = ?`).run(toolkit, externalId, status, now, accountId);
    }
    this.audit("app.composio_link_started", `Composio link started for toolkit ${toolkit}.`, { accountId, toolkit, userId });
    this.events.publish("apps.updated", { provider: "composio", accountId });
    return { account: this.getAccount(accountId), redirectUrl, externalAccountId: externalId, status };
  }

  async composioSyncAccount(accountId: string): Promise<Record<string, any>> {
    const account = this.accountRow(accountId);
    if (account.provider !== "composio") throw new AppError(400, "Not a Composio account.");
    if (!account.external_account_id) throw new AppError(400, "This Composio account has no connected account id. Start the connection again.");
    const json = await this.composioFetch(`/api/v3/connected_accounts/${encodeURIComponent(account.external_account_id)}`);
    const state = String(json.status ?? "").toLowerCase();
    const status = state.includes("active") || state.includes("connect") ? "connected" : state.includes("fail") || state.includes("error") || state.includes("expired") ? "error" : "pending";
    const toolkit = String(json.toolkit?.slug ?? json.toolkit_slug ?? account.toolkit ?? "");
    const now = Date.now();
    this.db.prepare(`UPDATE app_accounts SET status = ?, toolkit = ?, last_error = ?, updated_at = ? WHERE id = ?`).run(status, toolkit, status === "error" ? `Composio status: ${truncate(state, 80)}` : "", now, accountId);
    if (status === "connected" && Number(account.is_default) === 0) {
      const hasDefault = this.db.prepare(`SELECT id FROM app_accounts WHERE provider = 'composio' AND is_default = 1 AND status = 'connected'`).get() as Row | undefined;
      if (!hasDefault) this.setDefault("composio", accountId);
    }
    this.events.publish("apps.updated", { provider: "composio", accountId });
    return this.getAccount(accountId);
  }

  async composioTools(toolkit: string, refresh = false): Promise<Record<string, any>[]> {
    this.requireComposio();
    const slug = String(toolkit ?? "").trim().toLowerCase().slice(0, 80);
    if (!refresh) {
      const cached = this.db.prepare(`SELECT tools FROM app_tool_cache WHERE provider = 'composio' AND toolkit = ?`).get(slug) as Row | undefined;
      if (cached && Date.now() - Number(cached.fetched_at) < 10 * 60_000) {
        const parsed = parseJsonSafe(cached.tools);
        if (Array.isArray(parsed) && parsed.length) return parsed;
      }
    }
    const query = slug ? `?toolkit_slug=${encodeURIComponent(slug)}&limit=100` : `?limit=100`;
    const json = await this.composioFetch(`/api/v3/tools${query}`);
    const items: any[] = Array.isArray(json.items) ? json.items : Array.isArray(json.tools) ? json.tools : Array.isArray(json) ? json : [];
    const tools = items.map((t: any) => ({
      slug: String(t.slug ?? t.name ?? ""),
      name: String(t.name ?? t.slug ?? ""),
      toolkit: String(t.toolkit?.slug ?? t.toolkit_slug ?? slug ?? ""),
      description: truncate(String(t.description ?? ""), 500),
      inputParameters: t.input_parameters ?? t.inputParameters ?? null,
    })).filter((t) => t.slug);
    this.db.prepare(`INSERT INTO app_tool_cache (provider, toolkit, tools, fetched_at) VALUES ('composio', ?, ?, ?) ON CONFLICT(provider, toolkit) DO UPDATE SET tools = excluded.tools, fetched_at = excluded.fetched_at`).run(slug, JSON.stringify(tools), Date.now());
    return tools;
  }

  // ---------- Gmail ----------
  private gmailAccount(accountId?: string): Row {
    const account = accountId ? this.accountRow(accountId) : this.defaultAccount("google");
    if (account.provider !== "google") throw new AppError(400, "Gmail needs a connected Google account.");
    return account;
  }

  private gmailHeaders(payload: any): Record<string, string> {
    const out: Record<string, string> = {};
    for (const h of Array.isArray(payload?.headers) ? payload.headers : []) {
      const name = String(h.name ?? "").toLowerCase();
      if (name && out[name] === undefined) out[name] = String(h.value ?? "");
    }
    return out;
  }

  private gmailCategory(labelIds: string[]): string {
    const map: Record<string, string> = { CATEGORY_PERSONAL: "personal", CATEGORY_SOCIAL: "social", CATEGORY_PROMOTIONS: "promotions", CATEGORY_UPDATES: "updates", CATEGORY_FORUMS: "forums" };
    for (const l of labelIds) if (map[l]) return map[l];
    return "primary";
  }

  classifyMessage(msg: Record<string, any>, rules: Record<string, any>[]): Record<string, any> {
    const haystack = `${msg.from ?? ""} ${msg.to ?? ""} ${msg.subject ?? ""} ${msg.snippet ?? ""}`.toLowerCase();
    const labels: string[] = Array.isArray(msg.labelIds) ? msg.labelIds.map(String) : [];
    const category = this.gmailCategory(labels);
    let matched: Record<string, any> | null = null;
    for (const rule of rules.filter((r) => r.enabled !== false).sort((a, b) => Number(a.priority) - Number(b.priority))) {
      const tokens = String(rule.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const queryOk = tokens.length === 0 || tokens.every((t) => haystack.includes(t));
      const labelOk = !rule.label || labels.includes(rule.label) || (rule.label === category);
      const categoryOk = !rule.category || rule.category === category;
      if (queryOk && labelOk && categoryOk) {
        matched = rule;
        break;
      }
    }
    return {
      ruleId: matched?.id ?? null,
      ruleName: matched?.name ?? "",
      priority: matched ? Number(matched.priority) : 999,
      category: matched?.category || category,
      archive: matched ? Boolean(matched.archive) : false,
      markRead: matched ? Boolean(matched.markRead ?? matched.mark_read) : false,
    };
  }

  gmailRules(): Record<string, any>[] {
    return (this.db.prepare(`SELECT * FROM gmail_rules ORDER BY priority ASC, created_at ASC`).all() as Row[]).map((r) => ({
      id: r.id,
      name: r.name,
      query: r.query,
      label: r.label,
      category: r.category,
      archive: Boolean(r.archive),
      markRead: Boolean(r.mark_read),
      priority: Number(r.priority),
      enabled: Boolean(r.enabled),
      createdAt: r.created_at,
    }));
  }

  saveGmailRule(input: Record<string, unknown>, id?: string): Record<string, any> {
    const name = String(input.name ?? "").trim().slice(0, 100);
    if (!name) throw new AppError(400, "A rule needs a name.");
    const query = String(input.query ?? "").trim().slice(0, 500);
    const label = String(input.label ?? "").trim().slice(0, 80);
    const category = String(input.category ?? "").trim().toLowerCase().slice(0, 40);
    if (!query && !label && !category) throw new AppError(400, "A rule needs a search query, a label, or a category to match.");
    const priority = Number.isFinite(Number(input.priority)) ? Math.max(1, Math.min(1000, Math.floor(Number(input.priority)))) : 100;
    const now = Date.now();
    if (id) {
      const row = this.db.prepare(`SELECT id FROM gmail_rules WHERE id = ?`).get(id);
      if (!row) throw new AppError(404, "Gmail rule not found.");
      this.db.prepare(`UPDATE gmail_rules SET name = ?, query = ?, label = ?, category = ?, archive = ?, mark_read = ?, priority = ?, enabled = ? WHERE id = ?`).run(name, query, label, category, input.archive ? 1 : 0, input.markRead ? 1 : 0, priority, input.enabled === false ? 0 : 1, id);
    } else {
      id = randomUUID();
      this.db.prepare(`INSERT INTO gmail_rules (id, name, query, label, category, archive, mark_read, priority, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, name, query, label, category, input.archive ? 1 : 0, input.markRead ? 1 : 0, priority, input.enabled === false ? 0 : 1, now);
    }
    this.audit("gmail.rule_saved", `Gmail rule “${name}” saved.`, { ruleId: id });
    this.events.publish("apps.updated", { provider: "google", area: "gmail_rule", ruleId: id });
    return this.gmailRules().find((r) => r.id === id)!;
  }

  deleteGmailRule(id: string): { ok: true } {
    const row = this.db.prepare(`SELECT name FROM gmail_rules WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Gmail rule not found.");
    this.db.prepare(`DELETE FROM gmail_rules WHERE id = ?`).run(id);
    this.audit("gmail.rule_deleted", `Gmail rule “${row.name}” deleted.`, { ruleId: id });
    return { ok: true };
  }

  async gmailSync(input: { accountId?: string; maxResults?: number; q?: string } = {}): Promise<Record<string, any>> {
    const account = this.gmailAccount(input.accountId);
    const b = this.baseUrls();
    const rules = this.gmailRules();
    const max = Math.max(1, Math.min(50, Number(input.maxResults) || 20));
    const q = String(input.q ?? "").trim().slice(0, 300);
    const params = new URLSearchParams({ maxResults: String(max) });
    if (q) params.set("q", q);
    const listRes = await this.authorizedFetch(account, `${b.gmail}/users/me/messages?${params.toString()}`, {}, "Gmail");
    if (listRes.status < 200 || listRes.status >= 300) this.fail("Gmail", listRes);
    const list = parseJsonSafe(listRes.text) ?? {};
    const ids: string[] = (Array.isArray(list.messages) ? list.messages : []).map((m: any) => String(m.id)).slice(0, max);
    const messages: Record<string, any>[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        try {
          const res = await this.authorizedFetch(account, `${b.gmail}/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`, {}, "Gmail");
          if (res.status < 200 || res.status >= 300) continue;
          const m = parseJsonSafe(res.text) ?? {};
          const h = this.gmailHeaders(m.payload);
          const labelIds = (Array.isArray(m.labelIds) ? m.labelIds : []).map(String);
          const item = {
            id: String(m.id ?? id),
            threadId: String(m.threadId ?? ""),
            from: h.from ?? "",
            to: h.to ?? "",
            subject: h.subject ?? "(no subject)",
            date: h.date ?? "",
            timestamp: Number(m.internalDate) || Date.parse(h.date ?? "") || 0,
            snippet: String(m.snippet ?? ""),
            labelIds,
            unread: labelIds.includes("UNREAD"),
            classification: {},
          };
          item.classification = this.classifyMessage(item, rules);
          messages.push(item);
        } catch {
          // skip individual message failures; list still returns the rest
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, Math.max(1, ids.length)) }, () => worker()));
    messages.sort((a, b2) => {
      const p = Number(a.classification.priority) - Number(b2.classification.priority);
      if (p !== 0) return p;
      if (a.unread !== b2.unread) return a.unread ? -1 : 1;
      return b2.timestamp - a.timestamp;
    });
    this.db.prepare(`UPDATE app_accounts SET last_used_at = ? WHERE id = ?`).run(Date.now(), account.id);
    return { accountId: account.id, accountLabel: account.label, query: q, messages, rules, total: messages.length };
  }

  async gmailGetMessage(accountId: string | undefined, messageId: string): Promise<Record<string, any>> {
    const account = this.gmailAccount(accountId);
    const b = this.baseUrls();
    const res = await this.authorizedFetch(account, `${b.gmail}/users/me/messages/${encodeURIComponent(messageId)}?format=full`, {}, "Gmail");
    if (res.status < 200 || res.status >= 300) this.fail("Gmail", res);
    const m = parseJsonSafe(res.text) ?? {};
    const h = this.gmailHeaders(m.payload);
    const collect = (part: any, out: { text: string; html: string }): void => {
      if (!part) return;
      const data = part.body?.data;
      if (typeof data === "string" && data) {
        const decoded = Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        if (part.mimeType === "text/html") out.html += decoded;
        else if (part.mimeType === "text/plain" || !part.mimeType) out.text += decoded;
      }
      for (const p of Array.isArray(part.parts) ? part.parts : []) collect(p, out);
    };
    const body = { text: "", html: "" };
    collect(m.payload, body);
    if (!body.text && typeof m.payload?.body?.data === "string") {
      body.text = Buffer.from(m.payload.body.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    }
    const labelIds = (Array.isArray(m.labelIds) ? m.labelIds : []).map(String);
    const msg = { id: String(m.id ?? messageId), threadId: String(m.threadId ?? ""), from: h.from ?? "", to: h.to ?? "", cc: h.cc ?? "", subject: h.subject ?? "(no subject)", date: h.date ?? "", labelIds, unread: labelIds.includes("UNREAD"), snippet: String(m.snippet ?? "") };
    return { message: { ...msg, bodyText: redactSecrets(body.text.slice(0, 50_000)), bodyHtml: body.html.slice(0, 50_000), classification: this.classifyMessage(msg, this.gmailRules()) } };
  }

  async gmailApplyRule(accountId: string | undefined, messageId: string, input: { archive?: boolean; markRead?: boolean; approve?: boolean }): Promise<Record<string, any>> {
    if (input.approve !== true) throw new AppError(400, "Changing a Gmail message requires explicit approval (set approve: true).");
    const account = this.gmailAccount(accountId);
    const b = this.baseUrls();
    const remove: string[] = [];
    if (input.archive) remove.push("INBOX");
    if (input.markRead) remove.push("UNREAD");
    if (!remove.length) throw new AppError(400, "Choose archive and/or markRead.");
    const res = await this.authorizedFetch(account, `${b.gmail}/users/me/messages/${encodeURIComponent(messageId)}/modify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ removeLabelIds: remove }) }, "Gmail");
    if (res.status < 200 || res.status >= 300) this.fail("Gmail", res);
    const out = parseJsonSafe(res.text) ?? {};
    this.audit("gmail.message_modified", `Gmail message ${messageId} modified after approval.`, { accountId: account.id, messageId, remove });
    return { ok: true, messageId, removed: remove, labelIds: out.labelIds ?? [] };
  }

  private draftView(r: Row): Record<string, any> {
    return {
      id: r.id,
      accountId: r.account_id,
      threadId: r.thread_id ?? "",
      inReplyTo: r.in_reply_to ?? "",
      to: r.to_addr ?? "",
      subject: r.subject ?? "",
      body: r.body ?? "",
      externalDraftId: r.external_draft_id ?? "",
      externalMessageId: r.external_message_id ?? "",
      status: r.status,
      approvedBy: r.approved_by ?? "",
      idempotencyKey: r.idempotency_key ?? "",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      sentAt: r.sent_at ?? null,
    };
  }

  private gmailRaw(to: string, subject: string, body: string, threadId?: string, inReplyTo?: string): string {
    const lines = [`To: ${to.replace(/[\r\n]/g, "")}`, `Subject: ${subject.replace(/[\r\n]/g, "")}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit"];
    if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo.replace(/[\r\n]/g, "")}`);
    const raw = `${lines.join("\r\n")}\r\n\r\n${body}`;
    return Buffer.from(raw, "utf8").toString("base64url");
  }

  private validateEmailList(raw: unknown): string {
    const list = String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!list.length) throw new AppError(400, "Enter at least one recipient email address.");
    for (const addr of list) if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr) && !/^[^\s@<>]+@[^\s@<>]+$/.test(addr)) throw new AppError(400, `“${addr.slice(0, 80)}” is not a valid email address.`);
    return list.join(", ");
  }

  gmailDrafts(): Record<string, any>[] {
    return (this.db.prepare(`SELECT * FROM gmail_drafts ORDER BY created_at DESC`).all() as Row[]).map((r) => this.draftView(r));
  }

  async gmailCreateDraft(input: Record<string, unknown>): Promise<Record<string, any>> {
    const account = this.gmailAccount(input.accountId ? String(input.accountId) : undefined);
    const to = this.validateEmailList(input.to);
    const subject = String(input.subject ?? "").trim().slice(0, 500);
    const body = String(input.body ?? "");
    if (!body.trim()) throw new AppError(400, "The email body cannot be empty.");
    if (body.length > 100_000) throw new AppError(400, "The email body is too long (limit 100000 characters).");
    const idempotencyKey = String(input.idempotencyKey ?? "").trim().slice(0, 120);
    if (idempotencyKey) {
      const existing = this.db.prepare(`SELECT * FROM gmail_drafts WHERE account_id = ? AND idempotency_key = ?`).get(account.id, idempotencyKey) as Row | undefined;
      if (existing) return { draft: this.draftView(existing), duplicate: true };
    }
    const threadId = String(input.threadId ?? "").trim().slice(0, 120);
    const inReplyTo = String(input.inReplyTo ?? "").trim().slice(0, 200);
    const raw = this.gmailRaw(to, subject, body, threadId, inReplyTo);
    const b = this.baseUrls();
    let externalDraftId = "";
    if (input.syncToGmail !== false) {
      const payload: Record<string, unknown> = { message: { raw } };
      if (threadId) (payload.message as Record<string, unknown>).threadId = threadId;
      const res = await this.authorizedFetch(account, `${b.gmail}/users/me/drafts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }, "Gmail");
      if (res.status < 200 || res.status >= 300) this.fail("Gmail", res);
      const out = parseJsonSafe(res.text) ?? {};
      externalDraftId = String(out.id ?? out.message?.id ?? "");
    }
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO gmail_drafts (id, account_id, thread_id, in_reply_to, to_addr, subject, body, external_draft_id, status, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`)
      .run(id, account.id, threadId, inReplyTo, to, subject, body, externalDraftId, idempotencyKey, now, now);
    this.audit("gmail.draft_created", `Gmail draft created for ${to.slice(0, 80)}.`, { draftId: id, accountId: account.id, synced: Boolean(externalDraftId) });
    this.events.publish("apps.updated", { provider: "google", area: "gmail_draft", draftId: id });
    return { draft: this.draftView(this.db.prepare(`SELECT * FROM gmail_drafts WHERE id = ?`).get(id) as Row), syncedToGmail: Boolean(externalDraftId) };
  }

  private draftRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM gmail_drafts WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Gmail draft not found.");
    return row;
  }

  gmailUpdateDraft(id: string, patch: Record<string, unknown>): Record<string, any> {
    const row = this.draftRow(id);
    if (row.status !== "draft") throw new AppError(400, "This draft was already sent and cannot be edited.");
    const to = patch.to !== undefined ? this.validateEmailList(patch.to) : row.to_addr;
    const subject = patch.subject !== undefined ? String(patch.subject ?? "").trim().slice(0, 500) : row.subject;
    const body = patch.body !== undefined ? String(patch.body ?? "") : row.body;
    if (!body.trim()) throw new AppError(400, "The email body cannot be empty.");
    this.db.prepare(`UPDATE gmail_drafts SET to_addr = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?`).run(to, subject, body, Date.now(), id);
    return this.draftView(this.draftRow(id));
  }

  async gmailDeleteDraft(id: string): Promise<{ ok: true }> {
    const row = this.draftRow(id);
    if (row.status === "sent") throw new AppError(400, "A sent email cannot be deleted.");
    if (row.external_draft_id) {
      try {
        const account = this.gmailAccount(row.account_id);
        await this.authorizedFetch(account, `${this.baseUrls().gmail}/users/me/drafts/${encodeURIComponent(row.external_draft_id)}`, { method: "DELETE" }, "Gmail");
      } catch {
        // The local draft is removed even if Gmail already dropped the remote draft.
      }
    }
    this.db.prepare(`DELETE FROM gmail_drafts WHERE id = ?`).run(id);
    this.audit("gmail.draft_deleted", "Gmail draft deleted.", { draftId: id });
    return { ok: true };
  }

  async gmailSendDraft(id: string, input: { approve?: boolean } = {}): Promise<Record<string, any>> {
    if (input.approve !== true) throw new AppError(400, "Sending an email needs explicit approval (set approve: true). Review the recipient, subject and body first.");
    const row = this.draftRow(id);
    if (row.status === "sent") throw new AppError(409, "This draft was already sent.");
    if (row.status === "sending") throw new AppError(409, "This draft is already being sent.");
    const account = this.gmailAccount(row.account_id);
    this.db.prepare(`UPDATE gmail_drafts SET status = 'sending', updated_at = ? WHERE id = ?`).run(Date.now(), id);
    try {
      const payload: Record<string, unknown> = { raw: this.gmailRaw(row.to_addr, row.subject, row.body, row.thread_id, row.in_reply_to) };
      if (row.thread_id) payload.threadId = row.thread_id;
      const res = await this.authorizedFetch(account, `${this.baseUrls().gmail}/users/me/messages/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }, "Gmail");
      if (res.status < 200 || res.status >= 300) this.fail("Gmail", res);
      const out = parseJsonSafe(res.text) ?? {};
      const now = Date.now();
      this.db.prepare(`UPDATE gmail_drafts SET status = 'sent', approved_by = 'owner', external_message_id = ?, thread_id = ?, sent_at = ?, updated_at = ? WHERE id = ?`).run(String(out.id ?? ""), String(out.threadId ?? row.thread_id ?? ""), now, now, id);
      if (row.external_draft_id) {
        try {
          await this.authorizedFetch(account, `${this.baseUrls().gmail}/users/me/drafts/${encodeURIComponent(row.external_draft_id)}`, { method: "DELETE" }, "Gmail");
        } catch {
          // best-effort cleanup of the Gmail draft
        }
      }
      this.audit("gmail.sent", `Email sent to ${row.to_addr.slice(0, 80)} after owner approval.`, { draftId: id, accountId: account.id, messageId: out.id ?? "" });
      this.events.publish("apps.updated", { provider: "google", area: "gmail_draft", draftId: id, sent: true });
      return { ok: true, draft: this.draftView(this.draftRow(id)) };
    } catch (err) {
      this.db.prepare(`UPDATE gmail_drafts SET status = 'draft', updated_at = ? WHERE id = ?`).run(Date.now(), id);
      throw err;
    }
  }

  // ---------- Calendar ----------
  private ensureGoogleCalendar(account: Row): Row {
    let row = this.db.prepare(`SELECT * FROM calendar_accounts WHERE provider = 'google' AND account_id = ?`).get(account.id) as Row | undefined;
    if (row) return row;
    const id = randomUUID();
    const now = Date.now();
    const tz = validateTimezone(this.setting("calendar.default_timezone", "UTC"));
    this.db
      .prepare(`INSERT INTO calendar_accounts (id, provider, account_id, label, caldav_url, username, principal_url, calendar_url, calendar_name, timezone, status, last_error, created_at, updated_at) VALUES (?, 'google', ?, ?, '', '', '', ?, 'primary', ?, 'connected', '', ?, ?)`)
      .run(id, account.id, account.label || "Google Calendar", `${this.baseUrls().gcal}/calendars/primary`, tz, now, now);
    return this.db.prepare(`SELECT * FROM calendar_accounts WHERE id = ?`).get(id) as Row;
  }

  private calendarView(r: Row): Record<string, any> {
    const account = r.account_id ? this.db.prepare(`SELECT label, status FROM app_accounts WHERE id = ?`).get(r.account_id) as Row | undefined : undefined;
    return {
      id: r.id,
      provider: r.provider,
      accountId: r.account_id ?? null,
      label: r.label ?? "",
      caldavUrl: r.caldav_url ?? "",
      username: r.username ?? "",
      calendarUrl: r.calendar_url ?? "",
      calendarName: r.calendar_name ?? "",
      timezone: r.timezone || "UTC",
      status: r.provider === "google" ? (account?.status === "connected" ? "connected" : account ? "error" : "disconnected") : r.status,
      lastError: r.last_error || "",
      accountStatus: account?.status ?? null,
      supportsWrites: true,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  calendarList(): Record<string, any>[] {
    const googleAccounts = this.db.prepare(`SELECT * FROM app_accounts WHERE provider = 'google'`).all() as Row[];
    for (const a of googleAccounts) this.ensureGoogleCalendar(a);
    return (this.db.prepare(`SELECT * FROM calendar_accounts ORDER BY created_at ASC`).all() as Row[]).map((r) => this.calendarView(r));
  }

  private calendarRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM calendar_accounts WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Calendar not found.");
    return row;
  }

  updateCalendar(id: string, patch: Record<string, unknown>): Record<string, any> {
    const row = this.calendarRow(id);
    const label = patch.label !== undefined ? String(patch.label ?? "").trim().slice(0, 80) : row.label;
    const timezone = patch.timezone !== undefined ? validateTimezone(String(patch.timezone ?? "UTC")) : row.timezone;
    const calendarName = patch.calendarName !== undefined ? String(patch.calendarName ?? "").trim().slice(0, 120) : row.calendar_name;
    let calendarUrl = row.calendar_url;
    if (patch.calendarUrl !== undefined) {
      const raw = String(patch.calendarUrl ?? "").trim();
      if (raw && !/^https?:\/\//i.test(raw)) throw new AppError(400, "Calendar URL must start with http:// or https://.");
      calendarUrl = raw;
    }
    this.db.prepare(`UPDATE calendar_accounts SET label = ?, timezone = ?, calendar_name = ?, calendar_url = ?, updated_at = ? WHERE id = ?`).run(label || row.label, timezone, calendarName, calendarUrl, Date.now(), id);
    this.audit("calendar.updated", `Calendar “${label || row.label}” settings updated.`, { calendarId: id, timezone });
    this.events.publish("apps.updated", { area: "calendar", calendarId: id });
    return this.calendarView(this.calendarRow(id));
  }

  deleteCalendar(id: string): { ok: true } {
    const row = this.calendarRow(id);
    if (row.provider !== "google") {
      try { this.vault.deleteSecret(`calendar:${id}:password`); } catch { /* ignore */ }
    }
    this.db.prepare(`DELETE FROM calendar_events_cache WHERE calendar_id = ?`).run(id);
    this.db.prepare(`DELETE FROM calendar_accounts WHERE id = ?`).run(id);
    this.audit("calendar.deleted", `Calendar “${row.label}” removed.`, { calendarId: id });
    this.events.publish("apps.updated", { area: "calendar", calendarId: id });
    return { ok: true };
  }

  private caldavAuthHeader(id: string, username: string): string {
    const password = this.vault.getSecret(`calendar:${id}:password`);
    if (!password) throw new AppError(400, "This iCloud/CalDAV calendar has no stored password. Reconnect it.");
    return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  }

  async configureCaldav(input: Record<string, unknown>, existingId?: string): Promise<Record<string, any>> {
    const label = String(input.label ?? "").trim().slice(0, 80) || "iCloud Calendar";
    const urlRaw = String(input.caldavUrl ?? "").trim();
    if (!/^https?:\/\//i.test(urlRaw)) throw new AppError(400, "Enter the CalDAV server URL (for iCloud: https://caldav.icloud.com/).");
    const url = urlRaw.endsWith("/") ? urlRaw : `${urlRaw}/`;
    const username = String(input.username ?? "").trim().slice(0, 200);
    if (!username) throw new AppError(400, "Enter the Apple ID / CalDAV username.");
    const timezone = validateTimezone(String(input.timezone ?? "UTC"));
    const id = existingId ?? randomUUID();
    const password = String(input.password ?? "");
    if (password) this.vault.setSecret(`calendar:${id}:password`, password);
    if (!this.vault.getSecret(`calendar:${id}:password`)) throw new AppError(400, "Enter the app-specific password.");
    const now = Date.now();
    if (!existingId) {
      this.db
        .prepare(`INSERT INTO calendar_accounts (id, provider, account_id, label, caldav_url, username, timezone, status, last_error, created_at, updated_at) VALUES (?, 'icloud', NULL, ?, ?, ?, ?, 'connecting', '', ?, ?)`)
        .run(id, label, url, username, timezone, now, now);
    } else {
      this.db.prepare(`UPDATE calendar_accounts SET label = ?, caldav_url = ?, username = ?, timezone = ?, status = 'connecting', last_error = '', updated_at = ? WHERE id = ?`).run(label, url, username, timezone, now, id);
    }
    try {
      const discovered = await this.discoverCaldav(id, url, username);
      this.db
        .prepare(`UPDATE calendar_accounts SET principal_url = ?, calendar_url = ?, calendar_name = ?, status = 'connected', last_error = '', updated_at = ? WHERE id = ?`)
        .run(discovered.principalUrl, discovered.calendarUrl, discovered.calendarName, Date.now(), id);
      this.audit("calendar.caldav_connected", `CalDAV calendar “${label}” connected.`, { calendarId: id, host: new URL(url).host });
      this.events.publish("apps.updated", { area: "calendar", calendarId: id });
      return { calendar: this.calendarView(this.calendarRow(id)), discovered };
    } catch (err) {
      const message = truncate(err instanceof Error ? err.message : "CalDAV connection failed.", 240);
      this.db.prepare(`UPDATE calendar_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?`).run(message, Date.now(), id);
      this.events.publish("apps.updated", { area: "calendar", calendarId: id });
      throw err instanceof AppError ? err : new AppError(502, `CalDAV connection failed: ${message}`);
    }
  }

  private async discoverCaldav(id: string, url: string, username: string): Promise<{ principalUrl: string; calendarUrl: string; calendarName: string }> {
    const auth = this.caldavAuthHeader(id, username);
    const propfind = async (target: string, depth: string, body: string) => {
      const res = await this.http(target, { method: "PROPFIND", headers: { Authorization: auth, Depth: depth, "Content-Type": "application/xml; charset=utf-8", Accept: "application/xml" }, body, timeoutMs: 15_000 });
      if (res.status !== 207 && !(res.status >= 200 && res.status < 300)) this.fail("CalDAV", res);
      return res;
    };
    const hrefs = (xml: string): string[] => Array.from(xml.matchAll(/<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/gi)).map((m) => m[1].trim());
    const resolve = (base: string, href: string): string => {
      try { return new URL(href, base).toString(); } catch { return href; }
    };
    const principalBody = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/><d:calendar-home-set xmlns:c="urn:ietf:params:xml:ns:caldav"/></d:prop></d:propfind>`;
    const p0 = await propfind(url, "0", principalBody);
    let principalUrl = "";
    const principalMatch = /<(?:[a-z0-9]+:)?current-user-principal[^>]*>[\s\S]*?<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/i.exec(p0.text);
    if (principalMatch) principalUrl = resolve(url, principalMatch[1].trim());
    let homeUrl = "";
    const homeMatch = /<(?:[a-z0-9]+:)?calendar-home-set[^>]*>[\s\S]*?<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/i.exec(p0.text);
    if (homeMatch) homeUrl = resolve(principalUrl || url, homeMatch[1].trim());
    if (!principalUrl) principalUrl = url;
    if (!homeUrl) {
      const homeBody = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/><d:resourcetype/><d:displayname/></d:prop></d:propfind>`;
      const p1 = await propfind(principalUrl, "0", homeBody);
      const hm = /<(?:[a-z0-9]+:)?calendar-home-set[^>]*>[\s\S]*?<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/i.exec(p1.text);
      if (hm) homeUrl = resolve(principalUrl, hm[1].trim());
    }
    if (!homeUrl) homeUrl = url;
    const listBody = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><d:displayname/><c:supported-calendar-component-set/></d:prop></d:propfind>`;
    const p2 = await propfind(homeUrl, "1", listBody);
    // Find responses that carry a calendar resourcetype.
    const responses = p2.text.split(/<(?:\w+:)?response[\s>]/i).slice(1);
    let calendarUrl = "";
    let calendarName = "";
    for (const chunk of responses) {
      if (!/<(?:\w+:)?calendar\b/i.test(chunk.split(/<(?:\w+:)?resourcetype/i)[1] ?? "")) continue;
      if (/<(?:\w+:)?resourcetype[^>]*>[\s\S]*?<(?:\w+:)?(?!collection)[a-z]+/i.test(chunk) && !/<(?:\w+:)?calendar[\s/>]/i.test(chunk)) continue;
      const hs = hrefs(chunk);
      if (!hs.length) continue;
      const dn = /<(?:\w+:)?displayname[^>]*>([^<]*)<\/(?:\w+:)?displayname>/i.exec(chunk)?.[1] ?? "";
      calendarUrl = resolve(homeUrl, hs[0]);
      calendarName = dn.trim() || "Calendar";
      break;
    }
    if (!calendarUrl) {
      // Some CalDAV servers expose the calendar collection directly at the configured URL.
      if (p2.text.toLowerCase().includes("calendar")) {
        calendarUrl = homeUrl;
        calendarName = "Calendar";
      } else {
        throw new AppError(502, "No CalDAV calendar collection was found for this account. Check the URL and app-specific password.");
      }
    }
    return { principalUrl, calendarUrl, calendarName };
  }

  private icsDate(ms: number, allDay: boolean): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  }

  private buildIcs(ev: { uid: string; title: string; description: string; location: string; startAt: number; endAt: number; allDay: boolean }): string {
    const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//OpenCrew//Calendar//EN",
      "BEGIN:VEVENT",
      `UID:${ev.uid}`,
      `DTSTAMP:${this.icsDate(Date.now(), false)}`,
      ev.allDay ? `DTSTART;VALUE=DATE:${this.icsDate(ev.startAt, true).slice(0, 8)}` : `DTSTART:${this.icsDate(ev.startAt, false)}`,
      ev.allDay ? `DTEND;VALUE=DATE:${this.icsDate(ev.endAt, true).slice(0, 8)}` : `DTEND:${this.icsDate(ev.endAt, false)}`,
      `SUMMARY:${esc(ev.title)}`,
      ev.description ? `DESCRIPTION:${esc(ev.description)}` : "",
      ev.location ? `LOCATION:${esc(ev.location)}` : "",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].filter((l) => l !== "").join("\r\n");
  }

  private parseIcsDate(value: string, params: string, defaultTz: string): { ms: number; allDay: boolean } {
    const raw = value.trim().replace(/^"|"$/g, "");
    if (/^\d{8}$/.test(raw)) {
      return { ms: Date.UTC(Number(raw.slice(0, 4)), Number(raw.slice(4, 6)) - 1, Number(raw.slice(6, 8))), allDay: true };
    }
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(raw);
    if (!m) return { ms: Date.parse(raw), allDay: false };
    if (m[7] === "Z") return { ms: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), allDay: false };
    const tzid = /TZID=([^;:]+)/i.exec(params)?.[1] ?? defaultTz;
    try {
      return { ms: wallTimeToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], validateTimezone(tzid)).utc, allDay: false };
    } catch {
      return { ms: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), allDay: false };
    }
  }

  private parseIcsEvents(ics: string, defaultTz: string, fallbackUid = ""): Record<string, any>[] {
    const unfolded = ics.replace(/\r?\n[ \t]/g, "");
    const blocks = unfolded.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) ?? [];
    const out: Record<string, any>[] = [];
    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      const get = (name: string): { value: string; params: string } | null => {
        for (const line of lines) {
          const idx = line.indexOf(":");
          if (idx < 0) continue;
          const left = line.slice(0, idx);
          const base = left.split(";")[0].toUpperCase();
          if (base === name) return { value: line.slice(idx + 1), params: left.slice(base.length) };
        }
        return null;
      };
      const unesc = (s: string) => s.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
      const ds = get("DTSTART");
      const de = get("DTEND");
      if (!ds) continue;
      const start = this.parseIcsDate(ds.value, ds.params, defaultTz);
      const end = de ? this.parseIcsDate(de.value, de.params, defaultTz) : { ms: start.ms + (start.allDay ? 86_400_000 : 3600_000), allDay: start.allDay };
      const tzid = /TZID=([^;:]+)/i.exec(ds.params)?.[1] ?? defaultTz;
      let tz = defaultTz;
      try { tz = validateTimezone(tzid); } catch { tz = defaultTz; }
      out.push({
        uid: unesc(get("UID")?.value ?? fallbackUid) || fallbackUid,
        title: unesc(get("SUMMARY")?.value ?? "(no title)"),
        description: unesc(get("DESCRIPTION")?.value ?? ""),
        location: unesc(get("LOCATION")?.value ?? ""),
        startAt: start.ms,
        endAt: end.allDay ? start.ms + 86_400_000 : end.ms,
        allDay: start.allDay,
        timezone: tz,
      });
    }
    return out;
  }

  private eventView(r: Row): Record<string, any> {
    return {
      id: r.id,
      calendarId: r.calendar_id,
      externalId: r.external_id,
      etag: r.etag,
      title: r.title,
      description: r.description ?? "",
      location: r.location ?? "",
      startAt: r.start_at,
      endAt: r.end_at,
      timezone: r.timezone || "UTC",
      allDay: Boolean(r.all_day),
      updatedAt: r.updated_at,
    };
  }

  private cacheEvents(calendarId: string, events: Record<string, any>[]): void {
    const now = Date.now();
    const upsert = this.db.prepare(
      `INSERT INTO calendar_events_cache (id, calendar_id, external_id, etag, title, description, location, start_at, end_at, timezone, all_day, raw, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(calendar_id, external_id) DO UPDATE SET etag = excluded.etag, title = excluded.title, description = excluded.description, location = excluded.location, start_at = excluded.start_at, end_at = excluded.end_at, timezone = excluded.timezone, all_day = excluded.all_day, raw = excluded.raw, updated_at = excluded.updated_at`,
    );
    for (const e of events) {
      upsert.run(randomUUID(), calendarId, e.externalId, e.etag ?? "", e.title ?? "", e.description ?? "", e.location ?? "", e.startAt, e.endAt, e.timezone || "UTC", e.allDay ? 1 : 0, JSON.stringify(e.raw ?? {}), now);
    }
  }

  private cachedEvents(calendarId: string, from: number, to: number): Record<string, any>[] {
    const rows = this.db.prepare(`SELECT * FROM calendar_events_cache WHERE calendar_id = ? AND end_at >= ? AND start_at <= ? ORDER BY start_at ASC`).all(calendarId, from, to) as Row[];
    return rows.map((r) => this.eventView(r));
  }

  private googleCalendarAccount(cal: Row): Row {
    if (!cal.account_id) throw new AppError(400, "This calendar is not linked to a connected Google account.");
    const account = this.accountRow(cal.account_id);
    if (account.provider !== "google") throw new AppError(400, "This calendar is not a Google calendar.");
    return account;
  }

  private googleEventBody(input: Record<string, any>, cal: Row): Record<string, unknown> {
    const tz = validateTimezone(String(input.timezone ?? cal.timezone ?? "UTC"));
    const startRaw = input.start ?? input.startAt;
    const endRaw = input.end ?? input.endAt;
    const start = typeof startRaw === "number" ? startRaw : Date.parse(String(startRaw ?? ""));
    const end = typeof endRaw === "number" ? endRaw : Date.parse(String(endRaw ?? ""));
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new AppError(400, "Both start and end must be valid date-times.");
    if (end <= start) throw new AppError(400, "The event end must be after its start.");
    const allDay = Boolean(input.allDay);
    if (allDay) {
      const s = zonedParts(start, tz);
      const e = zonedParts(end, tz);
      const fmt = (p: { year: number; month: number; day: number }) => `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
      return { summary: String(input.title ?? "").trim().slice(0, 300), description: String(input.description ?? "").slice(0, 5000), location: String(input.location ?? "").slice(0, 500), start: { date: fmt(s) }, end: { date: fmt(e) }, ...(input.timezone !== undefined ? { startTz: tz } : {}) };
    }
    return {
      summary: String(input.title ?? "").trim().slice(0, 300),
      description: String(input.description ?? "").slice(0, 5000),
      location: String(input.location ?? "").slice(0, 500),
      start: { dateTime: new Date(start).toISOString(), timeZone: tz },
      end: { dateTime: new Date(end).toISOString(), timeZone: tz },
    };
  }

  private parseGoogleEvent(e: any, calendarId: string, tz: string): Record<string, any> {
    const allDay = Boolean(e.start?.date);
    const startAt = allDay ? Date.parse(`${e.start.date}T00:00:00Z`) : Date.parse(e.start?.dateTime ?? e.start?.date ?? "");
    const endAt = allDay ? Date.parse(`${e.end?.date ?? e.start?.date}T00:00:00Z`) : Date.parse(e.end?.dateTime ?? e.end?.date ?? "");
    return {
      calendarId,
      externalId: String(e.id ?? ""),
      etag: String(e.etag ?? ""),
      title: String(e.summary ?? "(no title)"),
      description: String(e.description ?? ""),
      location: String(e.location ?? ""),
      startAt: Number.isFinite(startAt) ? startAt : 0,
      endAt: Number.isFinite(endAt) ? endAt : (Number.isFinite(startAt) ? startAt + 3600_000 : 0),
      timezone: String(e.start?.timeZone ?? tz),
      allDay,
      raw: { htmlLink: e.htmlLink ?? "", status: e.status ?? "", etag: e.etag ?? "" },
    };
  }

  async calendarListEvents(calendarId: string, input: { from?: number | string; to?: number | string } = {}): Promise<Record<string, any>> {
    const cal = this.calendarRow(calendarId);
    const now = Date.now();
    const from = input.from ? (typeof input.from === "number" ? input.from : Date.parse(String(input.from))) : now - 7 * 86_400_000;
    const to = input.to ? (typeof input.to === "number" ? input.to : Date.parse(String(input.to))) : now + 31 * 86_400_000;
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new AppError(400, "from and to must be valid dates.");
    if (cal.provider === "google") {
      const account = this.googleCalendarAccount(cal);
      const b = this.baseUrls();
      const calPath = cal.calendar_url?.includes("/calendars/") ? cal.calendar_url : `${b.gcal}/calendars/primary`;
      const params = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "100" });
      const res = await this.authorizedFetch(account, `${calPath}/events?${params.toString()}`, {}, "Google Calendar");
      if (res.status < 200 || res.status >= 300) this.fail("Google Calendar", res);
      const json = parseJsonSafe(res.text) ?? {};
      const events = (Array.isArray(json.items) ? json.items : []).map((e: any) => this.parseGoogleEvent(e, calendarId, cal.timezone)).filter((e: Record<string, any>) => e.externalId);
      this.cacheEvents(calendarId, events);
      return { calendarId, provider: "google", timezone: cal.timezone, events, cached: false };
    }
    const events = await this.caldavFetchEvents(cal, from, to);
    this.cacheEvents(calendarId, events);
    return { calendarId, provider: "icloud", timezone: cal.timezone, events, cached: false };
  }

  private async caldavFetchEvents(cal: Row, from: number, to: number): Promise<Record<string, any>[]> {
    if (!cal.calendar_url) throw new AppError(400, "This CalDAV calendar has no calendar URL. Reconnect it.");
    if (cal.status !== "connected") throw new AppError(400, `This calendar is not connected: ${cal.last_error || cal.status}`);
    const auth = this.caldavAuthHeader(cal.id, cal.username);
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${this.icsDate(from, false)}" end="${this.icsDate(to, false)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const res = await this.http(cal.calendar_url, { method: "REPORT", headers: { Authorization: auth, Depth: "1", "Content-Type": "application/xml; charset=utf-8", Accept: "application/xml" }, body, timeoutMs: 20_000 });
    if (res.status !== 207 && !(res.status >= 200 && res.status < 300)) this.fail("CalDAV", res);
    const responses = res.text.split(/<(?:\w+:)?response[\s>]/i).slice(1);
    const out: Record<string, any>[] = [];
    for (const chunk of responses) {
      const href = /<(?:\w+:)?href[^>]*>([^<]+)<\/(?:\w+:)?href>/i.exec(chunk)?.[1]?.trim() ?? "";
      const etag = /<(?:\w+:)?getetag[^>]*>([^<]*)<\/(?:\w+:)?getetag>/i.exec(chunk)?.[1]?.trim() ?? "";
      const dataMatch = /<(?:[a-z0-9]+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:[a-z0-9]+:)?calendar-data>/i.exec(chunk);
      if (!dataMatch) continue;
      const ics = dataMatch[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&#13;/g, "\r").replace(/&#10;/g, "\n");
      const fileName = href.split("/").filter(Boolean).pop()?.replace(/\.ics$/i, "") ?? randomUUID();
      const parsed = this.parseIcsEvents(ics, cal.timezone, fileName);
      for (const ev of parsed) {
        if (ev.endAt < from || ev.startAt > to) continue;
        out.push({ calendarId: cal.id, externalId: ev.uid || fileName, etag, title: ev.title, description: ev.description, location: ev.location, startAt: ev.startAt, endAt: ev.endAt, timezone: ev.timezone || cal.timezone, allDay: ev.allDay, raw: { href } });
      }
    }
    out.sort((a, b) => a.startAt - b.startAt);
    return out;
  }

  private async caldavGetEvent(cal: Row, externalId: string): Promise<{ href: string; etag: string; ics: string } | null> {
    const auth = this.caldavAuthHeader(cal.id, cal.username);
    const base = cal.calendar_url.endsWith("/") ? cal.calendar_url : `${cal.calendar_url}/`;
    const href = `${base}${encodeURIComponent(externalId)}.ics`;
    const res = await this.http(href, { method: "GET", headers: { Authorization: auth, Accept: "text/calendar" }, timeoutMs: 15_000 });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) this.fail("CalDAV", res);
    return { href, etag: res.headers.get("etag") ?? "", ics: res.text };
  }

  async calendarCreateEvent(calendarId: string, input: Record<string, unknown>): Promise<Record<string, any>> {
    if (input.approve !== true) throw new AppError(400, "Creating a calendar event needs explicit approval (set approve: true).");
    const cal = this.calendarRow(calendarId);
    const title = String(input.title ?? "").trim().slice(0, 300);
    if (!title) throw new AppError(400, "An event needs a title.");
    if (cal.provider === "google") {
      const account = this.googleCalendarAccount(cal);
      const body = this.googleEventBody({ ...input, title }, cal);
      delete (body as any).startTz;
      const calPath = cal.calendar_url?.includes("/calendars/") ? cal.calendar_url : `${this.baseUrls().gcal}/calendars/primary`;
      const res = await this.authorizedFetch(account, `${calPath}/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, "Google Calendar");
      if (res.status < 200 || res.status >= 300) this.fail("Google Calendar", res);
      const json = parseJsonSafe(res.text) ?? {};
      const ev = this.parseGoogleEvent(json, calendarId, cal.timezone);
      if (ev.externalId) this.cacheEvents(calendarId, [ev]);
      this.audit("calendar.event_created", `Calendar event “${title}” created after approval.`, { calendarId, externalId: ev.externalId });
      this.events.publish("apps.updated", { area: "calendar", calendarId, action: "event_created" });
      return { event: this.cachedEvents(calendarId, ev.startAt - 86_400_000, ev.endAt + 86_400_000).find((e) => e.externalId === ev.externalId) ?? ev };
    }
    if (cal.status !== "connected") throw new AppError(400, `This calendar is not connected: ${cal.last_error || cal.status}`);
    const tz = validateTimezone(String(input.timezone ?? cal.timezone ?? "UTC"));
    const s = this.googleEventBody({ ...input, title, timezone: tz }, cal);
    const st = s.start as any;
    const en = s.end as any;
    const allDay = Boolean(input.allDay) || Boolean(st.date);
    const startAt = allDay ? Date.parse(`${st.date}T00:00:00Z`) : Date.parse(st.dateTime);
    const endAt = allDay ? Date.parse(`${en.date}T00:00:00Z`) : Date.parse(en.dateTime);
    const uid = `opencrew-${randomUUID()}`;
    const ics = this.buildIcs({ uid, title, description: String(s.description ?? ""), location: String(s.location ?? ""), startAt, endAt, allDay });
    const auth = this.caldavAuthHeader(cal.id, cal.username);
    const base = cal.calendar_url.endsWith("/") ? cal.calendar_url : `${cal.calendar_url}/`;
    const href = `${base}${uid}.ics`;
    const res = await this.http(href, { method: "PUT", headers: { Authorization: auth, "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" }, body: ics, timeoutMs: 15_000 });
    if (res.status === 412) throw new AppError(409, "A calendar item with this id already exists. Refresh and try again.");
    if (res.status < 200 || res.status >= 300) this.fail("CalDAV", res);
    const etag = res.headers.get("etag") ?? "";
    const ev = { calendarId, externalId: uid, etag, title, description: String(s.description ?? ""), location: String(s.location ?? ""), startAt, endAt, timezone: tz, allDay, raw: { href } };
    this.cacheEvents(calendarId, [ev]);
    this.audit("calendar.event_created", `Calendar event “${title}” created after approval.`, { calendarId, externalId: uid });
    this.events.publish("apps.updated", { area: "calendar", calendarId, action: "event_created" });
    return { event: this.eventView(this.db.prepare(`SELECT * FROM calendar_events_cache WHERE calendar_id = ? AND external_id = ?`).get(calendarId, uid) as Row) };
  }

  async calendarUpdateEvent(calendarId: string, externalId: string, input: Record<string, unknown>): Promise<Record<string, any>> {
    if (input.approve !== true) throw new AppError(400, "Changing a calendar event needs explicit approval (set approve: true).");
    const expectedEtag = String(input.etag ?? "").trim();
    if (!expectedEtag) throw new AppError(400, "An ETag is required to update an event. Refresh the calendar and send the event's current etag so conflicts can be detected.");
    const cal = this.calendarRow(calendarId);
    if (cal.provider === "google") {
      const account = this.googleCalendarAccount(cal);
      const b = this.baseUrls();
      const calPath = cal.calendar_url?.includes("/calendars/") ? cal.calendar_url : `${b.gcal}/calendars/primary`;
      const currentRes = await this.authorizedFetch(account, `${calPath}/events/${encodeURIComponent(externalId)}`, {}, "Google Calendar");
      if (currentRes.status === 404) throw new AppError(404, "Calendar event not found.");
      if (currentRes.status < 200 || currentRes.status >= 300) this.fail("Google Calendar", currentRes);
      const current = parseJsonSafe(currentRes.text) ?? {};
      if (String(current.etag ?? "") !== expectedEtag) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar, review the new version, and approve the update again.");
      const base = this.parseGoogleEvent(current, calendarId, cal.timezone);
      const body = this.googleEventBody({
        title: input.title !== undefined ? input.title : base.title,
        description: input.description !== undefined ? input.description : base.description,
        location: input.location !== undefined ? input.location : base.location,
        start: input.start ?? input.startAt ?? base.startAt,
        end: input.end ?? input.endAt ?? base.endAt,
        timezone: input.timezone ?? base.timezone,
        allDay: input.allDay ?? base.allDay,
      }, cal);
      const res = await this.authorizedFetch(account, `${calPath}/events/${encodeURIComponent(externalId)}`, { method: "PATCH", headers: { "Content-Type": "application/json", "If-Match": expectedEtag }, body: JSON.stringify(body) }, "Google Calendar");
      if (res.status === 412) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar, review the new version, and approve the update again.");
      if (res.status < 200 || res.status >= 300) this.fail("Google Calendar", res);
      const json = parseJsonSafe(res.text) ?? {};
      const ev = this.parseGoogleEvent(json, calendarId, cal.timezone);
      this.cacheEvents(calendarId, [ev]);
      this.audit("calendar.event_updated", `Calendar event “${ev.title}” updated after approval.`, { calendarId, externalId, etag: ev.etag });
      this.events.publish("apps.updated", { area: "calendar", calendarId, action: "event_updated" });
      return { event: this.eventView(this.db.prepare(`SELECT * FROM calendar_events_cache WHERE calendar_id = ? AND external_id = ?`).get(calendarId, externalId) as Row) };
    }
    const remote = await this.caldavGetEvent(cal, externalId);
    if (!remote) throw new AppError(404, "Calendar event not found.");
    if (String(remote.etag ?? "").replace(/^W\//, "") !== expectedEtag.replace(/^W\//, "") && remote.etag !== expectedEtag) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar, review the new version, and approve the update again.");
    const parsed = this.parseIcsEvents(remote.ics, cal.timezone, externalId)[0];
    if (!parsed) throw new AppError(502, "The remote calendar item could not be parsed.");
    const tz = validateTimezone(String(input.timezone ?? parsed.timezone ?? cal.timezone ?? "UTC"));
    const title = input.title !== undefined ? String(input.title).trim().slice(0, 300) : parsed.title;
    const startRaw = input.start ?? input.startAt;
    const endRaw = input.end ?? input.endAt;
    const startAt = startRaw !== undefined ? (typeof startRaw === "number" ? startRaw : Date.parse(String(startRaw))) : parsed.startAt;
    const endAt = endRaw !== undefined ? (typeof endRaw === "number" ? endRaw : Date.parse(String(endRaw))) : parsed.endAt;
    if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) throw new AppError(400, "The event end must be after its start.");
    const allDay = input.allDay !== undefined ? Boolean(input.allDay) : parsed.allDay;
    const description = input.description !== undefined ? String(input.description).slice(0, 5000) : parsed.description;
    const location = input.location !== undefined ? String(input.location).slice(0, 500) : parsed.location;
    const ics = this.buildIcs({ uid: parsed.uid || externalId, title, description, location, startAt, endAt, allDay });
    const auth = this.caldavAuthHeader(cal.id, cal.username);
    const res = await this.http(remote.href, { method: "PUT", headers: { Authorization: auth, "Content-Type": "text/calendar; charset=utf-8", "If-Match": remote.etag }, body: ics, timeoutMs: 15_000 });
    if (res.status === 412) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar, review the new version, and approve the update again.");
    if (res.status < 200 || res.status >= 300) this.fail("CalDAV", res);
    const newEtag = res.headers.get("etag") ?? remote.etag;
    this.cacheEvents(calendarId, [{ calendarId, externalId, etag: newEtag, title, description, location, startAt, endAt, timezone: tz, allDay, raw: { href: remote.href } }]);
    this.audit("calendar.event_updated", `Calendar event “${title}” updated after approval.`, { calendarId, externalId, etag: newEtag });
    this.events.publish("apps.updated", { area: "calendar", calendarId, action: "event_updated" });
    return { event: this.eventView(this.db.prepare(`SELECT * FROM calendar_events_cache WHERE calendar_id = ? AND external_id = ?`).get(calendarId, externalId) as Row) };
  }

  async calendarDeleteEvent(calendarId: string, externalId: string, input: { etag?: string; approve?: boolean }): Promise<{ ok: true }> {
    if (input.approve !== true) throw new AppError(400, "Deleting a calendar event needs explicit approval (set approve: true).");
    const expectedEtag = String(input.etag ?? "").trim();
    if (!expectedEtag) throw new AppError(400, "An ETag is required to delete an event so conflicts can be detected.");
    const cal = this.calendarRow(calendarId);
    if (cal.provider === "google") {
      const account = this.googleCalendarAccount(cal);
      const calPath = cal.calendar_url?.includes("/calendars/") ? cal.calendar_url : `${this.baseUrls().gcal}/calendars/primary`;
      const res = await this.authorizedFetch(account, `${calPath}/events/${encodeURIComponent(externalId)}`, { method: "DELETE", headers: { "If-Match": expectedEtag } }, "Google Calendar");
      if (res.status === 412) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar before deleting it.");
      if (res.status === 404) throw new AppError(404, "Calendar event not found.");
      if (res.status < 200 || res.status >= 300) this.fail("Google Calendar", res);
    } else {
      const remote = await this.caldavGetEvent(cal, externalId);
      if (!remote) throw new AppError(404, "Calendar event not found.");
      if (remote.etag !== expectedEtag && String(remote.etag ?? "").replace(/^W\//, "") !== expectedEtag.replace(/^W\//, "")) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar before deleting it.");
      const auth = this.caldavAuthHeader(cal.id, cal.username);
      const res = await this.http(remote.href, { method: "DELETE", headers: { Authorization: auth, "If-Match": remote.etag }, timeoutMs: 15_000 });
      if (res.status === 412) throw new AppError(409, "Calendar event changed on the server (ETag mismatch). Refresh the calendar before deleting it.");
      if (res.status === 404) throw new AppError(404, "Calendar event not found.");
      if (res.status < 200 || res.status >= 300) this.fail("CalDAV", res);
    }
    this.db.prepare(`DELETE FROM calendar_events_cache WHERE calendar_id = ? AND external_id = ?`).run(calendarId, externalId);
    this.audit("calendar.event_deleted", `Calendar event deleted after approval.`, { calendarId, externalId });
    this.events.publish("apps.updated", { area: "calendar", calendarId, action: "event_deleted" });
    return { ok: true };
  }

  // ---------- Chat (Slack / Teams) ----------
  private ensureChatIntegration(account: Row, token: TokenBlob): Row {
    let row = this.db.prepare(`SELECT * FROM chat_integrations WHERE account_id = ?`).get(account.id) as Row | undefined;
    const now = Date.now();
    const provider = account.provider;
    const tenant = String(token.team_id ?? (token as any).tenant_id ?? "");
    if (row) {
      const status = account.status === 'connected' ? 'connected' : 'error';
      this.db.prepare(`UPDATE chat_integrations SET status = ?, label = ?, bot_user_id = ?, external_team_id = ?, last_error = ?, updated_at = ? WHERE id = ?`).run(status, account.label, String(token.bot_user_id ?? token.user_id ?? row.bot_user_id ?? ""), tenant || row.external_team_id || "", account.status === 'connected' ? '' : (account.last_error || 'Account needs to be reconnected.'), now, row.id);
      return this.db.prepare(`SELECT * FROM chat_integrations WHERE id = ?`).get(row.id) as Row;
    }
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO chat_integrations (id, provider, label, account_id, status, bot_user_id, external_tenant_id, external_team_id, scopes, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, 'connected', ?, ?, ?, ?, '', ?, ?)`)
      .run(id, provider, account.label || provider, account.id, String(token.bot_user_id ?? token.user_id ?? ""), tenant, String(token.team_id ?? tenant), JSON.stringify(token.scopes ?? []), now, now);
    return this.db.prepare(`SELECT * FROM chat_integrations WHERE id = ?`).get(id) as Row;
  }

  private chatRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM chat_integrations WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Chat integration not found.");
    return row;
  }

  private channelRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM chat_channels WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new AppError(404, "Chat channel not found.");
    return row;
  }

  private channelView(r: Row): Record<string, any> {
    return {
      id: r.id,
      integrationId: r.integration_id,
      externalId: r.external_id,
      externalTeamId: r.external_team_id ?? "",
      name: r.name || r.external_id,
      allowRead: Boolean(r.allow_read),
      allowPost: Boolean(r.allow_post),
      allowMentions: Boolean(r.allow_mentions),
      mappingRoomId: r.mapping_room_id ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  chatList(): Record<string, any>[] {
    const accounts = this.db.prepare(`SELECT * FROM app_accounts WHERE provider IN ('slack','teams')`).all() as Row[];
    for (const a of accounts) {
      try {
        const token = this.loadToken(a.id) ?? { access_token: "" };
        this.ensureChatIntegration(a, a.status === "connected" ? token : { access_token: "" });
      } catch {
        // ignore integration row errors
      }
    }
    return (this.db.prepare(`SELECT * FROM chat_integrations ORDER BY created_at ASC`).all() as Row[]).map((r) => {
      const account = r.account_id ? this.db.prepare(`SELECT status, label FROM app_accounts WHERE id = ?`).get(r.account_id) as Row | undefined : undefined;
      const scopes = (() => { try { const p = JSON.parse(r.scopes ?? "[]"); return Array.isArray(p) ? p : []; } catch { return []; } })();
      return {
        id: r.id,
        provider: r.provider,
        label: r.label || account?.label || r.provider,
        accountId: r.account_id ?? null,
        status: account ? (account.status === "connected" ? r.status : "error") : r.status,
        botUserId: r.bot_user_id ?? "",
        externalTeamId: r.external_team_id ?? "",
        scopes,
        lastError: r.last_error ?? "",
        channels: (this.db.prepare(`SELECT * FROM chat_channels WHERE integration_id = ? ORDER BY name ASC`).all(r.id) as Row[]).map((c) => this.channelView(c)),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  }

  getChat(id: string): Record<string, any> {
    const found = this.chatList().find((c) => c.id === id);
    if (!found) throw new AppError(404, "Chat integration not found.");
    return found;
  }

  private async chatAuthorized(integration: Row, url: string, init: RequestInit = {}, label = "Chat"): Promise<{ status: number; headers: Headers; text: string }> {
    if (!integration.account_id) throw new AppError(400, "This chat integration is not linked to an account. Reconnect it.");
    const account = this.accountRow(integration.account_id);
    return this.authorizedFetch(account, url, init, label);
  }

  async chatSyncChannels(integrationId: string): Promise<Record<string, any>> {
    const integ = this.chatRow(integrationId);
    if (integ.status !== "connected") throw new AppError(400, "Connect this chat integration before loading channels.");
    const b = this.baseUrls();
    const found: { externalId: string; name: string; teamId: string }[] = [];
    if (integ.provider === "slack") {
      const res = await this.chatAuthorized(integ, `${b.slackApi}/conversations.list?types=public_channel,private_channel&limit=100&exclude_archived=true`, {}, "Slack");
      if (res.status < 200 || res.status >= 300) this.fail("Slack", res);
      const json = parseJsonSafe(res.text) ?? {};
      if (json.ok === false) throw new AppError(502, `Slack error: ${truncate(String(json.error ?? "request failed"), 180)}. Check the bot scopes (channels:read, groups:read) and that the app is installed in the workspace.`);
      for (const c of Array.isArray(json.channels) ? json.channels : []) {
        if (c.is_archived) continue;
        found.push({ externalId: String(c.id), name: String(c.name ?? c.id), teamId: String(json.team_id ?? integ.external_team_id ?? "") });
      }
    } else {
      const res = await this.chatAuthorized(integ, `${b.teamsGraph}/me/joinedTeams`, {}, "Microsoft Teams");
      if (res.status < 200 || res.status >= 300) this.fail("Microsoft Teams", res);
      const teams = parseJsonSafe(res.text) ?? {};
      for (const team of Array.isArray(teams.value) ? teams.value : []) {
        const teamId = String(team.id ?? "");
        if (!teamId) continue;
        const chRes = await this.chatAuthorized(integ, `${b.teamsGraph}/teams/${encodeURIComponent(teamId)}/channels`, {}, "Microsoft Teams");
        if (chRes.status < 200 || chRes.status >= 300) continue;
        const channels = parseJsonSafe(chRes.text) ?? {};
        for (const c of Array.isArray(channels.value) ? channels.value : []) {
          if (String(c.membershipType ?? "standard") === "private" || String(c.membershipType ?? "") === "shared") continue;
          found.push({ externalId: String(c.id), name: `${team.displayName ?? teamId} / ${c.displayName ?? c.id}`, teamId });
        }
      }
      if (!found.length) throw new AppError(502, "No Teams channels were found. Check that the app has Team.ReadBasic.All and Channel.ReadBasic.All permissions and the user is a member of a team.");
    }
    const now = Date.now();
    for (const c of found) {
      this.db
        .prepare(`INSERT INTO chat_channels (id, integration_id, external_id, external_team_id, name, allow_read, allow_post, allow_mentions, mapping_room_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1, 0, NULL, ?, ?) ON CONFLICT(integration_id, external_id) DO UPDATE SET name = excluded.name, external_team_id = excluded.external_team_id, updated_at = excluded.updated_at`)
        .run(randomUUID(), integrationId, c.externalId, c.teamId, c.name, now, now);
    }
    this.events.publish("apps.updated", { area: "chat", integrationId });
    return this.getChat(integrationId);
  }

  chatUpdateChannel(channelId: string, patch: Record<string, unknown>): Record<string, any> {
    const row = this.channelRow(channelId);
    const allowRead = patch.allowRead !== undefined ? (patch.allowRead ? 1 : 0) : row.allow_read;
    const allowPost = patch.allowPost !== undefined ? (patch.allowPost ? 1 : 0) : row.allow_post;
    const allowMentions = patch.allowMentions !== undefined ? (patch.allowMentions ? 1 : 0) : row.allow_mentions;
    let mappingRoomId = row.mapping_room_id;
    if (patch.mappingRoomId !== undefined) {
      const rid = patch.mappingRoomId ? String(patch.mappingRoomId) : null;
      if (rid && !this.db.prepare(`SELECT 1 AS x FROM rooms WHERE id = ?`).get(rid)) throw new AppError(404, "Mapped room not found.");
      mappingRoomId = rid;
    }
    this.db.prepare(`UPDATE chat_channels SET allow_read = ?, allow_post = ?, allow_mentions = ?, mapping_room_id = ?, updated_at = ? WHERE id = ?`).run(allowRead, allowPost, allowMentions, mappingRoomId, Date.now(), channelId);
    this.audit("chat.channel_updated", `Channel “${row.name}” policy updated.`, { channelId, allowRead, allowPost, allowMentions, mappingRoomId });
    this.events.publish("apps.updated", { area: "chat", integrationId: row.integration_id });
    return this.channelView(this.channelRow(channelId));
  }

  private async readSlack(integ: Row, channel: Row, limit: number): Promise<Record<string, any>[]> {
    const b = this.baseUrls();
    const res = await this.chatAuthorized(integ, `${b.slackApi}/conversations.history?channel=${encodeURIComponent(channel.external_id)}&limit=${limit}`, {}, "Slack");
    if (res.status < 200 || res.status >= 300) this.fail("Slack", res);
    const json = parseJsonSafe(res.text) ?? {};
    if (json.ok === false) throw new AppError(502, `Slack error: ${truncate(String(json.error ?? "request failed"), 180)}. Check channel access (invite the bot to the channel).`);
    const selfIds = new Set([integ.bot_user_id, integ.account_id].filter(Boolean));
    const stored = new Set((this.db.prepare(`SELECT external_ts FROM chat_posts WHERE integration_id = ? AND channel_id = ? AND from_self = 1`).all(integ.id, channel.id) as Row[]).map((r) => r.external_ts));
    const out: Record<string, any>[] = [];
    for (const m of Array.isArray(json.messages) ? json.messages : []) {
      const ts = String(m.ts ?? "");
      if (!ts) continue;
      const fromSelf = Boolean(m.bot_id || selfIds.has(String(m.user ?? "")) || stored.has(ts));
      const echo = fromSelf;
      const text = String(m.text ?? "");
      const mention = /<@[A-Z0-9]+>/i.test(text) || /@opencrew\b/i.test(text) || text.toLowerCase().includes("@opencrew");
      out.push({ externalId: ts, ts, user: String(m.user ?? ""), text: mention ? redactSecrets(text) : redactSecrets(text), fromSelf, echo, mention, postedAt: Number(m.ts) ? Math.floor(Number(m.ts) * 1000) : 0 });
    }
    // Echo handling: our own posts are marked as echo and not stored as incoming messages.
    const insert = this.db.prepare(`INSERT INTO chat_posts (id, integration_id, channel_id, external_ts, text, from_self, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`);
    for (const m of out) {
      if (m.fromSelf || m.echo) continue;
      const exists = this.db.prepare(`SELECT 1 AS x FROM chat_posts WHERE integration_id = ? AND channel_id = ? AND external_ts = ?`).get(integ.id, channel.id, m.externalId);
      if (!exists) insert.run(randomUUID(), integ.id, channel.id, m.externalId, String(m.text).slice(0, 4000), Date.now());
    }
    return out;
  }

  private async readTeams(integ: Row, channel: Row, limit: number): Promise<Record<string, any>[]> {
    if (!channel.external_team_id) throw new AppError(400, "This Teams channel has no team id. Refresh channels.");
    const b = this.baseUrls();
    const res = await this.chatAuthorized(integ, `${b.teamsGraph}/teams/${encodeURIComponent(channel.external_team_id)}/channels/${encodeURIComponent(channel.external_id)}/messages?$top=${Math.min(limit, 50)}`, {}, "Microsoft Teams");
    if (res.status < 200 || res.status >= 300) this.fail("Microsoft Teams", res);
    const json = parseJsonSafe(res.text) ?? {};
    const selfId = integ.bot_user_id || "";
    const stored = new Set((this.db.prepare(`SELECT external_ts FROM chat_posts WHERE integration_id = ? AND channel_id = ? AND from_self = 1`).all(integ.id, channel.id) as Row[]).map((r) => r.external_ts));
    const out: Record<string, any>[] = [];
    for (const m of Array.isArray(json.value) ? json.value : []) {
      const id = String(m.id ?? "");
      if (!id) continue;
      const userId = String(m.from?.user?.id ?? "");
      const fromSelf = Boolean(selfId && userId === selfId) || stored.has(id);
      const text = String(m.body?.content ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const mention = /@opencrew\b/i.test(text) || Boolean(Array.isArray(m.mentions) && m.mentions.length) || /<at>opencrew<\/at>/i.test(String(m.body?.content ?? ""));
      out.push({ externalId: id, ts: id, user: userId, text: redactSecrets(text), fromSelf, echo: fromSelf, mention, postedAt: Date.parse(m.createdDateTime ?? "") || 0 });
    }
    const insert = this.db.prepare(`INSERT INTO chat_posts (id, integration_id, channel_id, external_ts, text, from_self, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`);
    for (const m of out) {
      if (m.fromSelf || m.echo) continue;
      const exists = this.db.prepare(`SELECT 1 AS x FROM chat_posts WHERE integration_id = ? AND channel_id = ? AND external_ts = ?`).get(integ.id, channel.id, m.externalId);
      if (!exists) insert.run(randomUUID(), integ.id, channel.id, m.externalId, String(m.text).slice(0, 4000), Date.now());
    }
    return out;
  }

  private handleMentions(integ: Row, channel: Row, messages: Record<string, any>[]): { detected: number; linked: string[] } {
    let detected = 0;
    const linked: string[] = [];
    if (!channel.allow_mentions) {
      for (const m of messages) if (m.mention && !m.fromSelf) detected++;
      return { detected, linked };
    }
    for (const m of messages) {
      if (!m.mention || m.fromSelf || m.echo) continue;
      detected++;
      const exists = this.db.prepare(`SELECT id FROM chat_mention_links WHERE integration_id = ? AND channel_id = ? AND external_message_id = ?`).get(integ.id, channel.id, m.externalId) as Row | undefined;
      if (exists) {
        linked.push(exists.id);
        continue;
      }
      let taskId = "";
      if (channel.mapping_room_id && this.db.prepare(`SELECT 1 AS x FROM rooms WHERE id = ?`).get(channel.mapping_room_id)) {
        taskId = randomUUID();
        const now = Date.now();
        const title = `Chat mention: ${String(m.text).slice(0, 100) || "message"}`.slice(0, 160);
        this.db
          .prepare(`INSERT INTO tasks (id, title, objective, acceptance_criteria, status, priority, root_task_id, depth, room_id, author_bot_id, created_at, updated_at) VALUES (?, ?, ?, '', 'pending', 2, ?, 0, ?, ?, ?, ?)`)
          .run(taskId, title, `Mention from ${integ.provider} channel ${channel.name}:\n${String(m.text).slice(0, 4000)}`, taskId, channel.mapping_room_id, integ.bot_user_id ? null : null, now, now);
      }
      const linkId = randomUUID();
      const link = this.db.prepare(`INSERT OR IGNORE INTO chat_mention_links (id, integration_id, channel_id, external_message_id, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(linkId, integ.id, channel.id, m.externalId, taskId, Date.now());
      if (Number(link.changes) === 1) {
        linked.push(linkId);
        this.audit("chat.mention_detected", `Mention detected in ${integ.provider} channel ${channel.name}${taskId ? " and turned into a task." : ""}.`, { integrationId: integ.id, channelId: channel.id, externalMessageId: m.externalId, taskId: taskId || null });
        this.events.publish("tasks.updated", { reason: "chat_mention", taskId: taskId || null });
      }
    }
    return { detected, linked };
  }

  async chatRead(integrationId: string, channelId: string, input: { limit?: number } = {}): Promise<Record<string, any>> {
    const integ = this.chatRow(integrationId);
    const channel = this.channelRow(channelId);
    if (channel.integration_id !== integrationId) throw new AppError(400, "This channel does not belong to that integration.");
    if (!channel.allow_read) throw new AppError(403, "Reading is disabled for this channel in OpenCrew. Enable Allow read first.");
    const limit = Math.max(1, Math.min(50, Number(input.limit) || 20));
    const messages = integ.provider === "slack" ? await this.readSlack(integ, channel, limit) : await this.readTeams(integ, channel, limit);
    const mentions = this.handleMentions(integ, channel, messages);
    return { integrationId, channelId, channelName: channel.name, provider: integ.provider, messages: messages.slice(0, limit), echoIgnored: messages.filter((m) => m.echo).length, mentions };
  }

  async chatPost(integrationId: string, channelId: string, input: { text?: string; approve?: boolean; threadTs?: string }): Promise<Record<string, any>> {
    if (input.approve !== true) throw new AppError(400, "Posting to a chat channel needs explicit approval (set approve: true).");
    const integ = this.chatRow(integrationId);
    const channel = this.channelRow(channelId);
    if (channel.integration_id !== integrationId) throw new AppError(400, "This channel does not belong to that integration.");
    if (!channel.allow_post) throw new AppError(403, "Posting is disabled for this channel in OpenCrew. Enable Allow post first.");
    const text = String(input.text ?? "").trim();
    if (!text) throw new AppError(400, "Write a message to post.");
    if (text.length > 4000) throw new AppError(400, "The message is too long (limit 4000 characters).");
    const b = this.baseUrls();
    let externalTs = "";
    if (integ.provider === "slack") {
      const payload: Record<string, unknown> = { channel: channel.external_id, text };
      if (input.threadTs) payload.thread_ts = String(input.threadTs);
      const res = await this.chatAuthorized(integ, `${b.slackApi}/chat.postMessage`, { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(payload) }, "Slack");
      if (res.status < 200 || res.status >= 300) this.fail("Slack", res);
      const json = parseJsonSafe(res.text) ?? {};
      if (json.ok === false) throw new AppError(502, `Slack error: ${truncate(String(json.error ?? "post failed"), 180)}. Check chat:write scope and channel membership.`);
      externalTs = String(json.ts ?? "");
    } else {
      if (!channel.external_team_id) throw new AppError(400, "This Teams channel has no team id. Refresh channels.");
      const res = await this.chatAuthorized(integ, `${b.teamsGraph}/teams/${encodeURIComponent(channel.external_team_id)}/channels/${encodeURIComponent(channel.external_id)}/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: { contentType: "text", content: text } }) }, "Microsoft Teams");
      if (res.status < 200 || res.status >= 300) this.fail("Microsoft Teams", res);
      const json = parseJsonSafe(res.text) ?? {};
      externalTs = String(json.id ?? "");
    }
    if (externalTs) {
      this.db.prepare(`INSERT INTO chat_posts (id, integration_id, channel_id, external_ts, text, from_self, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)`).run(randomUUID(), integ.id, channel.id, externalTs, text.slice(0, 4000), Date.now());
    }
    this.audit("chat.posted", `Message posted to ${integ.provider} channel ${channel.name} after approval.`, { integrationId: integ.id, channelId: channel.id, externalTs });
    this.events.publish("apps.updated", { area: "chat", integrationId: integ.id, channelId: channel.id, posted: true });
    return { ok: true, integrationId, channelId, externalTs, echo: { externalTs, ignored: true }, text: redactSecrets(text) };
  }

  // ---------- Unified tool runner for app_run ----------
  async runTool(input: Record<string, unknown>): Promise<Record<string, any>> {
    const app = String(input.app ?? input.provider ?? "").trim().toLowerCase();
    const tool = String(input.tool ?? input.action ?? "").trim().toLowerCase();
    const args = (input.args ?? input.input ?? {}) as Record<string, any>;
    if (!app) throw new AppError(400, "app_run needs app (composio, gmail, google_calendar, icloud, slack, teams).");
    if (!tool) throw new AppError(400, "app_run needs a tool name.");
    if (app === "composio") {
      if (tool === "list_tools") return { app, tool, result: await this.composioTools(String(args.toolkit ?? input.toolkit ?? ""), args.refresh === true) };
      if (tool === "list_accounts" || tool === "status") return { app, tool, result: this.listAccounts({ provider: "composio" }) };
      if (tool === "execute" || tool === "run" || tool === "call_tool") {
        const account = args.accountId || input.accountId ? this.accountRow(String(args.accountId ?? input.accountId)) : this.defaultAccount("composio");
        if (account.provider !== "composio" || account.status !== "connected") throw new AppError(400, "The Composio account is not connected yet.");
        const slug = String(args.tool ?? args.slug ?? input.toolSlug ?? "").trim();
        if (!slug) throw new AppError(400, "Specify the Composio tool slug in args.tool.");
        const json = await this.composioFetch(`/api/v3/tools/execute/${encodeURIComponent(slug)}`, { method: "POST", body: JSON.stringify({ arguments: args.arguments ?? args.input ?? {}, connected_account_id: account.external_account_id || undefined, user_id: args.userId ?? "opencrew-owner" }) });
        if (json.successful === false) throw new AppError(502, `Composio tool failed: ${truncate(String(json.error ?? json.message ?? "unknown error"), 220)}`);
        this.audit("app.composio_executed", `Composio tool ${slug} executed.`, { accountId: account.id, tool: slug });
        return { app, tool: slug, result: json.data ?? json };
      }
      throw new AppError(400, "Unsupported Composio action. Use list_tools, list_accounts or execute.");
    }
    if (app === "gmail") {
      const accountId = args.accountId ?? input.accountId;
      if (tool === "list" || tool === "sync" || tool === "inbox" || tool === "search") return { app, tool, result: await this.gmailSync({ accountId, q: args.q ?? args.query, maxResults: args.maxResults }) };
      if (tool === "get" || tool === "read") return { app, tool, result: await this.gmailGetMessage(accountId, String(args.messageId ?? args.id ?? "")) };
      if (tool === "list_drafts" || tool === "drafts") return { app, tool, result: this.gmailDrafts() };
      if (tool === "create_draft" || tool === "draft") return { app, tool, result: await this.gmailCreateDraft({ ...args, accountId }) };
      if (tool === "send_draft") return { app, tool, result: await this.gmailSendDraft(String(args.draftId ?? args.id ?? ""), { approve: args.approve === true }) };
      if (tool === "apply_rule" || tool === "archive" || tool === "mark_read") return { app, tool, result: await this.gmailApplyRule(accountId, String(args.messageId ?? args.id ?? ""), { archive: args.archive === true || tool === "archive", markRead: args.markRead === true || tool === "mark_read", approve: args.approve === true }) };
      throw new AppError(400, "Unsupported Gmail action. Use inbox, get, drafts, create_draft, send_draft or apply_rule.");
    }
    if (["google_calendar", "gcal", "googlecalendar", "calendar"].includes(app)) {
      if (tool === "list_calendars" || tool === "calendars") return { app, tool, result: this.calendarList() };
      if (tool === "list_events" || tool === "events") return { app, tool, result: await this.calendarListEvents(String(args.calendarId ?? ""), { from: args.from, to: args.to }) };
      if (tool === "create_event") return { app, tool, result: await this.calendarCreateEvent(String(args.calendarId ?? ""), args) };
      if (tool === "update_event") return { app, tool, result: await this.calendarUpdateEvent(String(args.calendarId ?? ""), String(args.eventId ?? args.externalId ?? ""), args) };
      if (tool === "delete_event") return { app, tool, result: await this.calendarDeleteEvent(String(args.calendarId ?? ""), String(args.eventId ?? args.externalId ?? ""), { etag: args.etag, approve: args.approve === true }) };
      throw new AppError(400, "Unsupported Google Calendar action. Use calendars, list_events, create_event, update_event or delete_event.");
    }
    if (["icloud", "caldav"].includes(app)) {
      const calendarId = String(args.calendarId ?? "");
      if (tool === "list_events" || tool === "events") return { app, tool, result: await this.calendarListEvents(calendarId, { from: args.from, to: args.to }) };
      if (tool === "create_event") return { app, tool, result: await this.calendarCreateEvent(calendarId, args) };
      if (tool === "update_event") return { app, tool, result: await this.calendarUpdateEvent(calendarId, String(args.eventId ?? args.externalId ?? ""), args) };
      if (tool === "delete_event") return { app, tool, result: await this.calendarDeleteEvent(calendarId, String(args.eventId ?? args.externalId ?? ""), { etag: args.etag, approve: args.approve === true }) };
      throw new AppError(400, "Unsupported iCloud Calendar action. Use list_events, create_event, update_event or delete_event.");
    }
    if (app === "slack" || app === "teams") {
      const chats = this.chatList().filter((c) => c.provider === app);
      const integrationId = String(args.integrationId ?? input.integrationId ?? chats[0]?.id ?? "");
      if (!integrationId) throw new AppError(400, `Connect a ${app} account first in Connected apps.`);
      if (tool === "channels" || tool === "list_channels" || tool === "sync_channels") return { app, tool, result: await this.chatSyncChannels(integrationId) };
      if (tool === "read" || tool === "read_messages") return { app, tool, result: await this.chatRead(integrationId, String(args.channelId ?? ""), { limit: args.limit }) };
      if (tool === "post" || tool === "post_message" || tool === "send") return { app, tool, result: await this.chatPost(integrationId, String(args.channelId ?? ""), { text: args.text, approve: args.approve === true, threadTs: args.threadTs }) };
      throw new AppError(400, `Unsupported ${app} action. Use channels, read_messages or post_message.`);
    }
    throw new AppError(400, "Unsupported app. Use composio, gmail, google_calendar, icloud, slack or teams.");
  }
}
