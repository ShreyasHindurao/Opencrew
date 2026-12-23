import { randomBytes, scryptSync, timingSafeEqual, createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = "opencrew_session";

export interface Session {
  id: string;
  csrfToken: string;
  expiresAt: number;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export class AuthService {
  private db: DatabaseSync;
  private failedLogins = new Map<string, { count: number; first: number }>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  hasOwner(): boolean {
    return Boolean(this.db.prepare(`SELECT id FROM users LIMIT 1`).get());
  }

  setup(password: string): { token: string; csrfToken: string } {
    if (this.hasOwner()) throw new AuthError(409, "Setup is closed. The owner already exists.");
    if (typeof password !== "string" || password.length < 8) {
      throw new AuthError(400, "Use a password with at least 8 characters.");
    }
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO users (id, password_hash, created_at) VALUES (?, ?, ?)`)
      .run(id, hashPassword(password), Date.now());
    return this.createSession(id);
  }

  login(password: string, clientKey: string): { token: string; csrfToken: string } {
    this.checkRateLimit(clientKey);
    const user = this.db.prepare(`SELECT id, password_hash FROM users LIMIT 1`).get() as
      | { id: string; password_hash: string }
      | undefined;
    if (!user || typeof password !== "string" || !verifyPassword(password, user.password_hash)) {
      this.recordFailure(clientKey);
      throw new AuthError(401, "Wrong password. Try again.");
    }
    this.failedLogins.delete(clientKey);
    return this.createSession(user.id);
  }

  private createSession(userId: string): { token: string; csrfToken: string } {
    const token = randomBytes(32).toString("hex");
    const csrfToken = randomBytes(24).toString("hex");
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO sessions (id, user_id, token_hash, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), userId, hashToken(token), csrfToken, now, now + SESSION_TTL_MS);
    return { token, csrfToken };
  }

  getSession(req: IncomingMessage): Session | null {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (!token) return null;
    const row = this.db
      .prepare(`SELECT id, csrf_token, expires_at FROM sessions WHERE token_hash = ?`)
      .get(hashToken(token)) as { id: string; csrf_token: string; expires_at: number } | undefined;
    if (!row) return null;
    if (row.expires_at < Date.now()) {
      this.db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(hashToken(token));
      return null;
    }
    return { id: row.id, csrfToken: row.csrf_token, expiresAt: row.expires_at };
  }

  logout(req: IncomingMessage): void {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) this.db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(hashToken(token));
  }

  private checkRateLimit(key: string): void {
    const entry = this.failedLogins.get(key);
    if (!entry) return;
    if (Date.now() - entry.first > 10 * 60_000) {
      this.failedLogins.delete(key);
      return;
    }
    if (entry.count >= 8) throw new AuthError(429, "Too many tries. Wait a few minutes and try again.");
  }

  private recordFailure(key: string): void {
    const entry = this.failedLogins.get(key);
    if (!entry || Date.now() - entry.first > 10 * 60_000) {
      this.failedLogins.set(key, { count: 1, first: Date.now() });
    } else {
      entry.count += 1;
    }
  }
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
