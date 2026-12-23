import { useEffect, useState } from "react";
import { ArrowLeft, Check, Download, Loader2, Sparkles, Wand2 } from "lucide-react";
import type { Bot, BotPreset, ToolCatalogItem, WizardOptions } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { Avatar, Field, Modal } from "./base";
import { ModelSelect, modelRef, useModels } from "./ModelPicker";

const COLORS = ["blue", "green", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"];

function msg(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

export function BotWizard({
  onClose,
  onCreated,
  notify,
}: {
  onClose: () => void;
  onCreated: (bot: Bot) => void;
  notify: (message: string) => void;
}) {
  const [mode, setMode] = useState<"wizard" | "presets">("wizard");
  return (
    <Modal
      title={mode === "wizard" ? "New bot wizard" : "Preset bots"}
      subtitle={
        mode === "wizard"
          ? "Describe the role. A model writes setup choices. Review and edit them. Nothing is created until you confirm."
          : "Start from an original OpenCrew template. The installed bot is a normal editable copy."
      }
      onClose={onClose}
      wide
    >
      <div className="mb-4 flex gap-1 rounded-xl bg-ink/[0.05] p-1" role="tablist" aria-label="Bot creation mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "wizard"}
          className={cn("flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px]", mode === "wizard" ? "bg-card text-ink shadow-sm" : "text-ink-secondary")}
          onClick={() => setMode("wizard")}
        >
          <Wand2 size={14} /> AI wizard
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "presets"}
          className={cn("flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px]", mode === "presets" ? "bg-card text-ink shadow-sm" : "text-ink-secondary")}
          onClick={() => setMode("presets")}
        >
          <Sparkles size={14} /> Preset gallery
        </button>
      </div>
      {mode === "wizard" ? <WizardFlow onClose={onClose} onCreated={onCreated} notify={notify} /> : <PresetGallery onCreated={onCreated} notify={notify} />}
    </Modal>
  );
}

function WizardFlow({ onClose, onCreated, notify }: { onClose: () => void; onCreated: (bot: Bot) => void; notify: (m: string) => void }) {
  const [step, setStep] = useState<"describe" | "edit" | "preview">("describe");
  const [role, setRole] = useState("");
  const [description, setDescription] = useState("");
  const [context, setContext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [generatedBy, setGeneratedBy] = useState("");
  const [options, setOptions] = useState<WizardOptions | null>(null);
  const [catalog, setCatalog] = useState<ToolCatalogItem[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string; description: string }[]>([]);
  const { models } = useModels(true);

  useEffect(() => {
    api
      .getToolCatalog()
      .then((res) => {
        setCatalog(res.tools);
        setGroups(res.groups);
      })
      .catch(() => undefined);
  }, []);

  const generatedModelLabel = options?.model ? (models.find((m) => modelRef(m) === options.model)?.displayName ?? options.model) : "";

  async function generate() {
    if (!role.trim() && !description.trim()) {
      setError("Describe the bot role or goal first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.generateSetupOptions({ role: role.trim(), description: description.trim(), workspaceContext: context.trim() || undefined });
      setOptions(res.result.options);
      setWarning(res.result.warning);
      setGeneratedBy(res.result.model);
      setStep("edit");
    } catch (err) {
      setError(msg(err, "Could not generate setup choices."));
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    if (!options) return;
    if (!options.name.trim()) {
      setError("A bot needs a name.");
      return;
    }
    if (!options.model) {
      setError("Choose a model before you create the bot.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const soul = [options.soul.trim(), options.starterInstructions.trim() ? `Starter instructions:\n${options.starterInstructions.trim()}` : ""]
        .filter(Boolean)
        .join("\n\n");
      const res = await api.createBot({
        name: options.name.trim(),
        role: options.role.trim(),
        description: options.title.trim() || options.role.trim(),
        personality: options.personality.trim(),
        soul,
        avatarColor: options.avatarColor || "blue",
        model: options.model,
      });
      const bot = res.bot;
      try {
        if (options.toolGroups.length > 0) await api.saveBotPermissions(bot.id, { toolGroups: options.toolGroups });
        if (options.tools.length > 0) {
          const view = await api.getBotTools(bot.id);
          const known = new Set(view.tools.map((t) => t.name));
          for (const tool of options.tools) {
            if (known.has(tool)) await api.setBotTool(bot.id, tool, true);
          }
        }
      } catch {
        notify("Bot created, but some suggested permissions could not be applied. Open Permissions to set them.");
      }
      notify(`${bot.name} created`);
      onCreated(bot);
    } catch (err) {
      setError(msg(err, "Could not create the bot."));
      setBusy(false);
    }
  }

  function setOpt<K extends keyof WizardOptions>(key: K, value: WizardOptions[K]) {
    setOptions((cur) => (cur ? { ...cur, [key]: value } : cur));
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      {step === "describe" ? (
        <>
          <Field label="What role should the bot have?" hint="For example: research analyst, code reviewer, release manager.">
            <input className="ui-input" value={role} onChange={(e) => setRole(e.target.value)} placeholder="Research analyst" maxLength={120} />
          </Field>
          <Field label="What should it do?" hint="Goals, audience, output style, things to avoid.">
            <textarea
              className="ui-input min-h-[110px] resize-y"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Find reliable sources, compare them and write short briefs with citations."
              maxLength={2000}
            />
          </Field>
          <Field label="Workspace context (optional)" hint="Team, tools, folder names or rules the model should know.">
            <input className="ui-input" value={context} onChange={(e) => setContext(e.target.value)} placeholder="Small docs team. We use Markdown files in the team folder." maxLength={1000} />
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="max-w-[420px] text-[12px] text-ink-tertiary">
              The wizard needs a working model. If none is set up, open Settings → Providers first, then come back.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="ui-button ui-button-sm"
                onClick={() => {
                  onClose();
                }}
              >
                Open Settings later
              </button>
              <button type="button" className="ui-button ui-button-primary" onClick={() => void generate()} disabled={busy}>
                {busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                {busy ? "Generating…" : "Generate choices"}
              </button>
            </div>
          </div>
        </>
      ) : null}

      {step === "edit" && options ? (
        <>
          {warning ? (
            <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-warning" role="status">
              {warning}
            </p>
          ) : null}
          <p className="text-[12px] text-ink-tertiary">
            Written by <span className="font-mono">{generatedModelLabel || generatedBy}</span>. Edit any field before you continue. No bot exists yet.
          </p>
          <div className="flex items-center gap-3">
            <Avatar name={options.name || "?"} color={options.avatarColor || "blue"} size={44} />
            <div className="min-w-0 flex-1">
              <Field label="Avatar colour">
                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Avatar colour">
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      role="radio"
                      aria-checked={options.avatarColor === c}
                      aria-label={c}
                      title={c}
                      onClick={() => setOpt("avatarColor", c)}
                      className={`h-6 w-6 rounded-full border-2 ${options.avatarColor === c ? "scale-110 border-ink" : "border-transparent"}`}
                      style={{ background: `var(--identity-${c})` }}
                    />
                  ))}
                </div>
              </Field>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Name">
              <input className="ui-input" value={options.name} onChange={(e) => setOpt("name", e.target.value)} maxLength={80} />
            </Field>
            <Field label="Role">
              <input className="ui-input" value={options.role} onChange={(e) => setOpt("role", e.target.value)} maxLength={80} />
            </Field>
          </div>
          <Field label="One line title">
            <input className="ui-input" value={options.title} onChange={(e) => setOpt("title", e.target.value)} maxLength={200} />
          </Field>
          <Field label="Personality">
            <input className="ui-input" value={options.personality} onChange={(e) => setOpt("personality", e.target.value)} maxLength={300} />
          </Field>
          <Field label="Soul and instructions">
            <textarea className="ui-input min-h-[110px] resize-y font-mono text-[12px] leading-[18px]" value={options.soul} onChange={(e) => setOpt("soul", e.target.value)} maxLength={8000} />
          </Field>
          <Field label="Starter instructions" hint="Added after the soul, so the bot knows what to do on the first message.">
            <textarea className="ui-input min-h-[70px] resize-y text-[12.5px]" value={options.starterInstructions} onChange={(e) => setOpt("starterInstructions", e.target.value)} maxLength={2000} />
          </Field>
          <Field label="Model" hint="The bot uses this model for its turns.">
            <ModelSelect value={options.model} onChange={(ref) => setOpt("model", ref)} emptyLabel="Choose a model" />
          </Field>
          <fieldset>
            <legend className="mb-1.5 text-[12px] font-medium text-ink-secondary">Tool groups</legend>
            <div className="flex flex-wrap gap-2">
              {groups.map((g) => {
                const on = options.toolGroups.includes(g.id);
                return (
                  <label key={g.id} className={cn("flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px]", on ? "border-accent-border bg-accent/10 text-ink" : "border-hairline bg-card text-ink-secondary")} title={g.description}>
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) => setOpt("toolGroups", e.target.checked ? [...options.toolGroups, g.id] : options.toolGroups.filter((x) => x !== g.id))}
                    />
                    {g.name}
                  </label>
                );
              })}
            </div>
            <p className="mt-1 text-[11px] text-ink-tertiary">No group selected means all groups stay available. Individual tools still follow approval rules.</p>
          </fieldset>
          <fieldset>
            <legend className="mb-1.5 text-[12px] font-medium text-ink-secondary">Suggested tools ({options.tools.length})</legend>
            <div className="flex max-h-[130px] flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-hairline bg-card p-2">
              {catalog.map((t) => {
                const on = options.tools.includes(t.name);
                return (
                  <button
                    key={t.name}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setOpt("tools", on ? options.tools.filter((x) => x !== t.name) : [...options.tools, t.name])}
                    className={cn("rounded-md px-2 py-0.5 font-mono text-[11px]", on ? "bg-ink text-app" : "bg-ink/[0.06] text-ink-secondary hover:bg-ink/[0.1]")}
                    title={t.description}
                  >
                    {t.name}
                  </button>
                );
              })}
              {catalog.length === 0 ? <span className="text-[12px] text-ink-tertiary">No tools loaded.</span> : null}
            </div>
          </fieldset>
          <div className="flex items-center justify-between gap-2">
            <button type="button" className="ui-button" onClick={() => setStep("describe")} disabled={busy}>
              <ArrowLeft size={14} /> Back
            </button>
            <button type="button" className="ui-button ui-button-primary" onClick={() => setStep("preview")} disabled={busy || !options.name.trim() || !options.model}>
              Preview <Check size={14} />
            </button>
          </div>
        </>
      ) : null}

      {step === "preview" && options ? (
        <>
          <div className="rounded-2xl border border-hairline bg-card p-4">
            <div className="flex items-center gap-3">
              <Avatar name={options.name} color={options.avatarColor || "blue"} size={44} />
              <div className="min-w-0">
                <div className="truncate text-[16px] font-semibold text-ink">{options.name}</div>
                <div className="truncate text-[12px] text-ink-tertiary">
                  {options.role} · {options.title}
                </div>
              </div>
            </div>
            <dl className="mt-3 grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-2">
              <div>
                <dt className="text-ink-tertiary">Model</dt>
                <dd className="text-ink">{generatedModelLabel || options.model}</dd>
              </div>
              <div>
                <dt className="text-ink-tertiary">Tool groups</dt>
                <dd className="text-ink">{options.toolGroups.length ? options.toolGroups.join(", ") : "All groups"}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-ink-tertiary">Tools</dt>
                <dd className="break-words font-mono text-[11.5px] text-ink-secondary">{options.tools.length ? options.tools.join(", ") : "Default bot tools"}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-ink-tertiary">Personality</dt>
                <dd className="text-ink-secondary">{options.personality || "—"}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-ink-tertiary">Soul</dt>
                <dd className="whitespace-pre-wrap font-mono text-[11.5px] leading-[17px] text-ink-secondary">{options.soul || "—"}</dd>
              </div>
            </dl>
          </div>
          <p className="text-[12px] text-ink-tertiary">Approval level starts at Ask: write, execute and network tools need your approval. You can change it in Permissions.</p>
          <div className="flex items-center justify-between gap-2">
            <button type="button" className="ui-button" onClick={() => setStep("edit")} disabled={busy}>
              <ArrowLeft size={14} /> Edit
            </button>
            <button type="button" className="ui-button ui-button-primary" onClick={() => void create()} disabled={busy}>
              {busy ? "Creating…" : "Create bot"}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function PresetGallery({ onCreated, notify }: { onCreated: (bot: Bot) => void; notify: (m: string) => void }) {
  const [presets, setPresets] = useState<BotPreset[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [model, setModel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listPresets({ category: category === "all" ? undefined : category, q: query.trim() || undefined })
      .then((res) => {
        if (cancelled) return;
        setPresets(res.presets);
        setCategories(res.categories);
        setSelectedId((cur) => (cur && res.presets.some((p) => p.id === cur) ? cur : res.presets[0]?.id ?? null));
      })
      .catch((err) => setError(msg(err, "Could not load presets.")));
    return () => {
      cancelled = true;
    };
  }, [category, query]);

  const selected = presets.find((p) => p.id === selectedId) ?? null;

  function pick(p: BotPreset) {
    setSelectedId(p.id);
    setName(p.name);
    setModel(p.model);
    setError(null);
  }

  async function install() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.installPreset(selected.id, { name: name.trim() || selected.name, model });
      notify(`${res.bot.name} installed from preset`);
      onCreated(res.bot);
    } catch (err) {
      setError(msg(err, "Could not install the preset."));
      setBusy(false);
    }
  }

  async function exportPack() {
    try {
      const pack = await api.exportPresets();
      const blob = new Blob([JSON.stringify(pack, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "opencrew-preset-pack.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      notify("Preset pack exported");
    } catch (err) {
      setError(msg(err, "Could not export the preset pack."));
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className={cn("ui-chip h-7 px-2 text-[12px]", category === "all" ? "bg-ink text-app" : "hover:bg-ink/[0.06]")} onClick={() => setCategory("all")}>
          All
        </button>
        {categories.map((c) => (
          <button key={c} type="button" className={cn("ui-chip h-7 px-2 text-[12px]", category === c ? "bg-ink text-app" : "hover:bg-ink/[0.06]")} onClick={() => setCategory(c)}>
            {c}
          </button>
        ))}
        <input className="ui-input ms-auto h-7 w-[160px] py-1 text-[12px]" placeholder="Search presets" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search presets" />
        <button type="button" className="ui-button ui-button-sm" onClick={() => void exportPack()}>
          <Download size={12} /> Export pack
        </button>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[210px_1fr]">
        <div className="flex max-h-[300px] flex-col gap-1.5 overflow-y-auto pe-1">
          {presets.length === 0 ? <p className="text-[12px] text-ink-tertiary">No preset matches.</p> : null}
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => pick(p)}
              className={cn("flex items-center gap-2 rounded-xl border px-2.5 py-2 text-start", selectedId === p.id ? "border-accent-border bg-accent/10" : "border-hairline bg-card hover:bg-ink/[0.04]")}
            >
              <Avatar name={p.name} color={p.avatarColor} size={28} />
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-medium text-ink">{p.name}</span>
                <span className="block truncate text-[11px] text-ink-tertiary">{p.role}</span>
              </span>
            </button>
          ))}
        </div>
        {selected ? (
          <div className="flex flex-col gap-3 rounded-2xl border border-hairline bg-card p-3">
            <div className="flex items-start gap-2.5">
              <Avatar name={selected.name} color={selected.avatarColor} size={38} />
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-ink">{selected.name}</div>
                <div className="text-[12px] text-ink-tertiary">
                  {selected.role} · {selected.category}
                </div>
              </div>
            </div>
            <p className="text-[12px] leading-[18px] text-ink-secondary">{selected.description}</p>
            <div className="text-[11.5px] text-ink-tertiary">
              Tool groups: <span className="text-ink-secondary">{selected.toolGroups.length ? selected.toolGroups.join(", ") : "all"}</span> · Approval:{" "}
              <span className="text-ink-secondary">{selected.approvalLevel}</span>
            </div>
            <details>
              <summary className="cursor-pointer text-[12px] text-ink-secondary">Preview soul</summary>
              <pre className="mt-1.5 max-h-[120px] overflow-auto whitespace-pre-wrap rounded-lg border border-hairline bg-app p-2 font-mono text-[11.5px] leading-[17px] text-ink-secondary">{selected.soul}</pre>
            </details>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Field label="Bot name">
                <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
              </Field>
              <Field label="Model">
                <ModelSelect value={model} onChange={setModel} emptyLabel="Use workspace default" />
              </Field>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="ui-button ui-button-primary" onClick={() => void install()} disabled={busy}>
                {busy ? "Installing…" : "Install preset"}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
