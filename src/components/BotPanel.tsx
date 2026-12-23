import { useEffect, useState } from "react";
import { Archive, Brain, Copy, EyeOff, FolderOpen, History, Pin, PinOff, Mail, MailOpen, Save, ShieldCheck, Trash2, X } from "lucide-react";
import type { Bot, BotVersion } from "../../shared/types";
import { api } from "@/lib/api";
import { Avatar, Field } from "./base";
import { ModelSelect } from "./ModelPicker";
import { FolderDialog } from "./FolderDialog";
import { MemoryDialog } from "./MemoryDialog";

export function BotPanel({
  bot,
  defaultModel,
  onUpdate,
  onSetModel,
  onAction,
  onClose,
  onOpenModelSettings,
  onOpenPermissions,
  busy,
  activeModelLabel,
  notify,
}: {
  bot: Bot;
  defaultModel: string;
  onUpdate: (patch: Partial<Bot>) => Promise<void>;
  onSetModel: (model: string | null) => Promise<void>;
  onAction: (action: string) => void;
  onClose: () => void;
  onOpenModelSettings: () => void;
  onOpenPermissions: () => void;
  busy: boolean;
  activeModelLabel: string | null;
  notify: (message: string) => void;
}) {
  const [folderOpen, setFolderOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [name, setName] = useState(bot.name);
  const [role, setRole] = useState(bot.role);
  const [description, setDescription] = useState(bot.description);
  const [personality, setPersonality] = useState(bot.personality);
  const [soul, setSoul] = useState(bot.soul);
  const [model, setModel] = useState(bot.model ?? "");
  const [versions, setVersions] = useState<BotVersion[]>([]);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  useEffect(() => {
    setFolderOpen(false);
    setMemoryOpen(false);
    setName(bot.name);
    setRole(bot.role);
    setDescription(bot.description);
    setPersonality(bot.personality);
    setSoul(bot.soul);
    setModel(bot.model ?? "");
    api
      .botVersions(bot.id)
      .then((res) => setVersions(res.versions))
      .catch(() => setVersions([]));
  }, [bot.id, bot.name, bot.role, bot.description, bot.personality, bot.soul, bot.model]);

  const dirty =
    name !== bot.name ||
    role !== bot.role ||
    description !== bot.description ||
    personality !== bot.personality ||
    soul !== bot.soul ||
    model !== (bot.model ?? "");

  const onlyModelChanged =
    name === bot.name &&
    role === bot.role &&
    description === bot.description &&
    personality === bot.personality &&
    soul === bot.soul &&
    model !== (bot.model ?? "");

  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      if (onlyModelChanged) {
        await onSetModel(model.trim() || null);
      } else {
        await onUpdate({
          name: name.trim(),
          role: role.trim(),
          description: description.trim(),
          personality: personality.trim(),
          soul,
          model: model.trim() || null,
        });
      }
      setSavedAt(Date.now());
      const res = await api.botVersions(bot.id);
      setVersions(res.versions);
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside className="flex h-full w-[360px] shrink-0 flex-col border-s border-edge bg-panel max-lg:fixed max-lg:inset-y-0 max-lg:end-0 max-lg:z-40 max-lg:w-[min(360px,92vw)] max-lg:shadow-2xl" aria-label="Bot panel">
      <div className="flex items-center gap-2 border-b border-hairline px-4 py-3">
        <span className="me-auto text-[13px] font-medium text-ink-secondary">Bot</span>
        <button type="button" className="ui-icon-button" onClick={onClose} aria-label="Close bot panel" title="Close panel">
          <X size={16} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mb-4 flex items-center gap-3">
          <Avatar name={name || bot.name} color={bot.avatarColor} size={48} />
          <div className="min-w-0">
            <div className="truncate text-[17px] font-semibold tracking-[-0.01em] text-ink">{bot.name}</div>
            <div className="truncate text-[12px] text-ink-tertiary">{bot.role || "No role set"}</div>
          </div>
        </div>

        <div className="mb-4 flex flex-wrap gap-1.5">
          <button type="button" className="ui-button ui-button-sm" onClick={() => onAction("pin")}>
            {bot.pinned ? <PinOff size={13} /> : <Pin size={13} />}
            {bot.pinned ? "Unpin" : "Pin"}
          </button>
          <button type="button" className="ui-button ui-button-sm" onClick={() => onAction("unread")}>
            {bot.unread ? <MailOpen size={13} /> : <Mail size={13} />}
            {bot.unread ? "Mark read" : "Mark unread"}
          </button>
          <button type="button" className="ui-button ui-button-sm" onClick={() => onAction("duplicate")}>
            <Copy size={13} /> Duplicate
          </button>
          <button type="button" className="ui-button ui-button-sm" onClick={() => onAction("hide")}>
            <EyeOff size={13} /> Hide
          </button>
          <button type="button" className="ui-button ui-button-sm" onClick={() => onAction("archive")}>
            <Archive size={13} /> Archive
          </button>
          <button type="button" className="ui-button ui-button-sm text-danger" onClick={() => onAction("delete")}>
            <Trash2 size={13} /> Delete
          </button>
        </div>

        <div className="flex flex-col gap-3.5">
          <Field label="Name">
            <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} dir="auto" />
          </Field>
          <Field label="Role">
            <input className="ui-input" value={role} onChange={(e) => setRole(e.target.value)} placeholder="Researcher" dir="auto" />
          </Field>
          <Field label="Description">
            <input className="ui-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this bot does" dir="auto" />
          </Field>
          <Field label="Personality">
            <input className="ui-input" value={personality} onChange={(e) => setPersonality(e.target.value)} placeholder="How this bot sounds" dir="auto" />
          </Field>
          <Field label="Soul and instructions" hint="Sent with every turn. Each save keeps a version.">
            <textarea
              className="ui-input min-h-[150px] resize-y font-mono text-[12.5px] leading-[19px]"
              value={soul}
              onChange={(e) => setSoul(e.target.value)}
              placeholder="You are a careful assistant…"
              dir="auto"
            />
          </Field>
          <Field
            label="Model"
            hint={
              busy && activeModelLabel
                ? `The running turn uses ${activeModelLabel}. The next turn will use ${model || defaultModel || "the workspace default"}.`
                : `Empty uses the workspace default model (${defaultModel || "not set"}). A change applies to the next turn; a running turn keeps its model.`
            }
          >
            <ModelSelect value={model || null} onChange={(ref) => setModel(ref ?? "")} emptyLabel="Use workspace default" />
          </Field>
          <div className="flex items-center gap-2">
            <button type="button" className="ui-button ui-button-primary" onClick={save} disabled={!dirty || saving}>
              <Save size={14} />
              {saving ? "Saving…" : "Save changes"}
            </button>
            {!dirty && savedAt ? <span className="text-[12px] text-ink-tertiary">Saved</span> : null}
            <button type="button" className="ui-button ui-button-sm ms-auto" onClick={onOpenModelSettings}>
              Model settings
            </button>
          </div>
        </div>

        <div className="mt-6 border-t border-hairline pt-4">
          <h3 className="mb-2 text-[13px] font-medium text-ink-secondary">Files, memory and security</h3>
          <div className="flex flex-col gap-1.5">
            <button type="button" className="ui-button justify-start" onClick={onOpenPermissions}>
              <ShieldCheck size={14} /> Permissions, approvals & always-allow
            </button>
            <button type="button" className="ui-button justify-start" onClick={() => setFolderOpen(true)}>
              <FolderOpen size={14} /> Working folder & files
            </button>
            <button type="button" className="ui-button justify-start" onClick={() => setMemoryOpen(true)}>
              <Brain size={14} /> Memory notes & journal
            </button>
          </div>
          <p className="mt-2 text-[11px] text-ink-tertiary">The bot reads and writes files and memory inside its working folder only.</p>
        </div>

        <div className="mt-6 border-t border-hairline pt-4">
          <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-medium text-ink-secondary">
            <History size={14} /> Soul history
          </h3>
          {versions.length === 0 ? <p className="text-[12px] text-ink-tertiary">No saved versions yet.</p> : null}
          <ul className="flex flex-col gap-1.5">
            {versions.slice(0, 12).map((v) => (
              <li key={v.id} className="rounded-lg border border-hairline bg-card px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] text-ink-tertiary">{new Date(v.createdAt).toLocaleString()}</span>
                  <button type="button" className="ui-button ui-button-sm" onClick={() => setSoul(v.soul)} title="Loads this version into the editor">
                    Load
                  </button>
                </div>
                <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-[12px] leading-[18px] text-ink-secondary" dir="auto">
                  {v.soul || "Empty soul"}
                </p>
              </li>
            ))}
          </ul>
        </div>
      </div>
      {folderOpen ? <FolderDialog bot={bot} onClose={() => setFolderOpen(false)} notify={notify} /> : null}
      {memoryOpen ? <MemoryDialog bot={bot} onClose={() => setMemoryOpen(false)} notify={notify} /> : null}
    </aside>
  );
}
