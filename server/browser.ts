import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { BrowserDownload, BrowserMode, BrowserProfile, BrowserSession } from "../shared/types.ts";
import type { Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import type { Logger } from "./logger.ts";

type Row = Record<string, any>;

export class BrowserError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_PAGE_TEXT = 20_000;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

function isPrivateAddress(address: string): boolean {
  const addr = address.toLowerCase();
  if (isIP(addr) === 4) {
    const parts = addr.split(".").map(Number);
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (isIP(addr) === 6) {
    if (addr === "::1" || addr === "::") return true;
    if (addr.startsWith("fc") || addr.startsWith("fd") || addr.startsWith("fe80")) return true;
    if (addr.startsWith("::ffff:")) return isPrivateAddress(addr.slice(7));
  }
  return false;
}

/**
 * SSRF-safe URL check for browser navigation. Blocks non-web schemes and private,
 * loopback, link-local and metadata addresses unless the owner allows local URLs.
 */
export async function assertSafeBrowserUrl(raw: string, allowLocal: boolean): Promise<URL> {
  const text = String(raw ?? "").trim();
  if (!text) throw new BrowserError(400, "Enter a web address.");
  if (text.length > 2000) throw new BrowserError(400, "That address is too long.");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new BrowserError(400, "Enter a full http:// or https:// address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BrowserError(400, "Only http:// and https:// addresses are allowed.");
  }
  if (url.username || url.password) throw new BrowserError(400, "Do not put user names or passwords in the address.");
  const host = url.hostname.toLowerCase();
  if (host === "metadata.google.internal" || host.endsWith(".internal") || host === "metadata") {
    throw new BrowserError(400, "That host is an internal metadata address and is blocked.");
  }
  const localHost = host === "localhost" || host.endsWith(".localhost");
  if (isPrivateAddress(host) || localHost) {
    if (!allowLocal) {
      throw new BrowserError(
        403,
        "Local and private network addresses are blocked. The owner can enable local URLs in the computer settings.",
      );
    }
    return url;
  }
  let addresses: { address: string }[] = [];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new BrowserError(400, `Could not find the host “${host}”.`);
  }
  if (addresses.length === 0) throw new BrowserError(400, `Could not find the host “${host}”.`);
  for (const a of addresses) {
    if (isPrivateAddress(a.address)) {
      if (!allowLocal) {
        throw new BrowserError(
          403,
          "That address points to a private or local network and is blocked. The owner can enable local URLs in the computer settings.",
        );
      }
    }
  }
  return url;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type CdpListener = (method: string, params: any, sessionId?: string) => void;

/** Small Chrome DevTools Protocol client over the built-in Node WebSocket. */
class CdpConnection {
  private ws: any;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private listeners = new Set<CdpListener>();
  closed = false;

  static connect(url: string, timeoutMs = 15_000): Promise<CdpConnection> {
    const WS = (globalThis as any).WebSocket;
    if (!WS) return Promise.reject(new BrowserError(500, "This Node.js runtime has no WebSocket client."));
    return new Promise((resolveConnect, reject) => {
      const ws = new WS(url);
      const conn = new CdpConnection();
      conn.ws = ws;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new BrowserError(504, "The browser did not answer in time."));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveConnect(conn);
      });
      ws.addEventListener("error", () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new BrowserError(502, "Could not connect to the browser endpoint."));
      });
      ws.addEventListener("message", (ev: any) => conn.onMessage(String(ev.data)));
      ws.addEventListener("close", () => conn.onClose());
    });
  }

  private onMessage(text: string): void {
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new BrowserError(502, String(msg.error.message ?? "Browser command failed.")));
      else pending.resolve(msg.result ?? {});
      return;
    }
    if (typeof msg.method === "string") {
      for (const listener of this.listeners) {
        try {
          listener(msg.method, msg.params ?? {}, msg.sessionId);
        } catch {
          // listener errors do not break the connection
        }
      }
    }
  }

  private onClose(): void {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new BrowserError(502, "The browser connection closed."));
    }
    this.pending.clear();
  }

  on(listener: CdpListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 20_000): Promise<any> {
    if (this.closed) return Promise.reject(new BrowserError(502, "The browser connection is closed."));
    const id = this.nextId++;
    return new Promise((resolveSend, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError(504, `Browser command “${method}” timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveSend, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new BrowserError(502, "Could not send a command to the browser."));
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
    }
    this.pending.clear();
  }
}

const KEY_CODES: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  PageDown: { code: "PageDown", vk: 34 },
  PageUp: { code: "PageUp", vk: 33 },
};

const CHROME_CANDIDATES: Record<string, string[]> = {
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ],
  linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"],
};

interface ActiveBrowserSession {
  row: BrowserSession;
  profile: Row;
  conn: CdpConnection;
  sessionId: string;
  targetId: string;
  mode: BrowserMode;
  child: ChildProcess | null;
  downloadDir: string;
  downloadNames: Map<string, string>;
}

export interface BrowserServiceOptions {
  db: DatabaseSync;
  dataDir: string;
  store: Store;
  events: EventHub;
  vault: Vault;
  logger: Logger;
  saveScreenshot?: (input: { botId: string; profileId: string; dataUrl: string; label: string }) => { id: string; name: string } | null;
}

/**
 * Built-in and hosted browser service. One profile per bot gives each bot its own
 * cookies, storage and downloads. A profile lock stops two sessions sharing a folder.
 */
export class BrowserService {
  db: DatabaseSync;
  dataDir: string;
  store: Store;
  events: EventHub;
  vault: Vault;
  logger: Logger;
  saveScreenshot: BrowserServiceOptions["saveScreenshot"];
  private active = new Map<string, ActiveBrowserSession>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(opts: BrowserServiceOptions) {
    this.db = opts.db;
    this.dataDir = opts.dataDir;
    this.store = opts.store;
    this.events = opts.events;
    this.vault = opts.vault;
    this.logger = opts.logger;
    this.saveScreenshot = opts.saveScreenshot;
    mkdirSync(join(this.dataDir, "browser-profiles"), { recursive: true });
  }

  // ── Settings ────────────────────────────────────────────────

  allowLocalUrls(): boolean {
    return this.store.getSetting("env.allow_local_urls") === "1";
  }

  browserExecutable(): string | null {
    const configured = (this.store.getSetting("env.browser_executable") ?? "").trim();
    if (configured) return existsSync(configured) ? configured : null;
    const fromEnv = (process.env.OPENCREW_BROWSER_EXECUTABLE ?? "").trim();
    if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
    for (const p of CHROME_CANDIDATES[process.platform] ?? []) {
      if (existsSync(p)) return p;
    }
    return null;
  }

  hostedBrowserConfig(): { url: string; token: string | null } {
    const url = (this.store.getSetting("env.hosted_browser_url") ?? "").trim() || "wss://production-sfo.browserless.io";
    const token = this.vault.getSecret("env:browser:hosted");
    return { url, token };
  }

  // ── Profiles ────────────────────────────────────────────────

  private toSession(r?: Row | null): BrowserSession | null {
    if (!r) return null;
    return {
      id: r.id,
      profileId: r.profile_id,
      botId: r.bot_id,
      mode: r.mode,
      endpoint: r.endpoint,
      status: r.status,
      startedAt: r.started_at,
      stoppedAt: r.stopped_at ?? null,
      lastError: r.last_error ?? "",
    };
  }

  private toDownload(r: Row): BrowserDownload {
    return {
      id: r.id,
      sessionId: r.session_id,
      profileId: r.profile_id,
      botId: r.bot_id,
      filename: r.filename,
      path: r.path,
      size: r.size,
      createdAt: r.created_at,
    };
  }

  private profileView(row: Row): BrowserProfile {
    const session = this.toSession(
      this.db.prepare(`SELECT * FROM browser_sessions WHERE profile_id = ? AND status IN ('starting', 'active') ORDER BY started_at DESC LIMIT 1`).get(row.id) as Row | undefined,
    );
    const downloads = (this.db.prepare(`SELECT * FROM browser_downloads WHERE profile_id = ? ORDER BY created_at DESC LIMIT 20`).all(row.id) as Row[]).map((r) => this.toDownload(r));
    return {
      id: row.id,
      botId: row.bot_id,
      name: row.name,
      mode: row.mode,
      status: this.active.has(row.id) ? "running" : row.status,
      lockedBy: this.active.get(row.id)?.row.id ?? row.locked_by ?? null,
      lockedAt: row.locked_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      session,
      downloads,
    };
  }

  listProfiles(filter: { botId?: string } = {}): BrowserProfile[] {
    const rows = filter.botId
      ? (this.db.prepare(`SELECT * FROM browser_profiles WHERE bot_id = ? ORDER BY created_at ASC`).all(filter.botId) as Row[])
      : (this.db.prepare(`SELECT * FROM browser_profiles ORDER BY created_at ASC`).all() as Row[]);
    return rows.map((r) => this.profileView(r));
  }

  getProfileRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM browser_profiles WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new BrowserError(404, "Browser profile not found.");
    return row;
  }

  getProfile(id: string): BrowserProfile {
    return this.profileView(this.getProfileRow(id));
  }

  profileDirFor(id: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new BrowserError(400, "Invalid browser profile id.");
    return join(this.dataDir, "browser-profiles", id);
  }

  createProfile(botId: string, input: { name?: string; mode?: string } = {}): BrowserProfile {
    this.store.getBot(botId);
    const mode: BrowserMode = input.mode === "hosted" ? "hosted" : "builtin";
    const name = String(input.name ?? "").trim().slice(0, 80) || `Browser profile`;
    const id = randomUUID();
    const dir = this.profileDirFor(id);
    mkdirSync(join(dir, "downloads"), { recursive: true });
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO browser_profiles (id, bot_id, name, mode, profile_dir, status, locked_by, locked_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', NULL, NULL, ?, ?)`)
      .run(id, botId, name, mode, dir, now, now);
    this.audit(botId, "browser.profile_created", `Browser profile created (${mode}).`, { profileId: id, botId, mode });
    this.events.publish("environments.updated", { profileId: id, botId });
    return this.getProfile(id);
  }

  updateProfile(id: string, patch: { name?: string; mode?: string }): BrowserProfile {
    const row = this.getProfileRow(id);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || row.name : row.name;
    const mode = patch.mode === "hosted" || patch.mode === "builtin" ? patch.mode : row.mode;
    if (mode !== row.mode && this.active.has(id)) throw new BrowserError(409, "Stop the browser session before you change its mode.");
    this.db.prepare(`UPDATE browser_profiles SET name = ?, mode = ?, updated_at = ? WHERE id = ?`).run(name, mode, Date.now(), id);
    return this.getProfile(id);
  }

  deleteProfile(id: string): void {
    const row = this.getProfileRow(id);
    if (this.active.has(id) || row.locked_by) throw new BrowserError(409, "Stop the browser session before you delete the profile.");
    const dir = this.profileDirFor(id);
    const base = resolve(join(this.dataDir, "browser-profiles"));
    const target = resolve(dir);
    if (target.startsWith(base + "\\") || target.startsWith(base + "/")) {
      rmSync(target, { recursive: true, force: true });
    }
    const envs = this.db.prepare(`SELECT id FROM environments WHERE browser_profile_id = ?`).all(id) as Row[];
    for (const e of envs) this.db.prepare(`UPDATE environments SET browser_profile_id = NULL, updated_at = ? WHERE id = ?`).run(Date.now(), e.id);
    this.db.prepare(`DELETE FROM browser_profiles WHERE id = ?`).run(id);
    this.audit(row.bot_id, "browser.profile_deleted", "Browser profile deleted.", { profileId: id, botId: row.bot_id });
    this.events.publish("environments.updated", { profileId: id, deleted: true });
  }

  resetProfile(id: string): BrowserProfile {
    const row = this.getProfileRow(id);
    if (this.active.has(id) || row.locked_by) throw new BrowserError(409, "Stop the browser session before you reset the profile.");
    const dir = this.profileDirFor(id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "downloads"), { recursive: true });
    this.db.prepare(`UPDATE browser_profiles SET status = 'idle', updated_at = ? WHERE id = ?`).run(Date.now(), id);
    this.audit(row.bot_id, "browser.profile_reset", "Browser profile data was reset.", { profileId: id, botId: row.bot_id });
    return this.getProfile(id);
  }

  // ── Sessions ────────────────────────────────────────────────

  private ensureDefaultProfile(botId: string, mode?: string): Row {
    const existing = this.db
      .prepare(`SELECT * FROM browser_profiles WHERE bot_id = ? AND mode = ? ORDER BY created_at ASC LIMIT 1`)
      .get(botId, mode === "hosted" ? "hosted" : "builtin") as Row | undefined;
    if (existing) return existing;
    const created = this.createProfile(botId, { mode: mode === "hosted" ? "hosted" : "builtin", name: `${mode === "hosted" ? "Hosted browser" : "Built-in browser"}` });
    return this.getProfileRow(created.id);
  }

  activeSessionForBot(botId: string): ActiveBrowserSession | null {
    for (const s of this.active.values()) {
      if (s.row.botId === botId && s.row.status === "active") return s;
    }
    return null;
  }

  private audit(botId: string | null, type: string, summary: string, data: Record<string, unknown>): void {
    try {
      this.db
        .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
        .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
    } catch {
      // audit must not break the action
    }
    void botId;
  }

  async startSession(botId: string, opts: { profileId?: string; mode?: string } = {}): Promise<BrowserProfile> {
    this.store.getBot(botId);
    const profile = opts.profileId ? this.getProfileRow(opts.profileId) : this.ensureDefaultProfile(botId, opts.mode);
    if (profile.bot_id !== botId) throw new BrowserError(403, "That browser profile belongs to another bot.");
    const mode: BrowserMode = (opts.mode === "hosted" || opts.mode === "builtin" ? opts.mode : profile.mode) === "hosted" ? "hosted" : "builtin";
    const now = Date.now();
    // Atomic profile lock: only one session may use a profile folder.
    const lock = this.db
      .prepare(`UPDATE browser_profiles SET locked_by = ?, locked_at = ?, status = 'starting', updated_at = ? WHERE id = ? AND (locked_by IS NULL OR locked_by = '')`)
      .run("pending", now, now, profile.id);
    if (Number(lock.changes) !== 1) throw new BrowserError(409, "This browser profile is already in use by another session.");
    const sessionId = randomUUID();
    this.db
      .prepare(`INSERT INTO browser_sessions (id, profile_id, bot_id, mode, endpoint, status, started_at, stopped_at, last_error) VALUES (?, ?, ?, ?, '', 'starting', ?, NULL, '')`)
      .run(sessionId, profile.id, botId, mode, now);
    this.db.prepare(`UPDATE browser_profiles SET locked_by = ?, updated_at = ? WHERE id = ?`).run(sessionId, Date.now(), profile.id);
    try {
      const dir = this.profileDirFor(profile.id);
      mkdirSync(join(dir, "downloads"), { recursive: true });
      const launch = await this.launch(mode, profile.id, dir);
      const endpoint = launch.endpoint;
      const active: ActiveBrowserSession = {
        row: {
          id: sessionId,
          profileId: profile.id,
          botId,
          mode,
          endpoint,
          status: "active",
          startedAt: now,
          stoppedAt: null,
          lastError: "",
        },
        profile,
        conn: launch.conn,
        sessionId: launch.sessionId,
        targetId: launch.targetId,
        mode,
        child: launch.child,
        downloadDir: join(dir, "downloads"),
        downloadNames: new Map(),
      };
      this.active.set(profile.id, active);
      launch.conn.on((method, params) => this.onCdpEvent(active, method, params));
      await launch.conn.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: active.downloadDir, eventsEnabled: true }).catch(() => undefined);
      this.db.prepare(`UPDATE browser_sessions SET endpoint = ?, status = 'active' WHERE id = ?`).run(endpoint, sessionId);
      this.db.prepare(`UPDATE browser_profiles SET status = 'running', updated_at = ? WHERE id = ?`).run(Date.now(), profile.id);
      this.audit(botId, "browser.session_started", `Browser session started (${mode}).`, { profileId: profile.id, botId, sessionId, mode });
      this.events.publish("environments.updated", { profileId: profile.id, sessionId });
      return this.getProfile(profile.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.db.prepare(`UPDATE browser_sessions SET status = 'error', stopped_at = ?, last_error = ? WHERE id = ?`).run(Date.now(), message, sessionId);
      this.db.prepare(`UPDATE browser_profiles SET locked_by = NULL, locked_at = NULL, status = 'error', updated_at = ? WHERE id = ?`).run(Date.now(), profile.id);
      this.events.publish("environments.updated", { profileId: profile.id, error: message });
      throw err instanceof BrowserError ? err : new BrowserError(500, message);
    }
  }

  private async launch(mode: BrowserMode, profileId: string, dir: string): Promise<{ conn: CdpConnection; sessionId: string; targetId: string; endpoint: string; child: ChildProcess | null }> {
    let wsUrl: string;
    let child: ChildProcess | null = null;
    if (mode === "hosted") {
      const cfg = this.hostedBrowserConfig();
      if (!cfg.token) throw new BrowserError(400, "Add a hosted browser API token in computer settings before you start a hosted browser.");
      if (!/^wss?:\/\//i.test(cfg.url)) throw new BrowserError(400, "The hosted browser URL must start with ws:// or wss://.");
      wsUrl = `${cfg.url}${cfg.url.includes("?") ? "&" : "?"}token=${encodeURIComponent(cfg.token)}`;
    } else {
      const exe = this.browserExecutable();
      if (!exe) throw new BrowserError(400, "No Chromium browser was found on the server. Set the browser executable path in computer settings.");
      const portFile = join(dir, "DevToolsActivePort");
      try {
        rmSync(portFile, { force: true });
      } catch {
        // ignore
      }
      const args = [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${dir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-default-apps",
        "--disable-component-update",
        "--disable-features=Translate,MediaRouter",
        "--mute-audio",
        "--window-size=1280,800",
        "about:blank",
      ];
      child = spawn(exe, args, { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
      child.unref();
      let port = 0;
      const started = Date.now();
      while (Date.now() - started < 15_000) {
        if (existsSync(portFile)) {
          try {
            const lines = readFileSync(portFile, "utf8").split(/\r?\n/);
            port = Number(lines[0]);
            if (port > 0) break;
          } catch {
            // retry
          }
        }
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!port) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        throw new BrowserError(502, "The built-in browser did not start. Check that the browser executable works on this server.");
      }
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (!res.ok) throw new BrowserError(502, "Could not read the built-in browser endpoint.");
      const info = (await res.json()) as { webSocketDebuggerUrl?: string };
      if (!info.webSocketDebuggerUrl) throw new BrowserError(502, "The built-in browser did not give a debug endpoint.");
      wsUrl = info.webSocketDebuggerUrl;
    }
    const conn = await CdpConnection.connect(wsUrl);
    try {
      const created = await conn.send("Target.createTarget", { url: "about:blank" });
      const targetId = String(created.targetId ?? "");
      if (!targetId) throw new BrowserError(502, "The browser did not create a page.");
      const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
      const sessionId = String(attached.sessionId ?? "");
      if (!sessionId) throw new BrowserError(502, "The browser did not attach to the page.");
      await conn.send("Page.enable", {}, sessionId);
      await conn.send("Runtime.enable", {}, sessionId);
      return { conn, sessionId, targetId, endpoint: mode === "hosted" ? "hosted" : "builtin", child };
    } catch (err) {
      conn.close();
      if (child) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  private onCdpEvent(active: ActiveBrowserSession, method: string, params: any): void {
    if (method === "Browser.downloadWillBegin") {
      const guid = String(params.guid ?? "");
      const name = String(params.suggestedFilename ?? "download").replace(/[\\/:*?"<>|]/g, "_");
      if (guid) active.downloadNames.set(guid, name);
      return;
    }
    if (method === "Browser.downloadProgress" && params.state === "completed") {
      const guid = String(params.guid ?? "");
      const name = active.downloadNames.get(guid) ?? "download";
      const path = join(active.downloadDir, name);
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        size = 0;
      }
      const id = randomUUID();
      this.db
        .prepare(`INSERT INTO browser_downloads (id, session_id, profile_id, bot_id, filename, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, active.row.id, active.row.profileId, active.row.botId, name, path, size, Date.now());
      this.events.publish("environments.updated", { profileId: active.row.profileId, download: name });
    }
  }

  getSessionRow(sessionId: string): Row {
    const row = this.db.prepare(`SELECT * FROM browser_sessions WHERE id = ?`).get(sessionId) as Row | undefined;
    if (!row) throw new BrowserError(404, "Browser session not found.");
    return row;
  }

  async stopSession(sessionId?: string, opts: { profileId?: string } = {}): Promise<void> {
    let profileId = opts.profileId;
    if (!profileId && sessionId) profileId = String(this.getSessionRow(sessionId).profile_id);
    if (!profileId) throw new BrowserError(400, "sessionId or profileId is required.");
    const active = this.active.get(profileId);
    if (active) {
      this.active.delete(profileId);
      try {
        if (active.mode === "builtin") await active.conn.send("Browser.close", {}, undefined, 3000).catch(() => undefined);
      } finally {
        active.conn.close();
        if (active.child) {
          try {
            active.child.kill();
          } catch {
            // ignore
          }
        }
      }
      this.db.prepare(`UPDATE browser_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?`).run(Date.now(), active.row.id);
      this.db
        .prepare(`UPDATE browser_profiles SET status = 'idle', locked_by = NULL, locked_at = NULL, updated_at = ? WHERE id = ?`)
        .run(Date.now(), profileId);
      this.audit(active.row.botId, "browser.session_stopped", "Browser session stopped.", { profileId, sessionId: active.row.id });
      this.events.publish("environments.updated", { profileId, stopped: true });
      return;
    }
    // No live session: clean any stale lock left by a previous process.
    const profile = this.getProfileRow(profileId);
    if (profile.locked_by) {
      this.db
        .prepare(`UPDATE browser_sessions SET status = 'stopped', stopped_at = ? WHERE profile_id = ? AND status IN ('starting', 'active')`)
        .run(Date.now(), profileId);
      this.db.prepare(`UPDATE browser_profiles SET status = 'idle', locked_by = NULL, locked_at = NULL, updated_at = ? WHERE id = ?`).run(Date.now(), profileId);
    }
  }

  /** Stop sessions left open by a previous server process and stale locks. */
  recoverInterrupted(): void {
    const now = Date.now();
    this.db.prepare(`UPDATE browser_sessions SET status = 'interrupted', stopped_at = ?, last_error = 'Server restarted.' WHERE status IN ('starting', 'active')`).run(now);
    this.db.prepare(`UPDATE browser_profiles SET status = 'idle', locked_by = NULL, locked_at = NULL, updated_at = ? WHERE locked_by IS NOT NULL`).run(now);
  }

  activeSessions(): BrowserSession[] {
    return [...this.active.values()].map((s) => s.row);
  }

  // ── Page actions ────────────────────────────────────────────

  private requireActive(botId: string, profileId?: string): ActiveBrowserSession {
    if (profileId) {
      const s = this.active.get(profileId);
      if (!s) throw new BrowserError(409, "No active browser session for that profile. Start the browser first.");
      if (s.row.botId !== botId) throw new BrowserError(403, "That browser session belongs to another bot.");
      return s;
    }
    const s = this.activeSessionForBot(botId);
    if (!s) throw new BrowserError(409, "No active browser session for this bot. Start the browser first.");
    return s;
  }

  private async evaluate(active: ActiveBrowserSession, expression: string): Promise<any> {
    const result = await active.conn.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      active.sessionId,
    );
    if (result.exceptionDetails) {
      throw new BrowserError(400, String(result.exceptionDetails.text ?? "The page script failed."));
    }
    return result.result?.value;
  }

  private async waitForLoad(active: ActiveBrowserSession, timeoutMs = 15_000): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      try {
        const state = await this.evaluate(active, "document.readyState");
        if (state === "complete" || state === "interactive") return;
      } catch {
        // page may be swapping documents
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  async navigate(active: ActiveBrowserSession, rawUrl: string): Promise<{ url: string; title: string }> {
    const url = await assertSafeBrowserUrl(rawUrl, this.allowLocalUrls());
    const res = await active.conn.send("Page.navigate", { url: url.toString() }, active.sessionId, 30_000);
    if (res.errorText) throw new BrowserError(400, `The page did not load: ${res.errorText}`);
    await this.waitForLoad(active);
    const title = String((await this.evaluate(active, "document.title").catch(() => "")) ?? "");
    this.touchProfile(active);
    return { url: String((await this.evaluate(active, "location.href").catch(() => url.toString())) ?? url.toString()), title };
  }

  private touchProfile(active: ActiveBrowserSession): void {
    this.db.prepare(`UPDATE browser_profiles SET updated_at = ? WHERE id = ?`).run(Date.now(), active.row.profileId);
  }

  async pageText(active: ActiveBrowserSession, selector?: string, maxChars = MAX_PAGE_TEXT): Promise<string> {
    const limit = Math.max(200, Math.min(Number(maxChars) || MAX_PAGE_TEXT, MAX_PAGE_TEXT));
    const expr = selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.innerText || el.textContent || '') : null; })()`
      : `document.body ? (document.body.innerText || '') : ''`;
    const text = await this.evaluate(active, expr);
    if (text === null || text === undefined) throw new BrowserError(404, `Nothing matched the selector “${selector}”.`);
    this.touchProfile(active);
    return String(text).slice(0, limit);
  }

  async links(active: ActiveBrowserSession): Promise<{ text: string; href: string }[]> {
    const value = await this.evaluate(
      active,
      `JSON.stringify(Array.from(document.querySelectorAll('a[href]')).slice(0, 100).map(a => ({ text: (a.innerText || '').trim().slice(0, 120), href: a.href })))`,
    );
    try {
      const list = JSON.parse(String(value ?? "[]"));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async click(active: ActiveBrowserSession, args: { selector?: string; x?: number; y?: number }): Promise<{ x: number; y: number; target: string }> {
    let x = Number(args.x);
    let y = Number(args.y);
    let target = "coordinates";
    if (args.selector) {
      const point = await this.evaluate(
        active,
        `(() => { const el = document.querySelector(${JSON.stringify(String(args.selector))}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
      if (!point || typeof point.x !== "number") throw new BrowserError(404, `Nothing matched the selector “${args.selector}”.`);
      x = point.x;
      y = point.y;
      target = String(args.selector);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 10_000 || y > 10_000) {
      throw new BrowserError(400, "Give a selector or valid x and y coordinates.");
    }
    await active.conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, active.sessionId);
    await active.conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, active.sessionId);
    await active.conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, active.sessionId);
    this.touchProfile(active);
    return { x, y, target };
  }

  async typeText(active: ActiveBrowserSession, args: { selector?: string; text?: string; clear?: boolean }): Promise<void> {
    const text = String(args.text ?? "");
    if (text.length > 20_000) throw new BrowserError(400, "That text is too long to type.");
    if (args.selector) {
      await this.click(active, { selector: String(args.selector) });
      if (args.clear) {
        await this.evaluate(active, `(() => { const el = document.querySelector(${JSON.stringify(String(args.selector))}); if (el && 'value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } })()`);
      }
    }
    await active.conn.send("Input.insertText", { text }, active.sessionId);
    this.touchProfile(active);
  }

  async pressKey(active: ActiveBrowserSession, key: string): Promise<void> {
    const info = KEY_CODES[key];
    if (!info) throw new BrowserError(400, `Unsupported key “${key}”. Use Enter, Tab, Escape, Backspace, Delete, arrows, PageUp or PageDown.`);
    const base = { key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
    await active.conn.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: info.text }, active.sessionId);
    await active.conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, active.sessionId);
    this.touchProfile(active);
  }

  async scroll(active: ActiveBrowserSession, deltaY: number): Promise<void> {
    const dy = Math.max(-5000, Math.min(5000, Number(deltaY) || 500));
    await active.conn.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 400, deltaX: 0, deltaY: dy }, active.sessionId);
    this.touchProfile(active);
  }

  async screenshot(active: ActiveBrowserSession, label = "Browser screenshot"): Promise<{ dataUrl: string; artifactId: string | null; artifactName: string | null }> {
    const result = await active.conn.send("Page.captureScreenshot", { format: "png" }, active.sessionId, 20_000);
    const dataUrl = `data:image/png;base64,${String(result.data ?? "")}`;
    if (dataUrl.length > MAX_RESPONSE_BYTES) throw new BrowserError(413, "The screenshot is too large.");
    let saved: { id: string; name: string } | null = null;
    if (this.saveScreenshot) {
      try {
        saved = this.saveScreenshot({ botId: active.row.botId, profileId: active.row.profileId, dataUrl, label });
      } catch {
        saved = null;
      }
    }
    this.touchProfile(active);
    return { dataUrl, artifactId: saved?.id ?? null, artifactName: saved?.name ?? null };
  }

  async tabs(active: ActiveBrowserSession): Promise<{ id: string; url: string; title: string; active: boolean }[]> {
    const res = await active.conn.send("Target.getTargets", {});
    const list = Array.isArray(res.targetInfos) ? res.targetInfos : [];
    return list
      .filter((t: any) => t.type === "page")
      .map((t: any) => ({
        id: String(t.targetId),
        url: String(t.url ?? ""),
        title: String(t.title ?? ""),
        active: String(t.targetId) === active.targetId,
      }));
  }

  async switchTab(active: ActiveBrowserSession, targetId: string): Promise<{ targetId: string }> {
    const attached = await active.conn.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId ?? "");
    if (!sessionId) throw new BrowserError(502, "Could not switch to that tab.");
    active.sessionId = sessionId;
    active.targetId = targetId;
    await active.conn.send("Page.enable", {}, sessionId).catch(() => undefined);
    await active.conn.send("Runtime.enable", {}, sessionId).catch(() => undefined);
    this.touchProfile(active);
    return { targetId };
  }

  /** New tab created by the agent. */
  async newTab(active: ActiveBrowserSession, url?: string): Promise<{ targetId: string }> {
    const created = await active.conn.send("Target.createTarget", { url: "about:blank" });
    const targetId = String(created.targetId ?? "");
    if (!targetId) throw new BrowserError(502, "Could not open a new tab.");
    await this.switchTab(active, targetId);
    if (url) await this.navigate(active, url);
    return { targetId };
  }

  /** Tool entry point for the bot runtime. Uses the bot's active profile session. */
  async runTool(botId: string, name: string, args: Record<string, unknown>): Promise<{ output: string; summary: string }> {
    const active = this.activeSessionForBot(botId);
    if (!active) {
      return {
        output: "No browser session is open for this bot. The owner can start one from the Computers page, or use browser_open after a session starts.",
        summary: "No browser session",
      };
    }
    if (name === "browser_open") {
      const res = await this.navigate(active, String(args.url ?? ""));
      return { output: JSON.stringify(res), summary: `Opened ${res.title || res.url}`.slice(0, 120) };
    }
    if (name === "browser_read") {
      const text = await this.pageText(active, typeof args.selector === "string" ? args.selector : undefined, Number(args.maxChars) || MAX_PAGE_TEXT);
      const title = String((await this.evaluate(active, "document.title").catch(() => "")) ?? "");
      return { output: JSON.stringify({ title, url: active.row.endpoint, text }), summary: `Read page text (${text.length} chars)` };
    }
    if (name === "browser_links") {
      return { output: JSON.stringify(await this.links(active)), summary: "Listed page links" };
    }
    if (name === "browser_click") {
      const res = await this.click(active, {
        selector: typeof args.selector === "string" ? args.selector : undefined,
        x: args.x !== undefined ? Number(args.x) : undefined,
        y: args.y !== undefined ? Number(args.y) : undefined,
      });
      return { output: JSON.stringify(res), summary: `Clicked ${res.target}`.slice(0, 120) };
    }
    if (name === "browser_type") {
      const text = String(args.text ?? "");
      if (!text) throw new BrowserError(400, "text is required.");
      await this.typeText(active, { selector: typeof args.selector === "string" ? args.selector : undefined, text, clear: args.clear === true });
      return { output: JSON.stringify({ ok: true, typed: text.length }), summary: `Typed ${text.length} characters` };
    }
    if (name === "browser_key") {
      await this.pressKey(active, String(args.key ?? ""));
      return { output: JSON.stringify({ ok: true }), summary: `Pressed ${String(args.key ?? "")}` };
    }
    if (name === "browser_scroll") {
      await this.scroll(active, Number(args.deltaY) || 500);
      return { output: JSON.stringify({ ok: true }), summary: `Scrolled ${Number(args.deltaY) || 500}px` };
    }
    if (name === "browser_screenshot") {
      const shot = await this.screenshot(active, typeof args.label === "string" ? args.label : "Browser screenshot");
      return {
        output: JSON.stringify({ artifactId: shot.artifactId, artifactName: shot.artifactName, note: shot.artifactId ? "Screenshot saved as an artifact." : "Screenshot captured." }),
        summary: "Browser screenshot",
      };
    }
    if (name === "browser_tabs") {
      const action = String(args.action ?? "list");
      if (action === "list") return { output: JSON.stringify(await this.tabs(active)), summary: "Listed browser tabs" };
      if (action === "switch") return { output: JSON.stringify(await this.switchTab(active, String(args.targetId ?? ""))), summary: "Switched tab" };
      if (action === "new") return { output: JSON.stringify(await this.newTab(active, typeof args.url === "string" ? args.url : undefined)), summary: "Opened a new tab" };
      throw new BrowserError(400, "browser_tabs action must be list, switch or new.");
    }
    throw new BrowserError(400, `Unknown browser tool “${name}”.`);
  }

  /** Stop browser sessions that have been idle longer than the given limit. */
  sweepIdle(idleMinutes: number, now = Date.now()): number {
    if (!idleMinutes || idleMinutes <= 0) return 0;
    let stopped = 0;
    for (const active of [...this.active.values()]) {
      const row = this.getProfileRow(active.row.profileId);
      if (now - row.updated_at > idleMinutes * 60_000) {
        void this.stopSession(active.row.id).catch(() => undefined);
        stopped += 1;
      }
    }
    return stopped;
  }

  dispose(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const active of this.active.values()) {
      try {
        active.conn.close();
      } catch {
        // ignore
      }
      if (active.child) {
        try {
          active.child.kill();
        } catch {
          // ignore
        }
      }
    }
    this.active.clear();
  }
}

/** Download directory listing helper used by tests and diagnostics. */
export function listProfileDownloads(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function newViewerSecret(): { token: string; hash: string; id: string } {
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  return { token, hash, id: randomUUID() };
}

export function hashViewerToken(token: string): string {
  return createHash("sha256").update(String(token ?? "")).digest("hex");
}

/** Write a file only inside the profile folder (tests use this for fixtures). */
export function writeProfileFile(dir: string, name: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const target = join(resolve(dir), name);
  writeFileSync(target, content, "utf8");
  return target;
}
