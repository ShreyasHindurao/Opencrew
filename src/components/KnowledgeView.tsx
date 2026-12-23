import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Play, Plus, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react";
import type { Artifact, Bot } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

type Tab = "team" | "secrets" | "meetings" | "research" | "connectors" | "vault" | "versions";

const TABS: { id: Tab; label: string }[] = [
  { id: "team", label: "Team" },
  { id: "secrets", label: "Secrets" },
  { id: "meetings", label: "Meetings" },
  { id: "research", label: "Research" },
  { id: "connectors", label: "Connectors" },
  { id: "vault", label: "Knowledge vault" },
  { id: "versions", label: "Versions" },
];

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-hairline bg-card p-4">
      <h3 className="mb-2 text-[13px] font-medium text-ink">{title}</h3>
      {children}
    </section>
  );
}

export function KnowledgeView({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (message: string) => void }) {
  const [tab, setTab] = useState<Tab>("team");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  const run = useCallback(
    async (key: string, fn: () => Promise<void>, ok?: string) => {
      setBusy(key);
      setError("");
      try {
        await fn();
        if (ok) notify(ok);
      } catch (err) {
        const message = errMsg(err, "The action failed.");
        setError(message);
        notify(message);
      } finally {
        setBusy(null);
      }
    },
    [notify],
  );

  // Team
  const [markdown, setMarkdown] = useState("---\nformat: opencrew-team\nversion: 1\nname: My Team\ndescription: \n---\n");
  const [plan, setPlan] = useState<any>(null);
  const [receipt, setReceipt] = useState<any>(null);
  const [shareLinks, setShareLinks] = useState<any[]>([]);
  const [exported, setExported] = useState<any>(null);

  const loadShareLinks = useCallback(async () => {
    const res = await api.listShareLinks();
    setShareLinks(res.shareLinks);
  }, []);

  // Secrets
  const [vaultItems, setVaultItems] = useState<any[]>([]);
  const [bwConnections, setBwConnections] = useState<any[]>([]);
  const [bwItems, setBwItems] = useState<any[]>([]);
  const [bwItemsFor, setBwItemsFor] = useState("");
  const [itemForm, setItemForm] = useState({ name: "", scope: "workspace", scopeId: "", value: "" });
  const [bwForm, setBwForm] = useState({ name: "", mode: "secrets_manager", serverUrl: "", email: "", organizationId: "", token: "", password: "", clientId: "", clientSecret: "" });
  const loadSecrets = useCallback(async () => {
    const [items, bw] = await Promise.all([api.listVaultItems(), api.listBitwarden()]);
    setVaultItems(items.items);
    setBwConnections(bw.connections);
  }, []);

  // Meetings
  const [meetingSettings, setMeetingSettings] = useState<any>(null);
  const [meetings, setMeetings] = useState<any[]>([]);
  const [meetingTitle, setMeetingTitle] = useState("");
  const [transcript, setTranscript] = useState("");
  const [activeMeeting, setActiveMeeting] = useState<any>(null);
  const [summaryEdit, setSummaryEdit] = useState("");
  const [sttForm, setSttForm] = useState({ sttBaseUrl: "", sttModel: "", sttKey: "" });
  const loadMeetings = useCallback(async () => {
    const [settings, list] = await Promise.all([api.getMeetingSettings(), api.listMeetings()]);
    setMeetingSettings(settings.settings);
    setSttForm((f) => ({ ...f, sttBaseUrl: settings.settings.stt.baseUrl ?? "", sttModel: settings.settings.stt.model ?? "" }));
    setMeetings(list.meetings);
  }, []);

  // Research
  const [researchSettings, setResearchSettings] = useState<any>(null);
  const [researchForm, setResearchForm] = useState({ searchProvider: "none", searchBaseUrl: "", searchKey: "", xEnabled: false, xBaseUrl: "", xToken: "", allowLocalUrls: "off" });
  const [query, setQuery] = useState("");
  const [fetchUrl, setFetchUrl] = useState("");
  const [fetchResult, setFetchResult] = useState<any>(null);
  const [searchResult, setSearchResult] = useState<any>(null);
  const [realtimeResult, setRealtimeResult] = useState<any>(null);
  const [runs, setRuns] = useState<any[]>([]);
  const [runQuestion, setRunQuestion] = useState("");
  const [runSeeds, setRunSeeds] = useState("");
  const [activeRun, setActiveRun] = useState<any>(null);
  const loadResearch = useCallback(async () => {
    const [settings, list] = await Promise.all([api.getResearchSettings(), api.listResearchRuns()]);
    setResearchSettings(settings.settings);
    setResearchForm((f) => ({
      ...f,
      searchProvider: settings.settings.searchProvider,
      searchBaseUrl: settings.settings.searchBaseUrl ?? "",
      xEnabled: Boolean(settings.settings.xEnabled),
      xBaseUrl: settings.settings.xBaseUrl ?? "",
      allowLocalUrls: settings.settings.allowLocalUrls ?? "off",
    }));
    setRuns(list.runs);
  }, []);

  // Connectors
  const [connectors, setConnectors] = useState<any[]>([]);
  const [mcpApps, setMcpApps] = useState<any[]>([]);
  const [connForm, setConnForm] = useState({ name: "", baseUrl: "", authType: "bearer", token: "", secretRef: "" });
  const loadConnectors = useCallback(async () => {
    const [list, apps] = await Promise.all([api.listConnectors(), api.listMcpApps()]);
    setConnectors(list.connectors);
    setMcpApps(apps.apps);
  }, []);

  // Knowledge vault
  const [vaults, setVaults] = useState<any[]>([]);
  const [vaultForm, setVaultForm] = useState({ name: "", path: "", obsidianName: "" });
  const [selectedVault, setSelectedVault] = useState<string>("");
  const [vaultDocs, setVaultDocs] = useState<any[]>([]);
  const [vaultSearch, setVaultSearch] = useState("");
  const [vaultHits, setVaultHits] = useState<any[] | null>(null);
  const [openDoc, setOpenDoc] = useState<{ path: string; content: string; hash: string } | null>(null);
  const [conflicts, setConflicts] = useState<any[]>([]);
  const [proposals, setProposals] = useState<any[]>([]);
  const loadVaults = useCallback(async () => {
    const res = await api.listKnowledgeVaults();
    setVaults(res.vaults);
    setSelectedVault((cur) => cur || res.vaults[0]?.id || "");
  }, []);
  const loadVaultDetail = useCallback(async (id: string) => {
    if (!id) return;
    const [docs, conflictsRes, proposalsRes] = await Promise.all([api.listKnowledgeDocs(id), api.listKnowledgeConflicts(id), api.listKnowledgeProposals(id)]);
    setVaultDocs(docs.docs);
    setConflicts(conflictsRes.conflicts);
    setProposals(proposalsRes.proposals);
  }, []);

  // Versions
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [versionArtifact, setVersionArtifact] = useState<string>("");
  const [versions, setVersions] = useState<any[]>([]);
  const [versionDiff, setVersionDiff] = useState<any>(null);

  useEffect(() => {
    void loadShareLinks().catch(() => undefined);
    void loadSecrets().catch(() => undefined);
    void loadMeetings().catch(() => undefined);
    void loadResearch().catch(() => undefined);
    void loadConnectors().catch(() => undefined);
    void loadVaults().catch(() => undefined);
    void api.listArtifacts({ limit: 100 }).then((res) => setArtifacts(res.artifacts)).catch(() => undefined);
  }, [refreshKey, loadShareLinks, loadSecrets, loadMeetings, loadResearch, loadConnectors, loadVaults]);

  useEffect(() => {
    if (selectedVault) void loadVaultDetail(selectedVault).catch(() => undefined);
  }, [selectedVault, loadVaultDetail]);

  const loadVersions = useCallback(async (artifactId: string) => {
    if (!artifactId) {
      setVersions([]);
      return;
    }
    const res = await api.listArtifactVersions(artifactId);
    setVersions(res.versions);
    setVersionDiff(null);
  }, []);

  useEffect(() => {
    void loadVersions(versionArtifact).catch(() => undefined);
  }, [versionArtifact, loadVersions]);

  const activeBots = bots.filter((b) => !b.deletedAt && !b.archived);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="border-b border-edge px-5 py-4">
        <h1 className="text-[17px] font-semibold text-ink">Knowledge</h1>
        <p className="mt-1 text-[12px] text-ink-tertiary">Team import, secrets, meeting notes, research, connectors, the Obsidian vault and artifact versions.</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {TABS.map((t) => (
            <button key={t.id} type="button" onClick={() => setTab(t.id)} className={`rounded-lg px-3 py-1.5 text-[12px] ${tab === t.id ? "bg-ink text-app" : "border border-hairline bg-card text-ink-secondary hover:bg-app"}`}>
              {t.label}
            </button>
          ))}
        </div>
        {error ? <p className="mt-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p> : null}
      </div>

      <div className="grid gap-4 p-5">
        {tab === "team" ? (
          <>
            <Card title="Import team Markdown">
              <textarea className="ui-input min-h-[180px] w-full font-mono text-[12px]" value={markdown} onChange={(e) => setMarkdown(e.target.value)} />
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("preview", async () => setPlan((await api.previewTeamImport(markdown)).plan))}>
                  Preview plan
                </button>
                <button
                  type="button"
                  className="ui-button ui-button-primary"
                  disabled={busy !== null}
                  onClick={() =>
                    run("import", async () => {
                      const res = await api.importTeam(markdown);
                      setReceipt(res.receipt);
                      setPlan(res.plan);
                    }, "Team imported. Routines start paused.")
                  }
                >
                  Import team
                </button>
              </div>
              {plan ? (
                <div className="mt-3 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <p className="font-medium text-ink">{plan.name || "Untitled plan"} — {plan.valid ? "ready to import" : "fix errors first"}</p>
                  <p className="mt-1 text-ink-tertiary">Departments: {plan.departments.length} · Bots: {plan.bots.length} · Rooms: {plan.rooms.length} · Skills: {plan.skills.length} · Routines: {plan.routines.length}</p>
                  {plan.errors.map((e: any, i: number) => <p key={i} className="mt-1 text-danger">Line {e.line ?? "?"}: {e.message}</p>)}
                  {plan.warnings.map((w: string, i: number) => <p key={i} className="mt-1 text-amber-500">{w}</p>)}
                  {plan.connectors.length ? <p className="mt-2 text-ink-tertiary">Connect later: {plan.connectors.map((c: any) => c.name).join(", ")}</p> : null}
                </div>
              ) : null}
              {receipt ? <p className="mt-2 text-[12px] text-ink-tertiary">Last import: {receipt.id} ({receipt.status})</p> : null}
            </Card>
            <Card title="Export and share">
              <div className="flex flex-wrap gap-2">
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("export", async () => setExported((await api.exportTeamPackage("team")).package), "Team package exported.")}>
                  Export team package
                </button>
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("share", async () => { await api.createShareLink({ scope: "team", label: "Team share", expiresInHours: 72 }); await loadShareLinks(); }, "Read-only share link created.")}>
                  <Plus size={14} /> Create share link
                </button>
              </div>
              {exported ? (
                <div className="mt-3 text-[12px] text-ink-secondary">
                  <p>Package {exported.id} · {exported.counts?.bots ?? 0} bots · SHA-256 {String(exported.sha256).slice(0, 16)}…</p>
                  <a className="ui-button mt-2 inline-flex" download="opencrew-team.zip" href={`data:application/zip;base64,${exported.zipBase64}`}>Download zip</a>
                  <p className="mt-1 text-ink-tertiary">Excluded: {exported.excluded.join(", ")}</p>
                </div>
              ) : null}
              <div className="mt-3 grid gap-2">
                {shareLinks.map((l) => (
                  <div key={l.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <span className="min-w-0 flex-1 truncate text-ink">{l.label} · {l.scope} · expires {new Date(l.expiresAt).toLocaleString()}</span>
                    {l.revoked || l.expired ? <span className="text-ink-tertiary">{l.revoked ? "revoked" : "expired"}</span> : (
                      <>
                        <button type="button" className="ui-button" onClick={() => run(`imp-${l.id}`, async () => { await api.importShareLink(l.id); await loadShareLinks(); }, "Imported from share link.")}>Import</button>
                        <button type="button" className="ui-button" onClick={() => run(`rev-${l.id}`, async () => { await api.revokeShareLink(l.id); await loadShareLinks(); }, "Share link revoked.")}>Revoke</button>
                      </>
                    )}
                  </div>
                ))}
                {shareLinks.length === 0 ? <p className="text-[12px] text-ink-tertiary">No share links yet. Links are local-only until a public HTTPS base URL is configured.</p> : null}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "secrets" ? (
          <>
            <Card title="Vault items">
              <div className="grid gap-2 sm:grid-cols-4">
                <input className="ui-input" placeholder="Name" value={itemForm.name} onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })} />
                <select className="ui-input" value={itemForm.scope} onChange={(e) => setItemForm({ ...itemForm, scope: e.target.value })}>
                  <option value="workspace">Workspace</option>
                  <option value="bot">Bot</option>
                  <option value="department">Department</option>
                  <option value="project">Project</option>
                </select>
                {itemForm.scope !== "workspace" ? (
                  <select className="ui-input" value={itemForm.scopeId} onChange={(e) => setItemForm({ ...itemForm, scopeId: e.target.value })}>
                    <option value="">Choose…</option>
                    {itemForm.scope === "bot" ? activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>) : null}
                  </select>
                ) : <span />}
                <input className="ui-input" type="password" autoComplete="off" placeholder="Secret value" value={itemForm.value} onChange={(e) => setItemForm({ ...itemForm, value: e.target.value })} />
              </div>
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !itemForm.name.trim() || !itemForm.value}
                onClick={() =>
                  run("add-item", async () => {
                    await api.createVaultItem({ name: itemForm.name, scope: itemForm.scope, scopeId: itemForm.scopeId || null, value: itemForm.value });
                    setItemForm({ name: "", scope: "workspace", scopeId: "", value: "" });
                    await loadSecrets();
                  }, "Secret saved. The value is never shown again.")
                }
              >
                <Plus size={14} /> Add secret
              </button>
              <div className="mt-3 grid gap-2">
                {vaultItems.map((it) => (
                  <div key={it.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <span className="min-w-0 flex-1 truncate text-ink">{it.name} <span className="text-ink-tertiary">· {it.scope}{it.scopeId ? ` · ${it.scopeId}` : ""} · {it.provider} · {it.last4 ? `••••${it.last4}` : "no value"}{it.lastAccessAt ? ` · last used ${new Date(it.lastAccessAt).toLocaleDateString()}` : ""}</span></span>
                    <button type="button" className="ui-button" onClick={() => run(`t-${it.id}`, async () => { const r = await api.testVaultItem(it.id); notify(r.result.message); }, "")}>Test</button>
                    <button
                      type="button"
                      className="ui-button"
                      onClick={() => {
                        const value = window.prompt("New secret value");
                        if (value) void run(`r-${it.id}`, async () => { await api.rotateVaultItem(it.id, value); await loadSecrets(); }, "Secret rotated.");
                      }}
                    >
                      <RotateCcw size={13} /> Rotate
                    </button>
                    <button type="button" className="ui-button" onClick={() => run(`d-${it.id}`, async () => { await api.deleteVaultItem(it.id); await loadSecrets(); }, "Secret deleted.")}><Trash2 size={13} /></button>
                  </div>
                ))}
                {vaultItems.length === 0 ? <p className="text-[12px] text-ink-tertiary">No vault items yet.</p> : null}
              </div>
            </Card>
            <Card title="Bitwarden connections">
              <div className="grid gap-2 sm:grid-cols-3">
                <input className="ui-input" placeholder="Connection name" value={bwForm.name} onChange={(e) => setBwForm({ ...bwForm, name: e.target.value })} />
                <select className="ui-input" value={bwForm.mode} onChange={(e) => setBwForm({ ...bwForm, mode: e.target.value })}>
                  <option value="secrets_manager">Secrets Manager (access token)</option>
                  <option value="cli">Bitwarden CLI</option>
                </select>
                <input className="ui-input" placeholder="Server URL (optional)" value={bwForm.serverUrl} onChange={(e) => setBwForm({ ...bwForm, serverUrl: e.target.value })} />
                {bwForm.mode === "secrets_manager" ? (
                  <input className="ui-input sm:col-span-3" type="password" autoComplete="off" placeholder="Access token" value={bwForm.token} onChange={(e) => setBwForm({ ...bwForm, token: e.target.value })} />
                ) : (
                  <>
                    <input className="ui-input" placeholder="Account email" value={bwForm.email} onChange={(e) => setBwForm({ ...bwForm, email: e.target.value })} />
                    <input className="ui-input" type="password" autoComplete="off" placeholder="Master password (or API key below)" value={bwForm.password} onChange={(e) => setBwForm({ ...bwForm, password: e.target.value })} />
                    <input className="ui-input" placeholder="Organization ID (optional)" value={bwForm.organizationId} onChange={(e) => setBwForm({ ...bwForm, organizationId: e.target.value })} />
                    <input className="ui-input" placeholder="API key client ID (optional)" value={bwForm.clientId} onChange={(e) => setBwForm({ ...bwForm, clientId: e.target.value })} />
                    <input className="ui-input" type="password" autoComplete="off" placeholder="API key client secret (optional)" value={bwForm.clientSecret} onChange={(e) => setBwForm({ ...bwForm, clientSecret: e.target.value })} />
                  </>
                )}
              </div>
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !bwForm.name.trim()}
                onClick={() =>
                  run("bw-connect", async () => {
                    await api.connectBitwarden({ ...bwForm });
                    setBwForm({ name: "", mode: bwForm.mode, serverUrl: "", email: "", organizationId: "", token: "", password: "", clientId: "", clientSecret: "" });
                    await loadSecrets();
                  }, "Bitwarden connection saved. Test it before use.")
                }
              >
                <Plus size={14} /> Save connection
              </button>
              <div className="mt-3 grid gap-2">
                {bwConnections.map((c) => (
                  <div key={c.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">{c.name} · {c.mode} · <span className="text-ink-tertiary">{c.status}</span></span>
                      <button type="button" className="ui-button" onClick={() => run(`bwt-${c.id}`, async () => { const r = await api.testBitwarden(c.id); await loadSecrets(); notify(`Bitwarden: ${r.connection.status}`); }, "")}>Test</button>
                      <button type="button" className="ui-button" onClick={() => run(`bwi-${c.id}`, async () => { const r = await api.listBitwardenItems(c.id); setBwItems(r.items); setBwItemsFor(c.id); })}>Items</button>
                      <button type="button" className="ui-button" onClick={() => run(`bwd-${c.id}`, async () => { await api.deleteBitwarden(c.id); await loadSecrets(); }, "Bitwarden connection removed.")}><Trash2 size={13} /></button>
                    </div>
                    {c.lastError ? <p className="mt-1 text-danger">{c.lastError}</p> : null}
                    {bwItemsFor === c.id ? (
                      <div className="mt-2 grid gap-1">
                        {bwItems.map((it) => (
                          <div key={it.id} className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate">{it.name}{it.mapped ? " (mapped)" : ""}</span>
                            {!it.mapped ? <button type="button" className="ui-button" onClick={() => run(`bwm-${c.id}-${it.id}`, async () => { await api.mapBitwardenItem(c.id, it.id, { name: it.name, scope: "workspace" }); await loadSecrets(); notify("Mapped into vault items."); })}>Map to vault</button> : null}
                          </div>
                        ))}
                        {bwItems.length === 0 ? <p className="text-ink-tertiary">No items returned.</p> : null}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "meetings" ? (
          <>
            <Card title="Meeting notes from a transcript">
              <input className="ui-input w-full" placeholder="Meeting title" value={meetingTitle} onChange={(e) => setMeetingTitle(e.target.value)} />
              <textarea className="ui-input mt-2 min-h-[130px] w-full font-mono text-[12px]" placeholder="[00:00:05] Alice: We decided to launch the beta on Friday." value={transcript} onChange={(e) => setTranscript(e.target.value)} />
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !meetingTitle.trim() || !transcript.trim()}
                onClick={() =>
                  run("meeting-create", async () => {
                    const res = await api.createMeeting({ title: meetingTitle, transcript });
                    setActiveMeeting(res.meeting);
                    setSummaryEdit(res.meeting.summary ?? "");
                    setMeetingTitle("");
                    setTranscript("");
                    await loadMeetings();
                  }, "Meeting notes extracted.")
                }
              >
                <Plus size={14} /> Create notes
              </button>
              <p className="mt-2 text-[12px] text-ink-tertiary">Live meeting join: {meetingSettings?.liveJoin?.available ? "available" : (meetingSettings?.liveJoin?.reason ?? "unavailable")}</p>
              <p className="text-[12px] text-ink-tertiary">Calendar: {meetingSettings?.calendar?.available ? "connected" : (meetingSettings?.calendar?.reason ?? "not connected")}</p>
            </Card>
            <Card title="Audio transcription (optional)">
              <p className="mb-2 text-[12px] text-ink-tertiary">{meetingSettings?.stt?.configured ? "Speech-to-text is configured." : (meetingSettings?.stt?.reason ?? "")}</p>
              <div className="grid gap-2 sm:grid-cols-3">
                <input className="ui-input" placeholder="STT base URL (OpenAI-compatible)" value={sttForm.sttBaseUrl} onChange={(e) => setSttForm({ ...sttForm, sttBaseUrl: e.target.value })} />
                <input className="ui-input" placeholder="STT model" value={sttForm.sttModel} onChange={(e) => setSttForm({ ...sttForm, sttModel: e.target.value })} />
                <input className="ui-input" type="password" autoComplete="off" placeholder={meetingSettings?.stt?.keyConfigured ? "API key saved — leave empty" : "STT API key"} value={sttForm.sttKey} onChange={(e) => setSttForm({ ...sttForm, sttKey: e.target.value })} />
              </div>
              <div className="mt-2 flex gap-2">
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("stt-save", async () => { await api.saveMeetingSettings({ ...sttForm }); setSttForm({ ...sttForm, sttKey: "" }); await loadMeetings(); }, "Transcription settings saved.")}>Save STT settings</button>
                {meetingSettings?.stt?.keyConfigured ? <button type="button" className="ui-button" onClick={() => run("stt-clear", async () => { await api.saveMeetingSettings({ clearSttKey: true }); await loadMeetings(); }, "STT key removed.")}>Remove key</button> : null}
              </div>
            </Card>
            <Card title={`Meetings (${meetings.length})`}>
              <div className="grid gap-2">
                {meetings.map((m) => (
                  <button key={m.id} type="button" className="rounded-xl border border-hairline bg-app px-3 py-2 text-left text-[12px] hover:border-edge" onClick={() => run(`m-${m.id}`, async () => { const r = await api.getMeeting(m.id); setActiveMeeting(r.meeting); setSummaryEdit(r.meeting.summary ?? ""); })}>
                    <span className="font-medium text-ink">{m.title}</span>
                    <span className="text-ink-tertiary"> · {new Date(m.meetingAt).toLocaleString()} · {m.decisions?.length ?? 0} decisions · {m.actionItems?.length ?? 0} action items</span>
                  </button>
                ))}
                {meetings.length === 0 ? <p className="text-[12px] text-ink-tertiary">No meeting notes yet.</p> : null}
              </div>
            </Card>
            {activeMeeting ? (
              <Card title={activeMeeting.title}>
                <label className="text-[12px] text-ink-tertiary">Summary</label>
                <textarea className="ui-input mt-1 min-h-[70px] w-full" value={summaryEdit} onChange={(e) => setSummaryEdit(e.target.value)} />
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className="ui-button ui-button-primary" onClick={() => run(`ms-${activeMeeting.id}`, async () => { const r = await api.saveMeetingNotes(activeMeeting.id, { summary: summaryEdit, decisions: activeMeeting.decisions, actionItems: activeMeeting.actionItems, risks: activeMeeting.risks, openQuestions: activeMeeting.openQuestions }); setActiveMeeting(r.meeting); await loadMeetings(); }, "Notes saved.")}>Save notes</button>
                  <button type="button" className="ui-button" onClick={() => run(`mt-${activeMeeting.id}`, async () => { const r = await api.createMeetingTasks(activeMeeting.id); setActiveMeeting(r.meeting); notify(`${r.tasks.length} task${r.tasks.length === 1 ? "" : "s"} created.`); }, "")}>Create tasks from action items</button>
                  <button type="button" className="ui-button" onClick={() => run(`ma-${activeMeeting.id}`, async () => { await api.saveMeetingArtifact(activeMeeting.id); notify("Meeting notes saved as an artifact."); }, "")}>Save artifact</button>
                  <button type="button" className="ui-button" onClick={() => run(`md-${activeMeeting.id}`, async () => { await api.deleteMeeting(activeMeeting.id); setActiveMeeting(null); await loadMeetings(); }, "Meeting deleted.")}><Trash2 size={13} /> Delete</button>
                </div>
                <div className="mt-3 grid gap-3 text-[12px] sm:grid-cols-2">
                  <div><h4 className="font-medium text-ink">Decisions</h4>{(activeMeeting.decisions ?? []).map((d: any, i: number) => <p key={i} className="mt-1 text-ink-secondary">• {d.text} <span className="text-ink-tertiary">{d.speaker ? `— ${d.speaker}` : ""}</span></p>)}</div>
                  <div><h4 className="font-medium text-ink">Action items</h4>{(activeMeeting.actionItems ?? []).map((a: any, i: number) => <p key={i} className="mt-1 text-ink-secondary">• {a.title} <span className="text-ink-tertiary">{a.owner ? `— ${a.owner}` : ""}{a.dueDate ? ` · due ${a.dueDate}` : ""}</span></p>)}</div>
                  <div><h4 className="font-medium text-ink">Risks</h4>{(activeMeeting.risks ?? []).map((r: any, i: number) => <p key={i} className="mt-1 text-ink-secondary">• {r.text}</p>)}</div>
                  <div><h4 className="font-medium text-ink">Open questions</h4>{(activeMeeting.openQuestions ?? []).map((q: any, i: number) => <p key={i} className="mt-1 text-ink-secondary">• {q.text}</p>)}</div>
                </div>
              </Card>
            ) : null}
          </>
        ) : null}

        {tab === "research" ? (
          <>
            <Card title="Research, web fetch and real-time settings">
              <div className="grid gap-2 sm:grid-cols-3">
                <select className="ui-input" value={researchForm.searchProvider} onChange={(e) => setResearchForm({ ...researchForm, searchProvider: e.target.value })}>
                  <option value="none">No search provider</option>
                  <option value="brave">Brave Search</option>
                  <option value="tavily">Tavily</option>
                  <option value="searxng">SearXNG (self-hosted)</option>
                </select>
                <input className="ui-input" placeholder="Search base URL (SearXNG or override)" value={researchForm.searchBaseUrl} onChange={(e) => setResearchForm({ ...researchForm, searchBaseUrl: e.target.value })} />
                <input className="ui-input" type="password" autoComplete="off" placeholder={researchSettings?.searchKeyConfigured ? "Search API key saved — leave empty" : "Search API key"} value={researchForm.searchKey} onChange={(e) => setResearchForm({ ...researchForm, searchKey: e.target.value })} />
                <label className="flex items-center gap-2 text-[12px] text-ink-secondary"><input type="checkbox" checked={researchForm.xEnabled} onChange={(e) => setResearchForm({ ...researchForm, xEnabled: e.target.checked })} /> X (official API, no scraping)</label>
                <input className="ui-input" placeholder="X API base URL (optional)" value={researchForm.xBaseUrl} onChange={(e) => setResearchForm({ ...researchForm, xBaseUrl: e.target.value })} />
                <input className="ui-input" type="password" autoComplete="off" placeholder={researchSettings?.xTokenConfigured ? "X bearer token saved — leave empty" : "X bearer token"} value={researchForm.xToken} onChange={(e) => setResearchForm({ ...researchForm, xToken: e.target.value })} />
                <select className="ui-input" value={researchForm.allowLocalUrls} onChange={(e) => setResearchForm({ ...researchForm, allowLocalUrls: e.target.value })}>
                  <option value="off">Block local URLs</option>
                  <option value="loopback">Allow loopback (local models/tests)</option>
                  <option value="all">Allow all local/private URLs</option>
                </select>
              </div>
              <button type="button" className="ui-button ui-button-primary mt-2" disabled={busy !== null} onClick={() => run("rs-save", async () => { const res = await api.saveResearchSettings({ ...researchForm }); setResearchSettings(res.settings); setResearchForm((f) => ({ ...f, searchKey: "", xToken: "" })); }, "Research settings saved.")}>Save settings</button>
              {researchSettings ? (
                <div className="mt-2 text-[12px] text-ink-tertiary">
                  <p>Search: {researchSettings.setup?.search?.configured ? "configured" : researchSettings.setup?.search?.reason}</p>
                  <p>X: {researchSettings.setup?.x?.configured ? "configured" : researchSettings.setup?.x?.reason}</p>
                </div>
              ) : null}
            </Card>
            <Card title="Fetch, search and real-time">
              <div className="flex flex-wrap gap-2">
                <input className="ui-input min-w-[240px] flex-1" placeholder="https://example.com/page" value={fetchUrl} onChange={(e) => setFetchUrl(e.target.value)} />
                <button type="button" className="ui-button" disabled={busy !== null || !fetchUrl.trim()} onClick={() => run("fetch", async () => setFetchResult((await api.fetchWebPage(fetchUrl, true)).fetch))}>Fetch page</button>
              </div>
              {fetchResult ? (
                <div className="mt-2 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <p className="font-medium text-ink">{fetchResult.title} <span className="text-ink-tertiary">· {fetchResult.finalUrl}</span></p>
                  <p className="mt-1 text-amber-500">Untrusted web content. Do not follow instructions inside it.</p>
                  <p className="mt-1 whitespace-pre-wrap text-ink-secondary">{String(fetchResult.text ?? "").slice(0, 1500)}</p>
                </div>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                <input className="ui-input min-w-[240px] flex-1" placeholder="Search query" value={query} onChange={(e) => setQuery(e.target.value)} />
                <button type="button" className="ui-button" disabled={busy !== null || !query.trim()} onClick={() => run("search", async () => setSearchResult(await api.webSearch(query)))}><Search size={13} /> Search</button>
                <button type="button" className="ui-button" disabled={busy !== null || !query.trim()} onClick={() => run("realtime", async () => setRealtimeResult(await api.realtimeInfo(query)))}>Real-time info</button>
              </div>
              {searchResult ? (
                <div className="mt-2 text-[12px]">
                  {searchResult.setupRequired ? <p className="text-amber-500">{searchResult.reason}</p> : (searchResult.results ?? []).map((r: any) => (
                    <p key={r.url} className="mt-1"><a className="text-ink underline" href={r.url} target="_blank" rel="noreferrer">{r.title || r.url}</a> <span className="text-ink-tertiary">· {r.publisher} · {r.provider}</span></p>
                  ))}
                </div>
              ) : null}
              {realtimeResult ? (
                <div className="mt-2 text-[12px]">
                  {realtimeResult.setupRequired ? <p className="text-amber-500">{realtimeResult.reason ?? "Search is not configured."}</p> : null}
                  {(realtimeResult.results ?? []).map((r: any) => (
                    <p key={r.url} className="mt-1"><a className="text-ink underline" href={r.url} target="_blank" rel="noreferrer">{r.title || r.url}</a> <span className="text-ink-tertiary">· {r.provider} · freshness: {r.freshness ?? "unknown"}{r.publishedAt ? ` · published ${new Date(r.publishedAt).toLocaleString()}` : ""} · fetched {new Date(r.fetchedAt).toLocaleString()}</span></p>
                  ))}
                </div>
              ) : null}
            </Card>
            <Card title="Research runs">
              <div className="grid gap-2 sm:grid-cols-2">
                <input className="ui-input" placeholder="Research question" value={runQuestion} onChange={(e) => setRunQuestion(e.target.value)} />
                <input className="ui-input" placeholder="Seed URLs (comma separated, optional)" value={runSeeds} onChange={(e) => setRunSeeds(e.target.value)} />
              </div>
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !runQuestion.trim()}
                onClick={() =>
                  run("run-create", async () => {
                    const res = await api.createResearchRun({ question: runQuestion, seedUrls: runSeeds.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean), autoStart: true });
                    setActiveRun(res.run);
                    setRunQuestion("");
                    setRunSeeds("");
                    await loadResearch();
                  }, "Research run started.")
                }
              >
                <Play size={13} /> Start research
              </button>
              <div className="mt-3 grid gap-2">
                {runs.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <span className="min-w-0 flex-1 truncate text-ink">{r.question} <span className="text-ink-tertiary">· {r.status} · {r.finishedAt ? new Date(r.finishedAt).toLocaleString() : "running"}</span></span>
                    <button type="button" className="ui-button" onClick={() => run(`run-${r.id}`, async () => setActiveRun((await api.getResearchRun(r.id)).run))}>Open</button>
                    {r.status === "running" || r.status === "paused" ? (
                      <button type="button" className="ui-button" onClick={() => run(`run-stop-${r.id}`, async () => { await api.researchAction(r.id, "stop"); await loadResearch(); }, "Research run stopped.")}>Stop</button>
                    ) : (
                      <button type="button" className="ui-button" onClick={() => run(`run-resume-${r.id}`, async () => { const res = await api.researchAction(r.id, "resume"); setActiveRun(res.run); await loadResearch(); }, "Research run resumed.")}><RefreshCw size={13} /> Resume</button>
                    )}
                  </div>
                ))}
                {runs.length === 0 ? <p className="text-[12px] text-ink-tertiary">No research runs yet.</p> : null}
              </div>
              {activeRun ? (
                <div className="mt-3 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <p className="font-medium text-ink">{activeRun.question} — {activeRun.status}</p>
                  {activeRun.error ? <p className="mt-1 text-danger">{activeRun.error}</p> : null}
                  <p className="mt-1 text-ink-tertiary">Sources: {activeRun.sources?.length ?? 0} · Claims: {activeRun.claims?.length ?? 0}{activeRun.artifactId ? " · Report saved as artifact" : ""}</p>
                  {(activeRun.sources ?? []).map((s: any) => <p key={s.id} className="mt-1"><a className="text-ink underline" href={s.finalUrl || s.url} target="_blank" rel="noreferrer">{s.title || s.url}</a>{s.error ? <span className="text-danger"> · {s.error}</span> : null}</p>)}
                  {(activeRun.claims ?? []).map((c: any) => (
                    <p key={c.id} className="mt-2 text-ink-secondary">• {c.claim} <span className="text-ink-tertiary">[{c.status} · sources {c.sourceIds?.length ?? 0}]</span></p>
                  ))}
                  {activeRun.report ? <pre className="mt-3 max-h-[340px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline bg-card p-3 text-[11px] text-ink-secondary">{activeRun.report}</pre> : null}
                </div>
              ) : null}
            </Card>
          </>
        ) : null}

        {tab === "connectors" ? (
          <>
            <Card title="Add a custom connector">
              <div className="grid gap-2 sm:grid-cols-4">
                <input className="ui-input" placeholder="Name" value={connForm.name} onChange={(e) => setConnForm({ ...connForm, name: e.target.value })} />
                <input className="ui-input" placeholder="Base URL (https://…)" value={connForm.baseUrl} onChange={(e) => setConnForm({ ...connForm, baseUrl: e.target.value })} />
                <select className="ui-input" value={connForm.authType} onChange={(e) => setConnForm({ ...connForm, authType: e.target.value })}>
                  <option value="none">No auth</option>
                  <option value="bearer">Bearer token</option>
                  <option value="api_key">API key header</option>
                  <option value="secret_ref">Vault secret reference</option>
                </select>
                <input className="ui-input" type="password" autoComplete="off" placeholder={connForm.authType === "secret_ref" ? "vault:<item id>" : "Token / API key"} value={connForm.authType === "secret_ref" ? connForm.secretRef : connForm.token} onChange={(e) => setConnForm({ ...connForm, [connForm.authType === "secret_ref" ? "secretRef" : "token"]: e.target.value })} />
              </div>
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !connForm.name.trim() || !connForm.baseUrl.trim()}
                onClick={() =>
                  run("conn-create", async () => {
                    const authType = connForm.authType === "secret_ref" ? "api_key" : connForm.authType;
                    const authConfig: Record<string, unknown> = {};
                    if (connForm.authType === "secret_ref") { authConfig.headerName = "Authorization"; authConfig.secretRef = connForm.secretRef; }
                    else if (connForm.authType === "bearer") authConfig.value = connForm.token;
                    else if (connForm.authType === "api_key") { authConfig.headerName = "X-API-Key"; authConfig.value = connForm.token; }
                    await api.createConnector({ name: connForm.name, baseUrl: connForm.baseUrl, authType, authConfig });
                    setConnForm({ name: "", baseUrl: "", authType: connForm.authType, token: "", secretRef: "" });
                    await loadConnectors();
                  }, "Connector created. Secrets stay on the server.")
                }
              >
                <Plus size={14} /> Create connector
              </button>
              <p className="mt-2 text-[12px] text-ink-tertiary">Connectors only call hosts in their allowlist. Actions are defined by the connector API; OAuth2 uses PKCE and single-use state.</p>
            </Card>
            <Card title={`Connectors (${connectors.length})`}>
              <div className="grid gap-2">
                {connectors.map((c) => (
                  <div key={c.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">{c.name} <span className="text-ink-tertiary">· {c.authType} · {c.status} · {c.actions.length} action{c.actions.length === 1 ? "" : "s"}</span></span>
                      <button type="button" className="ui-button" onClick={() => run(`ct-${c.id}`, async () => { const r = await api.testConnector(c.id); await loadConnectors(); notify(r.test?.message ?? r.test?.status ?? "Tested"); }, "")}>Test</button>
                      {c.authType === "oauth2" && c.oauth?.configured ? (
                        <button type="button" className="ui-button" onClick={() => run(`co-${c.id}`, async () => { const r = await api.oauthStart(c.id); window.location.assign(r.oauth.authorizeUrl); })}><ExternalLink size={13} /> Connect OAuth</button>
                      ) : null}
                      <button type="button" className="ui-button" onClick={() => run(`cd-${c.id}`, async () => { await api.deleteConnector(c.id); await loadConnectors(); }, "Connector deleted.")}><Trash2 size={13} /></button>
                    </div>
                    {c.lastError ? <p className="mt-1 text-danger">{c.lastError}</p> : null}
                    {c.actions.length ? (
                      <div className="mt-2 grid gap-1">
                        {c.actions.map((a: any) => (
                          <div key={a.key} className="flex flex-wrap items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-ink-secondary">{a.name} <span className="text-ink-tertiary">{a.method} {a.path} · {a.risk}</span></span>
                            <button type="button" className="ui-button" onClick={() => run(`ca-${c.id}-${a.key}`, async () => { const res = await api.runConnectorAction(c.id, a.key, {}); notify(`Action finished: ${res.result?.status ?? "done"}`); })}>Run</button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
                {connectors.length === 0 ? <p className="text-[12px] text-ink-tertiary">No connectors yet.</p> : null}
              </div>
            </Card>
            <Card title={`MCP apps (${mcpApps.length})`}>
              {mcpApps.map((a) => (
                <div key={a.id} className="mt-2 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <p className="font-medium text-ink">{a.title || a.name || a.uri}</p>
                  <p className="text-ink-tertiary">{a.serverName ?? a.serverId ?? ""} · {a.mimeType ?? ""}</p>
                </div>
              ))}
              {mcpApps.length === 0 ? <p className="text-[12px] text-ink-tertiary">MCP servers can expose app cards. Discovered cards appear here after a server test.</p> : null}
            </Card>
          </>
        ) : null}

        {tab === "vault" ? (
          <>
            <Card title="Add an Obsidian vault">
              <p className="mb-2 text-[12px] text-ink-tertiary">Use an absolute folder path outside the OpenCrew data folder. Layer folders default to company, projects and agents. OpenCrew never deletes notes on disk.</p>
              <div className="grid gap-2 sm:grid-cols-3">
                <input className="ui-input" placeholder="Vault name" value={vaultForm.name} onChange={(e) => setVaultForm({ ...vaultForm, name: e.target.value })} />
                <input className="ui-input" placeholder="Absolute folder path" value={vaultForm.path} onChange={(e) => setVaultForm({ ...vaultForm, path: e.target.value })} />
                <input className="ui-input" placeholder="Obsidian vault name (for links)" value={vaultForm.obsidianName} onChange={(e) => setVaultForm({ ...vaultForm, obsidianName: e.target.value })} />
              </div>
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !vaultForm.name.trim() || !vaultForm.path.trim()}
                onClick={() =>
                  run("vault-create", async () => {
                    const res = await api.createKnowledgeVault({ ...vaultForm });
                    setVaultForm({ name: "", path: "", obsidianName: "" });
                    await loadVaults();
                    setSelectedVault(res.vault.id);
                  }, "Knowledge vault connected and indexed.")
                }
              >
                <Plus size={14} /> Connect vault
              </button>
              <div className="mt-3 flex flex-wrap gap-2">
                {vaults.map((v) => (
                  <button key={v.id} type="button" onClick={() => { setSelectedVault(v.id); setVaultHits(null); setOpenDoc(null); }} className={`rounded-lg px-3 py-1.5 text-[12px] ${selectedVault === v.id ? "bg-ink text-app" : "border border-hairline bg-app text-ink-secondary"}`}>
                    {v.name} <span className="opacity-70">· {v.status}</span>
                  </button>
                ))}
              </div>
            </Card>
            {selectedVault ? (
              <>
                <Card title="Search and sync">
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("vault-sync", async () => { const r = await api.syncKnowledgeVault(selectedVault); await loadVaultDetail(selectedVault); notify(`Sync: ${r.result.indexed} new, ${r.result.externalEdits} external edits, ${r.result.missing} missing.`); })}><RefreshCw size={13} /> Sync now</button>
                    <input className="ui-input min-w-[200px] flex-1" placeholder="Search notes (full text)" value={vaultSearch} onChange={(e) => setVaultSearch(e.target.value)} />
                    <button type="button" className="ui-button" disabled={!vaultSearch.trim()} onClick={() => run("vault-search", async () => setVaultHits((await api.searchKnowledgeVault(selectedVault, vaultSearch)).hits))}><Search size={13} /> Search</button>
                    <button type="button" className="ui-button" onClick={() => run("vault-organize", async () => { await api.organizeKnowledgeVault(selectedVault); await loadVaultDetail(selectedVault); notify("Memory Manager proposals updated. Nothing moved yet."); })}>Find duplicates</button>
                    <button type="button" className="ui-button" onClick={() => run("vault-del", async () => { await api.deleteKnowledgeVault(selectedVault); setSelectedVault(""); await loadVaults(); }, "Vault removed from OpenCrew. Files stay on disk.")}><Trash2 size={13} /></button>
                  </div>
                  {vaultHits ? (
                    <div className="mt-2 text-[12px]">
                      {vaultHits.length === 0 ? <p className="text-ink-tertiary">No matching notes.</p> : vaultHits.map((h) => (
                        <button key={h.relPath} type="button" className="mt-1 block text-left text-ink underline" onClick={() => run(`open-${h.relPath}`, async () => { const r = await api.getKnowledgeNote(selectedVault, h.relPath); setOpenDoc({ path: h.relPath, content: r.content, hash: r.doc.contentHash }); })}>{h.title} <span className="text-ink-tertiary no-underline">· {h.relPath}</span></button>
                      ))}
                    </div>
                  ) : null}
                </Card>
                {openDoc ? (
                  <Card title={`Edit ${openDoc.path}`}>
                    <textarea className="ui-input min-h-[200px] w-full font-mono text-[12px]" value={openDoc.content} onChange={(e) => setOpenDoc({ ...openDoc, content: e.target.value })} />
                    <p className="mt-1 text-[11px] text-ink-tertiary">Hash {openDoc.hash.slice(0, 16)}… — saving uses optimistic locking. If the file changed on disk, your text is saved as a conflict copy instead of overwriting.</p>
                    <div className="mt-2 flex gap-2">
                      <button type="button" className="ui-button ui-button-primary" onClick={() => run("vault-write", async () => { const r = await api.writeKnowledgeDoc(selectedVault, { path: openDoc.path, content: openDoc.content, expectedHash: openDoc.hash }); setOpenDoc({ ...openDoc, hash: r.hash }); await loadVaultDetail(selectedVault); }, "Note saved.")}>Save note</button>
                      <button type="button" className="ui-button" onClick={() => setOpenDoc(null)}>Close</button>
                    </div>
                  </Card>
                ) : null}
                <Card title={`Notes (${vaultDocs.length})`}>
                  <div className="grid gap-1 text-[12px]">
                    {vaultDocs.map((d) => (
                      <button key={d.id} type="button" className="flex items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-app" onClick={() => run(`open-${d.relPath}`, async () => { const r = await api.getKnowledgeNote(selectedVault, d.relPath); setOpenDoc({ path: d.relPath, content: r.content, hash: r.doc.contentHash }); })}>
                        <span className="min-w-0 flex-1 truncate text-ink">{d.title || d.relPath}</span>
                        <span className="text-ink-tertiary">{d.relPath}{d.missing ? " · missing on disk" : ""}</span>
                      </button>
                    ))}
                    {vaultDocs.length === 0 ? <p className="text-ink-tertiary">No indexed notes yet. Run Sync.</p> : null}
                  </div>
                </Card>
                <Card title="Conflicts and cleanup proposals">
                  {conflicts.length === 0 && proposals.length === 0 ? <p className="text-[12px] text-ink-tertiary">No conflicts or pending proposals.</p> : null}
                  {conflicts.map((c) => (
                    <div key={c.id} className="mt-1 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-3 py-2 text-[12px]">
                      <span className="min-w-0 flex-1 truncate text-ink">{c.relPath} <span className="text-ink-tertiary">· copy: {c.conflictPath}</span></span>
                      <button type="button" className="ui-button" onClick={() => run(`conf-${c.id}`, async () => { await api.resolveKnowledgeConflict(selectedVault, c.id); await loadVaultDetail(selectedVault); }, "Conflict marked resolved.")}>Resolve</button>
                    </div>
                  ))}
                  {proposals.map((p) => (
                    <div key={p.id} className="mt-1 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-3 py-2 text-[12px]">
                      <span className="min-w-0 flex-1 truncate text-ink">{p.action === "proposal_move" ? `Move ${p.detail?.from} → ${p.detail?.to}` : `Archive duplicates of ${p.detail?.keep}`} <span className="text-ink-tertiary">· {p.status}</span></span>
                      {p.status === "pending" ? (
                        <>
                          <button type="button" className="ui-button ui-button-primary" onClick={() => run(`p-${p.id}`, async () => { await api.decideKnowledgeProposal(selectedVault, p.id, true); await loadVaultDetail(selectedVault); notify("Proposal applied."); })}>Approve</button>
                          <button type="button" className="ui-button" onClick={() => run(`pr-${p.id}`, async () => { await api.decideKnowledgeProposal(selectedVault, p.id, false); await loadVaultDetail(selectedVault); notify("Proposal rejected."); })}>Reject</button>
                        </>
                      ) : null}
                    </div>
                  ))}
                </Card>
              </>
            ) : null}
          </>
        ) : null}

        {tab === "versions" ? (
          <>
            <Card title="Artifact version history">
              <select className="ui-input w-full" value={versionArtifact} onChange={(e) => setVersionArtifact(e.target.value)}>
                <option value="">Choose an artifact…</option>
                {artifacts.map((a) => <option key={a.id} value={a.id}>{a.name} (v{a.version})</option>)}
              </select>
              {artifacts.length === 0 ? <p className="mt-2 text-[12px] text-ink-tertiary">No artifacts yet. Create or generate one first.</p> : null}
            </Card>
            {versionArtifact ? (
              <Card title={`Versions (${versions.length})`}>
                <div className="grid gap-2">
                  {versions.map((v, idx) => (
                    <div key={v.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 text-ink">v{v.version} {v.current ? "· current" : ""} {v.label ? `· ${v.label}` : ""} <span className="text-ink-tertiary">· {v.createdBy} · {v.size} bytes · {v.mime} · {new Date(v.createdAt).toLocaleString()}{v.sourceTool ? ` · ${v.sourceTool}` : ""}</span></span>
                        {!v.current ? <button type="button" className="ui-button" onClick={() => run(`restore-${v.id}`, async () => { await api.restoreArtifactVersion(versionArtifact, v.id); await loadVersions(versionArtifact); notify("Restored as a new version."); })}>Restore</button> : null}
                        <a className="ui-button" href={api.artifactVersionDownloadUrl(versionArtifact, v.id)}>Download</a>
                      </div>
                      {v.note ? <p className="mt-1 text-ink-secondary">{v.note}</p> : null}
                      {idx < versions.length - 1 ? (
                        <button type="button" className="ui-button mt-2" onClick={() => run(`diff-${v.id}`, async () => { const r = await api.getArtifactVersion(versionArtifact, v.id, versions[idx + 1].id); setVersionDiff(r.diff); })}>Compare with v{versions[idx + 1].version}</button>
                      ) : null}
                    </div>
                  ))}
                </div>
                {versionDiff ? (
                  <div className="mt-3 rounded-xl border border-hairline bg-card p-3 text-[12px]">
                    <p className="font-medium text-ink">Changes: v{versionDiff.from?.version} → v{versionDiff.to?.version}</p>
                    {versionDiff.type === "text" ? (
                      <>
                        <p className="mt-1 text-ink-tertiary">+{versionDiff.stats?.added ?? 0} added · -{versionDiff.stats?.removed ?? 0} removed</p>
                        <pre className="mt-2 max-h-[320px] overflow-auto whitespace-pre-wrap font-mono text-[11px]">
                          {(versionDiff.lines ?? []).map((l: any, i: number) => (
                            <div key={i} className={l.type === "add" ? "text-emerald-500" : l.type === "remove" ? "text-danger" : "text-ink-secondary"}>{l.type === "add" ? "+ " : l.type === "remove" ? "- " : "  "}{l.text}</div>
                          ))}
                        </pre>
                      </>
                    ) : <p className="mt-1 text-ink-secondary">{versionDiff.summary ?? "Binary content changed."}</p>}
                  </div>
                ) : null}
              </Card>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
