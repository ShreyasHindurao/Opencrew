import { useEffect, useMemo, useState } from "react";
import { Check, Eye, Star, Wrench, Brain, AlertCircle } from "lucide-react";
import type { ModelInfo } from "../../shared/types";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";

export function modelRef(m: { providerId: string; modelId: string }): string {
  return `${m.providerId}|${m.modelId}`;
}

export function useModels(requireTools = false): { models: ModelInfo[]; defaultModel: string | null; loading: boolean; error: string | null; reload: () => void } {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .listModels({ tools: requireTools })
      .then((res) => {
        if (cancelled) return;
        setModels(res.models);
        setDefaultModel(res.defaultModel);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load models.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [requireTools, tick]);
  return { models, defaultModel, loading, error, reload: () => setTick((v) => v + 1) };
}

function CapabilityBadges({ m }: { m: ModelInfo }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span
        title={m.supportsTools === null ? "Tool support: not confirmed" : m.supportsTools ? "Supports tool calls" : "No tool support"}
        className={cn("inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px]", m.supportsTools ? "bg-success/15 text-success" : m.supportsTools === false ? "bg-danger/10 text-danger" : "bg-ink/[0.06] text-ink-tertiary")}
      >
        <Wrench size={10} />
        {m.supportsTools === null ? "?" : ""}
      </span>
      {m.supportsVision ? (
        <span title="Supports images" className="inline-flex items-center rounded bg-ink/[0.06] px-1 py-0.5 text-[10px] text-ink-secondary">
          <Eye size={10} />
        </span>
      ) : null}
      {m.supportsReasoning ? (
        <span title="Supports reasoning" className="inline-flex items-center rounded bg-ink/[0.06] px-1 py-0.5 text-[10px] text-ink-secondary">
          <Brain size={10} />
        </span>
      ) : null}
    </span>
  );
}

export function ModelPicker({
  value,
  onChange,
  allowClear,
  clearLabel = "Use workspace default",
  onMakeDefault,
  requireTools = true,
}: {
  value: string | null;
  onChange: (ref: string | null) => void;
  allowClear?: boolean;
  clearLabel?: string;
  onMakeDefault?: (ref: string) => void;
  requireTools?: boolean;
}) {
  const { models, loading, error, reload } = useModels(requireTools);
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const providers = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number; available: number }>();
    for (const m of models) {
      const cur = map.get(m.providerId) ?? { id: m.providerId, name: m.providerName, count: 0, available: 0 };
      cur.count += 1;
      if (m.available) cur.available += 1;
      map.set(m.providerId, cur);
    }
    return [...map.values()];
  }, [models]);
  const filtered = models.filter((m) => {
    if (providerFilter !== "all" && m.providerId !== providerFilter) return false;
    const q = query.trim().toLowerCase();
    if (q && !`${m.displayName} ${m.modelId} ${m.providerName}`.toLowerCase().includes(q)) return false;
    return true;
  });

  return (
    <div className="rounded-xl border border-hairline bg-card">
      <div className="flex flex-wrap items-center gap-1 border-b border-hairline p-2">
        <button
          type="button"
          className={cn("ui-chip h-7 px-2 text-[12px]", providerFilter === "all" ? "bg-ink text-app" : "hover:bg-ink/[0.06]")}
          onClick={() => setProviderFilter("all")}
        >
          All ({models.length})
        </button>
        {providers.map((p) => (
          <button
            key={p.id}
            type="button"
            className={cn(
              "ui-chip h-7 max-w-[180px] gap-1.5 px-2 text-[12px]",
              providerFilter === p.id ? "bg-ink text-app" : "hover:bg-ink/[0.06]",
            )}
            onClick={() => setProviderFilter(p.id)}
            title={`${p.name}: ${p.available} available of ${p.count}`}
          >
            <span className={cn("h-1.5 w-1.5 rounded-full", p.available > 0 ? "bg-success" : "bg-danger")} aria-hidden="true" />
            <span className="truncate">{p.name}</span>
          </button>
        ))}
        <input
          className="ui-input ms-auto h-7 w-[150px] py-1 text-[12px]"
          placeholder="Search models"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search models"
        />
      </div>
      {allowClear ? (
        <button
          type="button"
          className={cn(
            "flex w-full items-center gap-2 border-b border-hairline px-3 py-2 text-start text-[13px] hover:bg-ink/[0.04]",
            !value ? "bg-accent/10" : "",
          )}
          onClick={() => onChange(null)}
        >
          {!value ? <Check size={14} className="text-accent" /> : <span className="w-3.5" />}
          <span className="text-ink">{clearLabel}</span>
        </button>
      ) : null}
      <div className="max-h-[220px] overflow-y-auto">
        {loading ? <p className="p-3 text-[12px] text-ink-tertiary">Loading models…</p> : null}
        {error ? (
          <div className="flex items-center justify-between gap-2 p-3 text-[12px] text-danger">
            <span className="flex items-center gap-1.5">
              <AlertCircle size={13} /> {error}
            </span>
            <button type="button" className="ui-button ui-button-sm" onClick={reload}>
              Retry
            </button>
          </div>
        ) : null}
        {!loading && !error && models.length === 0 ? (
          <p className="p-3 text-[12px] text-ink-tertiary">
            No models yet. Open Settings → Providers, add a provider and refresh its model list.
          </p>
        ) : null}
        {!loading && !error && models.length > 0 && filtered.length === 0 ? (
          <p className="p-3 text-[12px] text-ink-tertiary">No model matches this search or provider.</p>
        ) : null}
        {filtered.map((m) => {
          const ref = modelRef(m);
          const selected = value === ref;
          return (
            <div
              key={m.id}
              className={cn(
                "flex items-center gap-2 border-b border-hairline/60 px-3 py-2 last:border-b-0",
                selected ? "bg-accent/10" : "",
                !m.available ? "opacity-70" : "",
              )}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-start disabled:cursor-not-allowed"
                disabled={!m.available}
                onClick={() => onChange(ref)}
                title={m.available ? m.modelId : m.unavailableReason ?? "Unavailable"}
              >
                {selected ? <Check size={14} className="shrink-0 text-accent" /> : <span className="w-3.5 shrink-0" />}
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] text-ink">{m.displayName}</span>
                    {m.isDefault ? (
                      <span className="rounded-full bg-ink/[0.08] px-1.5 py-0.5 text-[10px] text-ink-secondary">Default</span>
                    ) : null}
                  </span>
                  <span className="block truncate text-[11px] text-ink-tertiary">
                    {m.providerName} · <span className="font-mono">{m.modelId}</span>
                    {m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k ctx` : " · ctx not confirmed"}
                  </span>
                  {!m.available ? <span className="block text-[11px] text-danger">{m.unavailableReason}</span> : null}
                </span>
                <CapabilityBadges m={m} />
              </button>
              {onMakeDefault && m.available && !m.isDefault ? (
                <button
                  type="button"
                  className="ui-icon-button h-7 w-7"
                  title="Set as default model"
                  aria-label={`Set ${m.displayName} as default`}
                  onClick={() => onMakeDefault(ref)}
                >
                  <Star size={13} />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ModelSelect({
  value,
  onChange,
  emptyLabel = "None",
  requireTools = true,
  id,
}: {
  value: string | null;
  onChange: (ref: string | null) => void;
  emptyLabel?: string;
  requireTools?: boolean;
  id?: string;
}) {
  const { models, loading, error } = useModels(requireTools);
  const providers = useMemo(() => {
    const map = new Map<string, { name: string; models: ModelInfo[] }>();
    for (const m of models) {
      const cur = map.get(m.providerId) ?? { name: m.providerName, models: [] };
      cur.models.push(m);
      map.set(m.providerId, cur);
    }
    return [...map.entries()];
  }, [models]);
  const known = value ? models.some((m) => modelRef(m) === value) : false;
  return (
    <select
      id={id}
      className="ui-input h-9 py-1 text-[13px]"
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      disabled={loading}
      aria-label="Model"
    >
      <option value="">{loading ? "Loading models…" : error ? "Could not load models" : emptyLabel}</option>
      {value && !known && !loading ? <option value={value}>{value} (not in catalog)</option> : null}
      {providers.map(([pid, group]) => (
        <optgroup key={pid} label={group.name}>
          {group.models.map((m) => {
            const ref = modelRef(m);
            return (
              <option key={ref} value={ref} disabled={!m.available && ref !== value}>
                {m.displayName}
                {m.isDefault ? " (default)" : ""}
                {m.available ? "" : ` — ${m.unavailableReason ?? "unavailable"}`}
              </option>
            );
          })}
        </optgroup>
      ))}
    </select>
  );
}
