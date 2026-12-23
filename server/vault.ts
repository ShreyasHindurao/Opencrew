import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export class VaultError extends Error {}

interface CredentialRow {
  id: string;
  ciphertext: string;
  nonce: string;
  tag: string;
  key_version: number;
  hint: string;
  last4: string | null;
  created_at: number;
  updated_at: number;
}

export interface VaultStatus {
  available: boolean;
  source: "env" | "file" | "missing";
  keyVersion: number;
  filePresent: boolean;
  warnings: string[];
}

function parseKeyMaterial(raw: string | Buffer): Buffer {
  if (Buffer.isBuffer(raw)) {
    if (raw.length === 32) return Buffer.from(raw);
    return createHash("sha256").update(raw).digest();
  }
  const text = String(raw ?? "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, "hex");
  try {
    const b = Buffer.from(text, "base64");
    if (b.length === 32) return b;
  } catch {
    // fall through to hash
  }
  if (!text) throw new VaultError("The master key is empty.");
  return createHash("sha256").update(text, "utf8").digest();
}

/**
 * AES-256-GCM credential vault. Each record gets a fresh 12-byte nonce and
 * authenticated data bound to its record key, so a ciphertext cannot be moved
 * to another record. The master key never lives in the database.
 */
export class Vault {
  db: DatabaseSync;
  dataDir: string;
  key: Buffer;
  keySource: "env" | "file";
  keyVersion = 1;
  private keyFile: string;

  constructor(db: DatabaseSync, dataDir: string, envKey?: string) {
    this.db = db;
    this.dataDir = dataDir;
    this.keyFile = join(dataDir, "secrets", "master.key");
    const env = envKey ?? process.env.OPENCREW_MASTER_KEY;
    const savedVersion = this.readKeyVersion();
    if (savedVersion > 0) this.keyVersion = savedVersion;
    if (env && env.trim()) {
      this.key = parseKeyMaterial(env.trim());
      this.keySource = "env";
    } else if (existsSync(this.keyFile)) {
      const raw = readFileSync(this.keyFile, "utf8");
      if (!raw.trim()) {
        throw new VaultError("The master key file is empty. Restore the key or set OPENCREW_MASTER_KEY before using saved credentials.");
      }
      this.key = parseKeyMaterial(raw);
      this.keySource = "file";
    } else {
      mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 });
      const generated = randomBytes(32);
      writeFileSync(this.keyFile, generated.toString("base64") + "\n", { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(this.keyFile, 0o600);
      } catch {
        // Best effort on platforms without POSIX permissions.
      }
      this.key = generated;
      this.keySource = "file";
      if (this.keyVersion <= 1) this.recordKeyVersion(1);
    }
  }

  private readKeyVersion(): number {
    try {
      const row = this.db.prepare(`SELECT value FROM settings WHERE key = 'master_key_version'`).get() as { value: string } | undefined;
      const n = Number(row?.value ?? 0);
      return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 0;
    } catch {
      return 0;
    }
  }

  private recordKeyVersion(version: number): void {
    this.db
      .prepare(`INSERT INTO settings (key, value) VALUES ('master_key_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(String(version));
  }

  masterKeyStatus(): { source: "env" | "file"; keyVersion: number; filePresent: boolean } {
    return { source: this.keySource, keyVersion: this.keyVersion, filePresent: existsSync(this.keyFile) };
  }

  status(): VaultStatus {
    const warnings: string[] = [];
    const filePresent = existsSync(this.keyFile);
    if (this.keySource === "file") {
      if (!filePresent) warnings.push("The master key file is missing. New keys will be saved under a new key and old keys cannot be read.");
      else {
        try {
          if (process.platform !== "win32") {
            const mode = statSync(this.keyFile).mode & 0o777;
            if (mode & 0o077) warnings.push("The master key file is readable by other users. Set its permissions to owner-only (600).");
          }
        } catch {
          // ignore
        }
      }
    }
    return { available: true, source: this.keySource, keyVersion: this.keyVersion, filePresent, warnings };
  }

  /** Re-encrypt all records with the current key (key rotation hook). */
  reencryptAllWith(key: Buffer, keyVersion: number, oldKey: Buffer = this.key): number {
    const rows = this.db.prepare(`SELECT * FROM provider_credentials`).all() as unknown as CredentialRow[];
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        const plain = this.decryptWith(row, oldKey);
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(this.aadFor(row.id));
        const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
        const tag = cipher.getAuthTag();
        this.db
          .prepare(`UPDATE provider_credentials SET ciphertext = ?, nonce = ?, tag = ?, key_version = ?, updated_at = ? WHERE id = ?`)
          .run(ciphertext.toString("base64"), nonce.toString("base64"), tag.toString("base64"), keyVersion, now, row.id);
      }
      this.db.exec("COMMIT");
      return rows.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private decryptWith(row: CredentialRow, key: Buffer): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.nonce, "base64"));
      decipher.setAAD(this.aadFor(row.id));
      decipher.setAuthTag(Buffer.from(row.tag, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]);
      return plain.toString("utf8");
    } catch {
      throw new VaultError("Could not decrypt the stored credential. Check the master key or set the credential again.");
    }
  }

  /**
   * Rotate the master key. Refused when the key comes from an environment variable.
   * The old key file is kept as a versioned backup, every record is re-encrypted in
   * one transaction, then the new key is written to disk.
   */
  rotateMasterKey(newMaterial?: string): { keyVersion: number; records: number; backupFile: string | null } {
    if (this.keySource === "env") {
      throw new VaultError("The master key comes from OPENCREW_MASTER_KEY. Change it on the server and restart.");
    }
    const oldKey = this.key;
    const newKey = newMaterial && newMaterial.trim() ? parseKeyMaterial(newMaterial.trim()) : randomBytes(32);
    const nextVersion = this.keyVersion + 1;
    let backupFile: string | null = null;
    // Backup of the whole database before re-encryption, so a failed rotation can be undone.
    try {
      mkdirSync(join(this.dataDir, "secrets"), { recursive: true, mode: 0o700 });
      backupFile = join(this.dataDir, "secrets", `pre-rotate-v${this.keyVersion}.json`);
      const rows = this.db.prepare(`SELECT * FROM provider_credentials`).all() as unknown as CredentialRow[];
      writeFileSync(backupFile, JSON.stringify({ keyVersion: this.keyVersion, createdAt: Date.now(), records: rows.map((r) => ({ ...r })) }), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      throw new VaultError(`Could not write the rotation backup: ${err instanceof Error ? err.message : "unknown error"}`);
    }
    const records = this.reencryptAllWith(newKey, nextVersion, oldKey);
    try {
      const tmp = `${this.keyFile}.tmp`;
      writeFileSync(tmp, newKey.toString("base64") + "\n", { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // ignore
      }
      renameSync(tmp, this.keyFile);
    } catch (err) {
      // put the old ciphertexts back
      const reverse = this.db.prepare(`SELECT * FROM provider_credentials`).all() as unknown as CredentialRow[];
      for (const row of reverse) {
        const plain = this.decryptWith(row, newKey);
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", oldKey, nonce);
        cipher.setAAD(this.aadFor(row.id));
        const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
        const tag = cipher.getAuthTag();
        this.db
          .prepare(`UPDATE provider_credentials SET ciphertext = ?, nonce = ?, tag = ?, key_version = ?, updated_at = ? WHERE id = ?`)
          .run(ciphertext.toString("base64"), nonce.toString("base64"), tag.toString("base64"), this.keyVersion, row.updated_at, row.id);
      }
      throw new VaultError(`Could not write the new master key: ${err instanceof Error ? err.message : "unknown error"}`);
    }
    this.key = newKey;
    this.keyVersion = nextVersion;
    this.recordKeyVersion(nextVersion);
    return { keyVersion: nextVersion, records, backupFile };
  }

  /** Use a restored key without re-encrypting (the restored database was encrypted with it). */
  adoptKey(keyBuf: Buffer, keyVersion?: number): void {
    if (keyBuf.length !== 32) throw new VaultError("The restored master key is not 32 bytes.");
    mkdirSync(dirname(this.keyFile), { recursive: true, mode: 0o700 });
    writeFileSync(this.keyFile, keyBuf.toString("base64") + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(this.keyFile, 0o600);
    } catch {
      // ignore
    }
    this.key = Buffer.from(keyBuf);
    this.keySource = "file";
    if (keyVersion && keyVersion >= 1) {
      this.keyVersion = keyVersion;
      this.recordKeyVersion(keyVersion);
    }
  }

  private aadFor(recordId: string): Buffer {
    return Buffer.from(`opencrew:secret:${recordId}`, "utf8");
  }

  private encrypt(plaintext: string, recordId: string): { ciphertext: string; nonce: string; tag: string } {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.aadFor(recordId));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { ciphertext: ciphertext.toString("base64"), nonce: nonce.toString("base64"), tag: tag.toString("base64") };
  }

  private decrypt(row: CredentialRow): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(row.nonce, "base64"));
      decipher.setAAD(this.aadFor(row.id));
      decipher.setAuthTag(Buffer.from(row.tag, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]);
      return plain.toString("utf8");
    } catch {
      throw new VaultError("Could not decrypt the stored credential. Check the master key or set the credential again.");
    }
  }

  setSecret(recordId: string, plaintext: string): { last4: string | null } {
    if (typeof plaintext !== "string" || plaintext.length === 0) throw new VaultError("A secret cannot be empty.");
    const encrypted = this.encrypt(plaintext, recordId);
    const last4 = plaintext.length >= 8 ? plaintext.slice(-4) : null;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO provider_credentials (id, ciphertext, nonce, tag, key_version, hint, last4, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'configured', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag,
           key_version = excluded.key_version, hint = excluded.hint, last4 = excluded.last4, updated_at = excluded.updated_at`,
      )
      .run(recordId, encrypted.ciphertext, encrypted.nonce, encrypted.tag, this.keyVersion, last4, now, now);
    return { last4 };
  }

  hasSecret(recordId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 AS x FROM provider_credentials WHERE id = ?`).get(recordId));
  }

  getSecret(recordId: string): string | null {
    const row = this.db.prepare(`SELECT * FROM provider_credentials WHERE id = ?`).get(recordId) as CredentialRow | undefined;
    if (!row) return null;
    return this.decrypt(row);
  }

  secretMeta(recordId: string): { configured: boolean; last4: string | null; updatedAt: number | null } {
    const row = this.db.prepare(`SELECT last4, updated_at FROM provider_credentials WHERE id = ?`).get(recordId) as
      | { last4: string | null; updated_at: number }
      | undefined;
    return { configured: Boolean(row), last4: row?.last4 ?? null, updatedAt: row?.updated_at ?? null };
  }

  deleteSecret(recordId: string): void {
    this.db.prepare(`DELETE FROM provider_credentials WHERE id = ?`).run(recordId);
  }

  listSecretIds(): string[] {
    return (this.db.prepare(`SELECT id FROM provider_credentials ORDER BY id ASC`).all() as { id: string }[]).map((r) => r.id);
  }

  /** Plaintext values of stored secrets, for redaction checks. Never send to a client or a log. */
  allSecretValues(): string[] {
    const rows = this.db.prepare(`SELECT * FROM provider_credentials`).all() as unknown as CredentialRow[];
    const out: string[] = [];
    for (const row of rows) {
      try {
        const value = this.decrypt(row);
        if (value) out.push(value);
      } catch {
        // Skip records that cannot be decrypted with the current key.
      }
    }
    return out;
  }

  /** Re-encrypt every record with the current key (key rotation hook). */
  reencryptAll(): number {
    const rows = this.db.prepare(`SELECT * FROM provider_credentials`).all() as unknown as CredentialRow[];
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        const plain = this.decrypt(row);
        const encrypted = this.encrypt(plain, row.id);
        this.db
          .prepare(`UPDATE provider_credentials SET ciphertext = ?, nonce = ?, tag = ?, key_version = ?, updated_at = ? WHERE id = ?`)
          .run(encrypted.ciphertext, encrypted.nonce, encrypted.tag, this.keyVersion, now, row.id);
      }
      this.db.exec("COMMIT");
      return rows.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
