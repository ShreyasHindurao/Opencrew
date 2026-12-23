import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Globe, Lock, Monitor, Play, Plus, RefreshCw, Rocket, RotateCcw, Settings2, Square, Trash2, Unlock } from "lucide-react";
import type {
  Bot,
  BrowserProfile,
  EnvironmentCostSummary,
  EnvironmentDetail,
  EnvironmentInfo,
  EnvironmentProviderStatus,
  EnvironmentQuota,
  EnvironmentSettingsView,
  ProvisioningPlanInput,
  ProvisioningPreview,
  ProvisioningRun,
  VpsHost,
} from "../../shared/types";
import { api, ApiError } from "@/lib/api";

type Tab = "computers" | "browsers" | "provision" | "settings";

const KIND_LABEL: Record<string, string> = {
  local: "Local computer",
  container: "VM desktop (Docker/Podman)",
  cloud: "Hosted cloud computer",
  vps: "Own VPS computer",
};

const EMPTY_SETTINGS: EnvironmentSettingsView = {
  localEnabled: false,
  allowLocalUrls: false,
  dockerBin: "",
  containerImage: "",
  cloudProvider: "hetzner",
  cloudTokenConfigured: false,
  hostedBrowserTokenConfigured: false,
  hostedBrowserUrl: "",
  browserExecutable: "",
};

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function statusColor(status: string): string {
  if (status === "running") return "bg-emerald-500";
  if (status === "error") return "bg-danger";
  if (status === "creating" || status === "starting" || status === "resetting") return "bg-amber-500";
  return "bg-ink/30";
}

export function EnvironmentsView({
  bots,
  refreshKey,
  notify,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("computers");
  const [settings, setSettings] = useState<EnvironmentSettingsView>(EMPTY_SETTINGS);
  const [providers, setProviders] = useState<EnvironmentProviderStatus[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentInfo[]>([]);
  const [browserInfo, setBrowserInfo] = useState<{ executable: string | null; hostedConfigured: boolean; hostedUrl: string }>({ executable: null, hostedConfigured: false, hostedUrl: "" });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const activeBots = bots.filter((b) => !b.deletedAt && !b.archived);

  // Computers tab state
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EnvironmentDetail | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState({
    name: "",
    kind: "container",
    botId: "",
    image: "",
    memoryMb: "2048",
    cpus: "1",
    serverType: "cx22",
    location: "helsinki",
    vpsHostId: "",
    idleStopMinutes: "30",
    ttlHours: "",
  });
  const [snapshotLabel, setSnapshotLabel] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [previewActive, setPreviewActive] = useState(false);
  const [screenshot, setScreenshot] = useState<{ dataUrl: string; width: number | null; height: number | null; capturedAt: number } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [typedText, setTypedText] = useState("");
  const [locked, setLocked] = useState(false);

  // Browsers tab state
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [profileForm, setProfileForm] = useState({ botId: "", name: "", mode: "builtin" });
  const [browserUrl, setBrowserUrl] = useState("");
  const [browserOutput, setBrowserOutput] = useState<{ profileId: string; text: string } | null>(null);
  const [browserShot, setBrowserShot] = useState<{ profileId: string; dataUrl: string } | null>(null);

  // Provision tab state
  const [planForm, setPlanForm] = useState({
    name: "",
    role: "",
    description: "",
    kind: "none",
    image: "",
    memoryMb: "2048",
    cpus: "1",
    serverType: "cx22",
    location: "helsinki",
    vpsHostId: "",
    browser: false,
    browserMode: "builtin",
    budgetUsd: "",
    idleStopMinutes: "30",
    ttlHours: "",
    approvePaid: false,
  });
  const [preview, setPreview] = useState<ProvisioningPreview | null>(null);
  const [runs, setRuns] = useState<ProvisioningRun[]>([]);
  const [lastRun, setLastRun] = useState<ProvisioningRun | null>(null);

  // Quotas / costs / vps / settings tab state
  const [quotas, setQuotas] = useState<EnvironmentQuota[]>([]);
  const [workspaceQuota, setWorkspaceQuota] = useState<EnvironmentQuota | null>(null);
  const [quotaForm, setQuotaForm] = useState({ maxEnvironments: "10", maxBrowserSessions: "2", monthlyBudgetUsd: "", idleStopMinutes: "30", ttlHours: "" });
  const [costs, setCosts] = useState<EnvironmentCostSummary | null>(null);
  const [hosts, setHosts] = useState<VpsHost[]>([]);
  const [hostForm, setHostForm] = useState({ name: "", host: "", port: "22", sshUser: "root", privateKey: "", hostKeyFingerprint: "" });
  const [settingsForm, setSettingsForm] = useState({
    localEnabled: false,
    allowLocalUrls: false,
    dockerBin: "",
    containerImage: "",
    browserExecutable: "",
    hostedBrowserUrl: "",
    cloudToken: "",
    clearCloudToken: false,
    hostedBrowserToken: "",
    clearHostedBrowserToken: false,
  });

  const loadAll = useCallback(async () => {
    try {
      const [envRes, profRes, runRes, quotaRes, costRes, hostRes] = await Promise.all([
        api.listEnvironments(),
        api.listBrowserProfiles(),
        api.listProvisioningRuns(),
        api.getEnvironmentQuotas(),
        api.getEnvironmentCosts(),
        api.listVpsHosts(),
      ]);
      setEnvironments(envRes.environments);
      setSelectedId((cur) => cur ?? envRes.environments[0]?.id ?? null);
      setProfiles(profRes.profiles);
      setBrowserInfo(profRes.browser);
      setRuns(runRes.runs);
      setWorkspaceQuota(quotaRes.workspaceQuota);
      setQuotas(quotaRes.quotas);
      const q = quotaRes.workspaceQuota;
      setQuotaForm({
        maxEnvironments: q.maxEnvironments === null ? "" : String(q.maxEnvironments),
        maxBrowserSessions: q.maxBrowserSessions === null ? "" : String(q.maxBrowserSessions),
        monthlyBudgetUsd: q.monthlyBudgetUsd === null ? "" : String(q.monthlyBudgetUsd),
        idleStopMinutes: String(q.idleStopMinutes ?? 30),
        ttlHours: q.ttlHours === null ? "" : String(q.ttlHours),
      });
      setCosts(costRes.costs);
      setHosts(hostRes.hosts);
    } catch (err) {
      notify(errMsg(err, "Could not load computers."));
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await api.getEnvironmentSettings();
      setSettings(res.settings);
      setProviders(res.providers);
      setBrowserInfo(res.browser);
      setSettingsForm((f) => ({
        ...f,
        localEnabled: res.settings.localEnabled,
        allowLocalUrls: res.settings.allowLocalUrls,
        dockerBin: res.settings.dockerBin,
        containerImage: res.settings.containerImage,
        browserExecutable: res.settings.browserExecutable,
        hostedBrowserUrl: res.settings.hostedBrowserUrl,
        cloudToken: "",
        clearCloudToken: false,
        hostedBrowserToken: "",
        clearHostedBrowserToken: false,
      }));
    } catch (err) {
      notify(errMsg(err, "Could not load computer settings."));
    }
  }, [notify]);

  useEffect(() => {
    void loadAll();
    void loadSettings();
  }, [loadAll, loadSettings, refreshKey]);

  const loadDetail = useCallback(
    async (id: string) => {
      try {
        const res = await api.getEnvironment(id);
        setDetail(res.detail);
        setLocked(res.detail.environment.paused || Boolean(res.detail.environment.controlLock));
      } catch (err) {
        notify(errMsg(err, "Could not load the environment."));
      }
    },
    [notify],
  );

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail, refreshKey]);

  // Reset preview when the selected environment changes.
  useEffect(() => {
    setPreviewActive(false);
    setScreenshot(null);
    setPreviewError(null);
    setConfirmDelete(false);
  }, [selectedId]);

  const selected = detail?.environment ?? environments.find((e) => e.id === selectedId) ?? null;
  const selectedProvider = providers.find((p) => p.kind === selected?.kind) ?? null;
  const canCapture = Boolean(selectedProvider?.capabilities.screenshot);

  const refreshScreenshot = useCallback(
    async (quiet = false) => {
      if (!selectedId) return;
      try {
        const res = await api.getEnvironmentScreenshot(selectedId);
        setScreenshot(res.screenshot);
        setPreviewError(null);
      } catch (err) {
        setPreviewError(errMsg(err, "Could not read the desktop preview."));
        if (!quiet) notify(errMsg(err, "Could not read the desktop preview."));
      }
    },
    [notify, selectedId],
  );

  useEffect(() => {
    if (!previewActive || !selectedId || !canCapture || selected?.status !== "running") return;
    void refreshScreenshot(true);
    const timer = setInterval(() => {
      void refreshScreenshot(true);
    }, 2500);
    return () => clearInterval(timer);
  }, [previewActive, selectedId, canCapture, selected?.status, refreshScreenshot]);

  async function refreshProviders() {
    try {
      const res = await api.getEnvironmentProviders();
      setProviders(res.providers);
      notify("Provider checks updated");
    } catch (err) {
      notify(errMsg(err, "Could not check providers."));
    }
  }

  async function envAction(action: string, fn: () => Promise<unknown>, done: string) {
    if (!selectedId) return;
    setBusy(action);
    try {
      await fn();
      notify(done);
      await Promise.all([loadAll(), loadDetail(selectedId)]);
    } catch (err) {
      notify(errMsg(err, "The action failed."));
    } finally {
      setBusy(null);
    }
  }

  async function createEnvironment() {
    if (!createForm.name.trim()) {
      notify("Enter a name for the environment.");
      return;
    }
    setBusy("create");
    try {
      const spec: Record<string, unknown> = {};
      if (createForm.kind === "container" || createForm.kind === "vps") {
        if (createForm.image.trim()) spec.image = createForm.image.trim();
        spec.memoryMb = Number(createForm.memoryMb) || 2048;
        spec.cpus = Number(createForm.cpus) || 1;
        if (createForm.kind === "vps") {
          if (!createForm.vpsHostId) {
            notify("Choose a VPS host first.");
            setBusy(null);
            return;
          }
          spec.vpsHostId = createForm.vpsHostId;
        }
      }
      if (createForm.kind === "cloud") {
        spec.serverType = createForm.serverType;
        spec.location = createForm.location;
      }
      const res = await api.createEnvironment({
        name: createForm.name.trim(),
        kind: createForm.kind,
        botId: createForm.botId || null,
        spec,
        idleStopMinutes: Number(createForm.idleStopMinutes) || 0,
        ttlHours: createForm.ttlHours.trim() ? Number(createForm.ttlHours) : null,
      });
      notify("Environment created");
      setShowCreate(false);
      setCreateForm({ ...createForm, name: "" });
      await loadAll();
      setSelectedId(res.environment.id);
    } catch (err) {
      notify(errMsg(err, "Could not create the environment."));
    } finally {
      setBusy(null);
    }
  }

  async function openPreview() {
    if (!selectedId) return;
    setBusy("preview");
    try {
      const token = await api.issueViewerToken(selectedId);
      await api.claimViewerToken(selectedId, token.token);
      setPreviewActive(true);
      setPreviewError(null);
      if (canCapture) await refreshScreenshot();
    } catch (err) {
      notify(errMsg(err, "Could not open the preview."));
    } finally {
      setBusy(null);
    }
  }

  async function takeControl() {
    if (!selectedId) return;
    setBusy("takeover");
    try {
      await api.takeoverEnvironment(selectedId, 180);
      setLocked(true);
      notify("You have control. The agent cannot send input until you release control.");
      await loadDetail(selectedId);
    } catch (err) {
      notify(errMsg(err, "Could not take control."));
    } finally {
      setBusy(null);
    }
  }

  async function releaseControl() {
    if (!selectedId) return;
    setBusy("release");
    try {
      await api.releaseEnvironment(selectedId);
      setLocked(false);
      notify("Control released. The agent can act again.");
      await loadDetail(selectedId);
    } catch (err) {
      notify(errMsg(err, "Could not release control."));
    } finally {
      setBusy(null);
    }
  }

  async function sendInput(action: Record<string, unknown>) {
    if (!selectedId) return;
    try {
      await api.environmentInput(selectedId, action);
      if (previewActive && canCapture) setTimeout(() => void refreshScreenshot(true), 400);
    } catch (err) {
      notify(errMsg(err, "Input failed."));
    }
  }

  function onPreviewClick(e: React.MouseEvent<HTMLImageElement>) {
    if (!locked) {
      notify("Take control before you click in the desktop. The preview is view-only.");
      return;
    }
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    const w = img.naturalWidth || screenshot?.width || 1280;
    const h = img.naturalHeight || screenshot?.height || 800;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * w);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * h);
    void sendInput({ type: "click", x, y });
  }

  async function createProfile() {
    if (!profileForm.botId) {
      notify("Choose a bot for the browser profile.");
      return;
    }
    setBusy("profile");
    try {
      await api.createBrowserProfile({ botId: profileForm.botId, name: profileForm.name.trim() || undefined, mode: profileForm.mode });
      setProfileForm({ botId: profileForm.botId, name: "", mode: profileForm.mode });
      notify("Browser profile created");
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "Could not create the browser profile."));
    } finally {
      setBusy(null);
    }
  }

  async function profileAction(profile: BrowserProfile, action: "start" | "stop" | "reset" | "delete") {
    setBusy(`profile-${action}-${profile.id}`);
    try {
      if (action === "start") await api.startBrowserProfile(profile.id);
      else if (action === "stop") await api.stopBrowserProfile(profile.id);
      else if (action === "reset") await api.resetBrowserProfile(profile.id);
      else await api.deleteBrowserProfile(profile.id);
      notify(action === "start" ? "Browser session started" : action === "stop" ? "Browser session stopped" : action === "reset" ? "Browser profile data reset" : "Browser profile deleted");
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "The browser action failed."));
    } finally {
      setBusy(null);
    }
  }

  async function runBrowserAction(profile: BrowserProfile, name: string, args: Record<string, unknown> = {}) {
    setBusy(`browser-${profile.id}`);
    try {
      const res = await api.browserAction(profile.id, name, args);
      if (name === "browser_read" || name === "browser_links" || name === "browser_tabs") setBrowserOutput({ profileId: profile.id, text: res.result.output });
      else notify(res.result.summary);
      if (name === "browser_screenshot") setBrowserOutput({ profileId: profile.id, text: res.result.output });
    } catch (err) {
      notify(errMsg(err, "The browser action failed."));
    } finally {
      setBusy(null);
    }
  }

  function planPayload() {
    const f = planForm;
    return {
      name: f.name.trim(),
      role: f.role.trim(),
      description: f.description.trim(),
      environment: f.kind === "none" ? null : {
        kind: f.kind,
        image: f.image.trim() || undefined,
        memoryMb: f.kind === "container" || f.kind === "vps" ? Number(f.memoryMb) || 2048 : undefined,
        cpus: f.kind === "container" || f.kind === "vps" ? Number(f.cpus) || 1 : undefined,
        serverType: f.kind === "cloud" ? f.serverType : undefined,
        location: f.kind === "cloud" ? f.location : undefined,
        vpsHostId: f.kind === "vps" ? f.vpsHostId : undefined,
      },
      browser: f.browser,
      browserMode: f.browserMode,
      budgetUsd: f.budgetUsd.trim() ? Number(f.budgetUsd) : null,
      idleStopMinutes: Number(f.idleStopMinutes) || 0,
      ttlHours: f.ttlHours.trim() ? Number(f.ttlHours) : null,
      approvePaid: f.approvePaid,
    } as ProvisioningPlanInput;
  }

  async function previewProvisioning() {
    setBusy("prov-preview");
    try {
      const res = await api.previewProvisioning(planPayload() as unknown as Record<string, unknown>);
      setPreview(res.preview);
    } catch (err) {
      notify(errMsg(err, "Could not build the provisioning preview."));
    } finally {
      setBusy(null);
    }
  }

  async function runProvisioning() {
    if (!planForm.name.trim()) {
      notify("Enter a bot name.");
      return;
    }
    setBusy("prov-run");
    try {
      const res = await api.runProvisioning(planPayload() as unknown as Record<string, unknown>);
      setLastRun(res.run);
      notify(res.run.status === "done" ? "Bot provisioned" : `Provisioning ${res.run.status}: ${res.run.error}`);
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "Provisioning failed."));
    } finally {
      setBusy(null);
    }
  }

  async function saveSettings() {
    setBusy("settings");
    try {
      const res = await api.saveEnvironmentSettings({
        localEnabled: settingsForm.localEnabled,
        allowLocalUrls: settingsForm.allowLocalUrls,
        dockerBin: settingsForm.dockerBin,
        containerImage: settingsForm.containerImage,
        browserExecutable: settingsForm.browserExecutable,
        hostedBrowserUrl: settingsForm.hostedBrowserUrl,
        cloudToken: settingsForm.cloudToken || undefined,
        clearCloudToken: settingsForm.clearCloudToken,
        hostedBrowserToken: settingsForm.hostedBrowserToken || undefined,
        clearHostedBrowserToken: settingsForm.clearHostedBrowserToken,
      });
      setSettings(res.settings);
      notify("Computer settings saved");
      await loadSettings();
    } catch (err) {
      notify(errMsg(err, "Could not save settings."));
    } finally {
      setBusy(null);
    }
  }

  async function saveQuota() {
    setBusy("quota");
    try {
      const res = await api.saveEnvironmentQuota({
        scope: "workspace",
        scopeId: "",
        maxEnvironments: quotaForm.maxEnvironments.trim() === "" ? null : Number(quotaForm.maxEnvironments),
        maxBrowserSessions: quotaForm.maxBrowserSessions.trim() === "" ? null : Number(quotaForm.maxBrowserSessions),
        monthlyBudgetUsd: quotaForm.monthlyBudgetUsd.trim() === "" ? null : Number(quotaForm.monthlyBudgetUsd),
        idleStopMinutes: Number(quotaForm.idleStopMinutes) || 0,
        ttlHours: quotaForm.ttlHours.trim() === "" ? null : Number(quotaForm.ttlHours),
      });
      setWorkspaceQuota(res.quota);
      setQuotas(res.quotas);
      notify("Workspace quota saved");
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "Could not save the quota."));
    } finally {
      setBusy(null);
    }
  }

  async function sweepNow() {
    setBusy("sweep");
    try {
      const res = await api.sweepEnvironments();
      notify(`Sweep done: ${res.result.idleStopped} idle stop, ${res.result.ttlDestroyed} TTL removed, ${res.result.orphansCleaned} orphans cleaned.`);
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "Sweep failed."));
    } finally {
      setBusy(null);
    }
  }

  async function addHost() {
    setBusy("host");
    try {
      await api.addVpsHost({
        name: hostForm.name.trim(),
        host: hostForm.host.trim(),
        port: Number(hostForm.port) || 22,
        sshUser: hostForm.sshUser.trim(),
        privateKey: hostForm.privateKey,
        hostKeyFingerprint: hostForm.hostKeyFingerprint.trim() || undefined,
      });
      setHostForm({ name: "", host: "", port: "22", sshUser: "root", privateKey: "", hostKeyFingerprint: "" });
      notify("VPS host added with verified host key");
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "Could not add the VPS host."));
    } finally {
      setBusy(null);
    }
  }

  async function testHost(host: VpsHost) {
    setBusy(`host-${host.id}`);
    try {
      const res = await api.testVpsHost(host.id);
      notify(res.detail);
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "VPS test failed."));
    } finally {
      setBusy(null);
    }
  }

  async function removeHost(host: VpsHost) {
    setBusy(`host-${host.id}`);
    try {
      await api.deleteVpsHost(host.id);
      notify("VPS host removed");
      await loadAll();
    } catch (err) {
      notify(errMsg(err, "Could not remove the VPS host."));
    } finally {
      setBusy(null);
    }
  }

  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-app text-[13px] text-ink-tertiary">Loading computers…</div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-app">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-3">
        <Monitor size={17} className="text-ink-tertiary" />
        <h1 className="text-[15px] font-semibold text-ink">Computers</h1>
        <span className="hidden text-[12px] text-ink-tertiary lg:inline">Agent computers, browsers and provisioning.</span>
        <div className="ms-auto flex flex-wrap items-center gap-1" role="tablist" aria-label="Computer sections">
          {([
            ["computers", "Computers", <Monitor key="i" size={13} />],
            ["browsers", "Browsers", <Globe key="i" size={13} />],
            ["provision", "Provision", <Rocket key="i" size={13} />],
            ["settings", "Settings", <Settings2 key="i" size={13} />],
          ] as [Tab, string, React.ReactNode][]).map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`ui-button ui-button-sm ${tab === id ? "ui-button-primary" : ""}`}
              onClick={() => setTab(id)}
            >
              {icon}
              {label}
            </button>
          ))}
        </div>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-4">
        {tab === "computers" ? (
          <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
            <aside className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <button type="button" className="ui-button ui-button-sm ui-button-primary" onClick={() => setShowCreate((v) => !v)}>
                  <Plus size={13} /> New environment
                </button>
                <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => void loadAll()} title="Refresh">
                  <RefreshCw size={13} />
                </button>
              </div>
              {showCreate ? (
                <div className="rounded-xl border border-hairline bg-card p-3">
                  <div className="flex flex-col gap-2">
                    <input className="ui-input" placeholder="Environment name" value={createForm.name} onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })} aria-label="Environment name" />
                    <select className="ui-input" value={createForm.kind} onChange={(e) => setCreateForm({ ...createForm, kind: e.target.value })} aria-label="Environment type">
                      <option value="local">Local computer (this server)</option>
                      <option value="container">Local VM desktop (Docker/Podman)</option>
                      <option value="vps">Own VPS computer</option>
                      <option value="cloud">Hosted cloud computer (Hetzner)</option>
                    </select>
                    <select className="ui-input" value={createForm.botId} onChange={(e) => setCreateForm({ ...createForm, botId: e.target.value })} aria-label="Assigned bot">
                      <option value="">No bot yet</option>
                      {activeBots.map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </select>
                    {createForm.kind === "container" || createForm.kind === "vps" ? (
                      <>
                        {createForm.kind === "vps" ? (
                          <select className="ui-input" value={createForm.vpsHostId} onChange={(e) => setCreateForm({ ...createForm, vpsHostId: e.target.value })} aria-label="VPS host">
                            <option value="">Choose VPS host…</option>
                            {hosts.map((h) => (
                              <option key={h.id} value={h.id}>{h.name} ({h.sshUser}@{h.host})</option>
                            ))}
                          </select>
                        ) : null}
                        <input className="ui-input" placeholder="Image (optional)" value={createForm.image} onChange={(e) => setCreateForm({ ...createForm, image: e.target.value })} aria-label="Container image" />
                        <div className="grid grid-cols-2 gap-2">
                          <label className="text-[11px] text-ink-tertiary">
                            Memory (MB)
                            <input className="ui-input" type="number" value={createForm.memoryMb} onChange={(e) => setCreateForm({ ...createForm, memoryMb: e.target.value })} />
                          </label>
                          <label className="text-[11px] text-ink-tertiary">
                            CPUs
                            <input className="ui-input" type="number" step="0.25" value={createForm.cpus} onChange={(e) => setCreateForm({ ...createForm, cpus: e.target.value })} />
                          </label>
                        </div>
                      </>
                    ) : null}
                    {createForm.kind === "cloud" ? (
                      <div className="grid grid-cols-2 gap-2">
                        <label className="text-[11px] text-ink-tertiary">
                          Server type
                          <input className="ui-input" value={createForm.serverType} onChange={(e) => setCreateForm({ ...createForm, serverType: e.target.value })} />
                        </label>
                        <label className="text-[11px] text-ink-tertiary">
                          Location
                          <input className="ui-input" value={createForm.location} onChange={(e) => setCreateForm({ ...createForm, location: e.target.value })} />
                        </label>
                      </div>
                    ) : null}
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-[11px] text-ink-tertiary">
                        Idle stop (minutes, 0 = off)
                        <input className="ui-input" type="number" min={0} value={createForm.idleStopMinutes} onChange={(e) => setCreateForm({ ...createForm, idleStopMinutes: e.target.value })} />
                      </label>
                      <label className="text-[11px] text-ink-tertiary">
                        TTL (hours, optional)
                        <input className="ui-input" type="number" min={0} step="0.5" value={createForm.ttlHours} onChange={(e) => setCreateForm({ ...createForm, ttlHours: e.target.value })} />
                      </label>
                    </div>
                    <p className="text-[11px] text-ink-tertiary">
                      {createForm.kind === "local" ? "Runs on this server's own desktop. Needs explicit opt-in in Settings." : createForm.kind === "container" ? "Starts a Docker/Podman desktop container on this server." : createForm.kind === "vps" ? "Starts a container on your own VPS over SSH." : "Creates a paid Hetzner Cloud server. Needs an API token in Settings."}
                    </p>
                    <div className="flex gap-2">
                      <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy === "create"} onClick={() => void createEnvironment()}>
                        {busy === "create" ? "Creating…" : "Create environment"}
                      </button>
                      <button type="button" className="ui-button ui-button-sm" onClick={() => setShowCreate(false)}>Cancel</button>
                    </div>
                  </div>
                </div>
              ) : null}
              {environments.length === 0 ? (
                <p className="rounded-xl border border-dashed border-hairline p-3 text-[12px] text-ink-tertiary">
                  No environments yet. Create one to give a bot its own desktop or computer.
                </p>
              ) : null}
              <div className="flex flex-col gap-1">
                {environments.map((env) => {
                  const bot = bots.find((b) => b.id === env.botId);
                  return (
                    <button
                      key={env.id}
                      type="button"
                      onClick={() => setSelectedId(env.id)}
                      className={`rounded-xl border px-3 py-2 text-start ${env.id === selectedId ? "border-accent bg-accent/10" : "border-hairline bg-card hover:bg-ink/[0.04]"}`}
                    >
                      <div className="flex items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${statusColor(env.status)}`} aria-hidden="true" />
                        <span className="truncate text-[13px] font-medium text-ink">{env.name}</span>
                        <span className="ms-auto text-[11px] text-ink-tertiary">{env.status}</span>
                      </div>
                      <div className="mt-1 text-[11px] text-ink-tertiary">
                        {KIND_LABEL[env.kind] ?? env.kind}{bot ? ` · ${bot.name}` : ""}{env.costEstimateUsdPerHour !== null && env.costEstimateUsdPerHour > 0 ? ` · ~$${(env.costEstimateUsdPerHour * 730).toFixed(2)}/month` : ""}
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            <section className="min-w-0">
              {!selected || !selectedId ? (
                <div className="flex h-full min-h-[240px] flex-col items-center justify-center rounded-xl border border-dashed border-hairline p-6 text-center">
                  <Monitor size={26} className="text-ink-tertiary" />
                  <p className="mt-2 text-[13px] text-ink-secondary">Select an environment to manage it.</p>
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  <div className="rounded-xl border border-hairline bg-card p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`h-2.5 w-2.5 rounded-full ${statusColor(selected.status)}`} aria-hidden="true" />
                      <h2 className="text-[15px] font-semibold text-ink">{selected.name}</h2>
                      <span className="rounded-full border border-hairline px-2 py-0.5 text-[11px] text-ink-secondary">{KIND_LABEL[selected.kind] ?? selected.kind}</span>
                      <span className="text-[12px] text-ink-tertiary">{selected.status}</span>
                      <div className="ms-auto flex flex-wrap gap-1">
                        {selected.status === "running" ? (
                          <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => envAction("stop", () => api.stopEnvironment(selected.id), "Environment stopped")}>
                            <Square size={12} /> Stop
                          </button>
                        ) : (
                          <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null || selected.status === "creating"} onClick={() => envAction("start", () => api.startEnvironment(selected.id), "Environment started")}>
                            <Play size={12} /> Start
                          </button>
                        )}
                        <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => envAction("restart", () => api.restartEnvironment(selected.id), "Environment restarted")}>
                          <RotateCcw size={12} /> Restart
                        </button>
                        <button type="button" className="ui-button ui-button-sm text-danger" disabled={busy !== null} onClick={() => envAction("delete", () => api.deleteEnvironment(selected.id), "Environment deleted")}>
                          <Trash2 size={12} /> Delete
                        </button>
                      </div>
                    </div>
                    {selected.error ? <p className="mt-2 rounded-lg bg-danger/10 px-2 py-1.5 text-[12px] text-danger">{selected.error}</p> : null}
                    <dl className="mt-3 grid gap-2 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
                      <div>
                        <dt className="text-ink-tertiary">Assigned bot</dt>
                        <dd className="text-ink-secondary">
                          <select
                            className="ui-input mt-1 h-8 py-1 text-[12px]"
                            value={selected.botId ?? ""}
                            aria-label="Assign to bot"
                            onChange={(e) => {
                              if (!e.target.value) return;
                              setBusy("bind");
                              api.bindEnvironment(selected.id, e.target.value).then(() => {
                                notify("Environment assigned to the bot");
                                return Promise.all([loadAll(), loadDetail(selected.id)]);
                              }).catch((err) => notify(errMsg(err, "Could not assign the bot."))).finally(() => setBusy(null));
                            }}
                          >
                            <option value="">No bot</option>
                            {activeBots.map((b) => (
                              <option key={b.id} value={b.id}>{b.name}</option>
                            ))}
                          </select>
                        </dd>
                      </div>
                      <div>
                        <dt className="text-ink-tertiary">Idle stop</dt>
                        <dd className="text-ink-secondary">{selected.idlePolicy.idleStopMinutes ? `${selected.idlePolicy.idleStopMinutes} min after last activity` : "Off"}</dd>
                      </div>
                      <div>
                        <dt className="text-ink-tertiary">TTL</dt>
                        <dd className="text-ink-secondary">{selected.expiresAt ? new Date(selected.expiresAt).toLocaleString() : "No expiry"}</dd>
                      </div>
                      <div>
                        <dt className="text-ink-tertiary">Last activity</dt>
                        <dd className="text-ink-secondary">{selected.lastActivityAt ? new Date(selected.lastActivityAt).toLocaleString() : "—"}</dd>
                      </div>
                      <div>
                        <dt className="text-ink-tertiary">Cost estimate</dt>
                        <dd className="text-ink-secondary">
                          {selected.costEstimateUsdPerHour === null ? "Unknown (no provider rate)" : selected.costEstimateUsdPerHour === 0 ? "Free (local resources)" : `~$${selected.costEstimateUsdPerHour.toFixed(4)}/hour`}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-ink-tertiary">Workspace folder</dt>
                        <dd className="truncate text-ink-secondary" title={selected.workspaceDir}>{selected.workspaceDir}</dd>
                      </div>
                    </dl>
                    <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
                      <span className="text-[11px] text-ink-tertiary">Reset:</span>
                      {(["workspace", "browser", "full"] as const).map((scope) => (
                        <button
                          key={scope}
                          type="button"
                          className="ui-button ui-button-sm"
                          disabled={busy !== null}
                          onClick={() => envAction(`reset-${scope}`, () => api.resetEnvironment(selected.id, scope), `Reset done (${scope}). Agent data is kept outside the reset scope.`)}
                        >
                          {scope === "workspace" ? "Workspace files" : scope === "browser" ? "Browser profile" : "Full environment"}
                        </button>
                      ))}
                    </div>
                    {selectedProvider ? (
                      <p className="mt-2 text-[11px] text-ink-tertiary">
                        Capabilities: {Object.entries(selectedProvider.capabilities).filter(([, v]) => v).map(([k]) => k).join(", ") || "none"}.
                      </p>
                    ) : null}
                  </div>

                  <div className="rounded-xl border border-hairline bg-card p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <Camera size={15} className="text-ink-tertiary" />
                      <h3 className="text-[13px] font-semibold text-ink">Live desktop preview and takeover</h3>
                      {previewActive ? (
                        <span className="rounded-full bg-accent/10 px-2 py-0.5 text-[11px] text-accent">{locked ? "You have control" : "View-only"}</span>
                      ) : null}
                      <div className="ms-auto flex flex-wrap gap-1">
                        {!previewActive ? (
                          <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={selected.status !== "running" || busy !== null} onClick={() => void openPreview()}>
                            Open preview
                          </button>
                        ) : locked ? (
                          <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void releaseControl()}>
                            <Unlock size={12} /> Release control
                          </button>
                        ) : (
                          <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => void takeControl()}>
                            <Lock size={12} /> Take control
                          </button>
                        )}
                        {previewActive ? (
                          <button type="button" className="ui-button ui-button-sm" onClick={() => { setPreviewActive(false); setScreenshot(null); setPreviewError(null); }}>Close preview</button>
                        ) : null}
                      </div>
                    </div>
                    {selected.status !== "running" ? (
                      <p className="mt-2 text-[12px] text-ink-tertiary">Start the environment to open a live preview. Preview links work only while the environment is running.</p>
                    ) : null}
                    {previewActive ? (
                      <div className="mt-3">
                        {canCapture ? (
                          screenshot ? (
                            <div className="overflow-hidden rounded-lg border border-hairline bg-black">
                              <img
                                src={screenshot.dataUrl}
                                alt={`Desktop of ${selected.name}`}
                                className={`block w-full select-none ${locked ? "cursor-crosshair" : "cursor-default"}`}
                                onClick={onPreviewClick}
                                onDragStart={(e) => e.preventDefault()}
                              />
                            </div>
                          ) : (
                            <p className="rounded-lg border border-dashed border-hairline p-3 text-[12px] text-ink-tertiary">{previewError ?? "Waiting for the first frame…"}</p>
                          )
                        ) : (
                          <p className="rounded-lg border border-dashed border-hairline p-3 text-[12px] text-ink-tertiary">
                            {selected.previewUrl ? (
                              <>
                                This desktop type has no in-app screen capture. Use the provider preview link: <a className="text-accent underline" href={selected.previewUrl} target="_blank" rel="noreferrer">{selected.previewUrl}</a>
                              </>
                            ) : (
                              "This environment type does not provide screen capture. Its lifecycle controls and snapshots still work."
                            )}
                          </p>
                        )}
                        {previewError && screenshot ? <p className="mt-1 text-[11px] text-danger">{previewError}</p> : null}
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <input
                            className="ui-input h-8 max-w-[220px] py-1 text-[12px]"
                            placeholder={locked ? "Type into the desktop…" : "Take control first"}
                            value={typedText}
                            disabled={!locked}
                            onChange={(e) => setTypedText(e.target.value)}
                            aria-label="Text to type into the desktop"
                          />
                          <button
                            type="button"
                            className="ui-button ui-button-sm"
                            disabled={!locked || !typedText}
                            onClick={() => {
                              void sendInput({ type: "type", text: typedText }).then(() => setTypedText(""));
                            }}
                          >
                            Type
                          </button>
                          {["Enter", "Tab", "Escape", "Backspace", "ArrowDown", "ArrowUp"].map((key) => (
                            <button key={key} type="button" className="ui-button ui-button-sm" disabled={!locked} onClick={() => void sendInput({ type: "key", key })}>
                              {key}
                            </button>
                          ))}
                          <button type="button" className="ui-button ui-button-sm" disabled={!locked} onClick={() => void sendInput({ type: "scroll", deltaY: 500 })}>Scroll down</button>
                          <button type="button" className="ui-button ui-button-sm" disabled={!locked} onClick={() => void sendInput({ type: "scroll", deltaY: -500 })}>Scroll up</button>
                          <button type="button" className="ui-button ui-button-sm" disabled={!canCapture} onClick={() => void refreshScreenshot()}>
                            <RefreshCw size={12} /> Refresh frame
                          </button>
                        </div>
                        <p className="mt-2 text-[11px] text-ink-tertiary">
                          {locked ? "Clicks on the image and the controls above go to the desktop. Agent input is paused and this takeover is in the audit log." : "The preview is view-only. Take control to send clicks and keys; the agent pauses while you have control."}
                        </p>
                      </div>
                    ) : null}
                  </div>

                  <div className="rounded-xl border border-hairline bg-card p-4">
                    <h3 className="text-[13px] font-semibold text-ink">Snapshots</h3>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <input className="ui-input h-8 max-w-[240px] py-1 text-[12px]" placeholder="Snapshot label (optional)" value={snapshotLabel} onChange={(e) => setSnapshotLabel(e.target.value)} aria-label="Snapshot label" />
                      <button
                        type="button"
                        className="ui-button ui-button-sm"
                        disabled={busy !== null || !selectedProvider?.capabilities.snapshot || selected.status !== "running"}
                        onClick={() => envAction("snapshot", () => api.snapshotEnvironment(selected.id, snapshotLabel), "Snapshot created")}
                      >
                        Create snapshot
                      </button>
                      {!selectedProvider?.capabilities.snapshot ? <span className="text-[11px] text-ink-tertiary">This environment type does not support snapshots.</span> : null}
                    </div>
                    {detail && detail.snapshots.length > 0 ? (
                      <ul className="mt-2 flex flex-col gap-1">
                        {detail.snapshots.map((snap) => (
                          <li key={snap.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline px-2 py-1.5 text-[12px]">
                            <span className="text-ink-secondary">{snap.label}</span>
                            <span className="text-[11px] text-ink-tertiary">{new Date(snap.createdAt).toLocaleString()}</span>
                            <button
                              type="button"
                              className="ui-button ui-button-sm ms-auto"
                              disabled={busy !== null || !selectedProvider?.capabilities.snapshot}
                              onClick={() => envAction("restore", () => api.restoreEnvironment(selected.id, snap.id), "Snapshot restored. The environment restarts from the snapshot.")}
                            >
                              Restore
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-2 text-[12px] text-ink-tertiary">No snapshots yet.</p>
                    )}
                  </div>

                  {detail ? (
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="rounded-xl border border-hairline bg-card p-4">
                        <h3 className="text-[13px] font-semibold text-ink">Recent activity</h3>
                        {detail.events.length === 0 ? <p className="mt-2 text-[12px] text-ink-tertiary">No activity yet.</p> : null}
                        <ul className="mt-2 flex max-h-[220px] flex-col gap-1 overflow-y-auto">
                          {detail.events.slice(0, 30).map((ev) => (
                            <li key={ev.id} className="flex items-center gap-2 text-[12px]">
                              <span className="text-ink-secondary">{ev.type}</span>
                              <span className="ms-auto text-[11px] text-ink-tertiary">{new Date(ev.createdAt).toLocaleString()}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-xl border border-hairline bg-card p-4">
                        <h3 className="text-[13px] font-semibold text-ink">Operations</h3>
                        {detail.operations.length === 0 ? <p className="mt-2 text-[12px] text-ink-tertiary">No operations yet.</p> : null}
                        <ul className="mt-2 flex max-h-[220px] flex-col gap-1 overflow-y-auto">
                          {detail.operations.slice(0, 30).map((op) => (
                            <li key={op.id} className="text-[12px]">
                              <span className={`me-1 font-medium ${op.status === "failed" ? "text-danger" : op.status === "running" ? "text-amber-500" : "text-emerald-500"}`}>{op.status}</span>
                              <span className="text-ink-secondary">{op.action}</span>
                              <span className="ms-2 text-[11px] text-ink-tertiary">{new Date(op.startedAt).toLocaleString()}</span>
                              {op.detail ? <div className="text-[11px] text-danger">{op.detail}</div> : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          </div>
        ) : null}

        {tab === "browsers" ? (
          <div className="flex flex-col gap-4">
            <div className="rounded-xl border border-hairline bg-card p-4">
              <h2 className="text-[14px] font-semibold text-ink">Browser profiles</h2>
              <p className="mt-1 text-[12px] text-ink-tertiary">
                Each bot gets its own persistent profile folder for cookies, storage and downloads. A profile lock stops two sessions from sharing a folder.
              </p>
              <p className="mt-1 text-[12px] text-ink-tertiary">
                Built-in browser: {browserInfo.executable ? <span className="text-ink-secondary">{browserInfo.executable}</span> : <span className="text-danger">not found</span>} · Hosted browser token: {browserInfo.hostedConfigured ? "configured" : "not set"} ({browserInfo.hostedUrl || "no URL"})
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-4">
                <select className="ui-input" value={profileForm.botId} onChange={(e) => setProfileForm({ ...profileForm, botId: e.target.value })} aria-label="Bot for browser profile">
                  <option value="">Choose bot…</option>
                  {activeBots.map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </select>
                <input className="ui-input" placeholder="Profile name (optional)" value={profileForm.name} onChange={(e) => setProfileForm({ ...profileForm, name: e.target.value })} aria-label="Browser profile name" />
                <select className="ui-input" value={profileForm.mode} onChange={(e) => setProfileForm({ ...profileForm, mode: e.target.value })} aria-label="Browser mode">
                  <option value="builtin">Built-in browser</option>
                  <option value="hosted">Hosted cloud browser</option>
                </select>
                <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => void createProfile()}>
                  <Plus size={13} /> New profile
                </button>
              </div>
            </div>

            {profiles.length === 0 ? (
              <p className="rounded-xl border border-dashed border-hairline p-4 text-[12px] text-ink-tertiary">No browser profiles yet.</p>
            ) : null}
            {profiles.map((profile) => {
              const bot = bots.find((b) => b.id === profile.botId);
              const running = Boolean(profile.session);
              return (
                <div key={profile.id} className="rounded-xl border border-hairline bg-card p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Globe size={15} className="text-ink-tertiary" />
                    <h3 className="text-[13px] font-semibold text-ink">{profile.name}</h3>
                    <span className="rounded-full border border-hairline px-2 py-0.5 text-[11px] text-ink-secondary">{profile.mode === "hosted" ? "Hosted" : "Built-in"}</span>
                    <span className="text-[12px] text-ink-tertiary">{bot?.name ?? "Unknown bot"} · {profile.status}</span>
                    <div className="ms-auto flex flex-wrap gap-1">
                      {running ? (
                        <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void profileAction(profile, "stop")}>
                          <Square size={12} /> Stop session
                        </button>
                      ) : (
                        <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => void profileAction(profile, "start")}>
                          <Play size={12} /> Start session
                        </button>
                      )}
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null || running} onClick={() => void profileAction(profile, "reset")}>Reset data</button>
                      <button type="button" className="ui-button ui-button-sm text-danger" disabled={busy !== null || running} onClick={() => void profileAction(profile, "delete")}>
                        <Trash2 size={12} /> Delete
                      </button>
                    </div>
                  </div>
                  {profile.session?.lastError ? <p className="mt-2 rounded-lg bg-danger/10 px-2 py-1.5 text-[12px] text-danger">{profile.session.lastError}</p> : null}
                  {running ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <input className="ui-input h-8 min-w-[220px] flex-1 py-1 text-[12px]" placeholder="https://example.com" value={browserUrl} onChange={(e) => setBrowserUrl(e.target.value)} aria-label="Address to open in the browser" />
                      <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => { if (browserUrl.trim()) void runBrowserAction(profile, "browser_open", { url: browserUrl.trim() }); }}>
                        Open
                      </button>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void runBrowserAction(profile, "browser_read")}>Read page</button>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void runBrowserAction(profile, "browser_links")}>Links</button>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void runBrowserAction(profile, "browser_tabs", { action: "list" })}>Tabs</button>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void runBrowserAction(profile, "browser_screenshot")}>
                        <Camera size={12} /> Screenshot
                      </button>
                    </div>
                  ) : null}
                  {browserOutput && browserOutput.profileId === profile.id ? (
                    <pre className="mt-2 max-h-[220px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline bg-app p-2 text-[11px] text-ink-secondary">{browserOutput.text}</pre>
                  ) : null}
                  {profile.downloads.length > 0 ? (
                    <div className="mt-2 text-[11px] text-ink-tertiary">
                      Downloads: {profile.downloads.slice(0, 5).map((d) => `${d.filename} (${d.size} B)`).join(", ")}
                    </div>
                  ) : null}
                </div>
              );
            })}
            <p className="text-[11px] text-ink-tertiary">
              Bots use browser tools (browser_open, browser_read, browser_click, browser_type and more) while their session is active. Links and requests to local or private addresses are blocked unless the owner allows local URLs in Settings.
            </p>
          </div>
        ) : null}

        {tab === "provision" ? (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="rounded-xl border border-hairline bg-card p-4">
              <h2 className="text-[14px] font-semibold text-ink">Automated employee provisioning</h2>
              <p className="mt-1 text-[12px] text-ink-tertiary">Creates a bot, workspace, memory file, optional computer, browser profile and budget. Preview first; paid resources need explicit approval.</p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <input className="ui-input" placeholder="Bot name" value={planForm.name} onChange={(e) => setPlanForm({ ...planForm, name: e.target.value })} aria-label="Bot name" />
                <input className="ui-input" placeholder="Role (optional)" value={planForm.role} onChange={(e) => setPlanForm({ ...planForm, role: e.target.value })} aria-label="Bot role" />
                <input className="ui-input sm:col-span-2" placeholder="Description (optional)" value={planForm.description} onChange={(e) => setPlanForm({ ...planForm, description: e.target.value })} aria-label="Bot description" />
                <select className="ui-input" value={planForm.kind} onChange={(e) => setPlanForm({ ...planForm, kind: e.target.value })} aria-label="Environment for the bot">
                  <option value="none">No computer</option>
                  <option value="local">Local computer</option>
                  <option value="container">VM desktop (Docker/Podman)</option>
                  <option value="vps">Own VPS computer</option>
                  <option value="cloud">Hosted cloud computer (paid)</option>
                </select>
                {planForm.kind === "vps" ? (
                  <select className="ui-input" value={planForm.vpsHostId} onChange={(e) => setPlanForm({ ...planForm, vpsHostId: e.target.value })} aria-label="VPS host">
                    <option value="">Choose VPS host…</option>
                    {hosts.map((h) => (
                      <option key={h.id} value={h.id}>{h.name}</option>
                    ))}
                  </select>
                ) : planForm.kind === "cloud" ? (
                  <div className="grid grid-cols-2 gap-2">
                    <input className="ui-input" value={planForm.serverType} onChange={(e) => setPlanForm({ ...planForm, serverType: e.target.value })} aria-label="Server type" placeholder="cx22" />
                    <input className="ui-input" value={planForm.location} onChange={(e) => setPlanForm({ ...planForm, location: e.target.value })} aria-label="Location" placeholder="helsinki" />
                  </div>
                ) : planForm.kind === "container" || planForm.kind === "vps" ? (
                  <div className="grid grid-cols-2 gap-2">
                    <input className="ui-input" type="number" value={planForm.memoryMb} onChange={(e) => setPlanForm({ ...planForm, memoryMb: e.target.value })} aria-label="Memory MB" placeholder="Memory MB" />
                    <input className="ui-input" type="number" step="0.25" value={planForm.cpus} onChange={(e) => setPlanForm({ ...planForm, cpus: e.target.value })} aria-label="CPUs" placeholder="CPUs" />
                  </div>
                ) : <div />}
                <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
                  <input type="checkbox" checked={planForm.browser} onChange={(e) => setPlanForm({ ...planForm, browser: e.target.checked })} />
                  Create a browser profile
                </label>
                <select className="ui-input" value={planForm.browserMode} disabled={!planForm.browser} onChange={(e) => setPlanForm({ ...planForm, browserMode: e.target.value })} aria-label="Browser mode">
                  <option value="builtin">Built-in browser</option>
                  <option value="hosted">Hosted cloud browser</option>
                </select>
                <label className="text-[11px] text-ink-tertiary">
                  Monthly budget (USD, optional)
                  <input className="ui-input" type="number" min={0} value={planForm.budgetUsd} onChange={(e) => setPlanForm({ ...planForm, budgetUsd: e.target.value })} />
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Idle stop (minutes, 0 = off)
                  <input className="ui-input" type="number" min={0} value={planForm.idleStopMinutes} onChange={(e) => setPlanForm({ ...planForm, idleStopMinutes: e.target.value })} />
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  TTL (hours, optional)
                  <input className="ui-input" type="number" min={0} step="0.5" value={planForm.ttlHours} onChange={(e) => setPlanForm({ ...planForm, ttlHours: e.target.value })} />
                </label>
                <label className="flex items-center gap-2 text-[12px] text-ink-secondary sm:col-span-2">
                  <input type="checkbox" checked={planForm.approvePaid} onChange={(e) => setPlanForm({ ...planForm, approvePaid: e.target.checked })} />
                  I approve the paid steps shown in the preview
                </label>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void previewProvisioning()}>
                  {busy === "prov-preview" ? "Checking…" : "Preview plan"}
                </button>
                <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => void runProvisioning()}>
                  {busy === "prov-run" ? "Provisioning…" : "Run provisioning"}
                </button>
              </div>
              {preview ? (
                <div className="mt-3 rounded-lg border border-hairline p-3">
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="font-medium text-ink">Estimate:</span>
                    <span className="text-ink-secondary">{preview.estimatedMonthlyUsd === null ? "Unknown cost (no rate card)" : `~$${preview.estimatedMonthlyUsd.toFixed(2)} per month at full use`}</span>
                    {preview.requiresApproval ? <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-600">Paid steps need approval</span> : null}
                  </div>
                  {preview.blockers.length > 0 ? (
                    <ul className="mt-2 list-disc ps-5 text-[12px] text-danger">
                      {preview.blockers.map((b, i) => (
                        <li key={i}>{b}</li>
                      ))}
                    </ul>
                  ) : null}
                  <ol className="mt-2 flex flex-col gap-1">
                    {preview.steps.map((step) => (
                      <li key={step.stepKey} className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="text-ink-secondary">{step.title}</span>
                        {step.requiresApproval ? <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-600">paid · approval</span> : null}
                        {step.estimatedUsd !== undefined && step.estimatedUsd !== null ? <span className="text-[11px] text-ink-tertiary">~${step.estimatedUsd.toFixed(2)}/month</span> : null}
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-3">
              {lastRun ? (
                <div className="rounded-xl border border-hairline bg-card p-4">
                  <h3 className="text-[13px] font-semibold text-ink">Latest run: {lastRun.status === "done" ? "done" : lastRun.status === "rolled_back" ? "rolled back" : lastRun.status}</h3>
                  {lastRun.error ? <p className="mt-2 rounded-lg bg-danger/10 px-2 py-1.5 text-[12px] text-danger">{lastRun.error}</p> : null}
                  <ol className="mt-2 flex flex-col gap-1">
                    {lastRun.steps.map((step) => (
                      <li key={step.id ?? step.stepKey} className="text-[12px]">
                        <span className={`me-1 font-medium ${step.status === "failed" ? "text-danger" : step.status === "done" ? "text-emerald-500" : "text-ink-tertiary"}`}>{step.status}</span>
                        <span className="text-ink-secondary">{step.title}</span>
                        {step.error ? <div className="text-[11px] text-danger">{step.error}</div> : null}
                        {step.receipt && Object.keys(step.receipt).length > 0 && step.status === "done" ? (
                          <span className="ms-1 text-[11px] text-ink-tertiary">{JSON.stringify(step.receipt).slice(0, 140)}</span>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
              <div className="rounded-xl border border-hairline bg-card p-4">
                <h3 className="text-[13px] font-semibold text-ink">Recent provisioning runs</h3>
                {runs.length === 0 ? <p className="mt-2 text-[12px] text-ink-tertiary">No provisioning runs yet.</p> : null}
                <ul className="mt-2 flex flex-col gap-1">
                  {runs.map((r) => (
                    <li key={r.id} className="flex flex-wrap items-center gap-2 text-[12px]">
                      <span className="text-ink-secondary">{r.plan?.name ?? "Unnamed"}</span>
                      <span className={r.status === "done" ? "text-emerald-500" : r.status === "rolled_back" ? "text-danger" : "text-amber-500"}>{r.status}</span>
                      <span className="ms-auto text-[11px] text-ink-tertiary">{new Date(r.createdAt).toLocaleString()}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        ) : null}

        {tab === "settings" ? (
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-xl border border-hairline bg-card p-4">
              <h2 className="text-[14px] font-semibold text-ink">Computer and browser settings</h2>
              <div className="mt-3 flex flex-col gap-3">
                <label className="flex items-start gap-2 text-[12px] text-ink-secondary">
                  <input type="checkbox" className="mt-0.5" checked={settingsForm.localEnabled} onChange={(e) => setSettingsForm({ ...settingsForm, localEnabled: e.target.checked })} />
                  <span>
                    <span className="font-medium text-ink">Enable local computer use (explicit opt-in).</span>
                    <span className="block text-[11px] text-ink-tertiary">Lets an assigned bot take screenshots and send input to this server's own desktop. Off by default. A red/visible OS session is needed.</span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-[12px] text-ink-secondary">
                  <input type="checkbox" className="mt-0.5" checked={settingsForm.allowLocalUrls} onChange={(e) => setSettingsForm({ ...settingsForm, allowLocalUrls: e.target.checked })} />
                  <span>
                    <span className="font-medium text-ink">Allow browser access to local and private URLs.</span>
                    <span className="block text-[11px] text-ink-tertiary">Otherwise localhost, private network and metadata addresses are blocked for the built-in and hosted browser.</span>
                  </span>
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Docker or Podman binary (empty = auto-detect)
                  <input className="ui-input" value={settingsForm.dockerBin} onChange={(e) => setSettingsForm({ ...settingsForm, dockerBin: e.target.value })} placeholder="docker or podman" />
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Default desktop container image
                  <input className="ui-input" value={settingsForm.containerImage} onChange={(e) => setSettingsForm({ ...settingsForm, containerImage: e.target.value })} />
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Browser executable path (empty = auto-detect Chrome or Edge)
                  <input className="ui-input" value={settingsForm.browserExecutable} onChange={(e) => setSettingsForm({ ...settingsForm, browserExecutable: e.target.value })} />
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Hosted browser CDP URL (Browserless-compatible, wss://)
                  <input className="ui-input" value={settingsForm.hostedBrowserUrl} onChange={(e) => setSettingsForm({ ...settingsForm, hostedBrowserUrl: e.target.value })} />
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Hosted browser API token ({settings.hostedBrowserTokenConfigured ? "configured, write-only" : "not set"})
                  <input className="ui-input" type="password" autoComplete="new-password" value={settingsForm.hostedBrowserToken} placeholder={settings.hostedBrowserTokenConfigured ? "Leave blank to keep the saved token" : "Paste token"} onChange={(e) => setSettingsForm({ ...settingsForm, hostedBrowserToken: e.target.value })} />
                </label>
                <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
                  <input type="checkbox" checked={settingsForm.clearHostedBrowserToken} onChange={(e) => setSettingsForm({ ...settingsForm, clearHostedBrowserToken: e.target.checked })} />
                  Remove the saved hosted browser token
                </label>
                <label className="text-[11px] text-ink-tertiary">
                  Hetzner Cloud API token ({settings.cloudTokenConfigured ? "configured, write-only" : "not set"}). Real provider for hosted cloud computers.
                  <input className="ui-input" type="password" autoComplete="new-password" value={settingsForm.cloudToken} placeholder={settings.cloudTokenConfigured ? "Leave blank to keep the saved token" : "Paste Hetzner API token"} onChange={(e) => setSettingsForm({ ...settingsForm, cloudToken: e.target.value })} />
                </label>
                <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
                  <input type="checkbox" checked={settingsForm.clearCloudToken} onChange={(e) => setSettingsForm({ ...settingsForm, clearCloudToken: e.target.checked })} />
                  Remove the saved Hetzner Cloud token
                </label>
                <div className="flex gap-2">
                  <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => void saveSettings()}>
                    Save settings
                  </button>
                  <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void refreshProviders()}>
                    <RefreshCw size={12} /> Check providers
                  </button>
                </div>
              </div>
              <div className="mt-4 border-t border-hairline pt-3">
                <h3 className="text-[13px] font-semibold text-ink">Provider status</h3>
                <ul className="mt-2 flex flex-col gap-2">
                  {providers.map((p) => (
                    <li key={p.kind} className="rounded-lg border border-hairline p-2 text-[12px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${p.available ? "bg-emerald-500" : "bg-ink/30"}`} aria-hidden="true" />
                        <span className="font-medium text-ink">{p.label}</span>
                        <span className="text-[11px] text-ink-tertiary">{p.available ? "ready" : "not available"}</span>
                      </div>
                      <p className="mt-1 text-[11px] text-ink-tertiary">{p.reason}</p>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="flex flex-col gap-4">
              <div className="rounded-xl border border-hairline bg-card p-4">
                <h2 className="text-[14px] font-semibold text-ink">Workspace quota</h2>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <label className="text-[11px] text-ink-tertiary">
                    Max environments
                    <input className="ui-input" type="number" min={0} value={quotaForm.maxEnvironments} onChange={(e) => setQuotaForm({ ...quotaForm, maxEnvironments: e.target.value })} />
                  </label>
                  <label className="text-[11px] text-ink-tertiary">
                    Max browser sessions
                    <input className="ui-input" type="number" min={0} value={quotaForm.maxBrowserSessions} onChange={(e) => setQuotaForm({ ...quotaForm, maxBrowserSessions: e.target.value })} />
                  </label>
                  <label className="text-[11px] text-ink-tertiary">
                    Monthly computer budget (USD, empty = no cap)
                    <input className="ui-input" type="number" min={0} value={quotaForm.monthlyBudgetUsd} onChange={(e) => setQuotaForm({ ...quotaForm, monthlyBudgetUsd: e.target.value })} />
                  </label>
                  <label className="text-[11px] text-ink-tertiary">
                    Idle stop default (minutes)
                    <input className="ui-input" type="number" min={0} value={quotaForm.idleStopMinutes} onChange={(e) => setQuotaForm({ ...quotaForm, idleStopMinutes: e.target.value })} />
                  </label>
                  <label className="text-[11px] text-ink-tertiary">
                    Default TTL (hours, optional)
                    <input className="ui-input" type="number" min={0} step="0.5" value={quotaForm.ttlHours} onChange={(e) => setQuotaForm({ ...quotaForm, ttlHours: e.target.value })} />
                  </label>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" className="ui-button ui-button-sm ui-button-primary" disabled={busy !== null} onClick={() => void saveQuota()}>Save quota</button>
                  <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void sweepNow()}>
                    {busy === "sweep" ? "Sweeping…" : "Run cleanup now"}
                  </button>
                </div>
                {workspaceQuota ? (
                  <p className="mt-2 text-[11px] text-ink-tertiary">
                    Cleanup stops idle running environments, removes environments past their TTL, removes environments whose bot was deleted, and bills running paid environments once an hour. This server runs it every 30 seconds.
                  </p>
                ) : null}
              </div>

              <div className="rounded-xl border border-hairline bg-card p-4">
                <h2 className="text-[14px] font-semibold text-ink">Cost ledger (this month)</h2>
                {costs ? (
                  <>
                    <div className="mt-2 flex flex-wrap items-baseline gap-2">
                      <span className="text-[20px] font-semibold text-ink">${costs.monthUsd.toFixed(4)}</span>
                      <span className="text-[12px] text-ink-tertiary">
                        {costs.budget.monthlyBudgetUsd === null ? "no monthly cap" : `of $${costs.budget.monthlyBudgetUsd.toFixed(2)} budget`}
                        {costs.budget.blocked ? " · cap reached: new paid environments are blocked" : ""}
                        {costs.unknownRows > 0 ? ` · ${costs.unknownRows} rows with unknown price` : ""}
                      </span>
                    </div>
                    {costs.budget.monthlyBudgetUsd !== null && costs.budget.monthlyBudgetUsd > 0 ? (
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-ink/10">
                        <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, Math.round((costs.monthUsd / costs.budget.monthlyBudgetUsd) * 100))}%` }} />
                      </div>
                    ) : null}
                    {costs.byEnvironment.length === 0 ? <p className="mt-2 text-[12px] text-ink-tertiary">No paid usage recorded this month. Local and container environments are free.</p> : null}
                    <ul className="mt-2 flex flex-col gap-1">
                      {costs.byEnvironment.map((row) => (
                        <li key={row.environmentId} className="flex items-center gap-2 text-[12px]">
                          <span className="text-ink-secondary">{row.name}</span>
                          <span className="ms-auto text-ink-tertiary">{row.unknown ? `$${row.usd.toFixed(4)} + unknown rate` : `$${row.usd.toFixed(4)}`}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-[11px] text-ink-tertiary">Costs are estimates from provider rate cards, not final billing.</p>
                  </>
                ) : (
                  <p className="mt-2 text-[12px] text-ink-tertiary">No cost data.</p>
                )}
              </div>

              <div className="rounded-xl border border-hairline bg-card p-4">
                <h2 className="text-[14px] font-semibold text-ink">Own VPS hosts</h2>
                <p className="mt-1 text-[12px] text-ink-tertiary">Host keys are verified with ssh-keyscan and saved. Private keys are stored in the encrypted credential vault.</p>
                {hosts.length === 0 ? <p className="mt-2 text-[12px] text-ink-tertiary">No VPS hosts yet.</p> : null}
                <ul className="mt-2 flex flex-col gap-1">
                  {hosts.map((h) => (
                    <li key={h.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline px-2 py-1.5 text-[12px]">
                      <span className="font-medium text-ink">{h.name}</span>
                      <span className="text-ink-tertiary">{h.sshUser}@{h.host}:{h.port}</span>
                      <span className="truncate text-[11px] text-ink-tertiary" title={h.hostKeyFingerprint}>{h.hostKeyFingerprint}</span>
                      <button type="button" className="ui-button ui-button-sm ms-auto" disabled={busy !== null} onClick={() => void testHost(h)}>Test</button>
                      <button type="button" className="ui-button ui-button-sm text-danger" disabled={busy !== null} onClick={() => void removeHost(h)}>Remove</button>
                      {h.lastCheck ? <div className="w-full text-[11px] text-ink-tertiary">{h.lastCheck}</div> : null}
                    </li>
                  ))}
                </ul>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <input className="ui-input" placeholder="Host name" value={hostForm.name} onChange={(e) => setHostForm({ ...hostForm, name: e.target.value })} aria-label="VPS host name" />
                  <input className="ui-input" placeholder="Host name or IP" value={hostForm.host} onChange={(e) => setHostForm({ ...hostForm, host: e.target.value })} aria-label="VPS host address" />
                  <input className="ui-input" placeholder="SSH user" value={hostForm.sshUser} onChange={(e) => setHostForm({ ...hostForm, sshUser: e.target.value })} aria-label="SSH user" />
                  <input className="ui-input" type="number" placeholder="Port" value={hostForm.port} onChange={(e) => setHostForm({ ...hostForm, port: e.target.value })} aria-label="SSH port" />
                  <input className="ui-input sm:col-span-2" placeholder="Expected host key fingerprint (optional, SHA256:...)" value={hostForm.hostKeyFingerprint} onChange={(e) => setHostForm({ ...hostForm, hostKeyFingerprint: e.target.value })} aria-label="Expected host key fingerprint" />
                  <textarea className="ui-input min-h-[90px] font-mono text-[11px] sm:col-span-2" placeholder="Paste SSH private key (OpenSSH)" value={hostForm.privateKey} onChange={(e) => setHostForm({ ...hostForm, privateKey: e.target.value })} aria-label="SSH private key" />
                </div>
                <button type="button" className="ui-button ui-button-sm ui-button-primary mt-2" disabled={busy !== null} onClick={() => void addHost()}>Add VPS host</button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
