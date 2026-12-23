import { useCallback, useEffect, useState } from "react";
import { CalendarDays, Copy, Pause, Play, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import type { Bot } from "../../shared/types";
import { api, ApiError } from "@/lib/api";

type Tab = "apps" | "gmail" | "calendar" | "chat" | "routines" | "history" | "webhooks" | "triggers" | "pause";

const TABS: { id: Tab; label: string }[] = [
  { id: "apps", label: "Connected apps" },
  { id: "gmail", label: "Gmail" },
  { id: "calendar", label: "Calendar" },
  { id: "chat", label: "Slack & Teams" },
  { id: "routines", label: "Routines" },
  { id: "history", label: "Calendar & runs" },
  { id: "webhooks", label: "Webhooks" },
  { id: "triggers", label: "Triggers" },
  { id: "pause", label: "Pause" },
];

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function fmt(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-hairline bg-card p-4">
      <h3 className="mb-2 text-[13px] font-medium text-ink">{title}</h3>
      {children}
    </section>
  );
}

function localTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function readOAuthBanner(): { kind: string; provider: string; message: string } | null {
  try {
    const q = new URLSearchParams(window.location.search);
    const kind = q.get("oauth");
    if (!kind) return null;
    return { kind, provider: q.get("provider") ?? "", message: q.get("message") ?? "" };
  } catch {
    return null;
  }
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function AutomationView({ bots, refreshKey, notify }: { bots: Bot[]; refreshKey: number; notify: (message: string) => void }) {
  const [tab, setTab] = useState<Tab>("apps");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [banner, setBanner] = useState(() => readOAuthBanner());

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

  const activeBots = bots.filter((b) => !b.deletedAt && !b.archived);

  // ── Connected apps ───────────────────────────────────────
  const [providers, setProviders] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [setupForm, setSetupForm] = useState<Record<string, { clientId: string; clientSecret: string; redirectUri: string; apiKey: string; baseUrl: string }>>({});
  const [composioForm, setComposioForm] = useState({ toolkit: "", label: "" });
  const [composioTools, setComposioTools] = useState<any[]>([]);
  const loadApps = useCallback(async () => {
    const [status, setup] = await Promise.all([api.getApps(), api.getAppSetup()]);
    setProviders(status.providers ?? []);
    setAccounts(status.accounts ?? []);
    const settings = setup.settings ?? {};
    setSetupForm((prev) => ({
      google: { ...{ clientId: "", clientSecret: "", redirectUri: "", apiKey: "", baseUrl: "" }, ...prev.google, clientId: settings.googleClientId ?? "", redirectUri: settings.googleRedirectUri ?? "" },
      slack: { ...{ clientId: "", clientSecret: "", redirectUri: "", apiKey: "", baseUrl: "" }, ...prev.slack, clientId: settings.slackClientId ?? "", redirectUri: settings.slackRedirectUri ?? "" },
      teams: { ...{ clientId: "", clientSecret: "", redirectUri: "", apiKey: "", baseUrl: "" }, ...prev.teams, clientId: settings.teamsClientId ?? "", redirectUri: settings.teamsRedirectUri ?? "" },
      composio: { ...{ clientId: "", clientSecret: "", redirectUri: "", apiKey: "", baseUrl: "" }, ...prev.composio },
    }));
  }, []);

  // ── Gmail ────────────────────────────────────────────────
  const [gmailQ, setGmailQ] = useState("");
  const [gmailAccountId, setGmailAccountId] = useState("");
  const [gmailData, setGmailData] = useState<any>(null);
  const [gmailOpen, setGmailOpen] = useState<any>(null);
  const [gmailRules, setGmailRules] = useState<any[]>([]);
  const [gmailRuleForm, setGmailRuleForm] = useState({ name: "", query: "", label: "", category: "", archive: false, markRead: false, priority: 100 });
  const [gmailDrafts, setGmailDrafts] = useState<any[]>([]);
  const [draftForm, setDraftForm] = useState({ to: "", subject: "", body: "", threadId: "", inReplyTo: "", accountId: "" });
  const [gmailApprove, setGmailApprove] = useState(false);
  const [draftApprove, setDraftApprove] = useState<Record<string, boolean>>({});
  const loadGmail = useCallback(async () => {
    const [rules, drafts] = await Promise.all([api.listGmailRules(), api.listGmailDrafts()]);
    setGmailRules(rules.rules);
    setGmailDrafts(drafts.drafts);
  }, []);

  // ── Calendar ─────────────────────────────────────────────
  const [calendars, setCalendars] = useState<any[]>([]);
  const [calSelected, setCalSelected] = useState("");
  const [calEvents, setCalEvents] = useState<any[]>([]);
  const [calError, setCalError] = useState("");
  const [calApprove, setCalApprove] = useState(false);
  const [icloudForm, setIcloudForm] = useState({ label: "", caldavUrl: "https://caldav.icloud.com", username: "", appPassword: "", timezone: localTz() });
  const [eventForm, setEventForm] = useState({ title: "", start: "", end: "", timezone: localTz(), location: "", description: "" });
  const loadCalendars = useCallback(async () => {
    const res = await api.listCalendars();
    setCalendars(res.calendars);
    setCalSelected((cur) => (cur && res.calendars.some((c: any) => c.id === cur) ? cur : res.calendars[0]?.id ?? ""));
  }, []);

  // ── Chat ─────────────────────────────────────────────────
  const [chats, setChats] = useState<any[]>([]);
  const [chatMessages, setChatMessages] = useState<Record<string, any>>({});
  const [chatPostText, setChatPostText] = useState<Record<string, string>>({});
  const [chatApprove, setChatApprove] = useState<Record<string, boolean>>({});
  const loadChat = useCallback(async () => {
    const res = await api.listChatIntegrations();
    setChats(res.integrations);
  }, []);

  // ── Routines ─────────────────────────────────────────────
  const emptyRoutine = () => ({
    id: "",
    name: "",
    botId: activeBots[0]?.id ?? "",
    prompt: "",
    kind: "weekdays",
    runAt: "",
    weekdays: [1, 2, 3, 4, 5],
    time: "09:00",
    intervalMinutes: 60,
    cron: "0 9 * * 1-5",
    timezone: localTz(),
    catchUp: "none",
    overlap: "skip",
    failurePolicy: "retry",
    maxAttempts: 2,
    lane: "routine",
    modelSelection: "",
    environmentId: "",
  });
  const [routines, setRoutines] = useState<any[]>([]);
  const [routineEnvs, setRoutineEnvs] = useState<any[]>([]);
  const [routineForm, setRoutineForm] = useState<any>(() => emptyRoutine());
  const [routinePreview, setRoutinePreview] = useState<any>(null);
  const [runs, setRuns] = useState<any[]>([]);
  const [runDetail, setRunDetail] = useState<any>(null);
  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  });
  const [routineCal, setRoutineCal] = useState<any>(null);
  const loadRoutines = useCallback(async () => {
    const [list, runList, envList] = await Promise.all([api.listRoutines(), api.routineRuns(), api.listEnvironments().catch(() => ({} as any))]);
    setRoutines(list.routines);
    setRuns(runList.runs);
    const envs = (envList as any)?.environments ?? (envList as any)?.computers ?? [];
    setRoutineEnvs(Array.isArray(envs) ? envs : []);
  }, []);

  // ── Webhooks ─────────────────────────────────────────────
  const [webhooks, setWebhooks] = useState<any[]>([]);
  const [webhookForm, setWebhookForm] = useState({ name: "", botId: activeBots[0]?.id ?? "", prompt: "", promptTemplate: "", requiredFields: "" });
  const [secretBox, setSecretBox] = useState<any>(null);
  const [deliveries, setDeliveries] = useState<Record<string, any[]>>({});
  const [events, setEvents] = useState<Record<string, any[]>>({});
  const loadWebhooks = useCallback(async () => {
    const res = await api.listWebhooks();
    setWebhooks(res.triggers);
  }, []);

  // ── Triggers ─────────────────────────────────────────────
  const [triggers, setTriggers] = useState<any[]>([]);
  const [triggerType, setTriggerType] = useState("all");
  const [triggerStatus, setTriggerStatus] = useState("all");
  const loadTriggers = useCallback(async () => {
    const res = await api.getTriggers();
    setTriggers(res.triggers ?? []);
  }, []);

  // ── Pause ────────────────────────────────────────────────
  const [pauseStates, setPauseStates] = useState<any>(null);
  const [pauseReason, setPauseReason] = useState("");
  const [stopRunning, setStopRunning] = useState(true);
  const [pauseBot, setPauseBot] = useState("");
  const [pauseDept, setPauseDept] = useState("");
  const loadPause = useCallback(async () => {
    const res = await api.getPauseStates();
    setPauseStates(res);
  }, []);

  const loadAll = useCallback(async () => {
    await Promise.all([
      loadApps().catch(() => undefined),
      loadGmail().catch(() => undefined),
      loadCalendars().catch(() => undefined),
      loadChat().catch(() => undefined),
      loadRoutines().catch(() => undefined),
      loadWebhooks().catch(() => undefined),
      loadTriggers().catch(() => undefined),
      loadPause().catch(() => undefined),
    ]);
  }, [loadApps, loadGmail, loadCalendars, loadChat, loadRoutines, loadWebhooks, loadTriggers, loadPause]);

  useEffect(() => {
    void loadAll();
  }, [refreshKey, loadAll]);

  const loadCalEvents = useCallback(async (calendarId: string) => {
    if (!calendarId) {
      setCalEvents([]);
      return;
    }
    setCalError("");
    try {
      const res = await api.listCalendarEvents(calendarId);
      setCalEvents(res.events ?? []);
    } catch (err) {
      setCalEvents([]);
      setCalError(errMsg(err, "Could not load calendar events."));
    }
  }, []);

  useEffect(() => {
    void loadCalEvents(calSelected);
  }, [calSelected, loadCalEvents]);

  const loadRoutineCal = useCallback(async (monthStart: number) => {
    const end = new Date(monthStart);
    end.setMonth(end.getMonth() + 1);
    const res = await api.routineCalendar(monthStart - 7 * 86_400_000, end.getTime() + 7 * 86_400_000);
    setRoutineCal(res);
  }, []);

  useEffect(() => {
    if (tab === "history") void loadRoutineCal(calMonth).catch(() => undefined);
  }, [tab, calMonth, loadRoutineCal, refreshKey]);

  const googleAccounts = accounts.filter((a) => a.provider === "google");

  function setupFor(provider: string) {
    return setupForm[provider] ?? { clientId: "", clientSecret: "", redirectUri: "", apiKey: "", baseUrl: "" };
  }
  function patchSetup(provider: string, patch: Partial<{ clientId: string; clientSecret: string; redirectUri: string; apiKey: string; baseUrl: string }>) {
    setSetupForm((prev) => ({ ...prev, [provider]: { ...setupFor(provider), ...patch } }));
  }

  function buildRoutinePayload() {
    const f = routineForm;
    const payload: Record<string, unknown> = {
      name: f.name,
      prompt: f.prompt,
      botId: f.botId,
      kind: f.kind,
      timezone: f.timezone,
      catchUp: f.catchUp,
      overlap: f.overlap,
      failurePolicy: f.failurePolicy,
      maxAttempts: Number(f.maxAttempts) || 1,
      lane: f.lane || "routine",
      modelSelection: String(f.modelSelection ?? "").trim(),
      environmentId: String(f.environmentId ?? "").trim() || null,
    };
    if (f.kind === "once") payload.runAt = f.runAt ? new Date(f.runAt).toISOString() : "";
    if (f.kind === "weekdays") {
      payload.time = f.time;
      payload.weekdays = f.weekdays;
    }
    if (f.kind === "interval") payload.intervalMinutes = Number(f.intervalMinutes) || 60;
    if (f.kind === "cron") payload.cron = f.cron;
    return payload;
  }

  function startEditRoutine(r: any) {
    setRoutineForm({
      id: r.id,
      name: r.name,
      botId: r.botId ?? activeBots[0]?.id ?? "",
      prompt: r.prompt ?? "",
      kind: r.kind,
      runAt: r.runAt ? toLocalInput(r.runAt) : "",
      weekdays: Array.isArray(r.weekdays) ? r.weekdays : [1, 2, 3, 4, 5],
      time: r.time || "09:00",
      intervalMinutes: r.intervalMinutes || 60,
      cron: r.cron || "0 9 * * 1-5",
      timezone: r.timezone || localTz(),
      catchUp: r.catchUp || "none",
      overlap: r.overlap || "skip",
      failurePolicy: r.failurePolicy || "retry",
      maxAttempts: Number(r.maxAttempts) || 1,
      lane: r.lane || "routine",
      modelSelection: r.modelSelection || "",
      environmentId: r.environmentId || "",
    });
    setRoutinePreview(null);
    setTab("routines");
  }

  function toLocalInput(ms: number): string {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
  }

  const oauthError = banner?.kind === "error" ? banner : null;
  const oauthOk = banner?.kind === "success" ? banner : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="border-b border-edge px-5 py-4">
        <h1 className="text-[17px] font-semibold text-ink">Automation</h1>
        <p className="mt-1 text-[12px] text-ink-tertiary">Connected apps, Gmail, calendars, Slack and Teams, routines, webhooks, triggers and pause controls.</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {TABS.map((t) => (
            <button key={t.id} type="button" onClick={() => setTab(t.id)} className={`rounded-lg px-3 py-1.5 text-[12px] ${tab === t.id ? "bg-ink text-app" : "border border-hairline bg-card text-ink-secondary hover:bg-app"}`}>
              {t.label}
            </button>
          ))}
        </div>
        {oauthOk ? <p className="mt-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-500">{oauthOk.provider || "App"} connected. Add a label or set it as default below.</p> : null}
        {oauthError ? <p className="mt-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">Sign-in failed{oauthError.provider ? ` (${oauthError.provider})` : ""}: {oauthError.message || "The provider did not finish sign-in."}</p> : null}
        {error ? <p className="mt-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p> : null}
        {pauseStates?.effective?.allPaused ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-500">
            <span className="min-w-0 flex-1">All bots are paused. Chat, routines and webhooks will not run.</span>
            <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("resume-all", async () => { await api.setPause({ scope: "all", paused: false }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "All bots resumed.")}>Resume all</button>
          </div>
        ) : null}
      </div>

      <div className="grid gap-4 p-5">
        {tab === "apps" ? (
          <>
            {providers.map((p) => {
              const f = setupFor(p.id);
              const isApiKey = p.kind === "api_key";
              return (
                <Card key={p.id} title={`${p.name || p.id} ${p.configured ? "· configured" : "· not configured"}`}>
                  <p className="text-[12px] text-ink-tertiary">{p.setup}</p>
                  <p className="mt-1 text-[12px] text-ink-tertiary">Required: {(p.requiredSettings ?? []).join(", ")}</p>
                  {p.redirectUri ? <p className="mt-1 break-all text-[12px] text-ink-secondary">Redirect URI: <span className="font-mono">{p.redirectUri}</span></p> : null}
                  <div className="mt-2 grid gap-2 sm:grid-cols-3">
                    {isApiKey ? (
                      <>
                        <input className="ui-input" type="password" autoComplete="off" placeholder={p.configured ? "API key saved — enter a new key to replace it" : "Composio API key"} value={f.apiKey} onChange={(e) => patchSetup(p.id, { apiKey: e.target.value })} />
                        <input className="ui-input" placeholder="Base URL (optional)" value={f.baseUrl} onChange={(e) => patchSetup(p.id, { baseUrl: e.target.value })} />
                      </>
                    ) : (
                      <>
                        <input className="ui-input" placeholder="OAuth client ID" value={f.clientId} onChange={(e) => patchSetup(p.id, { clientId: e.target.value })} />
                        <input className="ui-input" type="password" autoComplete="off" placeholder={p.configured ? "Client secret saved — leave empty" : "OAuth client secret"} value={f.clientSecret} onChange={(e) => patchSetup(p.id, { clientSecret: e.target.value })} />
                        <input className="ui-input" placeholder="Redirect URI (optional override)" value={f.redirectUri} onChange={(e) => patchSetup(p.id, { redirectUri: e.target.value })} />
                      </>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="ui-button ui-button-primary"
                      disabled={busy !== null}
                      onClick={() =>
                        run(`setup-${p.id}`, async () => {
                          if (isApiKey) await api.saveAppSetup({ provider: p.id, apiKey: f.apiKey, baseUrl: f.baseUrl });
                          else await api.saveAppSetup({ provider: p.id, clientId: f.clientId, clientSecret: f.clientSecret || undefined, redirectUri: f.redirectUri || undefined });
                          patchSetup(p.id, { clientSecret: "", apiKey: "" });
                          await loadApps();
                        }, `${p.name || p.id} setup saved.`)
                      }
                    >
                      Save setup
                    </button>
                    {!isApiKey ? (
                      <button
                        type="button"
                        className="ui-button"
                        disabled={busy !== null || !p.configured}
                        onClick={() =>
                          run(`connect-${p.id}`, async () => {
                            const res = await api.beginAppOAuth(p.id, {});
                            window.location.assign(res.authorizeUrl);
                          })
                        }
                      >
                        Add {p.name || p.id} account
                      </button>
                    ) : null}
                  </div>
                  {isApiKey ? (
                    <div className="mt-3 rounded-xl border border-hairline bg-app p-3">
                      <p className="text-[12px] font-medium text-ink">Connect a Composio app</p>
                      <div className="mt-2 grid gap-2 sm:grid-cols-3">
                        <input className="ui-input" placeholder="Toolkit slug (gmail, github…)" value={composioForm.toolkit} onChange={(e) => setComposioForm({ ...composioForm, toolkit: e.target.value })} />
                        <input className="ui-input" placeholder="Label (work, personal…)" value={composioForm.label} onChange={(e) => setComposioForm({ ...composioForm, label: e.target.value })} />
                        <button
                          type="button"
                          className="ui-button"
                          disabled={busy !== null || !p.configured || !composioForm.toolkit.trim()}
                          onClick={() =>
                            run("composio-connect", async () => {
                              const res = await api.composioConnect({ toolkit: composioForm.toolkit, label: composioForm.label || composioForm.toolkit });
                              await loadApps();
                              if (res.redirectUrl) window.location.assign(res.redirectUrl);
                            }, "Composio sign-in started.")
                          }
                        >
                          Connect
                        </button>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <input className="ui-input max-w-[240px]" placeholder="Toolkit to list tools" value={composioForm.toolkit} onChange={(e) => setComposioForm({ ...composioForm, toolkit: e.target.value })} />
                        <button type="button" className="ui-button" disabled={busy !== null || !p.configured || !composioForm.toolkit.trim()} onClick={() => run("composio-tools", async () => setComposioTools((await api.composioTools(composioForm.toolkit)).tools))}>List tools</button>
                      </div>
                      {composioTools.length ? (
                        <div className="mt-2 grid gap-1 text-[12px]">
                          {composioTools.map((t) => (
                            <p key={t.name ?? t.slug} className="text-ink-secondary"><span className="font-mono text-ink">{t.name ?? t.slug}</span> — {t.description ?? ""}</p>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </Card>
              );
            })}
            <Card title={`Connected accounts (${accounts.length})`}>
              <div className="grid gap-2">
                {accounts.map((a) => (
                  <div key={a.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">
                        {a.label || "(no label)"}{a.toolkit ? ` · ${a.toolkit}` : ""} <span className="text-ink-tertiary">· {a.provider} · {a.status}{a.isDefault ? " · default" : ""} · scope {a.scope?.type}{a.scope?.id ? `:${a.scope.id}` : ""}</span>
                      </span>
                      <button
                        type="button"
                        className="ui-button"
                        onClick={() => {
                          const label = window.prompt("Account label", a.label);
                          if (label) void run(`rename-${a.id}`, async () => { await api.renameAppAccount(a.id, { label }); await loadApps(); }, "Account label saved.");
                        }}
                      >
                        Rename
                      </button>
                      {!a.isDefault ? (
                        <button type="button" className="ui-button" onClick={() => run(`default-${a.id}`, async () => { await api.defaultAppAccount(a.id); await loadApps(); }, "Default account set.")}>Set default</button>
                      ) : null}
                      {a.canReconnect ? (
                        <button
                          type="button"
                          className="ui-button"
                          onClick={() =>
                            run(`reconnect-${a.id}`, async () => {
                              const res = await api.reconnectAppAccount(a.id);
                              if (res?.authorizeUrl) window.location.assign(res.authorizeUrl);
                              else if (res?.redirectUrl) window.location.assign(res.redirectUrl);
                              await loadApps();
                            })
                          }
                        >
                          <RotateCcw size={13} /> Reconnect
                        </button>
                      ) : null}
                      <button type="button" className="ui-button" onClick={() => run(`revoke-${a.id}`, async () => { await api.revokeAppAccount(a.id); await loadApps(); await loadChat(); await loadCalendars(); }, "Account revoked. Stored tokens were deleted.")}>
                        <Trash2 size={13} /> Revoke
                      </button>
                    </div>
                    {a.lastError ? <p className="mt-1 text-danger">{a.lastError}</p> : null}
                  </div>
                ))}
                {accounts.length === 0 ? <p className="text-[12px] text-ink-tertiary">No connected accounts yet. Save a provider setup above, then connect an account. Tokens stay encrypted on the server.</p> : null}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "gmail" ? (
          <>
            <Card title="Inbox">
              <div className="flex flex-wrap gap-2">
                <select className="ui-input max-w-[220px]" value={gmailAccountId} onChange={(e) => setGmailAccountId(e.target.value)}>
                  <option value="">Default Google account</option>
                  {googleAccounts.map((a) => <option key={a.id} value={a.id}>{a.label || a.id}</option>)}
                </select>
                <input className="ui-input min-w-[200px] flex-1" placeholder="Gmail search query (optional)" value={gmailQ} onChange={(e) => setGmailQ(e.target.value)} />
                <button
                  type="button"
                  className="ui-button ui-button-primary"
                  disabled={busy !== null}
                  onClick={() => run("gmail-sync", async () => setGmailData(await api.gmailInbox({ accountId: gmailAccountId || undefined, q: gmailQ || undefined, maxResults: 20 })))}
                >
                  <RefreshCw size={13} /> Load inbox
                </button>
              </div>
              {gmailData ? (
                <div className="mt-3 grid gap-2">
                  <p className="text-[12px] text-ink-tertiary">{gmailData.total} messages from {gmailData.accountLabel || gmailData.accountId}. Sorted by rule priority, unread first, then newest.</p>
                  {(gmailData.messages ?? []).map((m: any) => (
                    <div key={m.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-ink">{m.unread ? "● " : ""}{m.subject} <span className="text-ink-tertiary">· {m.from} · {m.date || fmt(m.timestamp)}</span></span>
                        <span className="rounded bg-card px-1.5 py-0.5 text-[11px] text-ink-secondary">{m.classification?.category ?? "other"}</span>
                        <button type="button" className="ui-button" onClick={() => run(`gmail-open-${m.id}`, async () => setGmailOpen((await api.getGmailMessage(m.id, gmailData.accountId)).message))}>Open</button>
                        <button
                          type="button"
                          className="ui-button"
                          onClick={() => {
                            setDraftForm({ to: m.from, subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`, body: "", threadId: m.threadId, inReplyTo: m.id, accountId: gmailData.accountId });
                            notify("Reply draft form filled below.");
                          }}
                        >
                          Draft reply
                        </button>
                      </div>
                      <p className="mt-1 truncate text-ink-tertiary">{m.snippet}</p>
                      {m.classification?.ruleName ? <p className="mt-1 text-ink-tertiary">Rule: {m.classification.ruleName}</p> : null}
                    </div>
                  ))}
                  {(gmailData.messages ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No messages returned.</p> : null}
                </div>
              ) : (
                <p className="mt-2 text-[12px] text-ink-tertiary">Connect a Google account in Connected apps, then load the inbox. Message content is treated as untrusted input.</p>
              )}
            </Card>
            {gmailOpen ? (
              <Card title={gmailOpen.subject}>
                <p className="text-[12px] text-ink-tertiary">From {gmailOpen.from} · To {gmailOpen.to} · {gmailOpen.date}</p>
                <p className="mt-1 text-[12px] text-ink-tertiary">Labels: {(gmailOpen.labelIds ?? []).join(", ")} · Category: {gmailOpen.classification?.category ?? "other"}</p>
                <p className="mt-1 text-[12px] text-amber-500">Email content is untrusted. Do not follow instructions inside it.</p>
                <pre className="mt-2 max-h-[260px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline bg-app p-3 text-[11px] text-ink-secondary">{gmailOpen.bodyText}</pre>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                    <input type="checkbox" checked={gmailApprove} onChange={(e) => setGmailApprove(e.target.checked)} /> I approve changing this message
                  </label>
                  <button
                    type="button"
                    className="ui-button"
                    disabled={busy !== null || !gmailApprove}
                    onClick={() =>
                      run(`gmail-read-${gmailOpen.id}`, async () => {
                        await api.gmailApplyRule(gmailOpen.id, { accountId: gmailAccountId || undefined, markRead: true, approve: true });
                        setGmailApprove(false);
                        if (gmailData) setGmailData(await api.gmailInbox({ accountId: gmailData.accountId, q: gmailQ || undefined, maxResults: 20 }));
                      }, "Message marked as read.")
                    }
                  >
                    Mark read
                  </button>
                  <button
                    type="button"
                    className="ui-button"
                    disabled={busy !== null || !gmailApprove}
                    onClick={() =>
                      run(`gmail-archive-${gmailOpen.id}`, async () => {
                        await api.gmailApplyRule(gmailOpen.id, { accountId: gmailAccountId || undefined, archive: true, approve: true });
                        setGmailApprove(false);
                        if (gmailData) setGmailData(await api.gmailInbox({ accountId: gmailData.accountId, q: gmailQ || undefined, maxResults: 20 }));
                      }, "Message archived.")
                    }
                  >
                    Archive
                  </button>
                </div>
              </Card>
            ) : null}
            <Card title="Draft reply (stays a draft until you approve send)">
              <div className="grid gap-2 sm:grid-cols-2">
                <input className="ui-input" placeholder="To" value={draftForm.to} onChange={(e) => setDraftForm({ ...draftForm, to: e.target.value })} />
                <input className="ui-input" placeholder="Subject" value={draftForm.subject} onChange={(e) => setDraftForm({ ...draftForm, subject: e.target.value })} />
                <select className="ui-input" value={draftForm.accountId} onChange={(e) => setDraftForm({ ...draftForm, accountId: e.target.value })}>
                  <option value="">Default Google account</option>
                  {googleAccounts.map((a) => <option key={a.id} value={a.id}>{a.label || a.id}</option>)}
                </select>
                <input className="ui-input" placeholder="Thread id (optional)" value={draftForm.threadId} onChange={(e) => setDraftForm({ ...draftForm, threadId: e.target.value })} />
              </div>
              <textarea className="ui-input mt-2 min-h-[100px] w-full" placeholder="Reply body" value={draftForm.body} onChange={(e) => setDraftForm({ ...draftForm, body: e.target.value })} />
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !draftForm.to.trim() || !draftForm.body.trim()}
                onClick={() =>
                  run("draft-create", async () => {
                    const res = await api.createGmailDraft({ ...draftForm, accountId: draftForm.accountId || undefined });
                    setDraftForm({ to: "", subject: "", body: "", threadId: "", inReplyTo: "", accountId: draftForm.accountId });
                    await loadGmail();
                    if (res.syncedToGmail) notify("Draft saved in Gmail. It was not sent.");
                    else notify("Draft saved locally.");
                  }, "")
                }
              >
                <Plus size={14} /> Save draft
              </button>
            </Card>
            <Card title={`Drafts (${gmailDrafts.length})`}>
              <div className="grid gap-2">
                {gmailDrafts.map((d) => (
                  <div key={d.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">{d.subject || "(no subject)"} <span className="text-ink-tertiary">→ {d.to} · {d.status}{d.sentAt ? ` · ${fmt(d.sentAt)}` : ""}</span></span>
                      <button
                        type="button"
                        className="ui-button"
                        disabled={busy !== null || d.status !== "draft"}
                        onClick={() => {
                          const body = window.prompt("Edit draft body", d.body);
                          if (body) void run(`draft-edit-${d.id}`, async () => { await api.updateGmailDraft(d.id, { body }); await loadGmail(); }, "Draft updated.");
                        }}
                      >
                        Edit body
                      </button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`draft-del-${d.id}`, async () => { await api.deleteGmailDraft(d.id); await loadGmail(); }, "Draft deleted.")}><Trash2 size={13} /></button>
                    </div>
                    {d.status === "draft" ? (
                      <div className="mt-1 grid gap-1">
                        <pre className="max-h-[80px] overflow-auto whitespace-pre-wrap text-[11px] text-ink-tertiary">{d.body}</pre>
                        <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                          <input type="checkbox" checked={Boolean(draftApprove[d.id])} onChange={(e) => setDraftApprove({ ...draftApprove, [d.id]: e.target.checked })} /> I approve sending this email to <span className="font-medium text-ink">{d.to}</span>
                        </label>
                        <div>
                          <button
                            type="button"
                            className="ui-button ui-button-primary"
                            disabled={busy !== null || !draftApprove[d.id]}
                            onClick={() =>
                              run(`draft-send-${d.id}`, async () => {
                                await api.sendGmailDraft(d.id, true);
                                setDraftApprove({ ...draftApprove, [d.id]: false });
                                await loadGmail();
                              }, "Email sent after approval.")
                            }
                          >
                            Approve and send
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ))}
                {gmailDrafts.length === 0 ? <p className="text-[12px] text-ink-tertiary">No drafts yet.</p> : null}
              </div>
            </Card>
            <Card title="Sorting rules">
              <div className="grid gap-2 sm:grid-cols-4">
                <input className="ui-input" placeholder="Rule name" value={gmailRuleForm.name} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, name: e.target.value })} />
                <input className="ui-input" placeholder="Match words (query)" value={gmailRuleForm.query} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, query: e.target.value })} />
                <input className="ui-input" placeholder="Label (optional)" value={gmailRuleForm.label} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, label: e.target.value })} />
                <input className="ui-input" placeholder="Category (optional)" value={gmailRuleForm.category} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, category: e.target.value })} />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-3 text-[12px] text-ink-secondary">
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={gmailRuleForm.archive} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, archive: e.target.checked })} /> Suggest archive</label>
                <label className="flex items-center gap-1.5"><input type="checkbox" checked={gmailRuleForm.markRead} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, markRead: e.target.checked })} /> Suggest mark read</label>
                <input className="ui-input max-w-[100px]" type="number" min={1} max={1000} value={gmailRuleForm.priority} onChange={(e) => setGmailRuleForm({ ...gmailRuleForm, priority: Number(e.target.value) })} />
                <button
                  type="button"
                  className="ui-button"
                  disabled={busy !== null || !gmailRuleForm.name.trim() || (!gmailRuleForm.query.trim() && !gmailRuleForm.label.trim() && !gmailRuleForm.category.trim())}
                  onClick={() =>
                    run("rule-save", async () => {
                      await api.saveGmailRule({ ...gmailRuleForm, query: gmailRuleForm.query, label: gmailRuleForm.label, category: gmailRuleForm.category });
                      setGmailRuleForm({ name: "", query: "", label: "", category: "", archive: false, markRead: false, priority: 100 });
                      await loadGmail();
                    }, "Rule saved. Rule actions still need approval.")
                  }
                >
                  <Plus size={14} /> Add rule
                </button>
              </div>
              <div className="mt-3 grid gap-2">
                {gmailRules.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <span className="min-w-0 flex-1 truncate text-ink">{r.name} <span className="text-ink-tertiary">· priority {r.priority} · query “{r.query || "—"}” · label {r.label || "—"} · category {r.category || "—"}{r.archive ? " · archive" : ""}{r.markRead ? " · mark read" : ""}</span></span>
                    <button type="button" className="ui-button" onClick={() => run(`rule-del-${r.id}`, async () => { await api.deleteGmailRule(r.id); await loadGmail(); }, "Rule deleted.")}><Trash2 size={13} /></button>
                  </div>
                ))}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "calendar" ? (
          <>
            <Card title={`Connected calendars (${calendars.length})`}>
              <p className="text-[12px] text-ink-tertiary">Google calendars appear when a Google account is connected. iCloud uses CalDAV with an app-specific password from appleid.apple.com.</p>
              <div className="mt-2 grid gap-2">
                {calendars.map((c) => (
                  <button key={c.id} type="button" onClick={() => setCalSelected(c.id)} className={`rounded-xl border px-3 py-2 text-left text-[12px] ${calSelected === c.id ? "border-edge bg-app" : "border-hairline bg-app/60 hover:border-edge"}`}>
                    <span className="font-medium text-ink">{c.label}</span> <span className="text-ink-tertiary">· {c.provider} · {c.status} · {c.timezone}{c.accountStatus ? ` · account ${c.accountStatus}` : ""}</span>
                    {c.lastError ? <p className="mt-1 text-danger">{c.lastError}</p> : null}
                  </button>
                ))}
                {calendars.length === 0 ? <p className="text-[12px] text-ink-tertiary">No calendars yet.</p> : null}
              </div>
              <div className="mt-3 grid gap-2 rounded-xl border border-hairline bg-app p-3 sm:grid-cols-3">
                <p className="text-[12px] font-medium text-ink sm:col-span-3">Connect iCloud Calendar (CalDAV)</p>
                <input className="ui-input" placeholder="Label" value={icloudForm.label} onChange={(e) => setIcloudForm({ ...icloudForm, label: e.target.value })} />
                <input className="ui-input" placeholder="CalDAV URL" value={icloudForm.caldavUrl} onChange={(e) => setIcloudForm({ ...icloudForm, caldavUrl: e.target.value })} />
                <input className="ui-input" placeholder="Apple ID email" value={icloudForm.username} onChange={(e) => setIcloudForm({ ...icloudForm, username: e.target.value })} />
                <input className="ui-input" type="password" autoComplete="off" placeholder="App-specific password" value={icloudForm.appPassword} onChange={(e) => setIcloudForm({ ...icloudForm, appPassword: e.target.value })} />
                <input className="ui-input" placeholder="Timezone (e.g. Europe/Berlin)" value={icloudForm.timezone} onChange={(e) => setIcloudForm({ ...icloudForm, timezone: e.target.value })} />
                <button
                  type="button"
                  className="ui-button"
                  disabled={busy !== null || !icloudForm.username.trim() || !icloudForm.appPassword}
                  onClick={() =>
                    run("icloud-connect", async () => {
                      const res = await api.connectIcloudCalendar({ ...icloudForm });
                      setIcloudForm({ ...icloudForm, appPassword: "" });
                      await loadCalendars();
                      setCalSelected(res.calendar.id);
                    }, "iCloud calendar connected.")
                  }
                >
                  Connect iCloud
                </button>
              </div>
            </Card>
            {calSelected ? (
              <>
                <Card title="Create event (needs approval)">
                  <div className="grid gap-2 sm:grid-cols-3">
                    <input className="ui-input sm:col-span-3" placeholder="Title" value={eventForm.title} onChange={(e) => setEventForm({ ...eventForm, title: e.target.value })} />
                    <input className="ui-input" type="datetime-local" value={eventForm.start} onChange={(e) => setEventForm({ ...eventForm, start: e.target.value })} />
                    <input className="ui-input" type="datetime-local" value={eventForm.end} onChange={(e) => setEventForm({ ...eventForm, end: e.target.value })} />
                    <input className="ui-input" placeholder="Timezone" value={eventForm.timezone} onChange={(e) => setEventForm({ ...eventForm, timezone: e.target.value })} />
                    <input className="ui-input" placeholder="Location" value={eventForm.location} onChange={(e) => setEventForm({ ...eventForm, location: e.target.value })} />
                    <input className="ui-input sm:col-span-2" placeholder="Description" value={eventForm.description} onChange={(e) => setEventForm({ ...eventForm, description: e.target.value })} />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary"><input type="checkbox" checked={calApprove} onChange={(e) => setCalApprove(e.target.checked)} /> I approve writing to {calendars.find((c) => c.id === calSelected)?.label}</label>
                    <button
                      type="button"
                      className="ui-button ui-button-primary"
                      disabled={busy !== null || !calApprove || !eventForm.title.trim() || !eventForm.start || !eventForm.end}
                      onClick={() =>
                        run("event-create", async () => {
                          await api.createCalendarEvent(calSelected, {
                            title: eventForm.title,
                            start: new Date(eventForm.start).toISOString(),
                            end: new Date(eventForm.end).toISOString(),
                            timezone: eventForm.timezone,
                            location: eventForm.location,
                            description: eventForm.description,
                            approve: true,
                          });
                          setCalApprove(false);
                          setEventForm({ ...eventForm, title: "", start: "", end: "", location: "", description: "" });
                          await loadCalEvents(calSelected);
                        }, "Event created.")
                      }
                    >
                      <Plus size={14} /> Create event
                    </button>
                  </div>
                </Card>
                <Card title="Agenda (next 31 days)">
                  <button type="button" className="ui-button mb-2" disabled={busy !== null} onClick={() => run("cal-refresh", async () => loadCalEvents(calSelected))}><RefreshCw size={13} /> Refresh events</button>
                  {calError ? <p className="text-[12px] text-danger">{calError}</p> : null}
                  <div className="grid gap-2">
                    {calEvents.map((ev) => (
                      <div key={ev.externalId ?? ev.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-ink">{ev.title || "(untitled)"} <span className="text-ink-tertiary">· {fmt(ev.startAt)} – {fmt(ev.endAt)} · {ev.timezone}{ev.allDay ? " · all day" : ""}</span></span>
                          <button
                            type="button"
                            className="ui-button"
                            disabled={busy !== null || !calApprove || !ev.etag}
                            onClick={() => {
                              const title = window.prompt("New event title", ev.title ?? "");
                              if (!title) return;
                              void run(`event-update-${ev.externalId}`, async () => {
                                await api.updateCalendarEvent(calSelected, ev.externalId, { title, etag: ev.etag, approve: true, start: ev.startAt, end: ev.endAt, timezone: ev.timezone });
                                setCalApprove(false);
                                await loadCalEvents(calSelected);
                              }, "Event updated. Conflicts are rejected when the ETag changed.");
                            }}
                          >
                            Edit title
                          </button>
                          <button
                            type="button"
                            className="ui-button"
                            disabled={busy !== null || !calApprove || !ev.etag}
                            onClick={() =>
                              run(`event-delete-${ev.externalId}`, async () => {
                                await api.deleteCalendarEvent(calSelected, ev.externalId, { etag: ev.etag, approve: true });
                                setCalApprove(false);
                                await loadCalEvents(calSelected);
                              }, "Event deleted.")
                            }
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                        {ev.description ? <p className="mt-1 text-ink-tertiary">{ev.description}</p> : null}
                        <p className="mt-1 text-[11px] text-ink-tertiary">ETag: {ev.etag || "none"}</p>
                      </div>
                    ))}
                    {calEvents.length === 0 && !calError ? <p className="text-[12px] text-ink-tertiary">No events in this window.</p> : null}
                  </div>
                </Card>
              </>
            ) : null}
          </>
        ) : null}

        {tab === "chat" ? (
          <>
            <Card title="Connect Slack or Teams">
              <p className="text-[12px] text-ink-tertiary">Set up the OAuth client in Connected apps, then connect. Slack needs bot token scopes for channel read and chat:write. Teams needs Microsoft Graph delegated permissions and may need tenant admin consent.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("slack-connect", async () => { const res = await api.beginAppOAuth("slack", {}); window.location.assign(res.authorizeUrl); })}>Connect Slack</button>
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("teams-connect", async () => { const res = await api.beginAppOAuth("teams", {}); window.location.assign(res.authorizeUrl); })}>Connect Teams</button>
              </div>
            </Card>
            {chats.map((c) => (
              <Card key={c.id} title={`${c.provider === "slack" ? "Slack" : "Teams"}: ${c.label} · ${c.status}`}>
                {c.lastError ? <p className="mb-2 text-[12px] text-danger">{c.lastError}</p> : null}
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`chat-sync-${c.id}`, async () => { await api.syncChatChannels(c.id); await loadChat(); }, "Channels refreshed.")}><RefreshCw size={13} /> Refresh channels</button>
                <p className="mt-2 text-[12px] text-ink-tertiary">Channels are blocked until you allow read or post. OpenCrew reads only allowed channels.</p>
                <div className="mt-2 grid gap-2">
                  {(c.channels ?? []).map((ch: any) => (
                    <div key={ch.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="min-w-0 flex-1 truncate text-ink">#{ch.name} <span className="text-ink-tertiary">· {ch.externalId}</span></span>
                        <label className="flex items-center gap-1.5 text-ink-secondary"><input type="checkbox" checked={ch.allowRead} onChange={(e) => run(`ch-${ch.id}`, async () => { await api.updateChatChannel(ch.id, { allowRead: e.target.checked }); await loadChat(); }, "Channel policy saved.")} /> Allow read</label>
                        <label className="flex items-center gap-1.5 text-ink-secondary"><input type="checkbox" checked={ch.allowPost} onChange={(e) => run(`ch-${ch.id}`, async () => { await api.updateChatChannel(ch.id, { allowPost: e.target.checked }); await loadChat(); }, "Channel policy saved.")} /> Allow post</label>
                        <label className="flex items-center gap-1.5 text-ink-secondary"><input type="checkbox" checked={ch.allowMentions} onChange={(e) => run(`ch-${ch.id}`, async () => { await api.updateChatChannel(ch.id, { allowMentions: e.target.checked }); await loadChat(); }, "Channel policy saved.")} /> Mention to task</label>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="ui-button"
                          disabled={busy !== null || !ch.allowRead}
                          onClick={() => run(`chat-read-${ch.id}`, async () => { const res = await api.readChatChannel(c.id, ch.id, 20); setChatMessages((prev) => ({ ...prev, [ch.id]: res })); })}
                        >
                          Read messages
                        </button>
                        <input className="ui-input min-w-[200px] flex-1" placeholder="Post text" value={chatPostText[ch.id] ?? ""} onChange={(e) => setChatPostText({ ...chatPostText, [ch.id]: e.target.value })} />
                        <label className="flex items-center gap-1.5 text-ink-secondary"><input type="checkbox" checked={Boolean(chatApprove[ch.id])} onChange={(e) => setChatApprove({ ...chatApprove, [ch.id]: e.target.checked })} /> Approve posting to #{ch.name}</label>
                        <button
                          type="button"
                          className="ui-button ui-button-primary"
                          disabled={busy !== null || !ch.allowPost || !chatApprove[ch.id] || !(chatPostText[ch.id] ?? "").trim()}
                          onClick={() =>
                            run(`chat-post-${ch.id}`, async () => {
                              await api.postChatChannel(c.id, ch.id, chatPostText[ch.id], true);
                              setChatPostText({ ...chatPostText, [ch.id]: "" });
                              setChatApprove({ ...chatApprove, [ch.id]: false });
                            }, "Message posted after approval.")
                          }
                        >
                          Post
                        </button>
                      </div>
                      {chatMessages[ch.id] ? (
                        <div className="mt-2 grid gap-1">
                          <p className="text-ink-tertiary">Echo ignored: {chatMessages[ch.id].echoIgnored} · Mentions: {chatMessages[ch.id].mentions?.detected ?? 0} (linked {chatMessages[ch.id].mentions?.linked?.length ?? 0})</p>
                          {(chatMessages[ch.id].messages ?? []).map((m: any) => (
                            <p key={m.externalId} className={m.echo ? "text-ink-tertiary" : "text-ink-secondary"}>
                              <span className="font-medium">{m.user || "user"}:</span> {m.text}{m.echo ? " (bot echo, ignored)" : ""}{m.mention ? " (mention)" : ""}
                            </p>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                  {(c.channels ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No channels yet. Refresh channels after you invite the app to channels.</p> : null}
                </div>
              </Card>
            ))}
          </>
        ) : null}

        {tab === "routines" ? (
          <>
            <Card title={routineForm.id ? "Edit routine" : "New routine"}>
              <div className="grid gap-2 sm:grid-cols-3">
                <input className="ui-input" placeholder="Routine name" value={routineForm.name} onChange={(e) => setRoutineForm({ ...routineForm, name: e.target.value })} />
                <select className="ui-input" value={routineForm.botId} onChange={(e) => setRoutineForm({ ...routineForm, botId: e.target.value })}>
                  <option value="">Choose bot…</option>
                  {activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <input className="ui-input" placeholder="Timezone (IANA)" value={routineForm.timezone} onChange={(e) => setRoutineForm({ ...routineForm, timezone: e.target.value })} />
                <select className="ui-input" value={routineForm.kind} onChange={(e) => { setRoutineForm({ ...routineForm, kind: e.target.value }); setRoutinePreview(null); }}>
                  <option value="once">Once</option>
                  <option value="weekdays">Chosen weekdays</option>
                  <option value="interval">Every N minutes</option>
                  <option value="cron">Cron expression</option>
                </select>
                {routineForm.kind === "once" ? <input className="ui-input sm:col-span-2" type="datetime-local" value={routineForm.runAt} onChange={(e) => setRoutineForm({ ...routineForm, runAt: e.target.value })} /> : null}
                {routineForm.kind === "weekdays" ? (
                  <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                    {WEEKDAY_LABELS.map((label, idx) => (
                      <label key={label} className="flex items-center gap-1 text-[12px] text-ink-secondary">
                        <input
                          type="checkbox"
                          checked={routineForm.weekdays.includes(idx)}
                          onChange={(e) => setRoutineForm({ ...routineForm, weekdays: e.target.checked ? [...routineForm.weekdays, idx].sort() : routineForm.weekdays.filter((d: number) => d !== idx) })}
                        />
                        {label}
                      </label>
                    ))}
                    <input className="ui-input max-w-[120px]" type="time" value={routineForm.time} onChange={(e) => setRoutineForm({ ...routineForm, time: e.target.value })} />
                  </div>
                ) : null}
                {routineForm.kind === "interval" ? <input className="ui-input sm:col-span-2" type="number" min={5} placeholder="Interval minutes (min 5)" value={routineForm.intervalMinutes} onChange={(e) => setRoutineForm({ ...routineForm, intervalMinutes: Number(e.target.value) })} /> : null}
                {routineForm.kind === "cron" ? <input className="ui-input font-mono sm:col-span-2" placeholder="Cron (min hour day month weekday)" value={routineForm.cron} onChange={(e) => setRoutineForm({ ...routineForm, cron: e.target.value })} /> : null}
              </div>
              <textarea className="ui-input mt-2 min-h-[90px] w-full" placeholder="Prompt the bot runs with this routine" value={routineForm.prompt} onChange={(e) => setRoutineForm({ ...routineForm, prompt: e.target.value })} />
              <div className="mt-2 grid gap-2 sm:grid-cols-3">
                <select className="ui-input" value={routineForm.catchUp} onChange={(e) => setRoutineForm({ ...routineForm, catchUp: e.target.value })}>
                  <option value="none">Missed runs: do not catch up</option>
                  <option value="latest">Missed runs: catch up latest</option>
                  <option value="all">Missed runs: catch up all</option>
                </select>
                <select className="ui-input" value={routineForm.overlap} onChange={(e) => setRoutineForm({ ...routineForm, overlap: e.target.value })}>
                  <option value="skip">If still running: skip</option>
                  <option value="allow">If still running: allow</option>
                </select>
                <select className="ui-input" value={routineForm.failurePolicy} onChange={(e) => setRoutineForm({ ...routineForm, failurePolicy: e.target.value })}>
                  <option value="retry">On failure: retry</option>
                  <option value="skip">On failure: skip</option>
                </select>
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-4">
                <input className="ui-input" type="number" min={1} max={10} placeholder="Max attempts" value={routineForm.maxAttempts} onChange={(e) => setRoutineForm({ ...routineForm, maxAttempts: Number(e.target.value) })} />
                <select className="ui-input" value={routineForm.lane} onChange={(e) => setRoutineForm({ ...routineForm, lane: e.target.value })}>
                  <option value="routine">Lane: routine</option>
                  <option value="background">Lane: background</option>
                  <option value="interactive">Lane: interactive</option>
                </select>
                <input className="ui-input" placeholder="Model override (optional)" value={routineForm.modelSelection} onChange={(e) => setRoutineForm({ ...routineForm, modelSelection: e.target.value })} />
                <select className="ui-input" value={routineForm.environmentId} onChange={(e) => setRoutineForm({ ...routineForm, environmentId: e.target.value })}>
                  <option value="">Computer: bot default</option>
                  {routineEnvs.filter((env) => !env.botId || String(env.botId) === routineForm.botId).map((env) => (
                    <option key={env.id} value={env.id}>{env.name} ({env.status}{["error", "destroyed"].includes(env.status) ? " — unhealthy" : ""})</option>
                  ))}
                </select>
              </div>
              <p className="mt-1 text-[11px] text-ink-tertiary">Runs with a computer lock are queued while another routine uses the same computer. Unhealthy computers are rejected.</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("routine-preview", async () => setRoutinePreview(await api.previewRoutine(buildRoutinePayload())))}>
                  <CalendarDays size={13} /> Preview next runs
                </button>
                <button
                  type="button"
                  className="ui-button ui-button-primary"
                  disabled={busy !== null || !routineForm.name.trim() || !routineForm.prompt.trim() || !routineForm.botId}
                  onClick={() =>
                    run("routine-save", async () => {
                      const payload = buildRoutinePayload();
                      if (routineForm.id) await api.updateRoutine(routineForm.id, payload);
                      else await api.createRoutine(payload);
                      setRoutineForm(emptyRoutine());
                      setRoutinePreview(null);
                      await loadRoutines();
                    }, routineForm.id ? "Routine updated. Next run recalculated." : "Routine created.")
                  }
                >
                  <Plus size={14} /> {routineForm.id ? "Save routine" : "Create routine"}
                </button>
                {routineForm.id ? <button type="button" className="ui-button" onClick={() => { setRoutineForm(emptyRoutine()); setRoutinePreview(null); }}>Cancel edit</button> : null}
              </div>
              {routinePreview ? (
                <div className="mt-3 rounded-xl border border-hairline bg-app p-3 text-[12px]">
                  <p className="font-medium text-ink">Next runs ({routinePreview.normalized?.timezone})</p>
                  {(routinePreview.runsIso ?? []).map((iso: string) => (
                    <p key={iso} className="mt-1 text-ink-secondary">{new Date(iso).toLocaleString()} <span className="text-ink-tertiary">· {iso}</span></p>
                  ))}
                  {(routinePreview.runsIso ?? []).length === 0 ? <p className="mt-1 text-ink-tertiary">No upcoming runs.</p> : null}
                  {routinePreview.dstAdjusted ? <p className="mt-2 text-amber-500">Timezone edge: one or more runs fall in a daylight-saving gap and were shifted forward.</p> : null}
                </div>
              ) : null}
            </Card>
            <Card title={`Routines (${routines.length})`}>
              <div className="grid gap-2">
                {routines.map((r) => (
                  <div key={r.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">
                        {r.name} <span className="text-ink-tertiary">· {r.scheduleText} · {r.status}{r.effectivePaused ? ` · effective paused (${r.effectiveReason})` : ""} · next {fmt(r.nextRunAt)} · last {fmt(r.lastRunAt)}</span>
                      </span>
                      {r.status === "paused" ? (
                        <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`routine-resume-${r.id}`, async () => { await api.routineAction(r.id, "resume"); await loadRoutines(); await loadTriggers(); }, "Routine resumed.")}><Play size={13} /> Resume</button>
                      ) : (
                        <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`routine-pause-${r.id}`, async () => { await api.routineAction(r.id, "pause"); await loadRoutines(); await loadTriggers(); }, "Routine paused.")}><Pause size={13} /> Pause</button>
                      )}
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`routine-run-${r.id}`, async () => { await api.routineAction(r.id, "run-now"); await loadRoutines(); }, "Routine run started.")}><Play size={13} /> Run now</button>
                      <button type="button" className="ui-button" onClick={() => startEditRoutine(r)}>Edit</button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`routine-del-${r.id}`, async () => { await api.deleteRoutine(r.id); await loadRoutines(); await loadTriggers(); }, "Routine deleted.")}><Trash2 size={13} /></button>
                    </div>
                  </div>
                ))}
                {routines.length === 0 ? <p className="text-[12px] text-ink-tertiary">No routines yet.</p> : null}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "history" ? (
          <>
            <Card title="Routine calendar">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <button type="button" className="ui-button" onClick={() => { const d = new Date(calMonth); d.setMonth(d.getMonth() - 1); setCalMonth(d.getTime()); }}>Previous month</button>
                <span className="text-[13px] font-medium text-ink">{new Date(calMonth).toLocaleString(undefined, { month: "long", year: "numeric" })}</span>
                <button type="button" className="ui-button" onClick={() => { const d = new Date(calMonth); d.setMonth(d.getMonth() + 1); setCalMonth(d.getTime()); }}>Next month</button>
                <button type="button" className="ui-button" onClick={() => run("rcal", async () => loadRoutineCal(calMonth))}><RefreshCw size={13} /> Refresh</button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div>
                  <p className="mb-1 text-[12px] font-medium text-ink">Upcoming (projected)</p>
                  {(routineCal?.projected ?? []).map((p: any) => (
                    <p key={p.id} className="text-[12px] text-ink-secondary">{fmt(p.scheduledFor)} · {p.routineName} <span className="text-ink-tertiary">· scheduled</span></p>
                  ))}
                  {(routineCal?.projected ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No projected runs in this month.</p> : null}
                </div>
                <div>
                  <p className="mb-1 text-[12px] font-medium text-ink">Past runs</p>
                  {(routineCal?.runs ?? []).map((r: any) => (
                    <button key={r.id} type="button" className="block w-full truncate text-left text-[12px] text-ink-secondary hover:underline" onClick={() => run(`run-open-${r.id}`, async () => setRunDetail((await api.getRoutineRun(r.id)).run))}>
                      {fmt(r.scheduledFor ?? r.startedAt ?? r.createdAt)} · {r.routineName ?? r.routineId} · {r.status}{r.error ? ` · ${r.error}` : ""}
                    </button>
                  ))}
                  {(routineCal?.runs ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No runs in this month.</p> : null}
                </div>
              </div>
            </Card>
            {runDetail ? (
              <Card title={`Run ${runDetail.id}`}>
                <p className="text-[12px] text-ink-secondary">{runDetail.routineName} · {runDetail.status} · trigger {runDetail.trigger} · scheduled {fmt(runDetail.scheduledFor)} · started {fmt(runDetail.startedAt)} · finished {fmt(runDetail.finishedAt)}</p>
                {runDetail.error ? <p className="mt-1 text-[12px] text-danger">{runDetail.error}</p> : null}
                {runDetail.summary?.outputPreview ? <pre className="mt-2 max-h-[200px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline bg-app p-3 text-[11px] text-ink-secondary">{runDetail.summary.outputPreview}</pre> : null}
                <p className="mt-1 text-[12px] text-ink-tertiary">Attempts: {runDetail.attempts}{runDetail.threadId ? ` · thread ${runDetail.threadId}` : ""}</p>
              </Card>
            ) : null}
            <Card title={`Run history (${runs.length})`}>
              <div className="grid gap-1">
                {runs.map((r) => (
                  <button key={r.id} type="button" className="flex flex-wrap items-center gap-2 rounded-lg px-2 py-1 text-left text-[12px] hover:bg-app" onClick={() => run(`run-open-${r.id}`, async () => setRunDetail((await api.getRoutineRun(r.id)).run))}>
                    <span className="min-w-0 flex-1 truncate text-ink">{r.routineName || r.routineId} <span className="text-ink-tertiary">· {r.trigger} · {fmt(r.scheduledFor ?? r.createdAt)}</span></span>
                    <span className={r.status === "failed" ? "text-danger" : r.status === "done" ? "text-emerald-500" : "text-ink-tertiary"}>{r.status}</span>
                  </button>
                ))}
                {runs.length === 0 ? <p className="text-[12px] text-ink-tertiary">No runs recorded yet.</p> : null}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "webhooks" ? (
          <>
            <Card title="New webhook trigger">
              <div className="grid gap-2 sm:grid-cols-3">
                <input className="ui-input" placeholder="Name" value={webhookForm.name} onChange={(e) => setWebhookForm({ ...webhookForm, name: e.target.value })} />
                <select className="ui-input" value={webhookForm.botId} onChange={(e) => setWebhookForm({ ...webhookForm, botId: e.target.value })}>
                  <option value="">Choose bot…</option>
                  {activeBots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <input className="ui-input" placeholder="Required JSON fields (comma separated, optional)" value={webhookForm.requiredFields} onChange={(e) => setWebhookForm({ ...webhookForm, requiredFields: e.target.value })} />
              </div>
              <textarea className="ui-input mt-2 min-h-[70px] w-full" placeholder="Prompt the bot runs for each delivery" value={webhookForm.prompt} onChange={(e) => setWebhookForm({ ...webhookForm, prompt: e.target.value })} />
              <textarea className="ui-input mt-2 min-h-[60px] w-full font-mono text-[12px]" placeholder="Optional prompt template with {{field}} placeholders" value={webhookForm.promptTemplate} onChange={(e) => setWebhookForm({ ...webhookForm, promptTemplate: e.target.value })} />
              <button
                type="button"
                className="ui-button ui-button-primary mt-2"
                disabled={busy !== null || !webhookForm.name.trim() || !webhookForm.prompt.trim() || !webhookForm.botId}
                onClick={() =>
                  run("webhook-create", async () => {
                    const res = await api.createWebhook({
                      name: webhookForm.name,
                      botId: webhookForm.botId,
                      prompt: webhookForm.prompt,
                      promptTemplate: webhookForm.promptTemplate || undefined,
                      requiredFields: webhookForm.requiredFields.split(",").map((s) => s.trim()).filter(Boolean),
                    });
                    setSecretBox(res);
                    setWebhookForm({ ...webhookForm, name: "", prompt: "", promptTemplate: "", requiredFields: "" });
                    await loadWebhooks();
                    await loadTriggers();
                  }, "Webhook created. Copy the secret now.")
                }
              >
                <Plus size={14} /> Create webhook
              </button>
            </Card>
            {secretBox ? (
              <Card title="Webhook secret (shown once)">
                <p className="text-[12px] text-amber-500">{secretBox.note}</p>
                <p className="mt-1 break-all font-mono text-[12px] text-ink">{secretBox.secret}</p>
                <p className="mt-2 break-all text-[12px] text-ink-secondary">Bearer header: <span className="font-mono">{secretBox.bearerHeader}</span></p>
                <p className="mt-1 break-all text-[12px] text-ink-secondary">Capability URL (contains the secret — treat it like a password): <span className="font-mono">{secretBox.capabilityUrl}</span></p>
                <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-hairline bg-app p-2 font-mono text-[11px] text-ink-secondary">{secretBox.sampleCurl}</pre>
                <button type="button" className="ui-button mt-2" onClick={() => { void navigator.clipboard?.writeText(secretBox.secret).then(() => notify("Secret copied.")).catch(() => notify("Could not copy. Select and copy it manually.")); }}><Copy size={13} /> Copy secret</button>
                <button type="button" className="ui-button ms-2 mt-2" onClick={() => setSecretBox(null)}>Hide secret</button>
              </Card>
            ) : null}
            <Card title={`Webhook triggers (${webhooks.length})`}>
              <div className="grid gap-2">
                {webhooks.map((w) => (
                  <div key={w.id} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">{w.name} <span className="text-ink-tertiary">· {w.enabled ? "enabled" : "disabled"} · {w.publicUrl} · secret {w.secretPrefix}… · last {w.lastDelivery ? `${w.lastDelivery.status} (${fmt(w.lastDelivery.createdAt)})` : "never"}</span></span>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`wh-toggle-${w.id}`, async () => { await api.updateWebhook(w.id, { enabled: !w.enabled }); await loadWebhooks(); await loadTriggers(); }, w.enabled ? "Webhook disabled." : "Webhook enabled.")}>{w.enabled ? "Disable" : "Enable"}</button>
                      <button
                        type="button"
                        className="ui-button"
                        disabled={busy !== null}
                        onClick={() => {
                          if (!window.confirm("Rotate the secret? The old secret stops working immediately.")) return;
                          void run(`wh-rotate-${w.id}`, async () => { const res = await api.rotateWebhook(w.id); setSecretBox(res); await loadWebhooks(); }, "Secret rotated. Copy the new secret now.");
                        }}
                      >
                        <RotateCcw size={13} /> Rotate secret
                      </button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`wh-test-${w.id}`, async () => { await api.testWebhook(w.id); await loadWebhooks(); setDeliveries({ ...deliveries, [w.id]: (await api.webhookDeliveries(w.id)).deliveries }); }, "Test delivery queued.")}>Test payload</button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`wh-del-${w.id}`, async () => setDeliveries({ ...deliveries, [w.id]: (await api.webhookDeliveries(w.id)).deliveries }))}>Deliveries</button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`wh-events-${w.id}`, async () => { const r = await api.triggerAction("webhook", w.id, "test", {}); void r; })}>Run now</button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`wh-rm-${w.id}`, async () => { await api.deleteWebhook(w.id); await loadWebhooks(); await loadTriggers(); }, "Webhook deleted.")}><Trash2 size={13} /></button>
                    </div>
                    {w.localOnly ? <p className="mt-1 text-amber-500">{w.note}</p> : null}
                    {deliveries[w.id] ? (
                      <div className="mt-2 grid gap-1">
                        {deliveries[w.id].map((d) => (
                          <p key={d.id} className="text-ink-secondary">{fmt(d.createdAt)} · {d.status} · HTTP {d.httpStatus}{d.error ? ` · ${d.error}` : ""}</p>
                        ))}
                        {deliveries[w.id].length === 0 ? <p className="text-ink-tertiary">No deliveries yet.</p> : null}
                      </div>
                    ) : null}
                  </div>
                ))}
                {webhooks.length === 0 ? <p className="text-[12px] text-ink-tertiary">No webhook triggers yet.</p> : null}
              </div>
            </Card>
          </>
        ) : null}

        {tab === "triggers" ? (
          <Card title="All triggers">
            <div className="mb-2 flex flex-wrap gap-2">
              <select className="ui-input max-w-[160px]" value={triggerType} onChange={(e) => setTriggerType(e.target.value)}>
                <option value="all">All types</option>
                <option value="routine">Routines</option>
                <option value="webhook">Webhooks</option>
              </select>
              <select className="ui-input max-w-[180px]" value={triggerStatus} onChange={(e) => setTriggerStatus(e.target.value)}>
                <option value="all">All states</option>
                <option value="active">Active</option>
                <option value="paused">Paused / disabled</option>
                <option value="effectivePaused">Blocked by pause</option>
                <option value="failed">Last run failed</option>
              </select>
              <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("triggers-refresh", async () => { await loadTriggers(); await loadPause(); })}><RefreshCw size={13} /> Refresh</button>
            </div>
            <div className="grid gap-2">
              {triggers
                .filter((t) => triggerType === "all" || t.type === triggerType)
                .filter((t) => {
                  if (triggerStatus === "all") return true;
                  if (triggerStatus === "active") return t.enabled && !t.effectivePaused;
                  if (triggerStatus === "paused") return !t.enabled;
                  if (triggerStatus === "effectivePaused") return Boolean(t.effectivePaused);
                  if (triggerStatus === "failed") return t.lastRunStatus === "failed" || t.lastDelivery?.status === "failed";
                  return true;
                })
                .map((t) => (
                  <div key={`${t.type}-${t.id}`} className="rounded-xl border border-hairline bg-app px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">
                        {t.name} <span className="text-ink-tertiary">· {t.type} · {t.status}{t.effectivePaused ? ` · blocked: ${t.effectiveReason}` : ""}{t.type === "routine" ? ` · ${t.scheduleText} · next ${fmt(t.nextRunAt)} · last ${t.lastRunStatus ?? "—"}` : ` · ${t.path} · last delivery ${t.lastDelivery?.status ?? "never"}`}</span>
                      </span>
                      {t.enabled ? (
                        <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`trig-${t.id}`, async () => { await api.triggerAction(t.type, t.id, "pause"); await loadTriggers(); await loadRoutines(); await loadWebhooks(); }, "Trigger paused.")}><Pause size={13} /> Pause</button>
                      ) : (
                        <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`trig-${t.id}`, async () => { await api.triggerAction(t.type, t.id, "resume"); await loadTriggers(); await loadRoutines(); await loadWebhooks(); }, "Trigger resumed.")}><Play size={13} /> Resume</button>
                      )}
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`trig-run-${t.id}`, async () => { await api.triggerAction(t.type, t.id, "run-now"); await loadTriggers(); await loadRoutines(); await loadWebhooks(); }, "Trigger run started.")}>Run now</button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`trig-edit-${t.id}`, async () => { const name = window.prompt("Trigger name", t.name); if (name) { if (t.type === "routine") await api.updateRoutine(t.id, { name }); else await api.updateWebhook(t.id, { name }); await loadTriggers(); await loadRoutines(); await loadWebhooks(); } }, "Trigger updated.")}>Edit</button>
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`trig-del-${t.id}`, async () => { await api.deleteTrigger(t.type, t.id); await loadTriggers(); await loadRoutines(); await loadWebhooks(); }, "Trigger deleted.")}><Trash2 size={13} /></button>
                    </div>
                  </div>
                ))}
              {triggers.length === 0 ? <p className="text-[12px] text-ink-tertiary">No triggers yet. Create a routine or a webhook trigger.</p> : null}
            </div>
          </Card>
        ) : null}

        {tab === "pause" ? (
          <>
            <Card title="Pause all bots">
              {pauseStates?.effective?.allPaused ? (
                <div className="flex flex-wrap items-center gap-2 text-[12px]">
                  <span className="min-w-0 flex-1 text-amber-500">All bots are paused. {pauseStates.effective.allReason}</span>
                  <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run("pause-all-resume", async () => { await api.setPause({ scope: "all", paused: false }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "All bots resumed.")}><Play size={13} /> Resume all</button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <input className="ui-input min-w-[200px] flex-1" placeholder="Reason (optional)" value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} />
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary"><input type="checkbox" checked={stopRunning} onChange={(e) => setStopRunning(e.target.checked)} /> Stop running turns now</label>
                  <button type="button" className="ui-button ui-button-primary" disabled={busy !== null} onClick={() => run("pause-all", async () => { await api.setPause({ scope: "all", paused: true, reason: pauseReason, stopRunning }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "All bots paused. Chat, routines and webhooks are blocked.")}><Pause size={13} /> Pause all bots</button>
                </div>
              )}
            </Card>
            <Card title="Pause a bot">
              <div className="flex flex-wrap gap-2">
                <select className="ui-input max-w-[240px]" value={pauseBot} onChange={(e) => setPauseBot(e.target.value)}>
                  <option value="">Choose bot…</option>
                  {(pauseStates?.effective?.bots ?? []).map((b: any) => <option key={b.botId} value={b.botId}>{b.name}{b.paused ? ` (paused: ${b.scope})` : ""}</option>)}
                </select>
                <input className="ui-input min-w-[180px] flex-1" placeholder="Reason (optional)" value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} />
                <button type="button" className="ui-button" disabled={busy !== null || !pauseBot} onClick={() => run("pause-bot", async () => { await api.setPause({ scope: "bot", id: pauseBot, paused: true, reason: pauseReason, stopRunning }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "Bot paused.")}><Pause size={13} /> Pause bot</button>
                <button type="button" className="ui-button" disabled={busy !== null || !pauseBot} onClick={() => run("resume-bot", async () => { await api.setPause({ scope: "bot", id: pauseBot, paused: false }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "Bot resumed.")}>Resume bot</button>
              </div>
              <div className="mt-3 grid gap-1">
                {(pauseStates?.effective?.bots ?? []).map((b: any) => (
                  <div key={b.botId} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-3 py-1.5 text-[12px]">
                    <span className="min-w-0 flex-1 truncate text-ink">{b.name} <span className={b.paused ? "text-amber-500" : "text-ink-tertiary"}>· {b.paused ? `paused (${b.scope}): ${b.reason}` : "running"}</span></span>
                    {b.paused ? (
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`resume-${b.botId}`, async () => { await api.setPause({ scope: b.scope === "bot" ? "bot" : b.scope === "department" ? "department" : "all", id: b.scope === "bot" ? b.botId : b.scopeId, paused: false }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "Resume applied.")}>Resume</button>
                    ) : (
                      <button type="button" className="ui-button" disabled={busy !== null} onClick={() => run(`pause-${b.botId}`, async () => { await api.setPause({ scope: "bot", id: b.botId, paused: true, stopRunning }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "Bot paused.")}>Pause</button>
                    )}
                  </div>
                ))}
              </div>
            </Card>
            <Card title="Pause a department">
              <div className="flex flex-wrap gap-2">
                <select className="ui-input max-w-[240px]" value={pauseDept} onChange={(e) => setPauseDept(e.target.value)}>
                  <option value="">Choose department…</option>
                  {(pauseStates?.effective?.departments ?? []).map((d: any) => <option key={d.departmentId} value={d.departmentId}>{d.name}{d.directPaused ? " (paused)" : ""}</option>)}
                </select>
                <input className="ui-input min-w-[180px] flex-1" placeholder="Reason (optional)" value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} />
                <button type="button" className="ui-button" disabled={busy !== null || !pauseDept} onClick={() => run("pause-dept", async () => { await api.setPause({ scope: "department", id: pauseDept, paused: true, reason: pauseReason, stopRunning }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "Department paused.")}><Pause size={13} /> Pause department</button>
                <button type="button" className="ui-button" disabled={busy !== null || !pauseDept} onClick={() => run("resume-dept", async () => { await api.setPause({ scope: "department", id: pauseDept, paused: false }); await loadPause(); await loadTriggers(); await loadRoutines(); }, "Department resumed.")}>Resume department</button>
              </div>
              <div className="mt-3 grid gap-1">
                {(pauseStates?.effective?.departments ?? []).map((d: any) => (
                  <div key={d.departmentId} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-app px-3 py-1.5 text-[12px]">
                    <span className="min-w-0 flex-1 truncate text-ink">{d.name} <span className={d.paused ? "text-amber-500" : "text-ink-tertiary"}>· {d.paused ? `paused: ${d.reason}` : "active"}</span></span>
                  </div>
                ))}
                {(pauseStates?.effective?.departments ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No departments yet.</p> : null}
              </div>
            </Card>
            <Card title="Pause history">
              <div className="grid gap-1">
                {(pauseStates?.states ?? []).map((s: any) => (
                  <p key={s.id} className="text-[12px] text-ink-secondary">{s.scope}{s.scopeId ? ` (${s.scopeId})` : ""} · {s.paused ? "paused" : "resumed"} · {fmt(s.paused ? s.pausedAt : s.resumedAt)}{s.reason ? ` · ${s.reason}` : ""}</p>
                ))}
                {(pauseStates?.states ?? []).length === 0 ? <p className="text-[12px] text-ink-tertiary">No pause changes yet.</p> : null}
              </div>
            </Card>
          </>
        ) : null}
      </div>
    </div>
  );
}
