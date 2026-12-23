import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialAuditEntry, CredentialInfo, MasterKeyStatus, ProviderHealth } from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import { Vault, VaultError } from "./vault.ts";
import type { ProviderRegistry } from "./providers.ts";
import type { Logger } from "./logger.ts";

/**
 * Write-only credential management. Endpoints receive new key values but only
 * ever return safe metadata: configured state, last 4 characters, key version.
 */
export class CredentialService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;
  providers: ProviderRegistry;
  logger: Logger;

  constructor(opts: { db: DatabaseSync; store: Store; events: EventHub; vault: Vault; providers: ProviderRegistry; logger: Logger }) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.vault = opts.vault;
    this.providers = opts.providers;
    this.logger = opts.logger;
  }

  private auditCredential(credentialId: string, action: string, detail: string): void {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO credential_audit (id, credential_id, action, detail, actor, created_at) VALUES (?, ?, ?, ?, 'owner', ?)`)
      .run(randomUUID(), credentialId, action, detail, now);
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), `credential.${action}`, `Credential ${action}: ${credentialId}`, JSON.stringify({ credentialId, action }), now);
  }

  private parseId(id: string): { providerId: string } {
    const text = String(id ?? "").trim();
    if (!text.startsWith("provider:")) throw new AppError(404, "Credential not found.");
    return { providerId: text.slice("provider:".length) };
  }

  private meta(id: string): { configured: boolean; hint: string | null; keyVersion: number | null; updatedAt: number | null } {
    const row = this.db
      .prepare(`SELECT last4, key_version, updated_at FROM provider_credentials WHERE id = ?`)
      .get(id) as { last4: string | null; key_version: number; updated_at: number } | undefined;
    if (!row) return { configured: false, hint: null, keyVersion: null, updatedAt: null };
    return {
      configured: true,
      hint: row.last4 ? `••••${row.last4}` : null,
      keyVersion: row.key_version,
      updatedAt: row.updated_at,
    };
  }

  private checkKeyValue(value: unknown): string {
    const text = typeof value === "string" ? value.trim() : "";
    if (text.length < 4) throw new AppError(400, "Enter a key value with at least 4 characters.");
    if (text.length > 20_000) throw new AppError(400, "That key value is too long.");
    if (text.includes("\u0000")) throw new AppError(400, "That key value has invalid characters.");
    return text;
  }

  list(): CredentialInfo[] {
    const providers = this.providers.listProviders();
    return providers.map((p) => {
      const id = `provider:${p.id}`;
      const meta = this.meta(id);
      return {
        id,
        providerId: p.id,
        providerName: p.name,
        name: `${p.name} API key`,
        kind: "provider_key",
        configured: meta.configured,
        hint: meta.hint,
        keyVersion: meta.keyVersion,
        updatedAt: meta.updatedAt,
        health: p.health,
      };
    });
  }

  get(id: string): CredentialInfo {
    const { providerId } = this.parseId(id);
    const provider = this.providers.getProvider(providerId);
    const meta = this.meta(id);
    return {
      id,
      providerId,
      providerName: provider.name,
      name: `${provider.name} API key`,
      kind: "provider_key",
      configured: meta.configured,
      hint: meta.hint,
      keyVersion: meta.keyVersion,
      updatedAt: meta.updatedAt,
      health: provider.health,
    };
  }

  add(input: { providerId?: string; name?: string; value?: string }): CredentialInfo {
    const providerId = String(input.providerId ?? "").trim();
    if (!providerId) throw new AppError(400, "providerId is required.");
    this.providers.getProvider(providerId);
    const id = `provider:${providerId}`;
    const value = this.checkKeyValue(input.value);
    const existed = this.vault.hasSecret(id);
    try {
      this.vault.setSecret(id, value);
    } catch (err) {
      if (err instanceof VaultError) throw err;
      throw err;
    }
    if (typeof input.name === "string" && input.name.trim()) {
      this.db
        .prepare(`UPDATE provider_credentials SET name = ? WHERE id = ?`)
        .run(input.name.trim().slice(0, 120), id);
    }
    this.auditCredential(id, existed ? "updated" : "created", existed ? "Key value replaced." : "Key value saved.");
    this.logger.info("Credential saved", { credentialId: id, action: existed ? "updated" : "created" });
    this.events.publish("credentials.updated", { id });
    this.events.publish("provider.updated", { providerId });
    return this.get(id);
  }

  rotate(id: string, value: unknown): CredentialInfo {
    this.parseId(id);
    if (!this.vault.hasSecret(id)) throw new AppError(404, "No saved key to rotate. Add a key first.");
    this.vault.setSecret(id, this.checkKeyValue(value));
    this.auditCredential(id, "rotated", "Key value rotated.");
    this.logger.info("Credential rotated", { credentialId: id });
    this.events.publish("credentials.updated", { id });
    const { providerId } = this.parseId(id);
    this.events.publish("provider.updated", { providerId });
    return this.get(id);
  }

  revoke(id: string): { ok: boolean } {
    const { providerId } = this.parseId(id);
    if (!this.vault.hasSecret(id)) throw new AppError(404, "No saved key to revoke.");
    this.vault.deleteSecret(id);
    this.auditCredential(id, "revoked", "Key value deleted. The provider no longer has a key.");
    this.logger.info("Credential revoked", { credentialId: id });
    this.events.publish("credentials.updated", { id });
    this.events.publish("provider.updated", { providerId });
    return { ok: true };
  }

  async test(id: string): Promise<ProviderHealth> {
    const { providerId } = this.parseId(id);
    const health = await this.providers.validate(providerId);
    this.auditCredential(id, "tested", `Connection test: ${health.status}.`);
    return health;
  }

  history(id?: string): CredentialAuditEntry[] {
    const rows = (
      id
        ? this.db.prepare(`SELECT * FROM credential_audit WHERE credential_id = ? ORDER BY created_at DESC LIMIT 200`).all(id)
        : this.db.prepare(`SELECT * FROM credential_audit ORDER BY created_at DESC LIMIT 200`).all()
    ) as { id: string; credential_id: string; action: string; detail: string; actor: string; created_at: number }[];
    return rows.map((r) => ({
      id: r.id,
      credentialId: r.credential_id,
      action: r.action,
      detail: r.detail,
      actor: r.actor,
      createdAt: r.created_at,
    }));
  }

  masterKeyStatus(): MasterKeyStatus {
    return this.vault.status();
  }

  rotateMasterKey(newKey?: string): { status: MasterKeyStatus; records: number } {
    const res = this.vault.rotateMasterKey(typeof newKey === "string" && newKey.trim() ? newKey.trim() : undefined);
    this.auditCredential("master_key", "master_key_rotated", `Master key rotated to version ${res.keyVersion}; ${res.records} record(s) re-encrypted.`);
    this.logger.warn("Master key rotated", { keyVersion: res.keyVersion, records: res.records });
    this.events.publish("credentials.updated", { masterKey: true });
    return { status: this.masterKeyStatus(), records: res.records };
  }
}
