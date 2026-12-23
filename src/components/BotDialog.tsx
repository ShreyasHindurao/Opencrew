import { useState } from "react";
import type { Bot } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Avatar, Field, Modal } from "./base";
import { ModelSelect } from "./ModelPicker";

const COLORS = ["blue", "green", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"];

export function BotDialog({
  bot,
  onClose,
  onSaved,
}: {
  bot: Bot | null;
  onClose: () => void;
  onSaved: (bot: Bot) => void;
}) {
  const [name, setName] = useState(bot?.name ?? "");
  const [role, setRole] = useState(bot?.role ?? "");
  const [description, setDescription] = useState(bot?.description ?? "");
  const [personality, setPersonality] = useState(bot?.personality ?? "");
  const [soul, setSoul] = useState(bot?.soul ?? "");
  const [color, setColor] = useState(bot?.avatarColor ?? "blue");
  const [model, setModel] = useState(bot?.model ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setError(null);
    if (!name.trim()) {
      setError("A bot needs a name.");
      return;
    }
    setBusy(true);
    try {
      const payload = {
        name: name.trim(),
        role: role.trim(),
        description: description.trim(),
        personality: personality.trim(),
        soul,
        avatarColor: color,
        model: model.trim() || null,
      };
      const res = bot ? await api.updateBot(bot.id, payload) : await api.createBot(payload as Partial<Bot> & { name: string });
      onSaved(res.bot);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the bot. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={bot ? "Edit bot" : "New bot"}
      subtitle={bot ? "Changes apply to the next turn." : "Give the bot a role and a soul. You can edit it later."}
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="ui-button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={save} disabled={busy}>
            {busy ? "Saving…" : bot ? "Save changes" : "Create bot"}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {error ? (
          <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Avatar name={name || "?"} color={color} size={48} />
          <div className="min-w-0 flex-1">
            <Field label="Avatar colour">
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Avatar colour">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="radio"
                    aria-checked={color === c}
                    aria-label={c}
                    title={c}
                    onClick={() => setColor(c)}
                    className={`h-7 w-7 rounded-full border-2 transition-transform ${color === c ? "scale-110 border-ink" : "border-transparent"}`}
                    style={{ background: `var(--identity-${c})` }}
                  />
                ))}
              </div>
            </Field>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Name">
            <input className="ui-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada" maxLength={80} dir="auto" />
          </Field>
          <Field label="Role">
            <input className="ui-input" value={role} onChange={(e) => setRole(e.target.value)} placeholder="Researcher" maxLength={80} dir="auto" />
          </Field>
        </div>
        <Field label="Description" hint="One line about what this bot does.">
          <input className="ui-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Finds sources and summarizes them." dir="auto" />
        </Field>
        <Field label="Personality">
          <input className="ui-input" value={personality} onChange={(e) => setPersonality(e.target.value)} placeholder="Calm, direct, asks short questions." dir="auto" />
        </Field>
        <Field label="Soul and instructions" hint="Injected into the system prompt on every turn. Version history is kept when it changes.">
          <textarea
            className="ui-input min-h-[120px] resize-y font-mono text-[12.5px] leading-[19px]"
            value={soul}
            onChange={(e) => setSoul(e.target.value)}
            placeholder={"You are a careful research assistant.\nAlways cite the file you read.\nKeep answers short."}
            dir="auto"
          />
        </Field>
        <Field label="Model" hint="Leave empty to use the workspace default model. Unavailable models show why they cannot be used.">
          <ModelSelect value={model || null} onChange={(ref) => setModel(ref ?? "")} emptyLabel="Use workspace default" />
        </Field>
      </div>
    </Modal>
  );
}
