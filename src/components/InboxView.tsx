import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, Check, CheckCircle2, ExternalLink, Inbox as InboxIcon, RefreshCw, RotateCcw, Send, Trash2, X } from "lucide-react";
import type { Bot, InboxCounts, InboxItem } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";

function errMsg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

function fmtTime(ts: number | null | undefined): string {
  return ts ? new Date(ts).toLocaleString() : "—";
}

const KIND_LABEL: Record<string, string> = {
  approval: "Approval",
  failed_run: "Failed run",
  missed_routine: "Missed routine",
  routine_report: "Routine report",
  follow_up: "Follow-up",
  proposal: "Proposal",
  hiring: "Hiring",
  review_request: "Review",
  task_update: "Task",
  mention: "Mention",
  provider_failure: "Provider",
};

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind.replace(/_/g, " ");
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function NotificationSettings({ notify }: { notify: (m: string) => void }) {
  const [prefs, setPrefs] = useState<any | null>(null);
  const [subscriptions, setSubscriptions] = useState<any[]>([]);
  const [vapidKey, setVapidKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [permission, setPermission] = useState<string>(() => (typeof Notification !== "undefined" ? Notification.permission : "unsupported"));
  const [quietStart, setQuietStart] = useState("");
  const [quietEnd, setQuietEnd] = useState("");

  const load = useCallback(async () => {
    try {
      const [p, s] = await Promise.all([api.getNotificationPrefs(), api.pushSubscriptions()]);
      setPrefs(p.preferences);
      setQuietStart(p.preferences.quietStart ?? "");
      setQuietEnd(p.preferences.quietEnd ?? "");
      setSubscriptions(s.subscriptions);
      setVapidKey(s.vapidPublicKey ?? "");
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load notification settings."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function savePrefs(patch: Record<string, unknown>) {
    setBusy("prefs");
    setError(null);
    try {
      const res = await api.saveNotificationPrefs({ ...(prefs ?? {}), ...patch });
      setPrefs(res.preferences);
      setQuietStart(res.preferences.quietStart ?? "");
      setQuietEnd(res.preferences.quietEnd ?? "");
      notify("Notification preferences saved");
    } catch (err) {
      setError(errMsg(err, "Could not save notification preferences."));
    } finally {
      setBusy(null);
    }
  }

  async function requestBrowserPermission() {
    if (typeof Notification === "undefined") {
      setError("This browser does not support notifications.");
      return;
    }
    try {
      const p = await Notification.requestPermission();
      setPermission(p);
      if (p === "granted") {
        await savePrefs({ browser: true });
        notify("Browser notifications are allowed while OpenCrew is open.");
      } else {
        setInfo("Browser notification permission was not granted. You can change it in your browser site settings.");
      }
    } catch {
      setError("Could not request notification permission.");
    }
  }

  async function enablePush() {
    setBusy("push");
    setError(null);
    setInfo(null);
    try {
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || typeof Notification === "undefined") {
        throw new Error("This browser does not support Web Push. Use a current desktop or mobile browser on https or localhost.");
      }
      if (!window.isSecureContext) {
        throw new Error("Web Push needs https or localhost. Run OpenCrew over https (reverse proxy) or open it at http://127.0.0.1.");
      }
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== "granted") throw new Error("Notification permission was not granted, so Web Push cannot be enabled.");
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      let key = vapidKey;
      if (!key) {
        const s = await api.pushSubscriptions();
        key = s.vapidPublicKey;
        setVapidKey(key);
      }
      if (!key) throw new Error("The server did not return a VAPID public key.");
      const existing = await reg.pushManager.getSubscription();
      const sub = existing ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) as unknown as BufferSource }));
      const json = sub.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!json.endpoint || !p256dh || !auth) throw new Error("The browser returned an incomplete push subscription.");
      await api.subscribePush({ endpoint: json.endpoint, keys: { p256dh, auth }, label: navigator.userAgent.slice(0, 80) });
      await api.saveNotificationPrefs({ ...(prefs ?? {}), push: true });
      await load();
      notify("Web Push enabled on this browser.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : "Could not enable Web Push.");
    } finally {
      setBusy(null);
    }
  }

  async function revoke(id: string) {
    setBusy(id);
    setError(null);
    try {
      await api.revokePush(id);
      await load();
      notify("Push subscription revoked");
    } catch (err) {
      setError(errMsg(err, "Could not revoke the subscription."));
    } finally {
      setBusy(null);
    }
  }

  async function testPush(id?: string) {
    setBusy(id ?? "test");
    setError(null);
    try {
      const res = await api.testPush(id);
      notify(res.sent > 0 ? `Test push sent to ${res.sent} subscription(s).` : "No push was sent. Enable push and keep a subscription active.");
    } catch (err) {
      setError(errMsg(err, "Could not send the test notification."));
    } finally {
      setBusy(null);
    }
  }

  async function saveQuiet() {
    await savePrefs({ quietStart, quietEnd });
  }

  return (
    <div className="rounded-xl border border-hairline bg-card p-4">
      <h2 className="mb-1 flex items-center gap-1.5 text-[14px] font-medium text-ink">
        <Bell size={15} /> Notifications
      </h2>
      <p className="mb-3 text-[12px] text-ink-secondary">
        In-app inbox is always on. Browser notifications appear while this page is open. Web Push works through a service worker on https or localhost. Push payloads contain only a title, kind and link. They never contain message text or secrets.
      </p>
      {error ? (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger" role="alert">
          <X size={14} className="mt-0.5 shrink-0" /> <span>{error}</span>
        </div>
      ) : null}
      {info ? <p className="mb-2 rounded-lg border border-hairline bg-inset px-3 py-1.5 text-[12px] text-ink-secondary">{info}</p> : null}
      {prefs ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <label className="flex items-center gap-2 rounded-lg border border-hairline px-2.5 py-1.5 text-[12.5px] text-ink-secondary">
              <input type="checkbox" checked={Boolean(prefs.inApp)} onChange={(e) => void savePrefs({ inApp: e.target.checked })} disabled={busy === "prefs"} /> In-app inbox
            </label>
            <label className="flex items-center gap-2 rounded-lg border border-hairline px-2.5 py-1.5 text-[12.5px] text-ink-secondary">
              <input type="checkbox" checked={Boolean(prefs.browser)} onChange={(e) => void savePrefs({ browser: e.target.checked })} disabled={busy === "prefs"} /> Browser notifications (page open)
            </label>
            <label className="flex items-center gap-2 rounded-lg border border-hairline px-2.5 py-1.5 text-[12.5px] text-ink-secondary">
              <input type="checkbox" checked={Boolean(prefs.push)} onChange={(e) => void savePrefs({ push: e.target.checked })} disabled={busy === "prefs"} /> Web Push (background)
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
              Quiet hours start
              <input className="ui-input" type="time" value={quietStart} onChange={(e) => setQuietStart(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-[11.5px] text-ink-secondary">
              Quiet hours end
              <input className="ui-input" type="time" value={quietEnd} onChange={(e) => setQuietEnd(e.target.value)} />
            </label>
            <button type="button" className="ui-button ui-button-sm" onClick={() => void saveQuiet()} disabled={busy === "prefs"}>
              Save quiet hours
            </button>
            <span className="text-[11.5px] text-ink-tertiary">Leave both empty to disable quiet hours. Push is held during quiet hours; inbox items still appear.</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
            <span className="text-[12px] text-ink-secondary">
              Browser permission: <strong className="text-ink">{permission}</strong>
            </span>
            {permission !== "granted" ? (
              <button type="button" className="ui-button ui-button-sm" onClick={() => void requestBrowserPermission()}>
                <Bell size={13} /> Allow browser notifications
              </button>
            ) : null}
            <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => void enablePush()} disabled={busy === "push"}>
              <Bell size={13} /> {busy === "push" ? "Enabling…" : "Enable Web Push on this browser"}
            </button>
            <button type="button" className="ui-button ui-button-sm" onClick={() => void testPush()} disabled={busy === "test"}>
              <Send size={13} /> Send test push
            </button>
          </div>

          <div>
            <h3 className="mb-1.5 text-[12.5px] font-medium text-ink">Push subscriptions</h3>
            {subscriptions.length === 0 ? (
              <p className="flex items-center gap-1.5 text-[12px] text-ink-tertiary">
                <BellOff size={13} /> No push subscriptions yet.
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {subscriptions.map((s: any) => (
                  <div key={s.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline px-2.5 py-2 text-[12px]">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-[11.5px] text-ink">{s.endpointHost ?? "push endpoint"}</span>
                        {s.active ? <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10.5px] text-success">Active</span> : <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px] text-ink-tertiary">Revoked</span>}
                        {s.local ? <span className="rounded-full bg-ink/[0.07] px-2 py-0.5 text-[10.5px] text-ink-secondary">local test</span> : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-ink-tertiary">
                        <span>{s.label || "Browser"}</span>
                        <span>Added: {fmtTime(s.createdAt)}</span>
                        <span>Last used: {fmtTime(s.lastUsedAt)}</span>
                      </div>
                    </div>
                    {s.active ? (
                      <>
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void testPush(s.id)} disabled={busy === s.id}>
                          Test
                        </button>
                        <button type="button" className="ui-button ui-button-sm" onClick={() => void revoke(s.id)} disabled={busy === s.id}>
                          <Trash2 size={12} /> Revoke
                        </button>
                      </>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <p className="text-[12px] text-ink-tertiary">Loading notification settings…</p>
      )}
    </div>
  );
}

export function InboxView({
  bots,
  refreshKey,
  notify,
  onOpenDeepLink,
  compact = false,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (m: string) => void;
  onOpenDeepLink: (link: Record<string, any>) => void;
  compact?: boolean;
}) {
  const [filter, setFilter] = useState<"needs_you" | "for_info" | "done">("needs_you");
  const [items, setItems] = useState<InboxItem[]>([]);
  const [counts, setCounts] = useState<InboxCounts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listInbox(filter, 100);
      setItems(res.items);
      setCounts(res.counts);
      setError(null);
    } catch (err) {
      setError(errMsg(err, "Could not load the inbox."));
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function syncNow() {
    setBusy("sync");
    setError(null);
    try {
      const res = await api.syncInbox();
      await load();
      notify(res.result?.changed ? "Inbox updated from current state." : "Inbox is up to date.");
    } catch (err) {
      setError(errMsg(err, "Could not sync the inbox."));
    } finally {
      setBusy(null);
    }
  }

  async function act(id: string, action: "read" | "unread" | "done" | "restore" | "dismiss") {
    setBusy(id);
    setError(null);
    try {
      await api.inboxAction(id, action);
      await load();
    } catch (err) {
      setError(errMsg(err, "Could not update the inbox item."));
    } finally {
      setBusy(null);
    }
  }

  function open(item: InboxItem) {
    if (!item.read) void api.inboxAction(item.id, "read").catch(() => undefined);
    onOpenDeepLink(item.deepLink ?? {});
  }

  const tabs: { id: "needs_you" | "for_info" | "done"; label: string; count: number }[] = [
    { id: "needs_you", label: "Needs you", count: counts?.needsYou ?? 0 },
    { id: "for_info", label: "For info", count: counts?.forInfo ?? 0 },
    { id: "done", label: "Done", count: counts?.done ?? 0 },
  ];

  return (
    <section className={cn("flex min-h-0 flex-1 flex-col bg-app", compact ? "" : "")} aria-label="Inbox">
      {compact ? null : (
        <header className="shrink-0 border-b border-hairline px-4 py-3 md:px-6">
          <h1 className="flex items-center gap-2 text-[19px] font-semibold tracking-[-0.01em] text-ink">
            <InboxIcon size={19} /> Inbox
          </h1>
          <p className="mt-0.5 text-[12px] text-ink-tertiary">
            One place for approvals, failed runs, missed routines, due follow-ups, proposals, hiring and reviews. Items come from real state and resolve when the source is handled.
          </p>
        </header>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6">
        <div className="mx-auto flex max-w-[880px] flex-col gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex flex-wrap gap-1" role="tablist" aria-label="Inbox filters">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === t.id}
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] transition-colors",
                    filter === t.id ? "bg-ink text-app" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink",
                  )}
                  onClick={() => setFilter(t.id)}
                >
                  {t.label}
                  <span className={cn("rounded-full px-1.5 text-[10.5px] tabular-nums", filter === t.id ? "bg-app/20" : "bg-ink/[0.08]")}>{t.count}</span>
                </button>
              ))}
            </div>
            <span className="me-auto" />
            <button type="button" className="ui-button ui-button-sm" onClick={() => void syncNow()} disabled={busy === "sync"}>
              <RefreshCw size={13} /> Sync
            </button>
          </div>

          {error ? (
            <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger" role="alert">
              <X size={15} className="mt-0.5 shrink-0" /> <span>{error}</span>
            </div>
          ) : null}

          {loading && items.length === 0 ? <p className="rounded-xl border border-hairline bg-card p-4 text-[13px] text-ink-tertiary">Loading the inbox…</p> : null}
          {!loading && items.length === 0 ? (
            <div className="rounded-xl border border-hairline bg-card p-6 text-center">
              <CheckCircle2 size={22} className="mx-auto mb-2 text-success" />
              <p className="text-[13.5px] font-medium text-ink">
                {filter === "needs_you" ? "Nothing needs you right now." : filter === "for_info" ? "No updates for you." : "No done items yet."}
              </p>
              <p className="mt-0.5 text-[12px] text-ink-tertiary">OpenCrew checks approvals, runs, routines, follow-ups and more.</p>
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            {items.map((item) => (
              <article
                key={item.id}
                className={cn(
                  "rounded-xl border bg-card p-3",
                  item.read ? "border-hairline" : "border-accent/40",
                )}
              >
                <div className="flex flex-wrap items-start gap-2">
                  {!item.read && !item.done ? <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-accent" aria-label="Unread" /> : null}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={cn("rounded-full px-2 py-0.5 text-[10.5px]", item.type === "needs_you" ? "bg-warning/15 text-warning" : "bg-ink/[0.07] text-ink-secondary")}>{kindLabel(item.kind)}</span>
                      {item.done ? <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10.5px] text-success">{item.resolved ? "Resolved" : "Done"}</span> : null}
                      {item.done && item.resolved ? <span className="text-[11px] text-ink-tertiary">Source was handled.</span> : null}
                      <span className="text-[11px] tabular-nums text-ink-tertiary">{fmtTime(item.updatedAt || item.createdAt)}</span>
                    </div>
                    <h3 className="mt-1 break-words text-[13.5px] font-medium text-ink">{item.title}</h3>
                    {item.body ? <p className="mt-0.5 break-words text-[12.5px] leading-[18px] text-ink-secondary">{item.body}</p> : null}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {!item.done ? (
                    <button type="button" className="ui-button ui-button-primary ui-button-sm" onClick={() => open(item)}>
                      <ExternalLink size={13} /> Open
                    </button>
                  ) : null}
                  {!item.done ? (
                    item.read ? (
                      <button type="button" className="ui-button ui-button-sm" onClick={() => void act(item.id, "unread")} disabled={busy === item.id}>
                        Mark unread
                      </button>
                    ) : (
                      <button type="button" className="ui-button ui-button-sm" onClick={() => void act(item.id, "read")} disabled={busy === item.id}>
                        <Check size={13} /> Mark read
                      </button>
                    )
                  ) : null}
                  {!item.done ? (
                    <button type="button" className="ui-button ui-button-sm" onClick={() => void act(item.id, "done")} disabled={busy === item.id}>
                      <CheckCircle2 size={13} /> Done
                    </button>
                  ) : (
                    <button type="button" className="ui-button ui-button-sm" onClick={() => void act(item.id, "restore")} disabled={busy === item.id}>
                      <RotateCcw size={13} /> Restore
                    </button>
                  )}
                  {!item.done ? (
                    <button type="button" className="ui-button ui-button-sm" onClick={() => void act(item.id, "dismiss")} disabled={busy === item.id} title="Hide this item. The source item is not changed.">
                      Dismiss
                    </button>
                  ) : null}
                </div>
              </article>
            ))}
          </div>

          {compact ? null : <NotificationSettings notify={notify} />}
        </div>
      </div>
    </section>
  );
}
