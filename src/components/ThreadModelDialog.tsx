import { useEffect, useState } from "react";
import type { Bot, ThreadModelSettings } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Modal } from "./base";
import { ModelPicker, ModelSelect, useModels, modelRef } from "./ModelPicker";

export function ThreadModelDialog({
  threadId,
  bot,
  onClose,
  onSaved,
  notify,
}: {
  threadId: string;
  bot: Bot | null;
  onClose: () => void;
  onSaved: (settings: ThreadModelSettings) => void;
  notify: (msg: string) => void;
}) {
  const [settings, setSettings] = useState<ThreadModelSettings | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [helperModel, setHelperModel] = useState<string | null>(null);
  const [fallbacks, setFallbacks] = useState<string[]>([]);
  const [addFallback, setAddFallback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { models, defaultModel } = useModels(true);

  useEffect(() => {
    api
      .getThreadModelSettings(threadId)
      .then((res) => {
        setSettings(res.settings);
        setModel(res.settings.model);
        setHelperModel(res.settings.helperModel);
        setFallbacks(res.settings.fallbackModels);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load thread model settings."));
  }, [threadId]);

  const label = (ref: string | null) => {
    if (!ref) return "";
    const m = models.find((x) => modelRef(x) === ref);
    return m ? `${m.providerName} / ${m.displayName}` : ref;
  };
  const botLabel = bot?.model ? label(bot.model) : "workspace default";

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.saveThreadModelSettings(threadId, { model, helperModel, fallbackModels: fallbacks });
      onSaved(res.settings);
      notify("Model settings saved. The next turn uses them.");
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save model settings.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Thread model"
      subtitle="A running turn keeps its model. Changes apply to the next turn."
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="ui-button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={() => void save()} disabled={busy || !settings}>
            {busy ? "Saving…" : "Save model settings"}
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
        <div>
          <h3 className="mb-1.5 text-[13px] font-medium text-ink">Main model for this thread</h3>
          <p className="mb-2 text-[12px] text-ink-tertiary">
            The bot default is {botLabel}. {defaultModel ? `Workspace default: ${label(defaultModel)}.` : ""}
          </p>
          <ModelPicker value={model} onChange={setModel} allowClear clearLabel={`Follow bot / workspace default (${botLabel})`} />
        </div>
        <div>
          <h3 className="mb-1.5 text-[13px] font-medium text-ink">Helper model</h3>
          <p className="mb-2 text-[12px] text-ink-tertiary">Used for summaries and compaction. Leave empty to use the main model.</p>
          <ModelSelect value={helperModel} onChange={setHelperModel} emptyLabel="Same as main model" requireTools={false} />
        </div>
        <div>
          <h3 className="mb-1.5 text-[13px] font-medium text-ink">Fallback models</h3>
          <p className="mb-2 text-[12px] text-ink-tertiary">
            Tried in order only before any tool has run in the turn. After a tool runs, OpenCrew never repeats the turn on another model.
          </p>
          {fallbacks.length === 0 ? <p className="mb-2 text-[12px] text-ink-tertiary">No fallback models.</p> : null}
          <ol className="mb-2 flex flex-col gap-1.5">
            {fallbacks.map((ref, idx) => (
              <li key={ref} className="flex items-center gap-2 rounded-lg border border-hairline bg-card px-2.5 py-1.5 text-[12px]">
                <span className="text-ink-tertiary tabular-nums">{idx + 1}.</span>
                <span className="min-w-0 flex-1 truncate text-ink">{label(ref)}</span>
                <button
                  type="button"
                  className="ui-button ui-button-sm"
                  disabled={idx === 0}
                  onClick={() => setFallbacks((cur) => cur.map((r, i) => (i === idx - 1 ? cur[idx] : i === idx ? cur[idx - 1] : r)))}
                >
                  Up
                </button>
                <button
                  type="button"
                  className="ui-button ui-button-sm"
                  disabled={idx === fallbacks.length - 1}
                  onClick={() => setFallbacks((cur) => cur.map((r, i) => (i === idx ? cur[idx + 1] : i === idx + 1 ? cur[idx] : r)))}
                >
                  Down
                </button>
                <button type="button" className="ui-button ui-button-sm" onClick={() => setFallbacks((cur) => cur.filter((r) => r !== ref))}>
                  Remove
                </button>
              </li>
            ))}
          </ol>
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <ModelSelect value={addFallback} onChange={setAddFallback} emptyLabel="Choose a fallback model" requireTools={false} />
            </div>
            <button
              type="button"
              className="ui-button"
              disabled={!addFallback || addFallback === model || fallbacks.includes(addFallback)}
              onClick={() => {
                if (!addFallback) return;
                setFallbacks((cur) => [...cur, addFallback]);
                setAddFallback(null);
              }}
            >
              Add fallback
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
