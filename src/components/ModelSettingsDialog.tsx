import { useEffect, useState } from "react";
import type { ModelConfigView } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { Field, Modal } from "./base";

export function ModelSettingsDialog({ onClose, onSaved }: { onClose: () => void; onSaved?: (config: ModelConfigView) => void }) {
  const [config, setConfig] = useState<ModelConfigView | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .modelConfig()
      .then((res) => {
        setConfig(res.config);
        setBaseUrl(res.config.baseUrl);
        setModel(res.config.model);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Could not load model settings."))
      .finally(() => setLoading(false));
  }, []);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const res = await api.saveModelConfig({ baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim() || undefined, clearKey });
      setConfig(res.config);
      setApiKey("");
      setClearKey(false);
      onSaved?.(res.config);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the model settings.");
    } finally {
      setBusy(false);
    }
  }

  const fromEnv = config?.source === "env";

  return (
    <Modal
      title="Model settings"
      subtitle="One OpenAI-compatible endpoint powers chat in this workspace. The key stays on the server."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ui-button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-button ui-button-primary" onClick={save} disabled={busy || loading || fromEnv}>
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      {loading ? (
        <p className="text-[13px] text-ink-secondary">Loading…</p>
      ) : (
        <div className="flex flex-col gap-4">
          {fromEnv ? (
            <p className="rounded-lg border border-hairline bg-inset px-3 py-2 text-[12px] text-ink-secondary">
              These values come from server environment variables (OPENCREW_MODEL_BASE_URL, OPENCREW_MODEL_NAME, OPENCREW_MODEL_API_KEY).
            </p>
          ) : null}
          {error ? (
            <p className="rounded-lg border border-danger/40 px-3 py-2 text-[12px] text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <Field label="Base URL" hint="For example https://api.openai.com/v1 or http://127.0.0.1:11434/v1 for Ollama.">
            <input
              className="ui-input"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              disabled={fromEnv}
              spellCheck={false}
            />
          </Field>
          <Field label="Model">
            <input
              className="ui-input"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="gpt-4o-mini"
              disabled={fromEnv}
              spellCheck={false}
            />
          </Field>
          <Field label="API key" hint={config?.hasKey ? "A key is saved. Type a new one only to replace it." : "Leave empty for local servers that need no key."}>
            <input
              className="ui-input"
              type="password"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                setClearKey(false);
              }}
              placeholder={config?.hasKey ? "Saved — write-only" : "sk-…"}
              autoComplete="off"
              disabled={fromEnv}
            />
          </Field>
          {config?.hasKey && !fromEnv ? (
            <label className="flex items-center gap-2 text-[12px] text-ink-secondary">
              <input
                type="checkbox"
                checked={clearKey}
                onChange={(e) => {
                  setClearKey(e.target.checked);
                  if (e.target.checked) setApiKey("");
                }}
              />
              Remove the saved key
            </label>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
