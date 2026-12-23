import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  KeyRound,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react";
import type {
  BackupInfo,
  Bot,
  CredentialAuditEntry,
  CredentialInfo,
  DiagnosticsReport,
  LogEntry,
  MasterKeyStatus,
  PriceRow,
  ProviderInfo,
  RestorePreview,
  StorageInfo,
  Thread,
  UsageCapState,
  UsageSummary,
} from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { ConfirmDialog, Field } from "./base";

function msg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtTime(ts: number | null | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "—";
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? "");
      const idx = text.indexOf(",");
      resolve(idx >= 0 ? text.slice(idx + 1) : text);
    };
    reader.onerror = () => reject(new Error("Could not read the file."));
    reader.readAsDataURL(file);
  });
}

// ── API keys and credentials ─────────────────────────────────

export function CredentialsTab({ refreshKey, notify }: { refreshKey: number; notify: (m: string) => void }) {
  const [credentials, setCredentials] = useState<CredentialInfo[]>([]);
  const [masterKey, setMasterKey] = useState<MasterKeyStatus | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [history, setHistory] = useState<CredentialAuditEntry[]>([]);
  const [revokeTarget, setRevokeTarget] = useState<CredentialInfo | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [newKeyMaterial, setNewKeyMaterial] = useState("");
  const [addProviderId, setAddProviderId] = useState("");
  const [addValue, setAddValue] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await api.listCredentials();
      setCredentials(res.credentials);
      setMasterKey(res.masterKey);
      setError(null);
    } catch (err) {
      setError(msg(err, "Could not load credentials."));
    }
  }, []);

  useEffect(() => {
    void load();
    api.listProviders().then((res) => setProviders(res.providers)).catch(() => undefined);
  }, [load, refreshKey]);

  async function run(id: string, fn: () => Promise<void>) {
    setBusy(id);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(msg(err, "The credential action failed."));
    } finally {
      setBusy(null);
    }
  }

  async function saveKey(c: CredentialInfo) {
    const value = (keyDrafts[c.id] ?? "").trim();
    if (value.length < 4) {
      setError("Enter a key value with at least 4 characters.");
      return;
    }
    await run(c.id, async () => {
      if (c.configured) await api.rotateCredential(c.id, value);
      else await api.addCredential({ providerId: c.providerId, value });
      setKeyDrafts((cur) => ({ ...cur, [c.id]: "" }));
      notify(c.configured ? "Key rotated" : "Key saved");
      await load();
    });
  }

  async function testKey(c: CredentialInfo) {
    await run(c.id, async () => {
      const res = await api.testCredential(c.id);
      notify(`${c.providerName}: ${res.health.status}${res.health.message ? ` — ${res.health.message}` : ""}`);
      await load();
    });
  }

  async function doRevoke() {
    const c = revokeTarget;
    setRevokeTarget(null);
    if (!c) return;
    await run(c.id, async () => {
      await api.revokeCredential(c.id);
      notify(`Key revoked for ${c.providerName}`);
      await load();
    });
  }

  async function openHistory(c: CredentialInfo) {
    if (historyId === c.id) {
      setHistoryId(null);
      return;
    }
    setHistoryId(c.id);
    setHistory([]);
    try {
      const res = await api.credentialHistory(c.id);
      setHistory(res.history);
    } catch (err) {
      setError(msg(err, "Could not load credential history."));
    }
  }

  async function rotateMasterKey() {
    setBusy("__master");
    setError(null);
    try {
      const res = await api.rotateMasterKey(newKeyMaterial.trim() || undefined);
      setNewKeyMaterial("");
      setRotateOpen(false);
      notify(`Master key rotated to version ${res.keyVersion}. ${res.records} stored key${res.records === 1 ? "" : "s"} re-encrypted.`);
      await load();
    } catch (err) {
      setError(msg(err, "Could not rotate the master key."));
    } finally {
      setBusy(null);
    }
  }

  async function addKey() {
    if (!addProviderId || addValue.trim().length < 4) {
      setError("Choose a provider and enter a key value with at least 4 characters.");
      return;
    }
    setBusy("__add");
    setError(null);
    try {
      await api.addCredential({ providerId: addProviderId, value: addValue.trim() });
      setAddProviderId("");
      setAddValue("");
      notify("Key saved. It stays write-only.");
      await load();
    } catch (err) {
      setError(msg(err, "Could not save the key."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
              <ShieldAlert size={15} /> Master key
            </h2>
            {masterKey ? (
              <>
                <p className="mt-1 text-[12px] text-ink-secondary">
                  Source: <span className="text-ink">{masterKey.source === "env" ? "OPENCREW_MASTER_KEY environment variable" : masterKey.source === "file" ? "key file in data/secrets" : "missing"}</span> · Version{" "}
                  <span className="text-ink">{masterKey.keyVersion}</span> · Key file {masterKey.filePresent ? "present" : "not created yet"}
                </p>
                {masterKey.warnings.map((w, i) => (
                  <p key={i} className="mt-1 flex items-start gap-1.5 text-[12px] text-warning">
                    <AlertCircle size={13} className="mt-0.5 shrink-0" /> {w}
                  </p>
                ))}
              </>
            ) : (
              <p className="mt-1 text-[12px] text-ink-tertiary">Loading master key status…</p>
            )}
            <p className="mt-1 text-[12px] text-ink-tertiary">
              Keys are encrypted with AES-256-GCM on the server and are write-only. Rotation re-encrypts every stored key and keeps a backup file in data/secrets.
            </p>
          </div>
          <button type="button" className="ui-button ui-button-sm" onClick={() => setRotateOpen((v) => !v)} disabled={masterKey?.source === "env" || busy === "__master"}>
            <RotateCcw size={12} /> Rotate master key
          </button>
        </div>
        {masterKey?.source === "env" ? <p className="mt-2 text-[12px] text-ink-tertiary">The master key comes from the environment. Change OPENCREW_MASTER_KEY on the server and restart to rotate it.</p> : null}
        {rotateOpen ? (
          <div className="mt-3 grid grid-cols-1 gap-2 rounded-xl border border-hairline bg-app p-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field label="New key material (optional)" hint="Leave empty for a random 256-bit key. A text phrase is hashed with SHA-256, or enter 64 hex characters.">
              <input className="ui-input font-mono text-[12px]" type="password" autoComplete="off" value={newKeyMaterial} onChange={(e) => setNewKeyMaterial(e.target.value)} placeholder="Leave empty for a random key" />
            </Field>
            <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void rotateMasterKey()} disabled={busy === "__master"}>
              {busy === "__master" ? "Rotating…" : "Rotate now"}
            </button>
          </div>
        ) : null}
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
          <KeyRound size={15} /> Add or replace a key
        </h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">Pick a provider and enter the key. After save the value is never shown again; only a short hint stays visible.</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Provider">
            <select className="ui-input h-9 py-1" value={addProviderId} onChange={(e) => setAddProviderId(e.target.value)}>
              <option value="">Choose a provider</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="API key (write-only)">
            <input className="ui-input font-mono text-[12px]" type="password" autoComplete="off" value={addValue} onChange={(e) => setAddValue(e.target.value)} placeholder="Paste the key" />
          </Field>
        </div>
        <div className="mt-3 flex justify-end">
          <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void addKey()} disabled={busy === "__add" || !addProviderId || addValue.trim().length < 4}>
            {busy === "__add" ? "Saving…" : "Save key"}
          </button>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-[14px] font-medium text-ink">Stored keys ({credentials.length})</h2>
        {credentials.length === 0 ? <p className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">No providers yet. Add a provider on the Providers tab, then add its key here.</p> : null}
        {credentials.map((c) => {
          const busyHere = busy === c.id;
          return (
            <article key={c.id} className="rounded-2xl border border-hairline bg-card p-4">
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-[14px] font-medium text-ink">{c.name || c.providerName}</h3>
                    <span className={cn("rounded-full px-2 py-0.5 text-[11px]", c.configured ? "bg-success/15 text-success" : "bg-ink/[0.07] text-ink-secondary")}>{c.configured ? "key configured" : "no key"}</span>
                    {c.health ? (
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[11px]",
                          c.health.status === "healthy" ? "bg-success/15 text-success" : c.health.status === "rate_limited" ? "bg-warning/15 text-warning" : "bg-danger/10 text-danger",
                        )}
                      >
                        {c.health.status}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[12px] text-ink-tertiary">
                    {c.kind} · {c.configured ? `Hint: ${c.hint ?? "—"} · key version ${c.keyVersion ?? 1} · updated ${fmtTime(c.updatedAt)}` : "Write-only. Add a key to enable this provider."}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  <div className="flex items-center gap-1">
                    <input
                      className="ui-input h-8 w-[150px] py-1 font-mono text-[12px]"
                      type="password"
                      autoComplete="off"
                      value={keyDrafts[c.id] ?? ""}
                      onChange={(e) => setKeyDrafts({ ...keyDrafts, [c.id]: e.target.value })}
                      placeholder={c.configured ? "New key to rotate" : "Paste key value"}
                      aria-label={`Key value for ${c.providerName}`}
                    />
                    <button type="button" className="ui-button ui-button-sm" onClick={() => void saveKey(c)} disabled={busyHere || (keyDrafts[c.id] ?? "").trim().length < 4}>
                      {c.configured ? "Rotate" : "Save key"}
                    </button>
                  </div>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void testKey(c)} disabled={busyHere}>
                    {busyHere ? "Working…" : "Test"}
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void openHistory(c)}>
                    History
                  </button>
                  {c.configured ? (
                    <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => setRevokeTarget(c)}>
                      Revoke
                    </button>
                  ) : null}
                </div>
              </div>
              {historyId === c.id ? (
                <div className="mt-3 border-t border-hairline pt-2">
                  <h4 className="mb-1 text-[12px] font-medium text-ink-secondary">Audit history (values are never recorded)</h4>
                  {history.length === 0 ? (
                    <p className="text-[12px] text-ink-tertiary">No history entries.</p>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {history.map((h) => (
                        <li key={h.id} className="rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                          <span className="font-medium text-ink">{h.action}</span>
                          <span className="ms-2 text-ink-secondary">{h.detail}</span>
                          <span className="ms-2 text-[11px] text-ink-tertiary">
                            {h.actor} · {fmtTime(h.createdAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </article>
          );
        })}
      </section>

      {revokeTarget ? (
        <ConfirmDialog
          title={`Revoke the key for ${revokeTarget.providerName}?`}
          message="The stored key is deleted and cannot be recovered. The provider stops working until you add a new key."
          confirmLabel="Revoke key"
          danger
          onConfirm={() => void doRevoke()}
          onCancel={() => setRevokeTarget(null)}
        />
      ) : null}
    </div>
  );
}

// ── Storage and backups ──────────────────────────────────────

export function StorageTab({ refreshKey, notify }: { refreshKey: number; notify: (m: string) => void }) {
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [schedule, setSchedule] = useState("off");
  const [destination, setDestination] = useState("");
  const [retention, setRetention] = useState("7");
  const [logsDays, setLogsDays] = useState("30");
  const [artifactsDays, setArtifactsDays] = useState("30");
  const [eventsDays, setEventsDays] = useState("14");
  const [cleanupConfirm, setCleanupConfirm] = useState(false);
  const [backupName, setBackupName] = useState("");
  const [includeCreds, setIncludeCreds] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [credWarn, setCredWarn] = useState(false);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState(false);
  const [restorePass, setRestorePass] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<BackupInfo | null>(null);
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, b] = await Promise.all([api.getStorage(), api.listBackups()]);
      setStorage(s.storage);
      setBackups(b.backups);
      setSchedule(s.storage.backupSettings.schedule);
      setDestination(s.storage.backupSettings.destination);
      setRetention(String(s.storage.backupSettings.retention));
      setError(null);
    } catch (err) {
      setError(msg(err, "Could not load storage settings."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function saveSettings() {
    setBusy("settings");
    setError(null);
    try {
      await api.saveBackupSettings({ schedule, destination, retention: Number(retention) || 7 });
      notify("Backup settings saved");
      await load();
    } catch (err) {
      setError(msg(err, "Could not save backup settings."));
    } finally {
      setBusy(null);
    }
  }

  async function runCleanup() {
    if (!cleanupConfirm) return;
    setBusy("cleanup");
    setError(null);
    try {
      const res = await api.storageCleanup({
        confirm: true,
        logsDays: Number(logsDays) || 30,
        deletedArtifactsDays: Number(artifactsDays) || 30,
        eventsDays: Number(eventsDays) || 14,
      });
      setCleanupConfirm(false);
      notify(`Cleanup done: ${res.cleanup.logs} logs, ${res.cleanup.artifacts} artifacts, ${res.cleanup.events} events, ${res.cleanup.backups} backups removed`);
      await load();
    } catch (err) {
      setError(msg(err, "Cleanup failed."));
    } finally {
      setBusy(null);
    }
  }

  async function backupNow() {
    setBusy("backup");
    setError(null);
    try {
      const res = await api.createBackup({
        name: backupName.trim() || undefined,
        includeCredentials: includeCreds,
        passphrase: includeCreds ? passphrase : undefined,
      });
      setBackupName("");
      setIncludeCreds(false);
      setPassphrase("");
      setCredWarn(false);
      notify(`Backup created: ${res.backup.name} (${fmtBytes(res.backup.size)})`);
      await load();
    } catch (err) {
      setError(msg(err, "Could not create the backup."));
    } finally {
      setBusy(null);
    }
  }

  async function openRestore(b: BackupInfo) {
    if (restoreId === b.id) {
      setRestoreId(null);
      setPreview(null);
      return;
    }
    setRestoreId(b.id);
    setPreview(null);
    setRestoreConfirm(false);
    setRestorePass("");
    setError(null);
    try {
      const res = await api.previewBackup(b.id);
      setPreview(res.preview);
    } catch (err) {
      setError(msg(err, "Could not read the backup preview."));
    }
  }

  async function doRestore(b: BackupInfo) {
    if (!restoreConfirm) return;
    setBusy(`restore:${b.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.restoreBackup(b.id, {
        confirm: true,
        passphrase: preview?.manifest?.includesCredentials ? restorePass : undefined,
        restoreCredentials: Boolean(preview?.manifest?.includesCredentials),
      });
      setNotice("Restore done. The workspace reloads now with the restored data.");
      setTimeout(() => window.location.reload(), 900);
    } catch (err) {
      setError(msg(err, "Restore failed. Nothing changed."));
      setBusy(null);
    }
  }

  async function doDelete() {
    const b = deleteTarget;
    setDeleteTarget(null);
    if (!b) return;
    try {
      await api.deleteBackup(b.id);
      notify("Backup deleted");
      await load();
    } catch (err) {
      setError(msg(err, "Could not delete the backup."));
    }
  }

  async function importFile(file: File | null) {
    if (!file) return;
    setImporting(true);
    setError(null);
    try {
      const base64 = await fileToBase64(file);
      const res = await api.importBackup({ base64, filename: file.name });
      notify(`Backup imported: ${res.backup.name}`);
      await load();
    } catch (err) {
      setError(msg(err, "Could not import the backup file."));
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? <p className="rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-[12px] text-success">{notice}</p> : null}

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-3 text-[14px] font-medium text-ink">Storage usage</h2>
        {storage ? (
          <>
            <ul className="flex flex-col gap-2">
              {storage.breakdown.map((b) => {
                const pct = storage.totalBytes > 0 ? Math.round((b.bytes / storage.totalBytes) * 100) : 0;
                return (
                  <li key={b.key}>
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="text-ink">
                        {b.label} <span className="text-[11px] text-ink-tertiary">{b.note}</span>
                      </span>
                      <span className="shrink-0 text-ink-secondary">
                        {fmtBytes(b.bytes)} · {b.files} file{b.files === 1 ? "" : "s"}
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-ink/[0.08]">
                      <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(pct, b.bytes > 0 ? 2 : 0)}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
            <p className="mt-3 text-[12px] text-ink-tertiary">
              Total {fmtBytes(storage.totalBytes)} in <span className="font-mono">{storage.dataDir}</span>
            </p>
          </>
        ) : (
          <p className="text-[12px] text-ink-tertiary">Loading storage usage…</p>
        )}
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 text-[14px] font-medium text-ink">Backup schedule</h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">Scheduled and manual backups go to the backup folder. Old backups past the retention count are removed.</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Schedule">
            <select className="ui-input h-9 py-1" value={schedule} onChange={(e) => setSchedule(e.target.value)}>
              <option value="off">Off</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
            </select>
          </Field>
          <Field label="Destination folder" hint="Absolute path. Default is data/backups.">
            <input className="ui-input font-mono text-[12px]" value={destination} onChange={(e) => setDestination(e.target.value)} />
          </Field>
          <Field label="Keep backups" hint="1 to 100.">
            <input className="ui-input" type="number" min={1} max={100} value={retention} onChange={(e) => setRetention(e.target.value)} />
          </Field>
        </div>
        {storage?.backupSettings.nextRunAt ? <p className="mt-2 text-[12px] text-ink-tertiary">Next scheduled backup: {fmtTime(storage.backupSettings.nextRunAt)}</p> : null}
        <div className="mt-3 flex justify-end">
          <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveSettings()} disabled={busy === "settings"}>
            <Save size={13} /> {busy === "settings" ? "Saving…" : "Save backup settings"}
          </button>
        </div>
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 text-[14px] font-medium text-ink">Backup now</h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">
          A backup holds the database, uploads, artifacts, workspaces and settings with a manifest of schema version and checksums. API keys, the master key, logs and older backups are excluded by default.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Backup name (optional)">
            <input className="ui-input" value={backupName} onChange={(e) => setBackupName(e.target.value)} placeholder="Before big change" maxLength={80} />
          </Field>
          {includeCreds ? (
            <Field label="Passphrase for credentials (8+ characters)" hint="The master key file is encrypted with this passphrase (scrypt + AES-GCM) inside the archive. Without the passphrase, credentials cannot be restored.">
              <input className="ui-input" type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
            </Field>
          ) : null}
        </div>
        <label className="mt-3 flex items-start gap-2 text-[12px] text-ink-secondary">
          <input type="checkbox" className="mt-0.5" checked={includeCreds} onChange={(e) => setIncludeCreds(e.target.checked)} />
          <span>Include credentials and the master key in this backup (opt-in). Anyone with the file and passphrase can decrypt your API keys.</span>
        </label>
        {includeCreds ? (
          <label className="mt-2 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-warning">
            <input type="checkbox" className="mt-0.5" checked={credWarn} onChange={(e) => setCredWarn(e.target.checked)} />
            I understand this backup contains encrypted secrets. Store it safely.
          </label>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <label className="ui-button ui-button-sm cursor-pointer">
            <Upload size={13} /> {importing ? "Importing…" : "Import backup file"}
            <input
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              disabled={importing}
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                e.currentTarget.value = "";
                void importFile(f);
              }}
            />
          </label>
          <button
            type="button"
            className="ui-button ui-button-primary ui-button-sm"
            disabled={busy === "backup" || (includeCreds && (!credWarn || passphrase.length < 8))}
            onClick={() => void backupNow()}
          >
            {busy === "backup" ? "Backing up…" : "Create backup"}
          </button>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-[14px] font-medium text-ink">Backups ({backups.length})</h2>
        {backups.length === 0 ? <p className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">No backups yet. Use Create backup above, or turn on a schedule.</p> : null}
        {backups.map((b) => {
          const open = restoreId === b.id;
          return (
            <article key={b.id} className="rounded-2xl border border-hairline bg-card p-4">
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-[14px] font-medium text-ink">{b.name}</h3>
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{b.kind}</span>
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">schema v{b.schemaVersion}</span>
                    {b.includesCredentials ? (
                      <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">includes credentials{b.encryptedSecrets ? " (encrypted)" : ""}</span>
                    ) : (
                      <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] text-success">no secrets</span>
                    )}
                  </div>
                  <p className="mt-1 text-[12px] text-ink-tertiary">
                    {fmtTime(b.createdAt)} · {fmtBytes(b.size)} · sha256 <span className="font-mono">{b.sha256.slice(0, 12)}…</span>
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  <a className="ui-button ui-button-sm" href={api.backupDownloadUrl(b.id)} download>
                    <Download size={12} /> Download
                  </a>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => void openRestore(b)}>
                    {open ? "Close preview" : "Preview & restore"}
                  </button>
                  <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => setDeleteTarget(b)} aria-label={`Delete backup ${b.name}`}>
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              {open ? (
                <div className="mt-3 flex flex-col gap-2 rounded-xl border border-hairline bg-app p-3">
                  {!preview ? (
                    <p className="text-[12px] text-ink-tertiary">Checking the backup file…</p>
                  ) : (
                    <>
                      <p className={cn("flex items-center gap-1.5 text-[12px]", preview.valid && preview.compatible ? "text-success" : "text-danger")}>
                        {preview.valid && preview.compatible ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                        {preview.valid && preview.compatible
                          ? `Valid backup from schema v${preview.manifest?.schemaVersion} (current v${preview.currentSchemaVersion}).`
                          : preview.error ?? "This backup cannot be restored."}
                      </p>
                      {preview.valid && preview.compatible ? (
                        <>
                          {preview.warnings.map((w, i) => (
                            <p key={i} className="text-[12px] text-warning">
                              {w}
                            </p>
                          ))}
                          <p className="text-[12px] text-ink-secondary">
                            Restore replaces the live database{preview.willReplace.files.length ? ` and ${preview.willReplace.files.length} data file${preview.willReplace.files.length === 1 ? "" : "s"}` : ""}
                            {preview.willReplace.credentials ? ", and restores credentials from the encrypted key file" : ""}. Excluded: {preview.excluded.join(", ") || "nothing"}.
                          </p>
                          {preview.manifest?.includesCredentials ? (
                            <Field label="Backup passphrase" hint="Needed to decrypt and restore credentials from this backup.">
                              <input className="ui-input" type="password" autoComplete="off" value={restorePass} onChange={(e) => setRestorePass(e.target.value)} />
                            </Field>
                          ) : null}
                          <label className="flex items-start gap-2 text-[12px] text-ink-secondary">
                            <input type="checkbox" className="mt-0.5" checked={restoreConfirm} onChange={(e) => setRestoreConfirm(e.target.checked)} />
                            I understand this replaces current bots, threads, settings and files with the backup contents.
                          </label>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              className="ui-button ui-button-danger ui-button-sm"
                              disabled={!restoreConfirm || busy === `restore:${b.id}` || (preview.manifest?.includesCredentials && restorePass.length < 8)}
                              onClick={() => void doRestore(b)}
                            >
                              {busy === `restore:${b.id}` ? "Restoring…" : "Restore this backup"}
                            </button>
                            <span className="text-[11px] text-ink-tertiary">Nothing changes until you confirm.</span>
                          </div>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </article>
          );
        })}
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 text-[14px] font-medium text-ink">Storage cleanup</h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">Removes old rotated log files, deleted artifacts, old activity events and backups beyond retention. This cannot be undone.</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Logs older than (days)">
            <input className="ui-input" type="number" min={1} max={365} value={logsDays} onChange={(e) => setLogsDays(e.target.value)} />
          </Field>
          <Field label="Deleted artifacts older than (days)">
            <input className="ui-input" type="number" min={1} max={365} value={artifactsDays} onChange={(e) => setArtifactsDays(e.target.value)} />
          </Field>
          <Field label="Activity events older than (days)">
            <input className="ui-input" type="number" min={1} max={365} value={eventsDays} onChange={(e) => setEventsDays(e.target.value)} />
          </Field>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
            <input type="checkbox" checked={cleanupConfirm} onChange={(e) => setCleanupConfirm(e.target.checked)} /> Confirm cleanup
          </label>
          <button type="button" className="ui-button ui-button-danger ui-button-sm" disabled={!cleanupConfirm || busy === "cleanup"} onClick={() => void runCleanup()}>
            {busy === "cleanup" ? "Cleaning…" : "Run cleanup"}
          </button>
        </div>
      </section>

      {deleteTarget ? (
        <ConfirmDialog
          title={`Delete backup “${deleteTarget.name}”?`}
          message="This removes the backup file from disk. This cannot be undone."
          confirmLabel="Delete backup"
          danger
          onConfirm={() => void doDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  );
}

// ── Usage and budgets ────────────────────────────────────────

export function UsageTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [period, setPeriod] = useState<"daily" | "monthly">("daily");
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [prices, setPrices] = useState<PriceRow[]>([]);
  const [priceDrafts, setPriceDrafts] = useState<Record<string, { input: string; output: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [scope, setScope] = useState<"workspace" | "bot" | "thread">("workspace");
  const [scopeBotId, setScopeBotId] = useState("");
  const [scopeThreadId, setScopeThreadId] = useState("");
  const [threads, setThreads] = useState<Thread[]>([]);
  const [capPeriod, setCapPeriod] = useState<"daily" | "monthly">("daily");
  const [tokenLimit, setTokenLimit] = useState("");
  const [usdLimit, setUsdLimit] = useState("");
  const [warnPercent, setWarnPercent] = useState("80");
  const [hardStop, setHardStop] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<UsageCapState | null>(null);

  const activeBots = useMemo(() => bots.filter((b) => !b.deletedAt), [bots]);

  const load = useCallback(async () => {
    try {
      const [sum, pr] = await Promise.all([api.getUsageSummary(period), api.getPrices()]);
      setSummary(sum.summary);
      setPrices(pr.prices);
      const drafts: Record<string, { input: string; output: string }> = {};
      for (const p of pr.prices) drafts[p.modelRef] = { input: p.inputPrice !== null ? String(p.inputPrice) : "", output: p.outputPrice !== null ? String(p.outputPrice) : "" };
      setPriceDrafts(drafts);
      setError(null);
    } catch (err) {
      setError(msg(err, "Could not load usage data."));
    }
  }, [period]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    if (!scopeBotId && activeBots[0]) setScopeBotId(activeBots[0].id);
  }, [activeBots, scopeBotId]);

  useEffect(() => {
    if (scope !== "thread" || !scopeBotId) return;
    api
      .listThreads(scopeBotId)
      .then((res) => {
        setThreads(res.threads);
        setScopeThreadId((cur) => (cur && res.threads.some((t) => t.id === cur) ? cur : res.threads[0]?.id ?? ""));
      })
      .catch(() => setThreads([]));
  }, [scope, scopeBotId]);

  async function saveCap() {
    setBusy("cap");
    setError(null);
    try {
      await api.saveUsageCap({
        scope,
        scopeId: scope === "workspace" ? "" : scope === "bot" ? scopeBotId : scopeThreadId,
        period: capPeriod,
        tokenLimit: tokenLimit.trim() === "" ? null : Number(tokenLimit),
        usdLimit: usdLimit.trim() === "" ? null : Number(usdLimit),
        warnPercent: Number(warnPercent) || 80,
        hardStop,
      });
      setTokenLimit("");
      setUsdLimit("");
      notify("Usage cap saved");
      await load();
    } catch (err) {
      setError(msg(err, "Could not save the cap."));
    } finally {
      setBusy(null);
    }
  }

  async function doDeleteCap() {
    const c = deleteTarget;
    setDeleteTarget(null);
    if (!c) return;
    try {
      await api.deleteUsageCap(c.cap.id);
      notify("Usage cap removed");
      await load();
    } catch (err) {
      setError(msg(err, "Could not remove the cap."));
    }
  }

  async function savePrices() {
    setBusy("prices");
    setError(null);
    try {
      const rows = prices.map((p) => {
        const d = priceDrafts[p.modelRef] ?? { input: "", output: "" };
        return { modelRef: p.modelRef, inputPrice: d.input.trim() === "" ? null : Number(d.input), outputPrice: d.output.trim() === "" ? null : Number(d.output) };
      });
      await api.savePrices(rows);
      notify("Price table saved");
      await load();
    } catch (err) {
      setError(msg(err, "Could not save the price table."));
    } finally {
      setBusy(null);
    }
  }

  const blocked = summary?.caps.filter((c) => c.cap.hardStop && c.state === "blocked") ?? [];

  return (
    <div className="flex flex-col gap-5">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-xl bg-ink/[0.05] p-1">
          {(["daily", "monthly"] as const).map((p) => (
            <button key={p} type="button" className={cn("rounded-lg px-3 py-1 text-[12px]", period === p ? "bg-card text-ink shadow-sm" : "text-ink-secondary")} onClick={() => setPeriod(p)}>
              {p === "daily" ? "Today (UTC)" : "This month (UTC)"}
            </button>
          ))}
        </div>
        <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void load()}>
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {blocked.length > 0 ? (
        <div className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger" role="alert">
          <p className="font-medium">Hard stop active: new model calls are blocked.</p>
          {blocked.map((c) => (
            <p key={c.cap.id}>{c.message}</p>
          ))}
        </div>
      ) : null}

      {summary ? (
        <>
          <section className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-2xl border border-hairline bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Model calls</div>
              <div className="text-[20px] font-semibold text-ink">{summary.totals.calls.toLocaleString()}</div>
              <div className="text-[11px] text-ink-tertiary">{summary.totals.toolCalls} tool calls</div>
            </div>
            <div className="rounded-2xl border border-hairline bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Tokens</div>
              <div className="text-[20px] font-semibold text-ink">{summary.totals.tokens.toLocaleString()}</div>
              <div className="text-[11px] text-ink-tertiary">prompt + completion</div>
            </div>
            <div className="rounded-2xl border border-hairline bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Estimated cost</div>
              <div className="text-[20px] font-semibold text-ink">${summary.totals.usd.toFixed(4)}</div>
              <div className="text-[11px] text-ink-tertiary">estimate, not exact billing</div>
            </div>
            <div className="rounded-2xl border border-hairline bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Unknown pricing</div>
              <div className="text-[20px] font-semibold text-ink">{summary.totals.unknownPricingCalls.toLocaleString()}</div>
              <div className="text-[11px] text-ink-tertiary">calls without a price</div>
            </div>
          </section>

          <section className="rounded-2xl border border-hairline bg-card p-4">
            <h2 className="mb-2 text-[14px] font-medium text-ink">Caps and warnings</h2>
            {summary.caps.length === 0 ? <p className="text-[12px] text-ink-tertiary">No caps yet. Add one below to limit daily or monthly tokens or spend.</p> : null}
            <ul className="flex flex-col gap-2">
              {summary.caps.map((c) => (
                <li key={c.cap.id} className="rounded-xl border border-hairline bg-app p-3">
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="font-medium text-ink">
                      {c.cap.scope === "workspace" ? "Workspace" : c.cap.scope === "bot" ? `Bot: ${c.cap.scopeName}` : `Thread: ${c.cap.scopeName}`}
                    </span>
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{c.cap.period}</span>
                    <span
                      className={cn(
                        "rounded-full px-2 py-0.5 text-[11px]",
                        c.state === "blocked" ? "bg-danger/10 text-danger" : c.state === "warning" ? "bg-warning/15 text-warning" : "bg-success/15 text-success",
                      )}
                    >
                      {c.state}
                    </span>
                    {c.cap.hardStop ? <span className="text-[11px] text-ink-tertiary">hard stop</span> : <span className="text-[11px] text-ink-tertiary">warn only</span>}
                    <button type="button" className="ui-button ui-button-sm ms-auto text-danger" onClick={() => setDeleteTarget(c)} aria-label="Delete cap">
                      <Trash2 size={12} />
                    </button>
                  </div>
                  {c.tokenPercent !== null ? (
                    <div className="mt-2">
                      <div className="flex justify-between text-[11px] text-ink-tertiary">
                        <span>Tokens</span>
                        <span>
                          {c.tokens.toLocaleString()} / {c.cap.tokenLimit?.toLocaleString()} ({c.tokenPercent}%)
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-ink/[0.08]">
                        <div className={cn("h-full rounded-full", c.tokenPercent >= 100 ? "bg-danger" : c.tokenPercent >= c.cap.warnPercent ? "bg-warning" : "bg-accent")} style={{ width: `${Math.min(100, c.tokenPercent)}%` }} />
                      </div>
                    </div>
                  ) : null}
                  {c.usdPercent !== null ? (
                    <div className="mt-2">
                      <div className="flex justify-between text-[11px] text-ink-tertiary">
                        <span>Estimated cost</span>
                        <span>
                          ${c.usd.toFixed(4)} / ${c.cap.usdLimit?.toFixed(2)} ({c.usdPercent}%)
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-ink/[0.08]">
                        <div className={cn("h-full rounded-full", c.usdPercent >= 100 ? "bg-danger" : c.usdPercent >= c.cap.warnPercent ? "bg-warning" : "bg-accent")} style={{ width: `${Math.min(100, c.usdPercent)}%` }} />
                      </div>
                    </div>
                  ) : null}
                  {c.unknownPricingCalls > 0 ? <p className="mt-1 text-[11px] text-warning">{c.unknownPricingCalls} calls had unknown pricing and count as $0 toward the USD cap.</p> : null}
                  <p className="mt-1 text-[11.5px] text-ink-secondary">{c.message}</p>
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-2xl border border-hairline bg-card p-4">
            <h2 className="mb-2 text-[14px] font-medium text-ink">Add a cap</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="Scope">
                <select className="ui-input h-9 py-1" value={scope} onChange={(e) => setScope(e.target.value as "workspace" | "bot" | "thread")}>
                  <option value="workspace">Whole workspace</option>
                  <option value="bot">One bot</option>
                  <option value="thread">One thread</option>
                </select>
              </Field>
              {scope !== "workspace" ? (
                <Field label="Bot">
                  <select className="ui-input h-9 py-1" value={scopeBotId} onChange={(e) => setScopeBotId(e.target.value)}>
                    {activeBots.length === 0 ? <option value="">No bots</option> : null}
                    {activeBots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              {scope === "thread" ? (
                <Field label="Thread">
                  <select className="ui-input h-9 py-1" value={scopeThreadId} onChange={(e) => setScopeThreadId(e.target.value)}>
                    {threads.length === 0 ? <option value="">No threads</option> : null}
                    {threads.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              <Field label="Period">
                <select className="ui-input h-9 py-1" value={capPeriod} onChange={(e) => setCapPeriod(e.target.value as "daily" | "monthly")}>
                  <option value="daily">Daily (UTC)</option>
                  <option value="monthly">Monthly (UTC)</option>
                </select>
              </Field>
              <Field label="Token limit" hint="Empty for no token limit.">
                <input className="ui-input" type="number" min={1} value={tokenLimit} onChange={(e) => setTokenLimit(e.target.value)} placeholder="For example 200000" />
              </Field>
              <Field label="USD limit (estimated)" hint="Empty for no spend limit.">
                <input className="ui-input" type="number" min={0} step="0.01" value={usdLimit} onChange={(e) => setUsdLimit(e.target.value)} placeholder="For example 5.00" />
              </Field>
              <Field label="Warning at %" hint="0 to 100.">
                <input className="ui-input" type="number" min={0} max={100} value={warnPercent} onChange={(e) => setWarnPercent(e.target.value)} />
              </Field>
              <label className="flex items-end gap-2 pb-2 text-[12px] text-ink-secondary">
                <input type="checkbox" checked={hardStop} onChange={(e) => setHardStop(e.target.checked)} /> Hard stop: block new model calls at the limit
              </label>
            </div>
            <div className="mt-3 flex justify-end">
              <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void saveCap()} disabled={busy === "cap" || (tokenLimit.trim() === "" && usdLimit.trim() === "")}>
                {busy === "cap" ? "Saving…" : "Save cap"}
              </button>
            </div>
          </section>

          <section className="rounded-2xl border border-hairline bg-card p-4">
            <h2 className="mb-1 text-[14px] font-medium text-ink">By bot</h2>
            {summary.byBot.length === 0 ? (
              <p className="text-[12px] text-ink-tertiary">No model calls in this period yet.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {summary.byBot.map((b) => (
                  <li key={b.botId ?? "none"} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                    <span className="text-ink">{b.botName}</span>
                    <span className="text-ink-secondary">{b.calls} calls</span>
                    <span className="text-ink-secondary">{b.tokens.toLocaleString()} tokens</span>
                    <span className="ms-auto text-ink-secondary">${b.usd.toFixed(4)} est.</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-2xl border border-hairline bg-card p-4">
            <h2 className="mb-1 text-[14px] font-medium text-ink">Recent ledger rows</h2>
            <p className="mb-2 text-[12px] text-ink-tertiary">One row per model call and per tool call. Costs use the price table and are estimates.</p>
            {summary.recent.length === 0 ? (
              <p className="text-[12px] text-ink-tertiary">No usage recorded yet.</p>
            ) : (
              <ul className="flex max-h-[220px] flex-col gap-1 overflow-y-auto">
                {summary.recent.map((r) => (
                  <li key={r.id} className="flex flex-wrap gap-x-2 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[11.5px]">
                    <span className="rounded bg-ink/[0.07] px-1.5 text-ink-secondary">{r.kind}</span>
                    <span className="text-ink">{r.botName}</span>
                    <span className="font-mono text-ink-secondary">{r.kind === "tool" ? r.toolName : r.model}</span>
                    {r.kind === "model" ? (
                      <span className="text-ink-tertiary">
                        {r.promptTokens} in / {r.completionTokens} out
                      </span>
                    ) : null}
                    <span className="text-ink-secondary">{r.costKnown ? `$${r.costUsd.toFixed(6)}` : "price unknown"}</span>
                    <span className="text-ink-tertiary">{r.purpose}</span>
                    <span className="ms-auto text-ink-tertiary">{fmtTime(r.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : (
        <p className="text-[13px] text-ink-tertiary">Loading usage…</p>
      )}

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 text-[14px] font-medium text-ink">Price table</h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">USD per million tokens. Leave both empty to use the model catalog price, or to mark calls as unknown pricing. These are estimates, not exact billing.</p>
        {prices.length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">No models in the catalog yet. Add a provider and refresh its models.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {prices.map((p) => {
              const d = priceDrafts[p.modelRef] ?? { input: "", output: "" };
              return (
                <li key={p.modelRef} className="grid grid-cols-1 items-center gap-2 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px] sm:grid-cols-[1fr_110px_110px]">
                  <span className="min-w-0">
                    <span className="block truncate text-ink">{p.displayName}</span>
                    <span className="block truncate font-mono text-[11px] text-ink-tertiary">
                      {p.modelRef} · {p.source}
                    </span>
                  </span>
                  <input
                    className="ui-input h-8 py-1 text-[12px]"
                    type="number"
                    min={0}
                    step="0.01"
                    value={d.input}
                    onChange={(e) => setPriceDrafts({ ...priceDrafts, [p.modelRef]: { ...d, input: e.target.value } })}
                    placeholder="Input $/1M"
                    aria-label={`Input price for ${p.displayName}`}
                  />
                  <input
                    className="ui-input h-8 py-1 text-[12px]"
                    type="number"
                    min={0}
                    step="0.01"
                    value={d.output}
                    onChange={(e) => setPriceDrafts({ ...priceDrafts, [p.modelRef]: { ...d, output: e.target.value } })}
                    placeholder="Output $/1M"
                    aria-label={`Output price for ${p.displayName}`}
                  />
                </li>
              );
            })}
          </ul>
        )}
        <div className="mt-3 flex justify-end">
          <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void savePrices()} disabled={busy === "prices" || prices.length === 0}>
            {busy === "prices" ? "Saving…" : "Save price table"}
          </button>
        </div>
      </section>

      {deleteTarget ? (
        <ConfirmDialog
          title="Delete this usage cap?"
          message="The cap stops applying at once. Usage records stay in the ledger."
          confirmLabel="Delete cap"
          danger
          onConfirm={() => void doDeleteCap()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  );
}

// ── Diagnostics and logs ─────────────────────────────────────

const LEVEL_STYLE: Record<string, string> = {
  debug: "bg-ink/[0.07] text-ink-tertiary",
  info: "bg-accent/15 text-accent",
  warn: "bg-warning/15 text-warning",
  error: "bg-danger/10 text-danger",
};

export function DiagnosticsTab({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (m: string) => void }) {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logCounts, setLogCounts] = useState<Record<string, number>>({});
  const [logTotal, setLogTotal] = useState(0);
  const [level, setLevel] = useState("all");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [includeTranscripts, setIncludeTranscripts] = useState(false);
  const [botsTools, setBotsTools] = useState<{ name: string; risk: string; group: string; description: string }[]>([]);
  const [testBotId, setTestBotId] = useState("");
  const [testTool, setTestTool] = useState("");
  const [testArgs, setTestArgs] = useState("{}");
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<{ allowed: boolean; risk: string; action: string; reason: string; requiresApproval: boolean; ruleId?: string } | null>(null);

  const activeBots = useMemo(() => bots.filter((b) => !b.deletedAt), [bots]);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [rep, lg] = await Promise.all([api.getDiagnostics(), api.getLogs({ level: level === "all" ? undefined : level, q: query.trim() || undefined, limit: 200 })]);
      setReport(rep.report);
      setLogs(lg.entries);
      setLogCounts(lg.counts);
      setLogTotal(lg.total);
      setError(null);
    } catch (err) {
      setError(msg(err, "Could not load diagnostics."));
    } finally {
      setBusy(false);
    }
  }, [level, query]);

  useEffect(() => {
    void load();
  }, [refreshKey]);

  useEffect(() => {
    api
      .getToolCatalog()
      .then((res) => setBotsTools(res.tools))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!testBotId && activeBots[0]) setTestBotId(activeBots[0].id);
  }, [activeBots, testBotId]);

  useEffect(() => {
    if (!testTool && botsTools[0]) setTestTool(botsTools[0].name);
  }, [botsTools, testTool]);

  async function runTest() {
    if (!testBotId || !testTool) return;
    let args: Record<string, unknown> = {};
    if (testArgs.trim()) {
      try {
        const parsed = JSON.parse(testArgs);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        args = parsed;
      } catch {
        setError("Arguments must be a JSON object, for example {\"path\":\"notes.md\"}.");
        return;
      }
    }
    setTestBusy(true);
    setError(null);
    try {
      const res = await api.testToolPolicy(testBotId, testTool, args);
      setTestResult(res.result);
      notify("Policy check complete. The tool was not run.");
    } catch (err) {
      setError(msg(err, "Could not check the tool policy."));
    } finally {
      setTestBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
              {report?.ok ? <CheckCircle2 size={15} className="text-success" /> : <AlertCircle size={15} className="text-warning" />} Health checks
            </h2>
            {report ? (
              <p className="text-[12px] text-ink-tertiary">
                Checked {fmtTime(report.generatedAt)} · schema v{report.schemaVersion} · logs: {report.logs.total} total, {report.logs.errors} errors
              </p>
            ) : null}
          </div>
          <button type="button" className="ui-button ui-button-sm" onClick={() => void load()} disabled={busy}>
            <RefreshCw size={12} /> {busy ? "Running…" : "Run checks"}
          </button>
          <a className="ui-button ui-button-sm" href={api.diagnosticsExportUrl(includeTranscripts)} download>
            <Download size={12} /> Export diagnostics zip
          </a>
        </div>
        <label className="mb-3 flex items-start gap-2 text-[12px] text-ink-secondary">
          <input type="checkbox" className="mt-0.5" checked={includeTranscripts} onChange={(e) => setIncludeTranscripts(e.target.checked)} />
          <span>
            Include raw thread transcripts in the export. Off by default. All export files, including transcripts, pass through secret redaction.
          </span>
        </label>
        {report ? (
          <ul className="flex flex-col gap-1.5">
            {report.checks.map((c) => (
              <li key={c.id} className="flex flex-wrap items-start gap-2 rounded-xl border border-hairline bg-app px-2.5 py-2 text-[12px]">
                <span
                  className={cn(
                    "mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px]",
                    c.status === "ok" ? "bg-success/15 text-success" : c.status === "warn" ? "bg-warning/15 text-warning" : "bg-danger/10 text-danger",
                  )}
                >
                  {c.status}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-ink">{c.label}</span>
                  <span className="block text-ink-secondary">{c.message}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12px] text-ink-tertiary">Loading checks…</p>
        )}
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
          <Wrench size={15} /> Tool policy check
        </h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">Shows the real decision for this bot and tool: allowed or denied, risk, approval level and matching rule. The tool does not run and nothing is recorded.</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Bot">
            <select className="ui-input h-9 py-1" value={testBotId} onChange={(e) => setTestBotId(e.target.value)}>
              {activeBots.length === 0 ? <option value="">No bots</option> : null}
              {activeBots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Tool">
            <select className="ui-input h-9 py-1" value={testTool} onChange={(e) => setTestTool(e.target.value)}>
              {botsTools.length === 0 ? <option value="">No tools</option> : null}
              {botsTools.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name} ({t.risk})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Arguments (JSON)" hint='For example {"path":"notes.md"}'>
            <input className="ui-input font-mono text-[12px]" value={testArgs} onChange={(e) => setTestArgs(e.target.value)} />
          </Field>
        </div>
        <div className="mt-3 flex items-center justify-between gap-2">
          <div className="min-w-0 text-[12px]">
            {testResult ? (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className={cn("rounded-full px-2 py-0.5 text-[11px]", testResult.allowed ? "bg-success/15 text-success" : "bg-danger/10 text-danger")}>{testResult.allowed ? "allowed" : "denied"}</span>
                <span className="text-ink-secondary">risk: {testResult.risk}</span>
                <span className="text-ink-secondary">policy: {testResult.action}</span>
                <span className="text-ink-secondary">{testResult.requiresApproval ? "needs approval" : "no approval needed"}</span>
                {testResult.ruleId ? <span className="text-ink-secondary">rule: {testResult.ruleId.slice(0, 8)}</span> : null}
                <span className="w-full text-ink-tertiary">{testResult.reason}</span>
              </span>
            ) : (
              <span className="text-ink-tertiary">No check yet.</span>
            )}
          </div>
          <button type="button" className="ui-button ui-button-primary ui-button-sm shrink-0" onClick={() => void runTest()} disabled={testBusy || !testBotId || !testTool}>
            <Play size={12} /> {testBusy ? "Checking…" : "Check policy"}
          </button>
        </div>
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="me-auto text-[14px] font-medium text-ink">Logs</h2>
          <select className="ui-input h-8 w-[120px] py-1 text-[12px]" value={level} onChange={(e) => setLevel(e.target.value)} aria-label="Log level filter">
            <option value="all">All levels</option>
            <option value="debug">Debug ({logCounts.debug ?? 0})</option>
            <option value="info">Info ({logCounts.info ?? 0})</option>
            <option value="warn">Warn ({logCounts.warn ?? 0})</option>
            <option value="error">Error ({logCounts.error ?? 0})</option>
          </select>
          <input
            className="ui-input h-8 w-[170px] py-1 text-[12px]"
            placeholder="Search logs"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void load();
            }}
            aria-label="Search logs"
          />
          <button type="button" className="ui-button ui-button-sm" onClick={() => void load()} disabled={busy}>
            <RefreshCw size={12} /> Apply
          </button>
        </div>
        <p className="mb-2 text-[12px] text-ink-tertiary">
          Structured JSON logs. Keys, tokens, cookies, authorization headers and secret query values are redacted before they are written. Showing {logs.length} of {logTotal} entries.
        </p>
        {logs.length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">No log entries match this filter. New server activity appears here after Apply.</p>
        ) : (
          <ul className="flex max-h-[320px] flex-col gap-1 overflow-y-auto">
            {logs.map((l, i) => {
              const metaKeys = Object.keys(l.meta ?? {});
              return (
                <li key={`${l.ts}-${i}`} className="rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[11.5px]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cn("rounded px-1.5 py-0.5 text-[10.5px] uppercase", LEVEL_STYLE[l.level] ?? LEVEL_STYLE.info)}>{l.level}</span>
                    <span className="font-mono text-[11px] text-ink-tertiary">{fmtTime(l.ts)}</span>
                    <span className="break-words text-ink">{l.msg}</span>
                  </div>
                  {metaKeys.length > 0 ? (
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-ink-tertiary">{JSON.stringify(l.meta)}</pre>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
