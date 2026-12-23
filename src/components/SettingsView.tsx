import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldAlert,
  Star,
  Trash2,
  Wrench,
} from "lucide-react";
import type { Bot, BotToolsView, DecisionRecord, McpServer, ProviderInfo, ProviderPreset, RoutingSettings, ToolCatalogItem } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { ConfirmDialog, Field } from "./base";
import { ModelPicker, ModelSelect, modelRef, useModels } from "./ModelPicker";
import { CredentialsTab, DiagnosticsTab, StorageTab, UsageTab } from "./SettingsP5Tabs";
import { RemoteAccessTab } from "./WorkspaceView";

type Tab = "providers" | "keys" | "tools" | "mcp" | "routing" | "usage" | "storage" | "diagnostics" | "remote";

const TABS: { id: Tab; label: string }[] = [
  { id: "providers", label: "Providers" },
  { id: "keys", label: "API keys" },
  { id: "tools", label: "Tools" },
  { id: "mcp", label: "MCP servers" },
  { id: "routing", label: "Routing" },
  { id: "usage", label: "Usage & budgets" },
  { id: "storage", label: "Storage & backup" },
  { id: "diagnostics", label: "Diagnostics" },
  { id: "remote", label: "Remote access" },
];

const RISK_STYLE: Record<string, string> = {
  read: "bg-ink/[0.07] text-ink-secondary",
  write: "bg-warning/15 text-warning",
  execute: "bg-warning/15 text-warning",
  network: "bg-accent/15 text-accent",
  destructive: "bg-danger/10 text-danger",
};

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function SettingsView({
  bots,
  refreshKey,
  notify,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("providers");
  return (
    <section className="flex min-h-0 flex-1 flex-col bg-app" aria-label="Settings">
      <header className="shrink-0 border-b border-hairline px-4 py-3 md:px-6">
        <h1 className="text-[19px] font-semibold tracking-[-0.01em] text-ink">Settings</h1>
        <p className="mt-0.5 text-[12px] text-ink-tertiary">
          Providers, API keys, tools, MCP servers, routing, usage caps, backups and diagnostics. API keys stay on the server and are never shown again after save.
        </p>
        <div className="mt-3 flex flex-wrap gap-1" role="tablist" aria-label="Settings sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={cn(
                "h-8 rounded-lg px-3 text-[13px] transition-colors",
                tab === t.id ? "bg-ink text-app" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
              )}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6">
        {tab === "providers" ? <ProvidersTab notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "keys" ? <CredentialsTab notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "tools" ? <ToolsTab bots={bots} notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "mcp" ? <McpTab bots={bots} notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "routing" ? <RoutingTab notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "usage" ? <UsageTab bots={bots} notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "storage" ? <StorageTab notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "diagnostics" ? <DiagnosticsTab bots={bots} notify={notify} refreshKey={refreshKey} /> : null}
        {tab === "remote" ? <RemoteAccessTab notify={notify} /> : null}
      </div>
    </section>
  );
}

// ── Providers ───────────────────────────────────────────────

function healthTone(p: ProviderInfo): string {
  if (!p.health) return "bg-ink/[0.07] text-ink-secondary";
  if (p.health.status === "healthy") return "bg-success/15 text-success";
  if (p.health.status === "rate_limited") return "bg-warning/15 text-warning";
  return "bg-danger/10 text-danger";
}

function ProvidersTab({ notify, refreshKey }: { notify: (m: string) => void; refreshKey: number }) {
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [presetId, setPresetId] = useState("openai");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [keyRequired, setKeyRequired] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editBaseUrl, setEditBaseUrl] = useState("");
  const [editKey, setEditKey] = useState("");
  const [editKeyRequired, setEditKeyRequired] = useState(true);
  const [removeKey, setRemoveKey] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProviderInfo | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const { models, defaultModel, reload: reloadModels } = useModels(true);

  const load = useCallback(async () => {
    try {
      const res = await api.listProviders();
      setProviders(res.providers);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load providers."));
    }
  }, []);

  useEffect(() => {
    void load();
    api
      .providerPresets()
      .then((res) => {
        setPresets(res.presets);
        const first = res.presets[0];
        if (first) {
          setPresetId(first.id);
          setBaseUrl(first.baseUrl);
          setKeyRequired(first.keyRequired);
          setName("");
        }
      })
      .catch(() => undefined);
  }, [load, refreshKey]);

  function applyPreset(id: string) {
    setPresetId(id);
    const p = presets.find((x) => x.id === id);
    if (p) {
      setBaseUrl(p.baseUrl);
      setKeyRequired(p.keyRequired);
    }
  }

  async function addProvider() {
    setSaving(true);
    setError(null);
    try {
      await api.createProvider({
        presetId,
        name: name.trim() || undefined,
        baseUrl: baseUrl.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
        keyRequired,
      });
      setApiKey("");
      setName("");
      notify("Provider added. Refresh its models to fill the catalog.");
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not add the provider."));
    } finally {
      setSaving(false);
    }
  }

  function startEdit(p: ProviderInfo) {
    setEditingId(p.id);
    setEditName(p.name);
    setEditBaseUrl(p.baseUrl);
    setEditKey("");
    setEditKeyRequired(p.keyRequired);
    setRemoveKey(false);
  }

  async function saveEdit(p: ProviderInfo) {
    setBusyId(p.id);
    setError(null);
    try {
      await api.updateProvider(p.id, {
        name: editName.trim(),
        baseUrl: editBaseUrl.trim(),
        keyRequired: editKeyRequired,
        ...(editKey.trim() ? { apiKey: editKey.trim() } : {}),
        ...(removeKey ? { clearKey: true } : {}),
      } as any);
      setEditingId(null);
      notify("Provider saved");
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not save the provider."));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleEnabled(p: ProviderInfo) {
    setBusyId(p.id);
    setError(null);
    try {
      await api.updateProvider(p.id, { enabled: !p.enabled });
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not update the provider."));
    } finally {
      setBusyId(null);
    }
  }

  async function validate(p: ProviderInfo) {
    setBusyId(p.id);
    setError(null);
    try {
      const res = await api.validateProvider(p.id);
      notify(`${p.name}: ${res.health?.status ?? "checked"}${res.health?.message ? ` — ${res.health.message}` : ""}`);
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not validate the provider."));
    } finally {
      setBusyId(null);
    }
  }

  async function refreshModels(p: ProviderInfo) {
    setBusyId(p.id);
    setError(null);
    try {
      const res = await api.refreshProviderModels(p.id);
      notify(`${res.models.length} models loaded for ${p.name}`);
      reloadModels();
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not refresh the model list."));
    } finally {
      setBusyId(null);
    }
  }

  async function makeDefault(m: { providerId: string; modelId: string; displayName: string }) {
    try {
      await api.setDefaultModel(modelRef(m));
      notify(`${m.displayName} is the new default model`);
      reloadModels();
    } catch (err) {
      notify(errMsg(err, "Could not set the default model."));
    }
  }

  async function confirmDelete() {
    const p = deleteTarget;
    setDeleteTarget(null);
    if (!p) return;
    try {
      await api.deleteProvider(p.id);
      notify(`Provider ${p.name} removed`);
      await load();
      reloadModels();
    } catch (err) {
      setError(errMsg(err, "Could not remove the provider."));
    }
  }

  const preset = presets.find((x) => x.id === presetId);

  return (
    <div className="flex flex-col gap-5">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
          <Plus size={15} /> Add a provider
        </h2>
        <p className="mb-3 text-[12px] text-ink-tertiary">
          Keys are encrypted on the server with the credential vault. After save the key is write-only.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Provider type">
            <select className="ui-input h-9 py-1" value={presetId} onChange={(e) => applyPreset(e.target.value)}>
              {presets.length === 0 ? <option value={presetId}>OpenAI-compatible</option> : null}
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Display name" hint={preset?.description}>
            <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} placeholder={preset?.name ?? "My provider"} maxLength={60} />
          </Field>
          <Field label="Base URL" hint="Localhost and your own servers are allowed. Link-local and metadata addresses are blocked.">
            <input className="ui-input font-mono text-[12px]" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.openai.com/v1" />
          </Field>
          <Field label="API key (write-only)">
            <input className="ui-input font-mono text-[12px]" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={keyRequired ? "sk-…" : "Not needed for this provider"} />
          </Field>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
            <input type="checkbox" checked={keyRequired} onChange={(e) => setKeyRequired(e.target.checked)} /> Key is required
          </label>
          <button type="button" className="ui-button ui-button-primary" onClick={() => void addProvider()} disabled={saving || !baseUrl.trim()}>
            {saving ? "Adding…" : "Add provider"}
          </button>
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between">
          <h2 className="text-[14px] font-medium text-ink">Configured providers ({providers.length})</h2>
          <span className="text-[12px] text-ink-tertiary">
            Default model: {defaultModel ? <span className="font-mono">{defaultModel}</span> : "not set"}
          </span>
        </div>
        {providers.length === 0 ? (
          <p className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">No providers yet. Add one above.</p>
        ) : null}
        {providers.map((p) => {
          const pModels = models.filter((m) => m.providerId === p.id);
          const editing = editingId === p.id;
          const busy = busyId === p.id;
          return (
            <article key={p.id} className="rounded-2xl border border-hairline bg-card p-4">
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-[14px] font-medium text-ink">{p.name}</h3>
                    <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{p.kind}</span>
                    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]", healthTone(p))}>
                      {p.health?.status === "healthy" ? <CheckCircle2 size={11} /> : p.health ? <AlertCircle size={11} /> : null}
                      {p.health ? p.health.status : "not checked"}
                    </span>
                    {!p.enabled ? <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">Disabled</span> : null}
                    {p.slug === "bootstrap" ? <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">From environment</span> : null}
                  </div>
                  <p className="mt-1 break-all text-[12px] text-ink-tertiary">
                    <span className="font-mono">{p.baseUrl}</span> · {p.modelCount} models
                    {p.health?.message ? ` · ${p.health.message}` : ""}
                  </p>
                  <p className="mt-1 flex items-center gap-1.5 text-[12px] text-ink-secondary">
                    <KeyRound size={12} /> {p.hasKey ? `API key configured${p.keyHint ? ` (${p.keyHint})` : ""}` : p.keyRequired ? "No API key set" : "Key not needed"}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <label className="me-1 flex items-center gap-1.5 text-[12px] text-ink-secondary">
                    <input type="checkbox" checked={p.enabled} disabled={busy} onChange={() => void toggleEnabled(p)} /> Enabled
                  </label>
                  <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => void validate(p)}>
                    {busy ? "Working…" : "Validate"}
                  </button>
                  <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => void refreshModels(p)}>
                    <RefreshCw size={12} /> Refresh models
                  </button>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => (editing ? setEditingId(null) : startEdit(p))}>
                    {editing ? "Close" : "Edit"}
                  </button>
                  <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => setDeleteTarget(p)}>
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              {editing ? (
                <div className="mt-3 grid grid-cols-1 gap-3 rounded-xl border border-hairline bg-app p-3 sm:grid-cols-2">
                  <Field label="Display name">
                    <input className="ui-input" value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={60} />
                  </Field>
                  <Field label="Base URL">
                    <input className="ui-input font-mono text-[12px]" value={editBaseUrl} onChange={(e) => setEditBaseUrl(e.target.value)} />
                  </Field>
                  <Field label="New API key" hint={p.hasKey ? `Current key is saved${p.keyHint ? ` (${p.keyHint})` : ""}. Leave empty to keep it.` : "No key is saved."}>
                    <input className="ui-input font-mono text-[12px]" type="password" autoComplete="off" value={editKey} onChange={(e) => setEditKey(e.target.value)} placeholder="Leave empty to keep" />
                  </Field>
                  <div className="flex flex-col gap-2">
                    <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                      <input type="checkbox" checked={editKeyRequired} onChange={(e) => setEditKeyRequired(e.target.checked)} /> Key is required
                    </label>
                    {p.hasKey ? (
                      <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                        <input type="checkbox" checked={removeKey} onChange={(e) => setRemoveKey(e.target.checked)} /> Remove saved key
                      </label>
                    ) : null}
                    <div className="mt-1 flex gap-2">
                      <button type="button" className="ui-button ui-button-primary ui-button-sm" disabled={busy || !editName.trim() || !editBaseUrl.trim()} onClick={() => void saveEdit(p)}>
                        {busy ? "Saving…" : "Save provider"}
                      </button>
                      <button type="button" className="ui-button ui-button-sm" onClick={() => setEditingId(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="mt-3 border-t border-hairline pt-2">
                <button type="button" className="text-[12px] text-ink-secondary hover:text-ink" onClick={() => setExpanded((cur) => (cur === p.id ? null : p.id))} aria-expanded={expanded === p.id}>
                  {expanded === p.id ? "Hide" : "Show"} models ({pModels.length})
                </button>
                {expanded === p.id ? (
                  pModels.length === 0 ? (
                    <p className="mt-2 text-[12px] text-ink-tertiary">No models yet. Click Refresh models.</p>
                  ) : (
                    <ul className="mt-2 flex flex-col gap-1">
                      {pModels.map((m) => (
                        <li key={m.id} className="flex items-center gap-2 rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-ink">{m.displayName}</span>
                            <span className="block truncate font-mono text-[11px] text-ink-tertiary">{m.modelId}</span>
                            {!m.available ? <span className="block text-[11px] text-danger">{m.unavailableReason}</span> : null}
                          </span>
                          {m.isDefault ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">
                              <Star size={10} /> Default
                            </span>
                          ) : m.available ? (
                            <button type="button" className="ui-button ui-button-sm" onClick={() => void makeDefault(m)}>
                              Set default
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )
                ) : null}
              </div>
            </article>
          );
        })}
        <p className="text-[12px] text-ink-tertiary">
          Model catalog: use the default model selector below to pick the workspace model. Unavailable models show the reason in the picker.
        </p>
        <div className="rounded-2xl border border-hairline bg-card p-4">
          <h3 className="mb-2 text-[13px] font-medium text-ink">Workspace default model</h3>
          <ModelPicker value={defaultModel} onChange={(ref) => ref && void makeDefault(models.find((m) => modelRef(m) === ref) ?? { providerId: "", modelId: ref, displayName: ref })} />
        </div>
      </section>

      {deleteTarget ? (
        <ConfirmDialog
          title={`Remove ${deleteTarget.name}?`}
          message="This removes the provider, its stored API key and its cached model list. Threads and bots keep their settings, but models from this provider become unavailable."
          confirmLabel="Remove provider"
          danger
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  );
}

// ── Tools ───────────────────────────────────────────────────

function ToolsTab({ bots, notify, refreshKey }: { bots: Bot[]; notify: (m: string) => void; refreshKey: number }) {
  const activeBots = bots.filter((b) => !b.deletedAt);
  const [botId, setBotId] = useState<string>(activeBots[0]?.id ?? "");
  const [view, setView] = useState<BotToolsView | null>(null);
  const [catalog, setCatalog] = useState<ToolCatalogItem[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string; description: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!botId && activeBots[0]) setBotId(activeBots[0].id);
    if (botId && !activeBots.some((b) => b.id === botId) && activeBots[0]) setBotId(activeBots[0].id);
  }, [activeBots, botId]);

  useEffect(() => {
    api
      .getToolCatalog()
      .then((res) => {
        setCatalog(res.tools);
        setGroups(res.groups);
      })
      .catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    if (!botId) return;
    try {
      const res = await api.getBotTools(botId);
      setView(res);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load tool permissions."));
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function toggleTool(toolName: string, allowed: boolean) {
    if (!botId) return;
    setBusy(toolName);
    setError(null);
    try {
      const res = await api.setBotTool(botId, toolName, allowed);
      setView(res);
    } catch (err) {
      setError(errMsg(err, "Could not change the tool permission."));
    } finally {
      setBusy(null);
    }
  }

  async function toggleBridge(enabled: boolean) {
    if (!botId) return;
    setBusy("__bridge");
    setError(null);
    try {
      const res = await api.saveBotTools(botId, { bridgeEnabled: enabled });
      setView(res);
      notify(enabled ? "Tool catalog bridge enabled" : "Tool catalog bridge disabled");
    } catch (err) {
      setError(errMsg(err, "Could not change the bridge setting."));
    } finally {
      setBusy(null);
    }
  }

  const descFor = (name: string) => catalog.find((c) => c.name === name)?.description ?? "";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Bot">
          <select className="ui-input h-9 min-w-[200px] py-1" value={botId} onChange={(e) => setBotId(e.target.value)}>
            {activeBots.length === 0 ? <option value="">No bots</option> : null}
            {activeBots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </Field>
        <p className="mb-2 max-w-[520px] text-[12px] text-ink-tertiary">
          Enabled tools are sent to the model for this bot. Write, execute, network and destructive tools still need an Ask approval card before they run.
        </p>
      </div>
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {!botId ? <p className="text-[13px] text-ink-tertiary">Create a bot first.</p> : null}
      {view ? (
        <>
          <section className="rounded-2xl border border-hairline bg-card p-4">
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={view.bridgeEnabled}
                disabled={busy === "__bridge"}
                onChange={(e) => void toggleBridge(e.target.checked)}
              />
              <span>
                <span className="block text-[13px] font-medium text-ink">Tool catalog bridge</span>
                <span className="block text-[12px] text-ink-tertiary">
                  When on, the model sees only two tools: search_tools and execute_tool. It searches the enabled catalog, then asks to run a tool by
                  name. The broker still checks the inner tool permission and risk, so approvals still apply. This keeps prompts small when many MCP tools
                  exist.
                </span>
              </span>
            </label>
          </section>

          {groups.map((g) => {
            const tools = view.tools.filter((t) => t.group === g.id);
            if (tools.length === 0) return null;
            return (
              <section key={g.id} className="rounded-2xl border border-hairline bg-card p-4">
                <h3 className="text-[13px] font-medium text-ink">{g.name}</h3>
                <p className="mb-2 text-[12px] text-ink-tertiary">{g.description}</p>
                <ul className="flex flex-col gap-1.5">
                  {tools.map((t) => {
                    const isBridgeTool = t.name === "search_tools" || t.name === "execute_tool";
                    return (
                      <li key={t.name} className="flex items-start gap-3 rounded-xl border border-hairline bg-app px-3 py-2">
                        <label className="flex flex-1 items-start gap-2.5">
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={isBridgeTool ? view.bridgeEnabled : Boolean(t.allowed)}
                            disabled={isBridgeTool || busy === t.name}
                            onChange={(e) => void toggleTool(t.name, e.target.checked)}
                            aria-label={`Enable ${t.name}`}
                          />
                          <span className="min-w-0">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-[12px] text-ink">{t.name}</span>
                              <span className={cn("rounded-full px-1.5 py-0.5 text-[10px] uppercase", RISK_STYLE[t.risk] ?? RISK_STYLE.read)}>{t.risk}</span>
                              {t.source === "mcp" ? <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] text-accent">MCP {t.serverName}</span> : null}
                              {isBridgeTool ? <span className="text-[11px] text-ink-tertiary">controlled by the bridge switch</span> : null}
                            </span>
                            <span className="block text-[12px] text-ink-tertiary">{t.description || descFor(t.name)}</span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </>
      ) : botId ? (
        <p className="text-[13px] text-ink-tertiary">Loading tools…</p>
      ) : null}
    </div>
  );
}

// ── MCP ─────────────────────────────────────────────────────

interface McpDraft {
  id: string | null;
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  env: string;
  url: string;
  headers: string;
  hasEnv: boolean;
  hasHeaders: boolean;
}

function emptyMcpDraft(): McpDraft {
  return { id: null, name: "", transport: "stdio", command: "", args: "", env: "", url: "", headers: "", hasEnv: false, hasHeaders: false };
}

function parseKeyValues(text: string, sep: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const idx = t.indexOf(sep);
    if (idx <= 0) continue;
    out[t.slice(0, idx).trim()] = t.slice(idx + 1).trim();
  }
  return out;
}

const MCP_STATUS_STYLE: Record<string, string> = {
  healthy: "bg-success/15 text-success",
  stopped: "bg-ink/[0.07] text-ink-secondary",
  starting: "bg-accent/15 text-accent",
  auth_needed: "bg-warning/15 text-warning",
  failing: "bg-danger/10 text-danger",
};

function McpTab({ bots, notify, refreshKey }: { bots: Bot[]; notify: (m: string) => void; refreshKey: number }) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [draft, setDraft] = useState<McpDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpServer | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.listMcpServers();
      setServers(res.servers);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load MCP servers."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  function startEdit(s: McpServer) {
    setDraft({
      id: s.id,
      name: s.name,
      transport: s.transport,
      command: s.command,
      args: s.args.join("\n"),
      env: "",
      url: s.url,
      headers: "",
      hasEnv: s.hasEnv,
      hasHeaders: s.hasHeaders,
    });
  }

  async function saveDraft() {
    if (!draft) return;
    setBusy(draft.id ?? "__new");
    setError(null);
    try {
      const args = draft.args.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      if (draft.id) {
        const patch: Record<string, unknown> = {
          name: draft.name.trim(),
          transport: draft.transport,
          command: draft.command.trim(),
          args,
          url: draft.url.trim(),
        };
        const env = parseKeyValues(draft.env, "=");
        if (Object.keys(env).length > 0) patch.env = env;
        const headers = parseKeyValues(draft.headers, ":");
        if (Object.keys(headers).length > 0) patch.headers = headers;
        await api.updateMcpServer(draft.id, patch as any);
        notify("MCP server saved");
      } else {
        const env = parseKeyValues(draft.env, "=");
        const headers = parseKeyValues(draft.headers, ":");
        await api.createMcpServer({
          name: draft.name.trim(),
          transport: draft.transport,
          ...(draft.transport === "stdio" ? { command: draft.command.trim(), args } : { url: draft.url.trim() }),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        });
        notify("MCP server added");
      }
      setDraft(null);
      await load();
    } catch (err) {
      setError(errMsg(err, draft.id ? "Could not save the MCP server." : "Could not add the MCP server."));
    } finally {
      setBusy(null);
    }
  }

  async function action(s: McpServer, kind: "test" | "restart") {
    setBusy(`${kind}:${s.id}`);
    setError(null);
    try {
      const res = kind === "test" ? await api.testMcpServer(s.id) : await api.restartMcpServer(s.id);
      notify(`${s.name}: ${res.server.status}${res.server.lastError ? ` — ${res.server.lastError}` : ` · ${res.server.tools.length} tools`}`);
      await load();
    } catch (err) {
      setError(errMsg(err, "The MCP server action failed."));
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function toggleEnabled(s: McpServer) {
    setBusy(`enabled:${s.id}`);
    try {
      await api.updateMcpServer(s.id, { enabled: !s.enabled });
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not update the MCP server."));
    } finally {
      setBusy(null);
    }
  }

  async function confirmDelete() {
    const s = deleteTarget;
    setDeleteTarget(null);
    if (!s) return;
    try {
      await api.deleteMcpServer(s.id);
      notify(`MCP server ${s.name} removed`);
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not remove the MCP server."));
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <p className="max-w-[620px] text-[12px] text-ink-tertiary">
          MCP tools are exposed as tools with an mcp_ prefix. Every bot starts with MCP tools off. Each MCP call needs approval because it uses the
          network or an external process. Environment variables and headers are encrypted in the vault and are never shown again.
        </p>
        <button type="button" className="ui-button ui-button-primary shrink-0" onClick={() => setDraft(emptyMcpDraft())}>
          <Plus size={14} /> Add server
        </button>
      </div>
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      {draft ? (
        <section className="rounded-2xl border border-accent-border bg-card p-4">
          <h2 className="mb-3 flex items-center gap-1.5 text-[14px] font-medium text-ink">
            <Server size={15} /> {draft.id ? "Edit MCP server" : "New MCP server"}
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Name">
              <input className="ui-input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="filesystem" maxLength={60} />
            </Field>
            <Field label="Transport">
              <select className="ui-input h-9 py-1" value={draft.transport} onChange={(e) => setDraft({ ...draft, transport: e.target.value as "stdio" | "http" })}>
                <option value="stdio">stdio (local process)</option>
                <option value="http">HTTP (remote server)</option>
              </select>
            </Field>
            {draft.transport === "stdio" ? (
              <>
                <Field label="Command" hint="Program to start, for example npx or node.">
                  <input className="ui-input font-mono text-[12px]" value={draft.command} onChange={(e) => setDraft({ ...draft, command: e.target.value })} placeholder="npx" />
                </Field>
                <Field label="Arguments" hint="One argument per line.">
                  <textarea className="ui-input min-h-[70px] resize-y font-mono text-[12px]" value={draft.args} onChange={(e) => setDraft({ ...draft, args: e.target.value })} placeholder={"-y\n@modelcontextprotocol/server-filesystem\nC:\\work"} />
                </Field>
              </>
            ) : (
              <Field label="Server URL" hint="Localhost and your own servers are allowed. Link-local and metadata addresses are blocked.">
                <input className="ui-input font-mono text-[12px]" value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} placeholder="https://mcp.example.com/mcp" />
              </Field>
            )}
            <Field label="Environment variables (write-only)" hint={draft.hasEnv ? "Saved values exist. Enter new KEY=value lines only if you want to replace them." : "Lines of KEY=value. Encrypted at rest."}>
              <textarea className="ui-input min-h-[70px] resize-y font-mono text-[12px]" value={draft.env} onChange={(e) => setDraft({ ...draft, env: e.target.value })} placeholder={draft.hasEnv ? "Saved — leave empty to keep" : "API_TOKEN=…"} autoComplete="off" />
            </Field>
            <Field label="HTTP headers (write-only)" hint={draft.hasHeaders ? "Saved headers exist. Enter new Key: value lines only to replace them." : "Lines of Key: value. Encrypted at rest."}>
              <textarea className="ui-input min-h-[70px] resize-y font-mono text-[12px]" value={draft.headers} onChange={(e) => setDraft({ ...draft, headers: e.target.value })} placeholder={draft.hasHeaders ? "Saved — leave empty to keep" : "Authorization: Bearer …"} autoComplete="off" />
            </Field>
          </div>
          <div className="mt-3 flex gap-2">
            <button type="button" className="ui-button ui-button-primary" disabled={busy !== null || !draft.name.trim() || (draft.transport === "stdio" ? !draft.command.trim() : !draft.url.trim())} onClick={() => void saveDraft()}>
              {busy === (draft.id ?? "__new") ? "Saving…" : draft.id ? "Save server" : "Add server"}
            </button>
            <button type="button" className="ui-button" onClick={() => setDraft(null)}>
              Cancel
            </button>
          </div>
        </section>
      ) : null}

      {servers.length === 0 && !draft ? (
        <p className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">No MCP servers yet.</p>
      ) : null}

      {servers.map((s) => (
        <article key={s.id} className="rounded-2xl border border-hairline bg-card p-4">
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="truncate text-[14px] font-medium text-ink">{s.name}</h3>
                <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">{s.transport}</span>
                <span className={cn("rounded-full px-2 py-0.5 text-[11px]", MCP_STATUS_STYLE[s.status] ?? MCP_STATUS_STYLE.stopped)}>{s.status.replace("_", " ")}</span>
                {!s.enabled ? <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">Disabled</span> : null}
                {s.hasEnv ? <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">env saved</span> : null}
                {s.hasHeaders ? <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[11px] text-ink-secondary">headers saved</span> : null}
              </div>
              <p className="mt-1 break-all font-mono text-[12px] text-ink-tertiary">
                {s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url}
              </p>
              {s.lastError ? (
                <p className="mt-1 flex items-start gap-1.5 text-[12px] text-danger">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" /> {s.lastError}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <label className="me-1 flex items-center gap-1.5 text-[12px] text-ink-secondary">
                <input type="checkbox" checked={s.enabled} disabled={busy !== null} onChange={() => void toggleEnabled(s)} /> Enabled
              </label>
              <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void action(s, "test")}>
                {busy === `test:${s.id}` ? "Testing…" : "Test"}
              </button>
              <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void action(s, "restart")}>
                Restart
              </button>
              <button type="button" className="ui-button ui-button-sm" onClick={() => startEdit(s)}>
                Edit
              </button>
              <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => setDeleteTarget(s)} aria-label={`Delete ${s.name}`}>
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          <div className="mt-3 border-t border-hairline pt-3">
            <h4 className="mb-1.5 text-[12px] font-medium text-ink-secondary">Discovered tools ({s.tools.length})</h4>
            {s.tools.length === 0 ? (
              <p className="text-[12px] text-ink-tertiary">No tools yet. Click Test to connect and list tools.</p>
            ) : (
              <ul className="mb-3 flex flex-col gap-1">
                {s.tools.map((t) => (
                  <li key={t.id} className="rounded-lg border border-hairline bg-app px-2.5 py-1.5 text-[12px]">
                    <span className="font-mono text-ink">{t.name}</span>
                    <span className="ms-2 text-ink-tertiary">{t.description}</span>
                  </li>
                ))}
              </ul>
            )}
            {s.tools.length > 0 && s.enabled ? <McpToolPerms server={s} bots={bots} notify={notify} refreshKey={refreshKey} /> : null}
          </div>
        </article>
      ))}

      {deleteTarget ? (
        <ConfirmDialog
          title={`Remove MCP server ${deleteTarget.name}?`}
          message="This removes the server, its stored secrets and its discovered tools. Bot permissions for its tools are ignored."
          confirmLabel="Remove server"
          danger
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  );
}

function McpToolPerms({ server, bots, notify, refreshKey }: { server: McpServer; bots: Bot[]; notify: (m: string) => void; refreshKey: number }) {
  const activeBots = bots.filter((b) => !b.deletedAt);
  const [botId, setBotId] = useState(activeBots[0]?.id ?? "");
  const [view, setView] = useState<BotToolsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!botId) return;
    try {
      setView(await api.getBotTools(botId));
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load bot tool permissions."));
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey, server.id]);

  async function toggle(key: string, allowed: boolean) {
    if (!botId) return;
    setBusy(key);
    try {
      setView(await api.setBotTool(botId, key, allowed));
      notify(`${key} ${allowed ? "enabled" : "disabled"}`);
    } catch (err) {
      setError(errMsg(err, "Could not change the MCP tool permission."));
    } finally {
      setBusy(null);
    }
  }

  const tools = view?.tools.filter((t) => t.source === "mcp" && t.serverId === server.id) ?? [];

  return (
    <div className="rounded-xl border border-hairline bg-app p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-[12px] font-medium text-ink-secondary">Allow MCP tools for bot</span>
        <select className="ui-input h-8 w-[170px] py-1 text-[12px]" value={botId} onChange={(e) => setBotId(e.target.value)} aria-label="Bot for MCP tools">
          {activeBots.length === 0 ? <option value="">No bots</option> : null}
          {activeBots.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </div>
      {error ? <p className="mb-2 text-[12px] text-danger">{error}</p> : null}
      {tools.length === 0 ? (
        <p className="text-[12px] text-ink-tertiary">No MCP tools available. Enable the server and run Test first.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {tools.map((t) => (
            <li key={t.name}>
              <label className="flex items-start gap-2 text-[12px]">
                <input type="checkbox" className="mt-0.5" checked={Boolean(t.allowed)} disabled={busy === t.name || !botId} onChange={(e) => void toggle(t.name, e.target.checked)} />
                <span>
                  <span className="font-mono text-ink">{t.name}</span>
                  <span className="block text-[11px] text-ink-tertiary">{t.description}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Routing ─────────────────────────────────────────────────

function RoutingTab({ notify, refreshKey }: { notify: (m: string) => void; refreshKey: number }) {
  const [settings, setSettings] = useState<RoutingSettings | null>(null);
  const [decisionModel, setDecisionModel] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<DecisionRecord[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [rooms, setRooms] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [rs, ds] = await Promise.all([api.getRoutingSettings(), api.listDecisions(60)]);
      setSettings(rs.settings);
      setDecisionModel(rs.settings.decisionModel);
      setDecisions(ds.decisions);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load routing settings."));
    }
  }, []);

  useEffect(() => {
    void load();
    api
      .listBots({ hidden: true, archived: true, deleted: true })
      .then((res) => setBots(res.bots))
      .catch(() => undefined);
    api
      .listRooms()
      .then((res) => setRooms(res.rooms.map((r) => ({ id: r.id, name: r.name }))))
      .catch(() => undefined);
  }, [load, refreshKey]);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveRoutingSettings({ decisionModel });
      setSettings(res.settings);
      notify("Routing settings saved");
    } catch (err) {
      setError(errMsg(err, "Could not save routing settings."));
    } finally {
      setSaving(false);
    }
  }

  const dirty = settings !== null && (settings.decisionModel ?? null) !== (decisionModel ?? null);
  const botName = (id: string | null) => (id ? bots.find((b) => b.id === id)?.name ?? id.slice(0, 8) : "—");

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <section className="rounded-2xl border border-hairline bg-card p-4">
        <h2 className="mb-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
          <ShieldAlert size={15} /> Decision model
        </h2>
        <p className="mb-3 max-w-[640px] text-[12px] text-ink-tertiary">
          The decision model picks which bot should answer a room message. It returns a bot, a confidence score and a reason, and every decision is
          logged below. If the model fails, is unset, or the reply is not valid JSON, OpenCrew falls back to keyword rules and logs the fallback.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[260px] flex-1">
            <Field label="Model for routing decisions">
              <ModelSelect value={decisionModel} onChange={setDecisionModel} emptyLabel="Rules only (no decision model)" requireTools={false} />
            </Field>
          </div>
          <button type="button" className="ui-button ui-button-primary mb-5" disabled={!dirty || saving || !settings} onClick={() => void save()}>
            <Save size={14} /> {saving ? "Saving…" : "Save routing"}
          </button>
        </div>
      </section>

      <section className="rounded-2xl border border-hairline bg-card p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-[14px] font-medium text-ink">Decision log ({decisions.length})</h2>
          <button type="button" className="ui-button ui-button-sm" onClick={() => void load()}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
        {decisions.length === 0 ? (
          <p className="text-[12px] text-ink-tertiary">No routing decisions yet. Send a message in a room to see decisions here.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-start text-[12px]">
              <thead>
                <tr className="border-b border-hairline text-[11px] uppercase tracking-wide text-ink-tertiary">
                  <th className="py-1.5 pe-3 text-start font-medium">Time</th>
                  <th className="py-1.5 pe-3 text-start font-medium">Place</th>
                  <th className="py-1.5 pe-3 text-start font-medium">Input</th>
                  <th className="py-1.5 pe-3 text-start font-medium">Chosen bot</th>
                  <th className="py-1.5 pe-3 text-start font-medium">Conf.</th>
                  <th className="py-1.5 pe-3 text-start font-medium">Source</th>
                  <th className="py-1.5 text-start font-medium">Reason</th>
                </tr>
              </thead>
              <tbody>
                {decisions.map((d) => (
                  <tr key={d.id} className="border-b border-hairline/60 align-top last:border-b-0">
                    <td className="whitespace-nowrap py-1.5 pe-3 tabular-nums text-ink-tertiary">{new Date(d.createdAt).toLocaleString()}</td>
                    <td className="whitespace-nowrap py-1.5 pe-3 text-ink-secondary">
                      {d.roomId ? rooms.find((r) => r.id === d.roomId)?.name ?? "Room" : d.threadId ? "Thread" : d.kind}
                    </td>
                    <td className="max-w-[220px] py-1.5 pe-3 text-ink-secondary">
                      <span className="line-clamp-2" title={d.inputSummary}>{d.inputSummary || "—"}</span>
                    </td>
                    <td className="whitespace-nowrap py-1.5 pe-3 text-ink">{botName(d.chosenBotId)}</td>
                    <td className="whitespace-nowrap py-1.5 pe-3 tabular-nums text-ink-secondary">{d.confidence != null ? `${Math.round(d.confidence * 100)}%` : "—"}</td>
                    <td className="whitespace-nowrap py-1.5 pe-3">
                      <span className={cn("rounded-full px-1.5 py-0.5 text-[10px]", d.source === "model" ? "bg-success/15 text-success" : d.source === "rules" ? "bg-ink/[0.07] text-ink-secondary" : "bg-warning/15 text-warning")}>{d.source}</span>
                      {d.model ? <span className="block max-w-[160px] truncate font-mono text-[10px] text-ink-tertiary" title={d.model}>{d.model}</span> : null}
                    </td>
                    <td className="max-w-[260px] py-1.5 text-ink-secondary">
                      <span className="line-clamp-2" title={d.reason}>{d.reason}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
