import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { networkInterfaces } from "node:os";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";

export function normalizeIp(raw: string | undefined | null): string {
  let ip = String(raw ?? "").trim();
  if (!ip) return "";
  // Strip IPv6 zone and IPv4-mapped prefix.
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (ip.startsWith("::ffff:")) ip = ip.slice("::ffff:".length);
  if (ip === "::1") ip = "127.0.0.1";
  return ip.toLowerCase();
}

export function isValidIp(ip: string): boolean {
  const v = normalizeIp(ip);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) {
    return v.split(".").every((p) => Number(p) >= 0 && Number(p) <= 255);
  }
  return /^[0-9a-f:]+$/.test(v) && v.includes(":");
}

function ipv4ToInt(ip: string): number | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null;
  const parts = ip.split(".").map(Number);
  if (parts.some((n) => n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function expandIpv6(ip: string): number[] | null {
  const v = normalizeIp(ip);
  if (!v.includes(":")) return null;
  const halves = v.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...head, ...new Array(Math.max(0, missing)).fill("0"), ...tail];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

/** Does an IP match a single IP or a CIDR range? */
export function ipMatches(ip: string, rule: string): boolean {
  const target = normalizeIp(ip);
  const entry = normalizeIp(rule);
  if (!target || !entry) return false;
  const [base, prefixRaw] = entry.split("/");
  if (prefixRaw === undefined) return target === base;
  const prefix = Number(prefixRaw);
  if (!Number.isInteger(prefix)) return false;
  const v4Target = ipv4ToInt(target);
  const v4Base = ipv4ToInt(base);
  if (v4Target !== null && v4Base !== null) {
    if (prefix < 0 || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (v4Target & mask) === (v4Base & mask);
  }
  const a = expandIpv6(target);
  const b = expandIpv6(base);
  if (!a || !b) return false;
  if (prefix < 0 || prefix > 128) return false;
  let bits = prefix;
  for (let i = 0; i < 8 && bits > 0; i++) {
    const take = Math.min(16, bits);
    const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if ((a[i] & mask) !== (b[i] & mask)) return false;
    bits -= take;
  }
  return true;
}

export function ipInList(ip: string, rules: string[]): boolean {
  if (!ip) return false;
  return rules.some((r) => ipMatches(ip, r));
}

/** Parse a comma/space/newline separated list of IPs and CIDRs. */
export function parseProxyList(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.join(",") : String(input ?? "");
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const entry = part.trim();
    if (!entry) continue;
    const [base, prefix] = entry.split("/");
    if (!isValidIp(base)) throw new AppError(400, `“${entry}” is not a valid IP address or CIDR range.`);
    if (prefix !== undefined) {
      const max = normalizeIp(base).includes(":") ? 128 : 32;
      const n = Number(prefix);
      if (!Number.isInteger(n) || n < 0 || n > max) throw new AppError(400, `“${entry}” has an invalid CIDR prefix.`);
    }
    const normalized = prefix !== undefined ? `${normalizeIp(base)}/${Number(prefix)}` : normalizeIp(base);
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function parseOriginList(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.join(",") : String(input ?? "");
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const entry = part.trim();
    if (!entry) continue;
    let u: URL;
    try {
      u = new URL(entry);
    } catch {
      throw new AppError(400, `“${entry}” is not a valid origin.`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new AppError(400, "Allowed origins must use http or https.");
    if (u.origin === "null") throw new AppError(400, `“${entry}” is not a valid origin.`);
    if (!out.includes(u.origin)) out.push(u.origin);
  }
  return out;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".localhost");
}

export interface ResolvedClient {
  peerIp: string;
  clientIp: string;
  viaTrustedProxy: boolean;
  proto: "http" | "https";
  secure: boolean;
  host: string;
  origin: string;
}

export interface RemoteAccessConfig {
  bindHost: string;
  port: number;
  publicUrl: string;
  publicUrlSource: "env" | "settings" | "none";
  trustedProxies: string[];
  allowedOrigins: string[];
  httpsReady: boolean;
  localOnly: boolean;
  cookieSecure: boolean;
  envOverrides: { publicUrl: boolean; trustedProxies: boolean; allowedOrigins: boolean };
  warnings: string[];
}

export interface RemoteAccessDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  port: number;
  bindHost?: string;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
  audit?: (action: string, summary: string, data?: Record<string, unknown>) => void;
}

export class RemoteAccessService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  port: number;
  envBindHost: string;
  private logger?: RemoteAccessDeps["logger"];
  private audit?: RemoteAccessDeps["audit"];

  constructor(deps: RemoteAccessDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.port = deps.port;
    this.envBindHost = String(deps.bindHost ?? process.env.OPENCREW_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
    this.logger = deps.logger;
    this.audit = deps.audit;
    this.ensureRow();
  }

  private ensureRow(): void {
    this.db.prepare(`INSERT OR IGNORE INTO remote_access_settings (id, public_url, trusted_proxies, allowed_origins, updated_at) VALUES (1, '', '', '', ?)`).run(Date.now());
  }

  private row(): { public_url: string; trusted_proxies: string; allowed_origins: string; updated_at: number } {
    return this.db.prepare(`SELECT public_url, trusted_proxies, allowed_origins, updated_at FROM remote_access_settings WHERE id = 1`).get() as {
      public_url: string;
      trusted_proxies: string;
      allowed_origins: string;
      updated_at: number;
    };
  }

  private envValues(): { publicUrl: string; trustedProxies: string; allowedOrigins: string } {
    return {
      publicUrl: String(process.env.OPENCREW_PUBLIC_URL ?? "").trim(),
      trustedProxies: String(process.env.OPENCREW_TRUSTED_PROXIES ?? "").trim(),
      allowedOrigins: String(process.env.OPENCREW_ALLOWED_ORIGINS ?? "").trim(),
    };
  }

  private normalizePublicUrl(raw: string): string {
    const value = raw.trim().replace(/\/+$/, "");
    if (!value) return "";
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      throw new AppError(400, "The public URL is not a valid URL. Use a full URL such as https://crew.example.com.");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new AppError(400, "The public URL must start with https:// (or http:// for local testing).");
    if (u.username || u.password) throw new AppError(400, "Do not put credentials in the public URL.");
    if (u.search || u.hash) throw new AppError(400, "The public URL must not contain a query string or fragment.");
    return u.toString().replace(/\/+$/, "");
  }

  /** Raw stored/env values merged; invalid env values are reported, not thrown. */
  config(): RemoteAccessConfig {
    const row = this.row();
    const env = this.envValues();
    const publicRaw = env.publicUrl || row.public_url || "";
    let publicUrl = "";
    try {
      publicUrl = publicRaw ? this.normalizePublicUrl(publicRaw) : "";
    } catch {
      publicUrl = "";
    }
    let trustedProxies: string[] = [];
    try {
      trustedProxies = parseProxyList(env.trustedProxies || row.trusted_proxies || "");
    } catch {
      trustedProxies = [];
    }
    let allowedOrigins: string[] = [];
    try {
      allowedOrigins = parseOriginList(env.allowedOrigins || row.allowed_origins || "");
    } catch {
      allowedOrigins = [];
    }
    let httpsReady = false;
    try {
      const u = publicUrl ? new URL(publicUrl) : null;
      httpsReady = Boolean(u && u.protocol === "https:" && !isLoopbackHost(u.hostname));
    } catch {
      httpsReady = false;
    }
    const warnings: string[] = [];
    if (publicRaw && !publicUrl) warnings.push("The saved public URL is not valid, so public links stay local.");
    if (publicUrl && publicUrl.startsWith("http://")) warnings.push("The public URL uses http, not https. Public links stay local until you configure https.");
    if (publicUrl && httpsReady && trustedProxies.length === 0) warnings.push("A public URL is set, but no trusted proxy IPs are configured. Forwarded headers are ignored until you add your reverse proxy.");
    if (trustedProxies.length > 0 && !env.trustedProxies && !row.trusted_proxies) warnings.push("Trusted proxies are listed but empty.");
    if (this.envBindHost !== "127.0.0.1" && this.envBindHost !== "localhost" && this.envBindHost !== "::1") warnings.push(`The server binds to ${this.envBindHost}, not loopback. Put it behind a firewall or reverse proxy.`);
    if (!publicUrl) warnings.push("No public URL is configured. Share links, webhooks and the Bot API are local-only.");
    return {
      bindHost: this.envBindHost,
      port: this.port,
      publicUrl: publicUrl && httpsReady ? publicUrl : publicUrl && publicUrl.startsWith("http://") ? publicUrl : publicUrl,
      publicUrlSource: env.publicUrl ? "env" : row.public_url ? "settings" : "none",
      trustedProxies,
      allowedOrigins,
      httpsReady,
      localOnly: !httpsReady,
      cookieSecure: httpsReady,
      envOverrides: {
        publicUrl: Boolean(env.publicUrl),
        trustedProxies: Boolean(env.trustedProxies),
        allowedOrigins: Boolean(env.allowedOrigins),
      },
      warnings,
    };
  }

  update(input: Record<string, unknown>): RemoteAccessConfig {
    const cur = this.row();
    const env = this.envValues();
    let publicUrl = cur.public_url;
    if (input.publicUrl !== undefined) publicUrl = this.normalizePublicUrl(String(input.publicUrl ?? ""));
    let proxies = cur.trusted_proxies;
    if (input.trustedProxies !== undefined) proxies = parseProxyList(input.trustedProxies).join(",");
    let origins = cur.allowed_origins;
    if (input.allowedOrigins !== undefined) origins = parseOriginList(input.allowedOrigins).join(",");
    const now = Date.now();
    this.db.prepare(`UPDATE remote_access_settings SET public_url = ?, trusted_proxies = ?, allowed_origins = ?, updated_at = ? WHERE id = 1`).run(publicUrl, proxies, origins, now);
    // Existing share/webhook services read this setting. Only mirror a valid https public origin.
    let mirror = "";
    try {
      const u = publicUrl ? new URL(publicUrl) : null;
      if (u && u.protocol === "https:" && !isLoopbackHost(u.hostname)) mirror = publicUrl.replace(/\/+$/, "");
    } catch {
      mirror = "";
    }
    this.store.setSetting("remote.public_base_url", mirror);
    this.events.publish("remote.updated", { config: this.config() });
    this.audit?.("remote.settings_updated", "Remote access settings saved.", { hasPublicUrl: Boolean(publicUrl), trustedProxyCount: proxies ? proxies.split(",").length : 0, allowedOriginCount: origins ? origins.split(",").length : 0 });
    this.logger?.info("Remote access settings updated", { hasPublicUrl: Boolean(publicUrl), trustedProxies: Boolean(env.trustedProxies) });
    return this.config();
  }

  localBaseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Only a valid https public origin is used to build public links. */
  publicBaseUrl(): string | null {
    const cfg = this.config();
    if (!cfg.httpsReady) return null;
    return cfg.publicUrl.replace(/\/+$/, "");
  }

  resolveClient(req: IncomingMessage): ResolvedClient {
    const cfg = this.config();
    const peerIp = normalizeIp(req.socket.remoteAddress);
    const via = cfg.trustedProxies.length > 0 && ipInList(peerIp, cfg.trustedProxies);
    let clientIp = peerIp;
    let proto: "http" | "https" = (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
    let host = String(req.headers.host ?? "");
    if (via) {
      const xff = String(req.headers["x-forwarded-for"] ?? "");
      if (xff) {
        const chain = xff
          .split(",")
          .map((v) => normalizeIp(v))
          .filter((v) => v && isValidIp(v));
        // Walk from the proxy side: the first address that is not a trusted proxy is the client.
        for (let i = chain.length - 1; i >= 0; i--) {
          if (!ipInList(chain[i], cfg.trustedProxies)) {
            clientIp = chain[i];
            break;
          }
        }
      }
      const xfp = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
      if (xfp === "https" || xfp === "http") proto = xfp;
      const xfh = String(req.headers["x-forwarded-host"] ?? "").split(",")[0].trim();
      if (xfh && /^[a-zA-Z0-9.\-:\[\]]+$/.test(xfh)) host = xfh;
    }
    return {
      peerIp,
      clientIp: clientIp || peerIp,
      viaTrustedProxy: via,
      proto,
      secure: proto === "https",
      host,
      origin: String(req.headers.origin ?? ""),
    };
  }

  cookieSecure(req: IncomingMessage): boolean {
    return this.resolveClient(req).secure;
  }

  isOriginAllowed(origin: string, host: string): boolean {
    if (!origin) return true;
    let o: URL;
    try {
      o = new URL(origin);
    } catch {
      return false;
    }
    if (o.protocol !== "http:" && o.protocol !== "https:") return false;
    if (host && o.host === host) return true;
    const cfg = this.config();
    if (cfg.allowedOrigins.includes(o.origin)) return true;
    try {
      if (cfg.publicUrl && cfg.httpsReady && new URL(cfg.publicUrl).origin === o.origin) return true;
    } catch {
      // ignore
    }
    return false;
  }

  checkRequestOrigin(req: IncomingMessage): void {
    const origin = String(req.headers.origin ?? "");
    if (!origin) return;
    const info = this.resolveClient(req);
    if (!this.isOriginAllowed(origin, info.host)) throw new AppError(403, "Request origin is not allowed.");
  }

  /** CORS headers for the explicit public Bot API only. */
  corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = String(req.headers.origin ?? "");
    if (!origin) return {};
    const info = this.resolveClient(req);
    if (!this.isOriginAllowed(origin, info.host)) return {};
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, X-API-Key",
      "Access-Control-Max-Age": "600",
    };
  }

  tailscaleStatus(): { detected: boolean; addresses: string[]; guidance: string } {
    const addresses: string[] = [];
    try {
      const ifaces = networkInterfaces();
      for (const list of Object.values(ifaces)) {
        for (const a of list ?? []) {
          if (a.family === "IPv4" && a.address && ipMatches(a.address, "100.64.0.0/10")) addresses.push(a.address);
        }
      }
    } catch {
      // ignore
    }
    return {
      detected: addresses.length > 0,
      addresses,
      guidance:
        "Install Tailscale on this computer and your client, then run `tailscale serve https / http://127.0.0.1:" +
        this.port +
        "` (private tailnet) or `tailscale funnel` (public). Keep OpenCrew bound to 127.0.0.1. OpenCrew does not install Tailscale or change firewall rules.",
    };
  }

  diagnostics() {
    const cfg = this.config();
    const ts = this.tailscaleStatus();
    const base = this.publicBaseUrl();
    const local = this.localBaseUrl();
    const linkBase = base ?? local;
    const checks: { id: string; label: string; status: "ok" | "warn" | "fail"; detail: string }[] = [];
    checks.push({
      id: "bind",
      label: "Server bind address",
      status: cfg.bindHost === "127.0.0.1" || cfg.bindHost === "localhost" || cfg.bindHost === "::1" ? "ok" : "warn",
      detail: `The server listens on ${cfg.bindHost}:${cfg.port}. Keep 127.0.0.1 when you use a reverse proxy or Tailscale Serve.`,
    });
    checks.push({
      id: "public-url",
      label: "Public URL",
      status: !cfg.publicUrl ? "warn" : cfg.httpsReady ? "ok" : "fail",
      detail: !cfg.publicUrl
        ? "No public URL. Links stay local-only."
        : cfg.httpsReady
          ? `Using ${cfg.publicUrl} for public links.`
          : "The public URL is not https, so public links stay local-only.",
    });
    checks.push({
      id: "proxy",
      label: "Trusted proxies",
      status: cfg.httpsReady && cfg.trustedProxies.length === 0 ? "warn" : "ok",
      detail: cfg.trustedProxies.length
        ? `Forwarded headers trusted only from: ${cfg.trustedProxies.join(", ")}.`
        : "No proxy addresses are trusted. X-Forwarded-* headers from clients are ignored.",
    });
    checks.push({
      id: "https",
      label: "HTTPS and secure cookies",
      status: cfg.httpsReady ? "ok" : "warn",
      detail: cfg.httpsReady
        ? "Set-Cookie uses Secure when requests arrive over https or through a trusted proxy that reports https."
        : "Local HTTP only. Browsers only allow Web Push and secure cookies on https or localhost.",
    });
    checks.push({
      id: "tailscale",
      label: "Tailscale",
      status: "ok",
      detail: ts.detected ? `Tailscale addresses detected: ${ts.addresses.join(", ")}.` : "No Tailscale address (100.64.0.0/10) was detected on this computer.",
    });
    if (!ts.detected) checks[checks.length - 1].status = "warn";
    checks.push({
      id: "robots",
      label: "Search engine indexing",
      status: "ok",
      detail: "App pages and API responses send X-Robots-Tag: noindex, nofollow.",
    });
    return {
      config: cfg,
      client: { localBaseUrl: local, localOnly: cfg.localOnly },
      checks,
      warnings: cfg.warnings,
      instructions: {
        tailscale: ts.guidance,
        caddy: `crew.example.com {\n    reverse_proxy 127.0.0.1:${cfg.port}\n}`,
        nginx: `server {\n    listen 443 ssl;\n    server_name crew.example.com;\n    location / {\n        proxy_pass http://127.0.0.1:${cfg.port};\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header X-Forwarded-Host $host;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n    }\n}`,
        firewall: "Open only the ports your reverse proxy or Tailscale needs. Do not expose the OpenCrew port directly to the internet.",
        notes: [
          "OpenCrew never installs a proxy or Tailscale and never binds publicly by default.",
          `Add your proxy IP (for example 127.0.0.1 when the proxy runs on this computer) to Trusted proxies: ${local} sits on this machine.`,
          `Set the public URL to your https origin (for example https://crew.example.com) and add it to Allowed origins when the browser page is served from that origin.`,
        ],
      },
      testLinks: {
        app: linkBase,
        botApi: `${linkBase}/api/v1`,
        share: `${linkBase}/share/<token>`,
        webhook: `${linkBase}/hooks/<publicId>`,
        localOnly: !base,
      },
    };
  }
}
