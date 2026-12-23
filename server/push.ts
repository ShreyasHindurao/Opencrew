import { createCipheriv, createDecipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, sign as cryptoSign } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import { redactAll } from "./logger.ts";
import { isLoopbackHost, normalizeIp } from "./remote.ts";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Buffer {
  const s = String(text ?? "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, "base64");
}

/** True when `now` falls inside quiet hours. Handles ranges that cross midnight. */
export function inQuietHours(now: number | Date, start: string, end: string): boolean {
  const s = String(start ?? "").trim();
  const e = String(end ?? "").trim();
  if (!/^\d{1,2}:\d{2}$/.test(s) || !/^\d{1,2}:\d{2}$/.test(e)) return false;
  const [sh, sm] = s.split(":").map(Number);
  const [eh, em] = e.split(":").map(Number);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return false;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return false;
  const d = now instanceof Date ? now : new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  if (startMin < endMin) return cur >= startMin && cur < endMin;
  return cur >= startMin || cur < endMin;
}

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
  const ip = normalizeIp(h);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ip.includes(":")) {
    if (ip === "::1" || ip === "::") return true;
    if (/^f[cd]/.test(ip) || /^fe[89ab]/.test(ip)) return true;
  }
  return false;
}

export function validatePushEndpoint(endpoint: string): { url: URL; local: boolean } {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new AppError(400, "The push endpoint is not a valid URL.");
  }
  if (u.username || u.password) throw new AppError(400, "The push endpoint must not contain credentials.");
  if (u.protocol === "https:") {
    if (isPrivateHost(u.hostname)) throw new AppError(400, "The push endpoint must be a public https service, not a private address.");
    return { url: u, local: false };
  }
  if (u.protocol === "http:" && isLoopbackHost(u.hostname)) {
    return { url: u, local: true };
  }
  throw new AppError(400, "The push endpoint must use https. Local loopback http is accepted for testing only.");
}

function uaPublicFromB64(p256dh: string): Buffer {
  const buf = fromB64url(p256dh);
  if (buf.length !== 65 || buf[0] !== 0x04) throw new AppError(400, "The push subscription key (p256dh) is not a valid P-256 public key.");
  return buf;
}

function authFromB64(auth: string): Buffer {
  const buf = fromB64url(auth);
  if (buf.length !== 16) throw new AppError(400, "The push subscription auth secret must be 16 bytes.");
  return buf;
}

/**
 * Encrypt a Web Push payload with RFC 8291 (aes128gcm) and RFC 8188 framing.
 * Exported so tests can decrypt and verify the payload.
 */
export function encryptPushPayload(plaintext: Buffer | string, p256dhB64: string, authB64: string): { body: Buffer; salt: Buffer; asPublic: Buffer } {
  const uaPublic = uaPublicFromB64(p256dhB64);
  const auth = authFromB64(authB64);
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  if (asPublic.length !== 65) throw new Error("Unexpected ephemeral key length.");
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const record = Buffer.concat([Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8"), Buffer.from([2])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]);
  return { body: Buffer.concat([header, ct]), salt, asPublic };
}

/** Decrypt a message produced by encryptPushPayload. Used by tests and local diagnostics. */
export function decryptPushPayload(body: Buffer, uaPrivateJwk: { d: string; x: string; y: string }, p256dhB64: string, authB64: string): string {
  if (body.length < 16 + 4 + 1 + 65 + 16) throw new Error("Push body too short.");
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const uaPublic = uaPublicFromB64(p256dhB64);
  const auth = authFromB64(authB64);
  const ecdh = createECDH("prime256v1");
  const priv = Buffer.concat([Buffer.from(uaPrivateJwk.d, "base64url"), Buffer.from(uaPrivateJwk.x, "base64url"), Buffer.from(uaPrivateJwk.y, "base64url")]);
  // createECDH.setPrivateKey expects raw scalar bytes.
  const d = Buffer.from(uaPrivateJwk.d, "base64url");
  void priv;
  ecdh.setPrivateKey(d);
  const shared = ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const tag = ct.subarray(ct.length - 16);
  const data = ct.subarray(0, ct.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(data), decipher.final()]);
  // Strip the last-record delimiter (0x02) or padding delimiter.
  let end = out.length;
  while (end > 0 && (out[end - 1] === 0x00 || out[end - 1] === 0x02 || out[end - 1] === 0x01)) {
    if (out[end - 1] === 0x02) {
      end -= 1;
      break;
    }
    end -= 1;
  }
  return out.subarray(0, end).toString("utf8");
}

export interface PushSubscriptionView {
  id: string;
  label: string;
  endpointHost: string;
  local: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  lastSentAt: number | null;
  lastError: string;
  active: boolean;
}

interface SubRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  user_agent: string;
  local: number;
  created_at: number;
  last_seen_at: number | null;
  last_sent_at: number | null;
  last_error: string;
  revoked_at: number | null;
}

export interface PushDeps {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
  audit?: (action: string, summary: string, data?: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
}

export class WebPushService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  private logger?: PushDeps["logger"];
  private audit?: PushDeps["audit"];
  private fetchImpl: typeof fetch;

  constructor(deps: PushDeps) {
    this.db = deps.db;
    this.store = deps.store;
    this.events = deps.events;
    this.vault = deps.vault;
    this.logger = deps.logger;
    this.audit = deps.audit;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private ensureKeys(): { privateKeyPem: string; publicKey: string } {
    const keyId = "push:vapid";
    if (this.vault.hasSecret(keyId)) {
      try {
        const parsed = JSON.parse(this.vault.getSecret(keyId) ?? "");
        if (parsed.privateKeyPem && parsed.publicKey) return parsed;
      } catch {
        // regenerate below if the stored value is corrupt
      }
    }
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const jwk = pair.publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
    if (!jwk.x || !jwk.y) throw new Error("Could not export VAPID public key.");
    const pub = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
    const stored = { privateKeyPem, publicKey: b64url(pub) };
    this.vault.setSecret(keyId, JSON.stringify(stored));
    return stored;
  }

  /** Public VAPID key for the browser's pushManager.subscribe call. */
  vapidPublicKey(): string {
    return this.ensureKeys().publicKey;
  }

  private vapidJwt(endpoint: string): string {
    const keys = this.ensureKeys();
    const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const audience = new URL(endpoint).origin;
    const payload = b64url(Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:owner@opencrew.local" })));
    const input = `${header}.${payload}`;
    const signature = cryptoSign("sha256", Buffer.from(input), { key: keys.privateKeyPem, dsaEncoding: "ieee-p1363" });
    return `${input}.${b64url(signature)}`;
  }

  private view(row: SubRow): PushSubscriptionView {
    let endpointHost = "";
    try {
      endpointHost = new URL(row.endpoint).host;
    } catch {
      endpointHost = "invalid";
    }
    return {
      id: row.id,
      label: row.label,
      endpointHost,
      local: Boolean(row.local),
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      lastSentAt: row.last_sent_at,
      lastError: row.last_error,
      active: !row.revoked_at,
    };
  }

  subscribe(input: Record<string, unknown>): { subscription: PushSubscriptionView; vapidPublicKey: string } {
    const endpoint = String(input.endpoint ?? "").trim();
    if (!endpoint || endpoint.length > 2000) throw new AppError(400, "The push endpoint is missing or too long.");
    const { local } = validatePushEndpoint(endpoint);
    const p256dh = String(input.p256dh ?? (input.keys as { p256dh?: string } | undefined)?.p256dh ?? "").trim();
    const auth = String(input.auth ?? (input.keys as { auth?: string } | undefined)?.auth ?? "").trim();
    if (!p256dh || !auth) throw new AppError(400, "The push subscription needs p256dh and auth keys.");
    uaPublicFromB64(p256dh);
    authFromB64(auth);
    const label = String(input.label ?? "").trim().slice(0, 60) || (local ? "Local test device" : "Browser device");
    const now = Date.now();
    const existing = this.db.prepare(`SELECT * FROM push_subscriptions WHERE endpoint = ?`).get(endpoint) as SubRow | undefined;
    const activeCount = (this.db.prepare(`SELECT COUNT(*) AS c FROM push_subscriptions WHERE revoked_at IS NULL`).get() as { c: number }).c;
    if (!existing && activeCount >= 10) throw new AppError(400, "This workspace already has 10 active push devices. Revoke one first.");
    const id = existing?.id ?? randomUUID();
    if (existing) {
      this.db.prepare(`UPDATE push_subscriptions SET p256dh = ?, auth = ?, label = ?, local = ?, created_at = ?, last_seen_at = ?, revoked_at = NULL, last_error = '' WHERE id = ?`).run(p256dh, auth, label, local ? 1 : 0, now, now, id);
    } else {
      this.db
        .prepare(`INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, user_agent, local, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, endpoint, p256dh, auth, label, String(input.userAgent ?? "").slice(0, 200), local ? 1 : 0, now, now);
    }
    this.audit?.("notifications.push_subscribed", `Push device “${label}” registered.`, { id, local });
    this.events.publish("notifications.updated", { area: "push" });
    const row = this.db.prepare(`SELECT * FROM push_subscriptions WHERE id = ?`).get(id) as unknown as SubRow;
    return { subscription: this.view(row), vapidPublicKey: this.vapidPublicKey() };
  }

  listSubscriptions(): PushSubscriptionView[] {
    const rows = this.db.prepare(`SELECT * FROM push_subscriptions ORDER BY created_at DESC`).all() as unknown as SubRow[];
    return rows.map((r) => this.view(r));
  }

  revoke(id: string): { ok: boolean } {
    const row = this.db.prepare(`SELECT * FROM push_subscriptions WHERE id = ?`).get(id) as SubRow | undefined;
    if (!row) throw new AppError(404, "Push device not found.");
    this.db.prepare(`UPDATE push_subscriptions SET revoked_at = ? WHERE id = ?`).run(Date.now(), id);
    this.audit?.("notifications.push_revoked", "Push device revoked.", { id });
    this.events.publish("notifications.updated", { area: "push" });
    return { ok: true };
  }

  private async sendOne(row: SubRow, payload: Record<string, unknown>): Promise<{ id: string; ok: boolean; status: number; error: string; local: boolean }> {
    let status = 0;
    let error = "";
    try {
      validatePushEndpoint(row.endpoint);
      const clean = JSON.parse(redactAll(JSON.stringify(payload)));
      const plaintext = Buffer.from(JSON.stringify(clean), "utf8");
      if (plaintext.length > 3000) throw new AppError(400, "Push payload is too large.");
      const { body } = encryptPushPayload(plaintext, row.p256dh, row.auth);
      const res = await this.fetchImpl(row.endpoint, {
        method: "POST",
        headers: {
          TTL: "3600",
          Urgency: "normal",
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          Authorization: `vapid t=${this.vapidJwt(row.endpoint)}, k=${this.vapidPublicKey()}`,
        },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(8000),
      });
      status = res.status;
      if (!res.ok) error = `Push service returned ${res.status}.`.slice(0, 200);
    } catch (err) {
      error = redactAll(err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
    const ok = !error && status >= 200 && status < 300;
    const now = Date.now();
    if (ok) {
      this.db.prepare(`UPDATE push_subscriptions SET last_sent_at = ?, last_error = '' WHERE id = ?`).run(now, row.id);
    } else {
      this.db.prepare(`UPDATE push_subscriptions SET last_error = ? WHERE id = ?`).run(error || "Push failed.", row.id);
      this.logger?.warn("Web push failed", { id: row.id, error });
    }
    return { id: row.id, ok, status, error, local: Boolean(row.local) };
  }

  /** Send a minimal payload to one subscription or to every active subscription. */
  async send(payload: Record<string, unknown>, subscriptionId?: string): Promise<{ sent: number; failed: number; results: { id: string; ok: boolean; status: number; error: string; local: boolean }[] }> {
    let rows: SubRow[];
    if (subscriptionId) {
      const row = this.db.prepare(`SELECT * FROM push_subscriptions WHERE id = ?`).get(subscriptionId) as SubRow | undefined;
      if (!row) throw new AppError(404, "Push device not found.");
      if (row.revoked_at) throw new AppError(400, "This push device is revoked.");
      rows = [row];
    } else {
      rows = this.db.prepare(`SELECT * FROM push_subscriptions WHERE revoked_at IS NULL`).all() as unknown as SubRow[];
    }
    const results = await Promise.all(rows.map((r) => this.sendOne(r, payload)));
    return { sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }
}
