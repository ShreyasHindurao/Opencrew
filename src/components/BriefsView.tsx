import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Eye, Play, Save, Sunrise } from "lucide-react";
import type { Bot, Brief, BriefSettings } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Field } from "./base";

export function BriefsView({
  bots,
  refreshKey,
  notify,
  onOpenThread,
}: {
  bots: Bot[];
  refreshKey: number;
  notify: (message: string) => void;
  onOpenThread: (botId: string, threadId: string) => void;
}) {
  const [briefs, setBriefs] = useState<Brief[]>([]);
  const [settings, setSettings] = useState<BriefSettings>({ enabled: false, time: "08:00", timezone: "UTC", chiefBotId: null });
  const [nextRunAt, setNextRunAt] = useState<number | null>(null);
  const [time, setTime] = useState("08:00");
  const [timezone, setTimezone] = useState("UTC");
  const [chiefBotId, setChiefBotId] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const active = bots.filter((b) => !b.deletedAt && !b.archived);
  const chief = active.find((b) => b.isChief) ?? null;

  useEffect(() => {
    api
      .getBriefs()
      .then((res) => {
        setBriefs(res.briefs);
        setSettings(res.settings);
        setNextRunAt(res.nextRunAt);
        setTime(res.settings.time);
        setTimezone(res.settings.timezone);
        setChiefBotId(res.settings.chiefBotId ?? "");
        setEnabled(res.settings.enabled);
      })
      .catch((err) => notify(err instanceof ApiError ? err.message : "Could not load briefs."));
  }, [refreshKey, notify]);

  async function save() {
    setBusy("save");
    try {
      const res = await api.saveBriefSettings({ enabled, time, timezone: timezone.trim() || "UTC", chiefBotId: chiefBotId || null });
      setSettings(res.settings);
      setNextRunAt(res.nextRunAt);
      notify(res.nextRunAt ? "Morning brief scheduled" : "Morning brief settings saved");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not save brief settings.");
    } finally {
      setBusy(null);
    }
  }

  async function doPreview() {
    setBusy("preview");
    try {
      const res = await api.previewBrief();
      setPreview(res.markdown);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not build a preview. Mark a Chief first.");
    } finally {
      setBusy(null);
    }
  }

  async function runNow() {
    setBusy("run");
    try {
      const res = await api.runBrief();
      setBriefs((prev) => [res.brief, ...prev]);
      notify("Morning brief created");
    } catch (err) {
      notify(err instanceof ApiError ? err.message : "Could not run the brief. Mark a Chief first.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="min-h-0 flex-1 overflow-y-auto bg-app" aria-label="Morning brief">
      <div className="mx-auto flex max-w-[820px] flex-col gap-6 px-4 py-6">
        <header className="flex items-center gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-ink text-app">
            <Sunrise size={17} />
          </span>
          <div>
            <h1 className="text-[18px] font-semibold tracking-[-0.01em] text-ink">Chief and morning brief</h1>
            <p className="text-[12px] text-ink-secondary">A daily brief with open tasks, due work, failed runs and recent completions.</p>
          </div>
        </header>

        <section className="rounded-2xl border border-hairline bg-card p-4">
          {!chief ? (
            <p className="mb-3 rounded-lg border border-hairline bg-app px-3 py-2 text-[12px] text-ink-secondary">
              No bot is marked as Chief yet. Open Organization, mark a bot with the Chief checkbox, then set the brief here.
            </p>
          ) : (
            <p className="mb-3 text-[12px] text-ink-secondary">
              Current Chief of Staff: <span className="font-medium text-ink">{chief.name}</span>
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Chief bot" hint="Used when no bot is marked Chief in Organization.">
              <select className="ui-input" value={chiefBotId} onChange={(e) => setChiefBotId(e.target.value)}>
                <option value="">Use the bot marked Chief</option>
                {active.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.isChief ? " (Chief)" : ""}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Time" hint="24-hour time in the chosen timezone.">
              <input className="ui-input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
            <Field label="Timezone" hint="IANA name such as UTC, Europe/Paris or America/New_York.">
              <input className="ui-input" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="UTC" />
            </Field>
            <div className="flex items-end pb-2">
              <label className="flex items-center gap-2 text-[13px] text-ink">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                Run the brief every day on schedule
              </label>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" className="ui-button ui-button-primary" onClick={() => void save()} disabled={busy !== null}>
              <Save size={14} /> {busy === "save" ? "Saving…" : "Save settings"}
            </button>
            <button type="button" className="ui-button" onClick={() => void doPreview()} disabled={busy !== null}>
              <Eye size={14} /> {busy === "preview" ? "Building…" : "Preview brief"}
            </button>
            <button type="button" className="ui-button" onClick={() => void runNow()} disabled={busy !== null}>
              <Play size={14} /> {busy === "run" ? "Running…" : "Run now"}
            </button>
            <span className="ms-auto text-[12px] text-ink-tertiary">
              {settings.enabled && nextRunAt ? `Next run: ${new Date(nextRunAt).toLocaleString()}` : "Schedule is off"}
            </span>
          </div>
        </section>

        {preview ? (
          <section className="rounded-2xl border border-hairline bg-card p-4">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-[13px] font-semibold text-ink">Preview (not saved)</h2>
              <button type="button" className="ui-button ui-button-sm" onClick={() => setPreview(null)}>
                Hide preview
              </button>
            </div>
            <div className="chat-md text-[13px]">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{preview}</ReactMarkdown>
            </div>
          </section>
        ) : null}

        <section className="flex flex-col gap-3">
          <h2 className="text-[13px] font-semibold text-ink">Saved briefs ({briefs.length})</h2>
          {briefs.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-hairline px-4 py-6 text-center text-[13px] text-ink-tertiary">
              No briefs yet. Use Run now to create the first one.
            </p>
          ) : null}
          {briefs.map((b) => (
            <article key={b.id} className="rounded-2xl border border-hairline bg-card p-4">
              <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px] text-ink-tertiary">
                <span>{new Date(b.createdAt).toLocaleString()}</span>
                <span>· {b.chiefName}</span>
                {b.threadId ? (
                  <button type="button" className="ui-button ui-button-sm ms-auto" onClick={() => onOpenThread(b.chiefBotId, b.threadId!)}>
                    Open in chat
                  </button>
                ) : null}
              </div>
              <div className="chat-md text-[13px]">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{b.content}</ReactMarkdown>
              </div>
            </article>
          ))}
        </section>
      </div>
    </section>
  );
}
