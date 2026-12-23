import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Dirent } from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BackupInfo, BackupSettings, RestorePreview, StorageBreakdownItem, StorageInfo } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import type { Logger } from "./logger.ts";
import { createZipFiles, isSafeZipPath, readZipFiles } from "./zip.ts";

const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
const MAX_SINGLE_FILE = 50 * 1024 * 1024;
const DATA_DIRS = ["uploads", "workspaces", "teams", "blobs", "skills"];
const RESTORE_PREFIXES = ["uploads/", "workspaces/", "teams/", "blobs/", "skills/"];
const FTS_TABLES = new Set(["messages_fts", "memory_index_fts", "knowledge_docs_fts"]);
const FTS_SHADOW = /^(messages_fts|memory_index_fts|knowledge_docs_fts)_/;
const SKIP_TABLES = new Set(["schema_migrations", "sqlite_sequence"]);

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function inside(base: string, target: string): boolean {
  const b = resolve(base);
  const t = resolve(target);
  return t === b || t.startsWith(b + sep);
}

function dirSize(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  if (!existsSync(dir)) return { bytes, files };
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try {
          bytes += statSync(full).size;
          files += 1;
        } catch {
          // skip unreadable files
        }
      }
    }
  }
  return { bytes, files };
}

function collectDirFiles(dir: string, prefix: string, skipped: string[]): { path: string; data: Buffer }[] {
  const out: { path: string; data: Buffer }[] = [];
  if (!existsSync(dir)) return out;
  const stack: string[] = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        const rel = relative(dir, full).split(sep).join("/");
        const entryPath = `${prefix}/${rel}`;
        try {
          const st = statSync(full);
          if (st.size > MAX_SINGLE_FILE) {
            skipped.push(entryPath);
            continue;
          }
          out.push({ path: entryPath, data: readFileSync(full) });
        } catch {
          skipped.push(entryPath);
        }
      }
    }
  }
  return out;
}

export class BackupService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  logger: Logger;
  dataDir: string;
  private enqueueFn: ((kind: string, refId: string, runAt: number, payload?: Record<string, unknown>) => string) | null = null;
  private cancelFn: ((kind: string, refId?: string) => void) | null = null;

  bindScheduler(
    enqueue: (kind: string, refId: string, runAt: number, payload?: Record<string, unknown>) => string,
    cancel: (kind: string, refId?: string) => void,
  ): void {
    this.enqueueFn = enqueue;
    this.cancelFn = cancel;
  }

  constructor(opts: { db: DatabaseSync; store: Store; events: EventHub; vault: Vault; logger: Logger; dataDir: string }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.vault = opts.vault;
    this.logger = opts.logger;
    this.dataDir = opts.dataDir;
  }

  currentSchemaVersion(): number {
    const row = this.db.prepare(`SELECT MAX(id) AS v FROM schema_migrations`).get() as { v: number | null };
    return Number(row?.v ?? 0);
  }

  private audit(type: string, summary: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
  }

  // ── Settings and storage ─────────────────────────────────────

  settings(): BackupSettings {
    let raw: Partial<BackupSettings> = {};
    try {
      raw = JSON.parse(this.store.getSetting("backup_settings") ?? "{}") as Partial<BackupSettings>;
    } catch {
      raw = {};
    }
    const schedule = raw.schedule === "daily" || raw.schedule === "weekly" ? raw.schedule : "off";
    const retention = Number.isFinite(Number(raw.retention)) && Number(raw.retention) >= 1 ? Math.min(50, Math.floor(Number(raw.retention))) : 7;
    const nextRaw = this.store.getSetting("backup_next_run");
    return {
      schedule,
      destination: typeof raw.destination === "string" ? raw.destination : "",
      retention,
      nextRunAt: nextRaw ? Number(nextRaw) || null : null,
    };
  }

  validateDestination(input: string): string {
    const text = String(input ?? "").trim();
    if (!text) return join(this.dataDir, "backups");
    if (!isAbsolute(text)) throw new AppError(400, "The backup folder must be an absolute path.");
    const dest = resolve(text);
    const parsed = resolve(dest);
    const root = parsed === resolve(parsed, "..") || /^[a-zA-Z]:\\?$/.test(parsed) || parsed === sep;
    if (root) throw new AppError(400, "Choose a folder for backups, not a drive root.");
    if (inside(this.dataDir, dest) && !inside(join(this.dataDir, "backups"), dest)) {
      throw new AppError(400, "The backup folder cannot be inside the data folder, except the data folder's own backups folder.");
    }
    if (inside(join(this.dataDir, "secrets"), dest) || dest === join(this.dataDir, "secrets")) {
      throw new AppError(400, "The backup folder cannot be inside the secrets folder.");
    }
    try {
      mkdirSync(dest, { recursive: true });
      const probe = join(dest, `.opencrew-write-test-${randomUUID().slice(0, 8)}`);
      writeFileSync(probe, "ok", "utf8");
      unlinkSync(probe);
    } catch {
      throw new AppError(400, "The backup folder is not writable. Choose another folder.");
    }
    return dest;
  }

  updateSettings(patch: { schedule?: string; destination?: string; retention?: number | string }): BackupSettings {
    const cur = this.settings();
    const schedule = patch.schedule !== undefined ? String(patch.schedule) : cur.schedule;
    if (!["off", "daily", "weekly"].includes(schedule)) throw new AppError(400, "Schedule must be off, daily or weekly.");
    let destination = cur.destination;
    if (patch.destination !== undefined) {
      const raw = String(patch.destination ?? "").trim();
      destination = raw ? this.validateDestination(raw) : "";
    }
    let retention = cur.retention;
    if (patch.retention !== undefined && patch.retention !== null && String(patch.retention) !== "") {
      const n = Number(patch.retention);
      if (!Number.isFinite(n) || n < 1 || n > 50) throw new AppError(400, "Keep between 1 and 50 backups.");
      retention = Math.floor(n);
    }
    this.store.setSetting("backup_settings", JSON.stringify({ schedule, destination, retention }));
    this.audit("backup.settings_changed", "Backup settings updated.", { schedule, destination, retention });
    this.applySchedule();
    this.events.publish("storage.updated", {});
    return this.settings();
  }

  storageInfo(): StorageInfo {
    const breakdown: StorageBreakdownItem[] = [];
    const dbRow = dirSize(this.dataDir);
    const add = (key: string, label: string, dir: string, note: string) => {
      const s = dirSize(dir);
      breakdown.push({ key, label, bytes: s.bytes, files: s.files, note });
    };
    const dbFile = join(this.dataDir, "opencrew.db");
    let dbBytes = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        if (existsSync(dbFile + suffix)) dbBytes += statSync(dbFile + suffix).size;
      } catch {
        // ignore
      }
    }
    breakdown.push({ key: "db", label: "Database", bytes: dbBytes, files: 1, note: "opencrew.db with its write-ahead log." });
    add("blobs", "Artifact blobs", join(this.dataDir, "blobs"), "Content-addressed artifact files.");
    add("uploads", "Uploads", join(this.dataDir, "uploads"), "Chat attachments.");
    add("workspaces", "Bot workspaces", join(this.dataDir, "workspaces"), "Bot and project working folders.");
    add("teams", "Team folders", join(this.dataDir, "teams"), "Shared team files.");
    add("skills", "Skills", join(this.dataDir, "skills"), "Skill folders.");
    add("logs", "Logs", join(this.dataDir, "logs"), "Rotating JSON logs.");
    add("backups", "Backups", join(this.dataDir, "backups"), "Local backup archives.");
    const secrets = dirSize(join(this.dataDir, "secrets"));
    breakdown.push({ key: "secrets", label: "Secrets", bytes: secrets.bytes, files: secrets.files, note: "Master key files. Never included in backups by default." });
    return {
      dataDir: this.dataDir,
      totalBytes: dbRow.bytes,
      breakdown,
      backupSettings: this.settings(),
      masterKey: this.vault.status(),
    };
  }

  // ── Backup ───────────────────────────────────────────────────

  private encryptSecretsFile(masterKeyRaw: Buffer, passphrase: string): Buffer {
    const salt = randomBytes(16);
    const key = scryptSync(passphrase, salt, 32);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const ciphertext = Buffer.concat([cipher.update(masterKeyRaw), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.from(
      JSON.stringify({
        format: 1,
        salt: salt.toString("base64"),
        nonce: nonce.toString("base64"),
        tag: tag.toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      }),
      "utf8",
    );
  }

  private decryptSecretsFile(entry: Buffer, passphrase: string): Buffer {
    try {
      const obj = JSON.parse(entry.toString("utf8")) as { salt: string; nonce: string; tag: string; ciphertext: string };
      const key = scryptSync(passphrase, Buffer.from(obj.salt, "base64"), 32);
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(obj.nonce, "base64"));
      decipher.setAuthTag(Buffer.from(obj.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(obj.ciphertext, "base64")), decipher.final()]);
    } catch {
      throw new AppError(400, "Wrong passphrase or damaged key data. Nothing was restored.");
    }
  }

  createBackup(input: { includeCredentials?: boolean; passphrase?: string; name?: string; kind?: string; destination?: string } = {}): BackupInfo {
    const runId = randomUUID();
    const startedAt = Date.now();
    const kind = input.kind === "scheduled" ? "scheduled" : input.kind === "imported" ? "imported" : "manual";
    this.db.prepare(`INSERT INTO backup_runs (id, status, started_at) VALUES (?, 'running', ?)`).run(runId, startedAt);
    try {
      if (input.includeCredentials) {
        if (this.vault.masterKeyStatus().source === "env") {
          throw new AppError(400, "The master key comes from the environment and cannot be stored in a backup. Remove the opt-in or use a key file.");
        }
        if (typeof input.passphrase !== "string" || input.passphrase.length < 8) {
          throw new AppError(400, "A backup with credentials needs a passphrase of at least 8 characters.");
        }
      }
      const destination = this.destinationDir(input.destination);
      const files: { path: string; data: Buffer }[] = [];
      const skipped: string[] = [];
      // Database snapshot (checkpoint WAL first so the file has all data).
      try {
        this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE)`);
      } catch {
        // checkout is best effort
      }
      const dbBuf = readFileSync(join(this.dataDir, "opencrew.db"));
      files.push({ path: "db/opencrew.db", data: dbBuf });
      let total = dbBuf.length;
      for (const dirName of DATA_DIRS) {
        for (const f of collectDirFiles(join(this.dataDir, dirName), dirName, skipped)) {
          total += f.data.length;
          if (total > MAX_BACKUP_BYTES) throw new AppError(400, "The backup would be larger than 200 MB. Clean up storage first.");
          files.push(f);
        }
      }
      let encryptedSecrets = false;
      if (input.includeCredentials) {
        const keyFile = join(this.dataDir, "secrets", "master.key");
        if (!existsSync(keyFile)) throw new AppError(400, "The master key file is missing, so credentials cannot be included.");
        const keyRaw = readFileSync(keyFile);
        files.push({ path: "secrets/master.key.enc", data: this.encryptSecretsFile(keyRaw, String(input.passphrase)) });
        encryptedSecrets = true;
      }
      const manifest = {
        app: "opencrew",
        format: 1,
        schemaVersion: this.currentSchemaVersion(),
        createdAt: Date.now(),
        includesCredentials: Boolean(input.includeCredentials),
        encryptedSecrets,
        skipped,
        files: files.map((f) => ({ path: f.path, size: f.data.length, sha256: sha256(f.data) })),
      };
      const archive = createZipFiles([...files, { path: "manifest.json", data: Buffer.from(JSON.stringify(manifest), "utf8") }]);
      if (archive.length > MAX_BACKUP_BYTES * 1.2) throw new AppError(400, "The backup archive is too large. Clean up storage first.");
      const id = randomUUID();
      const filePath = join(destination, `opencrew-backup-${id.slice(0, 8)}.zip`);
      writeFileSync(filePath, archive, { mode: 0o600 });
      const hash = sha256(archive);
      const createdAt = Date.now();
      const name = (input.name && input.name.trim() ? input.name.trim() : `Backup ${new Date(createdAt).toISOString().slice(0, 19).replace("T", " ")}`).slice(0, 120);
      this.db
        .prepare(`INSERT INTO backups (id, name, file_path, size, sha256, manifest, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, name, filePath, archive.length, hash, JSON.stringify(manifest), kind, createdAt);
      this.db.prepare(`UPDATE backup_runs SET status = 'done', backup_id = ?, finished_at = ? WHERE id = ?`).run(id, Date.now(), runId);
      this.audit("backup.created", `Backup created: ${name}.`, { backupId: id, kind, size: archive.length, includesCredentials: manifest.includesCredentials });
      this.logger.info("Backup created", { backupId: id, kind, size: archive.length, includesCredentials: manifest.includesCredentials });
      this.events.publish("backups.updated", { id });
      this.pruneRetention();
      return this.getBackup(id);
    } catch (err) {
      this.db
        .prepare(`UPDATE backup_runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`)
        .run(err instanceof Error ? err.message.slice(0, 500) : "Backup failed.", Date.now(), runId);
      this.logger.error("Backup failed", { error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  private destinationDir(explicit?: string): string {
    const text = (explicit ?? this.settings().destination ?? "").trim();
    if (text) return this.validateDestination(text);
    const dir = join(this.dataDir, "backups");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private rowToInfo(r: Record<string, any>): BackupInfo {
    let manifest: { includesCredentials?: boolean; encryptedSecrets?: boolean; schemaVersion?: number } = {};
    try {
      manifest = JSON.parse(r.manifest || "{}");
    } catch {
      manifest = {};
    }
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      size: r.size,
      sha256: r.sha256,
      includesCredentials: Boolean(manifest.includesCredentials),
      encryptedSecrets: Boolean(manifest.encryptedSecrets),
      schemaVersion: Number(manifest.schemaVersion ?? 0),
      createdAt: r.created_at,
      filePath: r.file_path,
    };
  }

  getBackup(id: string): BackupInfo {
    const row = this.db.prepare(`SELECT * FROM backups WHERE id = ?`).get(id) as Record<string, any> | undefined;
    if (!row) throw new AppError(404, "Backup not found.");
    return this.rowToInfo(row);
  }

  listBackups(): BackupInfo[] {
    const rows = this.db.prepare(`SELECT * FROM backups ORDER BY created_at DESC`).all() as Record<string, any>[];
    return rows.map((r) => this.rowToInfo(r));
  }

  private removeBackupFile(filePath: string): void {
    try {
      if (!filePath || !filePath.endsWith(".zip")) return;
      const allowed = inside(join(this.dataDir, "backups"), filePath) || !inside(this.dataDir, filePath);
      if (allowed && existsSync(filePath)) unlinkSync(filePath);
    } catch {
      // ignore
    }
  }

  deleteBackup(id: string): { ok: boolean } {
    const info = this.getBackup(id);
    this.db.prepare(`DELETE FROM backups WHERE id = ?`).run(id);
    this.removeBackupFile(info.filePath);
    this.audit("backup.deleted", `Backup deleted: ${info.name}.`, { backupId: id });
    this.events.publish("backups.updated", { id });
    return { ok: true };
  }

  private pruneRetention(): void {
    const keep = this.settings().retention;
    const rows = this.db.prepare(`SELECT id, file_path FROM backups ORDER BY created_at DESC`).all() as { id: string; file_path: string }[];
    for (const old of rows.slice(keep)) {
      this.db.prepare(`DELETE FROM backups WHERE id = ?`).run(old.id);
      this.removeBackupFile(old.file_path);
      this.audit("retention.deleted", "Old backup removed by retention.", { backupId: old.id });
    }
  }

  downloadPath(id: string): { filePath: string; fileName: string } {
    const info = this.getBackup(id);
    if (!info.filePath || !existsSync(info.filePath)) throw new AppError(404, "The backup file is missing from disk.");
    return { filePath: info.filePath, fileName: `opencrew-backup-${info.id.slice(0, 8)}.zip` };
  }

  // ── Restore preview and restore ───────────────────────────────

  private readArchive(filePath: string): { files: Map<string, Buffer>; manifest: NonNullable<RestorePreview["manifest"]> } {
    if (!filePath || !existsSync(filePath)) throw new AppError(404, "The backup file is missing from disk.");
    const buf = readFileSync(filePath);
    const zip = readZipFiles(buf, {
      maxEntries: 20000,
      maxEntryBytes: MAX_SINGLE_FILE * 2,
      maxTotalBytes: MAX_BACKUP_BYTES * 2,
      maxArchiveBytes: MAX_BACKUP_BYTES * 2,
    });
    const files = new Map<string, Buffer>();
    for (const f of zip) files.set(f.path, f.data);
    const manifestBuf = files.get("manifest.json");
    if (!manifestBuf) throw new AppError(400, "The backup has no manifest.json file.");
    let manifest: any;
    try {
      manifest = JSON.parse(manifestBuf.toString("utf8"));
    } catch {
      throw new AppError(400, "The backup manifest is damaged.");
    }
    if (!manifest || manifest.app !== "opencrew" || !Array.isArray(manifest.files)) {
      throw new AppError(400, "This file is not an OpenCrew backup.");
    }
    return { files, manifest: manifest as NonNullable<RestorePreview["manifest"]> };
  }

  private verifyArchive(files: Map<string, Buffer>, manifest: NonNullable<RestorePreview["manifest"]>): string | null {
    for (const entry of manifest.files) {
      if (!isSafeZipPath(entry.path)) return `Unsafe path in the backup manifest: ${String(entry.path).slice(0, 80)}`;
      const data = files.get(entry.path);
      if (!data) return `The backup is missing a file listed in its manifest: ${entry.path}`;
      if (data.length !== entry.size) return `Size mismatch for ${entry.path}. The backup may be damaged.`;
      if (sha256(data) !== entry.sha256) return `Checksum mismatch for ${entry.path}. The backup file was changed or damaged.`;
    }
    return null;
  }

  previewRestore(id: string, overrideBuffer?: Buffer): RestorePreview {
    const info = overrideBuffer ? null : this.getBackup(id);
    let files: Map<string, Buffer>;
    let manifest: NonNullable<RestorePreview["manifest"]>;
    try {
      if (overrideBuffer) {
        const zip = readZipFiles(overrideBuffer, {
          maxEntries: 20000,
          maxEntryBytes: MAX_SINGLE_FILE * 2,
          maxTotalBytes: MAX_BACKUP_BYTES * 2,
          maxArchiveBytes: MAX_BACKUP_BYTES * 2,
        });
        files = new Map(zip.map((f) => [f.path, f.data]));
        const mb = files.get("manifest.json");
        if (!mb) throw new AppError(400, "The backup has no manifest.json file.");
        manifest = JSON.parse(mb.toString("utf8")) as NonNullable<RestorePreview["manifest"]>;
        if (!manifest || manifest.app !== "opencrew" || !Array.isArray(manifest.files)) throw new AppError(400, "This file is not an OpenCrew backup.");
      } else {
        const parsed = this.readArchive(info!.filePath);
        files = parsed.files;
        manifest = parsed.manifest;
      }
    } catch (err) {
      return {
        backupId: id,
        valid: false,
        compatible: false,
        error: err instanceof Error ? err.message : "The backup could not be read.",
        manifest: null,
        currentSchemaVersion: this.currentSchemaVersion(),
        willReplace: { database: false, files: [], credentials: false },
        excluded: [],
        warnings: [],
      };
    }
    const current = this.currentSchemaVersion();
    const checksumError = this.verifyArchive(files, manifest);
    const schemaVersion = Number(manifest.schemaVersion ?? 0);
    const compatible = Number.isInteger(schemaVersion) && schemaVersion >= 1 && schemaVersion <= current;
    const nonDbFiles = [...files.keys()].filter((p) => p !== "manifest.json" && !p.startsWith("db/") && !p.startsWith("secrets/"));
    const warnings: string[] = [];
    if (manifest.includesCredentials) {
      warnings.push("This backup includes the encrypted master key. Only restore credentials when you trust this file and have the passphrase.");
    }
    if (compatible && schemaVersion < current) {
      warnings.push(`This backup uses schema version ${schemaVersion}. Data is restored into the current schema version ${current}.`);
    }
    const excluded = [
      "secrets (master key and key files) unless you opted in",
      "logs/",
      "backups/",
      "the data folder's temporary files",
    ];
    return {
      backupId: id,
      valid: checksumError === null,
      compatible,
      error: checksumError ?? (compatible ? null : `This backup comes from a newer version of OpenCrew (schema ${schemaVersion} > ${current}). It cannot be restored safely.`),
      manifest: {
        app: manifest.app,
        format: manifest.format,
        schemaVersion,
        createdAt: manifest.createdAt,
        includesCredentials: Boolean(manifest.includesCredentials),
        encryptedSecrets: Boolean(manifest.encryptedSecrets),
        fileCount: manifest.files.length,
        files: manifest.files,
      },
      currentSchemaVersion: current,
      willReplace: { database: true, files: nonDbFiles, credentials: Boolean(manifest.includesCredentials) },
      excluded,
      warnings,
    };
  }

  restore(id: string, input: { confirm?: boolean; passphrase?: string; restoreCredentials?: boolean } = {}): { ok: boolean; restored: { files: string[]; received: number }; preview: RestorePreview } {
    if (input.confirm !== true) throw new AppError(400, "Confirm the restore to continue. Nothing changed.");
    const preview = this.previewRestore(id);
    if (!preview.valid) throw new AppError(400, preview.error ?? "The backup file is not valid. Nothing changed.");
    if (!preview.compatible) throw new AppError(400, preview.error ?? "This backup cannot be restored into this version. Nothing changed.");
    const info = this.getBackup(id);
    const { files, manifest } = this.readArchive(info.filePath);
    let restoredKey: Buffer | null = null;
    if (manifest!.includesCredentials) {
      if (input.restoreCredentials !== true) throw new AppError(400, "This backup includes credentials. Send restoreCredentials: true to restore them, or use a backup without credentials.");
      if (typeof input.passphrase !== "string" || input.passphrase.length < 8) throw new AppError(400, "Enter the backup passphrase to restore credentials. Nothing changed.");
      const enc = files.get("secrets/master.key.enc");
      if (!enc) throw new AppError(400, "The backup says it has credentials but the key file is missing. Nothing changed.");
      restoredKey = this.decryptSecretsFile(enc, input.passphrase);
    }
    const dbBuf = files.get("db/opencrew.db");
    if (!dbBuf || dbBuf.length < 100) throw new AppError(400, "The backup has no database file. Nothing changed.");
    // Extract the backup database to a temp file and copy rows into the live database.
    const tempDir = mkdtempSync(join(tmpdir(), "opencrew-restore-"));
    const tempDb = join(tempDir, "backup.db");
    writeFileSync(tempDb, dbBuf);
    let backupDb: DatabaseSync | null = null;
    let backupKeyVersion = 1;
    let received = 0;
    try {
      backupDb = new DatabaseSync(tempDb, { readOnly: true });
      const oldTables = new Set(
        (backupDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map((r) => r.name),
      );
      const oldColsByTable = new Map<string, Set<string>>();
      for (const table of oldTables) {
        oldColsByTable.set(
          table,
          new Set((backupDb.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)),
        );
      }
      try {
        const kv = backupDb.prepare(`SELECT value FROM settings WHERE key = 'master_key_version'`).get() as { value: string } | undefined;
        if (kv && Number(kv.value) >= 1) backupKeyVersion = Math.floor(Number(kv.value));
      } catch {
        backupKeyVersion = 1;
      }
      // The backup database must be closed before it is attached to the live connection.
      backupDb.close();
      backupDb = null;
      const liveTables = (this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[])
        .map((r) => r.name)
        .filter((n) => !SKIP_TABLES.has(n) && !FTS_TABLES.has(n) && !FTS_SHADOW.test(n));
      this.db.exec(`ATTACH DATABASE '${tempDb.replace(/'/g, "''")}' AS olddb`);
      try {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          for (const table of liveTables) {
            const liveCols = (this.db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[]).map((c) => c.name);
            this.db.exec(`DELETE FROM main.${JSON.stringify(table)}`);
            if (!oldTables.has(table)) continue;
            const oldCols = oldColsByTable.get(table) ?? new Set<string>();
            const cols = liveCols.filter((c) => oldCols.has(c));
            if (cols.length === 0) continue;
            const colList = cols.map((c) => JSON.stringify(c)).join(", ");
            this.db.exec(`INSERT INTO main.${JSON.stringify(table)} (${colList}) SELECT ${colList} FROM olddb.${JSON.stringify(table)}`);
          }
          this.db.exec("COMMIT");
        } catch (err) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
      } finally {
        try {
          this.db.exec("DETACH DATABASE olddb");
        } catch {
          // ignore
        }
      }
      // Rebuild the message search index from restored messages.
      this.db.exec(`DELETE FROM messages_fts`);
      this.db.exec(
        `INSERT INTO messages_fts (content, message_id, thread_id, bot_id, role, created_at)
         SELECT m.content, m.id, m.thread_id, COALESCE(t.bot_id, ''), m.role, m.created_at
         FROM messages m LEFT JOIN threads t ON t.id = m.thread_id
         WHERE m.content != '' AND m.status = 'complete' AND m.role IN ('user','assistant') AND m.kind IN ('text','attachment')`,
      );
      this.db.exec(`DELETE FROM memory_index_fts`);
      this.db.exec(`DELETE FROM knowledge_docs_fts`);
      this.db.exec(
        `INSERT INTO knowledge_docs_fts (content, doc_id, vault_id)
         SELECT COALESCE(d.title, '') || char(10) || COALESCE(d.snippet, '') || char(10) || substr(COALESCE(d.content, ''), 1, 100000), d.id, d.vault_id
         FROM knowledge_docs d WHERE COALESCE(d.missing, 0) = 0`,
      );
      // Restore data files from the archive (safe paths only).
      const restoredFiles: string[] = [];
      for (const [p, data] of files.entries()) {
        if (p === "manifest.json" || p.startsWith("db/")) continue;
        if (p === "secrets/master.key.enc") continue;
        if (!RESTORE_PREFIXES.some((prefix) => p.startsWith(prefix))) continue;
        if (!isSafeZipPath(p)) continue;
        const target = resolve(this.dataDir, ...p.split("/"));
        if (!inside(this.dataDir, target)) continue;
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
        restoredFiles.push(p);
        received += data.length;
      }
      if (restoredKey) this.vault.adoptKey(restoredKey, backupKeyVersion);
      const jobId = randomUUID();
      this.db
        .prepare(`INSERT INTO restore_jobs (id, backup_id, status, preview, error, created_at, finished_at) VALUES (?, ?, 'done', ?, '', ?, ?)`)
        .run(jobId, id, JSON.stringify({ schemaVersion: manifest!.schemaVersion, files: restoredFiles.length, credentials: Boolean(restoredKey) }), Date.now(), Date.now());
      this.audit("backup.restored", `Backup restored: ${info.name}.`, { backupId: id, files: restoredFiles.length, credentials: Boolean(restoredKey) });
      this.logger.warn("Backup restored", { backupId: id, files: restoredFiles.length, credentials: Boolean(restoredKey) });
      this.events.publish("backup.restored", { backupId: id });
      return { ok: true, restored: { files: restoredFiles, received }, preview };
    } finally {
      try {
        backupDb?.close();
      } catch {
        // ignore
      }
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  importBackup(input: { base64?: string; filename?: string }): BackupInfo {
    const raw = typeof input.base64 === "string" ? input.base64.replace(/^data:[^,]*,/, "") : "";
    if (!raw) throw new AppError(400, "Send the backup file as base64.");
    let buf: Buffer;
    try {
      buf = Buffer.from(raw, "base64");
    } catch {
      throw new AppError(400, "The backup file was not valid base64.");
    }
    if (buf.length < 100) throw new AppError(400, "The backup file is empty.");
    if (buf.length > MAX_BACKUP_BYTES) throw new AppError(400, "The backup file is larger than 200 MB.");
    const id = randomUUID();
    const preview = this.previewRestore(id, buf);
    if (!preview.manifest) throw new AppError(400, preview.error ?? "This file is not an OpenCrew backup.");
    if (!preview.valid) throw new AppError(400, preview.error ?? "The backup file is damaged.");
    if (!preview.compatible) throw new AppError(400, preview.error ?? "This backup comes from a newer version and cannot be imported.");
    const dir = join(this.dataDir, "backups");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `opencrew-import-${id.slice(0, 8)}.zip`);
    writeFileSync(filePath, buf, { mode: 0o600 });
    const createdAt = Date.now();
    const name = (input.filename && input.filename.trim() ? input.filename.trim() : "Imported backup").slice(0, 120);
    this.db
      .prepare(`INSERT INTO backups (id, name, file_path, size, sha256, manifest, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, 'imported', ?)`)
      .run(id, name, filePath, buf.length, sha256(buf), JSON.stringify(preview.manifest), createdAt);
    this.audit("backup.imported", `Backup imported: ${name}.`, { backupId: id, size: buf.length });
    this.logger.info("Backup imported", { backupId: id, size: buf.length });
    this.events.publish("backups.updated", { id });
    return this.getBackup(id);
  }

  // ── Schedule and cleanup ─────────────────────────────────────

  scheduleNextAt(schedule: "off" | "daily" | "weekly", from = Date.now()): number | null {
    if (schedule === "off") return null;
    const interval = schedule === "daily" ? 86400_000 : 7 * 86400_000;
    return from + interval;
  }

  applySchedule(
    enqueue: ((kind: string, refId: string, runAt: number, payload?: Record<string, unknown>) => string) | null = null,
    cancel: ((kind: string, refId?: string) => void) | null = null,
  ): BackupSettings {
    const settings = this.settings();
    const cancelFn = cancel ?? this.cancelFn;
    const enqueueFn = enqueue ?? this.enqueueFn;
    if (cancelFn) cancelFn("backup", "scheduled");
    if (settings.schedule === "off") {
      this.store.setSetting("backup_next_run", "");
      return { ...settings, nextRunAt: null };
    }
    const next = this.scheduleNextAt(settings.schedule);
    this.store.setSetting("backup_next_run", String(next));
    if (enqueueFn && next) enqueueFn("backup", "scheduled", next, { kind: "scheduled" });
    return { ...settings, nextRunAt: next };
  }

  cleanup(input: { confirm?: boolean; logsDays?: number; deletedArtifactsDays?: number; eventsDays?: number } = {}): { logs: number; artifacts: number; events: number; backups: number } {
    if (input.confirm !== true) throw new AppError(400, "Confirm cleanup to continue.");
    const now = Date.now();
    const logsDays = Math.max(1, Math.min(365, Number(input.logsDays) || 30));
    const artifactDays = Math.max(1, Math.min(365, Number(input.deletedArtifactsDays) || 30));
    const eventsDays = Math.max(1, Math.min(365, Number(input.eventsDays) || 14));
    let logs = 0;
    // Rotated log files older than the cutoff (app.log itself stays active).
    try {
      const logDir = join(this.dataDir, "logs");
      if (existsSync(logDir)) {
        for (const name of readdirSync(logDir)) {
          if (name === "app.log") continue;
          const full = join(logDir, name);
          if (!statSync(full).isFile()) continue;
          if (now - statSync(full).mtimeMs > logsDays * 86400_000) {
            unlinkSync(full);
            logs += 1;
          }
        }
      }
    } catch {
      // ignore
    }
    const artRes = this.db
      .prepare(`DELETE FROM artifacts WHERE lifecycle = 'deleted' AND updated_at < ?`)
      .run(now - artifactDays * 86400_000);
    const artifacts = Number(artRes.changes);
    const evRes = this.db.prepare(`DELETE FROM events WHERE created_at < ?`).run(now - eventsDays * 86400_000);
    const events = Number(evRes.changes);
    const before = this.listBackups().length;
    this.pruneRetention();
    const backups = before - this.listBackups().length;
    this.audit("retention.cleaned", "Storage cleanup ran.", { logs, artifacts, events, backups, logsDays, artifactDays, eventsDays });
    this.logger.info("Storage cleanup", { logs, artifacts, events, backups });
    this.events.publish("storage.updated", {});
    return { logs, artifacts, events, backups };
  }
}
